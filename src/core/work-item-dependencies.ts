import { resolveReference, type ReferenceResolutionReport } from './reference-resolution.js';
import type { ReferenceFinding } from './work-item-validation.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

export interface WorkItemDependencyValidation {
  /** One target reference per well-formed `dependsOn` entry, at `$.dependsOn[<index>]`. */
  readonly references: readonly ReferenceFinding[];
  /** Work-item findings prefixed with `Dependency policy:`. */
  readonly findings: readonly string[];
  /** One remediation per finding, in the same order. */
  readonly remediation: readonly string[];
}

/** Returns the well-formed work-item identifiers declared in a record's `dependsOn`; malformed values are left to schema validation. */
export function declaredDependencies(record: unknown): string[] {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const dependsOn = (record as Record<string, unknown>).dependsOn;
  if (!Array.isArray(dependsOn)) return [];
  return dependsOn.filter((entry): entry is string => typeof entry === 'string' && WORK_ITEM_ID.test(entry));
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
 * Each declared entry is resolved once through the repository reference resolver and must resolve to the
 * work-item.json definition of a different work item. Declared dependencies are then traversed depth-first
 * from the validated work item; every dependency record is read at most once, and every record that cannot be
 * read beyond the first level is reported once. Each cycle closed by a depth-first back edge is reported once
 * with its ordered path, so any cyclic dependency reachable from the validated work item yields at least one
 * cycle finding; elementary cycles that share edges with a reported cycle are not all enumerated. Only
 * declared `dependsOn` entries are edges.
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
  for (let index = 0; index < rootDependsOn.length; index += 1) {
    const entry = rootDependsOn[index];
    if (typeof entry !== 'string' || !WORK_ITEM_ID.test(entry)) continue;
    const path = `$.dependsOn[${index}]`;
    if (entry === workItemId && !selfReported) {
      // Reported once as a self dependency; the entry is still resolved and listed below, and is never a cycle edge.
      findings.push(`Dependency policy: ${path}: ${workItemId} declares a dependency on itself.`);
      remediation.push(`Remove ${workItemId} from the dependsOn array of .docs/work-items/${workItemId}/work-item.json.`);
      selfReported = true;
    }
    const resolved = await resolve(entry);
    const ok = isWorkItemDefinition(resolved, entry);
    references.push({
      path,
      value: entry,
      category: 'target',
      syntaxValid: true,
      resolved: ok,
      reason: ok ? 'Dependency resolved to its work-item definition.' : unresolvedReason(resolved, entry),
      remediation: ok
        ? 'No remediation required.'
        : `Qualify ${entry} with a work-item.json definition, or remove it from dependsOn.`,
    });
  }

  // Depth-first traversal over declared dependencies. White = unvisited, gray = on the stack, black = done.
  const state = new Map<string, 'gray' | 'black'>();
  const stack: string[] = [];
  const reportedCycles = new Set<string>();
  const reportedUnreadable = new Set<string>();
  const directDependencies = new Set(declaredDependencies(workItemObject));

  const dependenciesOf = async (id: string, dependent: string): Promise<string[] | undefined> => {
    if (id === workItemId) return declaredDependencies(workItemObject);
    const resolved = await resolve(id);
    if (!isWorkItemDefinition(resolved, id)) {
      // First-level failures are already reported as unresolved $.dependsOn references.
      if (!directDependencies.has(id) && !reportedUnreadable.has(id)) {
        reportedUnreadable.add(id);
        findings.push(`Dependency policy: ${id}, required by ${dependent}, cannot be read: ${unresolvedReason(resolved, id)}`);
        remediation.push(`Qualify or repair .docs/work-items/${id}/work-item.json, or remove ${id} from the dependsOn array of ${dependent}.`);
      }
      return undefined;
    }
    return declaredDependencies(resolved.resolution!.data);
  };

  const visit = async (id: string, dependent: string): Promise<void> => {
    state.set(id, 'gray');
    stack.push(id);
    const dependencies = await dependenciesOf(id, dependent);
    for (const dependency of [...new Set(dependencies ?? [])]) {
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
