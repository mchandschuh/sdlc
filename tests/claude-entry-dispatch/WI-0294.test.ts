/**
 * Tests of WI-0294: the orchestrator configuration key `scoring`, the stage `score` of the dispatch classification
 * (src/core/work-item-dispatch-agents.ts, through the preview adapter and `sdlc work-item dispatch agents`), the model
 * `haiku` of the planner and implementer start entries for a work item whose score record rates `complexity` and
 * `levelOfEffort` `routine`, and the run-usage record of the scorer. Every test builds temporary Git repositories
 * (FIX-SCORE-REPO), a temporary launch repository (FIX-LAUNCH-REPO) or temporary transcripts (FIX-RUN-USAGE-TRANSCRIPTS);
 * none reads this repository's own `.docs` data, and HOME points at an empty temporary directory, so no user
 * configuration is read. The shared helpers come from tests/support/claude-entry-dispatch.ts.
 */
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveConfiguration } from '../../.claude/scripts/sdlc-configuration.mjs';
import { DISPATCHED_AGENTS, runRecords } from '../../.claude/scripts/sdlc-run-usage.mjs';
import { main } from '../../src/cli/main.js';
import { repositoryIdentity } from '../../src/core/repository-identity.js';
import { START_ORDER } from '../../src/core/work-item-dispatch-agents.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  cleanupTemporaryDirectories, commitAll, git, ITEMS, pinRoundLimits, preview, ROUND_LIMITS, state, task, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
const AGENTS_SCHEMA_PATH = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';
const SCORE_FILE = 'work-item-score.json';
const SCORE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item-score/v1';
const sdlcCheckout = resolve(import.meta.dirname, '..', '..');
const launcher = join(sdlcCheckout, 'scripts', 'launch.mjs');

const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-home-')));
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTemporaryDirectories();
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-LAUNCH-REPO and the configuration key

interface LaunchRepository {
  readonly root: string;
  readonly file: string;
  readonly env: NodeJS.ProcessEnv;
}

/** FIX-LAUNCH-REPO: a Git repository on master with a temporary HOME and a stub `claude` that fails. */
async function launchRepository(): Promise<LaunchRepository> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-launch-')));
  trackTemporaryDirectory(parent);
  const root = join(parent, 'repository');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  const bin = join(parent, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 1\n');
  await chmod(join(bin, 'claude'), 0o755);
  await mkdir(join(parent, 'home'));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) env[key] = value;
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: join(parent, 'home'), PATH: `${bin}:${process.env.PATH ?? ''}` });
  delete env.SDLC_HOME;
  // The repository's own configuration file is the per-user repository file of its sdlc home.
  const identity = await repositoryIdentity(root);
  return { root, file: join(parent, 'home', '.sdlc', 'repositories', `${identity.slug}-${identity.id.slice(0, 8)}`, 'config.json'), env };
}

function printConfig(repository: LaunchRepository): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const run = spawnSync(process.execPath, [launcher, '--repository', repository.root, '--print-config'], { encoding: 'utf8', env: repository.env, cwd: repository.root });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

interface Resolution {
  readonly config?: Record<string, unknown>;
  readonly problems: readonly string[];
  readonly file?: string;
}

/**
 * The configuration resolution with an sdlc home of its own: `<home>/config.json` is the user layer and the per-user
 * repository file of a repository named `repository` (identity 0123456789abcdef...) is the layer above it.
 */
function resolveWithFiles(home: string): Resolution {
  return resolveConfiguration({
    sdlcRoot: sdlcCheckout, repository: join(home, 'repository'), environment: { SDLC_HOME: home }, homeDirectory: home,
    identity: () => ({ id: '0123456789abcdef0123456789abcdef', slug: 'repository' }),
  }) as Resolution;
}

async function jsonFile(directory: string, name: string, content: unknown): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`);
  return path;
}

describe('the scoring setting of the orchestrator configuration (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-CONFIG-SETTING
  it('WI-0294-10000000_TC-CONFIG-SETTING defaults scoring to off, accepts on in both configuration files, and shows it in --print-config', async () => {
    const repository = await launchRepository();
    const first = printConfig(repository);
    expect(first.status, first.stderr).toBe(0);
    const base = JSON.parse(first.stdout) as { config: Record<string, unknown> };
    expect(base.config.scoring, 'off without a file that sets it').toBe('off');

    await mkdir(dirname(repository.file), { recursive: true });
    await jsonFile(dirname(repository.file), 'config.json', { scoring: 'on' });
    const on = printConfig(repository);
    expect(on.status, on.stderr).toBe(0);
    const layered = JSON.parse(on.stdout) as { config: Record<string, unknown> };
    expect(layered.config.scoring).toBe('on');
    expect(layered.config, 'every other key as without the setting').toEqual({ ...base.config, scoring: 'on' });

    await jsonFile(dirname(repository.file), 'config.json', { scoring: 'off' });
    const off = printConfig(repository);
    expect(off.status, off.stderr).toBe(0);
    expect((JSON.parse(off.stdout) as { config: Record<string, unknown> }).config.scoring).toBe('off');

    const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-files-')));
    const neither = resolveWithFiles(directory);
    expect(neither.problems).toEqual([]);
    expect(neither.config?.scoring, 'off when neither file sets it').toBe('off');
    await jsonFile(directory, 'config.json', { scoring: 'on' });
    const fromUserFile = resolveWithFiles(directory);
    expect(fromUserFile.problems).toEqual([]);
    expect(fromUserFile.config?.scoring, 'on set only in the user file').toBe('on');
    await mkdir(join(directory, 'repositories', 'repository-01234567'), { recursive: true });
    await jsonFile(join(directory, 'repositories', 'repository-01234567'), 'config.json', { scoring: 'off' });
    const overridden = resolveWithFiles(directory);
    expect(overridden.problems).toEqual([]);
    expect(overridden.config?.scoring, 'the per-user repository file wins over the user file').toBe('off');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0294-10000000_TC-CONFIG-REFUSED
  it('WI-0294-10000000_TC-CONFIG-REFUSED refuses every scoring value other than on and off, naming the file and the key', async () => {
    const repository = await launchRepository();
    await mkdir(dirname(repository.file), { recursive: true });
    for (const value of ['yes', true, 'ON']) {
      await jsonFile(dirname(repository.file), 'config.json', { scoring: value });
      const run = printConfig(repository);
      const label = JSON.stringify(value);
      expect(run.status, `${label}: exit 1`).toBe(1);
      expect(run.stdout, `${label}: nothing on stdout`).toBe('');
      expect(run.stderr, `${label}: names the repository file`).toContain(repository.file);
      expect(run.stderr, `${label}: names the key`).toContain('scoring');
    }

    const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-files-')));
    const userFile = await jsonFile(directory, 'config.json', { scoring: 'yes' });
    const resolved = resolveWithFiles(directory);
    expect(resolved.config, 'no configuration').toBeUndefined();
    expect(resolved.problems.length).toBeGreaterThan(0);
    expect(resolved.problems.join('\n')).toContain(userFile);
    expect(resolved.problems.join('\n')).toContain('scoring');
    expect(resolved.file).toBe(userFile);
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-SCORE-REPO

type Level = 'routine' | 'moderate' | 'high';

/** The text of a score record for `id`; every key defaults to `routine`, and `extra` adds or replaces members of `scores`. */
function scoreRecord(id: string, levels: Partial<Record<'complexity' | 'risk' | 'levelOfEffort', string>> = {}, extra: Record<string, unknown> = {}): string {
  const score = (level: string) => ({ level, rationale: `Rated ${level} by the test.` });
  const scores = { complexity: score(levels.complexity ?? 'routine'), risk: score(levels.risk ?? 'routine'), levelOfEffort: score(levels.levelOfEffort ?? 'routine'), ...extra };
  return `${JSON.stringify({ schema: SCORE_SCHEMA, workItemId: id, scoredBy: 'sdlc-work-item-scorer', scoredAt: '2026-12-03T12:00:00Z', scores }, null, 2)}\n`;
}

/** A work-item-request.md in the front-matter form, with the optional front-matter `dependsOn`. */
function request(title: string, dependsOn: readonly string[] = []): string {
  return [
    '---', `title: ${title}`, 'priority: medium', ...(dependsOn.length === 0 ? [] : ['dependsOn:', ...dependsOn.map((id) => `  - ${id}`)]),
    '---', '', `Request ${title}.`, '',
  ].join('\n');
}

/** FIX-SCORE-REPO: a repository on master that holds the request-only work items `requests` (id to its request text). */
async function scoreRepository(requests: Readonly<Record<string, string>>): Promise<string> {
  const root = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-score-')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const [id, text] of Object.entries(requests)) await write(root, `${ITEMS}/${id}/work-item-request.md`, text);
  await commitAll(root, 'requests');
  await pinRoundLimits(root);
  return root;
}

/** The recorded orchestrator configuration of the classification: the round limits, generous planner and implementer caps, and `scoring`. */
async function recordConfig(root: string, scoring: 'on' | 'off' | undefined, planner = 10): Promise<void> {
  const config = { ...ROUND_LIMITS, caps: { planner, implementer: 10 }, ...(scoring === undefined ? {} : { scoring }) };
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify(config, null, 2)}\n`);
}

/** Commits `files` on `branch` (created at master when it does not exist) and returns to master. */
async function commitOn(root: string, branch: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  const exists = (await git(root, ['branch', '--list', branch])) !== '';
  await git(root, exists ? ['switch', '--quiet', branch] : ['switch', '--quiet', '-c', branch, 'master']);
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await commitAll(root, message);
  const tip = await git(root, ['rev-parse', 'HEAD']);
  await git(root, ['switch', '--quiet', 'master']);
  return tip;
}

/** The planning branch of `id` with only the commit that adds `content` as its score record. */
function scoreOnPlanningBranch(root: string, id: string, content: string): Promise<string> {
  return commitOn(root, `${id}-planning`, { [`${ITEMS}/${id}/${SCORE_FILE}`]: content }, `${id}: docs(scoring): score the work item`);
}

/** The planning commit of `id`: a work-item.json and a test-strategy record under its directory, which keep the score record. */
function planningCommit(root: string, id: string, note = ''): Promise<string> {
  return commitOn(root, `${id}-planning`, {
    [`${ITEMS}/${id}/work-item.json`]: workItem(id, 'planned', { note }),
    [`${ITEMS}/${id}/steps/${id}-10000000-test-strategy.yaml`]: task('test-strategy', 'defined', null, note),
  }, `${id}: docs(planning): plan${note === '' ? '' : ` ${note}`}`);
}

function strategyRound(root: string, id: string, round: number, commit: string, verdict: 'revise' | 'accept'): Promise<string> {
  const findings = { workItemId: id, round, commit, verdict, findings: [] };
  return commitOn(root, `${id}-planning`, { [`${ITEMS}/${id}/strategy-review/round-${round}.json`]: `${JSON.stringify(findings)}\n` }, `${id}: strategy review round ${round} (${verdict})`);
}

interface ClassifiedItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly round?: number;
  readonly model?: string;
  readonly dependsOn?: readonly string[];
}

interface StartEntry {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly round?: number;
  readonly model?: string;
  readonly prompt: string;
}

interface Classification {
  readonly items: ReadonlyMap<string, ClassifiedItem>;
  readonly start: readonly StartEntry[];
  startOf(id: string): StartEntry | undefined;
  item(id: string): ClassifiedItem;
}

async function classifyAll(root: string): Promise<Classification> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(directory: string): { items: readonly ClassifiedItem[]; start: readonly StartEntry[] } };
  const result = classifyRepository(root);
  const items = new Map(result.items.map((item) => [item.workItemId, item]));
  return {
    items,
    start: result.start,
    startOf: (id) => result.start.find((entry) => entry.workItemId === id),
    item: (id) => {
      const found = items.get(id);
      expect(found, `${id} is classified`).toBeDefined();
      return found as ClassifiedItem;
    },
  };
}

// N request-only with no planning branch; NB with a planning branch at the primary tip; DEP the request-only dependency; W with
// a front-matter dependsOn on DEP; PW with a recorded planning wait on DEP; U whose planner recorded `upgrade-requested`.
const N = 'WI-0901';
const NB = 'WI-0902';
const DEP = 'WI-0903';
const W = 'WI-0904';
const PW = 'WI-0905';
const U = 'WI-0906';
const WAIT_REASON = `waits for planning of ${DEP}`;

async function requestOnlyRepository(): Promise<string> {
  const root = await scoreRepository({
    [N]: request('N'), [NB]: request('NB'), [DEP]: request('DEP'), [W]: request('W', [DEP]), [PW]: request('PW'), [U]: request('U'),
  });
  await git(root, ['branch', `${NB}-planning`, 'master']);
  const waited = await state(root, ['wait-planning', '--work-item', PW, '--on', DEP, '--by', 'sdlc-planner', '--reason', 'needs the dependency']);
  expect(waited.status, JSON.stringify(waited.output)).toBe(0);
  const upgrade = await state(root, ['planning', '--work-item', U, '--status', 'upgrade-requested', '--tier', 'high', '--reason', 'the criteria apply']);
  expect(upgrade.status, JSON.stringify(upgrade.output)).toBe(0);
  return root;
}

const stagePrompt = (root: string, id: string, stage: string): string => [
  `Repository: ${root}`, 'Primary branch: master', `Work item: ${id}`, `Stage: ${stage}`, `Planning branch: ${id}-planning`,
].join('\n');

describe('the score stage of the dispatch classification (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCORE-STAGE
  it('WI-0294-10000000_TC-SCORE-STAGE gives an unscored request that would be plan the stage score, started as the scorer under the planner caps', async () => {
    const root = await requestOnlyRepository();
    await recordConfig(root, 'on');

    const all = await classifyAll(root);
    for (const id of [N, NB, DEP]) {
      expect(all.item(id).stage, `${id} is scored first`).toBe('score');
      expect(all.item(id).model, `${id}: the score item has no model`).toBeUndefined();
      const entry = all.startOf(id);
      expect(entry, `${id} has a start entry`).toBeDefined();
      expect(entry?.agent).toBe('sdlc-work-item-scorer');
      expect(entry?.stage).toBe('score');
      expect(entry && 'model' in entry, `${id}: the start entry has no model`).toBe(false);
      expect(entry?.prompt).toBe(stagePrompt(root, id, 'score'));
    }
    for (const id of [W, PW]) {
      expect(all.item(id).stage, `${id} stays blocked`).toBe('blocked');
      expect(all.item(id).reason).toBe(WAIT_REASON);
      expect(all.item(id).dependsOn).toEqual([DEP]);
      expect(all.startOf(id), `${id} starts nothing`).toBeUndefined();
    }
    expect(all.item(U).stage, 'the upgrade request stays plan').toBe('plan');
    expect(all.item(U).reason).toContain('upgrade');
    expect(all.startOf(U)).toMatchObject({ agent: 'sdlc-planner', stage: 'plan', model: 'opus' });
    expect(all.startOf(U)?.prompt).toContain('Scope: upgraded');
    expect(all.start.filter((entry) => entry.stage === 'score').map((entry) => entry.agent), 'every score entry is the scorer').toEqual(['sdlc-work-item-scorer', 'sdlc-work-item-scorer', 'sdlc-work-item-scorer']);

    // One planner slot: a score item and a plan item of the same priority start one agent between them.
    const S = 'WI-0911';
    const C = 'WI-0912';
    const slots = await scoreRepository({ [N]: request('N'), [S]: request('S'), [C]: request('C') });
    await scoreOnPlanningBranch(slots, S, scoreRecord(S));
    await recordConfig(slots, 'on', 1);
    const free = await classifyAll(slots);
    expect(free.item(N).stage).toBe('score');
    expect(free.item(S).stage, 'a branch with only the score record is plan').toBe('plan');
    expect(free.item(C).stage).toBe('score');
    expect(free.start.map((entry) => [entry.workItemId, entry.stage]), 'one planner slot: plan precedes score in the start order').toEqual([[S, 'plan']]);

    const planClaim = await state(slots, ['claim', '--work-item', C, '--stage', 'plan', '--agent', 'sdlc-planner']);
    expect(planClaim.status, JSON.stringify(planClaim.output)).toBe(0);
    const whilePlanning = await classifyAll(slots);
    expect(whilePlanning.start.some((entry) => entry.stage === 'score'), 'no score entry while a plan claim runs').toBe(false);
    expect(whilePlanning.start, 'the one planner slot is taken').toEqual([]);
    await state(slots, ['release', '--work-item', C]);

    const scoreClaim = await state(slots, ['claim', '--work-item', C, '--stage', 'score', '--agent', 'sdlc-work-item-scorer']);
    expect(scoreClaim.status, JSON.stringify(scoreClaim.output)).toBe(0);
    const whileScoring = await classifyAll(slots);
    expect(whileScoring.start.some((entry) => entry.stage === 'plan'), 'no plan entry while a score claim runs').toBe(false);
    expect(whileScoring.start.some((entry) => entry.stage === 'score'), 'nor another score entry').toBe(false);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCORED-PLANNING-BRANCH
  it('WI-0294-10000000_TC-SCORED-PLANNING-BRANCH takes a branch whose only commit is the score record for plan, and a planned branch without a score for what it is today', async () => {
    const S = 'WI-0921';
    const P = 'WI-0922';
    const root = await scoreRepository({ [S]: request('S'), [P]: request('P') });
    await scoreOnPlanningBranch(root, S, scoreRecord(S));
    await planningCommit(root, P);

    for (const scoring of ['on', 'off'] as const) {
      await recordConfig(root, scoring);
      const all = await classifyAll(root);
      expect(all.item(S).stage, `S with scoring ${scoring}`).toBe('plan');
      expect(all.item(S).reason).toBe('planning branch exists without committed planning records; resume it');
      expect(all.startOf(S), `S with scoring ${scoring}`).toMatchObject({ agent: 'sdlc-planner', stage: 'plan' });
      expect(all.item(P).stage, `P with scoring ${scoring}`).toBe('strategy-review');
      expect(all.item(P).round).toBe(1);
      expect(all.startOf(P), `P with scoring ${scoring}`).toMatchObject({ agent: 'sdlc-strategy-reviewer', stage: 'strategy-review' });
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCORING-OFF
  it('WI-0294-10000000_TC-SCORING-OFF classifies requests and planned work items as today when scoring is not set or off', async () => {
    const root = await requestOnlyRepository();
    const LI = 'WI-0907';
    await write(root, `${ITEMS}/${LI}/work-item.json`, workItem(LI, 'planned', { dependsOn: [] }));
    await commitAll(root, 'a planned work item');

    for (const scoring of [undefined, 'off'] as const) {
      await recordConfig(root, scoring);
      const label = `scoring ${scoring ?? 'not set'}`;
      const all = await classifyAll(root);
      expect([...all.items.values()].some((item) => item.stage === 'score'), `${label}: no item is score`).toBe(false);
      expect(all.start.some((entry) => entry.stage === 'score' || entry.agent === 'sdlc-work-item-scorer'), `${label}: no scorer starts`).toBe(false);
      for (const id of [N, NB, DEP]) {
        expect(all.item(id).stage, `${label}: ${id}`).toBe('plan');
        expect(all.item(id).reason, `${label}: ${id}`).toBe('work item is written (request only)');
        expect(all.startOf(id), `${label}: ${id}`).toMatchObject({ agent: 'sdlc-planner', stage: 'plan' });
        expect(all.startOf(id) && 'model' in (all.startOf(id) as StartEntry), `${label}: ${id} has no model`).toBe(false);
      }
      for (const id of [W, PW]) {
        expect(all.item(id).stage, `${label}: ${id}`).toBe('blocked');
        expect(all.item(id).reason, `${label}: ${id}`).toBe(WAIT_REASON);
      }
      expect(all.item(U).stage).toBe('plan');
      expect(all.startOf(U)).toMatchObject({ model: 'opus' });
      expect(all.item(LI).stage, `${label}: a planned work item without a score record`).toBe('implement');
      expect(all.item(LI).model).toBeUndefined();
      expect(all.startOf(LI)).toMatchObject({ agent: 'sdlc-implementer', stage: 'implement' });
      expect(all.startOf(LI) && 'model' in (all.startOf(LI) as StartEntry), `${label}: no model`).toBe(false);
    }
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// sdlc work-item dispatch agents and the start order

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the CLI in process from `cwd` with captured console output. */
async function run(args: readonly string[], cwd: string): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  }
}

describe('the start order and the response schema (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-START-ORDER-AND-SCHEMA
  it('WI-0294-10000000_TC-START-ORDER-AND-SCHEMA places score directly after plan and validates a report with a score item against the schema', async () => {
    expect(START_ORDER[START_ORDER.indexOf('plan') + 1], 'score directly after plan').toBe('score');
    expect(START_ORDER[START_ORDER.indexOf('accept') + 1], 'accept still directly before plan').toBe('plan');
    expect(START_ORDER.filter((stage) => stage !== 'score'), 'every other stage keeps its place').toEqual(
      ['plan-integrate', 'integrate', 'rebase', 'review', 'strategy-review', 'scope-request-review', 'amendment-review', 'rework', 'resume', 'implement', 'plan-revise', 'accept', 'plan'],
    );

    const root = await requestOnlyRepository();
    await recordConfig(root, 'on');
    const result = await run(['work-item', 'dispatch', 'agents', '--json'], root);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { items: ClassifiedItem[]; start: StartEntry[] };
    expect(report.items.some((item) => item.stage === 'score'), 'the report holds a score item').toBe(true);
    expect(report.start.some((entry) => entry.stage === 'score' && entry.agent === 'sdlc-work-item-scorer'), 'and its start entry').toBe(true);
    expect(await validateAgainstSchema(AGENTS_SCHEMA_PATH, report), 'the report validates').toEqual([]);

    const wrongAgent = { ...report, start: report.start.map((entry) => (entry.stage === 'score' ? { ...entry, agent: 'sdlc-someone-else' } : entry)) };
    expect((await validateAgainstSchema(AGENTS_SCHEMA_PATH, wrongAgent)).length, 'an agent outside the enum is still refused').toBeGreaterThan(0);
    const wrongStage = { ...report, items: report.items.map((item) => (item.stage === 'score' ? { ...item, stage: 'scoring' } : item)) };
    expect((await validateAgainstSchema(AGENTS_SCHEMA_PATH, wrongStage)).length, 'a stage outside the enum is still refused').toBeGreaterThan(0);

    const schema = JSON.parse(await readFile(join(sdlcCheckout, 'schemas', AGENTS_SCHEMA_PATH), 'utf8')) as { $defs?: unknown };
    expect(JSON.stringify(schema), 'the stage description tells when a request is score').toContain('score: request only');
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-RUN-USAGE-TRANSCRIPTS

describe('the run-usage record of the scorer (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCORER-RUN-RECORDED
  it('WI-0294-10000000_TC-SCORER-RUN-RECORDED records a finished scorer transcript with its work item and stage and leaves out an agent that is not dispatched', async () => {
    expect(DISPATCHED_AGENTS).toContain('sdlc-work-item-scorer');
    const repository = '/tmp/wi0294-usage-repository';
    const transcripts = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-transcripts-')));
    const writeTranscript = async (id: string, agentType: string, prompt: string): Promise<void> => {
      const directory = join(transcripts, 'session', 'subagents');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `agent-${id}.meta.json`), `${JSON.stringify({ agentType, finished: true })}\n`);
      const lines = [
        { type: 'user', timestamp: '2026-12-03T12:00:00.000Z', message: { role: 'user', content: prompt } },
        {
          type: 'assistant', timestamp: '2026-12-03T12:00:05.000Z',
          message: { id: `message-${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 } },
        },
      ];
      await writeFile(join(directory, `agent-${id}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    };
    await writeTranscript('scorer1', 'sdlc-work-item-scorer', `Repository: ${repository}\nPrimary branch: master\nWork item: WI-0930\nStage: score\nPlanning branch: WI-0930-planning`);
    await writeTranscript('other1', 'sdlc-unlisted-agent', `Repository: ${repository}\nPrimary branch: master\nWork item: WI-0931\nStage: score`);

    const records = runRecords(transcripts, repository) as Array<Record<string, unknown>>;
    expect(records.map((record) => record.agent), 'only the scorer is recorded').toEqual(['sdlc-work-item-scorer']);
    expect(records[0]).toMatchObject({ agentId: 'scorer1', workItemId: 'WI-0930', stage: 'score', finished: true, turns: 1, outputTokens: 40 });
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// The model rule

const L = 'WI-0941';
const L2 = 'WI-0942';

describe('the haiku model of the planner and the implementer (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-PLANNER-MODEL
  it('WI-0294-10000000_TC-PLANNER-MODEL starts the planner on haiku for a low score, keeps the strategy reviewer on its model, and lets the upgrade model win', async () => {
    const root = await scoreRepository({ [L]: request('L'), [L2]: request('L2') });
    // Complexity and level of effort routine, risk high: risk does not select the model.
    await scoreOnPlanningBranch(root, L, scoreRecord(L, { risk: 'high' }));
    await scoreOnPlanningBranch(root, L2, scoreRecord(L2));
    await state(root, ['planning', '--work-item', L2, '--status', 'upgrade-requested', '--tier', 'high', '--reason', 'the criteria apply']);
    await recordConfig(root, 'on');

    const first = await classifyAll(root);
    expect(first.item(L).stage).toBe('plan');
    expect(first.startOf(L), 'the plan entry runs on haiku').toMatchObject({ agent: 'sdlc-planner', stage: 'plan', model: 'haiku' });
    expect(first.startOf(L)?.prompt, 'it is not the upgraded planner').not.toContain('Scope: upgraded');
    expect(first.startOf(L2), 'the upgraded planner keeps the upgrade model').toMatchObject({ agent: 'sdlc-planner', stage: 'plan', model: 'opus' });
    expect(first.startOf(L2)?.prompt).toContain('Scope: upgraded');

    const planned = await planningCommit(root, L);
    let all = await classifyAll(root);
    expect(all.item(L)).toMatchObject({ stage: 'strategy-review', round: 1 });
    expect(all.startOf(L), 'the strategy reviewer keeps its declared model').toMatchObject({ agent: 'sdlc-strategy-reviewer', stage: 'strategy-review' });
    expect(all.startOf(L) && 'model' in (all.startOf(L) as StartEntry), 'no model on the strategy-review entry').toBe(false);

    await strategyRound(root, L, 1, planned, 'revise');
    all = await classifyAll(root);
    expect(all.item(L)).toMatchObject({ stage: 'plan-revise', round: 2 });
    expect(all.startOf(L), 'round 2 below upgradeAfterFailedRounds').toMatchObject({ agent: 'sdlc-planner', stage: 'plan-revise', round: 2, model: 'haiku' });

    const replanned = await planningCommit(root, L, 'second');
    await strategyRound(root, L, 2, replanned, 'revise');
    all = await classifyAll(root);
    expect(all.item(L)).toMatchObject({ stage: 'plan-revise', round: 3 });
    expect(all.startOf(L), 'at upgradeAfterFailedRounds the upgrade model replaces haiku').toMatchObject({ stage: 'plan-revise', round: 3, model: 'opus' });
    expect(all.startOf(L)?.prompt).toContain('Scope: upgraded');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0294-10000000_TC-IMPLEMENTER-MODEL
  it('WI-0294-10000000_TC-IMPLEMENTER-MODEL starts the implementer on haiku for a low score in implement, resume and rework, and not the reviewer', async () => {
    const LI = 'WI-0951';
    const root = await scoreRepository({ 'WI-0950': request('a request that only gives the repository a first commit') });
    await write(root, `${ITEMS}/${LI}/work-item.json`, workItem(LI, 'planned', { dependsOn: [] }));
    await write(root, `${ITEMS}/${LI}/${SCORE_FILE}`, scoreRecord(LI, { risk: 'moderate' }));
    await write(root, `${ITEMS}/${LI}/steps/${LI}-20000000-implementation.yaml`, `taskUid: ${LI}-20000000\n${task('implementation', 'planned')}`);
    await write(root, `${ITEMS}/${LI}/steps/${LI}-30000000-review.yaml`, task('review', 'planned'));
    await commitAll(root, `${LI} planned with a score`);
    await recordConfig(root, 'on');
    const commitImplementation = (status: string, note: string, message: string) => commitOn(root, `${LI}-branch`, {
      [`${ITEMS}/${LI}/steps/${LI}-20000000-implementation.yaml`]: `taskUid: ${LI}-20000000\n${task('implementation', status, null, note)}`,
    }, message);

    let all = await classifyAll(root);
    expect(all.item(LI).stage).toBe('implement');
    expect(all.startOf(LI), 'implement on haiku, read from the primary branch').toMatchObject({ agent: 'sdlc-implementer', stage: 'implement', model: 'haiku' });

    await commitImplementation('active', '', `${LI} in progress`);
    const scopeRequest = ['scope-request', '--work-item', LI, '--task', `${LI}-20000000`, '--by', 'sdlc-implementer', '--reason', 'r', '--path', 'tests/a.test.ts'];
    expect((await state(root, scopeRequest)).status).toBe(0);
    expect((await classifyAll(root)).item(LI).stage).toBe('scope-request-review');
    await commitImplementation('active', 'ownedPaths extended', `${LI} scope`);
    expect((await state(root, ['scope-resolve', '--work-item', LI, '--decision', 'approved', '--by', 'sdlc-scope-request-reviewer'])).status).toBe(0);
    all = await classifyAll(root);
    expect(all.item(LI).stage).toBe('resume');
    expect(all.startOf(LI), 'resume on haiku').toMatchObject({ agent: 'sdlc-implementer', stage: 'resume', model: 'haiku' });

    await commitImplementation('implemented', '', `${LI} implemented`);
    all = await classifyAll(root);
    expect(all.item(LI).stage).toBe('review');
    expect(all.startOf(LI), 'the reviewer keeps its declared model').toMatchObject({ agent: 'sdlc-reviewer', stage: 'review' });
    expect(all.startOf(LI) && 'model' in (all.startOf(LI) as StartEntry), 'no model on the review entry').toBe(false);

    await commitOn(root, `${LI}-branch`, { [`${ITEMS}/${LI}/steps/${LI}-30000000-review.yaml`]: task('review', 'reviewed', { decision: 'changes_requested' }) }, `${LI} review round 1`);
    all = await classifyAll(root);
    expect(all.item(LI).stage).toBe('rework');
    expect(all.startOf(LI), 'rework on haiku').toMatchObject({ agent: 'sdlc-implementer', stage: 'rework', model: 'haiku' });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0294-10000000_TC-MODEL-NOT-LOW
  it('WI-0294-10000000_TC-MODEL-NOT-LOW leaves the models as they were for a missing, higher or invalid score', async () => {
    const [M1, M2, I1, I2] = ['WI-0961', 'WI-0962', 'WI-0963', 'WI-0964'];
    const [PM, PN] = ['WI-0965', 'WI-0966'];
    const root = await scoreRepository({ [M1]: request('M1'), [M2]: request('M2'), [I1]: request('I1'), [I2]: request('I2') });
    await scoreOnPlanningBranch(root, M1, scoreRecord(M1, { complexity: 'moderate' }));
    await scoreOnPlanningBranch(root, M2, scoreRecord(M2, { levelOfEffort: 'high' }));
    await scoreOnPlanningBranch(root, I1, scoreRecord(I1, { complexity: 'low' }));
    await scoreOnPlanningBranch(root, I2, 'this is not json\n');
    for (const id of [PM, PN]) {
      await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned', { dependsOn: [] }));
    }
    await write(root, `${ITEMS}/${PM}/${SCORE_FILE}`, scoreRecord(PM, { complexity: 'moderate' }));
    await commitAll(root, 'planned work items');
    await recordConfig(root, 'on');

    const all = await classifyAll(root);
    for (const id of [M1, M2, I1, I2]) {
      expect(all.item(id).stage, `${id} is plan, not score`).toBe('plan');
      expect(all.item(id).model, `${id}: no model on the item`).toBeUndefined();
      expect(all.startOf(id), id).toMatchObject({ agent: 'sdlc-planner', stage: 'plan' });
      expect(all.startOf(id) && 'model' in (all.startOf(id) as StartEntry), `${id}: no model on the start entry`).toBe(false);
    }
    for (const id of [PM, PN]) {
      expect(all.item(id).stage, id).toBe('implement');
      expect(all.startOf(id), id).toMatchObject({ agent: 'sdlc-implementer', stage: 'implement' });
      expect(all.startOf(id) && 'model' in (all.startOf(id) as StartEntry), `${id}: no model on the start entry`).toBe(false);
    }
  }, TIMEOUT);
});
