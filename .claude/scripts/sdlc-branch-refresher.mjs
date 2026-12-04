#!/usr/bin/env node
// Keeps the branches of the work items in stage `integrate` rebased on the primary branch and tested (WI-0275), so the
// integrator, which holds the one slot of its merge target, finds the work done and only verifies and merges. The
// dispatcher (sdlc-claude-entry) starts it as a Monitor beside the dispatch watcher and the request filer.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-branch-refresher.mjs [--repository <path>] [--interval <seconds>] [--once]
//   --once       run one pass, print its outcome lines, and exit (used by the tests)
//   --interval   seconds between passes without --once (default 30, at least 1)
//
// One pass takes the work items of stage `integrate` that no claim holds, in the order the start list ranks its
// `integrate` candidates (classifyForRefresh of sdlc-dispatch-preview.mjs), and handles each one that needs it. It
// classifies again after each handled work item, so a claim, a flag or a merge that happened while the gates ran is
// seen before the next one. A work item is left alone, without a line, when
//   - its accepted re-review (WI-0201) gives it precedence over other integrations: a rebase rewrites the commits the
//     re-review names and would end the hold the other integrations wait in;
//   - the user decided to merge it as it is (`User decision:`): its Gate steps stay the integrator's;
//   - a `refresh` record of its item state covers it: outcome `refreshed`, the branch tip the record's `tip`, the
//     primary tip the record's `onto`, and the gate commands in force the commands it ran, every gate passed;
//   - its branch lock is held by another holder, or a claim holds the work item;
//   - the merge train (WI-0274, owner `sdlc-merge-train`, its process alive) holds the integrator lock of its merge
//     target: the train rebases, gates and merges `integrate` branches under that lock and takes neither a claim nor a
//     branch lock, so while it holds the lock every `integrate` work item of that merge target is the train's and the
//     refresher touches none of them, records nothing and prints no line. The check is made when a work item is picked
//     and again right after its branch lock is taken, so a train that started in between is seen; a train that takes
//     its lock after the refresher has begun with a branch is not excluded, as the train does not look at branch locks.
// Handling a work item:
//   1. take its branch lock (`lock --name branch`) as owner `sdlc-branch-refresher` with this process's id as `pid`,
//      then check the claims: `claim` of the state script writes its claim and then checks the lock, so one of the two
//      always yields. The lock is released on every path, a termination signal included;
//   2. find the context worktree (skipped, with a line, when no worktree has the branch checked out, it is not clean, a
//      rebase is in progress there, or the branch moved since the classification), and note the old tip and the old
//      base (`git merge-base <primary> <old tip>`);
//   3. when the primary tip is not an ancestor of the branch, `git rebase <primary tip>` there. A rebase that stops on
//      a conflict is aborted, which leaves the branch at its old tip, and recorded as `conflict`: the classification
//      then lists the work item `rebase` for the sdlc-rebaser. A rebase that fails without a conflict (an unusable
//      worktree, a missing identity) is aborted too and only reported: it records nothing;
//   4. run every command `gates` of the state script prints, in order, each through `gate-run --agent
//      sdlc-branch-refresher` in the worktree, so they wait for one of the `gateConcurrency` turns; the first
//      failing gate ends the run;
//   5. every gate passed: record `refreshed`. The rebase needs no re-review (WI-0122). A gate failed: `git reset --hard
//      <old tip>`, record `gates-failed`, and hand the branch to an implementer with `handoff`, the brief naming the
//      primary commit and each failing gate with the end of its output. The branch is never left on a tip whose gates
//      failed.
// Each outcome is one line naming the work item: `<ID>: refreshed onto <sha>`, `<ID>: conflict in <files>`,
// `<ID>: gates-failed: <command>`, or `<ID>: skipped: <reason>`. Running as a Monitor, it prints a line only when
// it differs from the lines of the previous pass, so the dispatcher is woken once per outcome. `--once` exits 0
// whatever the outcomes; it exits 1 only when the pass itself fails.
//
// The `refresh` record (see sdlc-orchestrator-lib.mjs) is written into the item state of the work item; the integrator
// reads it with `sdlc-orchestrator-state.mjs refreshed`.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { classifyForRefresh } from './sdlc-dispatch-preview.mjs';
import {
  acquireLock, claimPath, isAlive, loadConfig, lockOwner, logEvent, MERGE_TRAIN_OWNER, readRefresh, refreshCoversTip, releaseLock, repositoryRoot,
  updateItemState,
} from './sdlc-orchestrator-lib.mjs';

export const REFRESHER_OWNER = 'sdlc-branch-refresher';
const STATE_SCRIPT = join(import.meta.dirname, 'sdlc-orchestrator-state.mjs');
const DEFAULT_INTERVAL_SECONDS = 30;
const MIN_INTERVAL_SECONDS = 1;
// The summary of a failing gate: the end of its output, where test runners and compilers report failures.
const SUMMARY_LINES = 60;
const SUMMARY_CHARACTERS = 8000;
// Output of a gate kept in memory: the end of it is all a summary needs.
const KEPT_OUTPUT_CHARACTERS = 1024 * 1024;

/** Git variables of the caller would point Git at another repository or index. */
function environment(extra = {}) {
  const result = { ...process.env, ...extra };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY']) delete result[name];
  return result;
}

/** Git in `directory`: { status, stdout, stderr }, never throws. */
function tryGit(directory, args, extra = {}) {
  const run = spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: environment(extra), maxBuffer: 64 * 1024 * 1024 });
  return { status: run.status ?? 1, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

/** The trimmed output of a Git command that must succeed; throws with Git's last message line otherwise. */
function git(directory, args) {
  const run = tryGit(directory, args);
  if (run.status !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr.trim().split('\n').filter(Boolean).at(-1) ?? `exit status ${run.status}`}`);
  return run.stdout.trim();
}

function lines(output) {
  return output.split('\n').filter(Boolean);
}

function commitOf(directory, ref) {
  const run = tryGit(directory, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return run.status === 0 ? run.stdout.trim() : undefined;
}

/** The working tree that has `branch` checked out, from `git worktree list --porcelain`; undefined when none has. */
function worktreeOf(root, branch) {
  let path;
  for (const line of tryGit(root, ['worktree', 'list', '--porcelain']).stdout.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

function summarize(output) {
  const tail = output.replace(/\s+$/u, '').split('\n').slice(-SUMMARY_LINES).join('\n');
  return tail.length > SUMMARY_CHARACTERS ? tail.slice(-SUMMARY_CHARACTERS) : tail;
}

/**
 * Whether the merge train holds the integrator lock of merge target `target`: the lock's owner is `sdlc-merge-train` and
 * its process is not known to be gone (a lock whose `pid` process has ended is stale, and holds nobody off).
 */
function trainHolds(root, target) {
  const owner = lockOwner(root, 'integrator', target);
  if (owner === null || owner.owner !== MERGE_TRAIN_OWNER) return false;
  return !(Number.isInteger(owner.pid) && owner.pid > 0 && !isAlive(owner.pid));
}

/** What a termination signal must undo: the work item being handled, its worktree, old tip, lock and running gate. */
let active;

/**
 * Puts the worktree back as it was before the pass changed it: a rebase in progress is aborted and a branch that
 * moved is reset to the old tip. Returns the problem when it could not.
 */
function restoreBranch(worktree, oldTip) {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const path = tryGit(worktree, ['rev-parse', '--git-path', state]).stdout.trim();
    if (path !== '' && existsSync(isAbsolute(path) ? path : join(worktree, path))) tryGit(worktree, ['rebase', '--abort']);
  }
  if (commitOf(worktree, 'HEAD') !== oldTip) tryGit(worktree, ['reset', '--hard', '--quiet', oldTip]);
  return commitOf(worktree, 'HEAD') === oldTip ? undefined : `the branch could not be restored to ${oldTip}`;
}

function release(root, workItemId) {
  releaseLock(root, 'branch', { owner: REFRESHER_OWNER, workItemId });
  logEvent(root, { type: 'unlock', lock: 'branch', owner: REFRESHER_OWNER, workItemId, released: true });
}

/**
 * A termination signal ends the run in the middle of a work item: the gate it runs is stopped, the branch is put back
 * as it was, and the branch lock is released, so a Monitor that is stopped leaves nothing half done.
 */
function installSignalHandlers() {
  for (const [signal, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
    process.on(signal, () => {
      if (active !== undefined) {
        const { root, workItemId, worktree, oldTip, child } = active;
        child?.kill(signal);
        if (worktree !== undefined && oldTip !== undefined) restoreBranch(worktree, oldTip);
        release(root, workItemId);
      }
      process.exit(128 + number);
    });
  }
}

/**
 * Runs one gate through `gate-run` of the state script in `worktree`: it waits for a turn of the `gateConcurrency`
 * limit and logs `gate-start` and `gate-end` events for agent sdlc-branch-refresher. Returns { command, passed, exitCode,
 * summary }, the summary being the end of the output of a failing gate and null for a passing one.
 */
function runGate(workItemId, worktree, command) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [STATE_SCRIPT, 'gate-run', '--work-item', workItemId, '--agent', REFRESHER_OWNER, '--command', command], {
      cwd: worktree, env: environment(), stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (active !== undefined) active.child = child;
    let output = '';
    const keep = (chunk) => {
      output = (output + chunk.toString('utf8')).slice(-KEPT_OUTPUT_CHARACTERS);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (error) => resolveRun({ command, passed: false, exitCode: null, summary: summarize(`${output}\n[${error.message}]`) }));
    child.on('close', (code, signal) => {
      if (active !== undefined) active.child = undefined;
      const passed = code === 0;
      resolveRun({ command, passed, exitCode: code ?? null, summary: passed ? null : summarize(`${output}${signal ? `\n[terminated by ${signal}]` : ''}`) });
    });
  });
}

/** `handoff` of the state script, with the brief on standard input; throws when it fails. */
function handOff(worktree, workItemId, reason, brief) {
  const run = spawnSync(process.execPath, [STATE_SCRIPT, 'handoff', '--work-item', workItemId, '--reason', reason], {
    cwd: worktree, input: `${brief}\n`, encoding: 'utf8', env: environment(),
  });
  if (run.status !== 0) throw new Error(`handoff failed: ${(run.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? `exit status ${run.status}`}`);
}

function failureBrief({ branch, primary, onto, oldTip, sharedFiles, failing }) {
  return [
    `The branch refresher (sdlc-branch-refresher) rebased ${branch} onto ${primary} at ${onto} and ran the gates in the work item's worktree. A gate failed, so it`,
    `restored the branch to its old tip ${oldTip} and hands the work item to you: the branch is as you left it, not rebased.`,
    '',
    `Primary commit: ${onto}`,
    `Branch: ${branch}`,
    `Old tip: ${oldTip}`,
    `Shared files (changed by ${primary} since the branch's old base and by this work item): ${sharedFiles.length > 0 ? sharedFiles.join(', ') : 'none'}`,
    '',
    ...failing.flatMap((gate) => [`Failing gate: ${gate.command} (exit status ${gate.exitCode ?? 'none'})`, 'End of its output:', '', gate.summary ?? '', '']),
    `What to do: rebase the branch onto ${primary} yourself (it is clean, or its conflicts are yours to resolve), make every gate pass on the rebased branch,`,
    'and send the result back to review with `STATE rereview`, naming every file whose conflict you resolved and every file you changed to make the gates pass.',
  ].join('\n');
}

/**
 * Handles one `integrate` work item under its branch lock; returns its outcome line, or undefined when it is left alone
 * without a line (the lock is held by another holder, or a claim holds the work item).
 */
async function handle(root, item, primary) {
  const workItemId = item.workItemId;
  const taken = acquireLock(root, 'branch', { owner: REFRESHER_OWNER, workItemId, pid: process.pid });
  if (!taken.acquired) return undefined;
  logEvent(root, { type: 'lock', lock: 'branch', workItemId, owner: REFRESHER_OWNER });
  active = { root, workItemId, worktree: undefined, oldTip: undefined, child: undefined };
  try {
    // The lock first, the claims second: `claim` writes its claim and then looks at the lock.
    if (existsSync(claimPath(root, workItemId))) return undefined;
    // The merge train takes the integrator lock without a claim or a branch lock: its work items are not ours while it holds it.
    if (trainHolds(root, primary)) return undefined;
    return await refresh(root, item, primary);
  } finally {
    active = undefined;
    release(root, workItemId);
  }
}

async function refresh(root, item, primary) {
  const { workItemId, branch } = item;
  const skipped = (reason) => `${workItemId}: skipped: ${reason}`;
  const worktree = worktreeOf(root, branch);
  if (worktree === undefined) return skipped(`no worktree has ${branch} checked out`);
  if (tryGit(worktree, ['status', '--porcelain']).stdout.trim() !== '') return skipped('its worktree is not clean');
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const path = tryGit(worktree, ['rev-parse', '--git-path', state]).stdout.trim();
    if (path !== '' && existsSync(isAbsolute(path) ? path : join(worktree, path))) return skipped('a rebase is in progress in its worktree');
  }
  const oldTip = commitOf(worktree, 'HEAD');
  if (oldTip === undefined || oldTip !== commitOf(root, `refs/heads/${branch}`)) return skipped(`its worktree does not have ${branch} checked out at the branch tip`);
  const onto = commitOf(root, `refs/heads/${primary}`);
  if (onto === undefined) return skipped(`the primary branch ${primary} does not exist`);
  active.worktree = worktree;
  active.oldTip = oldTip;

  // The shared files, from the old base as the integrator's re-review step computes them, before the rebase moves it.
  const behind = tryGit(worktree, ['merge-base', '--is-ancestor', onto, oldTip]).status !== 0;
  const oldBase = git(worktree, ['merge-base', onto, oldTip]);
  const primaryChanged = new Set(lines(git(worktree, ['diff', '--name-only', oldBase, onto])));
  const earlier = readRefresh(root, workItemId);
  const shared = new Set(lines(git(worktree, ['diff', '--name-only', oldBase, oldTip])).filter((file) => primaryChanged.has(file)));
  // The files an earlier refresh found, when this pass starts from the tip that refresh produced.
  if (earlier?.outcome === 'refreshed' && earlier.tip === oldTip && Array.isArray(earlier.sharedFiles)) for (const file of earlier.sharedFiles) shared.add(file);
  const sharedFiles = [...shared].sort();
  const record = (fields) => {
    const refreshRecord = { onto, from: oldTip, sharedFiles, ...fields, at: new Date().toISOString() };
    updateItemState(root, workItemId, (current) => ({ ...current, refresh: refreshRecord }));
    logEvent(root, { type: 'branch-refresh', workItemId, outcome: refreshRecord.outcome, onto, from: oldTip, ...(refreshRecord.tip !== undefined ? { tip: refreshRecord.tip } : {}) });
    return refreshRecord;
  };

  if (behind) {
    const rebase = tryGit(worktree, ['rebase', onto], { GIT_EDITOR: 'true' });
    if (rebase.status !== 0) {
      const files = lines(tryGit(worktree, ['diff', '--name-only', '--diff-filter=U']).stdout).sort();
      const problem = restoreBranch(worktree, oldTip);
      if (problem !== undefined) return skipped(problem);
      if (files.length === 0) {
        return skipped(`git rebase ${onto} failed without a conflict: ${rebase.stderr.trim().split('\n').filter(Boolean).at(-1) ?? `exit status ${rebase.status}`}`);
      }
      record({ outcome: 'conflict', files, gates: [] });
      return `${workItemId}: conflict in ${files.join(', ')}`;
    }
  }
  const tip = commitOf(worktree, 'HEAD');

  const results = [];
  for (const command of loadConfig(root).gates) {
    const result = await runGate(workItemId, worktree, command);
    results.push(result);
    if (!result.passed) break;
  }
  const failing = results.filter((gate) => !gate.passed);
  if (failing.length === 0) {
    record({ outcome: 'refreshed', tip, gates: results });
    return `${workItemId}: refreshed onto ${onto.slice(0, 12)}`;
  }

  // The branch is never left on a tip whose gates failed: restore it, record the outcome, then hand it over.
  const problem = restoreBranch(worktree, oldTip);
  record({ outcome: 'gates-failed', gates: results });
  if (problem !== undefined) return skipped(`${failing[0].command} failed, and ${problem}`);
  handOff(worktree, workItemId, `the branch refresher found a failing gate after rebasing onto ${primary} at ${onto}: ${failing[0].command}`,
    failureBrief({ branch, primary, onto, oldTip, sharedFiles, failing }));
  return `${workItemId}: gates-failed: ${failing.map((gate) => gate.command).join(', ')}`;
}

/** Whether a `refresh` record covers the work item as it is now: its branch tip, the primary tip and the gates in force. */
function covered(root, item, primary) {
  const tip = commitOf(root, `refs/heads/${item.branch}`);
  const onto = commitOf(root, `refs/heads/${primary}`);
  const record = readRefresh(root, item.workItemId);
  return tip !== undefined && onto !== undefined && record?.onto === onto && refreshCoversTip(record, tip, loadConfig(root).gates);
}

/**
 * One pass: handles each work item of stage `integrate` that needs it, in the start list's order, and returns the
 * outcome lines. The work items are classified again after each one handled.
 */
export async function refreshPass(root) {
  const output = [];
  const done = new Set();
  for (;;) {
    const { report, order, precedence } = classifyForRefresh(root);
    const candidate = order
      .filter((workItemId) => !done.has(workItemId))
      .map((workItemId) => report.items.find((item) => item.workItemId === workItemId))
      .find((item) => item !== undefined && typeof item.branch === 'string' && !precedence.has(item.workItemId) && !item.userDecision
        && !trainHolds(root, item.primaryBranch ?? report.primaryBranch) && !covered(root, item, item.primaryBranch ?? report.primaryBranch));
    if (candidate === undefined) return output;
    done.add(candidate.workItemId);
    let line;
    try {
      line = await handle(root, candidate, candidate.primaryBranch ?? report.primaryBranch);
    } catch (error) {
      line = `${candidate.workItemId}: error: ${String(error instanceof Error ? error.message : error).split('\n')[0]}`;
    }
    if (line !== undefined) output.push(line);
  }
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
    console.error(`sdlc-branch-refresher: not inside a Git repository: ${start}`);
    process.exit(1);
  }
  installSignalHandlers();
  if (argv.includes('--once')) {
    try {
      for (const line of await refreshPass(root)) console.log(line);
    } catch (error) {
      console.error(`sdlc-branch-refresher: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  } else {
    const interval = Math.max(MIN_INTERVAL_SECONDS, Number(option(argv, 'interval') ?? DEFAULT_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS) * 1000;
    let previous = new Set();
    for (;;) {
      let output;
      try {
        output = await refreshPass(root);
      } catch (error) {
        output = [`error: ${error instanceof Error ? error.message : String(error)}`];
      }
      for (const line of output) if (!previous.has(line)) console.log(line);
      previous = new Set(output);
      await sleep(interval);
    }
  }
}
