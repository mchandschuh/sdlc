/**
 * Read-only data selection from one explicitly identified work-item or task record.
 *
 * Each read opens only the selected document: `.docs/work-items/<id>/work-item.json` for a work
 * item, and for a task its work item's work-item.json (for stepsPath) plus the single step file
 * named `<task-id>-*`. Sibling records are never parsed, a malformed selected document is a
 * finding naming that document, and nothing is written.
 */
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import YAML from 'yaml';
import { DiscoveryError } from './discovery.js';
import { parseDataPath, selectDataSegments } from './data-path.js';

export const CLI_DATA_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-data/v1' as const;

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const TASK_ID = /^[A-Z]{1,10}-[0-9]+-[0-9]{8}$/u;
const TASK_FILE_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);
/** The task-object properties a task data path may start with. */
const TASK_PATH_ROOTS = new Set(['intent', 'result']);

export type DataRecordType = 'work-item' | 'task';
export type DataSourceFormat = 'json' | 'yaml';

export interface DataSource {
  readonly repositoryPath: string;
  readonly format: DataSourceFormat;
}

/** The `sdlc-cli-data/v1` response. `data` is present exactly when `valid` is true. */
export interface DataResponse {
  readonly schema: typeof CLI_DATA_SCHEMA;
  readonly valid: boolean;
  readonly recordType: DataRecordType;
  readonly recordId: string;
  readonly path: string;
  readonly source: DataSource | null;
  readonly data?: unknown;
  readonly findings: readonly string[];
}

type LoadedRecord =
  | { readonly loaded: true; readonly source: DataSource; readonly document: Record<string, unknown> }
  | { readonly loaded: false; readonly source: DataSource | null; readonly finding: string };

/** Reject a malformed work-item identifier before any file is read. */
export function assertWorkItemId(value: string): void {
  if (!WORK_ITEM_ID.test(value)) throw new DiscoveryError(`Invalid work-item identifier: ${value}`);
}

/** Reject a malformed task identifier before any file is read. */
export function assertTaskId(value: string): void {
  if (!TASK_ID.test(value)) throw new DiscoveryError(`Invalid task identifier: ${value}`);
}

function repositoryPath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

/** Resolve a repository-relative path, or return undefined when it would leave the repository. */
function contained(root: string, path: string): string | undefined {
  const candidate = resolve(root, path);
  const remainder = relative(root, candidate);
  if (remainder === '' || remainder === '..' || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) return undefined;
  return candidate;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadWorkItem(root: string, workItemId: string): Promise<LoadedRecord> {
  const directory = `.docs/work-items/${workItemId}`;
  const recordPath = `${directory}/work-item.json`;
  const absolute = contained(root, recordPath);
  if (!absolute) return { loaded: false, source: null, finding: `Work-item path escapes the repository: ${recordPath}` };
  const source: DataSource = { repositoryPath: recordPath, format: 'json' };
  if (!existsSync(absolute)) {
    if (existsSync(resolve(root, directory, 'work-item-request.md'))) {
      return { loaded: false, source: null, finding: `Work item ${workItemId} is not qualified: ${recordPath} does not exist (only work-item-request.md).` };
    }
    return { loaded: false, source: null, finding: `Work item not found: ${workItemId}` };
  }
  let document: unknown;
  try {
    document = JSON.parse(await readFile(absolute, 'utf8'));
  } catch (error) {
    return { loaded: false, source, finding: `Unable to parse ${recordPath}: ${errorMessage(error)}` };
  }
  if (!isPlainObject(document)) return { loaded: false, source, finding: `Invalid work-item record ${recordPath}: the document is not a JSON object.` };
  if (document.workItemId !== workItemId) {
    return { loaded: false, source, finding: `Invalid work-item record ${recordPath}: workItemId is not ${workItemId}.` };
  }
  return { loaded: true, source, document };
}

function parseTaskDocument(text: string): unknown {
  const documents = YAML.parseAllDocuments(text, { version: '1.2', uniqueKeys: true });
  if (!Array.isArray(documents)) throw new Error('the file is empty.');
  if (documents.length !== 1) throw new Error(`expected one document, found ${documents.length}.`);
  const [document] = documents;
  if (document!.errors.length > 0) throw new Error(document!.errors.map((error) => error.message).join('; '));
  return document!.toJSON();
}

async function loadTask(root: string, taskId: string): Promise<LoadedRecord> {
  const workItemId = taskId.slice(0, taskId.lastIndexOf('-'));
  const workItem = await loadWorkItem(root, workItemId);
  if (!workItem.loaded) return { loaded: false, source: null, finding: workItem.finding };
  const stepsPath = workItem.document.stepsPath;
  const workItemPath = workItem.source.repositoryPath;
  if (typeof stepsPath !== 'string' || !stepsPath.endsWith('/')) {
    return { loaded: false, source: null, finding: `Work item ${workItemId} has no valid stepsPath in ${workItemPath}.` };
  }
  const stepsDirectory = contained(root, stepsPath);
  if (!stepsDirectory) return { loaded: false, source: null, finding: `stepsPath of ${workItemPath} escapes the repository: ${stepsPath}` };
  if (!existsSync(stepsDirectory)) return { loaded: false, source: null, finding: `Task not found: ${taskId}` };

  const candidates = (await readdir(stepsDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.startsWith(`${taskId}-`) && TASK_FILE_EXTENSIONS.has(extname(entry.name)))
    .map((entry) => repositoryPath(root, resolve(stepsDirectory, entry.name)))
    .sort();
  if (candidates.length === 0) return { loaded: false, source: null, finding: `Task not found: ${taskId}` };
  if (candidates.length > 1) return { loaded: false, source: null, finding: `Ambiguous task ${taskId}: more than one record file: ${candidates.join(', ')}` };

  const taskPath = candidates[0]!;
  const source: DataSource = { repositoryPath: taskPath, format: extname(taskPath) === '.json' ? 'json' : 'yaml' };
  let document: unknown;
  try {
    document = parseTaskDocument(await readFile(resolve(root, taskPath), 'utf8'));
  } catch (error) {
    return { loaded: false, source, finding: `Unable to parse ${taskPath}: ${errorMessage(error)}` };
  }
  if (!isPlainObject(document)) return { loaded: false, source, finding: `Invalid task record ${taskPath}: the document is not an object.` };
  if (document.taskUid !== taskId) return { loaded: false, source, finding: `Invalid task record ${taskPath}: taskUid is not ${taskId}.` };
  if (!isPlainObject(document.task)) return { loaded: false, source, finding: `Invalid task record ${taskPath}: the envelope has no task object.` };
  return { loaded: true, source, document };
}

function failure(recordType: DataRecordType, recordId: string, path: string, source: DataSource | null, finding: string): DataResponse {
  return { schema: CLI_DATA_SCHEMA, valid: false, recordType, recordId, path, source, findings: [finding] };
}

function success(recordType: DataRecordType, recordId: string, path: string, source: DataSource, data: unknown): DataResponse {
  return { schema: CLI_DATA_SCHEMA, valid: true, recordType, recordId, path, source, data, findings: [] };
}

/** Select `path` from the selected work-item.json. The path is vetted before any file is read. */
export async function readWorkItemData(repositoryRoot: string, workItemId: string, path: string): Promise<DataResponse> {
  assertWorkItemId(workItemId);
  const parsed = parseDataPath(path);
  if (!parsed.valid) return failure('work-item', workItemId, path, null, parsed.finding.message);
  const record = await loadWorkItem(resolve(repositoryRoot), workItemId);
  if (!record.loaded) return failure('work-item', workItemId, path, record.source, record.finding);
  const selection = selectDataSegments(record.document, parsed);
  if (!selection.found) return failure('work-item', workItemId, path, record.source, selection.finding.message);
  return success('work-item', workItemId, path, record.source, selection.value);
}

/**
 * Select `path` from the selected task. The path is evaluated against the envelope's `task`
 * object and its first segment must be `intent` or `result`; it is vetted before any file is read.
 */
export async function readTaskData(repositoryRoot: string, taskId: string, path: string): Promise<DataResponse> {
  assertTaskId(taskId);
  const parsed = parseDataPath(path);
  if (!parsed.valid) return failure('task', taskId, path, null, parsed.finding.message);
  if (!TASK_PATH_ROOTS.has(parsed.segments[0]!)) {
    return failure('task', taskId, path, null, `Task data path "${path}" must begin with /intent or /result; it is evaluated against the task object of the envelope.`);
  }
  const record = await loadTask(resolve(repositoryRoot), taskId);
  if (!record.loaded) return failure('task', taskId, path, record.source, record.finding);
  const selection = selectDataSegments(record.document.task, parsed);
  if (!selection.found) return failure('task', taskId, path, record.source, selection.finding.message);
  return success('task', taskId, path, record.source, selection.value);
}
