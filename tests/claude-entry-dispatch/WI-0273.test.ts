/**
 * Tests of WI-0273: `STATE primary-gates-verify` verifies the tip of the primary branch in a detached process,
 * a failing verification sets the master-broken signal with its bisected first bad merge, the dispatch classification
 * holds every integration while it is set, a passing result clears it, and `STATE primary-gates-check` reports it.
 * Built on the helpers of tests/support/primary-gates.ts, the copies of the WI-0097 gate fixture. Every test waits for
 * the verifications it started to end before its fixture is removed.
 */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories } from '../support/claude-entry-dispatch.js';
import {
  addPlanning, checkGates, classifyWith, commitOnMaster, countingGate, eightMergesFourthBad, FAIL_GATE, FLAG2_GATE, FLAG_GATE, gatesFixture, git,
  holdBadGate, holdingGate, landMerge, OK_GATE, primaryGates, releaseGate, runs, setGates, showGates, sleep, state, stateDirectory, stateSnapshot,
  statusGate, VERIFY_TEST_TIME_LIMIT_MS, verifyAndWait, waitForFile, waitForVerifications, W, Z,
} from '../support/primary-gates.js';

afterEach(cleanupTemporaryDirectories);

/** HEAD, status, index, branch refs and worktrees of the main checkout. */
async function checkoutSnapshot(root: string): Promise<string[]> {
  return Promise.all([
    git(root, ['rev-parse', 'HEAD']), git(root, ['status', '--porcelain']), git(root, ['diff', '--cached']),
    git(root, ['for-each-ref', 'refs/heads']), git(root, ['worktree', 'list', '--porcelain']),
  ]);
}

/** Records a passing result at the current tip, so that it is the last good tip, then lands M1 to M8 with the fourth bad. */
async function brokenAtM8(root: string, effects: string, extraGates: readonly string[] = []): Promise<{ config: Record<string, unknown>; counter: string; merges: string[]; good: string }> {
  const counter = join(effects, 'count');
  const config = await setGates(root, [FLAG_GATE, ...extraGates, countingGate(counter)]);
  const passing = await primaryGates(root);
  expect(passing.status, 'the passing result at G').toBe(0);
  const merges = await eightMergesFourthBad(root);
  return { config, counter, merges, good: passing.result.commit };
}

describe('primary-gates-verify and the master-broken signal (WI-0273)', { timeout: VERIFY_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0273-10000000_TC-VERIFY-RETURNS-AT-ONCE
  it('WI-0273-10000000_TC-VERIFY-RETURNS-AT-ONCE primary-gates-verify returns while its gate still runs, holds nothing meanwhile, then records the tip\'s result and changes nothing in the checkout', async () => {
    const { root, effects } = await gatesFixture();
    const hold = join(effects, 'first');
    const gates = [holdingGate(hold), OK_GATE];
    const config = await setGates(root, gates);
    const tip = await git(root, ['rev-parse', 'master']);
    const stagesOf = async (): Promise<Record<string, string>> => Object.fromEntries((await classifyWith(root, config)).items.map((item) => [item.workItemId, item.stage]));
    const stagesBefore = await stagesOf();
    expect([stagesBefore[W], stagesBefore[Z]]).toEqual(['integrate', 'integrate']);
    const checkoutBefore = await checkoutSnapshot(root);

    const started = await state(root, ['primary-gates-verify']);
    expect(started.status, 'returns while the gate holds').toBe(0);
    await waitForFile(`${hold}.start`);
    expect(existsSync(`${hold}.release`), 'the gate has not been released').toBe(false);

    const during = await classifyWith(root, config);
    expect(Object.fromEntries(during.items.map((item) => [item.workItemId, item.stage])), 'every stage as before the command').toEqual(stagesBefore);
    expect(during.failures, 'no failure reported').toEqual([]);
    expect(during.claims, 'no agent or claim').toEqual([]);

    await releaseGate(hold);
    await waitForVerifications(root, 1);
    const shown = await showGates(root);
    expect(shown.show.current).toBe(true);
    expect(shown.show.result?.commit, 'the tip the command started on').toBe(tip);
    expect(shown.show.result?.gates.map((gate) => gate.command), 'every gate in configured order').toEqual(gates);
    expect(await checkoutSnapshot(root), 'HEAD, status, index, refs and worktrees as before').toEqual(checkoutBefore);
    expect(await git(root, ['ls-files', '--others', '--exclude-standard']), 'no file written, under .docs/ or anywhere else').toBe('');
    expect(existsSync(join(root, '.claude', '.scratch', 'sdlc-work-item-new')), 'no request draft').toBe(false);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-MISSING-BRANCH
  it('WI-0273-10000000_TC-MISSING-BRANCH primary-gates-verify and primary-gates-check exit 1 for a missing branch and record nothing', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    await setGates(root, [countingGate(counter)]);
    const before = await stateSnapshot(root);

    expect((await state(root, ['primary-gates-verify', '--primary', 'no-such-branch'])).status).toBe(1);
    expect((await checkGates(root, undefined, ['--primary', 'no-such-branch'])).status).toBe(1);
    await sleep(1500);
    expect(await runs(counter), 'no gate ran').toBe(0);
    expect(await stateSnapshot(root), 'nothing recorded, the event log included').toEqual(before);

    // The same gate does run for a branch that exists, so the gate list is not why nothing ran.
    expect((await state(root, ['primary-gates-verify', '--primary', 'master'])).status).toBe(0);
    await waitForVerifications(root, 1);
    expect(await runs(counter)).toBe(1);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-BISECT-FIRST-BAD-MERGE
  it('WI-0273-10000000_TC-BISECT-FIRST-BAD-MERGE a failing verification bisects the merges since the last passing tip and names the first bad merge', async () => {
    const { root, effects } = await gatesFixture();
    const { counter, merges } = await brokenAtM8(root, effects);
    const [, , , m4, , , , m8] = merges;
    expect(await git(root, ['rev-parse', `${m4}^2`]), 'M4 is a merge commit').not.toBe('');
    const before = await runs(counter);

    await verifyAndWait(root, 0);
    const checked = await checkGates(root);
    expect(checked.status).toBe(3);
    expect(checked.check.signal).toMatchObject({ tip: m8, gates: [FLAG_GATE], firstBadMerge: m4 });
    const probes = (await runs(counter)) - before;
    expect(probes, 'the gates ran at M8 and at no more than three other commits (a linear scan runs 5 or more)').toBeLessThanOrEqual(4);
    const shown = await showGates(root);
    expect(shown.show.result).toMatchObject({ commit: m8, passed: false });
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-NO-LAST-GOOD
  it('WI-0273-10000000_TC-NO-LAST-GOOD without an earlier passing result the signal has no first bad merge and no probe runs', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    await setGates(root, [FAIL_GATE, countingGate(counter)]);
    await landMerge(root, 'm1', { 'src/m1.txt': '1\n' });
    const tip = await landMerge(root, 'm2', { 'src/m2.txt': '2\n' });

    await verifyAndWait(root, 0);
    const checked = await checkGates(root);
    expect(checked.status).toBe(3);
    expect(checked.check.signal).toMatchObject({ tip, gates: [FAIL_GATE], firstBadMerge: null });
    expect(await runs(counter), 'the gates ran at the tip only').toBe(1);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-LATER-FAILURE
  it('WI-0273-10000000_TC-LATER-FAILURE a failing verification of a later tip updates the signal, keeps the first bad merge, and runs no probe', async () => {
    const { root, effects } = await gatesFixture();
    const { counter, merges } = await brokenAtM8(root, effects, [FLAG2_GATE]);
    const m4 = merges[3];
    await verifyAndWait(root, 0);
    const first = await checkGates(root);
    expect(first.check.signal).toMatchObject({ firstBadMerge: m4, gates: [FLAG_GATE] });
    const before = await runs(counter);

    const m9 = await landMerge(root, 'm9', { 'src/m9.txt': '9\n', 'gates/flag2.txt': 'bad\n' });
    await verifyAndWait(root, 1);
    const checked = await checkGates(root);
    expect(checked.status, 'a later failing tip does not clear the signal').toBe(3);
    expect(checked.check.signal).toMatchObject({ tip: m9, gates: [FLAG_GATE, FLAG2_GATE], firstBadMerge: m4 });
    expect((await runs(counter)) - before, 'the gates ran at M9 only').toBe(1);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-EARLIER-TIP-FAILURE
  it('WI-0273-10000000_TC-EARLIER-TIP-FAILURE a failing verification of an earlier tip that ends after a later tip passed records no signal', async () => {
    const { root, effects } = await gatesFixture();
    const hold = join(effects, 'first');
    const config = await setGates(root, [holdBadGate(hold)]);
    await commitOnMaster(root, 'gates/holdbad.txt', 'bad\n');
    expect((await state(root, ['primary-gates-verify'])).status).toBe(0);
    await waitForFile(`${hold}.start`);

    const t2 = await commitOnMaster(root, 'gates/holdbad.txt', 'ok\n');
    expect((await state(root, ['primary-gates-verify'])).status).toBe(0);
    await waitForVerifications(root, 1);
    expect((await showGates(root)).show.result, 'the later tip passed').toMatchObject({ commit: t2, passed: true });

    await releaseGate(hold);
    await waitForVerifications(root, 2);
    const checked = await checkGates(root);
    expect(checked.status).toBe(0);
    expect(checked.check.signal).toBeNull();
    const result = await classifyWith(root, config);
    expect([result.item(W)?.stage, result.item(Z)?.stage]).toEqual(['integrate', 'integrate']);
    expect(result.failures).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-HOLD-PERSISTS
  it('WI-0273-10000000_TC-HOLD-PERSISTS the signal holds every integration after the tip moves, lets plan-integrate proceed, and is reported once with its first bad merge', async () => {
    const { root } = await gatesFixture();
    const planned = 'WI-0020';
    await addPlanning(root, planned);
    const config = await setGates(root, [FLAG_GATE]);
    const before = await classifyWith(root, config);
    expect(before.item(planned)?.stage).toBe('plan-integrate');
    expect([before.item(W)?.stage, before.item(Z)?.stage]).toEqual(['integrate', 'integrate']);

    expect((await primaryGates(root)).status).toBe(0);
    const bad = await landMerge(root, 'm1', { 'src/m1.txt': '1\n', 'gates/flag.txt': 'bad\n' });
    const tip = await landMerge(root, 'm2', { 'src/m2.txt': '2\n' });
    await verifyAndWait(root, 0);
    const moved = await commitOnMaster(root, 'notes.txt', 'a later primary commit with no recorded result\n');
    expect(moved).not.toBe(tip);

    const held = await classifyWith(root, config);
    for (const id of [W, Z]) {
      const item = held.item(id);
      expect(item?.stage, `${id} is held`).toBe('blocked');
      expect(item?.reason).toContain(tip);
      expect(item?.reason).toContain(FLAG_GATE);
      expect(item?.reason).toContain(bad);
    }
    expect(held.start.filter((entry) => entry.stage === 'integrate'), 'no integrate start').toEqual([]);
    expect(held.item(planned)?.stage, 'plan-integrate is not held').toBe('plan-integrate');
    expect(held.start.filter((entry) => entry.workItemId === planned && entry.stage === 'plan-integrate'), 'its start entry').toHaveLength(1);
    expect(held.failures, 'reported once').toHaveLength(1);
    expect(held.failures[0]).toMatchObject({ stage: 'needs-user', branch: 'master', commit: tip, gates: [FLAG_GATE], firstBadMerge: bad });
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-HOLD-ADMITTED
  it('WI-0273-10000000_TC-HOLD-ADMITTED a work item admitted for the signal\'s tip integrates while the other stays held', async () => {
    const { root } = await gatesFixture();
    const config = await setGates(root, [OK_GATE, FAIL_GATE]);
    const ordinary = (await classifyWith(root, config)).start.find((entry) => entry.workItemId === W);
    expect(ordinary, 'W starts when no result is recorded').toBeDefined();
    const tip = await git(root, ['rev-parse', 'master']);
    await verifyAndWait(root, 0);

    const admitted = await state(root, ['primary-gates-admit', '--work-item', W]);
    expect(admitted.status).toBe(0);
    const result = await classifyWith(root, config);
    expect(result.item(W)?.stage).toBe('integrate');
    expect(result.start.find((entry) => entry.workItemId === W), 'the start entry it has without a signal').toEqual(ordinary);
    expect(result.item(Z)?.stage).toBe('blocked');
    expect(result.item(Z)?.reason).toContain(tip);
    expect(result.start.find((entry) => entry.workItemId === Z)).toBeUndefined();
    expect(result.failures).toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-CLEAR-LATER-TIP
  it('WI-0273-10000000_TC-CLEAR-LATER-TIP a passing verification of a later tip clears the signal and releases the held integrations', async () => {
    const { root } = await gatesFixture();
    const config = await setGates(root, [FLAG_GATE]);
    await commitOnMaster(root, 'gates/flag.txt', 'bad\n');
    await verifyAndWait(root, 0);
    expect((await checkGates(root)).status, 'the signal is set').toBe(3);
    expect((await classifyWith(root, config)).item(W)?.stage).toBe('blocked');

    await commitOnMaster(root, 'gates/flag.txt', 'ok\n');
    await verifyAndWait(root, 1);
    const checked = await checkGates(root);
    expect(checked.status).toBe(0);
    expect(checked.check.signal).toBeNull();
    const result = await classifyWith(root, config);
    expect([result.item(W)?.stage, result.item(Z)?.stage]).toEqual(['integrate', 'integrate']);
    expect(result.failures).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-CLEAR-RERUN
  it('WI-0273-10000000_TC-CLEAR-RERUN a passing primary-gates-rerun at the signal\'s own tip clears the signal', async () => {
    const { root, effects } = await gatesFixture();
    const statusFile = join(effects, 'status');
    await writeFile(statusFile, '1\n');
    const config = await setGates(root, [statusGate(statusFile)]);
    await verifyAndWait(root, 0);
    expect((await checkGates(root)).status, 'the signal is set').toBe(3);

    await writeFile(statusFile, '0\n');
    expect((await state(root, ['primary-gates-rerun'])).status).toBe(0);
    const checked = await checkGates(root);
    expect(checked.status).toBe(0);
    expect(checked.check.signal).toBeNull();
    const result = await classifyWith(root, config);
    expect([result.item(W)?.stage, result.item(Z)?.stage]).toEqual(['integrate', 'integrate']);
    expect(result.failures).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-CHECK-COMMAND
  it('WI-0273-10000000_TC-CHECK-COMMAND primary-gates-check exits 3 only while the signal holds the work item, and writes nothing', async () => {
    const { root } = await gatesFixture();
    await setGates(root, [FAIL_GATE]);
    const unchanged = async (run: () => ReturnType<typeof checkGates>): Promise<Awaited<ReturnType<typeof checkGates>>> => {
      const snapshot = await stateSnapshot(root);
      const result = await run();
      expect(await stateSnapshot(root), 'the state directory, the event log included, is as it was').toEqual(snapshot);
      return result;
    };

    const none = await unchanged(() => checkGates(root));
    expect(none.status).toBe(0);
    expect(none.check.signal).toBeNull();

    const tip = await git(root, ['rev-parse', 'master']);
    await verifyAndWait(root, 0);
    for (const id of [undefined, Z]) {
      const held = await unchanged(() => checkGates(root, id));
      expect(held.status, `signal set, work item ${String(id)}`).toBe(3);
      expect(held.check.signal).toMatchObject({ tip, gates: [FAIL_GATE], firstBadMerge: null });
    }
    expect((await state(root, ['primary-gates-admit', '--work-item', W])).status).toBe(0);
    expect((await unchanged(() => checkGates(root, W))).status, 'the admitted work item').toBe(0);
    expect((await unchanged(() => checkGates(root, Z))).status, 'another work item').toBe(3);
    expect(existsSync(stateDirectory(root))).toBe(true);
  });
});
