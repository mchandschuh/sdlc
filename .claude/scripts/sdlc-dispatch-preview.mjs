#!/usr/bin/env node
// Interim dispatch classifier for sdlc-claude-entry.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-dispatch-preview.mjs [--repository <path>] [--primary <branch>]
//
// Classifies every work item of one repository into the stage that needs an agent next, then applies the
// configured caps, the urgent caps, the claims and the locks to produce `start`: the exact agents the
// dispatcher starts now, each with its complete prompt. The dispatcher decides nothing.
//
// Work-item facts come only from committed Git objects (the primary branch, each planning branch and each
// context branch), never from a working tree, so another agent's uncommitted edits never change the
// result. Facts Git cannot carry (claims, locks, flags, upgrade and send-back requests, planning waits) come from
// the orchestrator state in the Git common directory; see sdlc-orchestrator-lib.mjs.
// The one exception to reading committed objects only: the request drafts awaiting approval (WI-0232) are
// read from the working tree of the repository's main checkout, under the Git-ignored
// .claude/.scratch/sdlc-work-item-new/requires-approval/, because drafts are never committed. They are
// reported as `counts["requires-approval"]` and `requests`, and change no stage and no start entry.
// Strategy-review rounds and verdicts are committed on the planning branch and read from there.
// The human-questions inbox (.docs/human-questions/HQ-####.json, designed in .docs/human-questions-design.md by
// WI-0123) is read from the primary branch's committed tree too: an open blocking question holds the work items
// in its `blocks` (WI-0173, holdForOpenQuestions).
//
// Committed records, task lists and branch existence are read with a few `git cat-file --batch` processes
// per classification (CommittedObjects), and each history query runs once per classification. Nothing read
// from Git is kept after the exported call returns, so every call sees the repository as it is then.
//
// Configuration: each classification first applies a change of the orchestrator configuration file to the
// running session (reloadConfig): a valid change is stored and logged as a `config-changed` event; an
// invalid file leaves the last valid configuration in force and is reported as a `config-invalid`
// attention entry. A configuration passed in by the caller is used as given.
//
// It is replaced by `sdlc work-item dispatch --json` once that command is registered.

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import YAML from 'yaml';
import {
  effectiveUrgentCaps, entryOwner, git, integratorLocks, isStale, listClaims, listRequestDrafts, loadConfig, lockOwner, MAIN_CHECKOUT_LOCK_MAX_AGE_MS, readItemState,
  readJsonFile, readPrimaryGates, readRequestDraft, readStabilityCoverage, reloadConfig, repositoryRoot, requestDraftDirectory, SDLC_ROOT, stewardCovered, withCommonDirectoryMemo,
} from './sdlc-orchestrator-lib.mjs';

export const DISPATCH_PREVIEW_SCHEMA = 'sdlc-claude-entry/dispatch-preview/v2';
export const ACTIONABLE_STAGES = ['plan-integrate', 'integrate', 'review', 'strategy-review', 'scope-request-review', 'amendment-review', 'rework', 'resume', 'implement', 'plan-revise', 'plan', 'steward', 'stability-improver', 'needs-user'];
const WORK_ITEMS = '.docs/work-items';
// The human-questions inbox of .docs/human-questions-design.md (WI-0123): one committed `<question id>.json` per question.
const HUMAN_QUESTIONS = '.docs/human-questions';
const QUESTION_FILE = /^(HQ-[0-9]{4,})\.json$/u;
export const STRATEGY_REVIEWS = 'strategy-review';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
// The global work-item reference form a work-item/v4 dependsOn entry may take, as src/core/work-item-dependencies.ts
// defines it: the path names a work item and the selector names the work-item.json definition of the same work item.
const GLOBAL_WORK_ITEM = /^sdlc:\/\/repo\/((?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+)\/([A-Z]{1,10}-[0-9]+)#work-item\.json%23work-item\/([A-Z]{1,10}-[0-9]+)$/u;

// Start order (WI-0233, after WI-0188), the same for every role:
// 1. effective priority (urgent, high, medium, low, nit): the highest priority among the work item and every
//    open work item that transitively waits on it (its `unblocks`), each priority as WI-0072 defines it,
//    `medium` when none is stated;
// 2. unblocks weight, higher first: the sum of the own priority weights of its `unblocks` (nit 0, low 1,
//    medium 2, high 3, urgent 4), so one urgent waiter outranks three low ones;
// 3. unblocks count, higher first, so a work item that unblocks only nit work still ranks above one that
//    unblocks nothing;
// 4. the stage order below, which finishes what is closest to done first so worktrees and caps are freed
//    early. The two integrator stages, `plan-integrate` and `integrate`, share the first place;
// 5. only between two work items of these integrator stages that are equal in the four keys above, the one
//    that has waited longest starts first: it waits since the author date of the commit at the tip of the
//    branch the integrator lands (the planning branch for `plan-integrate`, the context branch for
//    `integrate`);
// 6. the work-item id.
// One integrator per merge target serves both integrator stages of that target, and an integration is what
// completes a work item, so the keys above do not decide between the two stages (WI-0251): the start list gives
// the integrator slot of a merge target to an `integrate` candidate of it whenever one can start, whatever the
// keys above say of the `plan-integrate` candidates, and starts a `plan-integrate` candidate (merge target: the
// primary branch) only when no `integrate` candidate of the primary branch can. The merge target of an
// `integrate` candidate is its work item's `context.mergeTarget.branch`; the integrator lock of each merge
// target is its own, and integrators of different merge targets run together. Within each of the two stages
// the keys above decide: planning merges that keep arriving cannot keep an integration from starting, and the
// planning merges start in that order once no integration can.
// A work item waits on another when its work-item.json `dependsOn` names it, while it is request-only when its
// request's front-matter `dependsOn` or its recorded planning wait names it, and when a re-review hold keeps it
// `blocked` for the other. The values are computed for each classification and never written into a record.
const START_ORDER = ['plan-integrate', 'integrate', 'review', 'strategy-review', 'scope-request-review', 'amendment-review', 'rework', 'resume', 'implement', 'plan-revise', 'plan'];
const INTEGRATOR_STAGES = ['plan-integrate', 'integrate'];
// The work-item priorities of src/core/work-item-request.ts (REQUEST_PRIORITIES), highest first.
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'];
const DEFAULT_PRIORITY = 'medium';
const ROLE_OF_STAGE = {
  plan: 'planner', 'plan-revise': 'planner', 'strategy-review': 'strategyReviewer',
  implement: 'implementer', rework: 'implementer', resume: 'implementer',
  review: 'reviewer', 'scope-request-review': 'scopeRequestReviewer', 'amendment-review': 'reviewer', integrate: 'integrator', 'plan-integrate': 'integrator',
  steward: 'steward', 'stability-improver': 'stabilityImprover',
};
const AGENT_OF_ROLE = {
  planner: 'sdlc-planner', strategyReviewer: 'sdlc-strategy-reviewer', implementer: 'sdlc-implementer',
  reviewer: 'sdlc-reviewer', scopeRequestReviewer: 'sdlc-scope-request-reviewer', integrator: 'sdlc-integrator',
  steward: 'sdlc-steward', stabilityImprover: 'sdlc-stability-improver',
};

export function planningBranch(workItemId) {
  return `${workItemId}-planning`;
}

function lines(output) {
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
  constructor(root) {
    this.root = root;
    this.objects = new Map();
    this.outputs = new Map();
  }

  prefetch(names) {
    const wanted = [...new Set(names)].filter((name) => typeof name === 'string' && BATCHABLE_NAME.test(name) && !this.objects.has(name));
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
  object(name) {
    this.prefetch([name]);
    return this.objects.get(name);
  }

  run(args) {
    const key = JSON.stringify(args);
    if (!this.outputs.has(key)) this.outputs.set(key, git(this.root, args));
    return this.outputs.get(key);
  }

  show(ref, path) {
    const object = this.object(`${ref}:${path}`);
    if (object === null) return undefined;
    if (object?.type === 'blob') return object.data.toString('utf8');
    return this.run(['show', `${ref}:${path}`]);
  }

  listNames(ref, directory) {
    const object = this.object(`${ref}:${directory}`);
    if (object === null) return [];
    const names = object?.type === 'tree' ? treeNames(object.data, object.idBytes) : undefined;
    return names ?? lines(this.run(['ls-tree', '--name-only', `${ref}:${directory}`]));
  }

  refExists(ref) {
    const object = this.object(`${ref}^{commit}`);
    if (object === null) return false;
    if (object?.type === 'commit') return true;
    return this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== undefined;
  }

  exists(name) {
    const object = this.object(name);
    if (object !== undefined) return object !== null;
    return this.run(['cat-file', '-e', name]) !== undefined;
  }
}

/**
 * Entry names of a raw tree object, in tree order, as `git ls-tree --name-only` prints them; undefined when a
 * name holds a byte ls-tree may quote (control characters, `"`, `\\`, non-ASCII), so the caller runs ls-tree.
 */
function treeNames(data, idBytes) {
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
function prefetchSafely(objects, names) {
  try {
    objects.prefetch(names());
  } catch {
    // ignored: the reads below run the single commands
  }
}

const TASK_FILE = /\.(?:ya?ml|json)$/u;

/** The object names of the task files of `workItemId` at `ref`, as `tasksAt` reads them. */
function taskFileNames(objects, ref, workItemId) {
  const directory = `${WORK_ITEMS}/${workItemId}/steps`;
  return objects.listNames(ref, directory).filter((name) => TASK_FILE.test(name)).map((name) => `${ref}:${directory}/${name}`);
}

/** Reads the task lists of `[ref, workItemId]` pairs, then every task file in them, with two batches. */
function prefetchTasks(objects, pairs) {
  prefetchSafely(objects, () => pairs.map(([ref, workItemId]) => `${ref}:${WORK_ITEMS}/${workItemId}/steps`));
  prefetchSafely(objects, () => pairs.flatMap(([ref, workItemId]) => taskFileNames(objects, ref, workItemId)));
}

/**
 * Reads what `classifyRepository` reads from committed objects for `workItemIds` with three batches: the
 * records on the primary branch, then the dependencies, context and planning branches they name, then the
 * task files of those branches and the newest strategy-review findings.
 */
function prefetchRecords(objects, options, fallbackPrimary, workItemIds) {
  prefetchSafely(objects, () => workItemIds.flatMap((id) => [`${fallbackPrimary}:${WORK_ITEMS}/${id}/work-item.json`, `${fallbackPrimary}:${WORK_ITEMS}/${id}`]));
  const branches = [];
  const planning = [];
  prefetchSafely(objects, () => workItemIds.flatMap((id) => {
    const base = `${WORK_ITEMS}/${id}`;
    const record = readJson(objects, fallbackPrimary, `${base}/work-item.json`);
    if (record === undefined) {
      const ref = `refs/heads/${planningBranch(id)}`;
      planning.push([ref, `${base}/${STRATEGY_REVIEWS}`]);
      return [`${ref}^{commit}`, `${ref}:${base}/${STRATEGY_REVIEWS}`];
    }
    if (record === null || record.status === 'complete') return [];
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    // Only bare IDs name a path here; a global reference to this repository is read once it is classified.
    const dependencies = (Array.isArray(record.dependsOn) ? record.dependsOn : [])
      .filter((dependency) => typeof dependency === 'string' && WORK_ITEM_ID.test(dependency))
      .map((dependency) => `${primary}:${WORK_ITEMS}/${dependency}/work-item.json`);
    const name = record.context?.branch?.name;
    if (typeof name !== 'string') return dependencies;
    const ref = `refs/heads/${name}`;
    branches.push([ref, id]);
    return [...dependencies, `${ref}^{commit}`, `${ref}:${base}/work-item.json`, `${ref}:${base}/steps`];
  }));
  prefetchSafely(objects, () => [
    ...branches.flatMap(([ref, id]) => taskFileNames(objects, ref, id)),
    ...planning.flatMap(([ref, directory]) => {
      const round = Math.max(0, ...objects.listNames(ref, directory).map((name) => Number(/^round-([0-9]+)\.json$/u.exec(name)?.[1] ?? 0)));
      return round > 0 ? [`${ref}:${directory}/round-${round}.json`] : [];
    }),
  ]);
}

function refExists(objects, ref) {
  return objects.refExists(ref);
}

function show(objects, ref, path) {
  return objects.show(ref, path);
}

function listNames(objects, ref, directory) {
  return objects.listNames(ref, directory);
}

function readJson(objects, ref, path) {
  const text = show(objects, ref, path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * One dependsOn entry classified as src/core/work-item-dependencies.ts classifies it: `current` for a bare ID or a
 * global work-item reference whose percent-decoded repository ID is `currentRepositoryId`, `foreign` for one naming
 * another repository, and `invalid` for any other value, including a repository segment that does not decode.
 */
function classifyDependency(entry, currentRepositoryId) {
  if (typeof entry !== 'string') return { kind: 'invalid' };
  if (WORK_ITEM_ID.test(entry)) return { kind: 'current', workItemId: entry };
  const match = GLOBAL_WORK_ITEM.exec(entry);
  if (!match || match[2] !== match[3]) return { kind: 'invalid' };
  let repositoryId;
  try {
    repositoryId = decodeURIComponent(match[1]);
  } catch {
    return { kind: 'invalid' };
  }
  return { kind: repositoryId === currentRepositoryId ? 'current' : 'foreign', repositoryId, workItemId: match[2] };
}

/**
 * The repository ID of the repository at `root`, as `repositoryIdentifier` of src/core/global-reference.ts computes
 * it: the normalized origin URL, otherwise `local/<basename of root>`. One local git process.
 */
function repositoryIdentifier(root) {
  const origin = git(root, ['config', '--get', 'remote.origin.url'])?.trim();
  if (origin) {
    const normalized = origin
      .replace(/^[a-z]+:\/\//u, '')
      .replace(/^git@/u, '')
      .replace(/^[^:]+:/u, (prefix) => prefix.slice(0, -1) + '/')
      .replace(/\.git$/u, '')
      .replace(/^\/+|\/+$/gu, '');
    if (normalized) return normalized;
  }
  return `local/${basename(root)}`;
}

/**
 * The `repositories` registry of the sdlc configuration, read at call time from the files the CLI's configuration
 * resolution reads, later files taking precedence: the package's .config/config.json, $HOME/.sdlc/config.json, and
 * config.json in the directory SDLC_CONFIG names. A file that is missing or not valid JSON adds nothing, and so does
 * an entry whose path is not an absolute path string. Entries keep the order the merged configuration gives them.
 */
function sdlcRepositories() {
  const files = [join(SDLC_ROOT, '.config', 'config.json'), join(homedir(), '.sdlc', 'config.json')];
  if (process.env.SDLC_CONFIG) files.push(join(process.env.SDLC_CONFIG, 'config.json'));
  const registry = {};
  for (const file of files) {
    const repositories = readJsonFile(file)?.repositories;
    if (typeof repositories !== 'object' || repositories === null || Array.isArray(repositories)) continue;
    for (const [name, path] of Object.entries(repositories)) {
      if (typeof path === 'string' && path.startsWith('/')) registry[name] = path;
    }
  }
  return Object.entries(registry);
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reads the work items `wanted` names (repository ID to work-item IDs) from the registered checkouts of other
 * repositories, as the CLI's ForeignWorkItemReader finds them: the first registered checkout, in registry order, that
 * is an existing directory and whose repository ID matches; its primary branch is master when it exists, otherwise
 * main. Each repository costs one git process per registered checkout whose ID is computed and one `git cat-file
 * --batch` for the branch choice and every record, whatever the number of work items; nothing is fetched. Returns the
 * cause each work item blocks with, by the JSON key of [repository ID, work-item ID]; undefined when it is complete.
 */
function foreignCauses(wanted) {
  const causes = new Map();
  if (wanted.size === 0) return causes;
  const registry = sdlcRepositories();
  const identifiers = new Map();
  const identifierOf = (root) => {
    if (!identifiers.has(root)) identifiers.set(root, repositoryIdentifier(root));
    return identifiers.get(root);
  };
  for (const [repositoryId, workItemIds] of wanted) {
    const key = (workItemId) => JSON.stringify([repositoryId, workItemId]);
    const checkout = registry.find(([, root]) => isDirectory(root) && identifierOf(root) === repositoryId)?.[1];
    if (checkout === undefined) {
      for (const workItemId of workItemIds) causes.set(key(workItemId), 'repository unavailable');
      continue;
    }
    const objects = new CommittedObjects(checkout);
    const files = (ref) => [...workItemIds].flatMap((workItemId) => [`${ref}:${WORK_ITEMS}/${workItemId}/work-item.json`, `${ref}:${WORK_ITEMS}/${workItemId}/work-item-request.md`]);
    prefetchSafely(objects, () => ['refs/heads/master^{commit}', 'refs/heads/main^{commit}', ...files('refs/heads/master'), ...files('refs/heads/main')]);
    const branch = ['master', 'main'].find((name) => refExists(objects, `refs/heads/${name}`));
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
function evaluatedEntries(record) {
  return (record?.status === 'planned' || record?.status === 'active') && Array.isArray(record.dependsOn) ? record.dependsOn : [];
}

/**
 * What the dependsOn entries of the classified records need beyond the primary branch, or undefined when every entry
 * is a bare ID: then the registry is not read and no repository ID is computed.
 */
function dependencyContext(root, records) {
  const entries = records.flatMap(evaluatedEntries);
  if (entries.every((entry) => typeof entry === 'string' && WORK_ITEM_ID.test(entry))) return undefined;
  const currentRepositoryId = repositoryIdentifier(root);
  const wanted = new Map();
  for (const entry of entries) {
    const dependency = classifyDependency(entry, currentRepositoryId);
    if (dependency.kind !== 'foreign') continue;
    if (!wanted.has(dependency.repositoryId)) wanted.set(dependency.repositoryId, new Set());
    wanted.get(dependency.repositoryId).add(dependency.workItemId);
  }
  return { currentRepositoryId, foreign: foreignCauses(wanted) };
}

/**
 * The dependsOn entries of `record` that are not complete, as declared, each with the reason text it adds. A bare ID
 * is read from `primary` as before and adds only itself; every other entry is classified first, never used as a path,
 * and adds `<entry> (<cause>)`: a global reference to the current repository is read from `primary` as its bare ID,
 * one to another repository from the dependency context, and anything else is invalid.
 */
function incompleteDependencies(objects, primary, record, context) {
  const incomplete = [];
  for (const entry of evaluatedEntries(record)) {
    if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) {
      if (readJson(objects, primary, `${WORK_ITEMS}/${entry}/work-item.json`)?.status !== 'complete') incomplete.push({ entry, text: entry });
      continue;
    }
    const declared = typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry);
    const dependency = context === undefined ? { kind: 'invalid' } : classifyDependency(entry, context.currentRepositoryId);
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
    if (cause !== undefined) incomplete.push({ entry: declared, text: `${declared} (${cause})` });
  }
  return incomplete;
}

/** The rank of a priority, 0 for `urgent` through 4 for `nit`; anything else ranks as `medium`. */
function priorityRank(priority) {
  return PRIORITIES.indexOf(PRIORITIES.includes(priority) ? priority : DEFAULT_PRIORITY);
}

/** The weight a waiting work item adds to the unblocks weight of the work items it waits on: urgent 4 through nit 0. */
function priorityWeight(rank) {
  return PRIORITIES.length - 1 - rank;
}

function compareIds(left, right) {
  return left.localeCompare(right, 'en', { numeric: true });
}

/** Adds `targets` to the work items `waiter` waits on, keeping the first occurrence of each. */
function addWaits(waits, waiter, targets) {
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
function waitingSets(items, waits, ranks) {
  const open = new Set(items.map((item) => item.workItemId));
  const waiters = new Map();
  for (const [waiter, targets] of waits) {
    if (!open.has(waiter)) continue;
    for (const target of targets) {
      if (target === waiter || !open.has(target)) continue;
      if (!waiters.has(target)) waiters.set(target, new Set());
      waiters.get(target).add(waiter);
    }
  }
  const rankOf = (id) => ranks.get(id) ?? priorityRank(undefined);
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
        unblocks, unblocksCount: unblocks.length, unblocksWeight: unblocks.reduce((sum, waiter) => sum + priorityWeight(rankOf(waiter)), 0),
      },
    });
  }
  return sets;
}

/**
 * The work items a request-only work item's recorded planning wait names (`wait-planning` of
 * sdlc-orchestrator-state.mjs), in the order recorded; a state without one, or a malformed one, names none.
 */
function recordedPlanningWait(state) {
  const on = state?.planningWait?.on;
  return Array.isArray(on) ? on.filter((id) => typeof id === 'string' && WORK_ITEM_ID.test(id)) : [];
}

/**
 * The place of a stage in the start order: the two integrator stages share the first place. Which of the two
 * starts is not decided here: the start list starts a `plan-integrate` candidate only when no `integrate`
 * candidate can start (WI-0251).
 */
function startPlace(stage) {
  return INTEGRATOR_STAGES.includes(stage) ? 0 : START_ORDER.indexOf(stage);
}

const AUTHOR_LINE = /^author .* ([0-9]+) [+-][0-9]{4}$/mu;
const EPOCH_SECONDS = /^[0-9]+$/u;

/**
 * The author date, in seconds since the epoch, of the commit at the tip of `branch`, read from the committed
 * commit object; Infinity when it cannot be read, so such a work item starts after every dated one.
 */
function tipAuthorTime(objects, branch) {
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

function compareNumbers(left, right) {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * The front-matter `priority` of a work-item-request.md (WI-0072): a first line `---`, a YAML mapping, and a
 * closing `---` line. A `# Title` document, an unclosed block, or invalid YAML has none.
 */
function requestPriority(text) {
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
function validAcceptance(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!ACCEPTANCE_KEYS.every((key) => keys.includes(key)) || !keys.every((key) => key === 'clauses' || ACCEPTANCE_KEYS.includes(key))) return false;
  if (value.decision !== 'accepted' && value.decision !== 'rejected') return false;
  if (typeof value.reason !== 'string' || !/\S/u.test(value.reason)) return false;
  if (value.guidelinesVersion !== null && !(Number.isInteger(value.guidelinesVersion) && value.guidelinesVersion >= 1)) return false;
  if (typeof value.decidedBy !== 'string' || !REQUEST_TITLE.test(value.decidedBy)) return false;
  if (typeof value.decidedAt !== 'string' || !ACCEPTANCE_TIMESTAMP.test(value.decidedAt)) return false;
  if (!('clauses' in value)) return true;
  const clauses = value.clauses;
  return Array.isArray(clauses) && clauses.length > 0
    && clauses.every((clause, index) => typeof clause === 'string' && REQUEST_TITLE.test(clause) && clauses.indexOf(clause) === index);
}

/**
 * The front matter of a work-item-request.md as parseRequestDocument of src/core/work-item-request.ts reads it: a
 * front matter holding a valid `title` and `priority`, optionally `authoredBy` and `fromRepository` (WI-0150), each a
 * non-empty single-line string, a `dependsOn` that is a sequence of distinct bare work-item identifiers (WI-0156),
 * `status: withdrawn` (WI-0143), and an `acceptance` mapping that follows the rule (WI-0265), and no other key.
 * A `# Title` document and a document that breaks the rule have none (undefined).
 */
function requestFrontMatter(text) {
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
  if (!REQUEST_KEYS.every((key) => keys.includes(key)) || !keys.every((key) => REQUEST_KEYS.includes(key) || OPTIONAL_REQUEST_KEYS.includes(key))) return undefined;
  if (typeof value.title !== 'string' || !REQUEST_TITLE.test(value.title) || !PRIORITIES.includes(value.priority)) return undefined;
  if (!REQUEST_ORIGIN_KEYS.every((key) => !(key in value) || (typeof value[key] === 'string' && REQUEST_TITLE.test(value[key])))) return undefined;
  if ('status' in value && value.status !== 'withdrawn') return undefined;
  if ('acceptance' in value && !validAcceptance(value.acceptance)) return undefined;
  if ('dependsOn' in value) {
    const declared = value.dependsOn;
    if (!Array.isArray(declared)) return undefined;
    if (!declared.every((entry, index) => typeof entry === 'string' && WORK_ITEM_ID.test(entry) && declared.indexOf(entry) === index)) return undefined;
  }
  return value;
}

/**
 * The work items a work-item-request.md declares in its front-matter `dependsOn` (WI-0156), in declaration order, as
 * requestFrontMatter reads it. A request without the key, a `# Title` document, and a document that breaks the rule
 * declare nothing.
 */
function requestDependencies(text) {
  return requestFrontMatter(text)?.dependsOn ?? [];
}

/**
 * The decision (`accepted` or `rejected`) of the front-matter `acceptance` mapping of a work-item-request.md
 * (WI-0265), as requestFrontMatter reads it; undefined for a request without the mapping, a `# Title` document, and a
 * document that breaks the rule.
 */
function requestDecision(text) {
  return requestFrontMatter(text)?.acceptance?.decision;
}

/**
 * The front-matter `status` of a work-item-request.md (WI-0143): `withdrawn` when the work item will not be
 * done. A `# Title` document, an unclosed block, invalid YAML, or a front matter without the key has none.
 */
function requestStatus(text) {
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
function tasksAt(objects, ref, workItemId) {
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
function commitOrder(objects, primary, branch) {
  const order = new Map();
  lines(branchCommits(objects, primary, branch)).forEach((sha, index) => order.set(sha, index));
  return order;
}

/** `git rev-list --reverse <primary>..<branch>`: one line per commit, undefined when git fails. */
function branchCommits(objects, primary, branch) {
  return objects.run(['rev-list', '--reverse', `${primary}..${branch}`]);
}

function commitsTouching(objects, primary, branch, paths) {
  if (paths.length === 0) return new Set();
  return new Set(lines(objects.run(['log', '--format=%H', `${primary}..${branch}`, '--', ...paths])));
}

/** `changes-requested`, `changes_requested` and `Changes Requested` are the same decision. */
function normalizeDecision(decision) {
  return typeof decision === 'string' ? decision.trim().toLowerCase().replace(/[\s-]+/gu, '_') : undefined;
}

/**
 * Review history of a context branch. A round is a run of review commits: a second commit in the same
 * round, or a re-review after merging the primary branch, does not start a new round. Only an
 * implementation commit in between does.
 */
function reviewHistory(order, implementationCommits, reviewCommits) {
  let rounds = 0;
  let implementedSinceReview = true;
  let last;
  let lastReview;
  for (const sha of order.keys()) {
    if (reviewCommits.has(sha)) {
      // A commit that touches both records is the reviewer completing the tasks: a review commit.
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
function reReviewFiles(objects, primary, branch, lastReview, request, reviewCommits) {
  if (request?.tip && Array.isArray(request.files) && request.files.length > 0) {
    const onBranch = objects.run(['merge-base', '--is-ancestor', request.tip, branch]) !== undefined;
    const reviewedSince = onBranch && lines(objects.run(['rev-list', `${request.tip}..${branch}`])).some((sha) => reviewCommits.has(sha));
    if (!reviewedSince) return { files: [...request.files].sort(), source: 'request' };
  }
  return { files: lastReview ? mergedOverlap(objects, primary, branch, lastReview) : [], source: 'merge' };
}

/** Files this work item changed on its branch that a later merge of the primary branch also changed. */
function mergedOverlap(objects, primary, branch, lastReview) {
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
 * implementation or review commit is a review, the last review commit, and the review record committed
 * last with its normalized decision. The classification and `merge-as-is` read the same facts from here.
 */
function reviewState(objects, primary, workItemId, branch) {
  const tasks = tasksAt(objects, branch, workItemId);
  const implementations = [...(tasks.get('implementation') ?? []), ...(tasks.get('rework') ?? [])];
  const reviews = tasks.get('review') ?? [];
  const order = commitOrder(objects, primary, branch);
  const implementationCommits = commitsTouching(objects, primary, branch, implementations.map((task) => task.path));
  const reviewCommits = commitsTouching(objects, primary, branch, reviews.map((task) => task.path));
  const { rounds, reviewedAfterImplementation, lastReview } = reviewHistory(order, implementationCommits, reviewCommits);

  // The decision of the review record that was committed last.
  let review;
  let reviewPosition = -1;
  for (const task of reviews) {
    const position = Math.max(-1, ...[...commitsTouching(objects, primary, branch, [task.path])].map((sha) => order.get(sha) ?? -1));
    if (position >= reviewPosition) {
      reviewPosition = position;
      review = task;
    }
  }
  const decision = normalizeDecision(review?.envelope?.task?.result?.decision);
  return { implementations, reviewCommits, rounds, reviewedAfterImplementation, lastReview, review, decision };
}

const BLOCKING_SEVERITIES = ['blocker', 'required'];

/**
 * The findings of a review record that are still `open`, and of those the `blocker` and `required` ones a
 * user decision must name. Finding ids keep the record's order.
 */
function openFindings(review) {
  const findings = review?.envelope?.task?.result?.findings;
  const open = (Array.isArray(findings) ? findings : [])
    .filter((finding) => typeof finding?.id === 'string' && String(finding.status ?? '').trim().toLowerCase() === 'open');
  return {
    open: open.map((finding) => finding.id),
    blocking: open.filter((finding) => BLOCKING_SEVERITIES.includes(String(finding.severity ?? '').trim().toLowerCase())).map((finding) => finding.id),
  };
}

/** The id of the blob `path` holds at `branch`: the committed content a user decision is tied to. */
function recordBlob(objects, branch, path) {
  return objects.run(['rev-parse', '--verify', '--quiet', `${branch}:${path}`])?.trim() || undefined;
}

/**
 * The user's recorded merge-as-is decision (`merge-as-is` of sdlc-orchestrator-state.mjs) when it covers
 * the latest review record: it names this work item and that record's path, and the content it was
 * recorded for is the record's committed content now. A rebase that keeps the content keeps the decision;
 * any change of the record, such as a later review, ends it.
 */
function coveringDecision(objects, workItemId, branch, review, state) {
  const decision = state.mergeAsIs;
  if (typeof decision !== 'object' || decision === null || !review) return undefined;
  if (decision.workItemId !== workItemId || decision.review !== review.path) return undefined;
  const blob = recordBlob(objects, branch, review.path);
  return blob !== undefined && decision.reviewBlob === blob ? decision : undefined;
}

/** A shell word as the state script receives it: quoted only when it holds anything but plain path characters. */
function shellWord(value) {
  return /^[A-Za-z0-9_./:@%+=-]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;
}

/**
 * The reason of a work item whose last allowed review round still requests changes. When the latest
 * record has open `blocker` or `required` findings, it names the `merge-as-is` command, filled in, that
 * records the user's decision to merge the work item as it is; the user's reason is the one value left.
 */
function roundLimitReason(workItemId, rounds, review) {
  const reason = `review round ${rounds} still requests changes`;
  const { blocking } = openFindings(review);
  if (!review || blocking.length === 0) return reason;
  const options = [`--work-item ${workItemId}`, `--review ${shellWord(review.path)}`, ...blocking.map((id) => `--finding ${shellWord(id)}`)];
  return `${reason}; if the user decides to merge it as it is, carry out that answer with node SCRIPTS/sdlc-orchestrator-state.mjs merge-as-is ${options.join(' ')} --reason "<the user's reason>"`;
}

function classifyBranch(objects, primary, workItemId, record, branch, state, config) {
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
  const statuses = implementations.map((task) => task.envelope?.task?.status);
  const implemented = statuses.length > 0 && statuses.every((status) => status === 'implemented');
  if (implemented && !reviewedAfterImplementation) {
    return { stage: 'review', round: rounds + 1, reason: 'implementation is implemented and not yet reviewed' };
  }
  return { stage: 'in-progress', reason: `implementation task is ${statuses.length === 0 ? 'missing' : statuses.join(', ')}` };
}

/** A written work item (request only on the primary branch): where is its planning? */
function classifyPlanning(objects, primary, workItemId, state, config) {
  const branch = planningBranch(workItemId);
  const ref = `refs/heads/${branch}`;
  const planning = state.planning ?? {};
  const upgradeModel = config.planner.upgradeModel !== config.planner.model ? config.planner.upgradeModel : undefined;
  const upgraded = (extra) => (upgradeModel && (planning.upgraded === true || extra) ? { model: upgradeModel, upgraded: true } : {});
  const tier = planning.tier ? { tier: planning.tier } : {};

  if (planning.status === 'upgrade-requested') {
    return { stage: 'plan', branch, ...upgraded(true), reason: `planner requested an upgrade: ${planning.reason ?? 'no reason recorded'}` };
  }
  const exists = refExists(objects, ref);
  const ahead = exists && objects.run(['rev-list', '--count', `${primary}..${ref}`])?.trim() !== '0';
  if (!ahead) return { stage: 'plan', ...(exists ? { branch } : {}), ...upgraded(false), reason: 'work item is written (request only)' };

  // Strategy-review findings are committed on the planning branch by the strategy reviewer, one file per
  // round. A round is current when it names the newest commit that changed the planning records.
  const base = `${WORK_ITEMS}/${workItemId}`;
  const reviewDirectory = `${base}/${STRATEGY_REVIEWS}`;
  const rounds = listNames(objects, ref, reviewDirectory)
    .map((name) => /^round-([0-9]+)\.json$/u.exec(name)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((left, right) => left - right);
  const round = rounds.at(-1) ?? 0;
  if (planning.status === 'revise-requested') {
    if (round >= config.strategyRounds) return { stage: 'needs-user', branch, round, reason: `planning was sent back after round ${round}: ${planning.reason ?? 'no reason recorded'}` };
    return { stage: 'plan-revise', branch, round: round + 1, ...upgraded(false), ...tier, reason: `planning was sent back: ${planning.reason ?? 'no reason recorded'}` };
  }
  const contentTip = objects.run(['log', '-1', '--format=%H', `${primary}..${ref}`, '--', base, `:(exclude)${reviewDirectory}`])?.trim();
  if (!contentTip) return { stage: 'plan', branch, ...upgraded(false), reason: 'planning branch exists without committed planning records; resume it' };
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

function collectOwnedPaths(value, found) {
  if (Array.isArray(value)) {
    for (const entry of value) collectOwnedPaths(entry, found);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'ownedPaths' && Array.isArray(entry)) {
        for (const path of entry) {
          const text = typeof path === 'string' ? path : path?.path;
          if (typeof text === 'string' && text.length > 0) found.add(text.replace(/\/+$/u, ''));
        }
      } else {
        collectOwnedPaths(entry, found);
      }
    }
  }
}

function ownedPaths(objects, ref, workItemId, types = ['implementation']) {
  const found = new Set();
  const tasks = tasksAt(objects, ref, workItemId);
  for (const type of types) for (const task of tasks.get(type) ?? []) collectOwnedPaths(task.envelope, found);
  return [...found];
}

function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * ownedPaths of the planning branch of `workItemId` that overlap a work item whose plan reached the
 * primary branch after this planning branch was cut: plans the planner could not have seen.
 */
export function planningOverlap(root, primary, workItemId) {
  const objects = new CommittedObjects(root);
  const ref = `refs/heads/${planningBranch(workItemId)}`;
  const base = objects.run(['merge-base', primary, ref])?.trim();
  if (!base) return { base: null, overlaps: [], error: 'no merge base between the primary branch and the planning branch' };
  const own = ownedPaths(objects, ref, workItemId);
  const others = listNames(objects, primary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name) && name !== workItemId).sort();
  prefetchSafely(objects, () => others.flatMap((other) => [`${primary}:${WORK_ITEMS}/${other}/work-item.json`, `${base}:${WORK_ITEMS}/${other}/work-item.json`]));
  // Plans that are open on the primary branch and did not exist when the planning branch was cut.
  const newer = others.filter((other) => {
    const path = `${WORK_ITEMS}/${other}/work-item.json`;
    const record = readJson(objects, primary, path);
    if (!record || record.status === 'complete') return false;
    return !objects.exists(`${base}:${path}`);
  });
  if (own.length > 0) prefetchTasks(objects, newer.map((other) => [primary, other]));
  const overlaps = [];
  for (const other of newer) {
    const theirs = own.length > 0 ? ownedPaths(objects, primary, other) : [];
    const paths = own.filter((mine) => theirs.some((path) => pathsOverlap(mine, path)));
    if (paths.length > 0) overlaps.push({ workItemId: other, paths });
  }
  return { base, ownedPaths: own, overlaps };
}

const SCOPE_TASK_TYPES = ['implementation', 'rework'];

function normalizePath(path) {
  return path.replace(/^\.\//u, '').replace(/\/+$/u, '');
}

/**
 * The deterministic checks of a scope request: may `paths` be added to the ownedPaths of task `taskUid`
 * of `workItemId`? Read from committed Git objects only. Every problem is reported; the request is
 * all-or-nothing, so any problem refuses it. `overlaps` (paths another planned or active work item also
 * owns) are not problems: planning already lets items share files such as pinned command lists, so the
 * scope-request reviewer weighs them. Neither is `forbidden`, one `{ path, entry, nonGoal }` for each
 * requested path that overlaps a forbiddenFileWrites entry of a non-goal: the scope-request reviewer judges
 * it against that non-goal. A requested path that overlaps a forbiddenFileReads entry is a problem.
 */
export function scopeRequestCheck(root, primary, workItemId, taskUid, paths) {
  const objects = new CommittedObjects(root);
  const problems = [];
  const base = `${WORK_ITEMS}/${workItemId}`;
  prefetchSafely(objects, () => [`${primary}:${base}/work-item.json`, `${primary}:${WORK_ITEMS}`]);
  const record = readJson(objects, primary, `${base}/work-item.json`);
  if (!record) return { problems: [`${workItemId} has no valid work-item.json on ${primary}`], overlaps: [] };
  if (record.status !== 'planned' && record.status !== 'active') problems.push(`${workItemId} is ${record.status}; only planned or active work items can widen their scope`);
  const branch = record.context?.branch?.name;
  const ref = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
  if (ref) prefetchSafely(objects, () => [`${ref}^{commit}`, `${ref}:${base}/work-item.json`, `${ref}:${base}/steps`]);
  if (!ref || !refExists(objects, ref)) {
    return { problems: [...problems, `the context branch ${branch ?? '(none declared)'} of ${workItemId} does not exist`], overlaps: [] };
  }
  const own = readJson(objects, ref, `${base}/work-item.json`) ?? record;
  const tasks = tasksAt(objects, ref, workItemId);
  const task = SCOPE_TASK_TYPES.flatMap((type) => tasks.get(type) ?? []).find((entry) => entry.envelope?.taskUid === taskUid);
  if (!task) problems.push(`${taskUid} is not an implementation or rework task of ${workItemId} on ${branch}`);
  const owned = new Set();
  if (task) collectOwnedPaths(task.envelope, owned);
  const nonGoals = Array.isArray(own.nonGoals) ? own.nonGoals : [];
  const entries = (key) => nonGoals
    .flatMap((goal) => (Array.isArray(goal?.[key]) ? goal[key].map((path) => ({ goal: goal.name, path: normalizePath(String(path)) })) : []));
  const forbiddenWrites = entries('forbiddenFileWrites');
  const forbiddenReads = entries('forbiddenFileReads');
  const forbidden = [];

  const requested = [];
  for (const raw of paths) {
    const path = normalizePath(raw);
    if (path.length === 0 || path.startsWith('/') || /^[A-Za-z]:/u.test(path) || /(?:^|\/)\.\.(?:\/|$)/u.test(path) || /[*?[\]]/u.test(path)) {
      problems.push(`"${raw}" is not a repository-relative path (no leading /, no .., no wildcards)`);
      continue;
    }
    if (requested.includes(path)) continue;
    requested.push(path);
    if ([...owned].some((entry) => entry === path || path.startsWith(`${entry}/`))) problems.push(`${path} is already inside the ownedPaths of ${taskUid}`);
    for (const entry of forbiddenReads) {
      if (pathsOverlap(path, entry.path)) problems.push(`${path} overlaps ${entry.path}, a forbiddenFileReads path of non-goal "${entry.goal}"; a path a non-goal forbids reading is never requested`);
    }
    for (const entry of forbiddenWrites) {
      if (pathsOverlap(path, entry.path)) forbidden.push({ path, entry: entry.path, nonGoal: entry.goal });
    }
  }

  // Another open work item owning the same path, on the primary branch or on its own context branch.
  const others = listNames(objects, primary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name) && name !== workItemId).sort();
  prefetchSafely(objects, () => others.map((other) => `${primary}:${WORK_ITEMS}/${other}/work-item.json`));
  const open = others.filter((other) => ['planned', 'active'].includes(readJson(objects, primary, `${WORK_ITEMS}/${other}/work-item.json`)?.status));
  const otherBranchRef = (other) => {
    const name = readJson(objects, primary, `${WORK_ITEMS}/${other}/work-item.json`).context?.branch?.name;
    return typeof name === 'string' ? `refs/heads/${name}` : undefined;
  };
  prefetchSafely(objects, () => open.map(otherBranchRef).filter(Boolean).map((otherRef) => `${otherRef}^{commit}`));
  prefetchSafely(objects, () => {
    prefetchTasks(objects, open.flatMap((other) => {
      const otherRef = otherBranchRef(other);
      return [[primary, other], ...(otherRef && refExists(objects, otherRef) ? [[otherRef, other]] : [])];
    }));
    return [];
  });
  const overlaps = [];
  for (const other of others) {
    const otherRecord = readJson(objects, primary, `${WORK_ITEMS}/${other}/work-item.json`);
    if (otherRecord?.status !== 'planned' && otherRecord?.status !== 'active') continue;
    const theirs = new Set(ownedPaths(objects, primary, other, SCOPE_TASK_TYPES));
    const otherBranch = otherRecord.context?.branch?.name;
    if (typeof otherBranch === 'string' && refExists(objects, `refs/heads/${otherBranch}`)) {
      for (const path of ownedPaths(objects, `refs/heads/${otherBranch}`, other, SCOPE_TASK_TYPES)) theirs.add(path);
    }
    const shared = requested.filter((mine) => [...theirs].some((path) => pathsOverlap(mine, path)));
    if (shared.length > 0) overlaps.push({ workItemId: other, status: otherRecord.status, paths: shared });
  }
  return { branch, taskPath: task?.path, paths: requested, problems, overlaps, forbidden };
}

const TEST_STRATEGY_TYPE = 'test-strategy';

/**
 * The deterministic checks of an amendment request (WI-0214, WI-0259): may each `{ target, text }` of `amendments`
 * replace the description of a requirement or an acceptance criterion of the work item's work-item.json, or the
 * properties of a test case of its test-strategy record, on its context branch; and does each `conflictsWith` id
 * name a requirement or acceptance criterion of another work item whose work-item.json is on the primary branch?
 * Read from committed Git objects only. Every problem is reported; the request is all-or-nothing, so any problem
 * refuses it. A requirement's or criterion's wording is a non-empty text, and a test case's wording is a JSON object
 * of the properties it replaces that does not name `id`: renaming a test case would remove it. Returns each
 * amendment with its `kind` (`requirement`, `acceptance-criterion` or `test-case`) and the repository `path` of the
 * record that holds the target, and the `conflictsWith` ids in the order given.
 */
export function amendmentRequestCheck(root, primary, workItemId, amendments, conflictsWith = []) {
  const objects = new CommittedObjects(root);
  const problems = [];
  const base = `${WORK_ITEMS}/${workItemId}`;
  prefetchSafely(objects, () => [`${primary}:${base}/work-item.json`]);
  const record = readJson(objects, primary, `${base}/work-item.json`);
  if (!record) return { problems: [`${workItemId} has no valid work-item.json on ${primary}`], amendments: [], conflictsWith: [] };
  if (record.status !== 'planned' && record.status !== 'active') problems.push(`${workItemId} is ${record.status}; only planned or active work items can request amendments`);
  const branch = record.context?.branch?.name;
  const ref = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
  if (ref) prefetchSafely(objects, () => [`${ref}^{commit}`, `${ref}:${base}/work-item.json`, `${ref}:${base}/steps`]);
  if (!ref || !refExists(objects, ref)) {
    return { problems: [...problems, `the context branch ${branch ?? '(none declared)'} of ${workItemId} does not exist`], amendments: [], conflictsWith: [] };
  }
  const own = readJson(objects, ref, `${base}/work-item.json`) ?? record;
  const requirementIds = new Set((Array.isArray(own.requirements?.items) ? own.requirements.items : [])
    .map((requirement) => requirement?.id)
    .filter((id) => typeof id === 'string'));
  const criteria = new Set((Array.isArray(own.requirements?.items) ? own.requirements.items : [])
    .flatMap((requirement) => (Array.isArray(requirement?.acceptanceCriteria) ? requirement.acceptanceCriteria : []))
    .map((criterion) => criterion?.id)
    .filter((id) => typeof id === 'string'));
  const cases = new Map();
  for (const entry of tasksAt(objects, ref, workItemId).get(TEST_STRATEGY_TYPE) ?? []) {
    const testCases = entry.envelope?.task?.result?.testCases;
    for (const testCase of Array.isArray(testCases) ? testCases : []) {
      if (typeof testCase?.id === 'string' && !cases.has(testCase.id)) cases.set(testCase.id, entry.path);
    }
  }

  const checked = [];
  const seen = new Set();
  for (const { target, text } of amendments) {
    if (seen.has(target)) {
      problems.push(`${target} is named more than once; give one wording for each target`);
      continue;
    }
    seen.add(target);
    if (criteria.has(target) || requirementIds.has(target)) {
      const kind = requirementIds.has(target) ? 'requirement' : 'acceptance-criterion';
      if (text.trim().length === 0) problems.push(`the wording for ${target} is empty; ${kind === 'requirement' ? 'a requirement' : 'an acceptance criterion'} needs a description`);
      checked.push({ target, kind, path: `${base}/work-item.json`, text });
    } else if (cases.has(target)) {
      let wording;
      try {
        wording = JSON.parse(text);
      } catch {
        wording = undefined;
      }
      if (wording === null || typeof wording !== 'object' || Array.isArray(wording)) {
        problems.push(`the wording for test case ${target} must be a JSON object of the properties it replaces`);
      } else if (Object.keys(wording).length === 0) {
        problems.push(`the wording for test case ${target} names no property to replace`);
      } else if ('id' in wording) {
        problems.push(`the wording for test case ${target} names its id; renaming a test case would remove it`);
      }
      checked.push({ target, kind: 'test-case', path: cases.get(target), text });
    } else {
      problems.push(`${target} names no requirement or acceptance criterion of ${base}/work-item.json and no test case of a test-strategy record of ${workItemId} on ${branch}`);
    }
  }
  return { branch, problems, amendments: checked, conflictsWith: checkConflicts(objects, primary, workItemId, conflictsWith, problems) };
}

const REQUIREMENT_OR_CRITERION_ID = /^([A-Z]{1,10}-[0-9]+)_REQ_[0-9]{3,}(?:_AC_[0-9]{3,})?$/u;

/**
 * The `--conflicts-with` ids of an amendment request, in the order given, with a problem pushed for each one that is
 * not a requirement or acceptance-criterion identifier, is named twice, belongs to the work item itself, or names no
 * requirement or acceptance criterion of a work-item.json of another work item on `primary` (committed objects only).
 */
function checkConflicts(objects, primary, workItemId, conflictsWith, problems) {
  const seen = new Set();
  const others = [...new Set(conflictsWith.map((id) => REQUIREMENT_OR_CRITERION_ID.exec(id)?.[1]).filter((id) => id !== undefined && id !== workItemId))];
  prefetchSafely(objects, () => others.map((other) => `${primary}:${WORK_ITEMS}/${other}/work-item.json`));
  for (const id of conflictsWith) {
    const owner = REQUIREMENT_OR_CRITERION_ID.exec(id)?.[1];
    if (owner === undefined) {
      problems.push(`--conflicts-with ${id} is not a requirement or acceptance-criterion identifier`);
    } else if (seen.has(id)) {
      problems.push(`--conflicts-with ${id} is named more than once`);
    } else if (owner === workItemId) {
      problems.push(`--conflicts-with ${id} belongs to ${workItemId} itself; name a requirement or acceptance criterion of another work item`);
    } else {
      const record = readJson(objects, primary, `${WORK_ITEMS}/${owner}/work-item.json`);
      const items = Array.isArray(record?.requirements?.items) ? record.requirements.items : [];
      const known = items.some((requirement) => requirement?.id === id
        || (Array.isArray(requirement?.acceptanceCriteria) && requirement.acceptanceCriteria.some((criterion) => criterion?.id === id)));
      if (!known) problems.push(`--conflicts-with ${id} names no requirement or acceptance criterion of ${WORK_ITEMS}/${owner}/work-item.json on ${primary}`);
    }
    seen.add(id);
  }
  return [...conflictsWith];
}

/** One line: the user's merge-as-is decision as the integrator copies it into the merge commit. */
function userDecisionLine(decision) {
  const list = (ids) => (Array.isArray(ids) && ids.length > 0 ? ids.join(', ') : 'none');
  const reason = String(decision.reason ?? '').replace(/\s+/gu, ' ').trim();
  return `User decision: the user decided to merge this work item as it is (recorded ${decision.at ?? 'at an unknown time'}); `
    + `review record ${decision.review} (round ${decision.round}) requests changes; findings still open: ${list(decision.openFindings)}; `
    + `accepted as open: ${list(decision.acceptedFindings)}; reason: ${reason}`;
}

function buildPrompt(root, primary, item) {
  const prompt = [`Repository: ${root}`, `Primary branch: ${primary}`, `Work item: ${item.workItemId}`, `Stage: ${item.stage}`];
  if (item.round !== undefined) prompt.push(`Round: ${item.round}`);
  if (item.reReview) prompt.push(`Re-review: the primary branch also changed ${item.sharedFiles.join(', ')}`);
  if (item.stage.startsWith('plan') || item.stage === 'strategy-review') prompt.push(`Planning branch: ${planningBranch(item.workItemId)}`);
  if (item.commit) prompt.push(`Commit: ${item.commit}`);
  if (item.record) prompt.push(`Record: ${item.record}`);
  if (item.upgraded) prompt.push('Scope: upgraded');
  if (item.tier) prompt.push(`Tier: ${item.tier}`);
  if (item.declined) prompt.push(`Declined findings: ${item.declined}`);
  if (item.stage === 'plan-revise' && item.record) prompt.push(`Findings round: ${item.round - 1}`);
  if (item.scopeRequest) {
    prompt.push(`Branch: ${item.branch}`, `Task: ${item.scopeRequest.task}`, `Requested by: ${item.scopeRequest.by}`);
    prompt.push(`Requested paths:\n${item.scopeRequest.paths.map((path) => `- ${path}`).join('\n')}`, `Reason: ${item.scopeRequest.reason}`);
  }
  if (item.amendment) {
    prompt.push(`Branch: ${item.branch}`, `Requested by: ${item.amendment.by}`);
    prompt.push(`Amendments:\n${item.amendment.amendments.map((entry) => `- ${entry.target}: ${entry.text}`).join('\n')}`);
    if (Array.isArray(item.amendment.conflictsWith) && item.amendment.conflictsWith.length > 0) prompt.push(`Conflicts with: ${item.amendment.conflictsWith.join(', ')}`);
    prompt.push(`Reason: ${item.amendment.reason}`);
  }
  if ((item.stage === 'plan-revise' || item.stage === 'rework') && !item.record) prompt.push(`Reason: ${item.reason}`);
  if (item.stage === 'integrate' && item.userDecision) prompt.push(userDecisionLine(item.userDecision));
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
function holdIntegrationsDuringReReview(root, fallbackPrimary, items, waits) {
  const waiting = items.filter((item) => item.stage === 'review' && item.reReview === true && typeof item.branch === 'string');
  if (waiting.length === 0) return;
  const changed = new Map();
  const changedFiles = (item) => {
    const primary = item.primaryBranch ?? fallbackPrimary;
    const key = `${primary}...refs/heads/${item.branch}`;
    if (!changed.has(key)) changed.set(key, new Set(lines(git(root, ['diff', '--name-only', key]))));
    return changed.get(key);
  };
  for (const item of items) {
    if (item.stage !== 'integrate' || typeof item.branch !== 'string') continue;
    const own = changedFiles(item);
    const waitsFor = waiting.filter((other) => [...changedFiles(other)].some((file) => own.has(file))).map((other) => other.workItemId);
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
 * `reviewHistory` counts them: a commit that also changes a review record is a review commit. A re-review
 * found from a merge of the primary branch has no request and gets no precedence.
 */
function acceptedReReviews(objects, fallbackPrimary, items, states) {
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
    const implementationCommits = commitsTouching(objects, primary, branch, implementations.map((task) => task.path));
    const reviewCommits = commitsTouching(objects, primary, branch, (tasks.get('review') ?? []).map((task) => task.path));
    const order = commitOrder(objects, primary, branch);
    const after = lines(objects.run(['rev-list', `${tip}..${branch}`]));
    if (after.some((sha) => implementationCommits.has(sha) && !reviewCommits.has(sha))) continue;
    const reviews = after.filter((sha) => reviewCommits.has(sha)).sort((left, right) => (order.get(left) ?? -1) - (order.get(right) ?? -1));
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
function holdIntegrationsAfterAcceptedReReview(root, fallbackPrimary, integrating, accepted, waits) {
  if (accepted.size === 0) return;
  const changed = new Map();
  const changedFiles = (item) => {
    const primary = item.primaryBranch ?? fallbackPrimary;
    const key = `${primary}...refs/heads/${item.branch}`;
    if (!changed.has(key)) changed.set(key, new Set(lines(git(root, ['diff', '--name-only', key]))));
    return changed.get(key);
  };
  const earlier = (left, right) => accepted.get(left) - accepted.get(right) || left.localeCompare(right, 'en', { numeric: true });
  const holders = integrating.filter((item) => accepted.has(item.workItemId));
  for (const item of integrating) {
    if (typeof item.branch !== 'string') continue;
    const own = changedFiles(item);
    const waitsFor = holders
      .filter((holder) => holder.workItemId !== item.workItemId && (!accepted.has(item.workItemId) || earlier(holder.workItemId, item.workItemId) < 0))
      .filter((holder) => [...changedFiles(holder)].some((file) => own.has(file)))
      .map((holder) => holder.workItemId);
    if (waitsFor.length === 0) continue;
    addWaits(waits, item.workItemId, waitsFor);
    const reason = `waits for ${waitsFor.join(', ')}, whose re-review was accepted, to be integrated first: landing it now would outdate that re-review, because both branches change the same files`;
    item.reason = item.stage === 'blocked' ? `${item.reason}; it also ${reason}` : reason;
    item.stage = 'blocked';
  }
}

/** The primary branch `classifyRepository(root)` reports when no primary branch is given: master if it exists, else main. */
export function fallbackPrimaryBranch(root) {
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
 * An item the user admitted with `primary-gates-admit` for that branch and that failing tip stays
 * `integrate`, unchanged, so it gets the ordinary integrator start entry: the integrator's own gate run on
 * the rebased branch decides its merge. An admission for another branch or commit holds as before.
 */
function holdIntegrationsWhilePrimaryFails(root, fallbackPrimary, items, attention) {
  const failing = new Map();
  const branches = new Set([fallbackPrimary]);
  for (const item of items) if (item.stage === 'integrate') branches.add(item.primaryBranch ?? fallbackPrimary);
  for (const branch of branches) {
    const result = readPrimaryGates(root, branch);
    if (!result || result.passed) continue;
    const tip = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])?.trim();
    if (!tip || result.commit !== tip) continue;
    const gates = result.gates.filter((gate) => gate?.passed !== true).map((gate) => String(gate?.command));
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
 * The open blocking questions of the human-questions inbox on the primary branch `primary`, in id order, as
 * .docs/human-questions-design.md (WI-0123) defines them: a question is open while its `state` is `open`, and
 * blocking when its `blocks` array is not empty; `blocks` names the work items it holds. Only the committed
 * tree is read. An entry that is not a JSON object, or names no work item in `blocks`, holds nothing.
 */
function openBlockingQuestions(objects, primary) {
  const files = listNames(objects, primary, HUMAN_QUESTIONS).filter((name) => QUESTION_FILE.test(name)).sort(compareIds);
  prefetchSafely(objects, () => files.map((name) => `${primary}:${HUMAN_QUESTIONS}/${name}`));
  const questions = [];
  for (const name of files) {
    const entry = readJson(objects, primary, `${HUMAN_QUESTIONS}/${name}`);
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.state !== 'open' || !Array.isArray(entry.blocks)) continue;
    const blocks = entry.blocks.filter((id) => typeof id === 'string' && WORK_ITEM_ID.test(id));
    if (blocks.length === 0) continue;
    questions.push({ questionId: QUESTION_FILE.exec(name)[1], title: typeof entry.title === 'string' ? entry.title : undefined, blocks });
  }
  return questions;
}

/**
 * An open blocking question holds the work items it blocks (WI-0173; rule 1 of "Dispatching" in
 * .docs/human-questions-design.md): every item in a start-order stage that such a question names in `blocks`
 * is listed `blocked`, with the reason `waiting for the answer to HQ-####: <title>` for each question that
 * holds it, so no agent is started for it. A non-blocking, answered, resolved or withdrawn question holds
 * nothing, and an item no open blocking question names keeps its classification, including the work item a
 * question came from. Runs after the other holds, so they see the stages they always saw; only `stage` and
 * `reason` change, and no wait between work items is added.
 */
function holdForOpenQuestions(objects, primary, items) {
  const questions = openBlockingQuestions(objects, primary);
  if (questions.length === 0) return;
  for (const item of items) {
    if (!START_ORDER.includes(item.stage)) continue;
    const holding = questions.filter((question) => question.blocks.includes(item.workItemId));
    if (holding.length === 0) continue;
    item.stage = 'blocked';
    item.reason = holding.map((question) => `waiting for the answer to ${question.questionId}${question.title === undefined ? '' : `: ${question.title}`}`).join('; ');
  }
}

// The owner the request filer takes the main-checkout lock as (sdlc-request-filer.mjs). While it holds the
// lock, no integrator starts: both integrator stages merge in the main checkout the filer is committing to.
const REQUEST_FILER = 'sdlc-request-filer';

/**
 * The request drafts awaiting approval in the main checkout of `root`'s repository, in key order: `key`,
 * `title`, `priority` and `requestedBy` from the draft's header (null for a value that cannot be read), and
 * the absolute `path`. A missing directory holds none.
 */
function pendingRequests(root) {
  const directory = requestDraftDirectory(root, 'requires-approval');
  if (directory === undefined) return [];
  return listRequestDrafts(directory).map(({ key, path }) => {
    const draft = readRequestDraft(path);
    const values = draft.ok ? draft : draft.values;
    return { key, title: values.title ?? null, priority: values.priority ?? null, requestedBy: values.requestedBy ?? null, path };
  });
}

/**
 * What `merge-as-is` of sdlc-orchestrator-state.mjs needs to know about `workItemId`, read from committed
 * objects as the classification reads them: its context branch, the review round and the configured limit,
 * whether its latest review record requests changes in the last round the limit allows, that record's
 * path, the id of its committed content, and its open and open blocking findings. `problem` says why a
 * decision cannot be recorded for it; it is undefined when one can.
 */
export function reviewLimitState(root, workItemId, options = {}) {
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
    const { rounds, reviewedAfterImplementation, review, decision } = reviewState(objects, primary, workItemId, ref);
    const { open, blocking } = openFindings(review);
    const facts = {
      workItemId, branch, round: rounds, limit: config.reviewRounds, review: review?.path, decision,
      reviewBlob: review ? recordBlob(objects, ref, review.path) : undefined, reviewCommit: review ? objects.run(['log', '-1', '--format=%H', ref, '--', review.path])?.trim() || undefined : undefined,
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

/** Classify every work item of `root` and decide what to start. */
export function classifyRepository(root, options = {}) {
  return withCommonDirectoryMemo(() => classify(root, options));
}

function classify(root, options) {
  const { config, invalid } = options.config ? { config: options.config } : reloadConfig(root);
  const objects = new CommittedObjects(root);
  prefetchSafely(objects, () => (options.primary === undefined
    ? ['refs/heads/master^{commit}', `master:${WORK_ITEMS}`, `main:${WORK_ITEMS}`, `master:${HUMAN_QUESTIONS}`, `main:${HUMAN_QUESTIONS}`]
    : [`${options.primary}:${WORK_ITEMS}`, `${options.primary}:${HUMAN_QUESTIONS}`]));
  const fallbackPrimary = options.primary ?? (refExists(objects, 'refs/heads/master') ? 'master' : 'main');
  const workItemIds = listNames(objects, fallbackPrimary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name)).sort();
  prefetchRecords(objects, options, fallbackPrimary, workItemIds);
  const entry = entryOwner(root);
  // The configuration a claim pins is for its agent (state script `config --work-item`), not for the report.
  const claims = listClaims(root).map(({ config: _pinned, ...claim }) => ({ ...claim, stale: isStale(claim, entry) }));
  const claimOf = new Map(claims.map((claim) => [claim.workItemId, claim]));
  const attention = [];
  if (invalid) {
    attention.push({
      kind: 'config-invalid', stage: 'needs-user', file: invalid.file, problems: invalid.problems,
      reason: `the orchestrator configuration file ${invalid.file} is not valid, so the last valid configuration stays in force: ${invalid.problems.join('; ')}`,
    });
  }
  const items = [];
  const completed = [];
  const priorityRanks = new Map();
  const records = workItemIds.map((workItemId) => readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${workItemId}/work-item.json`));
  const context = dependencyContext(root, records);
  // Global references to this repository, once classified, are read with one batch like the bare IDs.
  if (context !== undefined) {
    prefetchSafely(objects, () => records.flatMap((record) => {
      const primary = options.primary ?? record?.context?.mergeTarget?.branch ?? fallbackPrimary;
      return evaluatedEntries(record).flatMap((entry) => {
        if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) return [];
        const dependency = classifyDependency(entry, context.currentRepositoryId);
        return dependency.kind === 'current' ? [`${primary}:${WORK_ITEMS}/${dependency.workItemId}/work-item.json`, `${primary}:${WORK_ITEMS}/${dependency.workItemId}`] : [];
      });
    }));
  }
  const states = new Map();
  // The work items each work item waits on (WI-0233), collected while it is classified and from the holds.
  const waits = new Map();

  for (const workItemId of workItemIds) {
    const base = `${WORK_ITEMS}/${workItemId}`;
    const record = readJson(objects, fallbackPrimary, `${base}/work-item.json`);
    const state = readItemState(root, workItemId);
    states.set(workItemId, state);
    const claim = claimOf.get(workItemId);
    // Priority from the primary branch: the work-item.json `priority`, or a request-only item's front matter.
    priorityRanks.set(workItemId, priorityRank(record?.priority));
    let push = (item) => {
      const result = { workItemId, ...item };
      // A work item the user holds for manual handling (state script `hold`, WI-0178) is never started, whatever
      // stage it would otherwise be in; the hold comes first, so the user is not asked about it.
      if (state.hold) {
        const reason = typeof state.hold.reason === 'string' && state.hold.reason.length > 0 ? `: ${state.hold.reason}` : '';
        Object.assign(result, { stage: 'blocked', reason: `held for manual handling${reason}` });
        if (claim && !claim.stale) result.claimedBy = claim.agent;
      } else if (state.needsUser) {
        Object.assign(result, { stage: 'needs-user', reason: `flagged by ${state.needsUser.by ?? 'an agent'}: ${state.needsUser.reason ?? 'no reason recorded'}` });
      } else if (claim?.stale) {
        Object.assign(result, { stage: 'needs-user', reason: `stale claim: ${claim.agent} (${claim.stage}) was started ${claim.at} by an entry session that is gone` });
      } else if (claim) {
        result.claimedBy = claim.agent;
      }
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
        const planning = classifyPlanning(objects, fallbackPrimary, workItemId, state, config);
        // The work items a request waits for: its front-matter `dependsOn` (WI-0156) in declaration order, then
        // its recorded planning wait (WI-0233) in the order recorded, each once.
        const waitsFor = [...new Set([...requestDependencies(request), ...recordedPlanningWait(state)])];
        addWaits(waits, workItemId, waitsFor);
        // A request is not planned while a work item it waits for has no work-item.json on the primary branch,
        // whatever that work item's status; a work-item.json on a planning branch does not count. Once each has
        // one the request is `plan` again; nothing is written when a wait ends.
        const unplanned = planning.stage === 'plan'
          ? waitsFor.filter((dependency) => readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${dependency}/work-item.json`) === undefined)
          : [];
        // A work item whose request records the decision `rejected` is named `<ID> (rejected)` in the reason (WI-0265).
        const named = (dependency) => requestDecision(show(objects, fallbackPrimary, `${WORK_ITEMS}/${dependency}/work-item-request.md`)) === 'rejected' ? `${dependency} (rejected)` : dependency;
        push(unplanned.length > 0
          ? { stage: 'blocked', reason: `waits for planning of ${unplanned.map(named).join(', ')}`, dependsOn: unplanned }
          : planning);
      }
      continue;
    }
    if (record === null) {
      push({ stage: 'needs-user', reason: 'work-item.json is not valid JSON on the primary branch' });
      continue;
    }
    const title = typeof record.title === 'string' ? record.title : undefined;
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    const pushItem = push;
    push = (item) => pushItem(primary === fallbackPrimary ? item : { ...item, primaryBranch: primary });
    if (record.status === 'complete') {
      completed.push(workItemId);
      continue;
    }
    // Every dependsOn entry naming a work item of this repository makes this work item wait on it.
    addWaits(waits, workItemId, (Array.isArray(record.dependsOn) ? record.dependsOn : []).flatMap((entry) => {
      if (typeof entry === 'string' && WORK_ITEM_ID.test(entry)) return [entry];
      const dependency = context === undefined ? { kind: 'invalid' } : classifyDependency(entry, context.currentRepositoryId);
      return dependency.kind === 'current' ? [dependency.workItemId] : [];
    }));
    if (record.status !== 'planned' && record.status !== 'active') {
      push({ title, stage: 'other', reason: `status ${record.status} is outside the dispatch lifecycle` });
      continue;
    }
    const dependsOn = Array.isArray(record.dependsOn) ? record.dependsOn : [];
    const blocking = incompleteDependencies(objects, primary, record, context);
    const incomplete = blocking.map((dependency) => dependency.entry);
    const reasons = blocking.map((dependency) => dependency.text).join(', ');
    const branch = record.context?.branch?.name;
    const branchRef = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
    // An open scope request waits on its reviewer whatever else the branch shows: the implementer stopped for it.
    if (state.scopeRequest?.status === 'requested') {
      if (branchRef && refExists(objects, branchRef)) {
        const request = state.scopeRequest;
        push({ title, branch, stage: 'scope-request-review', scopeRequest: request, reason: `${request.by ?? 'an agent'} asks to add ${request.paths?.length ?? 0} path(s) to ${request.task}: ${request.reason ?? 'no reason recorded'}` });
      } else {
        push({ title, stage: 'needs-user', reason: `a scope request is open but the context branch ${branch ?? '(none declared)'} does not exist` });
      }
      continue;
    }
    // An open amendment request waits on its reviewer the same way, after an open scope request is reviewed.
    if (state.amendment?.status === 'requested') {
      if (branchRef && refExists(objects, branchRef)) {
        const request = state.amendment;
        const targets = Array.isArray(request.amendments) ? request.amendments.map((entry) => entry.target).join(', ') : '';
        push({ title, branch, stage: 'amendment-review', amendment: request, reason: `${request.by ?? 'an agent'} asks to amend ${targets || 'its plan'}: ${request.reason ?? 'no reason recorded'}` });
      } else {
        push({ title, stage: 'needs-user', reason: `an amendment request is open but the context branch ${branch ?? '(none declared)'} does not exist` });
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
        push({ title, branch, ...classified });
      }
      continue;
    }
    // An active work item without branch commits was started (`work-item start` commits `active` to the
    // primary branch and creates the context branch there) and its implementer has not committed yet.
    if (record.status !== 'planned') {
      if (!branchRef || !refExists(objects, branchRef)) {
        push({ title, stage: 'needs-user', reason: `status is ${record.status} but its context branch ${branch ?? '(none declared)'} does not exist` });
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
  const integrating = items.filter((item) => item.stage === 'integrate');
  const accepted = acceptedReReviews(objects, fallbackPrimary, integrating, states);
  holdIntegrationsDuringReReview(root, fallbackPrimary, items, waits);
  holdIntegrationsAfterAcceptedReReview(root, fallbackPrimary, integrating, accepted, waits);
  holdIntegrationsWhilePrimaryFails(root, fallbackPrimary, items, attention);
  holdForOpenQuestions(objects, fallbackPrimary, items);

  // Waiting sets and effective priorities, once every hold has set the stages; reported, never written.
  const ranking = waitingSets(items, waits, priorityRanks);
  for (const item of items) Object.assign(item, ranking.get(item.workItemId).fields);

  // Locks. A lock whose entry session is gone, or that outlived its purpose, needs the user.
  // The integrator lock is one lock per merge target: `locks.integrator` maps each merge target whose lock is held to
  // its owner record, `{}` when none is held.
  const locks = { integrator: integratorLocks(root), mainCheckout: lockOwner(root, 'main-checkout'), steward: lockOwner(root, 'steward') };
  // The merge target of an integrator claim (WI-0262): the primary branch for a planning merge, else the
  // `context.mergeTarget.branch` of its work item's work-item.json on the primary branch, whatever that record's
  // status (a work item that merged is `complete` there and not among the items, while its integrator still runs),
  // and the primary branch when the record is missing or states none.
  const claimTarget = (claim) => {
    if (claim.stage === 'plan-integrate' || !WORK_ITEM_ID.test(claim.workItemId)) return fallbackPrimary;
    const branch = readJson(objects, fallbackPrimary, `${WORK_ITEMS}/${claim.workItemId}/work-item.json`)?.context?.mergeTarget?.branch;
    return options.primary ?? (typeof branch === 'string' && branch.length > 0 ? branch : fallbackPrimary);
  };
  const integratorClaims = claims.filter((claim) => ROLE_OF_STAGE[claim.stage] === 'integrator').map((claim) => ({ claim, target: claimTarget(claim) }));
  const staleLock = (name, owner, reason, target) => attention.push({ kind: 'stale-lock', stage: 'needs-user', lock: name, ...(target !== undefined ? { target } : {}), owner, reason });
  for (const [target, owner] of Object.entries(locks.integrator)) {
    const running = integratorClaims.some((entryClaim) => !entryClaim.claim.stale && entryClaim.target === target);
    if (isStale(owner, entry) || (entry !== null && !running)) {
      staleLock('integrator', owner, 'the integrator lock is held but no integrator is running in this session', target);
    }
  }
  if (locks.mainCheckout) {
    const age = Date.now() - Date.parse(locks.mainCheckout.at ?? '');
    if (isStale(locks.mainCheckout, entry) || !(age < MAIN_CHECKOUT_LOCK_MAX_AGE_MS)) {
      staleLock('main-checkout', locks.mainCheckout, 'the main-checkout lock should be held for seconds, and its holder is gone or it is over 15 minutes old');
    }
  }
  if (locks.steward && locks.steward.repository === root && isStale(locks.steward, entry)) {
    staleLock('steward', locks.steward, 'the steward lock was taken by an entry session of this repository that is gone');
  }
  for (const claim of claims) {
    if (claim.stale && !items.some((item) => item.workItemId === claim.workItemId)) {
      attention.push({ kind: 'stale-claim', stage: 'needs-user', workItemId: claim.workItemId, owner: claim, reason: `stale claim on ${claim.workItemId} by ${claim.agent}` });
    }
  }

  // Steward: due after `stewardEvery` work items completed on the primary branch since the last review.
  // The covered list is this repository's own steward state (stewardStateFile in sdlc-orchestrator-lib.mjs).
  const covered = stewardCovered(root);
  const uncovered = Array.isArray(covered) ? completed.filter((id) => !covered.includes(id)) : [];
  const steward = { every: config.stewardEvery, baseline: Array.isArray(covered), completed: completed.length, completedSinceReview: uncovered, due: uncovered.length >= config.stewardEvery };
  if (!steward.baseline) attention.push({ kind: 'steward-baseline-missing', stage: 'info', reason: 'no steward baseline for this repository; scripts/launch.mjs creates one' });

  // Start list: caps, urgent caps, claims and locks applied.
  const running = {};
  for (const claim of claims) {
    const role = ROLE_OF_STAGE[claim.stage];
    if (role && role !== 'integrator') running[role] = (running[role] ?? 0) + 1;
  }
  // The integrator runs once per merge target (WI-0262): its running agents are counted per target, from the claims.
  const integratorsRunning = new Map();
  for (const { target } of integratorClaims) integratorsRunning.set(target, (integratorsRunning.get(target) ?? 0) + 1);
  // Urgent caps (WI-0237). A role's running agents are its claims, of every priority, and the agents this list has
  // already started for it; no claim is labelled regular or reserve. A non-urgent candidate starts while they are
  // below caps[role], a candidate whose effectivePriority (computed above, in this classification) is urgent while
  // they are below caps[role] + urgentCaps[role], so urgent work fills the regular cap first and the reserve frees
  // first. A skipped candidate does not stop later ones. The integrator has no urgent cap. `capacity` reports, per
  // role with an urgent cap, the running count when classified and the urgent candidates held because both were full.
  const urgentCaps = effectiveUrgentCaps(config);
  const capacity = Object.fromEntries(Object.entries(urgentCaps).map(([role, reserved]) => [role, { running: running[role] ?? 0, caps: config.caps[role], urgentCaps: reserved, held: [] }]));
  const start = [];
  // Waiting times are read only for candidates of the two integrator stages, once each.
  const waitingSince = new Map();
  const waited = (item) => {
    if (!waitingSince.has(item.workItemId)) waitingSince.set(item.workItemId, tipAuthorTime(objects, item.branch));
    return waitingSince.get(item.workItemId);
  };
  const integrators = (left, right) => INTEGRATOR_STAGES.includes(left.stage) && INTEGRATOR_STAGES.includes(right.stage);
  const effectiveRank = (item) => ranking.get(item.workItemId).effectiveRank;
  const candidates = items
    .filter((item) => START_ORDER.includes(item.stage) && !claimOf.has(item.workItemId))
    .sort((left, right) => effectiveRank(left) - effectiveRank(right)
      || right.unblocksWeight - left.unblocksWeight
      || right.unblocksCount - left.unblocksCount
      || startPlace(left.stage) - startPlace(right.stage)
      || (integrators(left, right) ? compareNumbers(waited(left), waited(right)) : 0)
      || START_ORDER.indexOf(left.stage) - START_ORDER.indexOf(right.stage)
      || compareIds(left.workItemId, right.workItemId));
  // The cap of a role: the integrator's is per merge target.
  const capOf = (role) => (role === 'integrator' ? config.caps.integratorPerTarget : config.caps[role]);
  // The merge target of an integrator candidate: its work item's merge target, the primary branch for a planning merge.
  const targetOf = (item) => (item.stage === 'plan-integrate' ? fallbackPrimary : item.primaryBranch ?? fallbackPrimary);
  const runningOf = (item, role) => (role === 'integrator' ? integratorsRunning.get(targetOf(item)) ?? 0 : running[role] ?? 0);
  // Whether a candidate's cap, urgent cap and locks let it start while its role (for the integrator: its merge target) runs `count` agents.
  const capAllows = (item, role, count) => count < capOf(role) + (ranking.get(item.workItemId).fields.effectivePriority === 'urgent' ? urgentCaps[role] ?? 0 : 0);
  const locksAllow = (item, role) => role !== 'integrator' || !(locks.integrator[targetOf(item)] || locks.mainCheckout?.owner === REQUEST_FILER);
  // WI-0251, per merge target: while an `integrate` candidate can start, no `plan-integrate` candidate of the same
  // merge target does. Every planning merge stays a candidate, so the counts still report it.
  const integrationCanStart = new Set(candidates
    .filter((item) => item.stage === 'integrate' && capAllows(item, 'integrator', runningOf(item, 'integrator')) && locksAllow(item, 'integrator'))
    .map(targetOf));
  for (const item of candidates) {
    const role = ROLE_OF_STAGE[item.stage];
    const count = runningOf(item, role);
    const urgent = ranking.get(item.workItemId).fields.effectivePriority === 'urgent';
    if (!capAllows(item, role, count)) {
      if (urgent) capacity[role]?.held.push(item.workItemId);
      continue;
    }
    if (!locksAllow(item, role)) continue;
    if (item.stage === 'plan-integrate' && integrationCanStart.has(targetOf(item))) continue;
    if (role === 'integrator') integratorsRunning.set(targetOf(item), count + 1);
    else running[role] = count + 1;
    start.push({
      workItemId: item.workItemId, stage: item.stage, agent: AGENT_OF_ROLE[role], ...(item.round !== undefined ? { round: item.round } : {}),
      ...(item.model ? { model: item.model } : {}), capacity: count < capOf(role) ? 'regular' : 'reserve',
      prompt: buildPrompt(root, item.primaryBranch ?? fallbackPrimary, item),
      ...ranking.get(item.workItemId).fields,
    });
  }
  if (steward.due && !locks.steward && !claimOf.has('steward')) {
    start.push({
      workItemId: 'steward', stage: 'steward', agent: AGENT_OF_ROLE.steward,
      prompt: [`Repository: ${root}`, `Primary branch: ${fallbackPrimary}`, 'Stage: steward', `Completed since the last review: ${uncovered.join(', ')}`].join('\n'),
    });
  }
  // Stability improver: due after `stabilityImproverEvery` work items completed on the primary branch that
  // its coverage record (in this repository's Git common directory) does not cover. No record, no start:
  // scripts/launch.mjs records the baseline.
  const coverage = readStabilityCoverage(root);
  const notReviewed = coverage ? completed.filter((id) => !coverage.covered.includes(id)) : [];
  if (coverage && notReviewed.length >= config.stabilityImproverEvery && !claimOf.has('stability-improver')) {
    start.push({
      workItemId: 'stability-improver', stage: 'stability-improver', agent: AGENT_OF_ROLE.stabilityImprover,
      prompt: [`Repository: ${root}`, `Primary branch: ${fallbackPrimary}`, 'Stage: stability-improver', `Completed since the last review: ${notReviewed.join(', ')}`].join('\n'),
    });
  }

  const counts = {};
  for (const item of items) counts[item.stage] = (counts[item.stage] ?? 0) + 1;
  const requests = pendingRequests(root);
  counts['requires-approval'] = requests.length;
  // Startable: the start candidates (start-order stages that no claim holds), whether or not a cap lets them start.
  const byEffectivePriority = (list) => Object.fromEntries(PRIORITIES.map((priority) => [priority, list.filter((item) => item.effectivePriority === priority).length]));
  counts.byEffectivePriority = { startable: byEffectivePriority(candidates), blocked: byEffectivePriority(items.filter((item) => item.stage === 'blocked')) };
  return {
    schema: DISPATCH_PREVIEW_SCHEMA,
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
  };
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  const start = option(argv, 'repository') ?? process.cwd();
  const root = repositoryRoot(start);
  if (!root) {
    console.error(`Not inside a Git repository: ${start}`);
    process.exit(1);
  }
  console.log(JSON.stringify(classifyRepository(root, { primary: option(argv, 'primary') }), null, 2));
}
