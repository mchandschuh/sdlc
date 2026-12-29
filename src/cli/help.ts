/**
 * The sdlc help renderer. Every help text (root, group, and command help) and every usage block a command prints
 * on an error path is rendered here from the help metadata its command module declares. Rendering is
 * deterministic and does not depend on the terminal: no width lookup, no ANSI escapes, no tabs, no trailing
 * whitespace, and no line longer than MAX_HELP_WIDTH characters.
 *
 * yargs keeps parsing, validating, and dispatching, and still decides when help is requested; the runner tags each
 * yargs command context with a help request marker and prints the help rendered here instead of yargs' own text.
 */
import type { Argv } from 'yargs';
import type { CommandHelp, HelpOption, SdlcCommandArguments, SdlcCommandModule } from './command-types.js';

/** The longest line any help text contains. */
export const MAX_HELP_WIDTH = 120;
/** The help path of `sdlc` itself. */
export const ROOT_HELP_PATH = 'root';

const INDENT = '  ';
const COLUMN_GAP = '  ';
const USAGE_PREFIX = 'Usage: sdlc';
const CONTINUATION_INDENT = '       ';
const CLOSING_LINE = 'Run "sdlc <command> --help" for the help of a command.';
const ROOT_SUMMARY = 'Plan, start, inspect, and validate sdlc work items and their task records in a Git repository. The sdlc that runs is chosen by the repository\'s binding, .sdlc/binding.json, which names a bundle or a local checkout; without one it is the bundle that `sdlc use` selected.';

/** Summaries of the groups that are not command modules. A facade group declares its own summary. */
const GROUP_SUMMARIES: Readonly<Record<string, string>> = {
  bundle: 'Install, pack, prune and list the bundles in the sdlc home.',
  config: 'Show the effective sdlc configuration and which layer supplied each value.',
  guidelines: 'Validate and show the repository guidelines.',
  question: 'List, show, ask, answer, resolve, and withdraw the questions of the human-questions inbox.',
  ref: 'Validate, resolve, and migrate sdlc references.',
  release: 'Compute the next release version and check the release gates.',
  repository: 'Inspect Git repositories and the repositories registered with sdlc.',
  skill: 'Link the SKILL.md of the bound bundle into skill directories, and show whether the links are current.',
  task: 'List, order, select, validate, and read the task records of a work item.',
  'work-item': 'Create, list, select, classify, start, summarize, trace, validate, and read work items.',
};

/** One titled section of the root help and the top-level commands it lists. */
export interface RootHelpSection {
  readonly title: string;
  readonly commands: readonly string[];
}

/**
 * The sections of the root help, in order (WI-0302). This table is the only place that assigns a top-level command
 * to a section; a command it does not list, and the catalog may hold one, is shown under the final section Other,
 * so a new command is never hidden. A name here that the catalog does not hold is not shown.
 */
export const ROOT_HELP_SECTIONS: readonly RootHelpSection[] = [
  { title: 'Work', commands: ['work-item', 'task', 'question'] },
  { title: 'Setup', commands: ['bind', 'bootstrap', 'bundle', 'config', 'doctor', 'migrate', 'uninstall', 'unbind', 'use'] },
  { title: 'Inspect', commands: ['guidelines', 'ref', 'repository', 'stat', 'version'] },
  { title: 'Internal', commands: ['hook'] },
];

/** The title of the final root help section, which holds every command that ROOT_HELP_SECTIONS does not list. */
export const ROOT_OTHER_SECTION = 'Other';

/** The help and version options every parser registers. */
const STANDARD_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['-h, --help', 'Show this help.'],
  ['-v, --version', 'Show the sdlc version.'],
];

// ---------------------------------------------------------------------------------------------------------------
// Help requests

/** The prefix of the yargs usage string that tags a command context with its help path. */
export const HELP_REQUEST_MARKER = '\u0001sdlc-help:';

/** The yargs usage string of a command context: yargs prints it first when it shows help for that context. */
export function helpRequestUsage(path: string): string {
  return `${HELP_REQUEST_MARKER}${path}`;
}

/**
 * The help path of a yargs help text whose context was tagged with helpRequestUsage(), if any. yargs joins every
 * usage string set in one context, so the last marker names the innermost context.
 */
export function helpRequestPath(text: string): string | undefined {
  const index = text.lastIndexOf(HELP_REQUEST_MARKER);
  if (index === -1) return undefined;
  return text.slice(index + HELP_REQUEST_MARKER.length).split('\n', 1)[0]!.trim();
}

// ---------------------------------------------------------------------------------------------------------------
// Option registration

/** Register the documented options of a command with yargs: name, type, default, demandOption, and global only. */
export function registerDocumentedOptions(argv: Argv<SdlcCommandArguments>, options: readonly HelpOption[]): Argv<SdlcCommandArguments> {
  let registered = argv;
  for (const option of options) {
    registered = registered.option(option.name, {
      type: option.type,
      ...(option.default !== undefined ? { default: option.default } : {}),
      ...(option.demandOption ? { demandOption: true } : {}),
      ...(option.global === false ? { global: false } : {}),
    });
  }
  return registered;
}

// ---------------------------------------------------------------------------------------------------------------
// Text layout

/** Break text into lines of at most `width` characters at spaces; a word longer than `width` keeps its own line. */
export function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/u).filter((part) => part.length > 0)) {
    if (line.length === 0) line = word;
    else if (line.length + 1 + word.length <= width) line = `${line} ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

/** Two aligned columns, one group of lines for each row: labels on the left, wrapped text on the right. */
function twoColumnRows(rows: ReadonlyArray<readonly [string, string]>): string[][] {
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  const column = INDENT.length + labelWidth + COLUMN_GAP.length;
  const textWidth = MAX_HELP_WIDTH - column;
  return rows.map(([label, text]) => {
    const wrapped = wrapWords(text, textWidth);
    if (wrapped.length === 0) return [`${INDENT}${label}`];
    return [
      `${INDENT}${label.padEnd(labelWidth)}${COLUMN_GAP}${wrapped[0]}`,
      ...wrapped.slice(1).map((continuation) => `${' '.repeat(column)}${continuation}`),
    ];
  });
}

/** Two aligned columns: labels on the left, wrapped text on the right. */
function twoColumns(rows: ReadonlyArray<readonly [string, string]>): string[] {
  return twoColumnRows(rows).flat();
}

/** Split a synopsis into tokens at spaces outside `[...]`, `(...)`, and `<...>`. */
export function synopsisTokens(synopsis: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let token = '';
  for (const character of synopsis.trim()) {
    if ('[(<'.includes(character)) depth += 1;
    if (')]>'.includes(character)) depth -= 1;
    if (character === ' ' && depth === 0) {
      if (token.length > 0) tokens.push(token);
      token = '';
    } else token += character;
  }
  if (token.length > 0) tokens.push(token);
  return tokens;
}

/** The synopsis token of one option: `--name <placeholder>`, bracketed unless the option is always required. */
export function optionSynopsisToken(option: HelpOption): string {
  const token = option.type === 'boolean' ? `--${option.name}` : `--${option.name} <${option.placeholder ?? option.name}>`;
  if (option.required || option.demandOption) return token;
  return `[${token}]${option.repeatable ? '...' : ''}`;
}

/** The synopsis of a command: its declared synopsis, or one token per documented option in declaration order. */
export function commandSynopsis(help: CommandHelp): string[] {
  return help.synopsis !== undefined ? synopsisTokens(help.synopsis) : help.options.map(optionSynopsisToken);
}

/** A usage block: `Usage: sdlc <path> <tokens>`, wrapped between tokens onto indented continuation lines. */
function usageBlock(path: string, tokens: readonly string[]): string {
  const lines: string[] = [];
  let line = path.length > 0 ? `${USAGE_PREFIX} ${path}` : USAGE_PREFIX;
  for (const token of tokens) {
    if (line.length + 1 + token.length <= MAX_HELP_WIDTH || line.trim().length === 0) line = `${line} ${token}`;
    else {
      lines.push(line);
      line = `${CONTINUATION_INDENT}${token}`;
    }
  }
  lines.push(line);
  return lines.join('\n');
}

/** The usage block of a command, as its help shows it and as its error paths print it. */
export function renderUsage(help: CommandHelp): string {
  return usageBlock(help.path, commandSynopsis(help));
}

function optionLabel(option: HelpOption): string {
  return option.type === 'boolean' ? `--${option.name}` : `--${option.name} <${option.placeholder ?? option.name}>`;
}

function optionText(option: HelpOption): string {
  const markers: string[] = [];
  if (option.required || option.demandOption) markers.push('Required.');
  else if (option.requiredWhen) markers.push(`Required when ${option.requiredWhen}.`);
  if (option.repeatable) markers.push('Repeatable.');
  if (option.default !== undefined) markers.push(`Default: ${String(option.default)}.`);
  return [option.description, ...markers].join(' ');
}

interface ListingEntry {
  readonly path: string;
  readonly summary: string;
}

function commandsSection(entries: readonly ListingEntry[]): string[] {
  return ['Commands:', ...twoColumns(entries.map((entry) => [`sdlc ${entry.path}`, entry.summary] as const))];
}

/** The root listing split into the sections of ROOT_HELP_SECTIONS and Other; a section without an entry is dropped. */
function rootSections(entries: readonly ListingEntry[]): Array<{ readonly title: string; readonly entries: readonly ListingEntry[] }> {
  const named = new Set(ROOT_HELP_SECTIONS.flatMap((section) => section.commands));
  const byPath = (left: ListingEntry, right: ListingEntry): number => left.path.localeCompare(right.path);
  return [
    ...ROOT_HELP_SECTIONS.map((section) => ({ title: section.title, entries: entries.filter((entry) => section.commands.includes(entry.path)).sort(byPath) })),
    { title: ROOT_OTHER_SECTION, entries: entries.filter((entry) => !named.has(entry.path)).sort(byPath) },
  ].filter((section) => section.entries.length > 0);
}

/** The titled sections of the root help; the rows of every section share the label width of the whole listing. */
function rootCommandsSections(entries: readonly ListingEntry[]): string[][] {
  const rows = new Map(entries.map((entry, index) => [entry.path, index] as const));
  const laidOut = twoColumnRows(entries.map((entry) => [`sdlc ${entry.path}`, entry.summary] as const));
  return rootSections(entries).map((section) => [`${section.title}:`, ...section.entries.flatMap((entry) => laidOut[rows.get(entry.path)!]!)]);
}

function standardOptionsSection(): string[] {
  return ['Options:', ...twoColumns(STANDARD_OPTIONS)];
}

function paragraphs(summary: string, description: readonly string[] = []): string[] {
  const lines: string[] = [];
  for (const [index, paragraph] of [summary, ...description].entries()) {
    if (index > 0) lines.push('');
    lines.push(...wrapWords(paragraph, MAX_HELP_WIDTH));
  }
  return lines;
}

function joinSections(sections: ReadonlyArray<readonly string[]>): string {
  return sections.filter((section) => section.length > 0).map((section) => section.join('\n')).join('\n\n');
}

/** Command help: usage, summary and description, Commands (when the path has subcommands), Options, Examples, Exit status. */
export function renderCommandHelp(help: CommandHelp, subcommands: readonly ListingEntry[] = []): string {
  const options = twoColumns([
    ...help.options.map((option) => [optionLabel(option), optionText(option)] as const),
    ...STANDARD_OPTIONS,
  ]);
  return joinSections([
    [renderUsage(help)],
    paragraphs(help.summary, help.description),
    subcommands.length > 0 ? commandsSection(subcommands) : [],
    ['Options:', ...options],
    help.examples.length > 0 ? ['Examples:', ...help.examples.map((example) => `${INDENT}${example}`)] : [],
    help.exitStatuses.length > 0
      ? ['Exit status:', ...twoColumns(help.exitStatuses.map((status) => [String(status.code), status.description] as const))]
      : [],
  ]);
}

/** Root or group help: usage, summary, Commands, Options, and the closing line. */
export function renderGroupHelp(path: string, summary: string, entries: readonly ListingEntry[]): string {
  return joinSections([
    [usageBlock(path === ROOT_HELP_PATH ? '' : path, ['<command>', '[options]'])],
    paragraphs(summary),
    ...(path === ROOT_HELP_PATH ? rootCommandsSections(entries) : [commandsSection(entries)]),
    standardOptionsSection(),
    [CLOSING_LINE],
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// Catalog of the discovered commands

/** The help of every discovered command path and group, resolved and rendered by path. */
export interface HelpCatalog {
  /** Command help by path: every discovered command path other than a facade group. */
  readonly commands: ReadonlyMap<string, CommandHelp>;
  /** Group summaries by path, facade groups included. */
  readonly groups: ReadonlyMap<string, string>;
  /** The entries root (`root`) or group help lists, or the subcommands of a command path. */
  listing(path: string): ListingEntry[];
  /** The help text of a path, group, or `root`. */
  render(path: string): string;
}

/** The help a module declares, or one built from its command string and description when it declares none. */
function moduleCommandHelp(module: SdlcCommandModule): CommandHelp {
  if (module.help?.kind === 'command') return module.help;
  return { kind: 'command', path: module.command, summary: module.describe, options: [], examples: [], exitStatuses: [] };
}

/** Build the help catalog of the discovered command modules. */
export function createHelpCatalog(modules: readonly SdlcCommandModule[]): HelpCatalog {
  const commands = new Map<string, CommandHelp>();
  const groups = new Map<string, string>();
  const listed = new Set<string>();
  for (const module of modules) {
    if (module.help?.kind === 'group') {
      groups.set(module.command, module.help.summary);
      continue;
    }
    commands.set(module.command, moduleCommandHelp(module));
    listed.add(module.command);
  }
  for (const module of modules) {
    const literal = module.command.split(/\s+/u).slice(0, -1);
    for (let length = 1; length <= literal.length; length += 1) {
      const group = literal.slice(0, length).join(' ');
      if (!groups.has(group) && !commands.has(group)) groups.set(group, GROUP_SUMMARIES[group] ?? `The ${group} command group of sdlc.`);
    }
  }
  const entries = (): ListingEntry[] => [
    ...[...listed].map((path) => ({ path, summary: commands.get(path)!.summary })),
    ...[...groups].map(([path, summary]) => ({ path, summary })),
  ].sort((left, right) => left.path.localeCompare(right.path));
  const listing = (path: string): ListingEntry[] => {
    if (path === ROOT_HELP_PATH) return entries().filter((entry) => !entry.path.includes(' '));
    return entries().filter((entry) => entry.path.startsWith(`${path} `));
  };
  const render = (path: string): string => {
    if (path === ROOT_HELP_PATH) return renderGroupHelp(ROOT_HELP_PATH, ROOT_SUMMARY, listing(ROOT_HELP_PATH));
    const command = commands.get(path);
    if (command) return renderCommandHelp(command, listing(path));
    const group = groups.get(path);
    if (group !== undefined) return renderGroupHelp(path, group, listing(path));
    return renderGroupHelp(ROOT_HELP_PATH, ROOT_SUMMARY, listing(ROOT_HELP_PATH));
  };
  return { commands, groups, listing, render };
}
