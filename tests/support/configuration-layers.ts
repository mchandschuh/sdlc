/**
 * Helpers for the tests of WI-0283, the configuration layers (FIX-LAYERED-REPOSITORIES).
 *
 * Every fixture is a temporary directory holding a Git repository on master (the main checkout), a temporary HOME
 * with `.claude/agents` linked to this checkout's agents (a launch check), a stub directory whose `claude` answers
 * `--version` and exits, and the three managed hooks, so `launch.mjs --dry-run` and a launch with the stub meet every
 * launch check. A child process gets an environment of its own: no inherited GIT_* variable, no SDLC_CONFIG, no
 * SDLC_HOME unless the test passes one, a temporary HOME and no global or system Git configuration. Nothing reads the
 * user's HOME, the repository's own `.docs` data, the network or a real `claude`.
 */
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { repositoryIdentity } from '../../src/core/repository-identity.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { runCliCommand } from './in-process.js';
import { runStateCommand } from './orchestrator-state.js';

/** The root of the checkout under test. */
export const SDLC_CHECKOUT = resolve(import.meta.dirname, '..', '..');
export const LAUNCHER = join(SDLC_CHECKOUT, 'scripts', 'launch.mjs');
export const SHOW_SCHEMA = 'sdlc-cli-config-show/v1/sdlc-cli-config-show.schema.json';
export const SESSION_SCHEMA_PATH = 'sdlc-orchestrator-session/v1/sdlc-orchestrator-session.schema.json';
export const CONFIG_SCHEMA_PATH = 'sdlc-config/v2/sdlc-config.schema.json';
export const CONFIG_V2 = 'https://schemas.handschuh.dev/sdlc/config/v2';
export const CONFIG_V1 = 'https://schemas.handschuh.dev/sdlc/config/v1';
export const COMMITTED_FILE = '.sdlc/config.json';
export const LEGACY_FILE = '.claude/sdlc-orchestrator.json';
export const LAYER_NAMES = ['defaults', 'user', 'user-repository', 'repository', 'environment', 'flags'] as const;
export const HOOKS = ['pre-commit', 'post-merge', 'pre-push'] as const;

const parents: string[] = [];

/** Removes every fixture; call it from `afterEach`. */
export async function removeLayerFixtures(): Promise<void> {
  await Promise.all(parents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
}

/** Registers a temporary directory for removeLayerFixtures(). */
export function trackParent(directory: string): string {
  parents.push(directory);
  return directory;
}

export interface LayerFixture {
  readonly parent: string;
  /** The main checkout, on master. */
  readonly root: string;
  readonly home: string;
  /** `<home>/.sdlc`, the sdlc home when SDLC_HOME is unset. */
  readonly homeSdlc: string;
  /** A directory a test may name as SDLC_HOME. */
  readonly sdlcHome: string;
  readonly bin: string;
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type ExtraEnvironment = Readonly<Record<string, string | undefined>>;

/** The environment of a child: inherited GIT_*, SDLC_* and Claude variables removed, a temporary HOME, stubs first on PATH. */
export function childEnvironment(fixture: LayerFixture, extra: ExtraEnvironment = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || key.startsWith('SDLC_') || key === 'XDG_CONFIG_HOME') continue;
    environment[key] = value;
  }
  Object.assign(environment, {
    HOME: fixture.home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: `${fixture.bin}${delimiter}${process.env.PATH ?? ''}`,
  });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  }
  return environment;
}

/** Runs a command with the fixture environment; resolves with its exit code and output. */
export function run(command: string, args: readonly string[], cwd: string, environment: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

/** The trimmed standard output of `git -C <directory> <args>` in the fixture environment. */
export async function git(fixture: LayerFixture, directory: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=layer tests', '-c', 'user.email=layer-tests@example.invalid', '-c', 'commit.gpgsign=false'];
  const result = await run('git', ['-C', directory, ...identity, ...args], directory, childEnvironment(fixture));
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** Writes `content` (text, or an object as JSON) to `path` below `root`. */
export async function put(root: string, path: string, content: unknown): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

/** Writes `path` in the working tree of `directory` and commits it on the branch checked out there. */
export async function commitFile(fixture: LayerFixture, directory: string, path: string, content: unknown, message = `write ${path}`): Promise<void> {
  await put(directory, path, content);
  await git(fixture, directory, ['add', '--', path]);
  await git(fixture, directory, ['commit', '--quiet', '--no-verify', '-m', message]);
}

/** Removes `path` from the index and the working tree of `directory` and commits that. */
export async function commitRemoval(fixture: LayerFixture, directory: string, path: string): Promise<void> {
  await git(fixture, directory, ['rm', '--quiet', '--', path]);
  await git(fixture, directory, ['commit', '--quiet', '--no-verify', '-m', `remove ${path}`]);
}

async function executable(path: string, content: string): Promise<void> {
  await writeFile(path, content);
  await chmod(path, 0o755);
}

const START = '# >>> sdlc managed hook >>>';
const END = '# <<< sdlc managed hook <<<';

export interface FixtureOptions {
  /** Commit a package-lock.json, so npm gates are the matching ones. Default true. */
  readonly packageLock?: boolean;
}

/**
 * FIX-LAYERED-REPOSITORIES: one fixture, see the module comment. The repository holds README.md and, unless turned
 * off, package-lock.json, committed on master with the managed hooks written afterwards.
 */
export async function createLayerFixture(options: FixtureOptions = {}): Promise<LayerFixture> {
  const parent = trackParent(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0283-'))));
  const fixture: LayerFixture = {
    parent,
    root: join(parent, 'repository'),
    home: join(parent, 'home'),
    homeSdlc: join(parent, 'home', '.sdlc'),
    sdlcHome: join(parent, 'sdlc-home'),
    bin: join(parent, 'stubs'),
  };
  for (const directory of [fixture.root, fixture.home, fixture.bin, join(fixture.home, '.claude')]) await mkdir(directory, { recursive: true });
  await symlink(join(SDLC_CHECKOUT, '.claude', 'agents'), join(fixture.home, '.claude', 'agents'));
  await executable(join(fixture.bin, 'claude'), '#!/bin/sh\nexit 0\n');
  await git(fixture, fixture.root, ['init', '--quiet', '--initial-branch=master']);
  await put(fixture.root, 'README.md', 'layer fixture\n');
  if (options.packageLock !== false) await put(fixture.root, 'package-lock.json', '{}\n');
  await git(fixture, fixture.root, ['add', '--', '.']);
  await git(fixture, fixture.root, ['commit', '--quiet', '--no-verify', '-m', 'layer fixture baseline']);
  const hooks = join(fixture.root, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  for (const name of HOOKS) {
    await executable(join(hooks, name), ['#!/bin/sh', START, `node "${join(SDLC_CHECKOUT, 'scripts', 'git_hooks.mjs')}" dispatch "${name}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', END, ''].join('\n'));
  }
  return fixture;
}

/** Adds a linked worktree on a new branch `branch` from master; its directory. */
export async function addWorktree(fixture: LayerFixture, branch: string): Promise<string> {
  const directory = join(fixture.parent, `worktree-${branch}`);
  await git(fixture, fixture.root, ['worktree', 'add', '--quiet', '-b', branch, directory, 'master']);
  return directory;
}

/** The directory `<sdlc home>/repositories/<slug>-<id8>` of the repository at `root`, by the identity function of WI-0281. */
export async function userRepositoryDirectory(sdlcHome: string, root: string): Promise<string> {
  const identity = await repositoryIdentity(root);
  return join(sdlcHome, 'repositories', `${identity.slug}-${identity.id.slice(0, 8)}`);
}

/** Writes the per-user repository file of the repository at `fixture.root` under `sdlcHome`, and returns its path. */
export async function writeUserRepositoryFile(fixture: LayerFixture, sdlcHome: string, content: unknown): Promise<string> {
  const directory = await userRepositoryDirectory(sdlcHome, fixture.root);
  await put(directory, 'config.json', content);
  return join(directory, 'config.json');
}

/** Runs `bin/cli.js <args>` in `cwd` (the main checkout by default), inside the test process. */
export async function runCli(fixture: LayerFixture, args: readonly string[], options: { readonly cwd?: string; readonly environment?: ExtraEnvironment } = {}): Promise<RunResult> {
  const { status, stdout, stderr } = await runCliCommand(args, { cwd: options.cwd ?? fixture.root, environment: childEnvironment(fixture, options.environment) });
  return { code: status, stdout, stderr };
}

/** Runs `launch.mjs --repository <root> <args>`. */
export function runLaunch(fixture: LayerFixture, args: readonly string[], options: { readonly environment?: ExtraEnvironment; readonly target?: string } = {}): Promise<RunResult> {
  return run(process.execPath, [LAUNCHER, '--repository', options.target ?? fixture.root, ...args], fixture.root, childEnvironment(fixture, options.environment));
}

/** Runs the orchestrator state script against the fixture repository; its raw result (`gates` prints plain lines). */
export async function runState(fixture: LayerFixture, args: readonly string[], options: { readonly environment?: ExtraEnvironment } = {}): Promise<RunResult> {
  const { status, stdout, stderr } = await runStateCommand([...args, '--repository', fixture.root], childEnvironment(fixture, options.environment), fixture.root);
  return { code: status, stdout, stderr };
}

export interface ConfigDocument {
  readonly schema: string;
  readonly repository: string | null;
  readonly layers: ReadonlyArray<{ readonly layer: string; readonly location: string | null; readonly present: boolean }>;
  readonly config: Record<string, any>;
  readonly origins?: Record<string, string>;
}

/** Parses the standard output of a command that printed one cli-config-show/v1 document. */
export function parseDocument(result: RunResult): ConfigDocument {
  if (result.code !== 0) throw new Error(`exit ${String(result.code)}: ${result.stderr}`);
  return JSON.parse(result.stdout) as ConfigDocument;
}

/** The problems of the closed cli-config-show/v1 schema with `document`. */
export function showProblems(document: unknown): Promise<string[]> {
  return validateAgainstSchema(SHOW_SCHEMA, document, SDLC_CHECKOUT);
}

/** `sdlc config show --origin --json` of the fixture, in `cwd`. */
export async function showDocument(fixture: LayerFixture, options: { readonly cwd?: string; readonly environment?: ExtraEnvironment } = {}): Promise<ConfigDocument> {
  return parseDocument(await runCli(fixture, ['config', 'show', '--origin', '--json'], options));
}

/** `launch.mjs --print-config <args>` of the fixture. */
export async function printedDocument(fixture: LayerFixture, args: readonly string[] = [], options: { readonly environment?: ExtraEnvironment } = {}): Promise<ConfigDocument> {
  return parseDocument(await runLaunch(fixture, ['--print-config', ...args], options));
}

/** The files below `directory`, as sorted relative paths with their contents, to compare two snapshots. */
export async function directoryState(directory: string): Promise<Record<string, string>> {
  const state: Record<string, string> = {};
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) state[path.slice(directory.length)] = await readFile(path, 'utf8');
    }
  };
  await visit(directory);
  return state;
}

/** A directory that holds `schemas/` (a copy of nothing: an empty directory with that name), for `schemaRegistryRoot`. */
export async function schemaRegistryDirectory(fixture: LayerFixture, name: string): Promise<string> {
  const directory = join(fixture.parent, name);
  await mkdir(join(directory, 'schemas'), { recursive: true });
  return directory;
}

/** The text of an SDLC_CONFIG directory with `content` as its config.json; the directory. */
export async function environmentLayer(fixture: LayerFixture, content: unknown, name = 'environment-layer'): Promise<string> {
  const directory = join(fixture.parent, name);
  await put(directory, 'config.json', content);
  return directory;
}

/**
 * The problems of the `CommittedFile` definition of sdlc-config/v2 with `document`. The definition is validated as a
 * schema of its own: a temporary schema root holds it as the root of one schema file.
 */
export async function committedFileProblems(document: unknown): Promise<string[]> {
  const schema = JSON.parse(await readFile(join(SDLC_CHECKOUT, 'schemas', CONFIG_SCHEMA_PATH), 'utf8')) as { $defs: { CommittedFile: Record<string, unknown> } };
  const root = trackParent(await mkdtemp(join(tmpdir(), 'sdlc-wi0283-committed-')));
  const path = 'committed-file/v1/committed-file.schema.json';
  await put(root, join('schemas', path), {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://schemas.handschuh.dev/sdlc/committed-file/v1',
    ...schema.$defs.CommittedFile,
  });
  return validateAgainstSchema(path, document, root);
}

/** The problems of the config/v2 schema with `document`. */
export function configProblems(document: unknown): Promise<string[]> {
  return validateAgainstSchema(CONFIG_SCHEMA_PATH, document, SDLC_CHECKOUT);
}
