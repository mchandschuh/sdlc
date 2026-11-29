import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverWorkItems, type WorkItemSummary } from './discovery.js';
import { declaredDependencies } from './work-item-dependencies.js';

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

/**
 * Select the first non-complete work item, in the given order, whose declared dependencies are all
 * discovered with status exactly `complete`. Every non-complete item passed over before the selection
 * is returned in `skipped` with its unsatisfied dependencies in declaration order. Only each item's own
 * dependencies are checked; a dependency that was not discovered blocks with status null, so missing,
 * unreadable, self, and cyclic dependencies block without separate detection, and the walk always ends.
 */
export function selectNextWorkItem(
  items: readonly WorkItemSummary[],
  dependenciesOf: (item: WorkItemSummary) => readonly string[],
): WorkItemSelection {
  const statuses = new Map(items.map((item) => [item.workItemId, item.status]));
  const skipped: SkippedWorkItem[] = [];
  for (const item of items) {
    if (item.status === 'complete') continue;
    const blockedBy = [...new Set(dependenciesOf(item))]
      .map((workItemId) => ({ workItemId, status: statuses.get(workItemId) ?? null }))
      .filter((dependency) => dependency.status !== 'complete');
    if (blockedBy.length === 0) return { selection: 'selected', workItem: item, skipped };
    skipped.push({ ...item, blockedBy });
  }
  return { selection: 'none', workItem: null, skipped };
}

/** The declared dependencies of a discovered work item; request-only items declare none. */
async function readDeclaredDependencies(repositoryRoot: string, item: WorkItemSummary): Promise<string[]> {
  if (!item.path.endsWith('/work-item.json')) return [];
  try {
    return declaredDependencies(JSON.parse(await readFile(join(repositoryRoot, item.path), 'utf8')));
  } catch {
    // Discovery has just read this record; a record that changed in between is treated as declaring nothing.
    return [];
  }
}

/** Discover the work items of a repository and select the next one whose declared dependencies are complete. */
export async function nextWorkItem(repositoryRoot: string): Promise<WorkItemNextReport> {
  const report = await discoverWorkItems(repositoryRoot);
  const dependencies = new Map<string, readonly string[]>();
  for (const item of report.items) {
    if (item.status !== 'complete') dependencies.set(item.workItemId, await readDeclaredDependencies(repositoryRoot, item));
  }
  const selection = selectNextWorkItem(report.items, (item) => dependencies.get(item.workItemId) ?? []);
  return { schema: WORK_ITEM_NEXT_SCHEMA, ...selection, findings: report.findings };
}
