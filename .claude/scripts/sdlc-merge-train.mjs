#!/usr/bin/env node
// The merge train (WI-0274, WI-0293): lands the accepted plans (stage `plan-integrate`) and merges the `integrate` work
// items that need no conflict resolution, one after the other, under one integrator lock. The dispatcher
// (sdlc-claude-entry) starts it as a Monitor, as it does the request filer; it watches one repository, and the
// integrator agent keeps every `integrate` and `plan-integrate` item the train does not take.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-merge-train.mjs [--repository <path>] [--interval <seconds>] [--once]
//                                                          [--clear-state-every-n-minutes <n>]
//   --once   run one pass, print its outcome lines, and exit (used by the tests)
//   --clear-state-every-n-minutes <n>   a positive whole number: a record of an unmergeable branch (see "Records" below)
//            is cleared at the latest <n> minutes after it was written; 4320 (3 days) when the option is not given. Any
//            other value ends the script with exit status 1 and one line on stderr, before any pass.
//
// One pass:
//   1. While the integrator lock is held (by an integrator agent, another train, or anyone) or any integrator claim
//      exists, the pass ends and changes nothing, the record included.
//   2. The dispatch classification (classifyRepository) lists the work items in stage `integrate` of the primary
//      branch. An item is a candidate when no agent claims it, no record of an earlier pass holds for it at its current
//      branch tip (see "Records"), no user merge-as-is decision is recorded for it, and the integrator's
//      stage-`integrate` preconditions hold for it (integrationPreconditionProblems of sdlc-dispatch-preview.mjs).
//   3. The candidates are ranked as the start list ranks `integrate` candidates (rankIntegrationCandidates). In that
//      order a candidate joins the train when `git merge-tree --write-tree` finds that it merges without a conflict
//      with the tip of the primary branch and with every candidate taken before it. ownedPaths are never read. Every
//      other `integrate` item is left, with its reason. A conflict with the primary branch is recorded (see "Records").
//   3a. (WI-0293) The classification also lists the work items in stage `plan-integrate`. A plan is a candidate when
//      the preconditions of the integrator's `plan-integrate` step 1 hold: no agent claims it, an accepting strategy
//      round (or the planner's recorded decline) names the newest planning commit, the work item is still request-only
//      on the primary branch, the planning worktree is clean, and the planning branch changes nothing outside
//      `.docs/work-items/<ID>/`. A plan that fails a check is left with the reason, never ejected, and its planning
//      branch, worktree and orchestrator state are not touched. The candidates are ranked as the `integrate` ones are;
//      no merge-tree check applies, as a plan changes only its own records.
//   4. With at least one item taken, the train takes the integrator lock as owner `sdlc-merge-train` and keeps it to
//      the end of the train; it releases it on every path out, signals included. In each train every plan taken is
//      landed before the first `integrate` item is rebased or gated, so those items are rebased onto, and gated at, a
//      primary tip that contains the landed plans. A plan merge changes only records, so no gate or test suite runs.
//   4a. A plan is landed as the integrator's `plan-integrate` stage lands it, with the main-checkout lock (owner
//      `sdlc-merge-train`) around the whole landing: the advisory overlap check; `git merge --no-ff` of the planning
//      branch tip in the main checkout with one `-m` per paragraph (`Merge branch '<ID>-planning'`, an `Overlaps:`
//      paragraph when the check finds overlaps, a `Declined findings:` paragraph when the planner declined the round,
//      and the configured `commitTrailer` last); `work-item validate` of the merged work item; `work-item
//      update-dependents`, committed on its own as `<ID>: chore(work-item): record dependents` when the map changed;
//      the removal of the planning worktree and branch; and `clear --key planning`. A merge that fails before it lands
//      is aborted and leaves the plan. A step after the merge that fails never reverts the merge: the remaining steps
//      still run and the work item is flagged by `sdlc-merge-train` with the failure. `merged <ID> at <merge commit>`
//      is printed (with `; flagged: <reason>` appended when a step after the merge failed), and the train goes on with the next item.
//      A `clear` or `flag` of the state script that fails after a merge, here or in step 7, is named in that line with the
//      last line of its error output (`; <command> failed: <line>`); a `flag` that failed adds `; its reason: <reason>`
//      to that note and the line does not say `flagged:`.
//   5. For each `integrate` item in turn, in its own worktree (a worktree that is not clean leaves the item, which is
//      not ejected for it): the branch is rebased onto the current tip of
//      the primary branch when that tip is not its ancestor; every configured gate runs on the rebased tip through
//      `gate-run` of the state script; then `validate` and `hook precommit testCase`, as the integrator runs them.
//      A failure ejects the item: the rebase is aborted or the branch is reset to its tip from before the train, the
//      ejection is recorded in the item's orchestrator state (see "Records") so that no later train takes the item at
//      that tip, and `ejected <ID>: <reason>` is printed. The item stays `integrate` for the integrator agent, and
//      no re-review is requested: the branch is back at its reviewed tip. The train goes on with the next item.
//   6. The main-checkout lock is then taken (as owner `sdlc-merge-train`, waiting for it as the integrator does) for
//      the merge only. The commits on the primary branch that the gated tip does not contain are listed with the files
//      each changes against its first parent. When all of them change only files of other work items' records
//      (`.docs/work-items/<other ID>/`), the landed records of WI-0128, the gated tip is merged without a new rebase
//      or gate run. When any other file changed, the item is not merged and not ejected: its old tip is restored, the
//      train ends and a new train is formed in the same pass from the current tip (at most MAX_TRAINS_PER_PASS).
//   7. `git merge --no-ff` merges the gated tip in the main checkout with one `-m` per paragraph, as the integrator's
//      Merge section says: `Merge branch '<branch>'`, a `Shared files:` paragraph, a `Landed records:` paragraph, and the
//      configured `commitTrailer` last. The merged tree equals the gated tree apart from the landed records, so no suite
//      runs on the primary branch. In the sdlc repository the main checkout is rebuilt (`yarn build`), as the integrator
//      does. The worktree and the branch are removed as the integrator's "Clean up after a merge" says, the item's
//      re-review request is cleared, the main-checkout lock is released, and `merged <ID> at <merge commit>` is printed.
//   8. At the end of every pass that classified, the record merge-train.json (mergeTrainRecordPath) is written:
//      { pid, primaryBranch, primaryTip, left: [{ workItemId, tip, reason }], at }, with the primary tip then and every
//      `integrate` and `plan-integrate` item of the primary branch the pass did not merge (a plan's tip is its
//      planning-branch tip). While the process `pid` is alive, the classification gives the integrator agent only the
//      items in `left`, at those tips and that primary tip. A pass that fails after it classified writes the record
//      with every such item left and the failure as the reason.
// Running as a Monitor, it prints an `error:` line only when it differs from the previous pass's.
//
// Records (WI-0296): a pass remembers the `integrate` branches it found it cannot safely merge, in the item's
// orchestrator state (`sdlc-orchestrator/items/<ID>.json` in the Git common directory), so that no later pass checks the
// same branch again. Two findings are recorded, each with the branch tip (`tip`), the time it was written (`at`) and the
// running entry session it was written under (`entryPid`, null when no entry session runs):
//   - `mergeTrainEjection` {tip, reason, at, entryPid}: an item the train ejected (a rebase, a gate, a check or the merge
//     failed);
//   - `mergeTrainConflict` {tip, primaryTip, reason, at, entryPid}: an item `git merge-tree --write-tree` finds in
//     conflict with the primary branch, written when the selection finds it.
// While a record holds, the item is left for the integrator agent at its current tip without a merge-tree check, rebase,
// gate run or merge, and merge-train.json lists it with a reason that names the earlier finding. A record holds only while
// all of these are true: the item's branch is at the recorded tip; its entry session has not ended (its process is alive
// and no other entry session holds the entry lock; a record without an entry session is cleared by the interval only);
// and it was written no more than N minutes ago (4320 by default, `--clear-state-every-n-minutes`). The selection removes a
// record that does not hold, each one on its own, and checks the item as any other. Leaving an item on its record does
// not renew the record. An item left for any other reason (a conflict with another item of the train, a precondition, a
// worktree that is not clean, a lock, a restart) and a plan are never recorded.
//
// Test seam, inert unless set: SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE=<shell command> runs in the main checkout, with
// SDLC_MERGE_TRAIN_ITEM=<ID> in its environment, just before each merge attempt, under both locks.

import { execFileSync, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  acquireLock, defaultPrimaryBranch, entryOwner, isSdlcRepository, isStale, listClaims, loadConfig, lockOwner, logEvent, mainCheckout, MERGE_TRAIN_OWNER, mergeTrainRecordPath,
  readItemState, releaseLock, repositoryRoot, SDLC_ROOT, updateItemState, writeJsonFile,
} from './sdlc-orchestrator-lib.mjs';
import { classifyRepository, integrationPreconditionProblems, planningOverlap, rankIntegrationCandidates } from './sdlc-dispatch-preview.mjs';

const DEFAULT_INTERVAL_SECONDS = 15;
const MIN_INTERVAL_SECONDS = 2;
/** A record of an unmergeable branch is cleared at the latest this many minutes after it was written (3 days). */
export const DEFAULT_CLEAR_STATE_MINUTES = 4320;
const CLEAR_STATE_OPTION = 'clear-state-every-n-minutes';
/** A train ends and a new one forms when the primary branch moves in another file; a pass forms at most this many. */
export const MAX_TRAINS_PER_PASS = 5;
/** The integrator's wait for the main-checkout lock: 10 looks, 20 seconds apart. */
const MAIN_CHECKOUT_WAITS = 10;
const MAIN_CHECKOUT_WAIT_MS = 20 * 1000;
const OUTPUT_LIMIT = 64 * 1024;
const REASON_LIMIT = 400;
const STATE_SCRIPT = resolve(SDLC_ROOT, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');
const CLI = resolve(SDLC_ROOT, 'bin', 'cli.js');
/** The caller of releaseLock: a lock is released for its holder only. The train's lock records no work item. */
const TRAIN = { owner: MERGE_TRAIN_OWNER };
const DEPENDENTS_FILE = '.docs/work-item-dependents.json';
const RECORD_PATH = /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/./u;

/** Git variables of the caller would point Git at another repository or index. */
function environment() {
  const result = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY']) delete result[name];
  return result;
}

/** Git in `directory`; throws with Git's own message on failure. */
function git(directory, args) {
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: environment(), maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    const detail = String(error?.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? error?.message ?? String(error);
    throw new Error(`git ${args[0]} failed: ${detail}`);
  }
}

function gitOptional(directory, args) {
  try {
    return git(directory, args).trim();
  } catch {
    return undefined;
  }
}

function lines(text) {
  return String(text ?? '').split('\n').filter(Boolean);
}

function oneLine(text) {
  const flat = String(text).replace(/\s+/gu, ' ').trim();
  return flat.length > REASON_LIMIT ? `${flat.slice(0, REASON_LIMIT - 3)}...` : flat;
}

function isAncestor(directory, ancestor, descendant) {
  return gitOptional(directory, ['merge-base', '--is-ancestor', ancestor, descendant]) !== undefined;
}

function short(sha) {
  return String(sha).slice(0, 12);
}

/** The paths `git diff --name-only <range>` lists, one entry per path, with renames listed as a removal and an addition. */
function changedFiles(directory, ...range) {
  return git(directory, ['diff', '--name-only', '--no-renames', '-z', ...range]).split('\0').filter(Boolean);
}

// ---- what is running, for the signal handlers -------------------------------------------------------------------

const children = new Set();
const held = { integrator: false, mainCheckout: false };
let inFlight;
let rootOfPass;

/** Runs `command` with `args`, capturing the tail of its output; never rejects. Resolves { status, output }. */
function run(command, args, options = {}) {
  return new Promise((resolveRun) => {
    let output = '';
    let child;
    try {
      child = spawn(command, args, { cwd: options.cwd, env: options.env ?? environment(), shell: options.shell === true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolveRun({ status: 127, output: String(error?.message ?? error) });
      return;
    }
    children.add(child);
    const collect = (chunk) => {
      output = `${output}${chunk}`;
      if (output.length > OUTPUT_LIMIT) output = output.slice(-OUTPUT_LIMIT);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => {
      children.delete(child);
      resolveRun({ status: 127, output: `${output}${error.message}` });
    });
    child.on('close', (code, signal) => {
      children.delete(child);
      resolveRun({ status: code ?? (signal ? 128 : 1), output });
    });
  });
}

/** The last non-empty line of a command's output, for a reason. */
function lastLine(output) {
  return lines(output).map((line) => line.trim()).filter(Boolean).at(-1) ?? 'no output';
}

/**
 * Runs a state-script command that records something about an item whose merge has landed. Returns undefined when it
 * succeeded, else a note for the item's line that names the command with the last line of its error output (WI-0345).
 */
async function stateCommand(name, args, options) {
  const result = await run(process.execPath, [STATE_SCRIPT, ...args], options);
  return result.status === 0 ? undefined : `${name} failed: ${lastLine(result.output)}`;
}

/** The first finding of the JSON report `validate` printed, else the last line of its output. */
function validationDetail(output) {
  try {
    const report = JSON.parse(output);
    const finding = report.findings?.[0] ?? report.objects?.flatMap((object) => object.findings ?? [])[0];
    if (typeof finding === 'string' && finding.length > 0) return oneLine(finding);
  } catch {
    // not a JSON report
  }
  return lastLine(output);
}

/** Put a worktree back to `tip`: abort a rebase that stopped, then reset the branch there. Returns a problem or undefined. */
function restoreBranch(worktree, tip) {
  gitOptional(worktree, ['rebase', '--abort']);
  try {
    if (gitOptional(worktree, ['rev-parse', 'HEAD']) !== tip) git(worktree, ['reset', '--hard', '--quiet', tip]);
    return gitOptional(worktree, ['rev-parse', 'HEAD']) === tip ? undefined : `${worktree} is not at ${tip}`;
  } catch (error) {
    return error.message;
  }
}

function releaseLocks(root) {
  if (held.mainCheckout) {
    held.mainCheckout = false;
    try {
      releaseLock(root, 'main-checkout', TRAIN);
    } catch {
      // the lock directory is gone already
    }
  }
  if (held.integrator) {
    held.integrator = false;
    try {
      releaseLock(root, 'integrator', TRAIN);
    } catch {
      // the lock directory is gone already
    }
  }
}

function onSignal(_signal, code) {
  for (const child of children) child.kill('SIGTERM');
  try {
    if (inFlight !== undefined) restoreBranch(inFlight.worktree, inFlight.oldTip);
  } catch {
    // best effort: the process ends now
  }
  if (rootOfPass !== undefined) releaseLocks(rootOfPass);
  process.exit(128 + code);
}

/** Releases the locks and puts the item in flight back when the process is asked to stop. */
function installSignalHandlers() {
  for (const [signal, code] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) process.on(signal, () => onSignal(signal, code));
}

// ---- selection ---------------------------------------------------------------------------------------------------

function branchTip(main, branch) {
  return gitOptional(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
}

/** 'clean', 'conflict' or 'error' of `git merge-tree --write-tree <left> <right>`: exit 0, 1, anything else. */
function mergeTree(main, left, right) {
  try {
    execFileSync('git', ['-C', main, 'merge-tree', '--write-tree', '--quiet', left, right], { stdio: 'ignore', env: environment() });
    return 'clean';
  } catch (error) {
    return error?.status === 1 ? 'conflict' : 'error';
  }
}

/** The two keys of an item's orchestrator state that remember a branch the train found it cannot safely merge. */
const RECORD_KEYS = ['mergeTrainEjection', 'mergeTrainConflict'];

/** The session a record is written under: the process of the running entry session, null when none runs. */
function currentEntryPid(root) {
  const entry = entryOwner(root);
  return entry?.alive === true && Number.isInteger(entry.pid) ? entry.pid : null;
}

/** Whether `record` still holds for a branch at `tip`: its tip, its entry session and its age (at most `minutes`) all agree. */
function recordHolds(record, tip, entry, minutes, now) {
  if (typeof record !== 'object' || record === null || record.tip !== tip || isStale(record, entry)) return false;
  const written = typeof record.at === 'string' ? Date.parse(record.at) : Number.NaN;
  return Number.isFinite(written) && Math.abs(now - written) <= minutes * 60 * 1000;
}

/** Removes the record `key` of the item's orchestrator state, and no other key. */
function clearRecord(root, workItemId, key) {
  updateItemState(root, workItemId, (state) => {
    const { [key]: _removed, ...rest } = state;
    return rest;
  });
}

/**
 * Which of the `integrate` items and `plan-integrate` plans of the primary branch the train takes, in order, and why it
 * leaves each other one: { primaryTip, integrate, taken, plans, takenPlans, left } with `left` a Map from work-item id to
 * its reason. Writes only the records of the header comment (WI-0296): it removes an item's record that does not hold,
 * and records each conflict with the primary branch it finds.
 */
function select(root, main, classification, clearStateMinutes = DEFAULT_CLEAR_STATE_MINUTES) {
  const primary = classification.primaryBranch;
  const primaryTip = branchTip(main, primary);
  const integrate = classification.items.filter((item) => item.stage === 'integrate' && item.primaryBranch === undefined);
  const left = new Map();
  const candidates = [];
  const entry = entryOwner(root);
  const now = Date.now();
  for (const item of integrate) {
    const tip = branchTip(main, item.branch);
    if (tip === undefined) {
      left.set(item.workItemId, `its context branch ${item.branch} does not exist`);
    } else if (item.claimedBy !== undefined) {
      left.set(item.workItemId, `${item.claimedBy} holds it`);
    } else if (item.userDecision !== undefined) {
      left.set(item.workItemId, 'the user decided to merge it as it is (merge-as-is decision); the integrator agent merges it');
    } else if (remembered(root, item.workItemId, tip, primary, entry, clearStateMinutes, now, left)) {
      // left on its record: no merge-tree check, rebase, gate run or merge, and the record is not renewed
    } else {
      const problems = integrationPreconditionProblems(root, item.workItemId, { primary });
      if (problems.length > 0) left.set(item.workItemId, `the integrator's preconditions do not hold: ${problems.join('; ')}`);
      else candidates.push({ ...item, tip });
    }
  }
  const plans = classification.items.filter((item) => item.stage === 'plan-integrate');
  const planCandidates = [];
  for (const item of plans) {
    const tip = branchTip(main, item.branch);
    const problems = planProblems(main, item, primary, tip).problems;
    if (problems.length > 0) left.set(item.workItemId, `the integrator's plan-integrate preconditions do not hold: ${problems.join('; ')}`);
    else planCandidates.push({ ...item, tip });
  }
  const takenPlans = rankIntegrationCandidates(root, planCandidates);
  const taken = [];
  for (const item of rankIntegrationCandidates(root, candidates)) {
    const against = mergeTree(main, primaryTip, item.tip);
    if (against !== 'clean') {
      left.set(item.workItemId, against === 'conflict' ? `it conflicts with ${primary} at ${short(primaryTip)}` : `git merge-tree could not compare it with ${primary}`);
      if (against === 'conflict') recordConflict(root, item, primary, primaryTip);
      continue;
    }
    const clash = taken.map((other) => ({ other, result: mergeTree(main, other.tip, item.tip) })).find(({ result }) => result !== 'clean');
    if (clash !== undefined) {
      left.set(item.workItemId, clash.result === 'conflict' ? `it conflicts with ${clash.other.workItemId}` : `git merge-tree could not compare it with ${clash.other.workItemId}`);
      continue;
    }
    taken.push(item);
  }
  return { primaryTip, integrate, taken, plans, takenPlans, left };
}

/**
 * Clears the records of `workItemId` that do not hold, and when one still holds (the ejection before the conflict) leaves
 * the item on it: puts the reason in `left` and returns true.
 */
function remembered(root, workItemId, tip, primary, entry, minutes, now, left) {
  const state = readItemState(root, workItemId);
  let reason;
  for (const key of RECORD_KEYS) {
    if (state[key] === undefined) continue;
    if (!recordHolds(state[key], tip, entry, minutes, now)) {
      clearRecord(root, workItemId, key);
    } else if (reason === undefined) {
      reason = key === 'mergeTrainEjection'
        ? `an earlier train ejected it at this tip: ${state[key].reason}`
        : `an earlier pass found that it conflicts with ${primary} at ${short(String(state[key].primaryTip))}`;
    }
  }
  if (reason === undefined) return false;
  left.set(workItemId, reason);
  return true;
}

/** Records that `item` conflicts with the primary branch at `primaryTip`, at the item's branch tip. */
function recordConflict(root, item, primary, primaryTip) {
  const reason = `it conflicts with ${primary} at ${short(primaryTip)}`;
  updateItemState(root, item.workItemId, (state) => ({
    ...state, mergeTrainConflict: { tip: item.tip, primaryTip, reason, at: new Date().toISOString(), entryPid: currentEntryPid(root) },
  }));
  logEvent(root, { type: 'merge-train-conflict', workItemId: item.workItemId, tip: item.tip, primaryTip, reason });
}

/** The record of a strategy round of a planning branch, or undefined when it is not a readable JSON object. */
function roundRecord(main, branch, workItemId, round) {
  try {
    const record = JSON.parse(git(main, ['show', `refs/heads/${branch}:.docs/work-items/${workItemId}/strategy-review/round-${round}.json`]));
    return typeof record === 'object' && record !== null ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the preconditions of the integrator's `plan-integrate` step 1 do not hold for `item`, as { problems, worktree }:
 * no agent claims it; the newest commit that changed the planning records is the one the accepting strategy round (or
 * the planner's recorded decline of the round) names; on the primary branch the work item is still request-only; the
 * planning worktree exists and is clean; and the planning branch changes nothing outside `.docs/work-items/<ID>/`.
 * `problems` is empty when they hold. Reads only; the classification already guarantees the stage.
 */
function planProblems(main, item, primary, tip) {
  const id = item.workItemId;
  const base = `.docs/work-items/${id}`;
  if (tip === undefined) return { problems: [`its planning branch ${item.branch} does not exist`] };
  if (item.claimedBy !== undefined) return { problems: [`${item.claimedBy} holds it`] };
  const problems = [];
  const newest = gitOptional(main, ['log', '-1', '--format=%H', `${primary}..${item.branch}`, '--', base, `:(exclude)${base}/strategy-review`]);
  const round = roundRecord(main, item.branch, id, item.round);
  if (newest === undefined || newest === '' || newest !== item.commit) problems.push(`the newest planning commit is not the reviewed ${item.commit === undefined ? 'one' : short(item.commit)}`);
  else if (round?.commit !== newest) problems.push(`strategy round ${item.round} does not name the newest planning commit ${short(newest)}`);
  else if (!(round.verdict === 'accept' || (round.verdict === 'revise' && item.declined !== undefined))) problems.push(`strategy round ${item.round} does not accept the plan`);
  if (gitOptional(main, ['cat-file', '-e', `refs/heads/${primary}:${base}/work-item.json`]) !== undefined) problems.push(`the work item is no longer request-only on ${primary}`);
  const worktree = worktreeOf(main, item.branch);
  if (worktree === undefined) {
    problems.push(`no worktree has ${item.branch} checked out`);
  } else {
    const dirty = gitOptional(worktree, ['status', '--porcelain']);
    if (dirty === undefined) problems.push(`its planning worktree ${worktree} cannot be read`);
    else if (dirty.length > 0) problems.push(`its planning worktree ${worktree} has an uncommitted change (${dirty.split('\n')[0].trim()})`);
  }
  let outside;
  try {
    outside = changedFiles(main, `refs/heads/${primary}...refs/heads/${item.branch}`).filter((file) => !file.startsWith(`${base}/`));
  } catch (error) {
    outside = undefined;
    problems.push(`its changes against ${primary} cannot be read: ${error.message}`);
  }
  if (outside !== undefined && outside.length > 0) problems.push(`the planning branch changes ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ' and more' : ''} outside ${base}/`);
  return { problems, worktree };
}

// ---- the record ----------------------------------------------------------------------------------------------------

/** Writes merge-train.json for the pass described by `context`: every `integrate` and `plan-integrate` item not merged, at its current tip. */
function writeRecord(root, main, context) {
  if (context.primaryBranch === undefined) return;
  const left = [];
  for (const item of context.integrate) {
    if (context.merged.has(item.workItemId)) continue;
    const tip = branchTip(main, item.branch);
    if (tip === undefined) continue;
    left.push({ workItemId: item.workItemId, tip, reason: context.reasons.get(item.workItemId) ?? 'left for the integrator agent' });
  }
  for (const item of context.plans) {
    if (context.merged.has(item.workItemId)) continue;
    const tip = branchTip(main, item.branch);
    if (tip === undefined) continue;
    left.push({ workItemId: item.workItemId, tip, reason: context.reasons.get(item.workItemId) ?? 'left for the integrator agent' });
  }
  writeJsonFile(mergeTrainRecordPath(root), {
    pid: process.pid, primaryBranch: context.primaryBranch, primaryTip: branchTip(main, context.primaryBranch), left, at: new Date().toISOString(),
  });
}

// ---- one item ------------------------------------------------------------------------------------------------------

function worktreeOf(main, branch) {
  for (const block of String(gitOptional(main, ['worktree', 'list', '--porcelain']) ?? '').split('\n\n')) {
    const entries = block.split('\n');
    if (entries.includes(`branch refs/heads/${branch}`)) return entries.find((entry) => entry.startsWith('worktree '))?.slice('worktree '.length);
  }
  return undefined;
}

/** Why the main checkout cannot take a merge, or undefined when it is on the primary branch with no tracked change. */
function checkoutProblem(main, primary) {
  const branch = gitOptional(main, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch !== primary) return `the main checkout ${main} is on ${branch ? `branch ${branch}` : 'a detached HEAD'}, not on ${primary}`;
  const changes = gitOptional(main, ['status', '--porcelain', '--untracked-files=no']);
  if (changes === undefined || changes.length > 0) return `the main checkout ${main} has staged or modified tracked files`;
  return undefined;
}

/** The commits the gated tip lacks, as { ok: true, landed: [{ commit, files }] } or { ok: false, commit, file } for the first other change. */
function landedRecords(main, workItemId, gatedTip, primary) {
  const landed = [];
  for (const commit of lines(git(main, ['rev-list', '--reverse', `${gatedTip}..refs/heads/${primary}`]))) {
    let files;
    try {
      files = changedFiles(main, `${commit}^1`, commit);
    } catch {
      return { ok: false, commit, file: '(its changes cannot be read)' };
    }
    const other = files.find((file) => {
      const owner = RECORD_PATH.exec(file)?.[1];
      return owner === undefined || owner === workItemId;
    });
    if (other !== undefined) return { ok: false, commit, file: other };
    landed.push({ commit, files });
  }
  return { ok: true, landed };
}

function ejectedLine(context, root, item, tip, reason) {
  const why = oneLine(reason);
  updateItemState(root, item.workItemId, (state) => ({ ...state, mergeTrainEjection: { tip, reason: why, at: new Date().toISOString(), entryPid: currentEntryPid(root) } }));
  logEvent(root, { type: 'merge-train-ejected', workItemId: item.workItemId, tip, reason: why });
  context.reasons.set(item.workItemId, `ejected by the merge train: ${why}`);
  return `ejected ${item.workItemId}: ${why}`;
}

async function takeMainCheckout(root) {
  for (let look = 0; look < MAIN_CHECKOUT_WAITS; look += 1) {
    if (acquireLock(root, 'main-checkout', { owner: MERGE_TRAIN_OWNER, pid: process.pid }).acquired) {
      held.mainCheckout = true;
      return true;
    }
    if (look < MAIN_CHECKOUT_WAITS - 1) await sleep(MAIN_CHECKOUT_WAIT_MS);
  }
  return false;
}

function releaseMainCheckout(root) {
  if (!held.mainCheckout) return;
  held.mainCheckout = false;
  releaseLock(root, 'main-checkout', TRAIN);
}

/** Removes the merged worktree and branch as the integrator's "Clean up after a merge" says; returns what is left behind. */
function cleanUp(main, worktree, branch) {
  const errors = [];
  const attempt = (args) => {
    try {
      git(main, args);
    } catch (error) {
      errors.push(error.message);
    }
  };
  attempt(['worktree', 'remove', worktree]);
  attempt(['branch', '-d', branch]);
  attempt(['worktree', 'prune']);
  const left = [];
  if (gitOptional(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) left.push(`branch ${branch} was not removed`);
  if (String(gitOptional(main, ['worktree', 'list', '--porcelain']) ?? '').split('\n').includes(`worktree ${worktree}`)) left.push(`worktree ${worktree} was not removed`);
  return left.length === 0 ? undefined : `${left.join(', ')} (${errors.join('; ') || 'no Git error'})`;
}

/**
 * Takes one item of the train through rebase, gates, merge and cleanup. Returns { kind, line? }:
 * `merged` and `ejected` carry the outcome line, `leave` leaves the item (its reason is in context.reasons) and goes
 * on, `restart` ends this train for a new one, `stop` ends the train and the pass.
 */
async function processItem(root, main, item, context, config, emit) {
  const id = item.workItemId;
  const primary = context.primaryBranch;
  const primaryRef = `refs/heads/${primary}`;
  const worktree = worktreeOf(main, item.branch);
  const leave = (reason) => {
    context.reasons.set(id, reason);
    return { kind: 'leave' };
  };
  if (worktree === undefined) return { kind: 'ejected', line: ejectedLine(context, root, item, item.tip, `no worktree has ${item.branch} checked out`) };
  const dirty = gitOptional(worktree, ['status', '--porcelain']);
  if (dirty === undefined || dirty.length > 0) return leave(`its worktree ${worktree} is not clean`);
  const oldTip = gitOptional(worktree, ['rev-parse', 'HEAD']);
  if (oldTip !== item.tip) return leave(`its branch moved from ${short(item.tip)} to ${short(oldTip)} since the train was formed`);
  inFlight = { worktree, oldTip };
  const eject = (reason) => {
    const problem = restoreBranch(worktree, oldTip);
    inFlight = undefined;
    return { kind: 'ejected', line: ejectedLine(context, root, item, oldTip, problem === undefined ? reason : `${reason}; the branch could not be restored: ${problem}`) };
  };
  try {
    const primaryAtRebase = gitOptional(main, ['rev-parse', '--verify', primaryRef]);
    const oldBase = gitOptional(worktree, ['merge-base', 'HEAD', primaryAtRebase]);
    if (!isAncestor(worktree, primaryAtRebase, 'HEAD')) {
      const rebase = await run('git', ['-C', worktree, 'rebase', primaryAtRebase]);
      if (rebase.status !== 0) {
        const conflicts = lines(gitOptional(worktree, ['diff', '--name-only', '--diff-filter=U'])).join(', ');
        return eject(`its rebase onto ${primary} at ${short(primaryAtRebase)} stopped${conflicts ? ` on a conflict in ${conflicts}` : `: ${lastLine(rebase.output)}`}`);
      }
    }
    for (const gate of config.gates) {
      const result = await run(process.execPath, [STATE_SCRIPT, 'gate-run', '--work-item', id, '--agent', MERGE_TRAIN_OWNER, '--command', gate], { cwd: worktree });
      if (result.status !== 0) return eject(`the gate "${gate}" failed with exit ${result.status}: ${lastLine(result.output)}`);
    }
    const validation = await run(process.execPath, [STATE_SCRIPT, 'validate', '--work-item', id], { cwd: worktree });
    if (validation.status !== 0) return eject(`validate failed with exit ${validation.status}: ${validationDetail(validation.output)}`);
    const trace = await run(process.execPath, [CLI, 'hook', 'precommit', 'testCase'], { cwd: worktree });
    if (trace.status !== 0) return eject(`the test-case check failed with exit ${trace.status}: ${lastLine(trace.output)}`);
    const gatedTip = gitOptional(worktree, ['rev-parse', 'HEAD']);

    if (!(await takeMainCheckout(root))) {
      restoreBranch(worktree, oldTip);
      inFlight = undefined;
      context.reasons.set(id, 'the main-checkout lock stayed held');
      return { kind: 'stop', reason: 'the main-checkout lock stayed held' };
    }
    const problem = checkoutProblem(main, primary);
    if (problem !== undefined) {
      releaseMainCheckout(root);
      restoreBranch(worktree, oldTip);
      inFlight = undefined;
      context.reasons.set(id, problem);
      return { kind: 'stop', reason: problem };
    }
    const seam = process.env.SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE;
    if (seam) {
      const outcome = await run(seam, [], { cwd: main, shell: true, env: { ...environment(), SDLC_MERGE_TRAIN_ITEM: id } });
      if (outcome.status !== 0) throw new Error(`the test seam SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE failed with exit ${outcome.status}: ${lastLine(outcome.output)}`);
    }

    const records = landedRecords(main, id, gatedTip, primary);
    if (!records.ok) {
      releaseMainCheckout(root);
      const problemRestoring = restoreBranch(worktree, oldTip);
      inFlight = undefined;
      if (problemRestoring !== undefined) return { kind: 'ejected', line: ejectedLine(context, root, item, oldTip, `the branch could not be restored: ${problemRestoring}`) };
      context.reasons.set(id, `${primary} moved in ${records.file} (${short(records.commit)}) after the gates; a new train forms`);
      return { kind: 'restart' };
    }

    const ownChanges = new Set(changedFiles(worktree, `${primaryAtRebase}...${gatedTip}`));
    const shared = changedFiles(worktree, oldBase, primaryAtRebase).filter((file) => ownChanges.has(file));
    const message = [`Merge branch '${item.branch}'`];
    if (shared.length > 0) message.push(`Shared files:\n${shared.join('\n')}`);
    if (records.landed.length > 0) message.push(`Landed records:\n${records.landed.map(({ commit, files }) => `${commit} ${files.join(' ')}`).join('\n')}`);
    if (config.commitTrailer) message.push(config.commitTrailer);
    const before = gitOptional(main, ['rev-parse', '--verify', primaryRef]);
    try {
      git(main, ['merge', '--no-ff', ...message.flatMap((paragraph) => ['-m', paragraph]), gatedTip]);
    } catch (error) {
      gitOptional(main, ['merge', '--abort']);
      releaseMainCheckout(root);
      return eject(`the merge failed: ${error.message}`);
    }
    const mergeCommit = gitOptional(main, ['rev-parse', 'HEAD']);
    if (mergeCommit === before || gitOptional(main, ['rev-parse', `${mergeCommit}^2`]) !== gatedTip) {
      releaseMainCheckout(root);
      return eject(`git merge made no merge commit of ${short(gatedTip)} on ${primary}`);
    }
    inFlight = undefined;
    context.merged.add(id);
    logEvent(root, { type: 'merge-train-merged', workItemId: id, commit: mergeCommit, gatedTip });

    // Everything below happens after the merge landed: nothing ejects the item any more.
    const notes = [];
    const allowed = new Set(records.landed.flatMap(({ files }) => files));
    const strays = changedFiles(main, gatedTip, mergeCommit).filter((file) => !allowed.has(file));
    let stop;
    if (strays.length > 0) {
      stop = `the merge commit ${mergeCommit} differs from the gated tip ${gatedTip} in ${strays.join(', ')}`;
    } else if (isSdlcRepository(root)) {
      const build = await run('yarn', ['build'], { cwd: main });
      if (build.status !== 0) stop = `yarn build failed in the main checkout after the merge: ${lastLine(build.output)}`;
    }
    const leftBehind = cleanUp(main, worktree, item.branch);
    if (leftBehind !== undefined) notes.push(leftBehind);
    const uncleared = await stateCommand('clear --key rereview', ['clear', '--work-item', id, '--key', 'rereview']);
    if (uncleared !== undefined) notes.push(uncleared);
    releaseMainCheckout(root);
    if (stop !== undefined) {
      const reason = `${stop}; the merge train stopped`;
      const unflagged = await stateCommand('flag', ['flag', '--work-item', id, '--by', MERGE_TRAIN_OWNER, '--reason', reason]);
      if (unflagged !== undefined) notes.push(`${unflagged}; its reason: ${reason}`);
      emit(`merged ${id} at ${mergeCommit}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}`);
      return { kind: 'stop', reason: stop, emitted: true };
    }
    return { kind: 'merged', line: `merged ${id} at ${mergeCommit}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}` };
  } catch (error) {
    // A failure before the merge landed (an unexpected one, or the test seam): put the branch back and eject the item.
    releaseMainCheckout(root);
    if (context.merged.has(id)) throw error;
    return eject(`unexpected failure: ${error?.message ?? error}`);
  }
}

/** The `Overlaps:` paragraph of a merge message: one line for each work item the advisory check found, with its paths. */
function overlapParagraph(overlaps) {
  return `Overlaps:\n${overlaps.map(({ workItemId, paths }) => `${workItemId}: ${paths.join(', ')}`).join('\n')}`;
}

/** Puts the reverse dependency map back as the merge left it, after a failed dependents step. */
function restoreDependents(main) {
  if (gitOptional(main, ['cat-file', '-e', `HEAD:${DEPENDENTS_FILE}`]) !== undefined) {
    gitOptional(main, ['restore', '--source=HEAD', '--staged', '--worktree', '--', DEPENDENTS_FILE]);
  } else {
    gitOptional(main, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', DEPENDENTS_FILE]);
    rmSync(join(main, DEPENDENTS_FILE), { force: true });
  }
}

/**
 * Lands one accepted plan as the integrator's stage `plan-integrate` does (WI-0293), under the integrator lock the train
 * holds and the main-checkout lock it takes here: the step-1 checks once more, the advisory overlap check, the merge of
 * the planning-branch tip with its message, `work-item validate`, the dependents step, the cleanup and the clearing of
 * the planning state. No gate and no suite run. Returns { kind, reason? }: `merged` (also when a later step failed: the
 * merge is never reverted and the work item is flagged), `leave` (the plan stays, nothing changed) or `stop`.
 */
async function landPlan(root, main, item, context, config, emit) {
  if (!(await takeMainCheckout(root))) {
    context.reasons.set(item.workItemId, 'the main-checkout lock stayed held');
    return { kind: 'stop', reason: 'the main-checkout lock stayed held' };
  }
  try {
    return await landPlanLocked(root, main, item, context, config, emit);
  } finally {
    releaseMainCheckout(root);
  }
}

async function landPlanLocked(root, main, item, context, config, emit) {
  const id = item.workItemId;
  const primary = context.primaryBranch;
  const primaryRef = `refs/heads/${primary}`;
  const leave = (reason) => {
    context.reasons.set(id, oneLine(reason));
    return { kind: 'leave' };
  };
  let mergeCommit;
  const failures = [];
  const notes = [];
  let worktree;
  try {
    const problem = checkoutProblem(main, primary);
    if (problem !== undefined) {
      context.reasons.set(id, problem);
      return { kind: 'stop', reason: problem };
    }
    const tip = branchTip(main, item.branch);
    const checked = planProblems(main, item, primary, tip);
    if (checked.problems.length > 0) return leave(`the integrator's plan-integrate preconditions do not hold: ${checked.problems.join('; ')}`);
    if (tip !== item.tip) return leave(`its planning branch moved from ${short(item.tip)} to ${short(tip)} since the train was formed`);
    worktree = checked.worktree;
    let overlaps;
    try {
      const seam = process.env.SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE;
      if (seam) {
        const outcome = await run(seam, [], { cwd: main, shell: true, env: { ...environment(), SDLC_MERGE_TRAIN_ITEM: id } });
        if (outcome.status !== 0) throw new Error(`the test seam SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE failed with exit ${outcome.status}: ${lastLine(outcome.output)}`);
      }
      overlaps = planningOverlap(root, primary, id).overlaps ?? [];
    } catch (error) {
      return leave(`unexpected failure before the merge: ${error?.message ?? error}`);
    }
    const message = [`Merge branch '${item.branch}'`];
    if (overlaps.length > 0) message.push(overlapParagraph(overlaps));
    if (item.declined !== undefined) message.push(`Declined findings: round ${item.round}: ${item.declined}`);
    if (config.commitTrailer) message.push(config.commitTrailer);
    const before = gitOptional(main, ['rev-parse', '--verify', primaryRef]);
    try {
      git(main, ['merge', '--no-ff', ...message.flatMap((paragraph) => ['-m', paragraph]), tip]);
    } catch (error) {
      gitOptional(main, ['merge', '--abort']);
      return leave(`the merge failed: ${error.message}`);
    }
    mergeCommit = gitOptional(main, ['rev-parse', 'HEAD']);
    if (mergeCommit === before || gitOptional(main, ['rev-parse', `${mergeCommit}^2`]) !== tip) {
      return leave(`git merge made no merge commit of ${short(tip)} on ${primary}`);
    }
    context.merged.add(id);
    logEvent(root, { type: 'merge-train-merged', workItemId: id, commit: mergeCommit, planningTip: tip });

    // Everything below happens after the merge landed: nothing reverts it, and each step runs whatever an earlier one did.
    const validation = await run(process.execPath, [CLI, 'work-item', 'validate', '--work-item', id, '--json'], { cwd: main });
    if (validation.status !== 0) {
      failures.push(`work-item validate failed after the merge with exit ${validation.status}: ${validationDetail(validation.output)}`);
    } else {
      const update = await run(process.execPath, [CLI, 'work-item', 'update-dependents'], { cwd: main });
      let failed;
      if (update.status !== 0) {
        failed = `work-item update-dependents failed with exit ${update.status}: ${lastLine(update.output)}`;
      } else {
        const changed = gitOptional(main, ['status', '--porcelain', '--', DEPENDENTS_FILE]);
        if (changed === undefined) {
          failed = 'git status of the dependents map failed';
        } else if (changed.length > 0) {
          try {
            git(main, ['add', '--', DEPENDENTS_FILE]);
            git(main, ['commit', '-m', `${id}: chore(work-item): record dependents`, ...(config.commitTrailer ? ['-m', config.commitTrailer] : []), '--', DEPENDENTS_FILE]);
          } catch (error) {
            failed = `committing the dependents map failed: ${error.message}`;
          }
        }
      }
      if (failed !== undefined) {
        restoreDependents(main);
        failures.push(failed);
      }
    }
    const leftBehind = cleanUp(main, worktree, item.branch);
    if (leftBehind !== undefined) notes.push(leftBehind);
  } catch (error) {
    // Only a failure after the merge landed gets here (the steps before it return): it is flagged like the other ones.
    if (mergeCommit === undefined) {
      return leave(`unexpected failure: ${error?.message ?? error}`);
    }
    failures.push(`unexpected failure: ${error?.message ?? error}`);
    if (worktree !== undefined) {
      const leftBehind = cleanUp(main, worktree, item.branch);
      if (leftBehind !== undefined) notes.push(leftBehind);
    }
  }
  if (mergeCommit === undefined) return { kind: 'leave' };
  const uncleared = await stateCommand('clear --key planning', ['clear', '--work-item', id, '--key', 'planning'], { cwd: main });
  if (uncleared !== undefined) notes.push(uncleared);
  if (failures.length > 0) {
    const reason = oneLine(`${failures.join('; ')}; the merge ${short(mergeCommit)} of ${item.branch} stays on ${primary}`);
    const unflagged = await stateCommand('flag', ['flag', '--work-item', id, '--by', MERGE_TRAIN_OWNER, '--reason', reason], { cwd: main });
    notes.push(unflagged === undefined ? `flagged: ${reason}` : `${unflagged}; its reason: ${reason}`);
  }
  emit(`merged ${id} at ${mergeCommit}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}`);
  return { kind: 'merged' };
}

// ---- a train and a pass ----------------------------------------------------------------------------------------------

function integratorClaims(root) {
  return listClaims(root).filter((claim) => claim.stage === 'integrate' || claim.stage === 'plan-integrate');
}

/**
 * One train: select, lock, run the items. Returns 'restart' when the primary branch moved in another file, 'locked' when
 * the integrator lock or a claim kept it from starting (nothing changed), else 'done'. Writes the record of the pass
 * unless it returns 'restart' (a new train follows) or 'locked'.
 */
async function runTrain(root, main, context, emit) {
  const classification = classifyRepository(root);
  context.primaryBranch = classification.primaryBranch;
  const plan = select(root, main, classification, context.clearStateMinutes);
  context.integrate = plan.integrate;
  context.plans = plan.plans;
  context.reasons = plan.left;
  context.selected = true;
  // The plans are landed first, in rank order, then the `integrate` items.
  const units = [...plan.takenPlans.map((item) => ({ item, plan: true })), ...plan.taken.map((item) => ({ item, plan: false }))];
  if (units.length === 0) {
    writeRecord(root, main, context);
    return 'done';
  }
  if (!acquireLock(root, 'integrator', { owner: MERGE_TRAIN_OWNER, pid: process.pid }).acquired) return 'locked';
  held.integrator = true;
  let outcome = 'locked';
  try {
    if (integratorClaims(root).length > 0) return outcome;
    outcome = 'done';
    const config = loadConfig(root);
    for (const [index, { item, plan: isPlan }] of units.entries()) {
      const result = isPlan ? await landPlan(root, main, item, context, config, emit) : await processItem(root, main, item, context, config, emit);
      if (result.line !== undefined) emit(result.line);
      if (result.kind === 'restart') {
        for (const rest of units.slice(index + 1)) context.reasons.set(rest.item.workItemId, `${context.primaryBranch} moved after the gates of ${item.workItemId}; a new train forms`);
        outcome = 'restart';
        return outcome;
      }
      if (result.kind === 'stop') {
        for (const rest of units.slice(index + 1)) context.reasons.set(rest.item.workItemId, `the train stopped: ${result.reason}`);
        return outcome;
      }
    }
    return outcome;
  } finally {
    // The record first, so that the integrator agent, which the freed lock lets start, finds the items the train left.
    try {
      if (outcome !== 'locked' && outcome !== 'restart') writeRecord(root, main, context);
    } finally {
      inFlight = undefined;
      releaseLocks(root);
    }
  }
}

/**
 * One pass over the `plan-integrate` and `integrate` items of `root`'s repository; prints its outcome lines through `emit`.
 * `options.clearStateMinutes` is N of the header comment's "Records", 4320 when not given.
 */
export async function trainPass(root, emit = (line) => console.log(line), options = {}) {
  const main = mainCheckout(root);
  if (main === undefined) throw new Error(`no main checkout found for ${root}`);
  if (lockOwner(root, 'integrator') || integratorClaims(root).length > 0) return;
  rootOfPass = root;
  const context = {
    primaryBranch: undefined, selected: false, integrate: [], plans: [], reasons: new Map(), merged: new Set(), clearStateMinutes: options.clearStateMinutes ?? DEFAULT_CLEAR_STATE_MINUTES,
  };
  try {
    let outcome;
    for (let trains = 0; trains < MAX_TRAINS_PER_PASS; trains += 1) {
      outcome = await runTrain(root, main, context, emit);
      if (outcome !== 'restart') break;
    }
    // Trains that kept restarting: the record of the last one, which wrote none.
    if (outcome === 'restart') writeRecord(root, main, context);
  } catch (error) {
    // A pass that failed after it classified leaves every `integrate` item to the integrator agent. One that failed
    // before it selected has no item to list: the record goes, so that the classification applies as without a train.
    if (!context.selected) rmSync(mergeTrainRecordPath(root), { force: true });
    const reason = `the merge train failed: ${oneLine(error?.message ?? error)}`;
    for (const item of [...context.integrate, ...context.plans]) if (!context.merged.has(item.workItemId)) context.reasons.set(item.workItemId, reason);
    try {
      writeRecord(root, main, context);
    } catch {
      // the record cannot be written: the classification ignores the record of a process that is gone
    }
    throw error;
  } finally {
    inFlight = undefined;
    releaseLocks(root);
    rootOfPass = undefined;
  }
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** The value of `--clear-state-every-n-minutes`: 4320 when absent, else its positive whole number, else null (invalid). */
function clearStateMinutes(argv) {
  const prefix = `--${CLEAR_STATE_OPTION}=`;
  const joined = argv.find((argument) => argument.startsWith(prefix));
  const index = argv.indexOf(`--${CLEAR_STATE_OPTION}`);
  if (joined === undefined && index < 0) return DEFAULT_CLEAR_STATE_MINUTES;
  const value = joined !== undefined ? joined.slice(prefix.length) : argv[index + 1];
  const minutes = typeof value === 'string' && /^[0-9]+$/u.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  installSignalHandlers();
  const argv = process.argv.slice(2);
  const minutes = clearStateMinutes(argv);
  if (minutes === null) {
    console.error(`sdlc-merge-train: --${CLEAR_STATE_OPTION} needs a positive whole number of minutes`);
    process.exit(1);
  }
  const start = option(argv, 'repository') ?? process.cwd();
  const root = repositoryRoot(start);
  if (!root) {
    console.error(`sdlc-merge-train: not inside a Git repository: ${start}`);
    process.exit(1);
  }
  if (argv.includes('--once')) {
    try {
      await trainPass(root, undefined, { clearStateMinutes: minutes });
    } catch (error) {
      console.error(`sdlc-merge-train: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  } else {
    const interval = Math.max(MIN_INTERVAL_SECONDS, Number(option(argv, 'interval') ?? DEFAULT_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS) * 1000;
    let previous;
    for (;;) {
      let failure;
      try {
        await trainPass(root, undefined, { clearStateMinutes: minutes });
      } catch (error) {
        failure = `error: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (failure !== undefined && failure !== previous) console.log(failure);
      previous = failure;
      await sleep(interval);
    }
  }
}
