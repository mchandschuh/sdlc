/**
 * WI-0302 discoverable command line: the sectioned root help, the `Did you mean` suggestion of an unknown command or
 * subcommand, and `sdlc completion bash|zsh`. Every test runs the CLI in process through `main` (the helpers of
 * tests/support/cli-command-fixture.ts) in a temporary repository with its own HOME, and compares against the command
 * modules that `discoverCliModules` finds, not against literals, except where the request states the literal.
 */
import { execFile } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SdlcCommandModule } from '../../src/cli/command-types.js';
import { createHelpCatalog } from '../../src/cli/help.js';
import {
  createCliRepository,
  discoverCliModules,
  removeCliFixture,
  repositorySnapshot,
  runCli,
  type CliFixture,
} from '../support/cli-command-fixture.js';
import { usageBlockOf } from '../support/cli-help-checks.js';

const execFileAsync = promisify(execFile);
const LONG = 300_000;

let fixture: CliFixture;
let modules: readonly SdlcCommandModule[];

beforeAll(async () => {
  fixture = await createCliRepository('sdlc-wi0302-');
  modules = await discoverCliModules();
}, LONG);

afterAll(async () => {
  await removeCliFixture(fixture);
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers

interface RootRow {
  readonly path: string;
  readonly summary: string;
}

/** The sections of a root help text: each title with its rows, a wrapped row joined to one summary. */
function rootSectionsOf(text: string): Array<{ readonly title: string; readonly rows: RootRow[] }> {
  const sections: Array<{ title: string; rows: RootRow[] }> = [];
  let inCommands = true;
  for (const line of text.split('\n')) {
    if (line === 'Options:') inCommands = false;
    if (!inCommands) continue;
    const heading = /^([A-Z][A-Za-z ]*):$/u.exec(line);
    if (heading) {
      sections.push({ title: heading[1]!, rows: [] });
      continue;
    }
    const row = /^ {2}sdlc (\S+) {2,}(.*)$/u.exec(line);
    if (row && sections.length > 0) sections.at(-1)!.rows.push({ path: row[1]!, summary: row[2]! });
    else if (/^ {3,}\S/u.test(line) && sections.length > 0 && sections.at(-1)!.rows.length > 0) {
      const last = sections.at(-1)!.rows.at(-1)!;
      sections.at(-1)!.rows[sections.at(-1)!.rows.length - 1] = { path: last.path, summary: `${last.summary} ${line.trim()}` };
    }
  }
  return sections;
}

function normalized(text: string): string {
  return text.split(/\s+/u).filter((word) => word.length > 0).join(' ');
}

/** The first paragraph after the usage block of a help text. */
function summaryOf(text: string): string {
  const usage = usageBlockOf(text)!;
  const rest = text.slice(usage.length).replace(/^\n+/u, '');
  return normalized(rest.split(/\n\s*\n/u, 1)[0]!);
}

/** The Levenshtein distance, computed here independently of the runner. */
function distance(left: string, right: string): number {
  const table = Array.from({ length: left.length + 1 }, (_row, index) => [index, ...new Array<number>(right.length).fill(0)]);
  for (let column = 1; column <= right.length; column += 1) table[0]![column] = column;
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      table[row]![column] = Math.min(
        table[row - 1]![column]! + 1,
        table[row]![column - 1]! + 1,
        table[row - 1]![column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
  }
  return table[left.length]![right.length]!;
}

function topLevelCommands(): string[] {
  return [...new Set(modules.map((module) => module.command.split(' ')[0]!))].sort();
}

function subcommandsOf(group: string): string[] {
  return [...new Set(modules.filter((module) => module.command.startsWith(`${group} `)).map((module) => module.command.split(' ')[1]!))].sort();
}

function documentedOptions(command: string): string[] {
  const module = modules.find((candidate) => candidate.command === command)!;
  return module.help?.kind === 'command' ? module.help.options.map((option) => `--${option.name}`) : [];
}

/** Run `sdlc <args>` in the fixture and return the code and both streams. */
async function run(args: readonly string[]): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const { code, stdout, stderr } = await runCli(fixture, args);
  return { code, stdout, stderr };
}

/** Every file below the fixture HOME, so that a command that wrote one is noticed. */
async function homeFiles(): Promise<string[]> {
  return (await readdir(fixture.home, { recursive: true })).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Root help

describe('WI-0302 root help sections', () => {
  // SDLC-TEST-CASE: WI-0302-10000000_TC-ROOT-SECTIONS
  it('WI-0302-10000000_TC-ROOT-SECTIONS lists every catalog command once in the sections Work, Setup, Inspect, Internal and Other, with unchanged summaries', async () => {
    const root = await run(['--help']);
    expect(root.code).toBe(0);
    const text = root.stdout.join('\n');
    const sections = rootSectionsOf(text);
    expect(sections.map((section) => section.title)).toEqual(['Work', 'Setup', 'Inspect', 'Internal', 'Other']);
    const paths = (title: string): string[] => sections.find((section) => section.title === title)!.rows.map((row) => row.path);
    expect(paths('Work')).toEqual(['question', 'task', 'work-item']);
    expect(paths('Setup')).toEqual(['bind', 'bootstrap', 'bundle', 'config', 'doctor', 'migrate', 'unbind', 'uninstall', 'use']);
    expect(paths('Inspect')).toEqual(['guidelines', 'ref', 'repository', 'stat', 'version']);
    expect(paths('Internal')).toEqual(['hook']);
    const named = new Set(['Work', 'Setup', 'Inspect', 'Internal'].flatMap(paths));
    expect(paths('Other')).toEqual(topLevelCommands().filter((command) => !named.has(command)));
    expect(paths('Other')).toContain('completion');
    const listed = sections.flatMap((section) => section.rows.map((row) => row.path));
    expect([...listed].sort()).toEqual(topLevelCommands());
    expect(new Set(listed).size).toBe(listed.length);
    for (const row of sections.flatMap((section) => section.rows)) {
      const own = await run([row.path, '--help']);
      expect(own.code).toBe(0);
      expect(normalized(row.summary), row.path).toBe(summaryOf(own.stdout.join('\n')));
    }
    expect(text).toContain('\nOptions:\n  -h, --help     Show this help.\n  -v, --version  Show the sdlc version.\n');
    expect(text.split('\n').at(-1)).toBe('Run "sdlc <command> --help" for the help of a command.');
  }, LONG);

  // SDLC-TEST-CASE: WI-0302-10000000_TC-ROOT-OTHER
  it('WI-0302-10000000_TC-ROOT-OTHER shows a command the table does not list once under Other and leaves the named sections as they are', () => {
    const module = (command: string): SdlcCommandModule => ({
      command,
      describe: `Synthetic ${command} command.`,
      builder: (argv) => argv,
      handler: () => 0,
    });
    const withExtra = rootSectionsOf(createHelpCatalog([module('work-item'), module('bind'), module('zeta')]).render('root'));
    const withoutExtra = rootSectionsOf(createHelpCatalog([module('work-item'), module('bind')]).render('root'));
    const section = (sections: typeof withExtra, title: string) => sections.find((candidate) => candidate.title === title);
    expect(withExtra.map((candidate) => candidate.title)).toEqual(['Work', 'Setup', 'Other']);
    expect(section(withExtra, 'Other')!.rows.map((row) => row.path)).toEqual(['zeta']);
    expect(withExtra.flatMap((candidate) => candidate.rows).filter((row) => row.path === 'zeta')).toHaveLength(1);
    expect(section(withExtra, 'Work')).toEqual(section(withoutExtra, 'Work'));
    expect(section(withExtra, 'Setup')).toEqual(section(withoutExtra, 'Setup'));
    expect(withoutExtra.map((candidate) => candidate.title)).toEqual(['Work', 'Setup']);
    for (const absent of ['task', 'hook']) {
      expect(withExtra.flatMap((candidate) => candidate.rows).map((row) => row.path)).not.toContain(absent);
      expect(withoutExtra.flatMap((candidate) => candidate.rows).map((row) => row.path)).not.toContain(absent);
    }
    expect(createHelpCatalog([module('work-item'), module('bind'), module('zeta')]).render('root').match(/sdlc zeta/gu)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Suggestions

describe('WI-0302 did you mean', () => {
  // SDLC-TEST-CASE: WI-0302-10000000_TC-SUGGEST-ONE
  it('WI-0302-10000000_TC-SUGGEST-ONE adds one Did you mean line to an unknown command or subcommand with a single near match and runs nothing', async () => {
    const closeTo = (word: string, names: readonly string[]): string[] => names.filter((name) => distance(word, name) <= 2);
    expect(closeTo('bnd', topLevelCommands())).toEqual(['bind']);
    expect(closeTo('work-itme', topLevelCommands())).toEqual(['work-item']);
    expect(closeTo('lst', subcommandsOf('work-item'))).toEqual(['list']);
    expect(closeTo('withdrw', subcommandsOf('work-item'))).toEqual(['withdraw']);
    const before = await repositorySnapshot(fixture);
    const runLine = 'Run "sdlc --help" to see available options.';
    const cases: Array<readonly [string[], string[]]> = [
      [['bnd'], ['Unknown option: bnd', runLine, 'Did you mean "bind"?']],
      [['work-itme', 'list'], ['Unknown arguments: work-itme, list', runLine, 'Did you mean "work-item"?']],
      [['work-item', 'lst'], ['Unknown option: lst', runLine, 'Did you mean "list"?']],
      [['work-item', 'withdrw', '--work-item', 'WI-0904'], ['Unknown arguments: work-item, workItem, withdrw', runLine, 'Did you mean "withdraw"?']],
    ];
    for (const [args, stderr] of cases) {
      const result = await run(args);
      expect(result, args.join(' ')).toEqual({ code: 2, stdout: [], stderr });
    }
    expect(await repositorySnapshot(fixture)).toEqual(before);
  }, LONG);

  // SDLC-TEST-CASE: WI-0302-10000000_TC-SUGGEST-NONE
  it('WI-0302-10000000_TC-SUGGEST-NONE prints no suggestion when no known command, or two or more, are within edit distance 2, or for an unknown option', async () => {
    const top = topLevelCommands();
    const within = (word: string, names: readonly string[]): number[] => names.map((name) => distance(word, name)).filter((value) => value <= 2).sort();
    const choose = (candidates: readonly string[], names: readonly string[], counts: readonly number[]): string => {
      const found = candidates.find((word) => !names.includes(word) && within(word, names).join() === counts.join());
      if (found === undefined) throw new Error(`none of ${candidates.join(', ')} has the distances ${counts.join(', ')} to the commands`);
      return found;
    };
    const far = choose(['zzzzzz', 'qqqqqqq', 'xxxxxxxx'], top, []);
    const farSubcommand = choose(['zzzzzz', 'qqqqqqq', 'xxxxxxxx'], subcommandsOf('work-item'), []);
    const tie = choose(['asd', 'tsd', 'sat', 'uas'], top, [2, 2]);
    const nearer = choose(['tsk', 'tak', 'ust'], top, [1, 2]);
    const runLine = 'Run "sdlc --help" to see available options.';
    const before = await repositorySnapshot(fixture);
    for (const args of [[far], ['work-item', farSubcommand], [tie], [nearer]]) {
      const result = await run(args);
      expect(result, args.join(' ')).toEqual({ code: 2, stdout: [], stderr: [`Unknown option: ${args.at(-1)!}`, runLine] });
    }
    expect(await run(['stat', '--pth'])).toEqual({ code: 1, stdout: [], stderr: ['Unknown option: --pth'] });
    expect(await repositorySnapshot(fixture)).toEqual(before);
  }, LONG);
});

// ---------------------------------------------------------------------------------------------------------------
// Completion

/** The candidates a sourced bash script offers for the given words (the last word is the one being completed). */
async function bashCandidates(script: string, words: readonly string[]): Promise<string[]> {
  const driver = [
    'source "$1"; shift',
    'fn="$(complete -p sdlc | sed -E \'s/.* -F ([^ ]+) .*/\\1/\')"',
    'COMP_WORDS=("$@"); COMP_CWORD=$(($# - 1)); COMP_LINE="$*"; COMP_POINT=${#COMP_LINE}',
    '"$fn"',
    'printf "%s\\n" "${COMPREPLY[@]}"',
  ].join('\n');
  const { stdout } = await execFileAsync('bash', ['-c', driver, 'bash', script, ...words], { encoding: 'utf8', cwd: fixture.parent, env: { PATH: process.env.PATH, HOME: fixture.home } });
  return stdout.split('\n').filter((line) => line.length > 0).sort();
}

/** The words of the `case` arm for `path` in the lookup function `fn` of a generated script. */
function armWords(script: string, fn: string, path: string): string[] {
  const start = script.indexOf(`${fn}() {`);
  const body = script.slice(start, script.indexOf('\n}\n', start));
  const arm = new RegExp(`^ {4}'${path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}'\\) printf '%s\\\\n' '([^']*)' ;;$`, 'mu').exec(body);
  return arm ? arm[1]!.split(' ').sort() : [];
}

describe('WI-0302 completion command', () => {
  // SDLC-TEST-CASE: WI-0302-10000000_TC-COMPLETION-BASH
  it('WI-0302-10000000_TC-COMPLETION-BASH prints a bash completion script of the running catalog that completes commands, subcommands and options and writes no file', async () => {
    const before = await repositorySnapshot(fixture);
    const homeBefore = await homeFiles();
    const result = await run(['completion', 'bash']);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(await repositorySnapshot(fixture)).toEqual(before);
    expect(await homeFiles()).toEqual(homeBefore);
    const scriptPath = join(fixture.parent, 'sdlc.bash');
    await mkdir(fixture.parent, { recursive: true });
    await writeFile(scriptPath, `${result.stdout.join('\n')}\n`, 'utf8');
    await execFileAsync('bash', ['-n', scriptPath]);
    const accepted = (command: string): string[] => [...documentedOptions(command), '--help', '--version'].sort();
    expect(await bashCandidates(scriptPath, ['sdlc', ''])).toEqual(topLevelCommands());
    expect(await bashCandidates(scriptPath, ['sdlc', 'work-item', ''])).toEqual(subcommandsOf('work-item'));
    expect(await bashCandidates(scriptPath, ['sdlc', 'bund'])).toEqual(['bundle']);
    for (const command of ['work-item list', 'bundle prune']) {
      const candidates = await bashCandidates(scriptPath, ['sdlc', ...command.split(' '), '--']);
      for (const option of documentedOptions(command)) expect(candidates, `${command} ${option}`).toContain(option);
      expect(candidates.filter((candidate) => !accepted(command).includes(candidate)), command).toEqual([]);
    }
    expect(documentedOptions('work-item list').length).toBeGreaterThan(0);
  }, LONG);

  // SDLC-TEST-CASE: WI-0302-10000000_TC-COMPLETION-ZSH
  it('WI-0302-10000000_TC-COMPLETION-ZSH prints a zsh completion script that names the commands, subcommands and options of the running catalog', async () => {
    const before = await repositorySnapshot(fixture);
    const homeBefore = await homeFiles();
    const result = await run(['completion', 'zsh']);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(await repositorySnapshot(fixture)).toEqual(before);
    expect(await homeFiles()).toEqual(homeBefore);
    const script = `${result.stdout.join('\n')}\n`;
    expect(script.split('\n')[0]).toBe('#compdef sdlc');
    expect(armWords(script, '_sdlc_names', '')).toEqual(topLevelCommands());
    expect(armWords(script, '_sdlc_names', 'work-item')).toEqual(subcommandsOf('work-item'));
    const options = armWords(script, '_sdlc_options', 'work-item list');
    for (const option of documentedOptions('work-item list')) expect(options).toContain(option);
    expect(documentedOptions('work-item list').length).toBeGreaterThan(0);
  }, LONG);

  // SDLC-TEST-CASE: WI-0302-10000000_TC-COMPLETION-ERRORS
  it('WI-0302-10000000_TC-COMPLETION-ERRORS exits 1 with one line naming bash and zsh and no output for no shell, an unknown shell or an extra argument', async () => {
    const before = await repositorySnapshot(fixture);
    for (const args of [['completion'], ['completion', 'fish'], ['completion', 'bash', 'zsh']]) {
      const result = await run(args);
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.stdout, args.join(' ')).toEqual([]);
      expect(result.stderr, args.join(' ')).toHaveLength(1);
      expect(result.stderr[0]).not.toContain('\n');
      expect(result.stderr[0]).toContain('bash');
      expect(result.stderr[0]).toContain('zsh');
    }
    expect(await repositorySnapshot(fixture)).toEqual(before);
  }, LONG);
});
