// Shared configuration and runtime-state helpers for the sdlc orchestrator
// (scripts/launch.mjs, sdlc-dispatch-preview.mjs, sdlc-orchestrator-state.mjs, sdlc-agent-guard.mjs).
//
// Configuration: <sdlc>/.claude/sdlc-orchestrator.json, merged over DEFAULT_CONFIG. launch.mjs applies
// its command-line overrides and writes the effective result into the target repository's Git common
// directory, where every script and agent reads it.
//
// Runtime state lives in the target repository's Git common directory, never in a working tree
// (found with `commonDirectory`, remembered for the length of one operation by `withCommonDirectoryMemo`):
//   sdlc-orchestrator/config.json       effective configuration for this repository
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
//   sdlc-orchestrator/gate-turns/       one file per `gate-run` waiting for or holding a turn, named
//                                       <pid>-<runId>; a file whose pid is dead holds nothing
//   sdlc-integrator.lock/               one integrator per repository
//   sdlc-main-checkout.lock/            short mutex for commands that switch the main checkout
//   sdlc-steward.lock/                  (sdlc repository only) one steward across all repositories
//
// The sdlc repository itself (the repository sharing the Git common directory of the checkout whose
// scripts run) keeps its steward state, { reviewedAt, covered: [IDs] }, in ~/.sdlc/steward/state.json in
// the home directory of the running process, outside every repository; only the state script writes it.
// No steward state holds a repository path.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const SDLC_ROOT = resolve(import.meta.dirname, '..', '..');
export const CONFIG_FILE = join(SDLC_ROOT, '.claude', 'sdlc-orchestrator.json');
// Where the sdlc repository kept its steward state before it moved to ~/.sdlc/steward/state.json.
export const COMMITTED_STEWARD_STATE_PATH = '.docs/process-reviews/state.json';
export const MODEL_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'];
export const LOCK_NAMES = ['integrator', 'main-checkout', 'steward'];
export const MAIN_CHECKOUT_LOCK_MAX_AGE_MS = 15 * 60 * 1000;

export const DEFAULT_CONFIG = {
  caps: { planner: 2, strategyReviewer: 1, implementer: 2, reviewer: 1, scopeRequestReviewer: 1, integrator: 1 },
  planner: { model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 },
  advisor: 'fable',
  stewardEvery: 5,
  reviewRounds: 3,
  strategyRounds: 3,
  staleLock: 'needs-user',
  gates: ['yarn typecheck', 'yarn build', 'yarn test'],
  gateConcurrency: 2,
  commitTrailer: '',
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
  if (config.caps?.integrator !== 1) errors.push('caps.integrator must be 1: one integrator per repository is an invariant');
  for (const key of ['model', 'upgradeModel']) {
    if (!MODEL_ALIASES.includes(config.planner?.[key])) errors.push(`planner.${key} must be one of ${MODEL_ALIASES.join(', ')}`);
  }
  if (!positive(config.planner?.upgradeAfterFailedRounds)) errors.push('planner.upgradeAfterFailedRounds must be an integer of at least 1');
  if (config.advisor !== 'off' && (typeof config.advisor !== 'string' || config.advisor.length === 0)) errors.push('advisor must be a model alias, a model id, or "off"');
  for (const key of ['stewardEvery', 'reviewRounds', 'strategyRounds', 'gateConcurrency']) {
    if (!positive(config[key])) errors.push(`${key} must be an integer of at least 1`);
  }
  if (config.staleLock !== 'needs-user') errors.push('staleLock supports only "needs-user"');
  if (!Array.isArray(config.gates) || config.gates.some((gate) => typeof gate !== 'string' || gate.length === 0)) errors.push('gates must be an array of command strings');
  if (typeof config.commitTrailer !== 'string') errors.push('commitTrailer must be a string');
  return errors;
}

/** DEFAULT_CONFIG overlaid with <sdlc>/.claude/sdlc-orchestrator.json. Throws when the file is not valid JSON. */
export function loadFileConfig() {
  const file = readJsonFile(CONFIG_FILE);
  if (file === null) throw new Error(`${CONFIG_FILE} is not valid JSON`);
  return mergeConfig(DEFAULT_CONFIG, file ?? {});
}

/** The effective configuration of `root`: what launch.mjs wrote, else the file configuration. */
export function loadConfig(root) {
  const effective = readJsonFile(join(stateDirectory(root), 'config.json'));
  return isObject(effective) ? mergeConfig(DEFAULT_CONFIG, effective) : loadFileConfig();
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

function lockDirectory(root, name) {
  if (!LOCK_NAMES.includes(name)) throw new Error(`unknown lock "${name}"; expected one of ${LOCK_NAMES.join(', ')}`);
  const repository = name === 'steward' ? SDLC_ROOT : root;
  const common = commonDirectory(repository);
  if (!common) throw new Error(`Not inside a Git repository: ${repository}`);
  return join(common, `sdlc-${name}.lock`);
}

/** null when the lock is free; otherwise its owner record (possibly empty). */
export function lockOwner(root, name) {
  let lock;
  try {
    lock = lockDirectory(root, name);
  } catch {
    return null;
  }
  if (!existsSync(lock)) return null;
  return readJsonFile(join(lock, 'owner.json')) ?? {};
}

/** Atomic: returns { acquired: true } or { acquired: false, owner }. */
export function acquireLock(root, name, owner) {
  const lock = lockDirectory(root, name);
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

export function releaseLock(root, name) {
  const lock = lockDirectory(root, name);
  const held = existsSync(lock);
  rmSync(lock, { recursive: true, force: true });
  return held;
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

export const SCRATCH_DIRECTORY = '.claude/.scratch';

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
