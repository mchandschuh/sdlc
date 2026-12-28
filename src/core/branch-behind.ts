import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BUNDLE_MANIFEST } from './bundle-install.js';

const execFileAsync = promisify(execFile);

/**
 * WI-0367: a worktree reads the records and the binding of its own branch, but the sdlc checkout that validates them may be newer
 * than that branch. When such a validation reports findings, this says that the branch is behind the primary branch.
 */

/** The primary branches, in the order they are chosen: `master` when it exists, otherwise `main`. */
const PRIMARY_BRANCHES = ['master', 'main'];

/** A planning branch `<ID>-planning`, which takes the primary branch by a merge, not by a rebase. */
const PLANNING_BRANCH = /^WI-[0-9]{4,}-planning$/u;

/** One read-only Git command in `directory`: its exit status and standard output. */
async function git(directory: string, args: readonly string[]): Promise<{ readonly status: number; readonly stdout: string }> {
  const environment: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX']) delete environment[name];
  try {
    return { status: 0, stdout: (await execFileAsync('git', ['-C', directory, ...args], { encoding: 'utf8', env: environment })).stdout };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { status: typeof code === 'number' ? code : -1, stdout: '' };
  }
}

/** Whether the running code is an installed bundle: its root, two levels above `dist/core`, holds bundle.json. */
async function runsFromBundle(): Promise<boolean> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  return access(join(root, BUNDLE_MANIFEST)).then(() => true, () => false);
}

/**
 * The line for a validation with findings in the working tree at `directory`, or undefined: none when an installed bundle runs,
 * without a branch or a primary branch, or when the branch contains the tip of the primary branch.
 */
export async function branchBehindLine(directory: string): Promise<string | undefined> {
  if (await runsFromBundle()) return undefined;
  const head = await git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = head.stdout.trim();
  if (head.status !== 0 || branch === '') return undefined;
  let primary: string | undefined;
  for (const candidate of PRIMARY_BRANCHES) {
    if ((await git(directory, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}^{commit}`])).status === 0) {
      primary = candidate;
      break;
    }
  }
  if (primary === undefined) return undefined;
  if ((await git(directory, ['merge-base', '--is-ancestor', `refs/heads/${primary}`, 'HEAD'])).status !== 1) return undefined;
  const fix = PLANNING_BRANCH.test(branch) ? `git merge ${primary}` : `git rebase ${primary}`;
  return `sdlc: the branch ${branch} is behind ${primary} (it does not contain its tip), so these findings may come from that; fix: ${fix}`;
}
