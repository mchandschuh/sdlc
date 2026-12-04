import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import type { DiscoveryReport, WorkItemSummary } from './discovery.js';
import { parseRepositoryGuidelines } from './repository-guidelines.js';
import { DEFAULT_REQUEST_PRIORITY, isRequestPriority, parseRequestDocument, REQUEST_PRIORITIES, type RequestPriority } from './work-item-request.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const execFileAsync = promisify(execFile);
/** The guidelines file of a repository, read from the committed tree of the primary branch. */
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
/** The primary branches, in the order they are chosen: `master` when it exists, otherwise `main`. */
const PRIMARY_BRANCHES = ['master', 'main'] as const;
const MAX_GUIDELINES_BYTES = 64 * 1024 * 1024;

/**
 * The work-item v3 lifecycle status values, `withdrawn` included, plus `written` for request-only intake
 * entries and `rejected`, which only a request-only entry has. A request-only entry whose front matter has
 * `status: withdrawn` is `withdrawn`; otherwise one whose `acceptance` mapping records a decision (WI-0265) is
 * `accepted` or `rejected`. `accepted` is also a work-item.json status.
 */
export const WORK_ITEM_LIST_STATUSES = [
  'planned',
  'accepted',
  'active',
  'blocked',
  'implemented',
  'implemented-unproven',
  'complete',
  'deferred',
  'withdrawn',
  'abandoned',
  'written',
  'rejected',
] as const;

export type WorkItemListSort = 'asc' | 'desc';

export interface WorkItemListOptions {
  readonly workItem?: string;
  readonly statuses?: readonly string[];
  /** The `--priority` values: list only the items whose priority is one of them. */
  readonly priorities?: readonly RequestPriority[];
  readonly search?: string;
  /** `--stale-decisions`: list only the rejected requests decided under an older version of the guidelines than the primary branch's. */
  readonly staleDecisions?: boolean;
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
  readonly staleDecisions?: unknown;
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

  if (Array.isArray(raw.staleDecisions)) throw new WorkItemListOptionError('Duplicate --stale-decisions option.');
  if (raw.staleDecisions !== undefined && typeof raw.staleDecisions !== 'boolean') throw new WorkItemListOptionError('--stale-decisions does not take a value.');

  return {
    ...(workItem === undefined ? {} : { workItem }),
    ...(statuses === undefined ? {} : { statuses }),
    ...(priorities === undefined ? {} : { priorities }),
    ...(search === undefined ? {} : { search }),
    ...(raw.staleDecisions === true ? { staleDecisions: true } : {}),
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

/** A range of a source text, from its start offset up to, not including, its end offset. */
type SourceRange = readonly [start: number, end: number];

/**
 * The source ranges of the mapping keys of a YAML node, nested ones included: the key as written, quotes
 * included, without the `:` that follows it. A key that is itself a collection is one range; the values,
 * comments, and every other part of the source are not in a range.
 */
function yamlKeyRanges(node: unknown, ranges: SourceRange[]): SourceRange[] {
  if (YAML.isMap(node) || YAML.isSeq(node)) {
    for (const item of node.items) {
      if (YAML.isPair(item)) {
        const range = YAML.isNode(item.key) ? item.key.range : undefined;
        if (range) ranges.push([range[0], range[1]]);
        yamlKeyRanges(item.value, ranges);
      } else {
        yamlKeyRanges(item, ranges);
      }
    }
  }
  return ranges;
}

/**
 * The source ranges of the mapping keys of every document of the YAML text that starts at `offset` of the
 * file and ends at `end`, or undefined when any document has errors.
 */
function yamlTextKeyRanges(source: string, offset: number, end: number): SourceRange[] | undefined {
  const documents = YAML.parseAllDocuments(source.slice(offset, end));
  if (!Array.isArray(documents) || documents.some((document) => document.errors.length > 0)) return undefined;
  const ranges: SourceRange[] = [];
  for (const document of documents) yamlKeyRanges(document.contents, ranges);
  return ranges.map(([start, stop]) => [start + offset, stop + offset] as const);
}

/**
 * The offsets of the front matter of a request document, as parseRequestDocument finds it: the text after a
 * first line `---` up to the start of the next line that is `---`; undefined when there is none.
 */
function frontMatterBounds(source: string): { readonly start: number; readonly end: number } | undefined {
  const lineBreak = /\r?\n/gu;
  const first = lineBreak.exec(source);
  if (first === null || source.slice(0, first.index) !== '---') return undefined;
  const start = first.index + first[0].length;
  let lineStart = start;
  for (;;) {
    const match = lineBreak.exec(source);
    if (source.slice(lineStart, match === null ? source.length : match.index) === '---') return { start, end: lineStart };
    if (match === null) return undefined;
    lineStart = match.index + match[0].length;
  }
}

/** The parts of `source` between the given ranges, so that no text spanning a range is searched. */
function withoutRanges(source: string, ranges: readonly SourceRange[]): string[] {
  const parts: string[] = [];
  let next = 0;
  for (const [start, end] of [...ranges].sort((left, right) => left[0] - right[0])) {
    if (start > next) parts.push(source.slice(next, start));
    next = Math.max(next, end);
  }
  parts.push(source.slice(next));
  return parts;
}

/**
 * The texts of one file that `--search` matches against: the file without its field names. A
 * work-item-request.md whose front matter parses gives its source with the front-matter keys cut out, so its
 * front-matter values, whatever keys hold them, its comments, and its body are searched; a `.json` file gives
 * its values; a `.yaml` or `.yml` file gives its source with its mapping keys cut out, so its values and
 * comments are searched as written. A text is never matched across a cut. Every other file, a `# Title`
 * request, and a request, JSON, or YAML file that does not parse give their whole text.
 */
function searchableTexts(path: string, source: string): readonly string[] {
  const extension = extname(path);
  if (basename(path) === 'work-item-request.md') {
    const bounds = frontMatterBounds(source);
    const ranges = bounds === undefined ? undefined : yamlTextKeyRanges(source, bounds.start, bounds.end);
    if (ranges !== undefined) return withoutRanges(source, ranges);
  } else if (extension === '.json') {
    try {
      return jsonValues(JSON.parse(source), []);
    } catch {
      return [source];
    }
  } else if (extension === '.yaml' || extension === '.yml') {
    const ranges = yamlTextKeyRanges(source, 0, source.length);
    if (ranges !== undefined) return withoutRanges(source, ranges);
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

/** The standard output of `git -C root <args>`, or undefined when Git fails. */
async function gitOutput(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: MAX_GUIDELINES_BYTES })).stdout;
  } catch {
    return undefined;
  }
}

/**
 * The `version` of the guidelines committed on the primary branch (master, otherwise main), read with read-only Git
 * commands and never from the working tree: `missing` when the branch has no guidelines file, `invalid` with one
 * finding that names the file when it does not validate.
 */
async function committedGuidelinesVersion(repositoryRoot: string): Promise<{ readonly version: number } | { readonly missing: true } | { readonly finding: string }> {
  for (const branch of PRIMARY_BRANCHES) {
    if (await gitOutput(repositoryRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) === undefined) continue;
    const entry = await gitOutput(repositoryRoot, ['ls-tree', '-z', `refs/heads/${branch}`, '--', GUIDELINES_PATH]);
    if (entry === undefined || entry === '') return { missing: true };
    const source = /^\d+ blob /u.test(entry) ? await gitOutput(repositoryRoot, ['cat-file', 'blob', `refs/heads/${branch}:${GUIDELINES_PATH}`]) : undefined;
    if (source === undefined) return { finding: `${GUIDELINES_PATH} on branch ${branch} could not be read; \`--stale-decisions\` needs the guidelines version.` };
    const guidelines = parseRepositoryGuidelines(source);
    if (guidelines.findings.length > 0 || guidelines.frontMatter === undefined) {
      const findings = guidelines.findings.map((finding) => finding.replace(/\s+/gu, ' ').trim()).join('; ');
      return { finding: `${GUIDELINES_PATH} on branch ${branch} does not validate (${findings}); check it with \`sdlc guidelines validate\`, and \`--stale-decisions\` lists nothing.` };
    }
    return { version: guidelines.frontMatter.version };
  }
  return { missing: true };
}

/**
 * Whether a discovered work item is a rejected request-only work item whose decision was made under no guidelines
 * (`guidelinesVersion` null) or under a version lower than `version`. A withdrawn request is listed as withdrawn,
 * not rejected, and its decision cannot be reconsidered, so it is never stale.
 */
async function isStaleDecision(repositoryRoot: string, item: WorkItemSummary, version: number): Promise<boolean> {
  if (item.status !== 'rejected' || !item.path.endsWith('/work-item-request.md')) return false;
  try {
    const acceptance = parseRequestDocument(await readFile(join(repositoryRoot, item.path), 'utf8'))?.acceptance;
    return acceptance?.decision === 'rejected' && (acceptance.guidelinesVersion === null || acceptance.guidelinesVersion < version);
  } catch {
    // Discovery has just read this file; a file that changed in between has no decision to compare.
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  return (await stat(path)).isDirectory();
}

/**
 * Apply the `work-item list` options to a discovery report: the `--work-item`, `--status`,
 * `--priority`, `--stale-decisions`, and `--search` filters first, then the `--sort` order, then the `--limit` cap. Discovery findings are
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
  if (options.staleDecisions === true) {
    const guidelines = await committedGuidelinesVersion(repositoryRoot);
    const matches: WorkItemSummary[] = [];
    if ('version' in guidelines) {
      for (const item of items) {
        if (await isStaleDecision(repositoryRoot, item, guidelines.version)) matches.push(item);
      }
    } else if ('finding' in guidelines) {
      findings.push(guidelines.finding);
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
