/**
 * Tests of WI-0337: `work-item validate` and `task validate` print their validation report for a planned task whose
 * schema registry is read-only, and remove the temporary copy of the registry after every run. Each test runs the CLI in
 * process over a temporary Git repository (FIX-PLANNED-REPOSITORY), with SDLC_CONFIG naming a temporary configuration whose
 * schemaRegistryRoot is a temporary copy of this checkout's schemas made read-only (FIX-READ-ONLY-REGISTRY), SDLC_HOME naming a
 * new empty directory, SDLC_SCHEMA_VALIDATE naming an executable that runs the bundled validator (so that the run takes the
 * route that copies the registry: the bundled validator validates in process and never copies it), and TMPDIR naming an empty directory D. No test reads this repository's own `.docs` data, the user's HOME
 * or the sdlc home.
 */
import { execFile } from 'node:child_process';
import { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const VALIDATION_DIRECTORY_PREFIX = 'sdlc-work-item-validation-';
const VALIDATION_RESPONSE_SCHEMA = 'sdlc-work-item-validation/v2/sdlc-work-item-validation.schema.json';
const CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';
const temporaryPaths: string[] = [];

afterEach(async () => {
  // A read-only registry is made writable again before it is removed; a failure here leaves the path for the next run.
  for (const path of temporaryPaths.splice(0)) {
    await makeWritable(path).catch(() => undefined);
    await rm(path, { recursive: true, force: true });
  }
});

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run main() in process with captured console output. */
async function run(args: readonly string[]): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    return { code: await main(args), stdout, stderr };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

/** Run main() with the given environment variables set, restoring every one of them afterwards, even on failure. */
async function runWithEnvironment(environment: Readonly<Record<string, string>>, args: readonly string[]): Promise<RunResult> {
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    return await run(args);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Makes every entry below `path`, and `path` itself, owner-writable, so that the tree can be removed. */
async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await chmod(path, 0o755);
    for (const name of await readdir(path)) await makeWritable(join(path, name));
  } else if (info.isFile()) {
    await chmod(path, 0o644);
  }
}

/** Removes write permission from every entry below `path`, and from `path` itself. */
async function makeReadOnly(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await makeReadOnly(join(path, name));
    await chmod(path, 0o555);
  } else if (info.isFile()) {
    await chmod(path, 0o444);
  }
}

/** The entries below `path`, and `path` itself, that the process can still write. */
async function writableEntries(path: string): Promise<string[]> {
  const found: string[] = [];
  if (await access(path, constants.W_OK).then(() => true, () => false)) found.push(path);
  if ((await lstat(path)).isDirectory()) {
    for (const name of await readdir(path)) found.push(...await writableEntries(join(path, name)));
  }
  return found;
}

/**
 * FIX-READ-ONLY-REGISTRY: a temporary registry root holding a copy of this checkout's schemas directory with every entry
 * made read-only, and a temporary configuration directory whose config.json names that root as schemaRegistryRoot. The
 * test fails first when the process can still write an entry of the copy, so a run as a user that can write everything
 * cannot pass vacuously. Returns the configuration directory.
 */
async function readOnlyRegistry(): Promise<string> {
  const registry = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-registry-')));
  temporaryPaths.push(registry);
  await cp(join(process.cwd(), 'schemas'), join(registry, 'schemas'), { recursive: true });
  await makeReadOnly(registry);
  expect(await writableEntries(registry), 'every entry of the copied registry is read-only').toEqual([]);
  const configDirectory = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-config-')));
  temporaryPaths.push(configDirectory);
  await writeFile(join(configDirectory, 'config.json'), `${JSON.stringify({ schema: CONFIG_SCHEMA, schemaRegistryRoot: registry }, null, 2)}\n`);
  // The validator of the run is a named executable rather than the bundled one, so that the run takes the route that copies the registry.
  const validator = join(configDirectory, 'schema-validate');
  await writeFile(validator, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(process.cwd(), 'bin', 'schema-validate.js'))} "$@"\n`);
  await chmod(validator, 0o755);
  return configDirectory;
}

/** An empty directory D that TMPDIR names for one run. */
async function emptyTemporaryDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-tmpdir-')));
  temporaryPaths.push(directory);
  return directory;
}

/** The request-only record of the planned work item `id`, with its repository root. */
function workItemRecord(root: string, id: string): Record<string, unknown> {
  const requestText = `# Request ${id}\n\nRequest body.`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId: id,
    status: 'planned',
    title: `Fixture ${id}`,
    objective: `Fixture objective of ${id}.`,
    repository: { root, authority: 'local' },
    context: {
      mergeTarget: { branch: 'master' },
      branch: { name: `${id}-fixture`, created: false, rationale: 'Fixture context branch.' },
    },
    request: { source: 'conversation', text: requestText, sha256: sha256(requestText) },
    scope: [{ name: 'fixture-scope', description: `Fixture scope of ${id}.`, reason: 'Fixture scope reason.' }],
    nonGoals: [{ name: 'fixture-non-goal', description: 'Fixture non-goal.', reason: 'Fixture non-goal reason.', forbiddenFileWrites: [], forbiddenFileReads: [] }],
    requirements: {
      items: [{
        id: `${id}_REQ_001`,
        name: 'fixture-requirement',
        description: `Fixture requirement of ${id}.`,
        reason: 'Fixture requirement reason.',
        acceptanceCriteria: [{ id: `${id}_REQ_001_AC_001`, description: `Fixture acceptance criterion of ${id}.` }],
      }],
    },
    stepsPath: `.docs/work-items/${id}/steps/`,
    versionSuggestion: { impact: 'revision', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' },
  };
}

/** A task envelope of the planned lifecycle status, with the result null as the planned status requires. */
function plannedEnvelope(id: string, orderKey: string, taskType: string, dependsOn: readonly string[], intent: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: id,
    taskUid: `${id}-${orderKey}`,
    orderKey,
    parentTaskUid: null,
    taskType,
    processingStatus: 'unprocessed',
    title: `Fixture ${taskType} task`,
    objective: `Fixture ${taskType} objective.`,
    references: { required: [], informational: [] },
    dependsOn: [...dependsOn],
    task: {
      status: 'planned',
      taskSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`,
      intentSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1#/properties/intent`,
      resultSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1#/properties/result`,
      intent,
      result: null,
    },
  };
}

function testStrategyIntent(id: string): Record<string, unknown> {
  return {
    summary: 'Fixture strategy.',
    inputs: [{ id: `${id}-10000000_INPUT-REQ-001`, kind: 'requirement', ref: `${id}#work-item.json#requirement/${id}_REQ_001`, purpose: 'Fixture.', required: true }],
    requirements: [{ id: 'REQ-001', kind: 'requirement', statement: 'Fixture requirement.', inputRefs: [`${id}-10000000_INPUT-REQ-001`], required: true }],
    invariants: [{ id: `${id}-10000000_INV-001`, statement: 'Fixture invariant.', inputRefs: [`${id}-10000000_INPUT-REQ-001`], required: true }],
    objectives: [{ id: `${id}-10000000_OBJ-001`, statement: 'Fixture objective.', inputRefs: [`${id}-10000000_INPUT-REQ-001`], requirementRefs: ['REQ-001'], invariantRefs: [`${id}-10000000_INV-001`] }],
    nonGoals: [],
  };
}

function implementationIntent(id: string): Record<string, unknown> {
  return {
    summary: 'Fixture implementation.',
    changeTypes: ['test-code'],
    changeIntent: 'bugfix',
    inputs: [{ id: `${id}-20000000_INPUT-REQ-001`, kind: 'requirement', ref: `${id}#work-item.json#requirement/${id}_REQ_001`, purpose: 'Fixture.', required: true }],
    objectives: [{ id: `${id}-20000000_OBJ-001`, statement: 'Fixture objective.', inputRefs: [`${id}-20000000_INPUT-REQ-001`], testCaseRefs: [] }],
    ownedPaths: ['src/fixture.ts'],
    nonGoals: ['Fixture non-goal.'],
    steps: ['Fixture step.'],
  };
}

function reviewIntent(id: string): Record<string, unknown> {
  return {
    summary: 'Fixture review.',
    reviewKind: 'code',
    target: { taskType: 'implementation', taskRef: `${id}-20000000`, result: { ref: `${id}-20000000#result/implementation`, sha256: null } },
    gateId: 'implementation-result',
    policyRef: { ref: 'repository-local-review-policy', sha256: null },
    criteria: [{ id: 'CRIT-001', statement: 'Fixture criterion.', purpose: 'Fixture purpose.', required: true, evidenceRefs: [] }],
    evidenceRequirements: [],
    nonGoals: [{ id: 'NON-001', statement: 'Fixture non-goal.' }],
    context: [],
  };
}

/**
 * Writes the planned records of work item `id` into `root`: a work-item.json and three planned task records (test strategy,
 * implementation depending on the strategy, review depending on the implementation). `breaks` adds one property the task
 * envelope schema does not declare to the named record, which then breaks its envelope schema.
 */
async function writePlannedWorkItem(root: string, id: string, breaks: { readonly implementation?: boolean; readonly review?: boolean } = {}): Promise<void> {
  const directory = join(root, '.docs', 'work-items', id);
  await mkdir(join(directory, 'steps'), { recursive: true });
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(workItemRecord(root, id), null, 2)}\n`);
  const implementation = plannedEnvelope(id, '20000000', 'implementation', [`${id}-10000000`], implementationIntent(id));
  const review = plannedEnvelope(id, '30000000', 'review', [`${id}-20000000`], reviewIntent(id));
  if (breaks.implementation === true) implementation.notDeclaredBySchema = true;
  if (breaks.review === true) review.notDeclaredBySchema = true;
  const steps = join(directory, 'steps');
  await writeFile(join(steps, `${id}-10000000-test-strategy.yaml`), YAML.stringify(plannedEnvelope(id, '10000000', 'test-strategy', [], testStrategyIntent(id))));
  await writeFile(join(steps, `${id}-20000000-implementation.yaml`), YAML.stringify(implementation));
  await writeFile(join(steps, `${id}-30000000-review.yaml`), YAML.stringify(review));
}

/**
 * FIX-PLANNED-REPOSITORY: a temporary Git repository on master without a schemas directory, holding WI-0001 with planned
 * records that validate, and WI-0002 whose planned review record breaks its envelope schema.
 */
async function planningRepository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-repository-')));
  temporaryPaths.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'wi-0337-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'wi-0337 tests']);
  await writePlannedWorkItem(root, 'WI-0001');
  await writePlannedWorkItem(root, 'WI-0002', { review: true });
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

interface PlannedTaskReport {
  readonly taskUid?: string;
  readonly path: string;
  readonly valid: boolean;
  readonly findings: string[];
}

interface ValidationReport {
  readonly schema: string;
  readonly valid: boolean;
  readonly objects: PlannedTaskReport[];
  readonly findings: string[];
}

function parseReport(result: RunResult): ValidationReport {
  expect(result.stderr, 'standard error is empty').toEqual([]);
  expect(result.stdout, 'standard output holds one report').toHaveLength(1);
  return JSON.parse(result.stdout.join('\n')) as ValidationReport;
}

async function expectNoValidationLeftovers(directory: string): Promise<void> {
  expect((await readdir(directory)).filter((name) => name.startsWith(VALIDATION_DIRECTORY_PREFIX)), 'no validation directory is left under TMPDIR').toEqual([]);
}

describe('work-item and task validation over a read-only schema registry (WI-0337)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0337-10000000_TC-REPORT-READ-ONLY-WORK-ITEM
  it('WI-0337-10000000_TC-REPORT-READ-ONLY-WORK-ITEM prints the work-item validation report for planned tasks over a read-only registry and removes the copy', async () => {
    const configDirectory = await readOnlyRegistry();
    const root = await planningRepository();
    const temporary = await emptyTemporaryDirectory();
    const result = await runWithEnvironment({ SDLC_CONFIG: configDirectory, SDLC_HOME: await emptyTemporaryDirectory(), SDLC_SCHEMA_VALIDATE: join(configDirectory, 'schema-validate'), TMPDIR: temporary }, ['work-item', 'validate', '--work-item', 'WI-0001', '--repository-root', root, '--json']);

    expect(result.code, [...result.stdout, ...result.stderr].join('\n')).toBe(0);
    const report = parseReport(result);
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/work-item-validation/v2');
    expect(report.valid).toBe(true);
    const tasks = report.objects.filter((object) => object.taskUid !== undefined);
    expect(tasks.map((object) => object.taskUid).sort()).toEqual(['WI-0001-10000000', 'WI-0001-20000000', 'WI-0001-30000000']);
    for (const task of tasks) expect(task.valid, task.path).toBe(true);
    const implementation = YAML.parse(await readFile(join(root, '.docs/work-items/WI-0001/steps/WI-0001-20000000-implementation.yaml'), 'utf8')) as { dependsOn: string[] };
    expect(implementation.dependsOn, 'the planned implementation depends on the strategy').toEqual(['WI-0001-10000000']);
    await expect(validateAgainstSchema(VALIDATION_RESPONSE_SCHEMA, report)).resolves.toEqual([]);
    await expectNoValidationLeftovers(temporary);
  });

  // SDLC-TEST-CASE: WI-0337-10000000_TC-REPORT-READ-ONLY-TASK
  it('WI-0337-10000000_TC-REPORT-READ-ONLY-TASK prints the task validation report for a planned implementation task over a read-only registry and removes the copy', async () => {
    const configDirectory = await readOnlyRegistry();
    const root = await planningRepository();
    const temporary = await emptyTemporaryDirectory();
    const result = await runWithEnvironment({ SDLC_CONFIG: configDirectory, SDLC_HOME: await emptyTemporaryDirectory(), SDLC_SCHEMA_VALIDATE: join(configDirectory, 'schema-validate'), TMPDIR: temporary }, ['task', 'validate', '--task', 'WI-0001-20000000', '--repository-root', root, '--json']);

    expect(result.code, [...result.stdout, ...result.stderr].join('\n')).toBe(0);
    const report = parseReport(result);
    expect(report.valid).toBe(true);
    expect(report.objects).toHaveLength(1);
    expect(report.objects[0]?.taskUid).toBe('WI-0001-20000000');
    expect(report.objects[0]?.valid).toBe(true);
    await expectNoValidationLeftovers(temporary);
  });

  // SDLC-TEST-CASE: WI-0337-10000000_TC-REPORT-READ-ONLY-FINDINGS
  it('WI-0337-10000000_TC-REPORT-READ-ONLY-FINDINGS prints the findings of a planned review record that breaks its schema over a read-only registry', async () => {
    const configDirectory = await readOnlyRegistry();
    const root = await planningRepository();
    const temporary = await emptyTemporaryDirectory();
    const result = await runWithEnvironment({ SDLC_CONFIG: configDirectory, SDLC_HOME: await emptyTemporaryDirectory(), SDLC_SCHEMA_VALIDATE: join(configDirectory, 'schema-validate'), TMPDIR: temporary }, ['task', 'validate', '--task', 'WI-0002-30000000', '--repository-root', root, '--json']);

    expect(result.code, [...result.stdout, ...result.stderr].join('\n')).toBe(1);
    const report = parseReport(result);
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/work-item-validation/v2');
    expect(report.valid).toBe(false);
    const reviewPath = '.docs/work-items/WI-0002/steps/WI-0002-30000000-review.yaml';
    const review = report.objects.find((object) => object.path === reviewPath);
    expect(review?.valid, 'the review record is reported invalid').toBe(false);
    const findings = [...report.findings, ...report.objects.flatMap((object) => object.findings)];
    expect(findings.length, 'the report has findings').toBeGreaterThan(0);
    expect(findings.some((finding) => finding.includes(reviewPath)), 'a finding names the review record').toBe(true);
    await expectNoValidationLeftovers(temporary);
  });
});
