import { isDeepStrictEqual } from 'node:util';
import { parseDataPath, selectDataSegments } from './data-path.js';
import { DiscoveryError } from './discovery.js';

/**
 * Work-item overrides (WI-0174): values given at intake that the work-item.json planning writes must contain. They
 * are kept in the request's front matter as one `workItemOverrides` mapping nested as in work-item.json. This module
 * reads `--override <pointer>=<json>` values into that mapping, holds the intake refusals that need no schema, and
 * holds the containment check `work-item validate` applies. It imports nothing from the validation module, which
 * imports it.
 */

/** A nested override mapping, as the front-matter `workItemOverrides` holds it. */
export type WorkItemOverrides = Record<string, unknown>;

/** One `--override` value: its pointer as given, the decoded segments, and the parsed JSON value. */
export interface OverrideEntry {
  readonly pointer: string;
  readonly segments: readonly string[];
  readonly value: unknown;
}

/**
 * One value an override mapping sets: an array, a scalar (including null), or an empty object, at its pointer.
 * A non-empty object is not a leaf: objects merge, so only what they hold is set.
 */
export interface OverrideLeaf {
  readonly pointer: string;
  readonly segments: readonly string[];
  readonly value: unknown;
}

/**
 * The members intake refuses to override: the identity and lifecycle members, the request, and the members the front
 * matter itself carries. A pointer at or below one of them, set directly or through an object value, is refused.
 */
export const REFUSED_OVERRIDE_MEMBERS: readonly (readonly string[])[] = [
  ['workItemId'],
  ['status'],
  ['request'],
  ['context', 'branch', 'created'],
  ['title'],
  ['priority'],
];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function encodeSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** The data path of `segments`, in the syntax of `work-item data --path`. */
export function overridePointer(segments: readonly string[]): string {
  return `/${segments.map(encodeSegment).join('/')}`;
}

/** Whether `prefix` is `segments` or lies above it. */
export function isAtOrBelow(segments: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= segments.length && prefix.every((segment, index) => segments[index] === segment);
}

/**
 * Read one `--override` value: a pointer in the syntax of `work-item data --path`, the first `=`, and a JSON value.
 * There is no fallback for text that is not JSON, so a string is always a quoted JSON string.
 */
export function parseOverride(text: string): OverrideEntry {
  const separator = text.indexOf('=');
  if (separator < 0) {
    throw new DiscoveryError(`--override must be <pointer>=<json>, such as /context/mergeTarget/branch="master": ${JSON.stringify(text)}`);
  }
  const pointer = text.slice(0, separator);
  const parsed = parseDataPath(pointer);
  if (!parsed.valid) throw new DiscoveryError(`--override ${pointer}: ${parsed.finding.message}`);
  const raw = text.slice(separator + 1);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new DiscoveryError(`--override ${pointer}: the value is not JSON: ${JSON.stringify(raw)}; write a string as a quoted JSON string, such as "master".`);
  }
  return { pointer, segments: parsed.segments, value };
}

/**
 * Read every `--override` value into one nested mapping, in the given order. Two pointers that are equal, or of which
 * one lies below the other, are refused: the request gives no order between them, and one override with an object
 * value says the same thing.
 */
export function overridesFromOptions(values: readonly string[]): WorkItemOverrides {
  const entries = values.map(parseOverride);
  for (let index = 0; index < entries.length; index += 1) {
    for (const earlier of entries.slice(0, index)) {
      const later = entries[index]!;
      if (isAtOrBelow(later.segments, earlier.segments) || isAtOrBelow(earlier.segments, later.segments)) {
        const pair = earlier.pointer === later.pointer ? `${earlier.pointer} is given twice` : `${earlier.pointer} and ${later.pointer} overlap`;
        throw new DiscoveryError(`--override ${pair}; give each member once, or one object value that holds both.`);
      }
    }
  }
  const overrides: WorkItemOverrides = {};
  for (const entry of entries) {
    let target = overrides;
    for (const segment of entry.segments.slice(0, -1)) {
      // Disjoint pointers share only objects created here, so every step is a plain object of this mapping.
      if (!Object.hasOwn(target, segment)) Object.defineProperty(target, segment, { value: {}, enumerable: true, writable: true, configurable: true });
      target = target[segment] as WorkItemOverrides;
    }
    Object.defineProperty(target, entry.segments.at(-1)!, { value: entry.value, enumerable: true, writable: true, configurable: true });
  }
  return overrides;
}

/** Every value an override mapping sets, depth first in member order. */
export function overrideLeaves(overrides: Readonly<Record<string, unknown>>): OverrideLeaf[] {
  const leaves: OverrideLeaf[] = [];
  const visit = (value: unknown, segments: readonly string[]): void => {
    if (segments.length > 0 && !(isPlainObject(value) && Object.keys(value).length > 0)) {
      leaves.push({ pointer: overridePointer(segments), segments, value });
      return;
    }
    for (const key of Object.keys(value as Record<string, unknown>)) visit((value as Record<string, unknown>)[key], [...segments, key]);
  };
  visit(overrides, []);
  return leaves;
}

/**
 * Refuse an override mapping that sets a refused member, directly or through an object value, with one line naming the
 * pointer it sets and the refused member. `source` names where the overrides come from, such as `--override`.
 */
export function assertNoRefusedOverride(overrides: Readonly<Record<string, unknown>>, source: string): void {
  for (const leaf of overrideLeaves(overrides)) {
    const refused = REFUSED_OVERRIDE_MEMBERS.find((member) => isAtOrBelow(leaf.segments, member));
    if (refused === undefined) continue;
    const member = overridePointer(refused);
    const what = leaf.pointer === member ? `${member} cannot be overridden` : `${leaf.pointer} cannot be overridden, because ${member} cannot be`;
    throw new DiscoveryError(`${source} ${what}: the work-item ID, status, request, context.branch.created, title and priority are set by intake, start and planning; nothing was written or committed.`);
  }
}

/** Whether an override mapping sets `/dependsOn` or a member below it. */
export function overridesDependsOn(overrides: Readonly<Record<string, unknown>>): boolean {
  return overrideLeaves(overrides).some((leaf) => isAtOrBelow(leaf.segments, ['dependsOn']));
}

/** One override value a work-item.json does not contain. */
export interface MissingOverride {
  readonly pointer: string;
  readonly expected: unknown;
  /** The value work-item.json holds at the pointer, when it holds one. */
  readonly actual?: { readonly value: unknown };
}

/**
 * The override values `workItem` does not contain. Following objects member by member, it contains an override
 * when every array and scalar the override sets is equal at the same place, and an object stands at the place of
 * every empty object it sets; other members beside an overridden one are allowed, because objects merge.
 */
export function missingOverrides(workItem: unknown, overrides: Readonly<Record<string, unknown>>): MissingOverride[] {
  const missing: MissingOverride[] = [];
  for (const leaf of overrideLeaves(overrides)) {
    const selection = selectDataSegments(workItem, { path: leaf.pointer, segments: leaf.segments });
    const contained = selection.found && (isPlainObject(leaf.value) ? isPlainObject(selection.value) : isDeepStrictEqual(selection.value, leaf.value));
    if (!contained) missing.push({ pointer: leaf.pointer, expected: leaf.value, ...(selection.found ? { actual: { value: selection.value } } : {}) });
  }
  return missing;
}

/** A JSON schema node, as far as the walk below reads it. */
interface SchemaNode {
  readonly type?: unknown;
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  required?: unknown;
}

/**
 * The first member of an override mapping that `schema` does not define at its place, as a pointer, or undefined.
 * The walk descends into a member only where the schema at that place is an object schema with `properties`; a
 * value below any other place names no defined member.
 */
export function undefinedOverrideMember(schema: unknown, overrides: Readonly<Record<string, unknown>>): string | undefined {
  for (const leaf of overrideLeaves(overrides)) {
    let node = schema as SchemaNode;
    for (let index = 0; index < leaf.segments.length; index += 1) {
      const segment = leaf.segments[index]!;
      const properties = isPlainObject(node) ? node.properties : undefined;
      if (!isPlainObject(properties) || !Object.hasOwn(properties, segment)) return overridePointer(leaf.segments.slice(0, index + 1));
      node = properties[segment]!;
    }
  }
  return undefined;
}

/**
 * A copy of `schema` that accepts the override mapping as a partial record: `required` is removed from every object
 * schema the mapping descends through (the root and the place of every object it sets), and nothing else changes, so
 * every array, scalar and member keeps the subschema of its place. Requires undefinedOverrideMember to have passed.
 */
export function partialRecordSchema(schema: unknown, overrides: Readonly<Record<string, unknown>>): unknown {
  const copy = structuredClone(schema) as SchemaNode;
  const relax = (node: SchemaNode, value: unknown): void => {
    if (!isPlainObject(value) || !isPlainObject(node as unknown)) return;
    delete node.required;
    const properties: Readonly<Record<string, SchemaNode>> = node.properties ?? {};
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) relax(properties[key]!, value[key]);
    }
  };
  relax(copy, overrides);
  return copy;
}

/** The partial record that holds one leaf alone, nested at its pointer: the document a check of that leaf validates. */
export function overrideDocument(leaf: OverrideLeaf): Record<string, unknown> {
  let document: unknown = leaf.value;
  for (const segment of [...leaf.segments].reverse()) document = Object.defineProperty({}, segment, { value: document, enumerable: true, writable: true, configurable: true });
  return document as Record<string, unknown>;
}
