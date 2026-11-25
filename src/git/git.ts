import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { simpleGit, type SimpleGit, type SimpleGitFactory } from 'simple-git';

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
}

export interface CommitScopedAdditionsOptions {
  readonly targetRef: string;
  readonly parent: string;
  readonly tree: string;
  readonly existingPath: string;
  readonly allowedPathPrefix: string;
  readonly message: string;
}

const GIT_IDENTITY_ENVIRONMENT_VARIABLES = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
] as const;

export class Git {
  readonly #repositoryPath: string;
  readonly #client: SimpleGit;
  readonly #clientFactory: SimpleGitFactory;

  constructor(
    repositoryPath: string,
    client: SimpleGit = simpleGit(repositoryPath),
    clientFactory: SimpleGitFactory = simpleGit,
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
    await simpleGit(path).init(bare, initOptions);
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

  async commitToBranch(options: CommitToBranchOptions): Promise<string> {
    const { branch, files, message } = options;
    if (!branch) throw new Error('Branch is required');
    if (files.length === 0) throw new Error('No files specified');
    const ref = `refs/heads/${branch}`;
    const checkedOutWorktree = await this.checkedOutWorktree(ref);
    if (checkedOutWorktree !== undefined && resolve(checkedOutWorktree) !== resolve(this.#repositoryPath)) {
      throw new Error(`Branch ${branch} is checked out in another worktree`);
    }

    const parent = (await this.#client.raw(['rev-parse', '--verify', ref])).trim();
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'git-index-'));
    const indexPath = join(temporaryDirectory, 'index');

    try {
      const isolatedGit = this.#clientFactory(this.#repositoryPath, {
        allowEnvironment: ['GIT_INDEX_FILE'],
      }).env({
        ...environmentWithoutEmptyGitIdentity(),
        GIT_INDEX_FILE: indexPath,
      });
      await isolatedGit.raw(['read-tree', parent]);
      await isolatedGit.raw(['--literal-pathspecs', 'add', '-A', '--', ...files]);
      const tree = (await isolatedGit.raw(['write-tree'])).trim();
      const commit = (await isolatedGit.raw(['commit-tree', tree, '-p', parent, '-m', message])).trim();
      await this.#client.raw(['update-ref', '-m', message, ref, commit, parent]);
      if (checkedOutWorktree !== undefined) {
        await this.#client.raw(['--literal-pathspecs', 'add', '-A', '--', ...files]);
      }
      return commit;
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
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

function environmentWithoutEmptyGitIdentity(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const variable of GIT_IDENTITY_ENVIRONMENT_VARIABLES) {
    if (environment[variable] === '') delete environment[variable];
  }
  return environment;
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