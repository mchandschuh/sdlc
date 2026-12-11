/**
 * Exact, own-property data path selection for `sdlc work-item data` and `sdlc task data`.
 *
 * A data path is an absolute JSON Pointer (RFC 6901): it starts with `/`, `~1` decodes to `/` and
 * `~0` to `~`. A segment names an own property of a plain object, or, at an array, selects the
 * element at that zero-based position when it is an array index (`0`, or a digit 1 to 9 followed
 * by digits). The reader never evaluates a path: wildcard, recursive-descent, predicate,
 * expression, and prototype-sensitive segments are rejected before traversal. An index past the
 * end of an array is a missing path, any other segment at an array is a boundary finding (an
 * array is never mapped over, and `-` selects nothing), and strings, numbers, booleans and null
 * end traversal with a boundary finding.
 */

export type DataPathFindingKind = 'invalid-path' | 'missing-path' | 'boundary';

export interface DataPathFinding {
  readonly kind: DataPathFindingKind;
  /** The path exactly as requested. */
  readonly path: string;
  readonly message: string;
}

export type ParsedDataPath =
  | { readonly valid: true; readonly path: string; readonly segments: readonly string[] }
  | { readonly valid: false; readonly finding: DataPathFinding };

/** A present value, including null, is `found`; a missing or unreachable value is not. */
export type DataSelection =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false; readonly finding: DataPathFinding };

/** An RFC 6901 array index: `0`, or a digit 1 to 9 followed by digits, with no sign or leading zero. */
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/u;
/** Segments that name wildcards, recursive descent, or relative steps rather than properties. */
const RESERVED_SEGMENTS = new Set(['*', '**', '.', '..']);
/** Segments that address the prototype chain rather than record data. */
const PROTOTYPE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
/** Characters used by JSONPath brackets, filters, expressions, and wildcards. */
const SELECTOR_CHARACTERS = /[[\]?()$@*]/u;

function displayPath(path: unknown): string {
  return typeof path === 'string' ? path : String(path);
}

function invalid(path: unknown, reason: string): ParsedDataPath {
  const text = displayPath(path);
  return { valid: false, finding: { kind: 'invalid-path', path: text, message: `Invalid data path "${text}": ${reason}.` } };
}

/** Decode one raw RFC 6901 segment; `~1` is decoded before `~0`, so `~01` yields `~1`. */
function decodeSegment(raw: string): string {
  return raw.replaceAll('~1', '/').replaceAll('~0', '~');
}

/** Parse and vet a data path without touching any document. */
export function parseDataPath(path: unknown): ParsedDataPath {
  if (typeof path !== 'string') return invalid(path, 'the path must be a string');
  if (path.length === 0) return invalid(path, 'the path is empty; use an absolute path such as /title');
  if (!path.startsWith('/')) return invalid(path, 'the path must be absolute and start with "/"');
  const segments: string[] = [];
  for (const raw of path.slice(1).split('/')) {
    if (raw.length === 0) return invalid(path, 'empty segments are not supported');
    if (/~(?![01])/u.test(raw)) return invalid(path, `segment "${raw}" has a malformed escape; "~" must be followed by 0 or 1`);
    const segment = decodeSegment(raw);
    if (RESERVED_SEGMENTS.has(segment)) return invalid(path, `segment "${segment}" is a wildcard, recursive, or relative step, which is not supported`);
    if (SELECTOR_CHARACTERS.test(segment)) return invalid(path, `segment "${segment}" contains selector syntax ([ ] ? ( ) $ @ *), which is not supported`);
    if (PROTOTYPE_SEGMENTS.has(segment)) return invalid(path, `segment "${segment}" addresses the prototype chain`);
    segments.push(segment);
  }
  return { valid: true, path, segments };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function encodeSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** Where traversal stopped, as an encoded pointer, or `the document root`. */
function location(segments: readonly string[]): string {
  return segments.length === 0 ? 'the document root' : `"/${segments.map(encodeSegment).join('/')}"`;
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'a non-plain object';
  return `a ${typeof value}`;
}

/** Select the value of an already-parsed path from `document`. */
export function selectDataSegments(document: unknown, parsed: { readonly path: string; readonly segments: readonly string[] }): DataSelection {
  let current: unknown = document;
  for (let index = 0; index < parsed.segments.length; index += 1) {
    const segment = parsed.segments[index]!;
    const reached = location(parsed.segments.slice(0, index));
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX.test(segment)) {
        return {
          found: false,
          finding: {
            kind: 'boundary',
            path: parsed.path,
            message: `Data path "${parsed.path}" cannot continue at ${reached}, which is an array; array elements are selected by a zero-based index such as /0, not by "${segment}".`,
          },
        };
      }
      const position = Number(segment);
      if (!Number.isSafeInteger(position) || position >= current.length) {
        return {
          found: false,
          finding: {
            kind: 'missing-path',
            path: parsed.path,
            message: `Data path not found: "${parsed.path}" (no element ${segment} in the array at ${reached}, which has ${current.length} ${current.length === 1 ? 'element' : 'elements'}).`,
          },
        };
      }
      current = current[position];
      continue;
    }
    if (!isPlainObject(current)) {
      return {
        found: false,
        finding: {
          kind: 'boundary',
          path: parsed.path,
          message: `Data path "${parsed.path}" cannot continue at ${reached}, which is ${describeValue(current)}.`,
        },
      };
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return {
        found: false,
        finding: {
          kind: 'missing-path',
          path: parsed.path,
          message: `Data path not found: "${parsed.path}" (no property "${segment}" at ${reached}).`,
        },
      };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

/** Parse `path` and select its value from `document`. */
export function selectDataPath(document: unknown, path: unknown): DataSelection {
  const parsed = parseDataPath(path);
  if (!parsed.valid) return { found: false, finding: parsed.finding };
  return selectDataSegments(document, parsed);
}
