/**
 * Tests of WI-0304: a commit counts as a review commit of a context branch only when it is a review. A commit that
 * changes a review task record only in its `task.intent` (the correction a reviewer's finding asks for through a scope
 * request) is an implementation commit, not a review round. Both classifications are asserted side by side on one
 * temporary repository: the one of `sdlc work-item dispatch` (src/core/work-item-dispatch.ts) and the one the
 * orchestrator runs (src/core/work-item-dispatch-agents.ts, which the dispatch preview adapts), together with the
 * merge-as-is facts (`reviewLimitState`). Every test builds a temporary Git repository with the helpers of
 * tests/support/claude-entry-dispatch.ts (FIX-TEMPORARY-REPOSITORY); none reads this repository's own `.docs` data, and
 * HOME points at an empty temporary directory, so no user configuration is read.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { classifyRepositoryAgents, reviewLimitState } from '../../src/core/work-item-dispatch-agents.js';
import { classifyWorkItems } from '../../src/core/work-item-dispatch.js';
import {
  cleanupTemporaryDirectories, fixture, git, ITEMS, pinRoundLimits, task, trackTemporaryDirectory, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;

const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0304-home-')));
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  await cleanupTemporaryDirectories();
});

const implementationPath = (id: string): string => `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`;
const reviewPath = (id: string, order = '30000000'): string => `${ITEMS}/${id}/steps/${id}-${order}-review.yaml`;

/** A review task record that carries a `task.intent`, which `task()` of the shared helpers does not write. */
function reviewRecord(status: string, result: unknown, intent: string): string {
  return `taskType: review\ntask:\n  status: ${status}\n  intent:\n    criteria: ${JSON.stringify([intent])}\n  result: ${JSON.stringify(result)}\n`;
}

/** Commits exactly `files` on `branch` and returns to master; the fixture's uncommitted draft on master is never staged. */
async function commitOn(root: string, branch: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  await git(root, ['switch', '--quiet', branch]);
  try {
    for (const [path, content] of Object.entries(files)) await write(root, path, content);
    await git(root, ['add', '--', ...Object.keys(files)]);
    await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
    return await git(root, ['rev-parse', 'HEAD']);
  } finally {
    await git(root, ['switch', '--quiet', 'master']);
  }
}

interface Both {
  readonly dispatch: { readonly stage: string; readonly round?: number } | undefined;
  readonly agents: { readonly stage: string; readonly round?: number } | undefined;
}

/** The stage and round of `workItemId` in `sdlc work-item dispatch` and in the orchestrator's classification. */
async function both(root: string, workItemId: string): Promise<Both> {
  const pick = (entry: { readonly stage: string; readonly round?: number } | undefined) => entry === undefined ? undefined : { stage: entry.stage, ...(entry.round === undefined ? {} : { round: entry.round }) };
  const dispatch = (await classifyWorkItems(root)).items.find((entry) => entry.workItemId === workItemId);
  const agents = (classifyRepositoryAgents(root).items as ReadonlyArray<{ workItemId: string; stage: string; round?: number }>).find((entry) => entry.workItemId === workItemId);
  return { dispatch: pick(dispatch), agents: pick(agents) };
}

describe('review-commit detection of the dispatch classifications (WI-0304)', () => {
  // SDLC-TEST-CASE: WI-0304-10000000_TC-INTENT-EDIT-NOT-REVIEW
  it('WI-0304-10000000_TC-INTENT-EDIT-NOT-REVIEW: an implementation commit that also changes only a review record intent is not a review round', async () => {
    const root = await fixture();
    // WI-0006: an implementation commit and a review commit requesting changes; a second review commit of the same round gives the record a task.intent.
    await commitOn(root, 'WI-0006-branch', { [reviewPath('WI-0006')]: reviewRecord('reviewed', { decision: 'changes_requested', summary: 'with findings' }, 'the criterion as the reviewer wrote it') }, 'WI-0006 review with intent');
    expect(await both(root, 'WI-0006')).toEqual({ dispatch: { stage: 'rework', round: 2 }, agents: { stage: 'rework', round: 2 } });

    await commitOn(root, 'WI-0006-branch', { [implementationPath('WI-0006')]: task('implementation', 'implemented', null, 'rework') }, 'WI-0006 implementation only');
    expect(await both(root, 'WI-0006')).toEqual({ dispatch: { stage: 'review', round: 2 }, agents: { stage: 'review', round: 2 } });

    // The correction a finding asks for: the implementation record changes and the review record changes only in its intent.
    await commitOn(root, 'WI-0006-branch', {
      [implementationPath('WI-0006')]: task('implementation', 'implemented', null, 'rework with the corrected criteria'),
      [reviewPath('WI-0006')]: reviewRecord('reviewed', { decision: 'changes_requested', summary: 'with findings' }, 'the criterion as the implementer corrected it'),
    }, 'WI-0006 implementation with a corrected review intent');
    expect(await both(root, 'WI-0006')).toEqual({ dispatch: { stage: 'review', round: 2 }, agents: { stage: 'review', round: 2 } });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0304-10000000_TC-REVIEW-WITH-IMPLEMENTATION-RECORD
  it('WI-0304-10000000_TC-REVIEW-WITH-IMPLEMENTATION-RECORD: a commit that changes the implementation record and the review record result is still counted as a review', async () => {
    const root = await fixture();
    expect(await both(root, 'WI-0005')).toEqual({ dispatch: { stage: 'review', round: 1 }, agents: { stage: 'review', round: 1 } });

    await commitOn(root, 'WI-0005-branch', {
      [implementationPath('WI-0005')]: task('implementation', 'implemented', null, 'finished with the review'),
      [reviewPath('WI-0005')]: reviewRecord('reviewed', { decision: 'changes_requested' }, 'the criterion'),
    }, 'WI-0005 implementation and review');
    expect(await both(root, 'WI-0005')).toEqual({ dispatch: { stage: 'rework', round: 2 }, agents: { stage: 'rework', round: 2 } });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0304-10000000_TC-LAST-REVIEW-DECISION
  it('WI-0304-10000000_TC-LAST-REVIEW-DECISION: the decision read is that of the last commit counted as a review, not of the last commit touching a review record', async () => {
    const root = await fixture();
    const first = reviewPath('WI-0005');
    const second = reviewPath('WI-0005', '40000000');
    await commitOn(root, 'WI-0005-branch', { [first]: reviewRecord('reviewed', { decision: 'changes_requested' }, 'the first criterion') }, 'WI-0005 first review');
    await commitOn(root, 'WI-0005-branch', { [second]: reviewRecord('reviewed', { decision: 'accepted' }, 'the second criterion') }, 'WI-0005 second review');
    const before = await both(root, 'WI-0005');
    expect(before.dispatch?.stage).not.toBe('rework');
    expect(before.agents?.stage).not.toBe('rework');

    // Only the intent of the first record changes; the first record is now the one touched last.
    await commitOn(root, 'WI-0005-branch', { [first]: reviewRecord('reviewed', { decision: 'changes_requested' }, 'the first criterion, corrected') }, 'WI-0005 corrected intent of the first review');
    expect(await both(root, 'WI-0005')).toEqual(before);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0304-10000000_TC-MERGE-AS-IS-FACTS
  it('WI-0304-10000000_TC-MERGE-AS-IS-FACTS: the merge-as-is facts name the last review commit and no longer see an intent edit as a review', async () => {
    const root = await fixture();
    await pinRoundLimits(root, { reviewRounds: 1 });
    const review = await commitOn(root, 'WI-0006-branch', { [reviewPath('WI-0006')]: reviewRecord('reviewed', { decision: 'changes_requested', summary: 'with findings' }, 'the criterion') }, 'WI-0006 review');
    await commitOn(root, 'WI-0006-branch', { [reviewPath('WI-0006')]: reviewRecord('reviewed', { decision: 'changes_requested', summary: 'with findings' }, 'the criterion, corrected') }, 'WI-0006 corrected review intent');

    const first = reviewLimitState(root, 'WI-0006');
    expect(first).toMatchObject({ round: 1, limit: 1, decision: 'changes_requested', reviewCommit: review });
    expect(first.problem).toBeUndefined();

    await commitOn(root, 'WI-0006-branch', { [implementationPath('WI-0006')]: task('implementation', 'implemented', null, 'rework') }, 'WI-0006 implementation only');
    await commitOn(root, 'WI-0006-branch', {
      [implementationPath('WI-0006')]: task('implementation', 'implemented', null, 'rework again'),
      [reviewPath('WI-0006')]: reviewRecord('reviewed', { decision: 'changes_requested', summary: 'with findings' }, 'the criterion, corrected twice'),
    }, 'WI-0006 implementation with a corrected review intent');
    const second = reviewLimitState(root, 'WI-0006');
    expect(second).toMatchObject({ round: 1 });
    expect(second.problem).toContain('does not request changes after its last implementation commit');
  }, TIMEOUT);
});
