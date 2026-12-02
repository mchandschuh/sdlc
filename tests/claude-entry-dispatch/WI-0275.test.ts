/**
 * Tests of WI-0275: the branch lock of the state script and its classification. The shared helpers come from
 * tests/support/claude-entry-dispatch.ts.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixture, preview, state } from '../support/claude-entry-dispatch.js';

afterEach(cleanupTemporaryDirectories);

const TEST_TIME_LIMIT_MS = 120_000;

interface Report {
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly reason?: string }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
  readonly attention: ReadonlyArray<{ readonly kind: string; readonly stage: string; readonly lock?: string; readonly workItemId?: string }>;
}

async function classified(root: string): Promise<Report> {
  return (await preview()).classifyRepository(root) as unknown as Report;
}

/** The process id of a process that has ended: a child that ran to completion and was awaited. */
async function endedProcessId(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid ?? 0;
  await new Promise((resolveExit) => child.once('close', resolveExit));
  return pid;
}

describe('the branch lock (WI-0275)', { timeout: TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0275-10000000_TC-BRANCH-LOCK
  it('WI-0275-10000000_TC-BRANCH-LOCK takes and releases a branch lock, keeps a locked integrate work item from being claimed or started, and reports a branch lock whose holder is gone', async () => {
    const root = await fixture();
    const lockOwner = join(root, '.git', 'sdlc-branch.lock.WI-0007', 'owner.json');
    expect((await classified(root)).items.find((item) => item.workItemId === 'WI-0007')?.stage, 'WI-0007 is integrate').toBe('integrate');

    const first = await state(root, ['lock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'sdlc-branch-refresher', '--pid', String(process.pid)]);
    expect(first.status, 'the first lock').toBe(0);
    expect((JSON.parse(await readFile(lockOwner, 'utf8')) as { pid: number }).pid, 'the owner record has the pid').toBe(process.pid);
    const second = await state(root, ['lock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'other']);
    expect(second.status, 'a second lock').toBe(2);
    expect(JSON.stringify(second.output), 'names the holder').toContain('sdlc-branch-refresher');
    const withoutItem = await state(root, ['lock', '--name', 'branch', '--owner', 'other']);
    expect(withoutItem.status, 'a lock without --work-item').toBe(1);
    const again = await state(root, ['lock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'other']);
    expect(JSON.stringify(again.output), 'nothing was taken by the lock without --work-item').toContain('sdlc-branch-refresher');

    const refused = await state(root, ['claim', '--work-item', 'WI-0007', '--stage', 'integrate', '--agent', 'sdlc-integrator']);
    expect(refused.status, 'a claim while the lock is held').toBe(2);
    expect(JSON.stringify(refused.output), 'names the branch lock holder').toContain('sdlc-branch-refresher');
    const status = await state(root, ['status']);
    expect((status.output.claims as unknown[]).filter((claim) => (claim as { workItemId: string }).workItemId === 'WI-0007'), 'no claim is recorded').toEqual([]);

    const held = await classified(root);
    const item = held.items.find((entry) => entry.workItemId === 'WI-0007');
    expect(item?.stage, 'held: in-progress').toBe('in-progress');
    expect(item?.reason ?? '', 'the reason names the holder').toContain('sdlc-branch-refresher');
    expect(held.start.filter((entry) => entry.workItemId === 'WI-0007'), 'no start entry').toEqual([]);
    expect(held.attention.filter((entry) => entry.workItemId === 'WI-0007'), 'a live holder is not stale').toEqual([]);

    expect((await state(root, ['unlock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'sdlc-branch-refresher'])).status, 'unlock').toBe(0);
    const free = await classified(root);
    expect(free.items.find((entry) => entry.workItemId === 'WI-0007')?.stage, 'free: integrate').toBe('integrate');
    expect(free.start.filter((entry) => entry.workItemId === 'WI-0007').map((entry) => entry.agent), 'an integrator start entry').toEqual(['sdlc-integrator']);
    expect((await state(root, ['claim', '--work-item', 'WI-0007', '--stage', 'integrate', '--agent', 'sdlc-integrator'])).status, 'the claim now succeeds').toBe(0);
    expect((await state(root, ['release', '--work-item', 'WI-0007'])).status).toBe(0);

    // A holder that is gone: the process of its pid has ended.
    const dead = await endedProcessId();
    expect((await state(root, ['lock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'sdlc-branch-refresher', '--pid', String(dead)])).status).toBe(0);
    const byPid = await classified(root);
    expect(byPid.attention.filter((entry) => entry.workItemId === 'WI-0007').map((entry) => [entry.kind, entry.stage, entry.lock]), 'a dead pid is stale').toEqual([['stale-lock', 'needs-user', 'branch']]);
    expect((await state(root, ['unlock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'sdlc-claude-entry', '--override', 'the user answered'])).status, 'the dispatcher releases it').toBe(0);

    // A holder that is gone: the entry session that took it has ended.
    await mkdir(join(root, '.git', 'sdlc-orchestrator', 'entry.lock'), { recursive: true });
    await writeFile(join(root, '.git', 'sdlc-orchestrator', 'entry.lock', 'owner.json'), `${JSON.stringify({ pid: await endedProcessId(), repository: root })}\n`);
    expect((await state(root, ['lock', '--name', 'branch', '--work-item', 'WI-0007', '--owner', 'sdlc-branch-refresher'])).status).toBe(0);
    const bySession = await classified(root);
    expect(bySession.attention.filter((entry) => entry.workItemId === 'WI-0007').map((entry) => [entry.kind, entry.stage, entry.lock]), 'an ended entry session is stale').toEqual([['stale-lock', 'needs-user', 'branch']]);
  });
});
