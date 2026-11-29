import YAML from 'yaml';

/**
 * The work-item-request.md document format (WI-0072), documented by
 * schemas/work-item-request/v1/work-item-request.schema.json. A request document is either:
 *
 * - a front-matter document: a first line `---`, a YAML mapping with the keys `title` (a non-empty,
 *   single-line string) and `priority` (one of REQUEST_PRIORITIES) and, optionally (WI-0156), `dependsOn` (a
 *   sequence of distinct bare work-item identifiers, the work items the request depends on) and no other key, a
 *   closing `---` line, and a Markdown body that is the request; or
 * - a legacy heading document: a first line that is a level-one heading `# Title`, followed by the request. It
 *   states no priority.
 *
 * scripts/git_hooks.mjs applies a reduced form of this rule (a heading, or a closed front-matter block with a
 * `title` key) to staged request-only work items; keep the two in step.
 */

/** The request priorities, from highest to lowest. */
export const REQUEST_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'] as const;

export type RequestPriority = (typeof REQUEST_PRIORITIES)[number];

/** The priority `work-item new` writes when none is given, and the meaning of an absent work-item priority. */
export const DEFAULT_REQUEST_PRIORITY: RequestPriority = 'medium';

export interface RequestDocument {
  readonly title: string;
  /** The front-matter priority; undefined for a legacy heading document. */
  readonly priority?: RequestPriority;
  /**
   * The work items the request declares in its front-matter `dependsOn`, in declaration order; undefined when the
   * front matter has no `dependsOn` and for a legacy heading document, which declare none.
   */
  readonly dependsOn?: readonly string[];
  /** Everything after the closing `---` line, or after the heading line, unchanged. */
  readonly body: string;
}

const FRONT_MATTER_DELIMITER = '---';
/** The level-one heading rule of legacy request documents. */
const REQUEST_HEADING = /^#\s+(.+?)\s*$/u;
/** A non-empty, single-line title: the `title` pattern of the work-item-request/v1 schema. */
const FRONT_MATTER_TITLE = /^[^\r\n]*\S[^\r\n]*$/u;
const LINE_BREAK = /\r?\n/gu;
/** A bare work-item identifier, the only form a request's `dependsOn` declares. */
export const REQUEST_DEPENDENCY_ID = /^[A-Z]{1,10}-[0-9]+$/u;
/** The front-matter keys a request document may hold. */
const REQUIRED_KEYS = ['priority', 'title'] as const;
const OPTIONAL_KEYS = ['dependsOn'] as const;

export function isRequestPriority(value: unknown): value is RequestPriority {
  return typeof value === 'string' && (REQUEST_PRIORITIES as readonly string[]).includes(value);
}

/** One line of a document: its start offset, its text without the line break, and the offset after its line break. */
interface SourceLine {
  readonly start: number;
  readonly text: string;
  readonly next: number;
}

function* sourceLines(source: string): Generator<SourceLine> {
  let start = 0;
  for (const match of source.matchAll(LINE_BREAK)) {
    yield { start, text: source.slice(start, match.index), next: match.index + match[0].length };
    start = match.index + match[0].length;
  }
  yield { start, text: source.slice(start), next: source.length };
}

/** A `dependsOn` value that follows the rule: a sequence of distinct bare work-item identifiers; otherwise undefined. */
function declaredDependencies(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const identifiers: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !REQUEST_DEPENDENCY_ID.test(entry) || identifiers.includes(entry)) return undefined;
    identifiers.push(entry);
  }
  return identifiers;
}

function parseFrontMatter(yamlText: string, body: string): RequestDocument | undefined {
  const document = YAML.parseDocument(yamlText, { uniqueKeys: true });
  if (document.errors.length > 0) return undefined;
  const value: unknown = document.toJS();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!REQUIRED_KEYS.every((key) => keys.includes(key))) return undefined;
  if (!keys.every((key) => (REQUIRED_KEYS as readonly string[]).includes(key) || (OPTIONAL_KEYS as readonly string[]).includes(key))) return undefined;
  const { title, priority } = record;
  if (typeof title !== 'string' || !FRONT_MATTER_TITLE.test(title) || !isRequestPriority(priority)) return undefined;
  if (!('dependsOn' in record)) return { title, priority, body };
  const dependsOn = declaredDependencies(record.dependsOn);
  if (dependsOn === undefined) return undefined;
  return { title, priority, dependsOn, body };
}

/**
 * Read a request document. Returns undefined when the document breaks the rule: a front-matter document that
 * is unclosed, is not valid YAML, does not hold a valid `title` and `priority`, holds a `dependsOn` that is not a
 * sequence of distinct bare work-item identifiers, or holds any other key; or a document that starts with neither
 * `---` nor a level-one heading.
 */
export function parseRequestDocument(source: string): RequestDocument | undefined {
  const lines = sourceLines(source);
  const first = lines.next().value as SourceLine;
  if (first.text === FRONT_MATTER_DELIMITER) {
    for (const line of lines) {
      if (line.text === FRONT_MATTER_DELIMITER) return parseFrontMatter(source.slice(first.next, line.start), source.slice(line.next));
    }
    return undefined;
  }
  const title = REQUEST_HEADING.exec(first.text)?.[1]?.trim();
  if (!title) return undefined;
  return { title, body: source.slice(first.next) };
}

/**
 * Format a front-matter request document: the `title` and `priority` block, then `dependsOn` as a block sequence
 * only when identifiers are given, a blank line, and the body unchanged. The title stays on its one `title:` line,
 * quoted where YAML needs it.
 */
export function formatRequestDocument(title: string, priority: RequestPriority, body: string, dependsOn: readonly string[] = []): string {
  const frontMatter = YAML.stringify(dependsOn.length === 0 ? { title, priority } : { title, priority, dependsOn: [...dependsOn] }, { lineWidth: 0 });
  return `${FRONT_MATTER_DELIMITER}\n${frontMatter}${FRONT_MATTER_DELIMITER}\n\n${body}`;
}
