/**
 * Helpers of the WI-0281 tests of the binding file, the repository identity and the registry that more than one
 * test file uses (tests/repository-registry.test.ts and tests/claude-entry-dispatch/WI-0281.test.ts).
 * Every fixture is a temporary repository or a temporary HOME; the user's HOME, SDLC_CONFIG and the repository's
 * own .docs data are never read, no remote is ever contacted, and nothing is cloned or fetched.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { vi } from 'vitest';
import { main } from '../../src/cli/main.js';
import { storedWorkItemFixtures } from './work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const installer = join(packageRoot, 'scripts', 'install.mjs');
export const WORK_ITEM_V4 = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
export const CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';
export const REGISTRY_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/registry/v1';

const temporaryDirectories: string[] = [];

/** A fresh temporary directory (its real path), removed by {@link removeTemporaryDirectories}. */
export async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

export async function removeTemporaryDirectories(): Promise<void> {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}

/** Git ignoring the user's global and system configuration (for example commit signing). */
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout;
}

export async function writeFileIn(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

export async function commitFiles(root: string, files: Readonly<Record<string, string>>, message: string): Promise<void> {
  for (const [path, content] of Object.entries(files)) await writeFileIn(root, path, content);
  await git(root, ['add', '--all', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', message]);
}

export interface RepositoryOptions {
  /** Configured as `origin` with `git remote add`; never fetched. */
  readonly origin?: string;
  readonly branch?: string;
  /** The id of the request-only work item the repository holds when it has no `workItems`; WI-0001 by default. */
  readonly requestId?: string;
  /** Work items of the repository, id to status, each a minimal work-item/v4 record committed on its primary branch. */
  readonly workItems?: Readonly<Record<string, { readonly status: string; readonly dependsOn?: readonly string[] }>>;
}

/** The text of a qualified work-item/v4 record, built from the stored WI-0055 fixture as the dependency tests build theirs. */
export async function workItemRecord(root: string, workItemId: string, status: string, dependsOn: readonly string[] = []): Promise<string> {
  const record = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete record.baseline;
  record.schema = WORK_ITEM_V4;
  record.workItemId = workItemId;
  record.status = status;
  record.title = `Fixture ${workItemId}`;
  record.repository = { root, authority: 'local' };
  record.context.branch = { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' };
  record.stepsPath = `.docs/work-items/${workItemId}/steps/`;
  record.dependsOn = [...dependsOn];
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** FIX-REPOSITORIES: a repository `<parent>/<directory>` with one commit on `branch` (master by default). */
export async function createRepository(parent: string, directory: string, options: RepositoryOptions = {}): Promise<string> {
  const root = join(parent, directory);
  await mkdir(root, { recursive: true });
  await git(root, ['init', '--quiet', `--initial-branch=${options.branch ?? 'master'}`]);
  await git(root, ['config', 'user.name', 'repository registry fixture']);
  await git(root, ['config', 'user.email', 'repository-registry@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  if (options.origin !== undefined) await git(root, ['remote', 'add', 'origin', options.origin]);
  await writeFileIn(root, 'README.md', `${directory}\n`);
  for (const [id, item] of Object.entries(options.workItems ?? {})) {
    await writeFileIn(root, `.docs/work-items/${id}/work-item.json`, await workItemRecord(root, id, item.status, item.dependsOn));
  }
  if (options.workItems === undefined) {
    await writeFileIn(root, `.docs/work-items/${options.requestId ?? 'WI-0001'}/work-item-request.md`, `---\ntitle: ${directory} request\npriority: medium\n---\n\nA request of ${directory}.\n`);
  }
  await git(root, ['add', '--all', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/** The environment of a child process or an in-process run: HOME set, SDLC_CONFIG removed. */
export function homeEnvironment(home: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: home };
  delete environment.SDLC_CONFIG;
  return environment;
}

export interface ProcessRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run this checkout's scripts/install.mjs `--no-agents` as a child process in `cwd` with `home` as HOME. */
export async function runInstaller(cwd: string, home: string, args: readonly string[] = ['--link-source', '--no-agents']): Promise<ProcessRun> {
  try {
    const result = await execFileAsync(process.execPath, [installer, ...args], { cwd, env: { ...homeEnvironment(home), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

/** The `registry` entry of the installer's JSON report. */
export interface RegistryReport {
  readonly path: string;
  readonly id: string;
  readonly root: string;
  readonly status: string;
}

export function installerReport(run: ProcessRun): { readonly registry: RegistryReport } {
  return JSON.parse(run.stdout) as { registry: RegistryReport };
}

export function registryFile(home: string): string {
  return join(home, '.sdlc', 'registry.json');
}

export async function readRegistryText(home: string): Promise<string> {
  return readFile(registryFile(home), 'utf8');
}

/** The registry's entries, id to roots. */
export async function readRegistryRoots(home: string): Promise<Record<string, string[]>> {
  const document = JSON.parse(await readRegistryText(home)) as { repositories: Record<string, { roots: string[] }> };
  return Object.fromEntries(Object.entries(document.repositories).map(([id, entry]) => [id, entry.roots]));
}

/** Write `~/.sdlc/registry.json` with the given entries (id to roots). */
export async function writeRegistry(home: string, repositories: Readonly<Record<string, readonly string[]>>): Promise<void> {
  await writeFileIn(home, '.sdlc/registry.json', `${JSON.stringify({ schema: REGISTRY_SCHEMA_ID, repositories: Object.fromEntries(Object.entries(repositories).map(([id, roots]) => [id, { roots }])) }, null, 2)}\n`);
}

/** Write `~/.sdlc/config.json` whose `repositories` map is `repositories`. */
export async function writeLegacyConfig(home: string, repositories: Readonly<Record<string, string>>, extra: Readonly<Record<string, unknown>> = {}): Promise<void> {
  await writeFileIn(home, '.sdlc/config.json', `${JSON.stringify({ schema: CONFIG_SCHEMA, ...extra, repositories }, null, 2)}\n`);
}

/** The names of the entries below `<home>/.sdlc`, sorted; empty when the directory does not exist. */
export async function sdlcEntries(home: string): Promise<string[]> {
  return (await readdir(join(home, '.sdlc')).catch(() => [])).sort();
}

/** Run `main(args)` in-process in `cwd` with `home` as HOME and SDLC_CONFIG unset, capturing console output. */
export async function runMain(args: readonly string[], cwd: string, home: string): Promise<ProcessRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.SDLC_CONFIG;
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
  }
}

/** The branch tips of a repository, for before and after comparisons. */
export async function branchTips(root: string): Promise<string> {
  return git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']);
}

/** The global work-item reference form of reference/v1 for a work item of the repository ID `repositoryId`. */
export function globalReference(repositoryId: string, workItemId: string): string {
  return `sdlc://repo/${encodeURIComponent(repositoryId)}/${workItemId}#work-item.json%23work-item/${workItemId}`;
}
