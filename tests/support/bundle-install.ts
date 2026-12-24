import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from '../../src/cli/main.js';

// Helpers of tests/bundle-install.test.ts (WI-0280). A fixture bundle is a small temporary directory that the test
// writes, with a manifest whose `hash` this file computes by the formula of WI-0279_REQ_003_AC_001, independently of
// src/core/bundle-install.ts. Every command runs with its own temporary HOME and SDLC_HOME and without SDLC_CONFIG, so
// the real ~/.sdlc and ~/.claude are never read or written, and nothing here uses the network.

export const packageRoot = process.cwd();
const NUL = '\u0000';
const temporaryDirectories: string[] = [];

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Make a tree writable (never through a symbolic link) so that it can be altered or removed. */
export async function makeTreeWritable(path: string): Promise<void> {
  // Synchronous: a bundle has some thousand files, and one asynchronous call after the other is several times slower.
  const visit = (current: string): void => {
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(current, 0o700);
      for (const entry of readdirSync(current)) visit(join(current, entry));
    } else if ((stat.mode & 0o200) === 0) chmodSync(current, stat.mode | 0o200);
  };
  visit(path);
}

export async function temporaryDirectory(prefix = 'sdlc-bi-'): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

export async function removeTemporaryDirectories(): Promise<void> {
  for (const directory of temporaryDirectories.splice(0)) {
    await makeTreeWritable(directory);
    rmSync(directory, { recursive: true, force: true });
  }
}

interface FixtureFile {
  readonly path: string;
  /** The bytes the manifest's `sha256` covers. */
  readonly content: string;
  /** The bytes the bundle holds when they differ from `content` (the build replaced text in the file). */
  readonly shipped?: string;
  readonly mode: '644' | '755';
}

export interface FixtureBundle {
  readonly directory: string;
  readonly id: string;
  readonly version: string;
  readonly manifest: Record<string, unknown> & { files: { path: string; mode: string; sha256: string; installedSha256: string }[] };
  /** The file outside the bundle that node_modules/outside-link points to. */
  readonly outsideFile: string;
  /** The sum of the sizes of the regular files of the bundle, bundle.json included, symbolic links not counted. */
  readonly regularBytes: number;
  /** The listed files that have an execute bit. */
  readonly executables: readonly string[];
}

/** The content hash by the formula of WI-0279_REQ_003_AC_001, written here independently of the code under test. */
export function contentHash(files: readonly { path: string; mode: string; sha256: string }[], lockfileSha256: string): string {
  const lines = [...files]
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map((file) => `${file.path}${NUL}${file.mode}${NUL}${file.sha256}\n`);
  return sha256(`${lines.join('')}yarn.lock${NUL}644${NUL}${lockfileSha256}\n`);
}

/** Rewrite bundle.json of a bundle directory (writable) with `change` applied to its parsed manifest. */
export async function rewriteManifest(directory: string, change: (manifest: Record<string, any>) => void): Promise<void> {
  const path = join(directory, 'bundle.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
  change(manifest);
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Write a fixture bundle into `directory` (created): an executable file, an agent file whose shipped bytes differ from the
 * hashed ones, nested directories, and a node_modules directory with a file, a relative link, and a link to a file outside
 * the bundle. `variant` changes the content, so two variants have different ids. With `home` the shipped bytes of the agent
 * file name the final path `<home>/<id>`, as in a bundle built for that home, which `bundle pack` requires (WI-0355).
 */
export async function writeFixtureBundle(directory: string, options: { version?: string; variant?: string; outside?: string; home?: string } = {}): Promise<FixtureBundle> {
  const version = options.version ?? '0.1.0';
  const variant = options.variant ?? 'a';
  const files: FixtureFile[] = [
    { path: 'bin/cli.js', content: `#!/usr/bin/env node\nconsole.log('${version}');\n`, mode: '755' },
    { path: '.claude/agents/planner.md', content: `planner ${variant} {{SDLC_HOME}}\n`, shipped: `planner ${variant} /final/path\n`, mode: '644' },
    { path: 'schemas/nested/deeper/schema.json', content: `{"variant":"${variant}"}\n`, mode: '644' },
    { path: 'package.json', content: `{"name":"sdlc","version":"${version}"}\n`, mode: '644' },
    { path: 'SKILL.md', content: `skill ${variant}\n`, mode: '644' },
  ];
  await mkdir(directory, { recursive: true });
  // The id covers the bytes before the replacement only, so it is known before the shipped bytes, which may name it.
  const lockfileSha256 = sha256(`lockfile ${variant}\n`);
  const hash = contentHash(files.map((file) => ({ path: file.path, mode: file.mode, sha256: sha256(file.content) })), lockfileSha256);
  const id = `${version}-${hash.slice(0, 12)}`;
  const entries: FixtureBundle['manifest']['files'] = [];
  let regularBytes = 0;
  for (const file of files) {
    const shipped = options.home !== undefined && file.shipped !== undefined ? file.content.replace('{{SDLC_HOME}}', join(options.home, id)) : file.shipped ?? file.content;
    await mkdir(dirname(join(directory, file.path)), { recursive: true });
    await writeFile(join(directory, file.path), shipped);
    await chmod(join(directory, file.path), file.mode === '755' ? 0o755 : 0o644);
    regularBytes += Buffer.byteLength(shipped);
    entries.push({ path: file.path, mode: file.mode, sha256: sha256(file.content), installedSha256: sha256(shipped) });
  }
  await mkdir(join(directory, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(directory, 'node_modules', '.bin'), { recursive: true });
  const moduleFile = `module.exports = '${variant}';\n`;
  await writeFile(join(directory, 'node_modules', 'pkg', 'index.js'), moduleFile);
  regularBytes += Buffer.byteLength(moduleFile);
  await symlink('../pkg/index.js', join(directory, 'node_modules', '.bin', 'pkg'));
  const outsideFile = options.outside ?? join(dirname(directory), `outside-${variant}.txt`);
  await writeFile(outsideFile, 'outside the bundle '.repeat(500));
  await symlink(outsideFile, join(directory, 'node_modules', 'outside-link'));

  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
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
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(directory, 'bundle.json'), text);
  regularBytes += Buffer.byteLength(text);
  return { directory, id, version, manifest, outsideFile, regularBytes, executables: files.filter((file) => file.mode === '755').map((file) => file.path) };
}

export interface TreeEntry {
  readonly type: 'directory' | 'file' | 'symlink';
  readonly mode: number;
  readonly mtimeMs: number;
  /** The digest of a file, or the target of a link. */
  readonly content?: string;
}

/** Every path below `root` (and the root itself, as `.`) with its type, mode, modification time and content digest or link target. */
export async function snapshotTree(root: string): Promise<Record<string, TreeEntry>> {
  const result: Record<string, TreeEntry> = {};
  const visit = (path: string, key: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) result[key] = { type: 'symlink', mode: stat.mode, mtimeMs: stat.mtimeMs, content: readlinkSync(path) };
    else if (stat.isDirectory()) {
      result[key] = { type: 'directory', mode: stat.mode, mtimeMs: stat.mtimeMs };
      for (const entry of (readdirSync(path)).sort()) visit(join(path, entry), key === '.' ? entry : `${key}/${entry}`);
    } else result[key] = { type: 'file', mode: stat.mode, mtimeMs: stat.mtimeMs, content: sha256(readFileSync(path)) };
  };
  visit(root, '.');
  return result;
}

/** The differences between a source tree and an installed tree: paths, types, bytes, link targets and execute bits. Empty when equal. */
export async function treeDifferences(source: string, installed: string): Promise<string[]> {
  const left = await snapshotTree(source);
  const right = await snapshotTree(installed);
  const differences: string[] = [];
  for (const path of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const a = left[path];
    const b = right[path];
    if (a === undefined || b === undefined) differences.push(`${path}: only in the ${a === undefined ? 'installed' : 'source'} tree`);
    else if (a.type !== b.type) differences.push(`${path}: type ${a.type} against ${b.type}`);
    else if (a.content !== b.content) differences.push(`${path}: content differs`);
    else if (a.type === 'file' && (a.mode & 0o111) !== (b.mode & 0o111)) differences.push(`${path}: execute bits differ`);
  }
  return differences;
}

export interface CliRun {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

export interface Environment {
  /** The temporary HOME. */
  readonly home: string;
  /** SDLC_HOME; undefined leaves the variable unset. */
  readonly sdlcHome?: string;
}

/** The environment of a command: the temporary HOME, SDLC_HOME when given, no SDLC_CONFIG and no Git repository variables. */
export function commandEnvironment(environment: Environment): Record<string, string | undefined> {
  const variables: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(variables)) if (name.startsWith('GIT_') || name === 'SDLC_CONFIG' || name === 'SDLC_HOME') delete variables[name];
  return { ...variables, HOME: environment.home, XDG_CONFIG_HOME: join(environment.home, '.config'), GIT_CONFIG_NOSYSTEM: '1', SDLC_HOME: environment.sdlcHome };
}

/** Run the CLI in this process with the environment of `environment` and a temporary working directory; captures every console call. */
export async function runCli(args: readonly string[], environment: Environment): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const wanted = commandEnvironment(environment);
  const saved = new Map<string, string | undefined>();
  for (const name of new Set([...Object.keys(process.env), ...Object.keys(wanted)])) saved.set(name, process.env[name]);
  const originalLog = console.log;
  const originalError = console.error;
  const originalCwd = process.cwd();
  try {
    for (const name of saved.keys()) {
      const value = wanted[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.chdir(environment.home);
    console.log = (...values: unknown[]) => { stdout.push(values.map(String).join(' ')); };
    console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(' ')); };
    const code = await main([...args]);
    return { code, stdout, stderr };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalCwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

export interface ChildRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run a script of TypeScript source in a separate process through tsx, with the environment of `environment`. */
export function runChild(script: string, args: readonly string[], environment: Environment): Promise<ChildRun> {
  const loader = pathToFileURL(join(packageRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(commandEnvironment(environment))) if (value !== undefined) env[name] = value;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', loader, '--input-type=module', '--eval', script, ...args], { cwd: environment.home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

const MAIN_URL = pathToFileURL(join(packageRoot, 'src', 'cli', 'main.ts')).href;
const INSTALL_URL = pathToFileURL(join(packageRoot, 'src', 'core', 'bundle-install.ts')).href;

/** Run the CLI in a separate process: `bundle install --bundle <source> --json`. */
export function runCliChild(args: readonly string[], environment: Environment): Promise<ChildRun> {
  return runChild(`const { main } = await import(${JSON.stringify(MAIN_URL)}); process.exitCode = await main(process.argv.slice(1));`, args, environment);
}

/** Run the install function in a separate process that kills itself with SIGKILL once the staging step has completed. */
export function runKilledInstall(source: string, environment: Environment): Promise<ChildRun> {
  const script = `const { installBundle } = await import(${JSON.stringify(INSTALL_URL)});
await installBundle(process.argv[1], { afterStaging: () => { process.kill(process.pid, 'SIGKILL'); } });
console.log('the install ran to completion');`;
  return runChild(script, [source], environment);
}

/** The sorted names in a directory; empty when it does not exist. */
export async function entriesOf(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch {
    return [];
  }
}
