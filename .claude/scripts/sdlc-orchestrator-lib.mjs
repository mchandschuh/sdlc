// Shared configuration and runtime-state helpers for the sdlc orchestrator
// (scripts/launch.mjs, sdlc-dispatch-preview.mjs, sdlc-orchestrator-state.mjs, sdlc-agent-guard.mjs).
//
// Configuration, in six layers resolved by the one function of sdlc-configuration.mjs, lowest first (objects
// member by member; arrays, the gates included, and scalars replaced): <sdlc>/config/defaults.json, then
// <sdlc home>/config.json, then <sdlc home>/repositories/<slug>-<id8>/config.json (per user, never committed),
// then the .sdlc/config.json committed on the primary branch (team policy keys only), then the config.json of the
// directory SDLC_CONFIG names, then launch.mjs's command-line options. <sdlc home> is SDLC_HOME when set and not
// empty, otherwise ~/.sdlc. launch.mjs writes the effective result into the target repository's Git common
// directory, where every script and agent reads it, and records the options next to it. The dispatch
// classification recomputes the effective configuration from the repository's layers and those options
// (reloadConfig), so an edit to a layer applies at the next classification of a running session; a claim keeps
// the configuration in force when it was recorded, for the agent that holds it.
//
// Runtime state lives in the target repository's Git common directory, never in a working tree
// (found with `commonDirectory`, remembered for the length of one operation by `withCommonDirectoryMemo`):
//   sdlc-orchestrator/config.json       effective configuration for this repository
//   sdlc-orchestrator/session.json      the command-line overrides of the session (no path of a configuration layer)
//   sdlc-orchestrator/entry.lock/       held by launch.mjs for the life of the session (real pid)
//   sdlc-orchestrator/claims/<ID>.json  one running agent per work item
//   sdlc-orchestrator/items/<ID>.json   per-item facts Git cannot carry (upgrade and send-back requests,
//                                       handoffs, scope requests, re-review requests,
//                                       needs-user flags, the outcome of the last pass of the branch refresher)
//   sdlc-orchestrator/handoffs/<ID>.md  the brief for an implementer a branch was handed to
//   sdlc-orchestrator/state-locks/      the locks of a change (WI-0345): items/<ID>.lock/ for the item state of one work
//                                       item, pauses.lock/ for pauses.json. A lock is held while its directory holds a
//                                       file, named <pid>-<uuid> after its holder; empty directories may stay
//   sdlc-orchestrator/events.jsonl      append-only event log (evidence for the steward)
//   sdlc-orchestrator/steward.json      (consumer repositories only) the steward state: { covered: [IDs] },
//                                       the completed work items a process review already covered
//   sdlc-orchestrator/primary-gates/<branch>.json
//                                       the gate result recorded for the tip of a primary branch
//                                       (sdlc-orchestrator-state.mjs primary-gates); the branch name is
//                                       URI-encoded
//   sdlc-orchestrator/primary-gates-passed/<branch>.json
//                                       the last commit of a primary branch whose gate result passed, { branch,
//                                       commit, at }, kept when a later result overwrites the one above (WI-0273);
//                                       the branch name is URI-encoded
//   sdlc-orchestrator/master-broken/<branch>.json
//                                       the master-broken signal of a primary branch while it is set (WI-0273):
//                                       { branch, tip, gates: [failing commands], firstBadMerge, lastGood, at },
//                                       set by a failing `primary-gates-verify`, removed by a passing result for
//                                       its tip or a commit that contains it; the branch name is URI-encoded
//   sdlc-orchestrator/primary-gates-locks/<branch>.lock/
//                                       short mutex of the commands that update the three files above for one
//                                       branch; it holds the pid of its owner, and a dead owner holds nothing
//   sdlc-orchestrator/gate-turns/       one file per `gate-run`, `load-run`, `primary-gates` or
//                                       `primary-gates-verify` run (and bisect probe) waiting for or holding a
//                                       turn, named <pid>-<runId> (a run that names a work item adds -<0 for a
//                                       gate run, 1 for a load-run>-<its hex>), holding its ticket; a file whose
//                                       pid is dead holds nothing
//   sdlc-orchestrator/stability-improver.json   the stability improver's coverage: { reviewedAt, covered:
//                                       [work-item ids] }, written only by the state script
//   sdlc-orchestrator/pauses.json       the user's pauses of dispatching (WI-0231): { pauses: [{ stage, reason,
//                                       at }] }, one record per stage name or `all`, written only by the state
//                                       script (`pause`, `resume`) and applied by the dispatch classification to
//                                       its start list; it outlasts every session, claim and relaunch
//   sdlc-orchestrator/merge-train.json  the merge train's record (WI-0274, sdlc-merge-train.mjs): { pid,
//                                       primaryBranch, primaryTip, left: [{ workItemId, tip, reason }], at }, written
//                                       at the end of each pass; the classification reads it only while `pid` is alive
//   sdlc-integrator.lock/               the integrator lock of the primary branch (master when refs/heads/master exists,
//                                       otherwise main): one integrator at a time per merge target
//   sdlc-integrator.lock.<branch>/      the integrator lock of any other merge target; the branch name is URI-encoded
//   sdlc-branch.lock.<ID>/              the branch lock of one work item's context branch (WI-0275): held by the branch
//                                       refresher while it rebases and tests the branch; the owner record has `pid`
//   sdlc-main-checkout.lock/            short mutex for commands that switch the main checkout
//
// The steward lock and the sdlc repository's steward state are not per repository; they live in the sdlc home
// (WI-0286), `<sdlc home>/steward/` (SDLC_HOME when set and not empty, otherwise ~/.sdlc), outside every repository
// and whatever sdlc root the scripts run from:
//   steward/sdlc-steward.lock/          one steward across all repositories
//   steward/state.json                  the sdlc repository's steward state { reviewedAt, covered: [IDs] }, which
//                                       only the state script writes; `reviewedAt` is also set there by a review of
//                                       any repository
// The sdlc repository is the repository that shares the Git common directory of the repository the user setting
// `sdlcSourceRepository` names (null by default: then no repository is the sdlc repository, whatever checkout or
// bundle the scripts run from). Every other repository keeps its steward state in
// sdlc-orchestrator/steward.json. No steward state holds a repository path. Request drafts for the sdlc repository
// go to the main checkout of that repository, or without the setting to <sdlc home>/repositories/<slug>-<id8>/drafts/
// (`filingTarget`).

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  loadDefaults, MODEL_ALIASES, mergeConfigurations, readIdentitySync, resolveConfiguration, SESSION_SCHEMA, sdlcHome as configuredSdlcHome, validateConfig,
} from './sdlc-configuration.mjs';

export const SDLC_ROOT = resolve(import.meta.dirname, '..', '..');
// Where the sdlc repository kept its steward state before it moved to <sdlc home>/steward/state.json.
export const COMMITTED_STEWARD_STATE_PATH = '.docs/process-reviews/state.json';
export { MODEL_ALIASES, validateConfig };
export const LOCK_NAMES = ['integrator', 'main-checkout', 'steward', 'branch'];
export const MAIN_CHECKOUT_LOCK_MAX_AGE_MS = 15 * 60 * 1000;
/** The owner name the merge train (sdlc-merge-train.mjs) takes the integrator and main-checkout locks under. */
export const MERGE_TRAIN_OWNER = 'sdlc-merge-train';

/**
 * The shipped defaults: config/defaults.json of this sdlc root, without `schema`. It sets every orchestrator key
 * (the request acceptance stage `acceptance` included: 'on' classifies a request without a decision `accept`,
 * or `blocked` while the repository guidelines are missing or invalid; 'off' classifies it as before).
 */
export const DEFAULT_CONFIG = loadDefaults(SDLC_ROOT);

export function git(directory, args) {
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

export function repositoryRoot(start) {
  return git(start, ['rev-parse', '--show-toplevel'])?.trim();
}

// Common directories found while `withCommonDirectoryMemo` runs, by root; undefined outside it.
let commonDirectoryMemo;
// The sdlc source repository setting found while `withCommonDirectoryMemo` runs, by root; undefined outside it.
let sourceRepositoryMemo;

/**
 * Runs `operation` with every common directory it looks up remembered by root, so one classification or
 * one state command asks Git once per repository instead of once per state, claim and lock read. The
 * memo ends with the operation: a later call looks the directory up again. Failed lookups are not kept.
 */
export function withCommonDirectoryMemo(operation) {
  if (commonDirectoryMemo !== undefined) return operation();
  commonDirectoryMemo = new Map();
  sourceRepositoryMemo = new Map();
  try {
    return operation();
  } finally {
    commonDirectoryMemo = undefined;
    sourceRepositoryMemo = undefined;
  }
}

export function commonDirectory(root) {
  if (commonDirectoryMemo?.has(root)) return commonDirectoryMemo.get(root);
  const value = git(root, ['rev-parse', '--git-common-dir'])?.trim();
  const directory = value ? resolve(root, value) : undefined;
  if (directory !== undefined) commonDirectoryMemo?.set(root, directory);
  return directory;
}

export function stateDirectory(root) {
  const common = commonDirectory(root);
  if (!common) throw new Error(`Not inside a Git repository: ${root}`);
  return join(common, 'sdlc-orchestrator');
}

/** undefined when the file is missing, null when it is not valid JSON. */
export function readJsonFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function writeJsonFile(path, value) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The one merge of sdlc-configuration.mjs: objects merge member by member, everything else (arrays included) is replaced. */
export const mergeConfig = mergeConfigurations;

/**
 * The urgent cap of every role that has one: `config.urgentCaps` over DEFAULT_CONFIG's, so a missing role, or one whose
 * value validateConfig would reject, keeps its default. Other keys of `config.urgentCaps` (`integrator`) are ignored.
 */
export function effectiveUrgentCaps(config) {
  const configured = isObject(config?.urgentCaps) ? config.urgentCaps : {};
  const valid = (value) => Number.isInteger(value) && value >= 0;
  return Object.fromEntries(Object.keys(DEFAULT_CONFIG.urgentCaps).map((role) => [role, valid(configured[role]) ? configured[role] : DEFAULT_CONFIG.urgentCaps[role]]));
}

function configPath(root) {
  return join(stateDirectory(root), 'config.json');
}

function sessionPath(root) {
  return join(stateDirectory(root), 'session.json');
}

/**
 * The effective configuration of the repository whose main checkout (or linked worktree) is `root`, resolved by the
 * one function of sdlc-configuration.mjs from the sdlc root of this library, the process environment and the
 * repository's layers, with `flags` (the launch options) as the highest layer. Returns { config, layers, origins,
 * problems, file }; see resolveConfiguration. Writes nothing.
 */
export function resolveRepositoryConfiguration(root, { flags, locations = false } = {}) {
  return resolveConfiguration({ sdlcRoot: SDLC_ROOT, repository: root, environment: process.env, flags, locations });
}

/**
 * Records a session's configuration for `root`, as scripts/launch.mjs does at every launch: the effective
 * configuration (config.json) and what it is computed from (session.json: the launch options only, in the shape
 * of schemas/sdlc-orchestrator-session/v1), so reloadConfig can recompute it from the repository's layers. Throws
 * when the result is not valid.
 */
export function recordSession(root, { overrides = {} } = {}) {
  const { config, problems } = resolveRepositoryConfiguration(root, { flags: overrides, locations: true });
  if (!config) throw new Error(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
  // JSON drops the options that were not given, so only given options are recorded.
  writeJsonFile(sessionPath(root), { schema: SESSION_SCHEMA, overrides: JSON.parse(JSON.stringify(overrides)) });
  writeJsonFile(configPath(root), config);
  return config;
}

/**
 * The effective configuration of `root`: what launch.mjs wrote (or the last change reloadConfig stored), else the
 * shipped defaults. With `workItemId`, the configuration recorded in that work item's claim, so a running agent
 * keeps the values it was started with; without such a claim, the current one.
 */
export function loadConfig(root, workItemId) {
  if (workItemId !== undefined) {
    const claimed = readJsonFile(claimPath(root, workItemId))?.config;
    if (isObject(claimed)) return mergeConfig(DEFAULT_CONFIG, claimed);
  }
  const effective = readJsonFile(configPath(root));
  return mergeConfig(DEFAULT_CONFIG, isObject(effective) ? effective : {});
}

/**
 * The configuration of the session of `root` as the dispatch classification sees it. Returns { config, invalid?,
 * recorded, stored?, layers? } and writes nothing:
 * - No session record in the shape of schemas/sdlc-orchestrator-session/v1 (no session, or one launched before this
 *   shape, which names configuration files): the stored configuration, unchanged (`recorded` false); recomputing it
 *   would drop command-line options that were never recorded.
 * - A recorded session: the configuration the repository's layers and the recorded options resolve to
 *   (resolveConfiguration, the options as the highest layer), with the `stored` one for comparison.
 * - An invalid layer: the stored configuration stays in force, and `invalid` names the file that introduced the
 *   first problem, and the problems.
 */
export function sessionConfiguration(root) {
  const session = readJsonFile(sessionPath(root));
  if (!isObject(session) || session.schema !== SESSION_SCHEMA) return { config: loadConfig(root), recorded: false };
  const stored = readJsonFile(configPath(root));
  const overrides = isObject(session.overrides) ? session.overrides : {};
  const { config, problems, file, layers } = resolveRepositoryConfiguration(root, { flags: overrides });
  if (!config) {
    const kept = isObject(stored) ? stored : overrides;
    return { config: mergeConfig(DEFAULT_CONFIG, kept), invalid: { file, problems }, recorded: true, stored };
  }
  return { config, recorded: true, stored, layers };
}

/**
 * Applies a change of a configuration layer to the session of `root`, for the dispatch classification
 * (sessionConfiguration decides what the configuration is). Returns { config, invalid? }. When the recomputed
 * configuration differs from the stored one it is stored and logged once as a `config-changed` event; an invalid
 * layer writes nothing.
 */
export function reloadConfig(root) {
  const { config, invalid, recorded, stored, layers } = sessionConfiguration(root);
  if (invalid) return { config, invalid };
  if (recorded && !isDeepStrictEqual(stored, config)) {
    writeJsonFile(configPath(root), config);
    logEvent(root, { type: 'config-changed', layers, config });
  }
  return { config };
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** The owner record of the running entry session, with `alive`; null when no entry lock exists. */
export function entryOwner(root) {
  const lock = join(stateDirectory(root), 'entry.lock');
  if (!existsSync(lock)) return null;
  const owner = readJsonFile(join(lock, 'owner.json')) ?? {};
  return { ...owner, alive: isAlive(owner?.pid) };
}

/**
 * A record written under an entry session is stale when that session is gone: its pid is dead, or a
 * different entry session now holds the repository. Records written without an entry session (the
 * agent was started by hand) cannot be judged and are treated as live.
 */
export function isStale(record, entry) {
  if (!Number.isInteger(record?.entryPid)) return false;
  if (!isAlive(record.entryPid)) return true;
  return entry !== null && Number.isInteger(entry.pid) && entry.pid !== record.entryPid;
}

const INTEGRATOR_LOCK = 'sdlc-integrator.lock';

/** The primary branch of the repository at `root`: master when refs/heads/master exists, otherwise main. */
export function defaultPrimaryBranch(root) {
  return git(root, ['rev-parse', '--verify', '--quiet', 'refs/heads/master']) === undefined ? 'main' : 'master';
}

/**
 * The directory name of the integrator lock of merge target `target` when `primary` is the primary branch: the
 * `sdlc-integrator.lock` of today for the primary branch (and for no target), `sdlc-integrator.lock.<branch>`
 * with the branch URI-encoded for any other, so no branch name leaves the Git common directory.
 */
export function integratorLockName(target, primary) {
  return target === undefined || target === primary ? INTEGRATOR_LOCK : `${INTEGRATOR_LOCK}.${encodeURIComponent(target)}`;
}

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const BRANCH_LOCK_PREFIX = 'sdlc-branch.lock.';

/**
 * The directory of lock `name`. The integrator lock is one lock per merge target (`target`); the branch lock is one
 * lock per work item (`workItemId`, a work-item identifier, the only value that ever names a path).
 */
function lockDirectory(root, name, target, workItemId) {
  if (!LOCK_NAMES.includes(name)) throw new Error(`unknown lock "${name}"; expected one of ${LOCK_NAMES.join(', ')}`);
  if (target !== undefined && name !== 'integrator') throw new Error(`only the integrator lock has a merge target; "${name}" has none`);
  // One steward across every repository, whatever sdlc root the scripts run from: the lock is in the sdlc home.
  if (name === 'steward') return join(sdlcHome(), 'steward', 'sdlc-steward.lock');
  const common = commonDirectory(root);
  if (!common) throw new Error(`Not inside a Git repository: ${root}`);
  if (name === 'branch') {
    if (typeof workItemId !== 'string' || !WORK_ITEM_ID.test(workItemId)) throw new Error('the branch lock is held per work item: name it with a work-item identifier');
    return join(common, `${BRANCH_LOCK_PREFIX}${workItemId}`);
  }
  if (name === 'integrator') return join(common, integratorLockName(target, defaultPrimaryBranch(root)));
  return join(common, `sdlc-${name}.lock`);
}

/**
 * null when the lock is free; otherwise its owner record (possibly empty). The integrator lock is one lock per
 * merge target: `target` names it, and without one it is the primary branch's lock. The branch lock is one lock per
 * work item: `workItemId` names it, and a branch lock without one is never held.
 */
export function lockOwner(root, name, target, workItemId) {
  let lock;
  try {
    lock = lockDirectory(root, name, target, workItemId);
  } catch {
    return null;
  }
  if (!existsSync(lock)) return null;
  return readJsonFile(join(lock, 'owner.json')) ?? {};
}

/** The held integrator locks: an object from each merge target whose lock is held, in name order, to its owner record. */
export function integratorLocks(root) {
  const common = commonDirectory(root);
  if (!common || !existsSync(common)) return {};
  const primary = defaultPrimaryBranch(root);
  const held = [];
  for (const entry of readdirSync(common)) {
    let target;
    if (entry === INTEGRATOR_LOCK) target = primary;
    else if (entry.startsWith(`${INTEGRATOR_LOCK}.`)) {
      try {
        target = decodeURIComponent(entry.slice(INTEGRATOR_LOCK.length + 1));
      } catch {
        continue;
      }
    } else continue;
    held.push([target, entry]);
  }
  return Object.fromEntries(held.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([target, entry]) => [target, readJsonFile(join(common, entry, 'owner.json')) ?? {}]));
}

/** The held branch locks (WI-0275): an object from each work item whose branch lock is held, in id order, to its owner record. */
export function branchLocks(root) {
  const common = commonDirectory(root);
  if (!common || !existsSync(common)) return {};
  const held = readdirSync(common)
    .filter((entry) => entry.startsWith(BRANCH_LOCK_PREFIX) && WORK_ITEM_ID.test(entry.slice(BRANCH_LOCK_PREFIX.length)))
    .map((entry) => entry.slice(BRANCH_LOCK_PREFIX.length))
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }));
  return Object.fromEntries(held.map((id) => [id, readJsonFile(join(common, `${BRANCH_LOCK_PREFIX}${id}`, 'owner.json')) ?? {}]));
}

/**
 * Atomic: returns { acquired: true } or { acquired: false, owner }. `target` is the integrator lock's merge target; the
 * branch lock is the work item the `owner` record names (`owner.workItemId`).
 */
export function acquireLock(root, name, owner, target) {
  const lock = lockDirectory(root, name, target, owner.workItemId);
  mkdirSync(resolve(lock, '..'), { recursive: true });
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error?.code === 'EEXIST') return { acquired: false, owner: readJsonFile(join(lock, 'owner.json')) ?? {} };
    throw error;
  }
  const record = { ...owner, repository: root, entryPid: entryOwner(root)?.pid ?? null, at: new Date().toISOString() };
  writeJsonFile(join(lock, 'owner.json'), record);
  return { acquired: true, owner: record };
}

/**
 * Releases lock `name` (the integrator lock of merge target `target`) for its holder only: the caller
 * ({ owner, workItemId? }) must have the owner record's `owner` and, when the record holds a `workItemId`,
 * that work item. With `override` the lock is released whoever holds it. Returns { released, heldBy }:
 * heldBy is the owner record of a held lock (possibly empty), null when the lock was free.
 */
export function releaseLock(root, name, caller, { override = false, target } = {}) {
  const lock = lockDirectory(root, name, target, caller.workItemId);
  if (!existsSync(lock)) return { released: false, heldBy: null };
  const heldBy = readJsonFile(join(lock, 'owner.json')) ?? {};
  const holder = heldBy.owner === caller.owner && (heldBy.workItemId === undefined || heldBy.workItemId === caller.workItemId);
  if (!holder && !override) return { released: false, heldBy };
  rmSync(lock, { recursive: true, force: true });
  return { released: true, heldBy };
}

export function listClaims(root) {
  const directory = join(stateDirectory(root), 'claims');
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => readJsonFile(join(directory, name)))
    .filter(isObject);
}

/** The merge train's record of `root`'s repository: `<git-common-dir>/sdlc-orchestrator/merge-train.json`. */
export function mergeTrainRecordPath(root) {
  return join(stateDirectory(root), 'merge-train.json');
}

export function claimPath(root, workItemId) {
  return join(stateDirectory(root), 'claims', `${workItemId}.json`);
}

export function itemStatePath(root, workItemId) {
  return join(stateDirectory(root), 'items', `${workItemId}.json`);
}

export function readItemState(root, workItemId) {
  const state = readJsonFile(itemStatePath(root, workItemId));
  return isObject(state) ? state : {};
}

/** A change of `updateItemState` or `updatePauses` returns this to leave the file as it is. */
export const KEEP_STATE = Symbol('keep-state');

// ---- one protected step for a change of item or pause state (WI-0345) --------------------------------------------
//
// `updateItemState` and `updatePauses` read, decide, and write or delete while they hold a lock across processes, so two
// processes never start a change from the same state. They are the only writers of items/<ID>.json and pauses.json;
// readers take no lock, which the replacement of a file by rename keeps valid.
//
// A lock is a directory that is held while it holds a file, named <pid>-<uuid> for one acquisition of one process. It is
// taken by renaming a directory that already holds the taker's file onto the lock path, which fails while the lock
// directory is not empty, so a held lock always names its holder. Releasing it, and recovering it from a holder whose
// process is gone, removes only that one uniquely named file and then the directory when it is empty: neither can remove
// the lock of a later holder. The lock is the innermost one: a `change` runs while it is held, so it takes no other lock
// and waits for nothing.
//
// Every caller in .claude/scripts that changes an item state or the pause state, with the locks held at that call before
// WI-0345 (the locks the caller takes itself and, for a state-script command another script runs, the locks that script
// holds while the command runs).
//
// Commands of sdlc-orchestrator-state.mjs, run by an agent or a user; the command itself takes no other lock:
//   planning              sets the `planning` record                                                    none
//   handoff               writes the brief handoffs/<ID>.md, sets `handoff`                             none
//   flag                  sets `needsUser`                                                              none
//   hold                  sets `hold`                                                                   none
//   wait-planning         sets or extends `planningWait`                                                none
//   clear                 removes the records of its --key (all of them, and the brief, for `all`)      none
//   rereview              sets `reReview`                                                               none
//   scope-request         sets `scopeRequest`                                                           none
//   scope-resolve         removes `scopeRequest`, sets `needsUser` when rejected                        none
//   amend-request         sets `amendment`                                                              none
//   amend-resolve         removes `amendment`, sets `needsUser` when rejected                           none
//   merge-as-is           sets `mergeAsIs`                                                              none
//   escalate              sets `escalation`                                                             none
//   escalation-decide     moves `escalation` to `escalationDecisions`, sets `needsUser` when rejected   none
//   primary-gates-admit   sets `primaryGatesAdmission`                                                  none
//   pause                 adds or replaces a pause in pauses.json                                       none
//   resume                removes a pause from pauses.json                                              none
//   land-plan             removes `planning` (cleanup step clear-planning-state)                        integrator lock of the primary branch, which it takes itself
//
// Calls of these functions by other scripts:
//   sdlc-merge-train.mjs, `clearRecord` from `remembered` in `select`: removes `mergeTrainEjection` or `mergeTrainConflict`   none
//   sdlc-merge-train.mjs, `recordConflict` from `select`: sets `mergeTrainConflict`                                           none
//   sdlc-merge-train.mjs, `ejectedLine` from `processItem`: sets `mergeTrainEjection`                                         integrator lock
//   sdlc-branch-refresher.mjs, `record` in `refresh`: sets `refresh`                                                          branch lock of the work item
//
// Commands above that other scripts run as child processes, with the locks the running script holds:
//   sdlc-merge-train.mjs, `processItem`: `clear --key rereview` after a merge                     integrator lock, main-checkout lock
//   sdlc-merge-train.mjs, `processItem`: `flag` when the train stops after a merge                integrator lock (main-checkout released before)
//   sdlc-merge-train.mjs, `landPlanLocked`: `clear --key planning` after a plan merge             integrator lock, main-checkout lock
//   sdlc-merge-train.mjs, `landPlanLocked`: `flag` after a failed step of a plan landing          integrator lock, main-checkout lock
//   sdlc-branch-refresher.mjs, `handOff` from `refresh`: `handoff` after a failing gate           branch lock of the work item

/** How long a change waits for a lock that a live process holds before it gives up. */
export const STATE_LOCK_WAIT_MS = 10_000;

/** Whether the process that holds a lock still runs: alive and not a zombie, which only waits to be reaped. */
function isRunning(pid) {
  if (!isAlive(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
  } catch {
    return true;
  }
}

/** The process id that begins the name of a lock holder's file, or NaN for any other name. */
function holderPid(name) {
  return Number(/^([1-9][0-9]*)-/u.exec(name)?.[1]);
}

/** The process that holds `lock`, or null when it is free. The file of a holder that is gone is removed. */
function stateLockHolder(lock) {
  let names;
  try {
    names = readdirSync(lock);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  for (const name of names) {
    const pid = holderPid(name);
    // The name is unique to one acquisition, so removing it can never remove the file of another holder.
    if (pid && !isRunning(pid)) rmSync(join(lock, name), { force: true });
    else return { pid };
  }
  return null;
}

/** Takes the free `lock` for `token`; false when another process took it first. */
function takeStateLock(lock, token) {
  const staging = `${lock}.${token}`;
  mkdirSync(staging);
  try {
    writeFileSync(join(staging, token), '');
    renameSync(staging, lock);
    return true;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') return false;
    throw error;
  }
}

/** Removes the holder file `token`, and the lock directory when no later holder is in it. */
function releaseStateLock(lock, token) {
  rmSync(join(lock, token), { force: true });
  try {
    rmdirSync(lock);
  } catch {
    // another process holds it now
  }
}

/** Removes what processes that are gone left beside `path`: an entry named `<basename>.<rest>` whose rest names a dead pid. */
function sweepLeftovers(path, pidOf) {
  const directory = dirname(path);
  const prefix = `${basename(path)}.`;
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const pid = pidOf(name.slice(prefix.length));
    if (pid && !isRunning(pid)) rmSync(join(directory, name), { recursive: true, force: true });
  }
}

/**
 * Runs `work`, the change of `file`, while this process holds `lock`. `subject` names what is locked in the error that
 * is thrown, with nothing changed, when a live process still holds the lock after STATE_LOCK_WAIT_MS. The error does not
 * name a command: `land-plan` reports it as a failed cleanup step, whose change another command makes.
 */
function withStateLock(lock, file, subject, work) {
  mkdirSync(dirname(lock), { recursive: true });
  testRendezvous(TEST_BEFORE_LOCK, 'ready', 'go');
  const token = `${process.pid}-${randomUUID()}`;
  const wait = stateLockWait();
  const deadline = Date.now() + wait;
  for (;;) {
    const holder = stateLockHolder(lock);
    if (holder === null && takeStateLock(lock, token)) break;
    if (Date.now() >= deadline) {
      const by = holder?.pid ? `process ${holder.pid}` : 'another process';
      throw new Error(`${subject} is locked by ${by} (${lock}), still after ${wait / 1000} s: the state was not changed, and the command that makes this change can be run again`);
    }
    // A short wait of a random length, so that several waiting processes do not try in step.
    sleep(5 + Math.random() * 20);
  }
  try {
    sweepLeftovers(file, (rest) => Number(/^([1-9][0-9]*)\.tmp$/u.exec(rest)?.[1]));
    sweepLeftovers(lock, holderPid);
    return work();
  } finally {
    releaseStateLock(lock, token);
  }
}

function stateLocksDirectory(root) {
  return join(stateDirectory(root), 'state-locks');
}

/**
 * The protected change of the item state of `workItemId`: reads it, calls `change` with it, and writes what `change`
 * returns (or the object it changed in place), deletes the file when that is empty, or does neither for KEEP_STATE.
 * Returns the state as it then is. Throws, with nothing changed, when the lock stays held (see withStateLock).
 */
export function updateItemState(root, workItemId, change) {
  const file = itemStatePath(root, workItemId);
  return withStateLock(join(stateLocksDirectory(root), 'items', `${workItemId}.lock`), file, `the state of work item ${workItemId}`, () => {
    const state = readItemState(root, workItemId);
    const next = change(state) ?? state;
    testRendezvous(TEST_WHILE_HELD, 'held', 'finish');
    if (next === KEEP_STATE) return state;
    if (Object.keys(next).length === 0) rmSync(file, { force: true });
    else writeJsonFile(file, next);
    return next;
  });
}

// TEST ONLY. Both variables name a directory and are inert unless a test sets them. A process announces itself there as
// <pid>.<announced> and waits until the test writes <pid>.<awaited>.
//   SDLC_STATE_LOCK_TEST_BEFORE  before the lock of a change is taken: <pid>.ready, waits for <pid>.go
//   SDLC_STATE_LOCK_TEST_HELD    with the lock held, after the change is computed and before it is written:
//                                <pid>.held, waits for <pid>.finish
const TEST_BEFORE_LOCK = 'SDLC_STATE_LOCK_TEST_BEFORE';
const TEST_WHILE_HELD = 'SDLC_STATE_LOCK_TEST_HELD';
// SDLC_STATE_LOCK_TEST_WAIT_MS, also test only, replaces STATE_LOCK_WAIT_MS with a positive whole number.
const TEST_WAIT = 'SDLC_STATE_LOCK_TEST_WAIT_MS';
// A test that dies leaves no process waiting for ever.
const TEST_RENDEZVOUS_LIMIT_MS = 120_000;

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function stateLockWait() {
  const test = Number(process.env[TEST_WAIT]);
  return Number.isInteger(test) && test > 0 ? test : STATE_LOCK_WAIT_MS;
}

function testRendezvous(variable, announced, awaited) {
  const directory = process.env[variable];
  if (!directory) return;
  writeFileSync(join(directory, `${process.pid}.${announced}`), '');
  const deadline = Date.now() + TEST_RENDEZVOUS_LIMIT_MS;
  while (!existsSync(join(directory, `${process.pid}.${awaited}`))) {
    if (Date.now() > deadline) throw new Error(`the test seam ${variable} was not released`);
    sleep(5);
  }
}

/**
 * A branch lock (WI-0275) whose holder is gone: its owner record has a `pid` of a process that is no longer alive, or it
 * was taken in an entry session that has ended (isStale). A lock whose `pid` process is alive and that was taken outside
 * an entry session, or in the running one, is not stale.
 */
export function isBranchLockStale(owner, entry) {
  if (Number.isInteger(owner?.pid) && owner.pid > 0 && !isAlive(owner.pid)) return true;
  return isStale(owner, entry);
}

// The outcome of the last pass of the branch refresher (sdlc-branch-refresher.mjs) for one work item, kept under
// `refresh` in its item state: { outcome, onto, from, tip?, sharedFiles, files?, gates, at }. `outcome` is
// `refreshed` (the branch was rebased onto `onto`, when it was behind, and every gate passed on `tip`), `conflict`
// (the rebase of `from` onto `onto` stopped on `files`; the branch was left at `from`) or `gates-failed` (a gate failed
// on the rebased branch; the branch was left at `from` and handed to an implementer). `sharedFiles` are the files the
// primary branch changed since the branch's old base that the branch also changes; `gates` lists each gate run:
// { command, passed, exitCode, summary }.
export const REFRESH_OUTCOMES = ['refreshed', 'conflict', 'gates-failed'];

/** The `refresh` record of `workItemId`, or undefined when it has none or the item state holds something else. */
export function readRefresh(root, workItemId) {
  const record = readItemState(root, workItemId).refresh;
  return isObject(record) ? record : undefined;
}

/**
 * Whether `record` is a passing refresh of the branch tip `tip` run with exactly the gate commands `gates`: outcome
 * `refreshed`, `tip` equal to `tip`, every gate passed, and the recorded commands, in order, the commands in force.
 */
export function refreshCoversTip(record, tip, gates) {
  if (!isObject(record) || record.outcome !== 'refreshed' || typeof tip !== 'string' || record.tip !== tip) return false;
  if (!Array.isArray(record.gates) || !Array.isArray(gates) || record.gates.length !== gates.length) return false;
  return record.gates.every((gate, index) => isObject(gate) && gate.passed === true && gate.command === gates[index]);
}

export function primaryGatesPath(root, branch) {
  return join(stateDirectory(root), 'primary-gates', `${encodeURIComponent(branch)}.json`);
}

/**
 * The gate result recorded for primary branch `branch`: `{ branch, commit, passed, gates, at }`, or
 * undefined when none is recorded or the record is unreadable. Never runs a gate and writes nothing.
 */
export function readPrimaryGates(root, branch) {
  let path;
  try {
    path = primaryGatesPath(root, branch);
  } catch {
    return undefined;
  }
  const result = readJsonFile(path);
  if (!isObject(result) || typeof result.commit !== 'string' || typeof result.passed !== 'boolean' || !Array.isArray(result.gates)) return undefined;
  return result;
}

export function primaryGatesPassedPath(root, branch) {
  return join(stateDirectory(root), 'primary-gates-passed', `${encodeURIComponent(branch)}.json`);
}

/** The last commit of primary branch `branch` whose gate result passed, `{ branch, commit, at }`, or undefined. */
export function readPrimaryGatesPassed(root, branch) {
  let path;
  try {
    path = primaryGatesPassedPath(root, branch);
  } catch {
    return undefined;
  }
  const record = readJsonFile(path);
  return isObject(record) && typeof record.commit === 'string' ? record : undefined;
}

export function masterBrokenPath(root, branch) {
  return join(stateDirectory(root), 'master-broken', `${encodeURIComponent(branch)}.json`);
}

/**
 * The master-broken signal of primary branch `branch`: `{ branch, tip, gates, firstBadMerge, lastGood, at }`, or
 * undefined while none is set or the record is unreadable. `firstBadMerge` and `lastGood` are a commit or null.
 * Never runs a gate and writes nothing.
 */
export function readMasterBroken(root, branch) {
  let path;
  try {
    path = masterBrokenPath(root, branch);
  } catch {
    return undefined;
  }
  const signal = readJsonFile(path);
  if (!isObject(signal) || typeof signal.tip !== 'string' || !Array.isArray(signal.gates)) return undefined;
  return signal;
}

/** Best effort: the event log must never break the operation that writes to it. */
export function logEvent(root, event) {
  try {
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    appendFileSync(join(directory, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch {
    // ignored
  }
}

function realDirectory(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The sdlc home: SDLC_HOME when it is set and not empty, otherwise `<home directory>/.sdlc`, resolved at each call. */
export function sdlcHome() {
  return configuredSdlcHome(process.env, homedir());
}

/**
 * The configured sdlc source repository for the repository at `root` (WI-0286), read at each call through the one
 * resolution function over the layers of that repository (without the committed file, which cannot set it) and
 * remembered only for the length of one operation (withCommonDirectoryMemo). Returns { configured: false } when
 * `sdlcSourceRepository` is null, { configured: true, path, directory, commonDirectory, mainCheckout } for a
 * usable one, and { problem } for a configuration that does not resolve (the message names the file and the key), or
 * a setting that names a directory that does not exist or is outside every Git repository (the message names the
 * key and the path). `directory` is the real path of the directory the setting names, `mainCheckout` the real path
 * of the main checkout of its repository.
 */
export function sourceRepository(root) {
  if (sourceRepositoryMemo?.has(root)) return sourceRepositoryMemo.get(root);
  const found = findSourceRepository(root);
  sourceRepositoryMemo?.set(root, found);
  return found;
}

function findSourceRepository(root) {
  const resolved = resolveConfiguration({ sdlcRoot: SDLC_ROOT, repository: root, environment: process.env, committed: false, sourceRepository: true });
  if (!resolved.config) return { problem: resolved.problems.join('; ') || 'the sdlc configuration does not resolve' };
  const path = resolved.config.sdlcSourceRepository;
  if (path === null || path === undefined) return { configured: false };
  const origin = resolved.origins?.['/sdlcSourceRepository'];
  const where = resolved.layers.find((layer) => layer.layer === origin)?.location;
  const named = `sdlcSourceRepository${where ? ` (set in ${where})` : ''} names ${path}`;
  let directory;
  try {
    directory = realpathSync(path);
  } catch {
    return { problem: `${named}, which does not exist` };
  }
  const common = commonDirectory(directory);
  const main = common === undefined ? undefined : mainCheckout(directory);
  if (common === undefined || main === undefined) return { problem: `${named}, which is not inside a Git repository` };
  return { configured: true, path, directory, commonDirectory: realDirectory(common), mainCheckout: realDirectory(main) };
}

/**
 * True when the user setting `sdlcSourceRepository` names a directory of a Git repository and `root` shares that
 * repository's Git common directory. Without the setting no repository is the sdlc repository, whatever checkout or
 * bundle the scripts run from; a setting that is not usable makes none either (`filing-target` reports why).
 */
export function isSdlcRepository(root) {
  const source = sourceRepository(root);
  if (source.configured !== true) return false;
  const common = commonDirectory(root);
  return common !== undefined && realDirectory(common) === source.commonDirectory;
}

/**
 * The sdlc repository's steward state file, `<sdlc home>/steward/state.json`, resolved from SDLC_HOME and the home
 * directory of the running process at each call, so a process started with HOME=<dir> and no SDLC_HOME uses
 * `<dir>/.sdlc/steward/state.json`.
 */
export function sdlcStewardStateFile() {
  return join(sdlcHome(), 'steward', 'state.json');
}

/**
 * The steward state file of `root`: sdlcStewardStateFile() for the sdlc repository, otherwise
 * `<git-common-dir>/sdlc-orchestrator/steward.json`, outside every working tree.
 */
export function stewardStateFile(root) {
  return isSdlcRepository(root) ? sdlcStewardStateFile() : join(stateDirectory(root), 'steward.json');
}

/**
 * Where the sdlc request drafts of the repository at `root` go (WI-0286): { mode: 'source', sdlcSourceRepository,
 * draftDirectory } with `sdlcSourceRepository` the real path of the main checkout of the repository the setting names
 * and the `requires-approval/` directory of its queue, or { mode: 'proposal-only', sdlcSourceRepository: null,
 * draftDirectory } with `<sdlc home>/repositories/<slug>-<id8>/drafts` of the repository at `root`, named from the
 * repository identity as the per-user configuration file is. A setting that is not usable is { problem }. Writes
 * nothing and creates no directory.
 */
export function filingTarget(root) {
  const source = sourceRepository(root);
  if (source.problem !== undefined) return { problem: source.problem };
  if (source.configured) {
    return { mode: 'source', sdlcSourceRepository: source.mainCheckout, draftDirectory: join(source.mainCheckout, REQUEST_DRAFTS_DIRECTORY, 'requires-approval') };
  }
  let identity;
  try {
    identity = readIdentitySync(root, SDLC_ROOT);
  } catch (error) {
    return { problem: `the repository identity of ${root} could not be determined: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { mode: 'proposal-only', sdlcSourceRepository: null, draftDirectory: join(sdlcHome(), 'repositories', `${identity.slug}-${identity.id.slice(0, 8)}`, 'drafts') };
}

/**
 * The steward state of `root` (see stewardStateFile): { reviewedAt, covered: ["WI-0001", ...] } for the
 * sdlc repository, { covered: [...] } for a consumer. undefined when the file is missing, null when it is
 * not a JSON object.
 */
export function readStewardState(root) {
  const state = readJsonFile(stewardStateFile(root));
  if (state === undefined) return undefined;
  return isObject(state) ? state : null;
}

/** The work items the steward has covered for `root`, or undefined when it has no usable baseline. */
export function stewardCovered(root) {
  const covered = readStewardState(root)?.covered;
  return Array.isArray(covered) ? covered : undefined;
}

/** The stability improver's coverage record of `root`, in its Git common directory. */
export function stabilityCoveragePath(root) {
  return join(stateDirectory(root), 'stability-improver.json');
}

/**
 * { reviewedAt, covered: ["WI-0001", ...] }: the work items completed on the primary branch that the
 * stability improver has reviewed (or that were complete when the baseline was recorded). undefined when
 * the repository has no valid record.
 */
export function readStabilityCoverage(root) {
  const record = readJsonFile(stabilityCoveragePath(root));
  return isObject(record) && Array.isArray(record.covered) ? record : undefined;
}

export function writeStabilityCoverage(root, record) {
  writeJsonFile(stabilityCoveragePath(root), record);
}

/** The pauses of dispatching recorded for `root`, in its Git common directory (see the runtime-state comment). */
export function pausesPath(root) {
  return join(stateDirectory(root), 'pauses.json');
}

/**
 * The pauses recorded for `root`: { pauses: [{ stage, reason, at }], invalid }. `stage` is a stage name or `all`,
 * `reason` a string or null, `at` the time the pause was recorded. A missing file holds none. `invalid` is set
 * (and every record that is not well formed left out) when the file is not valid JSON or holds a malformed
 * record, so a caller can report it instead of silently dispatching a stage the user paused.
 */
export function readPauses(root) {
  const file = pausesPath(root);
  const recorded = readJsonFile(file);
  if (recorded === undefined) return { pauses: [] };
  if (!isObject(recorded) || !Array.isArray(recorded.pauses)) return { pauses: [], invalid: file };
  const wellFormed = (entry) => isObject(entry) && typeof entry.stage === 'string' && entry.stage.length > 0
    && (entry.reason === null || typeof entry.reason === 'string') && typeof entry.at === 'string';
  const pauses = recorded.pauses.filter(wellFormed).map(({ stage, reason, at }) => ({ stage, reason, at }));
  return pauses.length === recorded.pauses.length ? { pauses } : { pauses, invalid: file };
}

/**
 * The protected change of the pause file (WI-0345): calls `change`, which reads the pauses (`readPauses`) and returns
 * the list to write, or KEEP_STATE, while the lock of the pause file is held. Throws, with nothing changed, when the lock
 * stays held (see withStateLock) or when `change` throws.
 */
export function updatePauses(root, change) {
  const file = pausesPath(root);
  withStateLock(join(stateLocksDirectory(root), 'pauses.lock'), file, `the pause file ${file}`, () => {
    const next = change();
    testRendezvous(TEST_WHILE_HELD, 'held', 'finish');
    if (next !== KEEP_STATE) writeJsonFile(file, { pauses: next });
  });
}

export const SCRATCH_DIRECTORY = '.claude/.scratch';

// Request drafts (WI-0232): new work-item requests queued as files in the main checkout of a repository,
// <main checkout>/.claude/.scratch/sdlc-work-item-new/<state>/<key>.md. Agents write new drafts only into
// `requires-approval/`; `sdlc-orchestrator-state.mjs request approve|reject` moves one to `accepted/` or
// `rejected/` on the user's answer; sdlc-request-filer.mjs files the drafts of `accepted/` and moves those it
// cannot file to `failed/`. The directory is under .claude/.scratch/, which Git ignores, so drafts are never
// committed. A draft has a YAML front-matter header (`title`, `priority`, `requestedBy`, `fromRepository`, `key`)
// and a Markdown body with the sections "Observed need", "Required behavior" and "Scope limits". The filer passes
// `requestedBy` and `fromRepository` to `sdlc work-item new` as `--authored-by` and `--from-repository` (WI-0150).
// An edit draft (WI-0243) proposes a change to the request of a request-only work item instead: its header holds
// `workItem` (the target, `WI-` and four digits), `requestedBy` and `key`, and `title` (the new title) when it
// changes the title, and no `priority`; the body below the header, when it holds more than whitespace, is the
// new request body. At least one of the title and the body is given. The filer applies an approved edit draft
// with `sdlc work-item new edit`.
export const REQUEST_DRAFTS_DIRECTORY = `${SCRATCH_DIRECTORY}/sdlc-work-item-new`;
export const REQUEST_DRAFT_STATES = ['requires-approval', 'accepted', 'rejected', 'failed'];
/** A draft key: a plain file name, so a key never names another directory. */
export const REQUEST_DRAFT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/** The work-item priorities of src/core/work-item-request.ts (REQUEST_PRIORITIES), highest first. */
export const REQUEST_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'];

/** The working tree of the main checkout of `root`'s repository (the first worktree Git lists). */
export function mainCheckout(root) {
  const line = git(root, ['worktree', 'list', '--porcelain'])?.split('\n').find((entry) => entry.startsWith('worktree '));
  return line?.slice('worktree '.length);
}

/**
 * The checks that make an integrator lock whose holder is gone safe to release (WI-0324), read from the main checkout of
 * `root`'s repository, where the integrator merges, with read-only Git commands (the status call takes no optional lock, so it
 * never refreshes the index of a checkout other agents commit in). Returns `{ checkout, failed }`: `checkout` is the main
 * checkout's path (undefined when it cannot be found) and `failed` lists each check that failed, in this order, as
 * `{ check, found, message }`:
 * - `branch`: the checkout does not have `target` checked out; `found` is the branch it has, or `null` for a detached HEAD;
 * - `in-progress`: a merge, a rebase or a cherry-pick is in progress; `found` is `merge`, `rebase` or `cherry-pick`, the first
 *   in that order, as `git status` names it, from the state files of the checkout's own Git directory;
 * - `uncommitted`: tracked files have a staged or an unstaged change (untracked files are not checked, and an unmerged path
 *   counts); `found` is their repository-relative paths.
 * A check that cannot be run counts as failed (`found` `undefined`), never as passed. The classification and the command
 * `release-stale-integrator-locks` both call this function, so they cannot disagree.
 */
export function mainCheckoutFindings(root, target) {
  const checkout = mainCheckout(root);
  if (checkout === undefined || checkout.length === 0) {
    return { checkout: undefined, failed: [{ check: 'checkout', found: undefined, message: 'the main checkout of the repository cannot be found' }] };
  }
  const failed = [];
  const head = git(checkout, ['symbolic-ref', '--quiet', 'HEAD']);
  const branch = head === undefined ? undefined : head.trim().replace(/^refs\/heads\//u, '');
  const detached = head === undefined && git(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== undefined;
  if (head === undefined && !detached) {
    failed.push({ check: 'branch', found: undefined, message: `the branch of the main checkout cannot be read, so it is not known to have ${target} checked out` });
  } else if (detached) {
    failed.push({ check: 'branch', found: null, message: `the main checkout has a detached HEAD, not ${target} checked out` });
  } else if (branch !== target) {
    failed.push({ check: 'branch', found: branch, message: `the main checkout has ${branch} checked out, not ${target}` });
  }
  const state = (path) => {
    const located = git(checkout, ['rev-parse', '--git-path', path])?.trim();
    return located === undefined || located.length === 0 ? undefined : existsSync(resolve(checkout, located));
  };
  const operations = [['merge', 'MERGE_HEAD'], ['rebase', 'rebase-merge'], ['rebase', 'rebase-apply'], ['cherry-pick', 'CHERRY_PICK_HEAD']];
  const checked = operations.map(([operation, path]) => [operation, state(path)]);
  const operation = checked.find(([, present]) => present === true)?.[0];
  if (operation !== undefined) {
    failed.push({ check: 'in-progress', found: operation, message: `${operation} in progress in the main checkout` });
  } else if (checked.some(([, present]) => present === undefined)) {
    failed.push({ check: 'in-progress', found: undefined, message: 'whether a merge, rebase or cherry-pick is in progress in the main checkout cannot be read' });
  }
  const paths = trackedChanges(checkout);
  if (paths === undefined) {
    failed.push({ check: 'uncommitted', found: undefined, message: 'the tracked files of the main checkout cannot be checked for uncommitted changes' });
  } else if (paths.length > 0) {
    failed.push({ check: 'uncommitted', found: paths, message: `tracked files of the main checkout have uncommitted changes: ${paths.join(', ')}` });
  }
  return { checkout, failed };
}

/** The repository-relative paths of the tracked files of `checkout` with a staged or unstaged change; undefined when Git cannot say. */
function trackedChanges(checkout) {
  let output;
  try {
    output = execFileSync('git', ['--no-optional-locks', '-C', checkout, 'status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=none'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
  } catch {
    return undefined;
  }
  const entries = output.split('\0');
  const paths = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // A rename or a copy is followed by its original path.
    if (/[RC]/u.test(entry.slice(0, 2))) {
      index += 1;
      if (entries[index]) paths.push(entries[index]);
    }
  }
  return paths.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** `<main checkout>/.claude/.scratch/sdlc-work-item-new/<state>` of `root`'s repository; undefined outside a repository. */
export function requestDraftDirectory(root, state) {
  if (!REQUEST_DRAFT_STATES.includes(state)) throw new Error(`unknown draft state "${state}"; expected one of ${REQUEST_DRAFT_STATES.join(', ')}`);
  const main = mainCheckout(root);
  return main === undefined ? undefined : join(main, REQUEST_DRAFTS_DIRECTORY, state);
}

/** The `.md` drafts of `directory`, as { key, path } in key order; [] when the directory does not exist. */
export function listRequestDrafts(directory) {
  let names;
  try {
    names = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name.length > 3)
    .map((entry) => ({ key: entry.name.slice(0, -3), path: join(directory, entry.name) }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

let yamlModule;
function yaml() {
  // Loaded on first use: the other users of this library (launch.mjs among them) must not need it.
  yamlModule ??= createRequire(import.meta.url)('yaml');
  return yamlModule;
}

function oneLine(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim().length > 0 && !/[\r\n\u2028\u2029]/u.test(value) ? value.trim() : undefined;
}

/** The header keys every draft must hold, in the order a failure names the missing ones. */
const REQUEST_DRAFT_HEADER = ['title', 'priority', 'requestedBy', 'fromRepository', 'key'];

function emptyDraftValues() {
  return Object.fromEntries(REQUEST_DRAFT_HEADER.map((name) => [name, null]));
}

/**
 * Reads the draft text of `<key>.md`. Returns { ok: true, title, priority, requestedBy, fromRepository, key,
 * body }, or { ok: false, reason, values } when the draft does not parse, `values` holding the header values
 * that could be read (null for the others). The header is a YAML mapping between a first `---` line and the
 * next `---` line; `title`, `requestedBy` and `fromRepository` (the directory name of the repository where the
 * need was observed, WI-0150) are non-empty single lines, `priority` is one of REQUEST_PRIORITIES, and `key`
 * equals the file name without `.md`. A draft without `fromRepository` does not parse: no value is substituted.
 * The body is everything below the closing line.
 *
 * A header that holds `workItem` is an edit draft (WI-0243): `workItem` is a `WI-` identifier with four digits,
 * `requestedBy` and `key` are required as above, `title` is optional (a non-empty single line when present),
 * `priority` must not be present, and `fromRepository` is not read. The body is the new request body when it
 * holds a character other than whitespace, and at least one of title and body is given. The result is { ok: true,
 * workItem, title (null when none), priority: null, requestedBy, fromRepository: null, key, body (null when
 * none) }; `values` of a failed edit draft also holds `workItem`.
 */
export function parseRequestDraft(text, key) {
  const values = emptyDraftValues();
  const fail = (reason) => ({ ok: false, reason, values });
  if (!REQUEST_DRAFT_KEY.test(key)) return fail(`the file name "${key}.md" is not a draft key (letters, digits, ".", "_" and "-", starting with a letter or digit)`);
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  if (lines[0] !== '---') return fail('the draft has no front-matter header: its first line is not ---');
  const end = lines.indexOf('---', 1);
  if (end < 0) return fail('the front-matter header is not closed with a --- line');
  let header;
  try {
    header = yaml().parse(lines.slice(1, end).join('\n'));
  } catch (error) {
    return fail(`the front-matter header is not valid YAML: ${String(error?.message ?? error).split('\n')[0]}`);
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header)) return fail('the front-matter header is not a mapping');
  for (const name of REQUEST_DRAFT_HEADER) values[name] = oneLine(header[name]) ?? null;
  const body = lines.slice(end + 1).join('\n');
  if (Object.hasOwn(header, 'workItem')) return parseEditDraft(header, values, body, key);
  const missing = REQUEST_DRAFT_HEADER.filter((name) => values[name] === null);
  if (missing.length > 0) return fail(`the header has no non-empty single-line ${missing.join(', ')}`);
  if (!REQUEST_PRIORITIES.includes(values.priority)) return fail(`the priority "${values.priority}" is not one of ${REQUEST_PRIORITIES.join(', ')}`);
  if (values.key !== key) return fail(`the header key "${values.key}" does not equal the file name "${key}"`);
  return { ok: true, ...values, body };
}

/** The target of an edit draft: `WI-` and four digits, as `work-item new edit --work-item` takes it. */
export const REQUEST_EDIT_TARGET = /^WI-[0-9]{4}$/u;

/** The edit-draft half of parseRequestDraft; `values` holds the header values read so far. */
function parseEditDraft(header, values, body, key) {
  values.workItem = oneLine(header.workItem) ?? null;
  const fail = (reason) => ({ ok: false, reason, values });
  if (values.workItem === null || !REQUEST_EDIT_TARGET.test(values.workItem)) {
    return fail(`the edit draft's workItem ${values.workItem === null ? 'is empty' : `"${values.workItem}"`} is not a WI- identifier with four digits`);
  }
  if (Object.hasOwn(header, 'priority')) return fail('an edit draft holds no priority: work-item new edit takes none');
  const missing = ['requestedBy', 'key'].filter((name) => values[name] === null);
  if (missing.length > 0) return fail(`the header has no non-empty single-line ${missing.join(', ')}`);
  if (values.key !== key) return fail(`the header key "${values.key}" does not equal the file name "${key}"`);
  if (Object.hasOwn(header, 'title') && values.title === null) return fail('the title of an edit draft, when present, is a non-empty single line');
  const content = /\S/u.test(body) ? body : null;
  if (values.title === null && content === null) return fail(`the edit draft for ${values.workItem} gives neither a title nor a body`);
  return { ok: true, workItem: values.workItem, title: values.title, priority: null, requestedBy: values.requestedBy, fromRepository: null, key, body: content };
}

/** parseRequestDraft of the file at `path`, whose name gives the key; an unreadable file does not parse. */
export function readRequestDraft(path) {
  const key = basename(path).replace(/\.md$/u, '');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { ok: false, reason: `the draft cannot be read: ${error?.message ?? error}`, values: emptyDraftValues() };
  }
  return parseRequestDraft(text, key);
}

/**
 * Agents keep scratch files under .claude/.scratch/<ID>/ in their worktree. Git must ignore that
 * directory in every worktree, or the files would block `git worktree remove`. A committed .gitignore
 * does not cover worktrees whose branch was cut before the rule was added, so the rule also goes into
 * the shared info/exclude, which every worktree reads. Returns true when it added the rule.
 */
export function ensureScratchIgnored(root) {
  const exclude = join(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(), 'info', 'exclude');
  const existing = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (existing.split('\n').some((line) => line.trim() === `${SCRATCH_DIRECTORY}/`)) return false;
  mkdirSync(join(exclude, '..'), { recursive: true });
  appendFileSync(exclude, `${existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''}${SCRATCH_DIRECTORY}/\n`);
  return true;
}
