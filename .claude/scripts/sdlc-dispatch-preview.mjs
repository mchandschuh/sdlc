#!/usr/bin/env node
// Interim, read-only dispatch classifier for sdlc-claude-entry.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-dispatch-preview.mjs [--repository <path>] [--primary <branch>]
//
// Classifies every work item of one repository into the stage that needs an agent next. It reads only
// committed Git objects (the primary branch and each work item's context branch), never the working tree,
// so another agent's uncommitted drafts never change the result. It is replaced by
// `sdlc work-item dispatch --json` once that command is registered.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';

export const DISPATCH_PREVIEW_SCHEMA = 'sdlc-claude-entry/dispatch-preview/v1';
export const MAX_REVIEW_ROUNDS = 3;
const WORK_ITEMS = '.docs/work-items';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

function refExists(root, ref) {
  return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== undefined;
}

function show(root, ref, path) {
  return git(root, ['show', `${ref}:${path}`]);
}

function listNames(root, ref, directory) {
  const output = git(root, ['ls-tree', '--name-only', `${ref}:${directory}`]);
  return output === undefined ? [] : output.split('\n').filter(Boolean);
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

/** Task envelopes of one work item at `ref`, keyed by taskType (the first task of each type wins). */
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
    if (typeof type === 'string' && !tasks.has(type)) tasks.set(type, { path: `${directory}/${name}`, envelope });
  }
  return tasks;
}

/** Commits on `branch` (excluding those reachable from `primary`) that changed `path`, newest first. */
function commitsTouching(root, primary, branch, path) {
  const output = git(root, ['log', '--format=%H', `${primary}..${branch}`, '--', path]);
  return output === undefined ? [] : output.split('\n').filter(Boolean);
}

function commitOrder(root, primary, branch) {
  const output = git(root, ['rev-list', '--reverse', `${primary}..${branch}`]);
  const order = new Map();
  (output ?? '').split('\n').filter(Boolean).forEach((sha, index) => order.set(sha, index));
  return order;
}

function lockHolder(root, name) {
  const commonDirectory = git(root, ['rev-parse', '--git-common-dir'])?.trim();
  if (!commonDirectory) return null;
  const lock = resolve(root, commonDirectory, name);
  if (!existsSync(lock)) return null;
  try {
    return JSON.parse(readFileSync(resolve(lock, 'owner.json'), 'utf8'));
  } catch {
    return {};
  }
}

function classifyBranch(root, primary, workItemId, record, branch) {
  const workItem = readJson(root, branch, `${WORK_ITEMS}/${workItemId}/work-item.json`) ?? record;
  if (workItem?.status === 'complete') return { stage: 'integrate', reason: 'work item is complete on its context branch' };
  const tasks = tasksAt(root, branch, workItemId);
  const implementation = tasks.get('implementation');
  const review = tasks.get('review');
  const implementationStatus = implementation?.envelope?.task?.status;
  const decision = review?.envelope?.task?.result?.decision;
  const reviewCommits = review ? commitsTouching(root, primary, branch, review.path) : [];
  const implementationCommits = implementation ? commitsTouching(root, primary, branch, implementation.path) : [];
  const order = commitOrder(root, primary, branch);
  const latest = (commits) => (commits.length === 0 ? -1 : Math.max(...commits.map((sha) => order.get(sha) ?? -1)));
  const reviewedAfterImplementation = reviewCommits.length > 0 && latest(reviewCommits) > latest(implementationCommits);
  const rounds = reviewCommits.length;

  if (reviewedAfterImplementation && decision === 'changes_requested') {
    if (rounds >= MAX_REVIEW_ROUNDS) return { stage: 'needs-user', round: rounds, reason: `review round ${rounds} still requests changes` };
    return { stage: 'rework', round: rounds + 1, reason: `review round ${rounds} requested changes`, findings: review.path };
  }
  if (implementationStatus === 'implemented' && !reviewedAfterImplementation) {
    return { stage: 'review', round: rounds + 1, reason: 'implementation task is implemented and not yet reviewed' };
  }
  return { stage: 'in-progress', reason: `implementation task is ${implementationStatus ?? 'missing'}` };
}

/** Classify every work item of `root`. Pure with respect to committed Git state. */
export function classifyRepository(root, options = {}) {
  const fallbackPrimary = options.primary ?? (refExists(root, 'refs/heads/master') ? 'master' : 'main');
  const items = [];
  for (const workItemId of listNames(root, fallbackPrimary, WORK_ITEMS).filter((name) => WORK_ITEM_ID.test(name)).sort()) {
    const base = `${WORK_ITEMS}/${workItemId}`;
    const files = listNames(root, fallbackPrimary, base);
    const record = readJson(root, fallbackPrimary, `${base}/work-item.json`);
    if (record === undefined) {
      if (files.includes('work-item-request.md')) items.push({ workItemId, stage: 'plan', reason: 'work item is written (request only)' });
      continue;
    }
    if (record === null) {
      items.push({ workItemId, stage: 'needs-user', reason: 'work-item.json is not valid JSON on the primary branch' });
      continue;
    }
    const title = typeof record.title === 'string' ? record.title : undefined;
    const primary = options.primary ?? record.context?.mergeTarget?.branch ?? fallbackPrimary;
    if (record.status === 'complete') continue;
    if (record.status !== 'planned' && record.status !== 'active') {
      items.push({ workItemId, title, stage: 'other', reason: `status ${record.status} is outside the dispatch lifecycle` });
      continue;
    }
    const dependsOn = Array.isArray(record.dependsOn) ? record.dependsOn : [];
    const incomplete = dependsOn.filter((dependency) => readJson(root, primary, `${WORK_ITEMS}/${dependency}/work-item.json`)?.status !== 'complete');
    const branch = record.context?.branch?.name;
    const branchRef = typeof branch === 'string' ? `refs/heads/${branch}` : undefined;
    if (branchRef && refExists(root, branchRef) && git(root, ['rev-list', '--count', `${primary}..${branchRef}`])?.trim() !== '0') {
      const classified = classifyBranch(root, primary, workItemId, record, branchRef);
      if (classified.stage === 'rework' && incomplete.length > 0) {
        items.push({ workItemId, title, branch, stage: 'blocked', reason: `rework waits on dependencies: ${incomplete.join(', ')}`, dependsOn: incomplete });
      } else {
        items.push({ workItemId, title, branch, ...classified });
      }
      continue;
    }
    if (record.status !== 'planned') {
      items.push({ workItemId, title, stage: 'in-progress', reason: `status is ${record.status} with no branch commits` });
      continue;
    }
    if (incomplete.length > 0) {
      items.push({ workItemId, title, stage: 'blocked', reason: `dependencies not complete: ${incomplete.join(', ')}`, dependsOn: incomplete });
      continue;
    }
    items.push({ workItemId, title, stage: 'implement', reason: dependsOn.length === 0 ? 'planned; no dependencies' : 'planned; dependencies complete' });
  }
  return {
    schema: DISPATCH_PREVIEW_SCHEMA,
    repository: root,
    primaryBranch: fallbackPrimary,
    locks: { planner: lockHolder(root, 'sdlc-planner.lock'), integrator: lockHolder(root, 'sdlc-integrator.lock') },
    items,
  };
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  const start = option(argv, 'repository') ?? process.cwd();
  const root = git(start, ['rev-parse', '--show-toplevel'])?.trim();
  if (!root) {
    console.error(`Not inside a Git repository: ${start}`);
    process.exit(1);
  }
  console.log(JSON.stringify(classifyRepository(root, { primary: option(argv, 'primary') }), null, 2));
}
