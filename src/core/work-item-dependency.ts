import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverWorkItems, type WorkItemSummary } from './discovery.js';

export type WorkItemDependencyFindingCode =
  | 'DUPLICATE_WORK_ITEM_DEPENDENCY'
  | 'MISSING_WORK_ITEM_DEPENDENCY'
  | 'SELF_WORK_ITEM_DEPENDENCY'
  | 'WORK_ITEM_DEPENDENCY_CYCLE';

export interface WorkItemDependencyFinding {
  readonly code: WorkItemDependencyFindingCode;
  readonly severity: 'blocking';
  readonly workItemIds?: readonly string[];
  readonly message: string;
}

export interface WorkItemDependencyNode {
  readonly workItemId: string;
  readonly status: string;
  readonly path: string;
  readonly dependsOn: readonly string[];
}

export interface WorkItemDependencyReport {
  readonly nodes: readonly WorkItemDependencyNode[];
  readonly findings: readonly WorkItemDependencyFinding[];
}

function compareNodes(left: WorkItemDependencyNode, right: WorkItemDependencyNode): number {
  return left.workItemId.localeCompare(right.workItemId, undefined, { numeric: true });
}

function finding(
  code: WorkItemDependencyFindingCode,
  message: string,
  workItemIds?: readonly string[],
): WorkItemDependencyFinding {
  return { code, severity: 'blocking', ...(workItemIds ? { workItemIds } : {}), message };
}

function cycleWitness(
  nodes: readonly WorkItemDependencyNode[],
  adjacency: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined {
  const state = new Map<string, 'unvisited' | 'visiting' | 'visited'>();
  const stack: string[] = [];
  const visit = (uid: string): readonly string[] | undefined => {
    state.set(uid, 'visiting');
    stack.push(uid);
    for (const dependent of adjacency.get(uid) ?? []) {
      const dependentState = state.get(dependent) ?? 'unvisited';
      if (dependentState === 'visiting') {
        const index = stack.indexOf(dependent);
        return [...stack.slice(index), dependent];
      }
      if (dependentState === 'unvisited') {
        const cycle = visit(dependent);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(uid, 'visited');
    return undefined;
  };

  for (const node of [...nodes].sort(compareNodes)) {
    if ((state.get(node.workItemId) ?? 'unvisited') === 'unvisited') {
      const cycle = visit(node.workItemId);
      if (cycle) return cycle;
    }
  }
  return undefined;
}

async function readDependencyNode(repositoryRoot: string, summary: WorkItemSummary): Promise<WorkItemDependencyNode> {
  const document = JSON.parse(await readFile(join(repositoryRoot, summary.path), 'utf8')) as Record<string, unknown>;
  const rawDependencies = document.dependsOn;
  const dependsOn = Array.isArray(rawDependencies) && rawDependencies.every((value) => typeof value === 'string')
    ? rawDependencies as string[]
    : [];
  return { workItemId: summary.workItemId, status: summary.status, path: summary.path, dependsOn };
}

export async function buildWorkItemDependencyGraph(repositoryRoot: string): Promise<WorkItemDependencyReport> {
  const discovered = await discoverWorkItems(repositoryRoot);
  const findings: WorkItemDependencyFinding[] = discovered.findings.map((message) => finding('MISSING_WORK_ITEM_DEPENDENCY', message));
  const nodes: WorkItemDependencyNode[] = [];
  for (const summary of discovered.items) {
    try {
      nodes.push(await readDependencyNode(repositoryRoot, summary));
    } catch (error) {
      findings.push(finding(
        'MISSING_WORK_ITEM_DEPENDENCY',
        error instanceof Error ? error.message : `Unable to read work-item dependency record: ${summary.path}`,
        [summary.workItemId],
      ));
    }
  }
  nodes.sort(compareNodes);
  const byId = new Map(nodes.map((node) => [node.workItemId, node]));
  const adjacency = new Map<string, string[]>(nodes.map((node) => [node.workItemId, []]));

  for (const node of nodes) {
    const uniqueDependencies = new Set<string>();
    for (const dependency of node.dependsOn) {
      if (uniqueDependencies.has(dependency)) {
        findings.push(finding('DUPLICATE_WORK_ITEM_DEPENDENCY', `Work item ${node.workItemId} declares dependency ${dependency} more than once.`, [node.workItemId, dependency].sort(compareStringIds)));
        continue;
      }
      uniqueDependencies.add(dependency);
      if (dependency === node.workItemId) {
        findings.push(finding('SELF_WORK_ITEM_DEPENDENCY', `Work item ${node.workItemId} depends on itself.`, [node.workItemId]));
      } else if (!byId.has(dependency)) {
        findings.push(finding('MISSING_WORK_ITEM_DEPENDENCY', `Work item ${node.workItemId} depends on missing work item ${dependency}.`, [node.workItemId, dependency].sort(compareStringIds)));
      } else {
        adjacency.get(dependency)!.push(node.workItemId);
      }
    }
  }

  for (const [workItemId, dependents] of adjacency) dependents.sort(compareStringIds);
  const cycle = cycleWitness(nodes, adjacency);
  if (cycle) findings.push(finding('WORK_ITEM_DEPENDENCY_CYCLE', 'Explicit work-item dependencies form a cycle.', cycle));
  findings.sort((left, right) => left.code.localeCompare(right.code)
    || (left.workItemIds ?? []).join('\0').localeCompare((right.workItemIds ?? []).join('\0'))
    || left.message.localeCompare(right.message));
  return { nodes, findings };
}

function compareStringIds(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true });
}

export function workItemDependenciesSatisfied(
  node: WorkItemDependencyNode,
  nodes: readonly WorkItemDependencyNode[],
): boolean {
  const byId = new Map(nodes.map((candidate) => [candidate.workItemId, candidate]));
  return node.dependsOn.every((dependency) => byId.get(dependency)?.status === 'complete');
}
