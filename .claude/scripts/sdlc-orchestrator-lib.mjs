// Shared configuration and runtime-state helpers for the sdlc orchestrator
// (scripts/launch.mjs, sdlc-dispatch-preview.mjs, sdlc-orchestrator-state.mjs, sdlc-agent-guard.mjs).
//
// Configuration, in layers, each merged over the one before (objects key by key; arrays, the gates
// included, and scalars replaced): DEFAULT_CONFIG, then the sdlc file <sdlc>/.claude/sdlc-orchestrator.json,
// then the repository file <repository>/.claude/sdlc-orchestrator.json of the target repository (when it
// exists and is not the sdlc file itself), then launch.mjs's command-line overrides. launch.mjs writes the
// effective result into the target repository's Git common directory, where every script and agent reads
// it, and records both files and the overrides next to it. The dispatch classification recomputes the
// effective configuration from that record (reloadConfig), so an edit to either file applies at the next
// classification of a running session; a claim keeps the configuration in force when it was recorded, for
// the agent that holds it.
//
// Runtime state lives in the target repository's Git common directory, never in a working tree
// (found with `commonDirectory`, remembered for the length of one operation by `withCommonDirectoryMemo`):
//   sdlc-orchestrator/config.json       effective configuration for this repository
//   sdlc-orchestrator/session.json      the configuration files and command-line overrides of the session
//   sdlc-orchestrator/entry.lock/       held by launch.mjs for the life of the session (real pid)
//   sdlc-orchestrator/claims/<ID>.json  one running agent per work item
//   sdlc-orchestrator/items/<ID>.json   per-item facts Git cannot carry (upgrade and send-back requests,
//                                       handoffs, scope requests, re-review requests,
//                                       needs-user flags)
//   sdlc-orchestrator/handoffs/<ID>.md  the brief for an implementer a branch was handed to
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
//   sdlc-orchestrator/gate-turns/       one file per `gate-run`, `primary-gates` or `primary-gates-verify` run
//                                       (and bisect probe) waiting for or holding a turn, named <pid>-<runId>; a
//                                       file whose pid is dead holds nothing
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
//   sdlc-main-checkout.lock/            short mutex for commands that switch the main checkout
//   sdlc-steward.lock/                  (sdlc repository only) one steward across all repositories
//
// The sdlc repository itself (the repository sharing the Git common directory of the checkout whose
// scripts run) keeps its steward state, { reviewedAt, covered: [IDs] }, in ~/.sdlc/steward/state.json in
// the home directory of the running process, outside every repository; only the state script writes it.
// No steward state holds a repository path.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const SDLC_ROOT = resolve(import.meta.dirname, '..', '..');
export const CONFIG_FILE = join(SDLC_ROOT, '.claude', 'sdlc-orchestrator.json');
/** Where a repository keeps its own orchestrator configuration, relative to its root. */
export const REPOSITORY_CONFIG_PATH = '.claude/sdlc-orchestrator.json';
// Where the sdlc repository kept its steward state before it moved to ~/.sdlc/steward/state.json.
export const COMMITTED_STEWARD_STATE_PATH = '.docs/process-reviews/state.json';
export const MODEL_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'];
export const LOCK_NAMES = ['integrator', 'main-checkout', 'steward'];
export const MAIN_CHECKOUT_LOCK_MAX_AGE_MS = 15 * 60 * 1000;
/** The owner name the merge train (sdlc-merge-train.mjs) takes the integrator and main-checkout locks under. */
export const MERGE_TRAIN_OWNER = 'sdlc-merge-train';

export const DEFAULT_CONFIG = {
  caps: { planner: 2, strategyReviewer: 1, implementer: 2, reviewer: 1, scopeRequestReviewer: 1, integratorPerTarget: 1 },
  // Agents of a role reserved for urgent work on top of `caps` (WI-0237): a candidate whose effective priority is
  // urgent may start while the role runs fewer than caps + urgentCaps agents. The integrator has none.
  urgentCaps: { planner: 3, strategyReviewer: 3, implementer: 3, reviewer: 3, scopeRequestReviewer: 3 },
  planner: { model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 },
  advisor: 'fable',
  stewardEvery: 5,
  stabilityImproverEvery: 5,
  reviewRounds: 3,
  strategyRounds: 3,
  staleLock: 'needs-user',
  gates: ['yarn typecheck', 'yarn build', 'yarn test'],
  gateConcurrency: 2,
  commitTrailer: '',
  // The request acceptance stage (WI-0267): 'on' classifies a request without a decision `accept` (or `blocked`
  // while the repository guidelines are missing or invalid); 'off' classifies it as before.
  acceptance: 'off',
};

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

/**
 * Runs `operation` with every common directory it looks up remembered by root, so one classification or
 * one state command asks Git once per repository instead of once per state, claim and lock read. The
 * memo ends with the operation: a later call looks the directory up again. Failed lookups are not kept.
 */
export function withCommonDirectoryMemo(operation) {
  if (commonDirectoryMemo !== undefined) return operation();
  commonDirectoryMemo = new Map();
  try {
    return operation();
  } finally {
    commonDirectoryMemo = undefined;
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

/** Merge `override` over `base`: objects merge key by key, everything else (arrays included) is replaced. */
export function mergeConfig(base, override) {
  if (!isObject(override)) return structuredClone(base);
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    result[key] = isObject(value) && isObject(result[key]) ? mergeConfig(result[key], value) : structuredClone(value);
  }
  return result;
}

export function validateConfig(config) {
  const errors = [];
  const positive = (value) => Number.isInteger(value) && value >= 1;
  for (const key of Object.keys(config)) if (!(key in DEFAULT_CONFIG)) errors.push(`unknown key "${key}"`);
  for (const key of Object.keys(config.caps ?? {})) if (!(key in DEFAULT_CONFIG.caps)) errors.push(`unknown key "caps.${key}"`);
  for (const key of Object.keys(config.planner ?? {})) if (!(key in DEFAULT_CONFIG.planner)) errors.push(`unknown key "planner.${key}"`);
  for (const role of Object.keys(DEFAULT_CONFIG.caps)) {
    if (!positive(config.caps?.[role])) errors.push(`caps.${role} must be an integer of at least 1`);
  }
  if (config.caps?.integratorPerTarget !== 1) errors.push('caps.integratorPerTarget must be 1: one integrator per merge target is an invariant');
  // urgentCaps: a missing map or role means the default; a role present must be an integer of at least 0.
  if (config.urgentCaps !== undefined && !isObject(config.urgentCaps)) errors.push('urgentCaps must be an object of integers per role');
  for (const key of Object.keys(isObject(config.urgentCaps) ? config.urgentCaps : {})) {
    if (key === 'integrator') errors.push('urgentCaps.integrator is not allowed: the integrator has no urgent cap');
    else if (!(key in DEFAULT_CONFIG.urgentCaps)) errors.push(`unknown key "urgentCaps.${key}"`);
    else if (!(Number.isInteger(config.urgentCaps[key]) && config.urgentCaps[key] >= 0)) errors.push(`urgentCaps.${key} must be an integer of at least 0`);
  }
  for (const key of ['model', 'upgradeModel']) {
    if (!MODEL_ALIASES.includes(config.planner?.[key])) errors.push(`planner.${key} must be one of ${MODEL_ALIASES.join(', ')}`);
  }
  if (!positive(config.planner?.upgradeAfterFailedRounds)) errors.push('planner.upgradeAfterFailedRounds must be an integer of at least 1');
  if (config.advisor !== 'off' && (typeof config.advisor !== 'string' || config.advisor.length === 0)) errors.push('advisor must be a model alias, a model id, or "off"');
  for (const key of ['stewardEvery', 'stabilityImproverEvery', 'reviewRounds', 'strategyRounds', 'gateConcurrency']) {
    if (!positive(config[key])) errors.push(`${key} must be an integer of at least 1`);
  }
  if (config.staleLock !== 'needs-user') errors.push('staleLock supports only "needs-user"');
  if (!Array.isArray(config.gates) || config.gates.some((gate) => typeof gate !== 'string' || gate.length === 0)) errors.push('gates must be an array of command strings');
  if (typeof config.commitTrailer !== 'string') errors.push('commitTrailer must be a string');
  if (config.acceptance !== 'on' && config.acceptance !== 'off') errors.push('acceptance must be "on" or "off"');
  return errors;
}

/**
 * The urgent cap of every role that has one: `config.urgentCaps` over DEFAULT_CONFIG's, so a missing role, or one whose
 * value validateConfig would reject, keeps its default. Other keys of `config.urgentCaps` (`integrator`) are ignored.
 */
export function effectiveUrgentCaps(config) {
  const configured = isObject(config?.urgentCaps) ? config.urgentCaps : {};
  const valid = (value) => Number.isInteger(value) && value >= 0;
  return Object.fromEntries(Object.keys(DEFAULT_CONFIG.urgentCaps).map((role) => [role, valid(configured[role]) ? configured[role] : DEFAULT_CONFIG.urgentCaps[role]]));
}

/** DEFAULT_CONFIG overlaid with the configuration file. Throws when the file is not valid JSON. */
export function loadFileConfig(configFile = CONFIG_FILE) {
  const file = readJsonFile(configFile);
  if (file === null) throw new Error(`${configFile} is not valid JSON`);
  return mergeConfig(DEFAULT_CONFIG, file ?? {});
}

/** The repository file of the repository whose root is `root`: `<root>/.claude/sdlc-orchestrator.json`. */
export function repositoryConfigFile(root) {
  return join(root, ...REPOSITORY_CONFIG_PATH.split('/'));
}

function sameFile(left, right) {
  return realDirectory(left) === realDirectory(right);
}

/**
 * The configuration files layered over DEFAULT_CONFIG, lowest first: the sdlc file, then the repository file
 * unless it is the sdlc file itself (the sdlc repository launching itself), which is not a second layer.
 */
export function configLayers(configFile, repositoryFile) {
  return typeof repositoryFile === 'string' && !sameFile(repositoryFile, configFile) ? [configFile, repositoryFile] : [configFile];
}

/**
 * DEFAULT_CONFIG, then the sdlc file, then the repository file (configLayers; a missing file adds nothing),
 * then `overrides`, with the problems that make the result unusable. Returns { config, problems, files, file }:
 * `files` lists the files that were read, in precedence order; every problem names the file (or the launch
 * options) whose layer introduced it, and `file` is the file that introduced the first problem. A problem of the
 * merged configuration belongs to the lowest layer from which on every merged result has it. Never throws for
 * the files' content and never writes them.
 */
export function resolveConfig(configFile, overrides = {}, repositoryFile = undefined) {
  const layers = configLayers(configFile, repositoryFile);
  const files = [];
  const contents = [];
  const unreadable = [];
  for (const path of layers) {
    const content = readJsonFile(path);
    if (content === undefined) continue;
    files.push(path);
    if (content === null) unreadable.push({ path, problem: `${path} is not valid JSON` });
    else if (!isObject(content)) unreadable.push({ path, problem: `${path} does not hold a JSON object` });
    else contents.push({ source: path, content });
  }
  if (unreadable.length > 0) return { problems: unreadable.map(({ problem }) => problem), files, file: unreadable[0].path };
  const steps = [...contents, { source: 'the launch options', content: overrides }];
  let merged = DEFAULT_CONFIG;
  const found = steps.map(({ content }) => {
    merged = mergeConfig(merged, content);
    return validateConfig(merged);
  });
  const config = merged;
  const final = found.at(-1);
  if (final.length === 0) return { config, problems: [], files };
  const owners = final.map((problem) => {
    let layer = steps.length - 1;
    while (layer > 0 && found[layer - 1].includes(problem)) layer -= 1;
    return steps[layer].source;
  });
  const file = owners.find((owner) => layers.includes(owner)) ?? files.at(-1) ?? configFile;
  return { problems: final.map((problem, index) => `${owners[index]}: ${problem}`), files, file };
}

function configPath(root) {
  return join(stateDirectory(root), 'config.json');
}

function sessionPath(root) {
  return join(stateDirectory(root), 'session.json');
}

/**
 * Records a session's configuration for `root`, as scripts/launch.mjs does at every launch: the effective
 * configuration (config.json) and what it is computed from (session.json: the sdlc file, the repository
 * file, and the command-line overrides), so reloadConfig can recompute it. Throws when the result is not
 * valid.
 */
export function recordSession(root, { configFile = CONFIG_FILE, repositoryFile = repositoryConfigFile(root), overrides = {} } = {}) {
  const { config, problems } = resolveConfig(configFile, overrides, repositoryFile);
  if (!config) throw new Error(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
  // JSON drops the options that were not given, so only given options are recorded.
  writeJsonFile(sessionPath(root), { configFile, repositoryFile, overrides: JSON.parse(JSON.stringify(overrides)) });
  writeJsonFile(configPath(root), config);
  return config;
}

/**
 * The effective configuration of `root`: what launch.mjs wrote (or the last change reloadConfig stored),
 * else the file configuration. With `workItemId`, the configuration recorded in that work item's claim,
 * so a running agent keeps the values it was started with; without such a claim, the current one.
 */
export function loadConfig(root, workItemId) {
  if (workItemId !== undefined) {
    const claimed = readJsonFile(claimPath(root, workItemId))?.config;
    if (isObject(claimed)) return mergeConfig(DEFAULT_CONFIG, claimed);
  }
  const effective = readJsonFile(configPath(root));
  return isObject(effective) ? mergeConfig(DEFAULT_CONFIG, effective) : loadFileConfig();
}

/**
 * Applies a change of a configuration file to the session of `root`, for the dispatch classification.
 * Returns { config, invalid? }:
 * - No session record (no session, or one launched before sessions were recorded): the stored
 *   configuration, unchanged; recomputing it would drop command-line options that were never recorded.
 * - Valid files: the defaults, then the sdlc file, then the repository file the session recorded (none for a
 *   session recorded before repository files), then the recorded overrides. When that differs from the stored configuration it is stored and logged once as a
 *   `config-changed` event.
 * - An invalid file: the stored configuration stays in force, and `invalid` names the file that introduced
 *   the first problem, and the problems. Nothing is written.
 */
export function reloadConfig(root) {
  const session = readJsonFile(sessionPath(root));
  if (!isObject(session) || typeof session.configFile !== 'string') return { config: loadConfig(root) };
  const stored = readJsonFile(configPath(root));
  const overrides = isObject(session.overrides) ? session.overrides : {};
  // A session recorded before repository files has none and stays as it was launched: the classified root may
  // be a linked worktree, whose copy of the repository file is its branch's, not the main checkout's.
  const repositoryFile = typeof session.repositoryFile === 'string' ? session.repositoryFile : undefined;
  const { config, problems, files, file } = resolveConfig(session.configFile, overrides, repositoryFile);
  if (!config) {
    const kept = isObject(stored) ? stored : overrides;
    return { config: mergeConfig(DEFAULT_CONFIG, kept), invalid: { file, problems } };
  }
  if (!isDeepStrictEqual(stored, config)) {
    writeJsonFile(configPath(root), config);
    logEvent(root, { type: 'config-changed', file: session.configFile, files, config });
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

function lockDirectory(root, name, target) {
  if (!LOCK_NAMES.includes(name)) throw new Error(`unknown lock "${name}"; expected one of ${LOCK_NAMES.join(', ')}`);
  if (target !== undefined && name !== 'integrator') throw new Error(`only the integrator lock has a merge target; "${name}" has none`);
  const repository = name === 'steward' ? SDLC_ROOT : root;
  const common = commonDirectory(repository);
  if (!common) throw new Error(`Not inside a Git repository: ${repository}`);
  if (name === 'integrator') return join(common, integratorLockName(target, defaultPrimaryBranch(repository)));
  return join(common, `sdlc-${name}.lock`);
}

/**
 * null when the lock is free; otherwise its owner record (possibly empty). The integrator lock is one lock per
 * merge target: `target` names it, and without one it is the primary branch's lock.
 */
export function lockOwner(root, name, target) {
  let lock;
  try {
    lock = lockDirectory(root, name, target);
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

/** Atomic: returns { acquired: true } or { acquired: false, owner }. `target` is the integrator lock's merge target. */
export function acquireLock(root, name, owner, target) {
  const lock = lockDirectory(root, name, target);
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
  const lock = lockDirectory(root, name, target);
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

export function updateItemState(root, workItemId, change) {
  const state = readItemState(root, workItemId);
  const next = change(state) ?? state;
  if (Object.keys(next).length === 0) rmSync(itemStatePath(root, workItemId), { force: true });
  else writeJsonFile(itemStatePath(root, workItemId), next);
  return next;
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

/** True when `root` shares the Git common directory of the sdlc checkout whose scripts run. */
export function isSdlcRepository(root) {
  const own = commonDirectory(SDLC_ROOT);
  const common = commonDirectory(root);
  return own !== undefined && common !== undefined && realDirectory(own) === realDirectory(common);
}

/**
 * The sdlc repository's steward state file, `~/.sdlc/steward/state.json`, resolved from the home directory
 * of the running process at each call, so a process started with HOME=<dir> uses `<dir>/.sdlc/steward/state.json`.
 */
export function sdlcStewardStateFile() {
  return join(homedir(), '.sdlc', 'steward', 'state.json');
}

/**
 * The steward state file of `root`: sdlcStewardStateFile() for the sdlc repository, otherwise
 * `<git-common-dir>/sdlc-orchestrator/steward.json`, outside every working tree.
 */
export function stewardStateFile(root) {
  return isSdlcRepository(root) ? sdlcStewardStateFile() : join(stateDirectory(root), 'steward.json');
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

export function writePauses(root, pauses) {
  writeJsonFile(pausesPath(root), { pauses });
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
  const missing = REQUEST_DRAFT_HEADER.filter((name) => values[name] === null);
  if (missing.length > 0) return fail(`the header has no non-empty single-line ${missing.join(', ')}`);
  if (!REQUEST_PRIORITIES.includes(values.priority)) return fail(`the priority "${values.priority}" is not one of ${REQUEST_PRIORITIES.join(', ')}`);
  if (values.key !== key) return fail(`the header key "${values.key}" does not equal the file name "${key}"`);
  return { ok: true, ...values, body: lines.slice(end + 1).join('\n') };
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
