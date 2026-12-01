/**
 * WI-0065 `sdlc work-item trace` tests.
 *
 * Every test builds its own temporary Git repository under os.tmpdir() with generated work-item, test-strategy, and
 * implementation records and committed test files; no test reads this repository's `.docs/work-items`. HOME points
 * at an empty temporary directory, SDLC_CONFIG and XDG_CONFIG_HOME are unset, and every Git process (fixture
 * commands and the command under test) runs without global or system configuration. Fixture marker lines are
 * assembled from parts at run time, so this file holds only its own markers.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const TRACE_RESPONSE_SCHEMA = 'sdlc-cli-work-item-trace/v2/sdlc-cli-work-item-trace.schema.json';
const TRACE_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-trace/v2';
const TIMEOUT = 60_000;

const WI = 'WI-0001';
const STRATEGY = `${WI}-10000000`;
const IMPLEMENTATION = `${WI}-20000000`;
const SECOND_IMPLEMENTATION = `${WI}-21000000`;
const PREFIX = ['/', '/', ' SDLC', '-TEST-CASE:'].join('');
const markerLine = (id: string): string => `${PREFIX} ${id}`;
const tc = (name: string): string => `${STRATEGY}_TC-${name}`;
const ac = (requirement: number, criterion: number, workItemId = WI): string => `${workItemId}_REQ_${String(requirement).padStart(3, '0')}_AC_${String(criterion).padStart(3, '0')}`;
const acRef = (id: string, workItemId = WI): string => `${workItemId}#work-item.json#acceptance-criterion/${id}`;
const qualified = (id: string): string => `${STRATEGY}#test-case/${id}`;
const local = (id: string): string => `#test-case/${id}`;

const temporaryDirectories: string[] = [];
const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-trace-home-'));
  temporaryDirectories.push(home);
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  return stdout;
}

// ---------------------------------------------------------------------------------------------------------------
// Record builders (FIX-TRACE-REPO)

type Requirements = Readonly<Record<number, readonly number[]>>;

function workItemRecord(workItemId: string, requirements: Requirements): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId,
    status: 'planned',
    title: `Trace fixture ${workItemId}`,
    objective: `Fixture objective of ${workItemId}.`,
    stepsPath: `.docs/work-items/${workItemId}/steps/`,
    requirements: {
      items: Object.entries(requirements).map(([requirement, criteria]) => ({
        id: `${workItemId}_REQ_${String(requirement).padStart(3, '0')}`,
        name: `requirement-${requirement}`,
        description: `Requirement ${requirement}.`,
        reason: 'Fixture.',
        acceptanceCriteria: criteria.map((criterion) => ({ id: ac(Number(requirement), criterion, workItemId), description: `Criterion ${criterion}.` })),
      })),
    },
  };
}

interface InputSpec { readonly id: string; readonly kind: string; readonly ref: string }
interface RequirementSpec { readonly id: string; readonly kind: string; readonly inputRefs: readonly string[] }
interface TestCaseSpec { readonly id: string; readonly mode?: string; readonly level?: string }
interface CoverageSpec { readonly id: string; readonly requirementRefs: readonly string[]; readonly testCaseRefs: readonly string[] }
interface StrategySpec {
  readonly inputs: readonly InputSpec[];
  readonly requirements: readonly RequirementSpec[];
  readonly testCases: readonly TestCaseSpec[];
  readonly coverage: readonly CoverageSpec[];
}

function envelope(taskUid: string, taskType: string, status: string, intent: Record<string, unknown>, result: unknown): Record<string, unknown> {
  const schema = `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: taskUid.slice(0, taskUid.lastIndexOf('-')),
    taskUid,
    orderKey: taskUid.slice(taskUid.lastIndexOf('-') + 1),
    parentTaskUid: null,
    taskType,
    processingStatus: 'unprocessed',
    title: `Fixture ${taskType} task`,
    objective: `Fixture ${taskType} objective.`,
    references: { required: [], informational: [] },
    dependsOn: [],
    governance: { ownedPaths: ['tests/'] },
    task: {
      status,
      taskSchema: schema,
      intentSchema: `${schema}#/properties/intent`,
      resultSchema: `${schema}#/properties/result`,
      intent,
      result,
    },
  };
}

function strategyTask(spec: StrategySpec, taskUid = STRATEGY): Record<string, unknown> {
  return envelope(taskUid, 'test-strategy', 'defined', {
    summary: 'Fixture strategy.',
    inputs: spec.inputs.map((input) => ({ ...input, purpose: 'Fixture input.', required: true })),
    requirements: spec.requirements.map((requirement) => ({ ...requirement, statement: 'Fixture requirement.', required: true })),
    invariants: [{ id: `${taskUid}_INV-001`, statement: 'Fixture invariant.', inputRefs: [spec.inputs[0]?.id ?? 'INPUT-NONE'], required: true }],
    objectives: [],
    nonGoals: [],
  }, {
    status: 'defined',
    testCases: spec.testCases.map((testCase) => ({
      id: testCase.id,
      title: `Fixture ${testCase.id}`,
      type: 'integration',
      requirementLevel: testCase.level ?? 'required',
      purpose: 'Positive case: fixture.',
      procedure: { executionMode: testCase.mode ?? 'executable', target: 'fixture', steps: ['Run the fixture.'] },
      expectedOutcome: 'Passes.',
      passCriteria: 'Passes.',
      evidenceTier: 'integration',
      fixtureRefs: [],
      limitations: [],
    })),
    fixtures: [],
    coverage: spec.coverage.map((coverage) => ({ ...coverage, invariantRefs: [`${taskUid}_INV-001`], objectiveRefs: [`${taskUid}_OBJ-001`], rationale: 'Fixture.' })),
    minimumRequiredTestCaseRefs: spec.testCases.map((testCase) => testCase.id),
    recommendedTestCaseRefs: [],
    evidenceLimitations: [],
  });
}

/** One acceptanceCriterion input, one strategy requirement, and coverage per entry of `coverage`. */
function simpleStrategy(criteria: readonly string[], testCases: readonly TestCaseSpec[], coverage: readonly { readonly criteria: readonly string[]; readonly testCases: readonly string[] }[]): StrategySpec {
  return {
    inputs: criteria.map((criterion, index) => ({ id: `INPUT-AC-${index + 1}`, kind: 'acceptanceCriterion', ref: acRef(criterion) })),
    requirements: criteria.map((_criterion, index) => ({ id: `REQ-AC-${index + 1}`, kind: 'acceptanceCriterion', inputRefs: [`INPUT-AC-${index + 1}`] })),
    testCases,
    coverage: coverage.map((entry, index) => ({
      id: `COV-${String(index + 1).padStart(3, '0')}`,
      requirementRefs: entry.criteria.map((criterion) => `REQ-AC-${criteria.indexOf(criterion) + 1}`),
      testCaseRefs: entry.testCases,
    })),
  };
}

interface EntrySpec { readonly ref: string; readonly path?: string; readonly selector?: string; readonly traceMarker?: string }
interface ExecutionSpec { readonly id: string; readonly refs: readonly string[]; readonly status: string; readonly type?: string }

function implementationTask(taskUid: string, entries: readonly EntrySpec[], executions: readonly ExecutionSpec[]): Record<string, unknown> {
  return envelope(taskUid, 'implementation', 'implemented', { summary: 'Fixture implementation.' }, {
    status: 'implemented',
    implementation: {
      summary: 'Fixture implementation.',
      changes: [{ id: `${taskUid}_CHANGE-001`, type: 'test-code', summary: 'Fixture.', objectiveRefs: [`${taskUid}_OBJ-001`], paths: ['tests/'] }],
      testImplementations: entries.map((entry) => ({
        testCaseRef: entry.ref,
        path: entry.path ?? 'tests/fixture.test.ts',
        ...(entry.selector === undefined ? {} : { selector: entry.selector }),
        ...(entry.traceMarker === undefined ? {} : { traceMarker: entry.traceMarker }),
      })),
    },
    verification: {
      status: 'passed',
      objectiveRefs: [],
      tests: executions.map((execution) => ({
        id: `${taskUid}_EXEC-${execution.id}`,
        type: execution.type ?? 'integration',
        testCaseRefs: execution.refs,
        command: 'npx vitest run',
        status: execution.status,
        result: 'Fixture result.',
      })),
    },
    limitations: [],
  });
}

const entryFor = (id: string, ref = qualified(id)): EntrySpec => ({ ref, path: 'tests/fixture.test.ts', selector: `${id} works`, traceMarker: `SDLC-TEST-CASE: ${id}` });

/** A test file holding one marked test per id. */
function testFile(ids: readonly string[]): string {
  return ids.map((id) => `${markerLine(id)}\nit('${id} works', () => {});\n`).join('\n');
}

const workItemPath = (workItemId = WI): string => `.docs/work-items/${workItemId}/work-item.json`;
const strategyPath = (taskUid = STRATEGY): string => `.docs/work-items/${taskUid.slice(0, taskUid.lastIndexOf('-'))}/steps/${taskUid}-test-strategy.yaml`;
const implementationPath = (taskUid = IMPLEMENTATION): string => `.docs/work-items/${taskUid.slice(0, taskUid.lastIndexOf('-'))}/steps/${taskUid}-implementation.yaml`;
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** A temporary repository with `files` written and staged; committed unless `commit` is false. */
async function repository(files: Readonly<Record<string, string>>, options: { readonly commit?: boolean } = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-trace-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'trace-fixture@example.invalid']);
  await git(root, ['config', 'user.name', 'trace fixture']);
  await writeFiles(root, files);
  await git(root, ['add', '--', '.']);
  if (options.commit !== false) await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// Scenario builders shared by the tests that name them

const CLEAN_CRITERIA = [ac(1, 1), ac(1, 2), ac(2, 1)];

function cleanMatrixFiles(extraEntries: readonly EntrySpec[] = []): Record<string, string> {
  return {
    [workItemPath()]: json(workItemRecord(WI, { 1: [1, 2], 2: [1] })),
    [strategyPath()]: YAML.stringify(strategyTask(simpleStrategy(CLEAN_CRITERIA,
      [{ id: tc('A') }, { id: tc('B'), level: 'recommended' }, { id: tc('C') }],
      [{ criteria: [ac(1, 1), ac(1, 2)], testCases: [tc('A'), tc('B')] }, { criteria: [ac(2, 1)], testCases: [tc('C')] }]))),
    [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION,
      [entryFor(tc('A')), entryFor(tc('B')), entryFor(tc('C'), local(tc('C'))), ...extraEntries],
      [{ id: '001', refs: [qualified(tc('A')), qualified(tc('B'))], status: 'passed' }, { id: '002', refs: [local(tc('C'))], status: 'passed' }])),
    'tests/fixture.test.ts': testFile([tc('A'), tc('B'), tc('C')]),
  };
}

function buildCleanMatrix(extraEntries: readonly EntrySpec[] = []): Promise<string> {
  return repository(cleanMatrixFiles(extraEntries));
}

function buildUnpairedRows(): Promise<string> {
  const criteria = [ac(1, 1), ac(1, 2), ac(1, 3)];
  const base = simpleStrategy(criteria, [{ id: tc('A') }, { id: tc('SHARED') }, { id: tc('B') }], []);
  const spec: StrategySpec = {
    inputs: [...base.inputs, { id: 'INPUT-REQ-1', kind: 'requirement', ref: `${WI}#work-item.json#requirement/${WI}_REQ_001` }],
    requirements: [...base.requirements, { id: 'REQ-PLAIN', kind: 'requirement', inputRefs: ['INPUT-REQ-1'] }],
    testCases: base.testCases,
    coverage: [
      { id: 'COV-001', requirementRefs: ['REQ-AC-1'], testCaseRefs: [tc('A'), tc('GHOST')] },
      { id: 'COV-002', requirementRefs: ['REQ-AC-1', 'REQ-AC-3'], testCaseRefs: [tc('SHARED')] },
      { id: 'COV-003', requirementRefs: ['REQ-PLAIN'], testCaseRefs: [tc('B')] },
    ],
  };
  return repository({
    [workItemPath()]: json(workItemRecord(WI, { 1: [1, 2, 3] })),
    [strategyPath()]: YAML.stringify(strategyTask(spec)),
    [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION,
      [entryFor(tc('A')), entryFor(tc('B')), entryFor(tc('SHARED'))],
      [{ id: '001', refs: [qualified(tc('A')), qualified(tc('B')), qualified(tc('SHARED'))], status: 'passed' }])),
    'tests/fixture.test.ts': testFile([tc('A'), tc('B')]),
  });
}

const EXECUTION_CASES = ['NONE', 'FAILED', 'BLOCKED', 'INCONCLUSIVE', 'MIXED', 'TWO-PASSED', 'GROUP-1', 'GROUP-2'];

function buildExecutionResults(): Promise<string> {
  const ids = EXECUTION_CASES.map(tc);
  return repository({
    [workItemPath()]: json(workItemRecord(WI, { 1: [1] })),
    [strategyPath()]: YAML.stringify(strategyTask(simpleStrategy([ac(1, 1)], ids.map((id) => ({ id })), [{ criteria: [ac(1, 1)], testCases: ids }]))),
    [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION, ids.map((id) => entryFor(id)), [
      { id: 'FAILED', refs: [qualified(tc('FAILED'))], status: 'failed' },
      { id: 'BLOCKED', refs: [qualified(tc('BLOCKED'))], status: 'blocked' },
      { id: 'INCONCLUSIVE', refs: [qualified(tc('INCONCLUSIVE'))], status: 'inconclusive' },
      { id: 'MIXED-PASS', refs: [qualified(tc('MIXED'))], status: 'passed' },
      { id: 'TWO-1', refs: [qualified(tc('TWO-PASSED'))], status: 'passed' },
      { id: 'TWO-2', refs: [local(tc('TWO-PASSED'))], status: 'passed' },
      { id: 'GROUP', refs: [qualified(tc('GROUP-1')), qualified(tc('GROUP-2'))], status: 'passed' },
      { id: 'GHOST', refs: [qualified(tc('MISSING'))], status: 'passed' },
    ])),
    [implementationPath(SECOND_IMPLEMENTATION)]: YAML.stringify(implementationTask(SECOND_IMPLEMENTATION, [], [
      { id: 'MIXED-FAIL', refs: [qualified(tc('MIXED'))], status: 'failed' },
    ])),
    'tests/fixture.test.ts': testFile(ids),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Running the command and reading its report

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(args: readonly string[]): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

function trace(root: string, ...extra: string[]): Promise<CliRun> {
  return run(['work-item', 'trace', '--work-item', WI, '--repository-root', root, ...extra]);
}

interface Gap { readonly code: string; readonly acceptanceCriterionId: string | null; readonly testCaseId: string | null; readonly message: string; readonly remediation: string }
interface Row {
  readonly acceptanceCriterion: { readonly id: string; readonly requirementId: string } | null;
  readonly testCase: { readonly id: string; readonly strategyTaskUid: string; readonly defined: boolean; readonly executionMode: string | null; readonly requirementLevel: string | null } | null;
  readonly testImplementations: readonly { readonly taskUid: string; readonly testCaseRef: string; readonly path: string | null; readonly selector: string | null; readonly traceMarker: string | null }[];
  readonly markers: { readonly count: number; readonly locations: readonly { readonly path: string; readonly line: number }[] };
  readonly executions: readonly { readonly taskUid: string; readonly id: string | null; readonly type: string | null; readonly status: string | null }[];
  readonly gaps: readonly Gap[];
}
interface Report {
  readonly schema: string;
  readonly workItemId: string;
  readonly valid: boolean;
  readonly rowCount: number;
  readonly gapCount: number;
  readonly unresolvedReferenceCount: number;
  readonly rows: readonly Row[];
  readonly unresolvedReferences: readonly { readonly taskUid: string; readonly location: string; readonly ref: string; readonly findings: readonly string[] }[];
}

async function traceJson(root: string): Promise<{ readonly run: CliRun; readonly report: Report }> {
  const result = await trace(root, '--json');
  expect(result.stderr).toBe('');
  return { run: result, report: JSON.parse(result.stdout) as Report };
}

const pairs = (report: Report): [string | null, string | null][] => report.rows.map((row) => [row.acceptanceCriterion?.id ?? null, row.testCase?.id ?? null]);
const codes = (row: Row): string[] => row.gaps.map((entry) => entry.code);

function rowOf(report: Report, criterion: string | null, testCase: string | null): Row {
  const rows = report.rows.filter((row) => (row.acceptanceCriterion?.id ?? null) === criterion && (row.testCase?.id ?? null) === testCase);
  expect(rows, `rows for (${criterion}, ${testCase})`).toHaveLength(1);
  return rows[0]!;
}

/** The only row of a test case (for scenarios with one criterion). */
function caseRow(report: Report, testCase: string): Row {
  const rows = report.rows.filter((row) => row.testCase?.id === testCase);
  expect(rows, `rows for ${testCase}`).toHaveLength(1);
  return rows[0]!;
}

/** Gap lines of the text output as [code, criterion, test case] triples, checking each carries a remediation. */
function textGaps(stdout: string): [string, string, string][] {
  return stdout.split('\n').filter((line) => /^\s*gap /u.test(line)).map((line) => {
    const [, code, criterion, testCase] = /^\s*gap (\S+) (\S+) (\S+) /u.exec(line)!;
    expect(line).toMatch(/ Remediation: \S/u);
    return [code!, criterion!, testCase!];
  });
}

function jsonGaps(report: Report): [string, string, string][] {
  return report.rows.flatMap((row) => row.gaps.map((entry): [string, string, string] => [entry.code, entry.acceptanceCriterionId ?? '-', entry.testCaseId ?? '-']));
}

// ---------------------------------------------------------------------------------------------------------------
// FIX-REPO-SNAPSHOT

async function filesUnder(directory: string, root = directory): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === '.git' && directory === root) continue;
    const path = join(directory, entry.name);
    const metadata = await lstat(path);
    if (metadata.isDirectory()) Object.assign(files, await filesUnder(path, root));
    else files[path.slice(root.length + 1)] = metadata.isSymbolicLink() ? `link:${path}` : (await readFile(path)).toString('base64');
  }
  return files;
}

async function snapshot(root: string): Promise<Record<string, unknown>> {
  return {
    files: await filesUnder(root),
    index: await git(root, ['ls-files', '--stage']),
    status: await git(root, ['status', '--porcelain=v1', '--untracked-files=all']),
    head: await git(root, ['rev-parse', 'HEAD']),
    refs: await git(root, ['for-each-ref']),
  };
}

// ---------------------------------------------------------------------------------------------------------------

describe('WI-0065 sdlc work-item trace', () => {
  // SDLC-TEST-CASE: WI-0065-10000000_TC-CLEAN-MATRIX
  it('WI-0065-10000000_TC-CLEAN-MATRIX traces a fully covered work item with many-to-many coverage', async () => {
    const root = await buildCleanMatrix();
    const { run: jsonRun, report } = await traceJson(root);
    expect(jsonRun.code).toBe(0);
    expect(pairs(report)).toEqual([
      [ac(1, 1), tc('A')],
      [ac(1, 1), tc('B')],
      [ac(1, 2), tc('A')],
      [ac(1, 2), tc('B')],
      [ac(2, 1), tc('C')],
    ]);
    const markerLines = testFile([tc('A'), tc('B'), tc('C')]).split('\n');
    for (const row of report.rows) {
      const id = row.testCase!.id;
      expect(row.acceptanceCriterion!.requirementId).toBe(row.acceptanceCriterion!.id.slice(0, row.acceptanceCriterion!.id.indexOf('_AC_')));
      expect(row.testCase).toEqual({ id, strategyTaskUid: STRATEGY, defined: true, executionMode: 'executable', requirementLevel: id === tc('B') ? 'recommended' : 'required' });
      expect(row.testImplementations).toEqual([{
        taskUid: IMPLEMENTATION,
        testCaseRef: id === tc('C') ? local(id) : qualified(id),
        path: 'tests/fixture.test.ts',
        selector: `${id} works`,
        traceMarker: `SDLC-TEST-CASE: ${id}`,
      }]);
      expect(row.markers).toEqual({ count: 1, locations: [{ path: 'tests/fixture.test.ts', line: markerLines.indexOf(markerLine(id)) + 1 }] });
      expect(row.executions).toEqual([{ taskUid: IMPLEMENTATION, id: `${IMPLEMENTATION}_EXEC-${id === tc('C') ? '002' : '001'}`, type: 'integration', status: 'passed' }]);
      expect(row.gaps).toEqual([]);
    }
    expect(report).toMatchObject({ schema: TRACE_SCHEMA_ID, workItemId: WI, valid: true, rowCount: 5, gapCount: 0, unresolvedReferenceCount: 0, unresolvedReferences: [] });

    const text = await trace(root);
    expect(text.code).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout.split('\n')[0]).toBe(`Trace for ${WI}: 5 rows, 0 gaps, 0 unresolved references`);
    expect(textGaps(text.stdout)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-STRICT-AC-RESOLUTION
  it('WI-0065-10000000_TC-STRICT-AC-RESOLUTION covers an acceptance criterion only through a resolving input', async () => {
    const cases = ['CASE-A', 'CASE-B', 'CASE-C', 'CASE-D', 'CASE-E'].map(tc);
    const inputs: InputSpec[] = [
      { id: 'INPUT-A', kind: 'acceptanceCriterion', ref: acRef(ac(1, 1)) },
      { id: 'INPUT-B', kind: 'acceptanceCriterion', ref: acRef(ac(1, 1, 'WI-0002'), 'WI-0002') },
      { id: 'INPUT-C', kind: 'acceptanceCriterion', ref: acRef(ac(1, 9)) },
      { id: 'INPUT-D', kind: 'acceptanceCriterion', ref: acRef(`${WI}_REQ_001_AC_00`) },
      { id: 'INPUT-E', kind: 'requirement', ref: `${WI}#work-item.json#requirement/${WI}_REQ_001` },
    ];
    const letters = ['A', 'B', 'C', 'D', 'E'];
    const root = await repository({
      [workItemPath()]: json(workItemRecord(WI, { 1: [1, 2, 3, 4, 5] })),
      [workItemPath('WI-0002')]: json(workItemRecord('WI-0002', { 1: [1] })),
      [strategyPath()]: YAML.stringify(strategyTask({
        inputs,
        requirements: letters.map((letter) => ({ id: `REQ-${letter}`, kind: letter === 'E' ? 'requirement' : 'acceptanceCriterion', inputRefs: [`INPUT-${letter}`] })),
        testCases: cases.map((id) => ({ id })),
        coverage: letters.map((letter, index) => ({ id: `COV-${letter}`, requirementRefs: [`REQ-${letter}`], testCaseRefs: [cases[index]!] })),
      })),
      [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION, cases.map((id) => entryFor(id)), [{ id: '001', refs: cases.map(qualified), status: 'passed' }])),
      'tests/fixture.test.ts': testFile(cases),
    });
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(pairs(report)).toEqual([
      [ac(1, 1), tc('CASE-A')],
      [ac(1, 2), null],
      [ac(1, 3), null],
      [ac(1, 4), null],
      [ac(1, 5), null],
      [null, tc('CASE-B')],
      [null, tc('CASE-C')],
      [null, tc('CASE-D')],
      [null, tc('CASE-E')],
    ]);
    expect(codes(rowOf(report, ac(1, 1), tc('CASE-A')))).toEqual([]);
    for (const criterion of [2, 3, 4, 5]) expect(codes(rowOf(report, ac(1, criterion), null))).toEqual(['ACCEPTANCE_CRITERION_UNCOVERED']);
    for (const letter of ['B', 'C', 'D', 'E']) expect(codes(rowOf(report, null, tc(`CASE-${letter}`)))).toEqual(['TEST_CASE_UNTRACED']);
    expect(report.unresolvedReferences.map((entry) => [entry.taskUid, entry.location, entry.ref])).toEqual([
      [STRATEGY, '$.task.intent.inputs[2].ref', inputs[2]!.ref],
      [STRATEGY, '$.task.intent.inputs[3].ref', inputs[3]!.ref],
    ]);
    for (const entry of report.unresolvedReferences) expect(entry.findings.length).toBeGreaterThan(0);
    expect(report.valid).toBe(false);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-UNPAIRED-ROWS
  it('WI-0065-10000000_TC-UNPAIRED-ROWS reports uncovered criteria, untraced test cases, and undefined coverage test cases', async () => {
    const root = await buildUnpairedRows();
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(pairs(report)).toEqual([
      [ac(1, 1), tc('A')],
      [ac(1, 1), tc('SHARED')],
      [ac(1, 1), tc('GHOST')],
      [ac(1, 2), null],
      [ac(1, 3), tc('SHARED')],
      [null, tc('B')],
    ]);
    expect(codes(rowOf(report, ac(1, 1), tc('A')))).toEqual([]);
    expect(codes(rowOf(report, ac(1, 1), tc('SHARED')))).toEqual(['MARKER_MISSING', 'TEST_SELECTOR_UNMATCHED']);
    expect(codes(rowOf(report, ac(1, 3), tc('SHARED')))).toEqual(['MARKER_MISSING', 'TEST_SELECTOR_UNMATCHED']);
    expect(codes(rowOf(report, ac(1, 1), tc('GHOST')))).toEqual(['TEST_CASE_UNDEFINED']);
    expect(rowOf(report, ac(1, 1), tc('GHOST')).testCase).toMatchObject({ id: tc('GHOST'), defined: false });
    expect(codes(rowOf(report, ac(1, 2), null))).toEqual(['ACCEPTANCE_CRITERION_UNCOVERED']);
    expect(codes(rowOf(report, null, tc('B')))).toEqual(['TEST_CASE_UNTRACED']);
    expect(report.gapCount).toBe(7);
    expect(report.rowCount).toBe(6);
    for (const row of report.rows) {
      for (const entry of row.gaps) {
        expect(entry.message.length).toBeGreaterThan(0);
        expect(entry.remediation.length).toBeGreaterThan(0);
      }
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-NO-STRATEGY
  it('WI-0065-10000000_TC-NO-STRATEGY traces a work item without a test-strategy task', async () => {
    const withEmptySteps = await repository({ [workItemPath()]: json(workItemRecord(WI, { 1: [1, 2] })) });
    await mkdir(join(withEmptySteps, `.docs/work-items/${WI}/steps`), { recursive: true });
    const withoutSteps = await repository({ [workItemPath()]: json(workItemRecord(WI, { 1: [1, 2] })) });
    for (const root of [withEmptySteps, withoutSteps]) {
      const { run: result, report } = await traceJson(root);
      expect(result.code).toBe(1);
      expect(pairs(report)).toEqual([[ac(1, 1), null], [ac(1, 2), null]]);
      for (const row of report.rows) expect(codes(row)).toEqual(['ACCEPTANCE_CRITERION_UNCOVERED']);
      expect(await validateAgainstSchema(TRACE_RESPONSE_SCHEMA, report)).toEqual([]);
      const text = await trace(root);
      expect(text.code).toBe(1);
      expect(text.stderr).toBe('');
      expect(textGaps(text.stdout)).toEqual([['ACCEPTANCE_CRITERION_UNCOVERED', ac(1, 1), '-'], ['ACCEPTANCE_CRITERION_UNCOVERED', ac(1, 2), '-']]);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-TEST-IMPLEMENTATION-MATCHING
  it('WI-0065-10000000_TC-TEST-IMPLEMENTATION-MATCHING matches testImplementations entries by resolved reference', async () => {
    const ids = [tc('ONE'), tc('NONE'), tc('TWO')];
    const workItem = json(workItemRecord(WI, { 1: [1] }));
    const strategy = YAML.stringify(strategyTask(simpleStrategy([ac(1, 1)], ids.map((id) => ({ id })), [{ criteria: [ac(1, 1)], testCases: ids }])));
    const oneEntry: EntrySpec = { ref: local(tc('ONE')), path: 'tests/one.test.ts', selector: 'ONE selector', traceMarker: `SDLC-TEST-CASE: ${tc('ONE')}` };
    const missingRef = qualified(tc('MISSING'));
    const root = await repository({
      [workItemPath()]: workItem,
      [strategyPath()]: strategy,
      [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION, [oneEntry, entryFor(tc('TWO')), entryFor(tc('MISSING'), missingRef)],
        [{ id: '001', refs: ids.map(qualified), status: 'passed' }])),
      [implementationPath(SECOND_IMPLEMENTATION)]: YAML.stringify(implementationTask(SECOND_IMPLEMENTATION, [entryFor(tc('TWO'))], [])),
      'tests/fixture.test.ts': testFile(ids),
    });
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    const one = caseRow(report, tc('ONE'));
    expect(one.testImplementations).toEqual([{ taskUid: IMPLEMENTATION, testCaseRef: oneEntry.ref, path: oneEntry.path, selector: oneEntry.selector, traceMarker: oneEntry.traceMarker }]);
    expect(codes(one)).toEqual(['TEST_PATH_MISSING']);
    const two = caseRow(report, tc('TWO'));
    expect(two.testImplementations.map((entry) => entry.taskUid)).toEqual([IMPLEMENTATION, SECOND_IMPLEMENTATION]);
    expect(codes(two)).toEqual(['TEST_IMPLEMENTATION_DUPLICATE']);
    expect(codes(caseRow(report, tc('NONE')))).toEqual(['TEST_IMPLEMENTATION_MISSING']);
    expect(report.unresolvedReferences.map((entry) => [entry.taskUid, entry.ref])).toEqual([[IMPLEMENTATION, missingRef]]);

    const planned = await repository({
      [workItemPath()]: workItem,
      [strategyPath()]: strategy,
      [implementationPath()]: YAML.stringify(envelope(IMPLEMENTATION, 'implementation', 'planned', { summary: 'Planned.' }, null)),
    });
    const { run: plannedRun, report: plannedReport } = await traceJson(planned);
    expect(plannedRun.code).toBe(1);
    expect(plannedReport.rows).toHaveLength(3);
    for (const row of plannedReport.rows) expect(codes(row)).toEqual(['TEST_IMPLEMENTATION_MISSING', 'MARKER_MISSING', 'EXECUTION_MISSING']);
    expect(plannedReport.unresolvedReferences).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-COMMITTED-MARKERS
  it('WI-0065-10000000_TC-COMMITTED-MARKERS counts markers in the committed tree only', async () => {
    const names = ['ONE', 'ONE-MORE', 'ZERO', 'SAME-FILE', 'TWO-FILES', 'WORKTREE', 'STAGED', 'DELETED', 'FENCED', 'MALFORMED'];
    const ids = names.map(tc);
    const entries = ids.map((id) => ({ ...entryFor(id), traceMarker: `SDLC-TEST-CASE: ${id === tc('ZERO') ? tc('ONE') : id}` }));
    const root = await repository({
      [workItemPath()]: json(workItemRecord(WI, { 1: [1] })),
      [strategyPath()]: YAML.stringify(strategyTask(simpleStrategy([ac(1, 1)], ids.map((id) => ({ id })), [{ criteria: [ac(1, 1)], testCases: ids }]))),
      [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION, entries, [{ id: '001', refs: ids.map(qualified), status: 'passed' }])),
      'tests/one.test.ts': testFile([tc('ONE'), tc('ONE-MORE')]),
      'tests/same.test.ts': testFile([tc('SAME-FILE'), tc('SAME-FILE')]),
      'tests/two-a.test.ts': testFile([tc('TWO-FILES')]),
      'tests/two-b.test.ts': `// another file\n${testFile([tc('TWO-FILES')])}`,
      'tests/deleted.test.ts': testFile([tc('DELETED')]),
      'tests/worktree.test.ts': "it('unmarked', () => {});\n",
      'docs/guide.md': ['# Guide', '', '```ts', markerLine(tc('FENCED')), '```', ''].join('\n'),
      'tests/malformed.test.ts': `${markerLine(tc('MALFORMED'))} trailing text\nit('malformed', () => {});\n`,
    });
    await writeFile(join(root, 'tests/worktree.test.ts'), `${markerLine(tc('WORKTREE'))}\nit('unmarked', () => {});\n`);
    await writeFiles(root, { 'tests/staged.test.ts': testFile([tc('STAGED')]) });
    await git(root, ['add', '--', 'tests/staged.test.ts']);
    await writeFile(join(root, 'tests/deleted.test.ts'), "it('deleted marker', () => {});\n");

    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    const markersOf = (name: string) => caseRow(report, tc(name)).markers;
    expect(markersOf('ONE')).toEqual({ count: 1, locations: [{ path: 'tests/one.test.ts', line: 1 }] });
    expect(markersOf('ONE-MORE')).toEqual({ count: 1, locations: [{ path: 'tests/one.test.ts', line: 4 }] });
    expect(markersOf('DELETED')).toEqual({ count: 1, locations: [{ path: 'tests/deleted.test.ts', line: 1 }] });
    expect(markersOf('SAME-FILE')).toEqual({ count: 2, locations: [{ path: 'tests/same.test.ts', line: 1 }, { path: 'tests/same.test.ts', line: 4 }] });
    expect(markersOf('TWO-FILES')).toEqual({ count: 2, locations: [{ path: 'tests/two-a.test.ts', line: 1 }, { path: 'tests/two-b.test.ts', line: 2 }] });
    for (const name of ['ZERO', 'WORKTREE', 'STAGED', 'FENCED', 'MALFORMED']) {
      expect(markersOf(name), name).toEqual({ count: 0, locations: [] });
      expect(codes(caseRow(report, tc(name))), name).toEqual(['MARKER_MISSING', 'TEST_PATH_MISSING']);
    }
    for (const name of ['ONE', 'ONE-MORE', 'DELETED']) expect(codes(caseRow(report, tc(name))), name).toEqual(['TEST_PATH_MISSING']);
    for (const name of ['SAME-FILE', 'TWO-FILES']) expect(codes(caseRow(report, tc(name))), name).toEqual(['MARKER_DUPLICATE', 'TEST_PATH_MISSING']);
    for (const row of report.rows) for (const location of row.markers.locations) expect(location.path.startsWith('.docs/')).toBe(false);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-UNBORN-HEAD
  it('WI-0065-10000000_TC-UNBORN-HEAD traces a repository without commits', async () => {
    const root = await repository(cleanMatrixFiles(), { commit: false });
    await expect(git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).rejects.toBeDefined();
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(report.rows).toHaveLength(5);
    for (const row of report.rows) {
      expect(row.markers).toEqual({ count: 0, locations: [] });
      expect(codes(row)).toEqual(['MARKER_MISSING', 'TEST_PATH_MISSING']);
    }
    expect(await validateAgainstSchema(TRACE_RESPONSE_SCHEMA, report)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-NON-EXECUTABLE-CASES
  it('WI-0065-10000000_TC-NON-EXECUTABLE-CASES exempts non-executable test cases from implementation and marker gaps', async () => {
    const cases: TestCaseSpec[] = [
      { id: tc('OPERATIONAL'), mode: 'operational' },
      { id: tc('INSPECTION'), mode: 'inspection' },
      { id: tc('MANUAL'), mode: 'manual' },
      { id: tc('PROVIDER'), mode: 'provider' },
      { id: tc('OPERATIONAL-MARKED'), mode: 'operational' },
      { id: tc('EXECUTABLE'), mode: 'executable', level: 'required' },
      { id: tc('RECOMMENDED'), mode: 'executable', level: 'recommended' },
    ];
    const ids = cases.map((entry) => entry.id);
    const root = await repository({
      [workItemPath()]: json(workItemRecord(WI, { 1: [1] })),
      [strategyPath()]: YAML.stringify(strategyTask(simpleStrategy([ac(1, 1)], cases, [{ criteria: [ac(1, 1)], testCases: ids }]))),
      [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION, [entryFor(tc('OPERATIONAL-MARKED'))],
        ids.map((id, index) => ({ id: String(index + 1).padStart(3, '0'), refs: [qualified(id)], status: 'passed', type: 'operational' })))),
      'tests/fixture.test.ts': testFile([tc('OPERATIONAL-MARKED'), tc('OPERATIONAL-MARKED')]),
    });
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    for (const name of ['OPERATIONAL', 'INSPECTION', 'MANUAL', 'PROVIDER']) {
      const row = caseRow(report, tc(name));
      expect(codes(row), name).toEqual([]);
      expect(row.testImplementations, name).toEqual([]);
      expect(row.markers, name).toEqual({ count: 0, locations: [] });
    }
    const marked = caseRow(report, tc('OPERATIONAL-MARKED'));
    expect(codes(marked)).toEqual([]);
    expect(marked.testImplementations).toHaveLength(1);
    expect(marked.markers.count).toBe(2);
    expect(codes(caseRow(report, tc('EXECUTABLE')))).toEqual(['TEST_IMPLEMENTATION_MISSING', 'MARKER_MISSING']);
    expect(codes(caseRow(report, tc('RECOMMENDED')))).toEqual(['TEST_IMPLEMENTATION_MISSING', 'MARKER_MISSING']);
    expect(caseRow(report, tc('RECOMMENDED')).testCase?.requirementLevel).toBe('recommended');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-EXECUTION-RESULTS
  it('WI-0065-10000000_TC-EXECUTION-RESULTS reports recorded executions and flags missing or non-passed ones', async () => {
    const root = await buildExecutionResults();
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    const executionsOf = (name: string) => caseRow(report, tc(name)).executions;
    expect(executionsOf('NONE')).toEqual([]);
    expect(codes(caseRow(report, tc('NONE')))).toEqual(['EXECUTION_MISSING']);
    expect(executionsOf('FAILED')).toEqual([{ taskUid: IMPLEMENTATION, id: `${IMPLEMENTATION}_EXEC-FAILED`, type: 'integration', status: 'failed' }]);
    for (const name of ['FAILED', 'BLOCKED', 'INCONCLUSIVE', 'MIXED']) expect(codes(caseRow(report, tc(name))), name).toEqual(['EXECUTION_NOT_PASSED']);
    expect(executionsOf('BLOCKED').map((entry) => entry.status)).toEqual(['blocked']);
    expect(executionsOf('INCONCLUSIVE').map((entry) => entry.status)).toEqual(['inconclusive']);
    expect(executionsOf('MIXED')).toEqual([
      { taskUid: IMPLEMENTATION, id: `${IMPLEMENTATION}_EXEC-MIXED-PASS`, type: 'integration', status: 'passed' },
      { taskUid: SECOND_IMPLEMENTATION, id: `${SECOND_IMPLEMENTATION}_EXEC-MIXED-FAIL`, type: 'integration', status: 'failed' },
    ]);
    expect(executionsOf('TWO-PASSED').map((entry) => entry.id)).toEqual([`${IMPLEMENTATION}_EXEC-TWO-1`, `${IMPLEMENTATION}_EXEC-TWO-2`]);
    expect(executionsOf('GROUP-1').map((entry) => entry.id)).toEqual([`${IMPLEMENTATION}_EXEC-GROUP`]);
    expect(executionsOf('GROUP-2').map((entry) => entry.id)).toEqual([`${IMPLEMENTATION}_EXEC-GROUP`]);
    for (const name of ['TWO-PASSED', 'GROUP-1', 'GROUP-2']) expect(codes(caseRow(report, tc(name))), name).toEqual([]);
    expect(report.unresolvedReferences.map((entry) => [entry.taskUid, entry.ref])).toEqual([[IMPLEMENTATION, qualified(tc('MISSING'))]]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-TEXT-GAP-OUTPUT
  it('WI-0065-10000000_TC-TEXT-GAP-OUTPUT prints every gap with remediation in text mode', async () => {
    const root = await buildUnpairedRows();
    const result = await trace(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('');
    const lines = result.stdout.split('\n');
    expect(lines[0]).toBe(`Trace for ${WI}: 6 rows, 7 gaps, 0 unresolved references`);
    expect(lines.filter((line) => /^\s*row /u.test(line))).toHaveLength(6);
    expect(textGaps(result.stdout)).toEqual([
      ['MARKER_MISSING', ac(1, 1), tc('SHARED')],
      ['TEST_SELECTOR_UNMATCHED', ac(1, 1), tc('SHARED')],
      ['TEST_CASE_UNDEFINED', ac(1, 1), tc('GHOST')],
      ['ACCEPTANCE_CRITERION_UNCOVERED', ac(1, 2), '-'],
      ['MARKER_MISSING', ac(1, 3), tc('SHARED')],
      ['TEST_SELECTOR_UNMATCHED', ac(1, 3), tc('SHARED')],
      ['TEST_CASE_UNTRACED', '-', tc('B')],
    ]);

    const unresolvedRef = qualified(tc('MISSING'));
    const onlyUnresolved = await buildCleanMatrix([entryFor(tc('MISSING'), unresolvedRef)]);
    const second = await trace(onlyUnresolved);
    expect(second.code).toBe(1);
    expect(second.stderr).toBe('');
    expect(second.stdout.split('\n')[0]).toBe(`Trace for ${WI}: 5 rows, 0 gaps, 1 unresolved references`);
    expect(textGaps(second.stdout)).toEqual([]);
    expect(second.stdout).toContain(unresolvedRef);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-JSON-RESPONSE-SCHEMA
  it('WI-0065-10000000_TC-JSON-RESPONSE-SCHEMA emits JSON that conforms to cli-work-item-trace/v1', async () => {
    const reports: Report[] = [];
    for (const build of [() => buildCleanMatrix(), buildUnpairedRows, buildExecutionResults]) {
      const root = await build();
      const jsonRun = await trace(root, '--json');
      const report = JSON.parse(jsonRun.stdout) as Report;
      expect(report.schema).toBe(TRACE_SCHEMA_ID);
      expect(await validateAgainstSchema(TRACE_RESPONSE_SCHEMA, report)).toEqual([]);
      const text = await trace(root);
      expect(text.code).toBe(jsonRun.code);
      expect(jsonRun.code).toBe(report.valid ? 0 : 1);
      expect(textGaps(text.stdout)).toEqual(jsonGaps(report));
      expect(text.stdout.split('\n')[0]).toBe(`Trace for ${WI}: ${report.rows.length} rows, ${report.rows.reduce((total, row) => total + row.gaps.length, 0)} gaps, ${report.unresolvedReferences.length} unresolved references`);
      expect([report.rowCount, report.gapCount, report.unresolvedReferenceCount]).toEqual([report.rows.length, jsonGaps(report).length, report.unresolvedReferences.length]);
      for (const entry of report.unresolvedReferences) expect(text.stdout).toContain(entry.ref);
      reports.push(report);
    }
    const [clean, unpaired] = reports as [Report, Report];
    const gapped = unpaired.rows.findIndex((row) => row.gaps.length > 0);
    const copy = (report: Report): any => structuredClone(report);
    const mutations: [string, any][] = [];
    { const value = copy(clean); value.extra = true; mutations.push(['top-level property', value]); }
    { const value = copy(clean); value.rows[0].extra = true; mutations.push(['row property', value]); }
    { const value = copy(unpaired); value.rows[gapped].gaps[0].extra = true; mutations.push(['gap property', value]); }
    { const value = copy(unpaired); value.rows[gapped].gaps[0].code = 'NOT_A_GAP'; mutations.push(['unknown gap code', value]); }
    { const value = copy(clean); delete value.rows; mutations.push(['rows removed', value]); }
    { const value = copy(clean); delete value.rows[0].gaps; mutations.push(['row gaps removed', value]); }
    { const value = copy(unpaired); delete value.rows[gapped].gaps[0].remediation; mutations.push(['gap remediation removed', value]); }
    for (const [name, value] of mutations) expect((await validateAgainstSchema(TRACE_RESPONSE_SCHEMA, value)).length, name).toBeGreaterThan(0);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-INVOCATION-ERRORS
  it('WI-0065-10000000_TC-INVOCATION-ERRORS rejects unusable invocations without a report', async () => {
    const root = await repository({
      [workItemPath()]: json(workItemRecord(WI, { 1: [1] })),
      '.docs/work-items/WI-0002/work-item-request.md': '# Request-only fixture\n\nNot qualified yet.\n',
      '.docs/work-items/WI-0003/steps/WI-0003-10000000-implementation.yaml': YAML.stringify(envelope('WI-0003-10000000', 'implementation', 'planned', { summary: 'Orphan.' }, null)),
      [workItemPath('WI-0004')]: '{not json\n',
      [workItemPath('WI-0005')]: json(workItemRecord('WI-0005', { 1: [1] })),
      '.docs/work-items/WI-0005/steps/WI-0005-10000000-implementation.yaml': 'task: [unclosed\n',
    });
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-trace-outside-')));
    temporaryDirectories.push(outside);
    const missingRoot = join(outside, 'missing');
    const before = await snapshot(root);
    const base = ['work-item', 'trace'];
    const withRoot = (...args: string[]) => [...base, ...args, '--repository-root', root];
    const exact: [string[], string][] = [
      [withRoot('--work-item', 'wi-1'), 'Invalid work-item ID: wi-1'],
      [withRoot('--work-item', 'WI-0001/../WI-0002'), 'Invalid work-item ID: WI-0001/../WI-0002'],
      [withRoot('--work-item', 'WI-0009'), 'Work item not found: WI-0009'],
      [withRoot('--work-item', 'WI-0002'), 'Work item WI-0002 is request-only: .docs/work-items/WI-0002/work-item-request.md exists but work-item.json does not. Qualify the work item before running work-item trace.'],
      [withRoot('--work-item', 'WI-0003'), 'Work item record not found: .docs/work-items/WI-0003/work-item.json'],
      [[...base, '--work-item', WI, '--repository-root', missingRoot], `Path not found: ${missingRoot}`],
      [[...base, '--work-item', WI, '--repository-root', outside], `No Git repository found from path: ${outside}`],
    ];
    const containing: [string[], string][] = [
      [withRoot('--work-item', 'WI-0004'), '.docs/work-items/WI-0004/work-item.json'],
      [withRoot('--work-item', 'WI-0005'), '.docs/work-items/WI-0005/steps/WI-0005-10000000-implementation.yaml'],
    ];
    const usage: string[][] = [withRoot(), withRoot('--work-item', ''), withRoot('--work-item', WI, '--work-item', WI)];
    for (const mode of [[], ['--json']]) {
      for (const [args, line] of exact) {
        const result = await run([...args, ...mode]);
        expect([result.code, result.stdout, result.stderr], args.join(' ')).toEqual([1, '', line]);
      }
      for (const [args, path] of containing) {
        const result = await run([...args, ...mode]);
        expect([result.code, result.stdout], args.join(' ')).toEqual([1, '']);
        expect(result.stderr.split('\n'), args.join(' ')).toHaveLength(1);
        expect(result.stderr, args.join(' ')).toContain(`${path}: `);
      }
      for (const args of usage) {
        const result = await run([...args, ...mode]);
        expect([result.code, result.stdout], args.join(' ')).toEqual([1, '']);
        expect(result.stderr, args.join(' ')).toContain('Usage: sdlc work-item trace --work-item <work-item>');
      }
    }
    expect(await snapshot(root)).toEqual(before);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0065-10000000_TC-READ-ONLY
  it('WI-0065-10000000_TC-READ-ONLY leaves the repository unchanged', async () => {
    for (const build of [() => buildCleanMatrix(), buildUnpairedRows]) {
      const root = await build();
      await writeFile(join(root, 'tests/fixture.test.ts'), `${await readFile(join(root, 'tests/fixture.test.ts'), 'utf8')}\n// unstaged edit\n`);
      await writeFile(join(root, 'untracked.txt'), 'untracked\n');
      const before = await snapshot(root);
      const text = await trace(root);
      expect(await snapshot(root)).toEqual(before);
      const jsonRun = await trace(root, '--json');
      expect(await snapshot(root)).toEqual(before);
      expect([text.code, jsonRun.code]).toEqual(build === buildUnpairedRows ? [1, 1] : [0, 0]);
    }
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// WI-0155: recorded test paths, selectors, titles, and marker positions (FIX-TRACE-REPO)

const TRACE_RESPONSE_SCHEMA_V1 = 'sdlc-cli-work-item-trace/v1/sdlc-cli-work-item-trace.schema.json';
const NEW_GAP_CODES = ['TEST_PATH_MISSING', 'TEST_SELECTOR_UNMATCHED', 'TEST_TITLE_ID_MISSING', 'MARKER_NOT_ABOVE_TEST'];
const OTHER_MARKER = 'WI-0002-10000000_TC-OTHER';

/** One acceptance criterion covered by every test case of `ids`, each with a passed execution. */
function locationFiles(ids: readonly string[], entries: readonly EntrySpec[], files: Readonly<Record<string, string>>): Record<string, string> {
  return {
    [workItemPath()]: json(workItemRecord(WI, { 1: [1] })),
    [strategyPath()]: YAML.stringify(strategyTask(simpleStrategy([ac(1, 1)], ids.map((id) => ({ id })), [{ criteria: [ac(1, 1)], testCases: ids }]))),
    [implementationPath()]: YAML.stringify(implementationTask(IMPLEMENTATION, entries, [{ id: '001', refs: ids.map(qualified), status: 'passed' }])),
    ...files,
  };
}

/** A complete test case, one test case for each of the four new gaps, and the recorded test file, after `prelude`. */
function newGapFiles(prelude = ''): Record<string, string> {
  const ids = ['OK', 'GONE', 'UNMATCHED', 'NO-ID', 'STACKED'].map(tc);
  return locationFiles(ids, [
    entryFor(tc('OK')),
    { ...entryFor(tc('GONE')), path: 'tests/gone.test.ts' },
    { ...entryFor(tc('UNMATCHED')), selector: `${tc('UNMATCHED')} work` },
    { ...entryFor(tc('NO-ID')), selector: 'handles the wrapper contract' },
    entryFor(tc('STACKED')),
  ], {
    'tests/fixture.test.ts': [
      prelude,
      testFile([tc('OK'), tc('GONE'), tc('UNMATCHED')]),
      markerLine(tc('NO-ID')),
      "it('handles the wrapper contract', () => {});",
      markerLine(tc('STACKED')),
      markerLine(OTHER_MARKER),
      `it('${tc('STACKED')} works', () => {});`,
      '',
    ].join('\n'),
  });
}

/** The schema with its identity, descriptions, examples, schema constant, and gap-code enum removed. */
function schemaShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(schemaShape);
  if (!value || typeof value !== 'object') return value;
  const shape: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (['$id', 'title', 'description', 'examples', 'const', 'enum'].includes(key)) continue;
    shape[key] = schemaShape(entry);
  }
  return shape;
}

async function readSchema(path: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(new URL(`../schemas/${path}`, import.meta.url), 'utf8')) as Record<string, any>;
}

describe('WI-0155 sdlc work-item trace test locations', () => {
  // SDLC-TEST-CASE: WI-0155-10000000_TC-PATH-MISSING
  it('WI-0155-10000000_TC-PATH-MISSING reports a recorded test path that is not a file in HEAD', async () => {
    const ids = ['OK', 'GONE', 'CHECKOUT'].map(tc);
    const root = await repository(locationFiles(ids, [
      entryFor(tc('OK')),
      { ...entryFor(tc('GONE')), path: 'tests/gone.test.ts' },
      { ...entryFor(tc('CHECKOUT')), path: 'tests/checkout.test.ts' },
    ], { 'tests/fixture.test.ts': testFile(ids) }));
    await writeFiles(root, { 'tests/checkout.test.ts': testFile([tc('CHECKOUT')]) });
    await git(root, ['add', '--', 'tests/checkout.test.ts']);

    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(codes(caseRow(report, tc('OK')))).toEqual([]);
    expect(codes(caseRow(report, tc('GONE')))).toEqual(['TEST_PATH_MISSING']);
    expect(codes(caseRow(report, tc('CHECKOUT')))).toEqual(['TEST_PATH_MISSING']);
    expect(caseRow(report, tc('CHECKOUT')).gaps[0]!.message).toContain('tests/checkout.test.ts');
    expect(report.gapCount).toBe(2);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-SELECTOR-UNMATCHED
  it('WI-0155-10000000_TC-SELECTOR-UNMATCHED reports a selector that selects no test at the recorded path', async () => {
    const ids = ['OK', 'INSERTED', 'TRUNCATED', 'NO-SELECTOR'].map(tc);
    const withoutSelector: EntrySpec = { ref: qualified(tc('NO-SELECTOR')), path: 'tests/fixture.test.ts', traceMarker: `SDLC-TEST-CASE: ${tc('NO-SELECTOR')}` };
    const root = await repository(locationFiles(ids, [
      entryFor(tc('OK')),
      entryFor(tc('INSERTED')),
      { ...entryFor(tc('TRUNCATED')), selector: `${tc('TRUNCATED')} works` },
      withoutSelector,
    ], {
      'tests/fixture.test.ts': [
        testFile([tc('OK')]),
        markerLine(tc('INSERTED')),
        `it('${tc('INSERTED')} ${OTHER_MARKER} works', () => {});`,
        markerLine(tc('TRUNCATED')),
        `it('${tc('TRUNCATED')} works well', () => {});`,
        markerLine(tc('NO-SELECTOR')),
        `it('${tc('NO-SELECTOR')} works', () => {});`,
        '',
      ].join('\n'),
    }));
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(codes(caseRow(report, tc('OK')))).toEqual([]);
    for (const name of ['INSERTED', 'TRUNCATED', 'NO-SELECTOR']) expect(codes(caseRow(report, tc(name))), name).toEqual(['TEST_SELECTOR_UNMATCHED']);
    expect(report.gapCount).toBe(3);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-SELECTOR-FORMS
  it('WI-0155-10000000_TC-SELECTOR-FORMS selects a test by its title, its full name, or an it.each placeholder title', async () => {
    const ids = ['TITLE', 'NESTED', 'EACH'].map(tc);
    const root = await repository(locationFiles(ids, [
      entryFor(tc('TITLE')),
      { ...entryFor(tc('NESTED')), selector: `outer group inner group works for ${tc('NESTED')}` },
      { ...entryFor(tc('EACH')), selector: `${tc('EACH')} handles %s` },
    ], {
      'tests/fixture.test.ts': [
        "describe('outer group', () => {",
        "  describe('inner group', () => {",
        `    ${markerLine(tc('NESTED'))}`,
        `    it('works for ${tc('NESTED')}', () => {});`,
        '  });',
        '});',
        markerLine(tc('TITLE')),
        `it('${tc('TITLE')} works', () => {});`,
        markerLine(tc('EACH')),
        "it.each([['a'], ['b']])(",
        `  '${tc('EACH')} handles %s',`,
        '  () => {},',
        ');',
        '',
      ].join('\n'),
    }));
    const { run: result, report } = await traceJson(root);
    expect(report.rows.map((row) => [row.testCase?.id, codes(row)])).toEqual(ids.map((id) => [id, []]));
    expect([result.code, report.valid, report.gapCount]).toEqual([0, true, 0]);
    const text = await trace(root);
    expect(text.code).toBe(0);
    expect(textGaps(text.stdout)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-ESCAPED-TITLE
  it('WI-0155-10000000_TC-ESCAPED-TITLE selects a test by its title with escape sequences decoded', async () => {
    const ids = ['APOSTROPHE', 'BACKTICK', 'AS-WRITTEN'].map(tc);
    const root = await repository(locationFiles(ids, [
      { ...entryFor(tc('APOSTROPHE')), selector: `${tc('APOSTROPHE')} reads the repository's records` },
      { ...entryFor(tc('BACKTICK')), selector: `${tc('BACKTICK')} prints \`sdlc\` usage` },
      { ...entryFor(tc('AS-WRITTEN')), selector: `${tc('AS-WRITTEN')} reads the repository\\'s records` },
    ], {
      'tests/fixture.test.ts': [
        markerLine(tc('APOSTROPHE')),
        `it('${tc('APOSTROPHE')} reads the repository\\'s records', () => {});`,
        markerLine(tc('BACKTICK')),
        `it(\`${tc('BACKTICK')} prints \\\`sdlc\\\` usage\`, () => {});`,
        markerLine(tc('AS-WRITTEN')),
        `it('${tc('AS-WRITTEN')} reads the repository\\'s records', () => {});`,
        '',
      ].join('\n'),
    }));
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(codes(caseRow(report, tc('APOSTROPHE')))).toEqual([]);
    expect(codes(caseRow(report, tc('BACKTICK')))).toEqual([]);
    expect(codes(caseRow(report, tc('AS-WRITTEN')))).toEqual(['TEST_SELECTOR_UNMATCHED']);
    expect(report.gapCount).toBe(1);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-TITLE-ID-MISSING
  it('WI-0155-10000000_TC-TITLE-ID-MISSING reports a selected test whose own title lacks the test-case id', async () => {
    const ids = ['OK', 'NO-ID', 'DESCRIBED'].map(tc);
    const root = await repository(locationFiles(ids, [
      entryFor(tc('OK')),
      { ...entryFor(tc('NO-ID')), selector: 'handles the wrapper contract' },
      { ...entryFor(tc('DESCRIBED')), selector: `${tc('DESCRIBED')} group handles the group` },
    ], {
      'tests/fixture.test.ts': [
        testFile([tc('OK')]),
        markerLine(tc('NO-ID')),
        "it('handles the wrapper contract', () => {});",
        `describe('${tc('DESCRIBED')} group', () => {`,
        `  ${markerLine(tc('DESCRIBED'))}`,
        "  it('handles the group', () => {});",
        '});',
        '',
      ].join('\n'),
    }));
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(codes(caseRow(report, tc('OK')))).toEqual([]);
    for (const name of ['NO-ID', 'DESCRIBED']) expect(codes(caseRow(report, tc(name))), name).toEqual(['TEST_TITLE_ID_MISSING']);
    expect(report.gapCount).toBe(2);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-MARKER-NOT-ABOVE
  it('WI-0155-10000000_TC-MARKER-NOT-ABOVE reports a marker that is not on the line directly above its selected test', async () => {
    const ids = ['OK', 'STACKED', 'SPACED', 'ELSEWHERE'].map(tc);
    const fixture = [
      testFile([tc('OK')]),
      markerLine(tc('STACKED')),
      markerLine(OTHER_MARKER),
      `it('${tc('STACKED')} works', () => {});`,
      markerLine(tc('SPACED')),
      '',
      `it('${tc('SPACED')} works', () => {});`,
      `it('${tc('ELSEWHERE')} works', () => {});`,
      '',
    ].join('\n');
    // The marker of ELSEWHERE sits on the line number directly before its selected test in the recorded file, but in another file.
    const selectedLine = fixture.split('\n').findIndex((line) => line.includes(`it('${tc('ELSEWHERE')} works'`)) + 1;
    const other = [...Array.from({ length: selectedLine - 2 }, () => ''), markerLine(tc('ELSEWHERE')), `it('${tc('ELSEWHERE')} works', () => {});`, ''].join('\n');
    expect(other.split('\n').indexOf(markerLine(tc('ELSEWHERE'))) + 1).toBe(selectedLine - 1);
    const root = await repository(locationFiles(ids, ids.map((id) => entryFor(id)), {
      'tests/fixture.test.ts': fixture,
      'tests/other.test.ts': other,
    }));
    const { run: result, report } = await traceJson(root);
    expect(result.code).toBe(1);
    expect(codes(caseRow(report, tc('OK')))).toEqual([]);
    for (const name of ['STACKED', 'SPACED', 'ELSEWHERE']) {
      const row = caseRow(report, tc(name));
      expect(row.markers.count, name).toBe(1);
      expect(codes(row), name).toEqual(['MARKER_NOT_ABOVE_TEST']);
    }
    expect(report.gapCount).toBe(3);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-GAP-OUTPUT
  it('WI-0155-10000000_TC-GAP-OUTPUT prints every new gap with its remediation and exits 1', async () => {
    const root = await repository(newGapFiles());
    const { run: jsonRun, report } = await traceJson(root);
    const text = await trace(root);
    expect([text.code, jsonRun.code]).toEqual([1, 1]);
    expect(text.stderr).toBe('');
    const triples = textGaps(text.stdout);
    expect(triples).toEqual(jsonGaps(report));
    expect(triples).toEqual([
      ['TEST_PATH_MISSING', ac(1, 1), tc('GONE')],
      ['TEST_SELECTOR_UNMATCHED', ac(1, 1), tc('UNMATCHED')],
      ['TEST_TITLE_ID_MISSING', ac(1, 1), tc('NO-ID')],
      ['MARKER_NOT_ABOVE_TEST', ac(1, 1), tc('STACKED')],
    ]);
    expect(text.stdout.split('\n')[0]).toBe(`Trace for ${WI}: 5 rows, ${report.gapCount} gaps, 0 unresolved references`);
    expect(report.gapCount).toBe(4);
    for (const entry of report.rows.flatMap((row) => row.gaps)) {
      expect(entry.message.length, entry.code).toBeGreaterThan(0);
      expect(entry.remediation.length, entry.code).toBeGreaterThan(0);
      expect(text.stdout).toContain(` ${entry.message} Remediation: ${entry.remediation}`);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-RESPONSE-SCHEMA-V2
  it('WI-0155-10000000_TC-RESPONSE-SCHEMA-V2 emits JSON that conforms to the closed cli-work-item-trace/v2 schema', async () => {
    const v2Id = 'https://schemas.handschuh.dev/sdlc/cli-work-item-trace/v2';
    const v2Path = 'sdlc-cli-work-item-trace/v2/sdlc-cli-work-item-trace.schema.json';
    const reports: Report[] = [];
    for (const root of [await repository(newGapFiles()), await buildCleanMatrix()]) {
      const { report } = await traceJson(root);
      expect(report.schema).toBe(v2Id);
      expect(await validateAgainstSchema(v2Path, report)).toEqual([]);
      reports.push(report);
    }
    const [gapped] = reports as [Report, Report];
    expect(jsonGaps(gapped).map(([code]) => code)).toEqual(NEW_GAP_CODES);
    const mutated = structuredClone(gapped) as any;
    mutated.rows.find((row: Row) => row.gaps.length > 0).gaps[0].code = 'NOT_A_GAP';
    expect((await validateAgainstSchema(v2Path, mutated)).length).toBeGreaterThan(0);

    const v1 = await readSchema(TRACE_RESPONSE_SCHEMA_V1);
    const v2 = await readSchema(v2Path);
    expect(v2.$id).toBe(v2Id);
    expect(v2.properties.schema.const).toBe(v2Id);
    expect(new Set(v2.$defs.GapCode.enum)).toEqual(new Set([...v1.$defs.GapCode.enum, ...NEW_GAP_CODES]));
    expect(v2.$defs.GapCode.enum).toHaveLength(v1.$defs.GapCode.enum.length + NEW_GAP_CODES.length);
    expect(schemaShape(v2)).toEqual(schemaShape(v1));
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-PINNED-LIST-NO-GAP
  it('WI-0155-10000000_TC-PINNED-LIST-NO-GAP reports no gap for a test that keeps the marker and title of another work item or has no marker', async () => {
    const other = 'WI-0002';
    const otherStrategy = `${other}-10000000`;
    const otherImplementation = `${other}-20000000`;
    const otherCase = `${otherStrategy}_TC-PINNED`;
    const otherCriterion = ac(1, 1, other);
    const shared = 'tests/shared.test.ts';
    const ids = ['FIRST', 'SECOND'].map(tc);
    const root = await repository({
      ...locationFiles(ids, ids.map((id) => ({ ...entryFor(id), path: shared })), {}),
      [workItemPath(other)]: json(workItemRecord(other, { 1: [1] })),
      [strategyPath(otherStrategy)]: YAML.stringify(strategyTask({
        inputs: [{ id: 'INPUT-AC-1', kind: 'acceptanceCriterion', ref: acRef(otherCriterion, other) }],
        requirements: [{ id: 'REQ-AC-1', kind: 'acceptanceCriterion', inputRefs: ['INPUT-AC-1'] }],
        testCases: [{ id: otherCase }],
        coverage: [{ id: 'COV-001', requirementRefs: ['REQ-AC-1'], testCaseRefs: [otherCase] }],
      }, otherStrategy)),
      [implementationPath(otherImplementation)]: YAML.stringify(implementationTask(otherImplementation,
        [{ ref: `${otherStrategy}#test-case/${otherCase}`, path: shared, selector: `${otherCase} keeps the pinned command list`, traceMarker: `SDLC-TEST-CASE: ${otherCase}` }],
        [{ id: '001', refs: [`${otherStrategy}#test-case/${otherCase}`], status: 'passed' }])),
      [shared]: [
        testFile([tc('FIRST')]),
        markerLine(otherCase),
        `it('${otherCase} keeps the pinned command list', () => {});`,
        "it('re-pinned expected bytes', () => {});",
        testFile([tc('SECOND')]),
      ].join('\n'),
    });
    const { run: first, report: firstReport } = await traceJson(root);
    expect([first.code, firstReport.valid, firstReport.gapCount]).toEqual([0, true, 0]);
    const second = await run(['work-item', 'trace', '--work-item', other, '--repository-root', root, '--json']);
    const secondReport = JSON.parse(second.stdout) as Report;
    expect([second.code, secondReport.valid, secondReport.gapCount, secondReport.rowCount]).toEqual([0, true, 0, 1]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0155-10000000_TC-READ-ONLY
  it('WI-0155-10000000_TC-READ-ONLY leaves the repository unchanged and runs no recorded test', async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-trace-sentinel-')));
    temporaryDirectories.push(outside);
    const sentinel = join(outside, 'sentinel.txt');
    const prelude = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'loaded');\n`;
    const root = await repository(newGapFiles(prelude));
    await writeFile(join(root, 'tests/fixture.test.ts'), `${await readFile(join(root, 'tests/fixture.test.ts'), 'utf8')}\n// unstaged edit\n`);
    await writeFile(join(root, 'untracked.txt'), 'untracked\n');
    const before = await snapshot(root);
    const text = await trace(root);
    expect(await snapshot(root)).toEqual(before);
    const jsonRun = await trace(root, '--json');
    expect(await snapshot(root)).toEqual(before);
    expect([text.code, jsonRun.code]).toEqual([1, 1]);
    expect(NEW_GAP_CODES.every((code) => jsonGaps(JSON.parse(jsonRun.stdout) as Report).some(([found]) => found === code))).toBe(true);
    await expect(lstat(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
  }, TIMEOUT);
});
