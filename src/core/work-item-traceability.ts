import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { discoverTasks, type TaskSummary } from './discovery.js';
import { resolveReference } from './reference-resolution.js';
import {
  COMPLETENESS_SCHEMA,
  TRACEABILITY_SCHEMA,
  compareTraceabilityEdges,
  compareTraceabilityNodes,
  sortTraceabilityGraph,
  traceabilityNodeId,
  type CompletenessReport,
  type TraceabilityCoverage,
  type TraceabilityCoverageState,
  type TraceabilityEdge,
  type TraceabilityFinding,
  type TraceabilityGraph,
  type TraceabilityNode,
  type TraceabilityNodeKind,
} from './traceability-graph.js';
import { findTraceMarkerFindings, type TraceMarkerEntry } from './test-trace-markers.js';

const execFileAsync = promisify(execFile);
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' })).stdout.trim();
}

function objectValue(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;
}

function addNode(nodes: Map<string, TraceabilityNode>, kind: TraceabilityNodeKind, id: string, state: TraceabilityCoverageState, path?: string, taskUid?: string): string {
  const nodeId = traceabilityNodeId(kind, id);
  if (!nodes.has(nodeId)) nodes.set(nodeId, { id: nodeId, kind, coverageState: state, ...(path ? { path } : {}), ...(taskUid ? { taskUid } : {}) });
  return nodeId;
}

function addEdge(edges: Map<string, TraceabilityEdge>, from: string, to: string, kind: TraceabilityEdge['kind'], ref?: string): void {
  const edge = { from, to, kind, ...(ref ? { ref } : {}) };
  edges.set(JSON.stringify(edge), edge);
}

function finding(code: string, message: string, nodeIds?: readonly string[], path?: string): TraceabilityFinding {
  return { code, severity: 'blocking', ...(nodeIds ? { nodeIds } : {}), message, ...(path ? { path } : {}) };
}

async function readYaml(path: string): Promise<Record<string, any>> {
  return YAML.parse(await readFile(path, 'utf8')) as Record<string, any>;
}

async function sourceRevision(repositoryRoot: string): Promise<string> {
  return git(repositoryRoot, ['rev-parse', 'HEAD']);
}

async function readWorkItem(repositoryRoot: string, workItemId: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(resolve(repositoryRoot, `.docs/work-items/${workItemId}/work-item.json`), 'utf8')) as Record<string, any>;
}

function requirementId(value: unknown): string | undefined { return typeof value === 'string' ? value : objectValue(value)?.id; }

async function buildGraph(repositoryRoot: string, workItemId: string, schemaRoot: string): Promise<TraceabilityGraph> {
  const workItem = await readWorkItem(repositoryRoot, workItemId);
  const nodes = new Map<string, TraceabilityNode>();
  const edges = new Map<string, TraceabilityEdge>();
  const coverage = new Map<string, TraceabilityCoverage>();
  const findings: TraceabilityFinding[] = [];
  const markerEntries: TraceMarkerEntry[] = [];
  const requirements = objectValue(workItem.requirements)?.items;

  if (!Array.isArray(requirements)) findings.push(finding('TRACE_REQUIREMENT_UNCOVERED', 'Authoritative requirements.items is missing or not an array.', undefined, `.docs/work-items/${workItemId}/work-item.json`));
  for (const requirement of Array.isArray(requirements) ? requirements : []) {
    const id = requirementId(requirement);
    if (!id) continue;
    const requirementNode = addNode(nodes, 'requirement', id, 'defined', `.docs/work-items/${workItemId}/work-item.json`);
    coverage.set(requirementNode, { nodeId: requirementNode, state: 'defined' });
    const criteria = objectValue(requirement)?.acceptanceCriteria;
    if (Array.isArray(criteria)) for (const criterion of criteria) {
      const criterionId = requirementId(criterion);
      if (!criterionId) continue;
      const criterionNode = addNode(nodes, 'acceptance-criterion', criterionId, 'defined', `.docs/work-items/${workItemId}/work-item.json`);
      coverage.set(criterionNode, { nodeId: criterionNode, state: 'defined' });
      addEdge(edges, requirementNode, criterionNode, 'acceptance-criterion', `${workItemId}#work-item.json#acceptance-criterion/${criterionId}`);
    }
  }

  const tasks = await discoverTasks(repositoryRoot, workItemId);
  for (const task of tasks.items) {
    const taskPath = resolve(repositoryRoot, task.path);
    const document = await readYaml(taskPath);
    const taskNode = addNode(nodes, 'task', task.taskUid, task.taskStatus === 'planned' ? 'defined' : 'implemented', task.path, task.taskUid);
    coverage.set(taskNode, { nodeId: taskNode, state: task.taskStatus === 'planned' ? 'defined' : 'implemented', ownerTaskUid: task.taskUid });
    const payload = objectValue(document.task);
    const intent = objectValue(payload?.intent);
    const result = objectValue(payload?.result);
    for (const objective of Array.isArray(intent?.objectives) ? intent.objectives : []) {
      const id = requirementId(objective); if (!id) continue;
      const objectiveNode = addNode(nodes, 'objective', id, 'defined', task.path, task.taskUid);
      coverage.set(objectiveNode, { nodeId: objectiveNode, state: 'defined', ownerTaskUid: task.taskUid });
      addEdge(edges, taskNode, objectiveNode, 'objective', `${task.taskUid}#intent/objectives/${id}`);
      for (const ref of Array.isArray(objective.testCaseRefs) ? objective.testCaseRefs : []) {
        if (typeof ref !== 'string') continue;
        const testCaseId = ref.split('/').at(-1); if (!testCaseId) continue;
        const testNode = addNode(nodes, 'test-case', testCaseId, 'defined', task.path, task.taskUid);
        coverage.set(testNode, { nodeId: testNode, state: 'defined', ownerTaskUid: task.taskUid });
        addEdge(edges, objectiveNode, testNode, 'test-case', ref);
      }
    }
    for (const implementation of Array.isArray(result?.implementation?.testImplementations) ? result.implementation.testImplementations : []) {
      const ref = typeof implementation?.testCaseRef === 'string' ? implementation.testCaseRef : undefined;
      const testCaseId = ref?.split('/').at(-1);
      if (!testCaseId) continue;
      const testNode = addNode(nodes, 'test-case', testCaseId, 'implemented', task.path, task.taskUid);
      coverage.set(testNode, { nodeId: testNode, state: 'implemented', ownerTaskUid: task.taskUid });
      addEdge(edges, taskNode, testNode, 'implements', ref);
      markerEntries.push({ testCaseId, taskUid: task.taskUid, path: typeof implementation.path === 'string' ? implementation.path : task.path, ...(typeof implementation.selector === 'string' ? { selector: implementation.selector } : {}), ...(typeof implementation.traceMarker === 'string' ? { traceMarker: implementation.traceMarker } : {}) });
    }
    for (const execution of Array.isArray(result?.verification?.tests) ? result.verification.tests : []) {
      if (typeof execution?.id !== 'string') continue;
      const executionNode = addNode(nodes, 'execution', execution.id, execution.status === 'passed' ? 'passed' : 'executed', task.path, task.taskUid);
      coverage.set(executionNode, { nodeId: executionNode, state: execution.status === 'passed' ? 'passed' : 'executed', ownerTaskUid: task.taskUid });
      addEdge(edges, taskNode, executionNode, 'validates', typeof execution.command === 'string' ? execution.command : undefined);
    }
    for (const ref of [...(Array.isArray(intent?.inputs) ? intent.inputs : []), ...(Array.isArray(result?.executions) ? result.executions : [])].map((entry) => entry?.ref ?? entry?.procedureRef).filter((entry): entry is string => typeof entry === 'string')) {
      if (ref === '#repository-state/HEAD' || ref.startsWith('#procedure/')) continue;
      const resolved = await resolveReference(repositoryRoot, schemaRoot, ref, 1);
      if (!resolved.valid) findings.push(finding('TRACE_REFERENCE_UNRESOLVED', `${ref}: ${resolved.findings.join(' ')}`, [taskNode], task.path));
    }
  }
  findings.push(...await findTraceMarkerFindings(repositoryRoot, markerEntries));

  const sorted = sortTraceabilityGraph({ schema: TRACEABILITY_SCHEMA, workItemId, sourceRevision: await sourceRevision(repositoryRoot), valid: findings.length === 0, nodes: [...nodes.values()], edges: [...edges.values()], coverage: [...coverage.values()], findings });
  return sorted;
}

export async function evaluateWorkItemTraceability(repositoryRoot: string, schemaRoot: string, workItemId: string): Promise<TraceabilityGraph> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new Error(`Invalid work-item ID: ${workItemId}`);
  return buildGraph(repositoryRoot, workItemId, schemaRoot);
}

export async function evaluateWorkItemCompleteness(repositoryRoot: string, schemaRoot: string, workItemId: string): Promise<CompletenessReport> {
  const graph = await evaluateWorkItemTraceability(repositoryRoot, schemaRoot, workItemId);
  const states = graph.nodes.map((node) => ({ nodeId: node.id, kind: node.kind, state: node.coverageState, owners: graph.coverage.filter((item) => item.nodeId === node.id && item.ownerTaskUid).map((item) => item.ownerTaskUid!).sort() }));
  return { schema: COMPLETENESS_SCHEMA, workItemId, sourceRevision: graph.sourceRevision, complete: graph.valid && graph.findings.length === 0, states, findings: graph.findings };
}