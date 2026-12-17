/**
 * Tests of WI-0313: `STATE load-run` runs a command as `gate-run` does, but only while no gate run of another work
 * item executes, and the gate runs of other work items wait while it runs.
 *
 * Every test starts the state script of this checkout as a child process in a temporary repository (a main checkout and
 * a linked worktree for the gate-run fixture; the gate fixture of tests/support/primary-gates.ts for primary-gates),
 * with a temporary HOME and sdlc home. The effective configuration and the event log live in that repository's own Git
 * common directory, and the commands are small node scripts that coordinate with the test through files: they hold
 * until the test releases them, so no test loads the host.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { childEnvironment, cleanupTemporaryDirectories, git, scripts, trackTemporaryDirectory } from '../support/claude-entry-dispatch.js';
import { commitOnMaster, gatesFixture, holdingGate, setGates, showGates, sleep, waitFor, waitForFile } from '../support/primary-gates.js';

const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');

// Generous: every test starts several node processes, and the suite may run on a loaded host.
const TEST_TIMEOUT_MS = 90_000;
const WAIT_TIMEOUT_MS = 30_000;
// How long a waiting run is watched, from the moment it has its place in the queue (see watchWaiting), before the run
// ahead of it is released: more than two of its looks at the queue (GATE_TURN_POLL_MS is 100). Only a broken rule can
// make a command start inside it, so a slow host can let such a defect pass unnoticed but never fails a correct run.
const HOLD_MS = 250;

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
 * The fake command: `node command.mjs <coordination> <name>`. It reads <name>.spec.json, records its start (time,
 * working directory, pid) and counts its starts, holds until <name>.release exists when the spec says so, writes the
 * spec's stdout and stderr bytes, records its end, and exits with the spec's code or kills itself with the spec's signal.
 */
const COMMAND_SOURCE = `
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
  readonly main: string;
  readonly worktree: string;
  /** Start, end, count and release files of the fake commands. */
  readonly coordination: string;
  readonly commandScript: string;
  readonly events: string;
  readonly environment: NodeJS.ProcessEnv;
}

/** The environment of every child: a temporary HOME and sdlc home, so that no user configuration is read. */
async function isolatedEnvironment(base: string, extra: Readonly<Record<string, string | undefined>> = {}): Promise<NodeJS.ProcessEnv> {
  const home = join(base, 'home');
  const sdlcHome = join(base, 'sdlc-home');
  await mkdir(home, { recursive: true });
  await mkdir(sdlcHome, { recursive: true });
  return childEnvironment(home, sdlcHome, extra);
}

/** A repository with a main checkout and a linked worktree, `gateConcurrency` 2, and the fake command. */
async function loadFixture(): Promise<Fixture> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-load-run-'))));
  const main = join(base, 'main');
  const worktree = join(base, 'worktree');
  const coordination = join(base, 'coordination');
  await mkdir(main, { recursive: true });
  await mkdir(coordination, { recursive: true });
  await git(main, ['init', '--quiet', '--initial-branch=master']);
  await writeFile(join(main, 'README.md'), 'load-run fixture\n');
  await git(main, ['add', 'README.md']);
  await git(main, ['-c', 'user.name=load-run tests', '-c', 'user.email=load-run-tests@example.invalid', 'commit', '--quiet', '--no-verify', '-m', 'fixture']);
  await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-branch', worktree]);
  await mkdir(join(main, 'sub'));
  // Always written: without it the state script would read the live orchestrator configuration.
  await mkdir(join(main, '.git', 'sdlc-orchestrator'), { recursive: true });
  await writeFile(join(main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ gateConcurrency: 2 }, null, 2)}\n`);
  const commandScript = join(base, 'command.mjs');
  await writeFile(commandScript, COMMAND_SOURCE);
  return { main, worktree, coordination, commandScript, events: join(main, '.git', 'sdlc-orchestrator', 'events.jsonl'), environment: await isolatedEnvironment(base) };
}

interface CommandSpec {
  readonly hold?: boolean;
  readonly exitCode?: number;
  readonly signal?: NodeJS.Signals;
  readonly stdout?: Buffer;
  readonly stderr?: Buffer;
}

/** Writes the command's spec and returns the command line that runs it. */
async function command(fx: Fixture, name: string, spec: CommandSpec = {}): Promise<string> {
  const encoded = { ...spec, stdout: spec.stdout?.toString('base64'), stderr: spec.stderr?.toString('base64') };
  await writeFile(join(fx.coordination, `${name}.spec.json`), JSON.stringify(encoded));
  return `node '${fx.commandScript}' '${fx.coordination}' ${name}`;
}

interface Mark {
  readonly at: number;
  readonly cwd?: string;
  readonly pid?: number;
}

async function record(coordination: string, name: string, kind: 'start' | 'end'): Promise<Mark | undefined> {
  try {
    return JSON.parse(await readFile(join(coordination, `${name}.${kind}`), 'utf8')) as Mark;
  } catch {
    return undefined;
  }
}

async function startCount(coordination: string, name: string): Promise<number> {
  try {
    return (await readFile(join(coordination, `${name}.count`), 'utf8')).length;
  } catch {
    return 0;
  }
}

async function release(coordination: string, name: string): Promise<number> {
  const at = Date.now();
  await writeFile(join(coordination, `${name}.release`), '');
  return at;
}

const commandStarted = (fx: Fixture, name: string) => async () => (await record(fx.coordination, name, 'start')) !== undefined;

interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

interface Run {
  readonly child: ChildProcess;
  readonly done: Promise<RunResult>;
}

/** Starts the state script with `args` in `cwd`, in a process group of its own. */
function startState(cwd: string, args: readonly string[], environment: NodeJS.ProcessEnv): Run {
  const child = spawn(process.execPath, [stateScript, ...args], { cwd, env: environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const done = new Promise<RunResult>((resolveRun, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolveRun({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
  });
  return { child, done };
}

/** Starts `gate-run` or `load-run` with the given options (an undefined value leaves the option out). */
function startRun(fx: Fixture, kind: 'gate-run' | 'load-run', cwd: string, options: { readonly workItem?: string; readonly agent?: string; readonly command?: string }): Run {
  const args = [kind];
  if (options.workItem !== undefined) args.push('--work-item', options.workItem);
  if (options.agent !== undefined) args.push('--agent', options.agent);
  if (options.command !== undefined) args.push('--command', options.command);
  return startState(cwd, args, fx.environment);
}

interface LoggedEvent {
  readonly type: string;
  readonly runId?: string;
  readonly workItemId?: string;
  readonly agent?: string;
  readonly command?: string;
  readonly waitMs?: number;
  readonly runMs?: number;
  readonly exitCode?: number;
}

async function events(file: string): Promise<LoggedEvent[]> {
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LoggedEvent)
    .filter((event) => /^(?:gate|load)-(?:start|end)$/u.test(event.type));
}

const eventLogged = (file: string, type: string, agent: string) => async () => (await events(file)).some((event) => event.type === type && event.agent === agent);

/** The ticketed turn files, in all, of the repository whose state directory is `stateDirectory`. */
async function ticketed(stateDirectory: string): Promise<number> {
  const directory = join(stateDirectory, 'gate-turns');
  try {
    const contents = await Promise.all((await readdir(directory)).map((name) => readFile(join(directory, name), 'utf8').catch(() => '')));
    return contents.filter((content) => content !== '').length;
  } catch {
    return 0;
  }
}

/**
 * Waits until `queued` runs have a ticketed turn file, the ones whose command executes included, so that a waiting
 * run has decided to wait or has started its command; then watches the queue for HOLD_MS.
 */
async function watchWaiting(stateDirectory: string, queued: number): Promise<void> {
  await waitFor(`${queued} runs in the queue`, async () => (await ticketed(stateDirectory)) === queued, WAIT_TIMEOUT_MS);
  await sleep(HOLD_MS);
}

const stateOf = (fx: Fixture) => join(fx.main, '.git', 'sdlc-orchestrator');

/** The one event of `type` of the run of `agent`; fails when there is none or more than one. */
async function eventOf(file: string, type: string, agent: string): Promise<LoggedEvent> {
  const found = (await events(file)).filter((event) => event.type === type && event.agent === agent);
  expect(found, `${agent}: one ${type} event`).toHaveLength(1);
  return found[0];
}

describe('STATE load-run', () => {
  // SDLC-TEST-CASE: WI-0313-10000000_TC-PASS-THROUGH-AND-EVENTS
  it('WI-0313-10000000_TC-PASS-THROUGH-AND-EVENTS runs its command once, passes its output and exit status through, and logs one load-start and one load-end event', async () => {
    const fx = await loadFixture();
    const stdout = Buffer.from([0x6f, 0x75, 0x74, 0x0a, 0x00, 0xff, 0x20, 0x0a]);
    const stderr = Buffer.from('err: line one\nerr: line two');
    const first = startRun(fx, 'load-run', join(fx.main, 'sub'), { workItem: 'WI-0001', agent: 'sdlc-implementer', command: await command(fx, 'first', { exitCode: 3, stdout, stderr }) });
    const resultFirst = await first.done;
    expect(resultFirst.code, 'the exit code of the command').toBe(3);
    expect(resultFirst.stdout.equals(stdout), 'stdout is the command\'s bytes').toBe(true);
    expect(resultFirst.stderr.equals(stderr), 'stderr is the command\'s bytes').toBe(true);
    expect(await startCount(fx.coordination, 'first'), 'the command ran once').toBe(1);
    expect((await record(fx.coordination, 'first', 'start'))?.cwd, 'the command ran where load-run was started').toBe(join(fx.main, 'sub'));

    const second = startRun(fx, 'load-run', fx.main, { workItem: 'WI-0001', agent: 'sdlc-implementer', command: await command(fx, 'second', { signal: 'SIGTERM' }) });
    const resultSecond = await second.done;
    expect(resultSecond.code, '128 plus the number of the signal that ended the command').toBe(143);
    // The shell reports the signal that ended its child on stderr; load-run's output must be exactly what the shell prints for the same command line.
    const direct = spawnSync('/bin/sh', ['-c', await command(fx, 'direct', { signal: 'SIGTERM' })], { cwd: fx.main, env: fx.environment });
    expect(direct.status, 'the shell reports the signal as 143 as well').toBe(143);
    expect(resultSecond.stdout.equals(direct.stdout), 'stdout is the command\'s bytes, nothing added').toBe(true);
    expect(resultSecond.stderr.equals(direct.stderr), 'stderr is the command\'s bytes, nothing added').toBe(true);

    const logged = await events(fx.events);
    expect(logged.map((event) => event.type), 'one start and one end event for each run, and no gate event').toEqual(['load-start', 'load-end', 'load-start', 'load-end']);
    for (const [index, name, code] of [[0, 'first', 3], [2, 'second', 143]] as const) {
      const start = logged[index];
      const end = logged[index + 1];
      expect(end.runId, `${name}: both events carry one run id`).toBe(start.runId);
      expect(start.runId, `${name}: the run id is not empty`).toMatch(/^[0-9a-f-]{36}$/u);
      for (const event of [start, end]) {
        expect(event, `${name}: the identity of the run`).toMatchObject({ workItemId: 'WI-0001', agent: 'sdlc-implementer', command: await command(fx, name, name === 'first' ? { exitCode: 3, stdout, stderr } : { signal: 'SIGTERM' }) });
      }
      expect(end.exitCode, `${name}: the exit status`).toBe(code);
      expect(end.waitMs, `${name}: waitMs`).toBeGreaterThanOrEqual(0);
      expect(end.runMs, `${name}: runMs`).toBeGreaterThanOrEqual(0);
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-INVALID-INPUT
  it('WI-0313-10000000_TC-INVALID-INPUT refuses a missing option or a value that is not a work-item identifier before any command starts', async () => {
    const fx = await loadFixture();
    const probe = await command(fx, 'probe');
    const attempts: { readonly what: string; readonly names: RegExp; readonly options: { workItem?: string; agent?: string; command?: string } }[] = [
      { what: 'without --agent', names: /--agent/u, options: { workItem: 'WI-0001', command: probe } },
      { what: 'without --command', names: /--command/u, options: { workItem: 'WI-0001', agent: 'sdlc-implementer' } },
      { what: 'with --work-item steward', names: /work.item/iu, options: { workItem: 'steward', agent: 'sdlc-implementer', command: probe } },
      { what: 'without --work-item', names: /work.item/iu, options: { agent: 'sdlc-implementer', command: probe } },
    ];
    for (const attempt of attempts) {
      const result = await startRun(fx, 'load-run', fx.main, attempt.options).done;
      expect(result.code, `${attempt.what}: exit status`).toBe(1);
      expect(result.stdout.length, `${attempt.what}: nothing on stdout`).toBe(0);
      expect(result.stderr.toString('utf8').trimEnd().split('\n'), `${attempt.what}: one line on stderr`).toHaveLength(1);
      expect(result.stderr.toString('utf8'), `${attempt.what}: the line names the problem, not an unknown command`).toMatch(attempt.names);
      expect(result.stderr.toString('utf8'), `${attempt.what}: load-run is a known command`).not.toContain('unknown command');
      expect(await startCount(fx.coordination, 'probe'), `${attempt.what}: the command never started`).toBe(0);
    }
    expect(existsSync(fx.events) ? await readFile(fx.events, 'utf8') : '', 'no event of any of the runs').toBe('');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-WAITS-FOR-GATE-RUN
  it('WI-0313-10000000_TC-WAITS-FOR-GATE-RUN waits while a gate run of another work item runs its command, then runs', async () => {
    const fx = await loadFixture();
    const gate = startRun(fx, 'gate-run', fx.worktree, { workItem: 'WI-0002', agent: 'run-gate', command: await command(fx, 'gate', { hold: true }) });
    await waitFor('the gate command to start', commandStarted(fx, 'gate'), WAIT_TIMEOUT_MS);
    const load = startRun(fx, 'load-run', fx.main, { workItem: 'WI-0001', agent: 'run-load', command: await command(fx, 'load', { hold: true }) });
    await waitFor('the load-start event', eventLogged(fx.events, 'load-start', 'run-load'), WAIT_TIMEOUT_MS);
    await watchWaiting(stateOf(fx), 2);
    expect(await record(fx.coordination, 'load', 'start'), 'the load command waits while the gate command runs, although one of the two turns is free').toBeUndefined();
    expect((await events(fx.events)).some((event) => event.type === 'gate-end'), 'the gate command still runs').toBe(false);
    await release(fx.coordination, 'gate');
    await waitFor('the load command to start', commandStarted(fx, 'load'), WAIT_TIMEOUT_MS);
    await release(fx.coordination, 'load');
    const [resultGate, resultLoad] = await Promise.all([gate.done, load.done]);
    expect([resultGate.code, resultLoad.code], 'both exit 0').toEqual([0, 0]);

    const gateEnd = (await record(fx.coordination, 'gate', 'end'))!;
    const loadStart = (await record(fx.coordination, 'load', 'start'))!;
    expect(loadStart.at, 'the load command starts no earlier than the gate command ended').toBeGreaterThanOrEqual(gateEnd.at);
    expect(await startCount(fx.coordination, 'load'), 'the load command ran once').toBe(1);
    const end = await eventOf(fx.events, 'load-end', 'run-load');
    expect(end.waitMs, 'waitMs covers the time the load-run was held').toBeGreaterThanOrEqual(HOLD_MS);
    const logged = (await events(fx.events)).map((event) => `${event.type}:${event.agent}`);
    expect(logged.indexOf('load-start:run-load'), 'load-start is logged before the gate command ended').toBeLessThan(logged.indexOf('gate-end:run-gate'));
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-HOLDS-OTHER-GATE-RUNS
  it('WI-0313-10000000_TC-HOLDS-OTHER-GATE-RUNS holds a gate run of another work item while it runs, and does not hold one of its own work item', async () => {
    const fx = await loadFixture();
    const load = startRun(fx, 'load-run', fx.main, { workItem: 'WI-0001', agent: 'run-load', command: await command(fx, 'load', { hold: true }) });
    await waitFor('the load command to start', commandStarted(fx, 'load'), WAIT_TIMEOUT_MS);
    const other = startRun(fx, 'gate-run', fx.worktree, { workItem: 'WI-0002', agent: 'run-other', command: await command(fx, 'other', { hold: true, exitCode: 5 }) });
    const own = startRun(fx, 'gate-run', fx.main, { workItem: 'WI-0001', agent: 'run-own', command: await command(fx, 'own', { hold: true }) });
    await waitFor('the gate-start event of the other work item', eventLogged(fx.events, 'gate-start', 'run-other'), WAIT_TIMEOUT_MS);
    await waitFor('the command of the load-run\'s own work item to start', commandStarted(fx, 'own'), WAIT_TIMEOUT_MS);
    await watchWaiting(stateOf(fx), 3);
    expect(await record(fx.coordination, 'load', 'end'), 'the own-work-item gate command starts while the load command still runs').toBeUndefined();
    expect(await record(fx.coordination, 'other', 'start'), 'the gate run of the other work item waits while the load command runs').toBeUndefined();
    await release(fx.coordination, 'own');
    await release(fx.coordination, 'load');
    await waitFor('the gate command of the other work item to start', commandStarted(fx, 'other'), WAIT_TIMEOUT_MS);
    await release(fx.coordination, 'other');
    const [resultLoad, resultOwn, resultOther] = await Promise.all([load.done, own.done, other.done]);
    expect([resultLoad.code, resultOwn.code], 'the load-run and the own gate run exit 0').toEqual([0, 0]);
    expect(resultOther.code, 'the gate run of the other work item exits with its command\'s exit code').toBe(5);

    const loadEnd = (await record(fx.coordination, 'load', 'end'))!;
    expect((await record(fx.coordination, 'other', 'start'))!.at, 'the other command starts no earlier than the load command ended').toBeGreaterThanOrEqual(loadEnd.at);
    expect(await startCount(fx.coordination, 'other'), 'the other command ran once').toBe(1);
    expect((await record(fx.coordination, 'own', 'start'))!.at, 'the own-work-item command started before the load command ended').toBeLessThan(loadEnd.at);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-NOT-PASSED-WHILE-WAITING
  it('WI-0313-10000000_TC-NOT-PASSED-WHILE-WAITING is not passed by a gate run that starts waiting after it, although a turn is free', async () => {
    const fx = await loadFixture();
    const first = startRun(fx, 'gate-run', fx.worktree, { workItem: 'WI-0002', agent: 'run-first', command: await command(fx, 'first', { hold: true }) });
    await waitFor('the first gate command to start', commandStarted(fx, 'first'), WAIT_TIMEOUT_MS);
    const load = startRun(fx, 'load-run', fx.main, { workItem: 'WI-0001', agent: 'run-load', command: await command(fx, 'load', { hold: true }) });
    await waitFor('the load-start event', eventLogged(fx.events, 'load-start', 'run-load'), WAIT_TIMEOUT_MS);
    await watchWaiting(stateOf(fx), 2);
    const later = startRun(fx, 'gate-run', fx.worktree, { workItem: 'WI-0003', agent: 'run-later', command: await command(fx, 'later') });
    await waitFor('the later gate run to have its place in the queue', async () => (await ticketed(stateOf(fx))) === 3, WAIT_TIMEOUT_MS);
    await sleep(HOLD_MS);
    expect(await record(fx.coordination, 'later', 'start'), 'the later gate command waits while the first runs alone, although one of the two turns is free').toBeUndefined();
    await release(fx.coordination, 'first');
    await waitFor('the load command to start', commandStarted(fx, 'load'), WAIT_TIMEOUT_MS);
    await sleep(HOLD_MS);
    expect(await record(fx.coordination, 'later', 'start'), 'the later gate command waits while the load command runs').toBeUndefined();
    await release(fx.coordination, 'load');
    const [resultFirst, resultLoad, resultLater] = await Promise.all([first.done, load.done, later.done]);
    expect([resultFirst.code, resultLoad.code, resultLater.code], 'every run exits 0').toEqual([0, 0, 0]);
    const loadEnd = (await record(fx.coordination, 'load', 'end'))!;
    expect((await record(fx.coordination, 'later', 'start'))!.at, 'the later command starts no earlier than the load command ended').toBeGreaterThanOrEqual(loadEnd.at);
    expect(await startCount(fx.coordination, 'later'), 'the later command ran once').toBe(1);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-PRIMARY-GATES
  it('WI-0313-10000000_TC-PRIMARY-GATES primary-gates and a load-run do not run together, in either order', async () => {
    const { root, effects } = await gatesFixture();
    const environment = await isolatedEnvironment(effects, { TMPDIR: trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-load-run-tmp-'))) });
    const stateDirectory = join(root, '.git', 'sdlc-orchestrator');
    const gate1 = join(effects, 'gate1');
    await setGates(root, [holdingGate(gate1)], { gateConcurrency: 2 });
    const loadOne = join(effects, 'load1');
    const loadTwo = join(effects, 'load2');
    const gate2 = join(effects, 'gate2');
    const loadRun = (prefix: string) => startState(root, ['load-run', '--work-item', 'WI-0001', '--agent', 'run-load', '--command', holdingGate(prefix)], environment);

    // A primary-gates started while a load-run's command runs waits for it.
    const first = loadRun(loadOne);
    await waitForFile(`${loadOne}.start`);
    const primary = startState(root, ['primary-gates'], environment);
    await watchWaiting(stateDirectory, 2);
    expect(existsSync(`${gate1}.start`), 'no gate of primary-gates starts while the load command runs').toBe(false);
    const releasedLoad = Date.now();
    await releaseLoad(loadOne);
    await waitForFile(`${gate1}.start`);
    expect(Number(await readFile(`${gate1}.start`, 'utf8')), 'the gate starts no earlier than the load command was released').toBeGreaterThanOrEqual(releasedLoad);
    await writeFile(`${gate1}.release`, '');
    const [resultFirst, resultPrimary] = await Promise.all([first.done, primary.done]);
    expect(resultFirst.code, 'the load-run exits 0').toBe(0);
    expect(resultPrimary.code, `primary-gates exits 0 (stderr: ${resultPrimary.stderr.toString('utf8')})`).toBe(0);
    const printed = JSON.parse(resultPrimary.stdout.toString('utf8')) as { branch: string; commit: string; passed: boolean; gates: unknown[] };
    expect(printed, 'primary-gates prints its result as before').toMatchObject({ branch: 'master', passed: true });
    expect(Object.keys(printed).sort(), 'result keys').toEqual(['at', 'branch', 'commit', 'gates', 'passed']);
    const shown = await showGates(root);
    expect(shown.show, 'the recorded result is the printed one, for the current tip').toMatchObject({ branch: 'master', current: true, result: printed });
    expect(printed.gates, 'its one gate ran and passed').toEqual([expect.objectContaining({ command: holdingGate(gate1), passed: true, exitCode: 0 })]);

    // A load-run started while a gate of primary-gates runs waits for it. A new tip: no recorded result is reused.
    await commitOnMaster(root, 'src/second.txt', 'second\n');
    await setGates(root, [holdingGate(gate2)], { gateConcurrency: 2 });
    const second = startState(root, ['primary-gates'], environment);
    await waitForFile(`${gate2}.start`);
    const late = loadRun(loadTwo);
    await watchWaiting(stateDirectory, 2);
    expect(existsSync(`${loadTwo}.start`), 'the load command does not start while a gate of primary-gates runs').toBe(false);
    const releasedGate = Date.now();
    await writeFile(`${gate2}.release`, '');
    await waitForFile(`${loadTwo}.start`);
    expect(Number(await readFile(`${loadTwo}.start`, 'utf8')), 'the load command starts no earlier than the gate was released').toBeGreaterThanOrEqual(releasedGate);
    await releaseLoad(loadTwo);
    const [resultSecond, resultLate] = await Promise.all([second.done, late.done]);
    expect([resultSecond.code, resultLate.code], 'primary-gates and the load-run exit 0').toEqual([0, 0]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-TURN-FILE-COMPATIBILITY
  it('WI-0313-10000000_TC-TURN-FILE-COMPATIBILITY keeps a bare ticket in each turn file and a name that a state script of an earlier version accepts', async () => {
    const fx = await loadFixture();
    const gate = startRun(fx, 'gate-run', fx.worktree, { workItem: 'WI-0002', agent: 'run-gate', command: await command(fx, 'gate', { hold: true }) });
    await waitFor('the gate command to start', commandStarted(fx, 'gate'), WAIT_TIMEOUT_MS);
    const load = startRun(fx, 'load-run', fx.main, { workItem: 'WI-0001', agent: 'run-load', command: await command(fx, 'load', { hold: true }) });
    await waitFor('both runs to have a ticket', async () => (await ticketed(stateOf(fx))) === 2, WAIT_TIMEOUT_MS);
    const directory = join(stateOf(fx), 'gate-turns');
    const files = await Promise.all((await readdir(directory)).sort().map(async (name) => ({ name, content: await readFile(join(directory, name), 'utf8') })));
    expect(files, 'one file for each run').toHaveLength(2);
    const pids = [gate.child.pid, load.child.pid].map(String);
    for (const file of files) {
      // The form of GATE_TURN_FILE and of a ticket before this work item: an earlier version reads anything else as a run that is still choosing, or skips it.
      expect(file.name, 'the name has the form an earlier version accepts').toMatch(/^([1-9][0-9]*)-[0-9a-f-]+$/u);
      expect(pids, 'the name starts with the pid of its process').toContain(file.name.slice(0, file.name.indexOf('-')));
      expect(file.content, 'the content is a plain ticket').toMatch(/^[1-9][0-9]*$/u);
    }
    const ticketOf = (pid: number | undefined) => Number(files.find((file) => file.name.startsWith(`${pid}-`))!.content);
    expect(ticketOf(load.child.pid), 'the load-run queues behind the gate run').toBeGreaterThan(ticketOf(gate.child.pid));
    await release(fx.coordination, 'gate');
    await waitFor('the load command to start', commandStarted(fx, 'load'), WAIT_TIMEOUT_MS);
    await release(fx.coordination, 'load');
    const [resultGate, resultLoad] = await Promise.all([gate.done, load.done]);
    expect([resultGate.code, resultLoad.code], 'both exit 0').toEqual([0, 0]);
    expect(await readdir(directory), 'no turn file is left').toEqual([]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0313-10000000_TC-KILLED-LOAD-RUN
  it('WI-0313-10000000_TC-KILLED-LOAD-RUN frees a gate run waiting for a load-run that is killed with SIGKILL', async () => {
    const fx = await loadFixture();
    const load = startRun(fx, 'load-run', fx.main, { workItem: 'WI-0001', agent: 'run-load', command: await command(fx, 'load', { hold: true }) });
    await waitFor('the load command to start', commandStarted(fx, 'load'), WAIT_TIMEOUT_MS);
    const gate = startRun(fx, 'gate-run', fx.worktree, { workItem: 'WI-0002', agent: 'run-gate', command: await command(fx, 'gate', { exitCode: 4 }) });
    await waitFor('the gate-start event', eventLogged(fx.events, 'gate-start', 'run-gate'), WAIT_TIMEOUT_MS);
    await watchWaiting(stateOf(fx), 2);
    expect(await record(fx.coordination, 'gate', 'start'), 'the gate command waits while the load command runs').toBeUndefined();
    // The load-run leads its process group: one SIGKILL ends it and its command together, so it runs no code of its own after it.
    process.kill(-load.child.pid!, 'SIGKILL');
    const resultGate = await gate.done;
    expect(resultGate.code, 'the gate run ends with its command\'s exit code').toBe(4);
    expect(await startCount(fx.coordination, 'gate'), 'the gate command ran once').toBe(1);
    expect((await load.done).signal, 'the load-run was killed').toBe('SIGKILL');
    const logged = await events(fx.events);
    expect(logged.filter((event) => event.type === 'load-start' && event.agent === 'run-load'), 'the killed load-run keeps its load-start event').toHaveLength(1);
    expect(logged.filter((event) => event.type === 'load-end'), 'and logs no load-end event').toEqual([]);
  }, TEST_TIMEOUT_MS);
});

/** Releases a holding gate script (`hold.mjs`) of the gate fixture whose prefix is `prefix`. */
async function releaseLoad(prefix: string): Promise<void> {
  await writeFile(`${prefix}.release`, '');
}
