import { spawn } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  addItems, addPlans, children, classify, commit, createFixture, ended, git, masterTip, orchestratorFile, planTip, stageOf, TEST_TIMEOUT_MS, useMergeTrainFixtures,
  type Classification,
} from '../support/orchestrator-merge-train.js';

// WI-0293: while the merge train runs, the start list gives the integrator only the plans the train left. The classification
// of the dispatch script runs on temporary repositories built with the merge train fixtures; the train itself does not run.

useMergeTrainFixtures();

describe('the start list while the merge train runs, for plans (WI-0293)', () => {
  // SDLC-TEST-CASE: WI-0293-10000000_TC-DISPATCH-LEFT-PLANS
  it('WI-0293-10000000_TC-DISPATCH-LEFT-PLANS while the train runs, the integrator agent is offered only the plans the train left at the current tips, after any integrate item that can start, and as before without a live train', async () => {
    const fx = await createFixture();
    const [high, low] = await addPlans(fx, [{ id: 'WI-0301', priority: 'high' }, { id: 'WI-0302', priority: 'low' }]);
    const integrators = (report: Classification): string[] => report.start.filter((entry) => entry.agent === 'sdlc-integrator').map((entry) => `${entry.workItemId}:${entry.stage}`);
    const plansKeepStage = (report: Classification): void => {
      for (const plan of [high, low]) expect(stageOf(report, plan.id), `${plan.id} keeps stage plan-integrate`).toBe('plan-integrate');
    };

    // Without a record, the plan of the higher priority starts.
    const without = await classify(fx);
    plansKeepStage(without);
    expect(integrators(without), 'without a train the higher priority plan starts').toEqual(['WI-0301:plan-integrate']);

    // A running process, to be named as the train.
    const train = spawn('sleep', ['600'], { stdio: 'ignore' });
    children.push(train);
    const record = async (left: ReadonlyArray<{ workItemId: string; tip: string }>, primaryTip?: string): Promise<void> => {
      await writeFile(orchestratorFile(fx, 'merge-train.json'), `${JSON.stringify({
        pid: train.pid, primaryBranch: 'master', primaryTip: primaryTip ?? await masterTip(fx), left: left.map((entry) => ({ ...entry, reason: 'left for the integrator agent' })), at: new Date().toISOString(),
      })}\n`);
    };
    const lowTip = await planTip(fx, 'WI-0302');
    const primaryAtRecord = await masterTip(fx);

    // State 1: the record leaves P at its tip and does not list Q.
    await record([{ workItemId: 'WI-0302', tip: lowTip }]);
    const state1 = await classify(fx);
    plansKeepStage(state1);
    expect(integrators(state1), 'state 1: only the plan the train left starts, though the other outranks it').toEqual(['WI-0302:plan-integrate']);

    // State 2: P's planning branch moves by a commit that changes no planning record.
    await git(fx, ['commit', '--quiet', '--allow-empty', '-m', 'an empty commit'], low.worktree);
    const state2 = await classify(fx);
    plansKeepStage(state2);
    expect(stageOf(state2, 'WI-0302'), 'state 2: P is still plan-integrate').toBe('plan-integrate');
    expect(integrators(state2), 'state 2: P is at a tip the record does not name, and Q is not listed').toEqual([]);
    await git(fx, ['reset', '--hard', '--quiet', lowTip], low.worktree);

    // State 3: the primary branch moves.
    await commit(fx, fx.main, { 'moved.txt': 'the primary branch moves\n' }, 'master moves');
    const state3 = await classify(fx);
    plansKeepStage(state3);
    expect(integrators(state3), 'state 3: the record names another primary tip, so no plan starts').toEqual([]);
    await git(fx, ['reset', '--hard', '--quiet', primaryAtRecord]);

    // State 4: a ready integrate item K, which ranks below P (priority nit against low), and a record that names the new primary tip and leaves P and K.
    await addItems(fx, [{ id: 'WI-0201', priority: 'nit', commits: [{ 'k.txt': 'k\n' }] }]);
    const kTip = await git(fx, ['rev-parse', 'refs/heads/WI-0201-branch']);
    await record([{ workItemId: 'WI-0302', tip: lowTip }, { workItemId: 'WI-0201', tip: kTip }]);
    const state4 = await classify(fx);
    plansKeepStage(state4);
    expect(stageOf(state4, 'WI-0201'), 'state 4: K is integrate').toBe('integrate');
    expect(integrators(state4), 'state 4: only K starts, the plan waits for it').toEqual(['WI-0201:integrate']);

    // State 5: the train's process has ended; then the record goes.
    train.kill('SIGKILL');
    await ended(train);
    const state5 = await classify(fx);
    await rm(orchestratorFile(fx, 'merge-train.json'), { force: true });
    const state6 = await classify(fx);
    expect(integrators(state5), 'state 5: without a live train K starts, as without a record').toEqual(['WI-0201:integrate']);
    expect(state5.start, 'state 5: the start list is that without a record').toEqual(state6.start);
    expect(state5.items, 'state 5: the items are those without a record').toEqual(state6.items);
  }, TEST_TIMEOUT_MS);
});
