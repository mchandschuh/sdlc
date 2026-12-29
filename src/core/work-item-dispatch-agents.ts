import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import YAML from 'yaml';
import { DependencyRepositories, parseStoredDependency } from './dependency-reference.js';
import { RequestWaits, endedWaitReason, foreignWaitText, releasedWaitNote, requestCycleReason, type ForeignWait } from './foreign-work-items.js';
import { parseRepositoryGuidelines } from './repository-guidelines.js';

/**
 * The dispatch classification of `sdlc work-item dispatch agents` (WI-0119): every work item of one repository
 * classified into the stage that needs an agent next, then the configured caps, the urgent caps, the claims and the
 * locks applied to produce `start`, the exact agents the dispatcher starts now, each with its complete prompt.
 * It is the classification .claude/scripts/sdlc-dispatch-preview.mjs computed before that script became an adapter
 * over this module (`classifyRepository`), with the same keys, stages, rounds, reasons, records, prompts, models and
 * start order, and every rule WI-0073, WI-0097, WI-0099, WI-0110 and WI-0111 added to it.
 *
 * Work-item facts come only from committed Git objects (the primary branch, each planning branch and each context
 * branch), never from a working tree or the index, so another agent's uncommitted edits never change the result.
 * Facts Git cannot carry (claims, locks, flags, upgrade and send-back requests, planning waits, the stored
 * configuration, the steward state and the stability coverage) come from the orchestrator state of the repository's
 * Git common directory, which sdlc-orchestrator-lib.mjs of the sdlc checkout this build belongs to reads and writes.
 * The one exception to committed objects is the request drafts awaiting approval, read from the Git-ignored
 * .claude/.scratch/sdlc-work-item-new/requires-approval/ of the repository's main checkout; they change no stage and
 * no start entry. The classification writes nothing: unlike the script it replaces, it never stores a changed
 * configuration (`reloadConfig` of the library does, and the adapter calls that before delegating).
 *
 * Committed records, task lists and branch existence are read with a few `git cat-file --batch` processes per
 * classification (CommittedObjects), and each history query runs once per classification. The classification is
 * synchronous, because the watcher, the status script and the state script call it through the adapter.
 */

// The raw JSON of Git objects and orchestrator state has no static type; the rules below read what they need from it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export const WORK_ITEM_DISPATCH_AGENTS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch-agents/v1' as const;

/** The orchestrator library of the sdlc checkout this module belongs to, from src/core/ or dist/core/. */
const LIBRARY_PATH = '../../.claude/scripts/sdlc-orchestrator-lib.mjs';
let library: Json;

/** Loaded on first use, so importing this module reads nothing. `require` of an ES module is synchronous. */
function lib(): Json {
  library ??= createRequire(import.meta.url)(LIBRARY_PATH);
  return library;
}

function git(directory: Json, args: Json): string | undefined {
  return lib().git(directory, args);
}


// The orchestrator library's state readers, as the script imported them.
const branchLocks = (root: Json): Json => lib().branchLocks(root);
const effectiveUrgentCaps = (config: Json): Json => lib().effectiveUrgentCaps(config);
const entryOwner = (root: Json): Json => lib().entryOwner(root);
const integratorLocks = (root: Json): Json => lib().integratorLocks(root);
const isAlive = (pid: Json): boolean => lib().isAlive(pid);
const isBranchLockStale = (owner: Json, entry: Json): boolean => lib().isBranchLockStale(owner, entry);
const isStale = (record: Json, entry: Json): boolean => lib().isStale(record, entry);
const listClaims = (root: Json): Json[] => lib().listClaims(root);
const listRequestDrafts = (directory: Json): Json[] => lib().listRequestDrafts(directory);
const loadConfig = (root: Json): Json => lib().loadConfig(root);
const lockOwner = (root: Json, name: Json): Json => lib().lockOwner(root, name);
const mergeTrainRecordPath = (root: Json): string => lib().mergeTrainRecordPath(root);
const readItemState = (root: Json, workItemId: Json): Json => lib().readItemState(root, workItemId);
const readJsonFile = (path: Json): Json => lib().readJsonFile(path);
const readMasterBroken = (root: Json, branch: Json): Json => lib().readMasterBroken(root, branch);
const readPrimaryGates = (root: Json, branch: Json): Json => lib().readPrimaryGates(root, branch);
const readRequestDraft = (path: Json): Json => lib().readRequestDraft(path);
const readPauses = (root: Json): Json => lib().readPauses(root);
const readStabilityCoverage = (root: Json): Json => lib().readStabilityCoverage(root);
const requestDraftDirectory = (root: Json, state: Json): string | undefined => lib().requestDraftDirectory(root, state);
const stewardCovered = (root: Json): Json => lib().stewardCovered(root);
const withCommonDirectoryMemo = <T>(operation: () => T): T => lib().withCommonDirectoryMemo(operation);

const WORK_ITEMS = '.docs/work-items';
// The reason of the `stale-lock` attention entry of an integrator lock whose holder is gone (WI-0324 appends the failed checks).
const HOLDER_GONE_REASON = 'the integrator lock is held but no integrator is running in this session';
// The human-questions inbox of .docs/human-questions-design.md (WI-0123): one committed `<question id>.json` per question.
const HUMAN_QUESTIONS = '.docs/human-questions';
// The guidelines file the acceptance stage checks, committed on the primary branch (WI-0154, WI-0267).
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const QUESTION_FILE = /^(HQ-[0-9]{4,})\.json$/u;
const QUESTION_STATES = ['open', 'answered', 'resolved', 'withdrawn'];
// The score record sdlc-work-item-scorer commits on the planning branch (WI-0294), and its schema.
const SCORE_RECORD = 'work-item-score.json';
const SCORE_SCHEMA_PATH = 'schemas/work-item-score/v1/work-item-score.schema.json';
// The model of the planner and the implementer for a work item whose score rates complexity and level of effort `routine`.
const LOW_SCORE_MODEL = 'haiku';
const LOW_SCORE_STAGES = ['plan', 'plan-revise', 'implement', 'rework', 'resume'];

const STRATEGY_REVIEWS = 'strategy-review';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;


// Start order (WI-0233, after WI-0188), the same for every role:
// 1. effective priority (urgent, high, medium, low, nit): the highest priority among the work item and every
//    open work item that transitively waits on it (its `unblocks`), each priority as WI-0072 defines it,
//    `medium` when none is stated;
// 2. unblocks weight, higher first: the sum of the own priority weights of its `unblocks` (nit 0, low 1,
//    medium 2, high 3, urgent 4), so one urgent waiter outranks three low ones;
// 3. unblocks count, higher first, so a work item that unblocks only nit work still ranks above one that
//    unblocks nothing;
// 4. the stage order below, which finishes what is closest to done first so worktrees and caps are freed
//    early. The two integrator stages, `plan-integrate` and `integrate`, share the first place; `rebase`
//    (WI-0275), the resolution of a conflict the branch refresher met in an `integrate` work item, follows them;
// 5. only between two work items of these integrator stages that are equal in the four keys above, the one
//    that has waited longest starts first: it waits since the author date of the commit at the tip of the
//    branch the integrator lands (the planning branch for `plan-integrate`, the context branch for
//    `integrate`);
// 6. the work-item id.
// While the merge train (sdlc-merge-train.mjs, WI-0274, WI-0293) runs, that is while the process its record names is
// alive, the start list gives the integrator only the `integrate` and `plan-integrate` items of the primary branch the
// train's latest pass left, at their current branch tips (a plan's is its planning-branch tip) and the primary tip it
// recorded; the train merges the rest. Those items keep their stage and still count as integrations that can start, so no
// `plan-integrate` entry starts while an `integrate` item waits (the rule of WI-0251 below is unchanged). An integrator lock the train
// holds is reported stale when its process is gone, not for lack of an integrator claim. Without a live train, nothing here applies.
// One integrator per merge target serves both integrator stages of that target, and an integration is what
// completes a work item, so the keys above do not decide between the two stages (WI-0251): the start list gives
// the integrator slot of a merge target to an `integrate` candidate of it whenever one can start, whatever the
// keys above say of the `plan-integrate` candidates, and starts a `plan-integrate` candidate (merge target: the
// primary branch) only when no `integrate` candidate of the primary branch can. The merge target of an
// `integrate` candidate is its work item's `context.mergeTarget.branch`; the integrator lock of each merge
// target is its own, and integrators of different merge targets run together. Within each of the two stages
// the keys above decide: planning merges that keep arriving cannot keep an integration from starting, and the
// planning merges start in that order once no integration can.
// A work item waits on another when its work-item.json `dependsOn` names it, unless that record is `withdrawn` or
// `abandoned` (WI-0308): such a record waits for nothing, so it raises no work item it depends on; a `deferred` record
// waits as before. A request-only work item waits on another when its request's front-matter `dependsOn` or its
// recorded planning wait names it, and a re-review hold keeps it `blocked` for the other. The values are computed for
// each classification and never written into a record.
// `accept` (WI-0267) stands directly before `plan`: a request without a decision is decided before a planner could be
// started for it. Its role is `requestAcceptor` and its agent `sdlc-request-acceptor` (WI-0268), with the cap
// `caps.requestAcceptor`, so the start list holds an entry for it within that cap.
// `score` (WI-0294) stands directly after `plan`: with the orchestrator setting `scoring` on, an unscored request that
// would be `plan` is `score`, and sdlc-work-item-scorer runs under the planner caps before the planner. The two
// stages never compete for a work item, so their relative order matters only for the cap they share.
export const START_ORDER = ['plan-integrate', 'integrate', 'rebase', 'review', 'strategy-review', 'scope-request-review', 'amendment-review', 'rework', 'resume', 'implement', 'plan-revise', 'accept', 'plan', 'score'];
// Stages outside the start order that an open blocking question also holds (WI-0252).
const HELD_STAGES = ['needs-user', 'in-progress', 'blocked'];
const INTEGRATOR_STAGES = ['plan-integrate', 'integrate'];
/** The stages a start entry can have, which `pause` and `resume` of the state script accept besides `all` (WI-0231). */
export const PAUSABLE_STAGES: readonly string[] = [...START_ORDER, 'steward', 'stability-improver'];
// The work-item priorities of src/core/work-item-request.ts (REQUEST_PRIORITIES), highest first.
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'];
const DEFAULT_PRIORITY = 'medium';
// `score` (WI-0294) takes a planner slot: the scorer shares the planner caps, urgent caps and claims.
const ROLE_OF_STAGE: Record<string, string> = {
  plan: 'planner', score: 'planner', 'plan-revise': 'planner', 'strategy-review': 'strategyReviewer',
  implement: 'implementer', rework: 'implementer', resume: 'implementer',
  review: 'reviewer', 'scope-request-review': 'scopeRequestReviewer', accept: 'requestAcceptor', 'amendment-review': 'reviewer', integrate: 'integrator', 'plan-integrate': 'integrator', rebase: 'rebaser',
  steward: 'steward', 'stability-improver': 'stabilityImprover',
};
const AGENT_OF_ROLE: Record<string, string> = {
  planner: 'sdlc-planner', strategyReviewer: 'sdlc-strategy-reviewer', implementer: 'sdlc-implementer',
  reviewer: 'sdlc-reviewer', scopeRequestReviewer: 'sdlc-scope-request-reviewer', requestAcceptor: 'sdlc-request-acceptor', integrator: 'sdlc-integrator', rebaser: 'sdlc-rebaser',
  steward: 'sdlc-steward', stabilityImprover: 'sdlc-stability-improver',
};
// The agents a stage starts instead of the agent of its role (WI-0294): the scorer runs in a planner slot.
const AGENT_OF_STAGE: Record<string, string> = { score: 'sdlc-work-item-scorer' };


function planningBranch(workItemId: Json) {
  return `${workItemId}-planning`;
}


function lines(output: Json) {
  return output === undefined ? [] : output.split('\n').filter(Boolean);
}

// Object names `git cat-file --batch` reads exactly as `git show`, `git ls-tree` and `git rev-parse` resolve
// them: one line each, and not an option. Any other name is read with the single command.
const BATCHABLE_NAME = /^[^\-\n\r\0][^\n\r\0]*$/u;
const OBJECT_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) ([0-9]+)$/u;

/**
 * Committed objects of one repository for the length of one exported call. `prefetch` reads many
 * `<rev>:<path>` and `<ref>^{commit}` names with one `git cat-file --batch` process; `show`, `listNames`,
 * `refExists` and `exists` answer from what was read and give exactly what the single git command they
 * replace gives (`git show`, `git ls-tree --name-only`, `git rev-parse --verify --quiet`, `git cat-file -e`),
 * running that command whenever the batch could not answer. `run` runs any other git command once per
 * argument list.
 */
class CommittedObjects {
  readonly root: string;
  readonly objects: Map<string, Json>;
  readonly outputs: Map<string, string | undefined>;

  constructor(root: string) {
    this.root = root;
    this.objects = new Map();
    this.outputs = new Map();
  }

  prefetch(names: Json) {
    const wanted: string[] = [...new Set<string>(names)].filter((name: Json) => typeof name === 'string' && BATCHABLE_NAME.test(name) && !this.objects.has(name));
    if (wanted.length === 0) return;
    let output;
    try {
      output = execFileSync('git', ['-C', this.root, 'cat-file', '--batch'], {
        input: `${wanted.join('\n')}\n`, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 * 1024,
      });
    } catch {
      return;
    }
    let offset = 0;
    for (const name of wanted) {
      const end = output.indexOf(0x0a, offset);
      if (end < 0) return;
      const header = output.toString('utf8', offset, end);
      offset = end + 1;
      const object = OBJECT_HEADER.exec(header);
      if (object) {
        const size = Number(object[3]);
        this.objects.set(name, { type: object[2], idBytes: object[1].length / 2, data: output.subarray(offset, offset + size) });
        offset += size + 1;
      } else if (header === `${name} missing`) {
        this.objects.set(name, null);
      } else if (!header.startsWith(`${name} `)) {
        return;
      }
    }
  }

  /** The object `name` names, null when it does not exist, undefined when the batch could not tell. */
  object(name: Json) {
    this.prefetch([name]);
    return this.objects.get(name);
  }

  run(args: Json) {
    const key = JSON.stringify(args);
    if (!this.outputs.has(key)) this.outputs.set(key, git(this.root, args));
    return this.outputs.get(key);
  }

  show(ref: Json, path: Json) {
    const object = this.object(`${ref}:${path}`);
    if (object === null) return undefined;
    if (object?.type === 'blob') return object.data.toString('utf8');
    return this.run(['show', `${ref}:${path}`]);
  }

  listNames(ref: Json, directory: Json) {
    const object = this.object(`${ref}:${directory}`);
    if (object === null) return [];
    const names = object?.type === 'tree' ? treeNames(object.data, object.idBytes) : undefined;
    return names ?? lines(this.run(['ls-tree', '--name-only', `${ref}:${directory}`]));
  }

  refExists(ref: Json) {
    const object = this.object(`${ref}^{commit}`);
    if (object === null) return false;
    if (object?.type === 'commit') return true;
    return this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== undefined;
  }

  exists(name: Json) {
    const object = this.object(name);
    if (object !== undefined) return object !== null;
    return this.run(['cat-file', '-e', name]) !== undefined;
  }
}

/**
 * Entry names of a raw tree object, in tree order, as `git ls-tree --name-only` prints them; undefined when a
 * name holds a byte ls-tree may quote (control characters, `"`, `\\`, non-ASCII), so the caller runs ls-tree.
 */
function treeNames(data: Json, idBytes: Json) {
  const names = [];
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const nul = data.indexOf(0x00, space + 1);
    if (space < 0 || nul < 0 || nul + 1 + idBytes > data.length) return undefined;
    for (let index = space + 1; index < nul; index += 1) {
      const byte = data[index];
      if (byte < 0x20 || byte >= 0x7f || byte === 0x22 || byte === 0x5c) return undefined;
    }
    names.push(data.toString('latin1', space + 1, nul));
    offset = nul + 1 + idBytes;
  }
  return names;
}

/** Prefetching only saves processes; a record it cannot interpret is read by the normal path. */
function prefetchSafely(objects: Json, names: Json) {
  try {
    objects.prefetch(names());
  } catch {
    // ignored: the reads below run the single commands
  }
}

const TASK_FILE = /\.(?:ya?ml|json)$/u;

/** The object names of the task files of `workItemId` at `ref`, as `tasksAt` reads them. */
function taskFileNames(objects: Json, ref: Json, workItemId: Json) {
  const directory = `${WORK_ITEMS}/${workItemId}/steps`;
  return objects.listNames(ref, directory).filter((name: Json) => TASK_FILE.test(name)).map((name: Json) => `${ref}:${directory}/${name}`);
}

/** Reads the task lists of `[ref, workItemId]` pairs, then every task file in them, with two batches. */
function prefetchTasks(objects: Json, pairs: Json) {
  prefetchSafely(objects, () => pairs.map(([ref, workItemId]: Json) => `${ref}:${WORK_ITEMS}/${workItemId}/steps`));
  prefetchSafely(objects, () => pairs.flatMap(([ref, workItemId]: Json) => taskFileNames(objects, ref, workItemId)));
}

/**
 * Reads what `classifyRepository` reads from committed objects for `workItemIds` with three batches: the
 * records on the primary branch, then the dependencies, context and planning branches they name, then the
 * task files of those branches and the newest strategy-review findings.
 */
function prefetchRecords(objects: Json, options: Json, fallbackPrimary: Json, workItemIds: Json) {
  prefetchSafely(objects, () => workItemIds.flatMap((id: Json) => [`${fallbackPrimary}:${WORK_ITEMS}/${id}/work-item.json`, `${fallbackPrimary}:${WORK_ITEMS}/${id}`]));
  const branches: Json[] = [];
  const planning: Json[] = [];
  prefetchSafely(objects, () => workItemIds.flatMap((id: Json) => {
    const base = `${WORK_ITEMS}/${id}`;
    const record = readJson(objects, fallbackPrimary, `${base}/work-item.json`);
    if (record === undefined) {
      const ref = `refs/heads/${planningBranch(id)}`;
      planning.push([ref, `${base}/${STRATEGY_REVIEWS}`]);
      return [`${ref}^{commit}`, `${ref}:${base}/${STRATEGY_REVIEWS}`, `${ref}:${base}/${SCORE_RECORD}`, `${fallbackPrimary}:${base}/${SCORE_RECORD}`];
    }
    if (record === null || record.status === 'complete') return [];
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    // Only bare IDs name a path here; a global reference to this repository is read once it is classified.
    const dependencies = (Array.isArray(record.dependsOn) ? record.dependsOn : [])
      .filter((dependency: Json) => typeof dependency === 'string' && WORK_ITEM_ID.test(dependency))
      .map((dependency: Json) => `${primary}:${WORK_ITEMS}/${dependency}/work-item.json`);
    const name = record.context?.branch?.name;
    if (typeof name !== 'string') return [...dependencies, `${primary}:${base}/${SCORE_RECORD}`];
    const ref = `refs/heads/${name}`;
    branches.push([ref, id]);
    return [...dependencies, `${primary}:${base}/${SCORE_RECORD}`, `${ref}^{commit}`, `${ref}:${base}/work-item.json`, `${ref}:${base}/steps`];
  }));
  prefetchSafely(objects, () => [
    ...branches.flatMap(([ref, id]: Json) => taskFileNames(objects, ref, id)),
    ...planning.flatMap(([ref, directory]: Json) => {
      const round = Math.max(0, ...objects.listNames(ref, directory).map((name: Json) => Number(/^round-([0-9]+)\.json$/u.exec(name)?.[1] ?? 0)));
      return round > 0 ? [`${ref}:${directory}/round-${round}.json`] : [];
    }),
  ]);
}

function refExists(objects: Json, ref: Json) {
  return objects.refExists(ref);
}

function show(objects: Json, ref: Json, path: Json) {
  return objects.show(ref, path);
}

function listNames(objects: Json, ref: Json, directory: Json) {
  return objects.listNames(ref, directory);
}

function readJson(objects: Json, ref: Json, path: Json) {
  const text = show(objects, ref, path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * One `dependsOn` entry as the current repository evaluates it: `current` names one of its work items, `foreign` one of
 * another repository, under the id that every spelling of that repository is compared under, and every other value is
 * `invalid`.
 */
function classifyDependency(entry: Json, context: Json) {
  const stored = parseStoredDependency(entry);
  if (stored === null) return { kind: 'invalid' };
  const { repositoryId, identity } = stored.repositoryId === null
    ? { repositoryId: context.currentRepositoryId, identity: context.currentRepositoryId }
    : context.repositories.compared(stored.repositoryId);
  return { kind: identity === context.currentRepositoryId ? 'current' : 'foreign', repositoryId, workItemId: stored.workItemId };
}

/**
 * The registered repositories, read at call time. When $HOME/.sdlc/registry.json exists it is the only source: its
 * roots in registry order, each as its own entry (a file that is not a valid registry registers nothing). While it
 * does not exist, the `repositories` registry of the sdlc configuration, read from the files the CLI's configuration
 * resolution reads, later files taking precedence: the package's .config/config.json, $HOME/.sdlc/config.json, and
 * config.json in the directory SDLC_CONFIG names. A file that is missing or not valid JSON adds nothing, and so does
 * an entry whose path is not an absolute path string. Entries keep the order the merged configuration gives them.
 */
function sdlcRepositories() {
  const document = readJsonFile(join(homedir(), '.sdlc', 'registry.json'));
  if (document !== undefined) {
    const entries: Json[] = [];
    const repositories = document?.repositories;
    if (typeof repositories === 'object' && repositories !== null && !Array.isArray(repositories)) {
      for (const entry of Object.values(repositories) as Json[]) {
        const roots = (entry as Json)?.roots;
        if (!Array.isArray(roots)) continue;
        for (const root of roots) if (typeof root === 'string' && root.startsWith('/')) entries.push([root, root]);
      }
    }
    return entries;
  }
  const files = [join(lib().SDLC_ROOT, '.config', 'config.json'), join(homedir(), '.sdlc', 'config.json')];
  if (process.env.SDLC_CONFIG) files.push(join(process.env.SDLC_CONFIG, 'config.json'));
  const registry: Record<string, string> = {};
  for (const file of files) {
    const repositories = readJsonFile(file)?.repositories;
    if (typeof repositories !== 'object' || repositories === null || Array.isArray(repositories)) continue;
    for (const [name, path] of Object.entries(repositories)) {
      if (typeof path === 'string' && path.startsWith('/')) registry[name] = path;
    }
  }
  return Object.entries(registry);
}

/** The repositories as this classification of `root` sees them: the own one and the registered checkouts. */
function dependencyRepositories(root: Json): DependencyRepositories {
  return new DependencyRepositories(root, Object.fromEntries(sdlcRepositories() as [string, string][]));
}

/**
 * Reads the work items `wanted` names (repository ID to work-item IDs) from the registered checkouts of other
 * repositories, located as the CLI's ForeignWorkItemReader locates them (`DependencyRepositories`); the primary branch
 * is master when it exists, otherwise main. Each repository costs the git processes that locate it and one `git
 * cat-file --batch` for the branch choice and every record, whatever the number of work items; nothing is fetched.
 * Returns the cause each work item blocks with, by the JSON key of [repository ID, work-item ID]; undefined when it is
 * complete.
 */
function foreignCauses(wanted: Json, repositories: DependencyRepositories) {
  const causes = new Map();
  for (const [repositoryId, workItemIds] of wanted) {
    const key = (workItemId: Json) => JSON.stringify([repositoryId, workItemId]);
    const location = repositories.locate(repositoryId);
    if (location.kind !== 'found') {
      for (const workItemId of workItemIds) causes.set(key(workItemId), 'repository unavailable');
      continue;
    }
    const objects = new CommittedObjects(location.checkout.root);
    const files = (ref: Json) => [...workItemIds].flatMap((workItemId: Json) => [`${ref}:${WORK_ITEMS}/${workItemId}/work-item.json`, `${ref}:${WORK_ITEMS}/${workItemId}/work-item-request.md`]);
    prefetchSafely(objects, () => ['refs/heads/master^{commit}', 'refs/heads/main^{commit}', ...files('refs/heads/master'), ...files('refs/heads/main')]);
    const branch = ['master', 'main'].find((name: Json) => refExists(objects, `refs/heads/${name}`));
    for (const workItemId of workItemIds) {
      if (branch === undefined) {
        causes.set(key(workItemId), 'repository unavailable');
        continue;
      }
      const ref = `refs/heads/${branch}`;
      const record = readJson(objects, ref, `${WORK_ITEMS}/${workItemId}/work-item.json`);
      if (record === undefined) {
        causes.set(key(workItemId), objects.exists(`${ref}:${WORK_ITEMS}/${workItemId}/work-item-request.md`) ? 'incomplete' : 'missing');
      } else if (record === null) {
        causes.set(key(workItemId), 'missing');
      } else if (record.status !== 'complete') {
        causes.set(key(workItemId), 'incomplete');
      }
    }
  }
  return causes;
}

/** The dependsOn entries of a record whose dependencies are evaluated: planned or active, with an array. */
function evaluatedEntries(record: Json) {
  return (record?.status === 'planned' || record?.status === 'active') && Array.isArray(record.dependsOn) ? record.dependsOn : [];
}

/**
 * What the dependsOn entries of the classified records need beyond the primary branch, or undefined when every entry
 * is a bare ID: then the registry is not read and no repository ID is computed.
 */
function dependencyContext(records: Json, repositories: DependencyRepositories) {
  const entries = records.flatMap(evaluatedEntries);
  if (entries.every((entry: Json) => typeof entry === 'string' && WORK_ITEM_ID.test(entry))) return undefined;
  const context = { repositories, currentRepositoryId: repositories.currentId };
  const wanted = new Map();
  for (const entry of entries) {
    const dependency = classifyDependency(entry, context);
    if (dependency.kind !== 'foreign') continue;
    if (!wanted.has(dependency.repositoryId)) wanted.set(dependency.repositoryId, new Set());
    wanted.get(dependency.repositoryId).add(dependency.workItemId);
  }
  return { ...context, foreign: foreignCauses(wanted, repositories) };
}

/**
 * The dependsOn entries of `record` that are not complete, as declared, each with the reason text it adds. A bare ID
 * is read from `primary` as before and adds only itself; every other entry is classified first, never used as a path,
 * and adds `<entry> (<cause>)`: a global reference to the current repository is read from `primary` as its bare ID,
 * one to another repository from the dependency context, and anything else is invalid.
 */
function incompleteDependencies(objects: Json, primary: Json, record: Json, context: Json) {
  const incomplete = [];
  for (const entry of evaluatedEntries(record)) {
    if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) {
      if (readJson(objects, primary, `${WORK_ITEMS}/${entry}/work-item.json`)?.status !== 'complete') incomplete.push({ entry, text: entry });
      continue;
    }
    const declared = typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry);
    const dependency = context === undefined ? { kind: 'invalid' } : classifyDependency(entry, context);
    let cause;
    if (dependency.kind === 'invalid') {
      cause = 'invalid';
    } else if (dependency.kind === 'foreign') {
      const key = JSON.stringify([dependency.repositoryId, dependency.workItemId]);
      cause = context.foreign.has(key) ? context.foreign.get(key) : undefined;
    } else {
      const directory = `${WORK_ITEMS}/${dependency.workItemId}`;
      const dependencyRecord = readJson(objects, primary, `${directory}/work-item.json`);
      if (dependencyRecord === undefined) cause = listNames(objects, primary, directory).includes('work-item-request.md') ? 'incomplete' : 'missing';
      else if (dependencyRecord === null) cause = 'missing';
      else if (dependencyRecord.status !== 'complete') cause = 'incomplete';
    }
    if (cause !== undefined) incomplete.push({ entry: declared, text: context === undefined ? `${declared} (${cause})` : context.repositories.causeText(entry, cause) });
  }
  return incomplete;
}

/** The rank of a priority, 0 for `urgent` through 4 for `nit`; anything else ranks as `medium`. */
function priorityRank(priority: Json) {
  return PRIORITIES.indexOf(PRIORITIES.includes(priority) ? priority : DEFAULT_PRIORITY);
}

/** The weight a waiting work item adds to the unblocks weight of the work items it waits on: urgent 4 through nit 0. */
function priorityWeight(rank: Json) {
  return PRIORITIES.length - 1 - rank;
}

function compareIds(left: Json, right: Json) {
  return left.localeCompare(right, 'en', { numeric: true });
}

/** Adds `targets` to the work items `waiter` waits on, keeping the first occurrence of each. */
function addWaits(waits: Json, waiter: Json, targets: Json) {
  if (!waits.has(waiter)) waits.set(waiter, []);
  const list = waits.get(waiter);
  for (const target of targets) if (!list.includes(target)) list.push(target);
}

/**
 * The waiting set of every open work item (WI-0233): for each work item listed in `items`, `unblocks`, the open work
 * items that transitively wait on it through `waits` (waiter to the work items it waits on), each once, never the item
 * itself, in numeric id order; its own `priority`; its `effectivePriority`, the highest priority among it and
 * `unblocks`, with `priorityFrom`, the lowest id of the waiters that have that priority, only when it ranks above its
 * own; and `unblocksWeight`, the sum of the own priority weights of `unblocks`. A wait on a work item without an entry
 * (complete or unknown) counts for nothing, and a cycle ends the walk.
 */
function waitingSets(items: Json, waits: Json, ranks: Json) {
  const open = new Set(items.map((item: Json) => item.workItemId));
  const waiters = new Map();
  for (const [waiter, targets] of waits) {
    if (!open.has(waiter)) continue;
    for (const target of targets) {
      if (target === waiter || !open.has(target)) continue;
      if (!waiters.has(target)) waiters.set(target, new Set());
      waiters.get(target).add(waiter);
    }
  }
  const rankOf = (id: Json) => ranks.get(id) ?? priorityRank(undefined);
  const sets = new Map();
  for (const id of open) {
    const seen = new Set([id]);
    const queue = [id];
    while (queue.length > 0) {
      for (const waiter of waiters.get(queue.shift()) ?? []) {
        if (seen.has(waiter)) continue;
        seen.add(waiter);
        queue.push(waiter);
      }
    }
    seen.delete(id);
    const unblocks = [...seen].sort(compareIds);
    const own = rankOf(id);
    let effective = own;
    let from;
    for (const waiter of unblocks) {
      if (rankOf(waiter) < effective) {
        effective = rankOf(waiter);
        from = waiter;
      }
    }
    sets.set(id, {
      effectiveRank: effective,
      fields: {
        priority: PRIORITIES[own], effectivePriority: PRIORITIES[effective], ...(from !== undefined ? { priorityFrom: from } : {}),
        unblocks, unblocksCount: unblocks.length, unblocksWeight: unblocks.reduce((sum: Json, waiter: Json) => sum + priorityWeight(rankOf(waiter)), 0),
      },
    });
  }
  return sets;
}

/**
 * The work items a request-only work item's recorded planning wait names (`wait-planning` of
 * sdlc-orchestrator-state.mjs), in the order recorded, each a bare identifier or a global work-item reference
 * (WI-0384); a state without one, or a malformed one, names none.
 */
function recordedPlanningWait(state: Json): string[] {
  const on = state?.planningWait?.on;
  return Array.isArray(on) ? on.filter((entry: Json) => parseStoredDependency(entry) !== null) : [];
}

/**
 * The work items a request-only work item waits for: its front-matter `dependsOn` (WI-0156) in declaration order,
 * then its recorded planning wait (WI-0233) in the order recorded, each work item once under its first spelling.
 */
function requestWaitEntries(declared: readonly string[], recorded: readonly string[], repositories: DependencyRepositories): string[] {
  const entries = [...new Set([...declared, ...recorded])];
  if (entries.every((entry) => WORK_ITEM_ID.test(entry))) return entries;
  const keys = entries.map((entry) => repositories.key(parseStoredDependency(entry)!));
  return entries.filter((_entry, index) => keys.indexOf(keys[index]!) === index);
}

/**
 * `value`, an `--on` value of `wait-planning`, as it is recorded (WI-0384): a bare identifier or a global work-item
 * reference as given, one to the current repository as its bare identifier; null for every other value.
 */
export function planningWaitEntry(root: string, value: string): string | null {
  return parseStoredDependency(value) === null ? null : dependencyRepositories(root).normalize(value);
}

/** The recorded planning wait after a call: the recorded entries, then the added ones, each work item once. */
export function planningWaitUnion(root: string, recorded: readonly string[], added: readonly string[]): string[] {
  return requestWaitEntries(recorded.filter((entry) => parseStoredDependency(entry) !== null), added, dependencyRepositories(root));
}

/**
 * The place of a stage in the start order: the two integrator stages share the first place. Which of the two
 * starts is not decided here: the start list starts a `plan-integrate` candidate only when no `integrate`
 * candidate can start (WI-0251).
 */
function startPlace(stage: Json) {
  return INTEGRATOR_STAGES.includes(stage) ? 0 : START_ORDER.indexOf(stage);
}

const AUTHOR_LINE = /^author .* ([0-9]+) [+-][0-9]{4}$/mu;
const EPOCH_SECONDS = /^[0-9]+$/u;

/**
 * The author date, in seconds since the epoch, of the commit at the tip of `branch`, read from the committed
 * commit object; Infinity when it cannot be read, so such a work item starts after every dated one.
 */
function tipAuthorTime(objects: Json, branch: Json) {
  if (typeof branch !== 'string') return Infinity;
  const ref = `refs/heads/${branch}`;
  const object = objects.object(`${ref}^{commit}`);
  if (object === null) return Infinity;
  if (object?.type === 'commit') {
    const text = object.data.toString('utf8');
    const end = text.indexOf('\n\n');
    const match = AUTHOR_LINE.exec(end < 0 ? text : text.slice(0, end));
    if (match) return Number(match[1]);
  }
  const time = objects.run(['log', '-1', '--format=%at', ref])?.trim();
  return time !== undefined && EPOCH_SECONDS.test(time) ? Number(time) : Infinity;
}

function compareNumbers(left: Json, right: Json) {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * The order of the start list's candidates (see "Start order" above): effective priority, unblocks weight, unblocks
 * count, stage place, the waiting time of two integrator candidates, stage order, work-item id. `effectiveRank(item)` is
 * the rank of the item's effective priority and `waited(item)` its waiting time. The merge train (WI-0274) ranks the
 * `integrate` items with this same comparison (`rankIntegrationCandidates`).
 */
function compareStartCandidates(effectiveRank: (item: Json) => number, waited: (item: Json) => number) {
  const integrators = (left: Json, right: Json) => INTEGRATOR_STAGES.includes(left.stage) && INTEGRATOR_STAGES.includes(right.stage);
  return (left: Json, right: Json) => effectiveRank(left) - effectiveRank(right)
    || right.unblocksWeight - left.unblocksWeight
    || right.unblocksCount - left.unblocksCount
    || startPlace(left.stage) - startPlace(right.stage)
    || (integrators(left, right) ? compareNumbers(waited(left), waited(right)) : 0)
    || START_ORDER.indexOf(left.stage) - START_ORDER.indexOf(right.stage)
    || compareIds(left.workItemId, right.workItemId);
}

/**
 * `items` (the `integrate` items of a classification of `root`, with their `effectivePriority`, `unblocksWeight`,
 * `unblocksCount` and `branch`) in the order the start list ranks `integrate` candidates, as a new array. Reads only
 * the tip author date of each branch.
 */
export function rankIntegrationCandidates(root: Json, items: Json[]): Json[] {
  return withCommonDirectoryMemo(() => {
    const objects = new CommittedObjects(root);
    const times = new Map();
    const waited = (item: Json) => {
      if (!times.has(item.workItemId)) times.set(item.workItemId, tipAuthorTime(objects, item.branch));
      return times.get(item.workItemId);
    };
    return [...items].sort(compareStartCandidates((item: Json) => priorityRank(item.effectivePriority), waited));
  });
}

/**
 * The front-matter `priority` of a work-item-request.md (WI-0072): a first line `---`, a YAML mapping, and a
 * closing `---` line. A `# Title` document, an unclosed block, or invalid YAML has none.
 */
function requestPriority(text: Json) {
  if (typeof text !== 'string') return undefined;
  const lines = text.split(/\r?\n/u);
  if (lines[0] !== '---') return undefined;
  const end = lines.indexOf('---', 1);
  if (end < 0) return undefined;
  try {
    return YAML.parse(lines.slice(1, end).join('\n'))?.priority;
  } catch {
    return undefined;
  }
}

// The request document rule of src/core/work-item-request.ts (parseRequestDocument): the front-matter keys, the
// title pattern and the `acceptance` mapping. The script reads the rule here instead of importing the CLI build, as it
// duplicates PRIORITIES.
const REQUEST_KEYS = ['title', 'priority'];
const OPTIONAL_REQUEST_KEYS = ['authoredBy', 'fromRepository', 'dependsOn', 'status', 'acceptance'];
/** The keys an `acceptance` mapping must hold (WI-0265); `clauses` is its only optional key. */
const ACCEPTANCE_KEYS = ['decision', 'reason', 'guidelinesVersion', 'decidedBy', 'decidedAt'];
/** An ISO 8601 UTC timestamp, the `decidedAt` rule of the work-item-request/v1 schema. */
const ACCEPTANCE_TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/u;
/** The optional request-origin keys (WI-0150): each one present is a single-line string, as `title` is. */
const REQUEST_ORIGIN_KEYS = ['authoredBy', 'fromRepository'];
const REQUEST_TITLE = /^[^\r\n]*\S[^\r\n]*$/u;

/**
 * True when `value` is an `acceptance` mapping that follows the rule of parseRequestDocument (WI-0265): exactly
 * `decision` (`accepted` or `rejected`), `reason` (a string with a non-whitespace character), `guidelinesVersion` (an
 * integer of at least 1, or null), `decidedBy` (a non-empty single-line string), `decidedAt` (an ISO 8601 UTC
 * timestamp), and optionally `clauses` (a non-empty sequence of distinct non-empty single-line strings).
 */
function validAcceptance(value: Json) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!ACCEPTANCE_KEYS.every((key: Json) => keys.includes(key)) || !keys.every((key: Json) => key === 'clauses' || ACCEPTANCE_KEYS.includes(key))) return false;
  if (value.decision !== 'accepted' && value.decision !== 'rejected') return false;
  if (typeof value.reason !== 'string' || !/\S/u.test(value.reason)) return false;
  if (value.guidelinesVersion !== null && !(Number.isInteger(value.guidelinesVersion) && value.guidelinesVersion >= 1)) return false;
  if (typeof value.decidedBy !== 'string' || !REQUEST_TITLE.test(value.decidedBy)) return false;
  if (typeof value.decidedAt !== 'string' || !ACCEPTANCE_TIMESTAMP.test(value.decidedAt)) return false;
  if (!('clauses' in value)) return true;
  const clauses = value.clauses;
  return Array.isArray(clauses) && clauses.length > 0
    && clauses.every((clause: Json, index: Json) => typeof clause === 'string' && REQUEST_TITLE.test(clause) && clauses.indexOf(clause) === index);
}

/**
 * The front matter of a work-item-request.md as parseRequestDocument of src/core/work-item-request.ts reads it: a
 * front matter holding a valid `title` and `priority`, optionally `authoredBy` and `fromRepository` (WI-0150), each a
 * non-empty single-line string, a `dependsOn` that is a sequence of distinct bare work-item identifiers (WI-0156) and
 * global work-item references (WI-0384),
 * `status: withdrawn` (WI-0143), and an `acceptance` mapping that follows the rule (WI-0265), and no other key.
 * A `# Title` document and a document that breaks the rule have none (undefined).
 */
function requestFrontMatter(text: Json): Json {
  if (typeof text !== 'string') return undefined;
  const lines = text.split(/\r?\n/u);
  if (lines[0] !== '---') return undefined;
  const end = lines.indexOf('---', 1);
  if (end < 0) return undefined;
  let value;
  try {
    const document = YAML.parseDocument(lines.slice(1, end).join('\n'), { uniqueKeys: true });
    if (document.errors.length > 0) return undefined;
    value = document.toJS();
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (!REQUEST_KEYS.every((key: Json) => keys.includes(key)) || !keys.every((key: Json) => REQUEST_KEYS.includes(key) || OPTIONAL_REQUEST_KEYS.includes(key))) return undefined;
  if (typeof value.title !== 'string' || !REQUEST_TITLE.test(value.title) || !PRIORITIES.includes(value.priority)) return undefined;
  if (!REQUEST_ORIGIN_KEYS.every((key: Json) => !(key in value) || (typeof value[key] === 'string' && REQUEST_TITLE.test(value[key])))) return undefined;
  if ('status' in value && value.status !== 'withdrawn') return undefined;
  if ('acceptance' in value && !validAcceptance(value.acceptance)) return undefined;
  if ('dependsOn' in value) {
    const declared = value.dependsOn;
    if (!Array.isArray(declared)) return undefined;
    if (!declared.every((entry: Json, index: Json) => parseStoredDependency(entry) !== null && declared.indexOf(entry) === index)) return undefined;
  }
  return value;
}

/**
 * The work items a work-item-request.md declares in its front-matter `dependsOn` (WI-0156), in declaration order, as
 * requestFrontMatter reads it. A request without the key, a `# Title` document, and a document that breaks the rule
 * declare nothing.
 */
function requestDependencies(text: Json) {
  return requestFrontMatter(text)?.dependsOn ?? [];
}

/**
 * The decision (`accepted` or `rejected`) of the front-matter `acceptance` mapping of a work-item-request.md
 * (WI-0265), as requestFrontMatter reads it; undefined for a request without the mapping, a `# Title` document, and a
 * document that breaks the rule.
 */
function requestDecision(text: Json) {
  return requestFrontMatter(text)?.acceptance?.decision;
}

/**
 * The front-matter `status` of a work-item-request.md (WI-0143): `withdrawn` when the work item will not be
 * done. A `# Title` document, an unclosed block, invalid YAML, or a front matter without the key has none.
 */
function requestStatus(text: Json) {
  if (typeof text !== 'string') return undefined;
  const lines = text.split(/\r?\n/u);
  if (lines[0] !== '---') return undefined;
  const end = lines.indexOf('---', 1);
  if (end < 0) return undefined;
  try {
    return YAML.parse(lines.slice(1, end).join('\n'))?.status;
  } catch {
    return undefined;
  }
}

/** Every task envelope of one work item at `ref`, grouped by taskType, in file-name order. */
function tasksAt(objects: Json, ref: Json, workItemId: Json) {
  const directory = `${WORK_ITEMS}/${workItemId}/steps`;
  const tasks = new Map();
  prefetchTasks(objects, [[ref, workItemId]]);
  for (const name of listNames(objects, ref, directory).sort()) {
    if (!TASK_FILE.test(name)) continue;
    const text = show(objects, ref, `${directory}/${name}`);
    if (text === undefined) continue;
    let envelope;
    try {
      envelope = YAML.parse(text);
    } catch {
      continue;
    }
    const type = envelope?.taskType;
    if (typeof type !== 'string') continue;
    if (!tasks.has(type)) tasks.set(type, []);
    tasks.get(type).push({ path: `${directory}/${name}`, envelope });
  }
  return tasks;
}

/** Position of every commit on `branch` that is not on `primary`, oldest first. */
function commitOrder(objects: Json, primary: Json, branch: Json) {
  const order = new Map();
  lines(branchCommits(objects, primary, branch)).forEach((sha: Json, index: Json) => order.set(sha, index));
  return order;
}

/** `git rev-list --reverse <primary>..<branch>`: one line per commit, undefined when git fails. */
function branchCommits(objects: Json, primary: Json, branch: Json) {
  return objects.run(['rev-list', '--reverse', `${primary}..${branch}`]);
}

function commitsTouching(objects: Json, primary: Json, branch: Json, paths: Json) {
  if (paths.length === 0) return new Set();
  return new Set(lines(objects.run(['log', '--format=%H', `${primary}..${branch}`, '--', ...paths])));
}

/** A stable text of a parsed value, with object keys sorted, so two parses of equal records compare equal. */
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/** A task record's `task.intent` and the rest of the parsed record, each as a stable text; undefined when the record has no `task` mapping. */
function splitIntent(envelope: Json) {
  const task = envelope?.task;
  if (envelope === null || typeof envelope !== 'object' || task === null || typeof task !== 'object' || Array.isArray(task)) return undefined;
  const { intent, ...rest } = task;
  return { intent: canonical(intent), rest: canonical({ ...envelope, task: rest }) };
}

/**
 * Whether a commit changes a task record only in its `task.intent`: the parent has the record, both versions parse, the
 * parsed record without `task.intent` is equal and `task.intent` differs. A commit that adds or deletes the record, changes
 * anything else in it, or leaves it parsed-equal (a comment-only change) does not.
 */
function changesOnlyIntent(before: Json, after: Json) {
  if (before === undefined || after === undefined) return false;
  try {
    const previous = splitIntent(YAML.parse(before));
    const current = splitIntent(YAML.parse(after));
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
function reviewCommitsByRecord(objects: Json, primary: Json, branch: Json, reviews: Json) {
  const byRecord = new Map();
  for (const review of reviews) {
    const counted = new Set();
    for (const sha of commitsTouching(objects, primary, branch, [review.path])) {
      if (!changesOnlyIntent(show(objects, `${sha}^`, review.path), show(objects, sha, review.path))) counted.add(sha);
    }
    byRecord.set(review.path, counted);
  }
  return byRecord;
}

/** `changes-requested`, `changes_requested` and `Changes Requested` are the same decision. */
function normalizeDecision(decision: Json) {
  return typeof decision === 'string' ? decision.trim().toLowerCase().replace(/[\s-]+/gu, '_') : undefined;
}

/**
 * Review history of a context branch. A round is a run of review commits: a second commit in the same
 * round, or a re-review after merging the primary branch, does not start a new round. Only an
 * implementation commit in between does. A review commit is a commit that changes a review record in more than
 * its `task.intent` (`reviewCommitsByRecord`).
 */
function reviewHistory(order: Json, implementationCommits: Json, reviewCommits: Json) {
  let rounds = 0;
  let implementedSinceReview = true;
  let last;
  let lastReview;
  for (const sha of order.keys()) {
    if (reviewCommits.has(sha)) {
      // A commit that changes a review record beyond its intent is a review, also when it touches the implementation record.
      if (implementedSinceReview) rounds += 1;
      implementedSinceReview = false;
      last = 'review';
      lastReview = sha;
    } else if (implementationCommits.has(sha)) {
      implementedSinceReview = true;
      last = 'implementation';
    }
  }
  return { rounds, reviewedAfterImplementation: last === 'review', lastReview };
}

/**
 * Files a re-review must cover, and where they come from. Branches are brought up to date by rebasing,
 * which leaves no merge commit. A rebase that finished without stopping on a conflict is merged without a
 * re-review, also when the primary branch changed files the work item changes, so nothing is derived from
 * a rebase. A rebase that stopped on a conflict, however it was resolved, is recorded in the item state
 * (`rereview`, source `request`) with the rebased tip and the files both sides changed and every file whose
 * conflict was resolved; the request stands until a review commit exists on top of that tip. Merges of the
 * primary branch into the branch (the older practice) are still detected from the history (source `merge`).
 */
function reReviewFiles(objects: Json, primary: Json, branch: Json, lastReview: Json, request: Json, reviewCommits: Json) {
  if (request?.tip && Array.isArray(request.files) && request.files.length > 0) {
    const onBranch = objects.run(['merge-base', '--is-ancestor', request.tip, branch]) !== undefined;
    const reviewedSince = onBranch && lines(objects.run(['rev-list', `${request.tip}..${branch}`])).some((sha: Json) => reviewCommits.has(sha));
    if (!reviewedSince) return { files: [...request.files].sort(), source: 'request' };
  }
  return { files: lastReview ? mergedOverlap(objects, primary, branch, lastReview) : [], source: 'merge' };
}

/** Files this work item changed on its branch that a later merge of the primary branch also changed. */
function mergedOverlap(objects: Json, primary: Json, branch: Json, lastReview: Json) {
  const merges = lines(objects.run(['rev-list', '--merges', `${lastReview}..${branch}`]));
  if (merges.length === 0) return [];
  const own = new Set(lines(objects.run(['log', '--no-merges', '--format=', '--name-only', `${primary}..${branch}`])));
  const shared = new Set();
  for (const merge of merges) {
    for (const file of lines(objects.run(['diff', '--name-only', `${merge}^1`, merge]))) if (own.has(file)) shared.add(file);
  }
  return [...shared].sort();
}

/**
 * The review history of `workItemId` on its context branch `branch`: the round count, whether the last
 * implementation or review commit is a review, the last review commit, and the review record whose last review
 * commit is the latest with its normalized decision and that commit (`reviewCommit`). The classification and `merge-as-is` read the same facts from here.
 */
function reviewState(objects: Json, primary: Json, workItemId: Json, branch: Json) {
  const tasks = tasksAt(objects, branch, workItemId);
  const implementations = [...(tasks.get('implementation') ?? []), ...(tasks.get('rework') ?? [])];
  const reviews = tasks.get('review') ?? [];
  const order = commitOrder(objects, primary, branch);
  const implementationCommits = commitsTouching(objects, primary, branch, implementations.map((task: Json) => task.path));
  const reviewRecordCommits = reviewCommitsByRecord(objects, primary, branch, reviews);
  const reviewCommits = new Set([...reviewRecordCommits.values()].flatMap((counted: Json) => [...counted]));
  const { rounds, reviewedAfterImplementation, lastReview } = reviewHistory(order, implementationCommits, reviewCommits);

  // The decision of the review record whose last review commit is the latest.
  let review;
  let reviewPosition = -1;
  let reviewCommit;
  for (const task of reviews) {
    const counted = [...(reviewRecordCommits.get(task.path) ?? [])].sort((left: Json, right: Json) => (order.get(left) ?? -1) - (order.get(right) ?? -1));
    const position = counted.length === 0 ? -1 : order.get(counted.at(-1)) ?? -1;
    if (position >= reviewPosition) {
      reviewPosition = position;
      review = task;
      reviewCommit = counted.at(-1);
    }
  }
  const decision = normalizeDecision(review?.envelope?.task?.result?.decision);
  return { implementations, reviewCommits, rounds, reviewedAfterImplementation, lastReview, review, reviewCommit, decision };
}

const BLOCKING_SEVERITIES = ['blocker', 'required'];

/**
 * The findings of a review record that are still `open`, and of those the `blocker` and `required` ones a
 * user decision must name. Finding ids keep the record's order.
 */
function openFindings(review: Json) {
  const findings = review?.envelope?.task?.result?.findings;
  const open = (Array.isArray(findings) ? findings : [])
    .filter((finding: Json) => typeof finding?.id === 'string' && String(finding.status ?? '').trim().toLowerCase() === 'open');
  return {
    open: open.map((finding: Json) => finding.id),
    blocking: open.filter((finding: Json) => BLOCKING_SEVERITIES.includes(String(finding.severity ?? '').trim().toLowerCase())).map((finding: Json) => finding.id),
  };
}

/** The id of the blob `path` holds at `branch`: the committed content a user decision is tied to. */
function recordBlob(objects: Json, branch: Json, path: Json) {
  return objects.run(['rev-parse', '--verify', '--quiet', `${branch}:${path}`])?.trim() || undefined;
}

/**
 * The user's recorded merge-as-is decision (`merge-as-is` of sdlc-orchestrator-state.mjs) when it covers
 * the latest review record: it names this work item and that record's path, and the content it was
 * recorded for is the record's committed content now. A rebase that keeps the content keeps the decision;
 * any change of the record, such as a later review, ends it.
 */
function coveringDecision(objects: Json, workItemId: Json, branch: Json, review: Json, state: Json) {
  const decision = state.mergeAsIs;
  if (typeof decision !== 'object' || decision === null || !review) return undefined;
  if (decision.workItemId !== workItemId || decision.review !== review.path) return undefined;
  const blob = recordBlob(objects, branch, review.path);
  return blob !== undefined && decision.reviewBlob === blob ? decision : undefined;
}

/** A shell word as the state script receives it: quoted only when it holds anything but plain path characters. */
function shellWord(value: Json) {
  return /^[A-Za-z0-9_./:@%+=-]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;
}

/**
 * The reason of a work item whose last allowed review round still requests changes. When the latest
 * record has open `blocker` or `required` findings, it names the `merge-as-is` command, filled in, that
 * records the user's decision to merge the work item as it is; the user's reason is the one value left.
 */
function roundLimitReason(workItemId: Json, rounds: Json, review: Json) {
  const reason = `review round ${rounds} still requests changes`;
  const { blocking } = openFindings(review);
  if (!review || blocking.length === 0) return reason;
  const options = [`--work-item ${workItemId}`, `--review ${shellWord(review.path)}`, ...blocking.map((id: Json) => `--finding ${shellWord(id)}`)];
  return `${reason}; if the user decides to merge it as it is, carry out that answer with node SCRIPTS/sdlc-orchestrator-state.mjs merge-as-is ${options.join(' ')} --reason "<the user's reason>"`;
}

function classifyBranch(objects: Json, primary: Json, workItemId: Json, record: Json, branch: Json, state: Json, config: Json) {
  const workItem = readJson(objects, branch, `${WORK_ITEMS}/${workItemId}/work-item.json`) ?? record;
  const { implementations, reviewCommits, rounds, reviewedAfterImplementation, lastReview, review, decision } = reviewState(objects, primary, workItemId, branch);

  if (state.handoff) {
    return { stage: 'rework', round: Math.max(rounds, 1), record: state.handoff.briefPath, reason: `handed to an implementer: ${state.handoff.reason ?? 'no reason recorded'}` };
  }
  if (reviewedAfterImplementation && decision === 'changes_requested') {
    if (rounds >= config.reviewRounds) {
      const userDecision = coveringDecision(objects, workItemId, branch, review, state);
      if (!userDecision) return { stage: 'needs-user', round: rounds, reason: roundLimitReason(workItemId, rounds, review) };
      // The user's decision stands in for an accepting review; the re-review after a rebase still applies.
      const { files: shared, source } = reReviewFiles(objects, primary, branch, lastReview, state.reReview, reviewCommits);
      if (shared.length > 0) {
        const reason = source === 'request'
          ? 'its rebase onto the primary branch stopped on a conflict after its last review'
          : 'the primary branch changed files this work item also changed after its last review';
        return { stage: 'review', round: rounds, reReview: true, sharedFiles: shared, reason };
      }
      return { stage: 'integrate', userDecision, reason: `the user decided to merge it as it is although review round ${rounds} requests changes` };
    }
    return { stage: 'rework', round: rounds + 1, record: review.path, reason: `review round ${rounds} requested changes` };
  }
  if (workItem?.status === 'complete') {
    const { files: shared, source } = reReviewFiles(objects, primary, branch, lastReview, state.reReview, reviewCommits);
    if (shared.length > 0) {
      const reason = source === 'request'
        ? 'its rebase onto the primary branch stopped on a conflict after its last review'
        : 'the primary branch changed files this work item also changed after its last review';
      return { stage: 'review', round: rounds, reReview: true, sharedFiles: shared, reason };
    }
    return { stage: 'integrate', reason: 'work item is complete on its context branch' };
  }
  const statuses = implementations.map((task: Json) => task.envelope?.task?.status);
  const implemented = statuses.length > 0 && statuses.every((status: Json) => status === 'implemented');
  if (implemented && !reviewedAfterImplementation) {
    return { stage: 'review', round: rounds + 1, reason: 'implementation is implemented and not yet reviewed' };
  }
  return { stage: 'in-progress', reason: `implementation task is ${statuses.length === 0 ? 'missing' : statuses.join(', ')}` };
}

/** A written work item (request only on the primary branch): where is its planning? */
/**
 * Whether the `<ID>-planning` branch has a commit beyond the primary branch that changes a path under the work item's
 * directory: planning has begun, so a request without a decision counts as accepted (WI-0267).
 */
function planningHasBegun(objects: Json, primary: Json, workItemId: Json) {
  const ref = `refs/heads/${planningBranch(workItemId)}`;
  if (!refExists(objects, ref)) return false;
  return Boolean(objects.run(['log', '-1', '--format=%H', `${primary}..${ref}`, '--', `${WORK_ITEMS}/${workItemId}/`])?.trim());
}

/**
 * Whether the committed `.docs/repository-guidelines.md` of the primary branch is `valid`, `missing` or `invalid`
 * (WI-0267), by the rule of `sdlc guidelines validate` (repository-guidelines.ts) on the same committed file.
 */
function guidelinesState(objects: Json, primary: Json): 'valid' | 'missing' | 'invalid' {
  const source = show(objects, primary, GUIDELINES_PATH);
  if (source === undefined) return 'missing';
  return parseRepositoryGuidelines(source).findings.length === 0 ? 'valid' : 'invalid';
}

let scoreValidator: ValidateFunction | null | undefined;

/**
 * Whether `value` validates against work-item-score/v1, which is read from the schemas of the sdlc checkout this build
 * belongs to. The classification is synchronous, so the schema is compiled with Ajv in this process, once; a schema that
 * cannot be read or compiled validates nothing. Formats are not checked, so `scoredAt` is only a string here.
 */
function validScoreRecord(value: Json): boolean {
  if (scoreValidator === undefined) {
    try {
      const schema = JSON.parse(readFileSync(join(lib().SDLC_ROOT, SCORE_SCHEMA_PATH), 'utf8'));
      scoreValidator = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
    } catch {
      scoreValidator = null;
    }
  }
  return scoreValidator !== null && scoreValidator(value) === true;
}

/**
 * Whether the score record of `workItemId` at `ref` validates and rates both `complexity` and `levelOfEffort` `routine`
 * (WI-0294). A missing record, a file that is not JSON and a record that does not validate rate nothing, and no other
 * key of the record is read.
 */
function lowScore(objects: Json, ref: Json, workItemId: Json): boolean {
  const record = readJson(objects, ref, `${WORK_ITEMS}/${workItemId}/${SCORE_RECORD}`);
  return typeof record === 'object' && record !== null && validScoreRecord(record)
    && record.scores.complexity.level === 'routine' && record.scores.levelOfEffort.level === 'routine';
}

function classifyPlanning(objects: Json, primary: Json, workItemId: Json, state: Json, config: Json) {
  const branch = planningBranch(workItemId);
  const ref = `refs/heads/${branch}`;
  const planning = state.planning ?? {};
  const upgradeModel = config.planner.upgradeModel !== config.planner.model ? config.planner.upgradeModel : undefined;
  const upgraded = (extra: Json) => (upgradeModel && (planning.upgraded === true || extra) ? { model: upgradeModel, upgraded: true } : {});
  const tier = planning.tier ? { tier: planning.tier } : {};

  if (planning.status === 'upgrade-requested') {
    return { stage: 'plan', branch, ...upgraded(true), reason: `planner requested an upgrade: ${planning.reason ?? 'no reason recorded'}` };
  }
  const exists = refExists(objects, ref);
  const ahead = exists && objects.run(['rev-list', '--count', `${primary}..${ref}`])?.trim() !== '0';
  const base = `${WORK_ITEMS}/${workItemId}`;
  // With the setting `scoring` on, a request that would be planned for lack of planning records is scored first
  // (WI-0294), unless its planning branch, or the primary branch when the branch does not exist, holds a score record.
  const needsScore = config.scoring === 'on' && show(objects, exists ? ref : primary, `${base}/${SCORE_RECORD}`) === undefined;
  const score = () => ({ stage: 'score', ...(exists ? { branch } : {}), reason: 'work item is written (request only) and has no score record' });
  if (!ahead) return needsScore ? score() : { stage: 'plan', ...(exists ? { branch } : {}), ...upgraded(false), reason: 'work item is written (request only)' };

  // Strategy-review findings are committed on the planning branch by the strategy reviewer, one file per
  // round. A round is current when it names the newest commit that changed the planning records. The score record
  // is the scorer's, not a planning record: a branch whose only commits add it is still waiting for its planner.
  const reviewDirectory = `${base}/${STRATEGY_REVIEWS}`;
  const rounds = listNames(objects, ref, reviewDirectory)
    .map((name: Json) => /^round-([0-9]+)\.json$/u.exec(name)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((left: Json, right: Json) => left - right);
  const round = rounds.at(-1) ?? 0;
  if (planning.status === 'revise-requested') {
    if (round >= config.strategyRounds) return { stage: 'needs-user', branch, round, reason: `planning was sent back after round ${round}: ${planning.reason ?? 'no reason recorded'}` };
    return { stage: 'plan-revise', branch, round: round + 1, ...upgraded(false), ...tier, reason: `planning was sent back: ${planning.reason ?? 'no reason recorded'}` };
  }
  const contentTip = objects.run(['log', '-1', '--format=%H', `${primary}..${ref}`, '--', base, `:(exclude)${reviewDirectory}`, `:(exclude)${base}/${SCORE_RECORD}`])?.trim();
  if (!contentTip) return needsScore ? score() : { stage: 'plan', branch, ...upgraded(false), reason: 'planning branch exists without committed planning records; resume it' };
  const findingsPath = `${reviewDirectory}/round-${round}.json`;
  const findings = round > 0 ? readJson(objects, ref, findingsPath) : undefined;
  if (!findings || findings.commit !== contentTip) {
    if (round >= config.strategyRounds) return { stage: 'needs-user', branch, round, reason: `planning changed after strategy round ${round}, the last round allowed` };
    return { stage: 'strategy-review', branch, round: round + 1, commit: contentTip, ...tier, reason: `strategy round ${round + 1} awaits review` };
  }
  if (findings.verdict === 'accept') return { stage: 'plan-integrate', branch, round, commit: contentTip, reason: `strategy accepted in round ${round}` };
  // The planner may decline a round's required findings as out of proportion to the request; the
  // unchanged plan then goes to the integrator with the planner's reason.
  if (planning.status === 'findings-declined') {
    if (planning.round === round) {
      return { stage: 'plan-integrate', branch, round, commit: contentTip, declined: planning.reason ?? 'no reason recorded', reason: `planner declined the required findings of strategy round ${round}` };
    }
    // A decline naming another round is a mistake; relaunching the planner would repeat it.
    return { stage: 'needs-user', branch, round, reason: `planner declined round ${planning.round}, but the current strategy round is ${round}` };
  }
  if (round >= config.strategyRounds) return { stage: 'needs-user', branch, round, reason: `strategy review round ${round} still returns revise` };
  return {
    stage: 'plan-revise', branch, round: round + 1, record: findingsPath, ...tier,
    ...upgraded(round >= config.planner.upgradeAfterFailedRounds), reason: `strategy review round ${round} returned revise`,
  };
}


/** One line: the user's merge-as-is decision as the integrator copies it into the merge commit. */
function userDecisionLine(decision: Json) {
  const list = (ids: Json) => (Array.isArray(ids) && ids.length > 0 ? ids.join(', ') : 'none');
  const reason = String(decision.reason ?? '').replace(/\s+/gu, ' ').trim();
  return `User decision: the user decided to merge this work item as it is (recorded ${decision.at ?? 'at an unknown time'}); `
    + `review record ${decision.review} (round ${decision.round}) requests changes; findings still open: ${list(decision.openFindings)}; `
    + `accepted as open: ${list(decision.acceptedFindings)}; reason: ${reason}`;
}

/**
 * The prompt of the agent started for `item`, one line per fact: the repository, primary branch, work item and stage, then
 * what the stage adds (round, planning branch, record, requests, user decision, conflicting files). `questions`, the
 * `Questions: <ids>` line of the answered `continue` questions of the work item (WI-0311), is always the last line.
 */
function buildPrompt(root: Json, primary: Json, item: Json, state: Json = {}, questions?: string) {
  const prompt = [`Repository: ${root}`, `Primary branch: ${primary}`, `Work item: ${item.workItemId}`, `Stage: ${item.stage}`];
  if (item.round !== undefined) prompt.push(`Round: ${item.round}`);
  if (item.reReview) prompt.push(`Re-review: the primary branch also changed ${item.sharedFiles.join(', ')}`);
  if (item.stage.startsWith('plan') || item.stage === 'strategy-review' || item.stage === 'score') prompt.push(`Planning branch: ${planningBranch(item.workItemId)}`);
  if (item.commit) prompt.push(`Commit: ${item.commit}`);
  if (item.record) prompt.push(`Record: ${item.record}`);
  if (item.upgraded) prompt.push('Scope: upgraded');
  if (item.tier) prompt.push(`Tier: ${item.tier}`);
  if (item.declined) prompt.push(`Declined findings: ${item.declined}`);
  if (item.stage === 'plan-revise' && item.record) prompt.push(`Findings round: ${item.round - 1}`);
  if (item.scopeRequest) {
    prompt.push(`Branch: ${item.branch}`, `Task: ${item.scopeRequest.task}`, `Requested by: ${item.scopeRequest.by}`);
    prompt.push(`Requested paths:\n${item.scopeRequest.paths.map((path: Json) => `- ${path}`).join('\n')}`, `Reason: ${item.scopeRequest.reason}`);
  }
  if (item.amendment) {
    prompt.push(`Branch: ${item.branch}`, `Requested by: ${item.amendment.by}`);
    prompt.push(`Amendments:\n${item.amendment.amendments.map((entry: Json) => `- ${entry.target}: ${entry.text}`).join('\n')}`);
    if (Array.isArray(item.amendment.conflictsWith) && item.amendment.conflictsWith.length > 0) prompt.push(`Conflicts with: ${item.amendment.conflictsWith.join(', ')}`);
    prompt.push(`Reason: ${item.amendment.reason}`);
  }
  if ((item.stage === 'plan-revise' || item.stage === 'rework') && !item.record) prompt.push(`Reason: ${item.reason}`);
  if (item.stage === 'integrate' && item.userDecision) prompt.push(userDecisionLine(item.userDecision));
  // The rebaser (WI-0275) works on the branch the refresher could not rebase, in the files its rebase stopped on.
  if (item.stage === 'rebase') {
    const files = Array.isArray(state.refresh?.files) ? state.refresh.files : [];
    prompt.push(`Branch: ${item.branch}`, `Conflicting files:\n${files.map((file: Json) => `- ${file}`).join('\n')}`);
  }
  // The answered `continue` questions of the work item (WI-0311), the last line of the prompt of its agent.
  if (questions !== undefined) prompt.push(questions);
  return prompt.join('\n');
}

/**
 * Landing a branch that changes a file a re-review is covering would outdate that re-review before it is
 * committed. So while an item is `review` with a re-review (claimed by a reviewer or not), every
 * `integrate` item whose branch changes a file that the waiting item's branch also changes is listed
 * `blocked` instead, naming the item it waits for. A waiting item that is merged, sent to rework or flagged
 * for the user is no longer `review` with a re-review, so it holds nothing on the next classification; once
 * its re-review is accepted, `holdIntegrationsAfterAcceptedReReview` keeps the hold until it lands.
 * `plan-integrate` is never held: planning branches change only their own work-item directory.
 */
function holdIntegrationsDuringReReview(root: Json, fallbackPrimary: Json, items: Json, waits: Json) {
  const waiting = items.filter((item: Json) => item.stage === 'review' && item.reReview === true && typeof item.branch === 'string');
  if (waiting.length === 0) return;
  const changed = new Map();
  const changedFiles = (item: Json) => {
    const primary = item.primaryBranch ?? fallbackPrimary;
    const key = `${primary}...refs/heads/${item.branch}`;
    if (!changed.has(key)) changed.set(key, new Set(lines(git(root, ['diff', '--name-only', key]))));
    return changed.get(key);
  };
  for (const item of items) {
    if (item.stage !== 'integrate' || typeof item.branch !== 'string') continue;
    const own = changedFiles(item);
    const waitsFor = waiting.filter((other: Json) => [...changedFiles(other)].some((file: Json) => own.has(file))).map((other: Json) => other.workItemId);
    if (waitsFor.length === 0) continue;
    addWaits(waits, item.workItemId, waitsFor);
    item.stage = 'blocked';
    item.reason = `waits for the re-review of ${waitsFor.join(', ')}: landing it now would outdate that re-review, because both branches change the same files`;
  }
}

/**
 * The `integrate` items whose re-review was accepted (WI-0201), each with the author date (seconds) of the
 * newest review commit after the re-review request's tip. A re-review is accepted when the request recorded
 * with `STATE rereview`, the open one or else the one `clear --key rereview` kept, names a tip on the branch
 * that a review commit follows, with no implementation or rework commit after that tip, counted as
 * `reviewHistory` counts them: a commit that changes a review record in more than its `task.intent` is a review commit,
 * also when it changes an implementation record too. A re-review
 * found from a merge of the primary branch has no request and gets no precedence.
 */
function acceptedReReviews(objects: Json, fallbackPrimary: Json, items: Json, states: Json) {
  const accepted = new Map();
  for (const item of items) {
    if (item.stage !== 'integrate' || typeof item.branch !== 'string') continue;
    const state = states.get(item.workItemId) ?? {};
    const tip = (state.reReview ?? state.clearedReReview)?.tip;
    if (typeof tip !== 'string') continue;
    const primary = item.primaryBranch ?? fallbackPrimary;
    const branch = `refs/heads/${item.branch}`;
    if (objects.run(['merge-base', '--is-ancestor', tip, branch]) === undefined) continue;
    const tasks = tasksAt(objects, branch, item.workItemId);
    const implementations = [...(tasks.get('implementation') ?? []), ...(tasks.get('rework') ?? [])];
    const implementationCommits = commitsTouching(objects, primary, branch, implementations.map((task: Json) => task.path));
    const reviewCommits = new Set([...reviewCommitsByRecord(objects, primary, branch, tasks.get('review') ?? []).values()].flatMap((counted: Json) => [...counted]));
    const order = commitOrder(objects, primary, branch);
    const after = lines(objects.run(['rev-list', `${tip}..${branch}`]));
    if (after.some((sha: Json) => implementationCommits.has(sha) && !reviewCommits.has(sha))) continue;
    const reviews = after.filter((sha: Json) => reviewCommits.has(sha)).sort((left: Json, right: Json) => (order.get(left) ?? -1) - (order.get(right) ?? -1));
    if (reviews.length === 0) continue;
    const at = Number(objects.run(['log', '-1', '--format=%at', reviews.at(-1)])?.trim());
    accepted.set(item.workItemId, Number.isFinite(at) ? at : Number.POSITIVE_INFINITY);
  }
  return accepted;
}

/**
 * A work item whose re-review was accepted is integrated before every other work item whose branch changes
 * a file its branch also changes, whatever the priorities (WI-0201): each `integrate` item of `integrating`
 * (the items that were `integrate` before any hold) that shares a file with such an item is listed `blocked`,
 * naming the items it waits for. Of two accepted items sharing a file, the one accepted first (the earlier
 * author date, then the lower id) goes first: the later one waits for it and does not hold it, but still
 * holds the other items it shares a file with. The hold ends when the accepted item is no longer
 * `integrate`: merged, sent to rework, handed to an implementer or flagged for the user.
 */
function holdIntegrationsAfterAcceptedReReview(root: Json, fallbackPrimary: Json, integrating: Json, accepted: Json, waits: Json) {
  if (accepted.size === 0) return;
  const changed = new Map();
  const changedFiles = (item: Json) => {
    const primary = item.primaryBranch ?? fallbackPrimary;
    const key = `${primary}...refs/heads/${item.branch}`;
    if (!changed.has(key)) changed.set(key, new Set(lines(git(root, ['diff', '--name-only', key]))));
    return changed.get(key);
  };
  const earlier = (left: Json, right: Json) => accepted.get(left) - accepted.get(right) || left.localeCompare(right, 'en', { numeric: true });
  const holders = integrating.filter((item: Json) => accepted.has(item.workItemId));
  for (const item of integrating) {
    if (typeof item.branch !== 'string') continue;
    const own = changedFiles(item);
    const waitsFor = holders
      .filter((holder: Json) => holder.workItemId !== item.workItemId && (!accepted.has(item.workItemId) || earlier(holder.workItemId, item.workItemId) < 0))
      .filter((holder: Json) => [...changedFiles(holder)].some((file: Json) => own.has(file)))
      .map((holder: Json) => holder.workItemId);
    if (waitsFor.length === 0) continue;
    addWaits(waits, item.workItemId, waitsFor);
    const reason = `waits for ${waitsFor.join(', ')}, whose re-review was accepted, to be integrated first: landing it now would outdate that re-review, because both branches change the same files`;
    item.reason = item.stage === 'blocked' ? `${item.reason}; it also ${reason}` : reason;
    item.stage = 'blocked';
  }
}

/**
 * The branch refresher's two effects on an `integrate` work item (WI-0275), applied after every hold, so a work item
 * that is `blocked` stays `blocked`. While its branch lock is held the refresher is rebasing or testing the branch,
 * and the work item is `in-progress`, naming the holder: no integrator is started for a branch that is being changed.
 * When its `refresh` record says the rebase of the branch onto the primary branch stopped on a conflict, and the
 * branch still has the tip that rebase started from, the work item is `rebase`: the sdlc-rebaser resolves the conflict.
 * Once the branch has another tip the record no longer applies, and the existing rules take the work item on.
 */
function refreshBranches(objects: Json, items: Json, states: Json, heldBranchLocks: Json) {
  for (const item of items) {
    if (item.stage !== 'integrate' || typeof item.branch !== 'string') continue;
    const holder = heldBranchLocks[item.workItemId];
    if (holder !== undefined) {
      item.stage = 'in-progress';
      item.reason = `its branch is being refreshed: the branch lock is held by ${holder.owner ?? 'an unknown holder'}`;
      continue;
    }
    const refresh = states.get(item.workItemId)?.refresh;
    if (refresh?.outcome !== 'conflict' || typeof refresh.from !== 'string') continue;
    const tip = objects.run(['rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}^{commit}`])?.trim();
    if (tip !== refresh.from) continue;
    const files = Array.isArray(refresh.files) ? refresh.files : [];
    item.stage = 'rebase';
    item.reason = `the branch refresher's rebase onto ${refresh.onto ?? 'the primary branch'} stopped on a conflict${files.length > 0 ? ` in ${files.join(', ')}` : ''}; the branch is left as it was`;
  }
}

/** The primary branch `classifyRepository(root)` reports when no primary branch is given: master if it exists, else main. */
export function fallbackPrimaryBranch(root: Json) {
  return refExists(new CommittedObjects(root), 'refs/heads/master') ? 'master' : 'main';
}

/**
 * A failing gate on the primary branch fails every integration, so it is reported once instead of being
 * found by each integrator. While the result recorded by `sdlc-orchestrator-state.mjs primary-gates` for
 * the current tip of a primary branch failed, one `primary-gates-failed` attention entry asks the user, and
 * every `integrate` item of that primary branch is listed `blocked` with the same reason. Only the
 * recorded result is read; no gate is run. A passing result, a result for an earlier commit, or no result
 * holds nothing. No other stage changes.
 *
 * While the master-broken signal of a branch is set (WI-0273: a failing `primary-gates-verify` sets it, a passing
 * result for its tip or a later commit clears it), the same hold applies whatever the branch's current tip is, and
 * the one entry names the signal's tip as `commit`, its failing `gates` and its `firstBadMerge`; the per-tip hold
 * above then adds nothing for that branch, so a branch has at most one entry. `plan-integrate` is never held.
 *
 * An item the user admitted with `primary-gates-admit` for that branch and that failing tip stays
 * `integrate`, unchanged, so it gets the ordinary integrator start entry: the integrator's own gate run on
 * the rebased branch decides its merge. An admission for another branch or commit holds as before; with a
 * signal set, the tip is the signal's.
 */
function holdIntegrationsWhilePrimaryFails(root: Json, fallbackPrimary: Json, items: Json, attention: Json) {
  const failing = new Map();
  const branches = new Set([fallbackPrimary]);
  for (const item of items) if (item.stage === 'integrate') branches.add(item.primaryBranch ?? fallbackPrimary);
  for (const branch of branches) {
    const signal = readMasterBroken(root, branch);
    if (signal) {
      const gates = signal.gates.map((gate: Json) => String(gate));
      const firstBadMerge = typeof signal.firstBadMerge === 'string' ? signal.firstBadMerge : null;
      const reason = `the master-broken signal is set for the primary branch ${branch}: the gates fail on ${signal.tip}: ${gates.join(', ')}; first bad merge: ${firstBadMerge ?? 'not found'}; every integration waits until that branch passes them`;
      failing.set(branch, { tip: signal.tip, reason });
      attention.push({ kind: 'primary-gates-failed', stage: 'needs-user', branch, commit: signal.tip, gates, firstBadMerge, reason });
      continue;
    }
    const result = readPrimaryGates(root, branch);
    if (!result || result.passed) continue;
    const tip = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])?.trim();
    if (!tip || result.commit !== tip) continue;
    const gates = result.gates.filter((gate: Json) => gate?.passed !== true).map((gate: Json) => String(gate?.command));
    const reason = `the gates fail on the tip ${tip} of the primary branch ${branch}: ${gates.join(', ')}; every integration waits until that branch passes them`;
    failing.set(branch, { tip, reason });
    attention.push({ kind: 'primary-gates-failed', stage: 'needs-user', branch, commit: tip, gates, reason });
  }
  if (failing.size === 0) return;
  for (const item of items) {
    const branch = item.primaryBranch ?? fallbackPrimary;
    const hold = item.stage === 'integrate' ? failing.get(branch) : undefined;
    if (hold === undefined) continue;
    const admission = readItemState(root, item.workItemId).primaryGatesAdmission;
    if (admission?.branch === branch && admission?.commit === hold.tip) continue;
    item.stage = 'blocked';
    item.reason = hold.reason;
  }
}

/**
 * Every entry of the human-questions inbox on the primary branch `primary`, in id order, as `{ questionId, entry }`
 * (.docs/human-questions-design.md, WI-0123): the file `HQ-####.json` of the committed tree, never a working tree. An
 * entry that is not a JSON object is left out. Read once per classification and shared by every rule below.
 */
function readInbox(objects: Json, primary: Json) {
  const files = listNames(objects, primary, HUMAN_QUESTIONS).filter((name: Json) => QUESTION_FILE.test(name)).sort(compareIds);
  prefetchSafely(objects, () => files.map((name: Json) => `${primary}:${HUMAN_QUESTIONS}/${name}`));
  const inbox: Json[] = [];
  for (const name of files) {
    const entry = readJson(objects, primary, `${HUMAN_QUESTIONS}/${name}`);
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    inbox.push({ questionId: QUESTION_FILE.exec(name)?.[1], entry });
  }
  return inbox;
}

/** The work items of a question's `blocks` that are work-item ids, in the order given. */
function blockedItems(entry: Json): string[] {
  return Array.isArray(entry.blocks) ? entry.blocks.filter((id: Json) => typeof id === 'string' && WORK_ITEM_ID.test(id)) : [];
}

/**
 * The open blocking questions of the inbox, in id order, as .docs/human-questions-design.md (WI-0123) defines them: a
 * question is open while its `state` is `open`, and blocking when its `blocks` array names a work item; `blocks` names
 * the work items it holds. An entry that names no work item in `blocks` holds nothing.
 */
function openBlockingQuestions(inbox: Json) {
  const questions = [];
  for (const { questionId, entry } of inbox) {
    if (entry.state !== 'open' || !Array.isArray(entry.blocks)) continue;
    const blocks = blockedItems(entry);
    if (blocks.length === 0) continue;
    questions.push({ questionId, title: typeof entry.title === 'string' ? entry.title : undefined, blocks });
  }
  return questions;
}

/**
 * An open blocking question holds the work items it blocks (WI-0173; rule 1 of "Dispatching" in
 * .docs/human-questions-design.md, which comes before the needs-user rule, WI-0252): every item that such a
 * question names in `blocks` is listed `blocked`, with the reason `waiting for the answer to HQ-####: <title>` for
 * each question that holds it, so no agent is started for it. The stages held are the start-order stages, `needs-user`
 * (flagged, a stale claim, or a missing context branch: the question comes first, so the user is not asked twice),
 * `in-progress` (the running agent's claim stays as it is, and so does `claimedBy`) and `blocked`: an item that is
 * already `blocked` keeps its `dependsOn` and its reason, and the question text follows that reason after `; `.
 * An item in any other stage (`other`), a non-blocking, answered, resolved or withdrawn question, and an item no
 * open blocking question names keep their classification, including the work item a question came from. Runs after
 * the other holds, so they see the stages they always saw; only `stage` and `reason` change, and no claim, record or
 * wait between work items is written or added. An answered question holds in `holdForAnsweredQuestions`.
 */
function holdForOpenQuestions(inbox: Json, items: Json) {
  const questions = openBlockingQuestions(inbox);
  if (questions.length === 0) return;
  for (const item of items) {
    if (!START_ORDER.includes(item.stage) && !HELD_STAGES.includes(item.stage)) continue;
    const holding = questions.filter((question: Json) => question.blocks.includes(item.workItemId));
    if (holding.length === 0) continue;
    const waiting = holding.map((question: Json) => `waiting for the answer to ${question.questionId}${question.title === undefined ? '' : `: ${question.title}`}`).join('; ');
    item.reason = item.stage === 'blocked' && typeof item.reason === 'string' && item.reason.length > 0 ? `${item.reason}; ${waiting}` : waiting;
    item.stage = 'blocked';
  }
}

// The state-script locks an answered `unlock` question can release, and the owner the dispatcher takes them as.
const UNLOCKABLE_LOCKS = ['integrator', 'main-checkout', 'steward', 'branch'];
const STATE_SCRIPT_COMMAND = 'node SCRIPTS/sdlc-orchestrator-state.mjs';
const ASKING_AGENT = 'sdlc-claude-entry';

/**
 * The state-script command that carries out an answer whose action the dispatcher executes (`clear-flag`,
 * `restart-planning`, `release-claim`, `unlock`; .docs/human-questions-design.md, "Action kinds and their executors"),
 * written as `roundLimitReason` writes `merge-as-is`, or undefined when the answer cannot be carried out: the question's
 * work item is needed by every command but the unlock of a lock other than `branch`, and it must be a work-item id; the
 * `lock` of an `unlock` must be one of UNLOCKABLE_LOCKS. No other value is placed in a command.
 */
function carryOutCommand(questionId: Json, workItemId: Json, action: Json): string | undefined {
  const id = typeof workItemId === 'string' && WORK_ITEM_ID.test(workItemId) ? workItemId : undefined;
  switch (action?.kind) {
    case 'clear-flag': return id === undefined ? undefined : `${STATE_SCRIPT_COMMAND} clear --work-item ${id} --key needs-user`;
    case 'restart-planning': return id === undefined ? undefined : `${STATE_SCRIPT_COMMAND} clear --work-item ${id} --key planning`;
    case 'release-claim': return id === undefined ? undefined : `${STATE_SCRIPT_COMMAND} release --work-item ${id}`;
    case 'unlock': {
      if (typeof action.lock !== 'string' || !UNLOCKABLE_LOCKS.includes(action.lock)) return undefined;
      if (action.lock === 'branch' && id === undefined) return undefined;
      const item = action.lock === 'branch' ? ` --work-item ${id}` : '';
      return `${STATE_SCRIPT_COMMAND} unlock --name ${action.lock}${item} --owner ${ASKING_AGENT} --override ${shellWord(`answer to ${questionId}`)}`;
    }
    default: return undefined;
  }
}

/** The answer of an answered question as a reason shows it: its `text` when it is not empty, otherwise the chosen option's label. */
function answerText(entry: Json): string {
  const text = entry.answer?.text;
  if (typeof text === 'string' && text.trim().length > 0) return text;
  const option = Array.isArray(entry.options) ? entry.options.find((candidate: Json) => candidate?.id === entry.answer?.optionId) : undefined;
  return typeof option?.label === 'string' ? option.label : '(no answer text)';
}

/**
 * How each `answered` question of the inbox is routed by its answer's action (rule 2 of "Dispatching" in
 * .docs/human-questions-design.md, WI-0311), in id order:
 * - `continue`: `continues` names the work items it comes from and blocks, for the `Questions:` line; it holds nothing.
 * - `clear-flag`, `restart-planning`, `release-claim`, `unlock`: a `carryOut` entry when `carryOutCommand` can build
 *   its command, and the hold `answer to HQ-#### is being carried out` for the work items in `blocks`.
 * - any other action, a dispatcher action whose values no command can carry, and an answer without a readable action
 *   (so a damaged record never releases a hold): the hold `answered HQ-####; the step is yours: <answer>`.
 * - `steward`: nothing; the steward's own rule (item 10 of the design) is not part of this classification.
 * A resolved, withdrawn or open question is not routed here.
 */
function routeAnsweredQuestions(inbox: Json) {
  const continues: Json[] = [];
  const holds: Json[] = [];
  const carryOut: Json[] = [];
  for (const { questionId, entry } of inbox) {
    if (entry.state !== 'answered') continue;
    const action = entry.answer?.action;
    const kind = typeof action?.kind === 'string' ? action.kind : undefined;
    const origin = typeof entry.origin?.workItemId === 'string' && WORK_ITEM_ID.test(entry.origin.workItemId) ? entry.origin.workItemId : null;
    const blocks = blockedItems(entry);
    if (kind === 'steward') continue;
    if (kind === 'continue') {
      continues.push({ questionId, workItems: [...new Set([...(origin === null ? [] : [origin]), ...blocks])] });
      continue;
    }
    const command = carryOutCommand(questionId, origin, action);
    if (command !== undefined) {
      carryOut.push({ questionId, workItemId: origin, action: kind === 'unlock' ? { kind, lock: action.lock } : { kind }, command });
      holds.push({ questionId, blocks, reason: `answer to ${questionId} is being carried out` });
    } else {
      holds.push({ questionId, blocks, reason: `answered ${questionId}; the step is yours: ${answerText(entry)}` });
    }
  }
  return { continues, holds, carryOut };
}

/**
 * An answered question whose action the dispatcher or the user carries out holds the work items it blocks until it is
 * resolved or withdrawn (rule 2 of "Dispatching", WI-0311), in the stages an open blocking question holds
 * (`holdForOpenQuestions`, WI-0252), with the reasons `routeAnsweredQuestions` gives; an item that is already `blocked`
 * keeps its `dependsOn` and its reason, and the question's reason follows it after `; `. Only `stage` and `reason`
 * change. Runs after the open-question hold.
 */
function holdForAnsweredQuestions(holds: Json, items: Json) {
  if (holds.length === 0) return;
  for (const item of items) {
    if (!START_ORDER.includes(item.stage) && !HELD_STAGES.includes(item.stage)) continue;
    const holding = holds.filter((hold: Json) => hold.blocks.includes(item.workItemId));
    if (holding.length === 0) continue;
    const reasons = holding.map((hold: Json) => hold.reason).join('; ');
    item.reason = item.stage === 'blocked' && typeof item.reason === 'string' && item.reason.length > 0 ? `${item.reason}; ${reasons}` : reasons;
    item.stage = 'blocked';
  }
}

/** The `Questions:` line of a start entry's prompt: the answered `continue` questions of the work item, in id order. */
function questionsLine(continues: Json, workItemId: Json): string | undefined {
  const ids = continues.filter((question: Json) => question.workItems.includes(workItemId)).map((question: Json) => question.questionId);
  return ids.length === 0 ? undefined : `Questions: ${ids.join(', ')}`;
}

const ASK_LABELS: Record<string, string> = {
  'clear-flag': 'Clear the flag so the work item is dispatched again',
  'restart-planning': 'Restart planning of the work item',
  'release-claim': 'Release the stale claim',
  'merge-as-is': 'Merge it as it is and keep the open findings open',
  close: 'Close the work item without merging',
  user: 'Something else: I will handle it myself',
};

/** The options of an `ask` entry for the actions given, with ids A, B, ... in order. */
function askOptions(actions: Json[]) {
  return actions.map((action: Json, index: number) => ({
    id: String.fromCharCode(65 + index),
    label: action.kind === 'unlock' ? `Release the ${action.lock} lock` : ASK_LABELS[action.kind],
    action,
  }));
}

/**
 * The actions an `ask` entry offers for a work-item condition of `kind`, in order: a flag `clear-flag`, `user`; a review
 * round limit `merge-as-is` (naming `findings`), `close`, `user`; a strategy round limit `restart-planning`, `user`; a
 * stale claim `release-claim`, `user`; every other condition `user` only.
 */
function itemConditionActions(kind: string, findings: Json): Json[] {
  if (kind === 'flag') return [{ kind: 'clear-flag' }, { kind: 'user' }];
  if (kind.startsWith('review-round-limit:')) return [{ kind: 'merge-as-is', openFindings: Array.isArray(findings) ? findings : [] }, { kind: 'close', reason: 'user decision' }, { kind: 'user' }];
  if (kind.startsWith('strategy-round-limit:')) return [{ kind: 'restart-planning' }, { kind: 'user' }];
  if (kind === 'stale-claim') return [{ kind: 'release-claim' }, { kind: 'user' }];
  return [{ kind: 'user' }];
}

/** The first line of a reason, for a title. */
function firstLine(text: Json): string {
  return String(text).split(/\r?\n/u)[0].trim();
}

/**
 * The needs-user conditions of a classification as the entries `sdlc question ask` takes (rule 4 of "Dispatching",
 * WI-0311), in the order of the work items' conditions (`itemConditions`, taken before any inbox hold changed a stage)
 * and then of the attention entries whose stage is `needs-user`: `{ key, origin, blocks, title, text, options,
 * allowOther, otherAction }`, where `key` is `needs-user:<subject>:<kind>`. `priorityOf` is the priority the
 * classification reports for a work item. A work item's condition blocks the work item; an attention entry blocks
 * nothing. The unsuppressed entries are `ask`; every key, suppressed or not, is a condition the classification reports.
 */
function needsUserConditions(itemConditions: Json[], attention: Json[], primary: Json, priorityOf: (id: Json) => Json) {
  const entries: Json[] = [];
  const origin = (stage: string, round: Json, workItemId: Json) => ({
    agent: ASKING_AGENT, stage, round: Number.isInteger(round) && round >= 1 ? round : null, workItemId,
    priority: (workItemId !== null && PRIORITIES.includes(priorityOf(workItemId)) ? priorityOf(workItemId) : DEFAULT_PRIORITY),
  });
  const make = (key: string, subject: string, reason: Json, originFields: Json, blocks: string[], actions: Json[]) => ({
    key, origin: originFields, blocks, title: `${subject}: ${firstLine(reason)}`, text: String(reason),
    options: askOptions(actions), allowOther: true, otherAction: { kind: 'user' },
  });
  for (const condition of itemConditions) {
    entries.push(make(`needs-user:${condition.workItemId}:${condition.kind}`, condition.workItemId, condition.reason,
      origin('needs-user', condition.round, condition.workItemId), [condition.workItemId], itemConditionActions(condition.kind, condition.findings)));
  }
  for (const entry of attention) {
    if (entry.stage !== 'needs-user') continue;
    const subject = String(entry.workItemId ?? entry.lock ?? entry.file ?? entry.branch ?? entry.kind);
    const workItemId = typeof entry.workItemId === 'string' && WORK_ITEM_ID.test(entry.workItemId) ? entry.workItemId : null;
    let key = `needs-user:${subject}:${entry.kind}`;
    let actions: Json[] = [{ kind: 'user' }];
    if (entry.kind === 'stale-lock') {
      key = `needs-user:lock:${entry.lock}${entry.lock === 'integrator' ? `:${entry.target}` : entry.lock === 'branch' ? `:${entry.workItemId}` : ''}`;
      if (UNLOCKABLE_LOCKS.includes(entry.lock) && (entry.lock !== 'integrator' || entry.target === primary)) actions = [{ kind: 'unlock', lock: entry.lock }, { kind: 'user' }];
    } else if (entry.kind === 'stale-claim') {
      key = `needs-user:${subject}:stale-claim`;
      if (workItemId !== null) actions = [{ kind: 'release-claim' }, { kind: 'user' }];
    } else if (entry.kind === 'config-invalid') {
      key = `needs-user:config-invalid:${entry.file}`;
    } else if (entry.kind === 'primary-gates-failed') {
      key = `needs-user:primary-gates-failed:${entry.branch}:${entry.commit}`;
    }
    entries.push(make(key, subject, entry.reason, origin('dispatch', null, workItemId), [], actions));
  }
  return entries;
}

// The owner the request filer takes the main-checkout lock as (sdlc-request-filer.mjs). While it holds the
// lock, no integrator starts: both integrator stages merge in the main checkout the filer is committing to.
const REQUEST_FILER = 'sdlc-request-filer';

/**
 * The request drafts awaiting approval in the main checkout of `root`'s repository, in key order: `key`,
 * `title`, `priority` and `requestedBy` from the draft's header (null for a value that cannot be read), and
 * the absolute `path`; an edit draft (WI-0243) also has `workItem`, its target, and a null `priority`. A missing
 * directory holds none.
 */
function pendingRequests(root: Json) {
  const directory = requestDraftDirectory(root, 'requires-approval');
  if (directory === undefined) return [];
  return listRequestDrafts(directory).map(({ key, path }: Json) => {
    const draft = readRequestDraft(path);
    const values = draft.ok ? draft : draft.values;
    // An edit draft (WI-0243) names the work item whose request it edits; a new-request entry has no `workItem` key.
    const edit = typeof values.workItem === 'string' ? { workItem: values.workItem } : {};
    return { key, ...edit, title: values.title ?? null, priority: values.priority ?? null, requestedBy: values.requestedBy ?? null, path };
  });
}

/**
 * What `merge-as-is` of sdlc-orchestrator-state.mjs needs to know about `workItemId`, read from committed
 * objects as the classification reads them: its context branch, the review round and the configured limit,
 * whether its latest review record requests changes in the last round the limit allows, that record's
 * path, the id of its committed content, and its open and open blocking findings. `problem` says why a
 * decision cannot be recorded for it; it is undefined when one can.
 */
export function reviewLimitState(root: Json, workItemId: Json, options: Json = {}) {
  return withCommonDirectoryMemo(() => {
    const config = options.config ?? loadConfig(root);
    const objects = new CommittedObjects(root);
    const fallbackPrimary = options.primary ?? fallbackPrimaryBranch(root);
    const record = readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${workItemId}/work-item.json`);
    if (!record) return { workItemId, problem: `${workItemId} has no valid work-item.json on ${fallbackPrimary}` };
    if (record.status !== 'planned' && record.status !== 'active') return { workItemId, problem: `${workItemId} is ${record.status} on ${fallbackPrimary}; only an open work item can be merged as it is` };
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    const branch = record.context?.branch?.name;
    const ref = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
    if (!ref || !refExists(objects, ref) || lines(branchCommits(objects, primary, ref)).length === 0) {
      return { workItemId, problem: `the context branch ${branch ?? '(none declared)'} of ${workItemId} does not exist or has no commits beyond ${primary}` };
    }
    const { rounds, reviewedAfterImplementation, review, reviewCommit, decision } = reviewState(objects, primary, workItemId, ref);
    const { open, blocking } = openFindings(review);
    const facts = {
      workItemId, branch, round: rounds, limit: config.reviewRounds, review: review?.path, decision,
      reviewBlob: review ? recordBlob(objects, ref, review.path) : undefined, reviewCommit,
      openFindings: open, blockingFindings: blocking,
    };
    if (!review || !reviewedAfterImplementation || decision !== 'changes_requested') {
      return { ...facts, problem: `the latest review of ${workItemId} does not request changes after its last implementation commit (decision: ${decision ?? 'none'}); a decision to merge it as it is applies only at the review-round limit` };
    }
    if (rounds < config.reviewRounds) {
      return { ...facts, problem: `${workItemId} is in review round ${rounds} of ${config.reviewRounds}; a decision to merge it as it is applies only when the last allowed round requests changes` };
    }
    if (!facts.reviewBlob) return { ...facts, problem: `cannot read ${review.path} on ${branch}` };
    return facts;
  });
}

export interface AgentsClassificationOptions {
  /** A primary branch to compare every work item against; by default master when it exists, else main, or the work item's merge target. */
  readonly primary?: string;
  /** A configuration to use as given, instead of the repository's effective configuration. */
  readonly config?: Json;
}

/**
 * The effective configuration of `root` as a running session sees it, and what makes it invalid: what
 * `reloadConfig` of sdlc-orchestrator-lib.mjs returns, without its two writes (`sessionConfiguration` of the library
 * decides both). A session recorded in the shape of schemas/sdlc-orchestrator-session/v1 is recomputed by the one
 * configuration function from the repository's layers and the recorded launch options. The result is never stored and
 * no `config-changed` event is logged; the adapter that replaces the script's classification calls `reloadConfig`
 * before it delegates here, so a change is stored once.
 */
function currentConfiguration(root: string): { config: Json; invalid?: Json } {
  const { config, invalid } = lib().sessionConfiguration(root);
  return invalid ? { config, invalid } : { config };
}

/**
 * The merge train's record (`mergeTrainRecordPath`) while the process it names is alive; undefined without a record, with
 * one that is not readable, or once that process is gone. The train writes it at the end of each pass.
 */
function liveMergeTrain(root: Json): Json {
  const record = readJsonFile(mergeTrainRecordPath(root));
  return typeof record === 'object' && record !== null && !Array.isArray(record) && isAlive(record.pid) ? record : undefined;
}

/**
 * Why the integrator's stage-`integrate` preconditions do not hold for `workItemId`, as one sentence each; empty when
 * they hold. They are read from committed objects as the classification reads them (the merge train, WI-0274, takes an
 * item only when this list is empty): on the context branch the work item, every implementation task, every
 * test-strategy task and the latest review task are `complete`, the latest review requests no changes and has no open
 * `blocker` or `required` finding (the findings the reviewer's `high` priority records), and every `dependsOn` entry is
 * complete on the primary branch of its own repository. While the guidelines of the primary branch declare escalation
 * areas, or do not validate, the list is not empty either (WI-0272): the stop at point `merge` is the integrator
 * agent's judgment, which the merge train does not make, so the train leaves the item to the agent. That reads whether
 * the file has areas, never whether the work item touches one.
 */
export function integrationPreconditionProblems(root: Json, workItemId: Json, options: Json = {}): string[] {
  return withCommonDirectoryMemo(() => {
    const objects = new CommittedObjects(root);
    const fallbackPrimary = options.primary ?? fallbackPrimaryBranch(root);
    const record = readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${workItemId}/work-item.json`);
    if (!record) return [`${workItemId} has no valid work-item.json on ${fallbackPrimary}`];
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    const branch = record.context?.branch?.name;
    const ref = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
    if (!ref || !refExists(objects, ref)) return [`its context branch ${branch ?? '(none declared)'} does not exist`];
    const problems: string[] = [];
    const onBranch = readJson(objects, ref, `${WORK_ITEMS}/${workItemId}/work-item.json`);
    if (onBranch?.status !== 'complete') problems.push(`the work item is ${onBranch?.status ?? 'missing'} on its context branch, not complete`);
    const tasks = tasksAt(objects, ref, workItemId);
    const incomplete = (task: Json) => task.envelope?.task?.status !== 'complete';
    const named = (task: Json) => `${task.envelope?.taskUid ?? task.path} is ${task.envelope?.task?.status ?? 'without a status'}, not complete`;
    for (const type of ['implementation', 'test-strategy']) {
      const list: Json[] = tasks.get(type) ?? [];
      if (list.length === 0) problems.push(`it has no ${type} task`);
      for (const task of list.filter(incomplete)) problems.push(`its ${type} task ${named(task)}`);
    }
    const { review, decision } = reviewState(objects, primary, workItemId, ref);
    if (!review) {
      problems.push('it has no review task');
    } else {
      if (incomplete(review)) problems.push(`its review task ${named(review)}`);
      const { blocking } = openFindings(review);
      if (blocking.length > 0) problems.push(`its latest review ${review.path} has open high findings: ${blocking.join(', ')}`);
      if (decision === 'changes_requested') problems.push(`its latest review ${review.path} requests changes`);
    }
    const context = dependencyContext([record], dependencyRepositories(root));
    for (const dependency of incompleteDependencies(objects, primary, record, context)) problems.push(`its dependency ${dependency.text} is not complete on ${primary}`);
    const guidelines = show(objects, primary, GUIDELINES_PATH);
    if (guidelines !== undefined) {
      const parsed = parseRepositoryGuidelines(guidelines);
      if (parsed.findings.length > 0 || parsed.frontMatter === undefined) {
        problems.push(`the guidelines on ${primary} do not validate, so the integrator agent decides at point merge whether it can read the escalation areas; the merge train does not`);
      } else if (parsed.clauses.escalation.length > 0) {
        problems.push(`the guidelines on ${primary} declare escalation areas, which the integrator agent judges at point merge before the merge; the merge train does not`);
      }
    }
    return problems;
  });
}

/**
 * Classify every work item of `root` and decide what to start. The inbox of .docs/human-questions-design.md (WI-0123) is
 * read once from the primary branch and applied after the other holds: an open blocking question holds its work items
 * (WI-0173, WI-0252), and an `answered` question is routed by its answer's action (WI-0311): `continue` adds the
 * `Questions:` line to the prompt of the work item's agent, an action the dispatcher carries out (`carryOut`) or the user's
 * holds the work items in its `blocks`. The report also lists every needs-user condition as an `ask` entry unless a question
 * with its key is open or answered, the open needs-user questions whose condition is gone as `withdraw`, and the id and
 * state of every inbox entry as `questions`, which the watcher's signature includes.
 */
export function classifyRepositoryAgents(root: string, options: AgentsClassificationOptions = {}): Json {
  return withCommonDirectoryMemo(() => classify(root, options));
}

/**
 * What the branch refresher (sdlc-branch-refresher.mjs, WI-0275) takes from one classification: `report`, the report
 * `classifyRepositoryAgents` returns; `order`, the work items of stage `integrate` that no claim holds, in the order the
 * start list ranks its `integrate` candidates (effective priority, unblocks weight, unblocks count, waiting time,
 * work-item id), whatever the caps and locks that limit the start list; and `precedence`, the work items among them
 * whose accepted re-review (WI-0201) gives them precedence over other integrations. The report has no field for either.
 */
export function classifyRepositoryForRefresh(root: string, options: AgentsClassificationOptions = {}): { report: Json; order: string[]; precedence: Set<string> } {
  const collected: Json = {};
  const report = withCommonDirectoryMemo(() => classify(root, options, collected));
  return { report, order: collected.order, precedence: collected.precedence };
}

/**
 * One line per start entry (`start`, work item, stage, agent, and the round when it has one) and one line for
 * each item and each attention entry whose stage is `needs-user` (`needs-user`, the work item or lock or file, and
 * the reason).
 */
export function formatAgentsReport(report: Json): string[] {
  const output: string[] = [];
  for (const entry of report.start) {
    output.push(['start', entry.workItemId, entry.stage, entry.agent, ...(entry.round === undefined ? [] : [`round ${entry.round}`])].join('  '));
  }
  for (const item of report.items) {
    if (item.stage === 'needs-user') output.push(['needs-user', item.workItemId, item.reason].join('  '));
  }
  for (const entry of report.attention) {
    if (entry.stage === 'needs-user') output.push(['needs-user', entry.workItemId ?? entry.lock ?? entry.file ?? entry.branch ?? entry.kind, entry.reason].join('  '));
  }
  return output;
}

const ESCALATION_POINTS = ['acceptance', 'planning', 'review', 'merge'];

/**
 * The `needs-user` fields of a work item held by an open escalation: its `escalation` property and a reason naming the
 * point, the areas, the agent and its reason. A record the state script could not have written holds the item with a
 * reason that says so and no `escalation` property, so a damaged record never releases the hold.
 */
function openEscalation(escalation: Json): Json {
  const { point, areas, by, reason, at } = escalation ?? {};
  const valid = ESCALATION_POINTS.includes(point) && Array.isArray(areas) && areas.length > 0 && areas.every((area: Json) => typeof area === 'string' && /^ESCALATION-[0-9]+$/u.test(area))
    && typeof by === 'string' && by.length > 0 && typeof reason === 'string' && reason.length > 0 && typeof at === 'string' && at.length > 0;
  if (!valid) return { stage: 'needs-user', reason: 'an escalation is open but its record is not valid; the user decides with the state script escalation-decide' };
  return {
    stage: 'needs-user',
    escalation: { point, areas, agent: by, reason, at },
    reason: `escalated by ${by} at point ${point} for ${areas.join(', ')}; the user decides: ${reason}`,
  };
}

function classify(root: Json, options: Json, collected?: Json) {
  const { config, invalid } = options.config ? { config: options.config } : currentConfiguration(root);
  const objects = new CommittedObjects(root);
  prefetchSafely(objects, () => (options.primary === undefined
    ? ['refs/heads/master^{commit}', `master:${WORK_ITEMS}`, `main:${WORK_ITEMS}`, `master:${HUMAN_QUESTIONS}`, `main:${HUMAN_QUESTIONS}`]
    : [`${options.primary}:${WORK_ITEMS}`, `${options.primary}:${HUMAN_QUESTIONS}`]));
  const fallbackPrimary = options.primary ?? (refExists(objects, 'refs/heads/master') ? 'master' : 'main');
  const workItemIds = listNames(objects, fallbackPrimary, WORK_ITEMS).filter((name: Json) => WORK_ITEM_ID.test(name)).sort();
  prefetchRecords(objects, options, fallbackPrimary, workItemIds);
  const entry = entryOwner(root);
  // The configuration a claim pins is for its agent (state script `config --work-item`), not for the report.
  const claims = listClaims(root).map(({ config: _pinned, ...claim }: Json) => ({ ...claim, stale: isStale(claim, entry) }));
  const claimOf = new Map(claims.map((claim: Json) => [claim.workItemId, claim]));
  const attention = [];
  if (invalid) {
    attention.push({
      kind: 'config-invalid', stage: 'needs-user', file: invalid.file, problems: invalid.problems,
      reason: `the orchestrator configuration file ${invalid.file} is not valid, so the last valid configuration stays in force: ${invalid.problems.join('; ')}`,
    });
  }
  const items: Json[] = [];
  const completed: Json[] = [];
  const priorityRanks = new Map();
  const records = workItemIds.map((workItemId: Json) => readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${workItemId}/work-item.json`));
  const repositories = dependencyRepositories(root);
  const context = dependencyContext(records, repositories);
  // Global references to this repository, once classified, are read with one batch like the bare IDs.
  if (context !== undefined) {
    prefetchSafely(objects, () => records.flatMap((record: Json) => {
      const primary = options.primary ?? record?.context?.mergeTarget?.branch ?? fallbackPrimary;
      return evaluatedEntries(record).flatMap((entry: Json) => {
        if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) return [];
        const dependency = classifyDependency(entry, context);
        return dependency.kind === 'current' ? [`${primary}:${WORK_ITEMS}/${dependency.workItemId}/work-item.json`, `${primary}:${WORK_ITEMS}/${dependency.workItemId}`] : [];
      });
    }));
  }
  const states = new Map();
  // The work items each work item waits on (WI-0233), collected while it is classified and from the holds.
  const waits = new Map();
  // What each `needs-user` item is, for the `ask` list (WI-0311): its condition's kind, and for a review round limit the
  // open `blocker` and `required` findings of its latest review record. Kept beside the items, which stay as they were.
  const conditions = new Map<string, Json>();
  // The entries each request-only work item waits for, and their waits on other repositories (WI-0384).
  const requestWaits = new RequestWaits(repositories);
  const entriesOfRequest = (request: Json, state: Json) => requestWaitEntries(requestDependencies(request), recordedPlanningWait(state), repositories);
  const ownRequestDependencies = (workItemId: string): readonly string[] | undefined => {
    const index = workItemIds.indexOf(workItemId);
    if (index < 0 || records[index] !== undefined) return undefined;
    const request = show(objects, fallbackPrimary, `${WORK_ITEMS}/${workItemId}/work-item-request.md`);
    if (request === undefined || requestStatus(request) === 'withdrawn' || requestDecision(request) === 'rejected') return undefined;
    return entriesOfRequest(request, readItemState(root, workItemId));
  };
  requestWaits.prefetch(workItemIds.flatMap((workItemId: string) => ownRequestDependencies(workItemId) ?? []));

  for (const workItemId of workItemIds) {
    const base = `${WORK_ITEMS}/${workItemId}`;
    const record = readJson(objects, fallbackPrimary, `${base}/work-item.json`);
    const state = readItemState(root, workItemId);
    states.set(workItemId, state);
    const claim = claimOf.get(workItemId);
    // Priority from the primary branch: the work-item.json `priority`, or a request-only item's front matter.
    priorityRanks.set(workItemId, priorityRank(record?.priority));
    let push = (item: Json, condition?: Json) => {
      const result = { workItemId, ...item };
      // The needs-user condition this item is, for the `ask` list (WI-0311): the kind of the first rule below that gives
      // `needs-user`, else the one the caller names; a manual hold is no condition.
      let kind: string | undefined = result.stage === 'needs-user' ? condition?.kind : undefined;
      // A work item the user holds for manual handling (state script `hold`, WI-0178) is never started, whatever
      // stage it would otherwise be in; the hold comes first, so the user is not asked about it.
      if (state.hold) {
        const reason = typeof state.hold.reason === 'string' && state.hold.reason.length > 0 ? `: ${state.hold.reason}` : '';
        Object.assign(result, { stage: 'blocked', reason: `held for manual handling${reason}` });
        if (claim && !claim.stale) result.claimedBy = claim.agent;
      } else if (state.escalation) {
        // An escalated work item (state script `escalate`, WI-0272) is the user's question while every other work item is
        // dispatched as before; the user's decision removes the open escalation, and a rejection flags the item instead.
        Object.assign(result, openEscalation(state.escalation));
        kind = 'escalation';
      } else if (state.needsUser) {
        Object.assign(result, { stage: 'needs-user', reason: `flagged by ${state.needsUser.by ?? 'an agent'}: ${state.needsUser.reason ?? 'no reason recorded'}` });
        kind = 'flag';
      } else if (claim?.stale) {
        Object.assign(result, { stage: 'needs-user', reason: `stale claim: ${claim.agent} (${claim.stage}) was started ${claim.at} by an entry session that is gone` });
        kind = 'stale-claim';
      } else if (claim) {
        result.claimedBy = claim.agent;
      }
      // WI-0294: the planner and the implementer run on `haiku` for a work item whose score record rates complexity and
      // level of effort `routine` (the planning branch's record for a planner stage, the primary branch's for an
      // implementer stage), unless the upgrade model of an upgraded planner is already set.
      if (result.model === undefined && LOW_SCORE_STAGES.includes(result.stage)
        && lowScore(objects, result.stage.startsWith('plan') ? `refs/heads/${planningBranch(workItemId)}` : result.primaryBranch ?? fallbackPrimary, workItemId)) {
        result.model = LOW_SCORE_MODEL;
      }
      if (result.stage === 'needs-user') conditions.set(workItemId, { kind: kind ?? 'needs-user', findings: kind === condition?.kind ? condition?.findings : undefined });
      items.push(result);
    };

    if (record === undefined) {
      if (listNames(objects, fallbackPrimary, base).includes('work-item-request.md')) {
        const request = show(objects, fallbackPrimary, `${base}/work-item-request.md`);
        priorityRanks.set(workItemId, priorityRank(requestPriority(request)));
        // A withdrawn request will not be done: it is not planned, no agent is started for it, and it waits for nothing.
        if (requestStatus(request) === 'withdrawn') {
          push({ stage: 'other', reason: 'work item is withdrawn (request only)' });
          continue;
        }
        // A rejected request is never planned (stage.md, "Rejected"), whatever the acceptance setting is (WI-0267).
        const decision = requestDecision(request);
        if (decision === 'rejected') {
          push({ stage: 'other', reason: 'work item is rejected (request only)' });
          continue;
        }
        const declared: readonly string[] = requestDependencies(request);
        const waitsFor = entriesOfRequest(request, state);
        // A work item of this repository is ranked by its identifier, however the entry spells it.
        addWaits(waits, workItemId, waitsFor.map((entry) => repositories.normalize(entry)));
        // With the acceptance setting on, a request without a decision is checked before any dependency wait and before
        // planning (WI-0267): `accept`, or `blocked` while the guidelines it is checked against are missing or invalid.
        // A planning branch with planning commits counts as accepted; every other request is classified as before.
        if (config.acceptance === 'on' && decision === undefined && !planningHasBegun(objects, fallbackPrimary, workItemId)) {
          const guidelines = guidelinesState(objects, fallbackPrimary);
          if (guidelines === 'missing') push({ stage: 'blocked', reason: `${GUIDELINES_PATH} is missing on the primary branch (${fallbackPrimary}), so the request cannot be checked` });
          else if (guidelines === 'invalid') push({ stage: 'blocked', reason: `${GUIDELINES_PATH} on the primary branch (${fallbackPrimary}) does not validate, so the request cannot be checked` });
          else push({ stage: 'accept', reason: 'request awaits an acceptance decision (request only)' });
          continue;
        }
        const planning = classifyPlanning(objects, fallbackPrimary, workItemId, state, config);
        // A request is not planned while a work item it waits for has no work-item.json on the primary branch,
        // whatever that work item's status; a work-item.json on a planning branch does not count. Once each has
        // one the request is `plan` again; nothing is written when a wait ends.
        // A work item of another repository is waited for on that repository's primary branch (WI-0384).
        // A work item whose request records the decision `rejected` is named `<ID> (rejected)` in the reason (WI-0265).
        const named = (dependency: Json) => requestDecision(show(objects, fallbackPrimary, `${WORK_ITEMS}/${dependency}/work-item-request.md`)) === 'rejected' ? `${dependency} (rejected)` : dependency;
        const unplanned: string[] = [];
        const texts: string[] = [];
        const foreign: ForeignWait[] = [];
        for (const entry of planning.stage === 'plan' || planning.stage === 'score' ? waitsFor : []) {
          const wait = requestWaits.of(entry);
          if (wait === undefined) {
            const dependency = repositories.normalize(entry);
            if (readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${dependency}/work-item.json`) !== undefined) continue;
            unplanned.push(entry);
            texts.push(named(dependency));
            continue;
          }
          // A recorded wait on a work item that will never be planned ends: it is as if it were not recorded.
          if (wait.ended !== undefined && !declared.includes(entry)) continue;
          foreign.push(wait);
          if (wait.cause === null) continue;
          unplanned.push(entry);
          texts.push(foreignWaitText(wait));
        }
        if (unplanned.length === 0) {
          const note = releasedWaitNote(foreign);
          push(note === '' ? planning : { ...planning, reason: `${(planning as Json).reason}; ${note}` }, { kind: `strategy-round-limit:${(planning as Json).round}` });
          continue;
        }
        // A wait that cannot end by itself is the user's: a declared work item of another repository that will not be
        // planned, and a cycle of requests across repositories.
        const ended = foreign.filter((wait) => wait.ended !== undefined);
        const cycle = ended.length > 0 ? undefined : requestWaits.cycle(workItemId, ownRequestDependencies);
        if (ended.length > 0) {
          push({ stage: 'needs-user', reason: endedWaitReason(workItemId, ended), dependsOn: unplanned }, { kind: 'dependency-ended' });
        } else if (cycle !== undefined) {
          push({ stage: 'needs-user', reason: requestCycleReason(cycle), dependsOn: unplanned }, { kind: 'dependency-cycle' });
        } else {
          push({ stage: 'blocked', reason: `waits for planning of ${texts.join(', ')}`, dependsOn: unplanned });
        }
      }
      continue;
    }
    if (record === null) {
      push({ stage: 'needs-user', reason: 'work-item.json is not valid JSON on the primary branch' }, { kind: 'invalid-record' });
      continue;
    }
    const title = typeof record.title === 'string' ? record.title : undefined;
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    const pushItem = push;
    push = (item: Json, condition?: Json) => pushItem(primary === fallbackPrimary ? item : { ...item, primaryBranch: primary }, condition);
    if (record.status === 'complete') {
      completed.push(workItemId);
      continue;
    }
    // Every dependsOn entry naming a work item of this repository makes this work item wait on it, unless the record is
    // withdrawn or abandoned: such a record waits for nothing, so it raises no work item it depends on (WI-0308).
    if (record.status !== 'withdrawn' && record.status !== 'abandoned') {
      addWaits(waits, workItemId, (Array.isArray(record.dependsOn) ? record.dependsOn : []).flatMap((entry: Json) => {
        if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) return [entry];
        const dependency = context === undefined ? { kind: 'invalid' } : classifyDependency(entry, context);
        return dependency.kind === 'current' ? [dependency.workItemId] : [];
      }));
    }
    if (record.status !== 'planned' && record.status !== 'active') {
      push({ title, stage: 'other', reason: `status ${record.status} is outside the dispatch lifecycle` });
      continue;
    }
    const dependsOn = Array.isArray(record.dependsOn) ? record.dependsOn : [];
    const blocking = incompleteDependencies(objects, primary, record, context);
    const incomplete = blocking.map((dependency: Json) => dependency.entry);
    const reasons = blocking.map((dependency: Json) => dependency.text).join(', ');
    const branch = record.context?.branch?.name;
    const branchRef = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
    // An open scope request waits on its reviewer whatever else the branch shows: the implementer stopped for it.
    if (state.scopeRequest?.status === 'requested') {
      if (branchRef && refExists(objects, branchRef)) {
        const request = state.scopeRequest;
        push({ title, branch, stage: 'scope-request-review', scopeRequest: request, reason: `${request.by ?? 'an agent'} asks to add ${request.paths?.length ?? 0} path(s) to ${request.task}: ${request.reason ?? 'no reason recorded'}` });
      } else {
        push({ title, stage: 'needs-user', reason: `a scope request is open but the context branch ${branch ?? '(none declared)'} does not exist` }, { kind: 'scope-request-without-branch' });
      }
      continue;
    }
    // An open amendment request waits on its reviewer the same way, after an open scope request is reviewed.
    if (state.amendment?.status === 'requested') {
      if (branchRef && refExists(objects, branchRef)) {
        const request = state.amendment;
        const targets = Array.isArray(request.amendments) ? request.amendments.map((entry: Json) => entry.target).join(', ') : '';
        push({ title, branch, stage: 'amendment-review', amendment: request, reason: `${request.by ?? 'an agent'} asks to amend ${targets || 'its plan'}: ${request.reason ?? 'no reason recorded'}` });
      } else {
        push({ title, stage: 'needs-user', reason: `an amendment request is open but the context branch ${branch ?? '(none declared)'} does not exist` }, { kind: 'amendment-request-without-branch' });
      }
      continue;
    }
    // `git rev-list --count` would print 0 exactly when this list is empty; a failure counts as ahead.
    const commits = branchRef && refExists(objects, branchRef) ? branchCommits(objects, primary, branchRef) : '';
    if (commits === undefined || lines(commits).length > 0) {
      const classified = classifyBranch(objects, primary, workItemId, record, branchRef, state, config);
      if (classified.stage === 'rework' && incomplete.length > 0) {
        push({ title, branch, stage: 'blocked', reason: `rework waits on dependencies: ${reasons}`, dependsOn: incomplete });
      } else if (classified.stage === 'in-progress' && !claim) {
        push({ title, branch, stage: 'resume', reason: `${classified.reason}, and no agent holds the work item` });
      } else {
        push({ title, branch, ...classified }, classified.stage === 'needs-user'
          ? { kind: `review-round-limit:${classified.round}`, findings: openFindings(reviewState(objects, primary, workItemId, branchRef).review).blocking }
          : undefined);
      }
      continue;
    }
    // An active work item without branch commits was started (`work-item start` commits `active` to the
    // primary branch and creates the context branch there) and its implementer has not committed yet.
    if (record.status !== 'planned') {
      if (!branchRef || !refExists(objects, branchRef)) {
        push({ title, stage: 'needs-user', reason: `status is ${record.status} but its context branch ${branch ?? '(none declared)'} does not exist` }, { kind: 'missing-context-branch' });
      } else if (claim) {
        push({ title, stage: 'in-progress', reason: `status is ${record.status} with no branch commits` });
      } else {
        push({ title, branch, stage: 'resume', reason: `status is ${record.status} with no branch commits, and no agent holds the work item` });
      }
      continue;
    }
    if (incomplete.length > 0) {
      push({ title, stage: 'blocked', reason: `dependencies not complete: ${reasons}`, dependsOn: incomplete });
      continue;
    }
    push({ title, stage: 'implement', reason: dependsOn.length === 0 ? 'planned; no dependencies' : 'planned; dependencies complete' });
  }

  // Which items hold after an accepted re-review is decided before any hold changes a stage.
  const integrating = items.filter((item: Json) => item.stage === 'integrate');
  const accepted = acceptedReReviews(objects, fallbackPrimary, integrating, states);
  holdIntegrationsDuringReReview(root, fallbackPrimary, items, waits);
  holdIntegrationsAfterAcceptedReReview(root, fallbackPrimary, integrating, accepted, waits);
  holdIntegrationsWhilePrimaryFails(root, fallbackPrimary, items, attention);
  // The inbox is read once. The needs-user conditions are taken before any inbox hold changes a stage, so a work item held
  // by its own question keeps its condition (WI-0311).
  const inbox = readInbox(objects, fallbackPrimary);
  const itemConditions = items.filter((item: Json) => item.stage === 'needs-user').map((item: Json) => ({
    workItemId: item.workItemId, reason: item.reason, round: item.round, kind: conditions.get(item.workItemId)?.kind ?? 'needs-user', findings: conditions.get(item.workItemId)?.findings,
  }));
  const routed = routeAnsweredQuestions(inbox);
  holdForOpenQuestions(inbox, items);
  holdForAnsweredQuestions(routed.holds, items);
  const heldBranchLocks = branchLocks(root);
  refreshBranches(objects, items, states, heldBranchLocks);

  // Waiting sets and effective priorities, once every hold has set the stages; reported, never written.
  const ranking = waitingSets(items, waits, priorityRanks);
  for (const item of items) Object.assign(item, ranking.get(item.workItemId).fields);

  // Locks. A lock whose entry session is gone, or that outlived its purpose, needs the user.
  // The integrator lock is one lock per merge target: `locks.integrator` maps each merge target whose lock is held to
  // its owner record, `{}` when none is held.
  const locks: Record<string, Json> = { integrator: integratorLocks(root), mainCheckout: lockOwner(root, 'main-checkout'), steward: lockOwner(root, 'steward') };
  // The merge target of an integrator claim (WI-0262): the primary branch for a planning merge, else the
  // `context.mergeTarget.branch` of its work item's work-item.json on the primary branch, whatever that record's
  // status (a work item that merged is `complete` there and not among the items, while its integrator still runs),
  // and the primary branch when the record is missing or states none.
  const claimTarget = (claim: Json) => {
    if (claim.stage === 'plan-integrate' || !WORK_ITEM_ID.test(claim.workItemId)) return fallbackPrimary;
    const branch = readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${claim.workItemId}/work-item.json`)?.context?.mergeTarget?.branch;
    return options.primary ?? (typeof branch === 'string' && branch.length > 0 ? branch : fallbackPrimary);
  };
  const integratorClaims = claims.filter((claim: Json) => ROLE_OF_STAGE[claim.stage] === 'integrator').map((claim: Json) => ({ claim, target: claimTarget(claim) }));
  const staleLock = (name: Json, owner: Json, reason: Json, target?: Json) => attention.push({ kind: 'stale-lock', stage: 'needs-user', lock: name, ...(target !== undefined ? { target } : {}), owner, reason });
  for (const [target, owner] of Object.entries(locks.integrator) as [string, Json][]) {
    // The merge train (WI-0274) holds the integrator lock for the whole train and runs no integrator agent: its lock is
    // stale when its process is gone, and not stale for lack of a claim.
    if (owner.owner === lib().MERGE_TRAIN_OWNER) {
      if (isStale(owner, entry) || !isAlive(owner.pid)) {
        staleLock('integrator', owner, 'the integrator lock is held by the merge train, whose process is gone', target);
      }
      continue;
    }
    const running = integratorClaims.some((entryClaim: Json) => !entryClaim.claim.stale && entryClaim.target === target);
    if (isStale(owner, entry) || (entry !== null && !running)) {
      // With `staleLock` `release-integrator-when-clean` (WI-0324) the reason names each check of the main checkout that
      // failed and what it found, after today's reason; a lock whose checks all pass keeps today's reason until
      // `release-stale-integrator-locks` releases it. Under `needs-user` the reason is today's.
      const failedChecks: Json[] = config.staleLock === 'release-integrator-when-clean' ? lib().mainCheckoutFindings(root, target).failed : [];
      const reason = [HOLDER_GONE_REASON, ...failedChecks.map((check: Json) => check.message)].join('; ');
      staleLock('integrator', owner, reason, target);
    }
  }
  if (locks.mainCheckout) {
    const age = Date.now() - Date.parse(locks.mainCheckout.at ?? '');
    if (isStale(locks.mainCheckout, entry) || !(age < lib().MAIN_CHECKOUT_LOCK_MAX_AGE_MS)) {
      staleLock('main-checkout', locks.mainCheckout, 'the main-checkout lock should be held for seconds, and its holder is gone or it is over 15 minutes old');
    }
  }
  if (locks.steward && locks.steward.repository === root && isStale(locks.steward, entry)) {
    staleLock('steward', locks.steward, 'the steward lock was taken by an entry session of this repository that is gone');
  }
  // A branch lock (WI-0275) whose holder is gone: the refresher's process is dead, or its entry session has ended.
  for (const [workItemId, owner] of Object.entries<Json>(heldBranchLocks)) {
    if (!isBranchLockStale(owner, entry)) continue;
    attention.push({
      kind: 'stale-lock', stage: 'needs-user', lock: 'branch', workItemId, owner,
      reason: `the branch lock of ${workItemId} is held by ${owner.owner ?? 'an unknown holder'}, whose process or entry session is gone`,
    });
  }
  for (const claim of claims) {
    if (claim.stale && !items.some((item: Json) => item.workItemId === claim.workItemId)) {
      attention.push({ kind: 'stale-claim', stage: 'needs-user', workItemId: claim.workItemId, owner: claim, reason: `stale claim on ${claim.workItemId} by ${claim.agent}` });
    }
  }

  // Agents that do not work on one work item (WI-0175): the pseudo work items `steward` and `stability-improver`.
  // A needs-user flag on one stops its agent, as it stops a work item: no start entry below, and the user is asked.
  const flaggedAgents = new Set<string>();
  for (const pseudo of ['steward', 'stability-improver']) {
    const flag = readItemState(root, pseudo).needsUser;
    if (!flag) continue;
    flaggedAgents.add(pseudo);
    attention.push({ kind: 'flagged-agent', stage: 'needs-user', workItemId: pseudo, reason: `flagged by ${flag.by ?? 'an agent'}: ${flag.reason ?? 'no reason recorded'}` });
  }

  // Steward: due after `stewardEvery` work items completed on the primary branch since the last review.
  // The covered list is this repository's own steward state (stewardStateFile in sdlc-orchestrator-lib.mjs).
  const covered = stewardCovered(root);
  const uncovered = Array.isArray(covered) ? completed.filter((id: Json) => !covered.includes(id)) : [];
  const steward = { every: config.stewardEvery, baseline: Array.isArray(covered), completed: completed.length, completedSinceReview: uncovered, due: uncovered.length >= config.stewardEvery };
  if (!steward.baseline) attention.push({ kind: 'steward-baseline-missing', stage: 'info', reason: 'no steward baseline for this repository; scripts/launch.mjs creates one' });

  // Start list: caps, urgent caps, claims and locks applied.
  const running: Record<string, number> = {};
  for (const claim of claims) {
    const role = ROLE_OF_STAGE[claim.stage];
    if (role && role !== 'integrator') running[role] = (running[role] ?? 0) + 1;
  }
  // The integrator runs once per merge target (WI-0262): its running agents are counted per target, from the claims.
  const integratorsRunning = new Map<string, number>();
  for (const { target } of integratorClaims) integratorsRunning.set(target, (integratorsRunning.get(target) ?? 0) + 1);
  // Urgent caps (WI-0237). A role's running agents are its claims, of every priority, and the agents this list has
  // already started for it; no claim is labelled regular or reserve. A non-urgent candidate starts while they are
  // below caps[role], a candidate whose effectivePriority (computed above, in this classification) is urgent while
  // they are below caps[role] + urgentCaps[role], so urgent work fills the regular cap first and the reserve frees
  // first. A skipped candidate does not stop later ones. The integrator has no urgent cap. `capacity` reports, per
  // role with an urgent cap, the running count when classified and the urgent candidates held because both were full.
  const urgentCaps = effectiveUrgentCaps(config);
  const capacity = Object.fromEntries(Object.entries(urgentCaps).map(([role, reserved]: Json) => [role, { running: running[role] ?? 0, caps: config.caps[role], urgentCaps: reserved, held: [] }]));
  const start = [];
  // Waiting times are read only for candidates of the two integrator stages, once each.
  const waitingSince = new Map();
  const waited = (item: Json) => {
    if (!waitingSince.has(item.workItemId)) waitingSince.set(item.workItemId, tipAuthorTime(objects, item.branch));
    return waitingSince.get(item.workItemId);
  };
  const effectiveRank = (item: Json) => ranking.get(item.workItemId).effectiveRank;
  // WI-0231: the user's pauses of dispatching. A paused stage, or every stage while `all` is paused, is left out of
  // `start` before the caps apply, so its candidates take no slot and, for `integrate`, do not hold the planning
  // merges; `candidates` itself, which `counts` reports, keeps them. The pauses of a file that cannot be read in full
  // are the ones that can be read.
  const { pauses } = readPauses(root);
  const paused = (stage: string): boolean => pauses.some((pause: Json) => pause.stage === 'all' || pause.stage === stage);
  const candidates = items
    .filter((item: Json) => START_ORDER.includes(item.stage) && ROLE_OF_STAGE[item.stage] !== undefined && !claimOf.has(item.workItemId))
    .sort(compareStartCandidates(effectiveRank, waited));
  if (collected !== undefined) {
    collected.order = candidates.filter((item: Json) => item.stage === 'integrate').map((item: Json) => item.workItemId);
    collected.precedence = new Set(accepted.keys());
  }
  // The cap of a role: the integrator's is per merge target.
  const capOf = (role: Json) => (role === 'integrator' ? config.caps.integratorPerTarget : config.caps[role]);
  // The merge target of an integrator candidate: its work item's merge target, the primary branch for a planning merge.
  const targetOf = (item: Json) => (item.stage === 'plan-integrate' ? fallbackPrimary : item.primaryBranch ?? fallbackPrimary);
  const runningOf = (item: Json, role: Json) => (role === 'integrator' ? integratorsRunning.get(targetOf(item)) ?? 0 : running[role] ?? 0);
  // Whether a candidate's cap, urgent cap and locks let it start while its role (for the integrator: its merge target) runs `count` agents.
  const capAllows = (item: Json, role: Json, count: Json) => count < capOf(role) + (ranking.get(item.workItemId).fields.effectivePriority === 'urgent' ? urgentCaps[role] ?? 0 : 0);
  const locksAllow = (item: Json, role: Json) => role !== 'integrator' || !(locks.integrator[targetOf(item)] || locks.mainCheckout?.owner === REQUEST_FILER);
  // WI-0251, per merge target: while an `integrate` candidate can start, no `plan-integrate` candidate of the same
  // merge target does. Every planning merge stays a candidate, so the counts still report it.
  const startable = candidates.filter((item: Json) => !paused(item.stage));
  const integrationCanStart = new Set(startable
    .filter((item: Json) => item.stage === 'integrate' && capAllows(item, 'integrator', runningOf(item, 'integrator')) && locksAllow(item, 'integrator'))
    .map(targetOf));
  // WI-0274: while the merge train runs, an `integrate` item of the primary branch starts the integrator only when the
  // train's latest pass left it at its current branch tip and the primary branch is at the tip that pass recorded; the
  // train merges every other one. Such an item keeps its stage and still counts above as an integration that can start.
  // WI-0293: the same holds for a `plan-integrate` item, whose branch is its planning branch.
  const train = liveMergeTrain(root);
  const trainPrimaryTip = train === undefined ? undefined : objects.run(['rev-parse', '--verify', '--quiet', `refs/heads/${fallbackPrimary}`])?.trim();
  const trainLeft = (item: Json) => {
    if (train.primaryBranch !== fallbackPrimary || train.primaryTip !== trainPrimaryTip || !Array.isArray(train.left)) return false;
    const tip = objects.run(['rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}`])?.trim();
    return tip !== undefined && train.left.some((entry: Json) => entry?.workItemId === item.workItemId && entry.tip === tip);
  };
  for (const item of startable) {
    const role = ROLE_OF_STAGE[item.stage];
    const count = runningOf(item, role);
    const urgent = ranking.get(item.workItemId).fields.effectivePriority === 'urgent';
    if (!capAllows(item, role, count)) {
      if (urgent) capacity[role]?.held.push(item.workItemId);
      continue;
    }
    if (!locksAllow(item, role)) continue;
    if (train !== undefined && INTEGRATOR_STAGES.includes(item.stage) && targetOf(item) === fallbackPrimary && !trainLeft(item)) continue;
    if (item.stage === 'plan-integrate' && integrationCanStart.has(targetOf(item))) continue;
    if (role === 'integrator') integratorsRunning.set(targetOf(item), count + 1);
    else running[role] = count + 1;
    start.push({
      workItemId: item.workItemId, stage: item.stage, agent: AGENT_OF_STAGE[item.stage] ?? AGENT_OF_ROLE[role], ...(item.round !== undefined ? { round: item.round } : {}),
      ...(item.model ? { model: item.model } : {}), capacity: count < capOf(role) ? 'regular' : 'reserve',
      prompt: buildPrompt(root, item.primaryBranch ?? fallbackPrimary, item, states.get(item.workItemId), questionsLine(routed.continues, item.workItemId)),
      ...ranking.get(item.workItemId).fields,
    });
  }
  if (steward.due && !locks.steward && !claimOf.has('steward') && !paused('steward') && !flaggedAgents.has('steward')) {
    start.push({
      workItemId: 'steward', stage: 'steward', agent: AGENT_OF_ROLE.steward,
      prompt: [`Repository: ${root}`, `Primary branch: ${fallbackPrimary}`, 'Stage: steward', `Completed since the last review: ${uncovered.join(', ')}`].join('\n'),
    });
  }
  // Stability improver: due after `stabilityImproverEvery` work items completed on the primary branch that
  // its coverage record (in this repository's Git common directory) does not cover. No record, no start:
  // scripts/launch.mjs records the baseline.
  const coverage = readStabilityCoverage(root);
  const notReviewed = coverage ? completed.filter((id: Json) => !coverage.covered.includes(id)) : [];
  if (coverage && notReviewed.length >= config.stabilityImproverEvery && !claimOf.has('stability-improver') && !paused('stability-improver') && !flaggedAgents.has('stability-improver')) {
    start.push({
      workItemId: 'stability-improver', stage: 'stability-improver', agent: AGENT_OF_ROLE.stabilityImprover,
      prompt: [`Repository: ${root}`, `Primary branch: ${fallbackPrimary}`, 'Stage: stability-improver', `Completed since the last review: ${notReviewed.join(', ')}`].join('\n'),
    });
  }

  const counts: Record<string, Json> = {};
  for (const item of items) counts[item.stage] = (counts[item.stage] ?? 0) + 1;
  const requests = pendingRequests(root);
  counts['requires-approval'] = requests.length;
  // Startable: the start candidates (start-order stages that have a role and that no claim holds), whether or not a cap lets them start.
  const byEffectivePriority = (list: Json) => Object.fromEntries(PRIORITIES.map((priority: Json) => [priority, list.filter((item: Json) => item.effectivePriority === priority).length]));
  counts.byEffectivePriority = { startable: byEffectivePriority(candidates), blocked: byEffectivePriority(items.filter((item: Json) => item.stage === 'blocked')) };
  // The needs-user conditions as questions to ask, and the open questions whose condition is gone (rule 4 of "Dispatching").
  // A question with a condition's key that is open or answered suppresses the condition's entry; a resolved or withdrawn
  // one does not. A condition counts as reported whether or not it is suppressed.
  const reported = needsUserConditions(itemConditions, attention, fallbackPrimary, (id: Json) => ranking.get(id)?.fields.priority);
  const keyed = (state: Json[]) => new Set(inbox.filter(({ entry }: Json) => state.includes(entry.state) && typeof entry.key === 'string').map(({ entry }: Json) => entry.key));
  const asked = keyed(['open', 'answered']);
  const reportedKeys = new Set(reported.map((entry: Json) => entry.key));
  const ask = reported.filter((entry: Json) => !asked.has(entry.key));
  const withdraw = inbox
    .filter(({ entry }: Json) => entry.state === 'open' && typeof entry.key === 'string' && entry.key.startsWith('needs-user:') && !reportedKeys.has(entry.key))
    .map(({ questionId, entry }: Json) => ({ questionId, key: entry.key, reason: `the condition ${entry.key} is no longer reported by the classification` }));
  const questions = inbox
    .filter(({ entry }: Json) => QUESTION_STATES.includes(entry.state))
    .map(({ questionId, entry }: Json) => ({ questionId, state: entry.state }));
  return {
    schema: WORK_ITEM_DISPATCH_AGENTS_SCHEMA,
    repository: root,
    primaryBranch: fallbackPrimary,
    entry,
    caps: config.caps,
    urgentCaps,
    capacity,
    locks,
    claims,
    steward,
    counts,
    attention,
    items,
    start,
    completed,
    requests,
    pauses,
    ask,
    carryOut: routed.carryOut,
    withdraw,
    questions,
  };
}