import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';

// WI-0148: the launch.mjs preflight checks the target repository's sdlc managed hooks and its gates. Every run uses
// `--dry-run`, a temporary repository, a temporary HOME, and a PATH that starts with stub executables (a stub
// `claude` and stubs that record each invocation), so no real `claude` and no gate runs and no state is written.

const launcher = join(process.cwd(), 'scripts/launch.mjs');
const thisDispatcher = join(process.cwd(), 'scripts/git_hooks.mjs');
const installCommand = `node ${join(process.cwd(), 'scripts/install.mjs')} --hooks`;
const START = '# >>> sdlc managed hook >>>';
const END = '# <<< sdlc managed hook <<<';
const DISPATCHING_HOOKS = ['pre-commit', 'post-merge', 'pre-push'] as const;
const RECORDER = 'sdlc-wi0148-recorder';
const MISSING_EXECUTABLE = 'sdlc-wi0148-no-such-executable';
const createdParents: string[] = [];

/** A line with this checkout's path replaced, so a checkout path that contains a hook name cannot match one. */
function withoutCheckoutPath(line: string): string {
  return line.split(process.cwd()).join('<sdlc>');
}

afterEach(async () => {
  await Promise.all(createdParents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
});

interface Environment {
  readonly parent: string;
  readonly repository: string;
  readonly home: string;
  readonly bin: string;
  readonly record: string;
}

interface LaunchRun {
  readonly code: number | null;
  readonly errors: string[];
  readonly warnings: string[];
  readonly output: string;
}

/** The environment of every child: inherited GIT_* variables removed and no global or system Git configuration. */
function childEnvironment(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) environment[key] = value;
  return { ...environment, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra };
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function git(root: string, args: readonly string[]): Promise<void> {
  const result = await run('git', ['-C', root, ...args], root, childEnvironment({}));
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content);
  await chmod(path, 0o755);
}

// FIX-LAUNCH-ENVIRONMENT: a committed repository on master, a temporary HOME, and a stub directory holding a
// `claude` that answers `--version` and recording stubs (`yarn` and RECORDER) that append each invocation to `record`.
async function createEnvironment(): Promise<Environment> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-launch-preflight-')));
  createdParents.push(parent);
  const repository = join(parent, 'repository');
  const home = join(parent, 'home');
  const bin = join(parent, 'stubs');
  const record = join(parent, 'invocations.log');
  await mkdir(repository, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeExecutable(join(bin, 'claude'), '#!/bin/sh\necho "stub claude 0.0.0"\n');
  for (const name of ['yarn', RECORDER]) {
    await writeExecutable(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${record}"\n`);
  }
  await git(repository, ['init', '--quiet', '--initial-branch=master']);
  await git(repository, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(repository, ['config', 'user.name', 'sdlc tests']);
  await writeFile(join(repository, 'README.md'), 'launch fixture\n');
  await git(repository, ['add', '--', 'README.md']);
  await git(repository, ['commit', '--quiet', '--no-verify', '-m', 'launch fixture baseline']);
  return { parent, repository, home, bin, record };
}

function managedHook(name: string, dispatcher: string): string {
  return ['#!/bin/sh', START, `node "${dispatcher}" dispatch "${name}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', END, ''].join('\n');
}

/** Write the three dispatching hooks: each with the managed block calling `dispatchers[name]`, or none when it is null. */
async function writeHooks(environment: Environment, dispatchers: Readonly<Record<string, string | null>>): Promise<void> {
  const directory = join(environment.repository, '.git/hooks');
  await mkdir(directory, { recursive: true });
  for (const name of DISPATCHING_HOOKS) {
    const dispatcher = dispatchers[name] === undefined ? thisDispatcher : dispatchers[name];
    await writeExecutable(join(directory, name), dispatcher === null ? '#!/bin/sh\necho unmanaged\n' : managedHook(name, dispatcher));
  }
}

async function launch(environment: Environment, gates: readonly string[] = []): Promise<LaunchRun> {
  const args = [launcher, '--dry-run', '--repository', environment.repository, ...gates.flatMap((gate) => ['--gate', gate])];
  const result = await run(process.execPath, args, environment.repository, childEnvironment({
    HOME: environment.home,
    PATH: `${environment.bin}${delimiter}${process.env.PATH ?? ''}`,
  }));
  const lines = result.stderr.split('\n');
  const start = lines.findIndex((line) => line === 'launch: cannot launch:');
  const errors = start < 0 ? [] : lines.slice(start + 1).filter((line) => line.startsWith('  - ')).map((line) => line.slice(4));
  const warnings = lines.filter((line) => line.startsWith('launch: warning: ')).map((line) => line.slice('launch: warning: '.length));
  return { code: result.code, errors, warnings, output: `${result.stdout}${result.stderr}` };
}

async function invocations(environment: Environment): Promise<string[]> {
  return (await readFile(environment.record, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

describe('WI-0148 launch preflight checks', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0148-10000000_TC-LAUNCH-HOOKS-MISSING
  it('WI-0148-10000000_TC-LAUNCH-HOOKS-MISSING reports each dispatching hook without the managed block and the install command', async () => {
    for (const missing of DISPATCHING_HOOKS) {
      const environment = await createEnvironment();
      await writeHooks(environment, { [missing]: null });
      const result = await launch(environment);
      expect(result.code, result.output).not.toBe(0);
      const hookErrors = result.errors.filter((line) => withoutCheckoutPath(line).includes(missing));
      expect(hookErrors, `${missing}: ${result.output}`).toHaveLength(1);
      expect(hookErrors[0]).toContain(installCommand);
      for (const other of DISPATCHING_HOOKS.filter((name) => name !== missing)) {
        expect(result.errors.filter((line) => withoutCheckoutPath(line).includes(other)), `${missing} run names ${other}`).toEqual([]);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-LAUNCH-HOOKS-PRESENT
  it('WI-0148-10000000_TC-LAUNCH-HOOKS-PRESENT reports no hook error or dispatcher warning for this checkout\'s managed hooks', async () => {
    const environment = await createEnvironment();
    await writeHooks(environment, {});
    const result = await launch(environment);
    for (const line of result.output.split('\n')) {
      for (const name of DISPATCHING_HOOKS) expect(withoutCheckoutPath(line), result.output).not.toContain(name);
      expect(line, result.output).not.toContain('scripts/install.mjs --hooks');
    }
    expect(result.warnings.filter((line) => line.includes('git_hooks.mjs')), result.output).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-LAUNCH-DISPATCHER-ELSEWHERE
  it('WI-0148-10000000_TC-LAUNCH-DISPATCHER-ELSEWHERE warns when a managed hook calls another checkout\'s dispatcher', async () => {
    const environment = await createEnvironment();
    const otherDispatcher = join(environment.parent, 'other-sdlc/scripts/git_hooks.mjs');
    await mkdir(join(environment.parent, 'other-sdlc/scripts'), { recursive: true });
    await writeFile(otherDispatcher, '// another checkout\n');
    await writeHooks(environment, { 'post-merge': otherDispatcher });
    const result = await launch(environment);
    expect(result.warnings.filter((line) => line.includes(otherDispatcher)), result.output).toHaveLength(1);
    for (const name of DISPATCHING_HOOKS) expect(result.errors.filter((line) => withoutCheckoutPath(line).includes(name)), result.output).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-LAUNCH-LOCKFILE-MISMATCH
  it('WI-0148-10000000_TC-LAUNCH-LOCKFILE-MISMATCH warns about a yarn gate in a repository with only package-lock.json', async () => {
    const environment = await createEnvironment();
    await writeHooks(environment, {});
    await writeFile(join(environment.repository, 'package-lock.json'), '{}\n');
    const result = await launch(environment, ['yarn test']);
    expect(result.warnings.filter((line) => line.includes('yarn test') && line.includes('package-lock.json')), result.output).toHaveLength(1);
    expect(await invocations(environment)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-LAUNCH-LOCKFILE-MATCH
  it('WI-0148-10000000_TC-LAUNCH-LOCKFILE-MATCH prints no lockfile warning for a yarn gate with yarn.lock or with no lockfile', async () => {
    for (const lockfile of ['yarn.lock', null]) {
      const environment = await createEnvironment();
      await writeHooks(environment, {});
      if (lockfile) await writeFile(join(environment.repository, lockfile), '\n');
      const result = await launch(environment, ['yarn test']);
      const lockfileWarnings = result.warnings.filter((line) => ['yarn.lock', 'package-lock.json', 'pnpm-lock.yaml'].some((name) => line.includes(name)));
      expect(lockfileWarnings, `${lockfile ?? 'no lockfile'}: ${result.output}`).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-LAUNCH-GATE-EXECUTABLE
  it('WI-0148-10000000_TC-LAUNCH-GATE-EXECUTABLE warns about a gate executable missing from PATH and runs no gate', async () => {
    const environment = await createEnvironment();
    await writeHooks(environment, {});
    const missingGate = `${MISSING_EXECUTABLE} check`;
    const recordedGate = `${RECORDER} --version`;
    const result = await launch(environment, [missingGate, recordedGate]);
    expect(result.warnings.filter((line) => line.includes(missingGate) && line.includes(MISSING_EXECUTABLE)), result.output).toHaveLength(1);
    expect(result.warnings.filter((line) => line.includes(RECORDER)), result.output).toEqual([]);
    expect(await invocations(environment)).toEqual([]);
  });
});
