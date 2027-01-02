import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createFakeYarn, createFixtureSource, packageRoot, type FakeYarn } from './build-bundle.js';
import { makeTreeWritable } from './bundle-install.js';

// Helpers of the tests of WI-0287 under tests/install/: the installer, init.mjs, the commands bind, unbind, use and doctor.
// A world is a temporary parent directory holding a clean HOME, a TMPDIR, a directory of symbolic links to the few tools a
// run needs (so the PATH holds no `sdlc`) and the fake yarn in mode `real`. A checkout is a committed fixture sdlc source
// (tests/support/build-bundle.ts `createFixtureSource`) with a chosen package version. Nothing reads the user's HOME, ~/.sdlc,
// ~/.claude or ~/.local, the real yarn or the network.

export { packageRoot };

const NUL = '\u0000';
const worlds: string[] = [];

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface World {
  readonly parent: string;
  readonly home: string;
  readonly tmp: string;
  /** The directory of links to node, git, sh and the other tools a run needs. */
  readonly tools: string;
  readonly yarn: FakeYarn;
  /** The PATH of a run: the tools and the fake yarn. */
  readonly path: string;
}

const TOOLS = ['git', 'sh', 'tar', 'cat', 'env', 'sed', 'grep', 'ls', 'rm', 'mkdir', 'cp', 'mv', 'chmod', 'dirname', 'basename', 'uname', 'id', 'head', 'tail', 'sort', 'wc', 'tr', 'find', 'readlink', 'date', 'touch', 'ln', 'printf', 'awk', 'xargs', 'bash', 'zsh', 'dash'];

/** A new world. Its directories are made writable and removed by {@link cleanupWorlds}. */
export async function createWorld(): Promise<World> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0287-')));
  worlds.push(parent);
  const home = join(parent, 'home');
  const tmp = join(parent, 'tmp');
  const tools = join(parent, 'tools');
  await mkdir(home);
  await mkdir(tmp);
  await mkdir(tools);
  await symlink(process.execPath, join(tools, 'node'));
  for (const tool of TOOLS) {
    for (const directory of ['/usr/bin', '/bin', '/usr/local/bin']) {
      if (existsSync(join(directory, tool))) {
        await symlink(join(directory, tool), join(tools, tool));
        break;
      }
    }
  }
  const yarn = await createFakeYarn(parent);
  return { parent, home, tmp, tools, yarn, path: [tools, yarn.directory].join(delimiter) };
}

export async function cleanupWorlds(): Promise<void> {
  for (const parent of worlds.splice(0)) {
    await makeTreeWritable(parent);
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * `build` as a function that runs it once per test file and starts every caller from the state it left: an installer run
 * takes many times as long as putting a world back. Use it for an installation a test only starts from, never for the run a
 * test checks. A bundle names the home it is installed in, so the world is put back at its own path: the world a call
 * returned is gone with the next call, and two calls never give two worlds. What `build` makes outside the world, such as a
 * checkout, is not put back.
 */
export function savedWorld<T extends { readonly world: World }>(build: () => Promise<T>): () => Promise<T> {
  let saved: { readonly value: T; readonly copy: string } | undefined;
  return async () => {
    if (saved === undefined) {
      const value = await build();
      const directory = await mkdtemp(join(tmpdir(), 'sdlc-saved-world-'));
      worlds.push(directory);
      saved = { value, copy: join(directory, 'world') };
      copyTree(value.world.parent, saved.copy);
    } else {
      const { parent } = saved.value.world;
      await makeTreeWritable(parent);
      rmSync(parent, { recursive: true, force: true });
      copyTree(saved.copy, parent);
    }
    return saved.value;
  };
}

/** Copy a directory with its modes, read-only directories included, its times and its symbolic links as they are. */
function copyTree(from: string, to: string): void {
  execFileSync('cp', ['-a', '--', from, to]);
}

/** The environment of every run: HOME of the world, its PATH, a TMPDIR of its own, a Git identity, and no SDLC_* or GIT_DIR-like variable. */
export function environment(world: World, extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    HOME: world.home,
    PATH: world.path,
    TMPDIR: world.tmp,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'installer tests',
    GIT_AUTHOR_EMAIL: 'installer-tests@example.invalid',
    GIT_COMMITTER_NAME: 'installer tests',
    GIT_COMMITTER_EMAIL: 'installer-tests@example.invalid',
    FAKE_YARN_RECORD: world.yarn.record,
    FAKE_YARN_CHECKOUT: packageRoot,
    FAKE_YARN_MODE: 'real',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

export function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

export async function git(world: World, root: string, args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', root, ...args], root, environment(world));
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${root}: ${result.stderr}`);
  return result.stdout.trim();
}

export interface Checkout {
  readonly source: string;
  readonly version: string;
}

/** A committed fixture sdlc checkout of the given package version, holding this checkout's scripts, bin, schemas and .claude. */
export async function createCheckout(world: World, version: string, options: { readonly origin?: string; readonly tag?: string; readonly initTemplateNote?: string; readonly files?: Readonly<Record<string, string>>; readonly executableFiles?: readonly string[] } = {}): Promise<Checkout> {
  const fixture = await createFixtureSource();
  worlds.push(fixture.parent);
  const manifestPath = join(fixture.source, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.version = version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const paths = ['package.json'];
  if (options.initTemplateNote !== undefined) {
    // WI-0299: a template whose bytes differ from the other checkouts', so that a bind to this bundle refreshes the init script.
    const templatePath = join(fixture.source, 'scripts', 'init-template.mjs');
    await writeFile(templatePath, `${await readFile(templatePath, 'utf8')}\n// ${options.initTemplateNote}\n`);
    paths.push('scripts/init-template.mjs');
  }
  // WI-0331: files a fixture checkout holds instead of this checkout's copies (a stub launcher, a second init.sh template).
  for (const [path, text] of Object.entries(options.files ?? {})) {
    await mkdir(dirname(join(fixture.source, path)), { recursive: true });
    await writeFile(join(fixture.source, path), text);
    if (options.executableFiles?.includes(path) === true) await chmod(join(fixture.source, path), 0o755);
    paths.push(path);
  }
  await git(world, fixture.source, ['add', '--', ...paths]);
  // The commit is empty when this checkout already has the version, as it does at the release of that version.
  await git(world, fixture.source, ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', `version ${version}`]);
  if (options.origin !== undefined) await git(world, fixture.source, ['remote', 'add', 'origin', options.origin]);
  if (options.tag !== undefined) await git(world, fixture.source, ['tag', options.tag]);
  return { source: fixture.source, version };
}

/** WI-0299: an https URL a fixture checkout names as its `origin`; it is only text, never contacted. */
export const ORIGIN_URL = 'https://example.invalid/owner/sdlc.git';

/** WI-0299: put the remote-tracking branch `origin/master` of a fixture checkout at `revision` (a commit-ish of the checkout), as a fetch would. */
export async function setOriginTracking(world: World, checkout: Checkout, revision = 'HEAD'): Promise<string> {
  const commit = await git(world, checkout.source, ['rev-parse', '--verify', `${revision}^{commit}`]);
  await git(world, checkout.source, ['update-ref', 'refs/remotes/origin/master', commit]);
  return commit;
}

/** WI-0299: one more commit on the checked-out branch of a fixture checkout, so that its HEAD is no longer the commit a binding pinned. */
export async function advanceCheckout(world: World, checkout: Checkout): Promise<string> {
  await git(world, checkout.source, ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'a later commit']);
  return git(world, checkout.source, ['rev-parse', 'HEAD']);
}

/** `dist/` of this checkout must be built for a bundle's CLI to answer the commands under test. */
export function installerPath(checkout: Checkout): string {
  return join(checkout.source, 'scripts', 'install.mjs');
}

export interface InstallOptions {
  readonly cwd: string;
  readonly args?: readonly string[];
  readonly extraEnvironment?: Readonly<Record<string, string | undefined>>;
}

/** Run the installer of a checkout in `cwd`. */
export function install(world: World, checkout: Checkout, options: InstallOptions): Promise<RunResult> {
  return run(process.execPath, [installerPath(checkout), ...(options.args ?? [])], options.cwd, environment(world, options.extraEnvironment));
}

export interface InstallReport {
  readonly schema: string;
  readonly mode: string;
  readonly dryRun: boolean;
  readonly repositoryRoot: string;
  readonly registry: { path: string; id: string; root: string; status: string };
  readonly hooks: string[];
  readonly skill: { path: string; target: string; status: string } | null;
  readonly binding: { status: string; id?: string; version?: string; commit?: string; reason?: string };
  readonly home?: string;
  readonly bundle?: { id: string; version: string; path: string; status: string };
  readonly source?: { path: string; status: string };
  readonly shim?: { path: string; link: string; status: string };
  readonly init?: { path: string; status: string };
  readonly current?: { path: string; id: string; status: string };
  readonly exclude?: { path: string; status: string };
  readonly agents?: { status: string; path?: string; target?: string };
  readonly gitignore?: { path: string; status: string; commit?: string };
  readonly steps?: string[];
}

export function parseReport(result: RunResult): InstallReport {
  return JSON.parse(result.stdout) as InstallReport;
}

/** The legacy pin and the six entry scripts, as the installer of WI-0169 committed them. */
export const LEGACY_FILES = ['.sdlc/version.json', ...['launch.mjs', 'sdlc-status.mjs', 'sdlc-dispatch-watch.mjs', 'sdlc-dispatch-preview.mjs', 'sdlc-orchestrator-state.mjs', 'sdlc-run-usage.mjs'].map((name) => `.sdlc/scripts/${name}`)];

export interface ConsumerOptions {
  /** Commit the legacy pin and the six entry scripts. */
  readonly legacy?: boolean;
  /** A valid work item committed under .docs/work-items/. */
  readonly workItem?: string;
  readonly origin?: string;
  /** The initial branch; `main` by default. */
  readonly branch?: string;
}

/** A temporary repository on `main` with a first commit. */
export async function createConsumer(world: World, name: string, options: ConsumerOptions = {}): Promise<string> {
  const root = join(world.parent, name);
  await mkdir(root, { recursive: true });
  await git(world, root, ['init', '--quiet', `--initial-branch=${options.branch ?? 'main'}`]);
  await writeFile(join(root, 'README.md'), 'consumer fixture\n');
  const paths = ['README.md'];
  if (options.legacy === true) {
    const entry = await readFile(join(packageRoot, 'scripts', 'repository-entry.mjs'));
    await mkdir(join(root, '.sdlc', 'scripts'), { recursive: true });
    await writeFile(join(root, '.sdlc', 'version.json'), '{\n  "version": "0.1.0"\n}\n');
    for (const path of LEGACY_FILES.slice(1)) await writeFile(join(root, path), entry);
    paths.push(...LEGACY_FILES);
  }
  if (options.workItem !== undefined) {
    const { workItemRecord } = await import('./build-bundle.js');
    const directory = join(root, '.docs', 'work-items', options.workItem);
    await mkdir(join(directory, 'steps'), { recursive: true });
    await writeFile(join(directory, 'work-item.json'), `${JSON.stringify({ ...workItemRecord(root, options.workItem), status: 'planned' }, null, 2)}\n`);
    paths.push(`.docs/work-items/${options.workItem}/work-item.json`);
  }
  await git(world, root, ['add', '--', ...paths]);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'consumer fixture']);
  if (options.origin !== undefined) await git(world, root, ['remote', 'add', 'origin', options.origin]);
  return root;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every path below `root` as `<kind>:<mode>:<digest or link target>`, with `.git` and the given relative paths left out. */
export async function snapshotTree(root: string, skip: readonly string[] = [], prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  // Synchronous: a home holds some thousand files, and one asynchronous call after the other is several times slower.
  const visit = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(join(root, directory), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = directory === '' ? entry.name : `${directory}/${entry.name}`;
      if (skip.includes(path)) continue;
      const full = join(root, path);
      const mode = (lstatSync(full).mode & 0o777).toString(8);
      if (entry.isSymbolicLink()) result[path] = `l:${mode}:${readlinkSync(full)}`;
      else if (entry.isDirectory()) {
        result[path] = `d:${mode}`;
        visit(path);
      } else result[path] = `f:${mode}:${sha256(readFileSync(full))}`;
    }
  };
  visit(prefix);
  return result;
}

/** The whole HOME of a world, except the given relative paths. */
export function snapshotHome(world: World, skip: readonly string[] = []): Promise<Record<string, string>> {
  return snapshotTree(world.home, skip);
}

export interface RepositorySnapshot {
  readonly refs: string;
  readonly head: string;
  readonly index: string;
  readonly status: string;
  readonly files: Record<string, string>;
  readonly hooks: Record<string, string>;
  readonly exclude: string | null;
}

/** Refs, HEAD, index, working tree, hooks directory and `info/exclude` of a repository: what "changes nothing" compares. */
export async function snapshotRepository(world: World, root: string): Promise<RepositorySnapshot> {
  const common = await realpath(join(root, await git(world, root, ['rev-parse', '--git-common-dir'])));
  const hooks = join(common, 'hooks');
  const exclude = join(common, 'info', 'exclude');
  const headRef = await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], root, environment(world));
  return {
    refs: await git(world, root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    head: `${await git(world, root, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => 'detached')} ${headRef.stdout.trim()}`,
    index: await git(world, root, ['ls-files', '--stage']),
    status: await git(world, root, ['status', '--porcelain=v1', '--untracked-files=all']),
    files: await snapshotTree(root, ['.git']),
    hooks: await snapshotTree(hooks),
    exclude: existsSync(exclude) ? await readFile(exclude, 'utf8') : null,
  };
}

/** The paths and the kind of change of one commit: `A path`, `D path`, `M path`. */
export async function commitChanges(world: World, root: string, commit = 'HEAD'): Promise<string[]> {
  const out = await git(world, root, ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', commit]);
  return out.split('\n').filter(Boolean).map((line) => line.replace(/\s+/u, ' ')).sort();
}

export async function commitCount(world: World, root: string): Promise<number> {
  return Number(await git(world, root, ['rev-list', '--count', 'HEAD']));
}

/** Run `script` in a POSIX `sh` standing for a terminal: `cwd`, the world's HOME and the given PATH. */
export function terminal(world: World, cwd: string, script: string, options: { readonly path?: string; readonly extraEnvironment?: Readonly<Record<string, string | undefined>> } = {}): Promise<RunResult> {
  return run('sh', ['-c', script], cwd, environment(world, { PATH: options.path ?? world.path, ...options.extraEnvironment }));
}

/** The shell line that evaluates the init output of the installed home. */
export function initLine(home: string): string {
  return `eval "$(node '${join(home, '.sdlc', 'bin', 'init.mjs')}')"`;
}

/** Every file below `root`, links not followed, that holds `needle`. */
export async function filesContaining(root: string, needle: string, skip: readonly string[] = []): Promise<string[]> {
  const found: string[] = [];
  const snapshot = await snapshotTree(root, skip);
  for (const [path, value] of Object.entries(snapshot)) {
    if (value.startsWith('l:') && value.split(':').slice(2).join(':').includes(needle)) found.push(path);
    if (!value.startsWith('f:')) continue;
    const text = await readFile(join(root, path));
    if (text.includes(needle)) found.push(path);
  }
  return found;
}

export function bundleContentHash(files: readonly { path: string; mode: string; sha256: string }[], lockfileSha256: string): string {
  const lines = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))).map((file) => `${file.path}${NUL}${file.mode}${NUL}${file.sha256}\n`);
  return sha256(`${lines.join('')}yarn.lock${NUL}644${NUL}${lockfileSha256}\n`);
}

export async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

export async function mode(path: string): Promise<number> {
  return (await lstat(path)).mode & 0o777;
}

export { chmod, dirname, join, mkdir, readFile, writeFile };

/** The refusal of a run: a non-zero exit, nothing on standard output and exactly one line on standard error. */
export function refusalLine(result: RunResult): string {
  expectRefusal(result);
  return result.stderr.trim();
}

function expectRefusal(result: RunResult): void {
  if (result.code === 0) throw new Error(`expected a refusal, but the run exited 0: ${result.stdout}`);
  if (result.stdout.trim() !== '') throw new Error(`a refusal prints nothing on standard output, but it printed: ${result.stdout}`);
  if (result.stderr.trim().split('\n').length !== 1) throw new Error(`a refusal prints one line on standard error, but it printed: ${result.stderr}`);
}

/** Give a fixture checkout what the hooks of the sdlc repository itself need: this checkout's dist/ and node_modules (untracked links). */
export async function makeRunnable(checkout: Checkout): Promise<void> {
  await symlink(join(packageRoot, 'dist'), join(checkout.source, 'dist'));
  await symlink(join(packageRoot, 'node_modules'), join(checkout.source, 'node_modules'));
}

/** Run the CLI of the bundle installed under the sdlc home of the world: `node <home>/.sdlc/<id>/bin/cli.js <args>`. */
export function bundleCli(world: World, id: string, args: readonly string[], cwd: string, extra: Readonly<Record<string, string | undefined>> = {}): Promise<RunResult> {
  return run(process.execPath, [join(world.home, '.sdlc', id, 'bin', 'cli.js'), ...args], cwd, environment(world, extra));
}

/** A directory holding an executable `sdlc` that prints `other`, for a PATH that finds another tool first. */
export async function otherSdlcDirectory(world: World, name = 'other-bin'): Promise<string> {
  const directory = join(world.parent, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'sdlc'), '#!/bin/sh\necho other\n');
  await chmod(join(directory, 'sdlc'), 0o755);
  return directory;
}

// ---------------------------------------------------------------------------------------------------------------------
// WI-0331: a bound consumer repository with its bundle installed, the shim on the PATH of a run, a pseudo-terminal runner,
// and a stub launcher. Opt-in functions: no existing caller changes.

export interface Installation {
  readonly world: World;
  readonly checkout: Checkout;
  /** A consumer repository on `main`, bound by `install.mjs --bind` (it commits scripts/init.mjs and scripts/init.sh). */
  readonly consumer: string;
  readonly id: string;
  /** The sdlc home of the world, `<HOME>/.sdlc`. */
  readonly sdlcHome: string;
}

/** A world, a fixture checkout, and a consumer bound to it; the bundle is installed in `<HOME>/.sdlc`. */
export async function createInstallation(version = '1.0.0', options: { readonly files?: Readonly<Record<string, string>>; readonly executableFiles?: readonly string[]; readonly world?: World; readonly origin?: string } = {}): Promise<Installation> {
  const world = options.world ?? await createWorld();
  // WI-0331: with an `origin`, the binding names a source URL, so that `sdlc doctor` reports the source line as ok.
  const checkout = await createCheckout(world, version, { files: options.files, executableFiles: options.executableFiles, origin: options.origin });
  const consumer = await createConsumer(world, 'consumer');
  const result = await install(world, checkout, { cwd: consumer, args: ['--bind'] });
  if (result.code !== 0) throw new Error(`bind failed: ${result.stderr}`);
  return { world, checkout, consumer, id: parseReport(result).bundle!.id, sdlcHome: join(world.home, '.sdlc') };
}

/** The environment of a terminal of the installation: the shim first on PATH, the given shell, and no SDLC_* variable. */
export function installationEnvironment(installation: Installation, extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  return environment(installation.world, { PATH: [join(installation.sdlcHome, 'bin'), installation.world.path].join(delimiter), SHELL: '/bin/bash', ...extra });
}

/** Run `sdlc <args>` through the shim of the installation. */
export function sdlc(installation: Installation, args: readonly string[], options: { readonly cwd?: string; readonly extra?: Readonly<Record<string, string | undefined>>; readonly input?: string } = {}): Promise<RunResult> {
  return run(process.execPath, [join(installation.sdlcHome, 'bin', 'sdlc.mjs'), ...args], options.cwd ?? installation.consumer, installationEnvironment(installation, options.extra), options.input);
}

/** Run the bundle's own CLI, not through the shim: `node <home>/<id>/bin/cli.js <args>`. */
export function bundleCliOf(installation: Installation, args: readonly string[], options: { readonly cwd?: string; readonly extra?: Readonly<Record<string, string | undefined>> } = {}): Promise<RunResult> {
  return run(process.execPath, [join(installation.sdlcHome, installation.id, 'bin', 'cli.js'), ...args], options.cwd ?? installation.consumer, installationEnvironment(installation, options.extra));
}

/** Run `node scripts/init.mjs <args>` in the consumer. */
export function initScript(installation: Installation, args: readonly string[], options: { readonly extra?: Readonly<Record<string, string | undefined>>; readonly input?: string; readonly cwd?: string } = {}): Promise<RunResult> {
  return run(process.execPath, [join(options.cwd ?? installation.consumer, 'scripts', 'init.mjs'), ...args], options.cwd ?? installation.consumer, installationEnvironment(installation, options.extra), options.input);
}

/** The absolute path of a tool found on the PATH of the test process (a run's own PATH holds only the tools of its world). */
export function findExecutable(name: string): string {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) if (directory !== '' && existsSync(join(directory, name))) return join(directory, name);
  throw new Error(`${name} is not on the PATH of the test process`);
}

/**
 * Run `command` under a pseudo-terminal made by `script` of util-linux and write `answers` to the terminal once the command has
 * started (typed-ahead input waits in the terminal's line buffer until the command reads it). `\u0004` is end of input.
 */
export function underTerminal(command: string, cwd: string, env: NodeJS.ProcessEnv, answers: readonly string[] = [], delayMs = 700): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(findExecutable('script'), ['-qec', command, '/dev/null'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    setTimeout(() => {
      for (const answer of answers) child.stdin.write(answer);
    }, delayMs);
  });
}

/**
 * WI-0331: like {@link underTerminal}, but each entry of `steps` is typed only once its prompt has appeared, after the previous one.
 * When the command is still running `fallbackMs` after the last entry, one newline is typed so that it can end, and `waited` is true.
 */
export function atPrompts(command: string, cwd: string, env: NodeJS.ProcessEnv, steps: ReadonlyArray<readonly [prompt: string, keys: string]>, fallbackMs = 20_000): Promise<RunResult & { readonly waited: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(findExecutable('script'), ['-qec', command, '/dev/null'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let next = 0;
    let seen = 0;
    let waited = false;
    let fallback: NodeJS.Timeout | undefined;
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const step = steps[next];
      if (step === undefined) return;
      const at = stdout.indexOf(step[0], seen);
      if (at < 0) return;
      seen = at + step[0].length;
      next += 1;
      setTimeout(() => {
        child.stdin.write(step[1]);
        if (next === steps.length) fallback = setTimeout(() => { waited = true; child.stdin.write('\n'); }, fallbackMs);
      }, 500);
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(fallback);
      resolve({ code, stdout, stderr, waited });
    });
  });
}

/** Run a command in a new session without a controlling terminal, with `input` piped to its standard input. */
export function withoutTerminal(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, input: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

/**
 * A `scripts/launch.mjs` that records what it is started with to `$STUB_RECORD` (one JSON object per line) and then behaves as
 * `$STUB_MODE` says: `exit7` exits 7, `signal` waits and ends by the first signal it receives (after recording it), `tty` reads one
 * line from standard input, anything else exits 0.
 */
export const STUB_LAUNCHER = `import { appendFileSync, writeFileSync } from 'node:fs';
const record = (entry) => { if (process.env.STUB_RECORD) appendFileSync(process.env.STUB_RECORD, JSON.stringify(entry) + '\\n'); };
record({ started: true, args: process.argv.slice(2), cwd: process.cwd(), ppid: process.ppid, stdinTty: process.stdin.isTTY === true, stdoutTty: process.stdout.isTTY === true });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
  process.on(signal, () => {
    record({ signal });
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
}
if (process.env.STUB_MODE === 'exit7') process.exit(7);
if (process.env.STUB_MODE === 'signal') {
  if (process.env.STUB_READY) writeFileSync(process.env.STUB_READY, String(process.pid));
  setInterval(() => undefined, 1000);
} else if (process.env.STUB_MODE === 'tty') {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    text += chunk;
    if (!text.includes('\\n')) return;
    record({ line: text.split('\\n')[0] });
    process.exit(0);
  });
}
`;

// ---------------------------------------------------------------------------------------------------------------------
// WI-0367: a fixture checkout that runs from a build of its own, the shim alone in the sdlc home of a world, and clones,
// worktrees and hand-written bindings. Opt-in functions: no existing caller changes.

let runnableTemplate: Promise<string> | undefined;

/** A committed fixture checkout of version 1.0.0 with a copied build and copied runtime packages, untracked (not {@link makeRunnable}'s links). */
async function buildRunnableTemplate(): Promise<string> {
  const world = await createWorld();
  const checkout = await createCheckout(world, '1.0.0');
  for (const args of [['install'], ['build']]) {
    const result = await run(join(world.yarn.directory, 'yarn'), args, checkout.source, environment(world));
    if (result.code !== 0) throw new Error(`fake yarn ${args.join(' ')} failed: ${result.stderr}`);
  }
  await writeFile(join(checkout.source, '.git', 'info', 'exclude'), 'node_modules/\ndist/\n');
  return checkout.source;
}

/**
 * A runnable fixture sdlc checkout at `<world>/<name>`: an sdlc repository of its own with `dist/` and `node_modules/` beside its
 * committed files. With a `version` other than 1.0.0 that version of package.json is committed. The CLI, the scripts and the
 * hook handler of the checkout run its own files.
 */
export async function createRunnableCheckout(world: World, name = 'sdlc', version = '1.0.0'): Promise<Checkout> {
  runnableTemplate ??= buildRunnableTemplate();
  const source = join(world.parent, name);
  copyTree(await runnableTemplate, source);
  if (version !== '1.0.0') await setPackageVersion(world, source, version, true);
  return { source, version };
}

/** Write `version` into the package.json of `root`, committed when `commit` is true. */
export async function setPackageVersion(world: World, root: string, version: string, commit = false): Promise<void> {
  const path = join(root, 'package.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  manifest.version = version;
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  if (commit) await git(world, root, ['commit', '--quiet', '--no-verify', '-m', `version ${version}`, '--', 'package.json']);
}

/** Copy the build and the runtime packages of a runnable checkout into another working tree of it (a clone or a worktree). */
export function copyBuild(from: string, to: string): void {
  for (const directory of ['dist', 'node_modules']) copyTree(join(from, directory), join(to, directory));
}

/** Put the shim of this checkout into `<HOME>/.sdlc/bin` as `sdlc.mjs` and `sdlc`, without building a bundle; its path. */
export async function installShim(world: World): Promise<string> {
  const bin = join(world.home, '.sdlc', 'bin');
  await mkdir(bin, { recursive: true });
  const shim = join(bin, 'sdlc.mjs');
  await copyFile(join(packageRoot, 'scripts', 'sdlc-shim.mjs'), shim);
  await chmod(shim, 0o755);
  if (!existsSync(join(bin, 'sdlc'))) await symlink('sdlc.mjs', join(bin, 'sdlc'));
  return shim;
}

/** The environment of a terminal whose PATH starts with the shim of the world, and no SDLC_* variable unless `extra` sets one. */
export function shimEnvironment(world: World, extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  return environment(world, { PATH: [join(world.home, '.sdlc', 'bin'), world.path].join(delimiter), ...extra });
}

/** Run `sdlc <args>` through the installed shim of the world, in `cwd`. */
export function shimRun(world: World, cwd: string, args: readonly string[], extra: Readonly<Record<string, string | undefined>> = {}): Promise<RunResult> {
  return run(process.execPath, [join(world.home, '.sdlc', 'bin', 'sdlc.mjs'), ...args], cwd, shimEnvironment(world, extra));
}

/** `git clone` of the repository `from` into `<world>/<name>`. */
export async function cloneRepository(world: World, from: string, name: string): Promise<string> {
  const clone = join(world.parent, name);
  await git(world, world.parent, ['clone', '--quiet', from, clone]);
  return clone;
}

/** A linked worktree of `root` on the new branch `branch` at `<world>/<path>`. */
export async function addWorktree(world: World, root: string, path: string, branch: string): Promise<string> {
  const worktree = join(world.parent, path);
  await mkdir(dirname(worktree), { recursive: true });
  await git(world, root, ['worktree', 'add', '--quiet', '-b', branch, worktree]);
  return worktree;
}

/** Commit `.sdlc/binding.json` of `root` with the given `sdlc` member, with Git and no hook, as a binding that arrived another way. */
export async function commitBindingDocument(world: World, root: string, sdlc: unknown, repositoryId = 'b'.repeat(32)): Promise<void> {
  await mkdir(join(root, '.sdlc'), { recursive: true });
  await writeFile(join(root, '.sdlc', 'binding.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/binding/v1', repositoryId, sdlc }, null, 2)}\n`);
  await git(world, root, ['add', '--', '.sdlc/binding.json']);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'a binding', '--', '.sdlc/binding.json']);
}
