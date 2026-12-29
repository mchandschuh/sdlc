#!/usr/bin/env node
// Adapter over `sdlc work-item dispatch agents` for the orchestrator scripts.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-dispatch-preview.mjs [--repository <path>] [--primary <branch>]
//
// The dispatch classification (WI-0119) lives in src/core/work-item-dispatch-agents.ts and is run by the CLI
// command `sdlc work-item dispatch agents [--json]`, which sdlc-claude-entry runs. This module classifies nothing:
// it holds no stage, round, prompt, cap or start-order rule. `classifyRepository(root, options)` keeps its
// synchronous signature and its options (`config`, `primary`) and returns the report of that code, loaded from the
// build (dist/) of the same sdlc checkout; `reviewLimitState` and the command-line tail below do the same. Run
// `yarn build` in the checkout after changing src/core/work-item-dispatch-agents.ts.
//
// The one thing the classification of this script did that the command does not is a write: each call first applies
// a change of the orchestrator configuration file to the running session (`reloadConfig` of
// sdlc-orchestrator-lib.mjs), which stores a valid change and logs it as a `config-changed` event, and an invalid
// file leaves the last valid configuration in force. The command is read-only, so that write stays here, before the
// call is delegated; the report, including its `config-invalid` attention entry, is the command's. A configuration
// passed in by the caller is used as given and is never stored.
//
// Why this module and tests/claude-entry-dispatch.test.ts stay instead of being retired:
// - sdlc-dispatch-watch.mjs, sdlc-status.mjs and sdlc-orchestrator-state.mjs import `classifyRepository`,
//   `planningOverlap`, `scopeRequestCheck`, `reviewLimitState` and `fallbackPrimaryBranch` synchronously from this
//   path, and launch.mjs reaches them through those scripts. Other work items own them, so their import stays valid.
// - `planningOverlap` and `scopeRequestCheck` back state-script subcommands (`planning-overlap`, `scope-request`)
//   that are not classification; they read committed Git objects with the helpers below and stay as they were.
// - tests/claude-entry-dispatch.test.ts proves the dispatcher's rules (WI-0073, WI-0086, WI-0091, WI-0097, WI-0099,
//   WI-0110, WI-0111 and the other work items whose markers it carries) through `classifyRepository`. Moving those
//   tests to the command would modify their markers, which the pre-commit testCase rule and the WI-0121 re-pin rule
//   do not allow; through this adapter they now prove the command's code.
//
// Work-item facts come only from committed Git objects (the primary branch, each planning branch and each
// context branch), never from a working tree, so another agent's uncommitted edits never change the result.
//
// Committed records, task lists and branch existence are read with a few `git cat-file --batch` processes
// per call (CommittedObjects), and each history query runs once per call. Nothing read from Git is kept after the
// exported call returns, so every call sees the repository as it is then.

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { git, reloadConfig, repositoryRoot, withCommonDirectoryMemo } from './sdlc-orchestrator-lib.mjs';

const WORK_ITEMS = '.docs/work-items';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const TASK_FILE = /\.(?:ya?ml|json)$/u;

/**
 * The compiled core of `sdlc work-item dispatch agents`, from dist/ of the checkout this script belongs to
 * (`require` of an ES module is synchronous). Loaded on first use, so importing this module needs no build.
 */
function dispatchAgents() {
  try {
    return createRequire(import.meta.url)('../../dist/core/work-item-dispatch-agents.js');
  } catch (error) {
    throw new Error(`The dispatch classification is not built: run \`yarn build\` in the sdlc checkout (${error instanceof Error ? error.message : String(error)})`);
  }
}

function planningBranch(workItemId) {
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

/**
 * Adds to `found` every `ownedPaths` entry anywhere in `value` (a task envelope), without trailing slashes. The one
 * reading of a task's ownedPaths: `scopeRequestCheck`, `planningOverlap` and `sdlc work-item paths-check` use it.
 */
export function collectOwnedPaths(value, found) {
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

/** Whether two paths are equal or one lies below the other at a `/` boundary (`src/a` and `src/a/b.ts`, not `src/ab.ts`). */
export function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * Whether the ownedPaths entry `entry` covers `path`: the path equals the entry or lies below it at a `/` boundary.
 * Both are normalized (`normalizePath`). The one comparison `scopeRequestCheck` and `sdlc work-item paths-check` share.
 */
export function ownedPathCovers(entry, path) {
  return entry === path || path.startsWith(`${entry}/`);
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

/** A repository-relative path without a leading `./` and without trailing slashes. */
export function normalizePath(path) {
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
    if ([...owned].some((entry) => ownedPathCovers(entry, path))) problems.push(`${path} is already inside the ownedPaths of ${taskUid}`);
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

/**
 * The stages `pause` and `resume` of sdlc-orchestrator-state.mjs accept besides `all` (WI-0231): the stages a start
 * entry of the classification can have, from the compiled core, which holds the start order.
 */
export function pausableStages() {
  return [...dispatchAgents().PAUSABLE_STAGES];
}

/** The primary branch `classifyRepository(root)` reports when no primary branch is given: master if it exists, else main. */
export function fallbackPrimaryBranch(root) {
  return refExists(new CommittedObjects(root), 'refs/heads/master') ? 'master' : 'main';
}

/**
 * What `wait-planning` records for the `--on` value `value` (WI-0384): a bare identifier or a global work-item reference,
 * one to the repository at `root` as its bare identifier; null for every other value. A bare identifier needs no build.
 */
export function planningWaitEntry(root, value) {
  return WORK_ITEM_ID.test(value) ? value : dispatchAgents().planningWaitEntry(root, value);
}

/** The recorded planning wait of `root` after `added` joins `recorded`, each work item once however it is spelled. */
export function planningWaitUnion(root, recorded, added) {
  return [...recorded, ...added].every((entry) => WORK_ITEM_ID.test(entry))
    ? [...new Set([...recorded, ...added])]
    : dispatchAgents().planningWaitUnion(root, recorded, added);
}

/** `reviewLimitState` of the command's code: what `merge-as-is` of sdlc-orchestrator-state.mjs needs to know about `workItemId`. */
export function reviewLimitState(root, workItemId, options = {}) {
  return dispatchAgents().reviewLimitState(root, workItemId, options);
}

/**
 * Classify every work item of `root` and decide what to start: the report of `sdlc work-item dispatch agents`, for
 * `options.primary` and `options.config` when given. Applies a change of the configuration file to the session first
 * (see the header), unless the caller passes the configuration.
 */
export function classifyRepository(root, options = {}) {
  return withCommonDirectoryMemo(() => {
    if (!options.config) reloadConfig(root);
    return dispatchAgents().classifyRepositoryAgents(root, { primary: options.primary, config: options.config });
  });
}

/**
 * `items` (the `integrate` items of a classification of `root`, with their `effectivePriority`, `unblocksWeight`,
 * `unblocksCount` and `branch`) in the order the start list ranks `integrate` candidates, as a new array. The merge
 * train (sdlc-merge-train.mjs, WI-0274) orders its items with it; the comparison is the command's code, not a rule of
 * this script.
 */
export function rankIntegrationCandidates(root, items) {
  return dispatchAgents().rankIntegrationCandidates(root, items);
}

/**
 * Why the integrator's stage-`integrate` preconditions do not hold for `workItemId`, as one sentence each; empty when
 * they hold. The merge train takes an item only when this list is empty. The rules are the command's code.
 */
export function integrationPreconditionProblems(root, workItemId, options = {}) {
  return dispatchAgents().integrationPreconditionProblems(root, workItemId, options);
}

/**
 * What the branch refresher (sdlc-branch-refresher.mjs, WI-0275) takes from one classification: `report`, the report
 * `classifyRepository` returns; `order`, the work items of stage `integrate` that no claim holds, in the order the start
 * list ranks its `integrate` candidates, whatever the caps and locks that limit the start list; and `precedence`, the
 * work items among them whose accepted re-review (WI-0201) gives them precedence over other integrations. The rules
 * are the code of src/core/work-item-dispatch-agents.ts; this adapter only delegates, as `classifyRepository` does.
 */
export function classifyForRefresh(root, options = {}) {
  return withCommonDirectoryMemo(() => {
    if (!options.config) reloadConfig(root);
    return dispatchAgents().classifyRepositoryForRefresh(root, { primary: options.primary, config: options.config });
  });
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
