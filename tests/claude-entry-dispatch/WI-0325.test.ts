/**
 * Tests of WI-0325: the state-script command `gate-wait --work-item <ID> --agent <agent> [--timeout <seconds>]`.
 *
 * Every test builds a temporary Git repository (FIX-GATE-RECORDS) with its own orchestrator state and configuration, writes the
 * `gate-start` and `gate-end` events and the turn files of `gate-run` itself, and runs the state script as a child process with
 * a temporary HOME and sdlc home. No test starts a real `gate-run`, reads this repository's own `.docs` data or orchestrator
 * state, the user's configuration or the sdlc home, or uses the network, and every process a test starts is stopped by
 * `afterEach`. The shared helpers come from tests/support/claude-entry-dispatch.ts. The command is started with `spawn` here, not
 * through `runStateScript`, because a test must write records while it waits, and stop it when it waits for a run that never ends.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  childEnvironment, cleanupTemporaryDirectories, git, scripts, trackTemporaryDirectory, type ProcessRun,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
const STATE_SCRIPT = join(scripts, 'sdlc-orchestrator-state.mjs');
const ID = 'WI-0900';
const AGENT = 'sdlc-implementer';
/** The command line a decoy process carries: the command of a run, its work item, `gate-run` and `vitest`. */
const DECOY_WORDS = ['yarn test', '--work-item', ID, 'gate-run', 'vitest'];

const processes: ChildProcess[] = [];

afterEach(async () => {
  for (const child of processes.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await cleanupTemporaryDirectories();
});

interface Context {
  readonly root: string;
  readonly events: string;
  readonly turns: string;
  readonly env: NodeJS.ProcessEnv;
}

interface RunRecord {
  readonly runId: string;
  readonly workItemId?: string;
  readonly agent?: string;
  readonly command?: string;
  /** When the `gate-start` event was logged; now by default. */
  readonly at?: Date;
}

interface Waiting {
  readonly child: ChildProcess;
  readonly result: Promise<ProcessRun>;
  readonly startedAt: number;
  settled(): boolean;
}

/** A temporary repository with its own orchestrator state, `gateConcurrency` as given, a temporary HOME and sdlc home. */
async function repository(gateConcurrency = 2): Promise<Context> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0325-'))));
  const root = join(base, 'repo');
  const sdlcHome = join(base, 'sdlc-home');
  await mkdir(root);
  await mkdir(sdlcHome);
  await mkdir(join(base, 'home'));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  const state = join(root, '.git', 'sdlc-orchestrator');
  const turns = join(state, 'gate-turns');
  await mkdir(turns, { recursive: true });
  await writeFile(join(state, 'config.json'), `${JSON.stringify({ gateConcurrency })}\n`);
  await writeFile(join(state, 'events.jsonl'), '');
  return { root, events: join(state, 'events.jsonl'), turns, env: childEnvironment(join(base, 'home'), sdlcHome) };
}

function record(run: RunRecord): Record<string, unknown> {
  return { runId: run.runId, workItemId: run.workItemId ?? ID, agent: run.agent ?? AGENT, command: run.command ?? 'yarn test' };
}

/** Appends the `gate-start` event of a run, in the format `gate-run` logs it. */
async function logStart(context: Context, run: RunRecord): Promise<void> {
  await appendFile(context.events, `${JSON.stringify({ at: (run.at ?? new Date()).toISOString(), type: 'gate-start', ...record(run) })}\n`);
}

/** Appends the `gate-end` event of a run, in the format `gate-run` logs it. */
async function logEnd(context: Context, run: RunRecord, result: { readonly exitCode: number; readonly waitMs: number; readonly runMs: number }): Promise<void> {
  await appendFile(context.events, `${JSON.stringify({ at: new Date().toISOString(), type: 'gate-end', ...record(run), ...result })}\n`);
}

/** The digit a turn file name carries for the kind of its run. */
const GATE_RUN = 0;
const LOAD_RUN = 1;

/**
 * The name of the turn file of a run held by process `pid`, as `gate-run` and `load-run` write it for a run that names a work
 * item: `<pid>-<run id>-<kind>-<hex of the work item>`.
 */
function turnName(pid: number, run: RunRecord, kind = GATE_RUN): string {
  return `${pid}-${run.runId}-${kind}-${Buffer.from(run.workItemId ?? ID, 'utf8').toString('hex')}`;
}

/** Writes a turn file; `ticket` is its content (empty while the run is still choosing its ticket). */
async function writeTurn(context: Context, pid: number, run: RunRecord, ticket: string, kind = GATE_RUN): Promise<void> {
  await writeFile(join(context.turns, turnName(pid, run, kind)), ticket);
}

/** The pid of a process that has ended and been reaped. */
function endedPid(): number {
  const ended = spawnSync(process.execPath, ['-e', '']);
  expect(ended.status).toBe(0);
  return ended.pid;
}

/** A live process whose command line holds `words`; the test stops it in `afterEach`. */
function decoy(words: readonly string[]): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...words], { stdio: 'ignore' });
  processes.push(child);
  return child;
}

/** Starts `gate-wait <args> --repository <root>` as a child process of its own, without waiting for it. */
function startWait(context: Context, args: readonly string[]): Waiting {
  const startedAt = performance.now();
  const child = spawn(process.execPath, [STATE_SCRIPT, 'gate-wait', ...args, '--repository', context.root], { cwd: context.root, env: context.env });
  processes.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  let settled = false;
  const result = new Promise<ProcessRun>((resolveRun) => {
    child.on('close', (code) => {
      settled = true;
      resolveRun({ status: code ?? -1, stdout, stderr });
    });
  });
  return { child, result, startedAt, settled: () => settled };
}

/** `gate-wait` for the agent and work item (or the given ones), with extra options; the result and how long it took. */
async function gateWait(context: Context, extra: readonly string[] = [], options: { readonly workItem?: string; readonly agent?: string } = {}): Promise<{ readonly run: ProcessRun; readonly elapsedMs: number }> {
  const waiting = startWait(context, ['--work-item', options.workItem ?? ID, '--agent', options.agent ?? AGENT, ...extra]);
  const run = await waiting.result;
  return { run, elapsedMs: performance.now() - waiting.startedAt };
}

interface Printed {
  readonly workItemId: string;
  readonly agent: string;
  readonly timeoutSeconds: number;
  readonly runs: ReadonlyArray<Record<string, unknown>>;
}

function printed(run: ProcessRun): Printed {
  expect(run.stderr, 'nothing on standard error').toBe('');
  return JSON.parse(run.stdout) as Printed;
}

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); });

/** The bytes of the event log and the name and content of every file of the gate-turns directory. */
async function snapshot(context: Context): Promise<{ readonly events: string; readonly turns: Array<[string, string]> }> {
  const turns: Array<[string, string]> = [];
  for (const name of (await readdir(context.turns)).sort()) turns.push([name, await readFile(join(context.turns, name), 'utf8')]);
  return { events: await readFile(context.events, 'utf8'), turns };
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe('STATE gate-wait waits for the gate runs of an agent from the records (WI-0325)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0325-10000000_TC-NO-RUN-IN-PROGRESS
  it('WI-0325-10000000_TC-NO-RUN-IN-PROGRESS returns at once with the latest ended run, or an empty list, from the records alone', async () => {
    const context = await repository();
    const earlier: RunRecord = { runId: randomUUID(), command: 'yarn typecheck' };
    const later: RunRecord = { runId: randomUUID(), command: 'yarn test' };
    await logStart(context, earlier);
    await logEnd(context, earlier, { exitCode: 1, waitMs: 11, runMs: 222 });
    await logStart(context, later);
    await logEnd(context, later, { exitCode: 0, waitMs: 33, runMs: 4444 });
    // A live process that looks like the later run's gate to a search by process name.
    const alive = decoy([later.command ?? '', ...DECOY_WORDS]);

    const { run, elapsedMs } = await gateWait(context);
    expect(run.status, 'exit 0 although the decoy is alive').toBe(0);
    expect(alive.exitCode, 'the decoy was alive during the run').toBeNull();
    expect(elapsedMs, 'returns at once, not at the bound').toBeLessThan(30_000);
    const output = printed(run);
    expect(output.timeoutSeconds, 'the default bound').toBe(90);
    expect([output.workItemId, output.agent]).toEqual([ID, AGENT]);
    expect(output.runs, 'only the later run').toHaveLength(1);
    expect(output.runs[0], 'the fields of its gate-end event').toMatchObject({ command: 'yarn test', exitCode: 0, waitMs: 33, runMs: 4444, state: 'ended' });

    // Overlapping runs: the one started first ends last, and it is the latest ended run.
    const overlapping = await repository();
    const long: RunRecord = { runId: randomUUID(), command: 'started first, ends last' };
    const short: RunRecord = { runId: randomUUID(), command: 'started second, ends first' };
    await logStart(overlapping, long);
    await logStart(overlapping, short);
    await logEnd(overlapping, short, { exitCode: 0, waitMs: 1, runMs: 2 });
    await logEnd(overlapping, long, { exitCode: 1, waitMs: 3, runMs: 4 });
    const lastEnded = await gateWait(overlapping);
    expect(lastEnded.run.status).toBe(0);
    expect(printed(lastEnded.run).runs.map((entry) => [entry.command, entry.exitCode]), 'the run that ended last, not the run started last')
      .toEqual([['started first, ends last', 1]]);

    await writeFile(context.events, '');
    const empty = await gateWait(context);
    expect(empty.run.status).toBe(0);
    expect(printed(empty.run).runs, 'no run at all').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-ENDS-WHILE-WAITING
  it('WI-0325-10000000_TC-ENDS-WHILE-WAITING reports a run that ends while the command waits with its result, and not an older ended run', async () => {
    const context = await repository();
    const older: RunRecord = { runId: randomUUID(), command: 'yarn typecheck' };
    await logStart(context, older);
    await logEnd(context, older, { exitCode: 0, waitMs: 1, runMs: 2 });
    const running: RunRecord = { runId: randomUUID(), command: 'yarn test' };
    await logStart(context, running);
    await writeTurn(context, process.pid, running, '1');

    const waiting = startWait(context, ['--work-item', ID, '--agent', AGENT, '--timeout', '60']);
    await sleep(2500);
    expect(waiting.settled(), 'still waiting while the run is in progress').toBe(false);

    await rm(join(context.turns, turnName(process.pid, running)));
    await logEnd(context, running, { exitCode: 3, waitMs: 55, runMs: 6666 });
    const run = await waiting.result;
    expect(run.status).toBe(0);
    const output = printed(run);
    expect(output.runs, 'exactly the run that ended').toHaveLength(1);
    expect(output.runs[0]).toMatchObject({ command: 'yarn test', exitCode: 3, waitMs: 55, runMs: 6666, state: 'ended' });

    // Two runs that end at different times: the command returns after the later one and lists both, in the order they started.
    const first: RunRecord = { runId: randomUUID(), command: 'first gate' };
    const second: RunRecord = { runId: randomUUID(), command: 'second gate' };
    await logStart(context, first);
    await writeTurn(context, process.pid, first, '1');
    await logStart(context, second);
    await writeTurn(context, process.pid, second, '2');
    const both = startWait(context, ['--work-item', ID, '--agent', AGENT, '--timeout', '60']);
    await sleep(3000);
    expect(both.settled(), 'both runs in progress').toBe(false);
    await rm(join(context.turns, turnName(process.pid, first)));
    await logEnd(context, first, { exitCode: 0, waitMs: 5, runMs: 6 });
    await sleep(2500);
    expect(both.settled(), 'one of two runs has ended and the command still waits').toBe(false);
    await rm(join(context.turns, turnName(process.pid, second)));
    await logEnd(context, second, { exitCode: 7, waitMs: 8, runMs: 9 });
    const bothRun = await both.result;
    expect(bothRun.status).toBe(0);
    const listed = printed(bothRun).runs;
    expect(listed.map((entry) => entry.command), 'both runs, in the order they started').toEqual(['first gate', 'second gate']);
    expect(listed[0]).toMatchObject({ exitCode: 0, waitMs: 5, runMs: 6, state: 'ended' });
    expect(listed[1]).toMatchObject({ exitCode: 7, waitMs: 8, runMs: 9, state: 'ended' });
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-BOUNDED-RETURN
  it('WI-0325-10000000_TC-BOUNDED-RETURN prints each run in progress with its state and exits 4 at the bound, and without --timeout keeps waiting', async () => {
    const context = await repository(1);
    const holder: RunRecord = { runId: randomUUID(), command: 'holds the turn' };
    const queued: RunRecord = { runId: randomUUID(), command: 'queued behind it' };
    const choosing: RunRecord = { runId: randomUUID(), command: 'still choosing a ticket' };
    for (const [run, ticket] of [[holder, '1'], [queued, '2'], [choosing, '']] as const) {
      await logStart(context, run);
      await writeTurn(context, process.pid, run, ticket);
    }

    const { run, elapsedMs } = await gateWait(context, ['--timeout', '2']);
    expect(run.status, 'exit status 4').toBe(4);
    expect(elapsedMs, 'not before the bound').toBeGreaterThanOrEqual(2000);
    const output = printed(run);
    expect(output.timeoutSeconds).toBe(2);
    expect(output.runs.map((entry) => [entry.command, entry.state]), 'the state of each run in progress, and no ended entry').toEqual([
      ['holds the turn', 'running'], ['queued behind it', 'waiting'], ['still choosing a ticket', 'waiting'],
    ]);
    for (const entry of output.runs) expect([entry.exitCode, entry.waitMs, entry.runMs], 'no result yet').toEqual([null, null, null]);

    const unbounded = startWait(context, ['--work-item', ID, '--agent', AGENT]);
    await sleep(3000);
    expect(unbounded.settled(), 'without --timeout the command keeps waiting past a few seconds').toBe(false);
    unbounded.child.kill('SIGKILL');
    await unbounded.result;
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-REAL-TURN-FILE
  it('WI-0325-10000000_TC-REAL-TURN-FILE finds the turn file of a run under the name gate-run writes, and counts ahead of it what takeGateTurn holds a gate run back for', async () => {
    // Older than the time a run without a turn file is given, so a turn file that is not matched reads as gone.
    const at = new Date(Date.now() - 60_000);
    const context = await repository(1);
    const run: RunRecord = { runId: randomUUID(), command: 'its turn file has the written name', at };
    await logStart(context, run);
    await writeTurn(context, process.pid, run, '3');
    await writeTurn(context, process.pid, { runId: randomUUID() }, '1', LOAD_RUN);

    const own = await gateWait(context, ['--timeout', '2']);
    expect(own.run.status, 'in progress, not ended without a result').toBe(4);
    expect(printed(own.run).runs.map((entry) => entry.state), 'a load-run of the same work item takes no turn').toEqual(['running']);

    await writeTurn(context, process.pid, { runId: randomUUID(), workItemId: 'WI-0901' }, '2', LOAD_RUN);
    const held = await gateWait(context, ['--timeout', '2']);
    expect(held.run.status).toBe(4);
    expect(printed(held.run).runs.map((entry) => entry.state), 'a load-run of another work item holds a gate run back').toEqual(['waiting']);

    // An earlier state script, which a running agent may still hold in memory, names the file `<pid>-<run id>`.
    const older = await repository(1);
    const bare: RunRecord = { runId: randomUUID(), command: 'its turn file has the earlier name', at };
    await logStart(older, bare);
    await writeFile(join(older.turns, `${process.pid}-${bare.runId}`), '1');
    const found = await gateWait(older, ['--timeout', '2']);
    expect(found.run.status).toBe(4);
    expect(printed(found.run).runs.map((entry) => entry.state)).toEqual(['running']);
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-OTHER-RUNS-IGNORED
  it('WI-0325-10000000_TC-OTHER-RUNS-IGNORED neither waits for nor prints the runs of another agent and of another work item', async () => {
    const context = await repository();
    const ended: RunRecord = { runId: randomUUID(), command: 'the ended run' };
    await logStart(context, ended);
    await logEnd(context, ended, { exitCode: 0, waitMs: 1, runMs: 2 });
    const otherAgent: RunRecord = { runId: randomUUID(), agent: 'sdlc-reviewer', command: 'another agent' };
    const otherItem: RunRecord = { runId: randomUUID(), workItemId: 'WI-0901', command: 'another work item' };
    for (const run of [otherAgent, otherItem]) {
      await logStart(context, run);
      await writeTurn(context, process.pid, run, '1');
    }

    const { run, elapsedMs } = await gateWait(context, ['--timeout', '60']);
    expect(run.status, 'exit 0, not 4').toBe(0);
    expect(elapsedMs, 'not delayed by the other runs').toBeLessThan(30_000);
    const output = printed(run);
    expect(output.runs.map((entry) => entry.command)).toEqual(['the ended run']);
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-RUN-WITHOUT-PROCESS
  it('WI-0325-10000000_TC-RUN-WITHOUT-PROCESS reports a run whose process is gone without a gate-end event as ended without a result and does not wait for it', async () => {
    const withDeadTurn = await repository();
    const dead: RunRecord = { runId: randomUUID(), command: 'its process was killed' };
    await logStart(withDeadTurn, dead);
    await writeTurn(withDeadTurn, endedPid(), dead, '1');
    const deadRun = await gateWait(withDeadTurn, ['--timeout', '60']);
    expect(deadRun.run.status, 'exit 0 at once').toBe(0);
    expect(deadRun.elapsedMs).toBeLessThan(30_000);
    expect(printed(deadRun.run).runs).toHaveLength(1);
    expect(printed(deadRun.run).runs[0]).toMatchObject({ command: 'its process was killed', state: 'ended-without-result', exitCode: null, waitMs: null, runMs: null });

    const longAgo = await repository();
    const old: RunRecord = { runId: randomUUID(), command: 'started a day ago', at: new Date(Date.now() - DAY_MS) };
    await logStart(longAgo, old);
    const oldRun = await gateWait(longAgo, ['--timeout', '60']);
    expect(oldRun.run.status, 'a start event long ago without a turn file is gone').toBe(0);
    expect(oldRun.elapsedMs).toBeLessThan(30_000);
    expect(printed(oldRun.run).runs[0]).toMatchObject({ command: 'started a day ago', state: 'ended-without-result', exitCode: null, waitMs: null, runMs: null });

    // A run without a result counts where it started, so an old dead run does not hide a result logged after it.
    const later: RunRecord = { runId: randomUUID(), command: 'ran after the dead one' };
    await logStart(longAgo, later);
    await logEnd(longAgo, later, { exitCode: 0, waitMs: 1, runMs: 2 });
    const afterDead = await gateWait(longAgo);
    expect(afterDead.run.status).toBe(0);
    expect(printed(afterDead.run).runs.map((entry) => entry.command)).toEqual(['ran after the dead one']);

    const justNow = await repository();
    const fresh: RunRecord = { runId: randomUUID(), command: 'just started' };
    await logStart(justNow, fresh);
    const freshRun = await gateWait(justNow, ['--timeout', '2']);
    expect(freshRun.run.status, 'a start event just logged without a turn file is still waiting').toBe(4);
    expect(freshRun.elapsedMs).toBeGreaterThanOrEqual(2000);
    expect(printed(freshRun.run).runs[0]).toMatchObject({ command: 'just started', state: 'waiting', exitCode: null, waitMs: null, runMs: null });
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-READ-ONLY
  it('WI-0325-10000000_TC-READ-ONLY leaves the event log and the gate-turns directory as they were, the turn file of a dead run included', async () => {
    const context = await repository();
    const ended: RunRecord = { runId: randomUUID(), command: 'ended' };
    await logStart(context, ended);
    await logEnd(context, ended, { exitCode: 0, waitMs: 1, runMs: 2 });
    const gone: RunRecord = { runId: randomUUID(), command: 'gone' };
    await logStart(context, gone);
    await writeTurn(context, endedPid(), gone, '1');
    const before = await snapshot(context);
    expect(before.turns, 'the fixture has the turn file of the dead run').toHaveLength(1);

    const normal = await gateWait(context, ['--timeout', '60']);
    expect(normal.run.status, 'a normal return').toBe(0);
    expect(await snapshot(context), 'after a normal return').toEqual(before);

    const live: RunRecord = { runId: randomUUID(), command: 'live' };
    await logStart(context, live);
    await writeTurn(context, process.pid, live, '1');
    const withLive = await snapshot(context);
    const bounded = await gateWait(context, ['--timeout', '2']);
    expect(bounded.run.status, 'a bounded return').toBe(4);
    expect(await snapshot(context), 'after a bounded return').toEqual(withLive);

    const none = await gateWait(context, [], { agent: 'sdlc-integrator' });
    expect(none.run.status).toBe(0);
    expect(printed(none.run).runs, 'an agent without runs').toEqual([]);
    expect(await snapshot(context), 'after a run for an agent without runs').toEqual(withLive);
  });

  // SDLC-TEST-CASE: WI-0325-10000000_TC-INVALID-INVOCATION
  it('WI-0325-10000000_TC-INVALID-INVOCATION refuses a missing or malformed option with exit 1, one line, no output and no event', async () => {
    const context = await repository();
    const cases: ReadonlyArray<readonly [string, readonly string[], RegExp]> = [
      ['no --work-item', ['--agent', AGENT], /--work-item/u],
      ['--work-item not-an-id', ['--work-item', 'not-an-id', '--agent', AGENT], /not-an-id/u],
      ['no --agent', ['--work-item', ID], /--agent/u],
      ['--timeout 0', ['--work-item', ID, '--agent', AGENT, '--timeout', '0'], /--timeout/u],
      ['--timeout abc', ['--work-item', ID, '--agent', AGENT, '--timeout', 'abc'], /--timeout/u],
      ['--timeout 1.5', ['--work-item', ID, '--agent', AGENT, '--timeout', '1.5'], /--timeout/u],
    ];
    const before = await snapshot(context);
    for (const [label, args, mention] of cases) {
      const waiting = startWait(context, args);
      const run = await waiting.result;
      expect(run.status, `${label}: exit 1`).toBe(1);
      expect(run.stdout, `${label}: nothing on standard output`).toBe('');
      expect(run.stderr.trimEnd().split('\n'), `${label}: one line on standard error`).toHaveLength(1);
      expect(run.stderr, `${label}: the line is about the option, not an unknown command`).not.toContain('unknown command');
      expect(run.stderr, `${label}: names what is wrong`).toMatch(mention);
      expect(await snapshot(context), `${label}: no event`).toEqual(before);
    }
  });
});
