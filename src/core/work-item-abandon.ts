import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import { validateWorkItem } from './work-item-validation.js';

const execFileAsync = promisify(execFile);

export const WORK_ITEM_ABANDON_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-abandon/v1';

export interface WorkItemAbandonReport {
  readonly schema: typeof WORK_ITEM_ABANDON_SCHEMA;
  readonly workItemId: string;
  readonly status: 'abandoned';
  readonly branch: string;
  /** The tip of the context branch when it was deleted; null when the branch no longer existed. */
  readonly branchTip: string | null;
  /** The abandon commit on the merge target. */
  readonly primaryCommit: string;
  /** The removed worktree that had the context branch checked out; null when there was none. */
  readonly worktreePath: string | null;
  readonly message: string;
}

/**
 * Test seams: callbacks run at fixed points of an abandon. A callback that throws makes the abandon
 * fail at that point, as a failing Git operation would. The CLI does not expose them.
 */
export interface WorkItemAbandonSeams {
  /** After the abandoned record is validated, immediately before the abandon commit. */
  readonly beforePrimaryCommit?: () => Promise<void> | void;
}

/** The statuses of a work item that is already closed: it is not abandoned. Every other status is. */
const CLOSED_STATUSES: readonly string[] = ['complete', 'withdrawn', 'abandoned'];

interface WorkItemRecord {
  status?: unknown;
  context?: {
    mergeTarget?: { branch?: unknown };
    branch?: { name?: unknown };
  };
  [key: string]: unknown;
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

/**
 * The operation of `git rebase` or `git bisect` that a worktree is in the middle of on `branch`, or null.
 * Git lists such a worktree as detached, so its branch cannot be read from `git worktree list`: a rebase
 * records the branch it rewrites as `refs/heads/<branch>` in `rebase-merge/head-name` or `rebase-apply/head-name`,
 * and a bisect records the branch it started on as its short name in `BISECT_START`, all in the worktree's own
 * Git directory.
 */
async function operationOnBranch(worktreePath: string, branch: string): Promise<'rebase' | 'bisect' | null> {
  const read = async (name: string): Promise<string | null> => {
    const path = await gitOptional(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', name]);
    if (path === null || !existsSync(path)) return null;
    try {
      return (await readFile(path, 'utf8')).trim();
    } catch {
      return null;
    }
  };
  for (const name of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    if (await read(name) === `refs/heads/${branch}`) return 'rebase';
  }
  const bisectStart = await read('BISECT_START');
  return bisectStart === branch || bisectStart === `refs/heads/${branch}` ? 'bisect' : null;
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
 * Abandon a work item without switching the invoking checkout: read the record from the merge-target tip,
 * require a status other than `complete`, `withdrawn` and `abandoned` there (a `planned` work item that was
 * never started is abandoned too) and a checkout on the merge target whose record has no uncommitted change,
 * and require the worktree that has the context branch checked out, when there is one, to have no modified
 * tracked file and no untracked file that Git does not ignore, and not to be in the middle of a rebase or
 * bisect of the context branch (such a worktree is listed as detached). Then commit `status: abandoned`
 * to the merge target as a compare-and-swap against the tip read here, with a body naming the context
 * branch and its tip, remove that worktree, and delete the context branch, each only when it exists. A refusal
 * or a failed commit changes nothing; a failure after the commit leaves the commit in place and names it and
 * what is left.
 */
export async function abandonWorkItem(repositoryRoot: string, workItemId: string, seams: WorkItemAbandonSeams = {}): Promise<WorkItemAbandonReport> {
  const recordRelativePath = `.docs/work-items/${workItemId}/work-item.json`;
  const recordPath = resolve(repositoryRoot, recordRelativePath);
  const local = parseRecord(await gitBlob(repositoryRoot, 'HEAD', recordRelativePath))
    ?? parseRecord(existsSync(recordPath) ? await readFile(recordPath) : null);
  if (local === null) {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: ${recordRelativePath} does not exist, so the work item is missing or request-only (written).`);
  }
  const mergeTarget = local.context?.mergeTarget?.branch;
  if (typeof mergeTarget !== 'string' || mergeTarget.length === 0) {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: work-item.json is missing context.mergeTarget.branch.`);
  }
  const targetRef = `refs/heads/${mergeTarget}`;
  const tip = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]);
  if (!tip) throw new DiscoveryError(`Cannot abandon ${workItemId}: merge target ${mergeTarget} does not exist locally.`);
  const originalBytes = await gitBlob(repositoryRoot, tip, recordRelativePath);
  const record = parseRecord(originalBytes);
  if (originalBytes === null || record === null) {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: ${recordRelativePath} does not exist on ${mergeTarget}, so the work item is request-only (written).`);
  }
  if (record.context?.mergeTarget?.branch !== mergeTarget) {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: the record on ${mergeTarget} names merge target ${String(record.context?.mergeTarget?.branch)}.`);
  }
  if (typeof record.status === 'string' && CLOSED_STATUSES.includes(record.status)) {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: its status on ${mergeTarget} is ${record.status}; a ${CLOSED_STATUSES.slice(0, -1).join(', ')} or ${CLOSED_STATUSES[CLOSED_STATUSES.length - 1]} work item is already closed.`);
  }
  const branch = record.context?.branch?.name;
  if (typeof branch !== 'string' || branch.length === 0) {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: work-item.json on ${mergeTarget} is missing context.branch.name.`);
  }

  const currentBranch = await gitOptional(repositoryRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (currentBranch !== mergeTarget) {
    throw new DiscoveryError(`Cannot abandon ${workItemId} from ${currentBranch || 'detached HEAD'}; run abandon from a checkout on merge target ${mergeTarget}.`);
  }
  if (await git(repositoryRoot, ['status', '--porcelain', '--untracked-files=all', '--', recordRelativePath]) !== '') {
    throw new DiscoveryError(`Cannot abandon ${workItemId}: ${recordRelativePath} has uncommitted changes (modified in the index or working tree); commit or discard them first.`);
  }

  const branchRef = `refs/heads/${branch}`;
  const branchTip = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`]) || null;
  const worktrees = await listWorktrees(repositoryRoot);
  const worktree = worktrees.find((candidate) => candidate.branch === branchRef);
  if (worktree === undefined) {
    // A worktree that is rebasing or bisecting the context branch is listed as detached but still has it checked out.
    for (const candidate of worktrees.filter((entry) => entry.branch === null && existsSync(entry.path))) {
      const operation = await operationOnBranch(candidate.path, branch);
      if (operation === null) continue;
      const finish = operation === 'rebase' ? '`git rebase --continue` or `git rebase --abort`' : '`git bisect reset`';
      throw new DiscoveryError(`Cannot abandon ${workItemId}: its worktree ${candidate.path} is in the middle of a ${operation} of ${branch}; finish or cancel it with ${finish} in that worktree, then abandon again.`);
    }
  }
  if (worktree !== undefined && existsSync(worktree.path)) {
    // Ignored files, such as agent scratch files, are not work; `git status` leaves them out.
    const changes = (await execFileAsync('git', ['-C', worktree.path, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' })).stdout;
    if (changes.trim() !== '') {
      const paths = changes.split(/\r?\n/u).filter((line) => line.length > 3).map((line) => line.slice(3));
      throw new DiscoveryError(`Cannot abandon ${workItemId}: its worktree ${worktree.path} has uncommitted changes (${paths.join(', ')}); commit or discard them first, because abandon removes the worktree.`);
    }
  }

  const updated = structuredClone(record);
  updated.status = 'abandoned';
  const body = branchTip === null
    ? `The context branch ${branch} no longer existed; no worktree had it checked out.`
    : `Context branch ${branch} was at ${branchTip} and is deleted; recreate it with \`git branch ${branch} ${branchTip}\`.`;
  const message = `${workItemId}: chore(work-item): abandon work item\n\n${body}\n`;

  // Validation reads the record from this checkout, and commitToBranch stages it from here, so the
  // abandoned record is written in place and restored on any failure before the commit.
  await writeFile(recordPath, `${JSON.stringify(updated, null, 2)}\n`);
  let primaryCommit: string;
  const left: string[] = [];
  try {
    const validation = await validateWorkItem(repositoryRoot, workItemId);
    if (!validation.valid) {
      const findings = [...new Set([...validation.findings, ...validation.objects.filter((object) => !object.valid).flatMap((object) => object.findings)])];
      throw new DiscoveryError(`Cannot abandon ${workItemId}: the abandoned record fails work-item validation.\n${findings.join('\n')}`);
    }
    await seams.beforePrimaryCommit?.();
    primaryCommit = await Git.fromRepository(repositoryRoot).commitToBranch({ branch: mergeTarget, files: [recordRelativePath], message, expectedParent: tip });
  } catch (error) {
    if (error instanceof CommittedButNotStagedError) {
      // The commit is on the merge target; only staging the record in this checkout failed.
      primaryCommit = error.commit;
      left.push(`the index entry of ${recordRelativePath} in ${repositoryRoot}, which differs from ${mergeTarget} (run \`git reset -- ${recordRelativePath}\`)`);
    } else {
      await writeFile(recordPath, originalBytes);
      if (error instanceof DiscoveryError) throw error;
      const current = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', targetRef]);
      if (current !== tip) {
        throw new DiscoveryError(`Cannot abandon ${workItemId}: merge target ${mergeTarget} moved from ${tip} to ${current ?? 'nothing'} while abandoning; nothing was committed and the context branch and worktree are kept. Run abandon again.`);
      }
      throw new DiscoveryError(`Cannot abandon ${workItemId}: the commit to ${mergeTarget} failed: ${errorMessage(error)}`);
    }
  }

  // After the commit, the merge target is never moved back: the work item is abandoned there.
  if (worktree !== undefined) {
    // Without --force, Git refuses a worktree that gained uncommitted work since the check above.
    const removal = existsSync(worktree.path)
      ? await gitOptional(repositoryRoot, ['worktree', 'remove', worktree.path])
      : await gitOptional(repositoryRoot, ['worktree', 'prune']);
    const registered = (await listWorktrees(repositoryRoot).catch(() => [] as Worktree[])).some((candidate) => candidate.path === worktree.path);
    if (removal === null || existsSync(worktree.path) || registered) left.push(`the worktree ${worktree.path} (remove it with \`git worktree remove ${worktree.path}\`)`);
  }
  if (branchTip !== null && left.every((entry) => !entry.startsWith('the worktree '))) {
    // The old value makes the deletion a compare-and-swap: a branch that moved since it was read is kept.
    if (await gitOptional(repositoryRoot, ['update-ref', '-d', branchRef, branchTip]) === null) {
      left.push(`the branch ${branch} (delete it with \`git branch -D ${branch}\`)`);
    }
  } else if (branchTip !== null) {
    left.push(`the branch ${branch}, which the worktree still has checked out`);
  }
  if (left.length > 0) {
    throw new DiscoveryError(`Abandon commit ${primaryCommit} recorded ${workItemId} as abandoned on ${mergeTarget}${branchTip === null ? '' : ` (branch ${branch} was at ${branchTip})`}, but it left in place: ${left.join('; ')}.`);
  }

  const removed = worktree === undefined ? `no worktree had ${branch} checked out` : `removed the worktree ${worktree.path}`;
  const deleted = branchTip === null
    ? `its context branch ${branch} no longer existed`
    : `deleted branch ${branch} at ${branchTip}; \`git branch ${branch} ${branchTip}\` recreates it`;
  const done = `${removed}, and ${deleted}`;
  return {
    schema: WORK_ITEM_ABANDON_SCHEMA,
    workItemId,
    status: 'abandoned',
    branch,
    branchTip,
    primaryCommit,
    worktreePath: worktree?.path ?? null,
    message: `Abandoned ${workItemId}: committed status abandoned on ${mergeTarget} (${primaryCommit}), ${done}.`,
  };
}
