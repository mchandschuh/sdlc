import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addItems, branchTip, children, commit, createFixture, ended, fx0, gateLines, gitStatus, itemState, lockFree, masterTip, orchestratorFile, outputLines, pass, probeCommand,
  readJson, run, TEST_TIMEOUT_MS, trainRecord, trainScript, useMergeTrainFixtures, waitFor, type Fixture, type Run,
} from '../support/orchestrator-merge-train.js';

// WI-0296: the merge train remembers the `integrate` branches it found it cannot safely merge. Fixtures are those of
// tests/support/orchestrator-merge-train.ts. A configured gate fails for an item that has `fail.txt` while the marker file
// outside the repository exists, so a test makes an ejection and later removes its cause without moving the item's tip.

useMergeTrainFixtures();

const OPTION = '--clear-state-every-n-minutes';
const CONFLICT_BASE = 'conflict base\nsecond\nthird\n';

interface Scenario {
  readonly fx: Fixture;
  readonly marker: string;
}

/** The lines of the gate log that name the worktree of `id`: one per gate run for that item. */
async function gateRuns(fx: Fixture, id: string): Promise<string[]> {
  return (await gateLines(fx)).filter((line) => line.includes(`cwd=${fx0(fx, id)} `));
}

/** Whether the item is merged: the train removes the branch of an item it merges, and an item still on its branch is merged when its tip is on master. */
async function onMaster(fx: Fixture, id: string): Promise<boolean> {
  if ((await gitStatus(fx, ['rev-parse', '--verify', '--quiet', `refs/heads/${id}-branch`])) !== 0) return true;
  return (await gitStatus(fx, ['merge-base', '--is-ancestor', await branchTip(fx, id), 'refs/heads/master'])) === 0;
}

/** A fixture whose gates log each run and fail for an item with `fail.txt` while the marker exists, with the marker in place. */
async function createScenario(): Promise<Scenario> {
  const fx = await createFixture({ gates: ['placeholder'] });
  const marker = join(fx.base, 'marker');
  await writeFile(marker, 'present\n');
  const gates = [probeCommand(fx, 'gate'), `test ! -f fail.txt || test ! -f '${marker}'`];
  await writeFile(orchestratorFile(fx, 'config.json'), `${JSON.stringify({ gates, commitTrailer: 'Merged-By: merge train tests <merge-train-tests@example.invalid>' }, null, 2)}\n`);
  return { fx, marker };
}

/** D: its configured gate fails while the marker exists. B: it conflicts with a commit on the primary branch. */
async function addEjectedAndConflicting(fx: Fixture): Promise<void> {
  await addItems(fx, [
    { id: 'WI-0201', priority: 'high', ownedPaths: ['d.txt'], commits: [{ 'd.txt': 'D\n', 'fail.txt': 'fails the gate\n' }] },
    { id: 'WI-0202', ownedPaths: ['conflict.txt'], commits: [{ 'conflict.txt': 'conflict B\nsecond\nthird\n' }] },
  ]);
  await commit(fx, fx.main, { 'conflict.txt': 'conflict master\nsecond\nthird\n' }, 'master changes the line B changes');
}

/** Removes the causes of both findings without moving the branch tips of D and B. */
async function removeCauses(scenario: Scenario): Promise<void> {
  await rm(scenario.marker, { force: true });
  await commit(scenario.fx, scenario.fx.main, { 'conflict.txt': CONFLICT_BASE }, 'master undoes the change B conflicts with');
}

function itemFile(fx: Fixture, id: string): string {
  return orchestratorFile(fx, 'items', `${id}.json`);
}

/** Pass 1 of the scenarios: D is ejected, B is found in conflict with the primary branch. */
async function firstPass(scenario: Scenario): Promise<void> {
  const result = await pass(scenario.fx);
  expect(result.status, result.stderr).toBe(0);
  expect(outputLines(result), 'D is ejected, B is left').toHaveLength(1);
  expect(outputLines(result)[0]).toMatch(/^ejected WI-0201: /u);
}

/** Writes the time of the record `key` of `id` as `minutes` ago. */
async function ageRecord(fx: Fixture, id: string, key: string, minutes: number): Promise<void> {
  const recorded = await readJson(itemFile(fx, id));
  recorded[key].at = new Date(Date.now() - minutes * 60_000).toISOString();
  await writeFile(itemFile(fx, id), `${JSON.stringify(recorded, null, 2)}\n`);
}

/** A running process standing in for the entry session; the entry lock names it. */
async function startSession(fx: Fixture): Promise<ChildProcess> {
  const session = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(session);
  await holdEntryLock(fx, session);
  return session;
}

async function holdEntryLock(fx: Fixture, session: ChildProcess): Promise<void> {
  await mkdir(orchestratorFile(fx, 'entry.lock'), { recursive: true });
  await writeFile(orchestratorFile(fx, 'entry.lock', 'owner.json'), `${JSON.stringify({ pid: session.pid, at: new Date().toISOString() })}\n`);
}

async function stop(session: ChildProcess): Promise<void> {
  session.kill('SIGKILL');
  await ended(session);
}

/** The script without `--once`, which a script that accepted the value would keep running: bounded, and stopped at the end. */
async function runBounded(fx: Fixture, args: readonly string[]): Promise<Run> {
  const child = spawn(process.execPath, [trainScript, ...args], { cwd: fx.main, env: fx.environment, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  await ended(child);
  clearTimeout(timer);
  return { status: child.exitCode ?? -1, stdout, stderr };
}

function mergedLines(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith('merged '));
}

describe('the merge train remembers the branches it cannot safely merge (WI-0296)', () => {
  // SDLC-TEST-CASE: WI-0296-10000000_TC-REMEMBERED
  it('WI-0296-10000000_TC-REMEMBERED an ejected item and an item that conflicts with the primary branch are not checked again at the same tip, while items left for other reasons and a remembered item whose tip moves are checked again', async () => {
    const { fx, marker } = await createScenario();
    await commit(fx, fx.main, { '.docs/work-items/WI-0900/work-item.json': `${JSON.stringify({ workItemId: 'WI-0900', status: 'planned', title: 'a dependency' }, null, 2)}\n` }, 'a dependency that is not complete');
    await addItems(fx, [
      { id: 'WI-0201', priority: 'high', ownedPaths: ['d.txt'], commits: [{ 'd.txt': 'D\n', 'fail.txt': 'fails the gate\n' }] },
      { id: 'WI-0202', ownedPaths: ['conflict.txt'], commits: [{ 'conflict.txt': 'conflict B\nsecond\nthird\n' }] },
      { id: 'WI-0203', ownedPaths: ['d.txt'], commits: [{ 'd.txt': 'C\n' }] },
      { id: 'WI-0204', ownedPaths: ['k.txt'], dependsOn: ['WI-0900'], commits: [{ 'k.txt': 'E\n' }] },
    ]);
    await commit(fx, fx.main, { 'conflict.txt': 'conflict master\nsecond\nthird\n' }, 'master changes the line B changes');
    const tips = { D: await branchTip(fx, 'WI-0201'), B: await branchTip(fx, 'WI-0202'), C: await branchTip(fx, 'WI-0203'), E: await branchTip(fx, 'WI-0204') };

    const first = await pass(fx);
    expect(first.status, first.stderr).toBe(0);
    expect(outputLines(first), 'pass 1 only ejects D').toHaveLength(1);
    expect(outputLines(first)[0]).toMatch(/^ejected WI-0201: /u);
    const stateD = await itemState(fx, 'WI-0201');
    const stateB = await itemState(fx, 'WI-0202');
    expect(stateD.mergeTrainEjection, 'D is ejected at its tip').toMatchObject({ tip: tips.D });
    expect(stateB.mergeTrainConflict, 'B conflicts at its tip').toMatchObject({ tip: tips.B });
    expect(typeof stateB.mergeTrainConflict.at, 'the record has the time it was written').toBe('string');
    expect(stateB.mergeTrainEjection, 'the conflict is not recorded as an ejection').toBeUndefined();
    for (const id of ['WI-0203', 'WI-0204']) expect((await itemState(fx, id)).mergeTrainEjection ?? (await itemState(fx, id)).mergeTrainConflict, `${id} is not remembered`).toBeUndefined();
    for (const id of ['WI-0201', 'WI-0202', 'WI-0203', 'WI-0204']) expect(await onMaster(fx, id), `${id} is not merged by pass 1`).toBe(false);
    const gatesAfterFirst = (await gateRuns(fx, 'WI-0201')).length;
    expect(gatesAfterFirst, 'the gate ran for D').toBeGreaterThan(0);

    await rm(marker, { force: true });
    await commit(fx, fx.main, {
      'conflict.txt': CONFLICT_BASE,
      '.docs/work-items/WI-0900/work-item.json': `${JSON.stringify({ workItemId: 'WI-0900', status: 'complete', title: 'a dependency' }, null, 2)}\n`,
    }, 'master undoes the change B conflicts with and completes the dependency');
    const fileD = await readFile(itemFile(fx, 'WI-0201'), 'utf8');
    const fileB = await readFile(itemFile(fx, 'WI-0202'), 'utf8');

    const second = await pass(fx);
    expect(second.status, second.stderr).toBe(0);
    const lines = outputLines(second);
    expect(mergedLines(lines), 'pass 2 merges C and E').toHaveLength(2);
    expect(lines.filter((line) => line.includes('WI-0201') || line.includes('WI-0202')), 'pass 2 prints no line for D or B').toEqual([]);
    expect(await onMaster(fx, 'WI-0203'), 'C is merged').toBe(true);
    expect(await onMaster(fx, 'WI-0204'), 'E is merged').toBe(true);
    expect(await onMaster(fx, 'WI-0201'), 'D is not merged').toBe(false);
    expect(await onMaster(fx, 'WI-0202'), 'B is not merged').toBe(false);
    expect((await gateRuns(fx, 'WI-0201')).length, 'no gate run for D in pass 2').toBe(gatesAfterFirst);
    expect(await branchTip(fx, 'WI-0201'), 'D keeps its tip').toBe(tips.D);
    expect(await branchTip(fx, 'WI-0202'), 'B keeps its tip').toBe(tips.B);
    expect(await readFile(itemFile(fx, 'WI-0201'), 'utf8'), 'D is unchanged').toBe(fileD);
    expect(await readFile(itemFile(fx, 'WI-0202'), 'utf8'), 'B is unchanged').toBe(fileB);
    const record = await trainRecord(fx);
    expect(record?.primaryTip, 'the record names the current primary tip').toBe(await masterTip(fx));
    const leftD = record?.left.find((entry) => entry.workItemId === 'WI-0201');
    const leftB = record?.left.find((entry) => entry.workItemId === 'WI-0202');
    expect(leftD?.tip, 'D is left at its tip').toBe(tips.D);
    expect(leftD?.reason, 'the reason names the earlier ejection').toMatch(/earlier train ejected it/u);
    expect(leftB?.tip, 'B is left at its tip').toBe(tips.B);
    expect(leftB?.reason, 'the reason names the primary branch and the earlier finding').toMatch(/earlier.*master|master.*earlier/u);

    await commit(fx, fx0(fx, 'WI-0202'), { 'b2.txt': 'b2\n' }, 'B moves its tip');
    const third = await pass(fx);
    expect(third.status, third.stderr).toBe(0);
    expect(mergedLines(outputLines(third)), 'pass 3 merges B').toHaveLength(1);
    expect(await onMaster(fx, 'WI-0202'), 'B is merged').toBe(true);
    expect((await itemState(fx, 'WI-0202')).mergeTrainConflict, 'the record of B is gone').toBeUndefined();
    expect(await onMaster(fx, 'WI-0201'), 'D is not merged').toBe(false);
    expect(await readFile(itemFile(fx, 'WI-0201'), 'utf8'), 'D is unchanged').toBe(fileD);
    expect((await gateRuns(fx, 'WI-0201')).length, 'no gate run for D in pass 3').toBe(gatesAfterFirst);
    expect((await trainRecord(fx))?.left.find((entry) => entry.workItemId === 'WI-0201')?.reason, 'D is left on its ejection').toMatch(/earlier train ejected it/u);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0296-10000000_TC-SESSION-END
  it('WI-0296-10000000_TC-SESSION-END records hold while their entry session holds the entry lock, and are cleared once its process is gone or another session holds the lock', async () => {
    for (const ending of ['process-gone', 'other-session'] as const) {
      const scenario = await createScenario();
      const { fx } = scenario;
      const session = await startSession(fx);
      await addEjectedAndConflicting(fx);
      await firstPass(scenario);
      expect((await itemState(fx, 'WI-0201')).mergeTrainEjection, `${ending}: D's record names the session`).toMatchObject({ entryPid: session.pid });
      expect((await itemState(fx, 'WI-0202')).mergeTrainConflict, `${ending}: B's record names the session`).toMatchObject({ entryPid: session.pid });
      await removeCauses(scenario);
      const gates = (await gateRuns(fx, 'WI-0201')).length;
      const before = await masterTip(fx);

      const under = await pass(fx);
      expect(under.status, under.stderr).toBe(0);
      expect(outputLines(under), `${ending}: a pass under the session takes nothing`).toEqual([]);
      expect(await masterTip(fx), `${ending}: nothing is merged under the session`).toBe(before);
      expect((await gateRuns(fx, 'WI-0201')).length, `${ending}: no gate run under the session`).toBe(gates);

      let other: ChildProcess | undefined;
      if (ending === 'process-gone') {
        await stop(session);
      } else {
        other = await startSession(fx);
      }
      const after = await pass(fx);
      expect(after.status, after.stderr).toBe(0);
      expect(mergedLines(outputLines(after)), `${ending}: both items are merged`).toHaveLength(2);
      expect((await gateRuns(fx, 'WI-0201')).length, `${ending}: the gate runs for D`).toBeGreaterThan(gates);
      for (const id of ['WI-0201', 'WI-0202']) {
        expect(await onMaster(fx, id), `${ending}: ${id} is merged`).toBe(true);
        const recorded = await itemState(fx, id);
        expect(recorded.mergeTrainEjection, `${ending}: ${id} has no ejection record`).toBeUndefined();
        expect(recorded.mergeTrainConflict, `${ending}: ${id} has no conflict record`).toBeUndefined();
      }
      await stop(session);
      if (other !== undefined) await stop(other);
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0296-10000000_TC-DEFAULT-INTERVAL
  it('WI-0296-10000000_TC-DEFAULT-INTERVAL without the option, records written 4300 minutes ago hold unchanged, and records written more than 4320 minutes ago are cleared', async () => {
    const scenario = await createScenario();
    const { fx } = scenario;
    await addEjectedAndConflicting(fx);
    await firstPass(scenario);
    await removeCauses(scenario);

    await ageRecord(fx, 'WI-0201', 'mergeTrainEjection', 4321);
    await ageRecord(fx, 'WI-0202', 'mergeTrainConflict', 4300);
    const fileB = await readFile(itemFile(fx, 'WI-0202'), 'utf8');
    const second = await pass(fx);
    expect(second.status, second.stderr).toBe(0);
    expect(mergedLines(outputLines(second)), 'only D is merged').toHaveLength(1);
    expect(await onMaster(fx, 'WI-0201'), 'D is merged').toBe(true);
    expect((await itemState(fx, 'WI-0201')).mergeTrainEjection, 'D has no record').toBeUndefined();
    expect(await onMaster(fx, 'WI-0202'), 'B is not merged').toBe(false);
    expect(await readFile(itemFile(fx, 'WI-0202'), 'utf8'), 'B is byte for byte as before').toBe(fileB);

    await ageRecord(fx, 'WI-0202', 'mergeTrainConflict', 4321);
    const third = await pass(fx);
    expect(third.status, third.stderr).toBe(0);
    expect(await onMaster(fx, 'WI-0202'), 'B is merged').toBe(true);
    expect((await itemState(fx, 'WI-0202')).mergeTrainConflict, 'B has no record').toBeUndefined();
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0296-10000000_TC-OPTION-INTERVAL
  it('WI-0296-10000000_TC-OPTION-INTERVAL --clear-state-every-n-minutes 60 clears records older than 60 minutes and keeps younger ones, in the running script and in a --once pass', async () => {
    const scenario = await createScenario();
    const { fx } = scenario;
    await addEjectedAndConflicting(fx);
    await firstPass(scenario);
    await removeCauses(scenario);

    await ageRecord(fx, 'WI-0201', 'mergeTrainEjection', 90);
    await ageRecord(fx, 'WI-0202', 'mergeTrainConflict', 30);
    const fileB = await readFile(itemFile(fx, 'WI-0202'), 'utf8');
    await rm(orchestratorFile(fx, 'merge-train.json'), { force: true });
    const running = spawn(process.execPath, [trainScript, '--repository', fx.main, '--interval', '3600', OPTION, '60'], { cwd: fx.main, env: fx.environment, stdio: 'ignore' });
    children.push(running);
    try {
      await waitFor(async () => existsSync(orchestratorFile(fx, 'merge-train.json')) && await lockFree(fx), 'the first pass of the running script');
    } finally {
      running.kill('SIGTERM');
      await ended(running);
    }
    expect(await onMaster(fx, 'WI-0201'), 'D is merged by the running script').toBe(true);
    expect((await itemState(fx, 'WI-0201')).mergeTrainEjection, 'D has no record').toBeUndefined();
    expect(await onMaster(fx, 'WI-0202'), 'B is not merged').toBe(false);
    expect(await readFile(itemFile(fx, 'WI-0202'), 'utf8'), 'B is byte for byte as before').toBe(fileB);

    await ageRecord(fx, 'WI-0202', 'mergeTrainConflict', 90);
    const once = await run(fx, trainScript, ['--once', '--repository', fx.main, OPTION, '60']);
    expect(once.status, once.stderr).toBe(0);
    expect(await onMaster(fx, 'WI-0202'), 'B is merged by the --once pass').toBe(true);
    expect((await itemState(fx, 'WI-0202')).mergeTrainConflict, 'B has no record').toBeUndefined();
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0296-10000000_TC-OPTION-INVALID
  it('WI-0296-10000000_TC-OPTION-INVALID an invalid or missing --clear-state-every-n-minutes value exits 1 with one line naming the option before any pass', async () => {
    const fx = await createFixture();
    await addItems(fx, [{ id: 'WI-0201', ownedPaths: ['a.txt'], commits: [{ 'a.txt': 'a\n' }] }]);
    const tip = await branchTip(fx, 'WI-0201');
    const primary = await masterTip(fx);
    const repository = ['--repository', fx.main];
    const invocations: ReadonlyArray<readonly string[]> = [
      ['--once', ...repository, OPTION, '0'],
      ['--once', ...repository, OPTION, 'abc'],
      ['--once', ...repository, OPTION],
      [...repository, '--interval', '3600', OPTION, '0'],
    ];
    for (const args of invocations) {
      const result = args.includes('--once') ? await run(fx, trainScript, args) : await runBounded(fx, args);
      expect(result.status, `${args.join(' ')}: exit status`).toBe(1);
      expect(result.stdout, `${args.join(' ')}: nothing on stdout`).toBe('');
      const errors = result.stderr.split('\n').filter(Boolean);
      expect(errors, `${args.join(' ')}: one line on stderr`).toHaveLength(1);
      expect(errors[0], `${args.join(' ')}: the line names the option`).toContain(OPTION);
    }
    expect(await masterTip(fx), 'the primary branch did not move').toBe(primary);
    expect(await branchTip(fx, 'WI-0201'), 'the branch did not move').toBe(tip);
    expect(await onMaster(fx, 'WI-0201'), 'the item is not merged').toBe(false);
    expect(existsSync(orchestratorFile(fx, 'merge-train.json')), 'no train record').toBe(false);
    expect(existsSync(itemFile(fx, 'WI-0201')), 'no item state').toBe(false);
  }, TEST_TIMEOUT_MS);
});
