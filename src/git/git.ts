import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { simpleGit, type SimpleGit, type SimpleGitFactory, type SimpleGitOptions } from 'simple-git';

export interface ListDirectoriesOptions {
  readonly ref: string;
  readonly directory: string;
  readonly pattern?: RegExp;
  readonly prefix?: string;
  readonly min?: string;
  readonly max?: string;
  readonly order?: 'asc' | 'desc';
  readonly offset?: number;
  readonly limit?: number;
}

export interface CreateRepositoryOptions {
  readonly path: string;
  readonly bare?: boolean;
  readonly initialBranch?: string;
}

export interface CommitToBranchOptions {
  readonly branch: string;
  readonly files: readonly string[];
  readonly message: string;
  /**
   * The commit the branch must point at. When set, the commit is created on it and the
   * branch update is a compare-and-swap against it: a branch that has moved fails with no
   * commit. When omitted, the commit is created on the branch's current tip.
   */
  readonly expectedParent?: string;
}

/**
 * Thrown by `commitToBranch` when the branch was already updated to `commit` but staging the
 * files in the checkout that has the branch checked out failed afterwards. The commit is on
 * the branch; the caller decides whether to keep it or roll it back.
 */
export class CommittedButNotStagedError extends Error {
  readonly commit: string;
  readonly branch: string;

  constructor(branch: string, commit: string, cause: unknown) {
    super(`Committed ${commit} to ${branch}, but staging the files in the checkout of ${branch} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'CommittedButNotStagedError';
    this.branch = branch;
    this.commit = commit;
  }
}

export interface CommitScopedAdditionsOptions {
  readonly targetRef: string;
  readonly parent: string;
  readonly tree: string;
  readonly existingPath: string;
  readonly allowedPathPrefix: string;
  readonly message: string;
}

/**
 * Identity variables that Git honours when creating commits. simple-git strips every
 * ambient `GIT_*` variable unless it is listed in `allowEnvironment`, so these must be
 * forwarded explicitly for `commit-tree` to see them.
 */
const GIT_IDENTITY_ENVIRONMENT_VARIABLES = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
] as const;

/**
 * Non-`GIT_*` variables that simple-git rejects in a caller-supplied environment unless
 * an `unsafe` option is enabled. simple-git also removes them from the ambient
 * environment of every client, so omitting them keeps isolated and regular clients alike.
 */
const SIMPLE_GIT_UNSAFE_ENVIRONMENT_VARIABLES = new Set(['editor', 'pager', 'prefix', 'ssh_askpass', 'visual']);

const ISOLATED_INDEX_ALLOWED_ENVIRONMENT = ['GIT_INDEX_FILE', ...GIT_IDENTITY_ENVIRONMENT_VARIABLES];

const NO_OUTPUT = Buffer.alloc(0);

/**
 * Stop `client` from waiting an extra 50 ms after a Git command that writes nothing.
 *
 * simple-git (4.1.0) resolves a command only after its completion plugin has seen the
 * process exit, and when the process emitted no `data` event on stdout or stderr the plugin
 * also waits a fixed 50 ms first; no option turns that wait off. The executor passes the
 * child's output streams to the output handler just before the plugin subscribes to them,
 * so the handler emits one zero-length `data` event on stdout on the next tick. The executor
 * appends that empty chunk to the collected stdout, which leaves the result unchanged, and
 * nothing is added to stderr, which decides whether a non-zero exit rejects. Arguments,
 * environment, results, and errors therefore stay exactly as simple-git produces them.
 */
function withoutSilentCommandWait(client: SimpleGit): SimpleGit {
  return client.outputHandler((_command, stdout) => {
    process.nextTick(() => stdout.emit('data', NO_OUTPUT));
  });
}

/** `simpleGit`, with clients that do not wait after a Git command that writes nothing. */
const simpleGitWithoutSilentCommandWait: SimpleGitFactory = (
  baseDirOrOptions?: string | Partial<SimpleGitOptions>,
  options?: Partial<SimpleGitOptions>,
): SimpleGit => withoutSilentCommandWait(
  typeof baseDirOrOptions === 'object' ? simpleGit(baseDirOrOptions) : simpleGit(baseDirOrOptions, options),
);

export class Git {
  readonly #repositoryPath: string;
  readonly #client: SimpleGit;
  readonly #clientFactory: SimpleGitFactory;

  constructor(
    repositoryPath: string,
    client: SimpleGit = simpleGitWithoutSilentCommandWait(repositoryPath),
    clientFactory: SimpleGitFactory = simpleGitWithoutSilentCommandWait,
  ) {
    if (!repositoryPath) throw new Error('Repository path is required');
    this.#repositoryPath = repositoryPath;
    this.#client = client;
    this.#clientFactory = clientFactory;
  }

  static fromRepository(repositoryPath: string): Git {
    return new Git(repositoryPath);
  }

  static async createRepository(options: CreateRepositoryOptions): Promise<Git> {
    const { path, bare = false, initialBranch } = options;
    if (!path) throw new Error('Repository path is required');
    if (initialBranch !== undefined && initialBranch.trim().length === 0) {
      throw new Error('Initial branch must be a non-empty string');
    }

    const initOptions = initialBranch === undefined ? [] : [`--initial-branch=${initialBranch}`];
    await simpleGitWithoutSilentCommandWait(path).init(bare, initOptions);
    return new Git(path);
  }

  async listDirectories(options: ListDirectoriesOptions): Promise<string[]> {
    const {
      ref,
      directory,
      pattern,
      prefix,
      min,
      max,
      order = 'asc',
      offset = 0,
      limit = Infinity,
    } = options;
    if (!ref) throw new Error('Git ref is required');
    if (!directory) throw new Error('Directory is required');
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Offset must be a non-negative integer');
    if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new Error('Limit must be a non-negative integer');

    const directoryPrefix = directory.endsWith('/') ? directory : `${directory}/`;
    const output = await this.#client.raw([
      'ls-tree',
      '--full-tree',
      '--name-only',
      '-d',
      '-z',
      ref,
      '--',
      directory,
    ]);

    const entries = output
      .split('\0')
      .filter(Boolean)
      .filter((path) => path.startsWith(directoryPrefix))
      .map((path) => path.slice(directoryPrefix.length))
      .filter((name) => !pattern || testPattern(pattern, name))
      .filter((name) => prefix === undefined || name.startsWith(prefix))
      .filter((name) => min === undefined || compareStrings(name, min) >= 0)
      .filter((name) => max === undefined || compareStrings(name, max) <= 0)
      .sort((left, right) => order === 'asc' ? compareStrings(left, right) : compareStrings(right, left));

    return limit === Infinity ? entries.slice(offset) : entries.slice(offset, offset + limit);
  }

  /**
   * Read the bytes of the file at `path` in the tree of `ref`, or return `undefined` when the
   * tree has no entry at exactly that path. The path is repository-relative; an entry that is
   * not a file (a directory or a submodule) is an error, and so is a ref that does not resolve.
   */
  async readFileAtRef(ref: string, path: string): Promise<Buffer | undefined> {
    if (!ref) throw new Error('Git ref is required');
    if (!path) throw new Error('Path is required');
    const output = await this.#client.raw(['ls-tree', '--full-tree', '-z', ref, '--', path]);
    const entry = output
      .split('\0')
      .filter(Boolean)
      .map((line) => /^(\d+) (\S+) ([0-9a-f]+)\t(.*)$/su.exec(line))
      .find((match) => match?.[4] === path);
    if (!entry) return undefined;
    const [, , type, objectId] = entry;
    if (type !== 'blob') throw new Error(`Path is not a file at ${ref}: ${path}`);
    const content: unknown = await this.#client.binaryCatFile(['blob', objectId!]);
    return Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  }

  /**
   * Report whether `paths` have staged, unstaged, or untracked changes in this worktree
   * relative to HEAD.
   */
  async hasLocalChanges(paths: readonly string[]): Promise<boolean> {
    if (paths.length === 0) throw new Error('No paths specified');
    const output = await this.#client.raw([
      '--literal-pathspecs',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--',
      ...paths,
    ]);
    return output.length > 0;
  }

  async commitToBranch(options: CommitToBranchOptions): Promise<string> {
    const { branch, files, message, expectedParent } = options;
    if (!branch) throw new Error('Branch is required');
    if (files.length === 0) throw new Error('No files specified');
    const ref = `refs/heads/${branch}`;
    const checkedOutWorktree = await this.checkedOutWorktree(ref);
    if (checkedOutWorktree !== undefined && !(await isSamePath(checkedOutWorktree, this.#repositoryPath))) {
      throw new Error(`Branch ${branch} is checked out in another worktree`);
    }

    const parent = (await this.#client.raw(['rev-parse', '--verify', ref])).trim();
    if (expectedParent !== undefined && parent !== expectedParent) {
      throw new Error(`Branch ${branch} moved: expected ${expectedParent}, found ${parent}`);
    }
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'git-index-'));
    const indexPath = join(temporaryDirectory, 'index');

    try {
      const isolatedGit = this.#clientFactory(this.#repositoryPath, {
        allowEnvironment: ISOLATED_INDEX_ALLOWED_ENVIRONMENT,
      }).env(isolatedIndexEnvironment(indexPath));
      await isolatedGit.raw(['read-tree', parent]);
      await isolatedGit.raw(['--literal-pathspecs', 'add', '-A', '--', ...files]);
      const tree = (await isolatedGit.raw(['write-tree'])).trim();
      const commit = (await isolatedGit.raw(['commit-tree', tree, '-p', parent, '-m', message])).trim();
      await this.#client.raw(['update-ref', '-m', message, ref, commit, parent]);
      if (checkedOutWorktree !== undefined) {
        try {
          await this.#client.raw(['--literal-pathspecs', 'add', '-A', '--', ...files]);
        } catch (error) {
          throw new CommittedButNotStagedError(branch, commit, error);
        }
      }
      return commit;
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  /**
   * Report whether `branch` is checked out in this repository's own worktree, comparing
   * worktree paths by their canonical location.
   */
  async isCheckedOutHere(branch: string): Promise<boolean> {
    if (!branch) throw new Error('Branch is required');
    const worktree = await this.checkedOutWorktree(`refs/heads/${branch}`);
    return worktree !== undefined && await isSamePath(worktree, this.#repositoryPath);
  }

  async commitScopedAdditions(options: CommitScopedAdditionsOptions): Promise<string> {
    const {
      targetRef,
      parent,
      tree,
      existingPath,
      allowedPathPrefix,
      message,
    } = options;
    if (!targetRef) throw new Error('Target ref is required');
    if (!parent) throw new Error('Parent commit is required');
    if (!tree) throw new Error('Tree is required');
    if (!existingPath) throw new Error('Existing path is required');
    if (!allowedPathPrefix) throw new Error('Allowed path prefix is required');

    const existing = await this.#client.raw([
      'ls-tree',
      '--full-tree',
      '-z',
      parent,
      '--',
      existingPath,
    ]);
    if (existing.length > 0) throw new Error(`Path already exists: ${existingPath}`);

    const diff = await this.#client.raw([
      'diff-tree',
      '--no-commit-id',
      '--no-renames',
      '--name-status',
      '-r',
      '-z',
      parent,
      tree,
      '--',
    ]);
    const entries = diff.split('\0').filter(Boolean);
    if (entries.length === 0) throw new Error('Empty commit prohibited');
    if (entries.length % 2 !== 0) throw new Error('Unexpected diff format');

    const pathPrefix = allowedPathPrefix.endsWith('/') ? allowedPathPrefix : `${allowedPathPrefix}/`;
    for (let index = 0; index < entries.length; index += 2) {
      const status = entries[index];
      const path = entries[index + 1];
      if (status !== 'A') throw new Error(`Non-additive change prohibited: ${status} ${path}`);
      if (!path.startsWith(pathPrefix)) throw new Error(`Change outside allowed path: ${path}`);
    }

    await this.assertBranchNotCheckedOut(targetRef, targetRef);
    const commit = (await this.#client.raw(['commit-tree', tree, '-p', parent, '-m', message])).trim();
    await this.#client.raw(['update-ref', '-m', message, targetRef, commit, parent]);
    return commit;
  }

  private async assertBranchNotCheckedOut(ref: string, branchName: string): Promise<void> {
    if (await this.checkedOutWorktree(ref) !== undefined) {
      throw new Error(`Branch ${branchName} is checked out`);
    }
  }

  private async checkedOutWorktree(ref: string): Promise<string | undefined> {
    const worktrees = (await this.#client.raw(['worktree', 'list', '--porcelain'])).split(/\r?\n/u);
    let worktreePath: string | undefined;
    for (const line of worktrees) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length);
      } else if (line === `branch ${ref}`) {
        return worktreePath;
      }
    }
    return undefined;
  }
}

/**
 * Build the environment for Git commands that use an isolated index: the process
 * environment with `GIT_INDEX_FILE` overridden. Ambient `GIT_*` variables other than
 * non-empty identity variables are omitted, matching what simple-git removes from every
 * client, and so are simple-git's unsafe variables, which it would otherwise reject.
 */
function isolatedIndexEnvironment(indexPath: string): Record<string, string> {
  const identity = new Set<string>(GIT_IDENTITY_ENVIRONMENT_VARIABLES);
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const key = name.toLowerCase().trim();
    const keep = key.startsWith('git_')
      ? identity.has(name) && value !== ''
      : !SIMPLE_GIT_UNSAFE_ENVIRONMENT_VARIABLES.has(key);
    if (keep) environment[name] = value;
  }
  environment.GIT_INDEX_FILE = indexPath;
  return environment;
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function isSamePath(left: string, right: string): Promise<boolean> {
  const [canonicalLeft, canonicalRight] = await Promise.all([canonicalPath(left), canonicalPath(right)]);
  return canonicalLeft === canonicalRight;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function testPattern(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(value);
}