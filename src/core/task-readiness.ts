import { access, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import YAML from 'yaml';
import { buildDependencyGraph, type DependencyFinding, type DependencyNode } from './dependency-graph.js';
import { discoverTasks, DiscoveryError, type TaskSummary } from './discovery.js';
import { validateBranchContext } from './branch-validation.js';
import { evaluateWorkItemReadiness } from './work-item-readiness.js';
import { promisify } from 'node:util';

export const TASK_READINESS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-task-readiness/v1';

export type TaskReadinessFindingCode =
  | 'TASK_SCHEMA_INVALID'
  | 'TASK_STATUS_NOT_PROCESSABLE'
  | 'TASK_TERMINAL'
  | 'TASK_DEPENDENCY_INVALID'
  | 'TASK_DEPENDENCY_UNSATISFIED'
  | 'TASK_PARENT_INVALID'
  | 'TASK_PARENT_NOT_READY'
  | 'TASK_REQUIRED_INPUT_UNRESOLVED'
  | 'TASK_REQUIRED_PATH_INVALID'
  | 'TASK_REQUIRED_PATH_MISSING'
  | 'TASK_OWNED_PATH_INVALID'
  | 'TASK_CONTEXT_BRANCH_INVALID'
  | 'TASK_CONTEXT_BRANCH_REQUIRED'
  | 'TASK_DIRTY_WORKTREE'
  | 'TASK_READINESS_VALIDATION_FAILED';

export interface TaskReadinessFinding {
  readonly code: TaskReadinessFindingCode;
  readonly severity: 'blocking';
  readonly path?: string;
  readonly message: string;
}

export interface TaskReadinessReport {
  readonly schema: typeof TASK_READINESS_SCHEMA;
  readonly workItemId: string;
  readonly taskUid: string;
  readonly decision: 'ready' | 'not-ready';
  readonly action: 'start' | 'continue' | null;
  readonly task: {
    readonly taskType: string;
    readonly status: string;
    readonly processingStatus: string;
    readonly path: string;
    readonly dependencies: readonly string[];
  };
  readonly parentWorkItem: { readonly status: string; readonly ready: boolean };
  readonly dependencies: readonly { readonly taskUid: string; readonly status: string; readonly satisfied: boolean }[];
  readonly findings: readonly TaskReadinessFinding[];
}

interface TaskDocument {
  readonly taskType: string;
  readonly processingStatus: string;
  readonly task: Record<string, any>;
  readonly references?: { readonly required?: readonly unknown[] };
  readonly governance?: { readonly ownedPaths?: readonly unknown[] };
}

const TASK_UID = /^[A-Z]{1,10}-[0-9]+-[0-9]{8}$/u;
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const execFileAsync = promisify(execFile);

function addFinding(findings: TaskReadinessFinding[], code: TaskReadinessFindingCode, message: string, path?: string): void {
  findings.push({ code, severity: 'blocking', ...(path ? { path } : {}), message });
}

function taskSchemaPath(uri: unknown): string | null {
  if (typeof uri !== 'string') return null;
  const match = /^https:\/\/schemas\.handschuh\.dev\/sdlc\/(task-[^/]+)\/(v[1-9][0-9]*)$/u.exec(uri);
  return match ? `sdlc-${match[1]}/${match[2]}/sdlc-${match[1]}.schema.json` : null;
}

async function readTask(repositoryRoot: string, summary: TaskSummary): Promise<TaskDocument> {
  const source = await readFile(resolve(repositoryRoot, summary.path), 'utf8');
  const document = (summary.path.endsWith('.json') ? JSON.parse(source) : YAML.parse(source)) as Record<string, any>;
  if (!document.task || typeof document.task !== 'object') throw new DiscoveryError(`Task document has no task payload: ${summary.path}`);
  return document as TaskDocument;
}

function mapDependencyFinding(item: DependencyFinding): TaskReadinessFinding {
  return { code: 'TASK_DEPENDENCY_INVALID', severity: 'blocking', message: `[${item.code}] ${item.message}` };
}

async function pathExists(repositoryRoot: string, value: string): Promise<boolean> {
  return access(resolve(repositoryRoot, value)).then(() => true).catch(() => false);
}

function repositoryPath(value: string): boolean {
  return value.length > 0 && !value.startsWith('/') && !/^[A-Za-z]:/u.test(value) && !value.split('/').includes('..');
}

async function lifecyclePolicy(schemaRoot: string, schemaUri: unknown): Promise<{ readonly statuses: Record<string, { readonly kind?: string }>; readonly valid: boolean }> {
  const relativeSchema = taskSchemaPath(schemaUri);
  if (!relativeSchema) return { statuses: {}, valid: false };
  try {
    const source = await readFile(join(schemaRoot, 'schemas', relativeSchema), 'utf8');
    const schema = JSON.parse(source) as { ['x-sdlc-task-lifecycle']?: { statuses?: Record<string, { kind?: string }> } };
    return { statuses: schema['x-sdlc-task-lifecycle']?.statuses ?? {}, valid: true };
  } catch {
    return { statuses: {}, valid: false };
  }
}

export async function evaluateTaskReadiness(
  repositoryRoot: string,
  workItemId: string,
  taskUid: string,
  schemaRoot = packageRoot,
): Promise<TaskReadinessReport> {
  if (!TASK_UID.test(taskUid) || !taskUid.startsWith(`${workItemId}-`)) throw new DiscoveryError(`Invalid task identifier: ${taskUid}`);
  const discovered = await discoverTasks(repositoryRoot, workItemId);
  const summary = discovered.items.find((item) => item.taskUid === taskUid);
  if (!summary) throw new DiscoveryError(discovered.findings[0] ?? `Task not found: ${taskUid}`);
  const findings: TaskReadinessFinding[] = [];
  const document = await readTask(repositoryRoot, summary);
  const status = typeof document.task.status === 'string' ? document.task.status : '';
  const policy = await lifecyclePolicy(schemaRoot, document.task.taskSchema);
  const statusPolicy = policy.statuses[status];
  if (!policy.valid || !statusPolicy) addFinding(findings, 'TASK_SCHEMA_INVALID', `Unable to resolve lifecycle metadata for ${taskUid}.`, summary.path);
  const terminal = status === 'complete' || status === 'superseded' || statusPolicy?.kind === 'terminal';
  let action: 'start' | 'continue' | null = status === 'planned' ? 'start' : status === 'active' || (statusPolicy && statusPolicy.kind === 'milestone') ? 'continue' : null;
  if (terminal) {
    action = null;
    addFinding(findings, 'TASK_TERMINAL', `Task ${taskUid} has terminal lifecycle status ${status}.`, summary.path);
  } else if (!['planned', 'active'].includes(status) && statusPolicy?.kind !== 'milestone') {
    action = null;
    addFinding(findings, 'TASK_STATUS_NOT_PROCESSABLE', `Task ${taskUid} has non-processable lifecycle status ${status || 'missing'}.`, summary.path);
  }

  let parent: Record<string, any>;
  try {
    parent = JSON.parse(await readFile(resolve(repositoryRoot, `.docs/work-items/${workItemId}/work-item.json`), 'utf8')) as Record<string, any>;
  } catch (error) {
    parent = {};
    addFinding(findings, 'TASK_PARENT_INVALID', error instanceof Error ? error.message : `Unable to read parent work item ${workItemId}.`);
  }
  let parentReady = parent.status === 'active';
  if (!parentReady && (parent.status === 'planned' || parent.status === 'accepted')) {
    const parentAddressable = typeof parent.schema === 'string'
      && /^https:\/\/schemas\.handschuh\.dev\/sdlc\/work-item\/v[1-9][0-9]*$/u.test(parent.schema)
      && parent.context && typeof parent.context === 'object';
    const readiness = parentAddressable ? await evaluateWorkItemReadiness(repositoryRoot, workItemId, schemaRoot) : null;
    parentReady = readiness?.decision === 'ready';
    if (!parentReady) addFinding(findings, 'TASK_PARENT_NOT_READY', `Parent work item ${workItemId} is not ready for task processing.`);
  } else if (!parentReady && parent.status !== 'active') {
    addFinding(findings, 'TASK_PARENT_INVALID', `Parent work-item status ${parent.status ?? 'missing'} is not active or ready.`);
  }

  const branch = await validateBranchContext(repositoryRoot, { workItemId, context: parent.context });
  if (branch.detachedHead || branch.findings.some((item) => item.includes('Current branch') || item.includes('context.branch.name'))) {
    addFinding(findings, 'TASK_CONTEXT_BRANCH_REQUIRED', branch.findings.join(' '));
  }
  if (branch.contextBranch && branch.currentBranch !== branch.contextBranch) addFinding(findings, 'TASK_CONTEXT_BRANCH_REQUIRED', `Task processing requires context branch ${branch.contextBranch}; received ${branch.currentBranch ?? 'detached HEAD'}.`);

  let worktreeDirty = false;
  try {
    const result = await execFileAsync('git', ['-C', repositoryRoot, 'status', '--porcelain=1', '--untracked-files=all'], { encoding: 'utf8' });
    worktreeDirty = result.stdout.trim().length > 0;
  } catch { /* structural validation below remains authoritative */ }
  if (worktreeDirty) addFinding(findings, 'TASK_DIRTY_WORKTREE', 'Worktree contains uncommitted changes.');

  const graph = await buildDependencyGraph(repositoryRoot, workItemId);
  for (const item of graph.findings) findings.push(mapDependencyFinding(item));
  const node = graph.nodes.find((item) => item.taskUid === taskUid);
  const dependencies = (node?.dependsOn ?? []).map((dependency) => {
    const target = graph.nodes.find((item) => item.taskUid === dependency);
    const satisfied = target?.taskStatus === 'complete';
    if (!target) addFinding(findings, 'TASK_DEPENDENCY_INVALID', `Task ${taskUid} depends on missing task ${dependency}.`);
    else if (!satisfied) addFinding(findings, 'TASK_DEPENDENCY_UNSATISFIED', `Task ${taskUid} depends on ${dependency}, whose lifecycle status is ${target.taskStatus}; only complete satisfies task dependencies.`);
    return { taskUid: dependency, status: target?.taskStatus ?? 'missing', satisfied };
  });

  for (const required of document.references?.required ?? []) {
    if (typeof required !== 'string' || !repositoryPath(required)) addFinding(findings, 'TASK_REQUIRED_PATH_INVALID', `Required task reference is not a repository-relative path: ${String(required)}.`);
    else if (!(await pathExists(repositoryRoot, required))) addFinding(findings, 'TASK_REQUIRED_PATH_MISSING', `Required task reference is not materialized: ${required}.`, required);
  }
  for (const owned of document.governance?.ownedPaths ?? []) {
    if (typeof owned !== 'string' || !repositoryPath(owned)) addFinding(findings, 'TASK_OWNED_PATH_INVALID', `Task-owned path is not repository-relative: ${String(owned)}.`);
  }

  const selectedSchema = taskSchemaPath(document.task.taskSchema);
  if (!selectedSchema || !(await pathExists(schemaRoot, join('schemas', selectedSchema)))) {
    addFinding(findings, 'TASK_SCHEMA_INVALID', `Selected task schema is not materialized for ${taskUid}.`, summary.path);
  }
  if (!document.task.intent || typeof document.task.intent !== 'object') {
    addFinding(findings, 'TASK_SCHEMA_INVALID', `Task ${taskUid} must contain an object intent payload.`, summary.path);
  }
  const unique = new Map(findings.map((item) => [`${item.code}\0${item.path ?? ''}\0${item.message}`, item]));
  const ordered = [...unique.values()].sort((left, right) => left.code.localeCompare(right.code) || (left.path ?? '').localeCompare(right.path ?? '') || left.message.localeCompare(right.message));
  if (ordered.length > 0) action = null;
  return {
    schema: TASK_READINESS_SCHEMA,
    workItemId,
    taskUid,
    decision: ordered.length === 0 ? 'ready' : 'not-ready',
    action: ordered.length === 0 ? action : null,
    task: { taskType: summary.taskType, status, processingStatus: summary.processingStatus, path: summary.path, dependencies: node?.dependsOn ?? [] },
    parentWorkItem: { status: typeof parent.status === 'string' ? parent.status : 'missing', ready: parentReady },
    dependencies,
    findings: ordered,
  };
}

export async function selectNextReadyTask(
  repositoryRoot: string,
  workItemId: string,
  schemaRoot = packageRoot,
): Promise<{ readonly task: DependencyNode | null; readonly readiness: TaskReadinessReport | null; readonly findings: readonly string[]; readonly invalid: boolean }> {
  const graph = await buildDependencyGraph(repositoryRoot, workItemId);
  if (!graph.valid) return { task: null, readiness: null, findings: graph.findings.map((item) => `[${item.code}] ${item.message}`), invalid: true };
  const byUid = new Map(graph.nodes.map((node) => [node.taskUid, node]));
  const aggregate: string[] = [];
  for (const item of graph.linearization) {
    const node = byUid.get(item.taskUid)!;
    if (node.taskStatus === 'complete' || node.taskStatus === 'superseded') continue;
    const readiness = await evaluateTaskReadiness(repositoryRoot, workItemId, node.taskUid, schemaRoot);
    if (readiness.decision === 'ready' && readiness.action) return { task: node, readiness, findings: aggregate, invalid: false };
    aggregate.push(...readiness.findings.map((finding) => `[${finding.code}] ${finding.message}`));
  }
  return { task: null, readiness: null, findings: [...new Set(aggregate)].sort(), invalid: false };
}