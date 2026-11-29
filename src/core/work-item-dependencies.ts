import { repositoryIdentifier } from './global-reference.js';
import { resolveReference, type ReferenceResolutionReport } from './reference-resolution.js';
import type { ReferenceFinding } from './work-item-validation.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
/**
 * The global work-item form of `sdlc/reference/v1` that `dependsOn` accepts: the path names a work item and the
 * selector names the work-item.json definition of the same work item. The repository segment is one
 * percent-encoded path segment, as in reference/v1.
 */
/** The only work-item schema whose `dependsOn` accepts the global work-item form; v2 and v3 accept bare IDs only. */
const GLOBAL_DEPENDENCY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
const GLOBAL_WORK_ITEM = /^sdlc:\/\/repo\/((?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+)\/([A-Z]{1,10}-[0-9]+)#work-item\.json%23work-item\/([A-Z]{1,10}-[0-9]+)$/u;

export interface WorkItemDependencyValidation {
  /** One reference per valid `dependsOn` entry, at `$.dependsOn[<index>]`: a target for the current repository, pending for another. */
  readonly references: readonly ReferenceFinding[];
  /** Work-item findings prefixed with `Dependency policy:`. */
  readonly findings: readonly string[];
  /** One remediation per finding, in the same order. */
  readonly remediation: readonly string[];
}

/**
 * One `dependsOn` entry, classified. Its identity is the pair (repository ID, work-item ID), with the repository ID
 * percent-decoded. `current` is a bare ID or a global reference to the current repository, `foreign` a global
 * reference to another repository, and `invalid` any other value. An invalid entry's `problem` is `encoding` for a
 * global work-item reference whose repository segment does not percent-decode, a string the work-item/v4 schema
 * accepts, and `form` for every other value, which the schema rejects.
 */
export type DeclaredDependency =
  | { readonly index: number; readonly entry: string; readonly kind: 'current' | 'foreign'; readonly repositoryId: string; readonly workItemId: string }
  | { readonly index: number; readonly entry: unknown; readonly kind: 'invalid'; readonly problem: 'form' | 'encoding' };

/** Why an invalid entry cannot be used, for findings. */
export function invalidDependencyReason(dependency: DeclaredDependency & { readonly kind: 'invalid' }): string {
  return dependency.problem === 'encoding'
    ? 'a global work-item reference whose repository segment is not valid percent-encoding'
    : 'neither a work-item ID nor a global work-item reference';
}

/**
 * Classify one `dependsOn` entry of a record held by the repository `currentRepositoryId`. A bare ID names a work
 * item of that repository; a global work-item reference names the repository its percent-decoded repository
 * segment names, compared with `currentRepositoryId` after decoding. Anything else, including a global reference
 * whose selector names a different work item or whose encoding cannot be decoded, is invalid.
 */
export function classifyDependency(entry: unknown, index: number, currentRepositoryId: string): DeclaredDependency {
  if (typeof entry !== 'string') return { index, entry, kind: 'invalid', problem: 'form' };
  if (WORK_ITEM_ID.test(entry)) return { index, entry, kind: 'current', repositoryId: currentRepositoryId, workItemId: entry };
  const match = GLOBAL_WORK_ITEM.exec(entry);
  if (!match || match[2] !== match[3]) return { index, entry, kind: 'invalid', problem: 'form' };
  let repositoryId: string;
  try {
    repositoryId = decodeURIComponent(match[1]!);
  } catch {
    return { index, entry, kind: 'invalid', problem: 'encoding' };
  }
  return { index, entry, kind: repositoryId === currentRepositoryId ? 'current' : 'foreign', repositoryId, workItemId: match[2]! };
}

/**
 * Every entry of a record's `dependsOn`, in declaration order, classified by {@link classifyDependency}; no entry is
 * dropped. A record without a `dependsOn` array declares none: a non-array value is left to schema validation.
 */
export function declaredDependencies(record: unknown, currentRepositoryId: string): DeclaredDependency[] {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const dependsOn = (record as Record<string, unknown>).dependsOn;
  if (!Array.isArray(dependsOn)) return [];
  return dependsOn.map((entry, index) => classifyDependency(entry, index, currentRepositoryId));
}

/** The work-item IDs of the current-repository entries, each once, in declaration order: the edges of the dependency graph. */
function currentRepositoryEdges(declared: readonly DeclaredDependency[]): string[] {
  return [...new Set(declared.flatMap((dependency) => dependency.kind === 'current' ? [dependency.workItemId] : []))];
}

/** A rendering of an entry for findings: strings as JSON strings, any other value as JSON. */
function shownEntry(entry: unknown): string {
  return JSON.stringify(entry) ?? String(entry);
}

function isWorkItemDefinition(resolved: ReferenceResolutionReport, workItemId: string): boolean {
  return resolved.valid
    && resolved.resolution !== null
    && resolved.resolution.repositoryPath === `.docs/work-items/${workItemId}/work-item.json`;
}

function unresolvedReason(resolved: ReferenceResolutionReport, workItemId: string): string {
  const detail = resolved.findings.length > 0
    ? resolved.findings.join(' ')
    : `resolved to ${resolved.resolution?.repositoryPath ?? 'no document'} instead of .docs/work-items/${workItemId}/work-item.json`;
  return `Dependency ${workItemId} does not resolve to a work-item definition: ${detail}`;
}

/**
 * Validates the root `dependsOn` declarations of one work item.
 *
 * Every entry is classified by its (repository ID, work-item ID) identity, the repository ID being compared with
 * `repositoryIdentifier` of `repositoryRoot`. An entry of the current repository, bare or global, is resolved once
 * through its bare ID with the repository reference resolver and must resolve to the work-item.json definition of
 * a different work item; it gets exactly the reference a bare ID gets. An entry naming another repository's work
 * item is listed as one `pending` reference, because other repositories are not read. An entry whose identity
 * repeats an earlier entry's is a duplicate finding at the later index, unless the two strings are equal, which
 * the schema's `uniqueItems` already reports. In a work-item/v4 record, a root entry the schema accepts but that names
 * no repository, a global work-item reference whose repository segment does not percent-decode, is a finding at its
 * index; every other invalid root entry, and every global entry of a v2 or v3 record, whose schema accepts bare IDs
 * only, is left to schema validation, which rejects it, so no invalid entry is reported twice.
 *
 * Declared current-repository dependencies are then traversed depth-first from the validated work item; every
 * dependency record is read at most once, every record that cannot be read beyond the first level is reported
 * once, and every invalid entry of a traversed dependency record is reported once. Each cycle closed by a
 * depth-first back edge is reported once with its ordered path, so any cyclic dependency reachable from the
 * validated work item yields at least one cycle finding; elementary cycles that share edges with a reported
 * cycle are not all enumerated. Only declared `dependsOn` entries of the current repository are edges; entries
 * naming another repository are not followed.
 */
export async function validateWorkItemDependencies(
  repositoryRoot: string,
  schemaRoot: string,
  workItemId: string,
  workItemObject: unknown,
): Promise<WorkItemDependencyValidation> {
  const references: ReferenceFinding[] = [];
  const findings: string[] = [];
  const remediation: string[] = [];
  const rootDependsOn = workItemObject && typeof workItemObject === 'object' && !Array.isArray(workItemObject)
    ? (workItemObject as Record<string, unknown>).dependsOn
    : undefined;
  if (!Array.isArray(rootDependsOn)) return { references, findings, remediation };

  const currentRepositoryId = await repositoryIdentifier(repositoryRoot);
  const schemaAcceptsGlobalEntries = (workItemObject as Record<string, unknown>).schema === GLOBAL_DEPENDENCY_SCHEMA;
  const rootDeclared = declaredDependencies(workItemObject, currentRepositoryId);
  const recordPath = (id: string): string => `.docs/work-items/${id}/work-item.json`;

  const resolutions = new Map<string, ReferenceResolutionReport>();
  const resolve = async (id: string): Promise<ReferenceResolutionReport> => {
    let resolved = resolutions.get(id);
    if (!resolved) {
      resolved = await resolveReference(repositoryRoot, schemaRoot, id);
      resolutions.set(id, resolved);
    }
    return resolved;
  };

  let selfReported = false;
  const firstIndexByIdentity = new Map<string, DeclaredDependency & { readonly kind: 'current' | 'foreign' }>();
  for (const dependency of rootDeclared) {
    if (dependency.kind === 'invalid') {
      if (dependency.problem === 'encoding' && schemaAcceptsGlobalEntries) {
        const path = `$.dependsOn[${dependency.index}]`;
        findings.push(`Dependency policy: ${path}: ${shownEntry(dependency.entry)} is ${invalidDependencyReason(dependency)}, so it names no repository.`);
        remediation.push(`Correct the percent-encoding of the repository segment of ${path} in ${recordPath(workItemId)}, or remove the entry.`);
      }
      continue;
    }
    const { index, entry, repositoryId, workItemId: dependencyId } = dependency;
    const path = `$.dependsOn[${index}]`;
    const identity = JSON.stringify([repositoryId, dependencyId]);
    const first = firstIndexByIdentity.get(identity);
    if (!first) firstIndexByIdentity.set(identity, dependency);
    else if (first.entry !== entry) {
      // Equal strings are already reported by the schema's uniqueItems; this catches equal identities written differently.
      findings.push(`Dependency policy: ${path}: duplicates $.dependsOn[${first.index}]; both name ${dependencyId} of repository ${repositoryId}.`);
      remediation.push(`Remove the duplicate entry ${path} (${entry}) from the dependsOn array of ${recordPath(workItemId)}.`);
    }
    if (dependency.kind === 'foreign') {
      references.push({
        path,
        value: entry,
        category: 'pending',
        syntaxValid: true,
        resolved: false,
        reason: `Dependency ${dependencyId} of repository ${repositoryId} is in another repository, which work-item validation does not read; it is not resolved and does not fail validation.`,
        remediation: 'No action required: dependencies on other repositories are not resolved yet.',
      });
      continue;
    }
    if (dependencyId === workItemId && !selfReported) {
      // Reported once as a self dependency; the entry is still resolved and listed below, and is never a cycle edge.
      findings.push(`Dependency policy: ${path}: ${workItemId} declares a dependency on itself.`);
      remediation.push(`Remove ${entry} from the dependsOn array of ${recordPath(workItemId)}.`);
      selfReported = true;
    }
    const resolved = await resolve(dependencyId);
    const ok = isWorkItemDefinition(resolved, dependencyId);
    references.push({
      path,
      value: entry,
      category: 'target',
      syntaxValid: true,
      resolved: ok,
      reason: ok ? 'Dependency resolved to its work-item definition.' : unresolvedReason(resolved, dependencyId),
      remediation: ok
        ? 'No remediation required.'
        : `Qualify ${dependencyId} with a work-item.json definition, or remove it from dependsOn.`,
    });
  }

  // Depth-first traversal over declared current-repository dependencies. White = unvisited, gray = on the stack, black = done.
  const state = new Map<string, 'gray' | 'black'>();
  const stack: string[] = [];
  const reportedCycles = new Set<string>();
  const reportedUnreadable = new Set<string>();
  const directDependencies = new Set(currentRepositoryEdges(rootDeclared));

  const dependenciesOf = async (id: string, dependent: string): Promise<string[] | undefined> => {
    if (id === workItemId) return currentRepositoryEdges(rootDeclared);
    const resolved = await resolve(id);
    if (!isWorkItemDefinition(resolved, id)) {
      // First-level failures are already reported as unresolved $.dependsOn references.
      if (!directDependencies.has(id) && !reportedUnreadable.has(id)) {
        reportedUnreadable.add(id);
        findings.push(`Dependency policy: ${id}, required by ${dependent}, cannot be read: ${unresolvedReason(resolved, id)}`);
        remediation.push(`Qualify or repair ${recordPath(id)}, or remove ${id} from the dependsOn array of ${dependent}.`);
      }
      return undefined;
    }
    const declared = declaredDependencies(resolved.resolution!.data, currentRepositoryId);
    // Each record is visited once, so each invalid entry of a dependency record is reported once.
    for (const dependency of declared) {
      if (dependency.kind !== 'invalid') continue;
      findings.push(`Dependency policy: ${id}, required by ${dependent}, declares an invalid dependsOn entry at $.dependsOn[${dependency.index}]: ${shownEntry(dependency.entry)} is ${invalidDependencyReason(dependency)}.`);
      remediation.push(`Replace or remove $.dependsOn[${dependency.index}] in ${recordPath(id)}.`);
    }
    return currentRepositoryEdges(declared);
  };

  const visit = async (id: string, dependent: string): Promise<void> => {
    state.set(id, 'gray');
    stack.push(id);
    const dependencies = await dependenciesOf(id, dependent);
    for (const dependency of dependencies ?? []) {
      // The validated work item's self entry is reported above as a self dependency, not as a cycle.
      if (id === workItemId && dependency === workItemId) continue;
      const dependencyState = state.get(dependency);
      if (dependencyState === 'gray') {
        const cycle = [...stack.slice(stack.indexOf(dependency)), dependency];
        const key = cycleKey(cycle);
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          findings.push(`Dependency policy: dependency cycle ${cycle.join(' -> ')}.`);
          remediation.push(`Remove one dependsOn edge from the cycle ${cycle.join(' -> ')}.`);
        }
      } else if (dependencyState === undefined) {
        await visit(dependency, id);
      }
    }
    stack.pop();
    state.set(id, 'black');
  };
  await visit(workItemId, workItemId);

  return { references, findings, remediation };
}

/** A rotation-independent key so the same cycle is reported once. */
function cycleKey(cycle: readonly string[]): string {
  const nodes = cycle.slice(0, -1);
  const start = nodes.indexOf([...nodes].sort()[0]!);
  return [...nodes.slice(start), ...nodes.slice(0, start)].join('>');
}
