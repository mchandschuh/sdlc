import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { DiscoveryError, discoverTasks, type TaskSummary } from './discovery.js';
import { loadTaskLifecyclePolicy, setTaskLifecycleStatus, validateTaskLifecycleCandidate } from './task-lifecycle.js';
import { validateWorkItem } from './work-item-validation.js';

const execFileAsync = promisify(execFile);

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

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalize((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function sha256(value: string): string { return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`; }

async function referenceCommit(repositoryRoot: string): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return result.stdout.trim();
}

function receiptFilename(timestamp: string, taskType: string, status: string, hash: string): string {
  const date = new Date(timestamp);
  const stamp = `${date.getUTCFullYear().toString().padStart(4, '0')}${(date.getUTCMonth() + 1).toString().padStart(2, '0')}${date.getUTCDate().toString().padStart(2, '0')}_${date.getUTCHours().toString().padStart(2, '0')}${date.getUTCMinutes().toString().padStart(2, '0')}${date.getUTCSeconds().toString().padStart(2, '0')}`;
  return `${stamp}_${taskType}_${status}_${hash.slice('sha256:'.length)}.json`;
}

async function persistReceipt(repositoryRoot: string, workItemId: string, taskUid: string, taskPath: string, taskType: string, operation: 'result' | 'status' | 'result-status', statusBefore: string | null, candidate: Record<string, unknown>, serializedTask: string): Promise<void> {
  const timestamp = new Date().toISOString();
  const reference = await referenceCommit(repositoryRoot);
  const taskData = (candidate.task ?? candidate) as Record<string, unknown>;
  const receiptBase = {
    schema: 'https://schemas.handschuh.dev/sdlc/cli-task-mutation-receipt/v1',
    hashAlgorithm: 'sdlc/cli-task-mutations-receipt-hash/v1',
    workItemId,
    taskUid,
    taskPath,
    taskType,
    operation,
    changedPaths: operation === 'result' ? ['/task/result'] : operation === 'status' ? ['/task/status'] : ['/task/result', '/task/status'],
    statusBefore,
    statusAfter: String((taskData.status ?? '')),
    referenceCommit: reference,
    task: taskData,
    taskFileSha256: sha256(serializedTask),
    taskDataSha256: sha256(canonicalize(taskData)),
    timestamp,
  };
  const receiptHash = sha256(canonicalize(receiptBase));
  const receipt = { ...receiptBase, receiptHash };
  const directory = resolve(repositoryRoot, `.docs/work-items/${workItemId}/.sdlc/receipts`);
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, receiptFilename(timestamp, taskType, receipt.statusAfter, receiptHash));
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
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
  const serialized = selected.path.endsWith('.json') ? `${JSON.stringify(candidate, null, 2)}\n` : YAML.stringify(candidate);
  const operation = requestedStatus === undefined ? 'result' : 'result-status';
  await writeFile(selected.path, serialized, 'utf8');
  await persistReceipt(repositoryRoot, workItemId, taskUid, selected.summary.path, selected.summary.taskType, operation, previousStatus, candidate, serialized);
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