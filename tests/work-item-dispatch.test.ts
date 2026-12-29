/**
 * WI-0070 `work-item dispatch` CLI tests.
 *
 * Every test builds a temporary Git repository with the committed layout of `fixture()` in
 * tests/claude-entry-dispatch.test.ts and runs the command in process through `main`; no test reads this
 * repository's `.docs/work-items`, and the interim script is never run. HOME points at an empty temporary
 * directory, SDLC_CONFIG and XDG_CONFIG_HOME are unset, and the fixture's Git commands run without global or
 * system configuration.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const DISPATCH_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch/v1';
const DISPATCH_SCHEMA_PATH = 'sdlc-cli-work-item-dispatch/v1/sdlc-cli-work-item-dispatch.schema.json';
const STAGES = ['plan', 'implement', 'review', 'rework', 'integrate', 'needs-user', 'blocked', 'in-progress', 'other'];
const ITEMS = '.docs/work-items';
const TIMEOUT = 120_000;

const temporaryDirectories: string[] = [];
const savedEnvironment: Record<string, string | undefined> = {};
let gitEnvironment: NodeJS.ProcessEnv = {};

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-home-'));
  temporaryDirectories.push(home);
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
  gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=dispatch command tests', '-c', 'user.email=dispatch-command-tests@example.invalid'];
  return (await execFileAsync('git', ['-C', root, ...identity, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout.trim();
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

function workItem(id: string, status: string, extra: Record<string, unknown> = {}): string {
  const context = { mergeTarget: { branch: 'master' }, branch: { name: `${id}-branch`, created: false } };
  return `${JSON.stringify({ workItemId: id, status, title: `${id} title`, context, ...extra }, null, 2)}\n`;
}

function task(type: string, status: string, result: unknown = null, note = ''): string {
  return `taskType: ${type}\ntask:\n  status: ${status}\n  result: ${JSON.stringify(result)}\n${note ? `# ${note}\n` : ''}`;
}

function implementationPath(id: string): string {
  return `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`;
}

function reviewPath(id: string): string {
  return `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`;
}

function recordPath(id: string): string {
  return `${ITEMS}/${id}/work-item.json`;
}

/** Write `files` on `branch` (created from master when it does not exist) and commit exactly those paths. */
async function commitOn(root: string, branch: string, files: Record<string, string>, message: string): Promise<void> {
  const exists = (await git(root, ['branch', '--list', branch])).length > 0;
  if (branch !== 'master') await git(root, ['switch', '--quiet', ...(exists ? [branch] : ['-c', branch, 'master'])]);
  try {
    for (const [path, content] of Object.entries(files)) await write(root, path, content);
    await git(root, ['add', '--', ...Object.keys(files)]);
    await git(root, ['commit', '--quiet', '-m', message]);
  } finally {
    if (branch !== 'master') await git(root, ['switch', '--quiet', 'master']);
  }
}

/** Planned records on master for work items whose branches a test then builds. */
function plannedWithTasks(ids: readonly string[], status = 'planned'): Record<string, string> {
  const files: Record<string, string> = {};
  for (const id of ids) {
    files[recordPath(id)] = workItem(id, status);
    files[implementationPath(id)] = task('implementation', 'planned');
    files[reviewPath(id)] = task('review', 'planned');
  }
  return files;
}

/**
 * FIX-DISPATCH-REPOSITORY: the committed layout of `fixture()` in tests/claude-entry-dispatch.test.ts.
 * WI-0001 written, WI-0002 planned, WI-0003 planned and depending on WI-0002, WI-0004 complete, WI-0005
 * implemented on its branch, WI-0006 reviewed with changes requested, WI-0007 complete on its branch, WI-0008
 * in a legacy status, plus an untracked work-item.json draft for WI-0001 with status planned.
 */
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dispatch-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `${ITEMS}/WI-0001/work-item-request.md`, '# Written item\n');
  await write(root, recordPath('WI-0002'), workItem('WI-0002', 'planned', { dependsOn: [] }));
  await write(root, recordPath('WI-0003'), workItem('WI-0003', 'planned', { dependsOn: ['WI-0002'] }));
  await write(root, recordPath('WI-0004'), workItem('WI-0004', 'complete'));
  await write(root, recordPath('WI-0008'), workItem('WI-0008', 'implemented'));
  for (const [path, content] of Object.entries(plannedWithTasks(['WI-0005', 'WI-0006', 'WI-0007']))) await write(root, path, content);
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);

  await commitOn(root, 'WI-0005-branch', { [implementationPath('WI-0005')]: task('implementation', 'implemented') }, 'WI-0005 implemented');
  await commitOn(root, 'WI-0006-branch', { [implementationPath('WI-0006')]: task('implementation', 'implemented') }, 'WI-0006 implemented');
  await commitOn(root, 'WI-0006-branch', { [reviewPath('WI-0006')]: task('review', 'reviewed', { decision: 'changes_requested' }) }, 'WI-0006 review round 1');
  await commitOn(root, 'WI-0007-branch', { [recordPath('WI-0007')]: workItem('WI-0007', 'complete') }, 'WI-0007 complete');

  await write(root, recordPath('WI-0001'), workItem('WI-0001', 'planned'));
  return root;
}

/** The stage and round the interim script's first test asserts for the base fixture. */
const BASE_STAGES = {
  'WI-0001': { stage: 'plan' },
  'WI-0002': { stage: 'implement' },
  'WI-0003': { stage: 'blocked' },
  'WI-0005': { stage: 'review', round: 1 },
  'WI-0006': { stage: 'rework', round: 2 },
  'WI-0007': { stage: 'integrate' },
  'WI-0008': { stage: 'other' },
};

interface DispatchItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly title?: string;
  readonly branch?: string;
  readonly round?: number;
  readonly dependsOn?: readonly string[];
  readonly record?: string;
}

interface DispatchReport {
  readonly schema: string;
  readonly repository: string;
  readonly primaryBranch: string;
  readonly locks: Record<string, unknown>;
  readonly items: readonly DispatchItem[];
}

interface RunResult {
  readonly code: number;
  /** Captured stdout, split into lines; empty when nothing was written. */
  readonly stdout: string[];
  readonly stderr: string;
}

/** Run the CLI from `cwd` with captured console output, as tests/work-item-summary.test.ts does. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.length === 0 ? [] : stdout.join('\n').split('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

function expectFailure(result: RunResult): void {
  expect(result.code).toBe(1);
  expect(result.stdout).toEqual([]);
  expect(result.stderr.trim().length).toBeGreaterThan(0);
}

async function dispatch(root: string): Promise<DispatchReport> {
  const result = await run(['work-item', 'dispatch', '--json'], root);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout.join('\n')) as DispatchReport;
}

function item(report: DispatchReport, workItemId: string): DispatchItem | undefined {
  return report.items.find((entry) => entry.workItemId === workItemId);
}

/** Stage and round of every listed item; the round is left out when the item has none. */
function stages(report: DispatchReport): Record<string, { stage: string; round?: number }> {
  return Object.fromEntries(report.items.map((entry) => [entry.workItemId, entry.round === undefined ? { stage: entry.stage } : { stage: entry.stage, round: entry.round }]));
}

/** One review round on WI-0005's branch: an implementation commit, then a review that requests changes. */
async function implementationCommit(root: string, round: number): Promise<void> {
  await commitOn(root, 'WI-0005-branch', { [implementationPath('WI-0005')]: task('implementation', 'implemented', null, `round ${round}`) }, `WI-0005 implementation round ${round}`);
}

async function changesRequested(root: string, round: number): Promise<void> {
  await commitOn(root, 'WI-0005-branch', { [reviewPath('WI-0005')]: task('review', 'reviewed', { decision: 'changes_requested' }, `round ${round}`) }, `WI-0005 review round ${round}`);
}

async function filesUnder(directory: string, skip: (path: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (skip(relative(directory, path))) continue;
      found.push(relative(directory, path));
      if (entry.isDirectory()) await visit(path);
    }
  };
  await visit(directory);
  return found.sort();
}

interface Snapshot {
  readonly files: Record<string, string>;
  readonly status: string[];
  readonly refs: string;
  readonly commonDirectory: string[];
}

/** Bytes of every working-tree file, `git status --porcelain` of every checkout, every ref, and the common directory's entries. */
async function snapshot(root: string, worktrees: readonly string[]): Promise<Snapshot> {
  const files: Record<string, string> = {};
  const status: string[] = [];
  for (const tree of worktrees) {
    for (const path of await filesUnder(tree, (entry) => entry === '.git')) {
      const content = await readFile(join(tree, path)).catch(() => null);
      if (content !== null) files[join(tree, path)] = createHash('sha256').update(content).digest('hex');
    }
    status.push(await git(tree, ['status', '--porcelain', '--untracked-files=all']));
  }
  const refs = await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const commonDirectory = await filesUnder(join(root, '.git'), () => false);
  return { files, status, refs, commonDirectory };
}

describe('work-item dispatch command', () => {
  // SDLC-TEST-CASE: WI-0070-10000000_TC-INTERIM-FIXTURE-PARITY
  it('WI-0070-10000000_TC-INTERIM-FIXTURE-PARITY reports the stages the interim script reports for its own test fixture', async () => {
    const root = await fixture();
    const report = await dispatch(root);
    expect(stages(report)).toEqual(BASE_STAGES);
    expect(item(report, 'WI-0003')?.dependsOn).toEqual(['WI-0002']);
    expect(item(report, 'WI-0006')?.record).toBe(reviewPath('WI-0006'));

    // The script's second test: WI-0003 is unblocked once WI-0002 is committed complete.
    await commitOn(root, 'master', { [recordPath('WI-0002')]: workItem('WI-0002', 'complete') }, 'WI-0002 complete');
    const unblocked = await dispatch(root);
    expect(stages(unblocked)['WI-0003']).toEqual({ stage: 'implement' });
    expect(item(unblocked, 'WI-0002')).toBeUndefined();
    expect(stages(unblocked)['WI-0001']).toEqual({ stage: 'plan' });

    // The script's third test: rework is held while the work item depends on the incomplete WI-0002.
    const second = await fixture();
    await commitOn(second, 'master', { [recordPath('WI-0006')]: workItem('WI-0006', 'planned', { dependsOn: ['WI-0002'] }) }, 'WI-0006 depends on WI-0002');
    const held = item(await dispatch(second), 'WI-0006');
    expect(held?.stage).toBe('blocked');
    expect(held?.round).toBeUndefined();
    expect(held?.dependsOn).toEqual(['WI-0002']);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-STAGES-WITHOUT-BRANCH-WORK
  it('WI-0070-10000000_TC-STAGES-WITHOUT-BRANCH-WORK classifies planned, active, and out-of-lifecycle work items without context-branch commits', async () => {
    const root = await fixture();
    await commitOn(root, 'master', {
      [recordPath('WI-0011')]: workItem('WI-0011', 'planned'),
      [recordPath('WI-0012')]: workItem('WI-0012', 'planned', { dependsOn: ['WI-0004'] }),
      [recordPath('WI-0013')]: workItem('WI-0013', 'planned', { dependsOn: ['WI-0004', 'WI-0099', 'WI-0001'] }),
      [recordPath('WI-0014')]: workItem('WI-0014', 'active'),
      [recordPath('WI-0015')]: workItem('WI-0015', 'deferred'),
    }, 'items without branch work');
    // WI-0012's context branch exists at the master tip, without commits of its own.
    await git(root, ['branch', 'WI-0012-branch', 'master']);

    const report = await dispatch(root);
    expect(stages(report)).toMatchObject({
      'WI-0011': { stage: 'implement' },
      'WI-0012': { stage: 'implement' },
      'WI-0013': { stage: 'blocked' },
      'WI-0014': { stage: 'in-progress' },
      'WI-0015': { stage: 'other' },
    });
    expect(item(report, 'WI-0011')?.dependsOn).toBeUndefined();
    expect(item(report, 'WI-0012')?.dependsOn).toBeUndefined();
    expect(item(report, 'WI-0013')?.dependsOn).toEqual(['WI-0099', 'WI-0001']);
    for (const id of ['WI-0011', 'WI-0012', 'WI-0013', 'WI-0014', 'WI-0015']) expect(item(report, id)?.round, id).toBeUndefined();
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-UNREADABLE-RECORD
  it('WI-0070-10000000_TC-UNREADABLE-RECORD sends a work item with an unreadable record to the user and classifies the rest', async () => {
    const root = await fixture();
    await commitOn(root, 'master', { [recordPath('WI-0009')]: '{ "workItemId": "WI-0009", not json\n' }, 'WI-0009 broken record');
    const result = await run(['work-item', 'dispatch', '--json'], root);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(0);
    const report = JSON.parse(result.stdout.join('\n')) as DispatchReport;
    expect(stages(report)).toEqual({ ...BASE_STAGES, 'WI-0009': { stage: 'needs-user' } });
    expect(item(report, 'WI-0009')?.reason.length).toBeGreaterThan(0);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-REVIEW-ROUNDS
  it('WI-0070-10000000_TC-REVIEW-ROUNDS numbers review and rework rounds and stops after the third round', async () => {
    const root = await fixture();
    const observed: Array<{ stage: string; round?: number; record?: string }> = [];
    const observe = async (): Promise<void> => {
      const entry = item(await dispatch(root), 'WI-0005');
      observed.push({ stage: entry?.stage ?? 'missing', ...(entry?.round === undefined ? {} : { round: entry.round }), ...(entry?.record === undefined ? {} : { record: entry.record }) });
    };
    for (const round of [1, 2, 3]) {
      await implementationCommit(root, round);
      await observe();
      await changesRequested(root, round);
      await observe();
    }
    const record = reviewPath('WI-0005');
    expect(observed).toEqual([
      { stage: 'review', round: 1 },
      { stage: 'rework', round: 2, record },
      { stage: 'review', round: 2 },
      { stage: 'rework', round: 3, record },
      { stage: 'review', round: 3 },
      { stage: 'needs-user', round: 3 },
    ]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-BRANCH-INTEGRATE-AND-IN-PROGRESS
  it('WI-0070-10000000_TC-BRANCH-INTEGRATE-AND-IN-PROGRESS classifies integrate and in-progress from the context branch, with rework taking precedence', async () => {
    const root = await fixture();
    await commitOn(root, 'master', plannedWithTasks(['WI-0011', 'WI-0012', 'WI-0013', 'WI-0014']), 'branch items');
    // (a) the implementation record is active; a second (rework) record is implemented.
    await commitOn(root, 'WI-0011-branch', {
      [implementationPath('WI-0011')]: task('implementation', 'active'),
      [`${ITEMS}/WI-0011/steps/WI-0011-21000000-rework.yaml`]: task('rework', 'implemented'),
    }, 'WI-0011 started');
    // (b) implemented, then reviewed without requested changes, and the work item is not complete.
    await commitOn(root, 'WI-0012-branch', { [implementationPath('WI-0012')]: task('implementation', 'implemented') }, 'WI-0012 implemented');
    await commitOn(root, 'WI-0012-branch', { [reviewPath('WI-0012')]: task('review', 'reviewed', { decision: 'accepted' }) }, 'WI-0012 reviewed');
    // (c) the work item is complete on its branch.
    await commitOn(root, 'WI-0013-branch', { [recordPath('WI-0013')]: workItem('WI-0013', 'complete') }, 'WI-0013 complete');
    // (d) implemented, then a review commit that requests changes and also completes the work item.
    await commitOn(root, 'WI-0014-branch', { [implementationPath('WI-0014')]: task('implementation', 'implemented') }, 'WI-0014 implemented');
    await commitOn(root, 'WI-0014-branch', {
      [reviewPath('WI-0014')]: task('review', 'reviewed', { decision: 'Changes Requested' }),
      [recordPath('WI-0014')]: workItem('WI-0014', 'complete'),
    }, 'WI-0014 reviewed');

    const report = await dispatch(root);
    expect(stages(report)).toMatchObject({
      'WI-0011': { stage: 'in-progress' },
      'WI-0012': { stage: 'in-progress' },
      'WI-0013': { stage: 'integrate' },
      'WI-0014': { stage: 'rework', round: 2 },
    });
    expect(item(report, 'WI-0014')?.record).toBe(reviewPath('WI-0014'));
    expect(item(report, 'WI-0013')?.branch).toBe('WI-0013-branch');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-COMMITTED-ONLY-NO-WRITES
  it('WI-0070-10000000_TC-COMMITTED-ONLY-NO-WRITES ignores uncommitted changes and changes nothing', async () => {
    const root = await fixture();
    await commitOn(root, 'master', plannedWithTasks(['WI-0009'], 'active'), 'WI-0009 active');
    await commitOn(root, 'WI-0009-branch', { [implementationPath('WI-0009')]: task('implementation', 'active') }, 'WI-0009 started');
    const worktreeBase = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dispatch-worktree-'));
    temporaryDirectories.push(worktreeBase);
    const worktree = join(worktreeBase, 'WI-0009');
    await git(root, ['worktree', 'add', '--quiet', worktree, 'WI-0009-branch']);
    // Staged but not committed: implemented in the linked worktree, and WI-0002 complete in the main checkout.
    await write(worktree, implementationPath('WI-0009'), task('implementation', 'implemented'));
    await git(worktree, ['add', '--', implementationPath('WI-0009')]);
    await write(root, recordPath('WI-0002'), workItem('WI-0002', 'complete'));
    await git(root, ['add', '--', recordPath('WI-0002')]);

    const before = await snapshot(root, [root, worktree]);
    expect(before.status.join('\n')).toContain(implementationPath('WI-0009'));
    expect(before.status.join('\n')).toContain(recordPath('WI-0002'));
    expect(before.status.join('\n')).toContain(recordPath('WI-0001'));

    const report = await dispatch(root);
    expect(stages(report)).toMatchObject({
      'WI-0001': { stage: 'plan' },
      'WI-0002': { stage: 'implement' },
      'WI-0003': { stage: 'blocked' },
      'WI-0009': { stage: 'in-progress' },
    });
    expect(await snapshot(root, [root, worktree])).toEqual(before);

    const human = await run(['work-item', 'dispatch'], root);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout.find((line) => line.startsWith('WI-0009 '))).toContain('in-progress');
    expect(await snapshot(root, [root, worktree])).toEqual(before);

    // Run from the linked worktree too: the same committed facts, the same stages.
    expect(stages(await dispatch(worktree))).toEqual(stages(report));
    expect(await snapshot(root, [root, worktree])).toEqual(before);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-LOCKS
  it('WI-0070-10000000_TC-LOCKS reports the planner and integrator locks', async () => {
    const root = await fixture();
    const common = join(root, '.git');
    expect((await dispatch(root)).locks).toEqual({ planner: null, integrator: null });

    await mkdir(join(common, 'sdlc-integrator.lock'));
    await writeFile(join(common, 'sdlc-integrator.lock', 'owner.json'), JSON.stringify({ agent: 'sdlc-integrator' }));
    await mkdir(join(common, 'sdlc-planner.lock'));
    await mkdir(join(common, 'sdlc-main-checkout.lock'));
    await writeFile(join(common, 'sdlc-main-checkout.lock', 'owner.json'), JSON.stringify({ owner: 'sdlc-implementer' }));
    expect((await dispatch(root)).locks).toEqual({ planner: {}, integrator: { agent: 'sdlc-integrator' } });

    await writeFile(join(common, 'sdlc-integrator.lock', 'owner.json'), 'not json\n');
    expect((await dispatch(root)).locks).toEqual({ planner: {}, integrator: {} });

    await writeFile(join(common, 'sdlc-integrator.lock', 'owner.json'), '["sdlc-integrator"]\n');
    const locks = (await dispatch(root)).locks;
    expect(locks).toEqual({ planner: {}, integrator: {} });
    expect(Object.keys(locks).sort()).toEqual(['integrator', 'planner']);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-COMMAND-OUTPUT-AND-ERRORS
  it('WI-0070-10000000_TC-COMMAND-OUTPUT-AND-ERRORS lists every open work item in JSON and human form, and fails outside a repository', async () => {
    const root = await fixture();
    // A work-item directory with neither work-item-request.md nor work-item.json.
    await commitOn(root, 'master', { [`${ITEMS}/WI-0010/steps/WI-0010-20000000-implementation.yaml`]: task('implementation', 'planned') }, 'WI-0010 without records');

    const json = await run(['work-item', 'dispatch', '--json'], root);
    expect(json.code, json.stderr).toBe(0);
    const report = JSON.parse(json.stdout.join('\n')) as DispatchReport;
    expect(report.items.map((entry) => entry.workItemId).sort()).toEqual(['WI-0001', 'WI-0002', 'WI-0003', 'WI-0005', 'WI-0006', 'WI-0007', 'WI-0008']);
    for (const entry of report.items) {
      expect(STAGES, entry.workItemId).toContain(entry.stage);
      expect(typeof entry.reason, entry.workItemId).toBe('string');
      expect(entry.reason.trim().length, entry.workItemId).toBeGreaterThan(0);
    }

    const human = await run(['work-item', 'dispatch'], root);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stderr).toBe('');
    const lines = human.stdout.filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(report.items.length);
    for (const entry of report.items) {
      const matching = lines.filter((line) => line.startsWith(`${entry.workItemId} `));
      expect(matching, entry.workItemId).toHaveLength(1);
      expect(matching[0], entry.workItemId).toContain(` ${entry.stage} `);
      expect(matching[0], entry.workItemId).toContain(entry.reason);
    }
    expect(lines.find((line) => line.startsWith('WI-0005 '))).toContain('round 1');
    expect(lines.find((line) => line.startsWith('WI-0006 '))).toContain('round 2');
    expect(lines.find((line) => line.startsWith('WI-0002 '))).not.toContain('round');

    const help = await run(['work-item', '--help'], root);
    expect(help.code).toBe(0);
    expect(help.stdout.join('\n')).toMatch(/sdlc work-item dispatch\s/u);

    const outside = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dispatch-outside-'));
    temporaryDirectories.push(outside);
    expectFailure(await run(['work-item', 'dispatch', '--json'], outside));
    expectFailure(await run(['work-item', 'dispatch'], outside));
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0070-10000000_TC-RESPONSE-SCHEMA
  it('WI-0070-10000000_TC-RESPONSE-SCHEMA conforms to the closed cli-work-item-dispatch/v1 schema', async () => {
    const root = await fixture();
    const base = await dispatch(root);

    for (const round of [1, 2, 3]) {
      await implementationCommit(root, round);
      await changesRequested(root, round);
    }
    await commitOn(root, 'master', { [recordPath('WI-0009')]: '{ not json\n' }, 'WI-0009 broken record');
    const rounds = await dispatch(root);
    expect(item(rounds, 'WI-0005')).toMatchObject({ stage: 'needs-user', round: 3 });

    await mkdir(join(root, '.git', 'sdlc-integrator.lock'));
    await writeFile(join(root, '.git', 'sdlc-integrator.lock', 'owner.json'), JSON.stringify({ agent: 'sdlc-integrator', at: '2026-01-01T00:00:00.000Z' }));
    await mkdir(join(root, '.git', 'sdlc-planner.lock'));
    const locked = await dispatch(root);
    expect(locked.locks).toEqual({ planner: {}, integrator: { agent: 'sdlc-integrator', at: '2026-01-01T00:00:00.000Z' } });

    for (const [name, report] of [['base', base], ['review rounds', rounds], ['held locks', locked]] as const) {
      expect(report.schema, name).toBe(DISPATCH_SCHEMA_ID);
      await expect(validateAgainstSchema(DISPATCH_SCHEMA_PATH, report), name).resolves.toEqual([]);
    }

    const valid = JSON.parse(JSON.stringify(base)) as Record<string, unknown> & { items: Array<Record<string, unknown>> };
    const altered: Array<[string, unknown]> = [
      ['stage resume', { ...valid, items: [{ ...valid.items[0], stage: 'resume' }, ...valid.items.slice(1)] }],
      ['extra top-level property', { ...valid, start: [] }],
      ['extra item property', { ...valid, items: [{ ...valid.items[0], claimedBy: 'sdlc-planner' }, ...valid.items.slice(1)] }],
      ['locks removed', Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'locks'))],
      ['items removed', Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'items'))],
    ];
    for (const [name, document] of altered) {
      expect((await validateAgainstSchema(DISPATCH_SCHEMA_PATH, document)).length, name).toBeGreaterThan(0);
    }
  }, TIMEOUT);
});

// WI-0152: dependencies on other repositories' work items. Repository B is a second temporary repository
// (FIX-FOREIGN-REPO); HOME is switched, for one classification, to a temporary directory whose .sdlc/config.json
// holds the registry a case names (FIX-REGISTRY-HOME). Without an origin, a repository's ID is `local/<basename>`.

/** The repository ID `repositoryIdentifier` gives a fixture repository without an origin. */
function localId(root: string): string {
  return `local/${basename(root)}`;
}

/** The global work-item reference form of reference/v1. */
function globalReference(repositoryId: string, workItemId: string): string {
  return `sdlc://repo/${encodeURIComponent(repositoryId)}/${workItemId}#work-item.json%23work-item/${workItemId}`;
}

/** A global task reference: neither a bare ID nor a global work-item reference. */
const TASK_REFERENCE = `sdlc://repo/${encodeURIComponent('example.invalid/other/repository')}/WI-0009-20000000#task/WI-0009-20000000`;

/** FIX-FOREIGN-REPO: a repository whose master holds the given work items, each with the given status. */
async function foreignRepository(statuses: Readonly<Record<string, string>>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-dispatch-foreign-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, 'README.md', '# Foreign fixture\n');
  for (const [id, status] of Object.entries(statuses)) await write(root, recordPath(id), workItem(id, status));
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '-m', 'foreign fixture']);
  return root;
}

/** Run `work-item dispatch --json` with HOME holding a configuration whose `repositories` is `registry`. */
async function dispatchWith(root: string, registry: Readonly<Record<string, string>>): Promise<DispatchReport> {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-registry-home-'));
  temporaryDirectories.push(home);
  await write(home, '.sdlc/config.json', `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: registry }, null, 2)}\n`);
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    return await dispatch(root);
  } finally {
    process.env.HOME = saved;
  }
}

/** Planned dependents committed on A's master, each with the given dependsOn. */
async function addDependents(root: string, dependents: Readonly<Record<string, readonly unknown[]>>): Promise<void> {
  const files = Object.fromEntries(Object.entries(dependents).map(([id, dependsOn]) => [recordPath(id), workItem(id, 'planned', { dependsOn })]));
  await commitOn(root, 'master', files, 'WI-0152 dependents');
}

interface GitLog {
  /** Every recorded git process: its arguments, in order. */
  read(): Promise<string[][]>;
  restore(): void;
}

/**
 * FIX-GIT-PROCESS-LOG: a `git` wrapper first on PATH that appends its arguments, one process per line, to a log and
 * runs the real git with them unchanged. Fixture commands run with the environment captured before it is installed.
 */
async function recordGitProcesses(): Promise<GitLog> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-git-log-'));
  temporaryDirectories.push(directory);
  const realGit = (await execFileAsync('sh', ['-c', 'command -v git'], { encoding: 'utf8' })).stdout.trim();
  const log = join(directory, 'git.log');
  await writeFile(log, '');
  await write(directory, 'bin/git', `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
  await chmod(join(directory, 'bin', 'git'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${join(directory, 'bin')}:${saved ?? ''}`;
  return {
    read: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => line.split(' ')),
    restore: () => { process.env.PATH = saved; },
  };
}

/** The recorded processes run in `root` with `git -C <root>`. */
function processesIn(processes: readonly string[][], root: string): string[][] {
  return processes.filter((args) => args[0] === '-C' && args[1] === root);
}

/** The subcommand of one recorded process: the first argument after the `-C <path>` and `-c <setting>` options. */
function subcommand(args: readonly string[]): string | undefined {
  let index = 0;
  while (args[index] === '-C' || args[index] === '-c') index += 2;
  return args[index];
}

const NETWORK_SUBCOMMANDS = ['fetch', 'pull', 'ls-remote', 'push'];

describe('work-item dispatch with dependencies on other repositories (WI-0152)', () => {
  // SDLC-TEST-CASE: WI-0152-10000000_TC-DISPATCH-FOREIGN
  it('WI-0152-10000000_TC-DISPATCH-FOREIGN blocks on a foreign dependency that is not complete on its repository\'s primary branch', async () => {
    const foreign = await foreignRepository({ 'WI-0002': 'complete' });
    const entry = globalReference(localId(foreign), 'WI-0002');
    const root = await fixture();
    await commitOn(root, 'master', {
      [recordPath('WI-0010')]: workItem('WI-0010', 'planned', { dependsOn: [entry] }),
      [recordPath('WI-0006')]: workItem('WI-0006', 'planned', { dependsOn: [entry] }),
    }, 'WI-0010 and WI-0006 depend on B');

    const reports: Array<[string, DispatchReport]> = [];
    const complete = await dispatchWith(root, { other: foreign });
    reports.push(['complete', complete]);
    expect(item(complete, 'WI-0010')?.stage).toBe('implement');
    expect(item(complete, 'WI-0006')?.stage).toBe('rework');

    await write(foreign, recordPath('WI-0002'), workItem('WI-0002', 'active'));
    await git(foreign, ['commit', '--quiet', '-am', 'WI-0002 active']);
    await write(foreign, recordPath('WI-0002'), workItem('WI-0002', 'complete'));
    reports.push(['incomplete', await dispatchWith(root, { other: foreign })]);

    await git(foreign, ['checkout', '--quiet', '--', '.']);
    await git(foreign, ['rm', '--quiet', '-r', '--', `${ITEMS}/WI-0002`]);
    await git(foreign, ['commit', '--quiet', '-m', 'WI-0002 removed']);
    reports.push(['missing', await dispatchWith(root, { other: foreign })]);

    reports.push(['repository unavailable', await dispatchWith(root, { self: root })]);

    for (const [cause, report] of reports.slice(1)) {
      for (const id of ['WI-0010', 'WI-0006']) {
        const blocked = item(report, id);
        expect(blocked?.stage, `${cause} ${id}`).toBe('blocked');
        expect(blocked?.dependsOn, `${cause} ${id}`).toEqual([entry]);
        expect(blocked?.reason, `${cause} ${id}`).toContain(`${cause === 'repository unavailable' ? localId(foreign) : 'other'}/WI-0002 (${cause})`);
      }
    }
    for (const [name, report] of reports) {
      expect(report.schema, name).toBe(DISPATCH_SCHEMA_ID);
      await expect(validateAgainstSchema(DISPATCH_SCHEMA_PATH, report), name).resolves.toEqual([]);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0152-10000000_TC-DISPATCH-ENTRY-FORMS
  it('WI-0152-10000000_TC-DISPATCH-ENTRY-FORMS reads a global reference to the current repository as its bare ID and blocks an invalid entry as invalid', async () => {
    const root = await fixture();
    const entry = globalReference(localId(root), 'WI-0012');
    await commitOn(root, 'master', {
      [recordPath('WI-0011')]: workItem('WI-0011', 'planned', { dependsOn: [entry] }),
      [recordPath('WI-0012')]: workItem('WI-0012', 'complete'),
      [recordPath('WI-0013')]: workItem('WI-0013', 'planned', { dependsOn: [TASK_REFERENCE] }),
    }, 'WI-0011, WI-0012 and WI-0013');

    const first = await dispatchWith(root, { self: root });
    expect(item(first, 'WI-0011')?.stage).toBe('implement');

    await commitOn(root, 'master', { [recordPath('WI-0012')]: workItem('WI-0012', 'active') }, 'WI-0012 active');
    const second = await dispatchWith(root, { self: root });
    expect(item(second, 'WI-0011')?.stage).toBe('blocked');
    expect(item(second, 'WI-0011')?.dependsOn).toEqual([entry]);

    for (const [name, report] of [['run 1', first], ['run 2', second]] as const) {
      const invalid = item(report, 'WI-0013');
      expect(invalid?.stage, name).toBe('blocked');
      expect(invalid?.dependsOn, name).toEqual([TASK_REFERENCE]);
      expect(invalid?.reason, name).toContain(`${TASK_REFERENCE} (invalid)`);
      await expect(validateAgainstSchema(DISPATCH_SCHEMA_PATH, report), name).resolves.toEqual([]);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0152-10000000_TC-DISPATCH-CONTRACT-WORDING
  it('WI-0152-10000000_TC-DISPATCH-CONTRACT-WORDING says where a dependency must be complete in the dispatch/v1 descriptions', async () => {
    const schema = JSON.parse(await readFile(join(import.meta.dirname, '..', 'schemas', DISPATCH_SCHEMA_PATH), 'utf8')) as {
      $id: string;
      $defs: { Item: { properties: { dependsOn: { description: string }; stage: { description: string } } } };
    };
    expect(schema.$id).toBe(DISPATCH_SCHEMA_ID);
    const { dependsOn, stage } = schema.$defs.Item.properties;
    expect(dependsOn.description).toContain('as declared');
    expect(dependsOn.description).toContain('bare work-item IDs or global work-item references');
    expect(dependsOn.description).toContain('not complete on the primary branch of the dependency\'s own repository');
    expect(stage.description).toContain('blocked: a dependency is not complete on the primary branch of its own repository');
  });

  // SDLC-TEST-CASE: WI-0152-10000000_TC-DISPATCH-GIT-PROCESSES
  it('WI-0152-10000000_TC-DISPATCH-GIT-PROCESSES reads a foreign repository with a number of git processes that does not grow with the records read, and never fetches', async () => {
    const counts: number[] = [];
    for (const dependents of [['WI-0002'], ['WI-0002', 'WI-0003', 'WI-0004']]) {
      const foreign = await foreignRepository({ 'WI-0002': 'complete', 'WI-0003': 'complete', 'WI-0004': 'complete' });
      const root = await fixture();
      const ids = dependents.map((_, index) => `WI-00${String(20 + index)}`);
      await addDependents(root, Object.fromEntries(ids.map((id, index) => [id, [globalReference(localId(foreign), dependents[index]!)]])));
      const log = await recordGitProcesses();
      let report: DispatchReport;
      try {
        report = await dispatchWith(root, { other: foreign });
      } finally {
        log.restore();
      }
      const processes = await log.read();
      for (const id of ids) expect(item(report, id)?.stage, id).toBe('implement');
      for (const args of processes) expect(NETWORK_SUBCOMMANDS, args.join(' ')).not.toContain(subcommand(args));
      counts.push(processesIn(processes, foreign).length);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBe(counts[0]);
  }, TIMEOUT);
});

describe('work-item dispatch waits for the work items a request declares (WI-0156)', () => {
  // SDLC-TEST-CASE: WI-0156-10000000_TC-DISPATCH-COMMAND-REQUEST-BLOCKED
  it('WI-0156-10000000_TC-DISPATCH-COMMAND-REQUEST-BLOCKED classifies a request blocked while a declared dependency has no work-item.json on the primary branch', async () => {
    const root = await fixture();
    await commitOn(root, 'master', {
      [`${ITEMS}/WI-0020/work-item-request.md`]: '---\ntitle: Waiting request\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n  - WI-0099\n---\n\nPlan after WI-0001.\n',
      [`${ITEMS}/WI-0021/work-item-request.md`]: '---\ntitle: Prose request\npriority: high\n---\n\nDepends on WI-0001, which is request-only.\n',
    }, 'WI-0020 and WI-0021 requested');

    const first = await dispatch(root);
    expect(await validateAgainstSchema(DISPATCH_SCHEMA_PATH, first)).toEqual([]);
    const waiting = item(first, 'WI-0020');
    expect(waiting?.stage).toBe('blocked');
    expect(waiting?.dependsOn).toEqual(['WI-0001', 'WI-0099']);
    expect(waiting?.reason).toContain('WI-0001');
    expect(waiting?.reason).toContain('WI-0099');
    expect(waiting?.reason).not.toContain('WI-0002');
    expect(item(first, 'WI-0021')?.stage).toBe('plan');

    // The fixture leaves an untracked WI-0001 draft in the checkout; commitOn commits exactly the given content.
    await commitOn(root, 'master', {
      [recordPath('WI-0001')]: workItem('WI-0001', 'planned'),
      [recordPath('WI-0099')]: workItem('WI-0099', 'planned'),
    }, 'WI-0001 and WI-0099 planned');
    const second = await dispatch(root);
    expect(await validateAgainstSchema(DISPATCH_SCHEMA_PATH, second)).toEqual([]);
    expect(item(second, 'WI-0020')?.stage).toBe('plan');
    expect(item(second, 'WI-0020')?.dependsOn).toBeUndefined();
  }, TIMEOUT);
});

/**
 * FIX-DISPATCH-REPO for WI-0143: master holds a withdrawn request (WI-0001), a request without `status`
 * (WI-0002), a withdrawn work-item.json (WI-0003), and a planned item that depends on it (WI-0004).
 */
async function withdrawnFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dispatch-withdrawn-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `${ITEMS}/WI-0001/work-item-request.md`, '---\ntitle: Withdrawn request\npriority: medium\nstatus: withdrawn\n---\n\nBody.\n');
  await write(root, `${ITEMS}/WI-0002/work-item-request.md`, '---\ntitle: Written request\npriority: medium\n---\n\nBody.\n');
  await write(root, recordPath('WI-0003'), workItem('WI-0003', 'withdrawn'));
  await write(root, recordPath('WI-0004'), workItem('WI-0004', 'planned', { dependsOn: ['WI-0003'] }));
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '-m', 'withdrawn fixture']);
  return root;
}

describe('work-item dispatch of withdrawn work items (WI-0143)', () => {
  // SDLC-TEST-CASE: WI-0143-10000000_TC-DISPATCH-WITHDRAWN
  it('WI-0143-10000000_TC-DISPATCH-WITHDRAWN gives a withdrawn request stage other and blocks dependants of withdrawn items', async () => {
    const report = await dispatch(await withdrawnFixture());
    expect(stages(report)).toEqual({
      'WI-0001': { stage: 'other' },
      'WI-0002': { stage: 'plan' },
      'WI-0003': { stage: 'other' },
      'WI-0004': { stage: 'blocked' },
    });
    expect(item(report, 'WI-0001')?.reason).toContain('withdrawn');
    expect(item(report, 'WI-0004')?.dependsOn).toEqual(['WI-0003']);
  }, TIMEOUT);
});

describe('work-item dispatch with an abandoned work item (WI-0135)', () => {
  // SDLC-TEST-CASE: WI-0135-10000000_TC-DISPATCH-OTHER
  it('WI-0135-10000000_TC-DISPATCH-OTHER classifies an abandoned work item as other in work-item dispatch', async () => {
    const root = await fixture();
    await commitOn(root, 'master', plannedWithTasks(['WI-0016'], 'abandoned'), 'WI-0016 abandoned');
    await commitOn(root, 'WI-0016-branch', { [implementationPath('WI-0016')]: task('implementation', 'implemented') }, 'WI-0016 implemented');
    expect(await git(root, ['rev-list', '--count', 'master..WI-0016-branch'])).toBe('1');

    const report = await dispatch(root);
    expect(item(report, 'WI-0016')?.stage).toBe('other');
    expect(stages(report)).toEqual({ ...BASE_STAGES, 'WI-0016': { stage: 'other' } });
  }, TIMEOUT);
});

/** The `acceptance` mapping of a front-matter request for WI-0265, with the given decision (a string of YAML lines). */
function acceptanceYaml(decision: string): string {
  return `acceptance:\n  decision: ${decision}\n  reason: The request is ${decision}.\n  guidelinesVersion: 3\n  decidedBy: sdlc-request-acceptor\n  decidedAt: 2026-12-01T18:00:00Z\n`;
}

/**
 * FIX-DISPATCH-REPO for WI-0265: master holds a rejected request R (WI-0001), a request W without a decision
 * (WI-0002), an accepted request A (WI-0003) whose `dependsOn` is [R, W], and a request M (WI-0004) with a
 * malformed `acceptance` mapping whose `dependsOn` is [W]. The preview test of tests/claude-entry-dispatch.test.ts
 * builds the same repository.
 */
async function rejectedDependencyFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dispatch-rejected-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `${ITEMS}/WI-0001/work-item-request.md`, `---\ntitle: Rejected request\npriority: medium\n${acceptanceYaml('rejected')}---\n\nBody.\n`);
  await write(root, `${ITEMS}/WI-0002/work-item-request.md`, '---\ntitle: Written request\npriority: medium\n---\n\nBody.\n');
  await write(root, `${ITEMS}/WI-0003/work-item-request.md`, `---\ntitle: Accepted dependant\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n${acceptanceYaml('accepted')}---\n\nBody.\n`);
  await write(root, `${ITEMS}/WI-0004/work-item-request.md`, `---\ntitle: Malformed decision\npriority: medium\ndependsOn:\n  - WI-0002\n${acceptanceYaml('deferred')}---\n\nBody.\n`);
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '-m', 'rejected dependency fixture']);
  return root;
}

describe('work-item dispatch of a request that waits on a rejected request (WI-0265)', () => {
  // SDLC-TEST-CASE: WI-0265-10000000_TC-DISPATCH-REJECTED-DEPENDENCY
  it('WI-0265-10000000_TC-DISPATCH-REJECTED-DEPENDENCY keeps a request blocked on a rejected request and marks only that request rejected', async () => {
    const report = await dispatch(await rejectedDependencyFixture());
    const blocked = item(report, 'WI-0003');
    expect(blocked?.stage).toBe('blocked');
    expect(blocked?.dependsOn).toEqual(['WI-0001', 'WI-0002']);
    expect(blocked?.reason).toBe('request waits on dependencies without a work-item.json: WI-0001 (rejected), WI-0002');
    expect(item(report, 'WI-0004')?.stage).toBe('plan');
    expect(item(report, 'WI-0004')?.dependsOn).toBeUndefined();
    expect(item(report, 'WI-0002')?.stage).toBe('plan');
  }, TIMEOUT);
});

// WI-0119: `work-item dispatch agents` carries what the dispatcher reads from the interim script (the start list, the
// orchestrator-state stages, the attention entries, the counts), with the round limits of the repository's effective
// configuration. Every repository stores its own effective configuration in its Git common directory, so no case
// reads the live .claude/sdlc-orchestrator.json for the limits; the steward state and lock come from the sdlc
// checkout the CLI runs from and no assertion depends on them.

const AGENTS_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch-agents/v1';
const AGENTS_SCHEMA_PATH = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';
const ORCHESTRATOR = '.git/sdlc-orchestrator';

interface AgentsItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly round?: number;
  readonly commit?: string;
  readonly claimedBy?: string;
  readonly record?: string;
  readonly branch?: string;
}

interface AgentsStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly prompt: string;
  readonly round?: number;
}

interface AgentsReport {
  readonly schema: string;
  readonly repository: string;
  readonly primaryBranch: string;
  readonly caps: Record<string, number>;
  readonly locks: Record<string, unknown>;
  readonly claims: ReadonlyArray<Record<string, unknown>>;
  readonly counts: Record<string, unknown>;
  readonly attention: ReadonlyArray<Record<string, unknown>>;
  readonly items: readonly AgentsItem[];
  readonly start: readonly AgentsStart[];
}

/** The stored effective configuration of `root`, with the round limits a case needs. */
async function storeConfiguration(root: string, overrides: Record<string, unknown> = {}): Promise<void> {
  await write(root, `${ORCHESTRATOR}/config.json`, `${JSON.stringify({ reviewRounds: 3, strategyRounds: 3, ...overrides }, null, 2)}\n`);
}

async function agentsRun(root: string, args: readonly string[] = ['--json']): Promise<RunResult> {
  return run(['work-item', 'dispatch', 'agents', ...args], root);
}

async function agents(root: string): Promise<AgentsReport> {
  const result = await agentsRun(root);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout.join('\n')) as AgentsReport;
}

function agentsItem(report: AgentsReport, workItemId: string): AgentsItem | undefined {
  return report.items.find((entry) => entry.workItemId === workItemId);
}

/** The process id of a process that has ended. */
async function endedProcessId(): Promise<number> {
  const { stdout } = await execFileAsync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(stdout);
}

/** A strategy round recorded on WI-0001's planning branch, after its planning commit. */
async function planWithStrategyRound(root: string, verdict: string): Promise<string> {
  await commitOn(root, 'WI-0001-planning', { [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'planned', { note: 'planned' }) }, 'WI-0001 planning');
  const commit = await git(root, ['rev-parse', 'WI-0001-planning']);
  const findings = { workItemId: 'WI-0001', round: 1, commit, verdict, findings: [] };
  await commitOn(root, 'WI-0001-planning', { [`${ITEMS}/WI-0001/strategy-review/round-1.json`]: `${JSON.stringify(findings)}\n` }, 'WI-0001 strategy review round 1');
  return commit;
}

/**
 * FIX-DISPATCH-REPOSITORY with orchestrator state: a planning branch for the request-only WI-0001 holding a
 * planning commit and no strategy review, a needs-user flag on WI-0008, an implementer claim on WI-0002, and a
 * claim on the complete WI-0004 whose entry session is gone.
 */
async function agentsFixture(): Promise<{ readonly root: string; readonly planningCommit: string }> {
  const root = await fixture();
  await storeConfiguration(root);
  await commitOn(root, 'WI-0001-planning', { [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'planned', { note: 'planned' }) }, 'WI-0001 planning');
  const planningCommit = await git(root, ['rev-parse', 'WI-0001-planning']);
  await write(root, `${ORCHESTRATOR}/items/WI-0008.json`, `${JSON.stringify({ needsUser: { by: 'sdlc-implementer', reason: 'which schema applies?' } }, null, 2)}\n`);
  const claim = (workItemId: string, stage: string, agent: string, entryPid: number | null): string => `${JSON.stringify({ workItemId, stage, agent, at: '2026-01-01T00:00:00.000Z', entryPid }, null, 2)}\n`;
  await write(root, `${ORCHESTRATOR}/claims/WI-0002.json`, claim('WI-0002', 'implement', 'sdlc-implementer', null));
  await write(root, `${ORCHESTRATOR}/claims/WI-0004.json`, claim('WI-0004', 'plan', 'sdlc-planner', await endedProcessId()));
  return { root, planningCommit };
}

describe('work-item dispatch agents command (WI-0119)', () => {
  // SDLC-TEST-CASE: WI-0119-10000000_TC-AGENTS-REPORT
  it('WI-0119-10000000_TC-AGENTS-REPORT carries the start list, the orchestrator-state stages, the attention entries and the counts', async () => {
    const { root, planningCommit } = await agentsFixture();
    const report = await agents(root);

    expect(report.schema).toBe(AGENTS_SCHEMA_ID);
    expect(report.repository).toBe(root);
    expect(report.primaryBranch).toBe('master');
    expect(await validateAgainstSchema(AGENTS_SCHEMA_PATH, report)).toEqual([]);

    // The stages that come from orchestrator state, and the rounds and commits that come from Git.
    expect(agentsItem(report, 'WI-0001')).toMatchObject({ stage: 'strategy-review', round: 1, commit: planningCommit });
    expect(agentsItem(report, 'WI-0008')).toMatchObject({ stage: 'needs-user', reason: expect.stringContaining('which schema applies?') });
    expect(agentsItem(report, 'WI-0002')).toMatchObject({ stage: 'implement', claimedBy: 'sdlc-implementer' });
    expect(agentsItem(report, 'WI-0005')).toMatchObject({ stage: 'review', round: 1 });
    expect(agentsItem(report, 'WI-0006')).toMatchObject({ stage: 'rework', round: 2, record: reviewPath('WI-0006') });
    expect(agentsItem(report, 'WI-0007')).toMatchObject({ stage: 'integrate' });
    expect(agentsItem(report, 'WI-0003')).toMatchObject({ stage: 'blocked' });

    // The start list, after the caps, the claims and the locks, with a complete prompt for each agent.
    const starts = Object.fromEntries(report.start.map((entry) => [entry.workItemId, entry]));
    expect(Object.keys(starts).filter((id) => id.startsWith('WI-')).sort()).toEqual(['WI-0001', 'WI-0005', 'WI-0006', 'WI-0007']);
    expect(starts['WI-0001']).toMatchObject({ stage: 'strategy-review', agent: 'sdlc-strategy-reviewer', round: 1 });
    expect(starts['WI-0005']).toMatchObject({ stage: 'review', agent: 'sdlc-reviewer', round: 1 });
    expect(starts['WI-0006']).toMatchObject({ stage: 'rework', agent: 'sdlc-implementer', round: 2 });
    expect(starts['WI-0007']).toMatchObject({ stage: 'integrate', agent: 'sdlc-integrator' });
    for (const id of ['WI-0001', 'WI-0005', 'WI-0006', 'WI-0007']) {
      const entry = starts[id]!;
      expect(entry.prompt, id).toContain(`Repository: ${root}`);
      expect(entry.prompt, id).toContain(`Work item: ${id}`);
      expect(entry.prompt, id).toContain(`Stage: ${entry.stage}`);
    }
    expect(starts['WI-0001']!.prompt).toContain(`Commit: ${planningCommit}`);
    expect(starts['WI-0006']!.prompt).toContain(`Record: ${reviewPath('WI-0006')}`);

    // The claims, and the attention entry for the claim of an ended entry session on an item that is not open.
    expect(report.claims.map((claim) => claim.workItemId)).toEqual(['WI-0002', 'WI-0004']);
    expect(report.claims.find((claim) => claim.workItemId === 'WI-0004')).toMatchObject({ stale: true });
    expect(report.attention).toContainEqual(expect.objectContaining({ kind: 'stale-claim', stage: 'needs-user', workItemId: 'WI-0004' }));

    // The counts are the number of items per stage.
    const perStage: Record<string, number> = {};
    for (const entry of report.items) perStage[entry.stage] = (perStage[entry.stage] ?? 0) + 1;
    expect(Object.fromEntries(Object.entries(report.counts).filter(([key]) => !['requires-approval', 'byEffectivePriority'].includes(key)))).toEqual(perStage);

    // Without --json: a line for each start entry and for each needs-user item and attention entry.
    const human = await agentsRun(root, []);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stderr).toBe('');
    const lines = human.stdout.filter((line) => line.trim().length > 0);
    const startLines = lines.filter((line) => line.startsWith('start '));
    expect(startLines).toHaveLength(report.start.length);
    for (const entry of report.start) {
      const line = startLines.find((candidate) => candidate.split(/\s+/u)[1] === entry.workItemId);
      expect(line, entry.workItemId).toContain(entry.stage);
      expect(line, entry.workItemId).toContain(entry.agent);
      if (entry.round !== undefined) expect(line, entry.workItemId).toContain(`round ${entry.round}`);
    }
    const questions = lines.filter((line) => line.startsWith('needs-user '));
    expect(questions.find((line) => line.includes('WI-0008'))).toContain('which schema applies?');
    expect(questions.find((line) => line.includes('WI-0004'))).toContain('stale claim');
    expect(questions).toHaveLength(report.items.filter((entry) => entry.stage === 'needs-user').length + report.attention.filter((entry) => entry.stage === 'needs-user').length);
    expect(lines).toHaveLength(startLines.length + questions.length);

    // `work-item dispatch --help` lists the nested command.
    const help = await run(['work-item', 'dispatch', '--help'], root);
    expect(help.code).toBe(0);
    expect(help.stdout.join('\n')).toMatch(/work-item dispatch agents\b/u);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0119-10000000_TC-AGENTS-SCHEMA-CLOSED
  it('WI-0119-10000000_TC-AGENTS-SCHEMA-CLOSED rejects a response with an unknown property, a stage outside the enum, a start entry without a prompt or no start list', async () => {
    const { root } = await agentsFixture();
    const report = await agents(root);
    expect(await validateAgainstSchema(AGENTS_SCHEMA_PATH, report)).toEqual([]);

    const valid = JSON.parse(JSON.stringify(report)) as Record<string, unknown> & { items: Array<Record<string, unknown>>; start: Array<Record<string, unknown>> };
    const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key));
    const altered: Array<[string, unknown]> = [
      ['unknown top-level property', { ...valid, extra: true }],
      ['unknown item property', { ...valid, items: [{ ...valid.items[0], extra: true }, ...valid.items.slice(1)] }],
      ['unknown start property', { ...valid, start: [{ ...valid.start[0], extra: true }, ...valid.start.slice(1)] }],
      ['stage outside the enum', { ...valid, items: [{ ...valid.items[0], stage: 'finished' }, ...valid.items.slice(1)] }],
      ['start entry without a prompt', { ...valid, start: [Object.fromEntries(Object.entries(valid.start[0]!).filter(([key]) => key !== 'prompt')), ...valid.start.slice(1)] }],
      ['no start list', without('start')],
      ['no items', without('items')],
      ['another schema', { ...valid, schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch/v1' }],
    ];
    for (const [name, document] of altered) {
      expect((await validateAgainstSchema(AGENTS_SCHEMA_PATH, document)).length, name).toBeGreaterThan(0);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0119-10000000_TC-AGENTS-CURRENT-RULES-SCHEMA
  it('WI-0119-10000000_TC-AGENTS-CURRENT-RULES-SCHEMA validates for an open amendment request, a held work item, integrator locks per merge target and their stale-lock entries', async () => {
    const { root } = await agentsFixture();
    const orchestrator = join(root, ORCHESTRATOR);
    const request = { status: 'requested', by: 'sdlc-implementer', reason: 'the criterion cannot be met as worded', amendments: [{ target: 'WI-0005_REQ_001_AC_001', text: 'The new description.' }], conflictsWith: [] };
    await write(root, `${ORCHESTRATOR}/items/WI-0005.json`, `${JSON.stringify({ amendment: request }, null, 2)}\n`);
    await write(root, `${ORCHESTRATOR}/items/WI-0007.json`, `${JSON.stringify({ hold: { reason: 'the user merges it by hand' } }, null, 2)}\n`);
    // An entry session held by this process, and an integrator lock for the primary branch and one for another merge target.
    await mkdir(join(orchestrator, 'entry.lock'), { recursive: true });
    await writeFile(join(orchestrator, 'entry.lock', 'owner.json'), JSON.stringify({ pid: process.pid, at: '2026-01-01T00:00:00.000Z' }));
    for (const lock of ['sdlc-integrator.lock', `sdlc-integrator.lock.${encodeURIComponent('release/1')}`]) {
      await mkdir(join(root, '.git', lock), { recursive: true });
      await writeFile(join(root, '.git', lock, 'owner.json'), JSON.stringify({ owner: 'sdlc-integrator', at: '2026-01-01T00:00:00.000Z' }));
    }

    const report = await agents(root);
    expect(await validateAgainstSchema(AGENTS_SCHEMA_PATH, report)).toEqual([]);
    expect(agentsItem(report, 'WI-0005')).toMatchObject({ stage: 'amendment-review', branch: 'WI-0005-branch' });
    expect(report.items.find((entry) => entry.workItemId === 'WI-0005')).toHaveProperty('amendment', request);
    const entry = report.start.find((candidate) => candidate.workItemId === 'WI-0005');
    expect(entry?.agent).toBe('sdlc-reviewer');
    expect(entry?.prompt.split('\n')).toContain('Stage: amendment-review');
    expect(agentsItem(report, 'WI-0007')).toMatchObject({ stage: 'blocked' });
    expect(agentsItem(report, 'WI-0007')?.reason).toMatch(/^held for manual handling/u);
    expect(Object.keys(report.locks.integrator as Record<string, unknown>).sort()).toEqual(['master', 'release/1']);
    expect(report.caps).toHaveProperty('integratorPerTarget', 1);
    expect(report.caps).not.toHaveProperty('integrator');
    const stale = report.attention.filter((attention) => attention.kind === 'stale-lock' && attention.lock === 'integrator');
    expect(stale.map((attention) => attention.target).sort()).toEqual(['master', 'release/1']);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0119-10000000_TC-AGENTS-OUTSIDE-REPOSITORY
  it('WI-0119-10000000_TC-AGENTS-OUTSIDE-REPOSITORY exits 1 with an error on stderr and nothing on stdout outside a Git repository', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'sdlc-work-item-dispatch-agents-outside-'));
    temporaryDirectories.push(outside);
    for (const args of [['--json'], []]) {
      const result = await agentsRun(outside, args);
      expectFailure(result);
      // The command ran and failed to find a repository; it is not an unknown command.
      expect(result.stderr).not.toMatch(/unknown|not recognized/iu);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0119-10000000_TC-CONFIGURED-ROUND-LIMITS
  it('WI-0119-10000000_TC-CONFIGURED-ROUND-LIMITS applies the configured review and strategy round limits, and the dispatch command keeps its fixed limit', async () => {
    const root = await fixture();
    // WI-0006: a second implementation round, and a second review that requests changes.
    await commitOn(root, 'WI-0006-branch', { [implementationPath('WI-0006')]: task('implementation', 'implemented', null, 'round 2') }, 'WI-0006 implementation round 2');
    await commitOn(root, 'WI-0006-branch', { [reviewPath('WI-0006')]: task('review', 'reviewed', { decision: 'changes_requested' }, 'round 2') }, 'WI-0006 review round 2');
    await storeConfiguration(root, { reviewRounds: 2 });
    const atLimit = agentsItem(await agents(root), 'WI-0006');
    expect(atLimit).toMatchObject({ stage: 'needs-user', round: 2 });
    expect(item(await dispatch(root), 'WI-0006')).toMatchObject({ stage: 'rework', round: 3 });
    await storeConfiguration(root, { reviewRounds: 3 });
    expect(agentsItem(await agents(root), 'WI-0006')).toMatchObject({ stage: 'rework', round: 3 });

    // WI-0001: strategy round 1 returned revise.
    await planWithStrategyRound(root, 'revise');
    await storeConfiguration(root, { strategyRounds: 1 });
    expect(agentsItem(await agents(root), 'WI-0001')).toMatchObject({ stage: 'needs-user', round: 1 });
    await storeConfiguration(root, { strategyRounds: 2 });
    expect(agentsItem(await agents(root), 'WI-0001')).toMatchObject({ stage: 'plan-revise', round: 2 });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0119-10000000_TC-AGENTS-READ-ONLY
  it('WI-0119-10000000_TC-AGENTS-READ-ONLY changes no file, ref, index entry or state record, also when the session configuration file changed', async () => {
    const { root } = await agentsFixture();
    // A held lock, an event log, and a session whose configuration file resolves to something other than the stored configuration.
    await mkdir(join(root, '.git', 'sdlc-integrator.lock'));
    await writeFile(join(root, '.git', 'sdlc-integrator.lock', 'owner.json'), JSON.stringify({ agent: 'sdlc-integrator', at: '2026-01-01T00:00:00.000Z' }));
    await write(root, `${ORCHESTRATOR}/events.jsonl`, `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'claim' })}\n`);
    const configurationDirectory = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-agents-config-'));
    temporaryDirectories.push(configurationDirectory);
    const configurationFile = join(configurationDirectory, 'sdlc-orchestrator.json');
    await writeFile(configurationFile, `${JSON.stringify({ reviewRounds: 5, strategyRounds: 5 })}\n`);
    await write(root, `${ORCHESTRATOR}/session.json`, `${JSON.stringify({ configFile: configurationFile, overrides: {} })}\n`);

    const hashes = async (): Promise<Record<string, string>> => {
      const result: Record<string, string> = {};
      for (const path of await filesUnder(join(root, '.git'), () => false)) {
        const content = await readFile(join(root, '.git', path)).catch(() => null);
        result[path] = content === null ? 'directory' : createHash('sha256').update(content).digest('hex');
      }
      return result;
    };
    // An uncommitted draft stays uncommitted: the planning commit above switched the checkout, which removed the fixture's.
    await write(root, recordPath('WI-0001'), workItem('WI-0001', 'planned', { note: 'draft' }));
    const before = { snapshot: await snapshot(root, [root]), hashes: await hashes() };
    expect(before.snapshot.status.join('\n')).toContain(recordPath('WI-0001'));

    const json = await agentsRun(root, ['--json']);
    expect(json.code, json.stderr).toBe(0);
    expect((JSON.parse(json.stdout.join('\n')) as AgentsReport).start.length).toBeGreaterThan(0);
    const human = await agentsRun(root, []);
    expect(human.code, human.stderr).toBe(0);

    expect(await snapshot(root, [root])).toEqual(before.snapshot);
    expect(await hashes()).toEqual(before.hashes);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0119-10000000_TC-REWORK-RECORD-NEXT-ROUND
  it('WI-0119-10000000_TC-REWORK-RECORD-NEXT-ROUND yields review with the next round for a rework record committed implemented after a review that requested changes', async () => {
    const root = await fixture();
    await storeConfiguration(root);
    await changesRequested(root, 1);
    const reviewCommit = await git(root, ['rev-parse', 'WI-0005-branch']);
    expect(item(await dispatch(root), 'WI-0005')).toMatchObject({ stage: 'rework', round: 2 });

    // Only a rework task record is committed after the review.
    const rework = `${ITEMS}/WI-0005/steps/WI-0005-25000000-rework.yaml`;
    await commitOn(root, 'WI-0005-branch', { [rework]: task('rework', 'implemented') }, 'WI-0005 rework implemented');
    expect(await git(root, ['rev-parse', `WI-0005-branch:${implementationPath('WI-0005')}`])).toBe(await git(root, ['rev-parse', `${reviewCommit}:${implementationPath('WI-0005')}`]));
    expect(await git(root, ['diff', '--name-only', reviewCommit, 'WI-0005-branch'])).toBe(rework);

    expect(item(await dispatch(root), 'WI-0005')).toMatchObject({ stage: 'review', round: 2 });
    expect(agentsItem(await agents(root), 'WI-0005')).toMatchObject({ stage: 'review', round: 2 });
  }, TIMEOUT);
});
