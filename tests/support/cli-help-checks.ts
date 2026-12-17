/**
 * WI-0060 help checks: pure functions over help metadata, rendered help text, parser configurations, and coverage
 * indexes. tests/cli-help.test.ts runs them over the discovered commands and over synthetic descriptors. This file
 * statically imports only modules present at the implementation base (type imports are erased).
 */
import type { CommandHelp, HelpOption, SdlcCommandHelp } from '../../src/cli/command-types.js';
import type { ParserConfiguration } from './cli-command-fixture.js';

export interface HelpFinding {
  readonly path: string;
  readonly rule: string;
  readonly detail?: string;
}

/** Fragments that only yargs-generated help contains. */
export const YARGS_FRAGMENTS: readonly string[] = ['[boolean]', '[string]', '[number]', '[required]', '[default:', 'Show version number', 'Resolved commands:', 'Positionals:'];

/** The longest line a help text may contain. */
export const MAX_LINE = 120;

/** The golden file name of a help target: `root`, a group, an expanded path, or a parameterized module. */
export function goldenFileName(path: string): string {
  return `${path.replace(/<([^>]+)>/gu, '$1').split(' ').join('-')}.txt`;
}

// ---------------------------------------------------------------------------------------------------------------
// Metadata

export interface MetadataEntry {
  readonly path: string;
  /** `command` for an expanded path, `group` for a facade group. */
  readonly kind: 'command' | 'group';
  readonly help: SdlcCommandHelp | undefined;
}

const GROUP_COMMANDS_SUMMARY = /^\S+ commands\.?$/u;

/** Report entries that lack metadata, have an empty, duplicated, or `<group> commands` summary, no example, or no exit status. */
export function metadataFindings(entries: readonly MetadataEntry[]): HelpFinding[] {
  const findings: HelpFinding[] = [];
  const summaries = new Map<string, string[]>();
  for (const entry of entries) {
    const summary = entry.help?.summary?.trim() ?? '';
    if (summary.length > 0) summaries.set(summary, [...(summaries.get(summary) ?? []), entry.path]);
  }
  for (const entry of entries) {
    const help = entry.help;
    if (!help || (entry.kind === 'group') !== (help.kind === 'group')) {
      findings.push({ path: entry.path, rule: 'missing-metadata' });
      continue;
    }
    const summary = help.summary?.trim() ?? '';
    const group = entry.path.split(' ').slice(0, -1).join(' ');
    if (summary.length === 0) findings.push({ path: entry.path, rule: 'empty-summary' });
    else if ((summaries.get(summary) ?? [entry.path])[0] !== entry.path) findings.push({ path: entry.path, rule: 'duplicate-summary', detail: summary });
    else if (GROUP_COMMANDS_SUMMARY.test(summary) || (group.length > 0 && summary.replace(/\.$/u, '') === `${group} commands`)) {
      findings.push({ path: entry.path, rule: 'group-commands-summary', detail: summary });
    }
    if (help.kind === 'command') {
      if (help.examples.length === 0) findings.push({ path: entry.path, rule: 'no-example' });
      if (help.exitStatuses.length === 0) findings.push({ path: entry.path, rule: 'no-exit-status' });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------
// Sections of a rendered help text

/** The lines of a named section (`Options:`), up to the next blank line. */
export function sectionLines(text: string, heading: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) return [];
  const end = lines.indexOf('', start);
  return lines.slice(start + 1, end === -1 ? lines.length : end);
}

/** The usage block: the line starting `Usage: sdlc ` and its continuation lines (two or more leading spaces). */
export function usageBlockOf(text: string): string | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('Usage: sdlc '));
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && /^ {2,}\S/u.test(lines[end]!)) end += 1;
  return lines.slice(start, end).join('\n');
}

/** The first column of a two-column section, continuation lines skipped. */
function labels(lines: readonly string[]): string[] {
  return lines.filter((line) => /^ {2}\S/u.test(line)).map((line) => line.trim().split(/ {2,}/u)[0]!);
}

/** The titled sections of the root help in order (WI-0302), which replace its one `Commands:` section. */
export const ROOT_SECTION_HEADINGS: readonly string[] = ['Work:', 'Setup:', 'Inspect:', 'Internal:', 'Other:'];

/** The command paths a `Commands:` section, or every titled section of the root help, lists. */
export function listedPaths(text: string): string[] {
  const lines = ['Commands:', ...ROOT_SECTION_HEADINGS].flatMap((heading) => sectionLines(text, heading));
  return labels(lines).map((label) => label.replace(/^sdlc /u, ''));
}

/** The exit codes an `Exit status:` section documents. */
export function documentedExitCodes(text: string): number[] {
  return labels(sectionLines(text, 'Exit status:')).map(Number);
}

/** The examples an `Examples:` section lists. */
export function examplesOf(text: string): string[] {
  return sectionLines(text, 'Examples:').map((line) => line.trim());
}

/** Report a section-order violation: command help needs Options, Examples, and Exit status in that order. */
export function sectionOrderFindings(path: string, text: string, kind: 'command' | 'group'): HelpFinding[] {
  const lines = text.split('\n');
  const headings = lines.filter((line) => /^[A-Z][A-Za-z ]+:$/u.test(line));
  if (path === 'root') {
    // The root help lists its commands in titled sections: the named ones in order, Other only when it has a row, then Options.
    const sections = headings.filter((heading) => ROOT_SECTION_HEADINGS.includes(heading));
    const expectedSections = ROOT_SECTION_HEADINGS.filter((heading) => sections.includes(heading));
    const ordered = sections.join('|') === expectedSections.join('|') && sections.length > 0;
    if (!ordered || headings.join('|') !== [...sections, 'Options:'].join('|')) return [{ path, rule: 'section-order', detail: headings.join(' ') }];
    return [];
  }
  const expected = kind === 'group' ? ['Commands:', 'Options:'] : ['Options:', 'Examples:', 'Exit status:'];
  const present = headings.filter((heading) => expected.includes(heading) || heading === 'Commands:');
  const order = present.filter((heading) => expected.includes(heading));
  if (order.join('|') !== expected.join('|')) return [{ path, rule: 'section-order', detail: headings.join(' ') }];
  return [];
}

// ---------------------------------------------------------------------------------------------------------------
// Options

function optionLabel(option: HelpOption): string {
  return option.type === 'boolean' ? `--${option.name}` : `--${option.name} <${option.placeholder ?? option.name}>`;
}

/**
 * Compare the documented options of a path with the options its parser registers and with its rendered help:
 * documented-not-registered, registered-not-documented, type and default mismatches, a rendered option without its
 * placeholder or default marker, and a synopsis that omits a documented option.
 */
export function optionDriftFindings(path: string, registered: ParserConfiguration, help: CommandHelp, text: string): HelpFinding[] {
  const findings: HelpFinding[] = [];
  const documented = new Map(help.options.map((option) => [option.name, option]));
  const standard = new Set(['help', 'version']);
  for (const name of documented.keys()) {
    if (!registered.keys.includes(name)) findings.push({ path, rule: 'documented-not-registered', detail: `--${name}` });
  }
  for (const key of registered.keys) {
    if (!documented.has(key) && !standard.has(key)) findings.push({ path, rule: 'registered-not-documented', detail: `--${key}` });
  }
  for (const [key, aliases] of Object.entries(registered.aliases)) {
    const expected = key === 'help' ? ['h'] : key === 'version' ? ['v'] : [];
    if (aliases.join(',') !== expected.join(',')) findings.push({ path, rule: 'registered-not-documented', detail: `aliases of --${key}: ${aliases.join(',')}` });
  }
  for (const [name, option] of documented) {
    if (!registered.keys.includes(name)) continue;
    if (registered.types[name] !== option.type) findings.push({ path, rule: 'type-mismatch', detail: `--${name}: ${option.type} != ${registered.types[name]}` });
    const registeredDefault = Object.prototype.hasOwnProperty.call(registered.defaults, name) ? registered.defaults[name] : undefined;
    if (registeredDefault !== option.default) findings.push({ path, rule: 'default-mismatch', detail: `--${name}: ${String(option.default)} != ${String(registeredDefault)}` });
    const demanded = registered.demanded.includes(name);
    if (demanded !== (option.demandOption === true)) findings.push({ path, rule: 'demand-mismatch', detail: `--${name}` });
  }
  const optionLines = sectionLines(text, 'Options:');
  const rendered = new Set(labels(optionLines));
  for (const option of help.options) {
    if (!rendered.has(optionLabel(option))) findings.push({ path, rule: 'rendered-option', detail: optionLabel(option) });
    else if (option.default !== undefined) {
      const index = optionLines.findIndex((line) => labels([line])[0] === optionLabel(option));
      let block = optionLines[index]!;
      for (let next = index + 1; next < optionLines.length && !/^ {2}\S/u.test(optionLines[next]!); next += 1) block += ` ${optionLines[next]!.trim()}`;
      if (!block.includes(`Default: ${String(option.default)}.`)) findings.push({ path, rule: 'rendered-default', detail: `--${option.name}` });
    }
  }
  for (const label of ['-h, --help', '-v, --version']) if (!rendered.has(label)) findings.push({ path, rule: 'rendered-option', detail: label });
  const usage = usageBlockOf(text) ?? '';
  for (const option of help.options) {
    if (!new RegExp(`(^|[\\s[(|])--${option.name}(?=$|[\\s\\]).|])`, 'u').test(usage)) findings.push({ path, rule: 'synopsis-omission', detail: `--${option.name}` });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------
// Examples

/** Report an example that does not start with `sdlc <path>`, uses an undocumented option, or omits a required option. */
export function exampleFindings(path: string, help: CommandHelp, examples: readonly string[] = help.examples): HelpFinding[] {
  const findings: HelpFinding[] = [];
  const pathTokens = path.split(' ');
  const documented = new Set(help.options.map((option) => option.name));
  for (const example of examples) {
    const tokens = example.match(/'[^']*'|"[^"]*"|\S+/gu) ?? [];
    const head = tokens.slice(1, 1 + pathTokens.length);
    const pathMatches = tokens[0] === 'sdlc'
      && head.length === pathTokens.length
      && pathTokens.every((token, index) => token.startsWith('<') ? !head[index]!.startsWith('-') : head[index] === token);
    if (!pathMatches) {
      findings.push({ path, rule: 'example-path', detail: example });
      continue;
    }
    const options = tokens.slice(1 + pathTokens.length).filter((token) => token.startsWith('--')).map((token) => token.slice(2).split('=')[0]!);
    for (const option of options) if (!documented.has(option)) findings.push({ path, rule: 'example-undocumented-option', detail: `${example}: --${option}` });
    for (const option of help.options) {
      if ((option.required || option.demandOption) && !options.includes(option.name)) findings.push({ path, rule: 'example-missing-required', detail: `${example}: --${option.name}` });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------
// Listings and coverage

/** Compare a help listing with the expected paths: one finding per missing and per extra path. */
export function listingFindings(path: string, listed: readonly string[], expected: readonly string[]): HelpFinding[] {
  return [
    ...expected.filter((entry) => !listed.includes(entry)).map((entry) => ({ path, rule: 'listing-missing', detail: entry })),
    ...listed.filter((entry) => !expected.includes(entry)).map((entry) => ({ path, rule: 'listing-extra', detail: entry })),
  ];
}

export interface CoverageIndex {
  /** Help targets that need a golden file: `root`, groups, and expanded paths. */
  readonly helpTargets: readonly string[];
  /** The golden file names present. */
  readonly goldenFiles: readonly string[];
  /** The discovered modules. */
  readonly modules: readonly string[];
  /** The module and path of every characterization row. */
  readonly rows: ReadonlyArray<{ readonly module: string; readonly path: string }>;
}

/**
 * Report a help target without a golden file, a golden file for no target, a module without characterization
 * rows, and a row whose module or path is not discovered.
 */
export function coverageFindings(index: CoverageIndex): HelpFinding[] {
  const findings: HelpFinding[] = [];
  const golden = new Set(index.goldenFiles);
  const targets = new Map(index.helpTargets.map((target) => [goldenFileName(target), target]));
  for (const [file, target] of targets) if (!golden.has(file)) findings.push({ path: target, rule: 'missing-golden-file', detail: file });
  for (const file of index.goldenFiles) if (!targets.has(file)) findings.push({ path: file, rule: 'stale-golden-file' });
  for (const module of index.modules) if (!index.rows.some((row) => row.module === module)) findings.push({ path: module, rule: 'module-without-rows' });
  const knownPaths = new Set([...index.helpTargets, ...index.modules]);
  for (const row of index.rows) {
    if (!index.modules.includes(row.module) || !knownPaths.has(row.path)) findings.push({ path: row.path, rule: 'row-for-undiscovered-path', detail: row.module });
  }
  return findings;
}

/** Report literal occurrences of `needle` in the scanned files, except in the allowed paths. */
export function literalReferenceFindings(files: ReadonlyArray<{ readonly path: string; readonly content: string }>, needle: string, allowed: readonly string[]): HelpFinding[] {
  return files.filter((file) => !allowed.includes(file.path) && file.content.includes(needle)).map((file) => ({ path: file.path, rule: 'literal-reference' }));
}

/** Report an ANSI escape, a tab, trailing whitespace, or a line longer than MAX_LINE. */
export function plainTextFindings(path: string, text: string): HelpFinding[] {
  const findings: HelpFinding[] = [];
  if (text.includes('\u001b')) findings.push({ path, rule: 'ansi-escape' });
  if (text.includes('\t')) findings.push({ path, rule: 'tab' });
  text.split('\n').forEach((line, index) => {
    if (/\s$/u.test(line)) findings.push({ path, rule: 'trailing-whitespace', detail: `line ${index + 1}` });
    if (line.length > MAX_LINE) findings.push({ path, rule: 'long-line', detail: `line ${index + 1}: ${line.length}` });
  });
  return findings;
}
