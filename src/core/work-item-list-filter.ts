import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import YAML from 'yaml';
import type { DiscoveryReport, WorkItemSummary } from './discovery.js';
import { DEFAULT_REQUEST_PRIORITY, isRequestPriority, parseRequestDocument, REQUEST_PRIORITIES, type RequestPriority } from './work-item-request.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

/** The work-item v3 lifecycle status values, plus `written` for request-only intake entries. */
export const WORK_ITEM_LIST_STATUSES = [
  'planned',
  'accepted',
  'active',
  'blocked',
  'implemented',
  'implemented-unproven',
  'complete',
  'deferred',
  'written',
] as const;

export type WorkItemListSort = 'asc' | 'desc';

export interface WorkItemListOptions {
  readonly workItem?: string;
  readonly statuses?: readonly string[];
  /** The `--priority` values: list only the items whose priority is one of them. */
  readonly priorities?: readonly RequestPriority[];
  readonly search?: string;
  readonly sort: WorkItemListSort;
  readonly limit?: number;
}

export class WorkItemListOptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkItemListOptionError';
  }
}

/** A single-valued string option: absent, or exactly one string. Repeats and negations are rejected. */
function singleString(value: unknown, option: string): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) throw new WorkItemListOptionError(`Duplicate ${option} option.`);
  if (typeof value !== 'string') throw new WorkItemListOptionError(`${option} requires a value.`);
  return value;
}

/**
 * Validate the raw `work-item list` option values before any discovery or output. Every invalid
 * value is an error; none falls back to unfiltered output.
 */
export function parseWorkItemListOptions(raw: {
  readonly workItem?: unknown;
  readonly status?: unknown;
  readonly priority?: unknown;
  readonly search?: unknown;
  readonly sort?: unknown;
  readonly limit?: unknown;
}): WorkItemListOptions {
  const workItem = singleString(raw.workItem, '--work-item');
  if (workItem !== undefined && !WORK_ITEM_ID.test(workItem)) throw new WorkItemListOptionError(`Invalid work-item ID for --work-item: ${workItem}`);

  const limitText = singleString(raw.limit, '--limit');
  let limit: number | undefined;
  if (limitText !== undefined) {
    if (!/^[0-9]+$/u.test(limitText) || Number(limitText) < 1) {
      throw new WorkItemListOptionError(`--limit requires a positive integer: ${limitText === '' ? '(empty)' : limitText}`);
    }
    limit = Number(limitText);
  }

  let statuses: string[] | undefined;
  if (raw.status !== undefined) {
    const values = Array.isArray(raw.status) ? raw.status : [raw.status];
    statuses = [];
    for (const value of values) {
      if (typeof value !== 'string') throw new WorkItemListOptionError('--status requires a value.');
      if (!(WORK_ITEM_LIST_STATUSES as readonly string[]).includes(value)) {
        throw new WorkItemListOptionError(`Unknown --status value: ${value === '' ? '(empty)' : value}. Accepted values: ${WORK_ITEM_LIST_STATUSES.join(', ')}.`);
      }
      statuses.push(value);
    }
  }

  let priorities: RequestPriority[] | undefined;
  if (raw.priority !== undefined) {
    const values = Array.isArray(raw.priority) ? raw.priority : [raw.priority];
    priorities = [];
    for (const value of values) {
      if (typeof value !== 'string') throw new WorkItemListOptionError('--priority requires a value.');
      if (!isRequestPriority(value)) {
        throw new WorkItemListOptionError(`Unknown --priority value: ${value === '' ? '(empty)' : value}. Accepted values: ${REQUEST_PRIORITIES.join(', ')}.`);
      }
      priorities.push(value);
    }
  }

  const search = singleString(raw.search, '--search');
  if (search === '') throw new WorkItemListOptionError('--search requires a non-empty value.');

  const sortText = singleString(raw.sort, '--sort');
  if (sortText !== undefined && sortText !== 'asc' && sortText !== 'desc') {
    throw new WorkItemListOptionError(`--sort must be asc or desc: ${sortText === '' ? '(empty)' : sortText}`);
  }

  return {
    ...(workItem === undefined ? {} : { workItem }),
    ...(statuses === undefined ? {} : { statuses }),
    ...(priorities === undefined ? {} : { priorities }),
    ...(search === undefined ? {} : { search }),
    sort: sortText ?? 'asc',
    ...(limit === undefined ? {} : { limit }),
  };
}

function compareIdentifiers(left: WorkItemSummary, right: WorkItemSummary): number {
  return left.workItemId.localeCompare(right.workItemId, undefined, { numeric: true });
}

/**
 * The leaf values of a parsed JSON value, nested ones included, without its property names: a string as
 * it is, a number, boolean, or null as String() gives it.
 */
function jsonValues(value: unknown, values: string[]): string[] {
  if (Array.isArray(value)) {
    for (const item of value) jsonValues(item, values);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) jsonValues(item, values);
  } else {
    values.push(String(value));
  }
  return values;
}

/**
 * The scalar values of a YAML node, nested ones included, without its mapping keys. A scalar that is
 * not a string is searched as written in the source, so an empty value (`key:`) is the empty string.
 * An alias repeats a value that is searched where it is anchored.
 */
function yamlValues(node: unknown, values: string[]): string[] {
  if (YAML.isMap(node)) {
    for (const pair of node.items) yamlValues(pair.value, values);
  } else if (YAML.isSeq(node)) {
    for (const item of node.items) yamlValues(item, values);
  } else if (YAML.isScalar(node)) {
    values.push(typeof node.value === 'string' ? node.value : node.source ?? String(node.value));
  }
  return values;
}

/**
 * The texts of one file that `--search` matches against: the file without its field names. A front-matter
 * work-item-request.md gives its front-matter values and its body; a `.json` file its values; a `.yaml` or
 * `.yml` file its values. Every other file, a `# Title` request, and a request, JSON, or YAML file that does
 * not parse give their whole text.
 */
function searchableTexts(path: string, source: string): readonly string[] {
  const extension = extname(path);
  if (basename(path) === 'work-item-request.md') {
    const request = parseRequestDocument(source);
    if (request?.priority !== undefined) return [request.title, request.priority, request.body];
  } else if (extension === '.json') {
    try {
      return jsonValues(JSON.parse(source), []);
    } catch {
      return [source];
    }
  } else if (extension === '.yaml' || extension === '.yml') {
    const documents = YAML.parseAllDocuments(source);
    if (Array.isArray(documents) && documents.every((document) => document.errors.length === 0)) {
      const values: string[] = [];
      for (const document of documents) yamlValues(document.contents, values);
      return values;
    }
  }
  return [source];
}

/**
 * True when `text` occurs, as a literal case-sensitive substring, in the searchable texts of any regular
 * file under `directory` (see searchableTexts): field names are not searched.
 */
async function directoryContains(directory: string, text: string): Promise<boolean> {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (await directoryContains(path, text)) return true;
    } else if (entry.isFile() && searchableTexts(path, await readFile(path, 'utf8')).some((value) => value.includes(text))) {
      return true;
    }
  }
  return false;
}

/**
 * The priority of a discovered work item, as `work-item next` ranks it: the `priority` of its work-item.json,
 * or the front-matter `priority` of a request-only item's work-item-request.md. A record or request that
 * states none, or states a value that is not a request priority, and a `# Title` request, are `medium`.
 */
export async function workItemPriority(repositoryRoot: string, item: Pick<WorkItemSummary, 'path'>): Promise<RequestPriority> {
  try {
    const source = await readFile(join(repositoryRoot, item.path), 'utf8');
    if (!item.path.endsWith('/work-item.json')) return parseRequestDocument(source)?.priority ?? DEFAULT_REQUEST_PRIORITY;
    const record: unknown = JSON.parse(source);
    const priority = typeof record === 'object' && record !== null ? (record as { priority?: unknown }).priority : undefined;
    return isRequestPriority(priority) ? priority : DEFAULT_REQUEST_PRIORITY;
  } catch {
    // Discovery has just read this file; a file that changed in between is treated as stating none.
    return DEFAULT_REQUEST_PRIORITY;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  return (await stat(path)).isDirectory();
}

/**
 * Apply the `work-item list` options to a discovery report: the `--work-item`, `--status`,
 * `--priority`, and `--search` filters first, then the `--sort` order, then the `--limit` cap. Discovery findings are
 * kept; a well-formed `--work-item` without a work-item directory adds a `Work item not found` finding.
 */
export async function applyWorkItemListOptions(
  repositoryRoot: string,
  report: DiscoveryReport<WorkItemSummary>,
  options: WorkItemListOptions,
): Promise<DiscoveryReport<WorkItemSummary>> {
  const workItemsDirectory = resolve(repositoryRoot, '.docs', 'work-items');
  const findings = [...report.findings];
  let items = [...report.items];

  if (options.workItem !== undefined) {
    const selected = options.workItem;
    items = items.filter((item) => item.workItemId === selected);
    if (!await isDirectory(join(workItemsDirectory, selected))) findings.push(`Work item not found: ${selected}`);
  }
  if (options.statuses !== undefined) {
    const statuses = new Set(options.statuses);
    items = items.filter((item) => statuses.has(item.status));
  }
  if (options.priorities !== undefined) {
    const priorities = new Set(options.priorities);
    const matches: WorkItemSummary[] = [];
    for (const item of items) {
      if (priorities.has(await workItemPriority(repositoryRoot, item))) matches.push(item);
    }
    items = matches;
  }
  if (options.search !== undefined) {
    const search = options.search;
    const matches: WorkItemSummary[] = [];
    for (const item of items) {
      if (await directoryContains(join(workItemsDirectory, item.workItemId), search)) matches.push(item);
    }
    items = matches;
  }

  items.sort(compareIdentifiers);
  if (options.sort === 'desc') items.reverse();
  if (options.limit !== undefined) items = items.slice(0, options.limit);
  return { items, findings };
}

/**
 * The terminal width to fit plain `work-item list` lines to: the column count of `stream` when it
 * is a terminal reporting a positive integer width, otherwise undefined (no limit).
 */
export function terminalWidth(stream: { readonly isTTY?: boolean; readonly columns?: number }): number | undefined {
  if (stream.isTTY !== true) return undefined;
  const columns = stream.columns;
  return typeof columns === 'number' && Number.isInteger(columns) && columns > 0 ? columns : undefined;
}

/**
 * One plain `work-item list` item line, `  <id>  <status padded to 12> <priority padded to 6> <title>`,
 * without the record path; `priority` is the item's priority as {@link workItemPriority} reads it. When
 * `width` is given and the line is longer, only its first `width` characters are kept, with no truncation
 * marker, so the line fills the terminal without wrapping.
 */
export function formatWorkItemListLine(
  item: Pick<WorkItemSummary, 'workItemId' | 'status' | 'title'>,
  priority: RequestPriority,
  width?: number,
): string {
  const line = `  ${item.workItemId}  ${item.status.padEnd(12)} ${priority.padEnd(6)} ${item.title}`;
  return width !== undefined && line.length > width ? line.slice(0, width) : line;
}
