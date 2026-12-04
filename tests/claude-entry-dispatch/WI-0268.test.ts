/**
 * Tests of WI-0268: the cap `caps.requestAcceptor` of the orchestrator configuration, and the start of the
 * `sdlc-request-acceptor` agent for the stage `accept` in the start list of the dispatch preview (through the
 * adapter over src/core/work-item-dispatch-agents.ts). Every test builds a temporary Git repository (FIX-ACCEPT-REPO)
 * or a temporary launch repository (FIX-LAUNCH-REPO); none reads this repository's own `.docs` data, and HOME points
 * at an empty temporary directory, so no user configuration is read. The shared helpers come from
 * tests/support/claude-entry-dispatch.ts.
 */
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { userRepositoryDirectory } from '../support/configuration-layers.js';
import {
  cleanupTemporaryDirectories, commitAll, git, ITEMS, pinRoundLimits, preview, ROUND_LIMITS, state, trackTemporaryDirectory, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
const GUIDELINES = '.docs/repository-guidelines.md';
const launcher = join(resolve(import.meta.dirname, '..', '..'), 'scripts', 'launch.mjs');
const ACCEPTOR = 'sdlc-request-acceptor';

const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0268-home-')));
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

afterEach(cleanupTemporaryDirectories);

// ---------------------------------------------------------------------------------------------------------------
// FIX-LAUNCH-REPO

interface LaunchRepository {
  readonly root: string;
  readonly directory: string;
  readonly file: string;
  readonly env: NodeJS.ProcessEnv;
}

/** A Git repository on master with a temporary HOME and a stub `claude` that fails, so `--print-config` never starts a session. */
async function launchRepository(): Promise<LaunchRepository> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0268-launch-')));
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
  const sdlcHome = join(parent, 'home', '.sdlc');
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: join(parent, 'home'), SDLC_HOME: sdlcHome, PATH: `${bin}:${process.env.PATH ?? ''}` });
  delete env.SDLC_CONFIG;
  // `caps` is machine-scope: the repository's own settings live in the per-user repository file of the sdlc home.
  const directory = await userRepositoryDirectory(sdlcHome, root);
  return { root, directory, file: join(directory, 'config.json'), env };
}

function printConfig(repository: LaunchRepository): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const run = spawnSync(process.execPath, [launcher, '--repository', repository.root, '--print-config'], { encoding: 'utf8', env: repository.env, cwd: repository.root });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

interface PrintedConfig {
  readonly config: { readonly caps: Record<string, unknown> } & Record<string, unknown>;
}

describe('the cap of the request acceptor (WI-0268)', () => {
  // SDLC-TEST-CASE: WI-0268-10000000_TC-CONFIG-CAP
  it('WI-0268-10000000_TC-CONFIG-CAP caps.requestAcceptor defaults to 1, takes a repository file\'s value, and refuses 0 naming the file and the key', async () => {
    const repository = await launchRepository();
    const first = printConfig(repository);
    expect(first.status, first.stderr).toBe(0);
    const base = JSON.parse(first.stdout) as PrintedConfig;
    expect(base.config.caps.requestAcceptor, 'the default').toBe(1);

    await mkdir(repository.directory, { recursive: true });
    await writeFile(repository.file, `${JSON.stringify({ caps: { requestAcceptor: 2 } })}\n`);
    const second = printConfig(repository);
    expect(second.status, second.stderr).toBe(0);
    const layered = JSON.parse(second.stdout) as PrintedConfig;
    expect(layered.config.caps.requestAcceptor, 'the repository file\'s value').toBe(2);
    expect(layered.config, 'every other key as without the file').toEqual({ ...base.config, caps: { ...base.config.caps, requestAcceptor: 2 } });

    await writeFile(repository.file, `${JSON.stringify({ caps: { requestAcceptor: 0 } })}\n`);
    const refused = printConfig(repository);
    expect(refused.status, 'exit 1').toBe(1);
    expect(refused.stdout, 'nothing on stdout').toBe('');
    expect(refused.stderr, 'names the repository file').toContain(repository.file);
    expect(refused.stderr, 'names the key').toContain('caps.requestAcceptor');
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-ACCEPT-REPO

/** A guidelines file `sdlc guidelines validate` accepts. */
const GUIDELINES_TEXT = [
  '---', 'version: 1', 'updated: 2026-12-01', 'owner: tests', '---', '# Guidelines', '',
  '## Vision', '', '### Now', '', '### Direction', '', '## Scope', '', '- SCOPE-1: Any work item of this repository.', '',
  '## Bounds', '', '## Constraints', '', '## Roadmap', '', '### Now', '', '### Next', '', '### Later', '', '### Not planned', '', '## Change log', '',
].join('\n');

/** A request in the front-matter form; with `decision` it records an accepted request, which is planned. */
function request(title: string, decision?: 'accepted'): string {
  return [
    '---', `title: ${title}`, 'priority: medium',
    ...(decision === undefined ? [] : [
      'acceptance:', `  decision: ${decision}`, '  reason: "Decided by the test."', '  guidelinesVersion: 1', '  decidedBy: tests', '  decidedAt: 2026-12-01T18:00:00Z',
    ]),
    '---', '', `Request ${title}.`, '',
  ].join('\n');
}

// U1 and U2 have no decision; P is an accepted request, which is planned.
const U1 = 'WI-0101';
const U2 = 'WI-0102';
const P = 'WI-0103';

/** The orchestrator configuration of the preview: the round limits, a planner cap that lets P start, and the given acceptance setting and acceptor cap. */
async function recordConfig(root: string, options: { readonly acceptance: 'on' | 'off'; readonly requestAcceptor?: number }): Promise<void> {
  const caps = { planner: 10, ...(options.requestAcceptor === undefined ? {} : { requestAcceptor: options.requestAcceptor }) };
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ ...ROUND_LIMITS, caps, acceptance: options.acceptance }, null, 2)}\n`);
}

/** One accepted request on master, with valid guidelines, the acceptance setting on and the default caps. */
async function acceptRepository(): Promise<string> {
  const root = await realpath(trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0268-accept-'))));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `${ITEMS}/${P}/work-item-request.md`, request('P', 'accepted'));
  await write(root, GUIDELINES, GUIDELINES_TEXT);
  await commitAll(root, 'accepted request and guidelines');
  await pinRoundLimits(root);
  await recordConfig(root, { acceptance: 'on' });
  return root;
}

/** Adds the two requests without a decision, U1 and U2, to master. */
async function addUndecidedRequests(root: string): Promise<void> {
  await write(root, `${ITEMS}/${U1}/work-item-request.md`, request('U1'));
  await write(root, `${ITEMS}/${U2}/work-item-request.md`, request('U2'));
  await commitAll(root, 'requests without a decision');
}

interface StartEntry {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly capacity?: string;
  readonly prompt: string;
}

interface Classification {
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string }>;
  readonly start: readonly StartEntry[];
}

async function classifyWithStart(root: string): Promise<{ readonly stages: ReadonlyMap<string, string>; readonly start: readonly StartEntry[] }> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): Classification };
  const result = classifyRepository(root);
  return { stages: new Map(result.items.map((item) => [item.workItemId, item.stage])), start: result.start };
}

/** The four default lines of a prompt for a work item of the repository `root`. */
function promptOf(root: string, id: string, stage: string): string {
  return [`Repository: ${root}`, 'Primary branch: master', `Work item: ${id}`, `Stage: ${stage}`].join('\n');
}

describe('the start of the request acceptor in the dispatch preview (WI-0268)', () => {
  // SDLC-TEST-CASE: WI-0268-10000000_TC-PREVIEW-STARTS-ACCEPTOR
  it('WI-0268-10000000_TC-PREVIEW-STARTS-ACCEPTOR starts sdlc-request-acceptor for accept items, as many as caps.requestAcceptor allows', async () => {
    const root = await acceptRepository();
    const planner = (start: readonly StartEntry[]) => start.filter((entry) => entry.agent === 'sdlc-planner');
    const without = planner((await classifyWithStart(root)).start);
    expect(without.map((entry) => entry.workItemId), 'the planner entry of the accepted request, without U1 and U2').toEqual([P]);
    await addUndecidedRequests(root);

    const byDefault = await classifyWithStart(root);
    expect([byDefault.stages.get(U1), byDefault.stages.get(U2)], 'both are accept').toEqual(['accept', 'accept']);
    const acceptors = byDefault.start.filter((entry) => entry.agent === ACCEPTOR);
    expect(acceptors, 'one acceptor under the default cap').toHaveLength(1);
    expect(acceptors[0]?.workItemId, 'the first accept candidate in start-list order').toBe(U1);
    expect(acceptors[0]?.stage).toBe('accept');
    expect(acceptors[0]?.capacity).toBe('regular');
    expect(acceptors[0]?.prompt).toBe(promptOf(root, U1, 'accept'));
    expect(planner(byDefault.start), 'the planner entry is unchanged').toEqual(without);

    await recordConfig(root, { acceptance: 'on', requestAcceptor: 2 });
    const two = await classifyWithStart(root);
    expect([two.stages.get(U1), two.stages.get(U2)]).toEqual(['accept', 'accept']);
    expect(two.start.filter((entry) => entry.agent === ACCEPTOR).map((entry) => [entry.workItemId, entry.stage, entry.prompt]), 'both under a cap of 2').toEqual([
      [U1, 'accept', promptOf(root, U1, 'accept')],
      [U2, 'accept', promptOf(root, U2, 'accept')],
    ]);
    expect(planner(two.start), 'the planner entry is unchanged').toEqual(without);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0268-10000000_TC-PREVIEW-CAP-HELD
  it('WI-0268-10000000_TC-PREVIEW-CAP-HELD a running accept claim fills the request acceptor cap, and no acceptor starts with the acceptance setting off', async () => {
    const root = await acceptRepository();
    await addUndecidedRequests(root);
    const claimed = await state(root, ['claim', '--work-item', U1, '--stage', 'accept', '--agent', ACCEPTOR]);
    expect(claimed.status, JSON.stringify(claimed.output)).toBe(0);

    const held = await classifyWithStart(root);
    expect(held.stages.get(U2), 'U2 still waits for its decision').toBe('accept');
    expect(held.start.filter((entry) => entry.agent === ACCEPTOR), 'the claim counts against the cap').toEqual([]);
    expect(held.start.filter((entry) => entry.agent === 'sdlc-planner').map((entry) => entry.workItemId), 'the planner entry is unchanged').toEqual([P]);

    // The claim is what holds the cap: with a cap of 2 the second accept item starts beside it.
    await recordConfig(root, { acceptance: 'on', requestAcceptor: 2 });
    const room = await classifyWithStart(root);
    expect(room.start.filter((entry) => entry.agent === ACCEPTOR).map((entry) => entry.workItemId), 'a cap of 2 leaves room beside the claim').toEqual([U2]);

    await recordConfig(root, { acceptance: 'on' });
    const released = await state(root, ['release', '--work-item', U1]);
    expect(released.status, JSON.stringify(released.output)).toBe(0);
    await recordConfig(root, { acceptance: 'off' });
    const off = await classifyWithStart(root);
    expect([...off.stages.values()].includes('accept'), 'no item is accept').toBe(false);
    expect([U1, U2, P].map((id) => off.stages.get(id)), 'the requests go to planning as before').toEqual(['plan', 'plan', 'plan']);
    expect(off.start.filter((entry) => entry.agent === ACCEPTOR), 'no acceptor starts').toEqual([]);
    expect(off.start.filter((entry) => entry.agent === 'sdlc-planner').map((entry) => entry.workItemId).sort(), 'planners as the planner cap allows').toEqual([U1, U2, P]);
  }, TIMEOUT);
});
