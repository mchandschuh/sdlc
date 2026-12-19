/**
 * Read-only evidence check for one work item (`sdlc work-item evidence-check`, WI-0319).
 *
 * The check reports four findings of the reliability failure mode "completion accepted on missing, stale or open
 * evidence", from the work item's records and the Git history of HEAD:
 *
 * - `open-finding-on-accepted-review`: the latest review result has the decision `accepted` and a finding whose
 *   status is `open`;
 * - `criterion-not-evaluated`: an acceptance criterion of work-item.json that the latest review result does not
 *   evaluate;
 * - `evidence-stale`: an implementation or review record with a result is older than a later commit on the branch
 *   that changes a path outside `.docs/work-items/<ID>/`;
 * - `trace-gap`: `sdlc work-item trace` reports gaps (the count of one `buildWorkItemTrace` call, not recomputed).
 *
 * The latest review result is the result of the review task that has a result and the highest `orderKey`. A review
 * result links to its review task's criteria (`CRIT-nnn`), not to acceptance criteria, so it evaluates an acceptance
 * criterion when the criterion's identifier appears, as a whole identifier, in the `summary` of one of its
 * `criteriaEvaluations` or in the `statement` or `purpose` of the review criterion that evaluation's `criterionRef`
 * names. The check only reports: it writes nothing, runs read-only Git commands and decides no transition.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { discoverTasks, DiscoveryError } from './discovery.js';
import { buildWorkItemTrace } from './work-item-trace.js';

const execFileAsync = promisify(execFile);

export const WORK_ITEM_EVIDENCE_CHECK_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-evidence-check/v1' as const;

export const EVIDENCE_FINDING_CODES = [
  'open-finding-on-accepted-review',
  'criterion-not-evaluated',
  'evidence-stale',
  'trace-gap',
] as const;

export type EvidenceFindingCode = typeof EVIDENCE_FINDING_CODES[number];

export interface EvidenceFinding {
  readonly code: EvidenceFindingCode;
  readonly path: string;
  readonly message: string;
  readonly remediation: string;
}

export interface WorkItemEvidenceCheckReport {
  readonly schema: typeof WORK_ITEM_EVIDENCE_CHECK_SCHEMA;
  readonly workItemId: string;
  readonly findings: readonly EvidenceFinding[];
}

type Json = Record<string, unknown>;

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

function objectValue(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function arrayValue(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function oneLine(text: string): string {
  return text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0)[0] ?? text.trim();
}

/** The one-line error for a work item without work-item.json. */
function missingWorkItemRecordError(repositoryRoot: string, workItemId: string): DiscoveryError {
  const directory = `.docs/work-items/${workItemId}`;
  const absoluteDirectory = resolve(repositoryRoot, directory);
  if (!existsSync(absoluteDirectory) || !statSync(absoluteDirectory).isDirectory()) return new DiscoveryError(`Work item not found: ${workItemId}`);
  const entries = readdirSync(absoluteDirectory);
  if (entries.length === 1 && entries[0] === 'work-item-request.md') {
    return new DiscoveryError(`Work item ${workItemId} is request-only: ${directory}/work-item-request.md exists but work-item.json does not, so it has no evidence to check.`);
  }
  return new DiscoveryError(`Work item record not found: ${directory}/work-item.json`);
}

function parseRecord(source: string, path: string): unknown {
  if (extname(path).toLowerCase() === '.json') return JSON.parse(source);
  const documents = YAML.parseAllDocuments(source, { version: '1.2', uniqueKeys: true });
  if (documents.length !== 1) throw new Error(`expected exactly one YAML document, found ${documents.length}`);
  const [document] = documents;
  if (document!.errors.length > 0) throw new Error(document!.errors[0]!.message);
  return document!.toJSON();
}

interface TaskRecord {
  readonly path: string;
  readonly taskUid: string;
  readonly taskType: string;
  readonly orderKey: string;
  /** `task.result` of the record, null when it has none. */
  readonly result: Json | null;
  readonly intent: Json | undefined;
}

async function readTaskRecords(repositoryRoot: string, workItemId: string): Promise<TaskRecord[]> {
  const discovered = await discoverTasks(repositoryRoot, workItemId);
  if (discovered.findings.length > 0) throw new DiscoveryError(oneLine(discovered.findings[0] ?? 'Unable to read the task records.'));
  const records: TaskRecord[] = [];
  for (const summary of discovered.items) {
    let value: unknown;
    try {
      value = parseRecord(await readFile(resolve(repositoryRoot, summary.path), 'utf8'), summary.path);
    } catch (error) {
      throw new DiscoveryError(`${summary.path}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
    const envelope = objectValue(value);
    const task = objectValue(envelope?.task);
    records.push({
      path: summary.path,
      taskUid: summary.taskUid,
      taskType: summary.taskType,
      orderKey: stringValue(envelope?.orderKey) ?? summary.taskUid.slice(summary.taskUid.lastIndexOf('-') + 1),
      result: objectValue(task?.result) ?? null,
      intent: objectValue(task?.intent),
    });
  }
  return records;
}

const compareOrderKeys = (left: string, right: string): number => left.localeCompare(right, 'en', { numeric: true });

/** The review task that has a result and the highest orderKey; undefined when no review task has a result. */
function latestReview(records: readonly TaskRecord[]): TaskRecord | undefined {
  let latest: TaskRecord | undefined;
  for (const record of records) {
    if (record.taskType !== 'review' || record.result === null) continue;
    if (latest === undefined || compareOrderKeys(record.orderKey, latest.orderKey) > 0) latest = record;
  }
  return latest;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** True when `identifier` occurs in `text` as a whole identifier, not inside a longer one (`..._AC_0011`, `X_..._AC_001`). */
function namesIdentifier(text: string, identifier: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(identifier)}(?![A-Za-z0-9_])`, 'u').test(text);
}

function acceptanceCriterionIds(workItem: Json): string[] {
  const ids: string[] = [];
  for (const requirement of arrayValue(objectValue(workItem.requirements)?.items)) {
    for (const criterion of arrayValue(objectValue(requirement)?.acceptanceCriteria)) {
      const id = stringValue(objectValue(criterion)?.id);
      if (id !== null) ids.push(id);
    }
  }
  return ids;
}

/** The text of the latest review result that evaluates acceptance criteria: evaluation summaries and the evaluated review criteria. */
function evaluatedText(review: TaskRecord): string[] {
  const reviewCriteria = new Map<string, Json>();
  for (const criterion of arrayValue(review.intent?.criteria)) {
    const object = objectValue(criterion);
    const id = stringValue(object?.id);
    if (object && id !== null) reviewCriteria.set(id, object);
  }
  const texts: string[] = [];
  for (const evaluation of arrayValue(review.result?.criteriaEvaluations)) {
    const object = objectValue(evaluation);
    if (!object) continue;
    const summary = stringValue(object.summary);
    if (summary !== null) texts.push(summary);
    const ref = stringValue(object.criterionRef);
    const criterionId = ref === null ? null : /criterion\/([^/#\s]+)$/u.exec(ref)?.[1] ?? null;
    const criterion = criterionId === null ? undefined : reviewCriteria.get(criterionId);
    for (const key of ['statement', 'purpose']) {
      const text = stringValue(criterion?.[key]);
      if (text !== null) texts.push(text);
    }
  }
  return texts;
}

function reviewFindings(workItem: Json, review: TaskRecord): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  const result = review.result!;
  if (result.decision === 'accepted') {
    for (const finding of arrayValue(result.findings)) {
      const object = objectValue(finding);
      if (!object || object.status !== 'open') continue;
      const id = stringValue(object.id) ?? '(no identifier)';
      const severity = stringValue(object.severity) ?? 'unknown';
      findings.push({
        code: 'open-finding-on-accepted-review',
        path: review.path,
        message: `Finding ${id} (${severity}) has status open on the accepted review result of ${review.taskUid}.`,
        remediation: `Set the status of finding ${id} to resolved or waived in ${review.path} with the reason, or change the decision of the review.`,
      });
    }
  }
  const texts = evaluatedText(review);
  for (const criterionId of acceptanceCriterionIds(workItem)) {
    if (texts.some((text) => namesIdentifier(text, criterionId))) continue;
    findings.push({
      code: 'criterion-not-evaluated',
      path: review.path,
      message: `Acceptance criterion ${criterionId} is not evaluated by the latest review result of ${review.taskUid}.`,
      remediation: `Evaluate ${criterionId} in a criteriaEvaluations entry of ${review.path}, naming it in the summary or in the review criterion the entry references.`,
    });
  }
  return findings;
}

async function gitOutput(repositoryRoot: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

async function staleFindings(repositoryRoot: string, workItemId: string, records: readonly TaskRecord[]): Promise<EvidenceFinding[]> {
  const findings: EvidenceFinding[] = [];
  const directory = `.docs/work-items/${workItemId}`;
  for (const record of records) {
    if ((record.taskType !== 'implementation' && record.taskType !== 'review') || record.result === null) continue;
    const last = (await gitOutput(repositoryRoot, ['log', '-1', '--format=%H', 'HEAD', '--', record.path]))?.trim() ?? '';
    if (last === '') continue;
    const later = await gitOutput(repositoryRoot, [
      'log', '--reverse', '--topo-order', '--format=%H%x09%s', `${last}..HEAD`, '--', '.', `:(exclude)${directory}`,
    ]);
    const earliest = later?.split('\n').find((line) => line.length > 0);
    if (earliest === undefined) continue;
    const [commit = '', subject = ''] = earliest.split('\t');
    findings.push({
      code: 'evidence-stale',
      path: record.path,
      message: `${record.path} was last changed in ${last.slice(0, 12)}, before commit ${commit.slice(0, 12)} (${subject}), which changes a path outside ${directory}/.`,
      remediation: `Re-run the checks on the current tip and update the result in ${record.path} with a commit after ${commit.slice(0, 12)}, or have the work re-reviewed.`,
    });
  }
  return findings;
}

/** Build the evidence report of one work item in a repository; writes nothing. */
export async function buildWorkItemEvidenceCheck(repositoryRoot: string, workItemId: string, schemaRoot: string): Promise<WorkItemEvidenceCheckReport> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const workItemPath = `.docs/work-items/${workItemId}/work-item.json`;
  const fullPath = resolve(repositoryRoot, workItemPath);
  if (!existsSync(fullPath)) throw missingWorkItemRecordError(repositoryRoot, workItemId);
  let workItem: Json | undefined;
  try {
    workItem = objectValue(JSON.parse(await readFile(fullPath, 'utf8')));
  } catch (error) {
    throw new DiscoveryError(`${workItemPath}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
  }
  if (!workItem) throw new DiscoveryError(`${workItemPath}: the work-item record is not a JSON object`);

  // One call: the trace report also reads and validates the task records, so it comes first and names an unreadable one.
  const trace = await buildWorkItemTrace(repositoryRoot, workItemId, schemaRoot);
  const records = await readTaskRecords(repositoryRoot, workItemId);

  const findings: EvidenceFinding[] = [];
  const review = latestReview(records);
  if (review !== undefined) findings.push(...reviewFindings(workItem, review));
  findings.push(...await staleFindings(repositoryRoot, workItemId, records));
  if (trace.gapCount > 0) {
    const command = `sdlc work-item trace --work-item ${workItemId}`;
    findings.push({
      code: 'trace-gap',
      path: workItemPath,
      message: `The trace of ${workItemId} reports ${trace.gapCount} ${trace.gapCount === 1 ? 'gap' : 'gaps'}.`,
      remediation: `Run ${command} and resolve each gap it lists.`,
    });
  }
  return { schema: WORK_ITEM_EVIDENCE_CHECK_SCHEMA, workItemId, findings };
}

/** Plain output: one line per finding with its remediation, or one line when there is none. */
export function formatWorkItemEvidenceCheck(report: WorkItemEvidenceCheckReport): string[] {
  if (report.findings.length === 0) return [`No evidence findings for ${report.workItemId}.`];
  return report.findings.map((finding) => `finding ${finding.code} ${finding.path} ${finding.message} Remediation: ${finding.remediation}`);
}
