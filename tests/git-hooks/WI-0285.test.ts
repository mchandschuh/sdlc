/**
 * Tests of WI-0285: `install.mjs --hooks` in a repository other than the sdlc repository installs four Git hooks that call the
 * shim `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>`, and the `sdlc hook` commands run the handlers of their own installation.
 *
 * Every fixture lives in a temporary directory: a temporary sdlc checkout that holds only the installer, the dispatcher, a stub CLI
 * and an empty dist/ (FIX-SDLC-CHECKOUT), temporary consumer repositories with local bare remotes (FIX-CONSUMER-REPOSITORIES), a
 * temporary SDLC_HOME that holds a copy of the shim and hand-written bundles (FIX-SDLC-HOME, FIX-BUNDLES), and a temporary HOME.
 * Every child process runs with the inherited GIT_*, SDLC_* and STUB_* variables removed, so the real ~/.sdlc and ~/.claude are
 * never read or written, no network is used, and the bundles that run are hand-written fixtures, never a real bundle build.
 */
import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_GIT_HOOKS, HOOK_NOTICES } from '../../scripts/git_hooks.mjs';
import { bindingDocument, contentHash, copyShim, sha256, type FixtureBundle, writeCurrent } from '../support/sdlc-shim.js';

const execFileAsync = promisify(execFile);
const TIME_LIMIT_MS = 300_000;
const START = '# >>> sdlc managed hook >>>';
const END = '# <<< sdlc managed hook <<<';
const SHIM_HOOKS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'] as const;
const SHIM_CALL = '"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs"';
const SCRATCH_RULE = '.claude/.scratch/';
const installerSource = join(process.cwd(), 'scripts/install.mjs');
const dispatcherSource = join(process.cwd(), 'scripts/git_hooks.mjs');
const launcherSource = join(process.cwd(), 'scripts/launch.mjs');
const createdParents: string[] = [];

afterEach(async () => {
  await Promise.all(createdParents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
});

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
}

interface World {
  /** The real temporary parent of every fixture of one test. */
  readonly parent: string;
  /** FIX-SDLC-CHECKOUT: an sdlc checkout outside every repository: scripts/install.mjs, scripts/git_hooks.mjs, a stub CLI, an empty dist/. */
  readonly sdlc: string;
  /** The temporary HOME of every child process. */
  readonly userHome: string;
  /** FIX-SDLC-HOME: the temporary SDLC_HOME, holding the shim and the bundles. */
  readonly sdlcHome: string;
  /** The file each recording bundle appends its runs to. */
  readonly record: string;
}

/** The environment of every child: no inherited GIT_*, SDLC_* or STUB_* variable, the temporary HOME and SDLC_HOME. */
function environmentOf(world: World, extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_') && !key.startsWith('SDLC_') && !key.startsWith('STUB_')) environment[key] = value;
  }
  Object.assign(environment, { HOME: world.userHome, SDLC_HOME: world.sdlcHome, GIT_CONFIG_NOSYSTEM: '1', WI0285_RECORD: world.record });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  }
  return environment;
}

function run(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; input?: string }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); output += chunk.toString(); });
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, output }));
    child.stdin.end(options.input ?? '');
  });
}

/** Run git in `root` with the environment of the world; a failing command is an error, unless `allowFailure`. */
async function git(world: World, root: string, args: readonly string[], options: { allowFailure?: boolean; env?: Readonly<Record<string, string | undefined>> } = {}): Promise<Run> {
  const result = await run('git', ['-C', root, ...args], { cwd: root, env: environmentOf(world, options.env) });
  if (result.code !== 0 && !options.allowFailure) throw new Error(`git ${args.join(' ')} failed (${result.code}): ${result.output}`);
  return result;
}

async function gitOut(world: World, root: string, args: readonly string[]): Promise<string> {
  return (await git(world, root, args)).stdout.trim();
}

async function createWorld(): Promise<World> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0285-')));
  createdParents.push(parent);
  const world: World = { parent, sdlc: join(parent, 'sdlc-install'), userHome: join(parent, 'user-home'), sdlcHome: join(parent, 'sdlc-home'), record: join(parent, 'record.log') };
  await mkdir(join(world.sdlc, 'scripts'), { recursive: true });
  await mkdir(join(world.sdlc, 'bin'), { recursive: true });
  await mkdir(join(world.sdlc, 'dist'));
  await mkdir(world.userHome, { recursive: true });
  await cp(installerSource, join(world.sdlc, 'scripts/install.mjs'));
  await cp(dispatcherSource, join(world.sdlc, 'scripts/git_hooks.mjs'));
  await writeFile(join(world.sdlc, 'package.json'), `${JSON.stringify({ name: 'sdlc-fixture', version: '99.0.0', type: 'module' })}\n`);
  await writeFile(join(world.sdlc, 'bin/cli.js'), '#!/usr/bin/env node\nprocess.stdout.write("stub 99.0.0\\n");\n');
  await chmod(join(world.sdlc, 'bin/cli.js'), 0o755);
  await copyShim(join(world.sdlcHome, 'bin'));
  return world;
}

/** FIX-CONSUMER-REPOSITORIES: a repository on main with a committed .gitignore that already holds the scratch rule (so the installer commits nothing). */
async function createRepository(world: World, name: string, files: Readonly<Record<string, string>> = {}): Promise<string> {
  const root = join(world.parent, name);
  await mkdir(root, { recursive: true });
  await git(world, root, ['init', '--quiet', '--initial-branch=main']);
  await git(world, root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(world, root, ['config', 'user.name', 'sdlc tests']);
  await writeFile(join(root, '.gitignore'), `${SCRATCH_RULE}\n`);
  await writeFile(join(root, 'README.md'), 'consumer baseline\n');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(world, root, ['add', '--all']);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'baseline']);
  return root;
}

async function commitFile(world: World, root: string, path: string, content: string, message = `change ${path}`): Promise<string> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
  await git(world, root, ['add', '--', path]);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', message]);
  return gitOut(world, root, ['rev-parse', 'HEAD']);
}

interface InstallReport {
  readonly repositoryRoot: string;
  readonly hooks: string[];
  readonly [key: string]: unknown;
}

async function install(world: World, root: string, installer = join(world.sdlc, 'scripts/install.mjs')): Promise<{ run: Run; report: InstallReport }> {
  const result = await run(process.execPath, [installer, '--link-source', '--hooks'], { cwd: root, env: environmentOf(world) });
  return { run: result, report: result.code === 0 ? (JSON.parse(result.stdout) as InstallReport) : ({ hooks: [] } as unknown as InstallReport) };
}

function hooksDirectory(root: string): string {
  return join(root, '.git/hooks');
}

function managedBlocks(content: string): string[] {
  return content.match(/# >>> sdlc managed hook >>>[\s\S]*?# <<< sdlc managed hook <<</gu) ?? [];
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

// FIX-BUNDLES: a hand-written installed bundle. Its bin/cli.js records every run in WI0285_RECORD; `hook <name>` then refuses
// pre-commit when the bundle holds lib/refuse, runs the scripts/git_hooks.mjs of the bundle when it holds one, and exits 0 otherwise.
const BUNDLE_CLI = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const id = JSON.parse(fs.readFileSync(path.join(root, 'bundle.json'), 'utf8')).id;
const [command, name, ...rest] = process.argv.slice(2);
if (process.env.WI0285_RECORD) fs.appendFileSync(process.env.WI0285_RECORD, JSON.stringify({ id, command, name, rest, cwd: process.cwd() }) + '\\n');
if (command !== 'hook') process.exit(0);
if (name === 'pre-commit' && fs.existsSync(path.join(root, 'lib', 'refuse'))) {
  process.stderr.write('bundle ' + id + ' refuses the pre-commit hook\\n');
  process.exit(1);
}
const dispatcher = path.join(root, 'scripts', 'git_hooks.mjs');
if (fs.existsSync(dispatcher)) {
  const result = spawnSync(process.execPath, [dispatcher, 'dispatch', name, ...rest], { stdio: 'inherit' });
  process.exit(result.status === null ? 1 : result.status);
}
`;

interface BundleOptions {
  readonly variant: string;
  readonly refuses?: boolean;
  readonly withDispatcher?: boolean;
}

async function installHookBundle(world: World, options: BundleOptions): Promise<FixtureBundle> {
  const version = '1.0.0';
  const files: { path: string; content: string | Buffer; mode: '644' | '755' }[] = [
    { path: 'bin/cli.js', content: `${BUNDLE_CLI}// variant ${options.variant}\n`, mode: '755' },
    { path: 'package.json', content: `{"name":"sdlc","version":"${version}"}\n`, mode: '644' },
    { path: 'lib/data.txt', content: `variant ${options.variant}\n`, mode: '644' },
  ];
  if (options.refuses) files.push({ path: 'lib/refuse', content: 'refuse\n', mode: '644' });
  if (options.withDispatcher) files.push({ path: 'scripts/git_hooks.mjs', content: await readFile(dispatcherSource), mode: '755' });
  const lockfileSha256 = sha256(`lockfile ${options.variant}\n`);
  const entries = files.map((file) => ({ path: file.path, mode: file.mode, sha256: sha256(file.content), installedSha256: sha256(file.content) }));
  const hash = contentHash(entries, lockfileSha256);
  const id = `${version}-${hash.slice(0, 12)}`;
  const directory = join(world.sdlcHome, id);
  for (const file of files) {
    await mkdir(dirname(join(directory, file.path)), { recursive: true });
    await writeFile(join(directory, file.path), file.content);
    await chmod(join(directory, file.path), file.mode === '755' ? 0o755 : 0o644);
  }
  const manifest = {
    schema: 'https://schemas.handschuh.dev/sdlc/bundle/v1', id, version, hash, lockfileSha256, node: '>=22', platform: `${process.platform}-${process.arch}`,
    sourceCommit: '0123456789abcdef0123456789abcdef01234567', builtAt: '2026-12-02T20:15:30.123Z', files: entries,
  };
  await writeFile(join(directory, 'bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { directory, id, version, hash, manifest };
}

/** FIX-BINDINGS: the content of `.sdlc/binding.json` that pins a bundle. */
function bindingText(bundle: Pick<FixtureBundle, 'id' | 'version' | 'hash'>): string {
  return `${JSON.stringify(bindingDocument(bundle), null, 2)}\n`;
}

/** A bundle that is not installed anywhere: only its binding exists. */
const ABSENT_BUNDLE = { id: `1.0.0-${'c'.repeat(12)}`, version: '1.0.0', hash: 'c'.repeat(64) };

async function records(world: World): Promise<{ id: string; command: string; name: string; rest: string[]; cwd: string }[]> {
  const content = await readFile(world.record, 'utf8').catch(() => '');
  return lines(content).map((line) => JSON.parse(line) as { id: string; command: string; name: string; rest: string[]; cwd: string });
}

/** A bare repository `remote.git` that `root` pushes to as `origin`. */
async function addBareRemote(world: World, root: string, name: string): Promise<string> {
  const remote = join(world.parent, `${name}.git`);
  await git(world, world.parent, ['init', '--quiet', '--bare', remote]);
  const added = await git(world, root, ['remote', 'add', 'origin', remote], { allowFailure: true });
  if (added.code !== 0) await git(world, root, ['remote', 'set-url', 'origin', remote]);
  return remote;
}

async function refsOf(world: World, remote: string): Promise<string> {
  return gitOut(world, remote, ['for-each-ref', '--format=%(refname) %(objectname)']);
}

async function directorySnapshot(directory: string): Promise<string[]> {
  const entries = (await readdir(directory)).sort();
  const result: string[] = [];
  for (const name of entries) {
    const path = join(directory, name);
    result.push(`${name} ${((await stat(path)).mode & 0o777).toString(8)} ${sha256(await readFile(path))}`);
  }
  return result;
}

function noticeEntry(hook: 'post-merge' | 'post-checkout'): (typeof HOOK_NOTICES)[number] {
  const entry = HOOK_NOTICES.find((notice) => notice.hook === hook && notice.text('before', 'after').includes('.sdlc/binding.json'));
  if (!entry) throw new Error(`HOOK_NOTICES has no binding-change notice of ${hook}`);
  return entry;
}

describe('WI-0285 Git hooks call the shim', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0285-10000000_TC-FOUR-HOOKS
  it('WI-0285-10000000_TC-FOUR-HOOKS writes four hooks that call the shim and hold no checkout or bundle path', async () => {
    const world = await createWorld();
    const root = await createRepository(world, 'consumer');

    const { run: result, report } = await install(world, root);

    expect(result.code, result.output).toBe(0);
    const directory = hooksDirectory(root);
    expect([...report.hooks].sort()).toEqual(SHIM_HOOKS.map((name) => join(directory, name)).sort());
    for (const name of SHIM_HOOKS) {
      const path = join(directory, name);
      expect((await stat(path)).mode & 0o111, name).not.toBe(0);
      const content = await readFile(path, 'utf8');
      const blocks = managedBlocks(content);
      expect(blocks, name).toHaveLength(1);
      expect(blocks[0], name).toContain(`node ${SHIM_CALL} hook ${name} "$@"`);
    }
    for (const name of await readdir(directory)) {
      const content = await readFile(join(directory, name), 'utf8');
      if (!(SHIM_HOOKS as readonly string[]).includes(name)) expect(managedBlocks(content), `${name} holds no managed block`).toEqual([]);
      for (const forbidden of [world.sdlc, world.sdlcHome, world.parent, 'git_hooks.mjs', 'bin/cli.js']) expect(content, `${name} contains ${forbidden}`).not.toContain(forbidden);
    }
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-HOOK-COMMANDS
  it('WI-0285-10000000_TC-HOOK-COMMANDS runs the handlers of the pre-commit, pre-push, post-merge and post-checkout commands from their own installation', async () => {
    const world = await createWorld();
    // The real CLI built from this checkout, copied into a temporary repository as tests/git-hooks/WI-0267.test.ts builds it.
    const root = await createRepository(world, 'cli-repository');
    await mkdir(join(root, 'bin'), { recursive: true });
    await cp(join(process.cwd(), 'bin/cli.js'), join(root, 'bin/cli.js'));
    await chmod(join(root, 'bin/cli.js'), 0o755);
    await cp(join(process.cwd(), 'dist'), join(root, 'dist'), { recursive: true });
    await cp(join(process.cwd(), 'schemas'), join(root, 'schemas'), { recursive: true });
    await cp(join(process.cwd(), 'package.json'), join(root, 'package.json'));
    await mkdir(join(root, 'scripts'), { recursive: true });
    await cp(dispatcherSource, join(root, 'scripts/git_hooks.mjs'));
    await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
    const cli = join(root, 'bin/cli.js');
    const env = environmentOf(world);
    const hook = (args: readonly string[], input = ''): Promise<Run> => run(process.execPath, [cli, 'hook', ...args], { cwd: root, env, input });

    // pre-commit: refused on a planning branch for a path outside its work-item directory, accepted for a path inside it.
    await git(world, root, ['checkout', '--quiet', '-b', 'WI-0099-planning']);
    await writeFile(join(root, 'outside.txt'), 'outside\n');
    await git(world, root, ['add', '--', 'outside.txt']);
    const refused = await hook(['pre-commit']);
    expect(refused.code, refused.output).not.toBe(0);
    expect(refused.output).toContain('outside.txt');
    expect(refused.output).toMatch(/Remediation:\s*\S/u);
    await git(world, root, ['reset', '--quiet']);
    await mkdir(join(root, '.docs/work-items/WI-0099'), { recursive: true });
    await writeFile(join(root, '.docs/work-items/WI-0099/work-item-request.md'), '---\ntitle: Fixture\npriority: medium\n---\n\nThe request.\n');
    await git(world, root, ['add', '--', '.docs/work-items/WI-0099/work-item-request.md']);
    const accepted = await hook(['pre-commit']);
    expect(accepted.code, accepted.output).toBe(0);
    expect(accepted.output).toBe('');
    await git(world, root, ['reset', '--quiet']);
    await git(world, root, ['checkout', '--quiet', 'main']);

    // pre-push: a SemVer tag from a branch other than main is refused with the handler's finding; an empty standard input passes.
    await git(world, root, ['checkout', '--quiet', '-b', 'feature']);
    const head = await gitOut(world, root, ['rev-parse', 'HEAD']);
    const zero = '0'.repeat(40);
    const push = await hook(['pre-push', 'origin', 'file:///nowhere'], `refs/tags/1.2.3 ${head} refs/tags/1.2.3 ${zero}\n`);
    expect(push.code, push.output).not.toBe(0);
    expect(push.output).toContain('Release tags are only allowed on the primary branch');
    const emptyPush = await hook(['pre-push', 'origin', 'file:///nowhere']);
    expect(emptyPush.code, emptyPush.output).toBe(0);
    await git(world, root, ['checkout', '--quiet', 'main']);

    // post-merge and post-checkout: the binding-change notice names the ids before and after.
    const x = { id: `1.0.0-${'a'.repeat(12)}`, version: '1.0.0', hash: 'a'.repeat(64) };
    const y = { id: `1.0.0-${'b'.repeat(12)}`, version: '1.0.0', hash: 'b'.repeat(64) };
    const pinX = await commitFile(world, root, '.sdlc/binding.json', bindingText(x), 'pin x');
    await git(world, root, ['checkout', '--quiet', '-b', 'pin-y']);
    const pinY = await commitFile(world, root, '.sdlc/binding.json', bindingText(y), 'pin y');
    await git(world, root, ['checkout', '--quiet', 'main']);
    await git(world, root, ['merge', '--quiet', '--no-ff', '-m', 'merge y', 'pin-y']);
    const merged = await hook(['post-merge', '0']);
    expect(merged.code, merged.output).toBe(0);
    expect(lines(merged.output).filter((line) => line.includes('.sdlc/binding.json'))).toEqual([noticeEntry('post-merge').text(x.id, y.id)]);

    for (const [previous, next, before, after] of [[pinX, pinY, x.id, y.id], [pinY, pinX, y.id, x.id]] as const) {
      const checkedOut = await hook(['post-checkout', previous, next, '1']);
      expect(checkedOut.code, checkedOut.output).toBe(0);
      expect(lines(checkedOut.output).filter((line) => line.includes('.sdlc/binding.json'))).toEqual([noticeEntry('post-checkout').text(before, after)]);
    }
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-OWN-VALIDATORS
  it('WI-0285-10000000_TC-OWN-VALIDATORS runs the bundle its binding pins in each of two clones from the hooks', async () => {
    const world = await createWorld();
    const bundleX = await installHookBundle(world, { variant: 'x', refuses: true });
    const bundleY = await installHookBundle(world, { variant: 'y' });
    await writeCurrent(world.sdlcHome, { schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: bundleY.id });
    const origin = await createRepository(world, 'origin-repository');
    await git(world, world.parent, ['clone', '--quiet', origin, join(world.parent, 'clone-x')]);
    await git(world, world.parent, ['clone', '--quiet', origin, join(world.parent, 'clone-y')]);
    const clones = { x: join(world.parent, 'clone-x'), y: join(world.parent, 'clone-y') };
    const bundles = { x: bundleX, y: bundleY };
    for (const key of ['x', 'y'] as const) {
      const root = clones[key];
      await git(world, root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
      await git(world, root, ['config', 'user.name', 'sdlc tests']);
      await commitFile(world, root, '.sdlc/binding.json', bindingText(bundles[key]), `pin ${key}`);
      await addBareRemote(world, root, `remote-${key}`);
      expect((await install(world, root)).run.code).toBe(0);
    }

    // The bundle that refuses blocks its own clone's commit.
    await writeFile(join(clones.x, 'change.txt'), 'change\n');
    await git(world, clones.x, ['add', '--', 'change.txt']);
    const headX = await gitOut(world, clones.x, ['rev-parse', 'HEAD']);
    const blocked = await git(world, clones.x, ['commit', '--quiet', '-m', 'change'], { allowFailure: true });
    expect(blocked.code, blocked.output).not.toBe(0);
    expect(blocked.output).toContain(`bundle ${bundleX.id} refuses the pre-commit hook`);
    expect(await gitOut(world, clones.x, ['rev-parse', 'HEAD'])).toBe(headX);

    // The other clone's commit is made, and both clones push.
    await writeFile(join(clones.y, 'change.txt'), 'change\n');
    await git(world, clones.y, ['add', '--', 'change.txt']);
    const headY = await gitOut(world, clones.y, ['rev-parse', 'HEAD']);
    const made = await git(world, clones.y, ['commit', '--quiet', '-m', 'change']);
    expect(made.code, made.output).toBe(0);
    expect(await gitOut(world, clones.y, ['rev-parse', 'HEAD'])).not.toBe(headY);
    for (const key of ['x', 'y'] as const) {
      const pushed = await git(world, clones[key], ['push', '--quiet', 'origin', 'main']);
      expect(pushed.code, pushed.output).toBe(0);
    }

    const recorded = await records(world);
    const forClone = (key: 'x' | 'y'): string[] => recorded.filter((entry) => entry.cwd === clones[key]).map((entry) => `${entry.id} ${entry.name}`);
    expect(forClone('x')).toEqual([`${bundleX.id} pre-commit`, `${bundleX.id} pre-push`]);
    expect(forClone('y')).toEqual([`${bundleY.id} pre-commit`, `${bundleY.id} pre-push`]);
    expect(recorded).toHaveLength(4);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-FAIL-CLOSED
  it('WI-0285-10000000_TC-FAIL-CLOSED blocks the commit and the push when the pinned bundle is missing and the commit when the shim is missing', async () => {
    const world = await createWorld();
    const pinned = await installHookBundle(world, { variant: 'pinned' });
    const other = await installHookBundle(world, { variant: 'other' });
    await writeCurrent(world.sdlcHome, { schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: other.id });
    const root = await createRepository(world, 'consumer', { '.sdlc/binding.json': bindingText(pinned) });
    const remote = await addBareRemote(world, root, 'remote');
    expect((await install(world, root)).run.code).toBe(0);

    await writeFile(join(root, 'first.txt'), 'first\n');
    await git(world, root, ['add', '--', 'first.txt']);
    const first = await git(world, root, ['commit', '--quiet', '-m', 'first']);
    expect(first.code, first.output).toBe(0);

    // The pinned bundle is removed: the hook blocks with the shim's line, and current.json's bundle never runs.
    await rename(pinned.directory, `${pinned.directory}.moved`);
    await writeFile(join(root, 'second.txt'), 'second\n');
    await git(world, root, ['add', '--', 'second.txt']);
    const head = await gitOut(world, root, ['rev-parse', 'HEAD']);
    const staged = await gitOut(world, root, ['diff', '--cached', '--name-status']);
    const commit = await git(world, root, ['commit', '--quiet', '-m', 'second'], { allowFailure: true });
    expect(commit.code, commit.output).not.toBe(0);
    const shimLine = lines(commit.output).filter((line) => line.includes(join(root, '.sdlc/binding.json')) && line.includes(pinned.id) && line.includes('bundle install'));
    expect(shimLine, commit.output).toHaveLength(1);
    expect(await gitOut(world, root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await gitOut(world, root, ['diff', '--cached', '--name-status'])).toBe(staged);
    const refsBefore = await refsOf(world, remote);
    const push = await git(world, root, ['push', '--quiet', 'origin', 'main'], { allowFailure: true });
    expect(push.code, push.output).not.toBe(0);
    expect(await refsOf(world, remote)).toBe(refsBefore);

    // The bundle is back and the shim is removed: one line from the hook names the shim.
    await rename(`${pinned.directory}.moved`, pinned.directory);
    const shim = join(world.sdlcHome, 'bin/sdlc.mjs');
    await rm(shim);
    const withoutShim = await git(world, root, ['commit', '--quiet', '-m', 'second'], { allowFailure: true });
    expect(withoutShim.code, withoutShim.output).not.toBe(0);
    expect(lines(withoutShim.output), withoutShim.output).toHaveLength(1);
    expect(withoutShim.output).toContain(shim);
    expect(await gitOut(world, root, ['rev-parse', 'HEAD'])).toBe(head);
    expect((await records(world)).map((entry) => entry.id)).toEqual([pinned.id]);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-UNBOUND-SILENT
  it('WI-0285-10000000_TC-UNBOUND-SILENT passes silently without a binding, runs no shim and still runs the unmanaged content', async () => {
    const world = await createWorld();
    const bundle = await installHookBundle(world, { variant: 'current' });
    await writeCurrent(world.sdlcHome, { schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: bundle.id });
    // A shim that records every run and fails.
    await writeFile(join(world.sdlcHome, 'bin/sdlc.mjs'), "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.WI0285_RECORD, 'shim ran\\n');\nprocess.exit(1);\n");
    const root = await createRepository(world, 'consumer');
    await git(world, root, ['checkout', '--quiet', '-b', 'topic']);
    await commitFile(world, root, 'topic.txt', 'topic\n');
    await git(world, root, ['checkout', '--quiet', 'main']);
    const remote = await addBareRemote(world, root, 'remote');
    expect((await install(world, root)).run.code).toBe(0);
    const marker = join(world.parent, 'unmanaged-ran');
    const preCommit = join(hooksDirectory(root), 'pre-commit');
    await writeFile(preCommit, `${await readFile(preCommit, 'utf8')}\ntouch "${marker}"\n`);

    await writeFile(join(root, 'file.txt'), 'file\n');
    await git(world, root, ['add', '--', 'file.txt']);
    for (const [label, args] of [
      ['commit', ['commit', '--quiet', '-m', 'file']],
      ['checkout', ['checkout', '--quiet', '-b', 'other']],
      ['checkout back', ['checkout', '--quiet', 'main']],
      ['merge', ['merge', '--quiet', '--no-ff', '-m', 'merge topic', 'topic']],
      ['push', ['push', '--quiet', 'origin', 'main']],
    ] as const) {
      const result = await git(world, root, args, { allowFailure: true });
      expect(result.code, `${label}: ${result.output}`).toBe(0);
      expect(result.output, label).toBe('');
    }
    expect(await readFile(world.record, 'utf8').catch(() => '')).toBe('');
    expect((await stat(marker)).isFile()).toBe(true);
    expect(await refsOf(world, remote)).toContain('refs/heads/main');
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-BINDING-NOTICE
  it('WI-0285-10000000_TC-BINDING-NOTICE prints the binding-change notice for a merge and a checkout that change the binding and for no other', async () => {
    const world = await createWorld();
    const x = await installHookBundle(world, { variant: 'x', withDispatcher: true });
    const y = await installHookBundle(world, { variant: 'y', withDispatcher: true });
    const root = await createRepository(world, 'consumer', { '.sdlc/binding.json': bindingText(x) });
    const pinX = await gitOut(world, root, ['rev-parse', 'HEAD']);
    await git(world, root, ['checkout', '--quiet', '-b', 'pin-y']);
    await commitFile(world, root, '.sdlc/binding.json', bindingText(y), 'pin y');
    await git(world, root, ['checkout', '--quiet', '-b', 'other', 'main']);
    await commitFile(world, root, 'other.txt', 'other\n');
    await git(world, root, ['checkout', '--quiet', 'main']);
    expect((await install(world, root)).run.code).toBe(0);
    const bindingLines = (result: Run): string[] => lines(result.output).filter((line) => line.includes('.sdlc/binding.json'));

    const merge = await git(world, root, ['merge', '--quiet', '--no-ff', '-m', 'merge y', 'pin-y']);
    expect(merge.code, merge.output).toBe(0);
    expect(bindingLines(merge)).toEqual([noticeEntry('post-merge').text(x.id, y.id)]);

    const checkout = await git(world, root, ['checkout', '--quiet', pinX]);
    expect(checkout.code, checkout.output).toBe(0);
    expect(bindingLines(checkout)).toEqual([noticeEntry('post-checkout').text(y.id, x.id)]);

    const unchangedMerge = await git(world, root, ['merge', '--quiet', '--no-ff', '-m', 'merge other', 'other']);
    expect(unchangedMerge.code, unchangedMerge.output).toBe(0);
    expect(bindingLines(unchangedMerge)).toEqual([]);

    const unchangedCheckout = await git(world, root, ['checkout', '--quiet', 'other']);
    expect(unchangedCheckout.code, unchangedCheckout.output).toBe(0);
    expect(bindingLines(unchangedCheckout)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-NOTICE-MISSING-BUNDLE
  it('WI-0285-10000000_TC-NOTICE-MISSING-BUNDLE lets a merge and a checkout to a binding with no installed bundle succeed and names the fix', async () => {
    const world = await createWorld();
    const x = await installHookBundle(world, { variant: 'x', withDispatcher: true });
    const root = await createRepository(world, 'consumer', { '.sdlc/binding.json': bindingText(x) });
    const pinX = await gitOut(world, root, ['rev-parse', 'HEAD']);
    await git(world, root, ['checkout', '--quiet', '-b', 'pin-missing']);
    await commitFile(world, root, '.sdlc/binding.json', bindingText(ABSENT_BUNDLE), 'pin a bundle that is not installed');
    await git(world, root, ['checkout', '--quiet', 'main']);
    expect((await install(world, root)).run.code).toBe(0);
    const expectFix = (result: Run): void => {
      const fix = lines(result.output).filter((line) => line.includes('.sdlc/binding.json') && line.includes(ABSENT_BUNDLE.id) && line.includes('bundle install'));
      expect(fix, result.output).toHaveLength(1);
    };

    const merge = await git(world, root, ['merge', '--quiet', '--no-ff', '-m', 'merge missing', 'pin-missing'], { allowFailure: true });
    expect(merge.code, merge.output).toBe(0);
    expect(await gitOut(world, root, ['rev-list', '--parents', '-n', '1', 'HEAD']).then((parents) => parents.split(' ').length)).toBe(3);
    expectFix(merge);

    const away = await git(world, root, ['checkout', '--quiet', pinX], { allowFailure: true });
    expect(away.code, away.output).toBe(0);
    const back = await git(world, root, ['checkout', '--quiet', 'pin-missing'], { allowFailure: true });
    expect(back.code, back.output).toBe(0);
    expect(await gitOut(world, root, ['branch', '--show-current'])).toBe('pin-missing');
    expectFix(back);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-REINSTALL
  it('WI-0285-10000000_TC-REINSTALL replaces the blocks of the earlier installer, keeps unmanaged content and reruns byte-identically', async () => {
    const world = await createWorld();
    const root = await createRepository(world, 'consumer');
    const directory = hooksDirectory(root);
    const oldCheckout = join(world.parent, 'old-checkout');
    const dispatching = (name: string): string => [START, `node "${oldCheckout}/scripts/git_hooks.mjs" dispatch "${name}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', END].join('\n');
    const noOp = [START, 'IFS= read -r _ && cat >/dev/null', ':', END].join('\n');
    await mkdir(directory, { recursive: true });
    for (const name of ALL_GIT_HOOKS) {
      const block = ['pre-commit', 'post-merge', 'pre-push'].includes(name) ? dispatching(name) : noOp;
      let content = `#!/bin/sh\n${block}\n`;
      if (name === 'pre-commit') content = `#!/bin/sh\necho unmanaged before\n\n${block}\n\necho unmanaged after\n`;
      if (name === 'commit-msg') content = `#!/bin/sh\necho kept commit-msg line\n\n${block}\n\necho kept after\n`;
      if (name === 'post-merge') content += '\n# >>> sdlc work-item completion reminder >>>\necho legacy reminder\n# <<< sdlc work-item completion reminder <<<\n';
      await writeFile(join(directory, name), content);
      await chmod(join(directory, name), 0o755);
    }

    const first = await install(world, root);

    expect(first.run.code, first.run.output).toBe(0);
    expect([...first.report.hooks].sort()).toEqual(SHIM_HOOKS.map((name) => join(directory, name)).sort());
    const files = (await readdir(directory)).filter((name) => !name.endsWith('.sample')).sort();
    expect(files).toEqual([...SHIM_HOOKS, 'commit-msg'].sort());
    for (const name of files) {
      const content = await readFile(join(directory, name), 'utf8');
      for (const forbidden of ['git_hooks.mjs', oldCheckout, 'legacy reminder', 'work-item completion reminder']) expect(content, `${name} contains ${forbidden}`).not.toContain(forbidden);
      expect(managedBlocks(content), name).toHaveLength((SHIM_HOOKS as readonly string[]).includes(name) ? 1 : 0);
    }
    const unmanaged = (content: string): string[] => lines(managedBlocks(content).reduce((rest, block) => rest.replace(block, ''), content)).filter((line) => !line.startsWith('#!'));
    expect(unmanaged(await readFile(join(directory, 'pre-commit'), 'utf8'))).toEqual(['echo unmanaged before', 'echo unmanaged after']);
    expect(unmanaged(await readFile(join(directory, 'commit-msg'), 'utf8'))).toEqual(['echo kept commit-msg line', 'echo kept after']);

    const afterFirst = await directorySnapshot(directory);
    const second = await install(world, root);
    expect(second.run.code, second.run.output).toBe(0);
    expect(await directorySnapshot(directory)).toEqual(afterFirst);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-HOOKS-PATH
  it('WI-0285-10000000_TC-HOOKS-PATH writes into the core.hooksPath directory and leaves a committed hooks directory alone with one warning', async () => {
    const world = await createWorld();

    // An untracked directory outside the work tree.
    const outside = await createRepository(world, 'outside-path');
    const external = join(world.parent, 'external-hooks');
    await git(world, outside, ['config', 'core.hooksPath', external]);
    const placed = await install(world, outside);
    expect(placed.run.code, placed.run.output).toBe(0);
    expect([...placed.report.hooks].sort()).toEqual(SHIM_HOOKS.map((name) => join(external, name)).sort());
    for (const name of SHIM_HOOKS) expect(managedBlocks(await readFile(join(external, name), 'utf8')), name).toHaveLength(1);
    for (const name of await readdir(hooksDirectory(outside))) expect(managedBlocks(await readFile(join(hooksDirectory(outside), name), 'utf8')), `.git/hooks/${name}`).toEqual([]);

    // A directory of the work tree that holds a committed hook.
    const committedHook = '#!/bin/sh\necho committed hook\n';
    const tracked = await createRepository(world, 'tracked-path', { '.githooks/pre-commit': committedHook });
    await chmod(join(tracked, '.githooks/pre-commit'), 0o755);
    await git(world, tracked, ['commit', '--quiet', '--all', '--amend', '--no-edit', '--no-verify']);
    await git(world, tracked, ['config', 'core.hooksPath', '.githooks']);
    const before = await directorySnapshot(join(tracked, '.githooks'));
    const refused = await install(world, tracked);
    expect(refused.run.code, refused.run.output).toBe(0);
    expect(await directorySnapshot(join(tracked, '.githooks'))).toEqual(before);
    expect(await readFile(join(tracked, '.githooks/pre-commit'), 'utf8')).toBe(committedHook);
    expect(await gitOut(world, tracked, ['status', '--porcelain', '--', '.githooks'])).toBe('');
    const warning = lines(refused.run.stderr);
    expect(warning, refused.run.stderr).toHaveLength(1);
    expect(warning[0]).toContain('.githooks');
    expect(warning[0]).toContain('sdlc.mjs hook');
    expect(refused.report.hooks).toEqual([]);
    for (const key of ['repositoryRoot', 'registry', 'skill', 'agents', 'binding', 'gitignore']) expect(refused.report, key).toHaveProperty(key);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-LAUNCH-PREFLIGHT
  it('WI-0285-10000000_TC-LAUNCH-PREFLIGHT accepts the shim block and still reports a missing block', async () => {
    const world = await createWorld();
    const root = await createRepository(world, 'consumer');
    const stubs = join(world.parent, 'stubs');
    await mkdir(stubs, { recursive: true });
    await writeFile(join(stubs, 'claude'), '#!/bin/sh\necho "stub claude 0.0.0"\n');
    await chmod(join(stubs, 'claude'), 0o755);
    expect((await install(world, root)).run.code).toBe(0);
    const launch = async (): Promise<Run> => run(process.execPath, [launcherSource, '--dry-run', '--repository', root], {
      cwd: root,
      env: environmentOf(world, { PATH: `${stubs}${delimiter}${process.env.PATH ?? ''}` }),
    });
    const hookLines = (result: Run, name: string): string[] => lines(result.output).filter((line) => line.split(process.cwd()).join('<sdlc>').includes(name) || line.includes('git_hooks.mjs'));

    const accepted = await launch();
    for (const name of ['pre-commit', 'post-merge', 'pre-push']) expect(hookLines(accepted, name), accepted.output).toEqual([]);

    const path = join(hooksDirectory(root), 'post-merge');
    const content = await readFile(path, 'utf8');
    await writeFile(path, content.replace(managedBlocks(content)[0]!, ''));
    const missing = await launch();
    expect(missing.code, missing.output).not.toBe(0);
    const errors = lines(missing.stderr).filter((line) => line.startsWith('  - ') && line.includes('post-merge') && line.includes('no sdlc managed block'));
    expect(errors, missing.output).toHaveLength(1);
    for (const name of ['pre-commit', 'pre-push']) expect(hookLines(missing, name), missing.output).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0285-10000000_TC-SELF-UNCHANGED
  it('WI-0285-10000000_TC-SELF-UNCHANGED writes the 28 hooks as before in the repository that holds the installer and in its worktree', async () => {
    const world = await createWorld();
    // The repository holds its own copy of the installer, as the sdlc repository does: the installer and the repository share a Git common directory.
    const root = join(world.parent, 'self-repository');
    await mkdir(join(root, 'scripts'), { recursive: true });
    await mkdir(join(root, 'bin'), { recursive: true });
    await mkdir(join(root, 'dist'));
    await cp(installerSource, join(root, 'scripts/install.mjs'));
    await cp(dispatcherSource, join(root, 'scripts/git_hooks.mjs'));
    await cp(join(world.sdlc, 'bin/cli.js'), join(root, 'bin/cli.js'));
    await writeFile(join(root, 'package.json'), `${JSON.stringify({ name: 'sdlc-fixture', version: '99.0.0', type: 'module' })}\n`);
    await writeFile(join(root, '.gitignore'), `dist/\n${SCRATCH_RULE}\n`);
    await git(world, root, ['init', '--quiet', '--initial-branch=main']);
    await git(world, root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
    await git(world, root, ['config', 'user.name', 'sdlc tests']);
    await git(world, root, ['add', '--all']);
    await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'baseline']);
    const worktree = join(world.parent, 'self-worktree');
    await git(world, root, ['worktree', 'add', '--quiet', '-b', 'topic', worktree]);
    const installer = join(root, 'scripts/install.mjs');
    const dispatching = ['pre-commit', 'post-merge', 'pre-push'];

    for (const cwd of [root, worktree]) {
      const result = await install(world, cwd, installer);
      expect(result.run.code, result.run.output).toBe(0);
      expect(result.report.hooks).toEqual(ALL_GIT_HOOKS.map((name) => join(hooksDirectory(root), name)));
      for (const name of ALL_GIT_HOOKS) {
        const content = await readFile(join(hooksDirectory(root), name), 'utf8');
        expect(content, name).not.toContain('sdlc.mjs');
        const blocks = managedBlocks(content);
        expect(blocks, name).toHaveLength(1);
        if (dispatching.includes(name)) expect(blocks[0]!.split('\n')[1], name).toBe(`node "${join(root, 'scripts/git_hooks.mjs')}" dispatch "${name}" "$@"`);
        else expect(blocks[0], name).not.toContain('node');
      }
    }
  });
});
