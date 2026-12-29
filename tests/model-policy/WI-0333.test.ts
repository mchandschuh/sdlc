/**
 * Tests of WI-0333, the stage context of the model policy: `buildModelSelectionContext` of
 * src/core/model-selection-context.ts, its canonical counts and refusals, and the schema model-selection-context/v1.
 * Every fixture is a temporary Git repository with a temporary HOME and sdlc home, and in-memory item states and
 * configurations (the shipped defaults with test values); nothing reads this repository's own `.docs` data or
 * orchestrator state, the user's HOME or sdlc home, or the network, and no agent runs. Nothing in dispatch calls the
 * builder, so these tests call it directly.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { buildModelSelectionContext, type BuildModelSelectionContextOptions, type ModelSelectionContextResult } from '../../src/core/model-selection-context.js';
import { builtInModelPolicy, resolveModelPolicy } from '../../src/core/model-policy.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { cleanupTemporaryDirectories, commitAll, git, ITEMS, trackTemporaryDirectory, write } from '../support/claude-entry-dispatch.js';
import { fixtureTaskEnvelope, type FixtureTask } from '../support/work-item-fixture-repository.js';

const TIMEOUT = 120_000;
const CONTEXT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/model-selection-context/v1';
const CONTEXT_SCHEMA_PATH = 'model-selection-context/v1/model-selection-context.schema.json';
const SCORE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-score/v1';
const ENVELOPE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/task-envelope/v1';
const STRATEGY_V1 = 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v1';
const STRATEGY_V2 = 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v2';
const WORK_ITEM_SCHEMA = (version: number): string => `https://schemas.handschuh.dev/sdlc/work-item/v${version}`;
const checkout = resolve(import.meta.dirname, '..', '..');

type Json = Record<string, any>;

const savedEnvironment: Record<string, string | undefined> = {};
let home = '';
let defaults: Json = {};

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0333-home-')));
  for (const key of ['HOME', 'SDLC_HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME', 'SENTINEL_WI0333']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  process.env.SDLC_HOME = join(home, '.sdlc');
  process.env.SENTINEL_WI0333 = 'SENTINEL-ENVIRONMENT';
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
  const { schema: _schema, ...shipped } = JSON.parse(await readFile(join(checkout, 'config', 'defaults.json'), 'utf8')) as Json;
  defaults = shipped;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

afterEach(cleanupTemporaryDirectories);

// ---------------------------------------------------------------------------------------------------------------------
// FIX-CONTEXT-REPOSITORY

async function temporaryDirectory(): Promise<string> {
  return trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0333-'))));
}

/** A temporary repository on master with one commit. */
async function repository(): Promise<string> {
  const root = await temporaryDirectory();
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, 'README.md', 'fixture\n');
  await commitAll(root, 'fixture');
  return root;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const tip = (root: string, ref: string): Promise<string> => git(root, ['rev-parse', '--verify', ref]);
const itemPath = (id: string, name: string): string => `${ITEMS}/${id}/${name}`;

interface RecordOptions {
  readonly title?: string;
  readonly version?: 2 | 3 | 4;
  readonly status?: string;
  readonly priority?: string;
  /** The number of acceptance criteria of each requirement. */
  readonly criteria?: readonly number[];
  readonly complexity?: Json;
  readonly extra?: Json;
}

const padded = (value: number): string => String(value).padStart(3, '0');

/** A work-item.json that validates against the work-item schema of `version` (4 by default). */
function record(id: string, options: RecordOptions = {}): Json {
  const version = options.version ?? 4;
  return {
    schema: WORK_ITEM_SCHEMA(version),
    workItemId: id,
    status: options.status ?? 'planned',
    title: options.title ?? `${id} title`,
    objective: 'Fixture objective.',
    repository: { root: '/fixture/repository', authority: 'local' },
    context: { mergeTarget: { branch: 'master' }, branch: { name: `${id}-branch`, created: false, rationale: 'Fixture.' } },
    request: { source: 'conversation', text: `${options.title ?? id} request\n`, sha256: '0'.repeat(64) },
    scope: [{ name: 'fixture', description: 'Fixture scope.', reason: 'Fixture.' }],
    nonGoals: [],
    requirements: {
      items: (options.criteria ?? [1]).map((criteria, index) => ({
        id: `${id}_REQ_${padded(index + 1)}`,
        name: `requirement-${index + 1}`,
        description: 'Fixture requirement.',
        reason: 'Fixture.',
        acceptanceCriteria: Array.from({ length: criteria }, (_value, criterion) => ({ id: `${id}_REQ_${padded(index + 1)}_AC_${padded(criterion + 1)}`, description: 'Fixture criterion.' })),
      })),
    },
    stepsPath: `${ITEMS}/${id}/steps/`,
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.complexity === undefined ? {} : { complexity: options.complexity }),
    ...(version === 2 ? {} : { versionSuggestion: { impact: 'minor', rationale: 'Fixture.', disclaimer: 'Fixture.' } }),
    ...options.extra,
  };
}

const complexity = (planning: string, implementation = 'moderate', testing = 'high'): Json => ({ planning, implementation, testing });

function score(id: string, rationale: string, levels: Readonly<Record<string, string>> = {}): Json {
  const entry = (level: string): Json => ({ level, rationale });
  return {
    schema: SCORE_SCHEMA,
    workItemId: id,
    scoredBy: 'sdlc-work-item-scorer',
    scoredAt: '2026-12-03T12:00:00Z',
    scores: Object.fromEntries(Object.entries({ complexity: 'routine', risk: 'routine', levelOfEffort: 'routine', ...levels }).map(([key, level]) => [key, entry(level)])),
  };
}

/** The intent and a defined result of a test strategy with `required` required and `recommended` recommended cases. */
function strategyPayload(required: number, recommended = 0): { intent: Json; result: Json } {
  const cases = Array.from({ length: required + recommended }, (_value, index) => ({
    id: `TC-${padded(index + 1)}`,
    title: `Case ${index + 1}`,
    type: 'unit',
    requirementLevel: index < required ? 'required' : 'recommended',
    purpose: 'Fixture.',
    procedure: { executionMode: 'executable', target: 'fixture', steps: ['Run it.'] },
    expectedOutcome: 'It passes.',
    passCriteria: 'It passes.',
    evidenceTier: 'unit',
    fixtureRefs: [],
    limitations: [],
  }));
  return {
    intent: {
      summary: 'Fixture strategy.',
      inputs: [{ id: 'INPUT-001', kind: 'requirement', ref: '#requirement/REQ-001', purpose: 'Fixture.', required: true }],
      requirements: [{ id: 'REQ-001', kind: 'requirement', statement: 'Fixture.', inputRefs: ['INPUT-001'], required: true }],
      invariants: [{ id: 'INV-001', statement: 'Fixture.', inputRefs: ['INPUT-001'], required: true }],
      objectives: [{ id: 'OBJ-001', statement: 'Fixture.', inputRefs: ['INPUT-001'], requirementRefs: ['REQ-001'], invariantRefs: ['INV-001'] }],
      nonGoals: [],
    },
    result: {
      status: 'defined',
      testCases: cases,
      fixtures: [],
      coverage: [{ id: 'COV-001', requirementRefs: ['REQ-001'], invariantRefs: ['INV-001'], objectiveRefs: ['OBJ-001'], testCaseRefs: cases.map((entry) => entry.id), rationale: 'Fixture.' }],
      minimumRequiredTestCaseRefs: [cases[0]!.id],
      recommendedTestCaseRefs: [],
      evidenceLimitations: ['Fixture.'],
    },
  };
}

/** A task record of work item `id` as [repository-relative path, content]. */
function taskRecord(id: string, task: FixtureTask): [string, string] {
  const envelope = fixtureTaskEnvelope(id, task);
  return [`${ITEMS}/${id}/steps/${id}-${task.orderKey}-${task.taskType}.yaml`, YAML.stringify(envelope)];
}

interface StrategyOptions {
  readonly status?: string;
  readonly orderKey?: string;
  readonly required?: number;
  readonly recommended?: number;
  /** Replaces the result; null for a task without one. */
  readonly result?: Json | null;
}

/** A test-strategy task record of task-test-strategy/v1, `defined` with one case by default. */
function strategy(id: string, options: StrategyOptions = {}): [string, string] {
  const payload = strategyPayload(options.required ?? 1, options.recommended ?? 0);
  return taskRecord(id, {
    orderKey: options.orderKey ?? '10000000',
    taskType: 'test-strategy',
    status: options.status ?? 'defined',
    intent: payload.intent,
    result: options.result === undefined ? payload.result : options.result,
  });
}

const implementationTask = (id: string, status = 'planned', orderKey = '20000000'): [string, string] => taskRecord(id, { orderKey, taskType: 'implementation', status, result: null });
const round = (id: string, number: number, verdict = 'revise', extra: Json = {}): [string, string] => [
  itemPath(id, `strategy-review/round-${number}.json`), json({ workItemId: id, round: number, commit: '0'.repeat(40), verdict, findings: [], ...extra }),
];
const workItemFile = (value: Json): [string, string] => [itemPath(value.workItemId as string, 'work-item.json'), json(value)];
const scoreFile = (value: Json): [string, string] => [itemPath(value.workItemId as string, 'work-item-score.json'), json(value)];
const requestFile = (id: string, title: string, body: string, extra = ''): [string, string] => [
  itemPath(id, 'work-item-request.md'), `---\ntitle: ${title}\npriority: high\n${extra}---\n${body}`,
];

/** Writes `files` in the checkout at `root` and commits every change. */
async function commit(root: string, files: ReadonlyArray<readonly [string, string]>, message = 'records'): Promise<void> {
  for (const [path, content] of files) await write(root, path, content);
  await commitAll(root, message);
}

/** Replaces the whole directory of work item `id` with `files` and commits. */
async function replaceItem(root: string, id: string, files: ReadonlyArray<readonly [string, string]>): Promise<void> {
  await rm(join(root, ITEMS, id), { recursive: true, force: true });
  await commit(root, files, 'replace records');
}

/** Creates `branch` from the current commit, commits `files` there and returns to `from`. */
async function onBranch(root: string, branch: string, files: ReadonlyArray<readonly [string, string]>, from = 'master'): Promise<void> {
  await git(root, ['switch', '--quiet', '-c', branch, from]);
  await commit(root, files, branch);
  await git(root, ['switch', '--quiet', from]);
}

// ---------------------------------------------------------------------------------------------------------------------
// FIX-STATE-AND-CONFIGURATION

function configuration(planner: Json = {}, extra: Json = {}): Json {
  return { ...structuredClone(defaults), ...extra, planner: { ...(defaults.planner as Json), ...planner } };
}

function build(root: string, workItemId: string, stage: string, extra: Partial<BuildModelSelectionContextOptions> = {}): ModelSelectionContextResult {
  return buildModelSelectionContext({ repository: root, workItemId, stage, round: 1, itemState: {}, configuration: configuration(), policyCommit: null, ...extra });
}

function contextOf(result: ModelSelectionContextResult): Json {
  if (!result.ok) throw new Error(`refused: ${result.diagnostic.message}`);
  return result.context as unknown as Json;
}

function diagnosticOf(result: ModelSelectionContextResult): Json {
  if (result.ok) throw new Error(`built a context for ${result.context.stage}`);
  expect(result).not.toHaveProperty('context');
  return result.diagnostic as unknown as Json;
}

const counts = (planning: Json): Array<number | null> => [planning.requirements.count, planning.acceptanceCriteria.count, planning.testCases.count, planning.tasks.count, planning.strategyRounds.count];

describe('WI-0333 the stage context is built from one pinned source commit', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0333-10000000_TC-PINNED-SOURCE
  it('WI-0333-10000000_TC-PINNED-SOURCE reads the planning branch for planner stages and the primary branch for implementer stages, holds a pinned commit and ignores every other copy', async () => {
    const root = await repository();
    const [a, b, c] = ['WI-0001', 'WI-0002', 'WI-0003'] as const;
    const masterB = [workItemFile(record(b, { title: 'B master', criteria: [1, 1] })), scoreFile(score(b, 'master')), strategy(b, { required: 2 }), implementationTask(b), round(b, 1, 'accept')];
    await commit(root, [requestFile(a, 'A master', 'A request on master\n'), scoreFile(score(a, 'master')), requestFile(c, 'C request', 'C request body\n'), ...masterB]);
    await onBranch(root, `${a}-planning`, [
      workItemFile(record(a, { title: 'A planning', criteria: [2, 3] })), scoreFile(score(a, 'planning')), strategy(a, { required: 4 }), implementationTask(a), round(a, 1),
    ]);
    const otherB = (label: string, cases: number): Array<[string, string]> => [
      workItemFile(record(b, { title: `B ${label}`, criteria: [3, 3, 3] })), scoreFile(score(b, label)), strategy(b, { required: cases }),
      implementationTask(b), implementationTask(b, 'planned', '21000000'), round(b, 2),
    ];
    await onBranch(root, `${b}-planning`, otherB('planning', 5));
    // The main checkout stays on B's context branch with staged and unstaged changes to A's and B's records.
    await git(root, ['switch', '--quiet', '-c', `${b}-branch`]);
    await commit(root, otherB('context', 6), 'context branch');
    for (const [id, label] of [[a, 'index'], [b, 'index']] as const) {
      await write(root, itemPath(id, 'work-item.json'), json(record(id, { title: `${id} ${label}` })));
      await git(root, ['add', '--', itemPath(id, 'work-item.json')]);
      await write(root, itemPath(id, 'work-item.json'), json(record(id, { title: `${id} working tree` })));
      await write(root, itemPath(id, 'work-item-score.json'), json(score(id, 'working tree')));
    }

    const planningA = contextOf(build(root, a, 'plan-revise'));
    expect(planningA.source).toEqual({ ref: `refs/heads/${a}-planning`, commit: await tip(root, `${a}-planning`) });
    expect(planningA.workItem).toEqual({ id: a, title: 'A planning', status: 'planned', priority: null, request: 'A planning request\n' });
    expect(planningA.score.scores.complexity.rationale).toBe('planning');
    expect(counts(planningA.planning)).toEqual([2, 5, 4, 2, 1]);

    const masterTip = await tip(root, 'master');
    const planningC = contextOf(build(root, c, 'plan'));
    expect(planningC.source).toEqual({ ref: 'refs/heads/master', commit: masterTip });
    expect(planningC.workItem).toEqual({ id: c, title: 'C request', status: 'written', priority: 'high', request: 'C request body\n' });
    expect(planningC.branches).toEqual({ primary: 'master', planning: `${c}-planning` });

    for (const stage of ['implement', 'rework', 'resume']) {
      const context = contextOf(build(root, b, stage));
      expect(context.source, stage).toEqual({ ref: 'refs/heads/master', commit: masterTip });
      expect(context.branches, stage).toEqual({ primary: 'master', planning: null });
      expect(context.workItem.title, stage).toBe('B master');
      expect(context.score.scores.complexity.rationale, stage).toBe('master');
      expect(counts(context.planning), stage).toEqual([2, 2, 2, 2, 1]);
    }

    // A pinned commit holds while master moves; without a pin the new tip is read.
    const builtIn = resolveModelPolicy({ repository: root, environment: { SDLC_HOME: join(home, '.sdlc') }, homeDirectory: home });
    const pinned = contextOf(build(root, b, 'implement', { sourceCommit: masterTip }));
    const master = join(await temporaryDirectory(), 'master');
    await git(root, ['worktree', 'add', '--quiet', master, 'master']);
    await commit(master, [workItemFile(record(b, { title: 'B later', criteria: [1] }))], 'later');
    expect(contextOf(build(root, b, 'implement', { sourceCommit: masterTip }))).toEqual(pinned);
    const unpinned = contextOf(build(root, b, 'implement'));
    expect(unpinned.workItem.title).toBe('B later');
    expect(unpinned.source.commit).toBe(await tip(root, 'master'));
    expect(unpinned.source.commit).not.toBe(masterTip);

    // The policy commit is the one the resolver names.
    const policyText = `---\n${YAML.stringify(builtInModelPolicy('opus'))}---\nPolicy.\n`;
    await commit(master, [['.sdlc/model-policy.md', policyText]], 'policy');
    const committed = resolveModelPolicy({ repository: root, environment: { SDLC_HOME: join(home, '.sdlc') }, homeDirectory: home });
    if (!committed.ok || !builtIn.ok) throw new Error('the policy was not resolved');
    expect(committed.commit).toBe(await tip(root, 'master'));
    expect(contextOf(build(root, b, 'implement', { policyCommit: committed.commit })).policyCommit).toBe(committed.commit);
    expect(builtIn.source).toBe('built-in');
    expect(contextOf(build(root, b, 'implement', { policyCommit: builtIn.commit })).policyCommit).toBeNull();
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-SCORE-AND-ABSENCE
  it('WI-0333-10000000_TC-SCORE-AND-ABSENCE keeps the full score apart from the planner ratings, gives null for what is missing and keeps zeros and false', async () => {
    const root = await repository();
    const committed = score('WI-0001', 'Because.', { complexity: 'high', risk: 'moderate', levelOfEffort: 'routine', securityImpact: 'moderate' });
    await commit(root, [
      workItemFile(record('WI-0001', { complexity: complexity('routine') })), scoreFile(committed),
      workItemFile(record('WI-0002')),
      requestFile('WI-0003', 'Request only', 'Body.\n'),
      workItemFile(record('WI-0004')), scoreFile(score('WI-0004', 'Because.', { complexity: 'high' })),
    ]);
    await onBranch(root, 'WI-0003-planning', [[itemPath('WI-0003', 'notes.md'), 'planning\n']]);

    const rated = contextOf(build(root, 'WI-0001', 'implement'));
    expect(rated.score).toEqual(committed);
    expect(Object.keys(rated.score.scores).sort()).toEqual(['complexity', 'levelOfEffort', 'risk', 'securityImpact']);
    expect(rated.score.scores).not.toHaveProperty('dataMigration');
    expect(rated.planning.complexity).toEqual({ planning: 'routine', implementation: 'moderate', testing: 'high' });
    expect(rated.planning.tasks.count).toBe(0);
    expect(rated.planning.strategyRounds.count).toBe(0);

    const unrated = contextOf(build(root, 'WI-0002', 'implement'));
    expect(unrated.score).toBeNull();
    expect(unrated.planning.complexity).toEqual({ planning: null, implementation: null, testing: null });

    // A score never fills a planner rating that work-item.json does not have.
    const scoredOnly = contextOf(build(root, 'WI-0004', 'implement'));
    expect(scoredOnly.score.scores.complexity.level).toBe('high');
    expect(scoredOnly.planning.complexity).toEqual({ planning: null, implementation: null, testing: null });

    const requested = contextOf(build(root, 'WI-0003', 'plan', { itemState: {} }));
    expect(requested.source.ref).toBe('refs/heads/WI-0003-planning');
    expect(requested.score).toBeNull();
    expect(requested.planning.complexity).toEqual({ planning: null, implementation: null, testing: null });
    for (const key of ['requirements', 'acceptanceCriteria', 'testCases', 'tasks']) expect(requested.planning[key], key).toEqual({ count: null, source: null });
    expect(requested.planning.upgraded).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-MALFORMED-REFUSED
  it('WI-0333-10000000_TC-MALFORMED-REFUSED refuses malformed and foreign records with a stable diagnostic and no context', async () => {
    const root = await repository();
    const id = 'WI-0001';
    await git(root, ['switch', '--quiet', '-c', `${id}-planning`]);
    const incomplete = score(id, 'r');
    delete (incomplete.scores as Json).levelOfEffort;
    const invalidRecord = record(id);
    delete invalidRecord.objective;
    const defects: ReadonlyArray<{ readonly name: string; readonly files: Array<[string, string]>; readonly record: string; readonly stage: string }> = [
      { name: 'score not JSON', files: [workItemFile(record(id)), [itemPath(id, 'work-item-score.json'), '{ not json']], record: 'work-item-score.json', stage: 'plan-revise' },
      { name: 'score without levelOfEffort', files: [workItemFile(record(id)), scoreFile(incomplete)], record: 'work-item-score.json', stage: 'plan-revise' },
      { name: 'score of another item', files: [workItemFile(record(id)), [itemPath(id, 'work-item-score.json'), json(score('WI-0009', 'r'))]], record: 'work-item-score.json', stage: 'plan-revise' },
      { name: 'invalid work-item.json', files: [workItemFile(invalidRecord)], record: 'work-item.json', stage: 'plan-revise' },
      { name: 'unclosed request', files: [[itemPath(id, 'work-item-request.md'), '---\ntitle: Open\npriority: high\n\nBody.\n']], record: 'work-item-request.md', stage: 'plan' },
    ];
    for (const defect of defects) {
      await replaceItem(root, id, defect.files);
      const commitId = await tip(root, `${id}-planning`);
      const first = diagnosticOf(build(root, id, defect.stage));
      const second = diagnosticOf(build(root, id, defect.stage));
      expect(typeof first.code, defect.name).toBe('string');
      expect(first, defect.name).toMatchObject({ code: 'malformed-record', stage: defect.stage, workItemId: id, paths: [itemPath(id, defect.record)], commit: commitId });
      expect(second, defect.name).toEqual(first);
    }
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-CONTEXT-SHAPE
  it('WI-0333-10000000_TC-CONTEXT-SHAPE gives a context of the closed schema with only the documented configuration projection', async () => {
    const root = await repository();
    const id = 'WI-0001';
    await commit(root, [
      workItemFile(record(id, { complexity: complexity('routine'), priority: 'low' })), scoreFile(score(id, 'r', { securityImpact: 'high' })),
      strategy(id), implementationTask(id), round(id, 1, 'accept'),
    ]);
    const sentinels = configuration({ model: 'haiku', upgradeModel: 'fable', upgradeAfterFailedRounds: 4 }, {
      gates: ['SENTINEL-GATE'], commitTrailer: 'SENTINEL-TRAILER', caps: { ...(defaults.caps as Json), planner: 987654 }, sdlcSourceRepository: '/SENTINEL-SOURCE',
    });
    const stages = ['plan', 'plan-revise', 'implement', 'rework', 'resume'] as const;
    let full: Json = {};
    for (const [index, stage] of stages.entries()) {
      const context = contextOf(build(root, id, stage, { round: index, configuration: sentinels }));
      expect(await validateAgainstSchema(CONTEXT_SCHEMA_PATH, context), stage).toEqual([]);
      expect(context.schema).toBe(CONTEXT_SCHEMA);
      expect(context.role, stage).toBe(stage.startsWith('plan') ? 'planner' : 'implementer');
      expect(context.stage).toBe(stage);
      expect(context.round).toBe(index);
      expect(context.configuration).toEqual({ modelAliases: ['sonnet', 'opus', 'haiku', 'fable'], planner: { model: 'haiku', upgradeModel: 'fable', upgradeAfterFailedRounds: 4 } });
      expect(JSON.parse(JSON.stringify(context))).toStrictEqual(context);
      const text = JSON.stringify(context);
      for (const forbidden of ['SENTINEL', '987654', root, home]) expect(text, `${stage}: ${forbidden}`).not.toContain(forbidden);
      full = context;
    }

    const schema = JSON.parse(await readFile(join(checkout, 'schemas', CONTEXT_SCHEMA_PATH), 'utf8')) as Json;
    expect(schema.examples.length).toBeGreaterThanOrEqual(2);
    for (const example of schema.examples as Json[]) expect(await validateAgainstSchema(CONTEXT_SCHEMA_PATH, example), String(example.stage)).toEqual([]);
    const objects = ['', 'workItem', 'branches', 'source', 'configuration', 'configuration.planner', 'planning', 'planning.complexity', 'planning.strategyRounds', 'planning.requirements.source', 'score', 'score.scores.complexity'];
    for (const path of objects) {
      const variant = structuredClone(full);
      const target = path.split('.').filter(Boolean).reduce((value: Json, key) => value[key] as Json, variant);
      target.unexpected = 'x';
      expect((await validateAgainstSchema(CONTEXT_SCHEMA_PATH, variant)).length, `added property in "${path}"`).toBeGreaterThan(0);
    }

    for (const invalid of [build(root, id, 'review'), build(root, id, 'implement', { round: -1 }), build(root, id, 'implement', { round: 1.5 })]) {
      expect(diagnosticOf(invalid).code).toBe('invalid-input');
    }
  });
});

describe('WI-0333 the counts are canonical', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0333-10000000_TC-REQUIREMENT-COUNTS
  it('WI-0333-10000000_TC-REQUIREMENT-COUNTS counts requirements and acceptance criteria with their provenance and refuses duplicates and non-arrays', async () => {
    const root = await repository();
    const id = 'WI-0001';
    const valid = record(id, { criteria: [1, 4, 2] });
    await commit(root, [workItemFile(valid)]);
    const context = contextOf(build(root, id, 'implement'));
    const source = { paths: [itemPath(id, 'work-item.json')], schema: WORK_ITEM_SCHEMA(4), commit: await tip(root, 'master') };
    expect(context.planning.requirements).toEqual({ count: 3, source });
    expect(context.planning.acceptanceCriteria).toEqual({ count: 7, source });

    const variants: ReadonlyArray<readonly [string, (value: Json) => void]> = [
      ['a requirement ID twice', (value) => { value.requirements.items[1].id = value.requirements.items[0].id; }],
      ['a criterion ID twice', (value) => { value.requirements.items[2].acceptanceCriteria[0].id = value.requirements.items[1].acceptanceCriteria[0].id; }],
      ['requirements.items as an object', (value) => { value.requirements.items = { first: value.requirements.items[0] }; }],
      ['acceptanceCriteria as a string', (value) => { value.requirements.items[0].acceptanceCriteria = 'one'; }],
    ];
    for (const [name, change] of variants) {
      const variant = structuredClone(valid);
      change(variant);
      await commit(root, [workItemFile(variant)], name);
      expect(diagnosticOf(build(root, id, 'implement')), name).toMatchObject({ code: 'malformed-record', paths: [itemPath(id, 'work-item.json')] });
    }
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-TEST-CASE-COUNT
  it('WI-0333-10000000_TC-TEST-CASE-COUNT counts every case of the one current finished strategy, gives null otherwise and refuses ambiguity', async () => {
    const root = await repository();
    const id = 'WI-0001';
    const item = workItemFile(record(id));
    const superseded = strategy(id, { status: 'superseded', orderKey: '11000000', required: 20 });
    const current = (options: StrategyOptions = {}): [string, string] => strategy(id, { required: 5, recommended: 3, ...options });
    const testCases = async (files: Array<[string, string]>): Promise<ModelSelectionContextResult> => {
      await replaceItem(root, id, [item, ...files]);
      return build(root, id, 'implement');
    };
    for (const status of ['defined', 'awaiting-review', 'complete']) {
      const context = contextOf(await testCases([current({ status }), superseded]));
      expect(context.planning.testCases, status).toEqual({ count: 8, source: { paths: [current()[0]], schema: STRATEGY_V1, commit: await tip(root, 'master') } });
    }
    const blocked = { ...strategyPayload(5, 3).result, status: 'blocked' };
    const unfinished: ReadonlyArray<readonly [string, Array<[string, string]>]> = [
      ['planned', [current({ status: 'planned', result: null }), superseded]],
      ...['active', 'blocked', 'deferred'].map((status) => [status, [current({ status }), superseded]] as const),
      ['a blocked result', [current({ result: blocked }), superseded]],
      ['only a superseded strategy', [superseded]],
      ['no strategy', []],
    ];
    for (const [name, files] of unfinished) {
      expect(contextOf(await testCases([...files])).planning.testCases, name).toEqual({ count: null, source: null });
    }

    const second = current({ orderKey: '12000000', status: 'planned', result: null });
    expect(diagnosticOf(await testCases([current(), second]))).toMatchObject({ code: 'ambiguous-record', paths: [current()[0], second[0]] });
    const duplicated = strategyPayload(2).result;
    (duplicated.testCases as Json[])[1]!.id = (duplicated.testCases as Json[])[0]!.id;
    expect(diagnosticOf(await testCases([current({ result: duplicated })]))).toMatchObject({ code: 'malformed-record', paths: [current()[0]] });
    expect(diagnosticOf(await testCases([current({ result: { status: 'defined' } })]))).toMatchObject({ code: 'malformed-record', paths: [current()[0]] });
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-SMALL-PLAN-BOUNDARY
  it('WI-0333-10000000_TC-SMALL-PLAN-BOUNDARY gives the exact tier, requirement and test-case values at the small-plan boundary', async () => {
    const root = await repository();
    const id = 'WI-0001';
    await commit(root, [requestFile(id, 'Small', 'Body.\n')]);
    await git(root, ['switch', '--quiet', '-c', `${id}-planning`]);
    const plan = (requirements: number, required: number, recommended: number): Array<[string, string]> => [
      workItemFile(record(id, { criteria: Array.from({ length: requirements }, () => 1), complexity: complexity('routine') })),
      strategy(id, { required, recommended }),
    ];
    const itemState = { planning: { status: 'drafting', tier: 'routine' } };
    const leaves = (context: Json): unknown[] => [context.planning.tier, context.planning.complexity.planning, context.planning.requirements.count, context.planning.testCases.count];
    for (const [requirements, required, recommended] of [[3, 6, 2], [4, 6, 2], [3, 7, 2]] as const) {
      await replaceItem(root, id, plan(requirements, required, recommended));
      expect(leaves(contextOf(build(root, id, 'plan-revise', { itemState })))).toEqual(['routine', 'routine', requirements, required + recommended]);
    }
    await git(root, ['switch', '--quiet', 'master']);
    await commit(root, plan(3, 6, 2), 'land the plan');
    expect(leaves(contextOf(build(root, id, 'implement', { itemState })))).toEqual([null, 'routine', 3, 8]);
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-TASKS-AND-ROUNDS
  it('WI-0333-10000000_TC-TASKS-AND-ROUNDS counts this item\'s current task and round records and refuses duplicates and foreign records', async () => {
    const root = await repository();
    const [id, other] = ['WI-0001', 'WI-0002'] as const;
    const tasks = [strategy(id), implementationTask(id), implementationTask(id, 'planned', '30000000'), implementationTask(id, 'superseded', '40000000')];
    const rounds = [round(id, 1), round(id, 2), round(id, 3, 'accept')];
    const files: Array<[string, string]> = [workItemFile(record(id)), ...tasks, ...rounds];
    await commit(root, [...files, workItemFile(record(other)), strategy(other), implementationTask(other), round(other, 1)]);
    const context = contextOf(build(root, id, 'implement'));
    const commitId = await tip(root, 'master');
    expect(context.planning.tasks).toEqual({ count: 3, source: { paths: tasks.slice(0, 3).map(([path]) => path), schema: ENVELOPE_SCHEMA, commit: commitId } });
    expect(context.planning.strategyRounds).toEqual({ count: 3, source: { paths: rounds.map(([path]) => path), schema: null, commit: commitId }, declinedRounds: null });

    const repeated: [string, string] = [itemPath(id, `steps/${id}-50000000-repeated.yaml`), implementationTask(id)[1]];
    const foreign: [string, string] = [itemPath(id, `steps/${id}-50000000-foreign.yaml`), implementationTask(other, 'planned', '50000000')[1]];
    const defects: ReadonlyArray<readonly [string, [string, string], string, string[]]> = [
      ['a repeated taskUid', repeated, 'ambiguous-record', [implementationTask(id)[0], repeated[0]]],
      ['a task of another item', foreign, 'malformed-record', [foreign[0]]],
      ['a second round 2', [itemPath(id, 'strategy-review/round-02.json'), round(id, 2)[1]], 'ambiguous-record', [itemPath(id, 'strategy-review/round-02.json'), round(id, 2)[0]]],
      ['a round that is not JSON', [round(id, 4)[0], 'not json'], 'malformed-record', [round(id, 4)[0]]],
      ['a round with another number', [round(id, 3)[0], round(id, 4)[1]], 'malformed-record', [round(id, 3)[0]]],
      ['a round of another item', [round(id, 3)[0], round(other, 3)[1]], 'malformed-record', [round(id, 3)[0]]],
    ];
    for (const [name, file, code, paths] of defects) {
      await replaceItem(root, id, [...files, file]);
      expect(diagnosticOf(build(root, id, 'implement')), name).toMatchObject({ code, paths });
    }
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-TIER-AND-UPGRADE
  it('WI-0333-10000000_TC-TIER-AND-UPGRADE follows the planner determination of tier, declined rounds and upgrade, null for implementer starts', async () => {
    const root = await repository();
    const id = 'WI-0001';
    await commit(root, [requestFile(id, 'Tiered', 'Body.\n')]);
    const upgradeRequested = contextOf(build(root, id, 'plan', { itemState: { planning: { status: 'upgrade-requested', tier: 'high', upgraded: true } } })).planning;
    expect([upgradeRequested.tier, upgradeRequested.upgraded]).toEqual(['high', true]);
    const fresh = contextOf(build(root, id, 'plan', { itemState: {} })).planning;
    expect([fresh.tier, fresh.upgraded, fresh.strategyRounds.declinedRounds]).toEqual([null, false, []]);

    await git(root, ['switch', '--quiet', '-c', `${id}-planning`]);
    await commit(root, [workItemFile(record(id)), round(id, 1, 'accept'), round(id, 2, 'revise')]);
    const threshold = (value: number): Partial<BuildModelSelectionContextOptions> => ({ configuration: configuration({ upgradeAfterFailedRounds: value }), itemState: { planning: { status: 'drafting' } } });
    expect(contextOf(build(root, id, 'plan-revise', { round: 3, ...threshold(2) })).planning.upgraded).toBe(true);
    expect(contextOf(build(root, id, 'plan-revise', { round: 3, ...threshold(3) })).planning.upgraded).toBe(false);
    expect(contextOf(build(root, id, 'plan', threshold(2))).planning.upgraded).toBe(false);
    await commit(root, [round(id, 3, 'accept')]);
    expect(contextOf(build(root, id, 'plan-revise', threshold(1))).planning.upgraded).toBe(false);
    const declined = contextOf(build(root, id, 'plan-revise', { itemState: { planning: { status: 'findings-declined', round: 2 } } })).planning;
    expect(declined.strategyRounds.declinedRounds).toEqual([2]);

    await git(root, ['switch', '--quiet', 'master']);
    await git(root, ['merge', '--quiet', '--no-ff', '-m', 'land', `${id}-planning`]);
    for (const stage of ['implement', 'rework', 'resume']) {
      const planning = contextOf(build(root, id, stage, { itemState: { planning: { status: 'findings-declined', round: 1, tier: 'high', upgraded: true } } })).planning;
      expect([planning.tier, planning.strategyRounds.declinedRounds, planning.upgraded], stage).toEqual([null, null, null]);
    }
  });
});

describe('WI-0333 record versions and the other refusals', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0333-10000000_TC-SCHEMA-VERSIONS
  it('WI-0333-10000000_TC-SCHEMA-VERSIONS validates each record against the schema version it names and refuses an unregistered one', async () => {
    const root = await repository();
    const id = 'WI-0001';
    const id2 = (version: 2 | 3): Array<[string, string]> => [workItemFile(record(id, { version }))];
    for (const version of [2, 3] as const) {
      await replaceItem(root, id, id2(version));
      expect(contextOf(build(root, id, 'implement')).planning.requirements.source.schema, `work-item/v${version}`).toBe(WORK_ITEM_SCHEMA(version));
    }
    // work-item/v4 refers to the reference/v1 schema; task-test-strategy/v2 refers to schemas/common/v1 by relative path.
    const dependency = 'sdlc://repo/local%2Fother/WI-0002#work-item.json%23work-item/WI-0002';
    const example = (JSON.parse(await readFile(join(checkout, 'schemas/sdlc-task-test-strategy/v2/sdlc-task-test-strategy.schema.json'), 'utf8')) as Json).examples[0] as Json;
    const envelope = fixtureTaskEnvelope(id, { orderKey: '10000000', taskType: 'test-strategy', status: example.status as string, intent: example.intent as Json, result: example.result as Json });
    (envelope.task as Json).taskSchema = STRATEGY_V2;
    const second: [string, string] = [itemPath(id, `steps/${id}-10000000-test-strategy.yaml`), YAML.stringify(envelope)];
    await replaceItem(root, id, [workItemFile(record(id, { extra: { dependsOn: [dependency] } })), second]);
    const context = contextOf(build(root, id, 'implement'));
    expect(context.planning.testCases).toEqual({ count: (example.result as Json).testCases.length, source: { paths: [second[0]], schema: STRATEGY_V2, commit: await tip(root, 'master') } });

    const unknown = 'https://schemas.handschuh.dev/sdlc/unknown/v9';
    const unknownStrategy = structuredClone(envelope) as Json;
    unknownStrategy.task.taskSchema = unknown;
    const variants: ReadonlyArray<readonly [string, Array<[string, string]>, string]> = [
      ['work item', [workItemFile(record(id, { extra: { schema: unknown } }))], 'work-item.json'],
      ['score', [workItemFile(record(id)), scoreFile({ ...score(id, 'r'), schema: unknown })], 'work-item-score.json'],
      ['test strategy', [workItemFile(record(id)), [second[0], YAML.stringify(unknownStrategy)]], `steps/${id}-10000000-test-strategy.yaml`],
    ];
    for (const [name, files, path] of variants) {
      await replaceItem(root, id, files);
      expect(diagnosticOf(build(root, id, 'implement')), name).toMatchObject({ code: 'malformed-record', paths: [itemPath(id, path)] });
    }
  });

  // SDLC-TEST-CASE: WI-0333-10000000_TC-OTHER-REFUSALS
  it('WI-0333-10000000_TC-OTHER-REFUSALS refuses a missing record, inputs and item-state values that are not valid, and records that are not the item\'s regular files', async () => {
    const root = await repository();
    const id = 'WI-0001';
    expect(diagnosticOf(build(root, id, 'plan'))).toMatchObject({ code: 'missing-record', paths: [itemPath(id, 'work-item.json'), itemPath(id, 'work-item-request.md')] });
    await commit(root, [requestFile(id, 'Refusals', 'Body.\n')]);
    const inputs: ReadonlyArray<readonly [string, Partial<BuildModelSelectionContextOptions>]> = [
      ['an unknown pinned commit', { sourceCommit: '0'.repeat(40) }],
      ['a pinned branch name', { sourceCommit: 'master' }],
      ['a policy commit that is no commit ID', { policyCommit: 'master' }],
      ['a work item ID that is no ID', { workItemId: '../WI-0001' }],
    ];
    for (const [name, extra] of inputs) expect(diagnosticOf(build(root, id, 'plan', extra)).code, name).toBe('invalid-input');
    for (const [name, planning] of [['a tier that is no level', { tier: 'large' }], ['a declined status without a round', { status: 'findings-declined' }]] as const) {
      expect(diagnosticOf(build(root, id, 'plan', { itemState: { planning } })), name).toMatchObject({ code: 'malformed-record', paths: [] });
    }

    // Requests that the request parser throws on rather than declines.
    for (const [name, title] of [['an unresolved alias', '*nope'], ['an alias bomb', 't\nworkItemOverrides:\n  a: &a [x, x, x, x, x, x, x, x, x]\n  b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]\n  c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]\n  d: [*c, *c, *c, *c, *c, *c, *c, *c, *c]']] as const) {
      await commit(root, [requestFile(id, title, 'Body.\n')], name);
      expect(diagnosticOf(build(root, id, 'plan')), name).toMatchObject({ code: 'malformed-record', paths: [itemPath(id, 'work-item-request.md')] });
    }

    // A task record whose YAML refers to itself has no JSON value.
    const cyclic: [string, string] = [itemPath(id, `steps/${id}-90000000-cyclic.yaml`), `${implementationTask(id, 'planned', '90000000')[1]}extension: &self\n  again: *self\n`];
    await replaceItem(root, id, [workItemFile(record(id)), cyclic]);
    expect(diagnosticOf(build(root, id, 'implement'))).toMatchObject({ code: 'malformed-record', paths: [cyclic[0]] });

    // A work-item.json that names another work item, then one that is a symbolic link to a valid record.
    await replaceItem(root, id, [[itemPath(id, 'work-item.json'), json(record('WI-0002'))], [itemPath(id, 'other.json'), json(record(id))]]);
    expect(diagnosticOf(build(root, id, 'implement'))).toMatchObject({ code: 'malformed-record', paths: [itemPath(id, 'work-item.json')] });

    await rm(join(root, itemPath(id, 'work-item.json')));
    await mkdir(join(root, ITEMS, id), { recursive: true });
    await symlink('other.json', join(root, itemPath(id, 'work-item.json')));
    await commitAll(root, 'symbolic link');
    expect(diagnosticOf(build(root, id, 'implement'))).toMatchObject({ code: 'malformed-record', paths: [itemPath(id, 'work-item.json')] });
  });
});
