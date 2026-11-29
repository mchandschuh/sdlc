import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type RepositoryRootErrorCode =
  | 'REPOSITORY_ROOT_PATH_INVALID'
  | 'REPOSITORY_ROOT_NOT_FOUND'
  | 'REPOSITORY_ROOT_GIT_FAILED';

export class RepositoryRootError extends Error {
  constructor(
    readonly code: RepositoryRootErrorCode,
    message: string,
    readonly startingPath?: string,
  ) {
    super(message);
    this.name = 'RepositoryRootError';
  }
}

export interface RepositoryRootResolution {
  readonly repositoryRoot: string;
  readonly startingPath: string;
  readonly gitDirectory: string;
}

export interface RepositoryRootResolutionOptions {
  readonly startingPath?: string;
}

async function existingStartingPath(requestedPath: string): Promise<string> {
  const fullPath = resolve(requestedPath);
  let metadata;
  try {
    metadata = await stat(fullPath);
  } catch {
    throw new RepositoryRootError('REPOSITORY_ROOT_PATH_INVALID', `Path not found: ${requestedPath}`, requestedPath);
  }
  return metadata.isDirectory() ? fullPath : dirname(fullPath);
}

async function gitValue(startingPath: string, args: readonly string[]): Promise<string> {
  try {
    const result = await execFileAsync('git', ['-C', startingPath, ...args], { encoding: 'utf8' });
    return result.stdout.trim();
  } catch (error) {
    const details = `${(error as { stdout?: string }).stdout ?? ''}${(error as { stderr?: string }).stderr ?? ''}`.trim();
    throw new RepositoryRootError(
      'REPOSITORY_ROOT_GIT_FAILED',
      details || `Git could not resolve a repository from path: ${startingPath}`,
      startingPath,
    );
  }
}

interface RepositoryIdentity {
  readonly repositoryRoot: string;
  readonly gitDirectory: string;
}

/** `git rev-parse --show-toplevel` failed: the starting directory is not inside a Git work tree. */
class RepositoryNotFound {
  constructor(readonly cause: unknown) {}
}

/**
 * Repositories already resolved in this process, by starting directory. Every CLI reference and
 * stat call resolves the repository it runs in, so in-process callers that issue many calls would
 * otherwise start the same two Git processes again for every call. Only successful lookups stay in
 * the map: a failed lookup is removed, so a directory that later becomes a repository is resolved
 * again. Nothing persists beyond the process.
 */
const resolvedRepositories = new Map<string, Promise<RepositoryIdentity>>();

async function lookUpRepository(startingPath: string): Promise<RepositoryIdentity> {
  let repositoryRoot: string;
  try {
    repositoryRoot = resolve(await gitValue(startingPath, ['rev-parse', '--show-toplevel']));
  } catch (error) {
    throw new RepositoryNotFound(error);
  }
  const gitDirectory = resolve(await gitValue(startingPath, ['rev-parse', '--absolute-git-dir']));
  return { repositoryRoot, gitDirectory };
}

async function cachedIdentityIsCurrent(pending: Promise<RepositoryIdentity>): Promise<boolean> {
  const identity = await pending.catch(() => undefined);
  if (identity === undefined) return false;
  // A repository removed since it was resolved is resolved again, and then fails as before.
  return stat(identity.gitDirectory).then(() => true, () => false);
}

function repositoryIdentity(startingPath: string): Promise<RepositoryIdentity> {
  const pending = lookUpRepository(startingPath);
  resolvedRepositories.set(startingPath, pending);
  pending.catch(() => {
    if (resolvedRepositories.get(startingPath) === pending) resolvedRepositories.delete(startingPath);
  });
  return pending;
}

export async function resolveRepositoryRoot(
  options: RepositoryRootResolutionOptions = {},
): Promise<RepositoryRootResolution> {
  const requestedPath = options.startingPath ?? process.cwd();
  const startingPath = await existingStartingPath(requestedPath);
  const cached = resolvedRepositories.get(startingPath);
  const pending = cached !== undefined && await cachedIdentityIsCurrent(cached) ? cached : repositoryIdentity(startingPath);
  let identity: RepositoryIdentity;
  try {
    identity = await pending;
  } catch (error) {
    if (error instanceof RepositoryNotFound) {
      if (error.cause instanceof RepositoryRootError && error.cause.code === 'REPOSITORY_ROOT_GIT_FAILED') {
        throw new RepositoryRootError(
          'REPOSITORY_ROOT_NOT_FOUND',
          `No Git repository found from path: ${requestedPath}`,
          requestedPath,
        );
      }
      throw error.cause;
    }
    throw error;
  }
  return { repositoryRoot: identity.repositoryRoot, startingPath, gitDirectory: identity.gitDirectory };
}