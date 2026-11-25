import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SimpleGit } from 'simple-git';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Git } from '../src/git/index.js';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface FakeGit {
  readonly client: SimpleGit;
  readonly isolated: SimpleGit;
  readonly isolatedEnv: ReturnType<typeof vi.fn>;
  readonly raw: ReturnType<typeof vi.fn>;
  readonly isolatedRaw: ReturnType<typeof vi.fn>;
  readonly env: ReturnType<typeof vi.fn>;
}

function fakeGit(rawResults: readonly string[] = []): FakeGit {
  const raw = vi.fn();
  for (const result of rawResults) raw.mockResolvedValueOnce(result);
  const isolatedRaw = vi.fn();
  const isolatedEnv = vi.fn(() => isolated);
  const isolated = { raw: isolatedRaw, env: isolatedEnv } as unknown as SimpleGit;
  const env = vi.fn(() => isolated);
  const client = { raw, env } as unknown as SimpleGit;
  return { client, isolated, isolatedEnv, raw, isolatedRaw, env };
}

async function gitCommand(repositoryPath: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryPath, ...args], { encoding: 'utf8' });
  return result.stdout.trim();
}

async function temporaryRepository(): Promise<{ readonly path: string; readonly parent: string }> {
  const path = await mkdtemp(join(tmpdir(), 'standalone-git-'));
  temporaryDirectories.push(path);
  await Git.createRepository({ path, initialBranch: 'master' });
  await gitCommand(path, ['config', 'user.email', 'git-library-tests@example.invalid']);
  await gitCommand(path, ['config', 'user.name', 'git library tests']);
  await writeFile(join(path, 'README.md'), 'fixture\n');
  await gitCommand(path, ['add', '--', 'README.md']);
  await gitCommand(path, ['commit', '--quiet', '-m', 'fixture']);
  const parent = await gitCommand(path, ['rev-parse', 'HEAD']);
  await gitCommand(path, ['branch', 'target']);
  await gitCommand(path, ['switch', '--quiet', '-c', 'work']);
  return { path, parent };
}

describe('standalone Git library', () => {
  it('creates parameterized repositories through simple-git init', async () => {
    const path = await mkdtemp(join(tmpdir(), 'standalone-git-create-'));
    temporaryDirectories.push(path);

    await expect(Git.createRepository({ path, initialBranch: 'trunk' })).resolves.toBeInstanceOf(Git);
    await expect(gitCommand(path, ['symbolic-ref', '--short', 'HEAD'])).resolves.toBe('trunk');
  });

  it.each([
    ['missing path', { path: '' }, 'Repository path is required'],
    ['empty initial branch', { path: '/repository', initialBranch: '   ' }, 'Initial branch must be a non-empty string'],
  ] as const)('rejects invalid repository-creation options: %s', async (_name, options, message) => {
    await expect(Git.createRepository(options)).rejects.toThrow(message);
  });

  it('supports bare repository creation', async () => {
    const path = await mkdtemp(join(tmpdir(), 'standalone-git-bare-'));
    temporaryDirectories.push(path);

    await expect(Git.createRepository({ path, bare: true })).resolves.toBeInstanceOf(Git);
    await expect(gitCommand(path, ['rev-parse', '--is-bare-repository'])).resolves.toBe('true');
  });

  it('lists directory entries with lexical filtering, ordering, and pagination', async () => {
    const fake = fakeGit(['docs/omega\0docs/alpha\0docs/beta\0docs/alpha\0']);
    const git = new Git('/repository', fake.client);

    await expect(git.listDirectories({
      ref: 'refs/heads/master',
      directory: 'docs/',
      pattern: /^[a-z]+$/u,
      min: 'alpha',
      max: 'omega',
      order: 'desc',
      offset: 1,
      limit: 1,
    })).resolves.toEqual(['beta']);
    expect(fake.raw).toHaveBeenCalledWith([
      'ls-tree', '--full-tree', '--name-only', '-d', '-z', 'refs/heads/master', '--', 'docs/',
    ]);
  });

  it('supports stateful regular expressions deterministically', async () => {
    const pattern = /^alpha$/gu;
    const fake = fakeGit(['docs/alpha\0docs/alpha\0']);
    const git = new Git('/repository', fake.client);

    await expect(git.listDirectories({ ref: 'HEAD', directory: 'docs', pattern })).resolves.toEqual(['alpha', 'alpha']);
  });

  it('applies prefix and inclusive lexical bounds before pagination', async () => {
    const fake = fakeGit(['docs/alpha\0docs/beta\0docs/beta-two\0docs/gamma\0']);
    const git = new Git('/repository', fake.client);

    await expect(git.listDirectories({
      ref: 'HEAD',
      directory: 'docs',
      prefix: 'beta',
      min: 'beta',
      max: 'beta-two',
    })).resolves.toEqual(['beta', 'beta-two']);
  });

  it.each([
    ['missing ref', { ref: '', directory: 'docs' }, 'Git ref is required'],
    ['missing directory', { ref: 'HEAD', directory: '' }, 'Directory is required'],
    ['negative offset', { ref: 'HEAD', directory: 'docs', offset: -1 }, 'Offset must be a non-negative integer'],
    ['fractional offset', { ref: 'HEAD', directory: 'docs', offset: 0.5 }, 'Offset must be a non-negative integer'],
    ['negative limit', { ref: 'HEAD', directory: 'docs', limit: -1 }, 'Limit must be a non-negative integer'],
    ['fractional limit', { ref: 'HEAD', directory: 'docs', limit: 0.5 }, 'Limit must be a non-negative integer'],
  ] as const)('rejects invalid directory-list options: %s', async (_name, options, message) => {
    const fake = fakeGit();
    const git = new Git('/repository', fake.client);

    await expect(git.listDirectories(options)).rejects.toThrow(message);
    expect(fake.raw).not.toHaveBeenCalled();
  });

  it('creates an isolated-index commit and atomically updates a parameterized branch', async () => {
    const fake = fakeGit(['', 'parent-1', 'tree-1', 'commit-1']);
    fake.isolatedRaw.mockResolvedValueOnce('').mockResolvedValueOnce('').mockResolvedValueOnce('tree-1\n').mockResolvedValueOnce('commit-1\n');
    const git = new Git('/repository', fake.client, () => fake.isolated);

    await expect(git.commitToBranch({ branch: 'feature/example', files: ['docs/a.md'], message: 'Add docs' })).resolves.toBe('commit-1');
    expect(fake.raw).toHaveBeenNthCalledWith(1, ['worktree', 'list', '--porcelain']);
    expect(fake.raw).toHaveBeenNthCalledWith(2, ['rev-parse', '--verify', 'refs/heads/feature/example']);
    expect(fake.isolatedRaw).toHaveBeenCalledWith(['--literal-pathspecs', 'add', '-A', '--', 'docs/a.md']);
    expect(fake.raw).toHaveBeenLastCalledWith(['update-ref', '-m', 'Add docs', 'refs/heads/feature/example', 'commit-1', 'parent-1']);
    expect(fake.isolatedEnv).toHaveBeenCalledWith(expect.objectContaining({ GIT_INDEX_FILE: expect.stringContaining('git-index-') }));
  });

  it('allows commits to the branch checked out in the current worktree', async () => {
    const fake = fakeGit(['worktree /repository\nbranch refs/heads/main\n', 'parent-current']);
    fake.isolatedRaw.mockResolvedValueOnce('').mockResolvedValueOnce('').mockResolvedValueOnce('tree-current\n').mockResolvedValueOnce('commit-current\n');
    const git = new Git('/repository', fake.client, () => fake.isolated);

    await expect(git.commitToBranch({ branch: 'main', files: ['a'], message: 'message' })).resolves.toBe('commit-current');
    expect(fake.raw).toHaveBeenNthCalledWith(1, ['worktree', 'list', '--porcelain']);
    expect(fake.raw).toHaveBeenNthCalledWith(2, ['rev-parse', '--verify', 'refs/heads/main']);
    expect(fake.raw).toHaveBeenNthCalledWith(3, ['update-ref', '-m', 'message', 'refs/heads/main', 'commit-current', 'parent-current']);
    expect(fake.raw).toHaveBeenNthCalledWith(4, ['--literal-pathspecs', 'add', '-A', '--', 'a']);
  });

  it('rejects commits to a branch checked out in another worktree', async () => {
    const fake = fakeGit(['worktree /other\nbranch refs/heads/main\n']);
    const git = new Git('/repository', fake.client);

    await expect(git.commitToBranch({ branch: 'main', files: ['a'], message: 'message' })).rejects.toThrow('Branch main is checked out in another worktree');
    expect(fake.raw).toHaveBeenCalledTimes(1);
  });

  it('rejects empty branch commit file lists', async () => {
    const fake = fakeGit();
    const git = new Git('/repository', fake.client);

    await expect(git.commitToBranch({ branch: 'main', files: [], message: 'message' })).rejects.toThrow('No files specified');
    expect(fake.raw).not.toHaveBeenCalled();
  });

  it('rejects an empty branch name', async () => {
    const fake = fakeGit();
    const git = new Git('/repository', fake.client);

    await expect(git.commitToBranch({ branch: '', files: ['a'], message: 'message' })).rejects.toThrow('Branch is required');
    expect(fake.raw).not.toHaveBeenCalled();
  });

  it('cleans the temporary index when isolated client setup fails', async () => {
    const fake = fakeGit(['', 'parent-setup']);
    const before = new Set((await readdir(tmpdir())).filter((entry) => entry.startsWith('git-index-')));
    const git = new Git('/repository', fake.client, () => {
      throw new Error('isolated client failed');
    });

    await expect(git.commitToBranch({ branch: 'feature/setup', files: ['a'], message: 'message' })).rejects.toThrow('isolated client failed');
    const after = (await readdir(tmpdir())).filter((entry) => entry.startsWith('git-index-') && !before.has(entry));
    expect(after).toEqual([]);
  });

  it('propagates branch update failures after constructing a commit', async () => {
    const fake = fakeGit(['', 'parent-4']);
    fake.isolatedRaw.mockResolvedValueOnce('').mockResolvedValueOnce('').mockResolvedValueOnce('tree-4\n').mockResolvedValueOnce('commit-4\n');
    fake.raw.mockRejectedValueOnce(new Error('compare-and-swap failed'));
    const git = new Git('/repository', fake.client, () => fake.isolated);

    await expect(git.commitToBranch({ branch: 'feature/cas', files: ['a'], message: 'message' })).rejects.toThrow('compare-and-swap failed');
  });

  it('commits additions to a real non-checked-out branch', async () => {
    const repository = await temporaryRepository();
    await writeFile(join(repository.path, 'docs.txt'), 'new content\n');
    const commit = await Git.fromRepository(repository.path).commitToBranch({
      branch: 'target',
      files: ['docs.txt'],
      message: 'Add docs',
    });

    await expect(gitCommand(repository.path, ['rev-parse', 'target'])).resolves.toBe(commit);
    await expect(gitCommand(repository.path, ['show', 'target:docs.txt'])).resolves.toBe('new content');
  });

  it('falls back to configured Git identity when identity environment variables are empty', async () => {
    const repository = await temporaryRepository();
    await writeFile(join(repository.path, 'docs.txt'), 'new content\n');
    const identityVariables = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;
    const previousValues = Object.fromEntries(identityVariables.map((variable) => [variable, process.env[variable]]));

    try {
      for (const variable of identityVariables) process.env[variable] = '';
      const commit = await Git.fromRepository(repository.path).commitToBranch({
        branch: 'target',
        files: ['docs.txt'],
        message: 'Add docs',
      });

      await expect(gitCommand(repository.path, ['show', '-s', '--format=%an <%ae>', commit])).resolves.toBe('git library tests <git-library-tests@example.invalid>');
    } finally {
      for (const variable of identityVariables) {
        const previous = previousValues[variable];
        if (previous === undefined) delete process.env[variable];
        else process.env[variable] = previous;
      }
    }
  });

  it('commits additions to the currently checked-out branch without staging unrelated changes', async () => {
    const repository = await temporaryRepository();
    await gitCommand(repository.path, ['switch', '--quiet', 'master']);
    await writeFile(join(repository.path, 'docs.txt'), 'new content\n');
    await writeFile(join(repository.path, 'unrelated.txt'), 'unrelated\n');
    await writeFile(join(repository.path, 'README.md'), 'unrelated tracked change\n');

    const commit = await Git.fromRepository(repository.path).commitToBranch({
      branch: 'master',
      files: ['docs.txt'],
      message: 'Add docs',
    });

    await expect(gitCommand(repository.path, ['rev-parse', 'HEAD'])).resolves.toBe(commit);
    await expect(gitCommand(repository.path, ['show', 'HEAD:docs.txt'])).resolves.toBe('new content');
    await expect(gitCommand(repository.path, ['status', '--short'])).resolves.toBe('M README.md\n?? unrelated.txt');
  });

  it('publishes additions-only changes inside a parameterized scope', async () => {
    const fake = fakeGit(['', 'A\0docs/a.md\0', '', 'commit-2']);
    const git = new Git('/repository', fake.client);

    await expect(git.commitScopedAdditions({
      targetRef: 'refs/heads/main',
      parent: 'parent-2',
      tree: 'tree-2',
      existingPath: 'docs/new',
      allowedPathPrefix: 'docs',
      message: 'Add scoped docs',
    })).resolves.toBe('commit-2');
    expect(fake.raw).toHaveBeenCalledWith(['commit-tree', 'tree-2', '-p', 'parent-2', '-m', 'Add scoped docs']);
    expect(fake.raw).toHaveBeenLastCalledWith(['update-ref', '-m', 'Add scoped docs', 'refs/heads/main', 'commit-2', 'parent-2']);
  });

  it('rejects a checked-out scoped target before publishing', async () => {
    const fake = fakeGit(['', 'A\0docs/a.md\0', 'worktree /repository\nbranch refs/heads/main\n']);
    const git = new Git('/repository', fake.client);

    await expect(git.commitScopedAdditions({
      targetRef: 'refs/heads/main',
      parent: 'parent-checked-out',
      tree: 'tree-checked-out',
      existingPath: 'docs/new',
      allowedPathPrefix: 'docs',
      message: 'message',
    })).rejects.toThrow('Branch refs/heads/main is checked out');
  });

  it('commits additions to a real scoped tree', async () => {
    const repository = await temporaryRepository();
    await mkdir(join(repository.path, 'docs'));
    await writeFile(join(repository.path, 'docs', 'scoped.txt'), 'scoped content\n');
    await gitCommand(repository.path, ['add', '--', 'docs/scoped.txt']);
    const tree = await gitCommand(repository.path, ['write-tree']);
    await gitCommand(repository.path, ['reset', '--quiet']);

    const commit = await Git.fromRepository(repository.path).commitScopedAdditions({
      targetRef: 'refs/heads/target',
      parent: repository.parent,
      tree,
      existingPath: 'docs/new',
      allowedPathPrefix: 'docs',
      message: 'Add scoped file',
    });

    await expect(gitCommand(repository.path, ['rev-parse', 'target'])).resolves.toBe(commit);
    await expect(gitCommand(repository.path, ['show', 'target:docs/scoped.txt'])).resolves.toBe('scoped content');
  });

  it.each([
    ['target ref', { targetRef: '' }, 'Target ref is required'],
    ['parent', { parent: '' }, 'Parent commit is required'],
    ['tree', { tree: '' }, 'Tree is required'],
    ['existing path', { existingPath: '' }, 'Existing path is required'],
    ['allowed prefix', { allowedPathPrefix: '' }, 'Allowed path prefix is required'],
  ] as const)('rejects missing scoped-commit option: %s', async (_name, override, message) => {
    const fake = fakeGit();
    const git = new Git('/repository', fake.client);
    const options = {
      targetRef: 'refs/heads/main',
      parent: 'parent',
      tree: 'tree',
      existingPath: 'docs/new',
      allowedPathPrefix: 'docs',
      message: 'message',
      ...override,
    };

    await expect(git.commitScopedAdditions(options)).rejects.toThrow(message);
    expect(fake.raw).not.toHaveBeenCalled();
  });

  it.each([
    ['existing paths', ['existing-entry'], 'Path already exists: docs/new'],
    ['empty diffs', ['', ''], 'Empty commit prohibited'],
    ['malformed diffs', ['', 'A\0'], 'Unexpected diff format'],
    ['non-additive diffs', ['', 'M\0docs/a.md\0'], 'Non-additive change prohibited: M docs/a.md'],
    ['out-of-scope diffs', ['', 'A\0other/a.md\0'], 'Change outside allowed path: other/a.md'],
  ] as const)('rejects %s', async (_name, rawResults, message) => {
    const fake = fakeGit(rawResults);
    const git = new Git('/repository', fake.client);

    await expect(git.commitScopedAdditions({
      targetRef: 'refs/heads/main',
      parent: 'parent-3',
      tree: 'tree-3',
      existingPath: 'docs/new',
      allowedPathPrefix: 'docs/new',
      message: 'message',
    })).rejects.toThrow(message);
  });
});