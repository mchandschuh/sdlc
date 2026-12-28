import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { setPriority, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_CONFIG_ISOLATION_VARIABLES } from './support/git-config-isolation.js';
import { guardedRepositoryRoot } from './support/live-work-items-guard.js';

// WI-0068: every Git process the suite starts must ignore the invoking user's global Git
// configuration, and Git started with the suite's environment must skip the system configuration.
// The hostile configuration lives only in a temporary HOME; the user's real configuration is never used.

const root = guardedRepositoryRoot;
const vitest = join(root, 'node_modules/vitest/vitest.mjs');

/** One commit by each way the suite starts Git: a test helper, the code under test, a spawned CLI and a Git hook. */
const CANARY_FILE = 'tests/git-config-canary.test.ts';

/**
 * The files of the guarded child run: the canary, and the tests that set a temporary HOME of their own. Until December 2026 the
 * run repeated four more whole test files, which start Git in the same ways as the canary.
 */
const GUARDED_FILES = [CANARY_FILE, 'tests/git.test.ts'] as const;

/** Errors that only the hostile global configuration of FIX-HOSTILE-HOME causes. */
const HOSTILE_GIT_FAILURE = /gpg failed to sign the data|ref updates aborted by hook|hostile global hook|paths are ignored|advice\.addIgnoredFile/u;

interface ChildRun {
  readonly code: number;
  readonly output: string;
}

interface JsonReport {
  readonly numFailedTests: number;
  readonly numTotalTests: number;
  readonly testResults: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly message?: string;
    readonly assertionResults: ReadonlyArray<{
      readonly title: string;
      readonly status: string;
      readonly failureMessages?: ReadonlyArray<string> | null;
    }>;
  }>;
}

/** The first line of a failure message; an empty string for anything that is not a string. */
function firstLine(text: unknown): string {
  return typeof text === 'string' ? (text.split(/\r?\n/u)[0] ?? '').trim() : '';
}

/**
 * WI-0115: the message of the guard's exit-code assertion. It keeps the child output and adds every
 * failed child file, with the first line of its message, and every failed child test, with its file,
 * its title, and the first line of its first failure message. Never throws: a report of any other
 * shape adds only what it can read.
 */
function guardFailureSummary(run: ChildRun, report: unknown): string {
  const failures: string[] = [];
  try {
    for (const file of (report as JsonReport).testResults) {
      if (file.status === 'failed') {
        const message = firstLine(file.message);
        failures.push(`  failed file ${file.name}${message === '' ? '' : `: ${message}`}`);
      }
      for (const test of file.assertionResults ?? []) {
        if (test.status === 'failed') failures.push(`  failed test ${file.name} > ${test.title}: ${firstLine(test.failureMessages?.[0])}`);
      }
    }
  } catch (error) {
    failures.push(`  (the rest of the child report could not be read: ${firstLine(String(error))})`);
  }
  if (failures.length === 0) failures.push('  (the child report names no failed file or test)');
  return [run.output, 'Failed child files and tests from the child JSON report:', ...failures].join('\n');
}

/** Read the child's JSON report, before afterAll removes it, and build the exit-code assertion's message. */
async function guardFailureMessage(run: ChildRun, reportPath: string): Promise<string> {
  try {
    return guardFailureSummary(run, JSON.parse(await readFile(reportPath, 'utf8')));
  } catch (error) {
    return `${run.output}\nThe child JSON report ${reportPath} could not be read: ${firstLine(String(error))}`;
  }
}

let scratch: string;
let hostileHome: string;
let hostileEnvironment: NodeJS.ProcessEnv;
let guardReport: string;
let controlReport: string;
let childRuns: { readonly guard: Promise<ChildRun>; readonly control: Promise<ChildRun> } | undefined;

/**
 * FIX-HOSTILE-HOME: a temporary HOME whose global configuration (both `~/.gitconfig` and
 * `$XDG_CONFIG_HOME/git/config`) signs commits with a failing program, runs pre-commit and
 * reference-transaction hooks that exit 1, and ignores every path.
 */
async function createHostileHome(parent: string): Promise<string> {
  const home = join(parent, 'hostile-home');
  const hooks = join(home, 'hooks');
  await mkdir(hooks, { recursive: true });
  await mkdir(join(home, '.config', 'git'), { recursive: true });
  for (const hook of ['pre-commit', 'reference-transaction']) {
    await writeFile(join(hooks, hook), `#!/bin/sh\necho "hostile global hook ${hook} rejected the operation" >&2\nexit 1\n`);
    await chmod(join(hooks, hook), 0o755);
  }
  const failingSigner = join(home, 'failing-gpg');
  await writeFile(failingSigner, '#!/bin/sh\nexit 1\n');
  await chmod(failingSigner, 0o755);
  await writeFile(join(home, 'ignore-everything'), '*\n');
  const config = [
    '[commit]', '\tgpgsign = true',
    '[gpg]', `\tprogram = ${failingSigner}`,
    '[core]', `\thooksPath = ${hooks}`, `\texcludesFile = ${join(home, 'ignore-everything')}`,
    '',
  ].join('\n');
  await writeFile(join(home, '.gitconfig'), config);
  await writeFile(join(home, '.config', 'git', 'config'), config);
  return home;
}

/**
 * WI-0211: the suite's environment without any value the isolation set, pointed at the hostile HOME,
 * with `TMPDIR` naming a private temporary directory (which must already exist) so that no child
 * test lists or competes for entries other processes of the host create in the shared one.
 */
function hostileChildEnvironment(home: string, privateTemporaryDirectory: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of GIT_CONFIG_ISOLATION_VARIABLES) delete environment[name];
  return { ...environment, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), TMPDIR: privateTemporaryDirectory, NO_COLOR: '1' };
}

function runVitest(args: readonly string[]): Promise<ChildRun> {
  return new Promise((resolvePromise) => {
    const child = execFile(process.execPath, [vitest, 'run', '--root', root, '--testTimeout=60000', ...args], { cwd: root, env: hostileEnvironment, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: `${stdout}\n${stderr}` });
    });
    // The child and the workers it forks yield the CPU to the parent suite, whose slower tests have
    // fixed timeouts; the child's own tests have a 60 s timeout. Lowering priority is only a hint.
    try {
      if (child.pid !== undefined) setPriority(child.pid, 10);
    } catch {
      // The platform refused the hint; the child runs at normal priority.
    }
  });
}

/** Start both child runs together, so they overlap; each test awaits its own. */
async function startChildRuns(): Promise<NonNullable<typeof childRuns>> {
  if (childRuns !== undefined) return childRuns;
  // A plain configuration object without the isolation setup module; the live guard stays registered.
  const controlConfig = join(scratch, 'vitest.without-git-isolation.config.mjs');
  await writeFile(controlConfig, `export default { test: { setupFiles: [${JSON.stringify(join(root, 'tests/support/live-work-items-guard.ts'))}] } };\n`);
  const guardFiles = GUARDED_FILES.map((file) => join(root, file));
  // The guard's files run one at a time: the parent suite runs in parallel with this child, and
  // extra parallel workers push the parent's slower tests past their own timeouts.
  childRuns = {
    guard: runVitest(['--config', join(root, 'vitest.config.ts'), '--no-file-parallelism', '--reporter=json', `--outputFile=${guardReport}`, ...guardFiles]),
    control: runVitest(['--config', controlConfig, '--reporter=json', `--outputFile=${controlReport}`, join(root, CANARY_FILE)]),
  };
  return childRuns;
}

function git(args: readonly string[], env: NodeJS.ProcessEnv): Promise<ChildRun> {
  return new Promise((resolvePromise) => {
    execFile('git', args, { cwd: scratch, env, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: `${stdout}${stderr}` });
    });
  });
}

beforeAll(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-git-config-isolation-')));
  hostileHome = await createHostileHome(scratch);
  const privateTemporaryDirectory = join(scratch, 'child-tmp');
  await mkdir(privateTemporaryDirectory);
  hostileEnvironment = hostileChildEnvironment(hostileHome, privateTemporaryDirectory);
  guardReport = join(scratch, 'guard-report.json');
  controlReport = join(scratch, 'control-report.json');
});

afterAll(async () => {
  if (childRuns !== undefined) await Promise.all([childRuns.guard, childRuns.control]);
  await rm(scratch, { recursive: true, force: true });
});

describe('test Git configuration isolation', () => {
  // SDLC-TEST-CASE: WI-0068-10000000_TC-HOSTILE-GUARD
  it('WI-0068-10000000_TC-HOSTILE-GUARD passes Git-using tests in a child run under a hostile global configuration', async () => {
    // The child environment is hostile: Git started with it reads FIX-HOSTILE-HOME and none of the isolation's values.
    expect(hostileEnvironment.HOME).toBe(hostileHome);
    expect(hostileEnvironment.XDG_CONFIG_HOME).toBe(join(hostileHome, '.config'));
    expect(hostileEnvironment.GIT_CONFIG_NOSYSTEM).toBeUndefined();
    expect((await git(['config', '--global', '--get', 'commit.gpgsign'], hostileEnvironment)).output.trim()).toBe('true');

    const run = await (await startChildRuns()).guard;
    expect(run.code, await guardFailureMessage(run, guardReport)).toBe(0);
    const report = JSON.parse(await readFile(guardReport, 'utf8')) as JsonReport;
    expect(report.testResults.map((file) => file.name).sort()).toEqual(GUARDED_FILES.map((file) => join(root, file)).sort());
    expect(report.numFailedTests).toBe(0);
    for (const file of report.testResults) {
      expect(file.status, file.name).toBe('passed');
      expect(file.assertionResults.length, file.name).toBeGreaterThan(0);
      for (const test of file.assertionResults) expect(test.status, `${file.name} ${test.title}`).toBe('passed');
    }
    // The WI-0054 identity tests commit with the identity of their own temporary HOME; find them by their markers.
    const gitTests = report.testResults.find((file) => file.name === join(root, 'tests/git.test.ts'))!.assertionResults;
    const gitSource = (await readFile(join(root, 'tests/git.test.ts'), 'utf8')).split('\n');
    // Assembled from parts so this line is not itself read as a trace marker.
    const markerPrefix = ['// SDLC', 'TEST', 'CASE: '].join('-');
    for (const id of ['WI-0054-10000000_TC-GLOBAL-IDENTITY', 'WI-0054-10000000_TC-EMPTY-IDENTITY-FALLBACK']) {
      const titles = gitSource.flatMap((line, index) => (line.trim() === `${markerPrefix}${id}` ? [/\bit\('([^']+)'/u.exec(gitSource[index + 1] ?? '')?.[1]] : []));
      expect(titles.length, id).toBeGreaterThan(0);
      for (const title of titles) expect(gitTests.find((test) => test.title === title)?.status, `${id} ${title}`).toBe('passed');
    }
  }, 240_000);

  // SDLC-TEST-CASE: WI-0068-10000000_TC-HOSTILE-CONTROL
  it('WI-0068-10000000_TC-HOSTILE-CONTROL fails the same kind of child run without the isolation', async () => {
    const run = await (await startChildRuns()).control;
    expect(run.code, run.output).not.toBe(0);
    // Every way of starting Git fails, and for the hostile configuration: none of them passes the guard vacuously.
    const report = JSON.parse(await readFile(controlReport, 'utf8')) as JsonReport;
    const tests = report.testResults.flatMap((file) => file.assertionResults);
    expect(tests.length).toBe(4);
    for (const test of tests) {
      expect(test.status, test.title).toBe('failed');
      expect(String(test.failureMessages?.[0]), test.title).toMatch(HOSTILE_GIT_FAILURE);
    }
  }, 240_000);

  // SDLC-TEST-CASE: WI-0068-10000000_TC-SYSTEM-CONFIG-SKIPPED
  it('WI-0068-10000000_TC-SYSTEM-CONFIG-SKIPPED skips a system configuration for Git started with the suite environment', async () => {
    const systemConfig = join(scratch, 'system-gitconfig');
    await writeFile(systemConfig, '[sdlcisolation]\n\tprobe = system-value\n');
    const command = ['config', '--get', 'sdlcisolation.probe'];

    const isolated = await git(command, { ...process.env, GIT_CONFIG_SYSTEM: systemConfig });
    expect(isolated).toEqual({ code: 1, output: '' });

    // Negative control: without GIT_CONFIG_NOSYSTEM the same file is read. HOME stays the isolated one.
    const withoutIsolation: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_SYSTEM: systemConfig };
    delete withoutIsolation.GIT_CONFIG_NOSYSTEM;
    expect(await git(command, withoutIsolation)).toEqual({ code: 0, output: 'system-value\n' });
  });
});

describe('WI-0115 hostile guard failure message', () => {
  // SDLC-TEST-CASE: WI-0115-10000000_TC-FAILURE-SUMMARY
  it('WI-0115-10000000_TC-FAILURE-SUMMARY names every failed child file and test with the first line of its failure message', () => {
    const run: ChildRun = { code: 1, output: 'JSON report written to /fake-scratch/guard-report.json\n' };
    // The shape the vitest 2.1.9 JSON reporter writes, built in memory.
    const report = {
      numFailedTests: 1,
      numTotalTests: 3,
      testResults: [
        { name: '/repo/tests/passed-file.test.ts', status: 'passed', message: '', assertionResults: [{ title: 'passed file case', status: 'passed', failureMessages: [] }] },
        {
          name: '/repo/tests/mixed-file.test.ts',
          status: 'failed',
          message: '',
          assertionResults: [
            { title: 'mixed passing case', status: 'passed', failureMessages: [] },
            { title: 'mixed failing case', status: 'failed', failureMessages: ['Error: ENOSPC: no space left on device\n    at second line of the test failure', 'AssertionError: a later failure'] },
          ],
        },
        { name: '/repo/tests/broken-file.test.ts', status: 'failed', message: 'Error: hostile global hook pre-commit rejected the operation\nsecond line of the file failure', assertionResults: [] },
      ],
    };

    const message = guardFailureSummary(run, report);
    expect(message).toContain(run.output);
    expect(message).toContain('failed file /repo/tests/mixed-file.test.ts');
    expect(message).toContain('failed test /repo/tests/mixed-file.test.ts > mixed failing case: Error: ENOSPC: no space left on device');
    expect(message).toContain('failed file /repo/tests/broken-file.test.ts: Error: hostile global hook pre-commit rejected the operation');
    for (const absent of ['passed-file.test.ts', 'passed file case', 'mixed passing case', 'second line of the test failure', 'second line of the file failure', 'a later failure']) {
      expect(message, absent).not.toContain(absent);
    }
  });

  // SDLC-TEST-CASE: WI-0115-10000000_TC-REPORT-UNREADABLE
  it('WI-0115-10000000_TC-REPORT-UNREADABLE keeps the child output when the child report cannot be read', async () => {
    const run: ChildRun = { code: 1, output: 'distinctive child output 7f3a9c' };
    const missing = join(scratch, 'missing-guard-report.json');
    const invalid = join(scratch, 'invalid-guard-report.json');
    await writeFile(invalid, 'JSON report written to nowhere {');

    for (const reportPath of [missing, invalid]) {
      const message = await guardFailureMessage(run, reportPath);
      expect(message, reportPath).toContain(run.output);
      expect(message, reportPath).toContain(reportPath);
    }
  });
});

describe('WI-0211 hostile guard child temporary directory', () => {
  /**
   * Run a Node process with `environment` that prints its `os.tmpdir()` and the entries of that directory, or,
   * with `onlyName`, just the entry of that name. Pass `onlyName` for a directory of unbounded size, such as the
   * shared one, whose whole listing would pass `execFile`'s output limit.
   */
  function childTemporaryDirectory(environment: NodeJS.ProcessEnv, onlyName?: string): Promise<{ readonly tmpdir: string; readonly entries: readonly string[] }> {
    const program = "const os = require('node:os'); const fs = require('node:fs'); const only = process.argv[1]; const entries = fs.readdirSync(os.tmpdir()).filter((entry) => only === undefined || entry === only); console.log(JSON.stringify({ tmpdir: os.tmpdir(), entries }));";
    const programArguments = onlyName === undefined ? ['-e', program] : ['-e', program, onlyName];
    return new Promise((resolvePromise, reject) => {
      execFile(process.execPath, programArguments, { cwd: scratch, env: environment, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) reject(new Error(`child process failed: ${error.message}\n${stderr}`));
        else resolvePromise(JSON.parse(stdout));
      });
    });
  }

  // SDLC-TEST-CASE: WI-0211-10000000_TC-PRIVATE-TMPDIR
  it('WI-0211-10000000_TC-PRIVATE-TMPDIR gives the guard child processes a private temporary directory inside scratch', async () => {
    const privateDirectory = hostileEnvironment.TMPDIR;
    expect(privateDirectory).toBeDefined();
    const inside = relative(scratch, privateDirectory as string);
    expect(inside, 'TMPDIR is inside scratch').not.toMatch(/^\.\./u);
    expect(isAbsolute(inside) || inside === '').toBe(false);
    expect((await stat(privateDirectory as string)).isDirectory()).toBe(true);
    expect(privateDirectory).not.toBe(tmpdir());

    // An entry another process of the host could create in the parent's temporary directory.
    const parentEntry = await mkdtemp(join(tmpdir(), 'sdlc-wi-0211-probe-'));
    const parentEntryName = parentEntry.slice(tmpdir().length + 1);
    try {
      const child = await childTemporaryDirectory(hostileEnvironment);
      expect(child.tmpdir).toBe(privateDirectory);
      expect(child.entries).not.toContain(parentEntryName);

      // Negative control: a child process that keeps the parent's temporary directory does see the entry.
      const shared = await childTemporaryDirectory({ ...hostileEnvironment, TMPDIR: tmpdir() }, parentEntryName);
      expect(shared.tmpdir).toBe(tmpdir());
      expect(shared.entries).toContain(parentEntryName);
    } finally {
      await rm(parentEntry, { recursive: true, force: true });
    }
  }, 60_000);
});
