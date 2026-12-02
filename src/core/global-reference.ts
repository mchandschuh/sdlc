import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { taskEntityKind, taskOwnedParts } from './identifier.js';

const execFileAsync = promisify(execFile);

/**
 * Origin URLs already read in this process, by repository root ('' when the repository has no
 * origin). Every reference resolution reads the origin of its repository, so in-process callers
 * that resolve many references would otherwise start the same Git process again for each one. An
 * origin changed later in the same process is therefore not seen; a new process reads it again,
 * because nothing persists beyond the process. Only answers Git gave are kept: a lookup that
 * failed for another reason than an unset origin is removed and read again by the next call.
 */
const repositoryOrigins = new Map<string, Promise<string>>();

/**
 * Git variables that point a Git process at a repository, index, or object store: every name
 * `git rev-parse --local-env-vars` prints, plus GIT_INTERNAL_SUPER_PREFIX and GIT_NAMESPACE, the same set
 * src/core/foreign-work-items.ts removes. A Git hook exports some of them, for example GIT_DIR in a linked
 * worktree, and they would make `git -C <root> config` read the hook's repository instead of the one at `root`.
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

/** The process environment without the repository-locating Git variables, read when the command starts. */
function originLookupEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  return environment;
}

function repositoryOrigin(repositoryRoot: string): Promise<string> {
  const cached = repositoryOrigins.get(repositoryRoot);
  if (cached !== undefined) return cached;
  const pending: Promise<string> = execFileAsync('git', ['-C', repositoryRoot, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', env: originLookupEnvironment() })
    .then((result) => result.stdout.trim())
    .catch((error: { code?: unknown }) => {
      // `git config --get` exits 1 when the key is not set; any other failure is not an answer.
      if (error.code !== 1 && repositoryOrigins.get(repositoryRoot) === pending) repositoryOrigins.delete(repositoryRoot);
      return '';
    });
  repositoryOrigins.set(repositoryRoot, pending);
  return pending;
}

export async function repositoryIdentifier(repositoryRoot: string): Promise<string> {
  const origin = await repositoryOrigin(repositoryRoot);
  if (origin) {
    const normalized = origin
      .replace(/^[a-z]+:\/\//u, '')
      .replace(/^git@/u, '')
      .replace(/^[^:]+:/u, (prefix) => prefix.slice(0, -1) + '/')
      .replace(/\.git$/u, '')
      .replace(/^\/+|\/+$/gu, '');
    if (normalized) return normalized;
  }
  return `local/${basename(repositoryRoot)}`;
}

function encoded(value: string): string {
  return encodeURIComponent(value);
}

function taskUidFromDocument(document: { readonly repositoryPath: string; readonly value: unknown }): string | undefined {
  const object = document.value && typeof document.value === 'object' && !Array.isArray(document.value)
    ? document.value as Record<string, unknown>
    : undefined;
  return typeof object?.taskUid === 'string' ? object.taskUid : undefined;
}

function workItemIdFromReference(ref: string): string | undefined {
  return /^([A-Z]{1,10}-[0-9]+)/u.exec(ref)?.[1];
}

function globalTaskReference(repository: string, taskUid: string, kind: string, id: string): string {
  return `sdlc://repo/${encoded(repository)}/${taskUid}#${kind}/${id}`;
}

export function globalResourceId(
  repository: string,
  ref: string,
  document: { readonly repositoryPath: string; readonly value: unknown },
  data: unknown,
): string {
  if (ref.startsWith('sdlc://repo/')) return ref;
  const taskUid = taskUidFromDocument(document);
  if (taskUid) {
    if (ref === taskUid) return globalTaskReference(repository, taskUid, 'task', taskUid);
    const id = data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).id === 'string'
      ? (data as Record<string, unknown>).id as string
      : taskOwnedParts(ref)?.localId;
    const taskId = id ?? ref.split('/').at(-1) ?? ref;
    return globalTaskReference(repository, taskUid, taskEntityKind(taskId), taskId);
  }

  const workItemId = workItemIdFromReference(ref) ?? (data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).workItemId === 'string'
    ? (data as Record<string, unknown>).workItemId as string
    : undefined);
  if (!workItemId) return `sdlc://repo/${encoded(repository)}/${encoded(document.repositoryPath)}%23entity/${encoded(ref)}`;

  const id = data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).id === 'string'
    ? (data as Record<string, unknown>).id as string
    : workItemId;
  const kind = id === workItemId ? 'work-item' : id.includes('_AC_') ? 'acceptance-criterion' : 'requirement';
  return `sdlc://repo/${encoded(repository)}/${workItemId}#work-item.json%23${kind}/${id}`;
}