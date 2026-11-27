import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
// WI-0048 moved the response to v2; the classification fields are unchanged from v1.
const RESPONSE_SCHEMA = 'sdlc-cli-hook-precommit-test-case/v3/sdlc-cli-hook-precommit-test-case.schema.json';
const temporaryDirectories: string[] = [];
const originalCwd = process.cwd();

/** Fixture marker text is assembled from parts so this file contains only its own real trace markers. */
const PREFIX = ['/', '/', ' SDLC', '-TEST-CASE:'].join('');
const marker = (id: string, indent = ''): string => `${indent}${PREFIX} ${id}`;
const tc = (name: string): string => `WI-0099-10000000_TC-${name}`;

interface Report {
  readonly schema: string;
  readonly repositoryRoot: string;
  readonly baseCommit: string | null;
  readonly added: Array<{ testCaseId: string; path: string; line: number }>;
  readonly modified: Array<{ testCaseId: string; path: string; line: number; previousPath: string; previousLine: number }>;
  readonly deleted: Array<{ testCaseId: string; path: string; line: number }>;
  readonly malformed: Array<{ path: string; line: number; text: string }>;
  readonly skipped: Array<{ path: string; reason: string }>;
  readonly valid: boolean;
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

afterEach(async () => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

/** FIX-STAGED-REPO / FIX-UNBORN-REPO: a temporary repository with a local identity and no commits. */
async function repository(): Promise<string> {
  const root = await temporaryDirectory('sdlc-hook-test-case-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const [key, value] of [['user.name', 'hook tests'], ['user.email', 'hook-tests@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    await git(root, ['config', key!, value!]);
  }
  return root;
}

async function write(root: string, path: string, lines: readonly string[] | string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof lines === 'string' ? lines : `${lines.join('\n')}\n`);
}

async function commitFiles(root: string, files: Record<string, readonly string[]>): Promise<void> {
  for (const [path, lines] of Object.entries(files)) await write(root, path, lines);
  await git(root, ['add', '--all']);
  await git(root, ['commit', '--quiet', '-m', 'baseline']);
}

async function run(cwd: string, args: readonly string[]): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

async function report(cwd: string): Promise<Report> {
  const result = await run(cwd, ['hook', 'precommit', 'testCase', '--json']);
  const parsed = JSON.parse(result.stdout) as Report;
  // Since WI-0048 the exit code reflects correlation findings; these fixtures name undefined test cases.
  expect(result.code).toBe(parsed.valid ? 0 : 1);
  return parsed;
}

function ids(entries: ReadonlyArray<{ testCaseId: string }>): string[] {
  return entries.map((entry) => entry.testCaseId);
}

/** The MODIFIED-FILE-CHANGES fixture: A survives and moves, B is removed, C is added. */
async function stageModifiedFileChanges(root: string): Promise<void> {
  await commitFiles(root, { 'tests/a.test.ts': [marker(tc('A')), 'body', marker(tc('B'))] });
  await write(root, 'tests/a.test.ts', [marker(tc('A')), 'body changed', 'extra line', marker(tc('C'))]);
  await git(root, ['add', 'tests/a.test.ts']);
}

async function repositoryState(root: string): Promise<string[]> {
  return [await git(root, ['rev-parse', 'HEAD']), await git(root, ['ls-files', '--stage']), await git(root, ['status', '--porcelain'])];
}

describe('sdlc hook precommit testCase', () => {
  // SDLC-TEST-CASE: WI-0047-10000000_TC-HELP-LISTING
  it('lists the hook commands in root, hook, and hook precommit help', async () => {
    const root = await run(originalCwd, ['--help']);
    const hook = await run(originalCwd, ['hook', '--help']);
    const precommit = await run(originalCwd, ['hook', 'precommit', '--help']);

    expect([root.code, hook.code, precommit.code]).toEqual([0, 0, 0]);
    expect(root.stdout).toContain('sdlc hook');
    expect(hook.stdout).toContain('sdlc hook precommit');
    expect(precommit.stdout).toContain('sdlc hook precommit testCase');
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-BARE-GROUPS
  it('treats the bare hook groups as usage errors that run no check', async () => {
    const root = await repository();
    await write(root, 'tests/a.test.ts', [marker(tc('BARE'))]);
    await git(root, ['add', '--all']);

    const hook = await run(root, ['hook']);
    const precommit = await run(root, ['hook', 'precommit']);

    expect([hook.code, precommit.code]).toEqual([2, 2]);
    expect([hook.stdout, precommit.stdout]).toEqual(['', '']);
    expect(hook.stderr).toContain('precommit');
    expect(precommit.stderr).toContain('testCase');
    expect(`${hook.stderr}${precommit.stderr}`).not.toContain(tc('BARE'));
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-UNKNOWN-SUBCOMMANDS
  it.each([
    [['hook', 'bogus'], 'bogus'],
    [['hook', 'precommit', 'bogus'], 'bogus'],
    [['hook', 'precommit', 'testCase', 'extra'], 'extra'],
    [['hook', 'precommit', 'testCase', '--bogus'], '--bogus'],
  ] as const)('rejects %j with exit 2 and no listing', async (args, token) => {
    const root = await repository();
    await write(root, 'tests/a.test.ts', [marker(tc('UNKNOWN'))]);
    await git(root, ['add', '--all']);

    const result = await run(root, args);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(token);
    expect(result.stdout).not.toContain(tc('UNKNOWN'));
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-EXISTING-GROUPS-UNCHANGED
  it('keeps the exit codes of existing command groups', async () => {
    const results = [await run(originalCwd, ['task']), await run(originalCwd, ['work-item']), await run(originalCwd, ['task', 'bogus'])];
    expect(results.map((result) => result.code)).toEqual([0, 0, 2]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-MARKER-GRAMMAR
  it('recognizes every well-formed marker variant with its exact id and line', async () => {
    const root = await repository();
    await write(root, 'tests/grammar.test.ts', [
      marker(tc('PLAIN')),
      marker(tc('SPACES'), '    '),
      marker(tc('TAB'), '\t'),
      `${PREFIX}   ${tc('WIDE')}`,
      `${marker(tc('TRAILING'))}   `,
      `${marker(tc('CRLF'))}\r`,
    ]);
    await git(root, ['add', '--all']);

    const result = await report(root);

    expect(result.added).toEqual([
      { testCaseId: tc('PLAIN'), path: 'tests/grammar.test.ts', line: 1 },
      { testCaseId: tc('SPACES'), path: 'tests/grammar.test.ts', line: 2 },
      { testCaseId: tc('TAB'), path: 'tests/grammar.test.ts', line: 3 },
      { testCaseId: tc('WIDE'), path: 'tests/grammar.test.ts', line: 4 },
      { testCaseId: tc('TRAILING'), path: 'tests/grammar.test.ts', line: 5 },
      { testCaseId: tc('CRLF'), path: 'tests/grammar.test.ts', line: 6 },
    ]);
    expect(result.malformed).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-MALFORMED-MARKERS
  it('lists malformed markers separately from marker instances', async () => {
    const root = await repository();
    await commitFiles(root, { 'tests/corrupt.test.ts': [marker(tc('CORRUPT'))] });
    await write(root, 'tests/corrupt.test.ts', [`${PREFIX} ${tc('CORRUPT')}x!`]);
    await write(root, 'tests/malformed.test.ts', [
      PREFIX,
      `${PREFIX} TC-001`,
      `${PREFIX} wi-0099-10000000_tc-lower`,
      `${PREFIX} ${tc('ONE')} ${tc('TWO')}`,
      `${PREFIX} ${tc('TEXT')} trailing text`,
      marker(tc('GOOD')),
    ]);
    await git(root, ['add', '--all']);

    const result = await report(root);
    const text = await run(root, ['hook', 'precommit', 'testCase']);

    expect(result.malformed.map((entry) => [entry.path, entry.line])).toEqual([
      ['tests/corrupt.test.ts', 1],
      ['tests/malformed.test.ts', 1],
      ['tests/malformed.test.ts', 2],
      ['tests/malformed.test.ts', 3],
      ['tests/malformed.test.ts', 4],
      ['tests/malformed.test.ts', 5],
    ]);
    expect(ids(result.added)).toEqual([tc('GOOD')]);
    expect(result.modified).toEqual([]);
    expect(ids(result.deleted)).toEqual([tc('CORRUPT')]);
    // WI-0059: the fixture has no test-strategy task record, so the trace check is inactive and reports no finding.
    expect(text.code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-NON-MARKER-MENTIONS
  it('ignores mentions of the marker name that lack the anchored prefix', async () => {
    const root = await repository();
    await write(root, 'tests/mentions.test.ts', [
      `Prose mentioning SDLC-TEST-CASE: ${tc('PROSE')}`,
      `const value = '${PREFIX} ${tc('STRING')}';`,
      `# SDLC-TEST-CASE: ${tc('HASH')}`,
      `// SDLC-TEST-CASE ${tc('NOCOLON')}`,
      `// sdlc-test-case: ${tc('LOWER')}`,
    ]);
    await git(root, ['add', '--all']);

    const result = await report(root);

    expect([result.added, result.modified, result.deleted, result.malformed, result.skipped]).toEqual([[], [], [], [], []]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-ADDED-DELETED-FILES
  it('lists markers of new files as added and of deleted files as deleted', async () => {
    const root = await repository();
    await commitFiles(root, { 'tests/old.test.ts': ['header', marker(tc('OLD-1')), marker(tc('OLD-2'))] });
    await write(root, 'tests/new.test.ts', [marker(tc('NEW-1')), marker(tc('NEW-2'))]);
    await git(root, ['add', 'tests/new.test.ts']);
    await git(root, ['rm', '--quiet', 'tests/old.test.ts']);

    const result = await report(root);

    expect(result.added).toEqual([
      { testCaseId: tc('NEW-1'), path: 'tests/new.test.ts', line: 1 },
      { testCaseId: tc('NEW-2'), path: 'tests/new.test.ts', line: 2 },
    ]);
    expect(result.deleted).toEqual([
      { testCaseId: tc('OLD-1'), path: 'tests/old.test.ts', line: 2 },
      { testCaseId: tc('OLD-2'), path: 'tests/old.test.ts', line: 3 },
    ]);
    expect(result.modified).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-MODIFIED-FILE-CHANGES
  it('classifies added, deleted, and surviving markers in a content change', async () => {
    const root = await repository();
    await commitFiles(root, { 'tests/a.test.ts': ['first', marker(tc('A')), 'body', marker(tc('B'))] });
    await write(root, 'tests/a.test.ts', ['first', 'inserted', marker(tc('A')), 'body changed', marker(tc('C'))]);
    await git(root, ['add', 'tests/a.test.ts']);

    const result = await report(root);

    expect(result.added).toEqual([{ testCaseId: tc('C'), path: 'tests/a.test.ts', line: 5 }]);
    expect(result.deleted).toEqual([{ testCaseId: tc('B'), path: 'tests/a.test.ts', line: 4 }]);
    expect(result.modified).toEqual([{ testCaseId: tc('A'), path: 'tests/a.test.ts', line: 3, previousPath: 'tests/a.test.ts', previousLine: 2 }]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-DUPLICATE-OCCURRENCES
  it('counts duplicate occurrences per occurrence, paired in order', async () => {
    const root = await repository();
    await commitFiles(root, { 'tests/dup.test.ts': [marker(tc('D')), 'x', marker(tc('D'))] });

    await write(root, 'tests/dup.test.ts', [marker(tc('D')), 'x', marker(tc('D')), marker(tc('D'))]);
    await git(root, ['add', 'tests/dup.test.ts']);
    const grown = await report(root);
    expect(grown.modified.map((entry) => [entry.line, entry.previousLine])).toEqual([[1, 1], [3, 3]]);
    expect(grown.added).toEqual([{ testCaseId: tc('D'), path: 'tests/dup.test.ts', line: 4 }]);
    expect(grown.deleted).toEqual([]);

    await git(root, ['reset', '--quiet', '--hard']);
    await write(root, 'tests/dup.test.ts', ['x', marker(tc('D'))]);
    await git(root, ['add', 'tests/dup.test.ts']);
    const shrunk = await report(root);
    expect(shrunk.modified.map((entry) => [entry.line, entry.previousLine])).toEqual([[2, 1]]);
    expect(shrunk.deleted).toEqual([{ testCaseId: tc('D'), path: 'tests/dup.test.ts', line: 3 }]);
    expect(shrunk.added).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-RENAMES-AND-MODE
  it('detects renames independently of diff.renames and ignores mode-only changes', async () => {
    const root = await repository();
    await commitFiles(root, { 'tests/r.test.ts': [marker(tc('RENAMED'))], 'tests/m.test.ts': [marker(tc('MODE'))] });
    await git(root, ['mv', 'tests/r.test.ts', 'tests/renamed.test.ts']);
    await chmod(join(root, 'tests/m.test.ts'), 0o755);
    await git(root, ['add', 'tests/m.test.ts']);

    await git(root, ['config', 'diff.renames', 'false']);
    const withoutRenames = await report(root);
    await git(root, ['config', 'diff.renames', 'true']);
    const withRenames = await report(root);

    expect(withRenames).toEqual(withoutRenames);
    expect(withRenames.modified).toEqual([{ testCaseId: tc('RENAMED'), path: 'tests/renamed.test.ts', line: 1, previousPath: 'tests/r.test.ts', previousLine: 1 }]);
    expect(JSON.stringify(withRenames)).not.toContain('tests/m.test.ts');
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-STAGED-ONLY
  it('reads only the index, never unstaged or untracked content', async () => {
    const root = await repository();
    await commitFiles(root, { 'tests/a.test.ts': [marker(tc('A'))] });
    await write(root, 'tests/a.test.ts', [marker(tc('A')), marker(tc('B'))]);
    await write(root, 'tests/u.test.ts', [marker(tc('U'))]);

    const unstaged = await report(root);
    expect([unstaged.added, unstaged.modified, unstaged.deleted, unstaged.malformed, unstaged.skipped]).toEqual([[], [], [], [], []]);

    await write(root, 'tests/s.test.ts', [marker(tc('S'))]);
    await git(root, ['add', 'tests/s.test.ts']);
    await write(root, 'tests/s.test.ts', [marker(tc('S')), marker(tc('T'))]);
    const staged = await report(root);
    expect(ids(staged.added)).toEqual([tc('S')]);
    expect(JSON.stringify(staged)).not.toMatch(new RegExp(`${tc('B')}|${tc('T')}|${tc('U')}`, 'u'));
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-UNBORN-HEAD
  it('compares an unborn HEAD with the empty tree', async () => {
    const root = await repository();
    await write(root, 'tests/a.test.ts', [marker(tc('U1')), marker(tc('U2'))]);
    await git(root, ['add', '--all']);

    const result = await report(root);
    const text = await run(root, ['hook', 'precommit', 'testCase']);

    expect(ids(result.added)).toEqual([tc('U1'), tc('U2')]);
    expect(result.baseCommit).toBeNull();
    expect([result.modified, result.deleted, result.malformed, result.skipped]).toEqual([[], [], [], []]);
    // WI-0059: the fixture has no test-strategy task record, so the trace check is inactive and reports no finding.
    expect(text.code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-SKIPPED-ENTRIES
  it('skips binary, symlink, submodule, and unmerged entries', async () => {
    const root = await repository();
    await commitFiles(root, { 'README.md': ['fixture'] });
    await writeFile(join(root, 'binary.bin'), Buffer.concat([Buffer.from(`${marker(tc('BINARY'))}\n`), Buffer.from([0, 1, 2])]));
    await symlink(marker(tc('LINK')), join(root, 'link'));
    const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
    await git(root, ['add', 'binary.bin', 'link']);
    await git(root, ['update-index', '--add', '--cacheinfo', `160000,${head},vendor/sub`]);

    const result = await report(root);
    expect(result.skipped).toEqual([
      { path: 'binary.bin', reason: 'binary' },
      { path: 'link', reason: 'symlink' },
      { path: 'vendor/sub', reason: 'submodule' },
    ]);
    expect([result.added, result.modified, result.deleted, result.malformed]).toEqual([[], [], [], []]);

    const conflicted = await repository();
    await commitFiles(conflicted, { 'tests/c.test.ts': [marker(tc('BASE'))] });
    await git(conflicted, ['switch', '--quiet', '-c', 'other']);
    await commitFiles(conflicted, { 'tests/c.test.ts': [marker(tc('OTHER'))] });
    await git(conflicted, ['switch', '--quiet', 'master']);
    await commitFiles(conflicted, { 'tests/c.test.ts': [marker(tc('MASTER'))] });
    await expect(git(conflicted, ['merge', '--quiet', 'other'])).rejects.toThrow();

    const unmerged = await report(conflicted);
    expect(unmerged.skipped).toEqual([{ path: 'tests/c.test.ts', reason: 'unmerged' }]);
    expect([unmerged.added, unmerged.modified, unmerged.deleted, unmerged.malformed]).toEqual([[], [], [], []]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-JSON-SCHEMA
  it('emits reports that conform to the closed response schema, sorted deterministically', async () => {
    const schema = JSON.parse(await readFile(join(originalCwd, 'schemas', RESPONSE_SCHEMA), 'utf8')) as Record<string, unknown>;
    expect(schema.$id).toBe('https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v3');
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect((schema.examples as unknown[]).length).toBeGreaterThan(0);

    const empty = await repository();
    const modified = await repository();
    await stageModifiedFileChanges(modified);
    const mixed = await repository();
    await commitFiles(mixed, { 'README.md': ['fixture'] });
    for (const path of ['z.test.ts', 'm.test.ts', 'a.test.ts']) await write(mixed, path, [marker(tc(path.charAt(0).toUpperCase())), `${PREFIX} TC-BAD`]);
    await writeFile(join(mixed, 'b.bin'), Buffer.from([0, 0, 0]));
    await git(mixed, ['add', '--all']);

    const sorted = <T extends { path: string; line?: number; testCaseId?: string }>(entries: readonly T[]): T[] => [...entries].sort((left, right) => (
      left.path === right.path ? ((left.line ?? 0) - (right.line ?? 0)) || (left.testCaseId ?? '').localeCompare(right.testCaseId ?? '') : left.path < right.path ? -1 : 1
    ));
    for (const root of [empty, modified, mixed]) {
      const result = await report(root);
      await expect(validateAgainstSchema(RESPONSE_SCHEMA, result)).resolves.toEqual([]);
      for (const entries of [result.added, result.modified, result.deleted, result.malformed, result.skipped]) {
        expect(entries).toEqual(sorted(entries as Array<{ path: string; line?: number; testCaseId?: string }>));
      }
    }
    const mixedReport = await report(mixed);
    expect(mixedReport.added.map((entry) => entry.path)).toEqual(['a.test.ts', 'm.test.ts', 'z.test.ts']);
    expect(mixedReport.skipped).toEqual([{ path: 'b.bin', reason: 'binary' }]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-EMPTY-AND-MARKERLESS
  it('reports empty and marker-free staged sets, and one text line per entry', async () => {
    const root = await repository();
    await commitFiles(root, { 'README.md': ['fixture'] });
    const emptyText = await run(root, ['hook', 'precommit', 'testCase']);
    const emptyJson = await report(root);
    expect(emptyText).toEqual({ code: 0, stdout: 'No staged test-case marker changes.', stderr: '' });
    expect([emptyJson.added, emptyJson.modified, emptyJson.deleted, emptyJson.malformed, emptyJson.skipped]).toEqual([[], [], [], [], []]);

    await write(root, 'notes.txt', ['no markers here']);
    await write(root, 'README.md', ['fixture changed']);
    await git(root, ['add', '--all']);
    const markerless = await run(root, ['hook', 'precommit', 'testCase']);
    const markerlessJson = await report(root);
    expect(markerless.stdout).toBe('No staged test-case marker changes.');
    expect([markerlessJson.added, markerlessJson.modified, markerlessJson.deleted, markerlessJson.malformed, markerlessJson.skipped]).toEqual([[], [], [], [], []]);

    const populated = await repository();
    await stageModifiedFileChanges(populated);
    const text = await run(populated, ['hook', 'precommit', 'testCase']);
    // WI-0059: the fixture has no test-strategy task record, so the trace check is inactive and reports no finding.
    expect(text.code).toBe(0);
    expect(text.stdout.split('\n').slice(0, 3)).toEqual([
      `added ${tc('C')} tests/a.test.ts:4`,
      `modified ${tc('A')} tests/a.test.ts:1 (was tests/a.test.ts:1)`,
      `deleted ${tc('B')} tests/a.test.ts:3`,
    ]);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-OUTSIDE-REPOSITORY
  it('fails cleanly outside a Git repository', async () => {
    const outside = await temporaryDirectory('sdlc-hook-outside-');
    await expect(git(outside, ['rev-parse', '--show-toplevel'])).rejects.toThrow();

    for (const args of [['hook', 'precommit', 'testCase'], ['hook', 'precommit', 'testCase', '--json']]) {
      const result = await run(outside, args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('No Git repository found from path');
      expect(result.stdout).toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-READ-ONLY
  it('leaves HEAD, the index, and the working tree unchanged', async () => {
    const root = await repository();
    await stageModifiedFileChanges(root);
    await write(root, 'tests/a.test.ts', [marker(tc('A')), 'unstaged edit']);
    await write(root, 'untracked.test.ts', [marker(tc('UNTRACKED'))]);
    const before = await repositoryState(root);

    await run(root, ['hook', 'precommit', 'testCase', '--json']);
    await run(root, ['hook', 'precommit', 'testCase']);
    await run(root, ['hook', 'precommit', 'testCase', '--bogus']);
    await run(root, ['hook', 'precommit']);

    expect(await repositoryState(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-LINKED-WORKTREE
  it('reports the staged changes of the worktree it runs in', async () => {
    const main = await repository();
    await commitFiles(main, { 'README.md': ['fixture'] });
    const linkedParent = await temporaryDirectory('sdlc-hook-linked-');
    const linked = join(linkedParent, 'wt');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'wt', linked]);
    await write(main, 'tests/m.test.ts', [marker(tc('M'))]);
    await git(main, ['add', '--all']);
    await write(linked, 'tests/l.test.ts', [marker(tc('L'))]);
    await git(linked, ['add', '--all']);

    const fromLinked = await report(linked);
    const fromMain = await report(main);

    expect(ids(fromLinked.added)).toEqual([tc('L')]);
    expect(fromLinked.repositoryRoot).toBe(linked);
    expect(ids(fromMain.added)).toEqual([tc('M')]);
    expect(fromMain.repositoryRoot).toBe(main);
  });

  // SDLC-TEST-CASE: WI-0047-10000000_TC-SCOPE-BOUNDARIES
  it('keeps the new command and core module away from work-item records and hook dispatch', async () => {
    const sources = await Promise.all([
      'src/core/staged-test-case-markers.ts',
      'src/cli/commands/hook.command.ts',
      'src/cli/commands/hook/precommit.command.ts',
      'src/cli/commands/hook/precommit-test-case.command.ts',
    ].map((path) => readFile(join(originalCwd, path), 'utf8')));
    for (const source of sources) {
      expect(source).not.toContain('.docs');
      expect(source).not.toContain('git_hooks');
      expect(source).not.toMatch(/from '[^']*(?:work-item-validation|reference-resolution|discovery)\.js'/u);
    }
  });
});
