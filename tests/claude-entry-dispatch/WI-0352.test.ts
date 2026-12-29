/**
 * Tests of WI-0352: a `STATE gate-run` call whose command line is a record validation starts its command at once, without a
 * `gateConcurrency` turn, and every other call waits for a turn as before.
 *
 * Every test starts the state script of this checkout as a child process in a temporary repository (a main checkout and a
 * linked worktree), with a temporary HOME and sdlc home. The effective configuration and the event log live in that
 * repository's own Git common directory. Every program a command line names is a stand-in that records its starts and ends
 * and, when the test says so, holds until the test releases it: `sdlc`, `yarn`, `npx`, `schema-validate` and `gate-command`
 * on the PATH of the child processes, and the `bin/cli.js` and state script of fixture package directories. No test runs
 * the sdlc CLI, a gate or a test runner.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { childEnvironment, cleanupTemporaryDirectories, git, scripts, sdlcCheckoutRoot, trackTemporaryDirectory } from '../support/claude-entry-dispatch.js';
import { sleep, waitFor } from '../support/primary-gates.js';

const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');

// Generous: every test starts several node processes, and the suite may run on a loaded host.
const TEST_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_MS = 30_000;
// How long a waiting run is watched once it has its place in the queue: more than two of its looks at the queue
// (GATE_TURN_POLL_MS is 100). Only a broken rule can make a command start inside it, so a slow host can let such a defect
// pass unnoticed but never fails a correct run.
const HOLD_MS = 250;

/** The record validation most tests run. */
const VALIDATE = 'sdlc work-item validate --work-item WI-0001 --json';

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
 * The stand-in of every program: it records its start (program, arguments, working directory, pid), holds until
 * <program>.release exists when <program>.spec.json says so, writes the spec's bytes, records its end and exits with the
 * spec's code or kills itself with the spec's signal.
 */
const STAND_IN_SOURCE = `
const { appendFileSync, existsSync, readFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
module.exports = (coordination, program, args) => {
  let spec = {};
  try {
    spec = JSON.parse(readFileSync(join(coordination, program + '.spec.json'), 'utf8'));
  } catch {}
  const record = (file) => appendFileSync(join(coordination, file), JSON.stringify({ program, args, cwd: process.cwd(), pid: process.pid }) + '\\n');
  record('starts.jsonl');
  const finish = () => {
    if (spec.stdout) writeSync(1, Buffer.from(spec.stdout, 'base64'));
    if (spec.stderr) writeSync(2, Buffer.from(spec.stderr, 'base64'));
    record('ends.jsonl');
    if (spec.signal) process.kill(process.pid, spec.signal);
    else process.exit(spec.exitCode ?? 0);
  };
  if (!spec.hold) return finish();
  const timer = setInterval(() => {
    // A program the test left behind ends once its temporary directory is removed.
    if (!existsSync(coordination)) process.exit(1);
    if (existsSync(join(coordination, program + '.release'))) {
      clearInterval(timer);
      finish();
    }
  }, 20);
};
`;

interface Fixture {
  readonly main: string;
  readonly worktree: string;
  readonly coordination: string;
  /** An sdlc package directory inside the main checkout, with stand-ins for its bin/cli.js and its state script. */
  readonly pkg: string;
  readonly events: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Writes a stand-in for `program` at `path` (CommonJS, or an ES module for a .mjs path) and makes it executable. */
  standIn(path: string, program: string): Promise<void>;
  /** A package directory with the given package.json name (none without one) and a stand-in bin/cli.js. */
  packageDirectory(directory: string, name: string | undefined, program: string): Promise<void>;
}

async function configure(main: string, config: Readonly<Record<string, unknown>>): Promise<void> {
  await mkdir(join(main, '.git', 'sdlc-orchestrator'), { recursive: true });
  await writeFile(join(main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}

async function sdlcPackageName(): Promise<string> {
  return (JSON.parse(await readFile(join(sdlcCheckoutRoot, 'package.json'), 'utf8')) as { name: string }).name;
}

async function gateRunFixture(gateConcurrency = 2): Promise<Fixture> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-validation-turn-'))));
  const main = join(base, 'main');
  const worktree = join(base, 'worktree');
  const coordination = join(base, 'coordination');
  const bin = join(base, 'bin');
  const home = join(base, 'home');
  const sdlcHome = join(base, 'sdlc-home');
  for (const directory of [main, coordination, bin, home, sdlcHome]) await mkdir(directory, { recursive: true });
  await git(main, ['init', '--quiet', '--initial-branch=master']);
  await writeFile(join(main, 'README.md'), 'gate-run fixture\n');
  await git(main, ['add', 'README.md']);
  await git(main, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
  await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-branch', worktree]);
  // Always written: without it the state script would read the live orchestrator configuration.
  await configure(main, { gateConcurrency });

  const standInModule = join(base, 'stand-in.cjs');
  await writeFile(standInModule, STAND_IN_SOURCE);
  const standIn = async (path: string, program: string) => {
    const call = `standIn(${JSON.stringify(coordination)}, ${program === 'gate-command' ? 'process.argv[2]' : JSON.stringify(program)}, process.argv.slice(2));\n`;
    const load = path.endsWith('.mjs') ? `import standIn from ${JSON.stringify(standInModule)};\n` : `const standIn = require(${JSON.stringify(standInModule)});\n`;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!${process.execPath}\n${load}${call}`);
    await chmod(path, 0o755);
  };
  const packageDirectory = async (directory: string, name: string | undefined, program: string) => {
    await standIn(join(directory, 'bin', 'cli.js'), program);
    if (name !== undefined) await writeFile(join(directory, 'package.json'), `${JSON.stringify({ name })}\n`);
  };
  for (const program of ['sdlc', 'yarn', 'npx', 'schema-validate', 'gate-command']) await standIn(join(bin, program), program);

  const pkg = join(main, 'pkg');
  await packageDirectory(pkg, await sdlcPackageName(), 'cli');
  await standIn(join(pkg, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'state');
  await mkdir(join(pkg, '.claude', 'agents'), { recursive: true });

  const environment = childEnvironment(home, sdlcHome, { PATH: `${bin}:${process.env.PATH ?? ''}` });
  return { main, worktree, coordination, pkg, events: join(main, '.git', 'sdlc-orchestrator', 'events.jsonl'), environment, standIn, packageDirectory };
}

interface ProgramSpec {
  readonly hold?: boolean;
  readonly exitCode?: number;
  readonly signal?: NodeJS.Signals;
  readonly stdout?: Buffer;
  readonly stderr?: Buffer;
}

/** How the stand-in `program` behaves from its next start on. */
async function behaves(fx: Fixture, program: string, spec: ProgramSpec): Promise<void> {
  const encoded = { ...spec, stdout: spec.stdout?.toString('base64'), stderr: spec.stderr?.toString('base64') };
  await writeFile(join(fx.coordination, `${program}.spec.json`), JSON.stringify(encoded));
}

/** The command line of a gate command `name` that is no record validation, behaving as `spec` says. */
async function gateCommand(fx: Fixture, name: string, spec: ProgramSpec = {}): Promise<string> {
  await behaves(fx, name, spec);
  return `gate-command ${name}`;
}

async function release(fx: Fixture, program: string): Promise<void> {
  await writeFile(join(fx.coordination, `${program}.release`), '');
}

interface Mark {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly pid: number;
}

async function jsonLines<T>(file: string): Promise<T[]> {
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as T);
}

async function marks(fx: Fixture, kind: 'starts' | 'ends', program?: string): Promise<Mark[]> {
  return (await jsonLines<Mark>(join(fx.coordination, `${kind}.jsonl`))).filter((mark) => program === undefined || mark.program === program);
}

const starts = (fx: Fixture, program: string, count = 1) =>
  waitFor(`${count} start(s) of ${program}`, async () => (await marks(fx, 'starts', program)).length >= count, WAIT_TIMEOUT_MS);

interface RunResult {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

interface Run {
  readonly done: Promise<RunResult>;
  /** Whether the state script has exited. */
  ended(): boolean;
}

/** Starts the state script with `args` in `cwd`, in a process group of its own. */
function startState(fx: Fixture, cwd: string, args: readonly string[]): Run {
  const child = spawn(process.execPath, [stateScript, ...args], { cwd, env: fx.environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let ended = false;
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const done = new Promise<RunResult>((resolveRun, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      ended = true;
      resolveRun({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
  return { done, ended: () => ended };
}

function gateRun(fx: Fixture, cwd: string, workItemId: string, agent: string, command: string, options: readonly string[] = []): Run {
  return startState(fx, cwd, ['gate-run', '--work-item', workItemId, '--agent', agent, '--command', command, ...options]);
}

/** The result of `run`, which must end within the wait time; `what` names it when it does not. */
async function finished(run: Run, what: string): Promise<RunResult> {
  await waitFor(`${what} to end`, async () => run.ended(), WAIT_TIMEOUT_MS);
  return run.done;
}

/** Starts two gate runs of other work items whose commands hold until released, so that both turns are taken. */
async function takeBothTurns(fx: Fixture): Promise<Run[]> {
  const holders = [
    gateRun(fx, fx.worktree, 'WI-0002', 'run-holder-a', await gateCommand(fx, 'holder-a', { hold: true })),
    gateRun(fx, fx.worktree, 'WI-0003', 'run-holder-b', await gateCommand(fx, 'holder-b', { hold: true })),
  ];
  await starts(fx, 'holder-a');
  await starts(fx, 'holder-b');
  return holders;
}

interface LoggedEvent {
  readonly type: string;
  readonly runId?: string;
  readonly workItemId?: string;
  readonly agent?: string;
  readonly command?: string;
  readonly turn?: boolean;
  readonly waitMs?: number;
  readonly runMs?: number;
  readonly exitCode?: number;
}

async function gateEvents(fx: Fixture): Promise<LoggedEvent[]> {
  return (await jsonLines<LoggedEvent>(fx.events)).filter((event) => event.type === 'gate-start' || event.type === 'gate-end');
}

const logged = (fx: Fixture, type: string, agent: string) =>
  waitFor(`the ${type} event of ${agent}`, async () => (await gateEvents(fx)).some((event) => event.type === type && event.agent === agent), WAIT_TIMEOUT_MS);

/** The one event of `type` of the run of `agent`; fails when there is none or more than one. */
async function eventOf(fx: Fixture, type: string, agent: string): Promise<LoggedEvent> {
  const found = (await gateEvents(fx)).filter((event) => event.type === type && event.agent === agent);
  expect(found, `${agent}: one ${type} event`).toHaveLength(1);
  return found[0];
}

const turnDirectory = (fx: Fixture) => join(fx.main, '.git', 'sdlc-orchestrator', 'gate-turns');

/** The number of turn files that hold a ticket. */
async function ticketed(fx: Fixture): Promise<number> {
  try {
    const names = await readdir(turnDirectory(fx));
    return (await Promise.all(names.map((name) => readFile(join(turnDirectory(fx), name), 'utf8').catch(() => '')))).filter((content) => content !== '').length;
  } catch {
    return 0;
  }
}

describe('WI-0352 record validations take no gate turn', () => {
  // SDLC-TEST-CASE: WI-0352-10000000_TC-STARTS-WITH-TURNS-TAKEN
  it('WI-0352-10000000_TC-STARTS-WITH-TURNS-TAKEN starts each of the eleven forms of a record validation while every turn is taken', async () => {
    const fx = await gateRunFixture();
    await behaves(fx, 'sdlc', { exitCode: 11 });
    await behaves(fx, 'cli', { exitCode: 12 });
    await behaves(fx, 'state', { exitCode: 13 });
    const holders = await takeBothTurns(fx);
    const cli = join(fx.pkg, 'bin', 'cli.js');
    const state = join(fx.pkg, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');
    const forms: readonly (readonly [command: string, cwd: string, program: string, exitCode: number])[] = [
      [VALIDATE, fx.main, 'sdlc', 11],
      ['sdlc task validate --task WI-0001-20000000 --json', fx.main, 'sdlc', 11],
      ['sdlc work-item trace --work-item WI-0001', fx.main, 'sdlc', 11],
      ['sdlc --repository some-repository work-item validate --work-item WI-0001 --json', fx.main, 'sdlc', 11],
      ['node ./bin/cli.js work-item validate --work-item WI-0001 --json', fx.pkg, 'cli', 12],
      ['./bin/cli.js work-item validate --work-item WI-0001 --json', fx.pkg, 'cli', 12],
      [`node ${cli} task validate --task WI-0001-20000000 --json`, fx.main, 'cli', 12],
      [`node ${cli} work-item trace --work-item WI-0001`, fx.worktree, 'cli', 12],
      [`node ${state} validate --work-item WI-0001`, fx.main, 'state', 13],
      [`node ${fx.pkg}/.claude/agents/../scripts/sdlc-orchestrator-state.mjs validate --work-item WI-0001`, fx.main, 'state', 13],
      ['node .claude/scripts/sdlc-orchestrator-state.mjs validate --work-item WI-0001', fx.pkg, 'state', 13],
    ];
    for (const [index, [command, cwd, program, exitCode]] of forms.entries()) {
      const before = (await marks(fx, 'starts', program)).length;
      const result = await finished(gateRun(fx, cwd, 'WI-0001', `run-${index}`, command), command);
      expect(result.code, `${command}: the exit code of its program (stderr: ${result.stderr.toString('utf8')})`).toBe(exitCode);
      expect((await marks(fx, 'starts', program)).length - before, `${command}: its program started exactly once`).toBe(1);
      expect([...await marks(fx, 'ends', 'holder-a'), ...await marks(fx, 'ends', 'holder-b')], `${command}: both turns are still taken`).toEqual([]);
    }
    await release(fx, 'holder-a');
    await release(fx, 'holder-b');
    expect((await Promise.all(holders.map((run) => finished(run, 'a holding call')))).map((result) => result.code), 'the holding calls exit 0').toEqual([0, 0]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0352-10000000_TC-NOT-COUNTED
  it('WI-0352-10000000_TC-NOT-COUNTED does not count a running record validation toward the limit', async () => {
    const fx = await gateRunFixture(1);
    await behaves(fx, 'sdlc', { hold: true });
    const validation = gateRun(fx, fx.main, 'WI-0001', 'run-validation', VALIDATE);
    await starts(fx, 'sdlc');
    // The same work item, agent, command and directory while the first still runs: it runs its own command at once.
    const again = gateRun(fx, fx.main, 'WI-0001', 'run-validation', VALIDATE);
    await starts(fx, 'sdlc', 2);
    const other = gateRun(fx, fx.worktree, 'WI-0002', 'run-other', await gateCommand(fx, 'other', { exitCode: 5 }));
    expect((await finished(other, 'the other gate run')).code, 'the exit code of the other command').toBe(5);
    expect(await marks(fx, 'starts', 'other'), 'the other command ran once').toHaveLength(1);
    expect(await marks(fx, 'ends', 'sdlc'), 'both validations still run').toEqual([]);
    await release(fx, 'sdlc');
    expect((await finished(validation, 'the validation')).code).toBe(0);
    expect((await finished(again, 'the second validation')).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0352-10000000_TC-LOAD-RUN
  it('WI-0352-10000000_TC-LOAD-RUN neither waits for a load-run of another work item nor holds one back', async () => {
    const fx = await gateRunFixture();
    const loadRun = (command: string) => startState(fx, fx.main, ['load-run', '--work-item', 'WI-0002', '--agent', 'run-load', '--command', command]);

    const load = loadRun(await gateCommand(fx, 'load', { hold: true }));
    await starts(fx, 'load');
    expect((await finished(gateRun(fx, fx.main, 'WI-0001', 'run-validation', VALIDATE), 'the validation beside a load-run')).code).toBe(0);
    expect(await marks(fx, 'ends', 'load'), 'the load command still runs').toEqual([]);
    await release(fx, 'load');
    expect((await finished(load, 'the load-run')).code).toBe(0);

    await behaves(fx, 'sdlc', { hold: true });
    const validation = gateRun(fx, fx.main, 'WI-0001', 'run-validation', VALIDATE);
    await starts(fx, 'sdlc', 2);
    const later = loadRun(await gateCommand(fx, 'later-load'));
    expect((await finished(later, 'the load-run beside a validation')).code).toBe(0);
    expect(await marks(fx, 'ends', 'sdlc'), 'the second validation still runs: only the first has ended').toHaveLength(1);
    await release(fx, 'sdlc');
    expect((await finished(validation, 'the held validation')).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0352-10000000_TC-CONFIGURED-GATE-WAITS
  it('WI-0352-10000000_TC-CONFIGURED-GATE-WAITS lets a gate of the work item\'s claim take a turn although it has the words of a record validation', async () => {
    const fx = await gateRunFixture();
    // The gate is a gate of the claim of WI-0001 only.
    await configure(fx.main, { gateConcurrency: 2, gates: [VALIDATE] });
    const claim = await finished(startState(fx, fx.main, ['claim', '--work-item', 'WI-0001', '--stage', 'implement', '--agent', 'sdlc-implementer']), 'the claim');
    expect(claim.code, `claim: ${claim.stderr.toString('utf8')}`).toBe(0);
    await configure(fx.main, { gateConcurrency: 2, gates: [] });
    const gatesOf = async (...args: string[]) => (await finished(startState(fx, fx.main, ['gates', ...args]), 'gates')).stdout.toString('utf8');
    expect(await gatesOf(), 'the effective configuration holds no gate').toBe('');
    expect(await gatesOf('--work-item', 'WI-0001'), 'the claim holds it').toBe(`${VALIDATE}\n`);

    await behaves(fx, 'sdlc', { exitCode: 6 });
    const holders = await takeBothTurns(fx);
    const gate = gateRun(fx, fx.main, 'WI-0001', 'run-gate', VALIDATE);
    await logged(fx, 'gate-start', 'run-gate');
    // The gate is compared word by word, so more spaces between the words make it no validation either.
    const spaced = gateRun(fx, fx.main, 'WI-0001', 'run-spaced', VALIDATE.replace('validate ', 'validate  '));
    await logged(fx, 'gate-start', 'run-spaced');
    await waitFor('the gate calls to have their places in the queue', async () => (await ticketed(fx)) + [gate, spaced].filter((run) => run.ended()).length === 4, WAIT_TIMEOUT_MS);
    await sleep(HOLD_MS);
    const control = gateRun(fx, fx.main, 'WI-0001', 'run-control', 'sdlc task validate --task WI-0001-20000000 --json');
    expect((await finished(control, 'the control, which the claim does not list as a gate')).code).toBe(6);
    expect(await eventOf(fx, 'gate-start', 'run-gate'), 'the gate takes a turn').not.toHaveProperty('turn');
    expect(await eventOf(fx, 'gate-start', 'run-spaced'), 'so does the gate with more spaces').not.toHaveProperty('turn');
    expect((await marks(fx, 'starts', 'sdlc')).map((mark) => mark.args.slice(0, 2)), 'only the control has started').toEqual([['task', 'validate']]);

    await release(fx, 'holder-a');
    expect((await finished(gate, 'the gate')).code, 'the exit code of the gate').toBe(6);
    expect((await finished(spaced, 'the gate with more spaces')).code).toBe(6);
    expect((await marks(fx, 'starts', 'sdlc')).filter((mark) => mark.args[0] === 'work-item'), 'each gate call ran once').toHaveLength(2);
    expect(await eventOf(fx, 'gate-end', 'run-gate'), 'its end event').not.toHaveProperty('turn');
    await release(fx, 'holder-b');
    await Promise.all(holders.map((run) => finished(run, 'a holding call')));
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0352-10000000_TC-OTHER-COMMANDS-WAIT
  it('WI-0352-10000000_TC-OTHER-COMMANDS-WAIT gives no other wording of a command and no option a run without a turn', async () => {
    const fx = await gateRunFixture();
    const name = await sdlcPackageName();
    const nopkg = join(fx.main, 'nopkg');
    const otherPackage = join(fx.main, 'other-package');
    const assign = join(fx.main, 'assign');
    await fx.packageDirectory(nopkg, undefined, 'cli-without-package');
    await fx.standIn(join(nopkg, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'state-without-package');
    await fx.packageDirectory(otherPackage, `not-${name}`, 'cli-of-another-package');
    await fx.standIn(join(fx.pkg, 'bin', 'other.js'), 'another-file');
    await fx.packageDirectory(join(assign, 'A=b'), name, 'cli-behind-assignment');
    const state = join(fx.pkg, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');
    const args = '--work-item WI-0001 --json';

    const calls: readonly (readonly [command: string, cwd?: string, options?: readonly string[]])[] = [
      // (a) test runners and other gate commands, the schema gate of SKILL.md section 8 among them
      ['yarn test'],
      ['npx vitest run tests/a.test.ts'],
      ['yarn typecheck'],
      ['HOME="$PWD/.schema-validate-home" env -u SDLC_CONFIG schema-validate --root schemas $(find schemas -type f -name \'*.schema.json\' -print | sort)'],
      // (b) a record validation followed by another command
      [`${VALIDATE}; yarn test`],
      [`${VALIDATE} && true`],
      [`${VALIDATE} || yarn test`],
      [`${VALIDATE} | yarn test`],
      [`${VALIDATE} & yarn test`],
      [`${VALIDATE}\nyarn test`],
      // (c) a substitution, a redirection, a quoted word
      ['sdlc work-item validate --work-item $(yarn test)'],
      ['sdlc work-item validate --work-item `yarn test`'],
      [`${VALIDATE} > out.txt`],
      ['sdlc work-item validate --work-item \'WI-0001\' --json'],
      // (d) a record validation after another word
      [`CI=1 ${VALIDATE}`],
      [`env CI=1 ${VALIDATE}`],
      [`timeout 60 ${VALIDATE}`],
      [`sh -c "${VALIDATE}"`],
      // (e) a path that is not the CLI or the state script of an sdlc package directory, or a word refused as the path
      [`node ${join(nopkg, 'bin', 'cli.js')} work-item validate ${args}`],
      [`node ${join(otherPackage, 'bin', 'cli.js')} work-item validate ${args}`],
      [`node ${join(fx.pkg, 'bin', 'other.js')} work-item validate ${args}`],
      [`node ${join(nopkg, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs')} validate --work-item WI-0001`],
      ['node --title=x/../bin/cli.js work-item validate --work-item WI-0001', fx.pkg],
      ['node --title=x/../.claude/scripts/sdlc-orchestrator-state.mjs validate --work-item WI-0001', fx.pkg],
      [`d/../bin/cli.js work-item validate ${args}`, fx.pkg],
      [`cli.js work-item validate ${args}`, join(fx.pkg, 'bin')],
      [`A=b/bin/cli.js work-item validate ${args}`, assign],
      // (f) other commands of the sdlc CLI and of the state script
      ['sdlc work-item list'],
      ['sdlc hook precommit testCase'],
      [`node ${state} gates`],
      // (g) options of gate-run
      ['yarn test', fx.main, ['--validation', 'true', '--turn', 'false']],
    ];

    const holders = await takeBothTurns(fx);
    const runs = calls.map(([command, cwd, options], index) => gateRun(fx, cwd ?? fx.main, 'WI-0001', `run-${index}`, command, options));
    await Promise.all(calls.map((_, index) => logged(fx, 'gate-start', `run-${index}`)));
    // A run that waits has a ticket; one that wrongly started without a turn has none and ends, which fails below.
    await waitFor('every run to have its place in the queue', async () => (await ticketed(fx)) + runs.filter((run) => run.ended()).length >= calls.length + holders.length, WAIT_TIMEOUT_MS);
    await sleep(HOLD_MS);
    const starting = (await gateEvents(fx)).filter((event) => event.type === 'gate-start');
    expect(starting.filter((event) => 'turn' in event).map((event) => event.command), 'no gate-start event has a turn property').toEqual([]);
    expect(calls.filter((_, index) => runs[index].ended()).map(([command]) => command), 'no call has ended').toEqual([]);
    expect((await marks(fx, 'starts')).map((mark) => mark.program).sort(), 'only the holding commands have started').toEqual(['holder-a', 'holder-b']);

    await release(fx, 'holder-a');
    await release(fx, 'holder-b');
    await Promise.all(runs.map((run, index) => finished(run, calls[index][0])));
    await Promise.all(holders.map((run) => finished(run, 'a holding call')));
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0352-10000000_TC-EVENTS
  it('WI-0352-10000000_TC-EVENTS logs both events of a record validation with turn false and those of another run without turn', async () => {
    const fx = await gateRunFixture();
    await behaves(fx, 'sdlc', { hold: true, exitCode: 3 });
    const validation = gateRun(fx, fx.main, 'WI-0001', 'sdlc-reviewer', VALIDATE);
    await starts(fx, 'sdlc');
    const start = await eventOf(fx, 'gate-start', 'sdlc-reviewer');
    expect(start).toMatchObject({ workItemId: 'WI-0001', agent: 'sdlc-reviewer', command: VALIDATE, turn: false });
    expect(start.runId).toMatch(/^[0-9a-f-]{36}$/u);
    expect((await gateEvents(fx)).filter((event) => event.type === 'gate-end'), 'no end event while the command runs').toEqual([]);
    await release(fx, 'sdlc');
    expect((await finished(validation, 'the validation')).code).toBe(3);
    const end = await eventOf(fx, 'gate-end', 'sdlc-reviewer');
    expect(end).toMatchObject({ runId: start.runId, workItemId: 'WI-0001', agent: 'sdlc-reviewer', command: VALIDATE, exitCode: 3, turn: false });
    expect(end.waitMs).toBeGreaterThanOrEqual(0);
    expect(end.runMs).toBeGreaterThanOrEqual(0);

    const other = gateRun(fx, fx.main, 'WI-0001', 'run-other', await gateCommand(fx, 'other'));
    expect((await finished(other, 'the other gate run')).code).toBe(0);
    expect(await eventOf(fx, 'gate-start', 'run-other'), 'its start event').not.toHaveProperty('turn');
    expect(await eventOf(fx, 'gate-end', 'run-other'), 'its end event').not.toHaveProperty('turn');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0352-10000000_TC-PASS-THROUGH
  it('WI-0352-10000000_TC-PASS-THROUGH passes the output and the exit status of a record validation through unchanged', async () => {
    const fx = await gateRunFixture();
    const sub = join(fx.main, 'sub');
    await mkdir(sub);
    const stdout = Buffer.from([0x6f, 0x75, 0x74, 0x0a, 0x00, 0xff, 0x20, 0x0a]);
    const stderr = Buffer.from('err: line one\nerr: line two');
    const run = async (spec: ProgramSpec) => {
      await behaves(fx, 'sdlc', spec);
      return finished(gateRun(fx, sub, 'WI-0001', 'run-validation', VALIDATE), 'the validation');
    };
    const failing = await run({ exitCode: 7, stdout, stderr });
    expect(failing.code, 'the exit code of the command').toBe(7);
    expect(failing.stdout.equals(stdout), 'stdout is the command\'s bytes').toBe(true);
    expect(failing.stderr.equals(stderr), 'stderr is the command\'s bytes').toBe(true);
    expect((await marks(fx, 'starts', 'sdlc')).map((mark) => mark.cwd), 'one start, in the directory of the call').toEqual([sub]);
    expect((await run({ exitCode: 0 })).code).toBe(0);
    expect((await run({ signal: 'SIGTERM' })).code, '128 plus the number of the signal').toBe(143);
  }, TEST_TIMEOUT_MS);
});
