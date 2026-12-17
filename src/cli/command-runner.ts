import yargs from 'yargs/yargs';
import type { ArgumentsCamelCase, Argv } from 'yargs';
import type { SdlcCommandContext, SdlcCommandModule } from './command-types.js';
import { commandMatchesArguments, discoverCommands } from './command-discovery.js';
import { createHelpCatalog, helpRequestPath, helpRequestUsage, ROOT_HELP_PATH, type HelpCatalog } from './help.js';

function rootHelpOrVersion(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  return args.every((argument) => argument === '-h' || argument === '--help' || argument === '-v' || argument === '--version');
}

/** The farthest edit distance at which a known command is suggested for an unknown one. */
const MAX_SUGGESTION_DISTANCE = 2;

/** The Levenshtein distance between two words: single-character insertions, deletions and substitutions. */
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_value, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1);
      current.push(Math.min(previous[column]! + 1, current[column - 1]! + 1, substitution));
    }
    previous = current;
  }
  return previous[right.length]!;
}

/**
 * The command a user most likely meant, or undefined. The unknown word is the first word of `args` that names no
 * command at its level: the words before the first option are walked down the command tree of the catalog, and the
 * word below a group or command that has subcommands but names none of them is the unknown one. A suggestion needs
 * exactly one known name at that level within MAX_SUGGESTION_DISTANCE; with none, or two or more, there is none.
 * An unknown option is never an unknown word.
 */
export function suggestCommand(catalog: HelpCatalog, args: readonly string[]): string | undefined {
  const words: string[] = [];
  for (const argument of args) {
    if (argument.startsWith('-')) break;
    words.push(argument);
  }
  let path = ROOT_HELP_PATH;
  for (const word of words) {
    const prefix = path === ROOT_HELP_PATH ? '' : `${path} `;
    const names = [...new Set(catalog.listing(path).map((entry) => entry.path.slice(prefix.length).split(' ')[0]!))];
    if (names.length === 0) return undefined;
    if (names.includes(word)) {
      path = `${prefix}${word}`;
      continue;
    }
    const near = names.filter((name) => editDistance(word, name) <= MAX_SUGGESTION_DISTANCE);
    return near.length === 1 ? near[0] : undefined;
  }
  return undefined;
}

interface CommandNode {
  readonly name: string;
  module?: SdlcCommandModule;
  readonly children: Map<string, CommandNode>;
}

/** Build the command tree of one group whose command paths are deeper than `<group> <command>`. */
function commandTree(group: string, commands: readonly SdlcCommandModule[]): CommandNode {
  const root: CommandNode = { name: group, children: new Map() };
  for (const command of commands) {
    let node = root;
    for (const token of command.command.split(/\s+/u).slice(1)) {
      let child = node.children.get(token);
      if (!child) {
        child = { name: token, children: new Map() };
        node.children.set(token, child);
      }
      node = child;
    }
    node.module = command;
  }
  return root;
}

/** Runs the handler of a tree node: its module, or the bare group behavior of a node without one. */
type NodeHandler = (node: CommandNode, path: string, argv: ArgumentsCamelCase<Record<string, unknown>>) => Promise<void>;

function registerCommandNode(argv: Argv<any>, node: CommandNode, path: string, run: NodeHandler): void {
  argv.command(
    node.name,
    node.module?.describe ?? `${node.name} commands`,
    (childArgv: Argv<any>) => {
      const built = (node.module ? node.module.builder(childArgv) : childArgv).usage(helpRequestUsage(path));
      for (const child of node.children.values()) registerCommandNode(built, child, `${path} ${child.name}`, run);
      return built.showHelpOnFail(false);
    },
    async (handlerArgv: ArgumentsCamelCase<Record<string, unknown>>) => {
      await run(node, path, handlerArgv);
    },
  );
}

/** The matching command with the longest command path, used to pick a command-specific parse-failure exit code. */
function deepestMatchingCommand(commands: readonly SdlcCommandModule[], args: readonly string[]): SdlcCommandModule | undefined {
  return commands
    .filter((command) => commandMatchesArguments(command.command, args))
    .sort((left, right) => right.command.split(/\s+/u).length - left.command.split(/\s+/u).length)[0];
}

/**
 * Invoke one command handler unless argument parsing failed. Returns the handler's exit code, 1 when it throws,
 * and undefined when it was skipped or returned no code.
 */
async function invokeHandler(
  command: SdlcCommandModule,
  argv: ArgumentsCamelCase<Record<string, unknown>>,
  parseFailed: () => boolean,
): Promise<number | undefined> {
  if (parseFailed()) return undefined;
  try {
    const result = await command.handler(argv);
    return typeof result === 'number' ? result : undefined;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Command failed');
    return 1;
  }
}

/**
 * Run the discovered command that matches `args`.
 *
 * yargs reports parse failures (unknown options, extra positionals, missing required options, invalid choices)
 * through `fail()` and still invokes the matched handler afterwards, so every registration path below checks
 * its parse-failure flag first: a handler never runs, and never mutates anything, after a parse failure.
 */
export async function runDiscoveredCommands(
  args: readonly string[],
  moduleUrl: string,
  schemaRegistryRoot: string,
  version: string,
): Promise<number | undefined> {
  let catalog: HelpCatalog | undefined;
  const context: SdlcCommandContext = { schemaRegistryRoot, renderHelp: (path) => catalog!.render(path), helpCatalog: () => catalog! };
  const commands = await discoverCommands(moduleUrl, context);
  catalog = createHelpCatalog(commands);
  const help = catalog;

  let exitCode = 0;
  let parseFailed = false;
  let suppressNextFailureUsage = false;
  let outputEntries = 0;
  const parser = yargs(args)
    .scriptName('sdlc')
    .exitProcess(false)
    .usage(helpRequestUsage(ROOT_HELP_PATH))
    .wrap(160)
    .help()
    .showHelpOnFail(false)
    .alias('h', 'help')
    .version(version)
    .alias('v', 'version')
    .strict()
    .fail((message, error, failedParser) => {
      failedParser.showHelpOnFail(false);
      const normalized = message?.replace(/^Unknown (?:argument|command):/u, 'Unknown option:');
      const restored = normalized?.replace(/Unknown option: ([A-Za-z0-9_-]+)/u, (_match, name: string) => {
        const original = args.find((argument) => argument === `--${name}` || argument === `-${name}`);
        return `Unknown option: ${original ?? name}`;
      });
      parseFailed = true;
      suppressNextFailureUsage = true;
      console.error(restored ?? error?.message ?? 'Invalid command invocation.');
      if (!commands.some((command) => commandMatchesArguments(command.command, args))) {
        console.error('Run \"sdlc --help\" to see available options.');
      }
      const suggestion = suggestCommand(help, args);
      if (suggestion !== undefined) console.error(`Did you mean "${suggestion}"?`);
    });
  const groups = new Map<string, readonly SdlcCommandModule[]>();
  for (const command of commands) {
    // Command paths with `<` or `[` tokens are not registered: the runner has no parameterized path.
    if (command.command.includes('<') || command.command.includes('[')) continue;
    const [group] = command.command.split(/\s+/u);
    groups.set(group!, [...(groups.get(group!) ?? []), command]);
  }
  for (const [group, groupCommands] of groups) {
    const nested = groupCommands.some((command) => !command.command.includes('<') && command.command.split(/\s+/u).length > 2);
    if (nested) {
      // Nested groups (for example `hook precommit testCase`) register one yargs command per path token.
      registerCommandNode(parser, commandTree(group, groupCommands), group, async (node, path, argv) => {
        if (node.module) exitCode = await invokeHandler(node.module, argv, () => parseFailed) ?? exitCode;
        // A bare group node without a module (`sdlc work-item`, nested since `work-item new edit`) prints its group
        // help, like a bare flat group; nothing else reaches it without output.
        else if (!parseFailed && outputEntries === 0 && argv._.length === path.split(' ').length) console.log(help.render(path));
      });
      continue;
    }
    const rootCommand = groupCommands.find((command) => !command.command.includes(' '));
    if (rootCommand) {
      parser.command(
        rootCommand.command,
        rootCommand.describe,
        ((argv: Argv<any>) => rootCommand.builder(argv).usage(helpRequestUsage(rootCommand.command))) as any,
        async (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
          exitCode = await invokeHandler(rootCommand, argv, () => parseFailed) ?? exitCode;
        },
      );
      continue;
    }
    parser.command(
      group,
      `${group} commands`,
      (groupArgv) => {
        groupArgv.usage(helpRequestUsage(group)).showHelpOnFail(false);
        for (const command of groupCommands) {
          const child = command.command.split(/\s+/u).slice(1).join(' ');
          groupArgv.command(
            child,
            command.describe,
            (childArgv) => command.builder(childArgv).usage(helpRequestUsage(command.command)).showHelpOnFail(false),
            async (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
              exitCode = await invokeHandler(command, argv, () => parseFailed) ?? exitCode;
            },
          );
        }
        return groupArgv;
      },
      (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
        // A bare group (`sdlc task`) prints its group help; nothing else reaches the group handler without output.
        if (!parseFailed && outputEntries === 0 && argv._.length === 1) console.log(help.render(group));
      },
    );
  }
  if (args.length === 0) {
    for (const line of help.render(ROOT_HELP_PATH).split('\n')) console.log(line);
  }
  else {
    const originalLog = console.log;
    const splitHelpOutput = args.includes('-h') || args.includes('--help');
    console.log = (...values: unknown[]) => {
      outputEntries += 1;
      // yargs prints the help of the tagged context it selected; print the rendered help of that path instead.
      const requested = values.length === 1 && typeof values[0] === 'string' ? helpRequestPath(values[0]) : undefined;
      const output = requested !== undefined ? [help.render(requested)] : values;
      if (splitHelpOutput && output.length === 1 && typeof output[0] === 'string' && output[0].includes('\n')) {
        for (const line of output[0].split('\n')) originalLog(line);
      } else originalLog(...output);
    };
    const originalError = console.error;
    try {
      console.error = (...values: unknown[]) => {
        outputEntries += 1;
        if (suppressNextFailureUsage && values.length === 1 && typeof values[0] === 'string' && values[0].startsWith('Usage: sdlc ')) {
          suppressNextFailureUsage = false;
          return;
        }
        originalError(...values);
      };
      await parser.parseAsync();
    } finally {
      console.error = originalError;
      console.log = originalLog;
    }
  }
  if (!parseFailed) return exitCode;
  const failedCommand = deepestMatchingCommand(commands, args);
  if (failedCommand?.parseFailureExitCode !== undefined) return failedCommand.parseFailureExitCode;
  return commands.some((command) => commandMatchesArguments(command.command, args)) ? 1 : 2;
}