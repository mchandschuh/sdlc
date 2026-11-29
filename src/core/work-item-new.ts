import { lstat, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import {
  DEFAULT_REQUEST_PRIORITY,
  REQUEST_PRIORITIES,
  formatRequestDocument,
  isRequestPriority,
  type RequestPriority,
} from './work-item-request.js';

const TARGET_BRANCH = 'master';
const MASTER_REF = `refs/heads/${TARGET_BRANCH}`;
const WORK_ITEM_DIRECTORY = /^WI-(\d{4})$/u;
const REQUEST_PATH = 'work-item-request.md';
const MAX_WORK_ITEM_NUMBER = 9999;
const GIT_IDENTITY_FAILURE = /identity unknown|empty ident name|unable to auto-detect email address|auto-detection is disabled/iu;

export const WORK_ITEM_NEW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-new/v1';

export interface WorkItemNewReport {
  readonly schema: typeof WORK_ITEM_NEW_SCHEMA;
  readonly workItemId: string;
  readonly requestPath: string;
  readonly commit: string;
  readonly message: string;
}

/** Trim a `--title` value and require one non-empty line. */
export function titleValue(value: string): string {
  const title = value.trim();
  if (title.length === 0) throw new DiscoveryError('--title requires a non-empty title.');
  if (/\r|\n/u.test(title)) throw new DiscoveryError('--title must be a single line.');
  return title;
}

/** The request priority: `medium` when none is given, otherwise exactly one of REQUEST_PRIORITIES. */
export function priorityValue(value: string | undefined): RequestPriority {
  if (value === undefined) return DEFAULT_REQUEST_PRIORITY;
  if (!isRequestPriority(value)) throw new DiscoveryError(`--priority must be one of ${REQUEST_PRIORITIES.join(', ')}.`);
  return value;
}

/**
 * Resolve a `--request` value: the bytes of a regular file it names, otherwise the inline
 * content itself. An empty or whitespace-only value is rejected.
 */
export async function requestContent(value: string | undefined): Promise<string> {
  if (value === undefined) return '';
  if (value.trim().length === 0) throw new DiscoveryError('--request requires a non-empty request when supplied.');
  try {
    const metadata = await lstat(value);
    if (!metadata.isFile()) throw new DiscoveryError(`Request path is not a file: ${value}`);
    return await readFile(value, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG') return value;
    throw error;
  }
}

async function nextWorkItemId(repositoryRoot: string): Promise<string> {
  const directories = await Git.fromRepository(repositoryRoot).listDirectories({
    ref: MASTER_REF,
    directory: '.docs/work-items/',
    pattern: WORK_ITEM_DIRECTORY,
    order: 'asc',
  });
  const numbers = directories
    .map((directory) => Number(WORK_ITEM_DIRECTORY.exec(directory)?.[1]))
    .filter((number): number is number => Number.isSafeInteger(number));
  const next = (numbers.length === 0 ? 0 : Math.max(...numbers)) + 1;
  if (next > MAX_WORK_ITEM_NUMBER) throw new DiscoveryError('No available four-digit work-item identifier remains.');
  return `WI-${String(next).padStart(4, '0')}`;
}

async function assertWorkItemDirectoryIsNew(repositoryRoot: string, workItemId: string): Promise<void> {
  const directory = resolve(repositoryRoot, '.docs/work-items', workItemId);
  try {
    await lstat(directory);
    throw new DiscoveryError(`Work-item directory already exists: ${workItemId}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Remove the generated request file and every directory this run created for it,
 * stopping at the first directory that is not empty.
 */
export async function removeGeneratedRequest(
  requestPath: string,
  workItemDirectory: string,
  createdDirectory: string | undefined,
): Promise<void> {
  await rm(requestPath, { force: true });
  if (createdDirectory === undefined) return;
  for (let directory = workItemDirectory; ; directory = dirname(directory)) {
    try {
      await rmdir(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return;
      if (code !== 'ENOENT') throw error;
    }
    if (directory === createdDirectory || dirname(directory) === directory) return;
  }
}

/**
 * Map a master commit failure to one actionable line prefixed
 * `Unable to commit the <id> <subject> to master`.
 */
export function commitFailure(workItemId: string, error: unknown, subject = 'request'): DiscoveryError {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = `Unable to commit the ${workItemId} ${subject} to ${TARGET_BRANCH}`;
  if (GIT_IDENTITY_FAILURE.test(message)) {
    return new DiscoveryError(
      `${prefix}: Git user identity is not configured; set it with \`git config user.name "<name>"\` and \`git config user.email "<email>"\`.`,
    );
  }
  const detail = message.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1) ?? 'unknown Git error';
  return new DiscoveryError(`${prefix}: ${detail}`);
}

export async function createWorkItemNew(
  repositoryRoot: string,
  title: string,
  request?: string,
  priority?: string,
): Promise<WorkItemNewReport> {
  const normalizedTitle = titleValue(title);
  const requestPriority = priorityValue(priority);
  const content = await requestContent(request);
  const markdown = formatRequestDocument(normalizedTitle, requestPriority, content);

  const workItemId = await nextWorkItemId(repositoryRoot);
  await assertWorkItemDirectoryIsNew(repositoryRoot, workItemId);

  const workItemDirectory = resolve(repositoryRoot, '.docs/work-items', workItemId);
  const requestPath = `.docs/work-items/${workItemId}/${REQUEST_PATH}`;
  const fullRequestPath = join(workItemDirectory, REQUEST_PATH);
  const message = `${workItemId}: request: ${normalizedTitle}`;

  const createdDirectory = await mkdir(workItemDirectory, { recursive: true });
  await writeFile(fullRequestPath, markdown, 'utf8');
  const git = Git.fromRepository(repositoryRoot);
  let commit: string;
  try {
    commit = await git.commitToBranch({ branch: TARGET_BRANCH, files: [requestPath], message });
  } catch (error) {
    await removeGeneratedRequest(fullRequestPath, workItemDirectory, createdDirectory);
    throw commitFailure(workItemId, error);
  }
  // The request now lives on master; only a master worktree keeps the generated copy.
  if (!(await git.isCheckedOutHere(TARGET_BRANCH))) {
    await removeGeneratedRequest(fullRequestPath, workItemDirectory, createdDirectory);
  }
  return { schema: WORK_ITEM_NEW_SCHEMA, workItemId, requestPath, commit, message };
}
