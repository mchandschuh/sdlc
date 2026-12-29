/**
 * Tests of WI-0334, the evaluator of the model policy: `evaluateModelPolicy`, `applyModelFunctionResult` and
 * `modelPolicyDiagnostics` of src/core/model-policy-evaluator.ts, and the built-in policy against the unchanged dispatch.
 * The contexts and policies are built in memory (FIX-HAND-CONTEXTS), or come from temporary Git repositories with a
 * temporary HOME and sdlc home (FIX-GOLDEN-REPOSITORY). Nothing reads this repository's own `.docs` data or orchestrator
 * state, the user's HOME, configuration or sdlc home, or the network, and no agent runs.
 */
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/main.js';
import {
  applyModelFunctionResult, evaluateModelPolicy, modelPolicyDiagnostics, type ModelPolicyDecision,
} from '../../src/core/model-policy-evaluator.js';
import { MODEL_POLICY_SCHEMA, resolveModelPolicy, type ModelPolicy, type ModelPolicyResolution, type ModelPolicyRole } from '../../src/core/model-policy.js';
import { buildModelSelectionContext, type ModelSelectionContext, type ModelSelectionContextResult } from '../../src/core/model-selection-context.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  childEnvironment, cleanupTemporaryDirectories, commitAll, git, ITEMS, runStateScript, scripts, task, trackTemporaryDirectory, write,
} from '../support/claude-entry-dispatch.js';
import { commitFile, createLayerFixture, put, removeLayerFixtures, type LayerFixture } from '../support/configuration-layers.js';
import YAML from 'yaml';

const TIMEOUT = 300_000;
const SCORE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-score/v1';
const checkout = resolve(import.meta.dirname, '..', '..');

type Json = Record<string, any>;

const savedEnvironment: Record<string, string | undefined> = {};
let home = '';
let defaults: Json = {};

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0334-home-')));
  for (const key of ['HOME', 'SDLC_HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  process.env.SDLC_HOME = join(home, '.sdlc');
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

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTemporaryDirectories();
  await removeLayerFixtures();
});

// ---------------------------------------------------------------------------------------------------------------------
// FIX-GOLDEN-REPOSITORY

async function temporaryDirectory(): Promise<string> {
  return trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0334-'))));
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
const itemPath = (id: string, name: string): string => `${ITEMS}/${id}/${name}`;

/** Commits `files` on `branch`, created at master when it does not exist, and returns to master; the new tip. */
async function commitOn(root: string, branch: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  const exists = (await git(root, ['branch', '--list', branch])) !== '';
  await git(root, exists ? ['switch', '--quiet', branch] : ['switch', '--quiet', '-c', branch, 'master']);
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await commitAll(root, message);
  const tip = await git(root, ['rev-parse', 'HEAD']);
  await git(root, ['switch', '--quiet', 'master']);
  return tip;
}

/** A work-item.json that validates against work-item/v4, as the context builder requires. */
function record(id: string, status = 'planned'): Json {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4',
    workItemId: id,
    status,
    title: `${id} title`,
    objective: 'Fixture objective.',
    repository: { root: '/fixture/repository', authority: 'local' },
    context: { mergeTarget: { branch: 'master' }, branch: { name: `${id}-branch`, created: false, rationale: 'Fixture.' } },
    request: { source: 'conversation', text: `${id} request\n`, sha256: '0'.repeat(64) },
    scope: [{ name: 'fixture', description: 'Fixture scope.', reason: 'Fixture.' }],
    nonGoals: [],
    requirements: { items: [{ id: `${id}_REQ_001`, name: 'fixture', description: 'Fixture requirement.', reason: 'Fixture.', acceptanceCriteria: [{ id: `${id}_REQ_001_AC_001`, description: 'Fixture criterion.' }] }] },
    stepsPath: `${ITEMS}/${id}/steps/`,
    versionSuggestion: { impact: 'minor', rationale: 'Fixture.', disclaimer: 'Fixture.' },
  };
}

interface Levels {
  readonly complexity: string;
  readonly levelOfEffort: string;
  readonly risk: string;
}

/** The four ratings of the rows; `none` is a work item without a score record. */
const RATINGS: Readonly<Record<'routine' | 'moderate-effort' | 'high-risk' | 'none', Levels | null>> = {
  routine: { complexity: 'routine', levelOfEffort: 'routine', risk: 'routine' },
  'moderate-effort': { complexity: 'routine', levelOfEffort: 'moderate', risk: 'routine' },
  'high-risk': { complexity: 'routine', levelOfEffort: 'routine', risk: 'high' },
  none: null,
};
type Rating = keyof typeof RATINGS;

function score(id: string, levels: Levels): Json {
  const entry = (level: string): Json => ({ level, rationale: `Rated ${level} by the test.` });
  return {
    schema: SCORE_SCHEMA,
    workItemId: id,
    scoredBy: 'sdlc-work-item-scorer',
    scoredAt: '2026-12-03T12:00:00Z',
    scores: { complexity: entry(levels.complexity), risk: entry(levels.risk), levelOfEffort: entry(levels.levelOfEffort) },
  };
}

const requestText = (id: string): string => `---\ntitle: ${id}\npriority: medium\n---\n\nRequest ${id}.\n`;

type Stage = 'plan' | 'plan-revise' | 'implement' | 'rework' | 'resume';

interface Row {
  readonly label: string;
  readonly stage: Stage;
  readonly rating: Rating;
  /** The planner asked for the upgrade (state script `planning --status upgrade-requested`). */
  readonly requested?: boolean;
  /** The number of the `revise` round of a `plan-revise` row; 1 is one below the threshold of 2. */
  readonly round?: number;
  /** The model dispatch gives, committed as captured from the unchanged dispatch; null for none. */
  readonly expected: string | null;
}

/** Creates the records of the work item of `row`, so that dispatch classifies it into the row's stage. */
async function createItem(root: string, id: string, row: Row): Promise<void> {
  const levels = RATINGS[row.rating];
  const scoreFile: Record<string, string> = levels === null ? {} : { [itemPath(id, 'work-item-score.json')]: json(score(id, levels)) };
  if (row.stage === 'plan' || row.stage === 'plan-revise') {
    await write(root, itemPath(id, 'work-item-request.md'), requestText(id));
    await commitAll(root, `${id} request`);
    const branch = `${id}-planning`;
    if (levels !== null) await commitOn(root, branch, scoreFile, `${id} score`);
    if (row.stage === 'plan-revise') {
      const round = row.round ?? 1;
      const planned = await commitOn(root, branch, { [itemPath(id, 'work-item.json')]: json(record(id)) }, `${id} plan`);
      await commitOn(root, branch, { [itemPath(id, `strategy-review/round-${round}.json`)]: json({ workItemId: id, round, commit: planned, verdict: 'revise', findings: [] }) }, `${id} round ${round}`);
    }
    return;
  }
  await write(root, itemPath(id, 'work-item.json'), json(record(id, row.stage === 'resume' ? 'active' : 'planned')));
  for (const [path, content] of Object.entries(scoreFile)) await write(root, path, content);
  await commitAll(root, `${id} planned`);
  if (row.stage === 'resume') await git(root, ['branch', `${id}-branch`, 'master']);
  if (row.stage === 'rework') {
    const steps = itemPath(id, `steps/${id}-`);
    await commitOn(root, `${id}-branch`, { [`${steps}20000000-implementation.yaml`]: task('implementation', 'implemented') }, `${id} implemented`);
    await commitOn(root, `${id}-branch`, { [`${steps}30000000-review.yaml`]: task('review', 'reviewed', { decision: 'changes_requested' }) }, `${id} review`);
  }
}

interface PlannerSettings {
  readonly model: string;
  readonly upgradeModel: string;
  readonly upgradeAfterFailedRounds: number;
}

interface StartEntry {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly round?: number;
  readonly model?: string;
}

/** `sdlc work-item dispatch agents --json` in `root`, in process; its start entries. */
async function dispatchStarts(root: string): Promise<readonly StartEntry[]> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(root);
    const code = await main(['work-item', 'dispatch', 'agents', '--json']);
    expect(code, stderr.join('\n')).toBe(0);
    return (JSON.parse(stdout.join('\n')) as { start: StartEntry[] }).start;
  } finally {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  }
}

interface GoldenRepository {
  readonly root: string;
  readonly sdlcHome: string;
  readonly planner: PlannerSettings;
  readonly ids: ReadonlyMap<Row, string>;
}

/**
 * A repository that holds one work item for each row. The one `planner` object gives the recorded orchestrator
 * configuration that dispatch reads, the user configuration file that the policy resolver reads and, in the test, the
 * configuration of the context builder.
 */
async function goldenRepository(planner: PlannerSettings, rows: readonly Row[]): Promise<GoldenRepository> {
  const root = await repository();
  const sdlcHome = await temporaryDirectory();
  await write(sdlcHome, 'config.json', json({ planner }));
  await write(root, '.git/sdlc-orchestrator/config.json', json({ planner, reviewRounds: 3, strategyRounds: 3, caps: { planner: 100, implementer: 100 } }));
  const ids = new Map<Row, string>();
  for (const [index, row] of rows.entries()) {
    const id = `WI-${String(101 + index).padStart(4, '0')}`;
    ids.set(row, id);
    await createItem(root, id, row);
    if (row.requested === true) {
      const run = await runStateScript(scripts, root, ['planning', '--work-item', id, '--status', 'upgrade-requested', '--tier', 'high', '--reason', 'the criteria apply'],
        childEnvironment(home, sdlcHome));
      expect(run.status, run.stderr).toBe(0);
    }
  }
  return { root, sdlcHome, planner, ids };
}

const STAGES: readonly Stage[] = ['plan', 'plan-revise', 'implement', 'rework', 'resume'];
const BY_RATING: Readonly<Record<Rating, string | null>> = { routine: 'haiku', 'moderate-effort': null, 'high-risk': 'haiku', none: null };

const DEFAULT_ROWS: readonly Row[] = [
  ...STAGES.flatMap((stage) => (Object.keys(BY_RATING) as Rating[]).map((rating): Row => ({ label: `${stage} ${rating}`, stage, rating, expected: BY_RATING[rating] }))),
  { label: 'planner request, routine', stage: 'plan', rating: 'routine', requested: true, expected: 'opus' },
  { label: 'planner request, moderate effort', stage: 'plan', rating: 'moderate-effort', requested: true, expected: 'opus' },
  { label: 'failed-round threshold', stage: 'plan-revise', rating: 'routine', round: 2, expected: 'opus' },
  { label: 'one round below the threshold', stage: 'plan-revise', rating: 'routine', round: 1, expected: 'haiku' },
];
const EQUAL_KEYS_ROWS: readonly Row[] = [
  { label: 'planner request, upgradeModel equals model', stage: 'plan', rating: 'routine', requested: true, expected: 'haiku' },
  { label: 'planner request, upgradeModel equals model, moderate effort', stage: 'plan', rating: 'moderate-effort', requested: true, expected: null },
];

// ---------------------------------------------------------------------------------------------------------------------
// FIX-HAND-CONTEXTS

const CONTEXT_SCHEMA_PATH = 'model-selection-context/v1/model-selection-context.schema.json';
const SOURCE = { paths: ['.docs/work-items/WI-0001/work-item.json'], schema: null, commit: '0'.repeat(40) };
const DEFAULT_PLANNER: PlannerSettings = { model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 };

interface ContextOptions {
  readonly role?: 'planner' | 'implementer';
  readonly levels?: Partial<Levels>;
  readonly upgraded?: boolean | null;
  /** The planner's rating of `complexity.planning`. */
  readonly planningComplexity?: string;
  /** A context whose `score` and `planning` are null. */
  readonly bare?: boolean;
  readonly planner?: PlannerSettings;
}

/** A model-selection-context/v1 value built in memory: round 2, 0 requirements, no counted test cases and 4 tasks. */
function handContext(options: ContextOptions = {}): ModelSelectionContext {
  const role = options.role ?? 'planner';
  const planner = role === 'planner';
  const levels: Levels = { complexity: 'routine', levelOfEffort: 'routine', risk: 'high', ...options.levels };
  const uncounted = { count: null, source: null };
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/model-selection-context/v1',
    role,
    stage: planner ? 'plan-revise' : 'rework',
    round: 2,
    workItem: { id: 'WI-0001', title: 'Fixture', status: 'planned', priority: 'medium', request: 'Fixture request.\n' },
    score: options.bare ? null : score('WI-0001', levels),
    planning: options.bare ? null : {
      tier: 'routine',
      complexity: { planning: options.planningComplexity ?? 'routine', implementation: null, testing: null },
      requirements: { count: 0, source: SOURCE },
      acceptanceCriteria: { count: 2, source: SOURCE },
      testCases: uncounted,
      tasks: { count: 4, source: SOURCE },
      strategyRounds: { count: 1, source: SOURCE, declinedRounds: planner ? [] : null },
      upgraded: options.upgraded === undefined ? false : options.upgraded,
    },
    branches: { primary: 'master', planning: planner ? 'WI-0001-planning' : null },
    source: { ref: 'refs/heads/master', commit: SOURCE.commit },
    policyCommit: null,
    configuration: { modelAliases: ['sonnet', 'opus', 'haiku', 'fable'], planner: options.planner ?? DEFAULT_PLANNER },
  } as unknown as ModelSelectionContext;
}

function policyOf(planner: Json, implementer: Json = { default: null, rules: [] }): ModelPolicy {
  return { schema: MODEL_POLICY_SCHEMA, roles: { planner: planner as unknown as ModelPolicyRole, implementer: implementer as unknown as ModelPolicyRole } };
}

/** The policy whose planner has the one rule `probe` (model `haiku`) with `when`, and the default null. */
const probe = (when: Json): ModelPolicy => policyOf({ default: null, rules: [{ name: 'probe', when, model: 'haiku' }] });

function decisionOf(policy: ModelPolicy, context: ModelSelectionContext): ModelPolicyDecision {
  const result = evaluateModelPolicy(policy, context);
  if (!result.ok) throw new Error(result.message);
  return result;
}

const modelOf = (policy: ModelPolicy, context: ModelSelectionContext): string | null => decisionOf(policy, context).model;

/** Whether the one rule `probe` with `when` holds; the model and the source of the decision must agree with it. */
function holds(when: Json, context: ModelSelectionContext): boolean {
  const result = decisionOf(probe(when), context);
  const held = result.source === 'rule';
  expect(result, JSON.stringify(when)).toMatchObject(held ? { model: 'haiku', source: 'rule', rule: 'probe' } : { model: null, source: 'default', rule: null });
  return held;
}

/** Each condition of `expected`, written as JSON, evaluated on the context. */
const evaluateAll = (context: ModelSelectionContext, expected: ReadonlyArray<readonly [Json, boolean]>): Record<string, boolean> =>
  Object.fromEntries(expected.map(([when]) => [JSON.stringify(when), holds(when, context)]));

const table = (expected: ReadonlyArray<readonly [Json, boolean]>): Record<string, boolean> =>
  Object.fromEntries(expected.map(([when, value]) => [JSON.stringify(when), value]));

const routineRule = (model: string | null = 'haiku'): Json => ({
  name: 'routine-by-score', when: { 'score.scores.complexity.level': 'routine', 'score.scores.levelOfEffort.level': 'routine' }, model,
});

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------------------
// Resolution and built contexts

function resolveIn(root: string, sdlcHome: string, homeDirectory = home): Extract<ModelPolicyResolution, { ok: true }> {
  const result = resolveModelPolicy({ repository: root, environment: { SDLC_HOME: sdlcHome }, homeDirectory });
  if (!result.ok) throw new Error(`refused: ${result.problems.join('; ')}`);
  return result;
}

function contextOf(result: ModelSelectionContextResult): ModelSelectionContext {
  if (!result.ok) throw new Error(`refused: ${result.diagnostic.message}`);
  return result.context;
}

/** The orchestrator item state the fixture repository holds for `id`, or the empty state. */
async function itemState(root: string, id: string): Promise<Json> {
  try {
    return JSON.parse(await readFile(join(root, '.git', 'sdlc-orchestrator', 'items', `${id}.json`), 'utf8')) as Json;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The evaluator on hand-built contexts and policies

describe('WI-0334 the typed when operators', () => {
  // SDLC-TEST-CASE: WI-0334-10000000_TC-LEAF-OPERATORS
  it('WI-0334-10000000_TC-LEAF-OPERATORS applies scalar equality, membership, inclusive bounds, leaf negation and exists with types, and counts zero as present', async () => {
    const context = handContext();
    expect(await validateAgainstSchema(CONTEXT_SCHEMA_PATH, context), 'the hand-built context is a model-selection-context/v1').toEqual([]);
    const cases: ReadonlyArray<readonly [Json, boolean]> = [
      [{ 'score.scores.risk.level': 'high' }, true],
      [{ 'score.scores.risk.level': 'routine' }, false],
      [{ round: 2 }, true],
      [{ round: 3 }, false],
      [{ 'planning.upgraded': false }, true],
      [{ 'planning.upgraded': true }, false],
      [{ role: 'planner' }, true],
      [{ 'planning.tier': 'routine' }, true],
      [{ 'planning.complexity.planning': 'routine' }, true],
      [{ 'planning.acceptanceCriteria.count': 2 }, true],
      [{ 'planning.strategyRounds.count': 1 }, true],
      [{ stage: ['plan', 'plan-revise'] }, true],
      [{ stage: ['implement', 'rework'] }, false],
      [{ round: [1, 2] }, true],
      [{ round: [3, 4] }, false],
      [{ 'planning.requirements.count': 0 }, true],
      [{ 'planning.requirements.count': { max: 3 } }, true],
      [{ 'planning.requirements.count': { min: 1 } }, false],
      [{ 'planning.requirements.count': { max: 0 } }, true],
      [{ 'planning.tasks.count': { min: 4 } }, true],
      [{ 'planning.tasks.count': { max: 4 } }, true],
      [{ 'planning.tasks.count': { min: 4, max: 6 } }, true],
      [{ 'planning.tasks.count': { min: 5, max: 6 } }, false],
      [{ 'planning.tasks.count': { min: 2, max: 3 } }, false],
      [{ 'planning.testCases.count': { max: 3 } }, false],
      [{ 'score.scores.risk.level': { not: 'moderate' } }, true],
      [{ 'score.scores.risk.level': { not: 'high' } }, false],
      [{ 'planning.testCases.count': { not: 3 } }, false],
      [{ 'planning.requirements.count': { exists: true } }, true],
      [{ 'planning.requirements.count': { exists: false } }, false],
      [{ 'planning.tier': { exists: true } }, true],
      [{ 'planning.tier': { exists: false } }, false],
      [{ 'planning.testCases.count': { exists: true } }, false],
      [{ 'planning.testCases.count': { exists: false } }, true],
      [{ 'score.scores.securityImpact.level': { exists: true } }, false],
      [{ 'score.scores.securityImpact.level': { exists: false } }, true],
      [{ 'score.scores.constructor.level': { exists: false } }, true],
      // Nothing is coerced.
      [{ round: '2' }, false],
      [{ round: ['2'] }, false],
      [{ 'planning.tier': 1 }, false],
      [{ 'planning.tier': { min: 0 } }, false],
      [{ 'planning.upgraded': 0 }, false],
    ];
    expect(evaluateAll(context, cases)).toEqual(table(cases));

    const bare = handContext({ bare: true });
    const missing: ReadonlyArray<readonly [Json, boolean]> = [
      [{ 'score.scores.risk.level': 'high' }, false],
      [{ 'planning.tier': ['routine', 'high'] }, false],
      [{ 'planning.upgraded': false }, false],
      [{ 'planning.requirements.count': { max: 3 } }, false],
      [{ 'planning.tasks.count': { min: 0 } }, false],
      [{ 'score.scores.risk.level': { not: 'moderate' } }, false],
      [{ 'planning.tier': { not: 'high' } }, false],
      [{ 'score.scores.risk.level': { exists: true } }, false],
      [{ 'score.scores.risk.level': { exists: false } }, true],
      [{ 'planning.requirements.count': { exists: false } }, true],
      [{ 'planning.tier': { exists: false } }, true],
    ];
    expect(evaluateAll(bare, missing)).toEqual(table(missing));
    expect(holds({ 'planning.upgraded': false }, handContext({ upgraded: null })), 'false does not match a null leaf').toBe(false);
    expect(holds({ 'planning.upgraded': { exists: true } }, handContext()), 'false is present').toBe(true);
  });

  // SDLC-TEST-CASE: WI-0334-10000000_TC-LOGICAL-AND-MISSING
  it('WI-0334-10000000_TC-LOGICAL-AND-MISSING combines conditions with AND, any, all, not and the empty when, to four logical levels and no further', () => {
    const context = handContext();
    const high = { 'score.scores.risk.level': 'high' };
    const routine = { 'score.scores.complexity.level': 'routine' };
    const moderate = { 'score.scores.complexity.level': 'moderate' };
    const low = { 'score.scores.risk.level': 'routine' };
    const cases: ReadonlyArray<readonly [Json, boolean]> = [
      [{ ...high, ...routine }, true],
      [{ ...high, ...moderate }, false],
      [{ any: [moderate, high] }, true],
      [{ any: [moderate, low] }, false],
      [{ all: [routine, high] }, true],
      [{ all: [routine, low] }, false],
      [{ not: moderate }, true],
      [{ not: high }, false],
      [{}, true],
      [{ any: [{}] }, true],
      [{ ...high, any: [moderate] }, false],
    ];
    expect(evaluateAll(context, cases)).toEqual(table(cases));

    const bare = handContext({ bare: true });
    expect(holds({ not: high }, bare), 'not over a predicate that fails for a missing leaf').toBe(true);
    expect(holds({ not: { 'score.scores.risk.level': { exists: true } } }, bare)).toBe(true);

    // not > all > any > not: four logical levels, which hold for a planner exactly when the risk is routine.
    const four = { not: { all: [{ role: 'planner' }, { any: [{ round: 99 }, { not: low }] }] } };
    expect(holds(four, handContext({ levels: { risk: 'routine' } })), 'four levels, expected true').toBe(true);
    expect(holds(four, context), 'four levels, expected false').toBe(false);

    for (const five of [{ not: four }, { any: [{}, four] }, { all: [low, four] }]) {
      const result = evaluateModelPolicy(probe(five), context);
      expect(result.ok, JSON.stringify(five)).toBe(false);
      expect(result).toMatchObject({ code: 'when-too-deep' });
      expect(result).not.toHaveProperty('model');
      expect((result as { message: string }).message).toContain('probe');
    }
  });
});

describe('WI-0334 the decision', () => {
  // SDLC-TEST-CASE: WI-0334-10000000_TC-FIRST-MATCH-AND-DEFAULT
  it('WI-0334-10000000_TC-FIRST-MATCH-AND-DEFAULT takes the first rule that holds, the default without one, explains a null model and keeps the two complexities apart', () => {
    const context = handContext();
    const cheap = { name: 'cheap', when: { role: 'planner' }, model: 'haiku' };
    const careful = { name: 'careful', when: { 'score.scores.risk.level': 'high' }, model: 'opus' };
    const first = decisionOf(policyOf({ default: null, rules: [cheap, careful] }), context);
    expect(first).toMatchObject({ model: 'haiku', source: 'rule', rule: 'cheap' });
    expect(first.reason).toContain('cheap');
    const reversed = decisionOf(policyOf({ default: null, rules: [careful, cheap] }), context);
    expect(reversed).toMatchObject({ model: 'opus', source: 'rule', rule: 'careful' });
    expect(reversed.reason).toContain('careful');

    const never = { name: 'never', when: { round: 99 }, model: 'opus' };
    for (const model of ['sonnet', null]) {
      const result = decisionOf(policyOf({ default: model, rules: [never] }), context);
      expect(result, `default ${model}`).toMatchObject({ model, source: 'default', rule: null });
      expect(result.reason.length, `default ${model}: explained`).toBeGreaterThan(0);
    }
    const silent = decisionOf(policyOf({ default: 'opus', rules: [{ ...cheap, name: 'silent', model: null }, careful] }), context);
    expect(silent).toMatchObject({ model: null, source: 'rule', rule: 'silent' });
    expect(silent.reason).toContain('silent');

    const roles = policyOf(
      { default: 'sonnet', rules: [{ name: 'planners', when: { round: 2 }, model: 'haiku' }] },
      { default: 'fable', rules: [{ name: 'implementers', when: { round: 99 }, model: 'opus' }] },
    );
    expect(decisionOf(roles, context)).toMatchObject({ model: 'haiku', rule: 'planners' });
    expect(decisionOf(roles, handContext({ role: 'implementer' }))).toMatchObject({ model: 'fable', source: 'default', rule: null });

    const scored = policyOf({ default: null, rules: [{ name: 'by-score', when: { 'score.scores.complexity.level': 'high' }, model: 'opus' }] });
    const rated = policyOf({ default: null, rules: [{ name: 'by-planner', when: { 'planning.complexity.planning': 'high' }, model: 'haiku' }] });
    const scoreHigh = handContext({ levels: { complexity: 'high' }, planningComplexity: 'routine' });
    const plannerHigh = handContext({ levels: { complexity: 'routine' }, planningComplexity: 'high' });
    expect([modelOf(scored, scoreHigh), modelOf(rated, scoreHigh)], 'the score rates complexity high').toEqual(['opus', null]);
    expect([modelOf(scored, plannerHigh), modelOf(rated, plannerHigh)], 'the planner rates complexity high').toEqual([null, 'haiku']);
  });

  // SDLC-TEST-CASE: WI-0334-10000000_TC-PURE-AND-DETERMINISTIC
  it('WI-0334-10000000_TC-PURE-AND-DETERMINISTIC leaves frozen inputs as they are, repeats its result and gives plain JSON', () => {
    const policy = deepFreeze(policyOf({ default: null, upgrade: 'opus', rules: [{ name: 'nested', when: { any: [{ round: 99 }, { role: 'planner' }] }, model: 'haiku' }] }));
    const context = deepFreeze(handContext());
    const policyBefore = structuredClone(policy);
    const contextBefore = structuredClone(context);
    const results = Array.from({ length: 10 }, () => evaluateModelPolicy(policy, context));
    expect(policy).toEqual(policyBefore);
    expect(context).toEqual(contextBefore);
    expect(results[0]).toMatchObject({ ok: true, model: 'haiku', source: 'rule', rule: 'nested' });
    for (const result of results) expect(result).toStrictEqual(results[0]);
    expect(JSON.parse(JSON.stringify(results[0]))).toStrictEqual(results[0]);
  });

  // SDLC-TEST-CASE: WI-0334-10000000_TC-UPGRADE-ORDER
  it('WI-0334-10000000_TC-UPGRADE-ORDER chooses a present upgrade, null included, before every rule for an upgraded planner and never for the implementer', () => {
    const upgradedContext = handContext({ upgraded: true });
    const planner = (extra: Json): ModelPolicy => policyOf({ default: 'sonnet', rules: [routineRule()], ...extra }, { default: 'fable', rules: [routineRule()] });
    const withUpgrade = planner({ upgrade: 'opus' });

    const upgraded = decisionOf(withUpgrade, upgradedContext);
    expect(upgraded).toMatchObject({ model: 'opus', source: 'upgrade', rule: null });
    expect(upgraded.reason.length).toBeGreaterThan(0);
    const silent = decisionOf(planner({ upgrade: null }), upgradedContext);
    expect(silent).toMatchObject({ model: null, source: 'upgrade', rule: null });
    expect(silent.reason.length).toBeGreaterThan(0);
    expect(decisionOf(planner({}), upgradedContext)).toMatchObject({ model: 'haiku', source: 'rule', rule: 'routine-by-score' });
    expect(decisionOf(planner({}), handContext({ upgraded: true, levels: { levelOfEffort: 'moderate' } }))).toMatchObject({ model: 'sonnet', source: 'default' });

    for (const [label, context] of [['upgraded false', handContext({ upgraded: false })], ['upgraded null', handContext({ upgraded: null })]] as const) {
      expect(decisionOf(withUpgrade, context), label).toMatchObject({ model: 'haiku', source: 'rule' });
    }
    const unplanned = { ...handContext(), planning: null };
    expect(decisionOf(withUpgrade, unplanned), 'planning null').toMatchObject({ model: 'haiku', source: 'rule' });

    expect(decisionOf(withUpgrade, handContext({ role: 'implementer', upgraded: true }))).toMatchObject({ model: 'haiku', source: 'rule' });
    expect(decisionOf(withUpgrade, handContext({ role: 'implementer', upgraded: true, levels: { levelOfEffort: 'moderate' } }))).toMatchObject({ model: 'fable', source: 'default' });
  });

  // SDLC-TEST-CASE: WI-0334-10000000_TC-FUNCTION-RESULT
  it('WI-0334-10000000_TC-FUNCTION-RESULT keeps the decision for undefined and lets a result replace it, an upgrade and null included', () => {
    const policy = policyOf({ default: 'sonnet', upgrade: 'opus', rules: [routineRule()] });
    const decisions = [
      decisionOf(policy, handContext({ upgraded: true })),
      decisionOf(policy, handContext()),
      decisionOf(policy, handContext({ levels: { levelOfEffort: 'moderate' } })),
    ];
    expect(decisions.map((entry) => [entry.source, entry.model])).toEqual([['upgrade', 'opus'], ['rule', 'haiku'], ['default', 'sonnet']]);
    for (const declarative of decisions) {
      expect(applyModelFunctionResult(declarative, undefined), `${declarative.source}: undefined`).toStrictEqual(declarative);
      expect(applyModelFunctionResult(declarative, { model: 'haiku', reason: 'cheap' }), `${declarative.source}: haiku`)
        .toStrictEqual({ ok: true, model: 'haiku', source: 'function', rule: null, reason: 'cheap', declarative });
      expect(applyModelFunctionResult(declarative, { model: null, reason: 'delegate' }), `${declarative.source}: null`)
        .toStrictEqual({ ok: true, model: null, source: 'function', rule: null, reason: 'delegate', declarative });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Built contexts and resolved policies

/** A planning branch of the request-only `id` with `scoreText` as its score record and a planning commit; the commit. */
async function planningBranchWith(root: string, id: string, scoreText: string): Promise<string> {
  await write(root, itemPath(id, 'work-item-request.md'), requestText(id));
  await commitAll(root, `${id} request`);
  await commitOn(root, `${id}-planning`, { [itemPath(id, 'work-item-score.json')]: scoreText }, `${id} score`);
  return commitOn(root, `${id}-planning`, { [itemPath(id, 'work-item.json')]: json(record(id)) }, `${id} plan`);
}

const reviseRound = (root: string, id: string, round: number, commit: string): Promise<string> => commitOn(
  root, `${id}-planning`, { [itemPath(id, `strategy-review/round-${round}.json`)]: json({ workItemId: id, round, commit, verdict: 'revise', findings: [] }) }, `${id} round ${round}`,
);

describe('WI-0334 built contexts', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0334-10000000_TC-UPGRADE-TRIGGERS
  it('WI-0334-10000000_TC-UPGRADE-TRIGGERS upgrades for the planner request and for the failed-round threshold, not one round below it and never the implementer', async () => {
    const root = await repository();
    const routine = RATINGS.routine!;
    const [requested, secondRound, firstRound, planned] = ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004'] as const;
    await planningBranchWith(root, requested, json(score(requested, routine)));
    await reviseRound(root, secondRound, 2, await planningBranchWith(root, secondRound, json(score(secondRound, routine))));
    await reviseRound(root, firstRound, 1, await planningBranchWith(root, firstRound, json(score(firstRound, routine))));
    await write(root, itemPath(planned, 'work-item.json'), json(record(planned)));
    await write(root, itemPath(planned, 'work-item-score.json'), json(score(planned, routine)));
    await commitAll(root, 'planned work item');

    const policy = policyOf({ default: null, upgrade: 'opus', rules: [routineRule()] }, { default: null, rules: [routineRule()] });
    const request = { planning: { status: 'upgrade-requested', upgraded: true, tier: 'high' } };
    const decide = (workItemId: string, stage: string, state: Json, threshold = 2): ModelPolicyDecision => decisionOf(policy, contextOf(buildModelSelectionContext({
      repository: root, workItemId, stage, round: 1, itemState: state, configuration: { ...defaults, planner: { ...DEFAULT_PLANNER, upgradeAfterFailedRounds: threshold } }, policyCommit: null,
    })));

    expect(decide(requested, 'plan', request), 'the planner request').toMatchObject({ model: 'opus', source: 'upgrade' });
    expect(decide(requested, 'plan', {}), 'no request and no round').toMatchObject({ model: 'haiku', source: 'rule' });
    expect(decide(secondRound, 'plan-revise', {}), 'round 2 at the threshold 2').toMatchObject({ model: 'opus', source: 'upgrade' });
    expect(decide(firstRound, 'plan-revise', {}), 'round 1 below the threshold 2').toMatchObject({ model: 'haiku', source: 'rule' });
    expect(decide(firstRound, 'plan-revise', {}, 1), 'round 1 at the threshold 1').toMatchObject({ model: 'opus', source: 'upgrade' });
    expect(decide(planned, 'implement', request), 'the implementer').toMatchObject({ model: 'haiku', source: 'rule' });
  });

  // SDLC-TEST-CASE: WI-0334-10000000_TC-INVALID-RECORD-NO-DECISION
  it('WI-0334-10000000_TC-INVALID-RECORD-NO-DECISION gives no context, and so no decision, for a score record that does not validate', async () => {
    const root = await repository();
    const routine = RATINGS.routine!;
    const [withoutRationale, notJson, valid] = ['WI-0001', 'WI-0002', 'WI-0003'] as const;
    const incomplete = score(withoutRationale, routine);
    delete incomplete.scores.levelOfEffort.rationale;
    await planningBranchWith(root, withoutRationale, json(incomplete));
    await planningBranchWith(root, notJson, 'complexity: routine\n');
    await planningBranchWith(root, valid, json(score(valid, routine)));
    const sdlcHome = await temporaryDirectory();
    const { policy } = resolveIn(root, sdlcHome);
    const build = (workItemId: string): ModelSelectionContextResult => buildModelSelectionContext({
      repository: root, workItemId, stage: 'plan-revise', round: 1, itemState: {}, configuration: { ...defaults, planner: DEFAULT_PLANNER }, policyCommit: null,
    });

    for (const id of [withoutRationale, notJson]) {
      const result = build(id);
      const decisions = result.ok ? [evaluateModelPolicy(policy, result.context)] : [];
      expect(decisions, `${id}: no decision`).toEqual([]);
      expect(result, id).not.toHaveProperty('context');
      expect(result, id).toMatchObject({ ok: false, diagnostic: { code: 'malformed-record', paths: [itemPath(id, 'work-item-score.json')] } });
    }
    expect(modelOf(policy, contextOf(build(valid))), 'the same records with a valid score record').toBe('haiku');
  });

  // SDLC-TEST-CASE: WI-0334-10000000_TC-LEGACY-KEYS
  it('WI-0334-10000000_TC-LEGACY-KEYS keeps the legacy planner keys through the built-in policy and lets a selected policy supersede them with a diagnostic', async () => {
    const fixture: LayerFixture = await createLayerFixture({ packageLock: false });
    const resolve = () => resolveIn(fixture.root, fixture.sdlcHome, fixture.home);
    const configure = async (settings: Partial<PlannerSettings>): Promise<PlannerSettings> => {
      await put(fixture.sdlcHome, 'config.json', { planner: settings });
      return { ...DEFAULT_PLANNER, ...settings };
    };
    const contexts = (planner: PlannerSettings): ModelSelectionContext[] => [
      handContext({ planner, upgraded: true, levels: { levelOfEffort: 'moderate' } }),
      handContext({ planner, levels: { levelOfEffort: 'moderate' } }),
      handContext({ planner, role: 'implementer', levels: { levelOfEffort: 'moderate' } }),
      handContext({ planner }),
    ];
    const models = (planner: PlannerSettings, selected: ModelPolicy): Array<string | null> => contexts(planner).map((context) => modelOf(selected, context));

    // Without a policy file: the built-in policy, from the configured keys.
    for (const [settings, expected] of [
      [{ upgradeModel: 'fable' }, ['fable', null, null, 'haiku']],
      [{ model: 'sonnet', upgradeModel: 'sonnet' }, [null, null, null, 'haiku']],
      [{ model: 'sonnet' }, ['opus', null, null, 'haiku']],
      [{ model: 'haiku' }, ['opus', null, null, 'haiku']],
      [{ model: 'opus' }, [null, null, null, 'haiku']],
    ] as const) {
      const planner = await configure(settings);
      const resolution = resolve();
      expect(resolution.source).toBe('built-in');
      expect(models(planner, resolution.policy), JSON.stringify(settings)).toEqual(expected);
      expect(modelPolicyDiagnostics(resolution.source, contexts(planner)[0]!.configuration), 'the built-in policy').toEqual([]);
    }

    // With a committed policy: the keys change neither the selection nor a decision.
    const committed = policyOf({ default: 'sonnet', upgrade: 'opus', rules: [routineRule()] }, { default: null, rules: [routineRule()] });
    await commitFile(fixture, fixture.root, '.sdlc/model-policy.md', `---\n${YAML.stringify(committed)}---\nPolicy.\n`);
    for (const settings of [{}, { model: 'fable', upgradeModel: 'haiku' }, { model: 'opus', upgradeModel: 'opus' }]) {
      const planner = await configure(settings);
      const resolution = resolve();
      expect(resolution.source, JSON.stringify(settings)).toBe('committed-conventional');
      expect(resolution.policy, JSON.stringify(settings)).toEqual(committed);
      expect(models(planner, resolution.policy), JSON.stringify(settings)).toEqual(['opus', 'sonnet', null, 'haiku']);
      const diagnostics = modelPolicyDiagnostics(resolution.source, contexts(planner)[0]!.configuration);
      expect(diagnostics).toEqual([{
        code: 'legacy-model-keys',
        keys: { 'planner.model': planner.model, 'planner.upgradeModel': planner.upgradeModel },
        replacements: ['roles.planner.default', 'roles.planner.upgrade'],
        message: expect.any(String),
      }]);
      for (const name of ['planner.model', 'planner.upgradeModel', 'roles.planner.default', 'roles.planner.upgrade']) expect(diagnostics[0]!.message).toContain(name);
      expect(resolve(), 'the diagnostic changes no selection').toEqual(resolution);
    }
  });
});

describe('WI-0334 the built-in policy', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0334-10000000_TC-GOLDEN-BUILTIN
  it('WI-0334-10000000_TC-GOLDEN-BUILTIN gives the model the unchanged dispatch gives for planner and implementer starts, upgrades included', async () => {
    for (const [planner, rows] of [
      [{ model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 }, DEFAULT_ROWS],
      [{ model: 'opus', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 }, EQUAL_KEYS_ROWS],
    ] as const) {
      const golden = await goldenRepository(planner, rows);
      const starts = await dispatchStarts(golden.root);
      const fromDispatch: Record<string, string | null> = {};
      for (const row of rows) {
        const id = golden.ids.get(row)!;
        const entry = starts.find((start) => start.workItemId === id);
        expect(entry, `${row.label}: has a start entry`).toBeDefined();
        expect(entry, row.label).toMatchObject({ stage: row.stage, agent: row.stage.startsWith('plan') ? 'sdlc-planner' : 'sdlc-implementer' });
        fromDispatch[row.label] = entry!.model ?? null;
      }
      const fromBuiltIn: Record<string, string | null> = {};
      const resolution = resolveIn(golden.root, golden.sdlcHome);
      expect(resolution.source).toBe('built-in');
      for (const row of rows) {
        const id = golden.ids.get(row)!;
        const entry = starts.find((start) => start.workItemId === id)!;
        const context = contextOf(buildModelSelectionContext({
          repository: golden.root, workItemId: id, stage: row.stage, round: entry.round ?? 0, itemState: await itemState(golden.root, id),
          configuration: { ...defaults, planner }, policyCommit: resolution.commit,
        }));
        fromBuiltIn[row.label] = modelOf(resolution.policy, context);
      }
      const literals = Object.fromEntries(rows.map((row) => [row.label, row.expected]));
      expect(fromDispatch, 'dispatch against the committed literals').toEqual(literals);
      expect(fromBuiltIn, 'the built-in policy against the committed literals').toEqual(literals);
      expect(fromBuiltIn, 'the built-in policy against dispatch').toEqual(fromDispatch);
    }
  });
});
