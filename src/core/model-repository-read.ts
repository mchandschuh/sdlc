import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * The host side of `context.read` of the model policy's trusted function (WI-0335): `readRepositoryText` reads one
 * repository-relative path as UTF-8 text from the Git object database at a pinned commit, never from a working tree,
 * the index or a branch name. The path is never given to Git: the trees are listed by object ID, one level at a time,
 * and each segment is matched exactly against the listed names, so no path is read as an option, a pattern or a shell
 * word. Nothing is logged. It is a rule about what this capability returns, not a sandbox: the function that calls it
 * is trusted code of the owner's account and can read files by other means.
 */

export const MODEL_READ_ERROR_CODES = ['read-path-invalid', 'read-excluded', 'read-not-regular', 'read-not-text'] as const;
export type ModelReadErrorCode = (typeof MODEL_READ_ERROR_CODES)[number];

/** Why a path is refused. The message holds the code only: never a path or any content. */
export class ModelReadError extends Error {
  constructor(readonly code: ModelReadErrorCode) {
    super(`context.read refused the path: ${code}`);
    this.name = 'ModelReadError';
  }
}

/** A full commit or object ID; a branch name or another revision is none. */
export const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const WORK_ITEMS_SEGMENTS = ['.docs', 'work-items'];
/** The largest tree listing or blob that is read; a larger one is a failure of the read, not a refusal of the path. */
const MAX_BYTES = 64 * 1024 * 1024;

const REPOSITORY_LOCATING_VARIABLES = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE'];

/** The environment of a read of the object database: nothing that points Git elsewhere, and no lazy fetch. */
export function objectReadEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment.GIT_NO_LAZY_FETCH = '1';
  return environment;
}

/** The arguments of a read of the object database of `repository`, without replacement objects. */
export const objectReadArguments = (repository: string, args: readonly string[]): string[] => ['--no-replace-objects', '-C', repository, ...args];

export interface GitTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
}

/** The entry named exactly `name` in the output of `git ls-tree -z --full-tree <tree>`, or undefined. */
export function treeEntryNamed(listing: Buffer, name: string): GitTreeEntry | undefined {
  const wanted = Buffer.from(name, 'utf8');
  for (let start = 0; start < listing.length;) {
    const terminator = listing.indexOf(0, start);
    const end = terminator < 0 ? listing.length : terminator;
    const tab = listing.indexOf(9, start);
    if (tab >= 0 && tab < end && listing.subarray(tab + 1, end).equals(wanted)) {
      const [mode, type, sha] = listing.subarray(start, tab).toString('latin1').split(' ');
      return { mode: mode!, type: type!, sha: sha! };
    }
    start = end + 1;
  }
  return undefined;
}

const run = promisify(execFile);

async function readObject(repository: string, args: readonly string[]): Promise<Buffer> {
  const { stdout } = await run('git', objectReadArguments(repository, args), { encoding: 'buffer', env: objectReadEnvironment(), maxBuffer: MAX_BYTES });
  return stdout;
}

/** Whether `path` is a canonical repository-relative path: no form that could name the same file in another way. */
function isCanonical(path: unknown): path is string {
  return typeof path === 'string' && !path.includes('\0') && !path.includes('\\') && !/^[A-Za-z]:/u.test(path)
    && path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * The text of the regular file at `path` in the commit `commit` of the repository at `repositoryRoot`, or undefined
 * when the commit has nothing there. It rejects with a `ModelReadError` for a path that is not canonical
 * (`read-path-invalid`), a record of a work item other than `workItemId` (`read-excluded`), a symbolic link or a path
 * below one, a directory or a submodule (`read-not-regular`), and a blob that holds a NUL byte or is not valid UTF-8
 * (`read-not-text`); it rejects with a plain error when Git cannot read the commit.
 */
export async function readRepositoryText(repositoryRoot: string, commit: string, workItemId: string, path: string): Promise<string | undefined> {
  if (!isCanonical(path)) throw new ModelReadError('read-path-invalid');
  const segments = path.split('/');
  if (segments.length > WORK_ITEMS_SEGMENTS.length && WORK_ITEMS_SEGMENTS.every((segment, index) => segments[index] === segment) && segments[WORK_ITEMS_SEGMENTS.length] !== workItemId) {
    throw new ModelReadError('read-excluded');
  }
  if (!FULL_OBJECT_ID.test(commit)) throw new Error('context.read needs the full ID of the pinned commit');
  let tree = commit;
  for (const [index, segment] of segments.entries()) {
    const entry = treeEntryNamed(await readObject(repositoryRoot, ['ls-tree', '-z', '--full-tree', tree]), segment);
    if (entry === undefined) return undefined;
    if (entry.mode === '120000' || entry.mode === '160000') throw new ModelReadError('read-not-regular');
    if (index < segments.length - 1) {
      // Below a regular file there is nothing: the path does not exist.
      if (entry.type !== 'tree') return undefined;
      tree = entry.sha;
      continue;
    }
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) throw new ModelReadError('read-not-regular');
    const content = await readObject(repositoryRoot, ['cat-file', 'blob', entry.sha]);
    if (content.includes(0)) throw new ModelReadError('read-not-text');
    try {
      // `ignoreBOM` keeps a byte-order mark in the text, so the text is exactly the content of the blob.
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    } catch {
      throw new ModelReadError('read-not-text');
    }
  }
  return undefined;
}
