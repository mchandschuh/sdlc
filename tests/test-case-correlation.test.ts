import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverCommands } from '../src/cli/command-discovery.js';

const execFileAsync = promisify(execFile);
const SCHEMA_V1 = 'sdlc-cli-hook-precommit-test-case/v1/sdlc-cli-hook-precommit-test-case.schema.json';
const SCHEMA_V2 = 'sdlc-cli-hook-precommit-test-case/v2/sdlc-cli-hook-precommit-test-case.schema.json';
const SCHEMA_V3 = 'sdlc-cli-hook-precommit-test-case/v3/sdlc-cli-hook-precommit-test-case.schema.json';
const temporaryDirectories: string[] = [];
// WI-0209: time limit of the selective command module loading tests, sized from the slowest duration of its listed test in full-suite runs that other
// full-suite runs overlap (at least 10 times that duration), the approach WI-0104 and WI-0106 use. The tests start many
// git and node processes, and a shared CPU stretches them several times over their unloaded duration.
const SELECTIVE_LOADING_TEST_TIME_LIMIT_MS = 120_000;
const originalCwd = process.cwd();

/** Fixture marker text is assembled from parts so this file contains only its own real trace markers. */
const PREFIX = ['/', '/', ' SDLC', '-TEST-CASE:'].join('');
const marker = (id: string): string => `${PREFIX} ${id}`;
const STRATEGY = 'WI-0001-10000000';
const tc = (name: string, task = STRATEGY): string => `${task}_TC-${name}`;
const STRATEGY_PATH = `.docs/work-items/WI-0001/steps/${STRATEGY}-test-strategy.yaml`;

interface Finding {
  readonly code: string;
  readonly testCaseId: string | null;
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
  readonly remediation: string;
}

interface Report {
  readonly schema: string;
  readonly valid: boolean;
  readonly findings: Finding[];
  readonly added: Array<{ testCaseId: string; path: string; line: number }>;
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

/** FIX-CORRELATION-REPO: a temporary repository; task records are written here, never copied from the live repository. */
async function repository(): Promise<string> {
  const root = await temporaryDirectory('sdlc-correlation-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const [key, value] of [['user.name', 'correlation tests'], ['user.email', 'correlation-tests@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    await git(root, ['config', key!, value!]);
  }
  await write(root, 'README.md', ['fixture']);
  return root;
}

async function write(root: string, path: string, content: readonly string[] | string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === 'string' ? content : `${content.join('\n')}\n`);
}

/** A minimal task-envelope record carrying the fields correlation reads. */
function taskRecord(taskUid: string, taskType: string, testCases: readonly string[], required: readonly string[] = testCases): string {
  return YAML.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: taskUid.replace(/-[0-9]{8}$/u, ''),
    taskUid,
    taskType,
    task: { status: 'complete', result: { status: 'defined', testCases: testCases.map((id) => ({ id, title: id })), minimumRequiredTestCaseRefs: required } },
  });
}

async function strategy(root: string, testCases: readonly string[], required?: readonly string[]): Promise<void> {
  await write(root, STRATEGY_PATH, taskRecord(STRATEGY, 'test-strategy', testCases, required));
}

async function commitAll(root: string): Promise<void> {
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
    return { code: await main(args), stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

async function check(root: string): Promise<Report & { readonly code: number }> {
  const result = await run(root, ['hook', 'precommit', 'testCase', '--json']);
  const report = JSON.parse(result.stdout) as Report;
  expect(result.code).toBe(report.valid ? 0 : 1);
  return { ...report, code: result.code };
}

const codes = (report: Report): string[] => report.findings.map((finding) => finding.code);

describe('sdlc hook precommit testCase correlation', () => {
  // SDLC-TEST-CASE: WI-0048-10000000_TC-CORRELATED-MARKERS
  it('accepts markers that each name one defined test case', async () => {
    const root = await repository();
    await strategy(root, [tc('A'), tc('B')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [marker(tc('A')), 'it()', marker(tc('B')), 'it()']);
    await git(root, ['add', '--all']);

    const report = await check(root);
    const text = await run(root, ['hook', 'precommit', 'testCase']);

    expect(report.valid).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.added.map((entry) => entry.testCaseId)).toEqual([tc('A'), tc('B')]);
    expect(text.code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-UNDEFINED-TARGETS
  it('reports markers whose work item, task, or test case does not exist', async () => {
    const root = await repository();
    await strategy(root, [tc('A')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [
      marker('WI-0002-10000000_TC-NO-WORK-ITEM'),
      marker('WI-0001-90000000_TC-NO-TASK'),
      marker(tc('NO-CASE')),
    ]);
    await git(root, ['add', '--all']);

    const report = await check(root);

    expect(report.code).toBe(1);
    expect(report.findings.map((finding) => [finding.code, finding.testCaseId, finding.path, finding.line])).toEqual([
      ['TEST_CASE_UNDEFINED', 'WI-0002-10000000_TC-NO-WORK-ITEM', 'tests/a.test.ts', 1],
      ['TEST_CASE_UNDEFINED', 'WI-0001-90000000_TC-NO-TASK', 'tests/a.test.ts', 2],
      ['TEST_CASE_UNDEFINED', tc('NO-CASE'), 'tests/a.test.ts', 3],
    ]);
    for (const finding of report.findings) expect(finding.remediation.length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-NON-STRATEGY-TASK
  it('reports markers naming a task that is not a test-strategy task', async () => {
    const root = await repository();
    // WI-0059: a test-strategy task must exist for the trace check to be active in a repository.
    await strategy(root, [tc('A')]);
    await write(root, '.docs/work-items/WI-0001/steps/WI-0001-20000000-implementation.yaml', taskRecord('WI-0001-20000000', 'implementation', ['WI-0001-20000000_TC-X']));
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [marker('WI-0001-20000000_TC-X')]);
    await git(root, ['add', '--all']);

    const report = await check(root);

    expect(codes(report)).toEqual(['TEST_CASE_UNDEFINED']);
    expect(report.findings[0]!.testCaseId).toBe('WI-0001-20000000_TC-X');
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-AMBIGUOUS-DEFINITION
  it('reports markers naming a test case defined twice', async () => {
    const root = await repository();
    await strategy(root, [tc('D'), tc('D')], [tc('D')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [marker(tc('D'))]);
    await git(root, ['add', '--all']);

    const report = await check(root);

    expect(report.findings.map((finding) => [finding.code, finding.path, finding.line])).toEqual([['TEST_CASE_AMBIGUOUS', 'tests/a.test.ts', 1]]);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-INDEX-DEFINITIONS
  it('reads definitions from the index, not the working tree', async () => {
    const root = await repository();
    await strategy(root, [tc('A')]);
    await commitAll(root);
    await strategy(root, [tc('A'), tc('N')]);
    await write(root, 'tests/n.test.ts', [marker(tc('N'))]);
    await git(root, ['add', 'tests/n.test.ts']);

    const unstaged = await check(root);
    expect(unstaged.findings.map((finding) => [finding.code, finding.testCaseId])).toEqual([['TEST_CASE_UNDEFINED', tc('N')]]);

    await git(root, ['add', STRATEGY_PATH]);
    const staged = await check(root);
    expect(staged.valid).toBe(true);
    expect(staged.code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-DUPLICATE-MARKERS
  it('reports duplicate markers within a file and across files', async () => {
    const root = await repository();
    await strategy(root, [tc('A'), tc('B')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [marker(tc('A')), 'it()', marker(tc('A'))]);
    await git(root, ['add', '--all']);
    const withinFile = await check(root);
    expect(withinFile.findings.map((finding) => [finding.code, finding.path, finding.line])).toEqual([['DUPLICATE_MARKER', 'tests/a.test.ts', 1]]);
    expect(withinFile.findings[0]!.message).toContain('tests/a.test.ts:1, tests/a.test.ts:3');

    await git(root, ['reset', '--quiet', '--hard']);
    await write(root, 'tests/b.test.ts', [marker(tc('B'))]);
    await commitAll(root);
    await write(root, 'tests/c.test.ts', [marker(tc('B'))]);
    await git(root, ['add', '--all']);
    const acrossFiles = await check(root);
    expect(codes(acrossFiles)).toEqual(['DUPLICATE_MARKER']);
    expect(acrossFiles.findings[0]!.message).toContain('tests/b.test.ts:1, tests/c.test.ts:1');
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-UNTOUCHED-SCOPE
  it('ignores problems in identifiers the staged changes do not touch', async () => {
    const root = await repository();
    await strategy(root, [tc('A'), tc('DUP'), tc('OK')]);
    await write(root, 'tests/legacy.test.ts', [marker('WI-0009-10000000_TC-LEGACY'), marker(tc('DUP')), marker(tc('DUP'))]);
    await commitAll(root);

    await write(root, 'README.md', ['fixture changed']);
    await git(root, ['add', '--all']);
    const unrelated = await check(root);
    expect(unrelated.valid).toBe(true);

    await write(root, 'tests/ok.test.ts', [marker(tc('OK'))]);
    await git(root, ['add', '--all']);
    const correct = await check(root);
    expect(correct.valid).toBe(true);
    expect(correct.findings).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-REQUIRED-MARKER-REMOVED
  it('reports removal of the only marker of a required test case', async () => {
    const root = await repository();
    await strategy(root, [tc('R')], [tc('R')]);
    await write(root, 'tests/r.test.ts', ['header', marker(tc('R')), 'it()']);
    await commitAll(root);
    await write(root, 'tests/r.test.ts', ['header', 'it()']);
    await git(root, ['add', '--all']);

    const report = await check(root);

    expect(report.findings.map((finding) => [finding.code, finding.testCaseId, finding.path, finding.line])).toEqual([
      ['REQUIRED_MARKER_REMOVED', tc('R'), 'tests/r.test.ts', 2],
    ]);
    expect(report.findings[0]!.message).toContain(STRATEGY);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-MARKER-MOVED-OR-RETIRED
  it('accepts moving a marker and retiring a marker with its definition', async () => {
    const root = await repository();
    await strategy(root, [tc('R'), tc('KEEP')], [tc('R'), tc('KEEP')]);
    await write(root, 'tests/r.test.ts', [marker(tc('R')), 'it()']);
    await write(root, 'tests/keep.test.ts', [marker(tc('KEEP'))]);
    await commitAll(root);

    await write(root, 'tests/r.test.ts', ['it()']);
    await write(root, 'tests/moved.test.ts', [marker(tc('R'))]);
    await git(root, ['add', '--all']);
    expect((await check(root)).valid).toBe(true);

    await git(root, ['reset', '--quiet', '--hard']);
    await git(root, ['clean', '--quiet', '-fd']);
    await write(root, 'tests/r.test.ts', ['it()']);
    await strategy(root, [tc('KEEP')], [tc('KEEP')]);
    await git(root, ['add', '--all']);
    const retired = await check(root);
    expect(retired.valid).toBe(true);
    expect(retired.code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-MARKER-ORPHANED
  it('reports markers left behind when a definition is removed', async () => {
    const root = await repository();
    await strategy(root, [tc('O'), tc('KEEP')], [tc('KEEP')]);
    await write(root, 'tests/o.test.ts', ['header', marker(tc('O'))]);
    await commitAll(root);
    await strategy(root, [tc('KEEP')], [tc('KEEP')]);
    await git(root, ['add', '--all']);

    const report = await check(root);

    expect(report.findings.map((finding) => [finding.code, finding.testCaseId, finding.path, finding.line])).toEqual([
      ['MARKER_ORPHANED', tc('O'), 'tests/o.test.ts', 2],
    ]);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-MALFORMED-FINDINGS
  it('reports malformed markers as findings', async () => {
    const root = await repository();
    await strategy(root, [tc('A')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [`${PREFIX} TC-001`, marker(tc('A'))]);
    await git(root, ['add', '--all']);

    const report = await check(root);

    expect(report.findings.map((finding) => [finding.code, finding.testCaseId, finding.path, finding.line])).toEqual([['MALFORMED_MARKER', null, 'tests/a.test.ts', 1]]);
    expect(report.findings[0]!.message).toContain('TC-001');
    expect(report.valid).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-JSON-SCHEMA-V2
  it('emits v2 reports that conform to the closed schema', async () => {
    const v1 = JSON.parse(await readFile(join(originalCwd, 'schemas', SCHEMA_V1), 'utf8')) as { properties: Record<string, unknown> };
    const v2 = JSON.parse(await readFile(join(originalCwd, 'schemas', SCHEMA_V2), 'utf8')) as { $id: string; additionalProperties: boolean; examples: unknown[]; properties: Record<string, unknown> };
    expect(v2.$id).toBe('https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v2');
    expect(v2.additionalProperties).toBe(false);
    expect(v2.examples.length).toBeGreaterThan(0);
    for (const property of Object.keys(v1.properties)) expect(Object.keys(v2.properties)).toContain(property);

    const valid = await repository();
    await strategy(valid, [tc('A')]);
    await commitAll(valid);
    await write(valid, 'tests/a.test.ts', [marker(tc('A'))]);
    await git(valid, ['add', '--all']);

    const every = await repository();
    await strategy(every, [tc('R'), tc('O'), tc('D'), tc('D'), tc('DUP')], [tc('R')]);
    await write(every, 'tests/r.test.ts', [marker(tc('R'))]);
    await write(every, 'tests/o.test.ts', [marker(tc('O'))]);
    await write(every, 'tests/dup.test.ts', [marker(tc('DUP'))]);
    await commitAll(every);
    await strategy(every, [tc('R'), tc('D'), tc('D'), tc('DUP')], [tc('R')]);
    await write(every, 'tests/r.test.ts', ['removed']);
    await write(every, 'tests/z.test.ts', [marker(tc('UNDEFINED')), marker(tc('D')), marker(tc('DUP')), `${PREFIX} bad`]);
    await git(every, ['add', '--all']);

    const validReport = await check(valid);
    const everyReport = await check(every);
    // WI-0059 superseded v2 as the emitted response with v3, which adds REQUIRED_MARKER_MISSING.
    expect(validReport.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v3');
    expect(new Set(codes(everyReport))).toEqual(new Set(['TEST_CASE_UNDEFINED', 'TEST_CASE_AMBIGUOUS', 'DUPLICATE_MARKER', 'REQUIRED_MARKER_REMOVED', 'MARKER_ORPHANED', 'MALFORMED_MARKER']));
    for (const report of [validReport, everyReport]) {
      const { code: _code, ...body } = report;
      await expect(validateAgainstSchema(SCHEMA_V3, body)).resolves.toEqual([]);
      const sorted = [...report.findings].sort((left, right) => (
        left.path !== right.path ? (left.path < right.path ? -1 : 1)
          : (left.line ?? 0) !== (right.line ?? 0) ? (left.line ?? 0) - (right.line ?? 0)
            : left.code !== right.code ? (left.code < right.code ? -1 : 1)
              : (left.testCaseId ?? '').localeCompare(right.testCaseId ?? '')
      ));
      expect(report.findings).toEqual(sorted);
    }
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-TEXT-OUTPUT
  it('prints findings in the text form', async () => {
    const empty = await repository();
    await commitAll(empty);
    expect(await run(empty, ['hook', 'precommit', 'testCase'])).toEqual({ code: 0, stdout: 'No staged test-case marker changes.', stderr: '' });

    const root = await repository();
    await strategy(root, [tc('A')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [marker(tc('A'))]);
    await git(root, ['add', '--all']);
    expect((await run(root, ['hook', 'precommit', 'testCase'])).stdout).toBe(`added ${tc('A')} tests/a.test.ts:1`);

    await write(root, 'tests/b.test.ts', [marker(tc('B')), `${PREFIX} bad`]);
    await git(root, ['add', '--all']);
    const findings = await run(root, ['hook', 'precommit', 'testCase']);
    const lines = findings.stdout.split('\n');
    expect(findings.code).toBe(1);
    expect(lines.slice(0, 3)).toEqual([
      `added ${tc('A')} tests/a.test.ts:1`,
      `added ${tc('B')} tests/b.test.ts:1`,
      `malformed tests/b.test.ts:2 ${PREFIX} bad`,
    ]);
    expect(lines.slice(3).map((line) => line.split(' ').slice(0, 4).join(' '))).toEqual([
      `finding TEST_CASE_UNDEFINED ${tc('B')} tests/b.test.ts:1`,
      'finding MALFORMED_MARKER tests/b.test.ts:2 Malformed',
    ]);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-EXIT-CODES
  it('returns 0, 1, and 2 deterministically', async () => {
    const root = await repository();
    await strategy(root, [tc('A')]);
    await commitAll(root);
    await write(root, 'tests/a.test.ts', [marker(tc('A'))]);
    await git(root, ['add', '--all']);
    expect((await run(root, ['hook', 'precommit', 'testCase'])).code).toBe(0);

    await write(root, 'tests/b.test.ts', [marker(tc('UNDEFINED'))]);
    await git(root, ['add', '--all']);
    expect((await run(root, ['hook', 'precommit', 'testCase'])).code).toBe(1);

    const outside = await temporaryDirectory('sdlc-correlation-outside-');
    await expect(git(outside, ['rev-parse', '--show-toplevel'])).rejects.toThrow();
    const notRepository = await run(outside, ['hook', 'precommit', 'testCase', '--json']);
    expect(notRepository.code).toBe(1);
    expect(notRepository.stderr).toContain('No Git repository found from path');
    expect(notRepository.stdout).toBe('');

    expect((await run(root, ['hook', 'precommit', 'testCase', '--bogus'])).code).toBe(2);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-READ-ONLY
  it('leaves HEAD, the index, and the working tree unchanged', async () => {
    const root = await repository();
    await strategy(root, [tc('A')]);
    await write(root, 'tests/a.test.ts', [marker(tc('A'))]);
    await commitAll(root);
    await write(root, 'tests/b.test.ts', [marker(tc('UNDEFINED'))]);
    await git(root, ['add', '--all']);
    await write(root, 'tests/a.test.ts', [marker(tc('A')), 'unstaged edit']);
    await write(root, 'untracked.test.ts', [marker(tc('A'))]);
    const state = async (): Promise<string[]> => [await git(root, ['rev-parse', 'HEAD']), await git(root, ['ls-files', '--stage']), await git(root, ['status', '--porcelain'])];
    const before = await state();

    await run(root, ['hook', 'precommit', 'testCase', '--json']);
    await run(root, ['hook', 'precommit', 'testCase']);

    expect(await state()).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0048-10000000_TC-SCOPE-BOUNDARIES
  it('keeps the correlation away from validation contracts and reached from the hook only through the CLI', async () => {
    const correlation = await readFile(join(originalCwd, 'src/core/test-case-correlation.ts'), 'utf8');
    const hooks = await readFile(join(originalCwd, 'scripts/git_hooks.mjs'), 'utf8');
    expect(correlation).not.toMatch(/from '[^']*(?:work-item-validation|reference-resolution)\.js'/u);
    // WI-0059 superseded the CLI-only boundary: the pre-commit dispatch now runs the command as a CLI process.
    expect(hooks).toContain("[cliPath, 'hook', 'precommit', 'testCase']");
    expect(hooks).not.toMatch(/import[^;]*test-case-correlation/u);
  });
});

describe('WI-0089 selective command module loading', { timeout: SELECTIVE_LOADING_TEST_TIME_LIMIT_MS }, () => {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const cliPath = join(packageRoot, 'bin', 'cli.js');
  const builtCommandRoot = join(packageRoot, 'dist', 'cli', 'commands');

  /** Records every file module the started process loads, by any route (import, dynamic import, or require). */
  const RECORDER = [
    "import { appendFileSync } from 'node:fs';",
    "import { registerHooks } from 'node:module';",
    'const log = process.env.SDLC_WI0089_MODULE_LOG;',
    'registerHooks({',
    '  load(url, context, nextLoad) {',
    "    if (log && url.startsWith('file:')) appendFileSync(log, `${url}\\n`);",
    '    return nextLoad(url, context);',
    '  },',
    '});',
  ].join('\n');

  /** Every `*.command.js` module of the built CLI, relative to dist/cli/commands with `/` separators. */
  async function builtCommandModules(): Promise<string[]> {
    const entries = await readdir(builtCommandRoot, { recursive: true });
    return entries.map((entry) => entry.split('\\').join('/')).filter((entry) => entry.endsWith('.command.js')).sort();
  }

  /** FIX-BUILT-CLI: start bin/cli.js in `cwd` and return the command modules the process imported. */
  async function importedCommandModules(cwd: string, scratch: string, args: readonly string[]): Promise<string[]> {
    const recorder = join(scratch, 'recorder.mjs');
    const log = join(scratch, `modules-${args.join('_').replace(/[^A-Za-z0-9_-]/gu, '')}.log`);
    await writeFile(recorder, `${RECORDER}\n`);
    await writeFile(log, '');
    const env = { ...process.env, HOME: scratch, SDLC_WI0089_MODULE_LOG: log };
    delete env.SDLC_CONFIG;
    try {
      await execFileAsync(process.execPath, ['--import', pathToFileURL(recorder).href, cliPath, ...args], { cwd, env, encoding: 'utf8' });
    } catch (error) {
      // Exit codes are not part of this case; a non-zero exit still records what the start imported.
      if (typeof (error as { code?: unknown }).code !== 'number') throw error;
    }
    const prefix = `${pathToFileURL(builtCommandRoot).href}/`;
    const loaded = (await readFile(log, 'utf8')).split('\n')
      .filter((url) => url.startsWith(prefix) && url.endsWith('.command.js'))
      .map((url) => url.slice(prefix.length));
    return [...new Set(loaded)].sort();
  }

  // SDLC-TEST-CASE: WI-0089-10000000_TC-START-LOADS-OWN-GROUP
  it('WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts', async () => {
    const root = await repository();
    const scratch = await temporaryDirectory('sdlc-module-loading-');
    const every = await builtCommandModules();
    expect(every.length).toBeGreaterThan(1);

    expect(await importedCommandModules(root, scratch, ['--help'])).toEqual(every);

    const starts: ReadonlyArray<readonly [readonly string[], string]> = [
      [['hook', 'precommit', 'testCase', '--json'], 'hook/precommit-test-case.command.js'],
      [['work-item', 'validate', '--work-item', 'WI-0001', '--json'], 'work-item/validate.command.js'],
      [['stat', '--help'], 'stat.command.js'],
    ];
    for (const [args, invoked] of starts) {
      const imported = await importedCommandModules(root, scratch, args);
      const group = args[0]!;
      expect(imported, args.join(' ')).toContain(invoked);
      expect(imported.filter((module) => module !== `${group}.command.js` && !module.startsWith(`${group}/`)), args.join(' ')).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0089-10000000_TC-HELP-LISTINGS-COMPLETE
  it('WI-0089-10000000_TC-HELP-LISTINGS-COMPLETE keeps every discovered command in the root, group, and command help', async () => {
    const root = await repository();
    const discovered = await discoverCommands(new URL('../src/cli/main.ts', import.meta.url).href, { schemaRegistryRoot: originalCwd });
    const paths = discovered.map((command) => command.command).filter((path) => !path.includes('<') && !path.includes('['));
    expect(paths).toContain('hook precommit testCase');

    const rootHelp = await run(root, ['--help']);
    expect(rootHelp.code).toBe(0);
    for (const group of new Set(discovered.map((command) => command.command.split(/\s+/u)[0]!))) {
      expect(rootHelp.stdout, group).toContain(group);
    }

    const groups = new Set(paths.filter((path) => path.split(' ').length > 1).map((path) => path.split(' ')[0]!));
    for (const group of groups) {
      const help = await run(root, [group, '--help']);
      expect(help.code, group).toBe(0);
      for (const path of paths.filter((candidate) => candidate.split(' ').length === 2 && candidate.startsWith(`${group} `))) {
        expect(help.stdout, path).toContain(path);
      }
    }
    const precommit = await run(root, ['hook', 'precommit', '--help']);
    expect(precommit.code).toBe(0);
    expect(precommit.stdout).toContain('hook precommit testCase');

    for (const path of paths) {
      const help = await run(root, [...path.split(' '), '--help']);
      expect(help.code, path).toBe(0);
      expect(help.stderr, path).toBe('');
      expect(help.stdout.split('\n')[0], path).toMatch(new RegExp(`^Usage: sdlc ${path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?: |$)`, 'u'));
    }
  });

  // SDLC-TEST-CASE: WI-0089-10000000_TC-FAILURE-EXITS-UNCHANGED
  it('WI-0089-10000000_TC-FAILURE-EXITS-UNCHANGED keeps the exit codes and messages of unknown commands and parse failures', async () => {
    const root = await repository();
    const before = await git(root, ['status', '--porcelain']);
    const hint = 'Run "sdlc --help" to see available options.';
    const cases: ReadonlyArray<readonly [readonly string[], number, string]> = [
      [['work-item', 'bogus-sub'], 2, `Unknown option: bogus-sub\n${hint}`],
      [['bogus'], 2, `Unknown option: bogus\n${hint}`],
      [['work-item', 'validate', '--work-item', 'WI-0001', '--bogus'], 1, 'Unknown option: --bogus'],
      [['hook', 'precommit', 'testCase', '--bogus'], 2, 'Unknown option: --bogus'],
      [['stat', 'extra'], 1, 'Unknown option: extra'],
    ];
    for (const [args, code, stderr] of cases) {
      const result = await run(root, args);
      expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }, args.join(' ')).toEqual({ code, stdout: '', stderr });
    }
    expect(await git(root, ['status', '--porcelain'])).toBe(before);
  });
});
