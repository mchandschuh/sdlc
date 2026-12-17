import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { DiscoveryError } from './discovery.js';

/**
 * `work-item plan-currency` (WI-0322): a read-only report of what landed on the primary branch since the commit at
 * which a work item's plan landed and that the plan or its tests depend on. Everything is read from committed trees
 * and Git history with read-only Git commands; the working tree and the index are never read.
 */

export const WORK_ITEM_PLAN_CURRENCY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-plan-currency/v1' as const;

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 256 * 1024 * 1024;
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const WORK_ITEMS_DIRECTORY = '.docs/work-items';
const PRIMARY_BRANCHES = ['master', 'main'] as const;
const TASK_RECORD_EXTENSION = /\.(?:ya?ml|json)$/u;

export interface PlanCurrencyCommit {
  readonly commit: string;
  readonly subject: string;
}

/** A landing that changed a path the plan or its tests depend on. */
export interface TouchedPathFinding extends PlanCurrencyCommit {
  readonly kind: 'touched-path';
  readonly path: string;
}

/** A work item completed since the baseline whose tasks own paths that overlap the work item's. */
export interface OverlappingWorkItemFinding {
  readonly kind: 'overlapping-work-item';
  readonly workItemId: string;
  readonly title: string;
  readonly paths: readonly string[];
}

/** A landing that changed the work item's own work-item.json, request or a task record. */
export interface PlanRecordChangedFinding extends PlanCurrencyCommit {
  readonly kind: 'plan-record-changed';
  readonly path: string;
}

export type PlanCurrencyFinding = TouchedPathFinding | OverlappingWorkItemFinding | PlanRecordChangedFinding;

export interface WorkItemPlanCurrencyReport {
  readonly schema: typeof WORK_ITEM_PLAN_CURRENCY_SCHEMA;
  readonly workItemId: string;
  readonly primaryBranch: string;
  readonly baseline: PlanCurrencyCommit;
  readonly findings: readonly PlanCurrencyFinding[];
}

type Json = Record<string, unknown>;

const objectValue = (value: unknown): Json | undefined => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined);
const arrayValue = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const stringValue = (value: unknown): string => (typeof value === 'string' ? value : '');
const stringList = (value: unknown): string[] => arrayValue(value).filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);

/** The standard output of `git -C root <args>`, or undefined when git fails. */
async function git(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execFileAsync('git', ['-C', root, '-c', 'log.showSignature=false', ...args], { encoding: 'utf8', maxBuffer: MAX_BUFFER })).stdout;
  } catch {
    return undefined;
  }
}

/** The blobs named by `specs` (`<ref>:<path>`), read with one `git cat-file --batch`; a missing object is undefined. */
async function readBlobs(root: string, specs: readonly string[]): Promise<Map<string, string | undefined>> {
  const blobs = new Map<string, string | undefined>();
  if (specs.length === 0) return blobs;
  const output = await new Promise<Buffer>((resolveOutput, reject) => {
    const child = spawn('git', ['-C', root, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolveOutput(Buffer.concat(chunks)) : reject(new Error(`git cat-file --batch exited with status ${String(code)}.`))));
    child.stdin.end(`${specs.join('\n')}\n`);
  });
  let offset = 0;
  for (const spec of specs) {
    const end = output.indexOf(0x0a, offset);
    const header = output.subarray(offset, end).toString('utf8');
    offset = end + 1;
    const found = /^[0-9a-f]+ blob (\d+)$/u.exec(header);
    if (!found) {
      blobs.set(spec, undefined);
      continue;
    }
    const size = Number(found[1]);
    blobs.set(spec, output.subarray(offset, offset + size).toString('utf8'));
    offset += size + 1;
  }
  return blobs;
}

function parseRecord(path: string, source: string): Json | undefined {
  try {
    return objectValue(path.endsWith('.json') ? JSON.parse(source) : YAML.parse(source));
  } catch {
    return undefined;
  }
}

const stripSlashes = (path: string): string => path.replace(/\/+$/u, '');

/** True when `path` equals `entry` or lies below it; a trailing slash on the entry is ignored and the boundary is a `/`. */
export function pathInside(path: string, entry: string): boolean {
  const base = stripSlashes(entry);
  return base.length > 0 && (path === base || path.startsWith(`${base}/`));
}

/** For two entries that are equal or one of which contains the other, the longer one as written (the first when both name the same path); otherwise undefined. */
function overlap(left: string, right: string): string | undefined {
  const a = stripSlashes(left);
  const b = stripSlashes(right);
  if (a.length === 0 || b.length === 0) return undefined;
  if (pathInside(a, b)) return left;
  if (pathInside(b, a)) return right;
  return undefined;
}

/** The paths of `text` that look like the path of a test file: they contain a `/`, have an extension, and are under `tests/` or `test/` or are named `*.test.*` or `*.spec.*`. */
export function testFilePaths(text: string): string[] {
  const paths: string[] = [];
  for (const match of text.matchAll(/[A-Za-z0-9_@./-]+/gu)) {
    const token = match[0].replace(/\.+$/u, '');
    if (!token.includes('/') || !/\.[A-Za-z0-9]+$/u.test(token)) continue;
    const base = token.slice(token.lastIndexOf('/') + 1);
    if (/^(?:tests?)\//u.test(token) || /\.(?:test|spec)\./u.test(base)) paths.push(token);
  }
  return paths;
}

/** What the task records of one work item hold that matters to the report. */
interface PlanRecords {
  readonly ownedPaths: readonly string[];
  readonly requiredReferences: readonly string[];
  readonly testFiles: readonly string[];
}

/** The task records (`.yaml`, `.yml`, `.json`) directly or below `stepsPath` of `ref`, parsed; a record that does not parse is left out. */
async function readTaskRecords(root: string, ref: string, stepsPath: string): Promise<Json[]> {
  const listing = await git(root, ['ls-tree', '-r', '--name-only', '-z', ref, '--', stepsPath]);
  if (listing === undefined) return [];
  const paths = listing.split('\0').filter((path) => TASK_RECORD_EXTENSION.test(path)).sort();
  const blobs = await readBlobs(root, paths.map((path) => `${ref}:${path}`));
  const records: Json[] = [];
  for (const path of paths) {
    const source = blobs.get(`${ref}:${path}`);
    const record = source === undefined ? undefined : parseRecord(path, source);
    if (record) records.push(record);
  }
  return records;
}

function planRecords(records: readonly Json[]): PlanRecords {
  const ownedPaths = new Set<string>();
  const requiredReferences = new Set<string>();
  const testFiles = new Set<string>();
  for (const record of records) {
    for (const path of stringList(objectValue(record.governance)?.ownedPaths)) ownedPaths.add(path);
    for (const path of stringList(objectValue(record.references)?.required)) requiredReferences.add(path);
    const task = objectValue(record.task);
    const result = objectValue(task?.result);
    for (const entry of arrayValue(objectValue(result?.implementation)?.testImplementations)) {
      const path = stringValue(objectValue(entry)?.path);
      if (path.length > 0) testFiles.add(path);
    }
    if (record.taskType === 'test-strategy') {
      for (const testCase of arrayValue(result?.testCases)) {
        for (const path of testFilePaths(stringValue(objectValue(objectValue(testCase)?.procedure)?.target))) testFiles.add(path);
      }
    }
  }
  return { ownedPaths: [...ownedPaths].sort(), requiredReferences: [...requiredReferences].sort(), testFiles: [...testFiles].sort() };
}

const compareIds = (left: string, right: string): number => left.localeCompare(right, 'en', { numeric: true });

/** The identifier of the commit and its subject, from `git log`. */
async function subjectOf(root: string, commit: string): Promise<string> {
  return ((await git(root, ['log', '-1', '--format=%s', commit])) ?? '').replace(/\n+$/u, '');
}

interface Landing extends PlanCurrencyCommit {
  readonly paths: readonly string[];
}

/** The first-parent commits of `range`, oldest first, each with the paths it changed compared with its first parent (renames as a deletion and an addition). */
async function readLandings(root: string, range: string): Promise<Landing[] | undefined> {
  const output = await git(root, ['log', '--first-parent', '--reverse', '--diff-merges=first-parent', '--name-only', '--no-renames', '--no-ext-diff', '-z', '--format=%x01%H%x02%s%x02', range]);
  if (output === undefined) return undefined;
  const landings: Landing[] = [];
  for (const chunk of output.split('\x01')) {
    if (chunk.length === 0) continue;
    const first = chunk.indexOf('\x02');
    const second = chunk.indexOf('\x02', first + 1);
    if (first < 0 || second < 0) continue;
    const paths = chunk.slice(second + 1).replace(/^[\0\n]+/u, '').split('\0').filter((path) => path.length > 0);
    landings.push({ commit: chunk.slice(0, first), subject: chunk.slice(first + 1, second), paths: [...new Set(paths)].sort() });
  }
  return landings;
}

/**
 * Report, for work item `workItemId`, what landed on the primary branch since its plan did. Throws a DiscoveryError
 * with one line when the work item or the primary branch cannot be reported on.
 */
export async function reportWorkItemPlanCurrency(root: string, workItemId: string): Promise<WorkItemPlanCurrencyReport> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);

  let primaryBranch: string | undefined;
  for (const branch of PRIMARY_BRANCHES) {
    if (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined) {
      primaryBranch = branch;
      break;
    }
  }
  if (primaryBranch === undefined) throw new DiscoveryError('The repository has neither a master nor a main branch.');
  const primaryRef = `refs/heads/${primaryBranch}`;

  const directory = `${WORK_ITEMS_DIRECTORY}/${workItemId}`;
  const recordPath = `${directory}/work-item.json`;
  const recordSource = (await readBlobs(root, [`${primaryRef}:${recordPath}`])).get(`${primaryRef}:${recordPath}`);
  if (recordSource === undefined) {
    const request = await git(root, ['ls-tree', '--name-only', primaryRef, '--', `${directory}/work-item-request.md`]);
    throw new DiscoveryError(request !== undefined && request.trim().length > 0
      ? `Work item ${workItemId} is request-only on ${primaryBranch}: it has no work-item.json, so no plan has landed.`
      : `Work item not found: ${workItemId} has no work-item.json on ${primaryBranch}.`);
  }
  const workItem = parseRecord(recordPath, recordSource);
  if (!workItem) throw new DiscoveryError(`${recordPath} on ${primaryBranch} is not a valid JSON object.`);

  // The baseline: the first commit of the first-parent history that holds work-item.json, the earliest one that changed it.
  const added = await git(root, ['rev-list', '--first-parent', '--reverse', primaryRef, '--', recordPath]);
  const baselineCommit = added?.split('\n').find((line) => line.length > 0);
  if (baselineCommit === undefined) throw new DiscoveryError(`The first-parent history of ${primaryBranch} has no commit that adds ${recordPath}.`);
  const baseline: PlanCurrencyCommit = { commit: baselineCommit, subject: await subjectOf(root, baselineCommit) };

  // The plan records: the context branch when it exists, otherwise the primary tip.
  const contextBranch = stringValue(objectValue(objectValue(workItem.context)?.branch)?.name);
  let recordsRef = primaryRef;
  if (contextBranch.length > 0 && await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${contextBranch}^{commit}`]) !== undefined) {
    recordsRef = `refs/heads/${contextBranch}`;
  }
  const stepsPath = stripSlashes(stringValue(workItem.stepsPath)) || `${directory}/steps`;
  const records = planRecords(await readTaskRecords(root, recordsRef, stepsPath));

  const landings = await readLandings(root, `${baselineCommit}..${primaryRef}`);
  if (landings === undefined) throw new DiscoveryError(`The commits of ${primaryBranch} since ${baselineCommit} could not be read.`);

  const ownPrefix = `${directory}/`;
  const touched: TouchedPathFinding[] = [];
  const planRecordsChanged: PlanRecordChangedFinding[] = [];
  const startSubject = `${workItemId}: chore(work-item): start processing branch`;
  const required = new Set(records.requiredReferences);
  const tests = new Set(records.testFiles);
  for (const landing of landings) {
    for (const path of landing.paths) {
      if (path.startsWith(ownPrefix)) {
        const isRecord = path === recordPath || path === `${directory}/work-item-request.md` || (pathInside(path, stepsPath) && TASK_RECORD_EXTENSION.test(path));
        if (isRecord && landing.subject !== startSubject) planRecordsChanged.push({ kind: 'plan-record-changed', commit: landing.commit, subject: landing.subject, path });
        continue;
      }
      if (records.ownedPaths.some((entry) => pathInside(path, entry)) || required.has(path) || tests.has(path)) {
        touched.push({ kind: 'touched-path', commit: landing.commit, subject: landing.subject, path });
      }
    }
  }

  const overlapping = await overlappingWorkItems(root, primaryRef, baselineCommit, workItemId, records.ownedPaths);
  return {
    schema: WORK_ITEM_PLAN_CURRENCY_SCHEMA,
    workItemId,
    primaryBranch,
    baseline,
    findings: [...touched, ...overlapping, ...planRecordsChanged],
  };
}

/** The work items other than `workItemId` that are complete at the primary tip and were not at the baseline, and whose tasks own paths that overlap `ownedPaths`. */
async function overlappingWorkItems(root: string, primaryRef: string, baselineCommit: string, workItemId: string, ownedPaths: readonly string[]): Promise<OverlappingWorkItemFinding[]> {
  if (ownedPaths.length === 0) return [];
  const listing = await git(root, ['ls-tree', '--name-only', '-d', '-z', primaryRef, `${WORK_ITEMS_DIRECTORY}/`]);
  if (listing === undefined) return [];
  const ids = listing.split('\0').map((path) => path.slice(path.lastIndexOf('/') + 1)).filter((id) => WORK_ITEM_ID.test(id) && id !== workItemId);
  const tipSpecs = ids.map((id) => `${primaryRef}:${WORK_ITEMS_DIRECTORY}/${id}/work-item.json`);
  const tip = await readBlobs(root, tipSpecs);
  const completeAtTip = new Map<string, Json>();
  ids.forEach((id, index) => {
    const source = tip.get(tipSpecs[index]!);
    const record = source === undefined ? undefined : parseRecord('work-item.json', source);
    if (record && record.status === 'complete') completeAtTip.set(id, record);
  });
  const candidates = [...completeAtTip.keys()];
  const baseSpecs = candidates.map((id) => `${baselineCommit}:${WORK_ITEMS_DIRECTORY}/${id}/work-item.json`);
  const base = await readBlobs(root, baseSpecs);
  const findings: OverlappingWorkItemFinding[] = [];
  for (const [index, id] of candidates.entries()) {
    const source = base.get(baseSpecs[index]!);
    const atBaseline = source === undefined ? undefined : parseRecord('work-item.json', source);
    if (atBaseline?.status === 'complete') continue;
    const record = completeAtTip.get(id)!;
    const stepsPath = stripSlashes(stringValue(record.stepsPath)) || `${WORK_ITEMS_DIRECTORY}/${id}/steps`;
    const owned = planRecords(await readTaskRecords(root, primaryRef, stepsPath)).ownedPaths;
    const paths = new Set<string>();
    for (const mine of ownedPaths) for (const theirs of owned) {
      const longer = overlap(mine, theirs);
      if (longer !== undefined) paths.add(longer);
    }
    if (paths.size > 0) findings.push({ kind: 'overlapping-work-item', workItemId: id, title: stringValue(record.title), paths: [...paths].sort() });
  }
  return findings.sort((left, right) => compareIds(left.workItemId, right.workItemId));
}

/** The human output of a report: a header line naming the baseline, then one line per finding or a line that says there is none. */
export function formatWorkItemPlanCurrency(report: WorkItemPlanCurrencyReport): string[] {
  const lines = [`${report.workItemId}: plan landed on ${report.primaryBranch} at ${report.baseline.commit} ${report.baseline.subject}`];
  for (const finding of report.findings) {
    if (finding.kind === 'overlapping-work-item') {
      lines.push(`overlapping-work-item ${finding.workItemId} ${finding.title}: ${finding.paths.join(', ')}`);
    } else {
      lines.push(`${finding.kind} ${finding.commit} ${finding.path} (${finding.subject})`);
    }
  }
  if (report.findings.length === 0) lines.push(`No landing on ${report.primaryBranch} since the baseline touches the plan of ${report.workItemId}.`);
  return lines;
}
