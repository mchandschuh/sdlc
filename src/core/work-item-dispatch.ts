import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import type { DependencyRepositories } from './dependency-reference.js';
import {
  ForeignWorkItemReader,
  RequestWaits,
  endedWaitReason,
  foreignWaitText,
  releasedWaitNote,
  requestCycleReason,
  type ForeignWait,
  type ForeignWorkItem,
  type OwnRequestDependencies,
  type RepositoryRegistry,
} from './foreign-work-items.js';
import { classifyDependency } from './work-item-dependencies.js';
import { parseRepositoryGuidelines } from './repository-guidelines.js';
import { parseRequestDocument, WITHDRAWN_STATUS, type RequestDocument } from './work-item-request.js';

const execFileAsync = promisify(execFile);

export const WORK_ITEM_DISPATCH_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch/v1' as const;

/** The stages a work item can be in, `accept` (WI-0267) first and then in the order the request lists them. */
export const DISPATCH_STAGES = ['accept', 'plan', 'implement', 'review', 'rework', 'integrate', 'needs-user', 'blocked', 'in-progress', 'other'] as const;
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
/** The guidelines file the acceptance stage checks, committed on the primary branch (WI-0154). */
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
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

/** A stable text of a parsed value, with object keys sorted, so two parses of equal records compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = objectValue(value);
  if (object) return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/** A task record's `task.intent` and the rest of the parsed record, each as a stable text; undefined when the record has no `task` mapping. */
function splitIntent(envelope: unknown): { readonly intent: string; readonly rest: string } | undefined {
  const object = objectValue(envelope);
  const task = objectValue(object?.task);
  if (!object || !task) return undefined;
  const { intent, ...rest } = task;
  return { intent: canonical(intent), rest: canonical({ ...object, task: rest }) };
}

/**
 * Whether a commit changes a task record only in its `task.intent`: the parent has the record, both versions parse, the
 * parsed record without `task.intent` is equal and `task.intent` differs. A commit that adds or deletes the record, changes
 * anything else in it, or leaves it parsed-equal (a comment-only change) does not.
 */
function changesOnlyIntent(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  try {
    const previous = splitIntent(YAML.parse(before) as unknown);
    const current = splitIntent(YAML.parse(after) as unknown);
    return previous !== undefined && current !== undefined && previous.rest === current.rest && previous.intent !== current.intent;
  } catch {
    return false;
  }
}

/**
 * The review commits of each review task record: the commits of `primary..branch` that touch the record, without those
 * whose only change to it is to `task.intent`. Such a commit, which an implementer makes to correct a review record's
 * intent after a reviewer's finding asked for it through a scope request, is an implementation commit, not a review.
 */
async function reviewCommitsByRecord(root: string, primary: string, branch: string, reviews: readonly TaskRecord[]): Promise<Map<string, Set<string>>> {
  const byRecord = new Map<string, Set<string>>();
  for (const review of reviews) {
    const counted = new Set<string>();
    for (const sha of await commitsTouching(root, primary, branch, [review.path])) {
      const before = await git(root, ['show', `${sha}^:${review.path}`]);
      const after = await git(root, ['show', `${sha}:${review.path}`]);
      if (!changesOnlyIntent(before, after)) counted.add(sha);
    }
    byRecord.set(review.path, counted);
  }
  return byRecord;
}

/** `changes-requested`, `changes_requested` and `Changes Requested` are the same decision. */
function normalizeDecision(decision: unknown): string | undefined {
  return typeof decision === 'string' ? decision.trim().toLowerCase().replace(/[\s-]+/gu, '_') : undefined;
}

/**
 * Review history of a context branch. A round is a run of review commits: a second commit in the same
 * round does not start a new round. Only an implementation commit in between does. A review commit is a
 * commit that changes a review record in more than its `task.intent` (`reviewCommitsByRecord`).
 */
function reviewHistory(order: ReadonlyMap<string, number>, implementationCommits: ReadonlySet<string>, reviewCommits: ReadonlySet<string>): { rounds: number; reviewedAfterImplementation: boolean } {
  let rounds = 0;
  let implementedSinceReview = true;
  let last: 'review' | 'implementation' | undefined;
  for (const sha of order.keys()) {
    if (reviewCommits.has(sha)) {
      // A commit that changes a review record beyond its intent is a review, also when it touches the implementation record.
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
  const reviewRecordCommits = await reviewCommitsByRecord(root, primary, branch, reviews);
  const reviewCommits = new Set([...reviewRecordCommits.values()].flatMap((counted) => [...counted]));
  const { rounds, reviewedAfterImplementation } = reviewHistory(order, implementationCommits, reviewCommits);

  // The decision of the review record whose last review commit is the latest.
  let review: TaskRecord | undefined;
  let reviewPosition = -1;
  for (const task of reviews) {
    const position = Math.max(-1, ...[...(reviewRecordCommits.get(task.path) ?? [])].map((sha) => order.get(sha) ?? -1));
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

/** Why a dependsOn entry that is not a bare ID blocks. */
type DependencyCause = 'incomplete' | 'missing' | 'repository unavailable' | 'invalid';

/**
 * What the dependsOn entries of the classified work items need beyond the primary branch: the current repository's ID
 * and the records of other repositories' work items. It is built only when some entry is not a bare ID.
 */
interface DependencyContext {
  readonly repositories: DependencyRepositories;
  readonly currentRepositoryId: string;
  /** Foreign work items by the JSON key of [repository ID, work-item ID]. */
  readonly foreign: ReadonlyMap<string, ForeignWorkItem>;
}

/** The dependsOn entries of a record whose dependencies are evaluated: planned or active, with an array. */
function evaluatedEntries(record: unknown): readonly unknown[] {
  const status = property(record, 'status');
  const declared = property(record, 'dependsOn');
  return (status === 'planned' || status === 'active') && Array.isArray(declared) ? declared : [];
}

/**
 * The dependency context of the classified records, or undefined when every entry is a bare ID: then the registry is
 * not read and no repository ID is computed. Otherwise every entry naming another repository is read from the primary
 * branch of the checkout `registry` names for that repository, the records of one repository together.
 */
async function dependencyContext(records: readonly unknown[], reader: ForeignWorkItemReader): Promise<DependencyContext | undefined> {
  const entries = records.flatMap((record) => [...evaluatedEntries(record)]);
  if (entries.every((entry) => typeof entry === 'string' && WORK_ITEM_ID.test(entry))) return undefined;
  const { repositories } = reader;
  const currentRepositoryId = repositories.currentId;
  const wanted = new Map<string, Set<string>>();
  entries.forEach((entry, index) => {
    const dependency = classifyDependency(entry, index, currentRepositoryId, (repositoryId) => repositories.comparisonId(repositoryId));
    if (dependency.kind !== 'foreign') return;
    const ids = wanted.get(dependency.repositoryId) ?? new Set<string>();
    ids.add(dependency.workItemId);
    wanted.set(dependency.repositoryId, ids);
  });
  const foreign = new Map<string, ForeignWorkItem>();
  for (const [repositoryId, ids] of wanted) {
    for (const [workItemId, read] of await reader.readMany(repositoryId, [...ids])) foreign.set(JSON.stringify([repositoryId, workItemId]), read);
  }
  return { repositories, currentRepositoryId, foreign };
}

/** Why a foreign work item blocks, or undefined when it is complete on its repository's primary branch. */
function foreignCause(foreign: ForeignWorkItem | undefined): DependencyCause | undefined {
  switch (foreign?.status) {
    case undefined:
    case 'unavailable':
      return 'repository unavailable';
    case 'missing':
    case 'unreadable':
      return 'missing';
    case 'request-only':
      return 'incomplete';
    case 'record':
      return property(foreign.record, 'status') === 'complete' ? undefined : 'incomplete';
  }
}

/**
 * The dependsOn entries of `record` that are not complete, as declared, each with the reason text it adds. A bare ID
 * is read from `primary` as before and adds only itself; every other entry is classified first, never used as a path,
 * and adds `<repository>/<WI> (<cause>)` (WI-0384), a work item of the current repository as its bare ID and an invalid
 * entry as declared: a global reference to the current repository is read from `primary` as its bare ID,
 * one to another repository from the dependency context, and anything else is invalid.
 */
async function incompleteDependencies(root: string, primary: string, record: unknown, context: DependencyContext | undefined): Promise<Array<{ entry: string; text: string }>> {
  const incomplete: Array<{ entry: string; text: string }> = [];
  const entries = evaluatedEntries(record);
  for (const [index, entry] of entries.entries()) {
    if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) {
      if (property(await readJson(root, primary, `${WORK_ITEMS}/${entry}/work-item.json`), 'status') !== 'complete') incomplete.push({ entry, text: entry });
      continue;
    }
    const declared = typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry);
    // The context exists whenever an entry is not a bare ID; without it the entry cannot be evaluated.
    const dependency = context === undefined ? undefined : classifyDependency(entry, index, context.currentRepositoryId, (repositoryId) => context.repositories.comparisonId(repositoryId));
    let cause: DependencyCause | undefined;
    if (dependency === undefined || dependency.kind === 'invalid') {
      cause = 'invalid';
    } else if (dependency.kind === 'foreign') {
      cause = foreignCause(context!.foreign.get(JSON.stringify([dependency.repositoryId, dependency.workItemId])));
    } else {
      const directory = `${WORK_ITEMS}/${dependency.workItemId}`;
      const dependencyRecord = await readJson(root, primary, `${directory}/work-item.json`);
      if (dependencyRecord === undefined) {
        cause = (await listNames(root, primary, directory)).includes('work-item-request.md') ? 'incomplete' : 'missing';
      } else if (dependencyRecord === null) {
        cause = 'missing';
      } else if (property(dependencyRecord, 'status') !== 'complete') {
        cause = 'incomplete';
      }
    }
    if (cause !== undefined) incomplete.push({ entry: declared, text: context === undefined ? `${declared} (${cause})` : context.repositories.causeText(entry, cause) });
  }
  return incomplete;
}

/** A request-only work item's committed request on the primary branch: its parsed document, undefined when it breaks the rule. */
interface CommittedRequest {
  readonly document: RequestDocument | undefined;
}

/** What the request branch of the classification needs: every request-only work item's request, and the waits on other repositories. */
interface RequestContext {
  readonly requests: ReadonlyMap<string, CommittedRequest>;
  readonly repositories: DependencyRepositories;
  readonly waits: RequestWaits;
}

/** The entries a request-only work item waits on: none when its request is withdrawn or rejected; undefined for any other item. */
function ownRequestDependencies(requests: ReadonlyMap<string, CommittedRequest>): OwnRequestDependencies {
  return (workItemId) => {
    const request = requests.get(workItemId);
    if (request === undefined) return undefined;
    const { document } = request;
    if (document?.status === WITHDRAWN_STATUS || document?.acceptance?.decision === 'rejected') return undefined;
    return document?.dependsOn ?? [];
  };
}

/**
 * The entries of a request's front-matter `dependsOn` (WI-0156) it still waits on, in declaration order: a work item of
 * the current repository without a committed work-item.json at `ref`, and one of another repository without one on that
 * repository's primary branch (WI-0384). `id` is the entry as declared, and `text` what the blocking reason names:
 * `<repository>/<WI> (<cause>)`, or the current repository's identifier, followed by ` (rejected)` when its own request
 * at `ref` records the decision `rejected` (WI-0265). `foreign` are the waits on other repositories.
 */
async function unplannedRequestDependencies(
  root: string,
  ref: string,
  declared: readonly string[],
  context: RequestContext,
): Promise<{ readonly unplanned: ReadonlyArray<{ readonly id: string; readonly text: string }>; readonly foreign: readonly ForeignWait[] }> {
  const unplanned: Array<{ readonly id: string; readonly text: string }> = [];
  const foreign: ForeignWait[] = [];
  for (const entry of declared) {
    const wait = context.waits.of(entry);
    if (wait !== undefined) {
      foreign.push(wait);
      if (wait.cause !== null) unplanned.push({ id: entry, text: foreignWaitText(wait) });
      continue;
    }
    const dependency = context.repositories.normalize(entry);
    if (await readJson(root, ref, `${WORK_ITEMS}/${dependency}/work-item.json`) !== undefined) continue;
    const request = await git(root, ['show', `${ref}:${WORK_ITEMS}/${dependency}/work-item-request.md`]);
    const rejected = request !== undefined && parseRequestDocument(request)?.acceptance?.decision === 'rejected';
    unplanned.push({ id: entry, text: rejected ? `${dependency} (rejected)` : dependency });
  }
  return { unplanned, foreign };
}

/** The acceptance setting of this classification and the guidelines check, which runs at most once and only when a request needs it. */
interface AcceptanceContext {
  readonly setting: 'on' | 'off';
  /** `valid`, `missing` (no committed file on the primary branch) or `invalid` (a committed file that does not validate). */
  readonly guidelines: () => Promise<'valid' | 'missing' | 'invalid'>;
}

function acceptanceContext(root: string, primary: string, setting: 'on' | 'off'): AcceptanceContext {
  let checked: Promise<'valid' | 'missing' | 'invalid'> | undefined;
  return {
    setting,
    guidelines: () => {
      checked ??= git(root, ['show', `${branchRef(primary)}:${GUIDELINES_PATH}`]).then((source) => {
        if (source === undefined) return 'missing';
        return parseRepositoryGuidelines(source).findings.length === 0 ? 'valid' : 'invalid';
      });
      return checked;
    },
  };
}

/**
 * Whether the `<ID>-planning` branch has a commit beyond the primary branch that changes a path under the work
 * item's directory: planning has begun, so the request counts as accepted whatever its record says (WI-0267).
 */
async function planningHasBegun(root: string, primary: string, workItemId: string): Promise<boolean> {
  const branch = branchRef(`${workItemId}-planning`);
  if (!await refExists(root, branch)) return false;
  return lines(await git(root, ['log', '--format=%H', `${branchRef(primary)}..${branch}`, '--', `${WORK_ITEMS}/${workItemId}/`])).length > 0;
}

/**
 * The acceptance setting recorded in the effective orchestrator configuration of the repository at `root`, which
 * launch.mjs writes to `<git common directory>/sdlc-orchestrator/config.json` (WI-0267): `on` only when that file is a
 * JSON object whose `acceptance` is `"on"`. A missing or unreadable file, a file that is not a JSON object, and every
 * other value are `off`; nothing here fails.
 */
export async function recordedAcceptance(root: string): Promise<'on' | 'off'> {
  const common = (await git(root, ['rev-parse', '--git-common-dir']))?.trim();
  if (!common) return 'off';
  try {
    const recorded = objectValue(JSON.parse(await readFile(join(resolve(root, common), 'sdlc-orchestrator', 'config.json'), 'utf8')) as unknown);
    return recorded?.acceptance === 'on' ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

/** Classify one work-item directory of the primary branch, given its record there; undefined when it is complete or holds no record. */
async function classifyWorkItem(
  root: string,
  fallbackPrimary: string,
  workItemId: string,
  record: unknown,
  context: DependencyContext | undefined,
  requestContext: RequestContext,
  acceptance: AcceptanceContext,
): Promise<DispatchItem | undefined> {
  const base = `${WORK_ITEMS}/${workItemId}`;
  const fallbackRef = branchRef(fallbackPrimary);
  if (record === undefined) {
    const committed = requestContext.requests.get(workItemId);
    if (committed !== undefined) {
      // A request whose front matter says `status: withdrawn` will not be done: no planner is started for it, and it
      // waits for nothing.
      const parsed = committed.document;
      if (parsed?.status === WITHDRAWN_STATUS) {
        return dispatchItem({ workItemId, stage: 'other', reason: 'work item is withdrawn (request only)' });
      }
      // A rejected request is never planned (stage.md, "Rejected"), whatever the setting says.
      if (parsed?.acceptance?.decision === 'rejected') {
        return dispatchItem({ workItemId, stage: 'other', reason: 'work item is rejected (request only)' });
      }
      // With the setting on, a request without a decision is checked before any dependency wait; a planning branch with
      // planning commits counts as accepted. An accepted request, and every request with the setting off, goes on as before.
      if (acceptance.setting === 'on' && parsed?.acceptance === undefined && !await planningHasBegun(root, fallbackPrimary, workItemId)) {
        const guidelines = await acceptance.guidelines();
        if (guidelines === 'missing') {
          return dispatchItem({ workItemId, stage: 'blocked', reason: `${GUIDELINES_PATH} is missing on the primary branch (${fallbackPrimary}), so the request cannot be checked` });
        }
        if (guidelines === 'invalid') {
          return dispatchItem({ workItemId, stage: 'blocked', reason: `${GUIDELINES_PATH} on the primary branch (${fallbackPrimary}) does not validate, so the request cannot be checked` });
        }
        return dispatchItem({ workItemId, stage: 'accept', reason: 'request awaits an acceptance decision (request only)' });
      }
      // A request waits until every work item it declares has a work-item.json on the primary branch of its
      // repository, whatever its status.
      const { unplanned, foreign } = await unplannedRequestDependencies(root, fallbackRef, parsed?.dependsOn ?? [], requestContext);
      if (unplanned.length > 0) {
        const dependsOn = unplanned.map(({ id }) => id);
        // A wait that cannot end by itself is reported: a declared work item of another repository that will not be
        // planned, and a cycle of requests across repositories (WI-0384).
        const ended = foreign.filter((wait) => wait.ended !== undefined);
        if (ended.length > 0) return dispatchItem({ workItemId, stage: 'needs-user', dependsOn, reason: endedWaitReason(workItemId, ended) });
        const cycle = requestContext.waits.cycle(workItemId, ownRequestDependencies(requestContext.requests));
        if (cycle !== undefined) return dispatchItem({ workItemId, stage: 'needs-user', dependsOn, reason: requestCycleReason(cycle) });
        return dispatchItem({ workItemId, stage: 'blocked', dependsOn, reason: `request waits on dependencies without a work-item.json: ${unplanned.map(({ text }) => text).join(', ')}` });
      }
      const note = releasedWaitNote(foreign);
      return dispatchItem({ workItemId, stage: 'plan', reason: `work item is written (request only)${note === '' ? '' : `; ${note}`}` });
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

  const dependsOn = evaluatedEntries(record);
  const blocking = await incompleteDependencies(root, primary, record, context);
  const incomplete = blocking.map((dependency) => dependency.entry);
  const reasons = blocking.map((dependency) => dependency.text).join(', ');

  const branchName = property(record, 'context', 'branch', 'name');
  const branch = typeof branchName === 'string' && branchName.length > 0 ? branchName : undefined;
  const ref = branch === undefined ? undefined : branchRef(branch);
  if (ref !== undefined && await refExists(root, ref) && (await git(root, ['rev-list', '--count', `${primary}..${ref}`]))?.trim() !== '0') {
    const classified = await classifyBranch(root, primary, workItemId, record, ref);
    if (classified.stage === 'rework' && incomplete.length > 0) {
      return dispatchItem({ workItemId, title, branch, stage: 'blocked', dependsOn: incomplete, reason: `rework waits on dependencies: ${reasons}` });
    }
    return dispatchItem({ workItemId, title, branch, ...classified });
  }
  if (status !== 'planned') return dispatchItem({ workItemId, title, stage: 'in-progress', reason: `status is ${status} with no branch commits` });
  if (incomplete.length > 0) {
    return dispatchItem({ workItemId, title, stage: 'blocked', dependsOn: incomplete, reason: `dependencies not complete: ${reasons}` });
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

export interface ClassifyWorkItemsOptions {
  /**
   * The `repositories` registry of the sdlc configuration, which names the checkouts of other repositories whose work
   * items dependsOn entries name. Without it nothing is registered, so every such repository is unavailable.
   */
  readonly repositories?: RepositoryRegistry;
  /**
   * The acceptance setting of the orchestrator configuration (WI-0267), `off` when not given. With `on`, a request
   * without a decision is `accept`, or `blocked` while the committed guidelines of the primary branch are missing or
   * invalid, unless its planning branch has planning commits.
   */
  readonly acceptance?: 'on' | 'off';
}

/**
 * Classify every work item of the repository at `root` into the stage that needs an agent next.
 *
 * Work-item facts come only from committed Git objects at `refs/heads/<primary>` and at each work item's
 * context branch, never from a working tree or the index. The stage rules are those of `classify` and
 * `classifyBranch` of src/core/work-item-dispatch-agents.ts (the classification `sdlc work-item dispatch agents`
 * reports, and the interim script's before it became an adapter) with empty orchestrator state, except
 * that every request-only item is `plan` (or `other` when its request is withdrawn or records the decision `rejected`, or, as in
 * that module, `blocked` while a work item its request declares in its front-matter `dependsOn` has no work-item.json on the
 * primary branch; with the acceptance setting `on`, a request without a decision is `accept`, or `blocked` while the committed
 * guidelines of the primary branch are missing or invalid, unless its planning branch has planning commits),
 * a complete branch is `integrate` without a re-review check, the review limit is fixed at three rounds, and an
 * in-progress item stays `in-progress`. A dependency on another repository's work item is read from the primary branch
 * of the checkout the registry names for that repository, never fetched; the records of one repository are read with
 * a fixed number of git processes. Nothing is written.
 */
export async function classifyWorkItems(root: string, options: ClassifyWorkItemsOptions = {}): Promise<WorkItemDispatchReport> {
  const primaryBranch = await refExists(root, branchRef('master')) ? 'master' : 'main';
  const workItemIds = (await listNames(root, branchRef(primaryBranch), WORK_ITEMS)).filter((name) => WORK_ITEM_ID.test(name)).sort();
  const records = await mapWithLimit(workItemIds, CONCURRENCY, (workItemId) => readJson(root, branchRef(primaryBranch), `${WORK_ITEMS}/${workItemId}/work-item.json`));
  const reader = new ForeignWorkItemReader(options.repositories ?? {}, root);
  const context = await dependencyContext(records, reader);
  const requestOnly = await mapWithLimit(workItemIds.filter((_id, index) => records[index] === undefined), CONCURRENCY,
    async (workItemId): Promise<readonly [string, CommittedRequest] | undefined> => {
      const base = `${WORK_ITEMS}/${workItemId}`;
      if (!(await listNames(root, branchRef(primaryBranch), base)).includes('work-item-request.md')) return undefined;
      const source = await git(root, ['show', `${branchRef(primaryBranch)}:${base}/work-item-request.md`]);
      return [workItemId, { document: source === undefined ? undefined : parseRequestDocument(source) }];
    });
  const requests = new Map(requestOnly.filter((entry) => entry !== undefined));
  const waits = new RequestWaits(reader.repositories);
  waits.prefetch([...requests.values()].flatMap((request) => request.document?.dependsOn ?? []));
  const requestContext: RequestContext = { requests, repositories: reader.repositories, waits };
  const acceptance = acceptanceContext(root, primaryBranch, options.acceptance ?? 'off');
  const classified = await mapWithLimit(workItemIds.map((workItemId, index) => [workItemId, records[index]] as const), CONCURRENCY,
    ([workItemId, record]) => classifyWorkItem(root, primaryBranch, workItemId, record, context, requestContext, acceptance));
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
