/**
 * Read-only acceptance-criterion to test matrix for one work item (`sdlc work-item trace`).
 *
 * The trace joins the work item's acceptance criteria to the test cases that cover them through the test-strategy
 * inputs, requirements, and coverage; adds the implementation tasks' testImplementations and verification.tests
 * entries; and counts the `SDLC-TEST-CASE` markers in the committed tree (HEAD). Every sdlc reference (strategy
 * acceptance-criterion inputs, coverage test cases, testImplementations and verification.tests test-case refs) is
 * resolved through the strict definition-only resolver; task-local identifiers (input, requirement, and coverage
 * ids) are matched exactly inside one strategy document. Records are read from the working tree, markers only from
 * HEAD. For each testImplementations entry of an executable test case, the recorded path is read from HEAD and its
 * tests are found in the file text (src/core/test-declarations.ts, or src/core/csharp-test-declarations.ts for a
 * path that ends in `.cs`) to check that the selector selects a test, that a selected test's title contains the
 * test-case id, and that the case's one marker is directly above a selected test. A C# test is selected by its
 * method name or a `TestName` string, needs the id in a `TestName` or `DisplayName` string only when it has one, and
 * starts at its first attribute. Nothing is written and no test is run.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { findCSharpTestDeclarations } from './csharp-test-declarations.js';
import { discoverTasks, DiscoveryError, enumerateWorkItemObjects, type TaskSummary } from './discovery.js';
import { resolveReference, type ParsedDocument, type ReferenceResolutionReport, type TaskContext } from './reference-resolution.js';
import { scanMarkers } from './staged-test-case-markers.js';
import { findTestDeclarations } from './test-declarations.js';

const execFileAsync = promisify(execFile);

export const WORK_ITEM_TRACE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-trace/v2';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const MARKER_TOKEN = 'SDLC-TEST-CASE:';

export const TRACE_GAP_CODES = [
  'ACCEPTANCE_CRITERION_UNCOVERED',
  'TEST_CASE_UNTRACED',
  'TEST_CASE_UNDEFINED',
  'TEST_IMPLEMENTATION_MISSING',
  'TEST_IMPLEMENTATION_DUPLICATE',
  'MARKER_MISSING',
  'MARKER_DUPLICATE',
  'TEST_PATH_MISSING',
  'TEST_SELECTOR_UNMATCHED',
  'TEST_TITLE_ID_MISSING',
  'MARKER_NOT_ABOVE_TEST',
  'EXECUTION_MISSING',
  'EXECUTION_NOT_PASSED',
] as const;

export type TraceGapCode = typeof TRACE_GAP_CODES[number];

export interface TraceAcceptanceCriterion {
  readonly id: string;
  readonly requirementId: string;
}

export interface TraceTestCase {
  readonly id: string;
  /** The strategy task that defines the test case, or for an undefined one the strategy whose coverage names it. */
  readonly strategyTaskUid: string;
  readonly defined: boolean;
  readonly executionMode: string | null;
  readonly requirementLevel: string | null;
}

export interface TraceTestImplementation {
  readonly taskUid: string;
  readonly testCaseRef: string;
  readonly path: string | null;
  readonly selector: string | null;
  readonly traceMarker: string | null;
}

export interface TraceMarkerLocation {
  readonly path: string;
  readonly line: number;
}

export interface TraceMarkers {
  readonly count: number;
  readonly locations: readonly TraceMarkerLocation[];
}

export interface TraceExecution {
  readonly taskUid: string;
  readonly id: string | null;
  readonly type: string | null;
  readonly status: string | null;
}

export interface TraceGap {
  readonly code: TraceGapCode;
  readonly acceptanceCriterionId: string | null;
  readonly testCaseId: string | null;
  readonly message: string;
  readonly remediation: string;
}

export interface TraceRow {
  readonly acceptanceCriterion: TraceAcceptanceCriterion | null;
  readonly testCase: TraceTestCase | null;
  readonly testImplementations: readonly TraceTestImplementation[];
  readonly markers: TraceMarkers;
  readonly executions: readonly TraceExecution[];
  readonly gaps: readonly TraceGap[];
}

export interface TraceUnresolvedReference {
  readonly taskUid: string;
  readonly location: string;
  readonly ref: string;
  readonly findings: readonly string[];
}

export interface WorkItemTraceReport {
  readonly schema: typeof WORK_ITEM_TRACE_SCHEMA;
  readonly workItemId: string;
  readonly valid: boolean;
  readonly rowCount: number;
  readonly gapCount: number;
  readonly unresolvedReferenceCount: number;
  readonly rows: readonly TraceRow[];
  readonly unresolvedReferences: readonly TraceUnresolvedReference[];
}

interface LoadedTask {
  readonly summary: TaskSummary;
  readonly document: ParsedDocument;
}

interface DefinedTestCase {
  readonly key: string;
  readonly order: number;
  readonly testCase: TraceTestCase;
}

interface UndefinedTestCase {
  readonly key: string;
  readonly testCase: TraceTestCase;
  readonly coverageId: string;
  readonly finding: string;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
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

function repositoryRelative(repositoryRoot: string, fullPath: string): string {
  return relative(repositoryRoot, fullPath).split(sep).join('/');
}

/** The one-line error for a work item without work-item.json, worded as `work-item validate` words it. */
function missingWorkItemRecordError(repositoryRoot: string, workItemId: string): DiscoveryError {
  const directory = `.docs/work-items/${workItemId}`;
  const absoluteDirectory = resolve(repositoryRoot, directory);
  if (!existsSync(absoluteDirectory) || !statSync(absoluteDirectory).isDirectory()) return new DiscoveryError(`Work item not found: ${workItemId}`);
  const entries = readdirSync(absoluteDirectory);
  if (entries.length === 1 && entries[0] === 'work-item-request.md') {
    return new DiscoveryError(`Work item ${workItemId} is request-only: ${directory}/work-item-request.md exists but work-item.json does not. Qualify the work item before running work-item trace.`);
  }
  return new DiscoveryError(`Work item record not found: ${directory}/work-item.json`);
}

/** Parse one record file as JSON or a single YAML 1.2 document, throwing an Error with the parse cause. */
function parseRecord(source: string, path: string): unknown {
  if (extname(path).toLowerCase() === '.json') return JSON.parse(source);
  const documents = YAML.parseAllDocuments(source, { version: '1.2', uniqueKeys: true });
  if (documents.length !== 1) throw new Error(`expected exactly one YAML document, found ${documents.length}`);
  const [document] = documents;
  if (document!.errors.length > 0) throw new Error(document!.errors[0]!.message);
  return document!.toJSON();
}

/** The repository-relative path and cause of the first task record that task discovery could not read. */
async function unreadableTaskError(repositoryRoot: string, stepsPath: string, tasks: readonly TaskSummary[], findings: readonly string[]): Promise<DiscoveryError> {
  const known = new Set(tasks.map((task) => task.path));
  const files = await enumerateWorkItemObjects(resolve(repositoryRoot, stepsPath));
  for (const file of files) {
    const path = repositoryRelative(repositoryRoot, file);
    if (known.has(path)) continue;
    try {
      parseRecord(await readFile(file, 'utf8'), file);
    } catch (error) {
      return new DiscoveryError(`${path}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
    return new DiscoveryError(`${path}: not a valid task envelope (taskUid, taskType, processingStatus, and task.status are required)`);
  }
  return new DiscoveryError(oneLine(findings[0] ?? 'Unable to read the task records.'));
}

async function readWorkItem(repositoryRoot: string, workItemId: string): Promise<Record<string, unknown>> {
  if (!WORK_ITEM_ID.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
  const repositoryPath = `.docs/work-items/${workItemId}/work-item.json`;
  const fullPath = resolve(repositoryRoot, repositoryPath);
  if (!existsSync(fullPath)) throw missingWorkItemRecordError(repositoryRoot, workItemId);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(fullPath, 'utf8'));
  } catch (error) {
    throw new DiscoveryError(`${repositoryPath}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
  }
  const record = objectValue(value);
  if (!record) throw new DiscoveryError(`${repositoryPath}: the work-item record is not a JSON object`);
  return record;
}

async function loadTasks(repositoryRoot: string, workItemId: string, workItem: Record<string, unknown>): Promise<LoadedTask[]> {
  const discovered = await discoverTasks(repositoryRoot, workItemId);
  if (discovered.findings.length > 0) {
    throw await unreadableTaskError(repositoryRoot, String(workItem.stepsPath ?? ''), discovered.items, discovered.findings);
  }
  const tasks: LoadedTask[] = [];
  for (const summary of discovered.items) {
    const fullPath = resolve(repositoryRoot, summary.path);
    let value: unknown;
    try {
      value = parseRecord(await readFile(fullPath, 'utf8'), fullPath);
    } catch (error) {
      throw new DiscoveryError(`${summary.path}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
    tasks.push({
      summary,
      document: { fullPath, repositoryPath: summary.path, format: extname(fullPath).toLowerCase() === '.json' ? 'json' : 'yaml', value },
    });
  }
  return tasks;
}

/** Every well-formed marker in the HEAD commit's tree, by test-case id; none when HEAD is unborn. */
async function committedMarkers(repositoryRoot: string): Promise<Map<string, TraceMarkerLocation[]>> {
  const markers = new Map<string, TraceMarkerLocation[]>();
  const git = (args: readonly string[]) => execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  try {
    await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  } catch {
    return markers;
  }
  let listing: string;
  try {
    listing = (await git(['grep', '-z', '-l', '-I', '-F', '-e', MARKER_TOKEN, 'HEAD'])).stdout;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return markers;
    throw error;
  }
  const paths = listing.split('\0').filter((entry) => entry.length > 0).map((entry) => entry.startsWith('HEAD:') ? entry.slice('HEAD:'.length) : entry);
  for (const path of paths) {
    const content = (await git(['cat-file', 'blob', `HEAD:${path}`])).stdout;
    for (const marker of scanMarkers(path, content).markers) {
      markers.set(marker.testCaseId, [...(markers.get(marker.testCaseId) ?? []), { path, line: marker.line }]);
    }
  }
  return markers;
}

/** What the gaps of a testImplementations entry read of one test of its file, whatever the file's language. */
interface TracedTest {
  readonly line: number;
  /** The selectors that select the test. */
  readonly selectors: readonly string[];
  /** The names that are looked through for the test-case id; a test without one needs no id. */
  readonly names: readonly string[];
}

const isCSharpPath = (path: string): boolean => path.endsWith('.cs');

/** The tests in the text of the file at `path`: C# test methods for a `.cs` path, `it` and `test` calls otherwise. */
function tracedTests(path: string, source: string): TracedTest[] {
  if (isCSharpPath(path)) {
    return findCSharpTestDeclarations(source).map((test) => ({ line: test.line, selectors: [test.name, ...test.testNames], names: [...test.testNames, ...test.displayNames] }));
  }
  return findTestDeclarations(source).map((test) => ({ line: test.line, selectors: [test.title, test.fullName], names: [test.title] }));
}

/**
 * The tests of each path, read from the HEAD commit's tree; null for a path that is not a file there, and for every
 * path when HEAD is unborn. Each path is read once.
 */
async function committedTestFiles(repositoryRoot: string, paths: Iterable<string>): Promise<Map<string, readonly TracedTest[] | null>> {
  const files = new Map<string, readonly TracedTest[] | null>();
  const git = (args: readonly string[]) => execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  let headExists = true;
  try {
    await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  } catch {
    headExists = false;
  }
  for (const path of paths) {
    if (files.has(path)) continue;
    let declarations: readonly TracedTest[] | null = null;
    if (headExists && path.length > 0) {
      try {
        if ((await git(['cat-file', '-t', `HEAD:${path}`])).stdout.trim() === 'blob') {
          declarations = tracedTests(path, (await git(['cat-file', 'blob', `HEAD:${path}`])).stdout);
        }
      } catch {
        declarations = null;
      }
    }
    files.set(path, declarations);
  }
  return files;
}

/** A recorded path in the form markers are reported in: repository-relative, normalized, without a leading `./`. */
function normalizedPath(path: string): string {
  return posix.normalize(path).replace(/^\.\//u, '');
}

function testCaseKey(strategyPath: string, id: string): string {
  return `${strategyPath}\0${id}`;
}

function gap(code: TraceGapCode, acceptanceCriterionId: string | null, testCaseId: string | null, message: string, remediation: string): TraceGap {
  return { code, acceptanceCriterionId, testCaseId, message, remediation };
}

/**
 * Build the trace report of one work item. Throws a DiscoveryError (one line) for an invalid id, a missing or
 * request-only work item, a directory without work-item.json, or a record that cannot be parsed.
 */
export async function buildWorkItemTrace(repositoryRoot: string, workItemId: string, schemaRoot: string): Promise<WorkItemTraceReport> {
  const workItem = await readWorkItem(repositoryRoot, workItemId);
  const workItemPath = `.docs/work-items/${workItemId}/work-item.json`;
  const criteria: TraceAcceptanceCriterion[] = [];
  for (const requirement of arrayValue(objectValue(workItem.requirements)?.items)) {
    const requirementId = stringValue(objectValue(requirement)?.id);
    if (requirementId === null) continue;
    for (const criterion of arrayValue(objectValue(requirement)?.acceptanceCriteria)) {
      const id = stringValue(objectValue(criterion)?.id);
      if (id !== null) criteria.push({ id, requirementId });
    }
  }
  const criterionIds = new Set(criteria.map((criterion) => criterion.id));
  const tasks = await loadTasks(repositoryRoot, workItemId, workItem);
  const strategies = tasks.filter((task) => task.summary.taskType === 'test-strategy');
  const implementations = tasks.filter((task) => task.summary.taskType === 'implementation');

  const resolutions = new Map<string, Promise<ReferenceResolutionReport>>();
  const resolveOnce = (ref: string, context?: TaskContext): Promise<ReferenceResolutionReport> => {
    const key = `${context?.taskUid ?? ''}\0${ref}`;
    let pending = resolutions.get(key);
    if (!pending) {
      pending = resolveReference(repositoryRoot, schemaRoot, ref, 1, context);
      resolutions.set(key, pending);
    }
    return pending;
  };
  const unresolved: TraceUnresolvedReference[] = [];
  const unresolvedReference = (taskUid: string, location: string, ref: string, report: ReferenceResolutionReport): void => {
    unresolved.push({ taskUid, location, ref, findings: report.findings.length > 0 ? report.findings.map(oneLine) : [`Reference did not resolve: ${ref}`] });
  };

  // Defined test cases, in strategy task order and then testCases order.
  const defined = new Map<string, DefinedTestCase>();
  for (const strategy of strategies) {
    const testCases = arrayValue(objectValue(objectValue(objectValue(strategy.document.value)?.task)?.result)?.testCases);
    for (const testCase of testCases) {
      const object = objectValue(testCase);
      const id = stringValue(object?.id);
      if (id === null) continue;
      const key = testCaseKey(strategy.document.repositoryPath, id);
      if (defined.has(key)) continue;
      defined.set(key, {
        key,
        order: defined.size,
        testCase: {
          id,
          strategyTaskUid: strategy.summary.taskUid,
          defined: true,
          executionMode: stringValue(objectValue(object?.procedure)?.executionMode),
          requirementLevel: stringValue(object?.requirementLevel),
        },
      });
    }
  }

  // The join: criterion -> covering test-case keys (defined first by order, then undefined by first appearance).
  const pairs = new Map<string, Set<string>>(criteria.map((criterion) => [criterion.id, new Set<string>()]));
  const undefinedCases = new Map<string, UndefinedTestCase>();
  const paired = new Set<string>();
  for (const strategy of strategies) {
    const task = objectValue(objectValue(strategy.document.value)?.task);
    const intent = objectValue(task?.intent);
    const inputCriterion = new Map<string, string>();
    const inputs = arrayValue(intent?.inputs);
    for (let index = 0; index < inputs.length; index += 1) {
      const input = objectValue(inputs[index]);
      if (input?.kind !== 'acceptanceCriterion') continue;
      const inputId = stringValue(input.id);
      const ref = stringValue(input.ref);
      const location = `$.task.intent.inputs[${index}].ref`;
      if (ref === null) {
        unresolved.push({ taskUid: strategy.summary.taskUid, location, ref: JSON.stringify(input.ref ?? null), findings: ['The acceptance-criterion input has no string ref.'] });
        continue;
      }
      const report = await resolveOnce(ref);
      if (!report.valid || !report.resolution) {
        unresolvedReference(strategy.summary.taskUid, location, ref, report);
        continue;
      }
      const criterionId = stringValue(objectValue(report.resolution.data)?.id);
      if (inputId !== null && report.resolution.repositoryPath === workItemPath && criterionId !== null && criterionIds.has(criterionId)) {
        inputCriterion.set(inputId, criterionId);
      }
    }
    const requirementCriteria = new Map<string, Set<string>>();
    for (const requirement of arrayValue(intent?.requirements)) {
      const object = objectValue(requirement);
      const id = stringValue(object?.id);
      if (id === null) continue;
      const covered = requirementCriteria.get(id) ?? new Set<string>();
      for (const inputRef of arrayValue(object?.inputRefs)) {
        const criterionId = typeof inputRef === 'string' ? inputCriterion.get(inputRef) : undefined;
        if (criterionId !== undefined) covered.add(criterionId);
      }
      requirementCriteria.set(id, covered);
    }
    for (const coverage of arrayValue(objectValue(task?.result)?.coverage)) {
      const object = objectValue(coverage);
      const coverageId = stringValue(object?.id) ?? '-';
      const covered = new Set<string>();
      for (const requirementRef of arrayValue(object?.requirementRefs)) {
        if (typeof requirementRef !== 'string') continue;
        for (const criterionId of requirementCriteria.get(requirementRef) ?? []) covered.add(criterionId);
      }
      for (const testCaseRef of arrayValue(object?.testCaseRefs)) {
        if (typeof testCaseRef !== 'string') continue;
        const report = await resolveOnce(`${strategy.summary.taskUid}#test-case/${testCaseRef}`);
        const definition = report.valid && report.resolution
          ? defined.get(testCaseKey(report.resolution.repositoryPath, stringValue(objectValue(report.resolution.data)?.id) ?? ''))
          : undefined;
        let key: string;
        if (definition) {
          key = definition.key;
        } else {
          key = `undefined\0${strategy.summary.taskUid}\0${testCaseRef}`;
          if (!undefinedCases.has(key)) {
            undefinedCases.set(key, {
              key,
              coverageId,
              finding: report.findings.length > 0 ? oneLine(report.findings[0]!) : 'The reference does not resolve to a test case defined in this work item.',
              testCase: { id: testCaseRef, strategyTaskUid: strategy.summary.taskUid, defined: false, executionMode: null, requirementLevel: null },
            });
          }
        }
        for (const criterionId of covered) {
          pairs.get(criterionId)!.add(key);
          paired.add(key);
        }
      }
    }
  }

  // Implementation and execution columns, keyed by resolved test-case definition.
  const entries = new Map<string, TraceTestImplementation[]>();
  const executions = new Map<string, TraceExecution[]>();
  for (const implementation of implementations) {
    const context: TaskContext = { document: implementation.document, taskUid: implementation.summary.taskUid };
    const result = objectValue(objectValue(objectValue(implementation.document.value)?.task)?.result);
    if (!result) continue;
    const testImplementations = arrayValue(objectValue(result.implementation)?.testImplementations);
    for (let index = 0; index < testImplementations.length; index += 1) {
      const entry = objectValue(testImplementations[index]);
      const ref = stringValue(entry?.testCaseRef);
      const location = `$.task.result.implementation.testImplementations[${index}].testCaseRef`;
      if (ref === null) {
        unresolved.push({ taskUid: implementation.summary.taskUid, location, ref: JSON.stringify(entry?.testCaseRef ?? null), findings: ['The testImplementations entry has no string testCaseRef.'] });
        continue;
      }
      const report = await resolveOnce(ref, context);
      const key = report.valid && report.resolution ? testCaseKey(report.resolution.repositoryPath, stringValue(objectValue(report.resolution.data)?.id) ?? '') : undefined;
      if (key === undefined || !defined.has(key)) {
        unresolvedReference(implementation.summary.taskUid, location, ref, report);
        continue;
      }
      entries.set(key, [...(entries.get(key) ?? []), {
        taskUid: implementation.summary.taskUid,
        testCaseRef: ref,
        path: stringValue(entry?.path),
        selector: stringValue(entry?.selector),
        traceMarker: stringValue(entry?.traceMarker),
      }]);
    }
    const tests = arrayValue(objectValue(result.verification)?.tests);
    for (let index = 0; index < tests.length; index += 1) {
      const test = objectValue(tests[index]);
      const matched = new Set<string>();
      const refs = arrayValue(test?.testCaseRefs);
      for (let refIndex = 0; refIndex < refs.length; refIndex += 1) {
        const location = `$.task.result.verification.tests[${index}].testCaseRefs[${refIndex}]`;
        const ref = refs[refIndex];
        if (typeof ref !== 'string') {
          unresolved.push({ taskUid: implementation.summary.taskUid, location, ref: JSON.stringify(ref ?? null), findings: ['The testCaseRefs entry is not a string.'] });
          continue;
        }
        const report = await resolveOnce(ref, context);
        const key = report.valid && report.resolution ? testCaseKey(report.resolution.repositoryPath, stringValue(objectValue(report.resolution.data)?.id) ?? '') : undefined;
        if (key === undefined || !defined.has(key)) {
          unresolvedReference(implementation.summary.taskUid, location, ref, report);
          continue;
        }
        if (matched.has(key)) continue;
        matched.add(key);
        executions.set(key, [...(executions.get(key) ?? []), {
          taskUid: implementation.summary.taskUid,
          id: stringValue(test?.id),
          type: stringValue(test?.type),
          status: stringValue(test?.status),
        }]);
      }
    }
  }

  const markers = await committedMarkers(repositoryRoot);
  const recordedPaths: string[] = [];
  for (const [key, list] of entries) {
    if (defined.get(key)?.testCase.executionMode !== 'executable') continue;
    for (const entry of list) if (entry.path !== null) recordedPaths.push(entry.path);
  }
  const testFiles = await committedTestFiles(repositoryRoot, recordedPaths);
  const ordered = (keys: Iterable<string>): string[] => {
    const all = [...keys];
    const definedKeys = all.filter((key) => defined.has(key)).sort((left, right) => defined.get(left)!.order - defined.get(right)!.order);
    return [...definedKeys, ...all.filter((key) => !defined.has(key))];
  };

  /** The TEST_PATH_MISSING, TEST_SELECTOR_UNMATCHED, TEST_TITLE_ID_MISSING, and MARKER_NOT_ABOVE_TEST gaps of one entry. */
  const entryGaps = (entry: TraceTestImplementation, acId: string | null, tcId: string, locations: readonly TraceMarkerLocation[]): TraceGap[] => {
    const marker = `// ${MARKER_TOKEN} ${tcId}`;
    const declarations = entry.path === null ? null : testFiles.get(entry.path) ?? null;
    if (entry.path === null || declarations === null) {
      return [gap('TEST_PATH_MISSING', acId, tcId,
        entry.path === null
          ? `The testImplementations entry of ${tcId} in ${entry.taskUid} records no path, so it names no file in the committed tree (HEAD).`
          : `The testImplementations entry of ${tcId} in ${entry.taskUid} records path ${entry.path}, which is not a file in the committed tree (HEAD).`,
        `Commit the test file of ${tcId}, or correct the path of its testImplementations entry in ${entry.taskUid} to the repository-relative path of the committed file that holds its test.`)];
    }
    const selector = entry.selector;
    const csharp = isCSharpPath(entry.path);
    const selected = selector === null ? [] : declarations.filter((declaration) => declaration.selectors.includes(selector));
    if (selected.length === 0) {
      return [gap('TEST_SELECTOR_UNMATCHED', acId, tcId,
        selector === null
          ? `The testImplementations entry of ${tcId} in ${entry.taskUid} records no selector, so it selects no test in ${entry.path} at HEAD.`
          : `The selector "${selector}" of the testImplementations entry of ${tcId} in ${entry.taskUid} equals ${csharp ? 'the method name or a TestName string of no test method' : 'the title or full name of no test'} in ${entry.path} at HEAD.`,
        csharp
          ? `Set the selector of the entry to the method name of the test of ${tcId} in ${entry.path}, or to one of its TestName strings, and commit that method with a [Test], [TestCase], [TestCaseSource], [Fact], [Theory], or [TestMethod] attribute.`
          : `Set the selector of the entry to the exact title of the test of ${tcId} in ${entry.path}, or to its full name (the enclosing describe titles and the title, joined by spaces), and commit the test under that title.`)];
    }
    const found: TraceGap[] = [];
    if (!selected.some((declaration) => declaration.names.length === 0 || declaration.names.some((name) => name.includes(tcId)))) {
      const named = selected.map((declaration) => `line ${declaration.line} ${declaration.names.map((name) => `"${name}"`).join(' and ')}`).join(', ');
      found.push(gap('TEST_TITLE_ID_MISSING', acId, tcId,
        `No test that the selector "${selector}" selects in ${entry.path} has ${tcId} in ${csharp ? 'a TestName or DisplayName string' : 'its title'}: ${named}.`,
        csharp
          ? `Put ${tcId} in a TestName or DisplayName string of its test method in ${entry.path}, update the selector of the entry in ${entry.taskUid} if it was the old TestName string, and commit both.`
          : `Put ${tcId} in the title of its test in ${entry.path}, update the selector of the entry in ${entry.taskUid} to the new title, and commit both.`));
    }
    if (locations.length === 1) {
      const location = locations[0]!;
      const above = normalizedPath(entry.path) === location.path && selected.some((declaration) => declaration.line === location.line + 1);
      if (!above) {
        found.push(gap('MARKER_NOT_ABOVE_TEST', acId, tcId,
          `The marker of ${tcId} at ${location.path}:${location.line} is not on the line directly above a test that the selector "${selector}" selects in ${entry.path} (its ${csharp ? 'first attribute is' : 'call starts'} on line ${selected.map((declaration) => declaration.line).join(', ')}).`,
          `Move the line "${marker}" to the line directly above the ${csharp ? 'first attribute line of its selected test method' : 'it or test call of its selected test'} in ${entry.path}, with no other line between them, and commit it.`));
      }
    }
    return found;
  };

  const rowFor = (criterion: TraceAcceptanceCriterion | null, key: string | null): TraceRow => {
    const acId = criterion?.id ?? null;
    if (key === null) {
      return {
        acceptanceCriterion: criterion,
        testCase: null,
        testImplementations: [],
        markers: { count: 0, locations: [] },
        executions: [],
        gaps: [gap('ACCEPTANCE_CRITERION_UNCOVERED', acId, null,
          `No test case covers acceptance criterion ${acId} of ${workItemId}.`,
          `Add a test-strategy input of kind acceptanceCriterion whose ref resolves to ${workItemId}#work-item.json#acceptance-criterion/${acId}, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.`)],
      };
    }
    const undefinedCase = undefinedCases.get(key);
    if (undefinedCase) {
      const locations = markers.get(undefinedCase.testCase.id) ?? [];
      return {
        acceptanceCriterion: criterion,
        testCase: undefinedCase.testCase,
        testImplementations: [],
        markers: { count: locations.length, locations },
        executions: [],
        gaps: [gap('TEST_CASE_UNDEFINED', acId, undefinedCase.testCase.id,
          `Coverage entry ${undefinedCase.coverageId} of ${undefinedCase.testCase.strategyTaskUid} names test case ${undefinedCase.testCase.id}, which does not resolve: ${undefinedCase.finding}`,
          `Define ${undefinedCase.testCase.id} in result.testCases of a test-strategy task of ${workItemId}, or correct the testCaseRefs of coverage entry ${undefinedCase.coverageId}.`)],
      };
    }
    const definition = defined.get(key)!;
    const testCase = definition.testCase;
    const tcId = testCase.id;
    const rowEntries = entries.get(key) ?? [];
    const locations = markers.get(tcId) ?? [];
    const rowExecutions = executions.get(key) ?? [];
    const gaps: TraceGap[] = [];
    if (criterion === null) {
      gaps.push(gap('TEST_CASE_UNTRACED', null, tcId,
        `Test case ${tcId} covers no acceptance criterion of ${workItemId}.`,
        `List ${tcId} in a coverage entry of ${testCase.strategyTaskUid} whose requirementRefs name a strategy requirement mapped from an acceptanceCriterion input of ${workItemId}.`));
    }
    if (testCase.executionMode === 'executable') {
      if (rowEntries.length === 0) {
        gaps.push(gap('TEST_IMPLEMENTATION_MISSING', acId, tcId,
          `Executable test case ${tcId} has no testImplementations entry.`,
          `Record one testImplementations entry with testCaseRef ${testCase.strategyTaskUid}#test-case/${tcId}, path, selector, and traceMarker in the result of an implementation task of ${workItemId}.`));
      } else if (rowEntries.length > 1) {
        gaps.push(gap('TEST_IMPLEMENTATION_DUPLICATE', acId, tcId,
          `Executable test case ${tcId} has ${rowEntries.length} testImplementations entries (${rowEntries.map((entry) => `${entry.taskUid} ${entry.testCaseRef}`).join(', ')}).`,
          `Keep exactly one testImplementations entry for ${tcId} and remove the others.`));
      }
      if (locations.length === 0) {
        gaps.push(gap('MARKER_MISSING', acId, tcId,
          `Executable test case ${tcId} has no ${MARKER_TOKEN} marker in the committed tree (HEAD).`,
          `Add the line "// ${MARKER_TOKEN} ${tcId}" directly above its test and commit it.`));
      } else if (locations.length > 1) {
        gaps.push(gap('MARKER_DUPLICATE', acId, tcId,
          `Executable test case ${tcId} has ${locations.length} ${MARKER_TOKEN} markers in the committed tree (HEAD): ${locations.map((location) => `${location.path}:${location.line}`).join(', ')}.`,
          `Keep exactly one marker for ${tcId}, directly above its test, and remove the others.`));
      }
      for (const entry of rowEntries) gaps.push(...entryGaps(entry, acId, tcId, locations));
    }
    if (rowExecutions.length === 0) {
      gaps.push(gap('EXECUTION_MISSING', acId, tcId,
        `Test case ${tcId} has no recorded execution in verification.tests.`,
        `Run ${tcId} and record a verification.tests entry whose testCaseRefs name it in the result of an implementation task of ${workItemId}.`));
    } else {
      const failed = rowExecutions.filter((execution) => execution.status !== 'passed');
      if (failed.length > 0) {
        gaps.push(gap('EXECUTION_NOT_PASSED', acId, tcId,
          `Test case ${tcId} has a recorded execution that did not pass: ${failed.map((execution) => `${execution.taskUid} ${execution.id ?? '-'} ${execution.status ?? 'no status'}`).join(', ')}.`,
          `Fix the cause, rerun ${tcId}, and record its passing execution in place of each non-passed entry.`));
      }
    }
    return { acceptanceCriterion: criterion, testCase, testImplementations: rowEntries, markers: { count: locations.length, locations }, executions: rowExecutions, gaps };
  };

  const rows: TraceRow[] = [];
  for (const criterion of criteria) {
    const keys = ordered(pairs.get(criterion.id) ?? []);
    if (keys.length === 0) rows.push(rowFor(criterion, null));
    else for (const key of keys) rows.push(rowFor(criterion, key));
  }
  for (const key of ordered([...defined.keys(), ...undefinedCases.keys()])) {
    if (!paired.has(key)) rows.push(rowFor(null, key));
  }

  const gapCount = rows.reduce((total, row) => total + row.gaps.length, 0);
  return {
    schema: WORK_ITEM_TRACE_SCHEMA,
    workItemId,
    valid: gapCount === 0 && unresolved.length === 0,
    rowCount: rows.length,
    gapCount,
    unresolvedReferenceCount: unresolved.length,
    rows,
    unresolvedReferences: unresolved,
  };
}

function rowLine(row: TraceRow): string {
  const ac = row.acceptanceCriterion ? `${row.acceptanceCriterion.id} (${row.acceptanceCriterion.requirementId})` : '-';
  if (!row.testCase) return `row ${ac} -`;
  const testCase = row.testCase;
  const parts = [
    `row ${ac} ${testCase.id}`,
    testCase.defined ? `strategy=${testCase.strategyTaskUid} mode=${testCase.executionMode ?? '-'} level=${testCase.requirementLevel ?? '-'}` : `strategy=${testCase.strategyTaskUid} undefined`,
    `implementations=${row.testImplementations.length}${row.testImplementations.length > 0 ? `(${row.testImplementations.map((entry) => `${entry.taskUid} ${entry.path ?? '-'} "${entry.selector ?? '-'}"`).join(', ')})` : ''}`,
    `markers=${row.markers.count}${row.markers.count > 0 ? `(${row.markers.locations.map((location) => `${location.path}:${location.line}`).join(', ')})` : ''}`,
    `executions=${row.executions.length}${row.executions.length > 0 ? `(${row.executions.map((execution) => `${execution.id ?? '-'} ${execution.status ?? '-'}`).join(', ')})` : ''}`,
  ];
  return parts.join(' ');
}

/** Text form of the report: a summary line, one line per row followed by its gap lines, then the unresolved references. */
export function formatWorkItemTrace(report: WorkItemTraceReport): string[] {
  const lines = [`Trace for ${report.workItemId}: ${report.rowCount} rows, ${report.gapCount} gaps, ${report.unresolvedReferenceCount} unresolved references`];
  for (const row of report.rows) {
    lines.push(`  ${rowLine(row)}`);
    for (const entry of row.gaps) {
      lines.push(`    gap ${entry.code} ${entry.acceptanceCriterionId ?? '-'} ${entry.testCaseId ?? '-'} ${entry.message} Remediation: ${entry.remediation}`);
    }
  }
  for (const entry of report.unresolvedReferences) {
    lines.push(`  unresolved ${entry.taskUid} ${entry.location} ${entry.ref}: ${entry.findings.join('; ')} Remediation: Correct the reference so that it resolves to its definition, or remove it.`);
  }
  return lines;
}
