import { parseStoredDependency, type ComparedRepository } from './dependency-reference.js';
import { ForeignWorkItemReader, type RepositoryRegistry } from './foreign-work-items.js';
import { repositoryIdentifier } from './global-reference.js';
import { resolveReference, type ReferenceResolutionReport } from './reference-resolution.js';
import type { ReferenceFinding } from './work-item-validation.js';

/** The only work-item schema whose `dependsOn` accepts the global work-item form; v2 and v3 accept bare IDs only. */
const GLOBAL_DEPENDENCY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
/** The global work-item form with any repository segment: what the work-item/v4 schema accepts, decodable or not. */
const GLOBAL_WORK_ITEM = /^sdlc:\/\/repo\/(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+\/([A-Z]{1,10}-[0-9]+)#work-item\.json%23work-item\/([A-Z]{1,10}-[0-9]+)$/u;

export interface WorkItemDependencyValidation {
  /** One reference per valid `dependsOn` entry, at `$.dependsOn[<index>]`: a target, or pending for a repository that is not available. */
  readonly references: readonly ReferenceFinding[];
  /** Work-item findings prefixed with `Dependency policy:`. */
  readonly findings: readonly string[];
  /** One remediation per finding, in the same order. */
  readonly remediation: readonly string[];
}

/**
 * One `dependsOn` entry, classified. Its identity is the pair (repository ID, work-item ID), with the repository ID
 * percent-decoded. `current` is a bare ID or a global reference to the current repository, `foreign` a global
 * reference to another repository, and `invalid` any other value. `repositoryId` is the id the work item is read and
 * named by, and `identity` the one it is compared by (see {@link ComparedRepository}). An invalid entry's `problem` is `encoding` for a
 * global work-item reference whose repository segment does not percent-decode, a string the work-item/v4 schema
 * accepts, and `form` for every other value, which the schema rejects.
 */
export type DeclaredDependency =
  | { readonly index: number; readonly entry: string; readonly kind: 'current' | 'foreign'; readonly repositoryId: string; readonly identity: string; readonly workItemId: string }
  | { readonly index: number; readonly entry: unknown; readonly kind: 'invalid'; readonly problem: 'form' | 'encoding' };

/** Why an invalid entry cannot be used, for findings. */
export function invalidDependencyReason(dependency: DeclaredDependency & { readonly kind: 'invalid' }): string {
  return dependency.problem === 'encoding'
    ? 'a global work-item reference whose repository segment is not valid percent-encoding'
    : 'neither a work-item ID nor a global work-item reference';
}

/**
 * How the repository of a global reference is read and compared, so that every spelling of one repository is one
 * (WI-0384): see `DependencyRepositories.compared`. Without one an ID names only the repository it spells.
 */
export type RepositoryIdComparison = (repositoryId: string) => ComparedRepository;

const spelledRepository: RepositoryIdComparison = (repositoryId) => ({ repositoryId, identity: repositoryId });

/**
 * Classify one `dependsOn` entry of a record held by the repository `currentRepositoryId`. A bare ID names a work
 * item of that repository; a global work-item reference names the repository its percent-decoded repository
 * segment names, passed through `comparison` and compared with `currentRepositoryId`. Anything else, including a
 * global reference whose selector names a different work item or whose encoding cannot be decoded, is invalid.
 */
export function classifyDependency(entry: unknown, index: number, currentRepositoryId: string, comparison: RepositoryIdComparison = spelledRepository): DeclaredDependency {
  if (typeof entry !== 'string') return { index, entry, kind: 'invalid', problem: 'form' };
  const stored = parseStoredDependency(entry);
  if (stored === null) {
    const match = GLOBAL_WORK_ITEM.exec(entry);
    return { index, entry, kind: 'invalid', problem: match !== null && match[1] === match[2] ? 'encoding' : 'form' };
  }
  const { repositoryId, identity } = stored.repositoryId === null
    ? { repositoryId: currentRepositoryId, identity: currentRepositoryId }
    : comparison(stored.repositoryId);
  return { index, entry, kind: identity === currentRepositoryId ? 'current' : 'foreign', repositoryId, identity, workItemId: stored.workItemId };
}

/**
 * Every entry of a record's `dependsOn`, in declaration order, classified by {@link classifyDependency}; no entry is
 * dropped. A record without a `dependsOn` array declares none: a non-array value is left to schema validation.
 */
export function declaredDependencies(record: unknown, currentRepositoryId: string, comparison?: RepositoryIdComparison): DeclaredDependency[] {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const dependsOn = (record as Record<string, unknown>).dependsOn;
  if (!Array.isArray(dependsOn)) return [];
  return dependsOn.map((entry, index) => classifyDependency(entry, index, currentRepositoryId, comparison));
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

/** The (repository identity, work-item ID) identity of a dependency, as a map key. */
function identityKey(identity: string, workItemId: string): string {
  return JSON.stringify([identity, workItemId]);
}

/** One node of the dependency traversal: a work item of the validated repository or of another repository. */
interface DependencyNode {
  readonly key: string;
  readonly identity: string;
  readonly repositoryId: string;
  readonly workItemId: string;
}

/** What one dependency record resolved to during traversal. */
type NodeRecord =
  | { readonly status: 'record'; readonly data: unknown }
  | { readonly status: 'failed'; readonly reason: string; readonly remediation: string }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * Validates the root `dependsOn` declarations of one work item.
 *
 * Every entry is classified by its (repository ID, work-item ID) identity, the repository ID being compared with
 * `repositoryIdentifier` of `repositoryRoot`. An entry of the current repository, bare or global, is resolved once
 * through its bare ID with the repository reference resolver and must resolve to the work-item.json definition of
 * a different work item; it gets exactly the reference a bare ID gets. An entry naming another repository's work
 * item is read through `registry` (see {@link ForeignWorkItemReader}): from the committed tree of the primary branch
 * of the registered checkout whose repository ID matches. Its record is a resolved `target` reference; a missing,
 * request-only, or unreadable record is an unresolved `target` reference; a repository that is not available (not
 * registered, checkout missing, no primary branch) keeps the entry a `pending` reference that does not fail
 * validation. Without a registry nothing is registered, so every such entry is `pending`. An entry whose identity
 * repeats an earlier entry's is a duplicate finding at the later index, unless the two strings are equal, which
 * the schema's `uniqueItems` already reports. In a work-item/v4 record, a root entry the schema accepts but that names
 * no repository, a global work-item reference whose repository segment does not percent-decode, is a finding at its
 * index; every other invalid root entry, and every global entry of a v2 or v3 record, whose schema accepts bare IDs
 * only, is left to schema validation, which rejects it, so no invalid entry is reported twice.
 *
 * Declared dependencies are then traversed depth-first from the validated work item, keyed on their identity. The
 * entries of a record are classified with the repository that holds the record as the current one, so a bare ID
 * inside another repository's record names that repository; an entry naming the validated repository resolves as
 * its bare ID resolves there, whatever the registry holds. Every dependency record is read at most once, every
 * record that cannot be read or does not exist in an available repository beyond the first level is reported once,
 * an entry whose repository is not available is neither followed nor reported, and every invalid entry of a
 * traversed dependency record is reported once. Each cycle closed by a depth-first back edge is reported once with
 * its ordered path, written with bare IDs when every node is in the validated repository and otherwise with every
 * node as `<repository-id>/<WI>`, so any cyclic dependency reachable from the validated work item yields at least
 * one cycle finding; elementary cycles that share edges with a reported cycle are not all enumerated.
 */
export async function validateWorkItemDependencies(
  repositoryRoot: string,
  schemaRoot: string,
  workItemId: string,
  workItemObject: unknown,
  registry: RepositoryRegistry = {},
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
  const reader = new ForeignWorkItemReader(registry, repositoryRoot);
  const comparison: RepositoryIdComparison = (repositoryId) => reader.repositories.compared(repositoryId);
  const rootDeclared = declaredDependencies(workItemObject, currentRepositoryId, comparison);
  const recordPath = (id: string): string => `.docs/work-items/${id}/work-item.json`;
  const nodeOf = ({ identity, repositoryId, workItemId: id }: Omit<DependencyNode, 'key'>): DependencyNode =>
    ({ key: identityKey(identity, id), identity, repositoryId, workItemId: id });
  const qualified = (node: DependencyNode): string => `${node.repositoryId}/${node.workItemId}`;
  const shown = (node: DependencyNode): string => node.identity === currentRepositoryId ? node.workItemId : qualified(node);

  const resolutions = new Map<string, ReferenceResolutionReport>();
  const resolve = async (id: string): Promise<ReferenceResolutionReport> => {
    let resolved = resolutions.get(id);
    if (!resolved) {
      resolved = await resolveReference(repositoryRoot, schemaRoot, id);
      resolutions.set(id, resolved);
    }
    return resolved;
  };

  /** Read one dependency record: of the validated repository through the reference resolver, of another through the reader. */
  const records = new Map<string, Promise<NodeRecord>>();
  const recordOf = (node: DependencyNode): Promise<NodeRecord> => {
    let pending = records.get(node.key);
    if (!pending) {
      pending = readRecord(node);
      records.set(node.key, pending);
    }
    return pending;
  };
  const readRecord = async (node: DependencyNode): Promise<NodeRecord> => {
    const { repositoryId, workItemId: id } = node;
    if (node.identity === currentRepositoryId) {
      const resolved = await resolve(id);
      return isWorkItemDefinition(resolved, id)
        ? { status: 'record', data: resolved.resolution!.data }
        : { status: 'failed', reason: unresolvedReason(resolved, id), remediation: `Qualify ${id} with a work-item.json definition, or remove it from dependsOn.` };
    }
    const foreign = await reader.read(repositoryId, id);
    if (foreign.status === 'record') return { status: 'record', data: foreign.record };
    if (foreign.status === 'unavailable') {
      return { status: 'unavailable', reason: `Dependency ${id} of repository ${repositoryId} is in another repository that is not available: ${foreign.detail}; it is not resolved and does not fail validation.` };
    }
    const what = foreign.status === 'request-only' ? 'is request-only' : foreign.status === 'missing' ? 'does not exist' : 'cannot be read';
    return {
      status: 'failed',
      reason: `Dependency ${id} of repository ${repositoryId} ${what} on the primary branch of its registered checkout: ${foreign.detail}.`,
      remediation: `Qualify ${id} in repository ${repositoryId} and commit its work-item.json to branch ${foreign.checkout.branch} of ${foreign.checkout.root}, or remove it from dependsOn.`,
    };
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
    const identity = identityKey(dependency.identity, dependencyId);
    const first = firstIndexByIdentity.get(identity);
    if (!first) firstIndexByIdentity.set(identity, dependency);
    else if (first.entry !== entry) {
      // Equal strings are already reported by the schema's uniqueItems; this catches equal identities written differently.
      findings.push(`Dependency policy: ${path}: duplicates $.dependsOn[${first.index}]; both name ${dependencyId} of repository ${repositoryId}.`);
      remediation.push(`Remove the duplicate entry ${path} (${entry}) from the dependsOn array of ${recordPath(workItemId)}.`);
    }
    if (dependency.kind === 'foreign') {
      const record = await recordOf(nodeOf(dependency));
      references.push(record.status === 'unavailable'
        ? {
          path,
          value: entry,
          category: 'pending',
          syntaxValid: true,
          resolved: false,
          reason: record.reason,
          remediation: `No action required; to resolve it, register a local checkout of ${repositoryId} in the repositories map of the sdlc configuration (run scripts/install.mjs in that checkout).`,
        }
        : {
          path,
          value: entry,
          category: 'target',
          syntaxValid: true,
          resolved: record.status === 'record',
          reason: record.status === 'record' ? `Dependency ${dependencyId} of repository ${repositoryId} resolved to its work-item definition.` : record.reason,
          remediation: record.status === 'record' ? 'No remediation required.' : record.remediation,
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

  /** The dependencies a record declares, each identity once, in declaration order: the edges of the dependency graph. */
  const edges = (declared: readonly DeclaredDependency[]): DependencyNode[] => {
    const seen = new Set<string>();
    const nodes: DependencyNode[] = [];
    for (const dependency of declared) {
      if (dependency.kind === 'invalid') continue;
      const node = nodeOf(dependency);
      if (seen.has(node.key)) continue;
      seen.add(node.key);
      nodes.push(node);
    }
    return nodes;
  };

  // Depth-first traversal over declared dependencies, by identity. White = unvisited, gray = on the stack, black = done.
  const root = nodeOf({ identity: currentRepositoryId, repositoryId: currentRepositoryId, workItemId });
  const state = new Map<string, 'gray' | 'black'>();
  const stack: DependencyNode[] = [];
  const reportedCycles = new Set<string>();
  const reportedUnreadable = new Set<string>();
  const rootEdges = edges(rootDeclared);
  const directDependencies = new Set(rootEdges.map((node) => node.key));

  const dependenciesOf = async (node: DependencyNode, dependent: DependencyNode): Promise<DependencyNode[] | undefined> => {
    if (node.key === root.key) return rootEdges;
    const record = await recordOf(node);
    // An unavailable repository is not followed and not reported: the root entry is already a pending reference.
    if (record.status === 'unavailable') return undefined;
    if (record.status === 'failed') {
      // First-level failures are already reported as unresolved $.dependsOn references.
      if (!directDependencies.has(node.key) && !reportedUnreadable.has(node.key)) {
        reportedUnreadable.add(node.key);
        findings.push(`Dependency policy: ${shown(node)}, required by ${shown(dependent)}, cannot be read: ${record.reason}`);
        remediation.push(node.identity === currentRepositoryId
          ? `Qualify or repair ${recordPath(node.workItemId)}, or remove ${node.workItemId} from the dependsOn array of ${shown(dependent)}.`
          : `${record.remediation} Otherwise remove it from the dependsOn array of ${shown(dependent)}.`);
      }
      return undefined;
    }
    // Entries are classified with the repository that holds the record as the current one: a bare ID names it.
    const declared = declaredDependencies(record.data, node.repositoryId, comparison);
    // Each record is visited once, so each invalid entry of a dependency record is reported once.
    for (const dependency of declared) {
      if (dependency.kind !== 'invalid') continue;
      findings.push(`Dependency policy: ${shown(node)}, required by ${shown(dependent)}, declares an invalid dependsOn entry at $.dependsOn[${dependency.index}]: ${shownEntry(dependency.entry)} is ${invalidDependencyReason(dependency)}.`);
      remediation.push(node.identity === currentRepositoryId
        ? `Replace or remove $.dependsOn[${dependency.index}] in ${recordPath(node.workItemId)}.`
        : `Replace or remove $.dependsOn[${dependency.index}] in ${recordPath(node.workItemId)} of repository ${node.repositoryId}.`);
    }
    return edges(declared);
  };

  const visit = async (node: DependencyNode, dependent: DependencyNode): Promise<void> => {
    state.set(node.key, 'gray');
    stack.push(node);
    const dependencies = await dependenciesOf(node, dependent);
    for (const dependency of dependencies ?? []) {
      // The validated work item's self entry is reported above as a self dependency, not as a cycle.
      if (node.key === root.key && dependency.key === root.key) continue;
      const dependencyState = state.get(dependency.key);
      if (dependencyState === 'gray') {
        const cycle = [...stack.slice(stack.findIndex((candidate) => candidate.key === dependency.key)), dependency];
        const local = cycle.every((candidate) => candidate.identity === currentRepositoryId);
        const nodes = cycle.map((candidate) => local ? candidate.workItemId : qualified(candidate));
        const key = cycleKey(cycle.map((candidate) => candidate.key));
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          findings.push(`Dependency policy: dependency cycle ${nodes.join(' -> ')}.`);
          remediation.push(`Remove one dependsOn edge from the cycle ${nodes.join(' -> ')}.`);
        }
      } else if (dependencyState === undefined) {
        await visit(dependency, node);
      }
    }
    stack.pop();
    state.set(node.key, 'black');
  };
  await visit(root, root);

  return { references, findings, remediation };
}

/** A rotation-independent key so the same cycle is reported once. */
function cycleKey(cycle: readonly string[]): string {
  const nodes = cycle.slice(0, -1);
  const start = nodes.indexOf([...nodes].sort()[0]!);
  return [...nodes.slice(start), ...nodes.slice(0, start)].join('>');
}
