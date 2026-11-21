import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface TaskLifecycleStatusPolicy {
  readonly kind: string;
  readonly result: string;
  readonly resultPresence: 'empty-only' | 'partial' | 'required';
  readonly allowedResultPaths: readonly string[];
  readonly requiredResultPaths: readonly string[];
  readonly forbiddenResultPaths: readonly string[];
}

export interface TaskLifecyclePolicy {
  readonly statusProperty: string;
  readonly resultProperty: string;
  readonly initialStatuses: readonly string[];
  readonly statuses: Readonly<Record<string, TaskLifecycleStatusPolicy>>;
  readonly transitions: Readonly<Record<string, readonly string[]>>;
}

function pointerValue(value: unknown, pointer: string): { readonly found: boolean; readonly value?: unknown } {
  if (pointer === '') return { found: true, value };
  if (!pointer.startsWith('/')) return { found: false };
  let current: unknown = value;
  for (const segment of pointer.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (!current || typeof current !== 'object' || !(segment in current)) return { found: false };
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function setPointerValue(value: Record<string, unknown>, pointer: string, next: unknown): void {
  const segments = pointer.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
  let current: Record<string, unknown> = value;
  for (const segment of segments.slice(0, -1)) {
    const child = current[segment];
    if (!child || typeof child !== 'object' || Array.isArray(child)) throw new Error(`Lifecycle pointer parent is not an object: ${pointer}`);
    current = child as Record<string, unknown>;
  }
  current[segments.at(-1)!] = next;
}

export async function loadTaskLifecyclePolicy(schemaRoot: string, schemaPath: string): Promise<TaskLifecyclePolicy> {
  const document = JSON.parse(await readFile(join(schemaRoot, 'schemas', schemaPath), 'utf8')) as Record<string, unknown>;
  const policy = document['x-sdlc-task-lifecycle'] as TaskLifecyclePolicy | undefined;
  if (!policy || policy.statusProperty !== '/status' || policy.resultProperty !== '/result' || !policy.initialStatuses?.length || !policy.statuses || !policy.transitions) {
    throw new Error(`Invalid x-sdlc-task-lifecycle metadata: ${schemaPath}`);
  }
  return policy;
}

export function validateTaskLifecycleCandidate(
  policy: TaskLifecyclePolicy,
  previousStatus: string | null,
  candidate: Record<string, unknown>,
): readonly string[] {
  const findings: string[] = [];
  const statusResult = pointerValue(candidate, policy.statusProperty);
  if (!statusResult.found || typeof statusResult.value !== 'string') return [`Task payload is missing lifecycle status at ${policy.statusProperty}.`];
  const status = statusResult.value;
  const statusPolicy = policy.statuses[status];
  if (!statusPolicy) return [`Unknown lifecycle status ${status}.`];
  if (previousStatus === null && !policy.initialStatuses.includes(status)) findings.push(`Lifecycle status ${status} is not an initial status.`);
  if (previousStatus !== null && previousStatus !== status && !policy.transitions[previousStatus]?.includes(status)) findings.push(`Invalid task lifecycle transition: ${previousStatus} -> ${status}.`);
  const result = pointerValue(candidate, policy.resultProperty);
  const resultValue = result.value;
  const resultObject = resultValue && typeof resultValue === 'object' && !Array.isArray(resultValue) ? resultValue as Record<string, unknown> : null;
  const nonEmpty = resultObject !== null && Object.keys(resultObject).length > 0;
  if (statusPolicy.resultPresence === 'empty-only' && nonEmpty) findings.push(`Lifecycle status ${status} permits only an omitted, null, or empty result.`);
  if (statusPolicy.resultPresence === 'required' && !resultObject) findings.push(`Lifecycle status ${status} requires a result object.`);
  for (const path of statusPolicy.forbiddenResultPaths) if (pointerValue(candidate, path).found) findings.push(`Lifecycle status ${status} forbids ${path}.`);
  for (const path of statusPolicy.requiredResultPaths) { const item = pointerValue(candidate, path); if (!item.found || item.value === null || item.value === undefined) findings.push(`Lifecycle status ${status} requires ${path}.`); }
  if (resultObject) {
    const populated = Object.keys(resultObject).map((key) => `${policy.resultProperty}/${key}`);
    for (const path of populated) if (!statusPolicy.allowedResultPaths.includes(path)) findings.push(`Lifecycle status ${status} does not allow ${path}.`);
  }
  return findings;
}

export function cloneTaskEnvelope<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function setTaskLifecycleStatus(candidate: Record<string, unknown>, policy: TaskLifecyclePolicy, status: string): void {
  setPointerValue(candidate, policy.statusProperty, status);
}