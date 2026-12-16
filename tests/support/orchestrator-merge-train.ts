import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll } from 'vitest';
import YAML from 'yaml';
import { storedWorkItemFixtures } from './work-item-fixture-repository.js';
import { runStateCommand } from './orchestrator-state.js';

// Fixtures of the merge train tests (WI-0274, moved here by WI-0293 so that a second test file can use them). The train script and the state script run as child processes of this worktree's scripts
// on temporary repositories with their own orchestrator configuration in their Git common directories, a temporary
// HOME, and Git's global and system configuration ignored; `classifyRepository` is imported from the dispatch script.
// Every work item is a copy of the stored WI-0082 fixture (a complete work item whose records validate unchanged),
// renamed, so the train's `validate` step runs on records that are valid. The train runs the built CLI (`yarn build`
// runs before `yarn test`).

const execFileAsync = promisify(execFile);
export const repositoryRoot = resolve(import.meta.dirname, '..', '..');
export const scripts = join(repositoryRoot, '.claude', 'scripts');
export const trainScript = join(scripts, 'sdlc-merge-train.mjs');
export const TRAILER = 'Merged-By: merge train tests <merge-train-tests@example.invalid>';
const SOURCE_ID = 'WI-0082';
const SOURCE_BRANCH = 'WI-0082-polarity-example-sites';
// Every fixture commit has one author date, so that the ranking of two `integrate` items of one priority falls to their ids.
export const AUTHOR_DATE = '@1767225600 +0000';

// Generous: a pass starts the state script and the CLI several times per item, and the suite may run on a loaded host.
export const TEST_TIMEOUT_MS = 240_000;

const temporaryDirectories: string[] = [];
export const children: ChildProcess[] = [];

/** Registers the hooks every merge train test file needs: the built CLI must exist, and each test's processes and directories are removed. */
export function useMergeTrainFixtures(): void {
  beforeAll(() => {
    if (!existsSync(join(repositoryRoot, 'dist', 'cli', 'main.js'))) throw new Error('the merge train tests need the built CLI: run yarn build first');
  });
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });
}

export interface Fixture {
  readonly base: string;
  readonly main: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly gateLog: string;
  readonly probe: string;
  /** The work items added so far, by id. */
  readonly items: Map<string, Item>;
}

export interface Item {
  readonly id: string;
  readonly branch: string;
  readonly worktree: string;
  readonly spec: ItemSpec;
}

export interface ItemSpec {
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

export interface Run {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Options {
  readonly gates?: readonly string[];
  readonly reviewRounds?: number;
}

export async function git(fx: Fixture, args: readonly string[], cwd: string = fx.main): Promise<string> {
  return (await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: fx.environment })).stdout.trim();
}

export async function gitStatus(fx: Fixture, args: readonly string[], cwd: string = fx.main): Promise<number> {
  try {
    await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: fx.environment });
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? 1;
  }
}

/** The lines of `shared.txt` and its relatives: `n` lines, `replacements` replacing lines by number. */
export function lines(count: number, replacements: Readonly<Record<number, string>> = {}): string {
  return `${Array.from({ length: count }, (_value, index) => replacements[index + 1] ?? `line ${String(index + 1).padStart(2, '0')}`).join('\n')}\n`;
}

export async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

export async function commit(fx: Fixture, cwd: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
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
export async function createFixture(options: Options = {}): Promise<Fixture> {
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

export function renamed(text: string, id: string): string {
  return text.replaceAll(SOURCE_BRANCH, `${id}-branch`).replaceAll(SOURCE_ID, id);
}

/** The records of a copy of the stored fixture for `spec`, as path (relative to the repository root) to content. */
export async function itemRecords(spec: ItemSpec, complete: boolean): Promise<Record<string, string>> {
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
export async function masterRecord(spec: ItemSpec): Promise<string> {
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
export async function addItems(fx: Fixture, specs: readonly ItemSpec[]): Promise<void> {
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
export async function completeItem(fx: Fixture, id: string): Promise<string> {
  const item = fx.items.get(id)!;
  return commit(fx, item.worktree, await itemRecords(item.spec, true), `${id} reviewed`);
}

export async function run(fx: Fixture, script: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { cwd: fx.main, encoding: 'utf8', env: { ...fx.environment, ...extra } });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

export function state(fx: Fixture, args: readonly string[]): Promise<Run> {
  return runStateCommand([...args, '--repository', fx.main], fx.environment, fx.main);
}

/** One pass of the merge train. */
export function pass(fx: Fixture, extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  return run(fx, trainScript, ['--once', '--repository', fx.main], extra);
}

export function outputLines(result: Run): string[] {
  return result.stdout.split('\n').filter(Boolean);
}

export function masterTip(fx: Fixture): Promise<string> {
  return git(fx, ['rev-parse', 'refs/heads/master']);
}

export async function branchTip(fx: Fixture, id: string): Promise<string> {
  return git(fx, ['rev-parse', `refs/heads/${id}-branch`]);
}

export function orchestratorFile(fx: Fixture, ...path: string[]): string {
  return join(fx.main, '.git', 'sdlc-orchestrator', ...path);
}

export async function readJson(path: string): Promise<any> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export async function itemState(fx: Fixture, id: string): Promise<Record<string, any>> {
  return (await readJson(orchestratorFile(fx, 'items', `${id}.json`))) ?? {};
}

export async function trainRecord(fx: Fixture): Promise<{ pid: number; primaryBranch: string; primaryTip: string; left: Array<{ workItemId: string; tip: string; reason: string }> } | undefined> {
  return readJson(orchestratorFile(fx, 'merge-train.json'));
}

/** The merge commits `master` gained since `before`, oldest first, on its first-parent history. */
export async function merges(fx: Fixture, before: string): Promise<string[]> {
  return (await git(fx, ['rev-list', '--first-parent', '--reverse', `${before}..refs/heads/master`])).split('\n').filter(Boolean);
}

export async function parents(fx: Fixture, commitId: string): Promise<string[]> {
  return (await git(fx, ['rev-list', '--parents', '-n', '1', commitId])).split(' ').slice(1);
}

export async function subject(fx: Fixture, commitId: string): Promise<string> {
  return git(fx, ['log', '-1', '--format=%s', commitId]);
}

export async function lockFree(fx: Fixture): Promise<boolean> {
  const status = await state(fx, ['status']);
  const locks = JSON.parse(status.stdout).locks as { integrator: Record<string, unknown>; 'main-checkout': unknown };
  return Object.keys(locks.integrator).length === 0 && locks['main-checkout'] === null;
}

export async function gateLines(fx: Fixture): Promise<string[]> {
  return existsSync(fx.gateLog) ? (await readFile(fx.gateLog, 'utf8')).split('\n').filter(Boolean) : [];
}

export function probeCommand(fx: Fixture, label: string, log: string = fx.gateLog): string {
  return `sh '${fx.probe}' ${label} '${log}'`;
}

export interface Classification {
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
  readonly attention: ReadonlyArray<Record<string, unknown>>;
}

export async function classify(fx: Fixture): Promise<Classification> {
  const preview = await import(join(scripts, 'sdlc-dispatch-preview.mjs')) as { classifyRepository(root: string): Classification };
  return preview.classifyRepository(fx.main);
}

export function stageOf(report: Classification, id: string): string | undefined {
  return report.items.find((item) => item.workItemId === id)?.stage;
}

export async function waitFor(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Starts the train as a running process with a long interval; resolves with the child, which afterEach kills. */
export function startTrain(fx: Fixture, extra: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn(process.execPath, [trainScript, '--repository', fx.main, '--interval', '3600'], { cwd: fx.main, env: { ...fx.environment, ...extra }, stdio: 'ignore' });
  children.push(child);
  return child;
}

export function ended(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once('close', () => done());
  });
}

/** The worktree of work item `id` in a fixture. */
export function fx0(fx: Fixture, id: string): string {
  return fx.items.get(id)!.worktree;
}

/** A plan (WI-0293): a request-only work item whose planning branch has an accepting strategy round. */
export interface PlanSpec {
  readonly id: string;
  /** The priority of the request on the primary branch. */
  readonly priority?: string;
  /** The `dependsOn` of the work-item.json on the planning branch. */
  readonly dependsOn?: readonly string[];
  /** The ownedPaths the implementation task of the plan declares. */
  readonly ownedPaths?: readonly string[];
  /** The planner declined the required findings of round 1 (verdict `revise`) for this reason. */
  readonly declined?: string;
  /** Remove a required property from the work-item.json of the planning branch, so that `validate` fails after the merge. */
  readonly breakRecord?: boolean;
  /** A file outside `.docs/work-items/<id>/` that the planning branch also commits, after the strategy round. */
  readonly outsideFile?: string;
  /** An uncommitted change in the planning worktree. */
  readonly dirty?: boolean;
}

export interface Plan {
  readonly id: string;
  readonly branch: string;
  readonly worktree: string;
  readonly spec: PlanSpec;
}

/**
 * Adds plans: their requests on master (one commit), then for each a planning branch cut from that commit, checked out
 * in its own worktree, with one commit of its planning records, one of the strategy round that accepts it (or, with
 * `declined`, returns `revise` and is declined by the planner), and the planning state `drafting`.
 */
export async function addPlans(fx: Fixture, specs: readonly PlanSpec[]): Promise<Plan[]> {
  const requests: Record<string, string> = {};
  for (const spec of specs) requests[`.docs/work-items/${spec.id}/work-item-request.md`] = `---\ntitle: plan of ${spec.id}\npriority: ${spec.priority ?? 'medium'}\n---\n\nThe request of ${spec.id}.\n`;
  await commit(fx, fx.main, requests, `requests of ${specs.map((spec) => spec.id).join(', ')}`);
  const plans: Plan[] = [];
  for (const spec of specs) {
    const branch = `${spec.id}-planning`;
    const worktree = join(fx.base, `wt-plan-${spec.id}`);
    await git(fx, ['worktree', 'add', '--quiet', '-b', branch, worktree, 'master']);
    const records = await itemRecords({ id: spec.id, ...(spec.ownedPaths !== undefined ? { ownedPaths: spec.ownedPaths } : {}), ...(spec.breakRecord === true ? { breakRecord: true } : {}) }, true);
    const recordPath = `.docs/work-items/${spec.id}/work-item.json`;
    const workItem = JSON.parse(records[recordPath]) as Record<string, unknown>;
    workItem.status = 'planned';
    if (spec.dependsOn !== undefined) workItem.dependsOn = [...spec.dependsOn];
    records[recordPath] = `${JSON.stringify(workItem, null, 2)}\n`;
    const planned = await commit(fx, worktree, records, `${spec.id} planning`);
    await commit(fx, worktree, { [`.docs/work-items/${spec.id}/strategy-review/round-1.json`]: `${JSON.stringify({ commit: planned, verdict: spec.declined === undefined ? 'accept' : 'revise' })}\n` }, `${spec.id} strategy review`);
    if (spec.declined !== undefined) {
      const declined = await state(fx, ['planning', '--work-item', spec.id, '--status', 'findings-declined', '--round', '1', '--reason', spec.declined]);
      if (declined.status !== 0) throw new Error(declined.stderr);
    } else {
      const drafting = await state(fx, ['planning', '--work-item', spec.id, '--status', 'drafting']);
      if (drafting.status !== 0) throw new Error(drafting.stderr);
    }
    if (spec.outsideFile !== undefined) await commit(fx, worktree, { [spec.outsideFile]: 'outside of the plan\n' }, `${spec.id} changes a file outside its directory`);
    if (spec.dirty === true) await writeFile(join(worktree, `.docs/work-items/${spec.id}/steps/${spec.id}-10000000-test-strategy.yaml`), '# an uncommitted change\n', { flag: 'a' });
    plans.push({ id: spec.id, branch, worktree, spec });
  }
  return plans;
}

export async function planTip(fx: Fixture, id: string): Promise<string> {
  return git(fx, ['rev-parse', `refs/heads/${id}-planning`]);
}

/** The text of a commit message. */
export async function message(fx: Fixture, commitId: string): Promise<string> {
  return git(fx, ['log', '-1', '--format=%B', commitId]);
}
