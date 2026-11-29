import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { isMarkdownPath, scanMarkers, type StagedTestCaseMarkerReport } from './staged-test-case-markers.js';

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
  | 'MALFORMED_MARKER'
  | 'REQUIRED_MARKER_MISSING';

/** task.status values that declare an implementation done; changing into one of them requires complete markers. */
export const ENFORCING_TASK_STATUSES: ReadonlySet<string> = new Set(['implemented', 'implemented-unproven', 'complete']);
/**
 * Task types whose completion claims that tests exist. Design tasks may also carry testCaseRefs but complete
 * before any test is written, so they are not checked.
 */
export const ENFORCING_TASK_TYPES: ReadonlySet<string> = new Set(['implementation', 'validation']);
/** The empty tree object, used as the comparison base when HEAD is unborn. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const STRATEGY_CANDIDATE = 'taskType["\']?[[:space:]]*:[[:space:]]*["\']?test-strategy';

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
  /** Test-case ids whose procedure.executionMode is executable, so a source marker is expected. */
  readonly executable: ReadonlySet<string>;
  /**
   * Test-case ids whose procedure.executionMode is operational, inspection, manual, or provider, so the case is
   * proven without a source test and its marker may be deleted.
   */
  readonly nonExecutable: ReadonlySet<string>;
}

/** The procedure.executionMode values of test cases that are proven without a source test. */
const NON_EXECUTABLE_MODES: ReadonlySet<unknown> = new Set(['operational', 'inspection', 'manual', 'provider']);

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
  const executable = new Set<string>();
  const nonExecutable = new Set<string>();
  const cases = Array.isArray(envelope.task?.result?.testCases) ? envelope.task.result.testCases : [];
  for (const testCase of cases as Array<{ id?: unknown; procedure?: { executionMode?: unknown } }>) {
    if (typeof testCase?.id !== 'string') continue;
    testCases.set(testCase.id, (testCases.get(testCase.id) ?? 0) + 1);
    if (testCase.procedure?.executionMode === 'executable') executable.add(testCase.id);
    if (NON_EXECUTABLE_MODES.has(testCase.procedure?.executionMode)) nonExecutable.add(testCase.id);
  }
  const required = Array.isArray(envelope.task?.result?.minimumRequiredTestCaseRefs) ? envelope.task.result.minimumRequiredTestCaseRefs : [];
  const minimumRequired = new Set(required.map(lastSegment).filter((value): value is string => value !== undefined));
  return { taskUid: envelope.taskUid, definitions: { testCases, minimumRequired, executable, nonExecutable } };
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
  const add = (testCaseId: string, location: MarkerLocation): void => {
    markers.set(testCaseId, [...(markers.get(testCaseId) ?? []), location]);
  };
  const markdown = new Set<string>();
  for (const line of output.split('\n')) {
    const [path, lineNumber, text] = line.split('\0');
    if (!path || !lineNumber || text === undefined) continue;
    // A Markdown line can only be judged with its fences, so Markdown files are rescanned whole below.
    if (isMarkdownPath(path)) {
      markdown.add(path);
      continue;
    }
    for (const marker of scanMarkers(path, text).markers) add(marker.testCaseId, { path, line: Number(lineNumber) });
  }
  for (const path of [...markdown].sort()) {
    for (const marker of scanMarkers(path, await gitText(repositoryRoot, `:${path}`)).markers) add(marker.testCaseId, { path, line: marker.line });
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

/**
 * True when the index holds at least one test-strategy task record. Repositories without one (including those
 * without `.docs/work-items`) have not adopted test-case traceability and are never checked.
 */
async function hasTestStrategyTasks(repositoryRoot: string): Promise<boolean> {
  let output = '';
  try {
    output = await git(repositoryRoot, ['grep', '--cached', '-l', '-z', '-I', '-E', '-e', STRATEGY_CANDIDATE, '--', '.docs/work-items/']);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
  for (const path of output.split('\0').filter(Boolean)) {
    if (TASK_RECORD.test(path) && strategyDefinitions(await gitText(repositoryRoot, `:${path}`))) return true;
  }
  return false;
}

interface TaskTransition {
  readonly path: string;
  readonly taskUid: string;
  readonly from: string | null;
  readonly to: string;
  readonly testCaseIds: readonly string[];
}

interface TaskRecordSummary {
  readonly taskUid: string;
  readonly taskType: unknown;
  readonly status: unknown;
  readonly testCaseIds: readonly string[];
}

/** Canonical test-case ids named by every `testCaseRefs` array anywhere in a task record. */
function testCaseRefIds(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) testCaseRefIds(item, ids);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'testCaseRefs' && Array.isArray(child)) {
      for (const reference of child) {
        const id = lastSegment(reference);
        if (id && TEST_CASE_ID.test(id)) ids.add(id);
      }
    } else testCaseRefIds(child, ids);
  }
}

function taskRecordSummary(content: string): TaskRecordSummary | undefined {
  let record: unknown;
  try {
    record = YAML.parse(content);
  } catch {
    return undefined;
  }
  const envelope = record as { taskUid?: unknown; taskType?: unknown; task?: { status?: unknown } } | null;
  if (!envelope || typeof envelope !== 'object' || typeof envelope.taskUid !== 'string') return undefined;
  const ids = new Set<string>();
  testCaseRefIds(record, ids);
  return { taskUid: envelope.taskUid, taskType: envelope.taskType, status: envelope.task?.status, testCaseIds: [...ids].sort() };
}

/**
 * Staged implementation and validation task records whose task.status changes from HEAD into an enforcing
 * status, including records added at one. Renames are treated as additions.
 */
async function stagedTransitions(repositoryRoot: string, baseCommit: string | null): Promise<TaskTransition[]> {
  const changed = await git(repositoryRoot, ['diff-index', '--cached', '--name-status', '-z', '--no-renames', baseCommit ?? EMPTY_TREE, '--', '.docs/work-items/']);
  const fields = changed.split('\0');
  const transitions: TaskTransition[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index] ?? '';
    const path = fields[index + 1] ?? '';
    if (!/^[AMT]/u.test(status) || !TASK_RECORD.test(path)) continue;
    const current = taskRecordSummary(await gitText(repositoryRoot, `:${path}`));
    if (!current || typeof current.taskType !== 'string' || !ENFORCING_TASK_TYPES.has(current.taskType)) continue;
    if (typeof current.status !== 'string' || !ENFORCING_TASK_STATUSES.has(current.status)) continue;
    let previous: TaskRecordSummary | undefined;
    if (status.startsWith('M') || status.startsWith('T')) {
      try {
        previous = taskRecordSummary(await gitText(repositoryRoot, `${baseCommit}:${path}`));
      } catch {
        previous = undefined;
      }
    }
    if (previous && previous.status === current.status) continue;
    transitions.push({
      path,
      taskUid: current.taskUid,
      from: typeof previous?.status === 'string' ? previous.status : null,
      to: current.status,
      testCaseIds: current.testCaseIds,
    });
  }
  return transitions.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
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
  if (!(await hasTestStrategyTasks(repositoryRoot))) return [];
  const findings: CorrelationFinding[] = report.malformed.map((entry) => ({
    code: 'MALFORMED_MARKER',
    testCaseId: null,
    path: entry.path,
    line: entry.line,
    message: `Malformed test-case marker: ${entry.text.trim()}`,
    remediation: 'Write the marker as `// SDLC-TEST-CASE: <qualified test-case id>` on its own line, or remove it.',
  }));

  // Only occurrences the staged diff adds are checked. A `modified` marker keeps its per-file count, so the
  // commit makes no new claim with it, and legacy markers in an edited file must not block the commit.
  const present = [...report.added];
  const touchedWorkItems = new Set<string>();
  for (const entry of [...present, ...report.deleted]) {
    const taskUid = taskUidOf(entry.testCaseId);
    if (taskUid) touchedWorkItems.add(workItemOf(taskUid));
  }
  const strategyChanges = await changedStrategyWorkItems(repositoryRoot, report.baseCommit);
  for (const workItemId of strategyChanges) touchedWorkItems.add(workItemId);
  const transitions = await stagedTransitions(repositoryRoot, report.baseCommit);
  for (const transition of transitions) {
    for (const testCaseId of transition.testCaseIds) touchedWorkItems.add(workItemOf(taskUidOf(testCaseId)!));
  }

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

  const duplicateReported = new Set<string>();
  const sortedLocations = (testCaseId: string): MarkerLocation[] => [...(markers.get(testCaseId) ?? [])].sort((left, right) => (left.path === right.path ? left.line - right.line : left.path < right.path ? -1 : 1));
  for (const testCaseId of [...new Set(present.map((entry) => entry.testCaseId))].sort()) {
    const locations = sortedLocations(testCaseId);
    if (locations.length < 2) continue;
    duplicateReported.add(testCaseId);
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
    // The staged definition decides: a case proven without a source test needs no marker (as REQUIRED_MARKER_MISSING).
    if (definitions.nonExecutable.has(entry.testCaseId)) continue;
    findings.push({
      code: 'REQUIRED_MARKER_REMOVED',
      testCaseId: entry.testCaseId,
      path: entry.path,
      line: entry.line,
      message: `The only marker of required test case ${entry.testCaseId} (test-strategy task ${taskUid}) was removed.`,
      remediation: `Restore a marker for ${entry.testCaseId} on its test. If the case is no longer proven by a source test, reclassify it in the same commit by setting its procedure.executionMode in ${taskUid} to operational, inspection, manual, or provider, or remove the test case from ${taskUid} in the same commit.`,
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

  for (const transition of transitions) {
    const strategyUids = [...new Set(transition.testCaseIds.map((testCaseId) => taskUidOf(testCaseId)!))].sort();
    for (const strategyUid of strategyUids) {
      // An absent strategy is an unresolved reference, which work-item validate reports.
      const definitions = indexStrategies.get(strategyUid);
      if (!definitions) continue;
      for (const testCaseId of [...definitions.minimumRequired].sort()) {
        if (!definitions.testCases.has(testCaseId) || !definitions.executable.has(testCaseId)) continue;
        const locations = sortedLocations(testCaseId);
        if (locations.length === 0) {
          findings.push({
            code: 'REQUIRED_MARKER_MISSING',
            testCaseId,
            path: transition.path,
            line: null,
            message: `Task ${transition.taskUid} moves to ${transition.to}, but executable required test case ${testCaseId} of ${strategyUid} has no marker in the commit.`,
            remediation: `Add exactly one \`// SDLC-TEST-CASE: ${testCaseId}\` line above the test that implements it and stage it. If the case is proven by a command run, inspection, or manual step rather than a source test, its procedure.executionMode in ${strategyUid} must say so.`,
          });
        } else if (locations.length > 1 && !duplicateReported.has(testCaseId)) {
          duplicateReported.add(testCaseId);
          findings.push({
            code: 'DUPLICATE_MARKER',
            testCaseId,
            path: locations[0]!.path,
            line: locations[0]!.line,
            message: `Task ${transition.taskUid} moves to ${transition.to}, but required test case ${testCaseId} has ${locations.length} markers: ${locations.map((location) => `${location.path}:${location.line}`).join(', ')}.`,
            remediation: `Keep exactly one SDLC-TEST-CASE marker for ${testCaseId}, on the test that implements it.`,
          });
        }
      }
    }
  }

  return findings.sort(compareFindings);
}

export const HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V2 = 'https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v2';
export const HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V3 = 'https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v3';

export interface CorrelatedTestCaseMarkerReport extends Omit<StagedTestCaseMarkerReport, 'schema'> {
  readonly schema: typeof HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V3;
  readonly valid: boolean;
  readonly findings: readonly CorrelationFinding[];
}

/** Classification plus correlation findings, as the cli-hook-precommit-test-case/v3 response. */
export async function correlatedTestCaseMarkerReport(report: StagedTestCaseMarkerReport): Promise<CorrelatedTestCaseMarkerReport> {
  const findings = await correlateStagedTestCaseMarkers(report);
  return { ...report, schema: HOOK_PRECOMMIT_TEST_CASE_SCHEMA_V3, valid: findings.length === 0, findings };
}

/** One text line per finding, ending with its remediation. */
export function formatCorrelationFindings(findings: readonly CorrelationFinding[]): string[] {
  return findings.map((finding) => {
    const location = finding.line === null ? finding.path : `${finding.path}:${finding.line}`;
    return `finding ${finding.code}${finding.testCaseId ? ` ${finding.testCaseId}` : ''} ${location} ${finding.message} Remediation: ${finding.remediation}`;
  });
}
