import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildWorkItemDependencyGraph, type WorkItemDependencyFinding, type WorkItemDependencyNode } from './work-item-dependency.js';
import { discoverTasks, DiscoveryError } from './discovery.js';
import { validateBranchContext, type BranchValidationReport } from './branch-validation.js';
import { validateWorkItem, type WorkItemValidationReport } from './work-item-validation.js';

export const WORK_ITEM_READINESS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-readiness/v1';

export type WorkItemReadinessFindingCode =
  | 'WORK_ITEM_SCHEMA_INVALID'
  | 'PLANNING_PATH_MISSING'
  | 'TASK_RECORD_MISSING'
  | 'TASK_RECORD_INVALID'
  | 'TASK_DEPENDENCY_INVALID'
  | 'WORK_ITEM_DEPENDENCY_INVALID'
  | 'WORK_ITEM_DEPENDENCY_UNSATISFIED'
  | 'REQUIRED_REFERENCE_UNRESOLVED'
  | 'MERGE_TARGET_UNAVAILABLE'
  | 'CONTEXT_BRANCH_INVALID'
  | 'INITIAL_BRANCH_REQUIRED'
  | 'CONTEXT_BRANCH_REQUIRED'
  | 'DETACHED_HEAD'
  | 'DIRTY_WORKTREE'
  | 'CONTEXT_BRANCH_CONFLICT'
  | 'WORKTREE_STATE_UNAVAILABLE'
  | 'WORK_ITEM_STATUS_NOT_PROCESSABLE'
  | 'WORK_ITEM_VALIDATION_FAILED';

export interface WorkItemReadinessFinding {
  readonly code: WorkItemReadinessFindingCode;
  readonly severity: 'blocking';
  readonly path?: string;
  readonly message: string;
}

export interface WorkItemReadinessReport {
  readonly schema: typeof WORK_ITEM_READINESS_SCHEMA;
  readonly workItemId: string;
  readonly decision: 'ready' | 'not-ready';
  readonly action: 'start' | 'continue' | null;
  readonly branch: {
    readonly currentBranch: string | null;
    readonly detachedHead: boolean;
    readonly mergeTargetBranch: string | null;
    readonly contextBranch: string | null;
    readonly mergeTargetAvailable: boolean;
    readonly contextBranchExists: boolean;
  };
  readonly worktree: { readonly clean: boolean; readonly status: readonly string[] };
  readonly dependencies: readonly { readonly workItemId: string; readonly status: string; readonly satisfied: boolean }[];
  readonly findings: readonly WorkItemReadinessFinding[];
}

const execFileAsync = promisify(execFile);
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function gitRefExists(repositoryRoot: string, ref: string): Promise<boolean> {
  try {
    await git(repositoryRoot, ['show-ref', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}

function addFinding(
  findings: WorkItemReadinessFinding[],
  code: WorkItemReadinessFindingCode,
  message: string,
  path?: string,
): void {
  findings.push({ code, severity: 'blocking', ...(path ? { path } : {}), message });
}

function dependencyCode(item: WorkItemDependencyFinding): WorkItemReadinessFindingCode {
  return item.code === 'MISSING_WORK_ITEM_DEPENDENCY' || item.code === 'DUPLICATE_WORK_ITEM_DEPENDENCY' || item.code === 'SELF_WORK_ITEM_DEPENDENCY' || item.code === 'WORK_ITEM_DEPENDENCY_CYCLE'
    ? 'WORK_ITEM_DEPENDENCY_INVALID'
    : 'WORK_ITEM_DEPENDENCY_INVALID';
}

function mapValidationFindings(report: WorkItemValidationReport, findings: WorkItemReadinessFinding[]): void {
  for (const object of report.objects) {
    if (object.schemaFindings && object.schemaFindings.length > 0) {
      addFinding(findings, object.objectType === 'work-item' ? 'WORK_ITEM_SCHEMA_INVALID' : 'TASK_RECORD_INVALID', object.schemaFindings.join(' '), object.repositoryPath);
    }
    for (const reference of object.referenceFindings ?? []) {
      if (!reference.resolved) addFinding(findings, 'REQUIRED_REFERENCE_UNRESOLVED', `${reference.path}: ${reference.reason}`, object.repositoryPath);
    }
    for (const detail of object.findings) {
      if (detail.includes('Remediation: Fix the object') || detail.includes('Lifecycle status')) continue;
      if (detail.includes('Branch policy:')) continue;
      if (detail.includes('[DUPLICATE_') || detail.includes('[MISSING_') || detail.includes('[SELF_') || detail.includes('[DEPENDENCY_CYCLE]')) continue;
      if (!object.schemaFindings?.length && !(object.referenceFindings ?? []).some((reference) => !reference.resolved)) {
        addFinding(findings, 'WORK_ITEM_VALIDATION_FAILED', detail, object.repositoryPath);
      }
    }
  }
}

function mapBranchFindings(
  branch: BranchValidationReport,
  initialProcessing: boolean,
  currentBranch: string | null,
  mergeTarget: string | null,
  contextBranch: string | null,
  findings: WorkItemReadinessFinding[],
): void {
  for (const detail of branch.findings) {
    if (detail.includes('Merge target')) addFinding(findings, 'MERGE_TARGET_UNAVAILABLE', detail);
    else if (detail.includes('mergeTarget.branch')) addFinding(findings, 'MERGE_TARGET_UNAVAILABLE', detail);
    else if (detail.includes('context.branch.name')) addFinding(findings, 'CONTEXT_BRANCH_INVALID', detail);
    else if (detail.includes('detached HEAD')) addFinding(findings, 'DETACHED_HEAD', detail);
    else if (detail.includes('Current branch')) addFinding(findings, initialProcessing ? 'INITIAL_BRANCH_REQUIRED' : 'CONTEXT_BRANCH_REQUIRED', detail);
    else addFinding(findings, 'CONTEXT_BRANCH_INVALID', detail);
  }
  if (branch.detachedHead) return;
  if (initialProcessing && mergeTarget && currentBranch !== mergeTarget) addFinding(findings, 'INITIAL_BRANCH_REQUIRED', `Initial work-item processing requires current branch ${mergeTarget}; received ${currentBranch ?? 'detached HEAD'}.`);
  if (!initialProcessing && contextBranch && currentBranch !== contextBranch) addFinding(findings, 'CONTEXT_BRANCH_REQUIRED', `Active work-item processing requires context branch ${contextBranch}; received ${currentBranch ?? 'detached HEAD'}.`);
}

export async function evaluateWorkItemReadiness(
  repositoryRoot: string,
  workItemId: string,
  schemaRoot = repositoryRoot,
): Promise<WorkItemReadinessReport> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const workItemPath = resolve(repositoryRoot, `.docs/work-items/${workItemId}/work-item.json`);
  let workItem: Record<string, any>;
  try {
    workItem = JSON.parse(await readFile(workItemPath, 'utf8')) as Record<string, any>;
  } catch (error) {
    throw new DiscoveryError(error instanceof Error ? error.message : `Unable to read work item: ${workItemId}`);
  }

  const findings: WorkItemReadinessFinding[] = [];
  const status = typeof workItem.status === 'string' ? workItem.status : '';
  const action = status === 'planned' || status === 'accepted' ? 'start' : status === 'active' ? 'continue' : null;
  if (!['planned', 'accepted', 'active'].includes(status)) addFinding(findings, 'WORK_ITEM_STATUS_NOT_PROCESSABLE', `Work-item status ${status || 'missing'} is not processable by readiness.`);
  const initialProcessing = action === 'start';
  const branchReport = await validateBranchContext(repositoryRoot, { workItemId, context: workItem.context });
  const currentBranch = branchReport.currentBranch;
  const mergeTarget = branchReport.mergeTargetBranch;
  const contextBranch = branchReport.contextBranch;
  const mergeTargetAvailable = branchReport.mergeTargetLocal || branchReport.mergeTargetRemote;
  const contextBranchExists = contextBranch ? await gitRefExists(repositoryRoot, `refs/heads/${contextBranch}`) : false;
  mapBranchFindings(branchReport, initialProcessing, currentBranch, mergeTarget, contextBranch, findings);
  if (!mergeTargetAvailable) addFinding(findings, 'MERGE_TARGET_UNAVAILABLE', `Merge target ${mergeTarget ?? 'missing'} is not available.`);
  if (contextBranchExists && currentBranch !== contextBranch) addFinding(findings, 'CONTEXT_BRANCH_CONFLICT', `Declared context branch ${contextBranch} already exists while the current branch is ${currentBranch ?? 'detached HEAD'}.`);

  let worktreeStatus: string[] = [];
  try {
    worktreeStatus = (await git(repositoryRoot, ['status', '--porcelain=1', '--untracked-files=all'])).split('\n').filter(Boolean);
  } catch (error) {
    addFinding(findings, 'WORKTREE_STATE_UNAVAILABLE', error instanceof Error ? error.message : 'Unable to inspect Git worktree state.');
  }
  if (worktreeStatus.length > 0) addFinding(findings, 'DIRTY_WORKTREE', 'Worktree contains uncommitted changes; readiness is read-only and requires a clean worktree.');

  const structurallyAddressable = typeof workItem.schema === 'string'
    && /^https:\/\/schemas\.handschuh\.dev\/sdlc\/work-item\/v[1-9][0-9]*$/u.test(workItem.schema)
    && workItem.context && typeof workItem.context === 'object';
  if (structurallyAddressable) {
    const validation = await validateWorkItem(repositoryRoot, workItemId, undefined, schemaRoot);
    mapValidationFindings(validation, findings);
  } else {
    addFinding(findings, 'WORK_ITEM_SCHEMA_INVALID', `Work item ${workItemId} does not expose a valid schema and context declaration.`, `.docs/work-items/${workItemId}/work-item.json`);
  }
  const stepsPath = typeof workItem.stepsPath === 'string' ? resolve(repositoryRoot, workItem.stepsPath) : '';
  if (!stepsPath || !(await access(stepsPath).then(() => true).catch(() => false))) addFinding(findings, 'PLANNING_PATH_MISSING', `Required task-planning path is not materialized: ${workItem.stepsPath ?? 'missing stepsPath'}.`);
  const taskDiscovery = await discoverTasks(repositoryRoot, workItemId);
  if (taskDiscovery.items.length === 0 && taskDiscovery.findings.length === 0) addFinding(findings, 'TASK_RECORD_MISSING', `No materialized task records were found for ${workItemId}.`);
  for (const detail of taskDiscovery.findings) addFinding(findings, 'TASK_RECORD_INVALID', detail);

  const dependencyReport = await buildWorkItemDependencyGraph(repositoryRoot);
  for (const item of dependencyReport.findings) addFinding(findings, dependencyCode(item), item.message);
  const node = dependencyReport.nodes.find((item) => item.workItemId === workItemId);
  const dependencies = (node?.dependsOn ?? []).map((dependency) => {
    const target = dependencyReport.nodes.find((item) => item.workItemId === dependency);
    const satisfied = target?.status === 'complete';
    if (!target) addFinding(findings, 'WORK_ITEM_DEPENDENCY_INVALID', `Work item ${workItemId} depends on missing work item ${dependency}.`);
    else if (!satisfied) addFinding(findings, 'WORK_ITEM_DEPENDENCY_UNSATISFIED', `Work item ${workItemId} depends on ${dependency}, whose status is ${target.status}; only complete satisfies dependencies.`);
    return { workItemId: dependency, status: target?.status ?? 'missing', satisfied };
  });

  const uniqueFindings = new Map(findings.map((item) => [`${item.code}\0${item.path ?? ''}\0${item.message}`, item]));
  const orderedFindings = [...uniqueFindings.values()].sort((left, right) => left.code.localeCompare(right.code) || (left.path ?? '').localeCompare(right.path ?? '') || left.message.localeCompare(right.message));
  return {
    schema: WORK_ITEM_READINESS_SCHEMA,
    workItemId,
    decision: orderedFindings.length === 0 ? 'ready' : 'not-ready',
    action: orderedFindings.length === 0 ? action : null,
    branch: { currentBranch, detachedHead: branchReport.detachedHead, mergeTargetBranch: mergeTarget, contextBranch, mergeTargetAvailable, contextBranchExists },
    worktree: { clean: worktreeStatus.length === 0, status: worktreeStatus },
    dependencies,
    findings: orderedFindings,
  };
}