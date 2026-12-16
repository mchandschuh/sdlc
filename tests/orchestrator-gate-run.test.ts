import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

// WI-0108: `STATE gate-run` limits how many gate runs execute at the same time across the worktrees of a
// repository. Every test starts this worktree's state script as a child process in a temporary repository
// with one linked worktree; the effective configuration and the event log live in that repository's own
// Git common directory, and the gates are small node scripts that coordinate with the test through files.
// WI-0177: a signal gate-run forwards while its command runs reaches every process of the command, and the exit
// status of a shell ended by a signal is 128 plus the signal number.

const execFileAsync = promisify(execFile);
const scripts = resolve(import.meta.dirname, '..', '.claude', 'scripts');
const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');

// Fixture Git commands, and the state script's own Git calls, ignore the user's global and system configuration.
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

// Generous: every test starts several node processes, and the suite may run on a loaded host.
const TEST_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MS = 30_000;
// How long a waiting run is watched, from the moment it has its place in the queue (see watchWaiting), before the run
// ahead of it is released: more than two of its looks at the queue (GATE_TURN_POLL_MS is 100). Only a broken limit can
// make a gate start inside it, so a slow host can let such a defect pass unnoticed but never fails a correct run.
const HOLD_MS = 250;

const temporaryDirectories: string[] = [];
/** Every run leads its own process group, so one SIGKILL ends gate-run and its gate together. */
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Fixture {
  readonly main: string;
  readonly worktree: string;
  /** Start, end, count and release files of the fake gates. */
  readonly coordination: string;
  readonly gateScript: string;
  readonly events: string;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=gate-run tests', '-c', 'user.email=gate-run-tests@example.invalid'];
  return (await execFileAsync('git', ['-C', root, ...identity, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout.trim();
}

/**
 * The fake gate: `node gate.mjs <coordination> <name>`. It reads <name>.spec.json, records its start
 * (time, working directory, pid) and counts its starts, holds until <name>.release exists when the spec
 * says so, writes the spec's stdout and stderr bytes, records its end, and exits with the spec's code or
 * kills itself with the spec's signal.
 */
const GATE_SOURCE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [coordination, name] = process.argv.slice(2);
const file = (suffix) => join(coordination, name + suffix);
const spec = JSON.parse(readFileSync(file('.spec.json'), 'utf8'));
appendFileSync(file('.count'), 'x');
const start = Date.now();
writeFileSync(file('.start'), JSON.stringify({ at: start, cwd: process.cwd(), pid: process.pid }));
const finish = () => {
  if (spec.stdout) process.stdout.write(Buffer.from(spec.stdout, 'base64'));
  if (spec.stderr) process.stderr.write(Buffer.from(spec.stderr, 'base64'));
  const end = Date.now();
  writeFileSync(file('.end'), JSON.stringify({ at: end, ranMs: end - start }));
  const exit = () => (spec.signal ? process.kill(process.pid, spec.signal) : process.exit(spec.exitCode ?? 0));
  if (process.stdout.writableLength === 0 && process.stderr.writableLength === 0) exit();
  else setTimeout(exit, 50);
};
if (!spec.hold) finish();
else {
  const timer = setInterval(() => {
    // A gate the test left behind ends once its temporary directory is removed.
    if (!existsSync(coordination)) process.exit(1);
    if (existsSync(file('.release'))) {
      clearInterval(timer);
      finish();
    }
  }, 20);
}
`;

/**
 * `node wrapper.mjs <bystander pid file> <gate-run pid file> <status file> <command> [argument ...]`: starts a
 * bystander process, then the command (gate-run), in its own process group, and writes the command's exit
 * status (128 plus the signal number for a signal) to the status file when it ends.
 */
const WRAPPER_SOURCE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { constants } from 'node:os';
const [bystanderFile, gateRunFile, statusFile, command, ...args] = process.argv.slice(2);
const bystander = spawn('sleep', ['300'], { stdio: 'ignore' });
bystander.unref();
writeFileSync(bystanderFile, String(bystander.pid));
const gateRun = spawn(command, args, { stdio: 'ignore' });
writeFileSync(gateRunFile, String(gateRun.pid));
gateRun.on('exit', (code, signal) => {
  writeFileSync(statusFile, String(code ?? 128 + (constants.signals[signal] ?? 0)));
  process.exit(0);
});
`;

async function fixture(config: Record<string, unknown>): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-gate-run-')));
  temporaryDirectories.push(base);
  const main = join(base, 'main');
  const worktree = join(base, 'worktree');
  const coordination = join(base, 'coordination');
  await mkdir(main, { recursive: true });
  await mkdir(coordination, { recursive: true });
  await git(main, ['init', '--quiet', '--initial-branch=master']);
  await writeFile(join(main, 'README.md'), 'gate-run fixture\n');
  await git(main, ['add', 'README.md']);
  await git(main, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
  await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-branch', worktree]);
  // Always written, `{}` included: without it the state script would read the live .claude/sdlc-orchestrator.json.
  await mkdir(join(main, '.git', 'sdlc-orchestrator'), { recursive: true });
  await writeFile(join(main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  const gateScript = join(base, 'gate.mjs');
  await writeFile(gateScript, GATE_SOURCE);
  return { main, worktree, coordination, gateScript, events: join(main, '.git', 'sdlc-orchestrator', 'events.jsonl') };
}

interface GateSpec {
  readonly hold?: boolean;
  readonly exitCode?: number;
  readonly signal?: NodeJS.Signals;
  readonly stdout?: Buffer;
  readonly stderr?: Buffer;
}

/** Writes the gate's spec and returns the command line that runs it. */
async function gate(fx: Fixture, name: string, spec: GateSpec = {}): Promise<string> {
  const encoded = { ...spec, stdout: spec.stdout?.toString('base64'), stderr: spec.stderr?.toString('base64') };
  await writeFile(join(fx.coordination, `${name}.spec.json`), JSON.stringify(encoded));
  return `node '${fx.gateScript}' '${fx.coordination}' ${name}`;
}

interface GateRecord {
  readonly at: number;
  readonly cwd?: string;
  readonly pid?: number;
  readonly ranMs?: number;
}

async function gateRecord(fx: Fixture, name: string, kind: 'start' | 'end'): Promise<GateRecord | undefined> {
  try {
    return JSON.parse(await readFile(join(fx.coordination, `${name}.${kind}`), 'utf8')) as GateRecord;
  } catch {
    return undefined;
  }
}

async function startCount(fx: Fixture, name: string): Promise<number> {
  try {
    return (await readFile(join(fx.coordination, `${name}.count`), 'utf8')).length;
  } catch {
    return 0;
  }
}

async function release(fx: Fixture, name: string): Promise<number> {
  const at = Date.now();
  await writeFile(join(fx.coordination, `${name}.release`), '');
  return at;
}

interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  /** Date.now() just before the process was started, and when its exit was seen. */
  readonly spawnedAt: number;
  readonly exitedAt: number;
}

interface Run {
  readonly child: ChildProcess;
  readonly done: Promise<RunResult>;
}

/** Starts `gate-run` with the given options (an undefined value leaves the option out) in `cwd`. */
function gateRun(cwd: string, options: { readonly workItem?: string; readonly agent?: string; readonly command?: string }): Run {
  const args = [stateScript, 'gate-run'];
  if (options.workItem !== undefined) args.push('--work-item', options.workItem);
  if (options.agent !== undefined) args.push('--agent', options.agent);
  if (options.command !== undefined) args.push('--command', options.command);
  const spawnedAt = Date.now();
  const child = spawn(process.execPath, args, { cwd, env: gitEnvironment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const done = new Promise<RunResult>((resolveRun, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolveRun({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), spawnedAt, exitedAt: Date.now() }));
  });
  return { child, done };
}

interface GateEvent {
  readonly type: string;
  readonly at: string;
  readonly runId?: string;
  readonly workItemId?: string;
  readonly agent?: string;
  readonly command?: string;
  readonly waitMs?: number;
  readonly runMs?: number;
  readonly exitCode?: number;
}

async function gateEvents(fx: Fixture): Promise<GateEvent[]> {
  if (!existsSync(fx.events)) return [];
  return (await readFile(fx.events, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as GateEvent)
    .filter((event) => event.type === 'gate-start' || event.type === 'gate-end');
}

async function waitFor(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

const gateStarted = (fx: Fixture, name: string) => async () => (await gateRecord(fx, name, 'start')) !== undefined;
const startLogged = (fx: Fixture, agent: string) => async () => (await gateEvents(fx)).some((event) => event.type === 'gate-start' && event.agent === agent);

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/**
 * Waits until `queued` runs have a numbered turn file, the ones whose gate executes included, so that the waiting run has
 * decided to wait or has started its gate; then watches it for HOLD_MS.
 */
async function watchWaiting(fx: Fixture, queued = 2): Promise<void> {
  const directory = join(fx.main, '.git', 'sdlc-orchestrator', 'gate-turns');
  await waitFor(`${queued} runs in the queue`, async () => {
    const tickets = await Promise.all((await readdir(directory)).map((name) => readFile(join(directory, name), 'utf8').catch(() => '')));
    return tickets.filter((ticket) => ticket !== '').length === queued;
  });
  await sleep(HOLD_MS);
}

/** The one `gate-start` and the `gate-end` events (none or one) the run of `agent` logged. */
async function runEvents(fx: Fixture, agent: string): Promise<{ readonly start: GateEvent; readonly ends: GateEvent[] }> {
  const events = (await gateEvents(fx)).filter((event) => event.agent === agent);
  const starts = events.filter((event) => event.type === 'gate-start');
  expect(starts, `${agent}: one gate-start event`).toHaveLength(1);
  return { start: starts[0], ends: events.filter((event) => event.type === 'gate-end') };
}

/** Whether the process exists and is not a zombie (a killed process its parent has not reaped yet is not running). */
async function processRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    const state = stdout.trim();
    return state.length > 0 && !state.startsWith('Z');
  } catch {
    // ps exits 1 once the process is gone
    return false;
  }
}

/** True once `condition` holds within `timeoutMs`; false otherwise. */
async function holdsWithin(timeoutMs: number, condition: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) return false;
    await sleep(20);
  }
  return true;
}

async function readNumber(path: string): Promise<number | undefined> {
  try {
    const text = (await readFile(path, 'utf8')).trim();
    return /^[0-9]+$/u.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}

/** Ends a process (or, with a negative id, a process group) that may already be gone. */
function endProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

interface OrchestratorLib {
  readonly DEFAULT_CONFIG: Record<string, unknown>;
  validateConfig(config: Record<string, unknown>): string[];
}

async function orchestratorLib(): Promise<OrchestratorLib> {
  return await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as OrchestratorLib;
}

describe('STATE gate-run', () => {
  // SDLC-TEST-CASE: WI-0108-10000000_TC-DEFAULT-LIMIT-ACROSS-WORKTREES
  it('WI-0108-10000000_TC-DEFAULT-LIMIT-ACROSS-WORKTREES without a configured limit runs two runs from two worktrees at once and makes a third wait for one of them', async () => {
    expect((await orchestratorLib()).DEFAULT_CONFIG.gateConcurrency, 'DEFAULT_CONFIG.gateConcurrency').toBe(2);
    const fx = await fixture({});
    const run1 = gateRun(fx.main, { workItem: 'WI-0001', agent: 'run-1', command: await gate(fx, 'g1', { hold: true }) });
    const run2 = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-2', command: await gate(fx, 'g2', { hold: true }) });
    // Both gates start while neither is released: a limit of 1 would time out here.
    await waitFor('gates 1 and 2 to start together', async () => (await gateStarted(fx, 'g1')()) && (await gateStarted(fx, 'g2')()));

    const run3 = gateRun(fx.main, { workItem: 'WI-0003', agent: 'run-3', command: await gate(fx, 'g3') });
    await waitFor('the gate-start event of run 3', startLogged(fx, 'run-3'));
    await watchWaiting(fx, 3);
    expect(await gateRecord(fx, 'g3', 'start'), 'gate 3 waits while two gates run').toBeUndefined();

    await release(fx, 'g1');
    const result1 = await run1.done;
    await release(fx, 'g2');
    const [result2, result3] = await Promise.all([run2.done, run3.done]);
    expect([result1.code, result2.code, result3.code], 'every gate-run exits 0').toEqual([0, 0, 0]);

    const records = await Promise.all(['g1', 'g2', 'g3'].map(async (name) => ({
      start: (await gateRecord(fx, name, 'start'))!,
      end: (await gateRecord(fx, name, 'end'))!,
    })));
    const [g1, g2, g3] = records;
    expect(g3.start.at, 'gate 3 starts no earlier than the first gate end').toBeGreaterThanOrEqual(Math.min(g1.end.at, g2.end.at));
    for (const instant of records.map((record) => record.start.at)) {
      const running = records.filter((record) => record.start.at <= instant && instant < record.end.at).length;
      expect(running, `gates running at ${instant}`).toBeLessThanOrEqual(2);
    }
    expect([g1.start.cwd, g2.start.cwd, g3.start.cwd], 'each gate runs where its gate-run was started').toEqual([fx.main, fx.worktree, fx.main]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0108-10000000_TC-CONFIGURED-LIMIT-WAITS
  it('WI-0108-10000000_TC-CONFIGURED-LIMIT-WAITS with a configured limit of 1 makes a run in another worktree wait until the running command ends, and logs both runs', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const commandA = await gate(fx, 'gA', { hold: true });
    const commandB = await gate(fx, 'gB');
    const runA = gateRun(fx.worktree, { workItem: 'WI-0001', agent: 'run-a', command: commandA });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const runB = gateRun(fx.main, { workItem: 'WI-0002', agent: 'run-b', command: commandB });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'gate B waits while gate A runs').toBeUndefined();
    const releasedAt = await release(fx, 'gA');
    const [resultA, resultB] = await Promise.all([runA.done, runB.done]);
    expect([resultA.code, resultB.code], 'both runs exit 0').toEqual([0, 0]);

    const gA = { start: (await gateRecord(fx, 'gA', 'start'))!, end: (await gateRecord(fx, 'gA', 'end'))! };
    const gB = (await gateRecord(fx, 'gB', 'start'))!;
    expect(gB.at, 'gate B starts no earlier than gate A ended').toBeGreaterThanOrEqual(gA.end.at);

    const runs = [
      { agent: 'run-a', workItemId: 'WI-0001', command: commandA, result: resultA },
      { agent: 'run-b', workItemId: 'WI-0002', command: commandB, result: resultB },
    ];
    const logged = [];
    for (const run of runs) {
      const { start, ends } = await runEvents(fx, run.agent);
      expect(start, `${run.agent}: gate-start`).toMatchObject({ workItemId: run.workItemId, agent: run.agent, command: run.command });
      expect(typeof start.runId === 'string' && start.runId.length > 0, `${run.agent}: runId`).toBe(true);
      expect(ends, `${run.agent}: one gate-end event`).toHaveLength(1);
      const end = ends[0];
      expect(end, `${run.agent}: gate-end`).toMatchObject({ runId: start.runId, workItemId: run.workItemId, agent: run.agent, command: run.command, exitCode: 0 });
      for (const key of ['waitMs', 'runMs', 'exitCode'] as const) expect(Number.isInteger(end[key]), `${run.agent}: integer ${key}`).toBe(true);
      expect(end.waitMs! + end.runMs!, `${run.agent}: waitMs + runMs within the measured run`).toBeLessThanOrEqual(run.result.exitedAt - run.result.spawnedAt);
      logged.push({ start, end });
    }
    const [a, b] = logged;
    expect(a.start.runId, 'distinct run ids').not.toBe(b.start.runId);
    expect(b.end.waitMs!, 'run B waited at least until gate A was released').toBeGreaterThanOrEqual(releasedAt - Date.parse(b.start.at));
    expect(a.end.runMs!, 'run A ran at least as long as its gate').toBeGreaterThanOrEqual(gA.end.ranMs!);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0108-10000000_TC-PASS-THROUGH-ONCE
  it('WI-0108-10000000_TC-PASS-THROUGH-ONCE passes output and exit code through unchanged, runs the command once, and frees the turn of a failed run', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const outB = Buffer.from('gate B stdout: café ✓\nsecond line without a newline', 'utf8');
    const errB = Buffer.from([0x67, 0x61, 0x74, 0x65, 0x20, 0x42, 0x0a, 0x00, 0xff, 0x7f]);
    const outC = Buffer.from('gate C stdout\n', 'utf8');
    const errC = Buffer.from('gate C stderr, no newline', 'utf8');
    const runB = gateRun(fx.main, { workItem: 'WI-0001', agent: 'run-b', command: await gate(fx, 'gB', { hold: true, stdout: outB, stderr: errB, exitCode: 3 }) });
    await waitFor('gate B to start', gateStarted(fx, 'gB'));
    const runC = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-c', command: await gate(fx, 'gC', { stdout: outC, stderr: errC, exitCode: 0 }) });
    await waitFor('the gate-start event of run C', startLogged(fx, 'run-c'));
    await release(fx, 'gB');
    const [resultB, resultC] = await Promise.all([runB.done, runC.done]);

    expect(resultB.code, 'run B exits with its gate\'s code').toBe(3);
    expect(resultB.stdout.equals(outB), `run B stdout is the gate's bytes: ${JSON.stringify(resultB.stdout.toString('latin1'))}`).toBe(true);
    expect(resultB.stderr.equals(errB), `run B stderr is the gate's bytes: ${JSON.stringify(resultB.stderr.toString('latin1'))}`).toBe(true);
    expect(await startCount(fx, 'gB'), 'gate B started once').toBe(1);

    const gB = (await gateRecord(fx, 'gB', 'end'))!;
    const gC = (await gateRecord(fx, 'gC', 'start'))!;
    expect(gC.at, 'gate C starts no earlier than gate B ended').toBeGreaterThanOrEqual(gB.at);
    expect(resultC.code, 'run C exits 0').toBe(0);
    expect(resultC.stdout.equals(outC), `run C stdout is the gate's bytes: ${JSON.stringify(resultC.stdout.toString('latin1'))}`).toBe(true);
    expect(resultC.stderr.equals(errC), `run C stderr is the gate's bytes: ${JSON.stringify(resultC.stderr.toString('latin1'))}`).toBe(true);
    expect(await startCount(fx, 'gC'), 'gate C started once').toBe(1);

    expect((await runEvents(fx, 'run-b')).ends.map((event) => event.exitCode), 'run B gate-end exitCode').toEqual([3]);
    expect((await runEvents(fx, 'run-c')).ends.map((event) => event.exitCode), 'run C gate-end exitCode').toEqual([0]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0108-10000000_TC-GATE-KILLED-BY-SIGNAL
  it('WI-0108-10000000_TC-GATE-KILLED-BY-SIGNAL exits 128 plus the signal number when a signal ends the command, and frees its turn', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const runA = gateRun(fx.main, { workItem: 'WI-0001', agent: 'run-a', command: await gate(fx, 'gA', { hold: true, signal: 'SIGKILL' }) });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const runB = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-b', command: await gate(fx, 'gB') });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    const releasedAt = await release(fx, 'gA');
    const [resultA, resultB] = await Promise.all([runA.done, runB.done]);

    expect(resultA.code, 'run A exits 128 + 9').toBe(137);
    expect((await runEvents(fx, 'run-a')).ends.map((event) => event.exitCode), 'run A gate-end exitCode').toEqual([137]);
    expect((await gateRecord(fx, 'gB', 'start'))!.at, 'gate B starts after gate A was released').toBeGreaterThanOrEqual(releasedAt);
    expect(resultB.code, 'run B exits 0').toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0108-10000000_TC-RUNNER-KILLED
  it('WI-0108-10000000_TC-RUNNER-KILLED frees the turn of a run whose gate-run process is killed with SIGKILL, and keeps its gate-start event', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const runA = gateRun(fx.main, { workItem: 'WI-0001', agent: 'run-a', command: await gate(fx, 'gA', { hold: true }) });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const runB = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-b', command: await gate(fx, 'gB') });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'gate B waits while run A holds the turn').toBeUndefined();

    const killedAt = Date.now();
    // gate-run leads its own process group: one SIGKILL ends it and its gate together.
    process.kill(-runA.child.pid!, 'SIGKILL');
    const resultA = await runA.done;
    expect(resultA.signal, 'run A was killed').toBe('SIGKILL');
    const resultB = await runB.done;
    expect(resultB.code, 'run B exits 0').toBe(0);
    expect((await gateRecord(fx, 'gB', 'start'))!.at, 'gate B starts after the kill').toBeGreaterThanOrEqual(killedAt);

    const a = await runEvents(fx, 'run-a');
    expect(a.ends, 'run A has no gate-end event').toEqual([]);
    expect((await gateEvents(fx)).filter((event) => event.type === 'gate-end' && event.runId === a.start.runId), 'no gate-end with run A\'s runId').toEqual([]);
    const b = await runEvents(fx, 'run-b');
    expect(b.ends.map((event) => event.runId), 'run B gate-end').toEqual([b.start.runId]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0108-10000000_TC-INVALID-INPUT
  it('WI-0108-10000000_TC-INVALID-INPUT refuses a missing option or an invalid configured limit before any command starts', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const command = await gate(fx, 'marker');
    const complete = { workItem: 'WI-0001', agent: 'run-x', command };
    for (const [missing, option] of [['workItem', '--work-item'], ['agent', '--agent'], ['command', '--command']] as const) {
      const result = await gateRun(fx.main, { ...complete, [missing]: undefined }).done;
      expect(result.code, `without ${option}: exit code`).toBe(1);
      expect(result.stderr.toString('utf8'), `without ${option}: stderr names the option`).toContain(option);
    }

    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 0 })}\n`);
    const invalid = await gateRun(fx.worktree, complete).done;
    expect(invalid.code, 'gateConcurrency 0: exit code').toBe(1);
    expect(invalid.stderr.toString('utf8'), 'gateConcurrency 0: stderr names the key').toContain('gateConcurrency');

    expect(existsSync(join(fx.coordination, 'marker.start')), 'no command started').toBe(false);
    expect(await gateEvents(fx), 'no gate event logged').toEqual([]);

    const { DEFAULT_CONFIG, validateConfig } = await orchestratorLib();
    expect(validateConfig(DEFAULT_CONFIG), 'default configuration').toEqual([]);
    for (const value of [0, 1.5]) {
      expect(validateConfig({ ...DEFAULT_CONFIG, gateConcurrency: value }), `gateConcurrency ${value}`).toContainEqual(expect.stringMatching(/^gateConcurrency must be an integer of at least 1$/u));
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0177-10000000_TC-FORWARDED-SIGNAL-ENDS-COMMAND
  it('WI-0177-10000000_TC-FORWARDED-SIGNAL-ENDS-COMMAND a signal sent to gate-run alone ends every process of its command and no process outside it', async () => {
    const expectations = [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const;
    const observed: Record<string, unknown>[] = [];
    for (const [signal, status] of expectations) {
      const fx = await fixture({ gateConcurrency: 1 });
      const mark = join(fx.coordination, 'second-command.mark');
      const files = { bystander: join(fx.coordination, 'bystander.pid'), gateRun: join(fx.coordination, 'gate-run.pid'), status: join(fx.coordination, 'gate-run.status') };
      // The command line: a held gate that is never released, then a command that would leave a mark.
      const command = `${await gate(fx, 'g', { hold: true })}; touch '${mark}'`;
      // A wrapper (a node script, so that no shell makes the signals of its jobs ignored) leads a process group that
      // holds gate-run, not as its leader, and a bystander process outside the command. It records both process
      // ids and gate-run's exit status.
      const wrapperScript = join(fx.coordination, 'wrapper.mjs');
      await writeFile(wrapperScript, WRAPPER_SOURCE);
      const args = [wrapperScript, files.bystander, files.gateRun, files.status, process.execPath, stateScript, 'gate-run', '--work-item', 'WI-0001', '--agent', 'run-signal', '--command', command];
      const wrapper = spawn(process.execPath, args, { cwd: fx.main, env: gitEnvironment, detached: true, stdio: 'ignore' });
      children.push(wrapper);
      let gatePid: number | undefined;
      try {
        await waitFor('the gate to start', gateStarted(fx, 'g'));
        gatePid = (await gateRecord(fx, 'g', 'start'))!.pid!;
        await waitFor('the process ids of gate-run and the bystander', async () => (await readNumber(files.gateRun)) !== undefined && (await readNumber(files.bystander)) !== undefined);
        const gateRunPid = (await readNumber(files.gateRun))!;
        const bystanderPid = (await readNumber(files.bystander))!;
        // To gate-run's process id alone, never to a process group; the gate is not released.
        process.kill(gateRunPid, signal);
        // A run the signal does not end is recorded as such (status undefined) instead of failing the wait.
        await holdsWithin(10_000, async () => (await readNumber(files.status)) !== undefined);
        const gateGone = await holdsWithin(10_000, async () => !(await processRunning(gatePid!)));
        const ends = (await runEvents(fx, 'run-signal')).ends;
        observed.push({
          signal,
          status: await readNumber(files.status),
          exitCode: ends.map((event) => event.exitCode),
          gateGone,
          secondCommandRan: existsSync(mark),
          bystanderRunning: await processRunning(bystanderPid),
        });
      } finally {
        if (gatePid !== undefined) endProcess(gatePid);
        // The wrapper may have ended; its group still holds the bystander.
        endProcess(-wrapper.pid!);
      }
    }
    expect(observed).toEqual(expectations.map(([signal, status]) => ({ signal, status, exitCode: [status], gateGone: true, secondCommandRan: false, bystanderRunning: true })));
  }, TEST_TIMEOUT_MS * 3);

  // SDLC-TEST-CASE: WI-0177-10000000_TC-STARTED-PROCESS-KILLED-BY-SIGNAL
  it('WI-0177-10000000_TC-STARTED-PROCESS-KILLED-BY-SIGNAL exits 128 plus the signal number, never 0, when the shell it started is itself ended by a signal', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const observed: Record<string, unknown>[] = [];
    for (const [agent, command] of [['run-kill', 'kill -9 $$'], ['run-term', 'kill -TERM $$']] as const) {
      const result = await gateRun(fx.main, { workItem: 'WI-0001', agent, command }).done;
      observed.push({ agent, code: result.code, signal: result.signal, exitCode: (await runEvents(fx, agent)).ends.map((event) => event.exitCode) });
    }
    expect(observed).toEqual([
      { agent: 'run-kill', code: 137, signal: null, exitCode: [137] },
      { agent: 'run-term', code: 143, signal: null, exitCode: [143] },
    ]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0247-10000000_TC-STEWARD-RUN-COUNTED
  it('WI-0247-10000000_TC-STEWARD-RUN-COUNTED a steward run waits for a turn, holds it against another run, and logs its gate-start and gate-end events', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const outB = Buffer.from('steward suite stdout: café ✓\nno newline at the end', 'utf8');
    const errB = Buffer.from([0x73, 0x74, 0x65, 0x77, 0x0a, 0x00, 0xff, 0x7f]);
    const commandA = await gate(fx, 'gA', { hold: true });
    const commandB = await gate(fx, 'gB', { hold: true, stdout: outB, stderr: errB, exitCode: 3 });
    const commandC = await gate(fx, 'gC', { hold: true });
    const runA = gateRun(fx.worktree, { workItem: 'WI-0001', agent: 'run-a', command: commandA });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const runB = gateRun(fx.main, { workItem: 'steward', agent: 'sdlc-steward', command: commandB });
    await waitFor('the gate-start event of the steward run', startLogged(fx, 'sdlc-steward'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'the steward gate waits while gate A runs').toBeUndefined();
    await release(fx, 'gA');
    await waitFor('the steward gate to start', gateStarted(fx, 'gB'));
    const runC = gateRun(fx.worktree, { workItem: 'WI-0001', agent: 'run-c', command: commandC });
    await waitFor('the gate-start event of run C', startLogged(fx, 'run-c'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gC', 'start'), 'gate C waits while the steward gate runs').toBeUndefined();
    await release(fx, 'gB');
    const resultB = await runB.done;
    await release(fx, 'gC');
    const [resultA, resultC] = await Promise.all([runA.done, runC.done]);

    expect([resultA.code, resultC.code], 'runs A and C exit 0').toEqual([0, 0]);
    expect(resultB.code, 'the steward run exits with its gate\'s code').toBe(3);
    expect(resultB.stdout.equals(outB), `the steward run stdout is the gate's bytes: ${JSON.stringify(resultB.stdout.toString('latin1'))}`).toBe(true);
    expect(resultB.stderr.equals(errB), `the steward run stderr is the gate's bytes: ${JSON.stringify(resultB.stderr.toString('latin1'))}`).toBe(true);
    expect(await startCount(fx, 'gB'), 'the steward gate started once').toBe(1);
    const gA = (await gateRecord(fx, 'gA', 'end'))!;
    const gB = await bothRecords(fx, 'gB');
    const gC = (await gateRecord(fx, 'gC', 'start'))!;
    expect(gB.start.at, 'the steward gate starts no earlier than gate A ended').toBeGreaterThanOrEqual(gA.at);
    expect(gC.at, 'gate C starts no earlier than the steward gate ended').toBeGreaterThanOrEqual(gB.end.at);

    const { start, ends } = await runEvents(fx, 'sdlc-steward');
    expect(start, 'the steward gate-start').toMatchObject({ workItemId: 'steward', agent: 'sdlc-steward', command: commandB });
    expect(typeof start.runId === 'string' && start.runId.length > 0, 'the steward runId').toBe(true);
    expect(ends, 'one steward gate-end event').toHaveLength(1);
    expect(ends[0], 'the steward gate-end').toMatchObject({ runId: start.runId, workItemId: 'steward', agent: 'sdlc-steward', command: commandB, exitCode: 3 });
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0247-10000000_TC-OTHER-VALUE-REFUSED
  it('WI-0247-10000000_TC-OTHER-VALUE-REFUSED still refuses a --work-item value that is neither a work-item identifier nor steward, before any command starts', async () => {
    const fx = await fixture({ gateConcurrency: 1 });
    const command = await gate(fx, 'marker');
    const result = await gateRun(fx.main, { workItem: 'stewards', agent: 'sdlc-steward', command }).done;
    expect(result.code, 'exit code').toBe(1);
    expect(result.stdout.toString('utf8'), 'nothing on stdout').toBe('');
    const stderr = result.stderr.toString('utf8');
    expect(stderr.trimEnd().split('\n'), 'one stderr line').toHaveLength(1);
    expect(stderr, 'the line names the value as not a work-item identifier').toContain('"stewards" is not a work-item identifier');
    expect(existsSync(join(fx.coordination, 'marker.start')), 'no command started').toBe(false);
    expect(await gateEvents(fx), 'no gate event logged').toEqual([]);
  }, TEST_TIMEOUT_MS);
});

// WI-0228: `STATE primary-gates` runs its gates only while it holds one of the same `gateConcurrency` turns
// as `gate-run`. The primary-gates process is started like a gate-run, from the main checkout, with a
// temporary directory of its own inside the fixture, and its gates are the fake gates of the configuration.

interface PrimaryResult {
  readonly branch: string;
  readonly commit: string;
  readonly passed: boolean;
  readonly gates: readonly { readonly command: string; readonly passed: boolean; readonly exitCode: number | null; readonly summary: string | null }[];
  readonly at: string;
}

/** Starts `primary-gates` in the main checkout of the fixture, in its own process group. */
async function primaryGates(fx: Fixture): Promise<Run> {
  const scratch = join(dirname(fx.coordination), 'primary-tmp');
  await mkdir(scratch, { recursive: true });
  const spawnedAt = Date.now();
  const child = spawn(process.execPath, [stateScript, 'primary-gates'], { cwd: fx.main, env: { ...gitEnvironment, TMPDIR: scratch }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const done = new Promise<RunResult>((resolveRun, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolveRun({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), spawnedAt, exitedAt: Date.now() }));
  });
  return { child, done };
}

/** The file of the gate-turns directory named with `pid`, if the process has taken a turn. */
async function turnOf(fx: Fixture, pid: number): Promise<boolean> {
  try {
    return (await readdir(join(fx.main, '.git', 'sdlc-orchestrator', 'gate-turns'))).some((name) => name.startsWith(`${pid}-`));
  } catch {
    return false;
  }
}

async function allEvents(fx: Fixture): Promise<(GateEvent & Record<string, unknown>)[]> {
  if (!existsSync(fx.events)) return [];
  return (await readFile(fx.events, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as GateEvent & Record<string, unknown>);
}

/** What `primary-gates-show` prints for the fixture: the recorded result and the master tip. */
async function recordedPrimaryResult(fx: Fixture): Promise<{ readonly tip: string; readonly result: PrimaryResult }> {
  const shown = JSON.parse((await execFileAsync(process.execPath, [stateScript, 'primary-gates-show'], { cwd: fx.main, encoding: 'utf8', env: gitEnvironment })).stdout) as { tip: string; result: PrimaryResult };
  return shown;
}

async function bothRecords(fx: Fixture, name: string): Promise<{ readonly start: GateRecord; readonly end: GateRecord }> {
  return { start: (await gateRecord(fx, name, 'start'))!, end: (await gateRecord(fx, name, 'end'))! };
}

describe('STATE primary-gates', () => {
  // SDLC-TEST-CASE: WI-0228-10000000_TC-WAITS-FOR-GATE-RUN
  it('WI-0228-10000000_TC-WAITS-FOR-GATE-RUN waits for the turn a gate-run in another worktree holds, then runs every gate and records its result as before', async () => {
    const fx = await fixture({});
    const commands = [await gate(fx, 'p1'), await gate(fx, 'p2')];
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 1, gates: commands })}\n`);
    const runA = gateRun(fx.worktree, { workItem: 'WI-0001', agent: 'run-a', command: await gate(fx, 'gA', { hold: true }) });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const primary = await primaryGates(fx);
    await waitFor('the turn file of primary-gates', () => turnOf(fx, primary.child.pid!));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'p1', 'start'), 'the first primary gate waits while gate A runs').toBeUndefined();
    expect(await gateRecord(fx, 'p2', 'start'), 'the second primary gate waits while gate A runs').toBeUndefined();
    await release(fx, 'gA');
    const [resultPrimary, resultA] = await Promise.all([primary.done, runA.done]);
    expect(resultA.code, 'gate-run A exits 0').toBe(0);
    expect(resultPrimary.code, `primary-gates exits 0 (stderr: ${resultPrimary.stderr.toString('utf8')})`).toBe(0);

    const a = await bothRecords(fx, 'gA');
    const p1 = await bothRecords(fx, 'p1');
    const p2 = await bothRecords(fx, 'p2');
    expect(await startCount(fx, 'p1'), 'the first primary gate ran once').toBe(1);
    expect(await startCount(fx, 'p2'), 'the second primary gate ran once').toBe(1);
    expect(p1.start.at, 'the first primary gate starts no earlier than gate A ended').toBeGreaterThanOrEqual(a.end.at);
    expect(p2.start.at, 'the gates run in order').toBeGreaterThanOrEqual(p1.end.at);

    const printed = JSON.parse(resultPrimary.stdout.toString('utf8')) as PrimaryResult;
    const { tip, result } = await recordedPrimaryResult(fx);
    expect(printed, 'the printed result is the recorded one').toEqual(result);
    expect(Object.keys(printed).sort(), 'result keys').toEqual(['at', 'branch', 'commit', 'gates', 'passed']);
    expect(printed).toMatchObject({ branch: 'master', commit: tip, passed: true });
    expect(printed.gates.map((entry) => entry.command), 'gates in order').toEqual(commands);
    for (const entry of printed.gates) {
      expect(Object.keys(entry).sort(), 'gate keys').toEqual(['command', 'exitCode', 'passed', 'summary']);
      expect(entry, 'passing gate').toMatchObject({ passed: true, exitCode: 0, summary: null });
    }
    const events = await allEvents(fx);
    expect(events.map((event) => event.type).sort(), 'events').toEqual(['gate-end', 'gate-start', 'primary-gates']);
    expect(events.filter((event) => event.type === 'primary-gates')).toEqual([expect.objectContaining({ branch: 'master', commit: tip, passed: true, failing: [] })]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0228-10000000_TC-HOLDS-TURN-AGAINST-GATE-RUN
  it('WI-0228-10000000_TC-HOLDS-TURN-AGAINST-GATE-RUN makes a gate-run in another worktree wait while a gate of primary-gates runs, and the gates never run together', async () => {
    const fx = await fixture({});
    const commands = [await gate(fx, 'p1', { hold: true }), await gate(fx, 'p2', { hold: true })];
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 1, gates: commands })}\n`);
    const primary = await primaryGates(fx);
    await waitFor('the first primary gate to start', gateStarted(fx, 'p1'));
    const runB = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-b', command: await gate(fx, 'gB', { hold: true }) });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'gate B waits while the first primary gate runs').toBeUndefined();
    await release(fx, 'p1');

    // Exactly one of the second primary gate and gate B starts, and the other waits for it.
    const started = async (name: string) => (await gateRecord(fx, name, 'start')) !== undefined;
    await waitFor('the second primary gate or gate B to start', async () => (await started('p2')) || (await started('gB')));
    await watchWaiting(fx);
    const first = (await started('p2')) ? 'p2' : 'gB';
    const second = first === 'p2' ? 'gB' : 'p2';
    expect(await started(second), `${second} waits while ${first} runs`).toBe(false);
    await release(fx, first);
    await waitFor(`${second} to start`, gateStarted(fx, second));
    await release(fx, second);
    const [resultPrimary, resultB] = await Promise.all([primary.done, runB.done]);
    expect([resultPrimary.code, resultB.code], 'primary-gates and gate-run B exit 0').toEqual([0, 0]);

    const records = await Promise.all(['p1', 'p2', 'gB'].map(async (name) => ({ name, ...(await bothRecords(fx, name)), count: await startCount(fx, name) })));
    expect(records.map((record) => record.count), 'each gate ran once').toEqual([1, 1, 1]);
    const [p1, , gB] = records;
    expect(gB.start.at, 'gate B starts no earlier than the first primary gate ended').toBeGreaterThanOrEqual(p1.end.at);
    for (const one of records) {
      for (const other of records) {
        if (one === other) continue;
        const overlap = one.start.at < other.end.at && other.start.at < one.end.at;
        expect(overlap, `${one.name} and ${other.name} do not run together`).toBe(false);
      }
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0228-10000000_TC-DEFAULT-LIMIT-SHARED
  it('WI-0228-10000000_TC-DEFAULT-LIMIT-SHARED runs a primary gate beside one gate-run under the default limit of 2, and makes a second gate-run wait for one of them', async () => {
    const fx = await fixture({});
    // The configuration sets the gate list and not gateConcurrency, so the default limit applies.
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gates: [await gate(fx, 'p1', { hold: true })] })}\n`);
    const runA = gateRun(fx.worktree, { workItem: 'WI-0001', agent: 'run-a', command: await gate(fx, 'gA', { hold: true }) });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const primary = await primaryGates(fx);
    // A limit of 1 would time out here: the primary gate starts while gate A runs.
    await waitFor('the primary gate to start beside gate A', gateStarted(fx, 'p1'));
    expect(await gateRecord(fx, 'gA', 'end'), 'gate A still runs').toBeUndefined();
    const runC = gateRun(fx.main, { workItem: 'WI-0003', agent: 'run-c', command: await gate(fx, 'gC') });
    await waitFor('the gate-start event of run C', startLogged(fx, 'run-c'));
    await watchWaiting(fx, 3);
    expect(await gateRecord(fx, 'gC', 'start'), 'gate C waits while two gates run').toBeUndefined();
    await release(fx, 'gA');
    const resultA = await runA.done;
    await release(fx, 'p1');
    const [resultPrimary, resultC] = await Promise.all([primary.done, runC.done]);
    expect([resultPrimary.code, resultA.code, resultC.code], 'primary-gates, gate-run A and gate-run C exit 0').toEqual([0, 0, 0]);

    const records = await Promise.all(['gA', 'p1', 'gC'].map(async (name) => bothRecords(fx, name)));
    const [a, p1, c] = records;
    expect(c.start.at, 'gate C starts no earlier than the first of the two ended').toBeGreaterThanOrEqual(Math.min(a.end.at, p1.end.at));
    for (const instant of records.map((record) => record.start.at)) {
      const running = records.filter((record) => record.start.at <= instant && instant < record.end.at).length;
      expect(running, `gates running at ${instant}`).toBeLessThanOrEqual(2);
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0228-10000000_TC-FAILING-GATE-FREES-TURN
  it('WI-0228-10000000_TC-FAILING-GATE-FREES-TURN frees the turn of a failing primary gate for a waiting gate-run and records the gate with its exit code and summary as before', async () => {
    const fx = await fixture({});
    const output = Buffer.from('first line\nsecond line\nthe distinct last line\n', 'utf8');
    const command = await gate(fx, 'p1', { hold: true, stdout: output, exitCode: 7 });
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 1, gates: [command] })}\n`);
    const primary = await primaryGates(fx);
    await waitFor('the primary gate to start', gateStarted(fx, 'p1'));
    const runB = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-b', command: await gate(fx, 'gB') });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'gate B waits while the primary gate runs').toBeUndefined();
    await release(fx, 'p1');
    const [resultPrimary, resultB] = await Promise.all([primary.done, runB.done]);
    expect(resultB.code, 'gate-run B exits 0').toBe(0);
    expect(resultPrimary.code, 'primary-gates exits 3').toBe(3);
    expect((await gateRecord(fx, 'gB', 'start'))!.at, 'gate B starts no earlier than the primary gate ended').toBeGreaterThanOrEqual((await gateRecord(fx, 'p1', 'end'))!.at);

    const printed = JSON.parse(resultPrimary.stdout.toString('utf8')) as PrimaryResult;
    const { result } = await recordedPrimaryResult(fx);
    expect(printed, 'the printed result is the recorded one').toEqual(result);
    expect(Object.keys(printed).sort(), 'result keys').toEqual(['at', 'branch', 'commit', 'gates', 'passed']);
    expect(printed.passed).toBe(false);
    expect(printed.gates).toHaveLength(1);
    expect(printed.gates[0]).toMatchObject({ command, passed: false, exitCode: 7 });
    expect(printed.gates[0].summary, 'summary holds the last line of the output').toContain('the distinct last line');
    const events = await allEvents(fx);
    expect(events.map((event) => event.type).sort(), 'events').toEqual(['gate-end', 'gate-start', 'primary-gates']);
    expect(events.filter((event) => event.type === 'primary-gates')).toEqual([expect.objectContaining({ passed: false, failing: [command] })]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0228-10000000_TC-RUNNER-KILLED
  it('WI-0228-10000000_TC-RUNNER-KILLED frees the turn of a primary-gates process killed with SIGKILL for a waiting gate-run', async () => {
    const fx = await fixture({});
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 1, gates: [await gate(fx, 'p1', { hold: true })] })}\n`);
    const primary = await primaryGates(fx);
    await waitFor('the primary gate to start', gateStarted(fx, 'p1'));
    const runB = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-b', command: await gate(fx, 'gB') });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'gate B waits while primary-gates holds the turn').toBeUndefined();

    const killedAt = Date.now();
    // primary-gates leads its own process group: one SIGKILL ends it and its gate together.
    process.kill(-primary.child.pid!, 'SIGKILL');
    const resultPrimary = await primary.done;
    expect(resultPrimary.signal, 'primary-gates was killed').toBe('SIGKILL');
    const resultB = await runB.done;
    expect(resultB.code, 'gate-run B exits 0').toBe(0);
    expect((await gateRecord(fx, 'gB', 'start'))!.at, 'gate B starts after the kill').toBeGreaterThanOrEqual(killedAt);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0273-10000000_TC-VERIFY-GATE-TURNS
  it('WI-0273-10000000_TC-VERIFY-GATE-TURNS with gateConcurrency 1 a verification, bisect probes included, starts no gate while a gate-run holds the turn', async () => {
    const fx = await fixture({});
    const commands = [await gate(fx, 'v1'), 'test ! -e bad.flag'];
    await writeFile(join(fx.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 1, gates: commands })}\n`);
    // A passing result at G, then two merges, the second of which makes the second gate fail: the verification bisects.
    const scratch = join(dirname(fx.coordination), 'primary-tmp');
    await mkdir(scratch, { recursive: true });
    const env = { ...gitEnvironment, TMPDIR: scratch };
    expect((await (await primaryGates(fx)).done).code, 'the passing result at G').toBe(0);
    const merge = async (name: string, file: string): Promise<string> => {
      await git(fx.main, ['switch', '--quiet', '-c', name, 'master']);
      await writeFile(join(fx.main, file), `${name}\n`);
      await git(fx.main, ['add', '--', file]);
      await git(fx.main, ['commit', '--quiet', '--no-verify', '-m', name]);
      await git(fx.main, ['switch', '--quiet', 'master']);
      await git(fx.main, ['merge', '--quiet', '--no-ff', '-m', `Merge ${name}`, name]);
      return git(fx.main, ['rev-parse', 'master']);
    };
    await merge('m1', 'm1.txt');
    const secondMerge = await merge('m2', 'bad.flag');
    const startsBefore = await startCount(fx, 'v1');
    expect(startsBefore, 'the run at G').toBe(1);

    const holder = gateRun(fx.worktree, { workItem: 'WI-0001', agent: 'holder', command: await gate(fx, 'gA', { hold: true }) });
    await waitFor('gate A to start', gateStarted(fx, 'gA'));
    const verify = await execFileAsync(process.execPath, [stateScript, 'primary-gates-verify'], { cwd: fx.main, encoding: 'utf8', env });
    expect(JSON.parse(verify.stdout), 'primary-gates-verify returns while the gate-run holds the only turn').toMatchObject({ branch: 'master', commit: secondMerge, started: true });
    await watchWaiting(fx);
    expect(await startCount(fx, 'v1'), 'no verification gate starts while gate A runs').toBe(startsBefore);
    expect(await gateRecord(fx, 'gA', 'end'), 'gate A still runs').toBeUndefined();

    await release(fx, 'gA');
    const resultA = await holder.done;
    expect(resultA.code, 'gate-run exits 0').toBe(0);
    await waitFor('the verification to end', async () => (await allEvents(fx)).some((event) => event.type === 'primary-gates-verify' && event.phase === 'end'));
    const a = await bothRecords(fx, 'gA');
    const last = (await gateRecord(fx, 'v1', 'start'))!;
    expect(last.at, 'the verification starts its gates no earlier than gate A ended').toBeGreaterThanOrEqual(a.end.at);
    expect((await startCount(fx, 'v1')) - startsBefore, 'the first gate ran at the tip and in a bisect probe').toBeGreaterThan(1);
    const checked = JSON.parse((await execFileAsync(process.execPath, [stateScript, 'primary-gates-check'], { cwd: fx.main, encoding: 'utf8', env }).catch((error: { stdout: string }) => error)).stdout) as { signal: { tip: string; firstBadMerge: string } | null };
    expect(checked.signal, 'the signal names the second merge').toMatchObject({ tip: secondMerge, firstBadMerge: secondMerge });
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0273-10000000_TC-PROBE-HOLDS-TURN
  it('WI-0273-10000000_TC-PROBE-HOLDS-TURN with gateConcurrency 1 a bisect probe holds the turn while its gate runs, so a gate-run waits until the probe ends', async () => {
    const fx = await fixture({});
    const config = join(fx.main, '.git', 'sdlc-orchestrator', 'config.json');
    // A passing result at G with a gate that passes everywhere.
    await writeFile(config, `${JSON.stringify({ gateConcurrency: 1, gates: ['test ! -e bad.flag'] })}\n`);
    const scratch = join(dirname(fx.coordination), 'primary-tmp');
    await mkdir(scratch, { recursive: true });
    const env = { ...gitEnvironment, TMPDIR: scratch };
    expect((await (await primaryGates(fx)).done).code, 'the passing result at G').toBe(0);
    const merge = async (name: string, file: string): Promise<string> => {
      await git(fx.main, ['switch', '--quiet', '-c', name, 'master']);
      await writeFile(join(fx.main, file), `${name}\n`);
      await git(fx.main, ['add', '--', file]);
      await git(fx.main, ['commit', '--quiet', '--no-verify', '-m', name]);
      await git(fx.main, ['switch', '--quiet', 'master']);
      await git(fx.main, ['merge', '--quiet', '--no-ff', '-m', `Merge ${name}`, name]);
      return git(fx.main, ['rev-parse', 'master']);
    };
    await merge('m1', 'm1.txt');
    const secondMerge = await merge('m2', 'bad.flag');
    // The first gate holds only where bad.flag does not exist: at the tip it passes at once, and in the one bisect probe (the first merge) it holds.
    const holding = await gate(fx, 'probe', { hold: true });
    await writeFile(config, `${JSON.stringify({ gateConcurrency: 1, gates: [`test -e bad.flag || ${holding}`, 'test ! -e bad.flag'] })}\n`);

    const verify = await execFileAsync(process.execPath, [stateScript, 'primary-gates-verify'], { cwd: fx.main, encoding: 'utf8', env });
    expect(JSON.parse(verify.stdout), 'primary-gates-verify returns at once').toMatchObject({ branch: 'master', commit: secondMerge, started: true });
    await waitFor('the gate of the bisect probe to start', gateStarted(fx, 'probe'));
    const runB = gateRun(fx.worktree, { workItem: 'WI-0002', agent: 'run-b', command: await gate(fx, 'gB') });
    await waitFor('the gate-start event of run B', startLogged(fx, 'run-b'));
    await watchWaiting(fx);
    expect(await gateRecord(fx, 'gB', 'start'), 'gate B waits while the probe holds the turn').toBeUndefined();
    expect(await gateRecord(fx, 'probe', 'end'), 'the probe gate still runs').toBeUndefined();

    await release(fx, 'probe');
    expect((await runB.done).code, 'gate-run B exits 0').toBe(0);
    expect((await gateRecord(fx, 'gB', 'start'))!.at, 'gate B starts no earlier than the probe gate ended').toBeGreaterThanOrEqual((await gateRecord(fx, 'probe', 'end'))!.at);
    await waitFor('the verification to end', async () => (await allEvents(fx)).some((event) => event.type === 'primary-gates-verify' && event.phase === 'end'));
    expect(await startCount(fx, 'probe'), 'the holding gate ran once, in the probe').toBe(1);
    const checked = JSON.parse((await execFileAsync(process.execPath, [stateScript, 'primary-gates-check'], { cwd: fx.main, encoding: 'utf8', env }).catch((error: { stdout: string }) => error)).stdout) as { signal: { tip: string; firstBadMerge: string } | null };
    expect(checked.signal, 'the signal names the second merge').toMatchObject({ tip: secondMerge, firstBadMerge: secondMerge });
  }, TEST_TIMEOUT_MS);
});
