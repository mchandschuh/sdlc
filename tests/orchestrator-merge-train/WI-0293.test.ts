import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addItems, addPlans, commit, createFixture, gateLines, git, gitStatus, itemRecords, itemState, lockFree, masterRecord, masterTip, message, outputLines, pass, planTip,
  probeCommand, subject, TEST_TIMEOUT_MS, trainRecord, TRAILER, useMergeTrainFixtures, type Fixture, type ItemSpec,
} from '../support/orchestrator-merge-train.js';

// WI-0293: the merge train also lands accepted plans. Fixtures are those of tests/support/orchestrator-merge-train.ts.

useMergeTrainFixtures();

const DEPENDENTS = '.docs/work-item-dependents.json';

/** A work item on master that the plans can depend on: it has a work-item.json there. */
async function addDependency(fx: Fixture, id = 'WI-0900'): Promise<void> {
  await commit(fx, fx.main, { [`.docs/work-items/${id}/work-item.json`]: `${JSON.stringify({ workItemId: id, status: 'planned', title: 'a dependency' }, null, 2)}\n` }, `${id} is a work item`);
}

/** The commits of master since `before` that are merges, oldest first, on its first-parent history. */
async function mergeCommits(fx: Fixture, before: string): Promise<string[]> {
  return (await git(fx, ['rev-list', '--first-parent', '--merges', '--reverse', `${before}..refs/heads/master`])).split('\n').filter(Boolean);
}

async function parentsOf(fx: Fixture, commitId: string): Promise<string[]> {
  return (await git(fx, ['rev-list', '--parents', '-n', '1', commitId])).split(' ').slice(1);
}

describe('the merge train lands accepted plans (WI-0293)', () => {
  // SDLC-TEST-CASE: WI-0293-10000000_TC-ONE-PASS-PLANS-FIRST
  it('WI-0293-10000000_TC-ONE-PASS-PLANS-FIRST one pass under one integrator lock lands two plans before it rebases and gates an urgent integrate item', async () => {
    const fx = await createFixture({ gates: ['placeholder'] });
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [probeCommand(fx, 'gate')], commitTrailer: TRAILER }, null, 2)}\n`);
    await addDependency(fx);
    // The integrate item is cut before both plans exist, and outranks them.
    await addItems(fx, [{ id: 'WI-0201', priority: 'urgent', commits: [{ 'k.txt': 'k\n' }] }]);
    await addPlans(fx, [{ id: 'WI-0301', priority: 'low', dependsOn: ['WI-0900'] }, { id: 'WI-0302', priority: 'low' }]);
    const before = await masterTip(fx);
    const owners = join(fx.base, 'owners.log');
    const seam = `sh '${fx.probe}' "merge-$SDLC_MERGE_TRAIN_ITEM" '${join(fx.base, 'seam.log')}' && tr -d '\\n' < '${join(fx.main, '.git', 'sdlc-integrator.lock', 'owner.json')}' >> '${owners}' && echo >> '${owners}'`;

    const result = await pass(fx, { SDLC_MERGE_TRAIN_TEST_BEFORE_MERGE: seam });
    expect(result.status, result.stderr).toBe(0);
    const landed = await mergeCommits(fx, before);
    expect(landed.map((id) => id.length), 'three merge commits').toEqual([40, 40, 40]);
    expect(await Promise.all(landed.map((id) => subject(fx, id))), 'both plans come before the urgent integrate item').toEqual([
      "Merge branch 'WI-0301-planning'", "Merge branch 'WI-0302-planning'", "Merge branch 'WI-0201-branch'",
    ]);
    expect(outputLines(result), 'one merged line per merge, in that order').toEqual(['WI-0301', 'WI-0302', 'WI-0201'].map((id, index) => `merged ${id} at ${landed[index]}`));

    const seamLines = (await readFile(join(fx.base, 'seam.log'), 'utf8')).split('\n').filter(Boolean);
    expect(seamLines, 'the seam ran before each of the three merges').toHaveLength(3);
    for (const line of seamLines) expect(line, 'both locks are held by the train at the merge').toMatch(/ integrator=sdlc-merge-train main=sdlc-merge-train /u);
    const ownerRecords = (await readFile(owners, 'utf8')).split('\n').filter(Boolean);
    expect(ownerRecords, 'the integrator lock owner record was read three times').toHaveLength(3);
    expect(new Set(ownerRecords).size, 'the integrator lock was taken once: its owner record never changed').toBe(1);
    expect(await lockFree(fx), 'both locks are free after the pass').toBe(true);

    const itemMerge = landed[2];
    const gatedTip = (await parentsOf(fx, itemMerge))[1];
    for (const planMerge of landed.slice(0, 2)) expect(await gitStatus(fx, ['merge-base', '--is-ancestor', planMerge, gatedTip]), 'the gated tip contains the plan merge').toBe(0);
    const gates = await gateLines(fx);
    expect(gates, 'the gate ran exactly once, for the integrate item').toHaveLength(1);
    expect(gates[0], 'in the worktree of the item').toContain(`cwd=${fx.items.get('WI-0201')!.worktree} `);
    const gatedHead = /head=([0-9a-f]{40})/u.exec(gates[0])?.[1] ?? '';
    for (const planMerge of landed.slice(0, 2)) expect(await gitStatus(fx, ['merge-base', '--is-ancestor', planMerge, gatedHead]), 'the item was gated on a tip with the plans').toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0293-10000000_TC-PLAN-CHECKS-LEFT
  it('WI-0293-10000000_TC-PLAN-CHECKS-LEFT plans that fail a step-1 check are left with their reasons in the record, untouched and not ejected, while a ready plan lands', async () => {
    const fx = await createFixture();
    const plans = await addPlans(fx, [{ id: 'WI-0301', dirty: true }, { id: 'WI-0302', outsideFile: 'outside.txt' }, { id: 'WI-0303' }]);
    const [dirty, outside] = plans;
    const tips = { 'WI-0301': await planTip(fx, 'WI-0301'), 'WI-0302': await planTip(fx, 'WI-0302') };
    const states = { 'WI-0301': await itemState(fx, 'WI-0301'), 'WI-0302': await itemState(fx, 'WI-0302') };
    expect(states['WI-0301'].planning, 'the plans have a planning state').toBeDefined();
    const dirtyStatus = await git(fx, ['status', '--porcelain'], dirty.worktree);
    const before = await masterTip(fx);

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await mergeCommits(fx, before);
    expect(landed, 'only the ready plan is merged').toHaveLength(1);
    expect(await subject(fx, landed[0])).toBe("Merge branch 'WI-0303-planning'");
    expect(outputLines(result)).toEqual([`merged WI-0303 at ${landed[0]}`]);
    for (const id of ['WI-0301', 'WI-0302'] as const) {
      expect(await planTip(fx, id), `${id} keeps its planning-branch tip`).toBe(tips[id]);
      expect(await itemState(fx, id), `${id} keeps its planning state and has no ejection`).toEqual(states[id]);
      expect((await itemState(fx, id)).mergeTrainEjection, `${id} is not ejected`).toBeUndefined();
    }
    expect(existsSync(dirty.worktree), 'the dirty planning worktree stays').toBe(true);
    expect(await git(fx, ['status', '--porcelain'], dirty.worktree), 'with its uncommitted change').toBe(dirtyStatus);
    expect(existsSync(outside.worktree), 'the other planning worktree stays').toBe(true);

    const record = await trainRecord(fx);
    expect(record?.left.map((entry) => entry.workItemId), 'the record lists the two plans it left, and not the merged one').toEqual(['WI-0301', 'WI-0302']);
    expect(record?.left[0], 'the dirty plan is left at its tip').toMatchObject({ workItemId: 'WI-0301', tip: tips['WI-0301'] });
    expect(record?.left[0].reason, 'with the uncommitted change as the reason').toMatch(/uncommitted change/u);
    expect(record?.left[1], 'the plan with an outside file is left at its tip').toMatchObject({ workItemId: 'WI-0302', tip: tips['WI-0302'] });
    expect(record?.left[1].reason, 'with the file outside its directory as the reason').toMatch(/outside\.txt[^]*outside \.docs\/work-items\/WI-0302\//u);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0293-10000000_TC-PLAN-LANDING
  it('WI-0293-10000000_TC-PLAN-LANDING the train lands a plan with the overlap paragraph, the configured trailer, a separate dependents commit, the cleanup and the cleared planning state, and runs no gate for it', async () => {
    const fx = await createFixture({ gates: ['placeholder'] });
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [probeCommand(fx, 'gate')], commitTrailer: TRAILER }, null, 2)}\n`);
    await addDependency(fx);
    const [plan] = await addPlans(fx, [{ id: 'WI-0301', dependsOn: ['WI-0900'], ownedPaths: ['src/shared/a.ts'] }]);
    const planningTip = await planTip(fx, 'WI-0301');
    // A plan that reaches master after the planning branch was cut, with an overlapping path.
    const other: ItemSpec = { id: 'WI-0950', ownedPaths: ['src/shared/a.ts'] };
    const steps = Object.entries(await itemRecords(other, false)).filter(([path]) => path.includes('/steps/'));
    await commit(fx, fx.main, { ...Object.fromEntries(steps), '.docs/work-items/WI-0950/work-item.json': await masterRecord(other) }, 'the plan of WI-0950 reaches master');
    const before = await masterTip(fx);

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await mergeCommits(fx, before);
    expect(landed, 'one merge commit').toHaveLength(1);
    expect(await parentsOf(fx, landed[0]), 'the previous tip is its first parent and the planning-branch tip its second').toEqual([before, planningTip]);
    const paragraphs = (await message(fx, landed[0])).split('\n\n').map((paragraph) => paragraph.trim());
    expect(paragraphs[0]).toBe("Merge branch 'WI-0301-planning'");
    const overlap = paragraphs.find((paragraph) => paragraph.startsWith('Overlaps:'));
    expect(overlap, 'an Overlaps paragraph names the work item and the path').toMatch(/WI-0950[^]*src\/shared\/a\.ts/u);
    expect(paragraphs.at(-1), 'the configured trailer is the last paragraph').toBe(TRAILER);
    expect(paragraphs.some((paragraph) => paragraph.startsWith('Declined findings:')), 'no Declined findings paragraph').toBe(false);

    const next = (await git(fx, ['rev-list', '--first-parent', '--reverse', `${landed[0]}..refs/heads/master`])).split('\n').filter(Boolean);
    expect(next, 'one commit follows the merge').toHaveLength(1);
    expect(await subject(fx, next[0])).toBe('WI-0301: chore(work-item): record dependents');
    expect((await git(fx, ['diff', '--name-only', `${landed[0]}`, next[0]])).split('\n'), 'it changes only the dependents map').toEqual([DEPENDENTS]);
    const map = JSON.parse(await git(fx, ['show', `${next[0]}:${DEPENDENTS}`])) as { dependents: Record<string, string[]> };
    expect(map.dependents['WI-0900'], 'the map lists the plan under its dependency').toContain('WI-0301');
    expect((await paragraphsOf(fx, next[0])).at(-1), 'the dependents commit has the trailer too').toBe(TRAILER);

    expect(existsSync(plan.worktree), 'the planning worktree is gone').toBe(false);
    expect(await gitStatus(fx, ['rev-parse', '--verify', '--quiet', 'refs/heads/WI-0301-planning']), 'the planning branch is gone').not.toBe(0);
    expect((await itemState(fx, 'WI-0301')).planning, 'the planning state is cleared').toBeUndefined();
    expect(outputLines(result), 'the pass prints the merge commit').toEqual([`merged WI-0301 at ${landed[0]}`]);
    expect(await gateLines(fx), 'no gate ran for the plan').toEqual([]);
    expect(await lockFree(fx)).toBe(true);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0293-10000000_TC-DECLINED-PLAN
  it('WI-0293-10000000_TC-DECLINED-PLAN a plan whose round the planner declined gets a two-parent merge commit with the Declined findings paragraph although a fast-forward is possible', async () => {
    const fx = await createFixture();
    const reason = 'the required findings are out of proportion: the request is one line';
    await addPlans(fx, [{ id: 'WI-0301', declined: reason }]);
    const before = await masterTip(fx);
    const planningTip = await planTip(fx, 'WI-0301');
    expect(await gitStatus(fx, ['merge-base', '--is-ancestor', before, planningTip]), 'a fast-forward is possible').toBe(0);

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await mergeCommits(fx, before);
    expect(landed, 'a merge commit is made').toHaveLength(1);
    expect(await parentsOf(fx, landed[0]), 'with two parents').toEqual([before, planningTip]);
    const paragraphs = (await message(fx, landed[0])).split('\n\n').map((paragraph) => paragraph.trim());
    const declined = paragraphs.find((paragraph) => paragraph.startsWith('Declined findings:'));
    expect(declined, 'the Declined findings paragraph names the round').toMatch(/round 1/u);
    expect(declined, 'and has the recorded reason verbatim').toContain(reason);
    expect(paragraphs.some((paragraph) => paragraph.startsWith('Overlaps:')), 'no Overlaps paragraph').toBe(false);
    expect(paragraphs.at(-1), 'the trailer is last').toBe(TRAILER);
    expect(outputLines(result)).toEqual([`merged WI-0301 at ${landed[0]}`]);
    expect((await itemState(fx, 'WI-0301')).planning, 'the planning state, the decline included, is cleared').toBeUndefined();
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0293-10000000_TC-PLAN-AFTER-MERGE-FAILURE
  it('WI-0293-10000000_TC-PLAN-AFTER-MERGE-FAILURE a merged plan that fails validation keeps its merge, is cleaned up and flagged by the train, and the train goes on', async () => {
    const fx = await createFixture();
    await addDependency(fx);
    await addItems(fx, [{ id: 'WI-0201', commits: [{ 'k.txt': 'k\n' }] }]);
    const [plan] = await addPlans(fx, [{ id: 'WI-0301', dependsOn: ['WI-0900'], breakRecord: true }]);
    const before = await masterTip(fx);
    const planningTip = await planTip(fx, 'WI-0301');

    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const landed = await mergeCommits(fx, before);
    expect(await Promise.all(landed.map((id) => subject(fx, id))), 'the plan is merged, then the further ready item').toEqual(["Merge branch 'WI-0301-planning'", "Merge branch 'WI-0201-branch'"]);
    expect(await gitStatus(fx, ['merge-base', '--is-ancestor', planningTip, 'refs/heads/master']), 'the merge was not reverted').toBe(0);
    const subjects = (await git(fx, ['log', '--format=%s', `${before}..refs/heads/master`])).split('\n');
    expect(subjects.filter((line) => line.includes('record dependents')), 'no dependents commit follows').toEqual([]);
    expect(existsSync(plan.worktree), 'the planning worktree is removed').toBe(false);
    expect(await gitStatus(fx, ['rev-parse', '--verify', '--quiet', 'refs/heads/WI-0301-planning']), 'the planning branch is removed').not.toBe(0);
    const recorded = await itemState(fx, 'WI-0301');
    expect(recorded.planning, 'the planning state is cleared').toBeUndefined();
    expect(recorded.needsUser, 'the work item is flagged by the train').toMatchObject({ by: 'sdlc-merge-train' });
    expect(recorded.needsUser.reason, 'with a reason that names the validation').toMatch(/validate/u);
    const reported = outputLines(result);
    expect(reported, 'both merges are reported, one line each').toHaveLength(2);
    expect(reported[0], 'the line of the plan says that it was flagged').toMatch(new RegExp(`^merged WI-0301 at ${landed[0]}; flagged: .*validate`, 'u'));
    expect(reported[1], 'the further item is merged as usual').toBe(`merged WI-0201 at ${landed[1]}`);
    expect(await lockFree(fx)).toBe(true);
  }, TEST_TIMEOUT_MS);
});

async function paragraphsOf(fx: Fixture, commitId: string): Promise<string[]> {
  return (await message(fx, commitId)).split('\n\n').map((paragraph) => paragraph.trim());
}
