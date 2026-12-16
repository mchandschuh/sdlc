import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { BINDING_PATH } from './repository-binding.js';
import { DiscoveryError } from './discovery.js';

/** Where an identity comes from. */
export type RepositoryIdentitySource = 'binding' | 'remote' | 'path';

/** The identity of a repository: a 32-character id, the root of its main checkout, and its display slug. */
export interface RepositoryIdentity {
  readonly id: string;
  readonly source: RepositoryIdentitySource;
  /** The absolute root of the main checkout (for a path outside any repository, the path as given). */
  readonly root: string;
  /** The directory name of `root`; a display name only. */
  readonly slug: string;
}

/** The primary branches, in the order they are chosen: `master` when it exists, otherwise `main`. */
const PRIMARY_BRANCHES = ['master', 'main'] as const;

/** Git variables that point a Git process at a repository; a hook exports some of them (see src/core/foreign-work-items.ts). */
const REPOSITORY_LOCATING_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
] as const;

function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment.GIT_NO_LAZY_FETCH = '1';
  return environment;
}

/** One local, read-only Git command in `directory`; the trimmed-free stdout, or undefined when Git fails. */
function readGit(directory: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: gitEnvironment(), maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

/** The first 32 hex characters of the sha256 of `text`. */
export function hashIdentity(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/**
 * The origin URL normalized as `repositoryIdentifier` of src/core/global-reference.ts normalizes it (scheme,
 * `git@`, the scp colon, `.git` and surrounding slashes removed); an empty string when there is nothing left.
 */
export function normalizeRemoteUrl(origin: string): string {
  return origin
    .replace(/^[a-z]+:\/\//u, '')
    .replace(/^git@/u, '')
    .replace(/^[^:]+:/u, (prefix) => prefix.slice(0, -1) + '/')
    .replace(/\.git$/u, '')
    .replace(/^\/+|\/+$/gu, '');
}

/** Whether `text` is JSON for an object with a `repositoryId` of 32 lowercase hex characters; the id, or undefined. */
export function committedRepositoryId(text: string): string | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const id = (value as Record<string, unknown>).repositoryId;
      if (typeof id === 'string' && /^[0-9a-f]{32}$/u.test(id)) return id;
    }
  } catch {
    // Reported by the caller as an invalid binding.
  }
  return undefined;
}

/** The root of the main checkout of the repository that contains `directory`: for a linked worktree, the checkout of the common Git directory. */
function mainCheckout(directory: string): string | undefined {
  const toplevel = readGit(directory, ['rev-parse', '--show-toplevel'])?.trim();
  if (!toplevel) return undefined;
  const listing = readGit(toplevel, ['worktree', 'list', '--porcelain']);
  const first = listing?.split('\n').find((line) => line.startsWith('worktree '));
  const bare = listing?.split('\n\n')[0]?.split('\n').includes('bare') ?? false;
  if (first === undefined || bare) return toplevel;
  return resolve(first.slice('worktree '.length));
}

/** The primary branch of the repository at `root`: `master` when it exists, otherwise `main`; undefined when neither does. */
function primaryBranch(root: string): (typeof PRIMARY_BRANCHES)[number] | undefined {
  for (const branch of PRIMARY_BRANCHES) {
    if (readGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined) return branch;
  }
  return undefined;
}

function pathIdentity(path: string): RepositoryIdentity {
  return { id: hashIdentity(path), source: 'path', root: path, slug: basename(path) };
}

/**
 * The identity of the repository that contains `path`, the same for the main checkout and every linked worktree:
 * - the `repositoryId` of the `.sdlc/binding.json` committed on the primary branch (`master`, otherwise `main`),
 *   read from that branch's tree with read-only Git commands and never from a working tree: source `binding`;
 *   a committed file that is not JSON or has no `repositoryId` of 32 lowercase hex characters is an error naming
 *   the file and the branch;
 * - otherwise the first 32 hex characters of the sha256 of the normalized origin URL: source `remote`;
 * - otherwise the same of the absolute root of the main checkout: source `path`. A path that does not exist or is
 *   not inside a Git repository gets the `path` identity of the path as given.
 * The slug is the directory name of the root and is a display name only. Nothing is written.
 * Synchronous, because the configuration resolution of .claude/scripts/sdlc-configuration.mjs is.
 */
export function repositoryIdentitySync(path: string): RepositoryIdentity {
  const root = mainCheckout(path);
  if (root === undefined) return pathIdentity(path);
  const slug = basename(root);
  const branch = primaryBranch(root);
  if (branch !== undefined) {
    const entry = readGit(root, ['ls-tree', '--name-only', '-z', `refs/heads/${branch}`, '--', BINDING_PATH]);
    if (entry !== undefined && entry.split('\0').includes(BINDING_PATH)) {
      const content = readGit(root, ['cat-file', 'blob', `refs/heads/${branch}:${BINDING_PATH}`]);
      const id = content === undefined ? undefined : committedRepositoryId(content);
      if (id === undefined) throw new DiscoveryError(`${BINDING_PATH} on branch ${branch} of ${root} is not valid JSON with a repositoryId of 32 lowercase hex characters.`);
      return { id, source: 'binding', root, slug };
    }
  }
  const origin = readGit(root, ['config', '--get', 'remote.origin.url'])?.trim();
  if (origin) {
    const normalized = normalizeRemoteUrl(origin);
    if (normalized) return { id: hashIdentity(normalized), source: 'remote', root, slug };
  }
  return { id: hashIdentity(root), source: 'path', root, slug };
}

/** {@link repositoryIdentitySync} as a promise: an invalid binding rejects it. */
export async function repositoryIdentity(path: string): Promise<RepositoryIdentity> {
  return repositoryIdentitySync(path);
}
