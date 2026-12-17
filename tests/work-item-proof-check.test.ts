/**
 * WI-0323 `sdlc work-item proof-check` tests.
 *
 * Every fixture is a temporary Git repository under os.tmpdir() whose master holds a work item, its test-strategy
 * record and the base files, and whose context branch holds the production, test and record changes of the case; the
 * main checkout stays on master. The tests that run a test start this repository's own vitest in the temporary
 * repository (its node_modules is linked into the fixture). No test reads this repository's `.docs/work-items` data,
 * the user's HOME configuration, or the network.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { buildProofCheck, type ProofCheckReport } from '../src/core/work-item-proof-check.js';

const execFileAsync = promisify(execFile);
const SCHEMA_PATH = 'sdlc-cli-work-item-proof-check/v1/sdlc-cli-work-item-proof-check.schema.json';
const SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-proof-check/v1';
const repositoryRoot = resolve(import.meta.dirname, '..');

const WI = 'WI-0900';
const BRANCH = 'WI-0900-fixture';
const STRATEGY = `${WI}-10000000`;
const IMPLEMENTATION = `${WI}-20000000`;
const ref = (name: string): string => `${STRATEGY}#test-case/${STRATEGY}_TC-${name}`;

const temporaryDirectories: string[] = [];
const savedEnvironment = new Map<string, string | undefined>();

// Each test starts the CLI and several test runners in temporary repositories.
vi.setConfig({ testTimeout: 180_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of savedEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnvironment.clear();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function setEnvironment(name: string, value: string): void {
  if (!savedEnvironment.has(name)) savedEnvironment.set(name, process.env[name]);
  process.env[name] = value;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

interface CaseSpec {
  readonly name: string;
  readonly mode?: string;
  /** The testImplementations entry of the case; none when absent. */
  readonly entry?: { readonly path: string; readonly selector: string };
}

interface FixtureSpec {
  /** Files of the merge base, committed on master. */
  readonly base?: Readonly<Record<string, string>>;
  /** Files the branch adds or modifies. */
  readonly write?: Readonly<Record<string, string>>;
  /** Files the branch deletes. */
  readonly remove?: readonly string[];
  readonly cases?: readonly CaseSpec[];
  /** Link this repository's node_modules into the fixture; true by default. */
  readonly dependencies?: boolean;
  /** Make the context branch; true by default. */
  readonly branch?: boolean;
}

interface Fixture {
  readonly parent: string;
  readonly root: string;
}

async function put(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

/** A temporary repository: master holds the base, the work item and its strategy; the context branch holds the change. */
async function createFixture(spec: FixtureSpec): Promise<Fixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-proof-check-fixture-')));
  temporaryDirectories.push(parent);
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const [key, value] of [['user.email', 'proof-check-tests@example.invalid'], ['user.name', 'proof check tests'], ['commit.gpgsign', 'false']] as const) await git(root, ['config', key, value]);
  await put(root, '.gitignore', 'node_modules\n');
  await put(root, 'package.json', '{ "name": "fixture", "private": true, "type": "module" }\n');
  for (const [path, content] of Object.entries(spec.base ?? {})) await put(root, path, content);
  const cases = spec.cases ?? [];
  await put(root, `.docs/work-items/${WI}/work-item.json`, `${JSON.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4', workItemId: WI, status: 'active', title: 'Fixture', objective: 'Fixture.',
    context: { mergeTarget: { branch: 'master' }, branch: { name: BRANCH, created: true } }, stepsPath: `.docs/work-items/${WI}/steps/`,
  }, null, 2)}\n`);
  await put(root, `.docs/work-items/${WI}/steps/${STRATEGY}-test-strategy.yaml`, YAML.stringify({
    workItemId: WI, taskUid: STRATEGY, taskType: 'test-strategy',
    task: { status: 'defined', result: { testCases: cases.map((testCase) => ({ id: `${STRATEGY}_TC-${testCase.name}`, procedure: { executionMode: testCase.mode ?? 'executable' } })) } },
  }));
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'base']);
  if (spec.dependencies !== false) await symlink(join(repositoryRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
  if (spec.branch !== false) {
    await git(root, ['checkout', '--quiet', '-b', BRANCH]);
    for (const [path, content] of Object.entries(spec.write ?? {})) await put(root, path, content);
    for (const path of spec.remove ?? []) await rm(join(root, path));
    await put(root, `.docs/work-items/${WI}/steps/${IMPLEMENTATION}-implementation.yaml`, YAML.stringify({
      workItemId: WI, taskUid: IMPLEMENTATION, taskType: 'implementation',
      task: {
        status: 'implemented',
        result: { implementation: { testImplementations: cases.flatMap((testCase) => (testCase.entry === undefined ? [] : [{ testCaseRef: ref(testCase.name), path: testCase.entry.path, selector: testCase.entry.selector, traceMarker: 'none' }])) } },
      },
    }));
    await git(root, ['add', '--all', '--', '.']);
    await git(root, ['commit', '--quiet', '-m', 'branch']);
    await git(root, ['checkout', '--quiet', 'master']);
  }
  return { parent, root };
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run the CLI in-process from `cwd`. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main([...args]);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  }
}

async function proofCheck(root: string, ...options: string[]): Promise<{ readonly result: RunResult; readonly report: ProofCheckReport }> {
  const result = await run(['work-item', 'proof-check', '--work-item', WI, '--json', ...options], root);
  expect(result.stderr, 'no stderr').toEqual([]);
  expect(result.stdout, 'one JSON document').toHaveLength(1);
  return { result, report: JSON.parse(result.stdout[0]!) as ProofCheckReport };
}

/** What a run must not change in the checkout it runs in. */
async function snapshot(root: string): Promise<Record<string, string>> {
  return {
    head: await git(root, ['rev-parse', 'HEAD']),
    branches: await git(root, ['for-each-ref']),
    index: await git(root, ['ls-files', '--stage']),
    status: await git(root, ['status', '--porcelain=v1', '--untracked-files=all']),
    worktrees: await git(root, ['worktree', 'list', '--porcelain']),
  };
}

const resultOf = (report: ProofCheckReport): Record<string, string> => Object.fromEntries(report.testCases.map((testCase) => [`${testCase.testCaseRef.split('_TC-')[1]}`, testCase.result]));
const vitestCommands = (report: ProofCheckReport) => report.commands.filter((command) => command.command.includes('vitest'));

/** A file of the work item's directory that the branch adds, in the fixture repository. */
const NOTES = ['.docs', 'work-items', WI, 'notes.md'].join('/');
const MOD_BASE = "export const mod = 'base';\n";
const MOD_TIP = "export const mod = 'tip';\n";
const VITEST = "import { describe, expect, it } from 'vitest';\n";

describe('sdlc work-item proof-check', () => {
  // SDLC-TEST-CASE: WI-0323-10000000_TC-RESULTS
  it('WI-0323-10000000_TC-RESULTS reports fails and passes-without-change for the recorded tests only', async () => {
    const { root } = await createFixture({
      base: { 'src/mod.mjs': MOD_BASE },
      write: {
        'src/mod.mjs': MOD_TIP,
        'src/added.mjs': "export const added = 'added';\n",
        'tests/f1.test.mjs': `${VITEST}import { mod } from '../src/mod.mjs';\ndescribe('group', () => {\n`
          + "  it('T1 depends on mod', () => { expect(mod).toBe('tip'); });\n"
          + "  it('T2 passes either way', () => { expect(1).toBe(1); });\n"
          + "  it('T2 passes either way but T3 always fails', () => { expect(1).toBe(2); });\n});\n",
        'tests/f2.test.mjs': `${VITEST}import { added } from '../src/added.mjs';\n`
          + "it('T4 imports the added file', () => { expect(added).toBe('added'); });\n",
      },
      cases: [
        { name: 'ONE', entry: { path: 'tests/f1.test.mjs', selector: 'group T1 depends on mod' } },
        { name: 'TWO', entry: { path: 'tests/f1.test.mjs', selector: 'T2 passes either way' } },
        { name: 'FOUR', entry: { path: 'tests/f2.test.mjs', selector: 'T4 imports the added file' } },
        { name: 'NOENTRY' },
        { name: 'OPERATIONAL', mode: 'operational', entry: { path: 'tests/f1.test.mjs', selector: 'T2 passes either way but T3 always fails' } },
      ],
    });
    const { result, report } = await proofCheck(root);
    expect(result.code).toBe(0);
    expect(report.testCases.map((testCase) => [testCase.testCaseRef, testCase.path, testCase.selector, testCase.result])).toEqual([
      [ref('ONE'), 'tests/f1.test.mjs', 'group T1 depends on mod', 'fails'],
      [ref('TWO'), 'tests/f1.test.mjs', 'T2 passes either way', 'passes-without-change'],
      [ref('FOUR'), 'tests/f2.test.mjs', 'T4 imports the added file', 'fails'],
    ]);
    expect(report.summary).toEqual({ fails: 2, passesWithoutChange: 1, notRun: 0 });
    const runs = vitestCommands(report);
    expect(runs, 'one run per recorded test').toHaveLength(3);
    for (const [index, path] of ['tests/f1.test.mjs', 'tests/f1.test.mjs', 'tests/f2.test.mjs'].entries()) {
      expect(runs[index]!.command, 'names its path').toContain(` ${path} `);
      expect(runs[index]!.command, 'selects by pattern, never the whole file').toContain('-t');
    }
    expect(runs.map((command) => command.exitCode)).toEqual([1, 0, 1]);
    expect(report.commands.every((command) => command.exitCode === null || typeof command.exitCode === 'number')).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-RESTORE-SCOPE
  it('WI-0323-10000000_TC-RESTORE-SCOPE restores every changed path except recorded tests and the work item records', async () => {
    const read = (path: string): string => `readFileSync(${JSON.stringify(path)}, 'utf8')`;
    const names = ['modified', 'added', 'deleted', 'helper', 'recorded', 'record'] as const;
    const { root } = await createFixture({
      base: { 'src/mod.mjs': MOD_BASE, 'src/gone.mjs': "export const gone = 'gone-base';\n", 'tests/helper.mjs': "export const helper = 'helper-base';\n" },
      write: {
        'src/mod.mjs': MOD_TIP,
        'src/added.mjs': "export const added = 'added';\n",
        'tests/helper.mjs': "export const helper = 'helper-tip';\n",
        [NOTES]: 'notes\n',
        'tests/restore.test.mjs': `// TIP-${'CONTENT'}\nimport { existsSync, readFileSync } from 'node:fs';\n${VITEST}`
          + `it('R modified has its merge-base content', () => { expect(${read('src/mod.mjs')}).toBe(${JSON.stringify(MOD_BASE)}); });\n`
          + "it('R added is absent', () => { expect(existsSync('src/added.mjs')).toBe(false); });\n"
          + `it('R deleted is present with its merge-base content', () => { expect(${read('src/gone.mjs')}).toBe("export const gone = 'gone-base';\\n"); });\n`
          + `it('R helper has its merge-base content', () => { expect(${read('tests/helper.mjs')}).toBe("export const helper = 'helper-base';\\n"); });\n`
          + `it('R recorded file has its tip content', () => { expect(${read('tests/restore.test.mjs')}.includes('TIP-' + 'CONTENT')).toBe(true); });\n`
          + `it('R work item file exists', () => { expect(existsSync(${JSON.stringify(NOTES)})).toBe(true); });\n`,
      },
      remove: ['src/gone.mjs'],
      cases: names.map((name, index) => ({
        name: name.toUpperCase(),
        entry: { path: 'tests/restore.test.mjs', selector: ['R modified has its merge-base content', 'R added is absent', 'R deleted is present with its merge-base content', 'R helper has its merge-base content', 'R recorded file has its tip content', 'R work item file exists'][index]! },
      })),
    });
    const { result, report } = await proofCheck(root);
    expect(result.code).toBe(0);
    expect(resultOf(report)).toEqual({ MODIFIED: 'passes-without-change', ADDED: 'passes-without-change', DELETED: 'passes-without-change', HELPER: 'passes-without-change', RECORDED: 'passes-without-change', RECORD: 'passes-without-change' });
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-NOT-RUN
  it('WI-0323-10000000_TC-NOT-RUN gives not-run with distinct reasons for a missing path, an unmatched selector and a timeout', async () => {
    const files = {
      'tests/sel.test.mjs': `${VITEST}it('exists', () => { expect(1).toBe(1); });\n`,
      'tests/ok.test.mjs': `${VITEST}it('passes', () => { expect(1).toBe(1); });\n`,
      'tests/slow.test.mjs': `${VITEST}it('sleeps', async () => { await new Promise((done) => setTimeout(done, 120000)); }, 240000);\n`,
    };
    const { root } = await createFixture({
      write: files,
      cases: [
        { name: 'PATH', entry: { path: 'tests/none.test.mjs', selector: 'whatever' } },
        { name: 'SELECTOR', entry: { path: 'tests/sel.test.mjs', selector: 'nope' } },
        { name: 'SLOW', entry: { path: 'tests/slow.test.mjs', selector: 'sleeps' } },
        { name: 'OK', entry: { path: 'tests/ok.test.mjs', selector: 'passes' } },
      ],
    });
    const before = await snapshot(root);
    const report = await buildProofCheck(root, WI, { timeLimitMs: 20_000 });
    expect(resultOf(report)).toEqual({ PATH: 'not-run', SELECTOR: 'not-run', SLOW: 'not-run', OK: 'passes-without-change' });
    const reasons = Object.fromEntries(report.testCases.map((testCase) => [testCase.testCaseRef.split('_TC-')[1]!, testCase.reason]));
    expect(reasons.PATH).toContain('tests/none.test.mjs');
    expect(reasons.SELECTOR).toContain('"nope"');
    expect(reasons.SLOW).toMatch(/time limit/u);
    expect(new Set([reasons.PATH, reasons.SELECTOR, reasons.SLOW]).size, 'three different reasons').toBe(3);
    expect(report.testCases.find((testCase) => testCase.result === 'passes-without-change')?.reason).toBeNull();
    expect(await snapshot(root)).toEqual(before);

    // The command exits 0 for a report that holds not-run results.
    const second = await createFixture({ cases: [{ name: 'PATH', entry: { path: 'tests/none.test.mjs', selector: 'x' } }] });
    const cli = await proofCheck(second.root);
    expect(cli.result.code).toBe(0);
    expect(resultOf(cli.report)).toEqual({ PATH: 'not-run' });
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-NOT-RUN-DEPENDENCIES
  it('WI-0323-10000000_TC-NOT-RUN-DEPENDENCIES gives not-run, not fails, when the dependencies are not installed', async () => {
    const { root } = await createFixture({
      dependencies: false,
      write: { 'tests/ok.test.mjs': `${VITEST}it('passes', () => { expect(1).toBe(1); });\n` },
      cases: [{ name: 'OK', entry: { path: 'tests/ok.test.mjs', selector: 'passes' } }, { name: 'MISSING', entry: { path: 'tests/none.test.mjs', selector: 'x' } }],
    });
    const { result, report } = await proofCheck(root);
    expect(result.code).toBe(0);
    expect(resultOf(report)).toEqual({ OK: 'not-run', MISSING: 'not-run' });
    expect(report.testCases[0]!.reason).toMatch(/dependencies/u);
    expect(report.testCases[0]!.reason).not.toBe(report.testCases[1]!.reason);
    expect(vitestCommands(report), 'no runner was started').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-SKIPPED-TEST
  it('WI-0323-10000000_TC-SKIPPED-TEST gives not-run, not passes-without-change, for a recorded test that the runner skips', async () => {
    const { root } = await createFixture({
      write: { 'tests/skip.test.mjs': `${VITEST}it.skip('S skipped', () => { expect(1).toBe(2); });\nit('S passes', () => { expect(1).toBe(1); });\n` },
      cases: [
        { name: 'SKIPPED', entry: { path: 'tests/skip.test.mjs', selector: 'S skipped' } },
        { name: 'PASSES', entry: { path: 'tests/skip.test.mjs', selector: 'S passes' } },
      ],
    });
    const { result, report } = await proofCheck(root);
    expect(result.code).toBe(0);
    expect(resultOf(report)).toEqual({ SKIPPED: 'not-run', PASSES: 'passes-without-change' });
    expect(report.testCases[0]!.reason).toContain('"S skipped"');
    expect(report.testCases[0]!.reason).toMatch(/no test/u);
    expect(report.testCases[1]!.reason).toBeNull();
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-REMOVED-TESTS
  it('WI-0323-10000000_TC-REMOVED-TESTS names the tests the tip lacks in the test files the branch changes', async () => {
    const { root } = await createFixture({
      base: {
        'tests/a.test.mjs': "describe('suite', () => {\n  it('keep one', () => {});\n  it('removed one', () => {});\n  it('keep two', () => {});\n});\n",
        'tests/b.test.mjs': "it('only test of b', () => {});\n",
        'tests/c.test.mjs': "it('test of c', () => {});\n",
      },
      write: { 'tests/a.test.mjs': "describe('suite', () => {\n  it('keep one', () => {});\n  it('keep two', () => {});\n  it('added one', () => {});\n});\n" },
      remove: ['tests/b.test.mjs'],
    });
    const { result, report } = await proofCheck(root);
    expect(result.code).toBe(0);
    expect(report.removedTests).toEqual([
      { path: 'tests/a.test.mjs', title: 'removed one', fullName: 'suite removed one' },
      { path: 'tests/b.test.mjs', title: 'only test of b', fullName: 'only test of b' },
    ]);
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-LOWER-COUNT
  it('WI-0323-10000000_TC-LOWER-COUNT reports a recorded path with fewer tests at the tip with both counts', async () => {
    const three = "it('a', () => {});\nit('b', () => {});\nit('c', () => {});\n";
    const { root } = await createFixture({
      base: { 'tests/lower.test.mjs': three, 'tests/equal.test.mjs': three },
      write: { 'tests/lower.test.mjs': "it('a', () => {});\nit('b', () => {});\n", 'tests/equal.test.mjs': `${three}// changed\n`, 'tests/new.test.mjs': "it('n', () => {});\n" },
      cases: [
        { name: 'LOWER', entry: { path: 'tests/lower.test.mjs', selector: 'a' } },
        { name: 'EQUAL', entry: { path: 'tests/equal.test.mjs', selector: 'a' } },
        { name: 'NEW', entry: { path: 'tests/new.test.mjs', selector: 'n' } },
      ],
    });
    const report = await buildProofCheck(root, WI, { timeLimitMs: 30_000, runner: () => ({ command: process.execPath, args: ['-e', '0'] }) });
    expect(report.lowerCounts).toEqual([{ testCaseRef: ref('LOWER'), path: 'tests/lower.test.mjs', mergeBaseCount: 3, tipCount: 2 }]);
    expect(report.testCases.map((testCase) => [testCase.mergeBaseCount, testCase.tipCount])).toEqual([[3, 2], [3, 3], [null, 1]]);
  });

  /** The repository of the report tests: one failing, two passing and one missing test, a removed test and a lower count. */
  async function reportFixture(): Promise<Fixture> {
    return createFixture({
      base: { 'src/mod.mjs': MOD_BASE, 'tests/rm.test.mjs': `${VITEST}it('rm gone', () => { expect(1).toBe(1); });\nit('rm keep', () => { expect(1).toBe(1); });\n` },
      write: {
        'src/mod.mjs': MOD_TIP,
        'tests/rm.test.mjs': `${VITEST}it('rm keep', () => { expect(1).toBe(1); });\n`,
        'tests/f1.test.mjs': `${VITEST}import { mod } from '../src/mod.mjs';\n`
          + "it('T1 depends on mod', () => { expect(mod).toBe('tip'); });\n"
          + "it('T2 passes either way', () => { expect(1).toBe(1); });\n",
      },
      cases: [
        { name: 'ONE', entry: { path: 'tests/f1.test.mjs', selector: 'T1 depends on mod' } },
        { name: 'TWO', entry: { path: 'tests/f1.test.mjs', selector: 'T2 passes either way' } },
        { name: 'KEEP', entry: { path: 'tests/rm.test.mjs', selector: 'rm keep' } },
        { name: 'MISSING', entry: { path: 'tests/none.test.mjs', selector: 'x' } },
      ],
    });
  }

  // SDLC-TEST-CASE: WI-0323-10000000_TC-REPORT-JSON
  it('WI-0323-10000000_TC-REPORT-JSON prints a response that the closed response schema accepts and its altered copies do not', async () => {
    const { root } = await reportFixture();
    const { result, report } = await proofCheck(root);
    expect(result.code, 'a report with a not-run and a passes-without-change exits 0').toBe(0);
    await expect(validateAgainstSchema(SCHEMA_PATH, report)).resolves.toEqual([]);
    expect(report.schema).toBe(SCHEMA_ID);
    expect(report.testCases.map((testCase) => [testCase.testCaseRef, testCase.path, testCase.selector, testCase.result])).toEqual([
      [ref('ONE'), 'tests/f1.test.mjs', 'T1 depends on mod', 'fails'],
      [ref('TWO'), 'tests/f1.test.mjs', 'T2 passes either way', 'passes-without-change'],
      [ref('KEEP'), 'tests/rm.test.mjs', 'rm keep', 'passes-without-change'],
      [ref('MISSING'), 'tests/none.test.mjs', 'x', 'not-run'],
    ]);
    expect(report.testCases[3]!.reason).toContain('tests/none.test.mjs');
    expect(report.summary).toEqual({ fails: 1, passesWithoutChange: 2, notRun: 1 });
    expect(report.removedTests).toEqual([{ path: 'tests/rm.test.mjs', title: 'rm gone', fullName: 'rm gone' }]);
    expect(report.lowerCounts).toEqual([{ testCaseRef: ref('KEEP'), path: 'tests/rm.test.mjs', mergeBaseCount: 2, tipCount: 1 }]);
    expect(report.commands.length).toBeGreaterThan(0);
    for (const command of report.commands) expect(Number.isInteger(command.exitCode) || command.exitCode === null).toBe(true);
    expect(report.branch).toBe(BRANCH);
    expect(report.primaryBranch).toBe('master');
    expect(report.tip).toBe((await git(root, ['rev-parse', BRANCH])).trim());

    const mutations: ReadonlyArray<readonly [string, (value: any) => void]> = [
      ['an extra property', (value) => { value.extra = true; }],
      ['a result of skipped', (value) => { value.testCases[0].result = 'skipped'; }],
      ['no summary', (value) => { delete value.summary; }],
    ];
    for (const [name, mutate] of mutations) {
      const broken = structuredClone(report);
      mutate(broken);
      expect((await validateAgainstSchema(SCHEMA_PATH, broken)).length, name).toBeGreaterThan(0);
    }
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-REPORT-HUMAN
  it('WI-0323-10000000_TC-REPORT-HUMAN prints one line per test case, the removed tests and a summary line', async () => {
    const { root } = await reportFixture();
    const result = await run(['work-item', 'proof-check', '--work-item', WI], root);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    const lines = result.stdout.join('\n').split('\n');
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe(`${ref('ONE')} tests/f1.test.mjs "T1 depends on mod" fails`);
    expect(lines[1]).toBe(`${ref('TWO')} tests/f1.test.mjs "T2 passes either way" passes-without-change`);
    expect(lines[2]).toBe(`${ref('KEEP')} tests/rm.test.mjs "rm keep" passes-without-change`);
    expect(lines[3]).toMatch(new RegExp(`^${ref('MISSING')} tests/none\\.test\\.mjs "x" not-run: .*tests/none\\.test\\.mjs`, 'u'));
    expect(lines[4]).toBe('removed-test tests/rm.test.mjs "rm gone"');
    expect(lines[5]).toBe(`lower-count ${ref('KEEP')} tests/rm.test.mjs 2 -> 1`);
    expect(lines[6]).toBe(`Summary for ${WI}: fails 1, passes-without-change 2, not-run 1`);
    for (const line of lines) expect(line.startsWith('{'), 'no line is JSON').toBe(false);
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-REFUSALS
  it('WI-0323-10000000_TC-REFUSALS exits 1 and changes nothing for a missing work item and a missing context branch', async () => {
    const { root, parent } = await createFixture({ branch: false });
    const before = await snapshot(root);
    const temporary = join(parent, 'tmp');
    await mkdir(temporary);
    setEnvironment('TMPDIR', temporary);
    const cases: ReadonlyArray<readonly [string, RegExp]> = [['WI-0999', /WI-0999.*no work-item\.json/u], [WI, new RegExp(`${WI}.*no context branch.*${BRANCH}`, 'u')]];
    for (const [workItem, cause] of cases) {
      for (const json of [false, true]) {
        const result = await run(['work-item', 'proof-check', '--work-item', workItem, ...(json ? ['--json'] : [])], root);
        expect(result.code, `${workItem} json=${json}`).toBe(1);
        expect(result.stdout, 'empty stdout').toEqual([]);
        expect(result.stderr, 'one line').toHaveLength(1);
        expect(result.stderr[0]).toMatch(cause);
        expect(result.stderr[0]).not.toContain('\n');
      }
    }
    expect(await snapshot(root)).toEqual(before);
    expect(await readdir(temporary), 'no temporary directory is left').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-WORKTREE-FAILS
  it('WI-0323-10000000_TC-WORKTREE-FAILS exits 1 and changes nothing when the temporary worktree cannot be made', async () => {
    const { root, parent } = await createFixture({
      write: { 'tests/ok.test.mjs': `${VITEST}it('passes', () => { expect(1).toBe(1); });\n` },
      cases: [{ name: 'OK', entry: { path: 'tests/ok.test.mjs', selector: 'passes' } }],
    });
    const before = await snapshot(root);
    setEnvironment('TMPDIR', join(parent, 'missing', 'directory'));
    const result = await run(['work-item', 'proof-check', '--work-item', WI], root);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(/temporary worktree/u);
    expect(await snapshot(root)).toEqual(before);
    expect(before.worktrees.split('\n').filter((line) => line.startsWith('worktree ')), 'no worktree is registered').toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-CLEANUP
  it('WI-0323-10000000_TC-CLEANUP changes nothing in the checkout and leaves no worktree, also after a timeout', async () => {
    const results = await createFixture({
      base: { 'src/mod.mjs': MOD_BASE },
      write: {
        'src/mod.mjs': MOD_TIP,
        'tests/f1.test.mjs': `${VITEST}import { mod } from '../src/mod.mjs';\n`
          + "it('T1 depends on mod', () => { expect(mod).toBe('tip'); });\n"
          + "it('T2 passes either way', () => { expect(1).toBe(1); });\n",
      },
      cases: [
        { name: 'ONE', entry: { path: 'tests/f1.test.mjs', selector: 'T1 depends on mod' } },
        { name: 'TWO', entry: { path: 'tests/f1.test.mjs', selector: 'T2 passes either way' } },
      ],
    });
    const slow = await createFixture({
      write: { 'tests/slow.test.mjs': `${VITEST}it('sleeps', async () => { await new Promise((done) => setTimeout(done, 120000)); }, 240000);\n` },
      cases: [{ name: 'SLOW', entry: { path: 'tests/slow.test.mjs', selector: 'sleeps' } }],
    });
    const temporary = join(results.parent, 'private-tmp');
    await mkdir(temporary);
    setEnvironment('TMPDIR', temporary);
    for (const root of [results.root, slow.root]) await writeFile(join(root, 'uncommitted.txt'), 'not committed\n');
    const beforeResults = await snapshot(results.root);
    const beforeSlow = await snapshot(slow.root);
    expect(beforeResults.status).toContain('uncommitted.txt');

    const first = await run(['work-item', 'proof-check', '--work-item', WI, '--json'], results.root);
    expect(first.code).toBe(0);
    expect(resultOf(JSON.parse(first.stdout[0]!) as ProofCheckReport)).toEqual({ ONE: 'fails', TWO: 'passes-without-change' });
    expect(await snapshot(results.root)).toEqual(beforeResults);
    expect(await readFile(join(results.root, 'uncommitted.txt'), 'utf8')).toBe('not committed\n');
    expect(await readdir(temporary), 'no temporary directory after the first run').toEqual([]);
    expect(await git(results.root, ['worktree', 'prune', '--dry-run', '--verbose'])).toBe('');

    const second = await buildProofCheck(slow.root, WI, { timeLimitMs: 4_000 });
    expect(resultOf(second)).toEqual({ SLOW: 'not-run' });
    expect(await snapshot(slow.root)).toEqual(beforeSlow);
    expect(await readFile(join(slow.root, 'uncommitted.txt'), 'utf8')).toBe('not committed\n');
    expect(await readdir(temporary), 'no temporary directory after a timeout').toEqual([]);
    expect(await git(slow.root, ['worktree', 'prune', '--dry-run', '--verbose'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0323-10000000_TC-HELP-AND-SKILL
  it('WI-0323-10000000_TC-HELP-AND-SKILL has help that names the options and exit statuses and a SKILL.md that lists the command', async () => {
    const help = await run(['work-item', 'proof-check', '--help'], repositoryRoot);
    expect(help.code).toBe(0);
    const golden = await readFile(join(repositoryRoot, 'tests', 'fixtures', 'cli-help', 'work-item-proof-check.txt'), 'utf8');
    expect(`${help.stdout.join('\n')}\n`).toBe(golden);
    expect(golden).toContain('--work-item <work-item>');
    expect(golden).toContain('--json');
    expect(golden).toMatch(/^ {2}0 {2}/mu);
    expect(golden).toMatch(/^ {2}1 {2}/mu);
    const group = await run(['work-item', '--help'], repositoryRoot);
    expect(group.stdout.join('\n')).toContain('sdlc work-item proof-check');

    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const row = skill.split('\n').find((line) => line.startsWith('| `work-item proof-check` |')) ?? '';
    expect(row, 'the command table has a row').not.toBe('');
    for (const word of ['`fails`', '`passes-without-change`', '`not-run`', '`removed-tests`', 'exits 0 whenever the report was produced', 'exit', '1 when it could not run', 'Git hook', '`implemented` transition', 'integrator']) {
      expect(row, word).toContain(word);
    }
  });
});
