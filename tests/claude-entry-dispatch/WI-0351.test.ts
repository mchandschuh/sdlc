/**
 * Tests of WI-0351: `STATE gate-run` with several `--command` options runs them as one sequence under one gate turn with
 * one pair of gate events per command, a waiting run of the work item a held integrator lock names takes the next free
 * turn, and `gate-wait` follows both.
 *
 * Every test starts the state script of this checkout as child processes in a temporary repository (a main checkout and a
 * linked worktree), with a temporary HOME and sdlc home. The effective configuration, the event log, the locks and the
 * turn files live in that repository's own Git common directory, and the commands are small node scripts that
 * coordinate with the test through files: they hold until the test releases them, so no test loads the host. The fixture
 * follows the one of tests/claude-entry-dispatch/WI-0313.test.ts, whose helpers are file-local there.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { childEnvironment, cleanupTemporaryDirectories, git, scripts, sdlcCheckoutRoot, trackTemporaryDirectory } from '../support/claude-entry-dispatch.js';
import { sleep, waitFor } from '../support/primary-gates.js';

const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');

// Generous: every test starts several node processes, and the suite may run on a loaded host.
const TEST_TIMEOUT_MS = 90_000;
const WAIT_TIMEOUT_MS = 30_000;
// How long a waiting run is watched, from the moment it has its place in the queue, before the run ahead of it is
// released: more than two of its looks at the queue (GATE_TURN_POLL_MS is 100). Only a broken rule can make a command
// start inside it, so a slow host can let such a defect pass unnoticed but never fails a correct run.
const HOLD_MS = 300;

/** Every run leads its own process group, so one SIGKILL ends the state script and its command together. */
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
  await cleanupTemporaryDirectories();
});

/**
 * The fake command: `node command.mjs <coordination> <name>`. It reads <name>.spec.json, records its start (time and
 * working directory) and counts its starts, holds until <name>.release exists when the spec says so, or for `runMs`,
 * writes the spec's stdout and stderr bytes, records its end, and exits with the spec's code or kills itself with the
 * spec's signal. With `ignoreSigterm` it survives SIGTERM, records that it arrived, and ends as the spec says.
 */
const COMMAND_SOURCE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [coordination, name] = process.argv.slice(2);
const file = (suffix) => join(coordination, name + suffix);
const spec = JSON.parse(readFileSync(file('.spec.json'), 'utf8'));
if (spec.ignoreSigterm) process.on('SIGTERM', () => writeFileSync(file('.signalled'), ''));
appendFileSync(file('.count'), 'x');
writeFileSync(file('.start'), JSON.stringify({ at: Date.now(), cwd: process.cwd() }));
const finish = () => {
  if (spec.stdout) process.stdout.write(Buffer.from(spec.stdout, 'base64'));
  if (spec.stderr) process.stderr.write(Buffer.from(spec.stderr, 'base64'));
  writeFileSync(file('.end'), JSON.stringify({ at: Date.now() }));
  const exit = () => (spec.signal ? process.kill(process.pid, spec.signal) : process.exit(spec.exitCode ?? 0));
  if (process.stdout.writableLength === 0 && process.stderr.writableLength === 0) exit();
  else setTimeout(exit, 50);
};
if (!spec.hold) setTimeout(finish, spec.runMs ?? 0);
else {
  const timer = setInterval(() => {
    // A command the test left behind ends once its temporary directory is removed.
    if (!existsSync(coordination)) process.exit(1);
    if (existsSync(file('.release'))) {
      clearInterval(timer);
      finish();
    }
  }, 20);
}
`;

interface Fixture {
  readonly base: string;
  readonly main: string;
  readonly worktree: string;
  /** Start, end, count and release files of the fake commands. */
  readonly coordination: string;
  readonly commandScript: string;
  readonly state: string;
  readonly events: string;
  readonly environment: NodeJS.ProcessEnv;
}

/** A repository with a main checkout and a linked worktree, `gateConcurrency` as given, and the fake command. */
async function loadFixture(gateConcurrency: number): Promise<Fixture> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-gate-sequence-'))));
  const main = join(base, 'main');
  const worktree = join(base, 'worktree');
  const coordination = join(base, 'coordination');
  const home = join(base, 'home');
  const sdlcHome = join(base, 'sdlc-home');
  for (const directory of [main, coordination, home, sdlcHome]) await mkdir(directory, { recursive: true });
  await git(main, ['init', '--quiet', '--initial-branch=master']);
  await writeFile(join(main, 'README.md'), 'gate-run sequence fixture\n');
  await git(main, ['add', 'README.md']);
  await git(main, ['-c', 'user.name=gate-run tests', '-c', 'user.email=gate-run-tests@example.invalid', 'commit', '--quiet', '--no-verify', '-m', 'fixture']);
  await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-branch', worktree]);
  const state = join(main, '.git', 'sdlc-orchestrator');
  // Always written: without it the state script would read the live orchestrator configuration.
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'config.json'), `${JSON.stringify({ gateConcurrency })}\n`);
  const commandScript = join(base, 'command.mjs');
  await writeFile(commandScript, COMMAND_SOURCE);
  return { base, main, worktree, coordination, commandScript, state, events: join(state, 'events.jsonl'), environment: childEnvironment(home, sdlcHome) };
}

interface CommandSpec {
  readonly hold?: boolean;
  readonly runMs?: number;
  readonly exitCode?: number;
  readonly signal?: NodeJS.Signals;
  readonly ignoreSigterm?: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** Writes the command's spec and returns the command line that runs it. */
async function command(fx: Fixture, name: string, spec: CommandSpec = {}): Promise<string> {
  const encode = (text: string | undefined) => (text === undefined ? undefined : Buffer.from(text).toString('base64'));
  await writeFile(join(fx.coordination, `${name}.spec.json`), JSON.stringify({ ...spec, stdout: encode(spec.stdout), stderr: encode(spec.stderr) }));
  return `node '${fx.commandScript}' '${fx.coordination}' ${name}`;
}

interface Mark {
  readonly at: number;
  readonly cwd?: string;
}

async function record(fx: Fixture, name: string, kind: 'start' | 'end'): Promise<Mark | undefined> {
  try {
    return JSON.parse(await readFile(join(fx.coordination, `${name}.${kind}`), 'utf8')) as Mark;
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

const release = (fx: Fixture, name: string) => writeFile(join(fx.coordination, `${name}.release`), '');

const started = (fx: Fixture, name: string) => waitFor(`the command ${name} to start`, async () => (await record(fx, name, 'start')) !== undefined, WAIT_TIMEOUT_MS);

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Run {
  readonly child: ChildProcess;
  readonly done: Promise<RunResult>;
  settled(): boolean;
}

/** Starts the state script with `args` in `cwd`, in a process group of its own. */
function startState(fx: Fixture, args: readonly string[], cwd = fx.main): Run {
  const child = spawn(process.execPath, [stateScript, ...args], { cwd, env: fx.environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  let settled = false;
  const done = new Promise<RunResult>((resolveRun, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      settled = true;
      resolveRun({ code, stdout, stderr });
    });
  });
  return { child, done, settled: () => settled };
}

/** `gate-run` (or `load-run`) of `workItem` as `agent`, with one `--command` for each of `commands`. */
function startRun(fx: Fixture, workItem: string, agent: string, commands: readonly string[], options: { readonly kind?: 'gate-run' | 'load-run'; readonly cwd?: string } = {}): Run {
  const args = [options.kind ?? 'gate-run', '--work-item', workItem, '--agent', agent, ...commands.flatMap((line) => ['--command', line])];
  return startState(fx, args, options.cwd ?? fx.main);
}

async function takeIntegratorLock(fx: Fixture, extra: readonly string[]): Promise<void> {
  const result = await startState(fx, ['lock', '--name', 'integrator', ...extra]).done;
  expect(result.code, `the integrator lock is taken (stderr: ${result.stderr})`).toBe(0);
}

const LOCK_FOR_WI_0001 = ['--owner', 'sdlc-integrator', '--work-item', 'WI-0001'];

interface LoggedEvent {
  readonly type: string;
  readonly runId?: string;
  readonly workItemId?: string;
  readonly agent?: string;
  readonly command?: string;
  readonly waitMs?: number;
  readonly runMs?: number;
  readonly exitCode?: number;
  readonly turn?: boolean;
}

/** The gate events of the fixture's log, those of `agent` when it is given. */
async function events(fx: Fixture, agent?: string): Promise<LoggedEvent[]> {
  if (!existsSync(fx.events)) return [];
  return (await readFile(fx.events, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LoggedEvent)
    .filter((event) => /^gate-(?:start|end)$/u.test(event.type) && (agent === undefined || event.agent === agent));
}

/** The turn files with a ticket: the runs that wait for a turn or hold one. */
async function ticketed(fx: Fixture): Promise<number> {
  const directory = join(fx.state, 'gate-turns');
  try {
    const contents = await Promise.all((await readdir(directory)).map((name) => readFile(join(directory, name), 'utf8').catch(() => '')));
    return contents.filter((content) => content !== '').length;
  } catch {
    return 0;
  }
}

const queued = (fx: Fixture, runs: number) => waitFor(`${runs} runs in the queue`, async () => (await ticketed(fx)) === runs, WAIT_TIMEOUT_MS);

/** Waits until `runs` runs have their place in the queue, then watches the queue for HOLD_MS. */
async function watchQueue(fx: Fixture, runs: number): Promise<void> {
  await queued(fx, runs);
  await sleep(HOLD_MS);
}

/** Expects that the command `later` started no earlier than the command `earlier` ended. */
async function expectAfter(fx: Fixture, later: string, earlier: string): Promise<void> {
  const start = await record(fx, later, 'start');
  const end = await record(fx, earlier, 'end');
  expect(start, `${later} started`).toBeDefined();
  expect(end, `${earlier} ended`).toBeDefined();
  expect(start!.at, `${later} starts no earlier than ${earlier} ended`).toBeGreaterThanOrEqual(end!.at);
}

const codes = async (...runs: Run[]) => (await Promise.all(runs.map((run) => run.done))).map((result) => result.code);

interface GateWaitEntry {
  readonly command: string;
  readonly state: string;
  readonly exitCode: number | null;
  readonly waitMs: number | null;
  readonly runMs: number | null;
}

function entries(result: RunResult): GateWaitEntry[] {
  return (JSON.parse(result.stdout) as { runs: GateWaitEntry[] }).runs;
}

const gateWait = (fx: Fixture, workItem: string, agent: string, extra: readonly string[] = []) =>
  startState(fx, ['gate-wait', '--work-item', workItem, '--agent', agent, ...extra]);

/**
 * With `gateConcurrency` 1 and an integrator lock that names WI-0001 (taken with `lockOptions`): a run of WI-0002 runs R,
 * a run of WI-0003 waits with W, and a run of WI-0001, started after it, waits with P. All three commands hold.
 */
async function integratorArrangement(fx: Fixture, lockOptions: readonly string[]): Promise<{ readonly first: Run; readonly waiting: Run; readonly integrator: Run }> {
  await takeIntegratorLock(fx, lockOptions);
  const first = startRun(fx, 'WI-0002', 'run-first', [await command(fx, 'R', { hold: true, exitCode: 2 })], { cwd: fx.worktree });
  await started(fx, 'R');
  const waiting = startRun(fx, 'WI-0003', 'run-waiting', [await command(fx, 'W', { hold: true, exitCode: 3 })]);
  await queued(fx, 2);
  const integrator = startRun(fx, 'WI-0001', 'run-integrator', [await command(fx, 'P', { hold: true, exitCode: 4 })]);
  await watchQueue(fx, 3);
  return { first, waiting, integrator };
}

describe('STATE gate-run with a sequence of commands (WI-0351)', { timeout: TEST_TIMEOUT_MS }, () => {
  // SDLC-TEST-CASE: WI-0351-10000000_TC-SEQUENCE-ONE-TURN
  it('WI-0351-10000000_TC-SEQUENCE-ONE-TURN runs three commands in order under one turn, passes their output through and exits 0', async () => {
    const fx = await loadFixture(1);
    const commands = [
      await command(fx, 'A', { hold: true, stdout: 'out A\n', stderr: 'err A\n' }),
      await command(fx, 'B', { hold: true, stdout: 'out B\n', stderr: 'err B\n' }),
      await command(fx, 'C', { stdout: 'out C', stderr: 'err C' }),
    ];
    const sequence = startRun(fx, 'WI-0001', 'run-sequence', commands);
    await started(fx, 'A');
    const other = startRun(fx, 'WI-0002', 'run-other', [await command(fx, 'X', { exitCode: 5 })], { cwd: fx.worktree });
    await queued(fx, 2);
    await release(fx, 'A');
    await started(fx, 'B');
    await sleep(HOLD_MS);
    expect(await record(fx, 'X', 'start'), 'the waiting run does not get the turn between two commands').toBeUndefined();
    expect(await record(fx, 'C', 'start'), 'C does not start before B has ended').toBeUndefined();
    await release(fx, 'B');
    const [result, otherResult] = await Promise.all([sequence.done, other.done]);

    expect(result.code).toBe(0);
    expect(otherResult.code, 'the exit code of X').toBe(5);
    expect(result.stdout, 'the bytes of A, B and C in order, nothing added').toBe('out A\nout B\nout C');
    expect(result.stderr).toBe('err A\nerr B\nerr C');
    for (const name of ['A', 'B', 'C']) {
      expect(await startCount(fx, name), `${name} ran once`).toBe(1);
      expect((await record(fx, name, 'start'))?.cwd, `${name} ran where gate-run was started`).toBe(fx.main);
    }
    await expectAfter(fx, 'B', 'A');
    await expectAfter(fx, 'C', 'B');
    await expectAfter(fx, 'X', 'C');
    expect(await readdir(join(fx.state, 'gate-turns')), 'no turn file is left').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-SEQUENCE-STOPS-AT-FAILURE
  it('WI-0351-10000000_TC-SEQUENCE-STOPS-AT-FAILURE stops at the first command that fails or is ended by a signal, exits with its status and frees the turn', async () => {
    const fx = await loadFixture(1);
    const sequence = startRun(fx, 'WI-0001', 'run-sequence', [
      await command(fx, 'A'), await command(fx, 'B', { hold: true, exitCode: 7 }), await command(fx, 'C'),
    ]);
    await started(fx, 'B');
    const other = startRun(fx, 'WI-0002', 'run-other', [await command(fx, 'X', { exitCode: 5 })], { cwd: fx.worktree });
    await queued(fx, 2);
    await release(fx, 'B');
    expect(await codes(sequence, other)).toEqual([7, 5]);
    expect(await startCount(fx, 'C'), 'C never starts').toBe(0);
    await expectAfter(fx, 'X', 'B');

    const killed = startRun(fx, 'WI-0001', 'run-killed', [
      await command(fx, 'A2'), await command(fx, 'B2', { signal: 'SIGKILL' }), await command(fx, 'C2'),
    ]);
    expect((await killed.done).code, '128 plus the number of the signal that ended B').toBe(137);
    expect(await startCount(fx, 'C2'), 'C never starts').toBe(0);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-EMPTY-COMMAND-REFUSED
  it('WI-0351-10000000_TC-EMPTY-COMMAND-REFUSED refuses an empty command among others before anything starts or is logged', async () => {
    const fx = await loadFixture(1);
    const probe = await command(fx, 'M');
    for (const commands of [['', probe], [probe, '']]) {
      const result = await startRun(fx, 'WI-0001', 'run-empty', commands).done;
      expect(result.code, `exit status with ${JSON.stringify(commands.map((line) => line === ''))}`).toBe(1);
      expect(result.stderr.trimEnd().split('\n'), 'one line on standard error').toHaveLength(1);
      expect(result.stderr).toContain('--command');
    }
    expect(await startCount(fx, 'M'), 'M never starts').toBe(0);
    expect(await events(fx), 'no gate event').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-SEQUENCE-EVENTS
  it('WI-0351-10000000_TC-SEQUENCE-EVENTS logs one gate-start and one gate-end per started command, with the wait on the first only', async () => {
    const fx = await loadFixture(1);
    const blocker = startRun(fx, 'WI-0002', 'run-blocker', [await command(fx, 'blocker', { hold: true })], { cwd: fx.worktree });
    await started(fx, 'blocker');
    const commands = [await command(fx, 'A', { hold: true }), await command(fx, 'B', { runMs: 100 }), await command(fx, 'C', { runMs: 100 })];
    const invoked = Date.now();
    const sequence = startRun(fx, 'WI-0001', 'run-sequence', commands);
    await watchQueue(fx, 2);
    const whileWaiting = await events(fx, 'run-sequence');
    expect(whileWaiting.map((event) => [event.type, event.command]), 'only the gate-start of A while it waits').toEqual([['gate-start', commands[0]]]);
    await release(fx, 'blocker');
    await started(fx, 'A');
    await sleep(HOLD_MS);
    await release(fx, 'A');
    expect(await codes(sequence, blocker)).toEqual([0, 0]);
    const elapsed = Date.now() - invoked;

    const logged = await events(fx, 'run-sequence');
    expect(logged.map((event) => [event.type, event.command])).toEqual(commands.flatMap((line) => [['gate-start', line], ['gate-end', line]]));
    expect(new Set(logged.map((event) => event.runId)).size, 'one run id').toBe(1);
    for (const event of logged) {
      expect(event).toMatchObject({ workItemId: 'WI-0001' });
      expect(event.turn, 'a sequence takes a turn').toBeUndefined();
    }
    const ends = logged.filter((event) => event.type === 'gate-end');
    for (const [index, name] of ['A', 'B', 'C'].entries()) {
      const own = (await record(fx, name, 'end'))!.at - (await record(fx, name, 'start'))!.at;
      expect(ends[index].exitCode).toBe(0);
      expect(ends[index].runMs, `runMs of ${name}`).toBeGreaterThanOrEqual(own);
    }
    expect(ends[0].waitMs, 'the wait is on the first command').toBeGreaterThanOrEqual(HOLD_MS);
    expect([ends[1].waitMs, ends[2].waitMs]).toEqual([0, 0]);
    expect(ends[0].waitMs! + ends.reduce((sum, event) => sum + event.runMs!, 0), 'no runMs includes another command').toBeLessThanOrEqual(elapsed);

    const failing = [await command(fx, 'A2'), await command(fx, 'B2', { exitCode: 7 }), await command(fx, 'C2')];
    expect((await startRun(fx, 'WI-0001', 'run-failing', failing).done).code).toBe(7);
    expect((await events(fx, 'run-failing')).map((event) => [event.type, event.command, event.exitCode])).toEqual([
      ['gate-start', failing[0], undefined], ['gate-end', failing[0], 0], ['gate-start', failing[1], undefined], ['gate-end', failing[1], 7],
    ]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-INTEGRATOR-NEXT-TURN
  it('WI-0351-10000000_TC-INTEGRATOR-NEXT-TURN gives the work item a held integrator lock of any merge target names the next free turn', async () => {
    for (const lockOptions of [LOCK_FOR_WI_0001, ['--target', 'release-1', ...LOCK_FOR_WI_0001]]) {
      const fx = await loadFixture(1);
      const { first, waiting, integrator } = await integratorArrangement(fx, lockOptions);
      expect(await record(fx, 'P', 'start'), 'P does not interrupt the running command').toBeUndefined();
      await release(fx, 'R');
      await started(fx, 'P');
      await sleep(HOLD_MS);
      expect(await record(fx, 'W', 'start'), 'W does not start beside P').toBeUndefined();
      await release(fx, 'P');
      await started(fx, 'W');
      await release(fx, 'W');
      expect(await codes(first, waiting, integrator)).toEqual([2, 3, 4]);
      await expectAfter(fx, 'P', 'R');
      await expectAfter(fx, 'W', 'P');
    }
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-LIMIT-HELD
  it('WI-0351-10000000_TC-LIMIT-HELD still waits for a free turn, and racing runs never exceed gateConcurrency', async () => {
    const fx = await loadFixture(2);
    await takeIntegratorLock(fx, LOCK_FOR_WI_0001);
    const one = startRun(fx, 'WI-0002', 'run-one', [await command(fx, 'R1', { hold: true, exitCode: 2 })]);
    await started(fx, 'R1');
    const two = startRun(fx, 'WI-0003', 'run-two', [await command(fx, 'R2', { hold: true, exitCode: 3 })], { cwd: fx.worktree });
    await started(fx, 'R2');
    const waiting = startRun(fx, 'WI-0004', 'run-waiting', [await command(fx, 'W', { hold: true, exitCode: 4 })]);
    await queued(fx, 3);
    const integrator = startRun(fx, 'WI-0001', 'run-integrator', [await command(fx, 'P', { hold: true, exitCode: 5 })]);
    await watchQueue(fx, 4);
    expect([await record(fx, 'P', 'start'), await record(fx, 'W', 'start')], 'both turns are taken').toEqual([undefined, undefined]);
    await release(fx, 'R1');
    await started(fx, 'P');
    await sleep(HOLD_MS);
    expect(await record(fx, 'W', 'start'), 'W stays behind P: R2 and P run').toBeUndefined();
    for (const name of ['R2', 'P', 'W']) await release(fx, name);
    expect(await codes(one, two, waiting, integrator)).toEqual([2, 3, 4, 5]);
    expect((await record(fx, 'W', 'start'))!.at).toBeGreaterThanOrEqual(Math.min((await record(fx, 'R2', 'end'))!.at, (await record(fx, 'P', 'end'))!.at));

    const racing = await loadFixture(2);
    await takeIntegratorLock(racing, LOCK_FOR_WI_0001);
    const names = ['I1', 'I2', 'I3', 'O1', 'O2', 'O3'];
    const lines = await Promise.all(names.map((name) => command(racing, name, { runMs: 250 })));
    const runs = names.map((name, index) => startRun(racing, name.startsWith('I') ? 'WI-0001' : `WI-000${index}`, `run-${name}`, [lines[index]]));
    expect(await codes(...runs)).toEqual([0, 0, 0, 0, 0, 0]);
    const intervals = await Promise.all(names.map(async (name) => ({
      count: await startCount(racing, name), start: (await record(racing, name, 'start'))!.at, end: (await record(racing, name, 'end'))!.at,
    })));
    expect(intervals.map((interval) => interval.count), 'each command ran once').toEqual([1, 1, 1, 1, 1, 1]);
    for (const { start } of intervals) {
      expect(intervals.filter((interval) => interval.start <= start && start < interval.end).length, 'commands executing at once').toBeLessThanOrEqual(2);
    }
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-NO-LOCK-NO-PRIORITY
  it('WI-0351-10000000_TC-NO-LOCK-NO-PRIORITY keeps the order of waiting without a held integrator lock that names the work item', async () => {
    const locks = [undefined, ['--owner', 'sdlc-integrator', '--work-item', 'WI-0009'], ['--owner', 'sdlc-merge-train']];
    for (const lockOptions of locks) {
      const fx = await loadFixture(1);
      if (lockOptions !== undefined) await takeIntegratorLock(fx, lockOptions);
      const first = startRun(fx, 'WI-0002', 'run-first', [await command(fx, 'R', { hold: true, exitCode: 2 })], { cwd: fx.worktree });
      await started(fx, 'R');
      const waiting = startRun(fx, 'WI-0003', 'run-waiting', [await command(fx, 'W', { hold: true, exitCode: 3 })]);
      await queued(fx, 2);
      const later = startRun(fx, 'WI-0001', 'sdlc-merge-train', [await command(fx, 'P', { hold: true, exitCode: 4 })]);
      await queued(fx, 3);
      await release(fx, 'R');
      await started(fx, 'W');
      await sleep(HOLD_MS);
      expect(await record(fx, 'P', 'start'), `P waits for W with the lock ${JSON.stringify(lockOptions)}`).toBeUndefined();
      await release(fx, 'W');
      await release(fx, 'P');
      expect(await codes(first, waiting, later)).toEqual([2, 3, 4]);
      await expectAfter(fx, 'W', 'R');
      await expectAfter(fx, 'P', 'W');
    }
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-INTEGRATOR-AND-LOAD-RUN
  it('WI-0351-10000000_TC-INTEGRATOR-AND-LOAD-RUN waits for a running load-run of another work item and passes a waiting one', async () => {
    const running = await loadFixture(2);
    await takeIntegratorLock(running, LOCK_FOR_WI_0001);
    const load = startRun(running, 'WI-0003', 'run-load', [await command(running, 'L', { hold: true, exitCode: 2 })], { kind: 'load-run' });
    await started(running, 'L');
    const integrator = startRun(running, 'WI-0001', 'run-integrator', [await command(running, 'P', { hold: true, exitCode: 3 })]);
    await watchQueue(running, 2);
    expect(await record(running, 'P', 'start'), 'P waits while the load command runs').toBeUndefined();
    await release(running, 'L');
    await started(running, 'P');
    await release(running, 'P');
    expect(await codes(load, integrator)).toEqual([2, 3]);
    await expectAfter(running, 'P', 'L');

    const fx = await loadFixture(2);
    await takeIntegratorLock(fx, LOCK_FOR_WI_0001);
    const gate = startRun(fx, 'WI-0002', 'run-gate', [await command(fx, 'R', { hold: true, exitCode: 4 })], { cwd: fx.worktree });
    await started(fx, 'R');
    const waitingLoad = startRun(fx, 'WI-0003', 'run-load', [await command(fx, 'L', { hold: true, exitCode: 5 })], { kind: 'load-run' });
    await queued(fx, 2);
    const passing = startRun(fx, 'WI-0001', 'run-integrator', [await command(fx, 'P', { hold: true, exitCode: 6 })]);
    await started(fx, 'P');
    await sleep(HOLD_MS);
    expect(await record(fx, 'R', 'end'), 'P starts while R still runs').toBeUndefined();
    expect(await record(fx, 'L', 'start'), 'the load command waits while R and P run').toBeUndefined();
    await release(fx, 'R');
    await gate.done;
    await sleep(HOLD_MS);
    expect(await record(fx, 'L', 'start'), 'the load command waits while P runs').toBeUndefined();
    await release(fx, 'P');
    await started(fx, 'L');
    await release(fx, 'L');
    expect(await codes(gate, waitingLoad, passing)).toEqual([4, 5, 6]);
    await expectAfter(fx, 'L', 'R');
    await expectAfter(fx, 'L', 'P');
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-GATE-WAIT
  it('WI-0351-10000000_TC-GATE-WAIT keeps waiting for a sequence until its last command has ended and names the run that holds the turn', async () => {
    const fx = await loadFixture(1);
    const commands = [await command(fx, 'A', { hold: true }), await command(fx, 'B', { hold: true, exitCode: 7 })];
    const sequence = startRun(fx, 'WI-0001', 'run-sequence', commands);
    await started(fx, 'A');
    const duringFirst = await gateWait(fx, 'WI-0001', 'run-sequence', ['--timeout', '1']).done;
    expect([duringFirst.code, entries(duringFirst).map((entry) => entry.state)]).toEqual([4, ['running']]);
    const waiting = gateWait(fx, 'WI-0001', 'run-sequence', ['--timeout', '60']);
    await release(fx, 'A');
    await started(fx, 'B');
    const duringSecond = await gateWait(fx, 'WI-0001', 'run-sequence', ['--timeout', '1']).done;
    expect([duringSecond.code, entries(duringSecond).map((entry) => entry.state)]).toEqual([4, ['running']]);
    await sleep(HOLD_MS);
    expect(waiting.settled(), 'gate-wait still waits while B runs').toBe(false);
    await release(fx, 'B');
    const [ended, result] = await Promise.all([waiting.done, sequence.done]);
    expect(result.code).toBe(7);
    expect(ended.code).toBe(0);
    const firstEnd = (await events(fx, 'run-sequence')).find((event) => event.type === 'gate-end')!;
    expect(entries(ended)).toHaveLength(1);
    expect(entries(ended)[0]).toMatchObject({ state: 'ended', exitCode: 7, command: commands[1], waitMs: firstEnd.waitMs });

    const passed = await loadFixture(1);
    const { first, waiting: behind, integrator } = await integratorArrangement(passed, LOCK_FOR_WI_0001);
    await release(passed, 'R');
    await started(passed, 'P');
    const ofIntegrator = await gateWait(passed, 'WI-0001', 'run-integrator', ['--timeout', '1']).done;
    const ofPassed = await gateWait(passed, 'WI-0003', 'run-waiting', ['--timeout', '1']).done;
    expect([ofIntegrator.code, entries(ofIntegrator).map((entry) => entry.state)]).toEqual([4, ['running']]);
    expect([ofPassed.code, entries(ofPassed).map((entry) => entry.state)]).toEqual([4, ['waiting']]);
    await release(passed, 'P');
    await release(passed, 'W');
    expect(await codes(first, behind, integrator)).toEqual([2, 3, 4]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-SEQUENCE-SIGNAL
  it('WI-0351-10000000_TC-SEQUENCE-SIGNAL starts no later command after a signal, and exits with the signal status although the command exited 0', async () => {
    const fx = await loadFixture(1);
    // `exec`, so that the signalled process is the command itself and no shell dies of the signal in its place.
    const first = `exec ${await command(fx, 'A', { hold: true, ignoreSigterm: true })}`;
    const sequence = startRun(fx, 'WI-0001', 'run-sequence', [first, await command(fx, 'B')]);
    await started(fx, 'A');
    sequence.child.kill('SIGTERM');
    await waitFor('the signal to reach A', async () => existsSync(join(fx.coordination, 'A.signalled')), WAIT_TIMEOUT_MS);
    await release(fx, 'A');
    expect((await sequence.done).code, '128 plus the number of SIGTERM').toBe(143);
    expect(await startCount(fx, 'B'), 'B never starts').toBe(0);
    expect((await events(fx, 'run-sequence')).map((event) => [event.type, event.command, event.exitCode])).toEqual([
      ['gate-start', first, undefined], ['gate-end', first, 0],
    ]);
    const waited = await gateWait(fx, 'WI-0001', 'run-sequence').done;
    expect(waited.code).toBe(0);
    expect(entries(waited).map((entry) => [entry.state, entry.exitCode]), 'not reported as passed').toEqual([['ended', 143]]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-GATE-WAIT-KILLED-SEQUENCE
  it('WI-0351-10000000_TC-GATE-WAIT-KILLED-SEQUENCE never reports a sequence killed after a passed command as ended with that command\'s status', async () => {
    const fx = await loadFixture(1);
    const commands = [await command(fx, 'A'), await command(fx, 'B', { hold: true })];
    const sequence = startRun(fx, 'WI-0001', 'run-sequence', commands);
    await started(fx, 'B');
    process.kill(-sequence.child.pid!, 'SIGKILL');
    await sequence.done;
    const lost = { state: 'ended-without-result', exitCode: null, waitMs: null, runMs: null };
    const beside = await gateWait(fx, 'WI-0001', 'run-sequence', ['--timeout', '20']).done;
    expect([beside.code, entries(beside)[0]], 'with the turn file of the dead process').toEqual([0, expect.objectContaining(lost)]);

    // Another run removes the turn file of the dead one; the records still do not show the sequence as ended.
    expect((await startRun(fx, 'WI-0002', 'run-other', [await command(fx, 'X')]).done).code).toBe(0);
    expect(await readdir(join(fx.state, 'gate-turns'))).toEqual([]);
    const after = await gateWait(fx, 'WI-0001', 'run-sequence', ['--timeout', '20']).done;
    expect([after.code, entries(after)[0]], 'without a turn file').toEqual([0, expect.objectContaining(lost)]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-SEQUENCE-OF-VALIDATIONS
  it('WI-0351-10000000_TC-SEQUENCE-OF-VALIDATIONS takes a turn for a sequence of record validations', async () => {
    const fx = await loadFixture(1);
    const name = (JSON.parse(await readFile(join(sdlcCheckoutRoot, 'package.json'), 'utf8')) as { name: string }).name;
    const sdlcPackage = join(fx.base, 'package');
    await mkdir(join(sdlcPackage, 'bin'), { recursive: true });
    await writeFile(join(sdlcPackage, 'package.json'), `${JSON.stringify({ name })}\n`);
    await writeFile(join(sdlcPackage, 'bin', 'cli.js'), '');
    const validation = `node ${join(sdlcPackage, 'bin', 'cli.js')} work-item validate --work-item WI-0001`;
    const holder = startRun(fx, 'WI-0002', 'run-holder', [await command(fx, 'holder', { hold: true })], { cwd: fx.worktree });
    await started(fx, 'holder');

    // One validation takes no turn, so the form is a record validation here.
    expect((await startRun(fx, 'WI-0001', 'run-single', [validation]).done).code).toBe(0);
    expect((await events(fx, 'run-single')).map((event) => event.turn)).toEqual([false, false]);

    const sequence = startRun(fx, 'WI-0001', 'run-sequence', [validation, validation]);
    await watchQueue(fx, 2);
    expect((await events(fx, 'run-sequence')).map((event) => event.type), 'the sequence waits for the turn').toEqual(['gate-start']);
    await release(fx, 'holder');
    expect(await codes(sequence, holder)).toEqual([0, 0]);
    const logged = await events(fx, 'run-sequence');
    expect(logged).toHaveLength(4);
    expect(logged.map((event) => event.turn)).toEqual([undefined, undefined, undefined, undefined]);
  });

  // SDLC-TEST-CASE: WI-0351-10000000_TC-EARLIER-VERSION-RUN
  it('WI-0351-10000000_TC-EARLIER-VERSION-RUN passes no run of an earlier version of the state script, which says nothing about whether it runs', async () => {
    const fx = await loadFixture(1);
    await takeIntegratorLock(fx, LOCK_FOR_WI_0001);
    // The turn file of a live gate run as an earlier version writes it: the name, the bare ticket and nothing else.
    const turns = join(fx.state, 'gate-turns');
    await mkdir(turns, { recursive: true });
    const earlier = join(turns, `${process.pid}-${randomUUID()}-0-${Buffer.from('WI-0002', 'utf8').toString('hex')}`);
    await writeFile(earlier, '1');
    const integrator = startRun(fx, 'WI-0001', 'run-integrator', [await command(fx, 'P', { exitCode: 4 })]);
    await watchQueue(fx, 2);
    expect(await record(fx, 'P', 'start'), 'the lock-named run does not pass it').toBeUndefined();
    await rm(earlier);
    expect((await integrator.done).code).toBe(4);
  });
});
