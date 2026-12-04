/**
 * Tests of WI-0267: the orchestrator configuration key `acceptance`, and the stage `accept` of the dispatch classification (src/core/work-item-dispatch-agents.ts, through the preview adapter) and
 * of `sdlc work-item dispatch`. Every test builds temporary Git repositories (FIX-STAGE-REPO) or a temporary launch
 * repository (FIX-LAUNCH-REPO); none reads this repository's own `.docs` data, and HOME points at an empty temporary
 * directory, so no user configuration is read. The shared helpers come from tests/support/claude-entry-dispatch.ts.
 */
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveConfiguration } from '../../.claude/scripts/sdlc-configuration.mjs';
import { main } from '../../src/cli/main.js';
import { repositoryIdentity } from '../../src/core/repository-identity.js';
import { START_ORDER } from '../../src/core/work-item-dispatch-agents.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  cleanupTemporaryDirectories, commitAll, git, ITEMS, pinRoundLimits, preview, ROUND_LIMITS, scripts, state, trackTemporaryDirectory, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
const GUIDELINES = '.docs/repository-guidelines.md';
const DISPATCH_SCHEMA_PATH = 'sdlc-cli-work-item-dispatch/v1/sdlc-cli-work-item-dispatch.schema.json';
const sdlcCheckout = resolve(import.meta.dirname, '..', '..');
const launcher = join(sdlcCheckout, 'scripts', 'launch.mjs');

const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0267-home-')));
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
// FIX-VALID-GUIDELINES and the requests of FIX-STAGE-REPO

/** A guidelines file `sdlc guidelines validate` accepts; without `owner` it does not. */
function guidelines(valid: boolean): string {
  return [
    '---', 'version: 1', 'updated: 2026-12-01', ...(valid ? ['owner: tests'] : []), '---', '# Guidelines', '',
    '## Vision', '', '### Now', '', '### Direction', '', '## Scope', '', '- SCOPE-1: Any work item of this repository.', '',
    '## Bounds', '', '## Constraints', '', '## Roadmap', '', '### Now', '', '### Next', '', '### Later', '', '### Not planned', '', '## Change log', '',
  ].join('\n');
}

interface RequestOptions {
  readonly dependsOn?: readonly string[];
  readonly decision?: 'accepted' | 'rejected';
  readonly withdrawn?: boolean;
}

/** A work-item-request.md in the front-matter form, with the optional decision, `dependsOn` and withdrawn status. */
function request(title: string, options: RequestOptions = {}): string {
  return [
    '---', `title: ${title}`, 'priority: medium',
    ...(options.dependsOn === undefined ? [] : ['dependsOn:', ...options.dependsOn.map((id) => `  - ${id}`)]),
    ...(options.withdrawn === true ? ['status: withdrawn'] : []),
    ...(options.decision === undefined ? [] : [
      'acceptance:', `  decision: ${options.decision}`, '  reason: "Decided by the test."', '  guidelinesVersion: 1', '  decidedBy: tests', '  decidedAt: 2026-12-01T18:00:00Z',
    ]),
    '---', '', `Request ${title}.`, '',
  ].join('\n');
}

// U no decision; UD no decision with a dependency that has no work-item.json; A accepted; AD accepted with that dependency;
// R rejected with it; X withdrawn; DEP the request-only dependency itself.
const DEP = 'WI-0100';
const U = 'WI-0101';
const UD = 'WI-0102';
const A = 'WI-0103';
const AD = 'WI-0104';
const R = 'WI-0105';
const X = 'WI-0106';
const A2 = 'WI-0107';

/** FIX-STAGE-REPO: the committed requests above on master; other requests are added by the tests that need them. */
async function stageRepository(): Promise<string> {
  const root = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0267-stage-')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `${ITEMS}/${DEP}/work-item-request.md`, request('Dependency'));
  await write(root, `${ITEMS}/${U}/work-item-request.md`, request('U'));
  await write(root, `${ITEMS}/${UD}/work-item-request.md`, request('UD', { dependsOn: [DEP] }));
  await write(root, `${ITEMS}/${A}/work-item-request.md`, request('A', { decision: 'accepted' }));
  await write(root, `${ITEMS}/${AD}/work-item-request.md`, request('AD', { decision: 'accepted', dependsOn: [DEP] }));
  await write(root, `${ITEMS}/${R}/work-item-request.md`, request('R', { decision: 'rejected', dependsOn: [DEP] }));
  await write(root, `${ITEMS}/${X}/work-item-request.md`, request('X', { withdrawn: true }));
  await commitAll(root, 'requests');
  await pinRoundLimits(root);
  return root;
}

async function commitGuidelines(root: string, valid: boolean): Promise<void> {
  await write(root, GUIDELINES, guidelines(valid));
  await commitAll(root, valid ? 'guidelines' : 'invalid guidelines');
}

/** The orchestrator configuration of the preview: the round limits, a planner cap that lets every candidate start, and `acceptance`. */
async function recordPreviewConfig(root: string, acceptance: 'on' | 'off' | undefined): Promise<void> {
  const config = { ...ROUND_LIMITS, caps: { planner: 10 }, ...(acceptance === undefined ? {} : { acceptance }) };
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify(config, null, 2)}\n`);
}

interface PreviewItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly round?: number;
  readonly dependsOn?: readonly string[];
}

interface PreviewStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
}

interface PreviewResult {
  readonly items: readonly PreviewItem[];
  readonly start: readonly PreviewStart[];
}

async function classifyWithStart(root: string): Promise<{ readonly byId: Map<string, PreviewItem>; readonly start: readonly PreviewStart[] }> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): PreviewResult };
  const result = classifyRepository(root);
  return { byId: new Map(result.items.map((item) => [item.workItemId, item])), start: result.start };
}

function stageOf(byId: ReadonlyMap<string, PreviewItem>, id: string): PreviewItem {
  const found = byId.get(id);
  expect(found, `${id} is classified`).toBeDefined();
  return found as PreviewItem;
}

// ---------------------------------------------------------------------------------------------------------------
// The configuration key

interface LaunchRepository {
  readonly root: string;
  readonly file: string;
  readonly env: NodeJS.ProcessEnv;
}

/** FIX-LAUNCH-REPO: a Git repository on master with a temporary HOME and a stub `claude` that fails. */
async function launchRepository(): Promise<LaunchRepository> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0267-launch-')));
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
  // Since WI-0283 the repository's own configuration file is the per-user repository file of its sdlc home.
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
 * The resolution of WI-0283 with an sdlc home of its own: `<home>/config.json` is the user layer and the per-user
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

describe('the acceptance setting of the orchestrator configuration (WI-0267)', () => {
  // SDLC-TEST-CASE: WI-0267-10000000_TC-CONFIG-SETTING
  it('WI-0267-10000000_TC-CONFIG-SETTING defaults acceptance to off, accepts on in both configuration files, and shows it in --print-config', async () => {
    const repository = await launchRepository();
    const first = printConfig(repository);
    expect(first.status, first.stderr).toBe(0);
    const base = JSON.parse(first.stdout) as { config: Record<string, unknown> };
    expect(base.config.acceptance, 'off without a file that sets it').toBe('off');

    await mkdir(dirname(repository.file), { recursive: true });
    await jsonFile(dirname(repository.file), 'config.json', { acceptance: 'on' });
    const second = printConfig(repository);
    expect(second.status, second.stderr).toBe(0);
    const layered = JSON.parse(second.stdout) as { config: Record<string, unknown> };
    expect(layered.config.acceptance).toBe('on');
    expect(layered.config, 'every other key as without the setting').toEqual({ ...base.config, acceptance: 'on' });

    const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0267-files-')));
    await jsonFile(directory, 'config.json', { acceptance: 'on' });
    const fromSdlcFile = resolveWithFiles(directory);
    expect(fromSdlcFile.problems).toEqual([]);
    expect(fromSdlcFile.config?.acceptance, 'on set only in the user file').toBe('on');
    await mkdir(join(directory, 'repositories', 'repository-01234567'), { recursive: true });
    await jsonFile(join(directory, 'repositories', 'repository-01234567'), 'config.json', { acceptance: 'off' });
    const overridden = resolveWithFiles(directory);
    expect(overridden.problems).toEqual([]);
    expect(overridden.config?.acceptance, 'the per-user repository file wins over the user file').toBe('off');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0267-10000000_TC-CONFIG-REFUSED
  it('WI-0267-10000000_TC-CONFIG-REFUSED refuses every acceptance value other than on and off, naming the file and the key', async () => {
    const repository = await launchRepository();
    await mkdir(dirname(repository.file), { recursive: true });
    for (const value of ['yes', true, 'ON']) {
      await jsonFile(dirname(repository.file), 'config.json', { acceptance: value });
      const run = printConfig(repository);
      const label = JSON.stringify(value);
      expect(run.status, `${label}: exit 1`).toBe(1);
      expect(run.stdout, `${label}: nothing on stdout`).toBe('');
      expect(run.stderr, `${label}: names the repository file`).toContain(repository.file);
      expect(run.stderr, `${label}: names the key`).toContain('acceptance');
    }

    const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0267-files-')));
    const userFile = await jsonFile(directory, 'config.json', { acceptance: 'yes' });
    const resolved = resolveWithFiles(directory);
    expect(resolved.config, 'no configuration').toBeUndefined();
    expect(resolved.problems.length).toBeGreaterThan(0);
    expect(resolved.problems.join('\n')).toContain(userFile);
    expect(resolved.problems.join('\n')).toContain('acceptance');
    expect(resolved.file).toBe(userFile);
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// The dispatch preview

describe('the accept stage of the dispatch preview (WI-0267)', () => {
  // SDLC-TEST-CASE: WI-0267-10000000_TC-PREVIEW-STAGE-ON
  it('WI-0267-10000000_TC-PREVIEW-STAGE-ON gives an undecided request accept, a rejected one other, and starts no agent for accept', async () => {
    const root = await stageRepository();
    await commitGuidelines(root, true);
    await recordPreviewConfig(root, 'on');

    const { byId, start } = await classifyWithStart(root);

    expect(stageOf(byId, U).stage).toBe('accept');
    expect(stageOf(byId, UD).stage, 'checked before any dependency wait').toBe('accept');
    expect(stageOf(byId, A).stage, 'an accepted request is planned').toBe('plan');
    expect(stageOf(byId, AD).stage).toBe('blocked');
    expect(stageOf(byId, AD).reason).toBe(`waits for planning of ${DEP}`);
    expect(stageOf(byId, R).stage).toBe('other');
    expect(stageOf(byId, R).reason).toContain('rejected');
    expect(stageOf(byId, X).stage).toBe('other');
    expect(stageOf(byId, DEP).stage, 'the dependency is itself undecided').toBe('accept');
    expect(start.map((entry) => [entry.workItemId, entry.agent, entry.stage]), 'one acceptor under the default cap (WI-0268), and one planner, for the accepted request').toEqual([[DEP, 'sdlc-request-acceptor', 'accept'], [A, 'sdlc-planner', 'plan']]);

    expect(START_ORDER[START_ORDER.indexOf('accept') + 1], 'accept directly before plan').toBe('plan');
    expect(START_ORDER.filter((stage) => stage !== 'accept'), 'every other stage keeps its place').toEqual(
      ['plan-integrate', 'integrate', 'rebase', 'review', 'strategy-review', 'scope-request-review', 'amendment-review', 'rework', 'resume', 'implement', 'plan-revise', 'plan', 'score'],
    );
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0267-10000000_TC-PREVIEW-GUIDELINES-BLOCKED
  it('WI-0267-10000000_TC-PREVIEW-GUIDELINES-BLOCKED holds an undecided request blocked, naming the missing or invalid guidelines', async () => {
    const root = await stageRepository();
    await recordPreviewConfig(root, 'on');
    // A valid copy that is only in the working tree is never read.
    await write(root, GUIDELINES, guidelines(true));

    const missing = await classifyWithStart(root);
    expect(stageOf(missing.byId, U).stage).toBe('blocked');
    expect(stageOf(missing.byId, U).reason).toContain(GUIDELINES);
    expect(stageOf(missing.byId, U).reason).toContain('missing');
    expect(stageOf(missing.byId, A).stage).toBe('plan');
    expect(stageOf(missing.byId, R).stage).toBe('other');
    expect(missing.start.some((entry) => entry.workItemId === U), 'no start entry names U').toBe(false);
    expect(missing.start.some((entry) => entry.workItemId === A), 'the accepted request still starts a planner').toBe(true);

    await commitGuidelines(root, false);
    const invalid = await classifyWithStart(root);
    expect(stageOf(invalid.byId, U).stage).toBe('blocked');
    expect(stageOf(invalid.byId, U).reason).toContain(GUIDELINES);
    expect(stageOf(invalid.byId, U).reason).toContain('does not validate');
    expect(stageOf(invalid.byId, U).reason, 'the two causes are told apart').not.toBe(stageOf(missing.byId, U).reason);
    expect(stageOf(invalid.byId, A).stage).toBe('plan');
    expect(stageOf(invalid.byId, R).stage).toBe('other');
    expect(invalid.start.some((entry) => entry.workItemId === U)).toBe(false);
    expect(invalid.start.some((entry) => entry.workItemId === A)).toBe(true);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0267-10000000_TC-PREVIEW-STAGE-OFF
  it('WI-0267-10000000_TC-PREVIEW-STAGE-OFF classifies requests as today with the setting off, and a rejected request as other', async () => {
    const root = await stageRepository();
    await recordPreviewConfig(root, undefined);

    const { byId, start } = await classifyWithStart(root);

    for (const id of [U, A]) {
      expect(stageOf(byId, id).stage, id).toBe('plan');
      expect(stageOf(byId, id).reason, id).toBe('work item is written (request only)');
    }
    for (const id of [UD, AD]) {
      expect(stageOf(byId, id).stage, id).toBe('blocked');
      expect(stageOf(byId, id).reason, id).toBe(`waits for planning of ${DEP}`);
    }
    expect(stageOf(byId, R).stage).toBe('other');
    expect(stageOf(byId, R).reason).toContain('rejected');
    expect([...byId.values()].some((item) => item.stage === 'accept'), 'no item is accept').toBe(false);
    expect(start.map((entry) => entry.workItemId).sort()).toEqual([DEP, U, A].sort());

    const waited = await state(root, ['wait-planning', '--work-item', U, '--on', DEP, '--by', 'sdlc-planner', '--reason', 'needs the dependency']);
    expect(waited.status, JSON.stringify(waited.output)).toBe(0);
    const afterWait = await classifyWithStart(root);
    expect(stageOf(afterWait.byId, U).stage).toBe('blocked');
    expect(stageOf(afterWait.byId, U).reason).toBe(`waits for planning of ${DEP}`);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0267-10000000_TC-PREVIEW-PLANNING-BRANCH
  it('WI-0267-10000000_TC-PREVIEW-PLANNING-BRANCH counts a planning branch with planning commits as accepted and one without as not', async () => {
    const root = await stageRepository();
    await write(root, `${ITEMS}/${A2}/work-item-request.md`, request('A2'));
    await commitAll(root, 'A2 request');
    await recordPreviewConfig(root, 'on');
    // U has begun planning: one commit under its directory on U-planning. A2 has a planning branch at master and no commit.
    await git(root, ['branch', `${A2}-planning`, 'master']);
    await git(root, ['switch', '--quiet', '-c', `${U}-planning`, 'master']);
    await write(root, `${ITEMS}/${U}/steps/${U}-10000000-test-strategy.yaml`, 'taskType: test-strategy\n');
    await commitAll(root, `${U} planning`);
    await git(root, ['switch', '--quiet', 'master']);

    const withoutGuidelines = await classifyWithStart(root);
    expect(stageOf(withoutGuidelines.byId, U).stage, 'U is in its planning stage of today').toBe('strategy-review');
    expect(stageOf(withoutGuidelines.byId, U).round).toBe(1);
    expect(stageOf(withoutGuidelines.byId, A2).stage).toBe('blocked');
    expect(stageOf(withoutGuidelines.byId, A2).reason).toContain('missing');

    await commitGuidelines(root, true);
    const withGuidelines = await classifyWithStart(root);
    expect(stageOf(withGuidelines.byId, U).stage).toBe('strategy-review');
    expect(stageOf(withGuidelines.byId, U).round).toBe(1);
    expect(stageOf(withGuidelines.byId, A2).stage).toBe('accept');
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// sdlc work-item dispatch

interface DispatchItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly dependsOn?: readonly string[];
}

interface DispatchReport {
  readonly schema: string;
  readonly items: readonly DispatchItem[];
}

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

async function dispatch(root: string): Promise<{ readonly report: DispatchReport; readonly byId: Map<string, DispatchItem> }> {
  const result = await run(['work-item', 'dispatch', '--json'], root);
  expect(result.code, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout) as DispatchReport;
  expect(await validateAgainstSchema(DISPATCH_SCHEMA_PATH, report), 'the report validates against the schema').toEqual([]);
  return { report, byId: new Map(report.items.map((entry) => [entry.workItemId, entry])) };
}

function dispatchItem(byId: ReadonlyMap<string, DispatchItem>, id: string): DispatchItem {
  const found = byId.get(id);
  expect(found, `${id} is classified`).toBeDefined();
  return found as DispatchItem;
}

const DEPENDENCY_REASON = `request waits on dependencies without a work-item.json: ${DEP}`;

async function recordConfig(root: string, content: string): Promise<void> {
  await write(root, '.git/sdlc-orchestrator/config.json', content);
}

describe('sdlc work-item dispatch and the accept stage (WI-0267)', () => {
  // SDLC-TEST-CASE: WI-0267-10000000_TC-DISPATCH-STAGES
  it('WI-0267-10000000_TC-DISPATCH-STAGES classifies requests by the table, reading the setting from the recorded configuration', async () => {
    const root = await stageRepository();
    await commitGuidelines(root, true);

    const off = await dispatch(root);
    for (const id of [U, A]) expect(dispatchItem(off.byId, id).stage, `${id} without the recorded setting`).toBe('plan');
    for (const id of [UD, AD]) {
      expect(dispatchItem(off.byId, id).stage, id).toBe('blocked');
      expect(dispatchItem(off.byId, id).reason, id).toBe(DEPENDENCY_REASON);
    }
    expect(dispatchItem(off.byId, R).stage).toBe('other');
    expect(dispatchItem(off.byId, R).reason).toContain('rejected');
    expect(dispatchItem(off.byId, X).stage).toBe('other');
    expect(off.report.items.some((entry) => entry.stage === 'accept')).toBe(false);

    await recordConfig(root, `${JSON.stringify({ acceptance: 'on' })}\n`);
    const on = await dispatch(root);
    expect(dispatchItem(on.byId, U).stage).toBe('accept');
    expect(dispatchItem(on.byId, UD).stage, 'checked before any dependency wait').toBe('accept');
    expect(dispatchItem(on.byId, A).stage).toBe('plan');
    expect(dispatchItem(on.byId, AD).stage).toBe('blocked');
    expect(dispatchItem(on.byId, AD).reason).toBe(DEPENDENCY_REASON);
    expect(dispatchItem(on.byId, R).stage).toBe('other');

    await git(root, ['switch', '--quiet', '-c', `${U}-planning`, 'master']);
    await write(root, `${ITEMS}/${U}/steps/${U}-10000000-test-strategy.yaml`, 'taskType: test-strategy\n');
    await commitAll(root, `${U} planning`);
    await git(root, ['switch', '--quiet', 'master']);
    const planned = await dispatch(root);
    expect(dispatchItem(planned.byId, U).stage, 'planning commits count as accepted').toBe('plan');
    expect(dispatchItem(planned.byId, UD).stage).toBe('accept');

    const help = await run(['work-item', 'dispatch', '--help'], root);
    expect(help.stdout.replace(/\s+/gu, ' ')).toContain('its stage (accept, plan,');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0267-10000000_TC-DISPATCH-GUIDELINES-BLOCKED
  it('WI-0267-10000000_TC-DISPATCH-GUIDELINES-BLOCKED holds an undecided request blocked on missing or invalid guidelines and treats an unusable configuration as off', async () => {
    const root = await stageRepository();
    await recordConfig(root, `${JSON.stringify({ acceptance: 'on' })}\n`);

    const missing = await dispatch(root);
    expect(dispatchItem(missing.byId, U).stage).toBe('blocked');
    expect(dispatchItem(missing.byId, U).reason).toContain(GUIDELINES);
    expect(dispatchItem(missing.byId, U).reason).toContain('missing');
    expect(dispatchItem(missing.byId, A).stage).toBe('plan');

    await commitGuidelines(root, false);
    const invalid = await dispatch(root);
    expect(dispatchItem(invalid.byId, U).stage).toBe('blocked');
    expect(dispatchItem(invalid.byId, U).reason).toContain(GUIDELINES);
    expect(dispatchItem(invalid.byId, U).reason).toContain('does not validate');
    expect(dispatchItem(invalid.byId, U).reason, 'the two causes are told apart').not.toBe(dispatchItem(missing.byId, U).reason);
    expect(dispatchItem(invalid.byId, A).stage).toBe('plan');

    // An unusable recorded configuration leaves the setting off, and is never an error. The guidelines stay invalid
    // here: a request that is `plan` is not blocked on them.
    for (const content of ['not json at all\n', `${JSON.stringify({ acceptance: 'yes' })}\n`, '[]\n']) {
      await recordConfig(root, content);
      const off = await dispatch(root);
      expect(dispatchItem(off.byId, U).stage, JSON.stringify(content)).toBe('plan');
      expect(off.report.items.some((entry) => entry.stage === 'accept' || entry.reason.includes(GUIDELINES)), JSON.stringify(content)).toBe(false);
    }
  }, TIMEOUT);
});
