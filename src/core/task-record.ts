import { access, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { DiscoveryError, discoverTasks, type TaskSummary } from './discovery.js';
import { loadTaskLifecyclePolicy, setTaskLifecycleStatus, validateTaskLifecycleCandidate } from './task-lifecycle.js';
import { validateWorkItem } from './work-item-validation.js';

export interface TaskRecordReport {
  readonly schema: 'https://schemas.handschuh.dev/sdlc/cli-task-record/v1';
  readonly workItemId: string;
  readonly taskUid: string;
  readonly changed: boolean;
  readonly receiptRequired: boolean;
  readonly task: Record<string, unknown>;
  readonly findings: readonly string[];
}

function schemaPath(uri: unknown): string {
  if (typeof uri !== 'string') throw new DiscoveryError('Task document is missing task.taskSchema.');
  const match = /^https:\/\/schemas\.handschuh\.dev\/sdlc\/(task-[a-z0-9-]+)\/(v[1-9][0-9]*)$/u.exec(uri);
  if (!match) throw new DiscoveryError(`Unsupported task schema URI: ${uri}`);
  return `sdlc-${match[1]}/${match[2]}/sdlc-${match[1]}.schema.json`;
}

async function taskFile(repositoryRoot: string, workItemId: string, taskUid: string): Promise<{ readonly summary: TaskSummary; readonly path: string }> {
  const report = await discoverTasks(repositoryRoot, workItemId);
  const summary = report.items.find((item) => item.taskUid === taskUid);
  if (!summary) throw new DiscoveryError(report.findings[0] ?? `Task not found: ${taskUid}`);
  return { summary, path: resolve(repositoryRoot, summary.path) };
}

async function parseObjectInput(repositoryRoot: string, input: string): Promise<Record<string, unknown>> {
  let source = input;
  if (await access(resolve(repositoryRoot, input)).then(() => true).catch(() => false)) source = await readFile(resolve(repositoryRoot, input), 'utf8');
  const documents = YAML.parseAllDocuments(source, { version: '1.2', uniqueKeys: true });
  if (documents.length !== 1 || documents[0]!.errors.length > 0) throw new DiscoveryError('Result input must be one valid JSON/YAML document.');
  const value = documents[0]!.toJSON();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DiscoveryError('Result input must be an object, not an array, scalar, or null.');
  return value as Record<string, unknown>;
}

export async function recordTask(
  repositoryRoot: string,
  schemaRoot: string,
  taskUid: string,
  resultInput: string,
  requestedStatus?: string,
): Promise<TaskRecordReport> {
  const workItemId = taskUid.slice(0, taskUid.lastIndexOf('-'));
  const selected = await taskFile(repositoryRoot, workItemId, taskUid);
  const source = await readFile(selected.path, 'utf8');
  const document = (selected.path.endsWith('.json') ? JSON.parse(source) : YAML.parse(source)) as Record<string, any>;
  const policy = await loadTaskLifecyclePolicy(schemaRoot, schemaPath(document.task?.taskSchema));
  const result = await parseObjectInput(repositoryRoot, resultInput);
  const candidate = JSON.parse(JSON.stringify(document)) as Record<string, any>;
  candidate.task.result = result;
  const previousStatus = typeof document.task?.status === 'string' ? document.task.status : null;
  if (requestedStatus !== undefined) setTaskLifecycleStatus(candidate.task, policy, requestedStatus);
  const findings = validateTaskLifecycleCandidate(policy, previousStatus, candidate.task as Record<string, unknown>);
  if (findings.length > 0) throw new DiscoveryError(findings.join(' '));
  // This task deliberately performs the candidate write without receipt generation;
  // WI-0040-30000000 owns receipt-backed persistence.
  await writeFile(selected.path, selected.path.endsWith('.json') ? `${JSON.stringify(candidate, null, 2)}\n` : YAML.stringify(candidate));
  return { schema: 'https://schemas.handschuh.dev/sdlc/cli-task-record/v1', workItemId, taskUid, changed: true, receiptRequired: true, task: candidate, findings: [] };
}

export async function readTaskLifecycleStatus(repositoryRoot: string, schemaRoot: string, taskUid: string): Promise<Record<string, unknown>> {
  const workItemId = taskUid.slice(0, taskUid.lastIndexOf('-'));
  const selected = await taskFile(repositoryRoot, workItemId, taskUid);
  const source = await readFile(selected.path, 'utf8');
  const document = (selected.path.endsWith('.json') ? JSON.parse(source) : YAML.parse(source)) as Record<string, any>;
  await loadTaskLifecyclePolicy(schemaRoot, schemaPath(document.task?.taskSchema));
  return { schema: 'https://schemas.handschuh.dev/sdlc/cli-task-lifecycle-status/v1', workItemId, taskUid, processingStatus: document.processingStatus, taskStatus: document.task.status, resultStatus: document.task.result?.status ?? null, path: selected.summary.path };
}