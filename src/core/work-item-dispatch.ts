import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);

export const WORK_ITEM_DISPATCH_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch/v1' as const;

/** The stages a work item can be in, in the order the request lists them. */
export const DISPATCH_STAGES = ['plan', 'implement', 'review', 'rework', 'integrate', 'needs-user', 'blocked', 'in-progress', 'other'] as const;
export type DispatchStage = typeof DISPATCH_STAGES[number];

/** A work item whose third review round still requests changes needs the user. */
export const REVIEW_ROUND_LIMIT = 3;

export interface DispatchItem {
  readonly workItemId: string;
  readonly title?: string;
  readonly branch?: string;
  readonly stage: DispatchStage;
  readonly round?: number;
  readonly record?: string;
  readonly dependsOn?: readonly string[];
  readonly reason: string;
}

/** A lock is null when its directory does not exist, else the object in its owner.json, or `{}`. */
export type DispatchLock = Readonly<Record<string, unknown>> | null;

export interface DispatchLocks {
  readonly planner: DispatchLock;
  readonly integrator: DispatchLock;
}

export interface WorkItemDispatchReport {
  readonly schema: typeof WORK_ITEM_DISPATCH_SCHEMA;
  readonly repository: string;
  readonly primaryBranch: string;
  readonly locks: DispatchLocks;
  readonly items: readonly DispatchItem[];
}

const WORK_ITEMS = '.docs/work-items';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const CONCURRENCY = 8;

/**
 * Run one read-only Git command in `root`. A failed command is `undefined`, as in the interim script.
 * Optional locks are off so no Git command run here refreshes or rewrites the index.
 */
async function git(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return stdout;
  } catch {
    return undefined;
  }
}

function branchRef(branch: string): string {
  return `refs/heads/${branch}`;
}

async function refExists(root: string, ref: string): Promise<boolean> {
  return (await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) !== undefined;
}

function lines(output: string | undefined): string[] {
  return output === undefined ? [] : output.split('\n').filter(Boolean);
}

/** Names of the entries of `directory` in the tree of `ref`; empty when it does not exist there. */
async function listNames(root: string, ref: string, directory: string): Promise<string[]> {
  return lines(await git(root, ['ls-tree', '--name-only', `${ref}:${directory}`]));
}

/** The committed JSON at `ref:path`: undefined when the object does not exist, null when it is not valid JSON. */
async function readJson(root: string, ref: string, path: string): Promise<unknown> {
  const text = await git(root, ['show', `${ref}:${path}`]);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function property(value: unknown, ...path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    const object = objectValue(current);
    if (!object) return undefined;
    current = object[key];
  }
  return current;
}

interface TaskRecord {
  readonly path: string;
  readonly envelope: unknown;
}

/** Every task envelope of one work item at `ref`, grouped by taskType, in file-name order. */
async function tasksAt(root: string, ref: string, workItemId: string): Promise<Map<string, TaskRecord[]>> {
  const directory = `${WORK_ITEMS}/${workItemId}/steps`;
  const tasks = new Map<string, TaskRecord[]>();
  for (const name of (await listNames(root, ref, directory)).sort()) {
    if (!/\.(?:ya?ml|json)$/u.test(name)) continue;
    const text = await git(root, ['show', `${ref}:${directory}/${name}`]);
    if (text === undefined) continue;
    let envelope: unknown;
    try {
      envelope = YAML.parse(text) as unknown;
    } catch {
      continue;
    }
    const type = property(envelope, 'taskType');
    if (typeof type !== 'string') continue;
    const list = tasks.get(type) ?? [];
    list.push({ path: `${directory}/${name}`, envelope });
    tasks.set(type, list);
  }
  return tasks;
}

/** Position of every commit on `branch` that is not on `primary`, oldest first. */
async function commitOrder(root: string, primary: string, branch: string): Promise<Map<string, number>> {
  const order = new Map<string, number>();
  lines(await git(root, ['rev-list', '--reverse', `${primary}..${branch}`])).forEach((sha, index) => order.set(sha, index));
  return order;
}

async function commitsTouching(root: string, primary: string, branch: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  return new Set(lines(await git(root, ['log', '--format=%H', `${primary}..${branch}`, '--', ...paths])));
}

/** `changes-requested`, `changes_requested` and `Changes Requested` are the same decision. */
function normalizeDecision(decision: unknown): string | undefined {
  return typeof decision === 'string' ? decision.trim().toLowerCase().replace(/[\s-]+/gu, '_') : undefined;
}

/**
 * Review history of a context branch. A round is a run of review commits: a second commit in the same
 * round does not start a new round. Only an implementation commit in between does.
 */
function reviewHistory(order: ReadonlyMap<string, number>, implementationCommits: ReadonlySet<string>, reviewCommits: ReadonlySet<string>): { rounds: number; reviewedAfterImplementation: boolean } {
  let rounds = 0;
  let implementedSinceReview = true;
  let last: 'review' | 'implementation' | undefined;
  for (const sha of order.keys()) {
    if (reviewCommits.has(sha)) {
      // A commit that touches both records is the reviewer completing the tasks: a review commit.
      if (implementedSinceReview) rounds += 1;
      implementedSinceReview = false;
      last = 'review';
    } else if (implementationCommits.has(sha)) {
      implementedSinceReview = true;
      last = 'implementation';
    }
  }
  return { rounds, reviewedAfterImplementation: last === 'review' };
}

type BranchClassification = Pick<DispatchItem, 'stage' | 'round' | 'record' | 'reason'>;

/** The stage of a work item with commits on its context branch, from that branch's committed records. */
async function classifyBranch(root: string, primary: string, workItemId: string, record: unknown, branch: string): Promise<BranchClassification> {
  const branchRecord = await readJson(root, branch, `${WORK_ITEMS}/${workItemId}/work-item.json`);
  const workItem = branchRecord ?? record;
  const tasks = await tasksAt(root, branch, workItemId);
  const implementations = [...(tasks.get('implementation') ?? []), ...(tasks.get('rework') ?? [])];
  const reviews = tasks.get('review') ?? [];
  const order = await commitOrder(root, primary, branch);
  const implementationCommits = await commitsTouching(root, primary, branch, implementations.map((task) => task.path));
  const reviewCommits = await commitsTouching(root, primary, branch, reviews.map((task) => task.path));
  const { rounds, reviewedAfterImplementation } = reviewHistory(order, implementationCommits, reviewCommits);

  // The decision of the review record that was committed last.
  let review: TaskRecord | undefined;
  let reviewPosition = -1;
  for (const task of reviews) {
    const touching = await commitsTouching(root, primary, branch, [task.path]);
    const position = Math.max(-1, ...[...touching].map((sha) => order.get(sha) ?? -1));
    if (position >= reviewPosition) {
      reviewPosition = position;
      review = task;
    }
  }
  const decision = normalizeDecision(property(review?.envelope, 'task', 'result', 'decision'));

  if (reviewedAfterImplementation && decision === 'changes_requested' && review) {
    if (rounds >= REVIEW_ROUND_LIMIT) return { stage: 'needs-user', round: rounds, reason: `review round ${rounds} still requests changes` };
    return { stage: 'rework', round: rounds + 1, record: review.path, reason: `review round ${rounds} requested changes` };
  }
  if (property(workItem, 'status') === 'complete') {
    return { stage: 'integrate', reason: 'work item is complete on its context branch' };
  }
  const statuses = implementations.map((task) => property(task.envelope, 'task', 'status'));
  const implemented = statuses.length > 0 && statuses.every((status) => status === 'implemented');
  if (implemented && !reviewedAfterImplementation) {
    return { stage: 'review', round: rounds + 1, reason: 'implementation is implemented and not yet reviewed' };
  }
  return { stage: 'in-progress', reason: `implementation task is ${statuses.length === 0 ? 'missing' : statuses.map(String).join(', ')}` };
}

/** An item with only the properties that have a value, in a stable order. */
function dispatchItem(item: DispatchItem): DispatchItem {
  return Object.fromEntries(
    (['workItemId', 'title', 'branch', 'stage', 'round', 'record', 'dependsOn', 'reason'] as const)
      .filter((key) => item[key] !== undefined)
      .map((key) => [key, item[key]]),
  ) as unknown as DispatchItem;
}

/** Classify one work-item directory of the primary branch; undefined when it is complete or holds no record. */
async function classifyWorkItem(root: string, fallbackPrimary: string, workItemId: string): Promise<DispatchItem | undefined> {
  const base = `${WORK_ITEMS}/${workItemId}`;
  const fallbackRef = branchRef(fallbackPrimary);
  const record = await readJson(root, fallbackRef, `${base}/work-item.json`);
  if (record === undefined) {
    if ((await listNames(root, fallbackRef, base)).includes('work-item-request.md')) {
      return dispatchItem({ workItemId, stage: 'plan', reason: 'work item is written (request only)' });
    }
    return undefined;
  }
  if (record === null) return dispatchItem({ workItemId, stage: 'needs-user', reason: 'work-item.json is not valid JSON on the primary branch' });

  const titleValue = property(record, 'title');
  const title = typeof titleValue === 'string' ? titleValue : undefined;
  const mergeTarget = property(record, 'context', 'mergeTarget', 'branch');
  const primary = branchRef(typeof mergeTarget === 'string' && mergeTarget.length > 0 ? mergeTarget : fallbackPrimary);
  const status = property(record, 'status');
  if (status === 'complete') return undefined;
  if (status !== 'planned' && status !== 'active') {
    return dispatchItem({ workItemId, title, stage: 'other', reason: `status ${String(status)} is outside the dispatch lifecycle` });
  }

  const declared = property(record, 'dependsOn');
  const dependsOn = Array.isArray(declared) ? declared.map(String) : [];
  const incomplete: string[] = [];
  for (const dependency of dependsOn) {
    if (property(await readJson(root, primary, `${WORK_ITEMS}/${dependency}/work-item.json`), 'status') !== 'complete') incomplete.push(dependency);
  }

  const branchName = property(record, 'context', 'branch', 'name');
  const branch = typeof branchName === 'string' && branchName.length > 0 ? branchName : undefined;
  const ref = branch === undefined ? undefined : branchRef(branch);
  if (ref !== undefined && await refExists(root, ref) && (await git(root, ['rev-list', '--count', `${primary}..${ref}`]))?.trim() !== '0') {
    const classified = await classifyBranch(root, primary, workItemId, record, ref);
    if (classified.stage === 'rework' && incomplete.length > 0) {
      return dispatchItem({ workItemId, title, branch, stage: 'blocked', dependsOn: incomplete, reason: `rework waits on dependencies: ${incomplete.join(', ')}` });
    }
    return dispatchItem({ workItemId, title, branch, ...classified });
  }
  if (status !== 'planned') return dispatchItem({ workItemId, title, stage: 'in-progress', reason: `status is ${status} with no branch commits` });
  if (incomplete.length > 0) {
    return dispatchItem({ workItemId, title, stage: 'blocked', dependsOn: incomplete, reason: `dependencies not complete: ${incomplete.join(', ')}` });
  }
  return dispatchItem({ workItemId, title, stage: 'implement', reason: dependsOn.length === 0 ? 'planned; no dependencies' : 'planned; dependencies complete' });
}

/** The owner record of lock `name` in the Git common directory. */
async function lockOwner(commonDirectory: string | undefined, name: 'planner' | 'integrator'): Promise<DispatchLock> {
  if (commonDirectory === undefined) return null;
  const directory = join(commonDirectory, `sdlc-${name}.lock`);
  try {
    await stat(directory);
  } catch {
    return null;
  }
  try {
    return objectValue(JSON.parse(await readFile(join(directory, 'owner.json'), 'utf8')) as unknown) ?? {};
  } catch {
    return {};
  }
}

async function mapWithLimit<T, R>(values: readonly T[], limit: number, map: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < values.length) {
      const index = next;
      next += 1;
      results[index] = await map(values[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

/**
 * Classify every work item of the repository at `root` into the stage that needs an agent next.
 *
 * Work-item facts come only from committed Git objects at `refs/heads/<primary>` and at each work item's
 * context branch, never from a working tree or the index. The stage rules are those of `classifyRepository`
 * and `classifyBranch` of .claude/scripts/sdlc-dispatch-preview.mjs with empty orchestrator state, except
 * that every request-only item is `plan`, a complete branch is `integrate` without a re-review check, the
 * review limit is fixed at three rounds, and an in-progress item stays `in-progress`. Nothing is written.
 */
export async function classifyWorkItems(root: string): Promise<WorkItemDispatchReport> {
  const primaryBranch = await refExists(root, branchRef('master')) ? 'master' : 'main';
  const workItemIds = (await listNames(root, branchRef(primaryBranch), WORK_ITEMS)).filter((name) => WORK_ITEM_ID.test(name)).sort();
  const classified = await mapWithLimit(workItemIds, CONCURRENCY, (workItemId) => classifyWorkItem(root, primaryBranch, workItemId));
  const common = (await git(root, ['rev-parse', '--git-common-dir']))?.trim();
  const commonDirectory = common ? resolve(root, common) : undefined;
  return {
    schema: WORK_ITEM_DISPATCH_SCHEMA,
    repository: root,
    primaryBranch,
    locks: { planner: await lockOwner(commonDirectory, 'planner'), integrator: await lockOwner(commonDirectory, 'integrator') },
    items: classified.filter((item): item is DispatchItem => item !== undefined),
  };
}

/** One line per item: id, stage, round when it has one, and reason. */
export function formatDispatchReport(report: WorkItemDispatchReport): string[] {
  if (report.items.length === 0) return ['No open work items.'];
  return report.items.map((item) => [item.workItemId, item.stage, ...(item.round === undefined ? [] : [`round ${item.round}`]), item.reason].join('  '));
}
