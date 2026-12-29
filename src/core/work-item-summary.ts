import { lstat, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import YAML from 'yaml';
import { DependencyRepositories, parseStoredDependency, type RegisteredCheckouts } from './dependency-reference.js';
import { DiscoveryError, enumerateWorkItemObjects } from './discovery.js';
import { parseRequestDocument, type RequestAcceptance } from './work-item-request.js';

export const WORK_ITEM_SUMMARY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-summary/v2' as const;

/** The maximum number of Unicode code points on one plain summary output line. */
export const SUMMARY_LINE_WIDTH = 120;

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const BREAK_RUN = /[ \t]+/u;
const LEADING_BREAKS = /^[ \t]*/u;

export type WorkItemSummarySource = 'work-item.json' | 'work-item-request.md';

/** One task record of the summarized work item: envelope `taskType` and `title`, and `task.status`. */
export interface WorkItemSummaryTask {
  readonly taskType: string;
  readonly title: string;
  readonly status: string;
}

export interface WorkItemSummaryReport {
  readonly schema: typeof WORK_ITEM_SUMMARY_SCHEMA;
  readonly workItemId: string;
  readonly title: string;
  /**
   * The work-item.json status; for a request-only work item `withdrawn` when its request's front matter has
   * `status: withdrawn` (WI-0307), otherwise `written`.
   */
  readonly status: string;
  /** The work-item.json objective, or null for a request-only work item. */
  readonly objective: string | null;
  /** The task records under the work item's stepsPath, in `task list` order; empty for a request-only work item. */
  readonly tasks: readonly WorkItemSummaryTask[];
  /**
   * The front-matter `acceptance` mapping of a request-only work item (WI-0265), as written, without `clauses` when
   * the request has none; absent when the work item has no recorded decision. The status is not changed by it.
   */
  readonly acceptance?: RequestAcceptance;
  /**
   * The declared `dependsOn` entries, as declared, when at least one names a work item of another repository
   * (WI-0384); absent otherwise.
   */
  readonly dependsOn?: readonly string[];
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

/** Pad `value` with spaces to `width` code points. */
function padCodePoints(value: string, width: number): string {
  return `${value}${' '.repeat(Math.max(0, width - codePointLength(value)))}`;
}

/**
 * The task table rows, unwrapped: a heading row and one row per task. Every column but the last is left-aligned
 * and padded to its widest cell, heading included; columns are two spaces apart; the last column is not padded.
 */
export function formatTaskTable(tasks: readonly WorkItemSummaryTask[]): string[] {
  const rows = [['Type', 'Status', 'Title'], ...tasks.map((task) => [task.taskType, task.status, task.title])];
  const widths = [0, 1].map((column) => Math.max(...rows.map((row) => codePointLength(row[column] ?? ''))));
  return rows.map((row) => row.map((cell, column) => (column < widths.length ? padCodePoints(cell, widths[column] ?? 0) : cell)).join('  '));
}

/** The `dependsOn` value of the work-item.json or request document at `path`; undefined when it cannot be read. */
export async function workItemDependsOn(repositoryRoot: string, path: string): Promise<unknown> {
  try {
    const source = await readFile(join(repositoryRoot, path), 'utf8');
    return path.endsWith('/work-item.json') ? objectValue(JSON.parse(source))?.dependsOn : parseRequestDocument(source)?.dependsOn;
  } catch {
    // The command has just read this file; a file that changed in between is treated as declaring nothing.
    return undefined;
  }
}

/** The registered checkouts, read only when a declared entry is not a bare identifier. */
export type CheckoutRegistry = () => Promise<RegisteredCheckouts | undefined>;

/**
 * The entries of a `dependsOn` value, and the `Depends on:` line that lists them as `<repository>/<WI>` (WI-0384), when
 * at least one names a work item of another repository; undefined otherwise, so that every other work item is shown as
 * before. A record's entry that is not a string is left out: validation reports it.
 */
export async function otherRepositoryDependencies(
  repositoryRoot: string,
  declared: unknown,
  registry: CheckoutRegistry,
): Promise<{ readonly entries: readonly string[]; readonly line: string } | undefined> {
  if (!Array.isArray(declared)) return undefined;
  const entries = declared.filter((entry): entry is string => typeof entry === 'string');
  if (entries.every((entry) => (parseStoredDependency(entry)?.repositoryId ?? null) === null)) return undefined;
  const repositories = new DependencyRepositories(repositoryRoot, await registry() ?? {});
  if (!entries.some((entry) => repositories.isForeign(entry))) return undefined;
  return { entries, line: `Depends on: ${entries.map((entry) => repositories.display(entry)).join(', ')}` };
}

/**
 * The plain output lines, each wrapped to SUMMARY_LINE_WIDTH: `<id>: <title>`, `Status: <status>`, the decision
 * lines of a request with an `acceptance` mapping (`Decision:`, `Reason:`, `Clauses:` only when it has some,
 * `Guidelines version:` with `none` for null, `Decided by:`, `Decided at:`), the `Depends on:` line when `dependsOn`
 * is given, `Objective: <objective>` when there is one, a blank line, the task table or `Tasks: none`, and a blank line and
 * the request when it is non-empty.
 */
export function formatWorkItemSummary(report: WorkItemSummaryReport, dependsOn?: string): string[] {
  const lines = wrapSummaryText(`${report.workItemId}: ${report.title}`);
  lines.push(...wrapSummaryText(`Status: ${report.status}`));
  if (report.acceptance !== undefined) {
    const { acceptance } = report;
    lines.push(...wrapSummaryText(`Decision: ${acceptance.decision}`));
    lines.push(...wrapSummaryText(`Reason: ${acceptance.reason}`));
    if (acceptance.clauses !== undefined) lines.push(...wrapSummaryText(`Clauses: ${acceptance.clauses.join(', ')}`));
    lines.push(...wrapSummaryText(`Guidelines version: ${acceptance.guidelinesVersion ?? 'none'}`));
    lines.push(...wrapSummaryText(`Decided by: ${acceptance.decidedBy}`));
    lines.push(...wrapSummaryText(`Decided at: ${acceptance.decidedAt}`));
  }
  if (dependsOn !== undefined) lines.push(...wrapSummaryText(dependsOn));
  if (report.objective !== null) lines.push(...wrapSummaryText(`Objective: ${report.objective}`));
  lines.push('');
  if (report.tasks.length === 0) lines.push('Tasks: none');
  else lines.push(...formatTaskTable(report.tasks).flatMap((row) => wrapSummaryText(row)));
  if (report.request !== '') lines.push('', ...wrapSummaryText(report.request));
  return lines;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Parse one task file as `task list` does: JSON for `.json`, otherwise exactly one YAML 1.2 document with unique keys. */
function parseTaskDocument(source: string, path: string): unknown {
  if (path.endsWith('.json')) return JSON.parse(source);
  const documents = YAML.parseAllDocuments(source, { version: '1.2', uniqueKeys: true });
  const document = Array.isArray(documents) && documents.length === 1 ? documents[0] : undefined;
  if (!document || document.errors.length > 0) throw new Error('Invalid YAML task document');
  return document.toJSON();
}

/**
 * Read the task records under `stepsPath`, in the order `task list` lists them. A missing directory has no task
 * records. A record that cannot be read or lacks a non-empty string `taskType`, `title`, or `task.status` fails
 * with `Invalid task record: <repository-relative path>`.
 */
async function readSummaryTasks(repositoryRoot: string, stepsPath: string): Promise<WorkItemSummaryTask[]> {
  const files = await enumerateWorkItemObjects(join(repositoryRoot, stepsPath));
  const tasks: WorkItemSummaryTask[] = [];
  for (const file of files) {
    const invalid = (): DiscoveryError => new DiscoveryError(`Invalid task record: ${relative(repositoryRoot, file).split(sep).join('/')}`);
    let envelope: Record<string, unknown> | undefined;
    try {
      envelope = objectValue(parseTaskDocument(await readFile(file, 'utf8'), file));
    } catch {
      throw invalid();
    }
    const task = objectValue(envelope?.task);
    if (!envelope || !nonEmptyString(envelope.taskType) || !nonEmptyString(envelope.title) || !nonEmptyString(task?.status)) throw invalid();
    tasks.push({ taskType: envelope.taskType, title: envelope.title, status: task.status });
  }
  return tasks;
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
  if (
    !record
    || record.workItemId !== workItemId
    || !nonEmptyString(record.title)
    || typeof request?.text !== 'string'
    || !nonEmptyString(record.status)
    || !nonEmptyString(record.objective)
    || !nonEmptyString(record.stepsPath)
  ) throw invalid();
  const tasks = await readSummaryTasks(repositoryRoot, record.stepsPath);
  return {
    schema: WORK_ITEM_SUMMARY_SCHEMA,
    workItemId,
    title: record.title,
    status: record.status,
    objective: record.objective,
    tasks,
    source: 'work-item.json',
    path,
    request: normalizeRequestText(request.text),
  };
}

async function summaryFromRequest(repositoryRoot: string, workItemId: string, path: string): Promise<WorkItemSummaryReport> {
  const invalid = (): DiscoveryError => new DiscoveryError(`Invalid work-item request document: ${path}`);
  let source: string;
  try {
    source = await readFile(join(repositoryRoot, path), 'utf8');
  } catch {
    throw invalid();
  }
  const document = parseRequestDocument(source);
  if (!document) throw invalid();
  return {
    schema: WORK_ITEM_SUMMARY_SCHEMA,
    workItemId,
    title: document.title,
    // WI-0307: the status of a request follows its front matter, as work-item list reports it: `withdrawn` when the
    // key `status: withdrawn` is present, otherwise `written`. The decision lines and the request are unaffected.
    status: document.status ?? 'written',
    objective: null,
    tasks: [],
    ...(document.acceptance === undefined ? {} : { acceptance: document.acceptance }),
    source: 'work-item-request.md',
    path,
    request: normalizeRequestText(document.body),
  };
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
