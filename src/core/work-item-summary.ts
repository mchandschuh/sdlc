import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DiscoveryError } from './discovery.js';

export const WORK_ITEM_SUMMARY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-summary/v1' as const;

/** The maximum number of Unicode code points on one plain summary output line. */
export const SUMMARY_LINE_WIDTH = 120;

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
/** Same level-one heading rule as requestDocumentTitle in discovery.ts. */
const REQUEST_HEADING = /^#\s+(.+?)\s*$/u;
const BREAK_RUN = /[ \t]+/u;
const LEADING_BREAKS = /^[ \t]*/u;

export type WorkItemSummarySource = 'work-item.json' | 'work-item-request.md';

export interface WorkItemSummaryReport {
  readonly schema: typeof WORK_ITEM_SUMMARY_SCHEMA;
  readonly workItemId: string;
  readonly title: string;
  readonly source: WorkItemSummarySource;
  /** The repository-relative path of the one file that supplied the title and request. */
  readonly path: string;
  /** The normalized, unwrapped request; empty when the request body is empty or whitespace-only. */
  readonly request: string;
}

/** True when something exists at `path`, including a directory or a dangling symbolic link. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Normalize request text: CRLF becomes LF, trailing whitespace is removed from every line, and leading and
 * trailing blank lines are removed. Leading indentation of the first remaining line is kept.
 */
export function normalizeRequestText(text: string): string {
  const lines = text.replace(/\r\n/gu, '\n').split('\n').map((line) => line.trimEnd());
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start += 1;
  while (end > start && lines[end - 1] === '') end -= 1;
  return lines.slice(start, end).join('\n');
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Split a token into consecutive chunks of at most `width` code points; surrogate pairs stay whole. */
function chunkToken(token: string, width: number): string[] {
  const codePoints = Array.from(token);
  const chunks: string[] = [];
  for (let index = 0; index < codePoints.length; index += width) chunks.push(codePoints.slice(index, index + width).join(''));
  return chunks;
}

/**
 * Wrap one source line (no line breaks) to at most SUMMARY_LINE_WIDTH code points.
 *
 * Trailing whitespace is removed first; a line that then fits is returned unchanged. A longer line breaks
 * greedily at runs of U+0020 and U+0009: whitespace between words on one output line is kept as written, the
 * whole run at a break is dropped, the leading indentation stays with the first word, and continuation lines
 * start at column 0. A token longer than the limit is split into consecutive chunks after the words already
 * on the line are flushed, and its last chunk starts the next line.
 */
export function wrapSummaryLine(line: string): string[] {
  const width = SUMMARY_LINE_WIDTH;
  const source = line.trimEnd();
  if (codePointLength(source) <= width) return [source];

  const indentation = LEADING_BREAKS.exec(source)?.[0] ?? '';
  const rest = source.slice(indentation.length);
  // Alternating word, separator, word, ...: a capturing split keeps each separator run.
  const parts = rest.split(new RegExp(`(${BREAK_RUN.source})`, 'u'));
  const output: string[] = [];
  let current = '';

  const place = (token: string): void => {
    if (codePointLength(token) <= width) {
      current = token;
      return;
    }
    const chunks = chunkToken(token, width);
    output.push(...chunks.slice(0, -1));
    current = chunks[chunks.length - 1] ?? '';
  };

  for (let index = 0; index < parts.length; index += 2) {
    const word = parts[index] ?? '';
    if (index === 0) {
      place(`${indentation}${word}`);
      continue;
    }
    const separator = parts[index - 1] ?? '';
    const candidate = `${current}${separator}${word}`;
    if (current !== '' && codePointLength(candidate) <= width) {
      current = candidate;
      continue;
    }
    if (current !== '') output.push(current);
    current = '';
    place(word);
  }
  if (current !== '') output.push(current);
  return output;
}

/** Wrap every line of `text` (LF-separated) with wrapSummaryLine; blank lines are kept. */
export function wrapSummaryText(text: string): string[] {
  return text.split('\n').flatMap((line) => wrapSummaryLine(line));
}

/** The plain output lines: the wrapped `<id>: <title>` line, then a blank line and the wrapped request when it is non-empty. */
export function formatWorkItemSummary(report: WorkItemSummaryReport): string[] {
  const lines = wrapSummaryText(`${report.workItemId}: ${report.title}`);
  if (report.request !== '') lines.push('', ...wrapSummaryText(report.request));
  return lines;
}

async function summaryFromRecord(repositoryRoot: string, workItemId: string, path: string): Promise<WorkItemSummaryReport> {
  const invalid = (): DiscoveryError => new DiscoveryError(`Invalid work-item record: ${path}`);
  let record: Record<string, unknown> | undefined;
  try {
    record = objectValue(JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')));
  } catch {
    throw invalid();
  }
  const request = objectValue(record?.request);
  if (!record || record.workItemId !== workItemId || typeof record.title !== 'string' || record.title.length === 0 || typeof request?.text !== 'string') throw invalid();
  return { schema: WORK_ITEM_SUMMARY_SCHEMA, workItemId, title: record.title, source: 'work-item.json', path, request: normalizeRequestText(request.text) };
}

async function summaryFromRequest(repositoryRoot: string, workItemId: string, path: string): Promise<WorkItemSummaryReport> {
  const invalid = (): DiscoveryError => new DiscoveryError(`Invalid work-item request document: ${path}`);
  let source: string;
  try {
    source = await readFile(join(repositoryRoot, path), 'utf8');
  } catch {
    throw invalid();
  }
  const lineBreak = /\r?\n/u.exec(source);
  const firstLine = lineBreak ? source.slice(0, lineBreak.index) : source;
  const title = REQUEST_HEADING.exec(firstLine)?.[1]?.trim();
  if (!title) throw invalid();
  const body = lineBreak ? source.slice(lineBreak.index + lineBreak[0].length) : '';
  return { schema: WORK_ITEM_SUMMARY_SCHEMA, workItemId, title, source: 'work-item-request.md', path, request: normalizeRequestText(body) };
}

/**
 * Summarize one work item without writing anything. work-item.json, when it exists, is the only source;
 * work-item-request.md is read only when work-item.json does not exist.
 */
export async function summarizeWorkItem(repositoryRoot: string, workItemId: string): Promise<WorkItemSummaryReport> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const directory = `.docs/work-items/${workItemId}`;
  const recordPath = `${directory}/work-item.json`;
  if (await pathExists(join(repositoryRoot, recordPath))) return summaryFromRecord(repositoryRoot, workItemId, recordPath);
  const requestPath = `${directory}/work-item-request.md`;
  if (await pathExists(join(repositoryRoot, requestPath))) return summaryFromRequest(repositoryRoot, workItemId, requestPath);
  throw new DiscoveryError(`Work item not found: ${workItemId}`);
}
