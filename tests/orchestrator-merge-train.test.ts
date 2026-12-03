import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

// WI-0274: the merge train. The train script and the state script run as child processes of this worktree's scripts
// on temporary repositories with their own orchestrator configuration in their Git common directories, a temporary
// HOME, and Git's global and system configuration ignored; `classifyRepository` is imported from the dispatch script.
// Every work item is a copy of the stored WI-0082 fixture (a complete work item whose records validate unchanged),
// renamed, so the train's `validate` step runs on records that are valid. The train runs the built CLI (`yarn build`
// runs before `yarn test`).

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, '..');
const scripts = join(repositoryRoot, '.claude', 'scripts');
const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');
const trainScript = join(scripts, 'sdlc-merge-train.mjs');
const TRAILER = 'Merged-By: merge train tests <merge-train-tests@example.invalid>';
const SOURCE_ID = 'WI-0082';
const SOURCE_BRANCH = 'WI-0082-polarity-example-sites';
// Every fixture commit has one author date, so that the ranking of two `integrate` items of one priority falls to their ids.
const AUTHOR_DATE = '@1767225600 +0000';

// Generous: a pass starts the state script and the CLI several times per item, and the suite may run on a loaded host.
const TEST_TIMEOUT_MS = 240_000;

const temporaryDirectories: string[] = [];
const children: ChildProcess[] = [];

beforeAll(() => {
  if (!existsSync(join(repositoryRoot, 'dist', 'cli', 'main.js'))) throw new Error('the merge train tests need the built CLI: run yarn build first');
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Fixture {
  readonly base: string;
  readonly main: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly gateLog: string;
  readonly probe: string;
  /** The work items added so far, by id. */
  readonly items: Map<string, Item>;
}

interface Item {
  readonly id: string;
  readonly branch: string;
  readonly worktree: string;
  readonly spec: ItemSpec;
}

interface ItemSpec {
  readonly id: string;
  /** The priority of the work item's record on the primary branch. */
  readonly priority?: string;
  /** The `dependsOn` of the work item's record on the primary branch. */
  readonly dependsOn?: readonly string[];
  /** The ownedPaths the implementation task declares. */
  readonly ownedPaths?: readonly string[];
  /** Code commits on the branch, oldest first, each a map from path to content. */
  readonly commits?: ReadonlyArray<Readonly<Record<string, string>>>;
  /** Not yet reviewed: the work item is active, its implementation is implemented, and it has no review task. */
  readonly pending?: boolean;
  readonly review?: { readonly status?: string; readonly decision?: string; readonly finding?: { readonly severity: string; readonly status: string } };
  /** Remove a required property from the work-item.json of the branch: `validate` fails, the status stays complete. */
  readonly breakRecord?: boolean;
}

interface Run {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface Options {
  readonly gates?: readonly string[];
  readonly reviewRounds?: number;
}

async function git(fx: Fixture, args: readonly string[], cwd: string = fx.main): Promise<string> {
  return (await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: fx.environment })).stdout.trim();
}

async function gitStatus(fx: Fixture, args: readonly string[], cwd: string = fx.main): Promise<number> {
  try {
    await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: fx.environment });
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? 1;
  }
}

/** The lines of `shared.txt` and its relatives: `n` lines, `replacements` replacing lines by number. */
function lines(count: number, replacements: Readonly<Record<number, string>> = {}): string {
  return `${Array.from({ length: count }, (_value, index) => replacements[index + 1] ?? `line ${String(index + 1).padStart(2, '0')}`).join('\n')}\n`;
}

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function commit(fx: Fixture, cwd: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  await writeFiles(cwd, files);
  await git(fx, ['add', '-A'], cwd);
  await git(fx, ['commit', '--quiet', '-m', message], cwd);
  return git(fx, ['rev-parse', 'HEAD'], cwd);
}

/**
 * FIX-MERGE-TRAIN-REPOSITORY: a main checkout on master with a local Git identity, a temporary HOME, its own
 * orchestrator configuration (the gates and the commit trailer), and a probe script that appends the lock owners, the
 * working directory and HEAD to a log. Work items are added with addItems().
 */
async function createFixture(options: Options = {}): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-merge-train-')));
  temporaryDirectories.push(base);
  const main = join(base, 'main');
  const home = join(base, 'home');
  await mkdir(main, { recursive: true });
  await mkdir(home, { recursive: true });
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: AUTHOR_DATE };
  delete environment.GIT_CONFIG_GLOBAL;
  delete environment.SDLC_CONFIG;
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete environment[name];
  const probe = join(base, 'probe.sh');
  const fx: Fixture = { base, main, environment, gateLog: join(base, 'gates.log'), probe, items: new Map() };
  await git(fx, ['init', '--quiet', '--initial-branch=master']);
  await git(fx, ['config', 'user.name', 'merge train tests']);
  await git(fx, ['config', 'user.email', 'merge-train-tests@example.invalid']);
  await writeFile(probe, [
    '#!/bin/sh',
    '# usage: probe.sh <label> <log>: one line with the owners of the two locks, the working directory and HEAD',
    `owner() { if [ -f "$1/owner.json" ]; then sed -n 's/.*"owner": "\\([^"]*\\)".*/\\1/p' "$1/owner.json"; else echo free; fi; }`,
    `echo "$1 integrator=$(owner '${main}/.git/sdlc-integrator.lock') main=$(owner '${main}/.git/sdlc-main-checkout.lock') cwd=$(pwd -P) head=$(git rev-parse HEAD)" >> "$2"`,
    '',
  ].join('\n'));
  await chmod(probe, 0o755);
  await commit(fx, main, {
    'README.md': 'merge train fixture\n', '.gitignore': '.claude/.scratch/\n', 'shared.txt': lines(20), 'conflict.txt': 'conflict base\nsecond\nthird\n', 'd.txt': 'd base\n', 'k.txt': 'k base\n',
  }, 'fixture');
  await mkdir(join(main, '.git', 'sdlc-orchestrator'), { recursive: true });
  const config = { gates: options.gates ?? ['true'], commitTrailer: TRAILER, reviewRounds: options.reviewRounds ?? 3, strategyRounds: 3 };
  await writeFile(join(main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  return fx;
}

function renamed(text: string, id: string): string {
  return text.replaceAll(SOURCE_BRANCH, `${id}-branch`).replaceAll(SOURCE_ID, id);
}

/** The records of a copy of the stored fixture for `spec`, as path (relative to the repository root) to content. */
async function itemRecords(spec: ItemSpec, complete: boolean): Promise<Record<string, string>> {
  const { id } = spec;
  const source = join(storedWorkItemFixtures, SOURCE_ID);
  const directory = `.docs/work-items/${id}`;
  const workItem = JSON.parse(renamed(await readFile(join(source, 'work-item.json'), 'utf8'), id)) as Record<string, unknown>;
  if (!complete) workItem.status = 'active';
  if (spec.breakRecord === true) delete workItem.objective;
  const files: Record<string, string> = { [`${directory}/work-item.json`]: `${JSON.stringify(workItem, null, 2)}\n` };
  const task = async (suffix: string): Promise<Record<string, any>> => YAML.parse(renamed(await readFile(join(source, 'steps', `${SOURCE_ID}-${suffix}.yaml`), 'utf8'), id));
  const strategy = await task('10000000-test-strategy');
  files[`${directory}/steps/${id}-10000000-test-strategy.yaml`] = YAML.stringify(strategy);
  const implementation = await task('20000000-implementation');
  if (spec.ownedPaths !== undefined) {
    implementation.governance.ownedPaths = [...spec.ownedPaths];
    implementation.task.intent.ownedPaths = [...spec.ownedPaths];
  }
  if (!complete) implementation.task.status = 'implemented';
  files[`${directory}/steps/${id}-20000000-implementation.yaml`] = YAML.stringify(implementation);
  if (complete) {
    const review = await task('30000000-review');
    if (spec.review?.status !== undefined) review.task.status = spec.review.status;
    if (spec.review?.decision !== undefined) review.task.result.decision = spec.review.decision;
    if (spec.review?.finding !== undefined) Object.assign(review.task.result.findings[0], spec.review.finding);
    files[`${directory}/steps/${id}-30000000-review.yaml`] = YAML.stringify(review);
  }
  return files;
}

/** The record of the work item on the primary branch: active, with the priority and dependencies of the spec. */
async function masterRecord(spec: ItemSpec): Promise<string> {
  const source = JSON.parse((await itemRecords(spec, true))[`.docs/work-items/${spec.id}/work-item.json`]) as Record<string, unknown>;
  source.status = 'active';
  if (spec.priority !== undefined) source.priority = spec.priority;
  if (spec.dependsOn !== undefined) source.dependsOn = [...spec.dependsOn];
  return `${JSON.stringify(source, null, 2)}\n`;
}

/**
 * Adds work items: their records on master (one commit), then for each a branch cut from that commit, checked out in
 * its own worktree, with its code commits and one commit of its records (complete, unless the spec is pending).
 */
async function addItems(fx: Fixture, specs: readonly ItemSpec[]): Promise<void> {
  const records: Record<string, string> = {};
  for (const spec of specs) records[`.docs/work-items/${spec.id}/work-item.json`] = await masterRecord(spec);
  await commit(fx, fx.main, records, `records of ${specs.map((spec) => spec.id).join(', ')}`);
  for (const spec of specs) {
    const branch = `${spec.id}-branch`;
    const worktree = join(fx.base, `wt-${spec.id}`);
    await git(fx, ['worktree', 'add', '--quiet', '-b', branch, worktree, 'master']);
    for (const [index, files] of (spec.commits ?? []).entries()) await commit(fx, worktree, files, `${spec.id} change ${index + 1}`);
    await commit(fx, worktree, await itemRecords(spec, spec.pending !== true), `${spec.id} records`);
    fx.items.set(spec.id, { id: spec.id, branch, worktree, spec });
  }
}

/** Completes a pending item: its review task, and its work item and implementation complete, in one commit. */
async function completeItem(fx: Fixture, id: string): Promise<string> {
  const item = fx.items.get(id)!;
  return commit(fx, item.worktree, await itemRecords(item.spec, true), `${id} reviewed`);
}

async function run(fx: Fixture, script: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { cwd: fx.main, encoding: 'utf8', env: { ...fx.environment, ...extra } });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

function state(fx: Fixture, args: readonly string[]): Promise<Run> {
  return run(fx, stateScript, [...args, '--repository', fx.main]);
}

/** One pass of the merge train. */
function pass(fx: Fixture, extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  return run(fx, trainScript, ['--once', '--repository', fx.main], extra);
}

function outputLines(result: Run): string[] {
  return result.stdout.split('\n').filter(Boolean);
}

function masterTip(fx: Fixture): Promise<string> {
  return git(fx, ['rev-parse', 'refs/heads/master']);
}

async function branchTip(fx: Fixture, id: string): Promise<string> {
  return git(fx, ['rev-parse', `refs/heads/${id}-branch`]);
}

function orchestratorFile(fx: Fixture, ...path: string[]): string {
  return join(fx.main, '.git', 'sdlc-orchestrator', ...path);
}

async function readJson(path: string): Promise<any> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

async function itemState(fx: Fixture, id: string): Promise<Record<string, any>> {
  return (await readJson(orchestratorFile(fx, 'items', `${id}.json`))) ?? {};
}

async function trainRecord(fx: Fixture): Promise<{ pid: number; primaryBranch: string; primaryTip: string; left: Array<{ workItemId: string; tip: string; reason: string }> } | undefined> {
  return readJson(orchestratorFile(fx, 'merge-train.json'));
}

/** The merge commits `master` gained since `before`, oldest first, on its first-parent history. */
async function merges(fx: Fixture, before: string): Promise<string[]> {
  return (await git(fx, ['rev-list', '--first-parent', '--reverse', `${before}..refs/heads/master`])).split('\n').filter(Boolean);
}

async function parents(fx: Fixture, commitId: string): Promise<string[]> {
  return (await git(fx, ['rev-list', '--parents', '-n', '1', commitId])).split(' ').slice(1);
}

async function subject(fx: Fixture, commitId: string): Promise<string> {
  return git(fx, ['log', '-1', '--format=%s', commitId]);
}

async function lockFree(fx: Fixture): Promise<boolean> {
  const status = await state(fx, ['status']);
  const locks = JSON.parse(status.stdout).locks as { integrator: Record<string, unknown>; 'main-checkout': unknown };
  return Object.keys(locks.integrator).length === 0 && locks['main-checkout'] === null;
}

async function gateLines(fx: Fixture): Promise<string[]> {
  return existsSync(fx.gateLog) ? (await readFile(fx.gateLog, 'utf8')).split('\n').filter(Boolean) : [];
}

function probeCommand(fx: Fixture, label: string, log: string = fx.gateLog): string {
  return `sh '${fx.probe}' ${label} '${log}'`;
}

interface Classification {
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
  readonly attention: ReadonlyArray<Record<string, unknown>>;
}

async function classify(fx: Fixture): Promise<Classification> {
  const preview = await import(join(scripts, 'sdlc-dispatch-preview.mjs')) as { classifyRepository(root: string): Classification };
  return preview.classifyRepository(fx.main);
}

function stageOf(report: Classification, id: string): string | undefined {
  return report.items.find((item) => item.workItemId === id)?.stage;
}

async function waitFor(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Starts the train as a running process with a long interval; resolves with the child, which afterEach kills. */
function startTrain(fx: Fixture, extra: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn(process.execPath, [trainScript, '--repository', fx.main, '--interval', '3600'], { cwd: fx.main, env: { ...fx.environment, ...extra }, stdio: 'ignore' });
  children.push(child);
  return child;
}

function ended(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once('close', () => done());
  });
}

describe('the merge train (WI-0274)', () => {
  // SDLC-TEST-CASE: WI-0274-10000000_TC-SELECT
  it('WI-0274-10000000_TC-SELECT merges exactly the integrate items that merge without a conflict, in the dispatch ranking, whatever their ownedPaths, and records the others as left', async () => {
    const fx = await createFixture();
    await addItems(fx, [
      { id: 'WI-0201', priority: 'low', ownedPaths: ['h.txt', 'l.txt'], commits: [{ 'l.txt': 'l\n' }] },
      { id: 'WI-0202', priority: 'high', ownedPaths: ['h.txt'], commits: [{ 'h.txt': 'h\n', 'conflict.txt': 'conflict H\nsecond\nthird\n' }] },
      { id: 'WI-0203', priority: 'medium', ownedPaths: ['b.txt'], commits: [{ 'b.txt': 'b\n', 'conflict.txt': 'conflict B\nsecond\nthird\n' }] },
      { id: 'WI-0204', priority: 'medium', ownedPaths: ['d.txt'], commits: [{ 'd.txt': 'd branch\n' }] },
    ]);
    await commit(fx, fx.main, { 'd.txt': 'd master\n' }, 'master changes d.txt after the branch of WI-0204 was cut');
    const before = await masterTip(fx);
    const tips = Object.fromEntries(await Promise.all(['WI-0201', 'WI-0202', 'WI-0203', 'WI-0204'].map(async (id) => [id, await branchTip(fx, id)])));
    const report = await classify(fx);
    for (const id of Object.keys(tips)) expect(stageOf(report, id), `${id} is an integrate item`).toBe('integrate');

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await merges(fx, before);
    expect(landed, 'master gains exactly two merge commits').toHaveLength(2);
    expect(await subject(fx, landed[0]), 'H is merged first').toBe("Merge branch 'WI-0202-branch'");
    expect(await subject(fx, landed[1]), 'L is merged second').toBe("Merge branch 'WI-0201-branch'");
    expect(outputLines(result), 'one merged line per merge').toEqual([`merged WI-0202 at ${landed[0]}`, `merged WI-0201 at ${landed[1]}`]);
    for (const id of ['WI-0203', 'WI-0204']) {
      expect(await branchTip(fx, id), `${id} keeps its tip`).toBe(tips[id]);
      expect((await itemState(fx, id)).mergeTrainEjection, `${id} is not ejected`).toBeUndefined();
      expect(await gitStatus(fx, ['merge-base', '--is-ancestor', tips[id], 'refs/heads/master']), `${id} is not merged`).toBe(1);
    }
    const record = await trainRecord(fx);
    expect(record?.left.map((entry) => entry.workItemId), 'the record lists the two items it left').toEqual(['WI-0203', 'WI-0204']);
    expect(record?.left[0], 'B is left at its tip, with H named').toMatchObject({ workItemId: 'WI-0203', tip: tips['WI-0203'] });
    expect(record?.left[0].reason, 'B conflicts with H').toContain('WI-0202');
    expect(record?.left[1], 'D is left at its tip').toMatchObject({ workItemId: 'WI-0204', tip: tips['WI-0204'] });
    expect(record?.left[1].reason, 'D conflicts with the primary branch').toContain('master');
    expect(record?.primaryTip, 'the record names the primary tip after the pass').toBe(await masterTip(fx));
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-PRECONDITIONS
  it('WI-0274-10000000_TC-PRECONDITIONS leaves integrate items whose integrator preconditions do not hold or that have a merge-as-is decision, and merges a ready item in the same pass', async () => {
    const fx = await createFixture({ reviewRounds: 1 });
    await commit(fx, fx.main, { '.docs/work-items/WI-0900/work-item.json': `${JSON.stringify({ workItemId: 'WI-0900', status: 'planned', title: 'a dependency' }, null, 2)}\n` }, 'a dependency that is not complete');
    const finding = { severity: 'required', status: 'open' };
    await addItems(fx, [
      { id: 'WI-0201', commits: [{ 'r.txt': 'r\n' }] },
      { id: 'WI-0202', commits: [{ 'p1.txt': 'p1\n' }], review: { status: 'reviewed' } },
      { id: 'WI-0203', commits: [{ 'p2.txt': 'p2\n' }], review: { finding } },
      { id: 'WI-0204', commits: [{ 'p3.txt': 'p3\n' }], dependsOn: ['WI-0900'] },
      { id: 'WI-0205', commits: [{ 'p4.txt': 'p4\n' }], review: { decision: 'changes_requested', finding } },
    ]);
    const decision = await state(fx, [
      'merge-as-is', '--work-item', 'WI-0205', '--review', '.docs/work-items/WI-0205/steps/WI-0205-30000000-review.yaml', '--finding', 'WI-0205-30000000_FIND-001', '--reason', 'the user accepts the finding',
    ]);
    expect(decision.status, decision.stderr).toBe(0);
    const left = ['WI-0202', 'WI-0203', 'WI-0204', 'WI-0205'];
    const tips = Object.fromEntries(await Promise.all(left.map(async (id) => [id, await branchTip(fx, id)])));
    const report = await classify(fx);
    for (const id of ['WI-0201', ...left]) expect(stageOf(report, id), `${id} is an integrate item`).toBe('integrate');
    const before = await masterTip(fx);

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await merges(fx, before);
    expect(landed, 'only the ready item is merged').toHaveLength(1);
    expect(outputLines(result)).toEqual([`merged WI-0201 at ${landed[0]}`]);
    const record = await trainRecord(fx);
    const reasons = Object.fromEntries((record?.left ?? []).map((entry) => [entry.workItemId, entry.reason]));
    expect(Object.keys(reasons), 'the four items are left').toEqual(left);
    for (const id of left) {
      expect(await branchTip(fx, id), `${id} keeps its tip`).toBe(tips[id]);
      expect((await itemState(fx, id)).mergeTrainEjection, `${id} is not ejected`).toBeUndefined();
      expect(await gitStatus(fx, ['merge-base', '--is-ancestor', tips[id], 'refs/heads/master']), `${id} is not on master`).toBe(1);
      expect(record?.left.find((entry) => entry.workItemId === id)?.tip, `${id} is left at its tip`).toBe(tips[id]);
    }
    expect(reasons['WI-0202'], 'the review task is not complete').toMatch(/review task/u);
    expect(reasons['WI-0203'], 'the latest review has a high finding').toMatch(/high finding/u);
    expect(reasons['WI-0204'], 'the dependency is not complete').toMatch(/WI-0900/u);
    expect(reasons['WI-0205'], 'the user decided to merge it as it is').toMatch(/merge-as-is/u);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-LOCKS-HELD
  it('WI-0274-10000000_TC-LOCKS-HELD holds the integrator lock for the train and the main-checkout lock at each merge, and frees both when it ends', async () => {
    const first = await createFixture({ gates: ['placeholder'] });
    const seamLog = join(first.base, 'seam.log');
    await writeFile(join(first.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [probeCommand(first, 'gate')], commitTrailer: TRAILER }, null, 2)}\n`);
    await addItems(first, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }, { id: 'WI-0202', commits: [{ 'b.txt': 'b\n' }] }]);
    const merged = await pass(first, { SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE: `sh '${first.probe}' "merge-$SDLC_MERGE_TRAIN_ITEM" '${seamLog}'` });
    expect(merged.status, merged.stderr).toBe(0);
    expect(outputLines(merged), 'both items are merged').toHaveLength(2);
    const gates = await gateLines(first);
    expect(gates, 'one gate run per item').toHaveLength(2);
    for (const line of gates) expect(line, 'at a gate run the train holds the integrator lock and the main-checkout lock is free').toMatch(/^gate integrator=sdlc-merge-train main=free /u);
    const seam = (await readFile(seamLog, 'utf8')).split('\n').filter(Boolean);
    expect(seam, 'one merge attempt per item').toHaveLength(2);
    for (const line of seam) expect(line, 'at a merge the train holds both locks').toMatch(/^merge-WI-020[12] integrator=sdlc-merge-train main=sdlc-merge-train /u);
    expect(await lockFree(first), 'both locks are free after the pass that merged').toBe(true);

    const second = await createFixture({ gates: ['placeholder'] });
    await writeFile(join(second.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: ['test ! -f fail.txt'], commitTrailer: TRAILER }, null, 2)}\n`);
    await addItems(second, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }, { id: 'WI-0202', commits: [{ 'b.txt': 'b\n', 'fail.txt': 'fails the gate\n' }] }]);
    const ejected = await pass(second);
    expect(ejected.status, ejected.stderr).toBe(0);
    expect(outputLines(ejected).map((line) => line.split(' ')[0]), 'one item is merged and one is ejected').toEqual(['merged', 'ejected']);
    expect(await lockFree(second), 'both locks are free after the pass that ejected an item').toBe(true);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-NO-TRAIN-WHILE-HELD
  it('WI-0274-10000000_TC-NO-TRAIN-WHILE-HELD starts no train while the integrator lock is held by another owner or an integrator agent holds a claim', async () => {
    const fx = await createFixture();
    await addItems(fx, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }]);
    const item = fx.items.get('WI-0201')!;
    const snapshot = async (): Promise<string> => JSON.stringify([
      await masterTip(fx), await branchTip(fx, 'WI-0201'), await git(fx, ['status', '--porcelain'], item.worktree), existsSync(orchestratorFile(fx, 'merge-train.json')), await itemState(fx, 'WI-0201'),
    ]);
    const before = await snapshot();

    const lock = await state(fx, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0202']);
    expect(lock.status, lock.stderr).toBe(0);
    const ownerFile = join(fx.main, '.git', 'sdlc-integrator.lock', 'owner.json');
    const ownerBytes = await readFile(ownerFile, 'utf8');
    const held = await pass(fx);
    expect(held.status, held.stderr).toBe(0);
    expect(held.stdout, 'no outcome line').toBe('');
    expect(await snapshot(), 'a held lock changes no branch, worktree, record or ejection').toBe(before);
    expect(await readFile(ownerFile, 'utf8'), 'the lock owner record is byte-identical').toBe(ownerBytes);
    expect((await state(fx, ['unlock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0202'])).status).toBe(0);

    const claim = await state(fx, ['claim', '--work-item', 'WI-0202', '--stage', 'integrate', '--agent', 'sdlc-integrator']);
    expect(claim.status, claim.stderr).toBe(0);
    const claimFile = orchestratorFile(fx, 'claims', 'WI-0202.json');
    const claimBytes = await readFile(claimFile, 'utf8');
    const claimed = await pass(fx);
    expect(claimed.status, claimed.stderr).toBe(0);
    expect(claimed.stdout, 'no outcome line').toBe('');
    expect(await snapshot(), 'a claim changes no branch, worktree, record or ejection').toBe(before);
    expect(await readFile(claimFile, 'utf8'), 'the claim file is byte-identical').toBe(claimBytes);
    expect(existsSync(join(fx.main, '.git', 'sdlc-integrator.lock')), 'the train took no lock').toBe(false);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-MERGE-STEPS
  it('WI-0274-10000000_TC-MERGE-STEPS rebases each train item onto the current tip, gates it there, merges it with --no-ff and the integrator\'s message rules, runs no suite on the primary branch, and cleans up', async () => {
    const fx = await createFixture({ gates: ['placeholder'] });
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [probeCommand(fx, 'one'), probeCommand(fx, 'two')], commitTrailer: TRAILER }, null, 2)}\n`);
    await addItems(fx, [
      { id: 'WI-0201', commits: [{ 'x.txt': 'x\n', 'shared.txt': lines(20, { 3: 'line 03 changed by X' }) }] },
      { id: 'WI-0202', commits: [{ 'y.txt': 'y\n', 'shared.txt': lines(20, { 18: 'line 18 changed by Y' }) }] },
    ]);
    const start = await masterTip(fx);
    const worktrees = [fx.items.get('WI-0201')!.worktree, fx.items.get('WI-0202')!.worktree];
    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await merges(fx, start);
    expect(landed, 'two merge commits').toHaveLength(2);
    expect(outputLines(result), 'merged lines').toEqual([`merged WI-0201 at ${landed[0]}`, `merged WI-0202 at ${landed[1]}`]);
    const [xParents, yParents] = [await parents(fx, landed[0]), await parents(fx, landed[1])];
    expect(xParents[0], 'X has the previous tip as first parent').toBe(start);
    expect(yParents[0], 'Y has X\'s merge as first parent').toBe(landed[0]);
    expect(await gitStatus(fx, ['merge-base', '--is-ancestor', landed[0], yParents[1]]), 'Y\'s gated tip contains X\'s merge commit (it was rebased)').toBe(0);
    const log = await gateLines(fx);
    expect(log, 'every gate ran once per item').toHaveLength(4);
    for (const [index, [gated, worktree]] of ([[xParents[1], worktrees[0]], [yParents[1], worktrees[1]]] as const).entries()) {
      const mine = log.filter((line) => line.includes(`cwd=${worktree} `));
      expect(mine.map((line) => line.split(' ')[0]), `item ${index + 1}: both gates, in order`).toEqual(['one', 'two']);
      for (const line of mine) expect(line, `item ${index + 1}: at its gated tip`).toMatch(new RegExp(`head=${gated}$`, 'u'));
    }
    for (const line of log) expect(line, 'no gate ran in the main checkout').not.toContain(`cwd=${fx.main} `);
    for (const [merge, gated] of [[landed[0], xParents[1]], [landed[1], yParents[1]]] as const) {
      expect(await git(fx, ['diff', '--name-only', gated, merge]), 'the merged tree is the gated tree').toBe('');
    }
    const messages = await Promise.all(landed.map((merge) => git(fx, ['log', '-1', '--format=%B', merge])));
    for (const [index, message] of messages.entries()) {
      const paragraphs = message.split('\n\n').map((paragraph) => paragraph.trim());
      expect(paragraphs[0], `message ${index + 1}: subject`).toBe(`Merge branch 'WI-020${index + 1}-branch'`);
      expect(paragraphs.at(-1), `message ${index + 1}: trailer last`).toBe(TRAILER);
    }
    expect(messages[0], 'X shares nothing with a rebase').not.toContain('Shared files:');
    expect(messages[1].split('\n\n').map((paragraph) => paragraph.trim()), 'Y names the shared file').toContain('Shared files:\nshared.txt');
    expect(await git(fx, ['worktree', 'list', '--porcelain']), 'both worktrees are removed').not.toMatch(/wt-WI-020/u);
    for (const id of ['WI-0201', 'WI-0202']) expect(await gitStatus(fx, ['rev-parse', '--verify', '--quiet', `refs/heads/${id}-branch`]), `${id}'s branch is removed`).not.toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-EJECT-ON-FAILURE
  it('WI-0274-10000000_TC-EJECT-ON-FAILURE ejects the item at its old tip when a gate or validate fails, and merges the others', async () => {
    const one = await createFixture({ gates: ['test ! -f fail.txt'] });
    await addItems(one, [
      { id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] },
      { id: 'WI-0202', commits: [{ 'f.txt': 'f\n', 'fail.txt': 'fails the gate\n' }] },
      { id: 'WI-0203', commits: [{ 'c.txt': 'c\n' }] },
    ]);
    const start = await masterTip(one);
    const failing = await branchTip(one, 'WI-0202');
    const first = await pass(one);
    expect(first.status, first.stderr).toBe(0);
    const landed = await merges(one, start);
    expect(landed, 'A and C are merged').toHaveLength(2);
    expect(await subject(one, landed[0])).toBe("Merge branch 'WI-0201-branch'");
    expect(await subject(one, landed[1])).toBe("Merge branch 'WI-0203-branch'");
    const output = outputLines(first);
    expect(output, 'merged, ejected, merged').toHaveLength(3);
    expect(output[1], 'the ejected line names the item and the gate').toMatch(/^ejected WI-0202: .*test ! -f fail\.txt/u);
    expect(await branchTip(one, 'WI-0202'), 'the failing item is at its tip from before the pass').toBe(failing);
    const worktree = fx0(one, 'WI-0202');
    expect(await git(one, ['status', '--porcelain'], worktree), 'its worktree is clean').toBe('');
    expect(await git(one, ['status'], worktree), 'no rebase is in progress').not.toMatch(/rebase/iu);
    expect((await itemState(one, 'WI-0202')).mergeTrainEjection, 'the ejection names the tip').toMatchObject({ tip: failing });
    expect(await git(one, ['log', '--first-parent', '--format=%P', `${start}..refs/heads/master`]), 'no commit of the failing item is on the first-parent history').not.toContain(failing);
    expect(await gitStatus(one, ['merge-base', '--is-ancestor', failing, 'refs/heads/master']), 'the failing item is not on master').toBe(1);
    const afterFirst = await masterTip(one);
    const second = await pass(one);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout, 'a second pass takes nothing').toBe('');
    expect(await masterTip(one), 'a second pass merges nothing').toBe(afterFirst);
    expect(await branchTip(one, 'WI-0202'), 'the ejected item is still at its tip').toBe(failing);
    expect(stageOf(await classify(one), 'WI-0202'), 'the classification still lists it integrate').toBe('integrate');

    const two = await createFixture();
    await addItems(two, [
      { id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }], breakRecord: true },
      { id: 'WI-0202', commits: [{ 'b.txt': 'b\n' }] },
    ]);
    const broken = await branchTip(two, 'WI-0201');
    const startTwo = await masterTip(two);
    expect(stageOf(await classify(two), 'WI-0201'), 'the item with the invalid record is an integrate item').toBe('integrate');
    const validated = await pass(two);
    expect(validated.status, validated.stderr).toBe(0);
    const landedTwo = await merges(two, startTwo);
    expect(landedTwo, 'the other item is merged').toHaveLength(1);
    expect(await subject(two, landedTwo[0])).toBe("Merge branch 'WI-0202-branch'");
    expect(outputLines(validated)[0], 'the ejected line names validate').toMatch(/^ejected WI-0201: validate failed/u);
    expect(await branchTip(two, 'WI-0201'), 'the item is at its tip from before the pass').toBe(broken);
    expect(await git(two, ['status', '--porcelain'], fx0(two, 'WI-0201')), 'its worktree is clean').toBe('');
    expect((await itemState(two, 'WI-0201')).mergeTrainEjection, 'the ejection names the tip').toMatchObject({ tip: broken });
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-EJECT-ON-REBASE-CONFLICT
  it('WI-0274-10000000_TC-EJECT-ON-REBASE-CONFLICT aborts a rebase that stops on a conflict and ejects the item without a re-review request, leaving it to the integrator', async () => {
    const fx = await createFixture();
    // The branch changes line 1 and changes it back: its tip merges cleanly with master, but its first commit conflicts with master's change.
    await addItems(fx, [{ id: 'WI-0201', commits: [{ 'conflict.txt': 'conflict branch\nsecond\nthird\n' }, { 'conflict.txt': 'conflict base\nsecond\nthird\n', 'a.txt': 'a\n' }] }]);
    await commit(fx, fx.main, { 'conflict.txt': 'conflict master\nsecond\nthird\n' }, 'master changes the line');
    const tip = await branchTip(fx, 'WI-0201');
    const before = await masterTip(fx);
    expect(await gitStatus(fx, ['merge-tree', '--write-tree', 'refs/heads/master', tip]), 'git merge-tree finds no conflict').toBe(0);
    expect(stageOf(await classify(fx), 'WI-0201')).toBe('integrate');

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    expect(outputLines(result), 'one ejected line, naming the rebase and the file').toHaveLength(1);
    expect(outputLines(result)[0]).toMatch(/^ejected WI-0201: .*rebase.*conflict.*conflict\.txt/u);
    expect(await masterTip(fx), 'nothing is merged').toBe(before);
    const worktree = fx.items.get('WI-0201')!.worktree;
    expect(await git(fx, ['status', '--porcelain'], worktree), 'the worktree is clean').toBe('');
    expect(await git(fx, ['status'], worktree), 'no rebase is in progress').not.toMatch(/rebase/iu);
    for (const name of ['rebase-merge', 'rebase-apply']) {
      expect(existsSync(resolve(worktree, await git(fx, ['rev-parse', '--git-path', name], worktree))), `no ${name} directory`).toBe(false);
    }
    expect(await branchTip(fx, 'WI-0201'), 'the branch is at its tip from before the pass').toBe(tip);
    const recorded = await itemState(fx, 'WI-0201');
    expect(recorded.mergeTrainEjection, 'the ejection names the tip').toMatchObject({ tip });
    expect(recorded.reReview, 'no re-review request').toBeUndefined();
    expect(stageOf(await classify(fx), 'WI-0201'), 'the classification lists it integrate, not review').toBe('integrate');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-LANDED-RECORDS
  it('WI-0274-10000000_TC-LANDED-RECORDS merges over a records-only commit of another work item that lands between gating and merging, without a second rebase or gate run, and names it in Landed records', async () => {
    const fx = await createFixture({ gates: ['placeholder'] });
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [probeCommand(fx, 'gate')], commitTrailer: TRAILER }, null, 2)}\n`);
    await addItems(fx, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }]);
    const flag = join(fx.base, 'records-landed');
    const seam = `[ -f '${flag}' ] || { touch '${flag}'; mkdir -p .docs/work-items/WI-0900 && echo note > .docs/work-items/WI-0900/note.txt && git add .docs/work-items/WI-0900/note.txt && git commit -q -m 'record of WI-0900'; }`;
    const start = await masterTip(fx);
    const result = await pass(fx, { SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE: seam });
    expect(result.status, result.stderr).toBe(0);
    const landed = await merges(fx, start);
    expect(landed, 'the records commit and the merge').toHaveLength(2);
    const [records, merge] = landed;
    expect(await subject(fx, records)).toBe('record of WI-0900');
    const mergeParents = await parents(fx, merge);
    expect(mergeParents[0], 'the merge is on top of the records commit').toBe(records);
    const gates = await gateLines(fx);
    expect(gates, 'one gate run').toHaveLength(1);
    expect(gates[0], 'the second parent is the tip the gates ran on').toMatch(new RegExp(`head=${mergeParents[1]}$`, 'u'));
    expect(await gitStatus(fx, ['merge-base', '--is-ancestor', records, mergeParents[1]]), 'the gated tip does not contain the records commit').toBe(1);
    const paragraphs = (await git(fx, ['log', '-1', '--format=%B', merge])).split('\n\n').map((paragraph) => paragraph.trim());
    expect(paragraphs.at(-1), 'the trailer is last').toBe(TRAILER);
    expect(paragraphs.at(-2), 'Landed records names the commit and its path, before the trailer').toBe(`Landed records:\n${records} .docs/work-items/WI-0900/note.txt`);
    expect(await git(fx, ['diff', '--name-only', mergeParents[1], merge]), 'the merge differs from the gated tip only in the landed path').toBe('.docs/work-items/WI-0900/note.txt');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-PRIMARY-MOVED
  it('WI-0274-10000000_TC-PRIMARY-MOVED ends the train without ejecting the item when a commit changing another file lands between gating and merging, and a new train merges it on the new tip', async () => {
    const fx = await createFixture({ gates: ['placeholder'] });
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [probeCommand(fx, 'gate')], commitTrailer: TRAILER }, null, 2)}\n`);
    await addItems(fx, [{ id: 'WI-0201', commits: [{ 'm.txt': 'm\n' }] }, { id: 'WI-0202', commits: [{ 'n.txt': 'n\n' }] }]);
    const flag = join(fx.base, 'primary-moved');
    const seam = `[ -f '${flag}' ] || { touch '${flag}'; echo moved > moved.txt && git add moved.txt && git commit -q -m 'a change outside the work-item records'; }`;
    const start = await masterTip(fx);
    const result = await pass(fx, { SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE: seam });
    expect(result.status, result.stderr).toBe(0);
    const landed = await merges(fx, start);
    expect(landed, 'the moved commit and two merges').toHaveLength(3);
    const [moved, mMerge, nMerge] = landed;
    expect(await subject(fx, moved)).toBe('a change outside the work-item records');
    expect(outputLines(result), 'both items are merged, none ejected').toEqual([`merged WI-0201 at ${mMerge}`, `merged WI-0202 at ${nMerge}`]);
    for (const id of ['WI-0201', 'WI-0202']) expect((await itemState(fx, id)).mergeTrainEjection, `${id} is not ejected`).toBeUndefined();
    const gates = await gateLines(fx);
    const mine = gates.filter((line) => line.includes('wt-WI-0201 '));
    expect(mine, 'M is gated twice').toHaveLength(2);
    expect(gates.filter((line) => line.includes('wt-WI-0202 ')), 'N is gated once').toHaveLength(1);
    const secondGated = /head=([0-9a-f]+)$/u.exec(mine[1])![1];
    expect(await gitStatus(fx, ['merge-base', '--is-ancestor', moved, secondGated]), 'the second gated tip contains the moved commit').toBe(0);
    const mParents = await parents(fx, mMerge);
    expect(mParents[0], 'M\'s merge is on top of the moved commit').toBe(moved);
    expect(mParents[1], 'M\'s second parent is its second gated tip').toBe(secondGated);
    expect((await parents(fx, nMerge))[0], 'N is merged after M').toBe(mMerge);
    for (const merge of [mMerge, nMerge]) expect(await git(fx, ['log', '-1', '--format=%B', merge]), 'no Landed records paragraph').not.toContain('Landed records:');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-DISPATCH-PRECEDENCE
  it('WI-0274-10000000_TC-DISPATCH-PRECEDENCE starts the integrator only for the items the train left at the current tips while the train runs, and as before without a live train', async () => {
    const fx = await createFixture();
    await addItems(fx, [
      { id: 'WI-0201', commits: [{ 'k.txt': 'k branch\n' }] },
      { id: 'WI-0202', commits: [{ 'j.txt': 'j\n' }], pending: true },
    ]);
    await commit(fx, fx.main, { 'k.txt': 'k master\n' }, 'master changes k.txt after the branch of WI-0201 was cut');
    // A request-only work item whose planning is accepted: a `plan-integrate` candidate.
    await commit(fx, fx.main, { '.docs/work-items/WI-0300/work-item-request.md': '# Planned item\n' }, 'request WI-0300');
    await git(fx, ['switch', '--quiet', '-c', 'WI-0300-planning']);
    const planned = await commit(fx, fx.main, { '.docs/work-items/WI-0300/work-item.json': `${JSON.stringify({ workItemId: 'WI-0300', status: 'planned' })}\n` }, 'planning records');
    await commit(fx, fx.main, { '.docs/work-items/WI-0300/strategy-review/round-1.json': `${JSON.stringify({ commit: planned, verdict: 'accept' })}\n` }, 'strategy review accepts');
    await git(fx, ['switch', '--quiet', 'master']);
    const k = fx.items.get('WI-0201')!;
    const recordedTip = await branchTip(fx, 'WI-0201');
    const integrators = (report: Classification): string[] => report.start.filter((entry) => entry.agent === 'sdlc-integrator').map((entry) => `${entry.workItemId}:${entry.stage}`);

    const train = startTrain(fx);
    await waitFor(() => existsSync(orchestratorFile(fx, 'merge-train.json')), 'the first pass of the train to write its record');
    const record = await trainRecord(fx);
    expect(record?.pid, 'the record names the running train').toBe(train.pid);
    expect(record?.left.map((entry) => entry.workItemId), 'K is left').toEqual(['WI-0201']);
    const state1 = await classify(fx);
    expect(stageOf(state1, 'WI-0201'), 'state 1: K is integrate').toBe('integrate');
    expect(stageOf(state1, 'WI-0202'), 'state 1: J waits for its review').toBe('review');
    expect(stageOf(state1, 'WI-0300'), 'state 1: the planning merge waits').toBe('plan-integrate');
    expect(integrators(state1), 'state 1: the integrator starts for K only').toEqual(['WI-0201:integrate']);

    await completeItem(fx, 'WI-0202');
    await commit(fx, k.worktree, { 'k2.txt': 'k moved on\n' }, 'K moves after the pass');
    const state2 = await classify(fx);
    expect(stageOf(state2, 'WI-0202'), 'state 2: J is integrate').toBe('integrate');
    expect(stageOf(state2, 'WI-0201'), 'state 2: K is integrate').toBe('integrate');
    expect(integrators(state2), 'state 2: no integrator for J or K, and no planning merge').toEqual([]);

    await git(fx, ['reset', '--hard', '--quiet', recordedTip], k.worktree);
    await commit(fx, fx.main, { 'moved.txt': 'the primary branch moves\n' }, 'master moves');
    const state3 = await classify(fx);
    expect(stageOf(state3, 'WI-0201'), 'state 3: K is integrate').toBe('integrate');
    expect(stageOf(state3, 'WI-0202'), 'state 3: J is integrate').toBe('integrate');
    expect(integrators(state3), 'state 3: the primary tip moved, so no integrator and no planning merge').toEqual([]);

    // State 4: the primary branch is back at the recorded tip, K is left at the recorded tips, and the train holds the integrator lock as a running train does.
    await git(fx, ['reset', '--hard', '--quiet', record!.primaryTip]);
    const lockDirectory = join(fx.main, '.git', 'sdlc-integrator.lock');
    await mkdir(lockDirectory);
    await writeFile(join(lockDirectory, 'owner.json'), `${JSON.stringify({ owner: 'sdlc-merge-train', pid: train.pid, repository: fx.main, at: new Date().toISOString() })}\n`);
    let state4: Classification;
    try {
      state4 = await classify(fx);
    } finally {
      await rm(lockDirectory, { recursive: true, force: true });
    }
    expect(stageOf(state4, 'WI-0201'), 'state 4: K keeps stage integrate').toBe('integrate');
    expect(stageOf(state4, 'WI-0202'), 'state 4: J keeps stage integrate').toBe('integrate');
    expect(integrators(state4), 'state 4: the train holds the lock, so K gets no integrator entry although state 1 gave it one, and no planning merge').toEqual([]);

    train.kill('SIGTERM');
    await ended(train);
    const state5 = await classify(fx);
    await rm(orchestratorFile(fx, 'merge-train.json'), { force: true });
    const state6 = await classify(fx);
    expect(integrators(state5).length, 'state 5: the integrator starts again').toBe(1);
    expect(state5.start, 'state 5: the start list is that without a record').toEqual(state6.start);
    expect(state5.items, 'state 5: the items are those without a record').toEqual(state6.items);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-TRAIN-LOCK-STALE
  it('WI-0274-10000000_TC-TRAIN-LOCK-STALE does not report an integrator lock held by the train stale while its process lives, and reports it stale once the process is gone', async () => {
    const entry = async (fx: Fixture): Promise<void> => {
      await mkdir(orchestratorFile(fx, 'entry.lock'), { recursive: true });
      await writeFile(orchestratorFile(fx, 'entry.lock', 'owner.json'), `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
    };
    const staleIntegrator = (report: Classification) => report.attention.filter((entryItem) => entryItem.kind === 'stale-lock' && entryItem.lock === 'integrator');
    const reporter = async (fx: Fixture): Promise<string> => {
      const path = join(fx.base, 'report.mjs');
      await writeFile(path, [
        `import { writeFileSync } from 'node:fs';`,
        `const { classifyRepository } = await import(${JSON.stringify(join(scripts, 'sdlc-dispatch-preview.mjs'))});`,
        `writeFileSync(process.argv[3], JSON.stringify(classifyRepository(process.argv[2])));`,
        '',
      ].join('\n'));
      return path;
    };

    const live = await createFixture();
    await entry(live);
    await addItems(live, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }]);
    const duringReport = join(live.base, 'during.json');
    const during = await pass(live, { SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE: `node '${await reporter(live)}' '${live.main}' '${duringReport}'` });
    expect(during.status, during.stderr).toBe(0);
    expect(outputLines(during), 'the item is merged').toHaveLength(1);
    const duringTrain = JSON.parse(await readFile(duringReport, 'utf8')) as Classification;
    expect(staleIntegrator(duringTrain), 'no stale integrator lock while the train runs').toEqual([]);
    expect(duringTrain.start.filter((startEntry) => startEntry.agent === 'sdlc-integrator'), 'no integrator starts while the train holds the lock').toEqual([]);

    const dead = await createFixture();
    await entry(dead);
    await addItems(dead, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }]);
    const ready = join(dead.base, 'ready');
    const stop = join(dead.base, 'stop');
    const child = spawn(process.execPath, [trainScript, '--once', '--repository', dead.main], {
      cwd: dead.main, stdio: 'ignore', env: { ...dead.environment, SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE: `touch '${ready}'; while [ ! -f '${stop}' ] && [ -d '${dead.base}' ]; do sleep 0.1; done` },
    });
    children.push(child);
    await waitFor(() => existsSync(ready), 'the train to reach its merge');
    const whileRunning = await classify(dead);
    expect(staleIntegrator(whileRunning), 'no stale integrator lock while the train process lives, with no integrator claim').toEqual([]);
    child.kill('SIGKILL');
    await ended(child);
    await writeFile(stop, '');
    const afterwards = await classify(dead);
    const stale = staleIntegrator(afterwards);
    expect(stale, 'a stale integrator lock once the train process is gone').toHaveLength(1);
    expect(stale[0], 'for the user').toMatchObject({ kind: 'stale-lock', lock: 'integrator', stage: 'needs-user' });
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0274-10000000_TC-DEFINITIONS
  it('WI-0274-10000000_TC-DEFINITIONS has the dispatcher start and report the merge train, and the integrator and SKILL.md name it', async () => {
    const flat = (text: string): string => text.replace(/\s+/gu, ' ').trim();
    const section = (body: string, heading: string): string => {
      const start = body.indexOf(`\n${heading}\n`);
      const next = body.indexOf('\n## ', start + 1);
      return body.slice(start, next < 0 ? undefined : next);
    };
    const dispatcher = await readFile(join(repositoryRoot, '.claude', 'agents', 'sdlc-claude-entry.md'), 'utf8');
    const steps = section(dispatcher, '## Start').split(/\n(?=\d+\. )/u).slice(1).map(flat);
    const train = steps.findIndex((step) => step.includes('Monitor on `node SCRIPTS/sdlc-merge-train.mjs`'));
    const cycle = steps.findIndex((step) => step.includes('Run one dispatch cycle now.'));
    expect(train, 'a Start step starts a Monitor on the merge train').toBeGreaterThanOrEqual(0);
    expect(cycle, 'the first dispatch cycle is a Start step').toBeGreaterThanOrEqual(0);
    expect(train, 'the merge train starts before the first dispatch cycle').toBeLessThan(cycle);
    expect(steps[train], 'the step reports each merged line').toMatch(/`merged <ID> at <sha>`|`merged /u);
    expect(steps[train], 'the step reports each ejected line').toMatch(/`ejected /u);
    expect(flat(section(dispatcher, '## Dispatch cycle')), 'a train-held lock is not a failed precondition').toContain(
      'An integrator that reports that the merge train holds the integrator lock has not stopped on a failed precondition',
    );
    const integrator = await readFile(join(repositoryRoot, '.claude', 'agents', 'sdlc-integrator.md'), 'utf8');
    const opening = flat(integrator.slice(0, integrator.indexOf('\n## ')));
    expect(opening, 'the opening names the merge train script').toContain('`sdlc-merge-train.mjs`');
    expect(opening, 'the integrator handles every item the train does not take').toMatch(/\bhandle every `integrate` work item the train does not take\b/u);
    const guide = flat(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'));
    expect(guide, 'the sentence that lists who changes branch history names the merge train').toMatch(/Only implementers \(rebasing their context branch\)[^]{0,500}?\bmerge train\b[^]{0,500}?\bchange branch history\b/u);
    expect(guide, 'while the train runs the start list gives the integrator only the items it left').toMatch(
      /while the merge train runs, the dispatch start list gives the integrator only the `integrate` work items the train left/iu,
    );
  });
});

/** The worktree of work item `id` in a fixture. */
function fx0(fx: Fixture, id: string): string {
  return fx.items.get(id)!.worktree;
}
