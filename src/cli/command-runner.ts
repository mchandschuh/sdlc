import yargs from 'yargs/yargs';
import type { ArgumentsCamelCase, Argv } from 'yargs';
import type { SdlcCommandContext, SdlcCommandModule } from './command-types.js';
import { collectionNamesForCommand } from '../core/collection-list.js';
import { commandMatchesArguments, discoverCommands } from './command-discovery.js';

function rootHelpOrVersion(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  return args.every((argument) => argument === '-h' || argument === '--help' || argument === '-v' || argument === '--version');
}

function parameterizedCommandMatches(command: string, args: readonly string[]): boolean {
  if (!command.includes('<') && !command.includes('[')) return false;
  const expected = command.split(/\s+/u).filter((token) => !token.startsWith('-'));
  const actual = args.slice(0, args.findIndex((argument) => argument.startsWith('-')) === -1 ? args.length : args.findIndex((argument) => argument.startsWith('-')));
  if (expected.length !== actual.length) return false;
  return expected.every((token, index) => token.startsWith('<') || token.startsWith('[') || token === actual[index]);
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

type NodeHandler = (module: SdlcCommandModule, argv: ArgumentsCamelCase<Record<string, unknown>>) => Promise<void>;

function registerCommandNode(argv: Argv<any>, node: CommandNode, run: NodeHandler): void {
  argv.command(
    node.name,
    node.module?.describe ?? `${node.name} commands`,
    (childArgv: Argv<any>) => {
      const built = node.module ? node.module.builder(childArgv) : childArgv;
      for (const child of node.children.values()) registerCommandNode(built, child, run);
      return built.showHelpOnFail(false);
    },
    async (handlerArgv: ArgumentsCamelCase<Record<string, unknown>>) => {
      if (node.module) await run(node.module, handlerArgv);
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
  const context: SdlcCommandContext = { schemaRegistryRoot };
  const commands = await discoverCommands(moduleUrl, context);

  let exitCode = 0;
  let parseFailed = false;
  let suppressNextFailureUsage = false;
  const parser = yargs(args)
    .scriptName('sdlc')
    .exitProcess(false)
    .usage('Usage: sdlc [options]')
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
    });
  const parameterizedCommand = commands.find((command) => parameterizedCommandMatches(command.command, args));
  if (parameterizedCommand) {
    let parameterizedExitCode = 0;
    let parameterizedParseFailed = false;
    const parameterizedParser = yargs(args)
      .scriptName('sdlc')
      .exitProcess(false)
      .usage(`Usage: sdlc ${parameterizedCommand.command}`)
      .wrap(160)
      .help()
      .showHelpOnFail(false)
      .alias('h', 'help')
      .version(version)
      .alias('v', 'version')
      .strict()
      .fail((message, error) => {
        parameterizedParseFailed = true;
        console.error(message ?? error?.message ?? 'Invalid command invocation.');
      });
    parameterizedParser.command(
      parameterizedCommand.command,
      parameterizedCommand.describe,
      parameterizedCommand.builder as any,
      async (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
        parameterizedExitCode = await invokeHandler(parameterizedCommand, argv, () => parameterizedParseFailed) ?? parameterizedExitCode;
      },
    );
    await parameterizedParser.parseAsync();
    return parameterizedParseFailed ? 2 : parameterizedExitCode;
  }
  const groups = new Map<string, readonly SdlcCommandModule[]>();
  for (const command of commands) {
    const isCollectionCommand = command.command === 'task <collection> list' || command.command === 'work-item <collection> list';
    if (!isCollectionCommand && (command.command.includes('<') || command.command.includes('['))) continue;
    const [group] = command.command.split(/\s+/u);
    groups.set(group!, [...(groups.get(group!) ?? []), command]);
  }
  for (const [group, groupCommands] of groups) {
    const nested = groupCommands.some((command) => !command.command.includes('<') && command.command.split(/\s+/u).length > 2);
    if (nested) {
      // Nested groups (for example `hook precommit testCase`) register one yargs command per path token.
      registerCommandNode(parser, commandTree(group, groupCommands), async (module, argv) => {
        exitCode = await invokeHandler(module, argv, () => parseFailed) ?? exitCode;
      });
      continue;
    }
    const rootCommand = groupCommands.find((command) => !command.command.includes(' '));
    if (rootCommand) {
      parser.command(
        rootCommand.command,
        rootCommand.describe,
        rootCommand.builder as any,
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
        groupArgv.showHelpOnFail(false);
        for (const command of groupCommands) {
          if (command.command === `${group} <collection> list`) {
            for (const collection of collectionNamesForCommand(group as 'task' | 'work-item')) {
              groupArgv.command(
                `${collection} list`,
                command.describe,
                (childArgv) => childArgv.showHelpOnFail(false),
                () => undefined,
              );
            }
            continue;
          }
          const child = command.command.split(/\s+/u).slice(1).join(' ');
          groupArgv.command(
            child,
            command.describe,
            (childArgv) => command.builder(childArgv).showHelpOnFail(false),
            async (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
              exitCode = await invokeHandler(command, argv, () => parseFailed) ?? exitCode;
            },
          );
        }
        return groupArgv;
      },
      () => undefined,
    );
  }
  parser.epilogue([
    '',
    'Resolved commands:',
    ...commands.map((command) => `  sdlc ${command.command}  ${command.describe}`),
  ].join('\n'));
  if (args.length === 0) {
    const help = await parser.getHelp();
    for (const line of help.replace(/^sdlc \[command\]/u, 'Usage: sdlc [options]').split('\n')) console.log(line);
  }
  else {
    const originalLog = console.log;
    const splitHelpOutput = args.includes('-h') || args.includes('--help');
    console.log = (...values: unknown[]) => {
      if (splitHelpOutput && values.length === 1 && typeof values[0] === 'string' && values[0].includes('\n')) {
        for (const line of values[0].split('\n')) originalLog(line);
      } else originalLog(...values);
    };
    const originalError = console.error;
    try {
      console.error = (...values: unknown[]) => {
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