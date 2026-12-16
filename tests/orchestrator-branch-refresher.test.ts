import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runStateCommand } from './support/orchestrator-state.js';

// WI-0275: the branch refresher (.claude/scripts/sdlc-branch-refresher.mjs), the `rebase` stage, the `refresh` record
// and `STATE refreshed`. Commands run with this worktree's scripts (see tests/support/orchestrator-state.ts) on a
// temporary repository (FIX-REFRESH-REPO) with its own orchestrator configuration and event log in its Git common
// directory, a temporary HOME, and Git's global and system configuration ignored. The work items are made of committed
// fixtures only: nothing here reads the repository's own .docs data.

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, '..');
const scripts = join(repositoryRoot, '.claude', 'scripts');
const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');
const refresherScript = join(scripts, 'sdlc-branch-refresher.mjs');
const previewScript = join(scripts, 'sdlc-dispatch-preview.mjs');
const libraryScript = join(scripts, 'sdlc-orchestrator-lib.mjs');
const ITEMS = '.docs/work-items';
const SHARED = 'shared.txt';

// Generous: a pass starts the state script once per gate and the classification once per work item handled, and the
// suite may run on a loaded host.
const TEST_TIMEOUT_MS = 180_000;
const WAIT_MS = 90_000;

const temporaryDirectories: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];

afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Fixture {
  readonly main: string;
  readonly base: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly stateDirectory: string;
}

interface Run {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ReportItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason?: string;
  readonly reReview?: boolean;
  readonly sharedFiles?: string[];
  readonly record?: string;
  readonly branch?: string;
}

interface Report {
  readonly items: ReportItem[];
  readonly start: Array<{ workItemId: string; stage: string; agent: string; prompt: string }>;
  readonly attention: Array<{ kind: string; stage: string; workItemId?: string; reason: string }>;
}

interface RefreshRecord {
  readonly outcome: string;
  readonly onto: string;
  readonly from: string;
  readonly tip?: string;
  readonly sharedFiles: string[];
  readonly files?: string[];
  readonly gates: Array<{ command: string; passed: boolean; exitCode: number | null; summary: string | null }>;
  readonly at: string;
}

async function git(directory: string, args: readonly string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  return (await execFileAsync('git', ['-C', directory, ...args], { encoding: 'utf8', env: environment ?? process.env })).stdout.trim();
}

function lines(text: string): string[] {
  return text.split('\n').filter(Boolean);
}

/** The shared file with `changes` applied: line numbers (1 to 12) to their new text. */
function sharedContent(changes: Record<number, string> = {}): string {
  return `${Array.from({ length: 12 }, (_, index) => changes[index + 1] ?? `line ${index + 1}`).join('\n')}\n`;
}

function taskRecord(type: string, status: string, result: unknown = null): string {
  return `taskType: ${type}\ntask:\n  status: ${status}\n  result: ${JSON.stringify(result)}\n`;
}

function workItemRecord(id: string, status: string, priority: string): string {
  const context = { mergeTarget: { branch: 'master' }, branch: { name: `${id}-branch`, created: false } };
  return `${JSON.stringify({ workItemId: id, status, title: `${id} title`, priority, context }, null, 2)}\n`;
}

/**
 * FIX-REFRESH-REPO: a main checkout on master with a tracked README.md, .gitignore and a twelve-line shared.txt, a
 * local Git identity, an effective orchestrator configuration with the given gates, and a temporary HOME.
 */
async function fixture(gates: readonly string[] = ['true']): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-branch-refresher-')));
  temporaryDirectories.push(base);
  const main = join(base, 'main');
  const home = join(base, 'home');
  await mkdir(main, { recursive: true });
  await mkdir(home, { recursive: true });
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  delete environment.GIT_CONFIG_GLOBAL;
  delete environment.SDLC_CONFIG;
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete environment[name];
  await git(main, ['init', '--quiet', '--initial-branch=master'], environment);
  await git(main, ['config', 'user.name', 'branch refresher tests'], environment);
  await git(main, ['config', 'user.email', 'branch-refresher-tests@example.invalid'], environment);
  await writeFile(join(main, 'README.md'), 'branch refresher fixture\n');
  await writeFile(join(main, '.gitignore'), '.claude/.scratch/\n');
  await writeFile(join(main, SHARED), sharedContent());
  await git(main, ['add', '--', 'README.md', '.gitignore', SHARED], environment);
  await git(main, ['commit', '--quiet', '--no-verify', '-m', 'fixture'], environment);
  const stateDirectory = join(main, '.git', 'sdlc-orchestrator');
  const fx: Fixture = { main, base, environment, stateDirectory };
  await configure(fx, gates);
  return fx;
}

/** Always written: without it the scripts would read the live .claude/sdlc-orchestrator.json. */
async function configure(fx: Fixture, gates: readonly string[], extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(fx.stateDirectory, { recursive: true });
  await writeFile(join(fx.stateDirectory, 'config.json'), `${JSON.stringify({ reviewRounds: 3, strategyRounds: 3, gates, gateConcurrency: 2, ...extra }, null, 2)}\n`);
}

async function run(fx: Fixture, script: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { cwd: fx.main, encoding: 'utf8', env: { ...fx.environment, ...extra } });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

function state(fx: Fixture, args: readonly string[]): Promise<Run> {
  return runStateCommand([...args, '--repository', fx.main], fx.environment, fx.main);
}

/** One pass of the refresher; its output lines are in `stdout`. */
function refresher(fx: Fixture): Promise<Run> {
  return run(fx, refresherScript, ['--once', '--repository', fx.main]);
}

function outputLines(result: Run): string[] {
  return lines(result.stdout);
}

async function report(fx: Fixture): Promise<Report> {
  const result = await run(fx, previewScript, ['--repository', fx.main]);
  if (result.status !== 0) throw new Error(`classification failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as Report;
}

function stageOf(classified: Report, id: string): string | undefined {
  return classified.items.find((item) => item.workItemId === id)?.stage;
}

async function events(fx: Fixture, type: string): Promise<Array<Record<string, unknown>>> {
  let text = '';
  try {
    text = await readFile(join(fx.stateDirectory, 'events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return lines(text).map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === type);
}

async function gateStarts(fx: Fixture, id: string): Promise<Array<Record<string, unknown>>> {
  return (await events(fx, 'gate-start')).filter((event) => event.workItemId === id);
}

async function refreshOf(fx: Fixture, id: string): Promise<RefreshRecord | undefined> {
  const status = await state(fx, ['status']);
  const items = (JSON.parse(status.stdout) as { items: Record<string, { refresh?: RefreshRecord } | undefined> }).items;
  return items[id]?.refresh;
}

async function refreshFile(fx: Fixture, id: string): Promise<RefreshRecord | undefined> {
  try {
    return (JSON.parse(await readFile(join(fx.stateDirectory, 'items', `${id}.json`), 'utf8')) as { refresh?: RefreshRecord }).refresh;
  } catch {
    return undefined;
  }
}

interface Item {
  readonly id: string;
  readonly branch: string;
  readonly worktree: string;
}

interface ItemSpec {
  readonly priority?: string;
  /** Files the branch writes in its implementation commit, by path. */
  readonly files?: Record<string, string>;
  /** `integrate`: reviewed and complete on its branch; `review`: implemented and not reviewed. */
  readonly stage?: 'integrate' | 'review';
}

/**
 * A work item on master with its context branch checked out in a linked worktree: master holds its planned
 * work-item.json and task records; the branch has an implementation commit (the spec's files and its own file), and,
 * for stage `integrate`, a review commit that accepts it and completes the work item.
 */
async function addItem(fx: Fixture, id: string, spec: ItemSpec = {}): Promise<Item> {
  const priority = spec.priority ?? 'medium';
  const steps = `${ITEMS}/${id}/steps`;
  await mkdir(join(fx.main, steps), { recursive: true });
  await writeFile(join(fx.main, ITEMS, id, 'work-item.json'), workItemRecord(id, 'planned', priority));
  await writeFile(join(fx.main, steps, `${id}-20000000-implementation.yaml`), taskRecord('implementation', 'planned'));
  await writeFile(join(fx.main, steps, `${id}-30000000-review.yaml`), taskRecord('review', 'planned'));
  await git(fx.main, ['add', '--', `${ITEMS}/${id}`], fx.environment);
  await git(fx.main, ['commit', '--quiet', '--no-verify', '-m', `plan ${id}`], fx.environment);
  const branch = `${id}-branch`;
  const worktree = join(fx.base, `worktree-${id}`);
  await git(fx.main, ['worktree', 'add', '--quiet', '-b', branch, worktree, 'master'], fx.environment);
  for (const [path, content] of Object.entries({ [`own-${id}.txt`]: `${id}\n`, ...(spec.files ?? {}) })) {
    await mkdir(join(worktree, path, '..'), { recursive: true });
    await writeFile(join(worktree, path), content);
  }
  await writeFile(join(worktree, steps, `${id}-20000000-implementation.yaml`), taskRecord('implementation', 'implemented'));
  await git(worktree, ['add', '-A'], fx.environment);
  await git(worktree, ['commit', '--quiet', '--no-verify', '-m', `implement ${id}`], fx.environment);
  if (spec.stage !== 'review') {
    await writeFile(join(worktree, steps, `${id}-30000000-review.yaml`), taskRecord('review', 'complete', { decision: 'accepted' }));
    await writeFile(join(worktree, ITEMS, id, 'work-item.json'), workItemRecord(id, 'complete', priority));
    await git(worktree, ['add', '-A'], fx.environment);
    await git(worktree, ['commit', '--quiet', '--no-verify', '-m', `review ${id}`], fx.environment);
  }
  return { id, branch, worktree };
}

/** A commit on master, made in the main checkout. */
async function masterCommit(fx: Fixture, files: Record<string, string>, message: string): Promise<string> {
  for (const [path, content] of Object.entries(files)) await writeFile(join(fx.main, path), content);
  await git(fx.main, ['add', '--', ...Object.keys(files)], fx.environment);
  await git(fx.main, ['commit', '--quiet', '--no-verify', '-m', message], fx.environment);
  return git(fx.main, ['rev-parse', 'refs/heads/master'], fx.environment);
}

function tipOf(fx: Fixture, item: Item): Promise<string> {
  return git(fx.main, ['rev-parse', `refs/heads/${item.branch}`], fx.environment);
}

async function waitFor(condition: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  throw new Error(`timed out waiting for ${description}`);
}

/** The worktree has no unfinished rebase and nothing to commit. */
async function expectSettled(fx: Fixture, item: Item, tip: string, label: string): Promise<void> {
  expect(await git(item.worktree, ['rev-parse', 'HEAD'], fx.environment), `${label}: worktree HEAD`).toBe(tip);
  expect(await git(item.worktree, ['status', '--porcelain'], fx.environment), `${label}: worktree is clean`).toBe('');
  for (const directory of ['rebase-merge', 'rebase-apply']) {
    const path = await git(item.worktree, ['rev-parse', '--git-path', directory], fx.environment);
    expect(existsSync(resolve(item.worktree, path)), `${label}: no ${directory}`).toBe(false);
  }
}

describe('the branch refresher (WI-0275)', () => {
  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-CLEAN
  it('WI-0275-10000000_TC-REFRESH-CLEAN rebases a behind integrate branch, tests it under its branch lock and the gate limit, moves it and records the result', async () => {
    const probeFile = 'probe-status.txt';
    const fx = await fixture(['true']);
    const probe = `node "${stateScript}" lock --name branch --work-item WI-0001 --owner probe --repository "${fx.main}" > /dev/null; echo $? > "${join(fx.base, probeFile)}"`;
    await configure(fx, ['true', probe]);
    const a = await addItem(fx, 'WI-0001', { files: { [SHARED]: sharedContent({ 2: 'line 2 of A' }) } });
    const master = await masterCommit(fx, { [SHARED]: sharedContent({ 11: 'line 11 of master' }) }, 'master changes another line');
    const oldTip = await tipOf(fx, a);
    expect(stageOf(await report(fx), 'WI-0001'), 'A is integrate before the pass').toBe('integrate');

    const pass = await refresher(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const output = outputLines(pass);
    expect(output, 'one line').toHaveLength(1);
    expect(output[0]).toContain('WI-0001');
    expect(output[0]).toContain('refreshed');

    const tip = await tipOf(fx, a);
    expect(tip, 'the branch moved').not.toBe(oldTip);
    expect(await git(fx.main, ['merge-base', '--is-ancestor', master, tip], fx.environment).then(() => true, () => false), 'master is an ancestor of the new tip').toBe(true);
    const shared = await git(fx.main, ['show', `${tip}:${SHARED}`], fx.environment);
    expect(shared, 'master\'s change of the shared file').toContain('line 11 of master');
    expect(shared, 'A\'s change of the shared file').toContain('line 2 of A');
    expect(await git(fx.main, ['show', `${tip}:own-WI-0001.txt`], fx.environment), 'A\'s own file').toBe('WI-0001');
    await expectSettled(fx, a, tip, 'A');
    expect((await readFile(join(fx.base, probeFile), 'utf8')).trim(), 'the probe was refused: the branch lock was held during the gates').toBe('2');

    const starts = await gateStarts(fx, 'WI-0001');
    expect(starts.map((event) => event.command), 'a gate-start event for each gate, in order').toEqual(['true', probe]);
    expect(starts.every((event) => event.agent === 'sdlc-branch-refresher'), 'agent of the gate events').toBe(true);
    const ends = (await events(fx, 'gate-end')).filter((event) => event.workItemId === 'WI-0001');
    expect(ends.map((event) => [event.command, event.agent, event.exitCode]), 'a gate-end event for each gate').toEqual([['true', 'sdlc-branch-refresher', 0], [probe, 'sdlc-branch-refresher', 0]]);

    const record = await refreshOf(fx, 'WI-0001');
    expect(record, 'the refresh record').toMatchObject({ outcome: 'refreshed', onto: master, from: oldTip, tip, sharedFiles: [SHARED] });
    expect(record?.gates.map((gate) => [gate.command, gate.passed, gate.exitCode])).toEqual([['true', true, 0], [probe, true, 0]]);
    const status = JSON.parse((await state(fx, ['status'])).stdout) as { items: Record<string, Record<string, unknown>> };
    expect(status.items['WI-0001']?.reReview, 'no re-review is recorded').toBeUndefined();
    expect(stageOf(await report(fx), 'WI-0001'), 'A stays integrate').toBe('integrate');
    const after = await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0001', '--owner', 'test']);
    expect(after.status, 'the branch lock is free afterwards').toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-CURRENT
  it('WI-0275-10000000_TC-REFRESH-CURRENT tests a branch already on the primary tip without moving it, leaves it alone while covered, and refreshes it again in continuous mode when the primary tip or the gates change', async () => {
    const fx = await fixture(['true']);
    const a = await addItem(fx, 'WI-0001');
    const tip = await tipOf(fx, a);
    const master = await git(fx.main, ['rev-parse', 'refs/heads/master'], fx.environment);

    const first = await refresher(fx);
    expect(first.status, first.stderr).toBe(0);
    expect(outputLines(first), 'pass 1: one line').toHaveLength(1);
    expect(first.stdout).toContain('WI-0001');
    expect(first.stdout).toContain('refreshed');
    expect(await tipOf(fx, a), 'pass 1: the branch is not moved').toBe(tip);
    expect(await gateStarts(fx, 'WI-0001'), 'pass 1: one gate-start per configured gate').toHaveLength(1);
    const record = await refreshOf(fx, 'WI-0001');
    expect(record, 'pass 1: record').toMatchObject({ outcome: 'refreshed', onto: master, from: tip, tip });

    const second = await refresher(fx);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout, 'pass 2: no line').toBe('');
    expect(await gateStarts(fx, 'WI-0001'), 'pass 2: no new gate-start event').toHaveLength(1);
    expect((await refreshOf(fx, 'WI-0001'))?.at, 'pass 2: the record is unchanged').toBe(record?.at);

    const child = spawn(process.execPath, [refresherScript, '--repository', fx.main, '--interval', '1'], { cwd: fx.main, env: fx.environment, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    const newMaster = await masterCommit(fx, { 'README.md': 'branch refresher fixture, changed\n' }, 'master changes an unrelated file');
    await waitFor(async () => (await refreshFile(fx, 'WI-0001'))?.onto === newMaster, 'the refresh onto the new primary tip');
    expect(child.exitCode, 'the script keeps running after a pass').toBeNull();
    const moved = await tipOf(fx, a);
    expect(moved, 'the branch moved with master').not.toBe(tip);
    expect(await git(fx.main, ['merge-base', '--is-ancestor', newMaster, moved], fx.environment).then(() => true, () => false), 'master is an ancestor of the new tip').toBe(true);
    expect(await refreshFile(fx, 'WI-0001'), 'the new record').toMatchObject({ outcome: 'refreshed', tip: moved });
    expect((await gateStarts(fx, 'WI-0001')).length, 'new gate-start events').toBeGreaterThan(1);

    const added = 'test -f own-WI-0001.txt';
    await configure(fx, ['true', added]);
    await waitFor(async () => ((await refreshFile(fx, 'WI-0001'))?.gates ?? []).some((gate) => gate.command === added), 'the refresh with the added gate');
    expect(child.exitCode, 'the script still runs after the gates changed').toBeNull();
    expect(await refreshFile(fx, 'WI-0001'), 'the record after the gate change').toMatchObject({ outcome: 'refreshed' });
    expect((await gateStarts(fx, 'WI-0001')).some((event) => event.command === added), 'a gate-start event of the added command').toBe(true);
    child.kill('SIGTERM');
    await new Promise((resolveExit) => child.once('close', resolveExit));
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-ORDER-AND-SKIPS
  it('WI-0275-10000000_TC-REFRESH-ORDER-AND-SKIPS refreshes integrate branches in start-list order and leaves claimed, locked and non-integrate work items alone', async () => {
    const fx = await fixture(['true']);
    const low = await addItem(fx, 'WI-0001', { priority: 'low' });
    const urgent = await addItem(fx, 'WI-0002', { priority: 'urgent' });
    const claimed = await addItem(fx, 'WI-0003');
    const locked = await addItem(fx, 'WI-0004');
    const review = await addItem(fx, 'WI-0005', { stage: 'review' });
    await masterCommit(fx, { 'README.md': 'master moved\n' }, 'master moves');
    expect((await state(fx, ['claim', '--work-item', 'WI-0003', '--stage', 'integrate', '--agent', 'sdlc-integrator'])).status).toBe(0);
    expect((await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0004', '--owner', 'other'])).status).toBe(0);
    const classified = await report(fx);
    expect(['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004', 'WI-0005'].map((id) => stageOf(classified, id))).toEqual(['integrate', 'integrate', 'integrate', 'in-progress', 'review']);
    const before = await Promise.all([low, urgent, claimed, locked, review].map((item) => tipOf(fx, item)));

    const pass = await refresher(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const output = outputLines(pass);
    expect(output.map((line) => /WI-000[1-5]/u.exec(line)?.[0]), 'the urgent work item first, and no other').toEqual(['WI-0002', 'WI-0001']);
    expect(output.every((line) => line.includes('refreshed')), 'each refreshed').toBe(true);
    const events1 = await events(fx, 'gate-start');
    const indexOf = (id: string, first: boolean): number => {
      const positions = events1.flatMap((event, index) => (event.workItemId === id ? [index] : []));
      return first ? positions[0] : positions.at(-1) ?? -1;
    };
    expect(indexOf('WI-0002', false), 'every gate-start of the urgent work item precedes those of the low one').toBeLessThan(indexOf('WI-0001', true));
    const after = await Promise.all([low, urgent, claimed, locked, review].map((item) => tipOf(fx, item)));
    expect(after[2], 'the claimed work item keeps its tip').toBe(before[2]);
    expect(after[3], 'the locked work item keeps its tip').toBe(before[3]);
    expect(after[4], 'the review work item keeps its tip').toBe(before[4]);
    expect(after[0], 'the low work item moved').not.toBe(before[0]);
    expect(after[1], 'the urgent work item moved').not.toBe(before[1]);
    for (const id of ['WI-0003', 'WI-0004', 'WI-0005']) {
      expect(await gateStarts(fx, id), `${id}: no gate-start event`).toEqual([]);
      expect(await refreshFile(fx, id), `${id}: no refresh record`).toBeUndefined();
    }
    const held = await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0004', '--owner', 'test']);
    expect(held.status, 'the lock stays with its holder').toBe(2);
    expect(held.stdout).toContain('other');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-CONFLICT
  it('WI-0275-10000000_TC-REFRESH-CONFLICT leaves a conflicting branch as it was and lists it in stage rebase for one sdlc-rebaser within caps.rebaser', async () => {
    const fx = await fixture(['true']);
    const a = await addItem(fx, 'WI-0001', { priority: 'high', files: { [SHARED]: sharedContent({ 2: 'line 2 of A' }) } });
    const b = await addItem(fx, 'WI-0002', { files: { [SHARED]: sharedContent({ 2: 'line 2 of B' }) } });
    const master = await masterCommit(fx, { [SHARED]: sharedContent({ 2: 'line 2 of master' }) }, 'master changes the same line');
    const tips = [await tipOf(fx, a), await tipOf(fx, b)];

    const pass = await refresher(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const output = outputLines(pass);
    expect(output, 'a line for each').toHaveLength(2);
    expect(output.map((line) => [/WI-000[12]/u.exec(line)?.[0], line.includes('conflict')])).toEqual([['WI-0001', true], ['WI-0002', true]]);
    for (const [index, item] of [a, b].entries()) {
      await expectSettled(fx, item, tips[index], item.id);
      expect(await tipOf(fx, item), `${item.id}: the branch keeps its tip`).toBe(tips[index]);
      expect(await refreshFile(fx, item.id), `${item.id}: record`).toMatchObject({ outcome: 'conflict', onto: master, from: tips[index], files: [SHARED] });
    }
    expect(await events(fx, 'gate-start'), 'no gate ran').toEqual([]);

    const first = await report(fx);
    expect([stageOf(first, 'WI-0001'), stageOf(first, 'WI-0002')], 'both are rebase').toEqual(['rebase', 'rebase']);
    const rebasers = first.start.filter((entry) => entry.agent === 'sdlc-rebaser');
    expect(rebasers.map((entry) => [entry.workItemId, entry.stage]), 'one sdlc-rebaser with the default cap, for the higher priority').toEqual([['WI-0001', 'rebase']]);
    expect(rebasers[0].prompt).toContain('Stage: rebase');
    expect(rebasers[0].prompt).toContain(a.branch);
    expect(rebasers[0].prompt).toContain(SHARED);
    expect(first.attention.filter((entry) => entry.workItemId === 'WI-0001' || entry.workItemId === 'WI-0002'), 'no stale-lock entry').toEqual([]);

    await configure(fx, ['true'], { caps: { rebaser: 2 } });
    const second = await report(fx);
    expect(second.start.filter((entry) => entry.agent === 'sdlc-rebaser').map((entry) => entry.workItemId).sort(), 'two with caps.rebaser 2').toEqual(['WI-0001', 'WI-0002']);

    const library = await import(libraryScript) as { DEFAULT_CONFIG: { caps: Record<string, number> }; validateConfig(config: unknown): string[] };
    const problems = library.validateConfig({ ...library.DEFAULT_CONFIG, caps: { ...library.DEFAULT_CONFIG.caps, rebaser: 0 } });
    expect(problems.some((problem) => problem.includes('caps.rebaser')), `validateConfig names caps.rebaser: ${problems.join('; ')}`).toBe(true);
    expect((await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0001', '--owner', 'test'])).status, 'the branch lock is free').toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REBASE-TO-REREVIEW
  it('WI-0275-10000000_TC-REBASE-TO-REREVIEW after the rebaser records its resolved tip, the work item goes to a re-review and then back to integrate', async () => {
    const fx = await fixture(['true']);
    const a = await addItem(fx, 'WI-0001', { files: { [SHARED]: sharedContent({ 2: 'line 2 of A' }) } });
    await masterCommit(fx, { [SHARED]: sharedContent({ 2: 'line 2 of master' }) }, 'master changes the same line');
    expect((await refresher(fx)).status).toBe(0);
    expect(stageOf(await report(fx), 'WI-0001'), 'the conflict record puts A in rebase').toBe('rebase');

    // Acting as the rebaser: rebase, resolve the conflict, continue, record the re-review.
    const rebase = await execFileAsync('git', ['-C', a.worktree, 'rebase', 'master'], { env: fx.environment }).then(() => 0, (error: { code?: number }) => error.code ?? 1);
    expect(rebase, 'the rebase stops on a conflict').not.toBe(0);
    await writeFile(join(a.worktree, SHARED), sharedContent({ 2: 'line 2 of A and master' }));
    await git(a.worktree, ['add', '--', SHARED], fx.environment);
    await execFileAsync('git', ['-C', a.worktree, 'rebase', '--continue'], { env: { ...fx.environment, GIT_EDITOR: 'true' } });
    const resolved = await git(a.worktree, ['rev-parse', 'HEAD'], fx.environment);
    const recorded = await state(fx, ['rereview', '--work-item', 'WI-0001', '--tip', resolved, '--by', 'sdlc-rebaser', '--file', SHARED]);
    expect(recorded.status, recorded.stderr).toBe(0);
    const reviewing = await report(fx);
    expect(reviewing.items.find((item) => item.workItemId === 'WI-0001'), 'A goes to a re-review').toMatchObject({ stage: 'review', reReview: true, sharedFiles: [SHARED] });
    expect(reviewing.start.filter((entry) => entry.workItemId === 'WI-0001').map((entry) => entry.agent), 'the reviewer, not the rebaser, starts').toEqual(['sdlc-reviewer']);

    await writeFile(join(a.worktree, `${ITEMS}/WI-0001/steps/WI-0001-30000000-review.yaml`), taskRecord('review', 'complete', { decision: 'accepted', note: 'the re-review accepts the rebased branch' }));
    await git(a.worktree, ['add', '-A'], fx.environment);
    await git(a.worktree, ['commit', '--quiet', '--no-verify', '-m', 're-review WI-0001'], fx.environment);
    expect((await state(fx, ['clear', '--work-item', 'WI-0001', '--key', 'rereview'])).status).toBe(0);
    expect(stageOf(await report(fx), 'WI-0001'), 'after an accepted re-review A is integrate again').toBe('integrate');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-GATE-FAILS
  it('WI-0275-10000000_TC-REFRESH-GATE-FAILS leaves a branch whose gate fails after a clean rebase as it was and hands it to an implementer', async () => {
    const gate = 'test ! \\( -f from-master.txt -a -f own-WI-0001.txt \\) || { echo "both files are present"; exit 7; }';
    const fx = await fixture([gate]);
    const a = await addItem(fx, 'WI-0001');
    const master = await masterCommit(fx, { 'from-master.txt': 'master\n' }, 'master adds a file');
    const oldTip = await tipOf(fx, a);

    const pass = await refresher(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const output = outputLines(pass);
    expect(output, 'one line').toHaveLength(1);
    expect(output[0]).toContain('WI-0001');
    expect(output[0]).toContain('gates-failed');
    await expectSettled(fx, a, oldTip, 'A');
    expect(await tipOf(fx, a), 'the branch keeps its tip').toBe(oldTip);
    const record = await refreshOf(fx, 'WI-0001');
    expect(record?.outcome).toBe('gates-failed');
    expect(record?.gates, 'one failing gate').toHaveLength(1);
    expect(record?.gates[0]).toMatchObject({ command: gate, passed: false, exitCode: 7 });
    expect(record?.gates[0].summary ?? '', 'the output summary').toContain('both files are present');

    const status = JSON.parse((await state(fx, ['status'])).stdout) as { items: Record<string, { handoff?: { briefPath: string } }> };
    const brief = status.items['WI-0001']?.handoff?.briefPath;
    expect(brief, 'a handoff is recorded').toBeDefined();
    const text = await readFile(brief ?? '', 'utf8');
    expect(text, 'the brief names the primary commit').toContain(master);
    expect(text, 'the brief names the failing gate').toContain(gate);
    const classified = await report(fx);
    expect(classified.items.find((item) => item.workItemId === 'WI-0001'), 'A goes to rework with the brief as its record').toMatchObject({ stage: 'rework', record: brief });
    expect(classified.attention.filter((entry) => entry.workItemId === 'WI-0001'), 'no stale-lock entry').toEqual([]);
    expect((await state(fx, ['refreshed', '--work-item', 'WI-0001'])).status, 'STATE refreshed does not cover it').toBe(3);
    expect((await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0001', '--owner', 'test'])).status, 'the lock is free afterwards').toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-KEEPS-PRECEDENCE
  it('WI-0275-10000000_TC-REFRESH-KEEPS-PRECEDENCE leaves alone an integrate branch whose accepted re-review holds other integrations', async () => {
    const fx = await fixture(['true']);
    const w = await addItem(fx, 'WI-0001', { files: { 'common.txt': 'W\n' } });
    const x = await addItem(fx, 'WI-0002', { files: { 'common.txt': 'X\n' } });
    // W's re-review: requested at its tip, accepted by a review commit after it, and the request cleared.
    const requested = await state(fx, ['rereview', '--work-item', 'WI-0001', '--tip', await tipOf(fx, w), '--by', 'test', '--file', 'common.txt']);
    expect(requested.status, requested.stderr).toBe(0);
    await writeFile(join(w.worktree, `${ITEMS}/WI-0001/steps/WI-0001-30000000-review.yaml`), taskRecord('review', 'complete', { decision: 'accepted', note: 're-review' }));
    await git(w.worktree, ['add', '-A'], fx.environment);
    await git(w.worktree, ['commit', '--quiet', '--no-verify', '-m', 're-review WI-0001'], fx.environment);
    expect((await state(fx, ['clear', '--work-item', 'WI-0001', '--key', 'rereview'])).status).toBe(0);
    await masterCommit(fx, { 'README.md': 'master moved\n' }, 'master gains an unrelated commit');

    const held = await report(fx);
    expect(stageOf(held, 'WI-0001'), 'W is integrate').toBe('integrate');
    expect(stageOf(held, 'WI-0002'), 'X is held').toBe('blocked');
    expect(held.items.find((item) => item.workItemId === 'WI-0002')?.reason ?? '', 'X waits for W').toContain('WI-0001');
    const tip = await tipOf(fx, w);
    const xTip = await tipOf(fx, x);

    const pass = await refresher(fx);
    expect(pass.status, pass.stderr).toBe(0);
    expect(pass.stdout, 'the output names neither W nor X').toBe('');
    expect(await tipOf(fx, w), 'W keeps its tip').toBe(tip);
    expect(await gateStarts(fx, 'WI-0001'), 'W: no gate-start event').toEqual([]);
    expect(await refreshFile(fx, 'WI-0001'), 'W: no refresh record').toBeUndefined();
    expect(await refreshFile(fx, 'WI-0002'), 'X: no refresh record').toBeUndefined();
    expect(await tipOf(fx, x), 'X keeps its tip').toBe(xTip);
    const after = await report(fx);
    expect(stageOf(after, 'WI-0002'), 'X is still held').toBe('blocked');
    expect(after.items.find((item) => item.workItemId === 'WI-0002')?.reason ?? '').toContain('WI-0001');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESHED-CHECK
  it('WI-0275-10000000_TC-REFRESHED-CHECK STATE refreshed covers exactly a passing record of the current branch tip and the gates in force, and writes nothing', async () => {
    const fx = await fixture(['true']);
    const a = await addItem(fx, 'WI-0001');
    await addItem(fx, 'WI-0002');
    // Only A is refreshed: B is made covered-less by leaving its record out (its branch is current, so refresh B's record away).
    await masterCommit(fx, { 'README.md': 'master moved\n' }, 'master moves');
    expect((await refresher(fx)).status).toBe(0);
    await rm(join(fx.stateDirectory, 'items', 'WI-0002.json'), { force: true });
    const snapshot = async (): Promise<{ items: Record<string, string>; events: string }> => {
      const directory = join(fx.stateDirectory, 'items');
      const items: Record<string, string> = {};
      for (const name of await readdir(directory)) items[name] = await readFile(join(directory, name), 'utf8');
      return { items, events: await readFile(join(fx.stateDirectory, 'events.jsonl'), 'utf8') };
    };
    const before = await snapshot();
    const check = async (id: string): Promise<Run> => {
      const result = await state(fx, ['refreshed', '--work-item', id]);
      expect(await snapshot(), `STATE refreshed ${id} writes nothing`).toEqual(before);
      return result;
    };

    const covered = await check('WI-0001');
    expect(covered.status, covered.stderr).toBe(0);
    const printed = JSON.parse(covered.stdout) as { refresh: { outcome: string; tip: string }; covers: boolean };
    expect(printed.refresh.outcome).toBe('refreshed');
    expect(printed.refresh.tip).toBe(await tipOf(fx, a));
    expect(printed.covers).toBe(true);
    expect((await check('WI-0002')).status, 'B has no record').toBe(3);

    const original = JSON.parse(await readFile(join(fx.stateDirectory, 'config.json'), 'utf8')) as Record<string, unknown>;
    await configure(fx, ['true', 'true # an extra gate']);
    const extra = await state(fx, ['refreshed', '--work-item', 'WI-0001']);
    expect(extra.status, 'an added gate').toBe(3);
    await writeFile(join(fx.stateDirectory, 'config.json'), `${JSON.stringify(original, null, 2)}\n`);
    expect((await check('WI-0001')).status, 'the gates restored').toBe(0);

    await writeFile(join(a.worktree, 'later.txt'), 'later\n');
    await git(a.worktree, ['add', '--', 'later.txt'], fx.environment);
    await git(a.worktree, ['commit', '--quiet', '--no-verify', '-m', 'a new commit'], fx.environment);
    expect((await check('WI-0001')).status, 'after a new commit on the branch').toBe(3);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-SKIPS
  it('WI-0275-10000000_TC-REFRESH-SKIPS leaves a branch alone, with a reported reason and no record, when its worktree is dirty or missing, a rebase fails without a conflict, or the user decided to merge it as it is', async () => {
    const fx = await fixture(['true']);
    const dirty = await addItem(fx, 'WI-0001');
    const missing = await addItem(fx, 'WI-0002');
    const decided = await addItem(fx, 'WI-0003', { stage: 'review' });
    const blocked = await addItem(fx, 'WI-0004');
    await masterCommit(fx, { 'README.md': 'master moved\n' }, 'master moves');
    await writeFile(join(dirty.worktree, 'uncommitted.txt'), 'dirty\n');
    await git(fx.main, ['worktree', 'remove', '--force', missing.worktree], fx.environment);
    // The user decided to merge WI-0003 as it is: its last review round requests changes, and the decision covers that record.
    const reviewPath = `${ITEMS}/WI-0003/steps/WI-0003-30000000-review.yaml`;
    await writeFile(join(decided.worktree, reviewPath), taskRecord('review', 'reviewed', { decision: 'changes_requested' }));
    await git(decided.worktree, ['add', '-A'], fx.environment);
    await git(decided.worktree, ['commit', '--quiet', '--no-verify', '-m', 'review WI-0003'], fx.environment);
    const reviewBlob = await git(fx.main, ['rev-parse', `${decided.branch}:${reviewPath}`], fx.environment);
    const userDecision = { workItemId: 'WI-0003', decidedBy: 'user', review: reviewPath, round: 1, reviewBlob, reviewCommit: null, acceptedFindings: [], openFindings: [], reason: 'merge it', at: '2026-01-01T00:00:00.000Z' };
    await configure(fx, ['true'], { reviewRounds: 1 });
    await mkdir(join(fx.stateDirectory, 'items'), { recursive: true });
    await writeFile(join(fx.stateDirectory, 'items', 'WI-0003.json'), `${JSON.stringify({ mergeAsIs: userDecision })}\n`);
    expect(stageOf(await report(fx), 'WI-0003'), 'WI-0003 is integrate with the user decision').toBe('integrate');
    // A rebase that fails without a conflict: Git cannot lock the index of the worktree.
    const indexLock = resolve(blocked.worktree, await git(blocked.worktree, ['rev-parse', '--git-path', 'index.lock'], fx.environment));
    await writeFile(indexLock, '');
    const tips = await Promise.all([dirty, missing, decided, blocked].map((item) => tipOf(fx, item)));

    const pass = await refresher(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const output = outputLines(pass);
    expect(output.find((line) => line.includes('WI-0001')), 'dirty').toContain('skipped');
    expect(output.find((line) => line.includes('WI-0002')), 'missing worktree').toContain('skipped');
    expect(output.some((line) => line.includes('WI-0003')), 'a user decision is left alone without a line').toBe(false);
    expect(output.find((line) => line.includes('WI-0004')), 'a rebase that cannot commit').toContain('skipped');
    expect(await Promise.all([dirty, missing, decided, blocked].map((item) => tipOf(fx, item))), 'every branch keeps its tip').toEqual(tips);
    for (const id of ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004']) {
      expect(await refreshFile(fx, id), `${id}: no refresh record`).toBeUndefined();
      expect(await gateStarts(fx, id), `${id}: no gate-start event`).toEqual([]);
    }
    await rm(indexLock, { force: true });
    await expectSettled(fx, blocked, tips[3], 'WI-0004');
    for (const id of ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004']) {
      expect((await state(fx, ['lock', '--name', 'branch', '--work-item', id, '--owner', 'test'])).status, `${id}: the branch lock is free`).toBe(0);
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-TERMINATED
  it('WI-0275-10000000_TC-REFRESH-TERMINATED puts the branch back and releases its lock when the refresher is terminated while a gate runs', async () => {
    const fx = await fixture(['true']);
    const gate = `echo running > "${join(fx.base, 'gate-running.txt')}"; sleep 60`;
    await configure(fx, [gate]);
    const a = await addItem(fx, 'WI-0001');
    await masterCommit(fx, { 'README.md': 'master moved\n' }, 'master moves');
    const oldTip = await tipOf(fx, a);

    const child = spawn(process.execPath, [refresherScript, '--once', '--repository', fx.main], { cwd: fx.main, env: fx.environment, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    await waitFor(async () => existsSync(join(fx.base, 'gate-running.txt')), 'the gate to run');
    expect(await git(a.worktree, ['rev-parse', 'HEAD'], fx.environment), 'the branch is rebased while the gate runs').not.toBe(oldTip);
    expect((await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0001', '--owner', 'test'])).status, 'the branch lock is held while the gate runs').toBe(2);
    child.kill('SIGTERM');
    const code = await new Promise<number | null>((resolveExit) => child.once('close', (status) => resolveExit(status)));
    expect(code, 'the refresher exits with the status of the signal').toBe(143);
    await expectSettled(fx, a, oldTip, 'A');
    expect(await tipOf(fx, a), 'the branch is back at its old tip').toBe(oldTip);
    expect(await refreshFile(fx, 'WI-0001'), 'no record').toBeUndefined();
    expect((await state(fx, ['lock', '--name', 'branch', '--work-item', 'WI-0001', '--owner', 'test'])).status, 'the lock is released').toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0275-10000000_TC-REFRESH-WITH-TRAIN
  it('WI-0275-10000000_TC-REFRESH-WITH-TRAIN leaves every integrate work item alone while the merge train holds the integrator lock, and refreshes them once it is released or its holder is gone', async () => {
    const fx = await fixture(['true']);
    const a = await addItem(fx, 'WI-0001');
    const b = await addItem(fx, 'WI-0002', { priority: 'low' });
    await masterCommit(fx, { 'README.md': 'master moved\n' }, 'master moves');
    const tips = await Promise.all([a, b].map((item) => tipOf(fx, item)));
    const ended = spawn(process.execPath, ['-e', '']);
    const deadPid = ended.pid ?? 0;
    await new Promise((resolveExit) => ended.once('close', resolveExit));

    // The train holds the integrator lock, as the train's process does: owner sdlc-merge-train and a live pid.
    expect((await state(fx, ['lock', '--name', 'integrator', '--owner', 'sdlc-merge-train', '--pid', String(process.pid)])).status).toBe(0);
    const classified = await report(fx);
    expect(['WI-0001', 'WI-0002'].map((id) => stageOf(classified, id)), 'the classification still lists both integrate').toEqual(['integrate', 'integrate']);
    const held = await refresher(fx);
    expect(held.status, held.stderr).toBe(0);
    expect(outputLines(held), 'no line while the train holds the lock').toEqual([]);
    expect(await Promise.all([a, b].map((item) => tipOf(fx, item))), 'no branch moved').toEqual(tips);
    for (const id of ['WI-0001', 'WI-0002']) {
      expect(await refreshFile(fx, id), `${id}: no refresh record`).toBeUndefined();
      expect(await gateStarts(fx, id), `${id}: no gate-start event`).toEqual([]);
      expect((await state(fx, ['lock', '--name', 'branch', '--work-item', id, '--owner', 'test'])).status, `${id}: no branch lock was left`).toBe(0);
      expect((await state(fx, ['unlock', '--name', 'branch', '--work-item', id, '--owner', 'test'])).status).toBe(0);
    }

    // A train lock whose process has ended is stale and holds nobody off.
    expect((await state(fx, ['unlock', '--name', 'integrator', '--owner', 'sdlc-merge-train'])).status).toBe(0);
    expect((await state(fx, ['lock', '--name', 'integrator', '--owner', 'sdlc-merge-train', '--pid', String(deadPid)])).status).toBe(0);
    const stale = await refresher(fx);
    expect(stale.status, stale.stderr).toBe(0);
    const output = outputLines(stale);
    expect(output.map((line) => /WI-000[12]/u.exec(line)?.[0])).toEqual(['WI-0001', 'WI-0002']);
    expect(output.every((line) => line.includes('refreshed'))).toBe(true);
    expect(await Promise.all([a, b].map((item) => tipOf(fx, item))), 'both branches moved').not.toEqual(tips);
    expect((await refreshFile(fx, 'WI-0001'))?.outcome).toBe('refreshed');
  }, TEST_TIMEOUT_MS);
});
