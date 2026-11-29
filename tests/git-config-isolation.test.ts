import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_CONFIG_ISOLATION_VARIABLES } from './support/git-config-isolation.js';
import { guardedRepositoryRoot } from './support/live-work-items-guard.js';

// WI-0068: every Git process the suite starts must ignore the invoking user's global Git
// configuration, and Git started with the suite's environment must skip the system configuration.
// The hostile configuration lives only in a temporary HOME; the user's real configuration is never used.

const root = guardedRepositoryRoot;
const vitest = join(root, 'node_modules/vitest/vitest.mjs');

/**
 * The child runs: Git started by a test helper (the shared fixture pattern), Git started by the
 * code under test through simple-git, and Git started by spawned CLI and hook processes.
 */
const GUARDED_FILES = [
  'tests/work-item-request-text.test.ts',
  'tests/work-item-dependencies.test.ts',
  'tests/git.test.ts',
  'tests/work-item-new.test.ts',
  'tests/foreign-repository-hooks.test.ts',
] as const;

/** Errors that only the hostile global configuration of FIX-HOSTILE-HOME causes. */
const HOSTILE_GIT_FAILURE = /gpg failed to sign the data|ref updates aborted by hook|hostile global hook|paths are ignored/u;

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
    readonly assertionResults: ReadonlyArray<{ readonly title: string; readonly status: string }>;
  }>;
}

let scratch: string;
let hostileHome: string;
let hostileEnvironment: NodeJS.ProcessEnv;
let guardReport: string;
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

/** The suite's environment without any value the isolation set, pointed at the hostile HOME. */
function hostileChildEnvironment(home: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of GIT_CONFIG_ISOLATION_VARIABLES) delete environment[name];
  return { ...environment, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), NO_COLOR: '1' };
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
  // The guard's files run one at a time: the parent suite runs in parallel with this child, and five
  // extra parallel workers push the parent's slower tests past their own timeouts.
  childRuns = {
    guard: runVitest(['--config', join(root, 'vitest.config.ts'), '--no-file-parallelism', '--reporter=json', `--outputFile=${guardReport}`, ...guardFiles]),
    control: runVitest(['--config', controlConfig, join(root, 'tests/work-item-request-text.test.ts')]),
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
  hostileEnvironment = hostileChildEnvironment(hostileHome);
  guardReport = join(scratch, 'guard-report.json');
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
    expect(run.code, run.output).toBe(0);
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
    expect(run.output).toMatch(HOSTILE_GIT_FAILURE);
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
