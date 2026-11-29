import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import { validateWorkItem } from './work-item-validation.js';

const execFileAsync = promisify(execFile);

export const WORK_ITEM_START_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-start/v2';

export interface WorkItemStartReport {
  readonly schema: typeof WORK_ITEM_START_SCHEMA;
  readonly workItemId: string;
  /** True when this run made the primary commit, the branch, and the worktree; false for a no-op restart. */
  readonly started: boolean;
  readonly status: 'active';
  readonly branch: string;
  /** The start commit on the merge-target branch; null when this run committed nothing. */
  readonly primaryCommit: string | null;
  readonly worktreePath: string;
  readonly message: string;
}

/**
 * Test seams: callbacks run at fixed points of a start. A callback that throws makes the
 * start fail at that point, as a failing Git operation would. The CLI does not expose them.
 */
export interface WorkItemStartSeams {
  /** After the started record is validated, immediately before the primary commit. */
  readonly beforePrimaryCommit?: () => Promise<void> | void;
  /** After the primary commit, before the context branch is created. */
  readonly afterPrimaryCommit?: () => Promise<void> | void;
  /** After the context branch is created, before the worktree is added. */
  readonly afterBranchCreated?: () => Promise<void> | void;
  /** After `git worktree add` has created and registered the worktree. */
  readonly afterWorktreeAdded?: () => Promise<void> | void;
}

interface WorkItemRecord {
  status?: unknown;
  context?: {
    mergeTarget?: { branch?: unknown };
    branch?: { name?: unknown; created?: unknown };
  };
  [key: string]: unknown;
}

interface Rollback {
  readonly repositoryRoot: string;
  readonly workItemId: string;
  readonly mergeTarget: string;
  readonly targetRef: string;
  /** The merge-target tip start read, which the start commit has as its parent. */
  readonly tip: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly recordRelativePath: string;
  readonly recordPath: string;
  readonly originalBytes: Buffer;
}

interface Worktree {
  readonly path: string;
  readonly branch: string | null;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout.trim();
}

async function gitOptional(root: string, args: readonly string[]): Promise<string | null> {
  try {
    return await git(root, args);
  } catch {
    return null;
  }
}

async function gitBlob(root: string, revision: string, path: string): Promise<Buffer | null> {
  try {
    return (await execFileAsync('git', ['-C', root, 'show', `${revision}:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch {
    return null;
  }
}

function parseRecord(bytes: Buffer | null): WorkItemRecord | null {
  if (bytes === null) return null;
  try {
    const value = JSON.parse(bytes.toString('utf8')) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as WorkItemRecord : null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function listWorktrees(root: string): Promise<Worktree[]> {
  const worktrees: Worktree[] = [];
  let path: string | null = null;
  let branch: string | null = null;
  for (const line of [...(await git(root, ['worktree', 'list', '--porcelain'])).split(/\r?\n/u), '']) {
    if (line.startsWith('worktree ')) {
      path = line.slice('worktree '.length);
      branch = null;
    } else if (line.startsWith('branch ')) {
      branch = line.slice('branch '.length);
    } else if (line === '' && path !== null) {
      worktrees.push({ path, branch });
      path = null;
      branch = null;
    }
  }
  return worktrees;
}

/**
 * Start a planned work item without switching the invoking checkout: commit `status: active`
 * and `context.branch.created: true` to the merge-target branch as a compare-and-swap against
 * the tip read here, create the context branch at that commit, and add a linked worktree for
 * it at `<parent of the main checkout>/<main checkout name>-<branch>`. A failure leaves refs,
 * worktrees, and the checkout as they were; when the merge target moved again before the
 * rollback, the start commit stays and the error names it.
 */
export async function startWorkItem(repositoryRoot: string, workItemId: string, seams: WorkItemStartSeams = {}): Promise<WorkItemStartReport> {
  const recordRelativePath = `.docs/work-items/${workItemId}/work-item.json`;
  const recordPath = resolve(repositoryRoot, recordRelativePath);
  const local = parseRecord(await gitBlob(repositoryRoot, 'HEAD', recordRelativePath))
    ?? parseRecord(existsSync(recordPath) ? await readFile(recordPath) : null);
  if (local === null) {
    throw new DiscoveryError(`Cannot start ${workItemId}: ${recordRelativePath} does not exist, so the work item is request-only (written); only a planned work item can be started.`);
  }
  const mergeTarget = local.context?.mergeTarget?.branch;
  if (typeof mergeTarget !== 'string' || mergeTarget.length === 0) {
    throw new DiscoveryError(`Cannot start ${workItemId}: work-item.json is missing context.mergeTarget.branch.`);
  }
  const targetRef = `refs/heads/${mergeTarget}`;
  const tip = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
  if (!tip) throw new DiscoveryError(`Cannot start ${workItemId}: merge target ${mergeTarget} does not exist locally.`);
  const originalBytes = await gitBlob(repositoryRoot, tip, recordRelativePath);
  const record = parseRecord(originalBytes);
  if (originalBytes === null || record === null) {
    throw new DiscoveryError(`Cannot start ${workItemId}: ${recordRelativePath} does not exist on ${mergeTarget}, so the work item is request-only (written); only a planned work item can be started.`);
  }
  if (record.context?.mergeTarget?.branch !== mergeTarget) {
    throw new DiscoveryError(`Cannot start ${workItemId}: the record on ${mergeTarget} names merge target ${String(record.context?.mergeTarget?.branch)}.`);
  }
  const branch = record.context?.branch?.name;
  if (typeof branch !== 'string' || branch.length === 0) {
    throw new DiscoveryError(`Cannot start ${workItemId}: work-item.json on ${mergeTarget} is missing context.branch.name.`);
  }
  const branchExists = await gitOptional(repositoryRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== null;
  const worktrees = await listWorktrees(repositoryRoot);

  if (record.status === 'active') return restartReport(workItemId, mergeTarget, branch, record, branchExists, worktrees);
  if (record.status !== 'planned') {
    throw new DiscoveryError(`Cannot start ${workItemId}: its status on ${mergeTarget} is ${String(record.status)}; only a planned work item can be started.`);
  }

  const currentBranch = await gitOptional(repositoryRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (currentBranch !== mergeTarget) {
    throw new DiscoveryError(`Cannot start ${workItemId} from ${currentBranch || 'detached HEAD'}; run start from a checkout on merge target ${mergeTarget}.`);
  }
  if (await git(repositoryRoot, ['status', '--porcelain', '--untracked-files=all', '--', recordRelativePath]) !== '') {
    throw new DiscoveryError(`Cannot start ${workItemId}: ${recordRelativePath} has uncommitted changes (modified in the index or working tree); commit or discard them first.`);
  }
  if (branchExists) throw new DiscoveryError(`Cannot start ${workItemId}: context branch ${branch} already exists.`);
  const mainCheckout = worktrees[0]?.path ?? repositoryRoot;
  const worktreePath = join(dirname(mainCheckout), `${basename(mainCheckout)}-${branch}`);
  if (existsSync(worktreePath) || worktrees.some((worktree) => worktree.path === worktreePath)) {
    throw new DiscoveryError(`Cannot start ${workItemId}: worktree path ${worktreePath} already exists.`);
  }

  const updated = structuredClone(record);
  updated.status = 'active';
  updated.context = { ...updated.context, branch: { ...updated.context?.branch, created: true } };
  const message = `${workItemId}: chore(work-item): start processing branch`;

  // Validation reads the record from this checkout, and commitToBranch stages it from here,
  // so the started record is written in place and restored on any failure before the commit.
  await writeFile(recordPath, `${JSON.stringify(updated, null, 2)}\n`);
  const rollback: Rollback = { repositoryRoot, workItemId, mergeTarget, targetRef, tip, branch, worktreePath, recordRelativePath, recordPath, originalBytes };
  let primaryCommit: string;
  try {
    const validation = await validateWorkItem(repositoryRoot, workItemId);
    if (!validation.valid) {
      const findings = [...new Set([...validation.findings, ...validation.objects.filter((object) => !object.valid).flatMap((object) => object.findings)])];
      throw new DiscoveryError(`Cannot start ${workItemId}: the started record fails work-item validation.\n${findings.join('\n')}`);
    }
    await seams.beforePrimaryCommit?.();
    try {
      primaryCommit = await Git.fromRepository(repositoryRoot).commitToBranch({ branch: mergeTarget, files: [recordRelativePath], message, expectedParent: tip });
    } catch (error) {
      // The ref update succeeded and only the staging in this checkout failed: the start
      // commit is on the merge target, so this is a post-commit failure, handled below.
      if (error instanceof CommittedButNotStagedError) throw error;
      const current = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', targetRef]);
      if (current !== tip) {
        throw new DiscoveryError(`Cannot start ${workItemId}: merge target ${mergeTarget} moved from ${tip} to ${current ?? 'nothing'} while starting; nothing was committed. Run start again.`);
      }
      throw new DiscoveryError(`Cannot start ${workItemId}: the commit to ${mergeTarget} failed: ${errorMessage(error)}`);
    }
  } catch (error) {
    if (error instanceof CommittedButNotStagedError) {
      throw await rollBackStart(rollback, error.commit, errorMessage(error), { branchCreated: false, worktreeAttempted: false });
    }
    await writeFile(recordPath, originalBytes);
    throw error;
  }

  let branchCreated = false;
  let worktreeAttempted = false;
  try {
    await seams.afterPrimaryCommit?.();
    await git(repositoryRoot, ['branch', '--no-track', branch, primaryCommit]);
    branchCreated = true;
    await seams.afterBranchCreated?.();
    worktreeAttempted = true;
    await git(repositoryRoot, ['worktree', 'add', '--quiet', worktreePath, branch]);
    await seams.afterWorktreeAdded?.();
  } catch (error) {
    throw await rollBackStart(rollback, primaryCommit, errorMessage(error), { branchCreated, worktreeAttempted });
  }

  return {
    schema: WORK_ITEM_START_SCHEMA,
    workItemId,
    started: true,
    status: 'active',
    branch,
    primaryCommit,
    worktreePath,
    message: `Started ${workItemId}: committed status active on ${mergeTarget} (${primaryCommit}), created branch ${branch}, and added its worktree. Work only in the worktree ${worktreePath}; do not work in this checkout.`,
  };
}

function restartReport(workItemId: string, mergeTarget: string, branch: string, record: WorkItemRecord, branchExists: boolean, worktrees: readonly Worktree[]): WorkItemStartReport {
  if (record.context?.branch?.created !== true) {
    throw new DiscoveryError(`Cannot start ${workItemId}: it is active on ${mergeTarget} but context.branch.created is not true; nothing was changed.`);
  }
  if (!branchExists) {
    throw new DiscoveryError(`Cannot start ${workItemId}: it is active on ${mergeTarget}, but its context branch ${branch} is missing; nothing was changed.`);
  }
  const worktree = worktrees.find((candidate) => candidate.branch === `refs/heads/${branch}`);
  if (worktree === undefined) {
    throw new DiscoveryError(`Cannot start ${workItemId}: it is active on ${mergeTarget} and branch ${branch} exists, but its worktree is missing (no worktree has ${branch} checked out); nothing was changed.`);
  }
  return {
    schema: WORK_ITEM_START_SCHEMA,
    workItemId,
    started: false,
    status: 'active',
    branch,
    primaryCommit: null,
    worktreePath: worktree.path,
    message: `${workItemId} is already started on branch ${branch}; nothing was changed. Work only in its worktree ${worktree.path}.`,
  };
}

/**
 * Undo a start whose commit is already on the merge target: remove the worktree and the
 * branch start created, move the merge target back to the tip start read with a
 * compare-and-swap, and restore this checkout's record bytes and index entry. Every step is
 * checked; the returned error says the start was rolled back only when nothing is left, and
 * otherwise names each leftover, including the start commit to revert when the merge target
 * moved again.
 */
async function rollBackStart(context: Rollback, primaryCommit: string, cause: string, created: { readonly branchCreated: boolean; readonly worktreeAttempted: boolean }): Promise<DiscoveryError> {
  const { repositoryRoot, workItemId, mergeTarget, targetRef, tip, branch, worktreePath, recordRelativePath, recordPath, originalBytes } = context;
  const left: string[] = [];
  if (created.worktreeAttempted && !(await removeWorktree(repositoryRoot, worktreePath))) {
    left.push(`the worktree ${worktreePath}`);
  }
  if (created.branchCreated && await gitOptional(repositoryRoot, ['branch', '-D', branch]) === null) {
    left.push(`the branch ${branch}`);
  }
  const restored = await gitOptional(repositoryRoot, ['update-ref', '-m', `${workItemId}: roll back start`, targetRef, tip, primaryCommit]) !== null;
  if (!restored) {
    // The start commit stays on the merge target, so this checkout keeps the started record;
    // only its index entry is brought in line with the checked-out commit.
    if (!(await stageRecordAt(repositoryRoot, 'HEAD', recordRelativePath))) {
      left.push(`the index entry of ${recordRelativePath} in ${repositoryRoot}, which differs from ${mergeTarget} (run \`git reset -- ${recordRelativePath}\`)`);
    }
    const leftover = left.length === 0 ? '' : ` Also left in place: ${left.join('; ')}.`;
    return new DiscoveryError(`Cannot start ${workItemId}: ${cause}. ${mergeTarget} moved after start commit ${primaryCommit} and could not be rolled back; revert ${primaryCommit} on ${mergeTarget}.${leftover}`);
  }
  try {
    await writeFile(recordPath, originalBytes);
  } catch {
    left.push(`the started ${recordRelativePath} in ${repositoryRoot} (restore it with \`git checkout ${tip} -- ${recordRelativePath}\`)`);
  }
  if (!(await stageRecordAt(repositoryRoot, tip, recordRelativePath))) {
    left.push(`the staged started ${recordRelativePath} in the index of ${repositoryRoot} (run \`git reset -- ${recordRelativePath}\`)`);
  }
  if (left.length > 0) {
    return new DiscoveryError(`Cannot start ${workItemId}: ${cause}. Start commit ${primaryCommit} was rolled back from ${mergeTarget}, but the rollback left: ${left.join('; ')}.`);
  }
  return new DiscoveryError(`Cannot start ${workItemId}: ${cause}. The start was rolled back; ${mergeTarget}, branches, worktrees, and this checkout are as they were.`);
}

/**
 * Make the checkout's index entry for `path` match `revision`. The entry is compared first and
 * reset only when it differs, so an index that is already right needs no index lock.
 */
async function stageRecordAt(repositoryRoot: string, revision: string, path: string): Promise<boolean> {
  const expected = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${revision}:${path}`]);
  const staged = await gitOptional(repositoryRoot, ['ls-files', '--stage', '--', path]);
  if (expected !== null && staged !== null && staged.split(/\s+/u)[1] === expected) return true;
  return await gitOptional(repositoryRoot, ['reset', '--quiet', revision, '--', path]) !== null;
}

/** Remove the worktree at `worktreePath`; true when neither its directory nor its registration remains. */
async function removeWorktree(repositoryRoot: string, worktreePath: string): Promise<boolean> {
  if (await gitOptional(repositoryRoot, ['worktree', 'remove', '--force', '--force', worktreePath]) === null) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await gitOptional(repositoryRoot, ['worktree', 'prune']);
  }
  const registered = (await listWorktrees(repositoryRoot).catch(() => [] as Worktree[])).some((worktree) => worktree.path === worktreePath);
  return !existsSync(worktreePath) && !registered;
}
