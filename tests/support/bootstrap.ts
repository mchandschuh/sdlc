import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { delimiter, join } from 'node:path';
import { build, readManifest, sha256, type Manifest } from './build-bundle.js';
import { makeTreeWritable } from './bundle-install.js';
import {
  createCheckout, createConsumer, environment, git, packageRoot, run, snapshotRepository, snapshotTree, type Checkout, type RunResult, type World,
} from './installer.js';

// Helpers of tests/install/WI-0288.test.ts (WI-0288): the bootstrap script that `sdlc bootstrap` writes. One world holds a
// clean HOME, a TMPDIR the script uses for its temporary directory, the fake yarn and links to the few tools a run needs.
// The sdlc checkout the script obtains is a committed fixture (tests/support/build-bundle.ts) and the bundle pinned in the
// binding is built from it with the final path <home>/.sdlc/<id>, the path every scenario uses after the home is emptied.
// The network never is used: an https source URL is redirected to a local repository by Git configuration, the archive
// download is replaced by a module preloaded into the script's Node process, and a fake `git` first on PATH fails with an
// authentication error or waits after announcing itself. Every stand-in records its use.

export { packageRoot };

export const REPOSITORY_ID = '0123456789abcdef0123456789abcdef';
export const SOURCE_URL = 'https://example.invalid/owner/sdlc.git';
export const ARCHIVE_URL = 'https://example.invalid/releases/sdlc-0.50.0.tgz';
export const SECOND_ARCHIVE_URL = 'https://example.invalid/mirror/sdlc-0.50.0.tgz';
export const TEMPLATE = join(packageRoot, 'scripts', 'bootstrap-template.mjs');
export const INSTALLER = join(packageRoot, 'scripts', 'install.mjs');
export const CLI = join(packageRoot, 'bin', 'cli.js');

export interface Pinned {
  readonly world: World;
  readonly checkout: Checkout;
  readonly id: string;
  readonly version: string;
  readonly hash: string;
  readonly commit: string;
  readonly tree: string;
  readonly lockfileSha256: string;
  readonly node: string;
  /** The bundle built with the final path <home>/<id>, ready for `bundle install`. */
  readonly bundle: string;
  /** A gzip tar of that bundle, with its sha256. */
  readonly archive: string;
  readonly archiveSha256: string;
  /** The home every scenario uses: <HOME>/.sdlc. */
  readonly home: string;
}

export async function sdlcHomeOf(world: World): Promise<string> {
  return join(world.home, '.sdlc');
}

/** A gzip tar of `directory`, written to `file`; the sha256 of the file. The compression is Node's, so the world needs no gzip. */
async function tarball(world: World, directory: string, file: string): Promise<string> {
  const plain = `${file}.tar`;
  const result = await run('tar', ['-cf', plain, '-C', directory, '.'], world.parent, environment(world));
  if (result.code !== 0) throw new Error(`tar failed: ${result.stderr}`);
  await writeFile(file, gzipSync(await readFile(plain)));
  await rm(plain);
  return sha256(await readFile(file));
}

/** The fixture checkout, the bundle built from it for the home of the world, its archive and the pinned values. */
export async function createPinned(world: World): Promise<Pinned> {
  const checkout = await createCheckout(world, '0.50.0');
  const home = join(world.home, '.sdlc');
  const probe = join(world.parent, 'pinned-probe');
  const probed = await build(checkout.source, probe, { yarn: world.yarn, mode: 'real' });
  if (probed.code !== 0) throw new Error(`the probe build failed: ${probed.stderr}`);
  const manifest = await readManifest(probe);
  const bundle = join(world.parent, 'pinned-bundle');
  const built = await build(checkout.source, bundle, { yarn: world.yarn, mode: 'real', finalPath: join(home, manifest.id) });
  if (built.code !== 0) throw new Error(`the build failed: ${built.stderr}`);
  const archive = join(world.parent, 'pinned-bundle.tgz');
  return {
    world,
    checkout,
    id: manifest.id,
    version: manifest.version,
    hash: manifest.hash,
    commit: await git(world, checkout.source, ['rev-parse', 'HEAD']),
    tree: await git(world, checkout.source, ['rev-parse', 'HEAD^{tree}']),
    lockfileSha256: manifest.lockfileSha256,
    node: manifest.node,
    bundle,
    archive,
    archiveSha256: await tarball(world, bundle, archive),
    home,
  };
}

export interface Binding {
  schema: string;
  repositoryId: string;
  sdlc: {
    version: string;
    hash: string;
    id: string;
    source: { name: string; url?: string; commit: string; tree: string; tag: string | null };
    archives: { url: string; sha256: string }[];
    lockfileSha256: string;
    node: string;
  };
}

export interface BindingOptions {
  readonly url?: string;
  readonly archives?: readonly { url: string; sha256: string }[];
  readonly commit?: string;
  readonly hash?: string;
  readonly node?: string;
}

/** The binding of the pinned bundle; `hash` changes the hash and the id with it, as a binding of another bundle would. */
export function bindingFor(pinned: Pinned, options: BindingOptions = {}): Binding {
  const hash = options.hash ?? pinned.hash;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/binding/v1',
    repositoryId: REPOSITORY_ID,
    sdlc: {
      version: pinned.version,
      hash,
      id: `${pinned.version}-${hash.slice(0, 12)}`,
      source: { name: 'sdlc', ...(options.url === undefined ? {} : { url: options.url }), commit: options.commit ?? pinned.commit, tree: pinned.tree, tag: null },
      archives: [...(options.archives ?? [])],
      lockfileSha256: pinned.lockfileSha256,
      node: options.node ?? pinned.node,
    },
  };
}

let counter = 0;

/**
 * A fresh clone of a consumer repository that commits the setup script (the bytes of the template, as `sdlc bootstrap` writes
 * them) and `.sdlc/binding.json`: the JSON of a binding, raw text, or nothing when `binding` is null.
 */
export async function createClone(world: World, binding: Binding | string | null): Promise<string> {
  counter += 1;
  const consumer = await createConsumer(world, `consumer-${counter}`);
  await mkdir(join(consumer, 'scripts'), { recursive: true });
  await writeFile(join(consumer, 'scripts', 'install.mjs'), await readFile(TEMPLATE));
  await chmod(join(consumer, 'scripts', 'install.mjs'), 0o755);
  const paths = ['scripts/install.mjs'];
  if (binding !== null) {
    await mkdir(join(consumer, '.sdlc'), { recursive: true });
    await writeFile(join(consumer, '.sdlc', 'binding.json'), typeof binding === 'string' ? binding : `${JSON.stringify(binding, null, 2)}\n`);
    paths.push('.sdlc/binding.json');
  }
  await git(world, consumer, ['add', '--', ...paths]);
  await git(world, consumer, ['commit', '--quiet', '--no-verify', '-m', 'bootstrap script and binding']);
  const clone = join(world.parent, `clone-${counter}`);
  const cloned = await run('git', ['clone', '--quiet', consumer, clone], world.parent, environment(world));
  if (cloned.code !== 0) throw new Error(`git clone failed: ${cloned.stderr}`);
  return clone;
}

/** Empty the sdlc home and the temporary directory, and forget what the stand-ins recorded. */
export async function resetWorld(world: World): Promise<void> {
  const home = join(world.home, '.sdlc');
  await makeTreeWritable(home);
  await rm(home, { recursive: true, force: true });
  for (const entry of await readdir(world.tmp)) {
    await makeTreeWritable(join(world.tmp, entry));
    await rm(join(world.tmp, entry), { recursive: true, force: true });
  }
  for (const name of ['yarn', 'fetch', 'git']) await rm(standInRecord(world, name), { force: true });
  await rm(join(world.parent, 'git-announce'), { force: true });
}

/** Put the pinned bundle into the home with `bundle install`, as a machine that already has it. */
export async function installPinned(pinned: Pinned): Promise<void> {
  const { world } = pinned;
  const result = await run(process.execPath, [join(pinned.bundle, 'bin', 'cli.js'), 'bundle', 'install', '--bundle', pinned.bundle, '--json'], world.parent, environment(world, { SDLC_HOME: pinned.home }));
  if (result.code !== 0) throw new Error(`bundle install failed: ${result.stderr}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The network stand-ins

export type GitMode = 'record' | 'auth' | 'wait';

export interface StandIns {
  /** What the replaced download serves for a URL: a file (one byte of it flipped with `flip`) or an HTTP status. */
  readonly archives?: Readonly<Record<string, { readonly file?: string; readonly flip?: boolean; readonly status?: number }>>;
  /** Put the fake git first on PATH: it records every call, and fails the clone with an authentication error or waits. */
  readonly git?: GitMode;
  /** Redirect an https URL to a local repository. */
  readonly redirect?: { readonly from: string; readonly to: string };
  /** Make the fake yarn fail its install, so a build fails. */
  readonly yarnFail?: boolean;
  /** Environment variables of the run itself, last. */
  readonly extra?: Readonly<Record<string, string | undefined>>;
}

function standInRecord(world: World, name: string): string {
  return name === 'yarn' ? world.yarn.record : join(world.parent, `${name}-record.jsonl`);
}

const STUB_SOURCE = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  'const config = process.env.BOOTSTRAP_STUB ? JSON.parse(readFileSync(process.env.BOOTSTRAP_STUB, "utf8")) : undefined;',
  'if (config) {',
  '  globalThis.fetch = async (input) => {',
  '    const url = String(input);',
  "    appendFileSync(config.record, url + '\\n');",
  '    const route = config.routes[url];',
  "    if (!route) throw new Error('unexpected request ' + url);",
  "    if (route.status) return new Response('', { status: route.status });",
  '    const bytes = readFileSync(route.file);',
  '    if (route.flip) bytes[bytes.length - 1] ^= 1;',
  '    return new Response(bytes, { status: 200 });',
  '  };',
  '}',
  '',
].join('\n');

const FAKE_GIT_SOURCE = [
  `#!${process.execPath}`,
  "const { appendFileSync, writeFileSync } = require('node:fs');",
  "const { spawnSync } = require('node:child_process');",
  'const args = process.argv.slice(2);',
  'appendFileSync(process.env.FAKE_GIT_RECORD, JSON.stringify(args) + "\\n");',
  "if (args[0] === 'clone' && process.env.FAKE_GIT_MODE === 'auth') {",
  "  console.error(\"fatal: Authentication failed for 'https://example.invalid/owner/sdlc.git/'\");",
  '  process.exit(128);',
  '}',
  "if (args[0] === 'clone' && process.env.FAKE_GIT_MODE === 'wait') {",
  "  writeFileSync(process.env.FAKE_GIT_ANNOUNCE, 'started');",
  '  setInterval(() => undefined, 1 << 30);',
  '} else {',
  "  const result = spawnSync(process.env.FAKE_GIT_REAL, args, { stdio: 'inherit' });",
  '  process.exit(result.status === null ? 1 : result.status);',
  '}',
  '',
].join('\n');

/** Write the preloaded download module and the fake git into the world; call once. */
export async function createStandIns(world: World): Promise<void> {
  await writeFile(join(world.parent, 'bootstrap-stub.mjs'), STUB_SOURCE);
  const directory = join(world.parent, 'fake-git');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'git'), FAKE_GIT_SOURCE);
  await chmod(join(directory, 'git'), 0o755);
}

/** The environment of a run with its stand-ins; the download stand-in is always loaded so that an unexpected request is recorded. */
export async function standInEnvironment(world: World, stand: StandIns = {}): Promise<NodeJS.ProcessEnv> {
  const config = join(world.parent, 'bootstrap-stub.json');
  await writeFile(config, JSON.stringify({ record: standInRecord(world, 'fetch'), routes: stand.archives ?? {} }));
  const extra: Record<string, string | undefined> = {
    NODE_OPTIONS: `--import=${join(world.parent, 'bootstrap-stub.mjs')}`,
    BOOTSTRAP_STUB: config,
  };
  if (stand.git !== undefined) {
    extra.PATH = `${join(world.parent, 'fake-git')}${delimiter}${world.path}`;
    extra.FAKE_GIT_RECORD = standInRecord(world, 'git');
    extra.FAKE_GIT_MODE = stand.git;
    extra.FAKE_GIT_ANNOUNCE = join(world.parent, 'git-announce');
    extra.FAKE_GIT_REAL = join(world.tools, 'git');
  }
  if (stand.redirect !== undefined) {
    extra.GIT_CONFIG_COUNT = '1';
    extra.GIT_CONFIG_KEY_0 = `url.${stand.redirect.to}.insteadOf`;
    extra.GIT_CONFIG_VALUE_0 = stand.redirect.from;
  }
  if (stand.yarnFail === true) extra.FAKE_YARN_FAIL = 'install';
  return environment(world, { ...extra, ...stand.extra });
}

export interface Use {
  /** The URLs the replaced download was asked for, in order. */
  readonly fetches: string[];
  /** The arguments of every `git clone` the fake git saw. */
  readonly clones: string[][];
  /** The fake yarn invocations. */
  readonly yarn: number;
}

async function lines(path: string): Promise<string[]> {
  return existsSync(path) ? (await readFile(path, 'utf8')).split('\n').filter(Boolean) : [];
}

export async function use(world: World): Promise<Use> {
  const git = (await lines(standInRecord(world, 'git'))).map((line) => JSON.parse(line) as string[]);
  return { fetches: await lines(standInRecord(world, 'fetch')), clones: git.filter((args) => args[0] === 'clone'), yarn: (await lines(standInRecord(world, 'yarn'))).length };
}

// ---------------------------------------------------------------------------------------------------------------
// Running the script

export interface ScriptRun extends RunResult {
  /** Standard error split into lines, without the final empty one. */
  readonly errorLines: string[];
}

/** Run the generated script of a clone with `node`, in the clone. */
export async function runScript(world: World, clone: string, args: readonly string[], stand: StandIns = {}, input = ''): Promise<ScriptRun> {
  const result = await run(process.execPath, [join(clone, 'scripts', 'install.mjs'), ...args], clone, await standInEnvironment(world, stand), input);
  return { ...result, errorLines: result.stderr.split('\n').filter((line) => line !== '') };
}

export interface RunningScript {
  readonly pid: number;
  readonly signal: (name: NodeJS.Signals) => void;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
}

/** Start the script and return a handle, to send it a signal while it runs. */
export async function startScript(world: World, clone: string, args: readonly string[], stand: StandIns): Promise<RunningScript> {
  const child = spawn(process.execPath, [join(clone, 'scripts', 'install.mjs'), ...args], { cwd: clone, env: await standInEnvironment(world, stand), stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.resume();
  child.stdin.on('error', () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { pid: child.pid!, signal: (name) => { child.kill(name); }, exited };
}

export async function waitFor(condition: () => boolean, milliseconds = 30_000): Promise<void> {
  const until = Date.now() + milliseconds;
  while (!condition()) {
    if (Date.now() > until) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export function announced(world: World): boolean {
  return existsSync(join(world.parent, 'git-announce'));
}

// ---------------------------------------------------------------------------------------------------------------
// Inspecting what a run left

export interface Everything {
  readonly home: Record<string, string>;
  readonly repository: Awaited<ReturnType<typeof snapshotRepository>>;
  readonly tmp: string[];
}

/** The sdlc home, the clone (files, refs, index, hooks, info/exclude) and the temporary directory: what "changes nothing" compares. */
export async function everything(world: World, clone: string): Promise<Everything> {
  return { home: await snapshotTree(join(world.home, '.sdlc')), repository: await snapshotRepository(world, clone), tmp: await readdir(world.tmp) };
}

export const HOOKS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'] as const;

/** Every listed file of an installed bundle has the bytes its manifest lists as installed. */
export async function bundleVerifies(directory: string): Promise<boolean> {
  const manifest = JSON.parse(await readFile(join(directory, 'bundle.json'), 'utf8')) as Manifest;
  for (const file of manifest.files) if (sha256(await readFile(join(directory, file.path))) !== file.installedSha256) return false;
  return true;
}

export async function installedHash(home: string, id: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(join(home, id, 'bundle.json'), 'utf8')) as Manifest).hash;
  } catch {
    return undefined;
  }
}

/** A copy of a built bundle directory whose bundle.json names another hash, as a gzip tar: the tar and its sha256. */
export async function archiveWithOtherHash(pinned: Pinned): Promise<{ file: string; sha256: string }> {
  const { world } = pinned;
  const copy = join(world.parent, 'other-hash-bundle');
  await rm(copy, { recursive: true, force: true });
  await cp(pinned.bundle, copy, { recursive: true, verbatimSymlinks: true });
  const manifest = JSON.parse(await readFile(join(copy, 'bundle.json'), 'utf8')) as Record<string, unknown>;
  manifest.hash = pinned.hash.replace(/^./u, (first) => (first === '0' ? '1' : '0'));
  await writeFile(join(copy, 'bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const file = join(world.parent, 'other-hash-bundle.tgz');
  return { file, sha256: await tarball(world, copy, file) };
}

/** A local repository with one commit and none of the pinned ones, for a clone that lacks the pinned commit. */
export async function createUnrelatedRepository(world: World): Promise<string> {
  const directory = join(world.parent, 'unrelated-source');
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await git(world, directory, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(directory, 'file.txt'), 'unrelated\n');
  await git(world, directory, ['add', '--', 'file.txt']);
  await git(world, directory, ['commit', '--quiet', '--no-verify', '-m', 'unrelated']);
  return directory;
}

/** A clone of the fixture checkout with one more commit on its default branch, so its tip is not the pinned commit. */
export async function createLaterRepository(pinned: Pinned): Promise<{ directory: string; tip: string }> {
  const { world } = pinned;
  const directory = join(world.parent, 'later-source');
  await rm(directory, { recursive: true, force: true });
  const cloned = await run('git', ['clone', '--quiet', pinned.checkout.source, directory], world.parent, environment(world));
  if (cloned.code !== 0) throw new Error(`git clone failed: ${cloned.stderr}`);
  await git(world, directory, ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'a later commit']);
  return { directory, tip: await git(world, directory, ['rev-parse', 'HEAD']) };
}

/** Rename the fixture checkout away while `action` runs, and back afterwards. */
export async function withCheckoutRenamedAway<T>(pinned: Pinned, action: () => Promise<T>): Promise<T> {
  const away = `${pinned.checkout.source}-renamed-away`;
  await rename(pinned.checkout.source, away);
  try {
    return await action();
  } finally {
    await rename(away, pinned.checkout.source);
  }
}
