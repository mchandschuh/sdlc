import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DiscoveryReport, WorkItemSummary } from './discovery.js';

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

  const search = singleString(raw.search, '--search');
  if (search === '') throw new WorkItemListOptionError('--search requires a non-empty value.');

  const sortText = singleString(raw.sort, '--sort');
  if (sortText !== undefined && sortText !== 'asc' && sortText !== 'desc') {
    throw new WorkItemListOptionError(`--sort must be asc or desc: ${sortText === '' ? '(empty)' : sortText}`);
  }

  return {
    ...(workItem === undefined ? {} : { workItem }),
    ...(statuses === undefined ? {} : { statuses }),
    ...(search === undefined ? {} : { search }),
    sort: sortText ?? 'asc',
    ...(limit === undefined ? {} : { limit }),
  };
}

function compareIdentifiers(left: WorkItemSummary, right: WorkItemSummary): number {
  return left.workItemId.localeCompare(right.workItemId, undefined, { numeric: true });
}

/** True when `text` occurs, as a literal case-sensitive substring, in any regular file under `directory`. */
async function directoryContains(directory: string, text: string): Promise<boolean> {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (await directoryContains(path, text)) return true;
    } else if (entry.isFile() && (await readFile(path, 'utf8')).includes(text)) {
      return true;
    }
  }
  return false;
}

async function isDirectory(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  return (await stat(path)).isDirectory();
}

/**
 * Apply the `work-item list` options to a discovery report: the `--work-item`, `--status`, and
 * `--search` filters first, then the `--sort` order, then the `--limit` cap. Discovery findings are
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
 * One plain `work-item list` item line, `  <id>  <status padded to 12> <title>`, without the record
 * path. When `width` is given and the line is longer, only its first `width` characters are kept,
 * with no truncation marker, so the line fills the terminal without wrapping.
 */
export function formatWorkItemListLine(item: Pick<WorkItemSummary, 'workItemId' | 'status' | 'title'>, width?: number): string {
  const line = `  ${item.workItemId}  ${item.status.padEnd(12)} ${item.title}`;
  return width !== undefined && line.length > width ? line.slice(0, width) : line;
}
