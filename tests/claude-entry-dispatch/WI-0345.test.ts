/**
 * Tests of WI-0345: every change of a work item's item state and of the pause state is one step under a lock across
 * processes. The contending commands and lock holders are processes of their own; the test brings them to a point
 * before the lock is taken with the test seams of .claude/scripts/sdlc-orchestrator-lib.mjs. The shared helpers come
 * from tests/support/claude-entry-dispatch.ts and, for the merge train, tests/support/orchestrator-merge-train.ts.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ITEMS, childEnvironment, cleanupTemporaryDirectories, commitAll, git, listing, scripts, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';
import {
  addPlans, commit, createFixture, git as trainGit, itemState as trainItemState, masterTip, orchestratorFile, outputLines, pass, useMergeTrainFixtures,
} from '../support/orchestrator-merge-train.js';

const STATE_SCRIPT = join(scripts, 'sdlc-orchestrator-state.mjs');
const LIBRARY = join(scripts, 'sdlc-orchestrator-lib.mjs');
const TEST_TIME_LIMIT_MS = 120_000;
// A process that must still be waiting for the lock is watched for this long.
const STILL_WAITING_MS = 1_000;
// Waiting processes of the cases that do not test the bound get this one, so a loaded host cannot end their wait.
const LONG_WAIT_MS = '60000';
const ID = 'WI-0009';
const TASK = `${ID}-20000000`;
const CRITERION = `${ID}_REQ_001_AC_001`;

const running = new Set<Running>();

// Registers its own afterEach: processes and directories of the merge train fixtures.
useMergeTrainFixtures();

afterEach(async () => {
  const ending = [...running];
  running.clear();
  for (const child of ending) child.kill();
  await Promise.all(ending.map((child) => child.done));
  await cleanupTemporaryDirectories();
});

interface Result {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface Running {
  readonly pid: number;
  readonly done: Promise<Result>;
  ended(): boolean;
  kill(): void;
}

interface Repository {
  readonly root: string;
  readonly home: string;
}

function environmentOf(repository: Repository, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return childEnvironment(repository.home, undefined, extra);
}

/** Starts `node <args>` as a process of its own; afterEach kills it when it still runs. */
function startNode(repository: Repository, args: readonly string[], extra: Readonly<Record<string, string>> = {}, input = ''): Running {
  const child = spawn(process.execPath, [...args], { cwd: repository.root, env: environmentOf(repository, extra), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let over = false;
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.stdin.on('error', () => undefined);
  child.stdin.end(input);
  const done = new Promise<Result>((resolveDone) => {
    child.once('close', (code, signal) => {
      over = true;
      resolveDone({ status: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
  const handle: Running = { pid: child.pid ?? 0, done, ended: () => over, kill: () => { if (!over) child.kill('SIGKILL'); } };
  running.add(handle);
  return handle;
}

/** Starts a command of the state script. */
function start(repository: Repository, args: readonly string[], extra: Readonly<Record<string, string>> = {}, input = ''): Running {
  return startNode(repository, [STATE_SCRIPT, ...args, '--repository', repository.root], extra, input);
}

async function command(repository: Repository, args: readonly string[], extra: Readonly<Record<string, string>> = {}, input = ''): Promise<Result> {
  return start(repository, args, extra, input).done;
}

async function succeed(repository: Repository, args: readonly string[], input = ''): Promise<void> {
  const result = await command(repository, args, {}, input);
  expect(result.status, result.stderr).toBe(0);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

/** Waits until `process` has announced `<pid>.<name>` in `directory`; fails when it ends without announcing it. */
async function announced(directory: string, process_: Running, name: 'ready' | 'held'): Promise<void> {
  const file = join(directory, `${process_.pid}.${name}`);
  const deadline = Date.now() + 60_000;
  while (!existsSync(file)) {
    if (process_.ended()) throw new Error(`process ${process_.pid} ended before it was ${name}: ${JSON.stringify(await process_.done)}`);
    if (Date.now() > deadline) throw new Error(`process ${process_.pid} was not ${name} in time`);
    await sleep(10);
  }
}

async function release(directory: string, process_: Running, name: 'go' | 'finish'): Promise<void> {
  await writeFile(join(directory, `${process_.pid}.${name}`), '');
}

async function temporary(prefix: string): Promise<string> {
  return trackTemporaryDirectory(await mkdtemp(join(tmpdir(), prefix)));
}

/** A directory for the announcements of one seam. */
function seamDirectory(): Promise<string> {
  return temporary('sdlc-wi0345-seam-');
}

/** A repository on master with a HOME of its own. */
async function emptyRepository(): Promise<Repository> {
  const root = await temporary('sdlc-wi0345-repository-');
  const home = await temporary('sdlc-wi0345-home-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, 'README.md', 'fixture\n');
  await commitAll(root, 'fixture');
  return { root, home };
}

/** A repository with an active work item whose scope request and amendment request pass their checks. */
async function requestRepository(): Promise<Repository> {
  const repository = await emptyRepository();
  const { root } = repository;
  const requirements = {
    items: [{ id: `${ID}_REQ_001`, name: 'one', description: 'x', reason: 'x', acceptanceCriteria: [{ id: CRITERION, description: 'The list names the files.' }] }],
  };
  await write(root, `${ITEMS}/${ID}/work-item.json`, workItem(ID, 'active', { requirements }));
  await write(root, `${ITEMS}/${ID}/steps/${TASK}-implementation.yaml`, [
    `taskUid: ${TASK}`, 'taskType: implementation', 'governance:', '  ownedPaths:', '  - src/a.ts',
    'task:', '  status: active', '  result: null', '  intent:', '    ownedPaths:', '    - src/a.ts', '',
  ].join('\n'));
  await commitAll(root, 'work item');
  await git(root, ['branch', `${ID}-branch`]);
  return repository;
}

function orchestrator(repository: Repository, ...path: string[]): string {
  return join(repository.root, '.git', 'sdlc-orchestrator', ...path);
}

function itemFile(repository: Repository, id = ID): string {
  return orchestrator(repository, 'items', `${id}.json`);
}

function pausesFile(repository: Repository): string {
  return orchestrator(repository, 'pauses.json');
}

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

async function events(repository: Repository, type: string): Promise<Array<Record<string, unknown>>> {
  let text = '';
  try {
    text = await readFile(orchestrator(repository, 'events.jsonl'), 'utf8');
  } catch {
    // no event yet
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === type);
}

/** The locks and temporary files in the state directory, and what `items/` holds besides `<ID>.json` files. */
async function leftovers(stateDirectory: string): Promise<string[]> {
  return (await listing(stateDirectory)).filter((path) => path.endsWith('.tmp')
    // an empty directory in which locks are created is not a lock
    || (path.startsWith('state-locks/') && path !== 'state-locks/' && path !== 'state-locks/items/')
    || (path.startsWith('items/') && path !== 'items/' && !/^items\/[A-Z]+-[0-9]+\.json$/u.test(path)));
}

/** A process id of a process that has ended. */
async function endedProcessId(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid ?? 0;
  await new Promise((done) => child.once('close', done));
  return pid;
}

interface Contender {
  readonly args: readonly string[];
  readonly input?: string;
}

/**
 * Two commands that contend: both are brought to the point before the lock is taken; `first` is let go, takes the lock
 * and keeps it; then `second` is let go, must still be waiting after a while, and both are let finish.
 */
async function contend(repository: Repository, first: Contender, second: Contender): Promise<readonly [Result, Result]> {
  const before = await seamDirectory();
  const held = await seamDirectory();
  const holder = start(repository, first.args, { SDLC_STATE_LOCK_TEST_BEFORE: before, SDLC_STATE_LOCK_TEST_HELD: held }, first.input);
  const waiter = start(repository, second.args, { SDLC_STATE_LOCK_TEST_BEFORE: before, SDLC_STATE_LOCK_TEST_WAIT_MS: LONG_WAIT_MS }, second.input);
  await announced(before, holder, 'ready');
  await announced(before, waiter, 'ready');
  await release(before, holder, 'go');
  await announced(held, holder, 'held');
  await release(before, waiter, 'go');
  await sleep(STILL_WAITING_MS);
  expect(waiter.ended(), 'the second process waits while the first holds the lock').toBe(false);
  await release(held, holder, 'finish');
  return Promise.all([holder.done, waiter.done]);
}

/** Two commands, each brought to the point before the lock is taken, then both let go. */
async function together(repository: Repository, commands: ReadonlyArray<readonly string[]>): Promise<Result[]> {
  const before = await seamDirectory();
  const started = commands.map((args) => start(repository, args, { SDLC_STATE_LOCK_TEST_BEFORE: before, SDLC_STATE_LOCK_TEST_WAIT_MS: LONG_WAIT_MS }));
  for (const process_ of started) await announced(before, process_, 'ready');
  for (const process_ of started) await release(before, process_, 'go');
  return Promise.all(started.map((process_) => process_.done));
}

/** Starts `args` and keeps it holding the lock of its change, before it writes. */
async function holding(repository: Repository, args: readonly string[], input = ''): Promise<{ readonly process: Running; finish(): Promise<Result> }> {
  const held = await seamDirectory();
  const holder = start(repository, args, { SDLC_STATE_LOCK_TEST_HELD: held }, input);
  await announced(held, holder, 'held');
  return {
    process: holder,
    finish: async () => {
      await release(held, holder, 'finish');
      return holder.done;
    },
  };
}

const HOLD = ['hold', '--work-item', ID, '--reason', 'the user took it over'];
const HANDOFF = ['handoff', '--work-item', ID, '--reason', 'gates failed'];

describe('one protected change of the item and pause state (WI-0345)', { timeout: TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0345-10000000_TC-BOTH-ORDERS
  it('WI-0345-10000000_TC-BOTH-ORDERS a hold and a handoff made at once both survive, whichever process takes the lock first', async () => {
    const hold: Contender = { args: HOLD };
    const handoff: Contender = { args: HANDOFF, input: 'the brief\n' };
    for (const [order, first, second] of [['hold first', hold, handoff], ['handoff first', handoff, hold]] as const) {
      const repository = await emptyRepository();
      const [left, right] = await contend(repository, first, second);
      expect([left.status, right.status], `${order}: ${left.stderr}${right.stderr}`).toEqual([0, 0]);
      const state = await json(itemFile(repository));
      expect(state.hold, order).toMatchObject({ reason: 'the user took it over' });
      expect(state.handoff, order).toMatchObject({ reason: 'gates failed', briefPath: orchestrator(repository, 'handoffs', `${ID}.md`) });
      expect(await leftovers(orchestrator(repository)), order).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-CONTENTION
  it('WI-0345-10000000_TC-CONTENTION eight processes that each add a different key to one item state at once all succeed', async () => {
    const repository = await emptyRepository();
    const script = join(await temporary('sdlc-wi0345-script-'), 'add-key.mjs');
    await writeFile(script, [
      `import { updateItemState } from ${JSON.stringify(pathToFileURL(LIBRARY).href)};`,
      'const [root, key] = process.argv.slice(2);',
      `updateItemState(root, ${JSON.stringify(ID)}, (current) => ({ ...current, [key]: 'value of ' + key }));`,
      '',
    ].join('\n'));
    const before = await seamDirectory();
    const keys = Array.from({ length: 8 }, (_value, index) => `key${index}`);
    const adders = keys.map((key) => startNode(repository, [script, repository.root, key], { SDLC_STATE_LOCK_TEST_BEFORE: before }));
    for (const adder of adders) await announced(before, adder, 'ready');
    await Promise.all(adders.map((adder) => release(before, adder, 'go')));
    const results = await Promise.all(adders.map((adder) => adder.done));
    expect(results.map((result) => result.status), results.map((result) => result.stderr).join('')).toEqual(keys.map(() => 0));
    expect(await json(itemFile(repository))).toEqual(Object.fromEntries(keys.map((key) => [key, `value of ${key}`])));
    expect(await leftovers(orchestrator(repository))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-DELETION
  it('WI-0345-10000000_TC-DELETION clearing the last key at the same time as another change ends as the two made one after the other', async () => {
    const clear: Contender = { args: ['clear', '--work-item', ID, '--key', 'handoff'] };
    const hold: Contender = { args: HOLD };
    for (const [order, first, second] of [['clear first', clear, hold], ['hold first', hold, clear]] as const) {
      const repository = await emptyRepository();
      await succeed(repository, HANDOFF, 'the brief\n');
      const [left, right] = await contend(repository, first, second);
      expect([left.status, right.status], `${order}: ${left.stderr}${right.stderr}`).toEqual([0, 0]);
      expect(Object.keys(await json(itemFile(repository))), order).toEqual(['hold']);
    }
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-OPEN-RECORD-ONCE
  it('WI-0345-10000000_TC-OPEN-RECORD-ONCE of two escalate, scope-request or amend-request runs exactly one records, the other is refused as open', async () => {
    const repository = await requestRepository();
    const escalate = ['escalate', '--work-item', ID, '--point', 'review', '--by', 'sdlc-reviewer', '--reason', 'it touches the area', '--area'];
    const scope = ['scope-request', '--work-item', ID, '--task', TASK, '--by', 'sdlc-implementer', '--reason', 'a test pins it', '--path'];
    const amend = ['amend-request', '--work-item', ID, '--by', 'sdlc-implementer', '--reason', 'it cannot be met', '--target', CRITERION, '--text'];
    const cases = [
      { name: 'escalate', key: 'escalation', base: escalate, values: ['ESCALATION-1', 'ESCALATION-2'], recorded: (record: any) => record.areas[0] },
      { name: 'scope-request', key: 'scopeRequest', base: scope, values: ['tests/first.test.ts', 'tests/second.test.ts'], recorded: (record: any) => record.paths[0] },
      { name: 'amend-request', key: 'amendment', base: amend, values: ['the first wording', 'the second wording'], recorded: (record: any) => record.amendments[0].text },
    ];
    for (const one of cases) {
      const results = await together(repository, one.values.map((value) => [...one.base, value]));
      expect(results.map((result) => result.status).sort(), `${one.name}: ${results.map((result) => result.stderr).join('')}`).toEqual([0, 2]);
      const winner = results.findIndex((result) => result.status === 0);
      expect(one.recorded((await json(itemFile(repository)))[one.key]), `${one.name}: the record of the run that exited 0`).toBe(one.values[winner]);
      expect(results[1 - winner].stdout, `${one.name}: refused as already open`).toContain('already open');
      expect(await events(repository, one.name), `${one.name}: one event`).toHaveLength(1);
    }
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-RESOLVE-ONCE
  it('WI-0345-10000000_TC-RESOLVE-ONCE two escalation-decide, scope-resolve or amend-resolve runs resolve an open record exactly once', async () => {
    const repository = await requestRepository();
    const cases = [
      {
        name: 'escalation-decide', key: 'escalation', none: 'has no open escalation to decide',
        open: ['escalate', '--work-item', ID, '--point', 'review', '--area', 'ESCALATION-1', '--by', 'sdlc-reviewer', '--reason', 'it touches the area'],
        resolve: ['escalation-decide', '--work-item', ID, '--decision', 'approved', '--by', 'the user', '--reason', 'fine'],
      },
      {
        name: 'scope-resolve', key: 'scopeRequest', none: 'has no open scope request',
        open: ['scope-request', '--work-item', ID, '--task', TASK, '--by', 'sdlc-implementer', '--reason', 'a test pins it', '--path', 'tests/first.test.ts'],
        resolve: ['scope-resolve', '--work-item', ID, '--decision', 'approved', '--by', 'sdlc-scope-request-reviewer'],
      },
      {
        name: 'amend-resolve', key: 'amendment', none: 'has no open amendment request',
        open: ['amend-request', '--work-item', ID, '--by', 'sdlc-implementer', '--reason', 'it cannot be met', '--target', CRITERION, '--text', 'a wording'],
        resolve: ['amend-resolve', '--work-item', ID, '--decision', 'approved', '--by', 'sdlc-reviewer'],
      },
    ];
    for (const one of cases) {
      await succeed(repository, one.open);
      const results = await together(repository, [one.resolve, one.resolve]);
      expect(results.map((result) => result.status).sort(), `${one.name}: ${results.map((result) => result.stderr).join('')}`).toEqual([0, 1]);
      const refused = results.find((result) => result.status === 1);
      expect(refused?.stderr, one.name).toContain(`${ID} ${one.none}`);
      expect(existsSync(itemFile(repository)) ? (await json(itemFile(repository)))[one.key] : undefined, `${one.name}: the record is gone`).toBeUndefined();
      expect(await events(repository, one.name), `${one.name}: one event`).toHaveLength(1);
    }
    expect((await json(itemFile(repository))).escalationDecisions, 'one decision of the one escalation').toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-PAUSES
  it('WI-0345-10000000_TC-PAUSES two pause runs, and a pause with a resume of another stage, made at once both take effect', async () => {
    const repository = await emptyRepository();
    const stages = async (): Promise<string[]> => ((await json(pausesFile(repository))).pauses as Array<{ stage: string }>).map((pause) => pause.stage).sort();
    const pauses = await contend(repository, { args: ['pause', '--stage', 'implement'] }, { args: ['pause', '--stage', 'review'] });
    expect(pauses.map((result) => result.status), pauses.map((result) => result.stderr).join('')).toEqual([0, 0]);
    expect(await stages()).toEqual(['implement', 'review']);
    await succeed(repository, ['resume', '--stage', 'review']);

    const mixed = await contend(repository, { args: ['pause', '--stage', 'review'] }, { args: ['resume', '--stage', 'implement'] });
    expect(mixed.map((result) => result.status), mixed.map((result) => result.stderr).join('')).toEqual([0, 0]);
    expect(await stages()).toEqual(['review']);
    expect(await leftovers(orchestrator(repository))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-BUSY-ERROR
  it('WI-0345-10000000_TC-BUSY-ERROR a change that finds the lock held beyond the bound exits 1 with a retry line and changes nothing', async () => {
    const repository = await emptyRepository();
    const bound = 1_000;
    const short = { SDLC_STATE_LOCK_TEST_WAIT_MS: String(bound) };
    await succeed(repository, HANDOFF, 'the earlier brief\n');
    await succeed(repository, ['pause', '--stage', 'implement']);
    const brief = orchestrator(repository, 'handoffs', `${ID}.md`);

    const refused = async (args: readonly string[], subject: string, holder: number, input = ''): Promise<void> => {
      const before = [await readFile(itemFile(repository)), await readFile(pausesFile(repository)), await readFile(brief)];
      const logged = [...await events(repository, args[0]!)].length;
      const started = Date.now();
      const result = await command(repository, args, short, input);
      expect(Date.now() - started, `${args[0]}: ends within five seconds after the bound`).toBeLessThan(bound + 5_000);
      expect(result.status, `${args[0]}: ${result.stderr}`).toBe(1);
      const lines = result.stderr.split('\n').filter(Boolean);
      expect(lines, `${args[0]}: one line`).toHaveLength(1);
      expect(lines[0]).toContain(subject);
      expect(lines[0]).toContain(`process ${holder}`);
      expect(lines[0]).toContain('the state was not changed');
      expect(lines[0]).toContain('can be run again');
      expect([await readFile(itemFile(repository)), await readFile(pausesFile(repository)), await readFile(brief)], `${args[0]}: nothing changed`).toEqual(before);
      expect(await events(repository, args[0]!), `${args[0]}: no event`).toHaveLength(logged);
    };

    const item = await holding(repository, ['flag', '--work-item', ID, '--by', 'holder', '--reason', 'held']);
    await refused(HOLD, `work item ${ID}`, item.process.pid);
    await refused(HANDOFF, `work item ${ID}`, item.process.pid, 'a later brief\n');
    await refused(['clear', '--work-item', ID, '--key', 'handoff'], `work item ${ID}`, item.process.pid);
    const paused = await holding(repository, ['pause', '--stage', 'plan']);
    await refused(['pause', '--stage', 'review'], `the pause file ${pausesFile(repository)}`, paused.process.pid);
    expect((await item.finish()).status).toBe(0);
    expect((await paused.finish()).status).toBe(0);

    const hold = await command(repository, HOLD, short);
    expect(hold.status, hold.stderr).toBe(0);
    const pause = await command(repository, ['pause', '--stage', 'review'], short);
    expect(pause.status, pause.stderr).toBe(0);
    expect((await json(itemFile(repository))).hold).toMatchObject({ reason: 'the user took it over' });
    expect(((await json(pausesFile(repository))).pauses as Array<{ stage: string }>).map((entry) => entry.stage).sort()).toEqual(['implement', 'plan', 'review']);
    expect(await leftovers(orchestrator(repository))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-TRAIN-ERROR-LINE
  it('WI-0345-10000000_TC-TRAIN-ERROR-LINE the merge train names a clear and a flag that fail on a held state lock in its merged line', async () => {
    const fx = await createFixture();
    await commit(fx, fx.main, { '.docs/work-items/WI-0900/work-item.json': `${JSON.stringify({ workItemId: 'WI-0900', status: 'planned', title: 'a dependency' }, null, 2)}\n` }, 'WI-0900 is a work item');
    await addPlans(fx, [{ id: 'WI-0301', dependsOn: ['WI-0900'], breakRecord: true }]);
    const before = await masterTip(fx);
    const repository: Repository = { root: fx.main, home: fx.environment.HOME! };
    const holder = await holding(repository, ['hold', '--work-item', 'WI-0301', '--reason', 'held by the test']);
    const state = orchestratorFile(fx, 'items', 'WI-0301.json');
    const recorded = await readFile(state);

    const result = await pass(fx, { SDLC_STATE_LOCK_TEST_WAIT_MS: '1000' });
    expect(result.status, result.stderr).toBe(0);
    const merged = await trainGit(fx, ['rev-parse', 'refs/heads/master']);
    expect(merged, 'the plan is merged').not.toBe(before);
    expect(await trainGit(fx, ['log', '-1', '--format=%s', merged])).toBe("Merge branch 'WI-0301-planning'");
    const lines = outputLines(result);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.startsWith(`merged WI-0301 at ${merged}; `), line).toBe(true);
    const error = `sdlc-orchestrator-state: the state of work item WI-0301 is locked by process ${holder.process.pid} `;
    expect(line).toContain(`clear --key planning failed: ${error}`);
    expect(line).toContain(`flag failed: ${error}`);
    expect(line, 'the reason of the flag that failed is kept').toContain('its reason: work-item validate failed after the merge');
    expect(line).not.toContain('flagged:');
    expect(await readFile(state), 'the item state is unchanged').toEqual(recorded);
    expect((await trainItemState(fx, 'WI-0301')).needsUser).toBeUndefined();

    expect((await holder.finish()).status).toBe(0);
    await succeed(repository, ['clear', '--work-item', 'WI-0301', '--key', 'planning']);
    await succeed(repository, ['flag', '--work-item', 'WI-0301', '--by', 'sdlc-merge-train', '--reason', 'it does not validate']);
    const after = await trainItemState(fx, 'WI-0301');
    expect(after.planning).toBeUndefined();
    expect(after.needsUser).toMatchObject({ by: 'sdlc-merge-train' });
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-DIFFERENT-ITEMS
  it('WI-0345-10000000_TC-DIFFERENT-ITEMS a change of one work item does not wait for the lock of another', async () => {
    const repository = await emptyRepository();
    const holder = await holding(repository, HOLD);
    const other = await command(repository, ['hold', '--work-item', 'WI-0002', '--reason', 'another item']);
    expect(other.status, other.stderr).toBe(0);
    expect(holder.process.ended(), 'the holder of the other item still holds its lock').toBe(false);
    expect((await json(itemFile(repository, 'WI-0002'))).hold).toMatchObject({ reason: 'another item' });
    expect(existsSync(itemFile(repository)), 'the holder has not written yet').toBe(false);
    expect((await holder.finish()).status).toBe(0);
    expect((await json(itemFile(repository))).hold).toMatchObject({ reason: 'the user took it over' });
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-OWNER-RELEASE
  it('WI-0345-10000000_TC-OWNER-RELEASE an old holder whose lock was recovered does not release the lock of the new holder', async () => {
    const repository = await emptyRepository();
    const old = await holding(repository, HOLD);
    const lock = orchestrator(repository, 'state-locks', 'items', `${ID}.lock`);
    const [token] = await readdir(lock);
    expect(token, 'the lock records its holder').toMatch(new RegExp(`^${old.process.pid}-`, 'u'));
    // The old holder is judged gone: its record now names a process that has ended, and the next taker recovers the lock.
    await rename(join(lock, token!), join(lock, token!.replace(/^[0-9]+/u, String(await endedProcessId()))));
    const next = await holding(repository, HANDOFF, 'the brief\n');
    expect((await old.finish()).status).toBe(0);
    expect(await readdir(lock), 'the lock of the new holder is still held').toEqual([expect.stringMatching(new RegExp(`^${next.process.pid}-`, 'u'))]);

    const third = start(repository, ['flag', '--work-item', ID, '--by', 'third', '--reason', 'it waits'], { SDLC_STATE_LOCK_TEST_WAIT_MS: LONG_WAIT_MS });
    await sleep(STILL_WAITING_MS);
    expect(third.ended(), 'the third process waits for the new holder').toBe(false);
    expect((await next.finish()).status).toBe(0);
    const result = await third.done;
    expect(result.status, result.stderr).toBe(0);
    const state = await json(itemFile(repository));
    expect(state.handoff).toMatchObject({ reason: 'gates failed' });
    expect(state.needsUser).toMatchObject({ by: 'third' });
    expect(await leftovers(orchestrator(repository))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-KILLED-WRITER
  it('WI-0345-10000000_TC-KILLED-WRITER a writer killed while it holds the lock leaves valid JSON, and the next changes recover', async () => {
    const repository = await emptyRepository();
    await succeed(repository, ['flag', '--work-item', ID, '--by', 'earlier', '--reason', 'earlier state']);
    await succeed(repository, ['pause', '--stage', 'implement']);
    const kill = async (args: readonly string[], file: string, unfinished: string | undefined): Promise<number> => {
      const before = await readFile(file, 'utf8');
      const holder = await holding(repository, args);
      if (unfinished !== undefined) await writeFile(`${unfinished}.${holder.process.pid}.tmp`, '{"half":');
      holder.process.kill();
      await holder.process.done;
      expect(await readFile(file, 'utf8'), 'the file holds the state before the killed change').toBe(before);
      expect(JSON.parse(before)).toBeTypeOf('object');
      return holder.process.pid;
    };
    const changeItem = ['rereview', '--work-item', ID, '--tip', 'abcdef1', '--by', 'killed', '--file', 'a.ts'];

    await kill(changeItem, itemFile(repository), undefined);
    const [hold, handoff] = await Promise.all([command(repository, HOLD), command(repository, HANDOFF, {}, 'the brief\n')]);
    expect([hold.status, handoff.status], `${hold.stderr}${handoff.stderr}`).toEqual([0, 0]);
    expect(Object.keys(await json(itemFile(repository))).sort()).toEqual(['handoff', 'hold', 'needsUser']);
    expect(await leftovers(orchestrator(repository))).toEqual([]);

    const killed = await kill(changeItem, itemFile(repository), itemFile(repository));
    // What a process killed while it was taking a lock leaves beside it.
    const staged = orchestrator(repository, 'state-locks', 'items', `${ID}.lock.${killed}-0`);
    await mkdir(staged);
    await writeFile(join(staged, `${killed}-0`), '');
    await succeed(repository, ['wait-planning', '--work-item', ID, '--on', 'WI-0002', '--by', 'next', '--reason', 'r']);
    expect(Object.keys(await json(itemFile(repository))).sort()).toEqual(['handoff', 'hold', 'needsUser', 'planningWait']);
    expect(await leftovers(orchestrator(repository))).toEqual([]);

    await kill(['pause', '--stage', 'review'], pausesFile(repository), pausesFile(repository));
    await succeed(repository, ['pause', '--stage', 'plan']);
    expect(((await json(pausesFile(repository))).pauses as Array<{ stage: string }>).map((entry) => entry.stage)).toEqual(['implement', 'plan']);
    expect(await leftovers(orchestrator(repository))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0345-10000000_TC-NO-LEFTOVERS
  it('WI-0345-10000000_TC-NO-LEFTOVERS uncontended changes leave no lock or temporary file, and status changes nothing and waits for no lock', async () => {
    const repository = await emptyRepository();
    for (const args of [HOLD, ['pause', '--stage', 'implement'], ['resume', '--stage', 'implement'], ['clear', '--work-item', ID, '--key', 'hold'], ['hold', '--work-item', 'WI-0002']]) {
      await succeed(repository, args);
      expect(await leftovers(orchestrator(repository)), args[0]).toEqual([]);
    }
    await succeed(repository, HOLD);
    const snapshot = async (): Promise<Array<[string, string]>> => Promise.all((await listing(orchestrator(repository)))
      .map(async (path): Promise<[string, string]> => [path, path.endsWith('/') ? '' : await readFile(orchestrator(repository, path), 'utf8')]));
    const before = await snapshot();
    const listed = await command(repository, ['status']);
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).items).toEqual({ 'WI-0002': await json(itemFile(repository, 'WI-0002')), [ID]: await json(itemFile(repository)) });
    expect(await snapshot(), 'status leaves the state directory as it was').toEqual(before);

    const item = await holding(repository, HOLD);
    const paused = await holding(repository, ['pause', '--stage', 'review']);
    const whileHeld = await command(repository, ['status'], { SDLC_STATE_LOCK_TEST_WAIT_MS: LONG_WAIT_MS });
    expect(whileHeld.status, whileHeld.stderr).toBe(0);
    expect(Object.keys(JSON.parse(whileHeld.stdout).items).sort()).toEqual(['WI-0002', ID]);
    expect([item.process.ended(), paused.process.ended()], 'both holders still hold their locks').toEqual([false, false]);
    expect((await item.finish()).status).toBe(0);
    expect((await paused.finish()).status).toBe(0);
    expect(await leftovers(orchestrator(repository))).toEqual([]);
  });
});
