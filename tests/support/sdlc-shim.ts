import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Helpers of tests/sdlc-shim.test.ts (WI-0282). A fixture bundle is a hand-written installed bundle: a manifest whose
// `hash` this file computes by the formula of WI-0279_REQ_003_AC_001, independently of scripts/sdlc-shim.mjs, a stub
// `bin/cli.js` and one more listed file. The shim runs as a copy of scripts/sdlc-shim.mjs in a temporary directory,
// with HOME and SDLC_HOME temporary directories and every inherited SDLC_* variable removed, so the real ~/.sdlc and
// ~/.claude are never read or written, no sdlc checkout is involved, and nothing uses the network.

export const packageRoot = process.cwd();
export const SHIM_SOURCE = join(packageRoot, 'scripts', 'sdlc-shim.mjs');
export const CURRENT_SCHEMA_PATH = 'sdlc-current/v1/sdlc-current.schema.json';
export const VERSION_SCHEMA_PATH = 'sdlc-cli-version/v1/sdlc-cli-version.schema.json';
/** WI-0367: the schema of the answer of `sdlc version --json`. */
export const VERSION_V2_SCHEMA_PATH = 'sdlc-cli-version/v2/sdlc-cli-version.schema.json';
export const BUNDLE_SCHEMA_PATH = 'sdlc-bundle/v1/sdlc-bundle.schema.json';
export const BINDING_SCHEMA_PATH = 'sdlc-binding/v1/sdlc-binding.schema.json';
export const REGISTRY_SCHEMA_PATH = 'sdlc-registry/v1/sdlc-registry.schema.json';
const NUL = '\u0000';
const temporaryDirectories: string[] = [];

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A new temporary directory with its symbolic links resolved (a stub's `process.cwd()` is then comparable). */
export async function temporaryDirectory(prefix = 'sdlc-shim-'): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

export async function removeTemporaryDirectories(): Promise<void> {
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
}

/**
 * The stub `bin/cli.js` of every fixture bundle. It reads its own id from the bundle.json next to `bin`, and is steered by
 * the environment of the run: STUB_MARKER (a file it appends a line to when it runs), STUB_MODE (`echo` by default, `exit3`,
 * `silent`, `wait-signal`, `self-sigterm`, `wait-peer`), STUB_READ_STDIN, STUB_SIGNAL_FILE, STUB_READY_FILE, STUB_PID_FILE,
 * STUB_SELF_FILE and STUB_PEER_FILE.
 */
const STUB_CLI = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const id = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'bundle.json'), 'utf8')).id;
const environment = process.env;
if (environment.STUB_MARKER) fs.appendFileSync(environment.STUB_MARKER, id + '\\n');
const mode = environment.STUB_MODE || 'echo';
if (mode === 'echo') {
  const stdin = environment.STUB_READ_STDIN ? fs.readFileSync(0, 'utf8') : null;
  process.stdout.write(JSON.stringify({ id, args: process.argv.slice(2), cwd: process.cwd(), stdin }) + '\\n');
} else if (mode === 'exit3') {
  process.stdout.write('out-text');
  process.stderr.write('err-text');
  process.exitCode = 3;
} else if (mode === 'silent') {
  process.exitCode = 0;
} else if (mode === 'wait-signal') {
  for (const name of ['SIGTERM', 'SIGINT']) {
    process.on(name, () => {
      fs.writeFileSync(environment.STUB_SIGNAL_FILE, name);
      process.exit(7);
    });
  }
  fs.writeFileSync(environment.STUB_PID_FILE, String(process.pid));
  fs.writeFileSync(environment.STUB_READY_FILE, 'ready');
  setInterval(() => {}, 1000);
} else if (mode === 'self-sigterm') {
  fs.writeFileSync(environment.STUB_PID_FILE, String(process.pid));
  process.kill(process.pid, 'SIGTERM');
  setInterval(() => {}, 1000);
} else if (mode === 'wait-peer') {
  fs.writeFileSync(environment.STUB_SELF_FILE, id);
  const deadline = Date.now() + 15000;
  const poll = () => {
    if (fs.existsSync(environment.STUB_PEER_FILE)) {
      process.stdout.write(JSON.stringify({ id, sawPeer: fs.readFileSync(environment.STUB_PEER_FILE, 'utf8') }) + '\\n');
    } else if (Date.now() > deadline) {
      process.exitCode = 9;
    } else {
      setTimeout(poll, 20);
    }
  };
  poll();
}
`;

export interface FixtureBundle {
  readonly directory: string;
  readonly id: string;
  readonly version: string;
  readonly hash: string;
  readonly manifest: Record<string, any> & { files: { path: string; mode: string; sha256: string; installedSha256: string }[] };
}

/** The content hash by the formula of WI-0279_REQ_003_AC_001, written here independently of the code under test. */
export function contentHash(files: readonly { path: string; mode: string; sha256: string }[], lockfileSha256: string): string {
  const lines = [...files]
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map((file) => `${file.path}${NUL}${file.mode}${NUL}${file.sha256}\n`);
  return sha256(`${lines.join('')}yarn.lock${NUL}644${NUL}${lockfileSha256}\n`);
}

/** Write the installed bundle `<home>/<id>` and return it. `variant` changes the content, so two variants have different ids. */
export async function installBundle(home: string, options: { variant?: string; version?: string } = {}): Promise<FixtureBundle> {
  const variant = options.variant ?? 'a';
  const version = options.version ?? '1.0.0';
  const files = [
    { path: 'bin/cli.js', content: STUB_CLI.replace("'use strict';", `'use strict';\n// variant ${variant}`), mode: '755' as const },
    { path: 'lib/data.txt', content: `data of variant ${variant}\n`, mode: '644' as const },
    { path: 'package.json', content: `{"name":"sdlc","version":"${version}"}\n`, mode: '644' as const },
  ];
  const lockfileSha256 = sha256(`lockfile ${variant}\n`);
  const entries = files.map((file) => ({ path: file.path, mode: file.mode, sha256: sha256(file.content), installedSha256: sha256(file.content) }));
  const hash = contentHash(entries, lockfileSha256);
  const id = `${version}-${hash.slice(0, 12)}`;
  const directory = join(home, id);
  for (const file of files) {
    await mkdir(dirname(join(directory, file.path)), { recursive: true });
    await writeFile(join(directory, file.path), file.content);
    await chmod(join(directory, file.path), file.mode === '755' ? 0o755 : 0o644);
  }
  const manifest = {
    schema: 'https://schemas.handschuh.dev/sdlc/bundle/v1',
    id,
    version,
    hash,
    lockfileSha256,
    node: '>=22',
    platform: `${process.platform}-${process.arch}`,
    sourceCommit: '0123456789abcdef0123456789abcdef01234567',
    builtAt: '2026-12-02T20:15:30.123Z',
    files: entries,
  };
  await writeFile(join(directory, 'bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { directory, id, version, hash, manifest };
}

/** Rewrite the bundle.json of an installed fixture bundle with `change` applied to its parsed manifest. */
export async function rewriteManifest(bundle: FixtureBundle, change: (manifest: Record<string, any>) => void): Promise<void> {
  const path = join(bundle.directory, 'bundle.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
  change(manifest);
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** A complete sdlc-binding/v1 document for a bundle. */
export function bindingDocument(bundle: Pick<FixtureBundle, 'id' | 'version' | 'hash'>, repositoryId = 'a'.repeat(32)): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/binding/v1',
    repositoryId,
    sdlc: {
      version: bundle.version,
      hash: bundle.hash,
      id: bundle.id,
      source: { name: 'sdlc', commit: '0123456789abcdef0123456789abcdef01234567', tree: 'fedcba9876543210fedcba9876543210fedcba98', tag: null },
      archives: [],
      lockfileSha256: sha256('lockfile'),
      node: '>=22',
    },
  };
}

/** Write `<directory>/.sdlc/binding.json` (a directory that is not a Git repository) and return its path. */
export async function writeBindingFile(directory: string, document: unknown): Promise<string> {
  const path = join(directory, '.sdlc', 'binding.json');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof document === 'string' ? document : `${JSON.stringify(document, null, 2)}\n`);
  return path;
}

/** Bind a directory to a bundle with a binding that conforms to sdlc-binding/v1. */
export async function bindDirectory(directory: string, bundle: FixtureBundle, repositoryId?: string): Promise<string> {
  return writeBindingFile(directory, bindingDocument(bundle, repositoryId));
}

export function currentDocument(id: string): Record<string, unknown> {
  return { schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id };
}

export async function writeCurrent(home: string, document: unknown): Promise<string> {
  const path = join(home, 'current.json');
  await mkdir(home, { recursive: true });
  await writeFile(path, typeof document === 'string' ? document : `${JSON.stringify(document, null, 2)}\n`);
  return path;
}

/** Write `<userHome>/.sdlc/registry.json` from a map of repository id to roots (or the raw text), and return its path. */
export async function writeRegistry(userHome: string, repositories: Record<string, string[]> | string): Promise<string> {
  const path = join(userHome, '.sdlc', 'registry.json');
  await mkdir(dirname(path), { recursive: true });
  if (typeof repositories === 'string') await writeFile(path, repositories);
  else {
    const document = {
      schema: 'https://schemas.handschuh.dev/sdlc/registry/v1',
      repositories: Object.fromEntries(Object.entries(repositories).map(([id, roots]) => [id, { roots }])),
    };
    await writeFile(path, `${JSON.stringify(document, null, 2)}\n`);
  }
  return path;
}

/** Copy the shim to `<directory>/<name>` (the directories are created) and return the path of the copy. */
export async function copyShim(directory: string, name = 'sdlc.mjs'): Promise<string> {
  await mkdir(directory, { recursive: true });
  const target = join(directory, name);
  await copyFile(SHIM_SOURCE, target);
  await chmod(target, 0o755);
  return target;
}

export interface ShimRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ShimOptions {
  readonly args?: readonly string[];
  readonly cwd: string;
  /** The temporary HOME of the run. */
  readonly userHome: string;
  /** SDLC_HOME; undefined leaves the variable unset. */
  readonly sdlcHome?: string;
  /** More variables; a value of undefined removes the variable. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
}

/** The environment of a run: no inherited SDLC_* or Git variable, the temporary HOME, SDLC_HOME when given. */
export function shimEnvironment(options: Pick<ShimOptions, 'userHome' | 'sdlcHome' | 'env'>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('SDLC_') && !key.startsWith('GIT_') && !key.startsWith('STUB_')) environment[key] = value;
  environment.HOME = options.userHome;
  if (options.sdlcHome !== undefined) environment.SDLC_HOME = options.sdlcHome;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  }
  return environment;
}

export interface StartedShim {
  readonly pid: number;
  readonly kill: (signal: NodeJS.Signals) => void;
  readonly finished: Promise<ShimRun>;
}

export function startShim(shim: string, options: ShimOptions): StartedShim {
  const child = spawn(process.execPath, [shim, ...(options.args ?? [])], { cwd: options.cwd, env: shimEnvironment(options), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  child.stdin.on('error', () => undefined);
  child.stdin.end(options.stdin ?? '');
  const finished = new Promise<ShimRun>((resolveRun, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolveRun({ code, signal, stdout, stderr }));
  });
  return { pid: child.pid ?? 0, kill: (signal) => child.kill(signal), finished };
}

export async function runShim(shim: string, options: ShimOptions): Promise<ShimRun> {
  return startShim(shim, options).finished;
}

/** The non-empty lines of a stream. */
export function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

/** What the stub echo mode printed. */
export function stubOutput(run: ShimRun): { id: string; args: string[]; cwd: string; stdin: string | null } {
  return JSON.parse(run.stdout) as { id: string; args: string[]; cwd: string; stdin: string | null };
}

/** Every path below the given roots with its type, mode and a digest of its bytes (or link target), for before/after comparison. */
export async function snapshot(...roots: string[]): Promise<string[]> {
  const result: string[] = [];
  const visit = async (path: string): Promise<void> => {
    let stat;
    try {
      stat = await lstat(path);
    } catch {
      result.push(`${path}: absent`);
      return;
    }
    if (stat.isSymbolicLink()) result.push(`${path}: link ${await readlink(path)}`);
    else if (stat.isDirectory()) {
      result.push(`${path}: directory ${(stat.mode & 0o777).toString(8)}`);
      for (const entry of (await readdir(path)).sort()) await visit(join(path, entry));
    } else result.push(`${path}: file ${(stat.mode & 0o777).toString(8)} ${sha256(await readFile(path))}`);
  };
  for (const root of roots) await visit(root);
  return result;
}

export async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/** Wait until `condition` holds, polling, for at most `timeoutMs`. */
export async function waitFor(condition: () => Promise<boolean>, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

/** Whether a process with this pid is alive. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
