/**
 * WI-0326: the golden files of the root and of every command group hold one marker line per block of entries, and the
 * expected entries are built from the golden file of each listed path (tests/support/cli-help-listing.ts). The real
 * help is run in process in a temporary repository; the other cases use made-up golden files in a temporary directory.
 * No test reads the repository's own .docs data.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROOT_HELP_SECTIONS } from '../../src/cli/help.js';
import {
  PACKAGE_ROOT,
  commandGroups,
  createCliRepository,
  discoverCliModules,
  expandedCommandPaths,
  removeCliFixture,
  runCli,
  type CliFixture,
} from '../support/cli-command-fixture.js';
import { coverageFindings, goldenFileName, listedPaths } from '../support/cli-help-checks.js';
import { expectedListingHelp, listedBy, type ListingSection } from '../support/cli-help-listing.js';

const LONG = 300_000;
const GOLDEN_DIRECTORY = join(PACKAGE_ROOT, 'tests', 'fixtures', 'cli-help');
const MARKER = '{{commands}}';

let fixture: CliFixture;
let paths: readonly string[];
let groups: readonly string[];
const temporary: string[] = [];

beforeAll(async () => {
  const modules = (await discoverCliModules()).map((module) => module.command);
  paths = expandedCommandPaths(modules);
  groups = commandGroups(modules);
  fixture = await createCliRepository('sdlc-wi0326-');
}, LONG);

afterAll(async () => {
  await removeCliFixture(fixture);
  for (const directory of temporary) await rm(directory, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers

function readerOf(directory: string): (file: string) => Promise<string | undefined> {
  return (file) => readFile(join(directory, file), 'utf8').catch(() => undefined);
}

/** The exit code and streams of the help of a target. */
async function printedHelp(target: string): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const { code, stdout, stderr } = await runCli(fixture, target === 'root' ? ['--help'] : [...target.split(' '), '--help']);
  return { code, stdout, stderr };
}

/** The exact comparison of printed lines with an expected text, as tests/cli-help.test.ts makes it. */
function matches(stdout: readonly string[], expected: string): boolean {
  return `${stdout.join('\n')}\n` === expected;
}

/** A printed help with each run of entry lines, continuation lines included, replaced by one marker line. */
function withMarkers(lines: readonly string[]): string {
  const result: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (/^ {2}sdlc /u.test(line)) {
      if (!inBlock) result.push(MARKER);
      inBlock = true;
    } else if (!(inBlock && /^ {3,}\S/u.test(line))) {
      inBlock = false;
      result.push(line);
    }
  }
  return `${result.join('\n')}\n`;
}

async function syntheticDirectory(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-wi0326-golden-'));
  temporary.push(directory);
  for (const [name, content] of Object.entries(files)) await writeFile(join(directory, name), content, 'utf8');
  return directory;
}

/** The golden file of a made-up command with the given summary lines. */
function command(path: string, ...summary: string[]): string {
  return `Usage: sdlc ${path} [--json]\n\n${summary.join('\n')}\n\nOptions:\n  -h, --help  Show this help.\n`;
}

/** The golden file of a made-up group, and the expected help with these entry lines in place of its marker. */
function group(...entries: string[]): string {
  return `Usage: sdlc alpha <command> [options]\n\nThe alpha group.\n\nCommands:\n${entries.join('\n')}\n\nOptions:\n  -h, --help  Show this help.\n`;
}

async function hashes(directory: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const name of (await readdir(directory)).sort()) result.set(name, createHash('sha256').update(await readFile(join(directory, name))).digest('hex'));
  return result;
}

/** The files added, removed, or changed between two states of a directory. */
function writtenFiles(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name)).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Where the entries are not stored

describe('WI-0326 golden files of the root and the groups', () => {
  // SDLC-TEST-CASE: WI-0326-10000000_TC-NO-ENTRY-LINES
  it('WI-0326-10000000_TC-NO-ENTRY-LINES hold no entry line and one marker line in place of each block of entries', async () => {
    expect(groups).toContain('work-item');
    expect(groups).toContain('hook precommit');
    for (const target of ['root', ...groups]) {
      const golden = await readFile(join(GOLDEN_DIRECTORY, goldenFileName(target)), 'utf8');
      const lines = golden.split('\n');
      const listed = listedBy(target, paths, groups);
      expect(listed.length, target).toBeGreaterThan(0);
      for (const path of listed) {
        expect(lines.filter((line) => line === `  sdlc ${path}` || line.startsWith(`  sdlc ${path}  `)), `${target}: ${path}`).toEqual([]);
      }
      const printed = await printedHelp(target);
      expect(printed.code, target).toBe(0);
      expect(golden, target).toBe(withMarkers(printed.stdout));
      const headings = lines.filter((_line, index) => lines[index + 1] === MARKER);
      expect(lines.filter((line) => line === MARKER), target).toHaveLength(headings.length);
      expect(headings, target).toEqual(target === 'root' ? ['Work:', 'Setup:', 'Inspect:', 'Internal:', 'Other:'] : ['Commands:']);
    }
  }, LONG);
});

// ---------------------------------------------------------------------------------------------------------------
// Where the entries come from

const ONE = 'Do the first thing.';
const TWO = 'Do the second thing.';
const TWO_REWORDED = 'Do the second thing, and say at some length what the second thing is, which part of a repository it reads, '
  + 'which part it writes, what it prints when it has nothing to do, and how it ends when something is wrong.';

describe('WI-0326 expected entries', () => {
  // SDLC-TEST-CASE: WI-0326-10000000_TC-ENTRY-FROM-OWN-GOLDEN
  it('WI-0326-10000000_TC-ENTRY-FROM-OWN-GOLDEN follow an added command and a reworded summary, each written to its own golden file only', async () => {
    const files = {
      'alpha.txt': group(MARKER),
      'alpha-one.txt': command('alpha one', ONE),
      'alpha-two.txt': command('alpha two', TWO),
    };
    const changeA = async (directory: string): Promise<void> => writeFile(join(directory, 'alpha-longer-name.txt'), command('alpha longer-name', 'Do a third thing.'), 'utf8');
    const changeB = async (directory: string): Promise<void> => writeFile(join(directory, 'alpha-two.txt'), command('alpha two', TWO_REWORDED), 'utf8');
    const expected = async (directory: string, listed: readonly string[]): Promise<string> => {
      const golden = (await readFile(join(directory, 'alpha.txt'), 'utf8'));
      const result = await expectedListingHelp(golden, listed, readerOf(directory));
      expect(result.findings).toEqual([]);
      return result.text;
    };
    const two = ['alpha two', 'alpha one'];
    const three = ['alpha two', 'alpha one', 'alpha longer-name'];
    const applied = async (listed: readonly string[], ...changes: Array<(directory: string) => Promise<void>>): Promise<{ text: string; written: string[] }> => {
      const directory = await syntheticDirectory(files);
      const before = await hashes(directory);
      for (const change of changes) await change(directory);
      return { text: await expected(directory, listed), written: writtenFiles(before, await hashes(directory)) };
    };

    const before = await applied(two);
    const afterA = await applied(three, changeA);
    const afterB = await applied(two, changeB);
    const afterBoth = await applied(three, changeA, changeB);

    expect(before.text).toBe(group(
      '  sdlc alpha one  Do the first thing.',
      '  sdlc alpha two  Do the second thing.',
    ));
    expect(afterA.text).toBe(group(
      '  sdlc alpha longer-name  Do a third thing.',
      '  sdlc alpha one          Do the first thing.',
      '  sdlc alpha two          Do the second thing.',
    ));
    expect(afterB.text).toBe(group(
      '  sdlc alpha one  Do the first thing.',
      '  sdlc alpha two  Do the second thing, and say at some length what the second thing is, which part of a repository it',
      '                  reads, which part it writes, what it prints when it has nothing to do, and how it ends when something',
      '                  is wrong.',
    ));
    expect(afterBoth.text).toBe(group(
      '  sdlc alpha longer-name  Do a third thing.',
      '  sdlc alpha one          Do the first thing.',
      '  sdlc alpha two          Do the second thing, and say at some length what the second thing is, which part of a',
      '                          repository it reads, which part it writes, what it prints when it has nothing to do, and how',
      '                          it ends when something is wrong.',
    ));
    expect(afterA.written).toEqual(['alpha-longer-name.txt']);
    expect(afterB.written).toEqual(['alpha-two.txt']);
    expect(afterA.written.filter((file) => afterB.written.includes(file))).toEqual([]);
    expect(afterBoth.written).toEqual(['alpha-longer-name.txt', 'alpha-two.txt']);
  });

  // SDLC-TEST-CASE: WI-0326-10000000_TC-ROOT-SECTION-BLOCKS
  it('WI-0326-10000000_TC-ROOT-SECTION-BLOCKS lists each block of the root under its heading, an unnamed command under Other without a new root line, and reports a command no block lists', async () => {
    const sections: ListingSection[] = [{ title: 'Work', commands: ['walk', 'run'] }, { title: 'Setup', commands: ['configure'] }];
    const root = (...blocks: string[][]): string => `Usage: sdlc <command> [options]\n\n${blocks.map((block) => block.join('\n')).join('\n\n')}\n`;
    const golden = root(['Work:', MARKER], ['Setup:', MARKER], ['Other:', MARKER]);
    const directory = await syntheticDirectory({
      'run.txt': command('run', 'Run it.'),
      'walk.txt': command('walk', 'Walk it.'),
      'configure.txt': command('configure', 'Configure it.'),
      'zeta.txt': command('zeta', 'Zeta.'),
      'omega.txt': command('omega', 'Omega.'),
    });
    const build = (listed: readonly string[], text = golden) => expectedListingHelp(text, listed, readerOf(directory), sections);
    const expectedRoot = (...other: string[]): string => root(
      ['Work:', '  sdlc run        Run it.', '  sdlc walk       Walk it.'],
      ['Setup:', '  sdlc configure  Configure it.'],
      ['Other:', ...other],
    );

    expect(await build(['zeta', 'walk', 'configure', 'run'])).toEqual({ text: expectedRoot('  sdlc zeta       Zeta.'), findings: [] });
    // A further command the table does not name changes no line of the root golden file.
    expect(await build(['zeta', 'walk', 'omega', 'configure', 'run'])).toEqual({
      text: expectedRoot('  sdlc omega      Omega.', '  sdlc zeta       Zeta.'),
      findings: [],
    });
    expect((await build(['run', 'configure'], root(['Work:', MARKER]))).findings).toEqual([{ path: 'configure', file: 'configure.txt', rule: 'unlisted-path' }]);
    expect((await build(['run'], root(['Tools:', MARKER]))).findings).toEqual([
      { path: 'Tools:', file: '', rule: 'unknown-section' },
      { path: 'run', file: 'run.txt', rule: 'unlisted-path' },
    ]);
    expect((await build(['run'], root(['Work:', MARKER], ['Work:', MARKER]))).findings).toEqual([{ path: 'run', file: 'run.txt', rule: 'repeated-path' }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The printed help and the strictness of the comparison

describe('WI-0326 printed help', () => {
  // SDLC-TEST-CASE: WI-0326-10000000_TC-PRINTED-HELP-MATCHES-EXPECTED
  it('WI-0326-10000000_TC-PRINTED-HELP-MATCHES-EXPECTED prints for the root and every group exactly the expected help built from the golden files', async () => {
    for (const target of ['root', ...groups]) {
      const listed = listedBy(target, paths, groups);
      const golden = await readFile(join(GOLDEN_DIRECTORY, goldenFileName(target)), 'utf8');
      const expected = await expectedListingHelp(golden, listed, readerOf(GOLDEN_DIRECTORY), target === 'root' ? ROOT_HELP_SECTIONS : undefined);
      expect(expected.findings, target).toEqual([]);
      const printed = await printedHelp(target);
      expect([printed.code, printed.stderr], target).toEqual([0, []]);
      expect(`${printed.stdout.join('\n')}\n`, target).toBe(expected.text);
      expect(matches(printed.stdout, expected.text), target).toBe(true);
      expect([...listedPaths(expected.text)].sort(), target).toEqual([...listed].sort());
    }
    const support = await readFile(join(PACKAGE_ROOT, 'tests', 'support', 'cli-help-listing.ts'), 'utf8');
    const imports = [...support.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/gu)].map((match) => match[1]!);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((specifier) => specifier.includes('src/'))).toEqual([]);
  }, LONG);

  // SDLC-TEST-CASE: WI-0326-10000000_TC-EXPECTED-HELP-STRICT
  it('WI-0326-10000000_TC-EXPECTED-HELP-STRICT is a literal layout that a missing, extra, reordered, reworded, misaligned or overlong entry does not equal', async () => {
    const long = 'Do the fourth thing, with a summary that is long enough that it has to be wrapped onto a second line of the listing, '
      + 'at the summary column.';
    const directory = await syntheticDirectory({
      'alpha-one.txt': command('alpha one', ONE),
      // A summary that the command's own help wraps is one entry text.
      'alpha-two.txt': command('alpha two', 'Do the', 'second thing.'),
      'alpha-three.txt': command('alpha three', 'Do the third thing.'),
      'alpha-four-longest.txt': command('alpha four-longest', long),
    });
    const result = await expectedListingHelp(group(MARKER), ['alpha two', 'alpha three', 'alpha one', 'alpha four-longest'], readerOf(directory));
    const expected = group(
      '  sdlc alpha four-longest  Do the fourth thing, with a summary that is long enough that it has to be wrapped onto a',
      '                           second line of the listing, at the summary column.',
      '  sdlc alpha one           Do the first thing.',
      '  sdlc alpha three         Do the third thing.',
      '  sdlc alpha two           Do the second thing.',
    );
    expect(result).toEqual({ text: expected, findings: [] });
    expect(Math.max(...expected.split('\n').map((line) => line.length))).toBeLessThanOrEqual(120);

    const lines = expected.slice(0, -1).split('\n');
    const first = lines.indexOf('Commands:') + 1;
    const one = first + 2;
    const changed = (start: number, remove: number, ...insert: string[]): string[] => {
      const copy = [...lines];
      copy.splice(start, remove, ...insert);
      return copy;
    };
    const joined = `${lines[first]!} ${lines[first + 1]!.trim()}`;
    expect(joined.length).toBeGreaterThan(120);
    const defective: Readonly<Record<string, string[]>> = {
      missing: changed(one, 1),
      extra: changed(one, 0, '  sdlc alpha extra         Do an extra thing.'),
      reordered: changed(one, 2, lines[one + 1]!, lines[one]!),
      reworded: changed(one, 1, lines[one]!.replace('first', 'main')),
      misaligned: changed(one, 1, lines[one]!.replace('  Do the first', '   Do the first')),
      overlong: changed(first, 2, joined),
    };
    expect(matches(lines, result.text)).toBe(true);
    for (const [defect, copy] of Object.entries(defective)) expect(matches(copy, result.text), defect).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0326-10000000_TC-MISSING-GOLDEN-REPORTED
  it('WI-0326-10000000_TC-MISSING-GOLDEN-REPORTED reports a listed path without a golden file or a summary, and the coverage guard still reports missing and stale golden files', async () => {
    const directory = await syntheticDirectory({
      'alpha-one.txt': command('alpha one', ONE),
      'alpha-bare.txt': 'Usage: sdlc alpha bare [--json]\n',
      // A golden file that goes from the usage block to a section has no summary paragraph either.
      'alpha-mute.txt': 'Usage: sdlc alpha mute [--json]\n\nOptions:\n  -h, --help  Show this help.\n',
    });
    const result = await expectedListingHelp(group(MARKER), ['alpha one', 'alpha gone', 'alpha bare', 'alpha mute'], readerOf(directory));
    expect(result.findings).toEqual([
      { path: 'alpha bare', file: 'alpha-bare.txt', rule: 'no-summary-paragraph' },
      { path: 'alpha gone', file: 'alpha-gone.txt', rule: 'missing-golden-file' },
      { path: 'alpha mute', file: 'alpha-mute.txt', rule: 'no-summary-paragraph' },
    ]);
    // Each defective path keeps an entry, so the text equals no help that leaves it out.
    expect(listedPaths(result.text)).toEqual(['alpha bare', 'alpha gone', 'alpha mute', 'alpha one']);
    expect(result.text).not.toBe(group('  sdlc alpha one   Do the first thing.'));

    const findings = coverageFindings({
      helpTargets: ['alpha', 'alpha gone'],
      goldenFiles: ['alpha.txt', 'alpha-stale.txt'],
      modules: [],
      rows: [],
    });
    expect(findings).toEqual([
      { path: 'alpha gone', rule: 'missing-golden-file', detail: 'alpha-gone.txt' },
      { path: 'alpha-stale.txt', rule: 'stale-golden-file' },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// SKILL.md

describe('WI-0326 SKILL.md section 2', () => {
  // SDLC-TEST-CASE: WI-0326-10000000_TC-SKILL-SECTION-2
  it('WI-0326-10000000_TC-SKILL-SECTION-2 says where the group and root entry of a new command goes', async () => {
    const skill = await readFile(join(PACKAGE_ROOT, 'SKILL.md'), 'utf8');
    const start = skill.indexOf('\n## 2. ');
    const end = skill.indexOf('\n## 3. ');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const normalized = (text: string): string => text.split(/\s+/u).join(' ');
    const section = normalized(skill.slice(start, end));
    const elsewhere = normalized(`${skill.slice(0, start)} ${skill.slice(end)}`);
    const standard = section.slice(section.indexOf('### Command help standard'));
    const clauses = [
      'A new command adds its own golden help file and no line to the golden file of its group or of the root',
      'the entry of a command in the help of its group and of the root is expected from the summary of the command\'s own golden file',
      'Adding a group adds the golden file of the group and no line to the root\'s golden file',
      'Changing a command\'s summary changes only that command\'s golden file, except for a subcommand of a command',
    ];
    for (const clause of clauses) {
      expect(standard, clause).toContain(clause);
      expect(elsewhere, clause).not.toContain(clause);
    }
    for (const existing of [
      'Every command declares its help once, as help metadata',
      'A new command also needs a golden help file under `tests/fixtures/cli-help/`',
      'characterization rows, captured literals and parser entry in a contribution file of its own',
      'Without them the coverage guard in `tests/cli-help.test.ts` fails',
    ]) expect(standard, existing).toContain(existing);
  });
});
