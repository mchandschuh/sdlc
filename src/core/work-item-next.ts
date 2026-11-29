import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverWorkItems, type WorkItemSummary } from './discovery.js';
import { repositoryIdentifier } from './global-reference.js';
import { declaredDependencies, invalidDependencyReason, type DeclaredDependency } from './work-item-dependencies.js';
import { DEFAULT_REQUEST_PRIORITY, isRequestPriority, parseRequestDocument, REQUEST_PRIORITIES, type RequestPriority } from './work-item-request.js';

export const WORK_ITEM_NEXT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v2' as const;

/** A declared dependency that is not `complete`; `status` is null when no record was discovered for it. */
export interface WorkItemBlocker {
  readonly workItemId: string;
  readonly status: string | null;
}

/** A non-complete work item passed over because at least one declared dependency is not `complete`. */
export interface SkippedWorkItem extends WorkItemSummary {
  readonly blockedBy: readonly WorkItemBlocker[];
}

export interface WorkItemSelection {
  readonly selection: 'selected' | 'none';
  readonly workItem: WorkItemSummary | null;
  readonly skipped: readonly SkippedWorkItem[];
}

export interface WorkItemNextReport extends WorkItemSelection {
  readonly schema: typeof WORK_ITEM_NEXT_SCHEMA;
  readonly findings: readonly string[];
}

/** The rank of a priority: 0 for `urgent` through 4 for `nit`; anything else ranks as `medium`, the WI-0072 default. */
export function priorityRank(priority: unknown): number {
  return REQUEST_PRIORITIES.indexOf(isRequestPriority(priority) ? priority : DEFAULT_REQUEST_PRIORITY);
}

/**
 * Select the non-complete work item with the highest priority whose declared dependencies are all
 * discovered with status exactly `complete`, the first in the given order among equal priorities. The
 * non-complete items are walked by priority, highest first, keeping the given order within a priority;
 * every item passed over before the selection because of an unsatisfied dependency is returned in
 * `skipped`, in that walk order, with its unsatisfied dependencies in declaration order. Only each item's
 * own dependencies are checked; a dependency that was not discovered blocks with status null, so missing,
 * unreadable, self, and cyclic dependencies block without separate detection, and the walk always ends.
 * An item for which `isSelectable` returns false is never selected: it is passed over, and listed in
 * `skipped` only when it also has an unsatisfied dependency. Without `priorityOf`, or when every item has
 * the same priority, the walk is the given order.
 */
export function selectNextWorkItem(
  items: readonly WorkItemSummary[],
  dependenciesOf: (item: WorkItemSummary) => readonly string[],
  priorityOf: (item: WorkItemSummary) => RequestPriority | undefined = () => undefined,
  isSelectable: (item: WorkItemSummary) => boolean = () => true,
): WorkItemSelection {
  const statuses = new Map(items.map((item) => [item.workItemId, item.status]));
  const skipped: SkippedWorkItem[] = [];
  // Array.prototype.sort is stable, so equal priorities keep the given (discovery) order.
  const walk = items
    .filter((item) => item.status !== 'complete')
    .map((item) => ({ item, rank: priorityRank(priorityOf(item)) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ item }) => item);
  for (const item of walk) {
    const blockedBy = [...new Set(dependenciesOf(item))]
      .map((workItemId) => ({ workItemId, status: statuses.get(workItemId) ?? null }))
      .filter((dependency) => dependency.status !== 'complete');
    if (blockedBy.length > 0) skipped.push({ ...item, blockedBy });
    else if (isSelectable(item)) return { selection: 'selected', workItem: item, skipped };
  }
  return { selection: 'none', workItem: null, skipped };
}

/** What the selection needs from one discovered work item: its declared dependencies and its priority. */
interface SelectionFacts {
  /** The work-item IDs of the current-repository entries, bare or global. */
  readonly dependencies: readonly string[];
  /** The entries `next` cannot evaluate: invalid entries and global references to another repository. */
  readonly unevaluable: readonly DeclaredDependency[];
  readonly priority: RequestPriority | undefined;
}

/**
 * The declared dependencies and the priority of a discovered work item. A work-item.json record gives its
 * `dependsOn` and `priority`; a request-only item declares no dependencies and takes the front-matter
 * priority of its request document. A missing or invalid priority, and a `# Title` request, give
 * undefined, which ranks as `medium`.
 */
async function readSelectionFacts(repositoryRoot: string, currentRepositoryId: string, item: WorkItemSummary): Promise<SelectionFacts> {
  try {
    const source = await readFile(join(repositoryRoot, item.path), 'utf8');
    if (!item.path.endsWith('/work-item.json')) return { dependencies: [], unevaluable: [], priority: parseRequestDocument(source)?.priority };
    const record: unknown = JSON.parse(source);
    const priority = typeof record === 'object' && record !== null ? (record as { priority?: unknown }).priority : undefined;
    const declared = declaredDependencies(record, currentRepositoryId);
    return {
      dependencies: declared.flatMap((dependency) => dependency.kind === 'current' ? [dependency.workItemId] : []),
      unevaluable: declared.filter((dependency) => dependency.kind !== 'current'),
      priority: isRequestPriority(priority) ? priority : undefined,
    };
  } catch {
    // Discovery has just read this file; a file that changed in between is treated as declaring nothing.
    return { dependencies: [], unevaluable: [], priority: undefined };
  }
}

/** One finding naming a work item that `next` does not select and every entry it cannot evaluate. */
function unevaluableFinding(item: WorkItemSummary, unevaluable: readonly DeclaredDependency[]): string {
  const entries = unevaluable.map((dependency) => dependency.kind === 'invalid'
    ? `$.dependsOn[${dependency.index}] ${JSON.stringify(dependency.entry) ?? String(dependency.entry)} (${invalidDependencyReason(dependency)})`
    : `$.dependsOn[${dependency.index}] ${JSON.stringify(dependency.entry)} (${dependency.workItemId} of repository ${dependency.repositoryId}, which is not read)`);
  return `${item.workItemId} is not selected: its dependsOn has entries work-item next cannot evaluate: ${entries.join('; ')}.`;
}

/**
 * Discover the work items of a repository and select the ready one with the highest priority: the first,
 * in discovery order, among the highest-priority work items whose declared dependencies are complete. An
 * entry naming the current repository, bare or global, is evaluated by that work item's discovered status;
 * a work item with an invalid entry, or one naming another repository's work item, is never selected and is
 * reported in `findings`, after the discovery findings, in discovery order.
 */
export async function nextWorkItem(repositoryRoot: string): Promise<WorkItemNextReport> {
  const report = await discoverWorkItems(repositoryRoot);
  const currentRepositoryId = await repositoryIdentifier(repositoryRoot);
  const facts = new Map<string, SelectionFacts>();
  for (const item of report.items) {
    if (item.status !== 'complete') facts.set(item.workItemId, await readSelectionFacts(repositoryRoot, currentRepositoryId, item));
  }
  const selection = selectNextWorkItem(
    report.items,
    (item) => facts.get(item.workItemId)?.dependencies ?? [],
    (item) => facts.get(item.workItemId)?.priority,
    (item) => (facts.get(item.workItemId)?.unevaluable.length ?? 0) === 0,
  );
  const dependencyFindings = report.items.flatMap((item) => {
    const unevaluable = facts.get(item.workItemId)?.unevaluable ?? [];
    return unevaluable.length > 0 ? [unevaluableFinding(item, unevaluable)] : [];
  });
  return { schema: WORK_ITEM_NEXT_SCHEMA, ...selection, findings: [...report.findings, ...dependencyFindings] };
}
