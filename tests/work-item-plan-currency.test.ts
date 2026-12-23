import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

// WI-0322: `sdlc work-item plan-currency` reports what landed on the primary branch since a work item's plan landed.
// Every fixture is a temporary repository with real Git history, built here; the repository's own .docs data, the
// user's HOME and the network are never used.

const execFileAsync = promisify(execFile);
const SCHEMA_PATH = 'sdlc-cli-work-item-plan-currency/v1/sdlc-cli-work-item-plan-currency.schema.json';
const SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-plan-currency/v1';
const ID = 'WI-0900';
const BRANCH = 'WI-0900-fixture';
const DIRECTORY = `.docs/work-items/${ID}`;
const START_SUBJECT = `${ID}: chore(work-item): start processing branch`;
const temporaryDirectories: string[] = [];

// Each test builds a repository and starts the CLI several times in it.
vi.setConfig({ testTimeout: 120_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

async function write(root: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

/** Change `path` (a distinct content every call) and commit it, with `subject`; returns the commit. */
async function commitChange(root: string, subject: string, ...paths: string[]): Promise<string> {
  const stamp = String(Math.random());
  for (const path of paths) {
    // A JSON record stays a valid JSON object, because the command reads work-item.json.
    if (path.endsWith('.json')) {
      const existing = await readFile(join(root, path), 'utf8').then((text) => JSON.parse(text) as Record<string, unknown>, () => ({}));
      await write(root, path, `${JSON.stringify({ ...existing, touched: stamp }, null, 2)}\n`);
    } else await write(root, path, `${stamp}\n`);
  }
  await git(root, ['add', '--', ...paths]);
  await git(root, ['commit', '--quiet', '-m', subject]);
  return (await git(root, ['rev-parse', 'HEAD'])).trim();
}

interface FixtureWorkItem {
  readonly id: string;
  readonly status?: string;
  readonly title?: string;
  readonly branch?: string;
  readonly ownedPaths?: readonly string[];
  readonly required?: readonly string[];
  readonly informational?: readonly string[];
  readonly testImplementations?: readonly string[];
  readonly strategyTargets?: readonly string[];
}

function envelope(workItemId: string, taskType: string, uid: string, ownedPaths: readonly string[], references: { required: readonly string[]; informational: readonly string[] }, result: unknown): string {
  return YAML.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1', workItemId, taskUid: uid, orderKey: uid.slice(-8), parentTaskUid: null, taskType,
    processingStatus: 'unprocessed', title: `Fixture ${taskType}`, objective: `Fixture ${taskType}.`, references, dependsOn: [],
    governance: { ownedPaths }, task: { status: 'planned', result },
  });
}

/** The files of a minimal work item: work-item.json, a request, an implementation task and a test-strategy task. */
function workItemFiles(item: FixtureWorkItem): Record<string, string> {
  const directory = `.docs/work-items/${item.id}`;
  const files: Record<string, string> = {};
  files[`${directory}/work-item.json`] = `${JSON.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4', workItemId: item.id, status: item.status ?? 'planned', title: item.title ?? `Fixture ${item.id}`,
    context: { branch: { name: item.branch ?? `${item.id}-fixture`, created: false } }, stepsPath: `${directory}/steps/`,
  }, null, 2)}\n`;
  files[`${directory}/work-item-request.md`] = `# Request ${item.id}\n`;
  const references = { required: [...(item.required ?? [])], informational: [...(item.informational ?? [])] };
  files[`${directory}/steps/${item.id}-10000000-test-strategy.yaml`] = envelope(item.id, 'test-strategy', `${item.id}-10000000`, [`${directory}/steps/${item.id}-10000000-test-strategy.yaml`], { required: [], informational: [] }, {
    status: 'defined', testCases: (item.strategyTargets ?? []).map((target, index) => ({ id: `${item.id}-10000000_TC-${index}`, procedure: { executionMode: 'executable', target } })),
  });
  files[`${directory}/steps/${item.id}-20000000-implementation.yaml`] = envelope(item.id, 'implementation', `${item.id}-20000000`, item.ownedPaths ?? [], references, {
    status: 'implemented', implementation: { testImplementations: (item.testImplementations ?? []).map((path) => ({ testCaseRef: 'x', path, selector: 'x', traceMarker: 'x' })) },
  });
  return files;
}

async function writeWorkItem(root: string, item: FixtureWorkItem): Promise<string[]> {
  const files = workItemFiles(item);
  for (const [path, text] of Object.entries(files)) await write(root, path, text);
  return Object.keys(files);
}

/** Commit the files of `item` with `subject`. */
async function commitWorkItem(root: string, item: FixtureWorkItem, subject: string): Promise<string> {
  const paths = await writeWorkItem(root, item);
  await git(root, ['add', '--', ...paths]);
  await git(root, ['commit', '--quiet', '-m', subject]);
  return (await git(root, ['rev-parse', 'HEAD'])).trim();
}

/** The plan of ${ID}: what its tasks own, require, record and name. */
const PLAN: FixtureWorkItem = {
  id: ID,
  branch: BRANCH,
  ownedPaths: ['src/owned.ts', 'src/area/'],
  required: ['docs/required.md', `${DIRECTORY}/work-item.json`],
  informational: ['docs/informational.md'],
  testImplementations: ['tests/implemented.test.ts'],
  strategyTargets: ['tests/strategy.test.ts: `sdlc work-item plan-currency` through main()', 'the clean worktree'],
};

interface Plan {
  readonly parent: string;
  readonly root: string;
  /** The commit that landed the plan on master: a no-fast-forward merge of its planning branch. */
  readonly baseline: string;
  readonly beforeBaseline: string;
}

/**
 * FIX-PLAN-CURRENCY-REPO: a repository on master. A commit changes an owned file (P0), then the planning branch of
 * WI-0900 is merged with --no-ff; the merge commit is the baseline and its planning commit also changes the owned
 * file. The context branch of WI-0900 exists at the baseline. `before` runs before the plan lands.
 */
async function createPlanRepository(before?: (root: string) => Promise<void>, plan: FixtureWorkItem = PLAN): Promise<Plan> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-plan-currency-')));
  temporaryDirectories.push(parent);
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'plan-currency-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'plan currency tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await commitChange(root, 'fixture: first', 'README.md');
  await commitChange(root, 'P0: change an owned file before the plan', 'src/owned.ts');
  if (before) await before(root);
  const beforeBaseline = (await git(root, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['checkout', '--quiet', '-b', `${plan.id}-planning`]);
  await commitWorkItem(root, plan, `${plan.id}: docs(planning): plan`);
  await commitChange(root, 'planning commit also changes an owned file', 'src/owned.ts');
  await git(root, ['checkout', '--quiet', 'master']);
  await git(root, ['merge', '--quiet', '--no-ff', '-m', `Merge branch '${plan.id}-planning'`, `${plan.id}-planning`]);
  await git(root, ['branch', '-D', `${plan.id}-planning`]);
  const baseline = (await git(root, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['branch', plan.branch ?? `${plan.id}-fixture`]);
  return { parent, root, baseline, beforeBaseline };
}

interface RunResult {
  readonly code: number;
  /** One entry per console.log call. */
  readonly stdout: string[];
  /** One entry per console.error call. */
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

const currency = (root: string, id = ID): Promise<RunResult> => run(['work-item', 'plan-currency', '--work-item', id, '--json'], root);

function parseJson(result: RunResult): any {
  expect(result.stderr, 'stderr').toEqual([]);
  expect(result.stdout, 'one JSON document').toHaveLength(1);
  return JSON.parse(result.stdout[0]!);
}

async function listFiles(directory: string, prefix = ''): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) names.push(...await listFiles(directory, relative));
    else names.push(relative);
  }
  return names.sort();
}

/** Everything a read-only command must leave as it was: refs, HEAD, the index, the status and the hash of every file. */
async function snapshot(root: string): Promise<unknown> {
  const hashes: Record<string, string> = {};
  for (const path of await listFiles(root)) hashes[path] = createHash('sha256').update(await readFile(join(root, path))).digest('hex');
  return [
    await git(root, ['for-each-ref']), await git(root, ['rev-parse', 'HEAD']), await git(root, ['symbolic-ref', '-q', 'HEAD']).catch(() => 'detached'),
    await git(root, ['ls-files', '--stage']), await git(root, ['status', '--porcelain', '--ignored']), hashes,
  ];
}

const touchedOf = (report: any): Array<{ commit: string; subject: string; path: string }> =>
  report.findings.filter((finding: any) => finding.kind === 'touched-path').map(({ commit, subject, path }: any) => ({ commit, subject, path }));
const ofKind = (report: any, kind: string): any[] => report.findings.filter((finding: any) => finding.kind === kind);

describe('work-item plan-currency', () => {
  // SDLC-TEST-CASE: WI-0322-10000000_TC-BASELINE-WINDOW
  it('WI-0322-10000000_TC-BASELINE-WINDOW reports only the landings after the baseline and changes nothing in the repository', async () => {
    const plan = await createPlanRepository();
    const { root } = plan;
    const l1 = await commitChange(root, 'L1: change an owned file', 'src/owned.ts');
    await commitChange(root, 'unrelated: change an unrelated file', 'src/unrelated.ts');
    const l2 = await commitChange(root, 'L2: change a file below an owned directory', 'src/area/inner.ts');
    // A commit that exists only on the context branch and changes an owned file.
    await git(root, ['checkout', '--quiet', BRANCH]);
    await commitChange(root, 'branch-only: change an owned file', 'src/owned.ts');
    await git(root, ['checkout', '--quiet', 'master']);

    const before = await snapshot(root);
    const result = await currency(root);
    expect(await snapshot(root)).toEqual(before);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.schema).toBe(SCHEMA);
    expect(report.workItemId).toBe(ID);
    expect(report.primaryBranch).toBe('master');
    expect(report.baseline).toEqual({ commit: plan.baseline, subject: `Merge branch '${ID}-planning'` });
    expect(touchedOf(report)).toEqual([
      { commit: l1, subject: 'L1: change an owned file', path: 'src/owned.ts' },
      { commit: l2, subject: 'L2: change a file below an owned directory', path: 'src/area/inner.ts' },
    ]);
    expect(report.findings).toHaveLength(2);
    // The same landings are reported when the run starts from another checked-out branch.
    await git(root, ['checkout', '--quiet', BRANCH]);
    expect(touchedOf(parseJson(await currency(root)))).toHaveLength(2);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-REFUSALS
  it('WI-0322-10000000_TC-REFUSALS refuses malformed, repeated and unknown work items and a repository without a primary branch with one line', async () => {
    const { root } = await createPlanRepository();
    await write(root, '.docs/work-items/WI-0901/work-item-request.md', '# Request-only\n');
    await git(root, ['add', '--', '.docs/work-items/WI-0901/work-item-request.md']);
    await git(root, ['commit', '--quiet', '-m', 'request-only work item']);

    const trunk = join(dirname(root), 'trunk');
    await mkdir(trunk);
    await git(trunk, ['init', '--quiet', '--initial-branch=trunk']);
    await git(trunk, ['config', 'user.email', 'plan-currency-tests@example.invalid']);
    await git(trunk, ['config', 'user.name', 'plan currency tests']);
    await git(trunk, ['config', 'commit.gpgsign', 'false']);
    await commitChange(trunk, 'fixture', 'README.md');

    const cases: Array<{ name: string; args: string[]; cwd: string; expected: RegExp }> = [
      { name: 'malformed', args: ['--work-item', 'wi-1'], cwd: root, expected: /Invalid work-item ID: wi-1/u },
      { name: 'repeated', args: ['--work-item', ID, '--work-item', ID], cwd: root, expected: /Duplicate --work-item option/u },
      { name: 'request-only', args: ['--work-item', 'WI-0901'], cwd: root, expected: /WI-0901 is request-only/u },
      { name: 'unknown', args: ['--work-item', 'WI-0999'], cwd: root, expected: /Work item not found: WI-0999/u },
      { name: 'no primary branch', args: ['--work-item', ID], cwd: trunk, expected: /neither a master nor a main branch/u },
    ];
    for (const json of [false, true]) {
      for (const { name, args, cwd, expected } of cases) {
        const before = await snapshot(cwd);
        const result = await run(['work-item', 'plan-currency', ...args, ...(json ? ['--json'] : [])], cwd);
        const label = `${name}${json ? ' --json' : ''}`;
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toHaveLength(1);
        expect(result.stderr[0], label).toMatch(expected);
        expect(result.stderr[0], label).not.toMatch(/\n|\s{4}at /u);
        expect(await snapshot(cwd), label).toEqual(before);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-CONTEXT-BRANCH-RECORDS
  it('WI-0322-10000000_TC-CONTEXT-BRANCH-RECORDS reads the plan records from the context branch when it exists and from the primary tip otherwise', async () => {
    const second: FixtureWorkItem = { id: 'WI-0902', branch: 'WI-0902-never-created', ownedPaths: ['src/second.ts'] };
    const { root } = await createPlanRepository();
    await commitWorkItem(root, second, 'WI-0902: docs(planning): plan');
    // The implementation task on the context branch alone also owns src/branch-only.ts.
    await git(root, ['checkout', '--quiet', BRANCH]);
    await commitWorkItem(root, { ...PLAN, ownedPaths: [...PLAN.ownedPaths!, 'src/branch-only.ts'] }, 'branch: scope request');
    await git(root, ['checkout', '--quiet', 'master']);
    const later = await commitChange(root, 'L: change the path only the branch lists', 'src/branch-only.ts');
    const laterSecond = await commitChange(root, 'L2: change the path of the second work item', 'src/second.ts');

    const withBranch = parseJson(await currency(root));
    expect(touchedOf(withBranch)).toEqual([{ commit: later, subject: 'L: change the path only the branch lists', path: 'src/branch-only.ts' }]);

    await git(root, ['branch', '-D', BRANCH]);
    const without = await currency(root);
    expect(without.code).toBe(0);
    const withoutReport = parseJson(without);
    expect(withoutReport.findings).toEqual([]);
    expect(without.stdout[0]).not.toContain(BRANCH);

    // A work item whose context branch was never created reads the primary tip.
    const never = await currency(root, 'WI-0902');
    expect(never.code).toBe(1);
    expect(touchedOf(parseJson(never))).toEqual([{ commit: laterSecond, subject: 'L2: change the path of the second work item', path: 'src/second.ts' }]);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-TOUCHED-SOURCES
  it('WI-0322-10000000_TC-TOUCHED-SOURCES reports a landing for each of the four sources of a covered path and none for an informational reference', async () => {
    const { root } = await createPlanRepository();
    const owned = await commitChange(root, 'S1: owned file', 'src/owned.ts');
    const required = await commitChange(root, 'S2: required reference', 'docs/required.md');
    const implemented = await commitChange(root, 'S3: test implementation', 'tests/implemented.test.ts');
    const strategy = await commitChange(root, 'S4: strategy target', 'tests/strategy.test.ts');
    await commitChange(root, 'N1: informational reference only', 'docs/informational.md');
    await commitChange(root, 'N2: a path no record lists', 'src/unlisted.ts', 'docs/other.md');

    const report = parseJson(await currency(root));
    expect(touchedOf(report)).toEqual([
      { commit: owned, subject: 'S1: owned file', path: 'src/owned.ts' },
      { commit: required, subject: 'S2: required reference', path: 'docs/required.md' },
      { commit: implemented, subject: 'S3: test implementation', path: 'tests/implemented.test.ts' },
      { commit: strategy, subject: 'S4: strategy target', path: 'tests/strategy.test.ts' },
    ]);
    expect(report.findings).toHaveLength(4);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-TOUCHED-BOUNDARIES
  it('WI-0322-10000000_TC-TOUCHED-BOUNDARIES matches a directory entry at a path boundary and never reports the work item\'s own directory as a touched path', async () => {
    const { root } = await createPlanRepository();
    const below = await commitChange(root, 'B1: a file below the owned directory', 'src/area/new-file.ts');
    await commitChange(root, 'B2: a sibling that only starts with the directory name', 'src/area-other/file.ts');
    const own = await commitChange(root, 'B3: the work item\'s own record, which is also a required reference', `${DIRECTORY}/work-item.json`);

    const report = parseJson(await currency(root));
    expect(touchedOf(report)).toEqual([{ commit: below, subject: 'B1: a file below the owned directory', path: 'src/area/new-file.ts' }]);
    // The own-directory change is one plan-record-changed finding, not two findings.
    expect(ofKind(report, 'plan-record-changed')).toEqual([{ kind: 'plan-record-changed', commit: own, subject: 'B3: the work item\'s own record, which is also a required reference', path: `${DIRECTORY}/work-item.json` }]);
    expect(report.findings).toHaveLength(2);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-OVERLAPPING
  it('WI-0322-10000000_TC-OVERLAPPING reports a work item completed since the baseline that owns an overlapping path with its identifier, title and paths', async () => {
    const { root } = await createPlanRepository();
    // WI-0911 completes with a task that owns a file below this work item's directory; WI-0910 owns exactly a file this one owns;
    // WI-0912 owns a directory that contains two paths of this work item.
    await commitWorkItem(root, { id: 'WI-0911', status: 'complete', title: 'Owns a file below a directory', ownedPaths: ['src/area/inner.ts'] }, 'WI-0911: merge');
    await commitWorkItem(root, { id: 'WI-0910', status: 'complete', title: 'Owns the same file', ownedPaths: ['src/owned.ts'] }, 'WI-0910: merge');
    await commitWorkItem(root, { id: 'WI-0912', status: 'complete', title: 'Owns a containing directory', ownedPaths: ['src/'] }, 'WI-0912: merge');

    const report = parseJson(await currency(root));
    expect(ofKind(report, 'overlapping-work-item')).toEqual([
      { kind: 'overlapping-work-item', workItemId: 'WI-0910', title: 'Owns the same file', paths: ['src/owned.ts'] },
      { kind: 'overlapping-work-item', workItemId: 'WI-0911', title: 'Owns a file below a directory', paths: ['src/area/inner.ts'] },
      { kind: 'overlapping-work-item', workItemId: 'WI-0912', title: 'Owns a containing directory', paths: ['src/area/', 'src/owned.ts'] },
    ]);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-OVERLAPPING-EXCLUSIONS
  it('WI-0322-10000000_TC-OVERLAPPING-EXCLUSIONS does not report work items complete at the baseline, not complete, without overlap, or the work item itself', async () => {
    const { root } = await createPlanRepository(async (repository) => {
      await commitWorkItem(repository, { id: 'WI-0920', status: 'complete', title: 'Complete before the baseline', ownedPaths: ['src/owned.ts'] }, 'WI-0920: merge');
    });
    await commitWorkItem(root, { id: 'WI-0921', status: 'active', title: 'Active at the tip', ownedPaths: ['src/owned.ts'] }, 'WI-0921: start');
    await commitWorkItem(root, { id: 'WI-0922', status: 'complete', title: 'Complete without overlap', ownedPaths: ['elsewhere/file.ts'] }, 'WI-0922: merge');
    // This work item itself completes after the baseline, and its tasks own overlapping paths with themselves.
    await commitWorkItem(root, { ...PLAN, status: 'complete' }, 'WI-0900: complete');

    const result = await currency(root);
    const report = parseJson(result);
    expect(ofKind(report, 'overlapping-work-item')).toEqual([]);
    // Only the change of the work item's own record remains, so no other kind is present.
    expect(report.findings.every((finding: any) => finding.kind === 'plan-record-changed')).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(result.code).toBe(1);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-PLAN-RECORDS
  it('WI-0322-10000000_TC-PLAN-RECORDS reports a change of the work item\'s work-item.json, request or a task record and not the start commit', async () => {
    const { root } = await createPlanRepository();
    const priority = await commitChange(root, `${ID}: chore(work-item): set priority to high`, `${DIRECTORY}/work-item.json`);
    const request = await commitChange(root, `${ID}: request(edit): a title`, `${DIRECTORY}/work-item-request.md`);
    const task = await commitChange(root, `${ID}: docs(planning): revise the task`, `${DIRECTORY}/steps/${ID}-20000000-implementation.yaml`);
    await commitChange(root, START_SUBJECT, `${DIRECTORY}/work-item.json`);
    await commitChange(root, 'WI-0905: chore(work-item): set priority to low', '.docs/work-items/WI-0905/work-item.json', '.docs/work-items/WI-0905/work-item-request.md');

    const report = parseJson(await currency(root));
    expect(ofKind(report, 'plan-record-changed')).toEqual([
      { kind: 'plan-record-changed', commit: priority, subject: `${ID}: chore(work-item): set priority to high`, path: `${DIRECTORY}/work-item.json` },
      { kind: 'plan-record-changed', commit: request, subject: `${ID}: request(edit): a title`, path: `${DIRECTORY}/work-item-request.md` },
      { kind: 'plan-record-changed', commit: task, subject: `${ID}: docs(planning): revise the task`, path: `${DIRECTORY}/steps/${ID}-20000000-implementation.yaml` },
    ]);
    expect(report.findings).toHaveLength(3);
  });

  // SDLC-TEST-CASE: WI-0322-10000000_TC-EXIT-AND-JSON
  it('WI-0322-10000000_TC-EXIT-AND-JSON exits 0 without findings and 1 with them, prints them on stdout, and emits a response that the closed schema validates', async () => {
    const { root, baseline } = await createPlanRepository();

    // No landing after the baseline: exit 0, in both modes, nothing on stderr.
    const quietHuman = await run(['work-item', 'plan-currency', '--work-item', ID], root);
    expect(quietHuman.code).toBe(0);
    expect(quietHuman.stderr).toEqual([]);
    expect(quietHuman.stdout.join('\n')).toContain(baseline);
    const quiet = await currency(root);
    expect(quiet.code).toBe(0);
    const quietReport = parseJson(quiet);
    expect(quietReport.findings).toEqual([]);
    expect(quietReport.baseline.commit).toBe(baseline);
    await expect(validateAgainstSchema(SCHEMA_PATH, quietReport)).resolves.toEqual([]);

    // One finding of each kind.
    const touched = await commitChange(root, 'T: change an owned file', 'src/owned.ts');
    await commitWorkItem(root, { id: 'WI-0910', status: 'complete', title: 'Owns the same file', ownedPaths: ['src/owned.ts'] }, 'WI-0910: merge');
    const record = await commitChange(root, `${ID}: request(edit): a title`, `${DIRECTORY}/work-item-request.md`);

    const human = await run(['work-item', 'plan-currency', '--work-item', ID], root);
    expect(human.code).toBe(1);
    expect(human.stderr).toEqual([]);
    const lines = human.stdout.join('\n').split('\n');
    expect(lines.some((line) => line.startsWith('touched-path') && line.includes(touched) && line.includes('src/owned.ts'))).toBe(true);
    expect(lines.some((line) => line.startsWith('overlapping-work-item') && line.includes('WI-0910') && line.includes('Owns the same file') && line.includes('src/owned.ts'))).toBe(true);
    expect(lines.some((line) => line.startsWith('plan-record-changed') && line.includes(record) && line.includes(`${DIRECTORY}/work-item-request.md`))).toBe(true);

    const result = await currency(root);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.findings.map((finding: any) => finding.kind)).toEqual(['touched-path', 'overlapping-work-item', 'plan-record-changed']);
    await expect(validateAgainstSchema(SCHEMA_PATH, report)).resolves.toEqual([]);

    // The schema is closed: an extra property, an unknown kind and a finding that lacks a field of its kind are rejected.
    const variants: Record<string, any> = {
      'extra property': { ...structuredClone(report), extra: true },
      'extra finding property': { ...structuredClone(report), findings: report.findings.map((finding: any) => ({ ...finding, extra: 1 })) },
      'unknown kind': { ...structuredClone(report), findings: [{ ...report.findings[0], kind: 'conflict' }] },
      'missing path': { ...structuredClone(report), findings: [{ kind: 'touched-path', commit: report.findings[0].commit, subject: 'x' }] },
      'missing paths': { ...structuredClone(report), findings: [{ kind: 'overlapping-work-item', workItemId: 'WI-0910', title: 'x' }] },
      'missing baseline': (({ baseline: _baseline, ...rest }) => rest)(structuredClone(report)),
    };
    for (const [name, broken] of Object.entries(variants)) expect((await validateAgainstSchema(SCHEMA_PATH, broken)).length, name).toBeGreaterThan(0);
  });
});
