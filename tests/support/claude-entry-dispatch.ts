/**
 * Helpers for tests about the dispatch preview, the orchestrator state script and the dispatch classification
 * (WI-0277).
 *
 * A work item that adds such a test puts it in `tests/claude-entry-dispatch/<work-item id>.test.ts`, a file of its
 * own, and takes the shared helpers from this module, so two work items never append at the end of
 * tests/claude-entry-dispatch.test.ts. These are copies of that file's fixture, Git and classification helpers;
 * that file keeps its own definitions and is not written. A helper only one work item uses stays in that work
 * item's file.
 */
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { runStateCommand } from './orchestrator-state.js';
import { repositoryTemplate } from './repository-template.js';

const execFileAsync = promisify(execFile);

/** The directory of the orchestrator scripts of the checkout under test. */
export const scripts = resolve(import.meta.dirname, '..', '..', '.claude', 'scripts');

/** The work-item directory of a fixture repository. */
export const ITEMS = '.docs/work-items';

const temporaryDirectories: string[] = [];

/** Registers a temporary directory that cleanupTemporaryDirectories() removes. */
export function trackTemporaryDirectory(directory: string): string {
  temporaryDirectories.push(directory);
  return directory;
}

/** Removes every directory registered with trackTemporaryDirectory() or created by fixture(); call it from `afterEach`. */
export async function cleanupTemporaryDirectories(): Promise<void> {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}

// Fixture Git commands ignore the user's global and system configuration (for example commit signing).
// Every fixture commit has the same author date unless a test passes `--date`: the start list orders the
// two integrator stages by the author date of their branch tip (WI-0188), so fixtures whose commits span a
// second boundary would otherwise change which integrator entry starts. Committer dates are left as they are.
export const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '@1767225600 +0000' };

export interface Classified {
  readonly stage: string;
  readonly round?: number;
}

export interface PreviewModule {
  classifyRepository(root: string): {
    readonly locks: { readonly integrator: unknown; readonly mainCheckout: unknown; readonly steward: unknown };
    readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly round?: number }>;
  };
}

/** The trimmed standard output of `git -C <root> <args>`, with a fixed identity and the fixture environment. */
export async function git(root: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=dispatch tests', '-c', 'user.email=dispatch-tests@example.invalid'];
  return (await execFileAsync('git', ['-C', root, ...identity, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout.trim();
}

/** Writes `content` to `path` below `root`, creating the directories. */
export async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

/** The text of a minimal work-item.json. */
export function workItem(id: string, status: string, extra: Record<string, unknown> = {}): string {
  const context = { mergeTarget: { branch: 'master' }, branch: { name: `${id}-branch`, created: false } };
  return `${JSON.stringify({ workItemId: id, status, title: `${id} title`, context, ...extra }, null, 2)}\n`;
}

/** The text of a minimal task record. */
export function task(type: string, status: string, result: unknown = null, note = ''): string {
  return `taskType: ${type}\ntask:\n  status: ${status}\n  result: ${JSON.stringify(result)}\n${note ? `# ${note}\n` : ''}`;
}

/** Stages every change and commits it without hooks. */
export async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

/**
 * The round limits every classification of the fixture uses, whatever .claude/sdlc-orchestrator.json holds:
 * fixture() writes them into each fixture repository's own orchestrator configuration, which
 * classifyRepository and the state script read before the live file. Other keys take their DEFAULT_CONFIG values.
 */
export const ROUND_LIMITS = { reviewRounds: 3, strategyRounds: 3 } as const;

/** Writes the fixture repository's orchestrator configuration with ROUND_LIMITS and `overrides`. */
export async function pinRoundLimits(root: string, overrides: Partial<Record<keyof typeof ROUND_LIMITS, number>> = {}): Promise<void> {
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ ...ROUND_LIMITS, ...overrides }, null, 2)}\n`);
}

/**
 * A repository with one work item per stage:
 * WI-0001 written, WI-0002 planned, WI-0003 planned and depending on WI-0002, WI-0004 complete,
 * WI-0005 implemented on its branch, WI-0006 reviewed with changes requested, WI-0007 complete on its
 * branch, WI-0008 in a legacy status, plus an uncommitted draft for WI-0001. Removed by cleanupTemporaryDirectories().
 */
export const fixture = repositoryTemplate(async () => {
  const root = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await pinRoundLimits(root);
  await write(root, `${ITEMS}/WI-0001/work-item-request.md`, '# Written item\n');
  await write(root, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'planned', { dependsOn: [] }));
  await write(root, `${ITEMS}/WI-0003/work-item.json`, workItem('WI-0003', 'planned', { dependsOn: ['WI-0002'] }));
  await write(root, `${ITEMS}/WI-0004/work-item.json`, workItem('WI-0004', 'complete'));
  await write(root, `${ITEMS}/WI-0008/work-item.json`, workItem('WI-0008', 'implemented'));
  for (const id of ['WI-0005', 'WI-0006', 'WI-0007']) {
    await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`, task('implementation', 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`, task('review', 'planned'));
  }
  await commitAll(root, 'fixture');

  await git(root, ['switch', '--quiet', '-c', 'WI-0005-branch']);
  await write(root, `${ITEMS}/WI-0005/steps/WI-0005-20000000-implementation.yaml`, task('implementation', 'implemented'));
  await commitAll(root, 'WI-0005 implemented');

  await git(root, ['switch', '--quiet', '-c', 'WI-0006-branch', 'master']);
  await write(root, `${ITEMS}/WI-0006/steps/WI-0006-20000000-implementation.yaml`, task('implementation', 'implemented'));
  await commitAll(root, 'WI-0006 implemented');
  await write(root, `${ITEMS}/WI-0006/steps/WI-0006-30000000-review.yaml`, task('review', 'reviewed', { decision: 'changes_requested' }));
  await commitAll(root, 'WI-0006 review round 1');

  await git(root, ['switch', '--quiet', '-c', 'WI-0007-branch', 'master']);
  await write(root, `${ITEMS}/WI-0007/work-item.json`, workItem('WI-0007', 'complete'));
  await commitAll(root, 'WI-0007 complete');
  await git(root, ['switch', '--quiet', 'master']);

  await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned'));
  return root;
}, trackTemporaryDirectory);

/** The dispatch preview module of the checkout under test. */
export async function preview(): Promise<PreviewModule> {
  return import(join(scripts, 'sdlc-dispatch-preview.mjs')) as Promise<PreviewModule>;
}

/** The stage (and round) the dispatch preview classifies each work item of `root` into, by work-item id. */
export async function classify(root: string): Promise<Record<string, Classified>> {
  const { classifyRepository } = await preview();
  return Object.fromEntries(classifyRepository(root).items.map((item) => [item.workItemId, { stage: item.stage, round: item.round }]));
}

export interface StateRun {
  readonly status: number;
  readonly output: Record<string, unknown>;
}

/** Runs the orchestrator state script against the fixture repository `root`; the exit status and its JSON output. */
export async function state(root: string, args: readonly string[]): Promise<StateRun> {
  const { status, stdout } = await runStateCommand([...args, '--repository', root], gitEnvironment);
  return { status, output: stdout.trim() ? JSON.parse(stdout) as Record<string, unknown> : {} };
}

// ---------------------------------------------------------------------------------------------------------------
// WI-0286: disposable sdlc checkouts, an sdlc root outside Git, consumer repositories and child environments for the
// tests of the user setting `sdlcSourceRepository`, `filing-target`, the steward lock and the steward state.

/** The root of the checkout under test (the sdlc root of the scripts, hooks, agent definitions, schemas and build it holds). */
export const sdlcCheckoutRoot = resolve(import.meta.dirname, '..', '..');

/** The result of a child process: exit status and output. */
export interface ProcessRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The environment of a child of a WI-0286 test: the inherited variables without every `GIT_` variable, `SDLC_CONFIG` and
 * `XDG_CONFIG_HOME`, Git isolated from the user's configuration, `HOME` and `SDLC_HOME` as given (`SDLC_HOME` removed
 * without one), and `extra` over them (an `undefined` value removes the variable).
 */
export function childEnvironment(home: string, sdlcHome: string | undefined, extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || key.startsWith('SDLC_') || key === 'XDG_CONFIG_HOME') continue;
    environment[key] = value;
  }
  Object.assign(environment, { HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '@1767225600 +0000' });
  if (sdlcHome !== undefined) environment.SDLC_HOME = sdlcHome;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  }
  return environment;
}

/** Runs `node <args>` in `cwd` with `environment`; its exit status and output (a failure is a result, not an exception). */
export async function runNode(args: readonly string[], cwd: string, environment: NodeJS.ProcessEnv): Promise<ProcessRun> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [...args], { cwd, env: environment, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

/** Runs `<scripts>/sdlc-orchestrator-state.mjs <args> --repository <repository>` in the working directory `cwd`. */
export function runStateScript(scriptsDirectory: string, repository: string, args: readonly string[], environment: NodeJS.ProcessEnv, cwd = repository): Promise<ProcessRun> {
  // A copy of the scripts belongs to another checkout, so it gets a process of its own.
  if (scriptsDirectory === scripts) return runStateCommand([...args, '--repository', repository], environment, cwd);
  return runNode([join(scriptsDirectory, 'sdlc-orchestrator-state.mjs'), ...args, '--repository', repository], cwd, environment);
}

async function copyInto(destination: string, paths: readonly string[]): Promise<void> {
  for (const path of paths) await cp(join(sdlcCheckoutRoot, path), join(destination, path), { recursive: true });
}

export interface DisposableSdlc {
  /** The temporary directory that holds everything: `<base>/sdlc`, `<base>/home` and `<base>/sdlc-home` are made by the test. */
  readonly base: string;
  /** The disposable sdlc checkout: a Git repository on master, `<base>/sdlc`. */
  readonly sdlc: string;
}

/**
 * A disposable sdlc checkout, `<base>/sdlc`: a Git repository on master with a committed copy of this checkout's
 * .claude/scripts (and, with `cli`, bin/ and schemas/), plus `files`, and the untracked package.json, build and defaults
 * the copied scripts need; `<base>/node_modules` links this checkout's node_modules. The scripts of the copy read and write
 * the state of the copy, never this checkout's. Removed by cleanupTemporaryDirectories().
 */
export async function disposableSdlcCheckout(options: { readonly cli?: boolean; readonly files?: Readonly<Record<string, string>> } = {}): Promise<DisposableSdlc> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-sdlc-'))));
  const sdlc = join(base, 'sdlc');
  await mkdir(sdlc);
  await git(sdlc, ['init', '--quiet', '--initial-branch=master']);
  await cp(join(sdlcCheckoutRoot, '.claude', 'scripts'), join(sdlc, '.claude', 'scripts'), { recursive: true });
  await symlink(join(sdlcCheckoutRoot, 'node_modules'), join(base, 'node_modules'), 'dir');
  if (options.cli === true) {
    await copyInto(sdlc, ['bin', 'schemas']);
    await write(sdlc, '.gitignore', 'dist/\n');
  }
  for (const [path, content] of Object.entries(options.files ?? {})) await write(sdlc, path, content);
  await commitAll(sdlc, 'disposable sdlc checkout');
  await copyInto(sdlc, ['package.json', 'dist', 'config']);
  return { base, sdlc };
}

/**
 * An sdlc root outside every Git repository, `<base>/sdlc-root`, holding what the agent definitions, the guard, the state
 * script and the CLI need at runtime, as an installed bundle holds it: .claude/{agents,hooks,scripts}, bin, dist, config,
 * schemas and package.json, with a `node_modules` link to this checkout's. `<base>/home` is a HOME whose `.claude/agents`
 * links to the root's definitions, as the installer links it. Removed by cleanupTemporaryDirectories().
 */
export async function detachedSdlcRoot(): Promise<{ readonly base: string; readonly root: string; readonly home: string }> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-detached-'))));
  const root = join(base, 'sdlc-root');
  await mkdir(root);
  await copyInto(root, ['.claude/agents', '.claude/hooks', '.claude/scripts', 'bin', 'dist', 'config', 'schemas', 'package.json']);
  await symlink(join(sdlcCheckoutRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
  const home = join(base, 'home');
  await mkdir(join(home, '.claude'), { recursive: true });
  await symlink(join(root, '.claude', 'agents'), join(home, '.claude', 'agents'), 'dir');
  return { base, root, home };
}

/**
 * A consumer repository on master (WI-0001 to WI-0003 complete, WI-0004 planned) in a directory of its own, with, when
 * asked, a linked worktree on branch `WI-0004-work`.
 */
export async function consumerRepositoryWithWorktree(options: { readonly worktree?: boolean } = {}): Promise<{ readonly root: string; readonly worktree: string | undefined }> {
  const parent = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-consumer-'))));
  const root = join(parent, 'consumer');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const id of ['WI-0001', 'WI-0002', 'WI-0003']) await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'complete'));
  await write(root, `${ITEMS}/WI-0004/work-item.json`, workItem('WI-0004', 'planned'));
  await commitAll(root, 'consumer work items');
  let worktree: string | undefined;
  if (options.worktree === true) {
    worktree = join(parent, 'consumer-worktree');
    await git(root, ['worktree', 'add', '--quiet', '-b', 'WI-0004-work', worktree, 'master']);
  }
  return { root, worktree };
}

/** Every file below `directory` as sorted relative paths (symbolic links by name), for before and after comparisons; [] for a missing directory. */
export async function listing(directory: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      found.push(path.slice(directory.length + 1) + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory()) await visit(path);
    }
  };
  await visit(directory);
  return found.sort();
}

/** The status (untracked and ignored files included) and the index of a repository, to prove that a command left it as it was. */
export async function repositorySnapshot(root: string): Promise<{ readonly status: string; readonly index: string }> {
  return { status: await git(root, ['status', '--porcelain', '--ignored', '--untracked-files=all']), index: await git(root, ['ls-files', '--stage']) };
}

/** Writes `<home>/config.json` (an sdlc home) with `content`. */
export async function writeUserConfiguration(sdlcHome: string, content: unknown): Promise<void> {
  await write(sdlcHome, 'config.json', `${JSON.stringify(content, null, 2)}\n`);
}
