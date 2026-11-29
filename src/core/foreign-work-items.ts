import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { repositoryIdentifier } from './global-reference.js';

const execFileAsync = promisify(execFile);

/** The `repositories` registry of the sdlc configuration: registered name to absolute repository root. */
export type RepositoryRegistry = Readonly<Record<string, string>>;

/** The primary branches, in the order they are chosen: `master` when it exists, otherwise `main`. */
const PRIMARY_BRANCHES = ['master', 'main'] as const;

/**
 * Git variables that point a Git process at a repository, index, or object store (`git rev-parse --local-env-vars`).
 * A Git hook exports some of them, for example GIT_DIR in a linked worktree and GIT_INDEX_FILE, and they would make
 * `git -C <other checkout>` read the hook's repository instead, so they are removed for every command run here.
 */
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

/** Why another repository cannot be read. */
export type ForeignRepositoryUnavailableReason = 'not-registered' | 'checkout-missing' | 'no-primary-branch';

/** A registered checkout of another repository and the primary branch its records are read from. */
export interface ForeignCheckout {
  readonly repositoryId: string;
  /** The registered name. */
  readonly name: string;
  /** The registered absolute path. */
  readonly root: string;
  readonly branch: (typeof PRIMARY_BRANCHES)[number];
}

/** One work item of another repository, as the primary branch of its registered checkout holds it. */
export type ForeignWorkItem =
  | { readonly status: 'unavailable'; readonly reason: ForeignRepositoryUnavailableReason; readonly detail: string }
  | { readonly status: 'missing' | 'request-only'; readonly checkout: ForeignCheckout; readonly detail: string }
  | { readonly status: 'unreadable'; readonly checkout: ForeignCheckout; readonly detail: string }
  | { readonly status: 'record'; readonly checkout: ForeignCheckout; readonly record: unknown };

type CheckoutLookup =
  | { readonly status: 'available'; readonly checkout: ForeignCheckout }
  | { readonly status: 'unavailable'; readonly reason: ForeignRepositoryUnavailableReason; readonly detail: string };

function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  return environment;
}

/** Run one local, read-only Git command in `root`; undefined when Git fails. Never a network command. */
async function readGit(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment(), maxBuffer: 16 * 1024 * 1024 });
    return result.stdout;
  } catch {
    return undefined;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reads work items of other repositories from their registered local checkouts.
 *
 * A repository is found through the registry: the first entry, in the registry's order, whose path is an existing
 * directory and whose `repositoryIdentifier` equals the repository ID. Its primary branch is `master` when
 * `refs/heads/master` exists, otherwise `main` when `refs/heads/main` exists. A work item is read from that branch's
 * committed tree, never from the checkout's working tree or index, with local Git commands only: nothing is fetched.
 * Each repository is looked up once and each work item read once per reader.
 */
export class ForeignWorkItemReader {
  readonly #registry: readonly (readonly [string, string])[];
  readonly #checkouts = new Map<string, Promise<CheckoutLookup>>();
  readonly #workItems = new Map<string, Promise<ForeignWorkItem>>();

  constructor(registry: RepositoryRegistry = {}) {
    this.#registry = Object.entries(registry);
  }

  /** Read work item `workItemId` of the repository `repositoryId` (percent-decoded). */
  read(repositoryId: string, workItemId: string): Promise<ForeignWorkItem> {
    const key = JSON.stringify([repositoryId, workItemId]);
    let pending = this.#workItems.get(key);
    if (!pending) {
      pending = this.#read(repositoryId, workItemId);
      this.#workItems.set(key, pending);
    }
    return pending;
  }

  async #read(repositoryId: string, workItemId: string): Promise<ForeignWorkItem> {
    const lookup = await this.#checkout(repositoryId);
    if (lookup.status === 'unavailable') return lookup;
    const { checkout } = lookup;
    const directory = `.docs/work-items/${workItemId}`;
    const where = `branch ${checkout.branch} of ${checkout.root}`;
    const listing = await readGit(checkout.root, ['ls-tree', '--name-only', '-z', `refs/heads/${checkout.branch}`, '--', `${directory}/`]);
    if (listing === undefined) return { status: 'unreadable', checkout, detail: `${directory} could not be listed on ${where}` };
    const names = new Set(listing.split('\0').filter(Boolean).map((path) => path.slice(directory.length + 1)));
    if (!names.has('work-item.json')) {
      return names.has('work-item-request.md')
        ? { status: 'request-only', checkout, detail: `${directory} holds only work-item-request.md on ${where}` }
        : { status: 'missing', checkout, detail: `${directory}/work-item.json does not exist on ${where}` };
    }
    const content = await readGit(checkout.root, ['cat-file', 'blob', `refs/heads/${checkout.branch}:${directory}/work-item.json`]);
    if (content === undefined) return { status: 'unreadable', checkout, detail: `${directory}/work-item.json could not be read on ${where}` };
    try {
      return { status: 'record', checkout, record: JSON.parse(content) as unknown };
    } catch {
      return { status: 'unreadable', checkout, detail: `${directory}/work-item.json on ${where} is not valid JSON` };
    }
  }

  #checkout(repositoryId: string): Promise<CheckoutLookup> {
    let pending = this.#checkouts.get(repositoryId);
    if (!pending) {
      pending = this.#locate(repositoryId);
      this.#checkouts.set(repositoryId, pending);
    }
    return pending;
  }

  async #locate(repositoryId: string): Promise<CheckoutLookup> {
    const missing: string[] = [];
    for (const [name, root] of this.#registry) {
      // repositoryIdentifier falls back to the directory name for a path Git cannot read, so a removed checkout
      // must be recognized before its identifier is computed.
      if (!(await isDirectory(root))) {
        missing.push(`${name} (${root})`);
        continue;
      }
      if (await repositoryIdentifier(root) !== repositoryId) continue;
      for (const branch of PRIMARY_BRANCHES) {
        if (await readGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined) {
          return { status: 'available', checkout: { repositoryId, name, root, branch } };
        }
      }
      return { status: 'unavailable', reason: 'no-primary-branch', detail: `the registered checkout ${name} (${root}) has neither a master nor a main branch` };
    }
    if (missing.length > 0) {
      return {
        status: 'unavailable',
        reason: 'checkout-missing',
        detail: `no existing registered checkout has this repository ID; registered checkouts that do not exist: ${missing.join(', ')}`,
      };
    }
    return { status: 'unavailable', reason: 'not-registered', detail: 'no checkout with this repository ID is registered in the repositories map of the sdlc configuration' };
  }
}
