import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { scanMarkers, type StagedTestCaseMarkerReport } from './staged-test-case-markers.js';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 256 * 1024 * 1024;
const TEST_CASE_ID = /^(([A-Z]{1,10}-[0-9]+)-[0-9]{8})_TC-[A-Z0-9]+(?:-[A-Z0-9]+)*$/u;
const TASK_RECORD = /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/steps\/[^/]+\.(?:ya?ml|json)$/u;

export type CorrelationFindingCode =
  | 'TEST_CASE_UNDEFINED'
  | 'TEST_CASE_AMBIGUOUS'
  | 'DUPLICATE_MARKER'
  | 'REQUIRED_MARKER_REMOVED'
  | 'MARKER_ORPHANED'
  | 'MALFORMED_MARKER';

export interface CorrelationFinding {
  readonly code: CorrelationFindingCode;
  readonly testCaseId: string | null;
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
  readonly remediation: string;
}

interface StrategyDefinitions {
  /** Occurrence count of each test-case id in result.testCases. */
  readonly testCases: ReadonlyMap<string, number>;
  readonly minimumRequired: ReadonlySet<string>;
}

interface MarkerLocation {
  readonly path: string;
  readonly line: number;
}

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8', maxBuffer: MAX_BUFFER });
  return result.stdout;
}

async function gitText(repositoryRoot: string, object: string): Promise<string> {
  return git(repositoryRoot, ['cat-file', 'blob', object]);
}

function taskUidOf(testCaseId: string): string | undefined {
  return TEST_CASE_ID.exec(testCaseId)?.[1];
}

function workItemOf(taskUid: string): string {
  return taskUid.replace(/-[0-9]{8}$/u, '');
}

function lastSegment(reference: unknown): string | undefined {
  return typeof reference === 'string' ? reference.split('/').at(-1) : undefined;
}

/** Parse one task record and return its test-strategy definitions, or undefined for any other record. */
function strategyDefinitions(content: string): { readonly taskUid: string; readonly definitions: StrategyDefinitions } | undefined {
  let record: unknown;
  try {
    record = YAML.parse(content);
  } catch {
    return undefined;
  }
  const envelope = record as { taskUid?: unknown; taskType?: unknown; task?: { result?: { testCases?: unknown; minimumRequiredTestCaseRefs?: unknown } } } | null;
  if (!envelope || typeof envelope.taskUid !== 'string' || envelope.taskType !== 'test-strategy') return undefined;
  const testCases = new Map<string, number>();
  const cases = Array.isArray(envelope.task?.result?.testCases) ? envelope.task.result.testCases : [];
  for (const testCase of cases as Array<{ id?: unknown }>) {
    if (typeof testCase?.id === 'string') testCases.set(testCase.id, (testCases.get(testCase.id) ?? 0) + 1);
  }
  const required = Array.isArray(envelope.task?.result?.minimumRequiredTestCaseRefs) ? envelope.task.result.minimumRequiredTestCaseRefs : [];
  const minimumRequired = new Set(required.map(lastSegment).filter((value): value is string => value !== undefined));
  return { taskUid: envelope.taskUid, definitions: { testCases, minimumRequired } };
}

/** Load the test-strategy definitions of one work item from the index (`:<path>`) or from HEAD. */
async function loadStrategies(repositoryRoot: string, workItemId: string, source: 'index' | 'HEAD'): Promise<Map<string, StrategyDefinitions>> {
  const directory = `.docs/work-items/${workItemId}/steps/`;
  const strategies = new Map<string, StrategyDefinitions>();
  let objects: Array<{ readonly object: string; readonly path: string }>;
  if (source === 'index') {
    const listing = await git(repositoryRoot, ['ls-files', '--stage', '-z', '--', directory]);
    objects = listing.split('\0').filter(Boolean).map((entry) => {
      const [meta, path] = entry.split('\t');
      return { object: meta!.split(' ')[1]!, path: path! };
    });
  } else {
    let listing = '';
    try {
      listing = await git(repositoryRoot, ['ls-tree', '-r', '-z', 'HEAD', '--', directory]);
    } catch {
      return strategies;
    }
    objects = listing.split('\0').filter(Boolean).map((entry) => {
      const [meta, path] = entry.split('\t');
      return { object: meta!.split(' ')[2]!, path: path! };
    });
  }
  for (const { object, path } of objects) {
    if (!TASK_RECORD.test(path)) continue;
    const parsed = strategyDefinitions(await gitText(repositoryRoot, object));
    if (parsed && workItemOf(parsed.taskUid) === workItemId) strategies.set(parsed.taskUid, parsed.definitions);
  }
  return strategies;
}

/** Every well-formed marker in the index, by test-case id. */
async function indexedMarkers(repositoryRoot: string): Promise<Map<string, MarkerLocation[]>> {
  let output = '';
  try {
    output = await git(repositoryRoot, ['grep', '--cached', '-n', '--null', '-I', '-F', '-e', 'SDLC-TEST-CASE:']);
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
  }
  const markers = new Map<string, MarkerLocation[]>();
  for (const line of output.split('\n')) {
    const [path, lineNumber, text] = line.split('\0');
    if (!path || !lineNumber || text === undefined) continue;
    for (const marker of scanMarkers(path, text).markers) {
      markers.set(marker.testCaseId, [...(markers.get(marker.testCaseId) ?? []), { path, line: Number(lineNumber) }]);
    }
  }
  return markers;
}

/** Staged task records whose test-strategy definitions changed, by work item. */
async function changedStrategyWorkItems(repositoryRoot: string, baseCommit: string | null): Promise<Set<string>> {
  if (!baseCommit) return new Set();
  const changed = await git(repositoryRoot, ['diff-index', '--cached', '--name-only', '-z', '--no-renames', baseCommit, '--', '.docs/work-items/']);
  const workItems = new Set<string>();
  for (const path of changed.split('\0').filter(Boolean)) {
    const match = TASK_RECORD.exec(path);
    if (match?.[1]) workItems.add(match[1]);
  }
  return workItems;
}

function compareFindings(left: CorrelationFinding, right: CorrelationFinding): number {
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if ((left.line ?? 0) !== (right.line ?? 0)) return (left.line ?? 0) - (right.line ?? 0);
  if (left.code !== right.code) return left.code < right.code ? -1 : 1;
  const leftId = left.testCaseId ?? '';
  const rightId = right.testCaseId ?? '';
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

/**
 * Correlate the staged trace-marker changes of `report` with the test-strategy tasks as staged in the index.
 * Only identifiers touched by the staged changes, and definitions removed by staged strategy changes, are checked.
 */
export async function correlateStagedTestCaseMarkers(report: StagedTestCaseMarkerReport): Promise<CorrelationFinding[]> {
  const repositoryRoot = report.repositoryRoot;
  const findings: CorrelationFinding[] = report.malformed.map((entry) => ({
    code: 'MALFORMED_MARKER',
    testCaseId: null,
    path: entry.path,
    line: entry.line,
    message: `Malformed test-case marker: ${entry.text.trim()}`,
    remediation: 'Write the marker as `// SDLC-TEST-CASE: <qualified test-case id>` on its own line, or remove it.',
  }));

  const present = [...report.added, ...report.modified];
  const touchedWorkItems = new Set<string>();
  for (const entry of [...present, ...report.deleted]) {
    const taskUid = taskUidOf(entry.testCaseId);
    if (taskUid) touchedWorkItems.add(workItemOf(taskUid));
  }
  const strategyChanges = await changedStrategyWorkItems(repositoryRoot, report.baseCommit);
  for (const workItemId of strategyChanges) touchedWorkItems.add(workItemId);

  const indexStrategies = new Map<string, StrategyDefinitions>();
  for (const workItemId of [...touchedWorkItems].sort()) {
    for (const [taskUid, definitions] of await loadStrategies(repositoryRoot, workItemId, 'index')) indexStrategies.set(taskUid, definitions);
  }
  const markers = await indexedMarkers(repositoryRoot);

  for (const entry of present) {
    const taskUid = taskUidOf(entry.testCaseId)!;
    const occurrences = indexStrategies.get(taskUid)?.testCases.get(entry.testCaseId) ?? 0;
    if (occurrences === 0) {
      findings.push({
        code: 'TEST_CASE_UNDEFINED',
        testCaseId: entry.testCaseId,
        path: entry.path,
        line: entry.line,
        message: `Test case ${entry.testCaseId} is not defined in result.testCases of test-strategy task ${taskUid}.`,
        remediation: `Define ${entry.testCaseId} in the test-strategy task ${taskUid} and stage it, or correct the marker identifier.`,
      });
    } else if (occurrences > 1) {
      findings.push({
        code: 'TEST_CASE_AMBIGUOUS',
        testCaseId: entry.testCaseId,
        path: entry.path,
        line: entry.line,
        message: `Test case ${entry.testCaseId} is defined ${occurrences} times in test-strategy task ${taskUid}.`,
        remediation: `Give each test case in ${taskUid} a unique identifier and stage the task record.`,
      });
    }
  }

  for (const testCaseId of [...new Set(present.map((entry) => entry.testCaseId))].sort()) {
    const locations = [...(markers.get(testCaseId) ?? [])].sort((left, right) => (left.path === right.path ? left.line - right.line : left.path < right.path ? -1 : 1));
    if (locations.length < 2) continue;
    findings.push({
      code: 'DUPLICATE_MARKER',
      testCaseId,
      path: locations[0]!.path,
      line: locations[0]!.line,
      message: `Test case ${testCaseId} has ${locations.length} markers: ${locations.map((location) => `${location.path}:${location.line}`).join(', ')}.`,
      remediation: `Keep exactly one SDLC-TEST-CASE marker for ${testCaseId}, on the test that implements it.`,
    });
  }

  for (const entry of report.deleted) {
    if (markers.has(entry.testCaseId)) continue;
    const taskUid = taskUidOf(entry.testCaseId)!;
    const definitions = indexStrategies.get(taskUid);
    if (!definitions?.testCases.has(entry.testCaseId) || !definitions.minimumRequired.has(entry.testCaseId)) continue;
    findings.push({
      code: 'REQUIRED_MARKER_REMOVED',
      testCaseId: entry.testCaseId,
      path: entry.path,
      line: entry.line,
      message: `The only marker of required test case ${entry.testCaseId} (test-strategy task ${taskUid}) was removed.`,
      remediation: `Restore a marker for ${entry.testCaseId} on its test, or remove the test case from ${taskUid} in the same commit.`,
    });
  }

  for (const workItemId of [...strategyChanges].sort()) {
    const before = await loadStrategies(repositoryRoot, workItemId, 'HEAD');
    for (const [taskUid, definitions] of before) {
      for (const testCaseId of definitions.testCases.keys()) {
        if (indexStrategies.get(taskUid)?.testCases.has(testCaseId)) continue;
        for (const location of markers.get(testCaseId) ?? []) {
          findings.push({
            code: 'MARKER_ORPHANED',
            testCaseId,
            path: location.path,
            line: location.line,
            message: `Test case ${testCaseId} was removed from test-strategy task ${taskUid}, but its marker remains.`,
            remediation: `Remove the marker for ${testCaseId} or restore the test case in ${taskUid} in the same commit.`,
          });
        }
      }
    }
  }

  return findings.sort(compareFindings);
}

export const HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V2 = 'https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v2';

export interface CorrelatedTestCaseMarkerReport extends Omit<StagedTestCaseMarkerReport, 'schema'> {
  readonly schema: typeof HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V2;
  readonly valid: boolean;
  readonly findings: readonly CorrelationFinding[];
}

/** Classification plus correlation findings, as the cli-hook-precommit-test-case/v2 response. */
export async function correlatedTestCaseMarkerReport(report: StagedTestCaseMarkerReport): Promise<CorrelatedTestCaseMarkerReport> {
  const findings = await correlateStagedTestCaseMarkers(report);
  return { ...report, schema: HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V2, valid: findings.length === 0, findings };
}

/** One text line per finding. */
export function formatCorrelationFindings(findings: readonly CorrelationFinding[]): string[] {
  return findings.map((finding) => {
    const location = finding.line === null ? finding.path : `${finding.path}:${finding.line}`;
    return `finding ${finding.code}${finding.testCaseId ? ` ${finding.testCaseId}` : ''} ${location} ${finding.message}`;
  });
}
