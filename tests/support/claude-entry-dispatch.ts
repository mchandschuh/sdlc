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
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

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
export async function fixture(): Promise<string> {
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
}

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
  try {
    const { stdout } = await execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), ...args, '--repository', root], { encoding: 'utf8', env: gitEnvironment });
    return { status: 0, output: stdout.trim() ? JSON.parse(stdout) as Record<string, unknown> : {} };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { status: failed.code ?? 1, output: failed.stdout?.trim() ? JSON.parse(failed.stdout) as Record<string, unknown> : {} };
  }
}
