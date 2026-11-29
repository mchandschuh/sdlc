#!/usr/bin/env node
// Interim dispatch classifier for sdlc-claude-entry.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-dispatch-preview.mjs [--repository <path>] [--primary <branch>]
//
// Classifies every work item of one repository into the stage that needs an agent next, then applies the
// configured caps, the claims and the locks to produce `start`: the exact agents the dispatcher starts
// now, each with its complete prompt. The dispatcher decides nothing.
//
// Work-item facts come only from committed Git objects (the primary branch, each planning branch and each
// context branch), never from a working tree, so another agent's uncommitted edits never change the
// result. Facts Git cannot carry (claims, locks, flags, upgrade and send-back requests) come from the
// orchestrator state in the Git common directory; see sdlc-orchestrator-lib.mjs.
// Strategy-review rounds and verdicts are committed on the planning branch and read from there.
//
// It is replaced by `sdlc work-item dispatch --json` once that command is registered.

import { resolve } from 'node:path';
import YAML from 'yaml';
import {
  entryOwner, git, isStale, listClaims, loadConfig, lockOwner, MAIN_CHECKOUT_LOCK_MAX_AGE_MS, readItemState,
  readStewardState, repositoryRoot,
} from './sdlc-orchestrator-lib.mjs';

export const DISPATCH_PREVIEW_SCHEMA = 'sdlc-claude-entry/dispatch-preview/v2';
export const ACTIONABLE_STAGES = ['plan-integrate', 'integrate', 'review', 'strategy-review', 'scope-request-review', 'rework', 'resume', 'implement', 'plan-revise', 'plan', 'steward', 'needs-user'];
const WORK_ITEMS = '.docs/work-items';
export const STRATEGY_REVIEWS = 'strategy-review';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

// Start order: work-item priority first (urgent, high, medium, low, nit; `medium` when none is stated, as
// WI-0072 defines it), then the stage order below, which finishes what is closest to done first so
// worktrees and caps are freed early, then the work-item id.
const START_ORDER = ['plan-integrate', 'integrate', 'review', 'strategy-review', 'scope-request-review', 'rework', 'resume', 'implement', 'plan-revise', 'plan'];
// The work-item priorities of src/core/work-item-request.ts (REQUEST_PRIORITIES), highest first.
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'];
const DEFAULT_PRIORITY = 'medium';
const ROLE_OF_STAGE = {
  plan: 'planner', 'plan-revise': 'planner', 'strategy-review': 'strategyReviewer',
  implement: 'implementer', rework: 'implementer', resume: 'implementer',
  review: 'reviewer', 'scope-request-review': 'scopeRequestReviewer', integrate: 'integrator', 'plan-integrate': 'integrator',
  steward: 'steward',
};
const AGENT_OF_ROLE = {
  planner: 'sdlc-planner', strategyReviewer: 'sdlc-strategy-reviewer', implementer: 'sdlc-implementer',
  reviewer: 'sdlc-reviewer', scopeRequestReviewer: 'sdlc-scope-request-reviewer', integrator: 'sdlc-integrator',
  steward: 'sdlc-steward',
};

export function planningBranch(workItemId) {
  return `${workItemId}-planning`;
}

function refExists(root, ref) {
  return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== undefined;
}

function show(root, ref, path) {
  return git(root, ['show', `${ref}:${path}`]);
}

function lines(output) {
  return output === undefined ? [] : output.split('\n').filter(Boolean);
}

function listNames(root, ref, directory) {
  return lines(git(root, ['ls-tree', '--name-only', `${ref}:${directory}`]));
}

function readJson(root, ref, path) {
  const text = show(root, ref, path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The rank of a priority, 0 for `urgent` through 4 for `nit`; anything else ranks as `medium`. */
function priorityRank(priority) {
  return PRIORITIES.indexOf(PRIORITIES.includes(priority) ? priority : DEFAULT_PRIORITY);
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

/** Every task envelope of one work item at `ref`, grouped by taskType, in file-name order. */
function tasksAt(root, ref, workItemId) {
  const directory = `${WORK_ITEMS}/${workItemId}/steps`;
  const tasks = new Map();
  for (const name of listNames(root, ref, directory).sort()) {
    if (!/\.(?:ya?ml|json)$/u.test(name)) continue;
    const text = show(root, ref, `${directory}/${name}`);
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
function commitOrder(root, primary, branch) {
  const order = new Map();
  lines(git(root, ['rev-list', '--reverse', `${primary}..${branch}`])).forEach((sha, index) => order.set(sha, index));
  return order;
}

function commitsTouching(root, primary, branch, paths) {
  if (paths.length === 0) return new Set();
  return new Set(lines(git(root, ['log', '--format=%H', `${primary}..${branch}`, '--', ...paths])));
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
 * Files a re-review must cover. Branches are brought up to date by rebasing, which leaves no merge commit,
 * so the integrator records the shared files and the rebased tip in the item state; the request stands
 * until a review commit exists on top of that tip. Merges of the primary branch into the branch (the older
 * practice) are still detected from the history.
 */
function reReviewFiles(root, primary, branch, lastReview, request, reviewCommits) {
  if (request?.tip && Array.isArray(request.files) && request.files.length > 0) {
    const onBranch = git(root, ['merge-base', '--is-ancestor', request.tip, branch]) !== undefined;
    const reviewedSince = onBranch && lines(git(root, ['rev-list', `${request.tip}..${branch}`])).some((sha) => reviewCommits.has(sha));
    if (!reviewedSince) return [...request.files].sort();
  }
  return lastReview ? mergedOverlap(root, primary, branch, lastReview) : [];
}

/** Files this work item changed on its branch that a later merge of the primary branch also changed. */
function mergedOverlap(root, primary, branch, lastReview) {
  const merges = lines(git(root, ['rev-list', '--merges', `${lastReview}..${branch}`]));
  if (merges.length === 0) return [];
  const own = new Set(lines(git(root, ['log', '--no-merges', '--format=', '--name-only', `${primary}..${branch}`])));
  const shared = new Set();
  for (const merge of merges) {
    for (const file of lines(git(root, ['diff', '--name-only', `${merge}^1`, merge]))) if (own.has(file)) shared.add(file);
  }
  return [...shared].sort();
}

function classifyBranch(root, primary, workItemId, record, branch, state, config) {
  const workItem = readJson(root, branch, `${WORK_ITEMS}/${workItemId}/work-item.json`) ?? record;
  const tasks = tasksAt(root, branch, workItemId);
  const implementations = [...(tasks.get('implementation') ?? []), ...(tasks.get('rework') ?? [])];
  const reviews = tasks.get('review') ?? [];
  const order = commitOrder(root, primary, branch);
  const implementationCommits = commitsTouching(root, primary, branch, implementations.map((task) => task.path));
  const reviewCommits = commitsTouching(root, primary, branch, reviews.map((task) => task.path));
  const { rounds, reviewedAfterImplementation, lastReview } = reviewHistory(order, implementationCommits, reviewCommits);

  // The decision of the review record that was committed last.
  let review;
  let reviewPosition = -1;
  for (const task of reviews) {
    const position = Math.max(-1, ...[...commitsTouching(root, primary, branch, [task.path])].map((sha) => order.get(sha) ?? -1));
    if (position >= reviewPosition) {
      reviewPosition = position;
      review = task;
    }
  }
  const decision = normalizeDecision(review?.envelope?.task?.result?.decision);

  if (state.handoff) {
    return { stage: 'rework', round: Math.max(rounds, 1), record: state.handoff.briefPath, reason: `handed to an implementer: ${state.handoff.reason ?? 'no reason recorded'}` };
  }
  if (reviewedAfterImplementation && decision === 'changes_requested') {
    if (rounds >= config.reviewRounds) return { stage: 'needs-user', round: rounds, reason: `review round ${rounds} still requests changes` };
    return { stage: 'rework', round: rounds + 1, record: review.path, reason: `review round ${rounds} requested changes` };
  }
  if (workItem?.status === 'complete') {
    const shared = reReviewFiles(root, primary, branch, lastReview, state.reReview, reviewCommits);
    if (shared.length > 0) {
      return { stage: 'review', round: rounds, reReview: true, sharedFiles: shared, reason: 'the primary branch changed files this work item also changed after its last review' };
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
function classifyPlanning(root, primary, workItemId, state, config) {
  const branch = planningBranch(workItemId);
  const ref = `refs/heads/${branch}`;
  const planning = state.planning ?? {};
  const upgradeModel = config.planner.upgradeModel !== config.planner.model ? config.planner.upgradeModel : undefined;
  const upgraded = (extra) => (upgradeModel && (planning.upgraded === true || extra) ? { model: upgradeModel, upgraded: true } : {});
  const tier = planning.tier ? { tier: planning.tier } : {};

  if (planning.status === 'upgrade-requested') {
    return { stage: 'plan', branch, ...upgraded(true), reason: `planner requested an upgrade: ${planning.reason ?? 'no reason recorded'}` };
  }
  const exists = refExists(root, ref);
  const ahead = exists && git(root, ['rev-list', '--count', `${primary}..${ref}`])?.trim() !== '0';
  if (!ahead) return { stage: 'plan', ...(exists ? { branch } : {}), ...upgraded(false), reason: 'work item is written (request only)' };

  // Strategy-review findings are committed on the planning branch by the strategy reviewer, one file per
  // round. A round is current when it names the newest commit that changed the planning records.
  const base = `${WORK_ITEMS}/${workItemId}`;
  const reviewDirectory = `${base}/${STRATEGY_REVIEWS}`;
  const rounds = listNames(root, ref, reviewDirectory)
    .map((name) => /^round-([0-9]+)\.json$/u.exec(name)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((left, right) => left - right);
  const round = rounds.at(-1) ?? 0;
  if (planning.status === 'revise-requested') {
    if (round >= config.strategyRounds) return { stage: 'needs-user', branch, round, reason: `planning was sent back after round ${round}: ${planning.reason ?? 'no reason recorded'}` };
    return { stage: 'plan-revise', branch, round: round + 1, ...upgraded(false), ...tier, reason: `planning was sent back: ${planning.reason ?? 'no reason recorded'}` };
  }
  const contentTip = git(root, ['log', '-1', '--format=%H', `${primary}..${ref}`, '--', base, `:(exclude)${reviewDirectory}`])?.trim();
  if (!contentTip) return { stage: 'plan', branch, ...upgraded(false), reason: 'planning branch exists without committed planning records; resume it' };
  const findingsPath = `${reviewDirectory}/round-${round}.json`;
  const findings = round > 0 ? readJson(root, ref, findingsPath) : undefined;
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

function ownedPaths(root, ref, workItemId, types = ['implementation']) {
  const found = new Set();
  const tasks = tasksAt(root, ref, workItemId);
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
  const ref = `refs/heads/${planningBranch(workItemId)}`;
  const base = git(root, ['merge-base', primary, ref])?.trim();
  if (!base) return { base: null, overlaps: [], error: 'no merge base between the primary branch and the planning branch' };
  const own = ownedPaths(root, ref, workItemId);
  const overlaps = [];
  for (const other of listNames(root, primary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name) && name !== workItemId).sort()) {
    const path = `${WORK_ITEMS}/${other}/work-item.json`;
    const record = readJson(root, primary, path);
    if (!record || record.status === 'complete') continue;
    if (git(root, ['cat-file', '-e', `${base}:${path}`]) !== undefined) continue;
    const paths = own.filter((mine) => ownedPaths(root, primary, other).some((theirs) => pathsOverlap(mine, theirs)));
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
 * scope-request reviewer weighs them.
 */
export function scopeRequestCheck(root, primary, workItemId, taskUid, paths) {
  const problems = [];
  const base = `${WORK_ITEMS}/${workItemId}`;
  const record = readJson(root, primary, `${base}/work-item.json`);
  if (!record) return { problems: [`${workItemId} has no valid work-item.json on ${primary}`], overlaps: [] };
  if (record.status !== 'planned' && record.status !== 'active') problems.push(`${workItemId} is ${record.status}; only planned or active work items can widen their scope`);
  const branch = record.context?.branch?.name;
  const ref = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
  if (!ref || !refExists(root, ref)) {
    return { problems: [...problems, `the context branch ${branch ?? '(none declared)'} of ${workItemId} does not exist`], overlaps: [] };
  }
  const own = readJson(root, ref, `${base}/work-item.json`) ?? record;
  const tasks = tasksAt(root, ref, workItemId);
  const task = SCOPE_TASK_TYPES.flatMap((type) => tasks.get(type) ?? []).find((entry) => entry.envelope?.taskUid === taskUid);
  if (!task) problems.push(`${taskUid} is not an implementation or rework task of ${workItemId} on ${branch}`);
  const owned = new Set();
  if (task) collectOwnedPaths(task.envelope, owned);
  const forbidden = (Array.isArray(own.nonGoals) ? own.nonGoals : [])
    .flatMap((goal) => (Array.isArray(goal?.forbiddenFileWrites) ? goal.forbiddenFileWrites.map((path) => ({ goal: goal.name, path: normalizePath(String(path)) })) : []));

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
    for (const entry of forbidden) {
      if (pathsOverlap(path, entry.path)) problems.push(`${path} overlaps ${entry.path}, a forbiddenFileWrites path of non-goal "${entry.goal}"; forbidden paths can never be requested`);
    }
  }

  // Another open work item owning the same path, on the primary branch or on its own context branch.
  const overlaps = [];
  for (const other of listNames(root, primary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name) && name !== workItemId).sort()) {
    const otherRecord = readJson(root, primary, `${WORK_ITEMS}/${other}/work-item.json`);
    if (otherRecord?.status !== 'planned' && otherRecord?.status !== 'active') continue;
    const theirs = new Set(ownedPaths(root, primary, other, SCOPE_TASK_TYPES));
    const otherBranch = otherRecord.context?.branch?.name;
    if (typeof otherBranch === 'string' && refExists(root, `refs/heads/${otherBranch}`)) {
      for (const path of ownedPaths(root, `refs/heads/${otherBranch}`, other, SCOPE_TASK_TYPES)) theirs.add(path);
    }
    const shared = requested.filter((mine) => [...theirs].some((path) => pathsOverlap(mine, path)));
    if (shared.length > 0) overlaps.push({ workItemId: other, status: otherRecord.status, paths: shared });
  }
  return { branch, taskPath: task?.path, paths: requested, problems, overlaps };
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
  if ((item.stage === 'plan-revise' || item.stage === 'rework') && !item.record) prompt.push(`Reason: ${item.reason}`);
  return prompt.join('\n');
}

/**
 * Landing a branch that changes a file a re-review is covering would outdate that re-review before it is
 * committed. So while an item is `review` with a re-review (claimed by a reviewer or not), every
 * `integrate` item whose branch changes a file that the waiting item's branch also changes is listed
 * `blocked` instead, naming the item it waits for. A waiting item that is merged, sent to rework, flagged
 * for the user or re-reviewed is no longer `review` with a re-review, so it holds nothing on the next
 * classification. `plan-integrate` is never held: planning branches change only their own work-item
 * directory.
 */
function holdIntegrationsDuringReReview(root, fallbackPrimary, items) {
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
    item.stage = 'blocked';
    item.reason = `waits for the re-review of ${waitsFor.join(', ')}: landing it now would outdate that re-review, because both branches change the same files`;
  }
}

/** Classify every work item of `root` and decide what to start. */
export function classifyRepository(root, options = {}) {
  const config = options.config ?? loadConfig(root);
  const fallbackPrimary = options.primary ?? (refExists(root, 'refs/heads/master') ? 'master' : 'main');
  const entry = entryOwner(root);
  const claims = listClaims(root).map((claim) => ({ ...claim, stale: isStale(claim, entry) }));
  const claimOf = new Map(claims.map((claim) => [claim.workItemId, claim]));
  const attention = [];
  const items = [];
  const completed = [];
  const priorityRanks = new Map();

  for (const workItemId of listNames(root, fallbackPrimary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name)).sort()) {
    const base = `${WORK_ITEMS}/${workItemId}`;
    const record = readJson(root, fallbackPrimary, `${base}/work-item.json`);
    const state = readItemState(root, workItemId);
    const claim = claimOf.get(workItemId);
    // Priority from the primary branch: the work-item.json `priority`, or a request-only item's front matter.
    priorityRanks.set(workItemId, priorityRank(record?.priority));
    let push = (item) => {
      const result = { workItemId, ...item };
      if (state.needsUser) {
        Object.assign(result, { stage: 'needs-user', reason: `flagged by ${state.needsUser.by ?? 'an agent'}: ${state.needsUser.reason ?? 'no reason recorded'}` });
      } else if (claim?.stale) {
        Object.assign(result, { stage: 'needs-user', reason: `stale claim: ${claim.agent} (${claim.stage}) was started ${claim.at} by an entry session that is gone` });
      } else if (claim) {
        result.claimedBy = claim.agent;
      }
      items.push(result);
    };

    if (record === undefined) {
      if (listNames(root, fallbackPrimary, base).includes('work-item-request.md')) {
        priorityRanks.set(workItemId, priorityRank(requestPriority(show(root, fallbackPrimary, `${base}/work-item-request.md`))));
        push(classifyPlanning(root, fallbackPrimary, workItemId, state, config));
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
    if (record.status !== 'planned' && record.status !== 'active') {
      push({ title, stage: 'other', reason: `status ${record.status} is outside the dispatch lifecycle` });
      continue;
    }
    const dependsOn = Array.isArray(record.dependsOn) ? record.dependsOn : [];
    const incomplete = dependsOn.filter((dependency) => readJson(root, primary, `${WORK_ITEMS}/${dependency}/work-item.json`)?.status !== 'complete');
    const branch = record.context?.branch?.name;
    const branchRef = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
    // An open scope request waits on its reviewer whatever else the branch shows: the implementer stopped for it.
    if (state.scopeRequest?.status === 'requested') {
      if (branchRef && refExists(root, branchRef)) {
        const request = state.scopeRequest;
        push({ title, branch, stage: 'scope-request-review', scopeRequest: request, reason: `${request.by ?? 'an agent'} asks to add ${request.paths?.length ?? 0} path(s) to ${request.task}: ${request.reason ?? 'no reason recorded'}` });
      } else {
        push({ title, stage: 'needs-user', reason: `a scope request is open but the context branch ${branch ?? '(none declared)'} does not exist` });
      }
      continue;
    }
    if (branchRef && refExists(root, branchRef) && git(root, ['rev-list', '--count', `${primary}..${branchRef}`])?.trim() !== '0') {
      const classified = classifyBranch(root, primary, workItemId, record, branchRef, state, config);
      if (classified.stage === 'rework' && incomplete.length > 0) {
        push({ title, branch, stage: 'blocked', reason: `rework waits on dependencies: ${incomplete.join(', ')}`, dependsOn: incomplete });
      } else if (classified.stage === 'in-progress' && !claim) {
        push({ title, branch, stage: 'resume', reason: `${classified.reason}, and no agent holds the work item` });
      } else {
        push({ title, branch, ...classified });
      }
      continue;
    }
    if (record.status !== 'planned') {
      push({ title, stage: 'in-progress', reason: `status is ${record.status} with no branch commits` });
      continue;
    }
    if (incomplete.length > 0) {
      push({ title, stage: 'blocked', reason: `dependencies not complete: ${incomplete.join(', ')}`, dependsOn: incomplete });
      continue;
    }
    push({ title, stage: 'implement', reason: dependsOn.length === 0 ? 'planned; no dependencies' : 'planned; dependencies complete' });
  }

  holdIntegrationsDuringReReview(root, fallbackPrimary, items);

  // Locks. A lock whose entry session is gone, or that outlived its purpose, needs the user.
  const locks = { integrator: lockOwner(root, 'integrator'), mainCheckout: lockOwner(root, 'main-checkout'), steward: lockOwner(root, 'steward') };
  const integratorRunning = claims.some((claim) => !claim.stale && ROLE_OF_STAGE[claim.stage] === 'integrator');
  const staleLock = (name, owner, reason) => attention.push({ kind: 'stale-lock', stage: 'needs-user', lock: name, owner, reason });
  if (locks.integrator && (isStale(locks.integrator, entry) || (entry !== null && !integratorRunning))) {
    staleLock('integrator', locks.integrator, 'the integrator lock is held but no integrator is running in this session');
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
  const covered = readStewardState()?.covered?.[root];
  const uncovered = Array.isArray(covered) ? completed.filter((id) => !covered.includes(id)) : [];
  const steward = { every: config.stewardEvery, baseline: Array.isArray(covered), completed: completed.length, completedSinceReview: uncovered, due: uncovered.length >= config.stewardEvery };
  if (!steward.baseline) attention.push({ kind: 'steward-baseline-missing', stage: 'info', reason: 'no steward baseline for this repository; scripts/launch.mjs creates one' });

  // Start list: caps, claims and locks applied.
  const running = {};
  for (const claim of claims) {
    const role = ROLE_OF_STAGE[claim.stage];
    if (role) running[role] = (running[role] ?? 0) + 1;
  }
  const start = [];
  const candidates = items
    .filter((item) => START_ORDER.includes(item.stage) && !claimOf.has(item.workItemId))
    .sort((left, right) => priorityRanks.get(left.workItemId) - priorityRanks.get(right.workItemId)
      || START_ORDER.indexOf(left.stage) - START_ORDER.indexOf(right.stage)
      || left.workItemId.localeCompare(right.workItemId, 'en', { numeric: true }));
  for (const item of candidates) {
    const role = ROLE_OF_STAGE[item.stage];
    if ((running[role] ?? 0) >= config.caps[role]) continue;
    if (role === 'integrator' && locks.integrator) continue;
    running[role] = (running[role] ?? 0) + 1;
    start.push({
      workItemId: item.workItemId, stage: item.stage, agent: AGENT_OF_ROLE[role], ...(item.round !== undefined ? { round: item.round } : {}),
      ...(item.model ? { model: item.model } : {}), prompt: buildPrompt(root, item.primaryBranch ?? fallbackPrimary, item),
    });
  }
  if (steward.due && !locks.steward && !claimOf.has('steward')) {
    start.push({
      workItemId: 'steward', stage: 'steward', agent: AGENT_OF_ROLE.steward,
      prompt: [`Repository: ${root}`, `Primary branch: ${fallbackPrimary}`, 'Stage: steward', `Completed since the last review: ${uncovered.join(', ')}`].join('\n'),
    });
  }

  const counts = {};
  for (const item of items) counts[item.stage] = (counts[item.stage] ?? 0) + 1;
  return {
    schema: DISPATCH_PREVIEW_SCHEMA,
    repository: root,
    primaryBranch: fallbackPrimary,
    entry,
    caps: config.caps,
    locks,
    claims,
    steward,
    counts,
    attention,
    items,
    start,
    completed,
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
