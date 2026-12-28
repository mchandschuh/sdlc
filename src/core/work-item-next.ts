import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverWorkItems, type WorkItemSummary } from './discovery.js';
import type { DependencyRepositories } from './dependency-reference.js';
import { ForeignWorkItemReader, RequestWaits, requestCycleReason, type ForeignWorkItem, type OwnRequestDependencies, type RepositoryRegistry } from './foreign-work-items.js';
import { declaredDependencies, invalidDependencyReason, type DeclaredDependency } from './work-item-dependencies.js';
import { DEFAULT_REQUEST_PRIORITY, isRequestPriority, parseRequestDocument, REQUEST_PRIORITIES, type RequestPriority } from './work-item-request.js';

export const WORK_ITEM_NEXT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v3' as const;

/**
 * Why a dependency blocks: `incomplete` when its record exists and is not `complete` (a request-only work item is
 * `written`), `missing` when no record was found for it, and `unavailable` when it names another repository that no
 * registered, existing checkout with a primary branch provides.
 */
export type BlockerReason = 'incomplete' | 'missing' | 'unavailable';

/**
 * A declared dependency that is not `complete`: the entry as declared, the work-item ID it names, its status (null
 * when no record was found), and why it blocks.
 */
export interface WorkItemBlocker {
  readonly workItemId: string;
  readonly dependency: string;
  readonly status: string | null;
  readonly reason: BlockerReason;
}

/** A declared dependency as the selection evaluates it: the entry, the work-item ID it names, and its state. */
export interface EvaluatedDependency {
  readonly dependency: string;
  readonly workItemId: string;
  /** The status found for it, null when no record was found. */
  readonly status: string | null;
  /** Why it blocks when it is not complete; derived from `status` when absent (null: `missing`, else `incomplete`). */
  readonly reason?: BlockerReason;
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

/**
 * Statuses that end a work item: it is never selected, walked, or listed in `skipped`; only `complete` satisfies a
 * dependency. `rejected` is the decision of a request-only work item (WI-0265): a rejected request is passed over,
 * and a dependency on it blocks with that status.
 */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['complete', 'withdrawn', 'abandoned', 'rejected']);

/** The rank of a priority: 0 for `urgent` through 4 for `nit`; anything else ranks as `medium`, the WI-0072 default. */
export function priorityRank(priority: unknown): number {
  return REQUEST_PRIORITIES.indexOf(isRequestPriority(priority) ? priority : DEFAULT_REQUEST_PRIORITY);
}

/**
 * Select the non-complete work item with the highest priority whose declared dependencies are all `complete`, the
 * first in the given order among equal priorities. A `withdrawn`, `rejected` or `abandoned` item is passed over as a `complete` one is, and never
 * satisfies a dependency. The non-complete items are walked by priority, highest first,
 * keeping the given order within a priority; every item passed over before the selection because of an unsatisfied
 * dependency is returned in `skipped`, in that walk order, with its unsatisfied dependencies in declaration order,
 * each entry once. Only each item's own dependencies are checked. `dependenciesOf` gives each dependency's entry, the
 * work-item ID it names, and its status; an entry without one is evaluated as a work item of the given items, by its
 * discovered status, so missing, unreadable, self, and cyclic dependencies block without separate detection, and the
 * walk always ends. An item for which `isSelectable` returns false is never selected: it is passed over, and listed in
 * `skipped` only when it also has an unsatisfied dependency. Without `priorityOf`, or when every item has the same
 * priority, the walk is the given order.
 */
export function selectNextWorkItem(
  items: readonly WorkItemSummary[],
  dependenciesOf: (item: WorkItemSummary) => readonly (string | EvaluatedDependency)[],
  priorityOf: (item: WorkItemSummary) => RequestPriority | undefined = () => undefined,
  isSelectable: (item: WorkItemSummary) => boolean = () => true,
): WorkItemSelection {
  const statuses = new Map(items.map((item) => [item.workItemId, item.status]));
  const evaluate = (dependency: string | EvaluatedDependency): EvaluatedDependency => typeof dependency === 'string'
    ? { dependency, workItemId: dependency, status: statuses.get(dependency) ?? null }
    : dependency;
  const skipped: SkippedWorkItem[] = [];
  // Array.prototype.sort is stable, so equal priorities keep the given (discovery) order.
  const walk = items
    .filter((item) => !CLOSED_STATUSES.has(item.status))
    .map((item) => ({ item, rank: priorityRank(priorityOf(item)) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ item }) => item);
  for (const item of walk) {
    const seen = new Set<string>();
    const blockedBy: WorkItemBlocker[] = [];
    for (const dependency of dependenciesOf(item).map(evaluate)) {
      if (seen.has(dependency.dependency) || dependency.status === 'complete') continue;
      seen.add(dependency.dependency);
      const reason: BlockerReason = dependency.reason ?? (dependency.status === null ? 'missing' : 'incomplete');
      blockedBy.push({ workItemId: dependency.workItemId, dependency: dependency.dependency, status: dependency.status, reason });
    }
    if (blockedBy.length > 0) skipped.push({ ...item, blockedBy });
    else if (isSelectable(item)) return { selection: 'selected', workItem: item, skipped };
  }
  return { selection: 'none', workItem: null, skipped };
}

/** What the selection needs from one discovered work item: its declared dependencies and its priority. */
interface SelectionFacts {
  /** The valid entries, in declaration order: of the current repository, bare or global, and of other repositories. */
  readonly dependencies: readonly (DeclaredDependency & { readonly kind: 'current' | 'foreign' })[];
  /** The entries `next` cannot evaluate: entries that are neither a bare ID nor a global work-item reference. */
  readonly invalid: readonly (DeclaredDependency & { readonly kind: 'invalid' })[];
  readonly priority: RequestPriority | undefined;
  /**
   * For a request-only item, the work items its request declares in its front-matter `dependsOn` (WI-0156), in
   * declaration order; undefined for a work-item.json record.
   */
  readonly requestDependencies?: readonly string[];
}

/**
 * The declared dependencies and the priority of a discovered work item. A work-item.json record gives its
 * `dependsOn` and `priority`; a request-only item takes the front-matter `dependsOn` and priority of its request
 * document. A missing or invalid priority, and a `# Title` request, give undefined, which ranks as `medium`.
 */
async function readSelectionFacts(repositoryRoot: string, repositories: DependencyRepositories, item: WorkItemSummary): Promise<SelectionFacts> {
  try {
    const source = await readFile(join(repositoryRoot, item.path), 'utf8');
    if (!item.path.endsWith('/work-item.json')) {
      const document = parseRequestDocument(source);
      return { dependencies: [], invalid: [], priority: document?.priority, requestDependencies: document?.dependsOn ?? [] };
    }
    const record: unknown = JSON.parse(source);
    const priority = typeof record === 'object' && record !== null ? (record as { priority?: unknown }).priority : undefined;
    const declared = declaredDependencies(record, repositories.currentId, (repositoryId) => repositories.comparisonId(repositoryId));
    return {
      dependencies: declared.filter((dependency): dependency is DeclaredDependency & { readonly kind: 'current' | 'foreign' } => dependency.kind !== 'invalid'),
      invalid: declared.filter((dependency): dependency is DeclaredDependency & { readonly kind: 'invalid' } => dependency.kind === 'invalid'),
      priority: isRequestPriority(priority) ? priority : undefined,
    };
  } catch {
    // Discovery has just read this file; a file that changed in between is treated as declaring nothing.
    return { dependencies: [], invalid: [], priority: undefined };
  }
}

/** One finding naming a work item that `next` does not select and every entry it cannot evaluate. */
function invalidFinding(item: WorkItemSummary, invalid: readonly (DeclaredDependency & { readonly kind: 'invalid' })[]): string {
  const entries = invalid.map((dependency) => `$.dependsOn[${dependency.index}] ${JSON.stringify(dependency.entry) ?? String(dependency.entry)} (${invalidDependencyReason(dependency)})`);
  return `${item.workItemId} is not selected: its dependsOn has entries work-item next cannot evaluate: ${entries.join('; ')}.`;
}

/** The status a foreign work item gives a dependency: its record's status, `written` for a request, null when none. */
function foreignDependency(dependency: string, workItemId: string, foreign: ForeignWorkItem): EvaluatedDependency {
  switch (foreign.status) {
    case 'unavailable':
      return { dependency, workItemId, status: null, reason: 'unavailable' };
    case 'missing':
    case 'unreadable':
      return { dependency, workItemId, status: null };
    case 'request-only':
      return { dependency, workItemId, status: 'written' };
    case 'record': {
      const status = typeof foreign.record === 'object' && foreign.record !== null ? (foreign.record as { status?: unknown }).status : undefined;
      // A record without a usable status is not complete: it blocks as incomplete, with no status.
      return typeof status === 'string' && status.length > 0 ? { dependency, workItemId, status } : { dependency, workItemId, status: null, reason: 'incomplete' };
    }
  }
}

export interface NextWorkItemOptions {
  /**
   * The `repositories` registry of the sdlc configuration. A dependency on another repository's work item is read from
   * the primary branch of the registered checkout with that repository's ID; without a registry nothing is registered,
   * so every such dependency is unavailable.
   */
  readonly repositories?: RepositoryRegistry;
}

/**
 * The declared dependencies of a request-only work item that block it: those not discovered with a work-item.json,
 * as a request-only work item (`written`) or not at all (null). A dependency with a work-item.json does not block it,
 * whatever its status: a request waits only until the work items it declares are planned (WI-0156). An entry of the
 * own repository, bare or global, is read from the discovered work items; one of another repository from its primary
 * branch (WI-0384), with the status `withdrawn` or `rejected` when its request there will never be planned.
 */
function requestBlockers(
  declared: readonly string[],
  statuses: ReadonlyMap<string, string>,
  records: ReadonlySet<string>,
  repositories: DependencyRepositories,
  waits: RequestWaits,
): EvaluatedDependency[] {
  return declared.flatMap((dependency): EvaluatedDependency[] => {
    const foreign = waits.of(dependency);
    if (foreign === undefined) {
      const workItemId = repositories.normalize(dependency);
      return records.has(workItemId) ? [] : [{ dependency, workItemId, status: statuses.get(workItemId) ?? null }];
    }
    const workItemId = dependency.slice(dependency.lastIndexOf('/') + 1);
    switch (foreign.cause) {
      case null:
        return [];
      case 'not planned':
        return [{ dependency, workItemId, status: foreign.ended ?? 'written', reason: 'incomplete' }];
      case 'missing':
        return [{ dependency, workItemId, status: null, reason: 'missing' }];
      case 'repository unavailable':
        return [{ dependency, workItemId, status: null, reason: 'unavailable' }];
    }
  });
}

/** One finding for each cycle of requests across repositories, and the work items that are part of one (WI-0384). */
function requestCycles(items: readonly WorkItemSummary[], own: OwnRequestDependencies, waits: RequestWaits): { readonly members: ReadonlySet<string>; readonly findings: readonly string[] } {
  const members = new Set<string>();
  const findings = new Map<string, string>();
  for (const item of items) {
    if (own(item.workItemId) === undefined) continue;
    const path = waits.cycle(item.workItemId, own);
    if (path === undefined) continue;
    members.add(item.workItemId);
    const key = JSON.stringify([...new Set(path)].sort());
    if (!findings.has(key)) findings.set(key, `${item.workItemId} is not selected: ${requestCycleReason(path)}.`);
  }
  return { members, findings: [...findings.values()] };
}

/**
 * Discover the work items of a repository and select the ready one with the highest priority: the first,
 * in discovery order, among the highest-priority work items whose declared dependencies are complete. A
 * request-only work item is ready once every work item its request's front-matter `dependsOn` declares has a
 * work-item.json, whatever its status, and waits until then. An
 * entry naming the current repository, bare or global, is evaluated by that work item's status discovered in the
 * working tree. An entry naming another repository's work item is evaluated by that work item's work-item.json on the
 * primary branch of the checkout the registry names for that repository (see {@link ForeignWorkItemReader}), never
 * its working tree; the records of one repository are read together. A work item with an invalid entry is never
 * selected and is reported in `findings`, after the discovery findings, in discovery order. A request that is part of
 * a cycle of requests across repositories is not selected either, and each such cycle is one finding (WI-0384).
 */
export async function nextWorkItem(repositoryRoot: string, options: NextWorkItemOptions = {}): Promise<WorkItemNextReport> {
  const report = await discoverWorkItems(repositoryRoot);
  const reader = new ForeignWorkItemReader(options.repositories ?? {}, repositoryRoot);
  const { repositories } = reader;
  const facts = new Map<string, SelectionFacts>();
  for (const item of report.items) {
    if (!CLOSED_STATUSES.has(item.status)) facts.set(item.workItemId, await readSelectionFacts(repositoryRoot, repositories, item));
  }

  // Every foreign work item any candidate names, read per repository with one reader.
  const foreignIds = new Map<string, Set<string>>();
  for (const fact of facts.values()) {
    for (const dependency of fact.dependencies) {
      if (dependency.kind !== 'foreign') continue;
      const ids = foreignIds.get(dependency.repositoryId) ?? new Set<string>();
      ids.add(dependency.workItemId);
      foreignIds.set(dependency.repositoryId, ids);
    }
  }
  const foreign = new Map<string, ForeignWorkItem>();
  for (const [repositoryId, ids] of foreignIds) {
    for (const [workItemId, read] of await reader.readMany(repositoryId, [...ids])) foreign.set(JSON.stringify([repositoryId, workItemId]), read);
  }

  const statuses = new Map(report.items.map((item) => [item.workItemId, item.status]));
  const records = new Set(report.items.filter((item) => item.path.endsWith('/work-item.json')).map((item) => item.workItemId));
  const waits = new RequestWaits(repositories);
  waits.prefetch([...facts.values()].flatMap((fact) => fact.requestDependencies ?? []));
  const cycles = requestCycles(report.items, (workItemId) => facts.get(workItemId)?.requestDependencies, waits);
  const selection = selectNextWorkItem(
    report.items,
    (item) => {
      const requestDependencies = facts.get(item.workItemId)?.requestDependencies;
      if (requestDependencies !== undefined) return requestBlockers(requestDependencies, statuses, records, repositories, waits);
      return (facts.get(item.workItemId)?.dependencies ?? []).map((dependency) => dependency.kind === 'current'
        ? { dependency: dependency.entry, workItemId: dependency.workItemId, status: statuses.get(dependency.workItemId) ?? null }
        : foreignDependency(dependency.entry, dependency.workItemId, foreign.get(JSON.stringify([dependency.repositoryId, dependency.workItemId]))!));
    },
    (item) => facts.get(item.workItemId)?.priority,
    (item) => (facts.get(item.workItemId)?.invalid.length ?? 0) === 0 && !cycles.members.has(item.workItemId),
  );
  const dependencyFindings = report.items.flatMap((item) => {
    const invalid = facts.get(item.workItemId)?.invalid ?? [];
    return invalid.length > 0 ? [invalidFinding(item, invalid)] : [];
  });
  return { schema: WORK_ITEM_NEXT_SCHEMA, ...selection, findings: [...report.findings, ...dependencyFindings, ...cycles.findings] };
}
