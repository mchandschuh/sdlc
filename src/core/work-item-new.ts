import { lstat, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';

const MASTER_REF = 'refs/heads/master';
const WORK_ITEM_DIRECTORY = /^WI-(\d{4})$/u;
const REQUEST_PATH = 'work-item-request.md';
const MAX_WORK_ITEM_NUMBER = 9999;

export const WORK_ITEM_NEW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-new/v1';

export interface WorkItemNewReport {
  readonly schema: typeof WORK_ITEM_NEW_SCHEMA;
  readonly workItemId: string;
  readonly requestPath: string;
  readonly commit: string;
  readonly message: string;
}

function titleValue(value: string): string {
  const title = value.trim();
  if (title.length === 0) throw new DiscoveryError('--title requires a non-empty title.');
  if (/\r|\n/u.test(title)) throw new DiscoveryError('--title must be a single line.');
  return title;
}

async function requestContent(value: string | undefined): Promise<string> {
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

async function removeGeneratedRequest(directory: string, requestPath: string): Promise<void> {
  await rm(requestPath, { force: true });
  try {
    await rmdir(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
  }
}

export async function createWorkItemNew(
  repositoryRoot: string,
  title: string,
  request?: string,
): Promise<WorkItemNewReport> {
  const normalizedTitle = titleValue(title);
  const content = await requestContent(request);
  const markdown = `# ${normalizedTitle}\n\n${content}`;

  const workItemId = await nextWorkItemId(repositoryRoot);
  await assertWorkItemDirectoryIsNew(repositoryRoot, workItemId);

  const workItemDirectory = resolve(repositoryRoot, '.docs/work-items', workItemId);
  const requestPath = `.docs/work-items/${workItemId}/${REQUEST_PATH}`;
  const fullRequestPath = join(workItemDirectory, REQUEST_PATH);
  const message = `${workItemId}: work-item new: ${normalizedTitle}`;

  await mkdir(workItemDirectory, { recursive: true });
  await writeFile(fullRequestPath, markdown, 'utf8');
  try {
    const commit = await Git.fromRepository(repositoryRoot).commitToBranch({
      branch: 'master',
      files: [requestPath],
      message,
    });
    return { schema: WORK_ITEM_NEW_SCHEMA, workItemId, requestPath, commit, message };
  } catch (error) {
    await removeGeneratedRequest(workItemDirectory, fullRequestPath);
    throw error;
  }
}