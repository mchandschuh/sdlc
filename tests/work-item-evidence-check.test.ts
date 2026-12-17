/**
 * WI-0319 `sdlc work-item evidence-check` tests.
 *
 * Every test builds its own temporary Git repository under os.tmpdir() (FIX-EVIDENCE-REPO) with generated work-item,
 * test-strategy, implementation and review records and a commit history it controls; no test reads this repository's
 * `.docs/work-items`. HOME points at an empty temporary directory, SDLC_CONFIG and XDG_CONFIG_HOME are unset, and
 * every Git process (fixture commands and the command under test) runs without global or system configuration. The
 * command runs through `main` from the repository's directory, as a user runs it. Fixture marker lines are assembled
 * from parts at run time, so this file holds only its own markers.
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
const RESPONSE_SCHEMA = 'sdlc-cli-work-item-evidence-check/v1/sdlc-cli-work-item-evidence-check.schema.json';
const RESPONSE_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-evidence-check/v1';
const TIMEOUT = 60_000;

const WI = 'WI-0001';
const STRATEGY = `${WI}-10000000`;
const IMPLEMENTATION = `${WI}-20000000`;
const REVIEW = `${WI}-30000000`;
const LATER_REVIEW = `${WI}-40000000`;
const PREFIX = ['/', '/', ' SDLC', '-TEST-CASE:'].join('');
const markerLine = (id: string): string => `${PREFIX} ${id}`;
const tc = (name: string): string => `${STRATEGY}_TC-${name}`;
const ac = (requirement: number, criterion: number, workItemId = WI): string => `${workItemId}_REQ_${String(requirement).padStart(3, '0')}_AC_${String(criterion).padStart(3, '0')}`;
const CRITERIA = [ac(1, 1), ac(1, 2), ac(2, 1)];

const temporaryDirectories: string[] = [];
const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-evidence-check-home-'));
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
// Record builders (FIX-EVIDENCE-REPO)

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const workItemPath = (workItemId = WI): string => `.docs/work-items/${workItemId}/work-item.json`;
const taskPath = (taskUid: string, type: string): string => `.docs/work-items/${taskUid.slice(0, taskUid.lastIndexOf('-'))}/steps/${taskUid}-${type}.yaml`;

function workItemRecord(workItemId: string, criteria: readonly string[]): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId,
    status: 'active',
    title: `Evidence fixture ${workItemId}`,
    objective: `Fixture objective of ${workItemId}.`,
    stepsPath: `.docs/work-items/${workItemId}/steps/`,
    requirements: {
      items: [{
        id: `${workItemId}_REQ_001`,
        name: 'requirement-1',
        description: 'Requirement 1.',
        reason: 'Fixture.',
        acceptanceCriteria: criteria.map((id) => ({ id, description: `Criterion ${id}.` })),
      }],
    },
  };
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

/** A strategy with one executable test case that covers every criterion of the work item. */
function strategyTask(criteria: readonly string[]): Record<string, unknown> {
  const acRef = (id: string): string => `${WI}#work-item.json#acceptance-criterion/${id}`;
  return envelope(STRATEGY, 'test-strategy', 'defined', {
    summary: 'Fixture strategy.',
    inputs: criteria.map((criterion, index) => ({ id: `INPUT-AC-${index + 1}`, kind: 'acceptanceCriterion', ref: acRef(criterion), purpose: 'Fixture input.', required: true })),
    requirements: criteria.map((_criterion, index) => ({ id: `REQ-AC-${index + 1}`, kind: 'acceptanceCriterion', inputRefs: [`INPUT-AC-${index + 1}`], statement: 'Fixture requirement.', required: true })),
    invariants: [{ id: `${STRATEGY}_INV-001`, statement: 'Fixture invariant.', inputRefs: ['INPUT-AC-1'], required: true }],
    objectives: [],
    nonGoals: [],
  }, {
    status: 'defined',
    testCases: [{
      id: tc('A'),
      title: 'Fixture case',
      type: 'integration',
      requirementLevel: 'required',
      purpose: 'Positive case: fixture.',
      procedure: { executionMode: 'executable', target: 'fixture', steps: ['Run the fixture.'] },
      expectedOutcome: 'Passes.',
      passCriteria: 'Passes.',
      evidenceTier: 'integration',
      fixtureRefs: [],
      limitations: [],
    }],
    fixtures: [],
    coverage: [{
      id: 'COV-001',
      requirementRefs: criteria.map((_criterion, index) => `REQ-AC-${index + 1}`),
      testCaseRefs: [tc('A')],
      invariantRefs: [`${STRATEGY}_INV-001`],
      objectiveRefs: [`${STRATEGY}_OBJ-001`],
      rationale: 'Fixture.',
    }],
    minimumRequiredTestCaseRefs: [tc('A')],
    recommendedTestCaseRefs: [],
    evidenceLimitations: [],
  });
}

function implementationTask(withResult = true): Record<string, unknown> {
  const result = withResult ? {
    status: 'implemented',
    implementation: {
      summary: 'Fixture implementation.',
      changes: [{ id: `${IMPLEMENTATION}_CHANGE-001`, type: 'test-code', summary: 'Fixture.', objectiveRefs: [`${IMPLEMENTATION}_OBJ-001`], paths: ['tests/'] }],
      testImplementations: [{ testCaseRef: `${STRATEGY}#test-case/${tc('A')}`, path: 'tests/fixture.test.ts', selector: `${tc('A')} works`, traceMarker: `SDLC-TEST-CASE: ${tc('A')}` }],
    },
    verification: {
      status: 'passed',
      objectiveRefs: [],
      tests: [{ id: `${IMPLEMENTATION}_EXEC-001`, type: 'integration', testCaseRefs: [`${STRATEGY}#test-case/${tc('A')}`], command: 'npx vitest run', status: 'passed', result: 'Fixture result.' }],
    },
    limitations: [],
  } : null;
  return envelope(IMPLEMENTATION, 'implementation', withResult ? 'implemented' : 'planned', { summary: 'Fixture implementation.' }, result);
}

const testFile = (withMarker = true): string => `${withMarker ? `${markerLine(tc('A'))}\n` : ''}it('${tc('A')} works', () => {});\n`;

/** The records of a work item whose trace has no gap. */
function cleanTraceFiles(): Record<string, string> {
  return {
    [workItemPath()]: json(workItemRecord(WI, CRITERIA)),
    [taskPath(STRATEGY, 'test-strategy')]: YAML.stringify(strategyTask(CRITERIA)),
    [taskPath(IMPLEMENTATION, 'implementation')]: YAML.stringify(implementationTask()),
    'tests/fixture.test.ts': testFile(),
  };
}

interface FindingSpec { readonly id: string; readonly severity: string; readonly status: string }
interface EvaluationSpec { readonly criterionRef: string; readonly summary: string }
interface ReviewCriterionSpec { readonly id: string; readonly statement: string; readonly purpose?: string }
interface ReviewSpec {
  readonly decision?: string;
  readonly findings?: readonly FindingSpec[];
  readonly evaluations?: readonly EvaluationSpec[];
  readonly criteria?: readonly ReviewCriterionSpec[];
  /** False for a planned review with a null result. */
  readonly result?: boolean;
}

function reviewTask(taskUid: string, spec: ReviewSpec): Record<string, unknown> {
  const criteria = (spec.criteria ?? []).map((criterion) => ({ id: criterion.id, statement: criterion.statement, purpose: criterion.purpose ?? 'Fixture purpose.', required: true, evidenceRefs: [] }));
  const result = spec.result === false ? null : {
    status: 'complete',
    decision: spec.decision ?? 'accepted',
    summary: 'Fixture review.',
    actor: { id: 'fixture-reviewer', role: 'code-reviewer', authorityRef: 'fixture' },
    criteriaEvaluations: (spec.evaluations ?? []).map((evaluation) => ({ criterionRef: evaluation.criterionRef, status: 'satisfied', summary: evaluation.summary, evidenceRefs: [], findingRefs: [] })),
    findings: (spec.findings ?? []).map((finding) => ({ id: finding.id, severity: finding.severity, status: finding.status, message: `Finding ${finding.id}.`, criterionRefs: [], affectedRefs: [], evidenceRefs: [] })),
    evidence: [],
    limitations: [],
    nonClaims: [],
    executionReceipt: { executionId: 'EXEC-FIXTURE', status: 'succeeded', requestRef: 'request.json', responseRef: 'response.json' },
  };
  return envelope(taskUid, 'review', spec.result === false ? 'planned' : 'complete', { summary: 'Fixture review.', criteria }, result);
}

/** A review whose evaluation summaries name every given criterion. */
const reviewNaming = (criteria: readonly string[], extra: ReviewSpec = {}): ReviewSpec => ({
  ...extra,
  evaluations: criteria.map((criterion, index) => ({ criterionRef: `#criterion/CRIT-${String(index + 1).padStart(3, '0')}`, summary: `Satisfied: ${criterion}.` })),
});

/** A review whose two evaluations reference review criteria that name the acceptance criteria in their `statement` and `purpose`. */
const reviewNamingInCriteria = (criteria: readonly string[], extra: ReviewSpec = {}): ReviewSpec => ({
  ...extra,
  criteria: [
    { id: 'CRIT-001', statement: `The command is correct for ${criteria[0]} and ${criteria[1]}.` },
    { id: 'CRIT-002', statement: 'Plain statement.', purpose: `Verify the acceptance criterion ${criteria[2]}.` },
  ],
  evaluations: [
    { criterionRef: '#criterion/CRIT-001', summary: 'Plain summary.' },
    { criterionRef: '#criterion/CRIT-002', summary: 'Plain summary.' },
  ],
});

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function initRepository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-evidence-check-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'evidence-fixture@example.invalid']);
  await git(root, ['config', 'user.name', 'evidence fixture']);
  return root;
}

async function commit(root: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  await writeFiles(root, files);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', message]);
  return (await git(root, ['rev-parse', 'HEAD'])).trim();
}

/** A temporary repository with `files` committed in one commit. */
async function repository(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await initRepository();
  await commit(root, files, 'fixture');
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// Running the command

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(root: string, args: readonly string[]): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(root);
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

interface Finding { readonly code: string; readonly path: string; readonly message: string; readonly remediation: string }
interface Report { readonly schema: string; readonly workItemId: string; readonly findings: readonly Finding[] }

const check = (root: string, workItemId = WI, ...extra: string[]): Promise<CliRun> => run(root, ['work-item', 'evidence-check', '--work-item', workItemId, ...extra]);

async function checkJson(root: string, workItemId = WI): Promise<{ readonly run: CliRun; readonly report: Report }> {
  const result = await check(root, workItemId, '--json');
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout) as Report;
  expect(await validateAgainstSchema(RESPONSE_SCHEMA, report)).toEqual([]);
  return { run: result, report };
}

const ofCode = (report: Report, code: string): Finding[] => report.findings.filter((finding) => finding.code === code);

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

/** FIX-REPO-SNAPSHOT: the working tree files, the index, `git status`, HEAD and every ref. */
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

describe('WI-0319 sdlc work-item evidence-check', () => {
  // SDLC-TEST-CASE: WI-0319-10000000_TC-CLEAN-REPORT
  it('WI-0319-10000000_TC-CLEAN-REPORT exits 0 with no finding for complete, current evidence', async () => {
    // The source (here the test file) is committed first and every record after it, so no record is stale.
    const root = await initRepository();
    const { 'tests/fixture.test.ts': testSource, ...records } = cleanTraceFiles();
    await commit(root, { 'tests/fixture.test.ts': testSource!, 'src/feature.ts': 'export const feature = 1;\n' }, 'source');
    await commit(root, {
      ...records,
      [taskPath(REVIEW, 'review')]: YAML.stringify(reviewTask(REVIEW, reviewNamingInCriteria(CRITERIA, {
        findings: [{ id: 'FIND-001', severity: 'advisory', status: 'resolved' }, { id: 'FIND-002', severity: 'informational', status: 'waived' }],
      }))),
    }, 'records');

    const plain = await check(root);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toBe(`No evidence findings for ${WI}.`);
    expect(plain.code).toBe(0);

    const { run: jsonRun, report } = await checkJson(root);
    expect(jsonRun.code).toBe(0);
    expect(report).toEqual({ schema: RESPONSE_SCHEMA_ID, workItemId: WI, findings: [] });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-ALL-CODES-READ-ONLY
  it('WI-0319-10000000_TC-ALL-CODES-READ-ONLY reports one finding of each code, exits 1 and changes nothing', async () => {
    const root = await initRepository();
    await commit(root, { ...cleanTraceFiles(), 'tests/fixture.test.ts': testFile(false) }, 'work item, implementation and tests');
    await commit(root, { 'src/feature.ts': 'export const feature = 1;\n' }, 'source change');
    // The review is committed last, so only the implementation record is stale; it evaluates two of three criteria
    // and leaves one finding open.
    await commit(root, {
      [taskPath(REVIEW, 'review')]: YAML.stringify(reviewTask(REVIEW, reviewNaming([CRITERIA[0]!, CRITERIA[1]!], {
        findings: [{ id: 'FIND-001', severity: 'advisory', status: 'open' }],
      }))),
    }, 'review');
    const before = await snapshot(root);
    expect(before.status).toBe('');

    const plain = await check(root);
    const { run: jsonRun, report } = await checkJson(root);
    expect(plain.code).toBe(1);
    expect(jsonRun.code).toBe(1);
    expect(plain.stderr).toBe('');
    expect(jsonRun.stderr).toBe('');
    expect(await snapshot(root)).toEqual(before);

    expect(report.findings.map((finding) => finding.code)).toEqual(['open-finding-on-accepted-review', 'criterion-not-evaluated', 'evidence-stale', 'trace-gap']);
    for (const finding of report.findings) {
      expect(finding.path).toMatch(/^\.docs\/work-items\/WI-0001\/[^/]+(\/[^/]+)?$/u);
      expect(finding.remediation.length).toBeGreaterThan(0);
    }
    const plainLines = plain.stdout.split('\n');
    expect(plainLines).toHaveLength(4);
    plainLines.forEach((line, index) => {
      const finding = report.findings[index]!;
      expect(line).toBe(`finding ${finding.code} ${finding.path} ${finding.message} Remediation: ${finding.remediation}`);
    });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-REFUSALS
  it('WI-0319-10000000_TC-REFUSALS refuses a missing, repeated, malformed, unknown and request-only target without changing anything', async () => {
    const root = await repository({
      ...cleanTraceFiles(),
      '.docs/work-items/WI-0002/work-item-request.md': '# Request only\n\nNot qualified.\n',
    });
    const before = await snapshot(root);
    const cases: ReadonlyArray<{ readonly args: readonly string[]; readonly message: RegExp }> = [
      { args: ['work-item', 'evidence-check', '--json'], message: /^Missing required argument: work-item$/u },
      { args: ['work-item', 'evidence-check', '--work-item', WI, '--work-item', 'WI-0002', '--json'], message: /^Duplicate --work-item option\.$/u },
      { args: ['work-item', 'evidence-check', '--work-item', 'wi-0001', '--json'], message: /^Invalid work-item ID: wi-0001$/u },
      { args: ['work-item', 'evidence-check', '--work-item', 'WI-0999', '--json'], message: /^Work item not found: WI-0999$/u },
      { args: ['work-item', 'evidence-check', '--work-item', 'WI-0002', '--json'], message: /^Work item WI-0002 is request-only: .*WI-0002\/work-item-request\.md exists but work-item\.json does not/u },
    ];
    for (const entry of cases) {
      const result = await run(root, entry.args);
      expect(result.code, entry.args.join(' ')).toBe(1);
      expect(result.stdout, entry.args.join(' ')).toBe('');
      expect(result.stderr.split('\n'), entry.args.join(' ')).toHaveLength(1);
      expect(result.stderr, entry.args.join(' ')).toMatch(entry.message);
    }
    expect(await snapshot(root)).toEqual(before);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-OPEN-FINDINGS
  it('WI-0319-10000000_TC-OPEN-FINDINGS reports an open finding only on the latest accepted review result', async () => {
    const accepted = (decision: string, findings: readonly FindingSpec[]): ReviewSpec => ({ decision, findings, ...reviewNaming(CRITERIA) });
    const root = await repository({
      [workItemPath('WI-0001')]: json(workItemRecord('WI-0001', CRITERIA)),
      [taskPath('WI-0001-30000000', 'review')]: YAML.stringify(reviewTask('WI-0001-30000000', accepted('accepted', [
        { id: 'FIND-001', severity: 'advisory', status: 'open' },
        { id: 'FIND-002', severity: 'required', status: 'resolved' },
        { id: 'FIND-003', severity: 'informational', status: 'waived' },
      ]))),
      [workItemPath('WI-0002')]: json(workItemRecord('WI-0002', [ac(1, 1, 'WI-0002')])),
      [taskPath('WI-0002-30000000', 'review')]: YAML.stringify(reviewTask('WI-0002-30000000', accepted('changes_requested', [{ id: 'FIND-001', severity: 'required', status: 'open' }]))),
      [workItemPath('WI-0003')]: json(workItemRecord('WI-0003', [ac(1, 1, 'WI-0003')])),
      [taskPath('WI-0003-30000000', 'review')]: YAML.stringify(reviewTask('WI-0003-30000000', accepted('accepted', [{ id: 'FIND-001', severity: 'required', status: 'open' }]))),
      [taskPath('WI-0003-40000000', 'review')]: YAML.stringify(reviewTask('WI-0003-40000000', accepted('accepted', []))),
    });

    const first = (await checkJson(root, 'WI-0001')).report;
    const open = ofCode(first, 'open-finding-on-accepted-review');
    expect(open).toHaveLength(1);
    expect(open[0]!.path).toBe(taskPath('WI-0001-30000000', 'review'));
    expect(open[0]!.message).toContain('FIND-001');
    expect(open[0]!.message).toContain('advisory');
    expect(open[0]!.message).not.toContain('FIND-002');
    expect(open[0]!.message).not.toContain('FIND-003');

    expect(ofCode((await checkJson(root, 'WI-0002')).report, 'open-finding-on-accepted-review')).toEqual([]);
    expect(ofCode((await checkJson(root, 'WI-0003')).report, 'open-finding-on-accepted-review')).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-CRITERION-EVALUATION
  it('WI-0319-10000000_TC-CRITERION-EVALUATION reports a criterion that no evaluation of the latest review names', async () => {
    const [first, second, third] = CRITERIA as [string, string, string];
    const reviewFor = (thirdNamedInSummary: boolean): ReviewSpec => ({
      decision: 'accepted',
      criteria: [
        { id: 'CRIT-001', statement: `The command is correct for ${second}.` },
        // Names the third criterion, but no evaluation references this review criterion.
        { id: 'CRIT-002', statement: `Unreferenced criterion about ${third}.` },
        { id: 'CRIT-003', statement: 'Plain statement.' },
      ],
      evaluations: [
        { criterionRef: '#criterion/CRIT-003', summary: `Evaluated ${first}; the longer identifier ${third}1 is not a criterion${thirdNamedInSummary ? `, and ${third} holds.` : '.'}` },
        { criterionRef: '#criterion/CRIT-001', summary: 'Plain summary.' },
      ],
    });
    const files = (spec: ReviewSpec): Record<string, string> => ({ [workItemPath()]: json(workItemRecord(WI, CRITERIA)), [taskPath(REVIEW, 'review')]: YAML.stringify(reviewTask(REVIEW, spec)) });

    const unevaluated = ofCode((await checkJson(await repository(files(reviewFor(false))))).report, 'criterion-not-evaluated');
    expect(unevaluated).toHaveLength(1);
    expect(unevaluated[0]!.path).toBe(taskPath(REVIEW, 'review'));
    expect(unevaluated[0]!.message).toContain(third);
    expect(unevaluated[0]!.message).not.toContain(first);
    expect(unevaluated[0]!.message).not.toContain(second);

    expect(ofCode((await checkJson(await repository(files(reviewFor(true))))).report, 'criterion-not-evaluated')).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-NO-REVIEW-RESULT
  it('WI-0319-10000000_TC-NO-REVIEW-RESULT reports no review-based finding without a review result', async () => {
    const root = await repository({
      [workItemPath('WI-0001')]: json(workItemRecord('WI-0001', CRITERIA)),
      [taskPath('WI-0001-30000000', 'review')]: YAML.stringify(reviewTask('WI-0001-30000000', { result: false })),
      [workItemPath('WI-0002')]: json(workItemRecord('WI-0002', [ac(1, 1, 'WI-0002')])),
    });
    for (const workItemId of ['WI-0001', 'WI-0002']) {
      const { report } = await checkJson(root, workItemId);
      expect(ofCode(report, 'criterion-not-evaluated'), workItemId).toEqual([]);
      expect(ofCode(report, 'open-finding-on-accepted-review'), workItemId).toEqual([]);
      expect(ofCode(report, 'evidence-stale'), workItemId).toEqual([]);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-STALE
  it('WI-0319-10000000_TC-STALE reports a record older than a later commit outside the work item directory', async () => {
    const root = await initRepository();
    await commit(root, { ...cleanTraceFiles(), 'src/feature.ts': 'export const feature = 1;\n' }, 'implementation and source');
    const source = await commit(root, { 'src/feature.ts': 'export const feature = 2;\n' }, 'change source');
    const record = await commit(root, { [workItemPath()]: json({ ...workItemRecord(WI, CRITERIA), title: 'Changed title' }) }, 'work item record only');
    await commit(root, { [taskPath(REVIEW, 'review')]: YAML.stringify(reviewTask(REVIEW, reviewNaming(CRITERIA))) }, 'review');

    const stale = ofCode((await checkJson(root)).report, 'evidence-stale');
    expect(stale).toHaveLength(1);
    expect(stale[0]!.path).toBe(taskPath(IMPLEMENTATION, 'implementation'));
    expect(stale[0]!.message).toContain(source.slice(0, 12));
    expect(stale[0]!.message).not.toContain(record.slice(0, 12));
    expect(stale[0]!.remediation.length).toBeGreaterThan(0);

    // Negative controls: the record is committed with the last source change, later commits change only the work
    // item's directory, and a planned review with a null result is older than a source commit.
    const controls = await initRepository();
    await commit(controls, { [workItemPath()]: json(workItemRecord(WI, CRITERIA)), [taskPath(REVIEW, 'review')]: YAML.stringify(reviewTask(REVIEW, { result: false })) }, 'work item and planned review');
    await commit(controls, { 'src/feature.ts': 'export const feature = 1;\n', [taskPath(IMPLEMENTATION, 'implementation')]: YAML.stringify(implementationTask()) }, 'source with implementation');
    await commit(controls, { [workItemPath()]: json({ ...workItemRecord(WI, CRITERIA), title: 'Changed title' }) }, 'work item record only');
    expect(ofCode((await checkJson(controls)).report, 'evidence-stale')).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0319-10000000_TC-TRACE-GAP
  it('WI-0319-10000000_TC-TRACE-GAP reports the gap count of work-item trace and the command to run', async () => {
    const root = await repository({ [workItemPath()]: json(workItemRecord(WI, [CRITERIA[0]!, CRITERIA[1]!])) });
    const trace = await run(root, ['work-item', 'trace', '--work-item', WI, '--json']);
    const gapCount = (JSON.parse(trace.stdout) as { gapCount: number }).gapCount;
    expect(gapCount).toBe(2);

    const findings = ofCode((await checkJson(root)).report, 'trace-gap');
    expect(findings).toHaveLength(1);
    expect(findings[0]!.path).toBe(workItemPath());
    expect(findings[0]!.message).toContain(`${gapCount} gaps`);
    expect(findings[0]!.remediation).toContain(`sdlc work-item trace --work-item ${WI}`);

    const clean = await repository(cleanTraceFiles());
    expect((await run(clean, ['work-item', 'trace', '--work-item', WI, '--json'])).code).toBe(0);
    expect(ofCode((await checkJson(clean)).report, 'trace-gap')).toEqual([]);
  }, TIMEOUT);
});
