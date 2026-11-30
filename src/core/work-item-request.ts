import YAML from 'yaml';

/**
 * The work-item-request.md document format (WI-0072), documented by
 * schemas/work-item-request/v2/work-item-request.schema.json (v1 without `workItemOverrides`). A request document
 * is either:
 *
 * - a front-matter document: a first line `---`, a YAML mapping with the required keys `title` (a non-empty,
 *   single-line string) and `priority` (one of REQUEST_PRIORITIES), the optional origin keys `authoredBy` and
 *   `fromRepository` (each a non-empty, single-line string; WI-0150), optionally (WI-0156) `dependsOn` (a
 *   sequence of distinct bare work-item identifiers, the work items the request depends on), optionally (WI-0174) `workItemOverrides` (a mapping that
 *   mirrors work-item.json, the values planning must write), optionally `status`,
 *   whose only allowed value is `withdrawn` (WI-0143), optionally (WI-0265) `acceptance`, the decision record of
 *   the request (see RequestAcceptance), and no other key, a closing `---` line, and a Markdown body that is the
 *   request. Without `status` and `acceptance` the work item is `written`; or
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

/** Where a request came from (WI-0150): who wrote it and the repository it was filed from. */
export interface RequestOrigin {
  readonly authoredBy: string;
  readonly fromRepository: string;
}

/** The optional origin keys of the front matter, in the order `work-item new` writes them after `priority`. */
export const REQUEST_ORIGIN_KEYS = ['authoredBy', 'fromRepository'] as const;
/** The only value the optional front-matter `status` key allows: the work item will not be done. */
export const WITHDRAWN_STATUS = 'withdrawn';

/** The decisions of the optional front-matter `acceptance` mapping (WI-0265), in the order the schema lists them. */
export const ACCEPTANCE_DECISIONS = ['accepted', 'rejected'] as const;

export type AcceptanceDecision = (typeof ACCEPTANCE_DECISIONS)[number];

/**
 * The decision record of a request: the optional front-matter `acceptance` mapping (WI-0265). It holds exactly
 * `decision`, `reason`, `guidelinesVersion`, `decidedBy`, `decidedAt` and optionally `clauses`; a request whose
 * mapping breaks this breaks the request document rule.
 */
export interface RequestAcceptance {
  readonly decision: AcceptanceDecision;
  /** Why the request is inside or outside the guidelines: text with a non-whitespace character; it may span lines. */
  readonly reason: string;
  /** The clause identifiers the decision rests on, in the order given; absent when the decision names none. */
  readonly clauses?: readonly string[];
  /** The version of the guidelines when the decision was made (an integer of at least 1), or null when there were none. */
  readonly guidelinesVersion: number | null;
  readonly decidedBy: string;
  /** An ISO 8601 UTC timestamp, `YYYY-MM-DDTHH:MM:SS[.fraction]Z`. */
  readonly decidedAt: string;
}

export interface RequestDocument {
  readonly title: string;
  /** The front-matter priority; undefined for a legacy heading document. */
  readonly priority?: RequestPriority;
  /** The front-matter `authoredBy`; undefined when the document states none. */
  readonly authoredBy?: string;
  /** The front-matter `fromRepository`; undefined when the document states none. */
  readonly fromRepository?: string;
  /**
   * The work items the request declares in its front-matter `dependsOn`, in declaration order; undefined when the
   * front matter has no `dependsOn` and for a legacy heading document, which declare none.
   */
  readonly dependsOn?: readonly string[];
  /**
   * The front-matter `workItemOverrides` mapping (WI-0174): values the work-item.json planning writes must contain,
   * nested as in work-item.json; undefined when the front matter has none and for a legacy heading document.
   */
  readonly workItemOverrides?: Readonly<Record<string, unknown>>;
  /** The front-matter status, `withdrawn` when the key is present; undefined when it is absent (the item is `written`). */
  readonly status?: typeof WITHDRAWN_STATUS;
  /** The front-matter `acceptance` mapping (WI-0265); undefined when it is absent (the request has not been checked). */
  readonly acceptance?: RequestAcceptance;
  /** Everything after the closing `---` line, or after the heading line, unchanged. */
  readonly body: string;
}

const FRONT_MATTER_DELIMITER = '---';
/** The level-one heading rule of legacy request documents. */
const REQUEST_HEADING = /^#\s+(.+?)\s*$/u;
/**
 * A non-empty, single-line value: the `title` pattern of the work-item-request/v1 schema, which its `authoredBy`
 * and `fromRepository` keys share.
 */
const FRONT_MATTER_TITLE = /^[^\r\n]*\S[^\r\n]*$/u;
const LINE_BREAK = /\r?\n/gu;
/** A bare work-item identifier, the only form a request's `dependsOn` declares. */
export const REQUEST_DEPENDENCY_ID = /^[A-Z]{1,10}-[0-9]+$/u;
/** The front-matter keys a request document may hold. */
const REQUIRED_KEYS = ['priority', 'title'] as const;
const OPTIONAL_KEYS = [...REQUEST_ORIGIN_KEYS, 'dependsOn', 'workItemOverrides', 'status', 'acceptance'] as const;
/** The keys of an `acceptance` mapping that are always present, and its optional `clauses`. */
const ACCEPTANCE_REQUIRED_KEYS = ['decision', 'reason', 'guidelinesVersion', 'decidedBy', 'decidedAt'] as const;
/** An ISO 8601 UTC timestamp: the `decidedAt` pattern of the work-item-request/v1 schema. */
const ACCEPTANCE_TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/u;
const NON_WHITESPACE = /\S/u;

function isSingleLineValue(value: unknown): value is string {
  return typeof value === 'string' && FRONT_MATTER_TITLE.test(value);
}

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

/**
 * An `acceptance` value that follows the rule: a mapping of exactly `decision` (`accepted` or `rejected`), `reason`
 * (a string with a non-whitespace character), `guidelinesVersion` (an integer of at least 1, or null), `decidedBy` (a
 * non-empty single-line string), `decidedAt` (an ISO 8601 UTC timestamp), and optionally `clauses` (a non-empty
 * sequence of distinct non-empty single-line strings); otherwise undefined.
 */
function declaredAcceptance(value: unknown): RequestAcceptance | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!ACCEPTANCE_REQUIRED_KEYS.every((key) => keys.includes(key))) return undefined;
  if (!keys.every((key) => key === 'clauses' || (ACCEPTANCE_REQUIRED_KEYS as readonly string[]).includes(key))) return undefined;
  const { decision, reason, guidelinesVersion, decidedBy, decidedAt } = record;
  if (typeof decision !== 'string' || !(ACCEPTANCE_DECISIONS as readonly string[]).includes(decision)) return undefined;
  if (typeof reason !== 'string' || !NON_WHITESPACE.test(reason)) return undefined;
  if (guidelinesVersion !== null && !(typeof guidelinesVersion === 'number' && Number.isInteger(guidelinesVersion) && guidelinesVersion >= 1)) return undefined;
  if (!isSingleLineValue(decidedBy)) return undefined;
  if (typeof decidedAt !== 'string' || !ACCEPTANCE_TIMESTAMP.test(decidedAt)) return undefined;
  const base = { decision: decision as AcceptanceDecision, reason, guidelinesVersion, decidedBy, decidedAt };
  if (!('clauses' in record)) return base;
  const clauses = record.clauses;
  if (!Array.isArray(clauses) || clauses.length === 0) return undefined;
  const identifiers: string[] = [];
  for (const clause of clauses) {
    if (!isSingleLineValue(clause) || identifiers.includes(clause)) return undefined;
    identifiers.push(clause);
  }
  return { ...base, clauses: identifiers };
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
  if (!isSingleLineValue(title) || !isRequestPriority(priority)) return undefined;
  const origin: { authoredBy?: string; fromRepository?: string } = {};
  for (const key of REQUEST_ORIGIN_KEYS) {
    if (!(key in record)) continue;
    const originValue = record[key];
    if (!isSingleLineValue(originValue)) return undefined;
    origin[key] = originValue;
  }
  const withdrawn: { status?: typeof WITHDRAWN_STATUS } = {};
  if ('status' in record) {
    if (record.status !== WITHDRAWN_STATUS) return undefined;
    withdrawn.status = WITHDRAWN_STATUS;
  }
  const decided: { acceptance?: RequestAcceptance } = {};
  if ('acceptance' in record) {
    const acceptance = declaredAcceptance(record.acceptance);
    if (acceptance === undefined) return undefined;
    decided.acceptance = acceptance;
  }
  let dependsOn: readonly string[] | undefined;
  if ('dependsOn' in record) {
    dependsOn = declaredDependencies(record.dependsOn);
    if (dependsOn === undefined) return undefined;
  }
  const workItemOverrides = record.workItemOverrides;
  if ('workItemOverrides' in record && !isMapping(workItemOverrides)) return undefined;
  return {
    title,
    priority,
    ...origin,
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(workItemOverrides === undefined ? {} : { workItemOverrides: workItemOverrides as Record<string, unknown> }),
    ...withdrawn,
    ...decided,
    body,
  };
}

/** A YAML mapping read as a plain object; a sequence, a scalar, and null are not mappings. */
function isMapping(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read a request document. Returns undefined when the document breaks the rule: a front-matter document that
 * is unclosed, is not valid YAML, does not hold a valid `title` and `priority`, holds an origin key whose value is
 * not a non-empty single-line string, holds a `dependsOn` that is not a sequence of distinct bare work-item
 * identifiers, holds a `workItemOverrides` that is not a mapping, holds a `status` other than `withdrawn`, holds an `acceptance` that is not a valid decision record
 * (see declaredAcceptance), or holds any other key; or a document that starts with
 * neither `---` nor a level-one heading.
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
 * Format a front-matter request document: the `title` and `priority` block, followed by `authoredBy` and
 * `fromRepository` when an origin is given, then `dependsOn` as a block sequence only when identifiers are given,
 * then `workItemOverrides` as a nested block mapping only when it has a member (WI-0174), a blank line, and the
 * body unchanged. Each scalar value stays on its one line, quoted where YAML needs it; a string override that YAML
 * would read as another type (such as `"1"`) is quoted.
 */
export function formatRequestDocument(
  title: string,
  priority: RequestPriority,
  body: string,
  origin?: RequestOrigin,
  dependsOn: readonly string[] = [],
  workItemOverrides: Readonly<Record<string, unknown>> = {},
): string {
  const keys: Record<string, unknown> = { title, priority };
  if (origin !== undefined) {
    keys.authoredBy = origin.authoredBy;
    keys.fromRepository = origin.fromRepository;
  }
  if (dependsOn.length > 0) keys.dependsOn = [...dependsOn];
  if (Object.keys(workItemOverrides).length > 0) keys.workItemOverrides = workItemOverrides;
  const frontMatter = YAML.stringify(keys, { lineWidth: 0 });
  return `${FRONT_MATTER_DELIMITER}\n${frontMatter}${FRONT_MATTER_DELIMITER}\n\n${body}`;
}

/**
 * The YAML text `formatRequestDocument` writes for a title value on its `title:` line: the scalar alone, quoted where
 * YAML needs it.
 */
export function formatRequestTitle(title: string): string {
  return YAML.stringify({ title }, { lineWidth: 0 }).replace(/^title: /u, '').replace(/\n$/u, '');
}
