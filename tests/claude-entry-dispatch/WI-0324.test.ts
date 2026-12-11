/**
 * Tests of WI-0324: the orchestrator setting `staleLock` `release-integrator-when-clean`, the state-script command
 * `release-stale-integrator-locks` and the failed-check reason of the classification's `stale-lock` entry. Every test builds
 * temporary repositories (FIX-STALE-INTEGRATOR-LOCK, FIX-CONFIGURATION-LAYERS) and runs the state script and the classification
 * as child processes with a temporary HOME and sdlc home, so no test reads this repository's own `.docs` data or orchestrator
 * state, the user's configuration or the sdlc home. The shared helpers come from tests/support/claude-entry-dispatch.ts and
 * tests/support/configuration-layers.ts.
 */
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  childEnvironment, cleanupTemporaryDirectories, fixture, git, gitEnvironment, ITEMS, ROUND_LIMITS, runNode, runStateScript, scripts, trackTemporaryDirectory,
  workItem, write,
} from '../support/claude-entry-dispatch.js';
import {
  COMMITTED_FILE, commitFile, CONFIG_V2, committedFileProblems, configProblems, createLayerFixture, printedDocument, removeLayerFixtures, runLaunch, writeUserRepositoryFile,
} from '../support/configuration-layers.js';

const execFileAsync = promisify(execFile);
const TIMEOUT = 180_000;
const ORCHESTRATOR = '.git/sdlc-orchestrator';
const RELEASING = 'release-integrator-when-clean';
const TODAYS_REASON = 'the integrator lock is held but no integrator is running in this session';

afterEach(async () => {
  await Promise.all([cleanupTemporaryDirectories(), removeLayerFixtures()]);
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-CONFIGURATION-LAYERS

describe('the staleLock setting of the orchestrator configuration (WI-0324)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0324-10000000_TC-CONFIG-VALUES
  it('WI-0324-10000000_TC-CONFIG-VALUES defaults staleLock to needs-user, accepts release-integrator-when-clean in the committed file and the per-user repository file, and has the schema accept both values', async () => {
    const withoutLayer = await createLayerFixture();
    const base = await printedDocument(withoutLayer, [], { environment: { SDLC_HOME: withoutLayer.sdlcHome } });
    expect(base.config.staleLock, 'needs-user without a layer that sets it').toBe('needs-user');

    const committed = await createLayerFixture();
    await commitFile(committed, committed.root, COMMITTED_FILE, { schema: CONFIG_V2, staleLock: RELEASING });
    const fromCommitted = await printedDocument(committed, [], { environment: { SDLC_HOME: committed.sdlcHome } });
    expect(fromCommitted.config.staleLock, 'set in the committed file').toBe(RELEASING);
    expect(fromCommitted.config, 'every other key as without the setting').toEqual({ ...base.config, staleLock: RELEASING });

    const perUser = await createLayerFixture();
    await writeUserRepositoryFile(perUser, perUser.sdlcHome, { staleLock: RELEASING });
    const fromUserFile = await printedDocument(perUser, [], { environment: { SDLC_HOME: perUser.sdlcHome } });
    expect(fromUserFile.config.staleLock, 'set only in the per-user repository file').toBe(RELEASING);
    expect(fromUserFile.config, 'every other key as without the setting').toEqual({ ...base.config, staleLock: RELEASING });

    for (const value of ['needs-user', RELEASING]) {
      expect(await configProblems({ schema: CONFIG_V2, staleLock: value }), `a layer document with ${value}`).toEqual([]);
      expect(await committedFileProblems({ schema: CONFIG_V2, gates: ['yarn test'], staleLock: value }), `a committed-file document with ${value}`).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-CONFIG-REFUSED
  it('WI-0324-10000000_TC-CONFIG-REFUSED refuses every staleLock value other than the two, naming the file and the key, and has the schema reject release', async () => {
    const layered = await createLayerFixture();
    const file = await writeUserRepositoryFile(layered, layered.sdlcHome, { staleLock: 'release' });
    for (const value of ['release', true, 'RELEASE-INTEGRATOR-WHEN-CLEAN']) {
      await writeFile(file, `${JSON.stringify({ staleLock: value })}\n`);
      const label = JSON.stringify(value);
      const run = await runLaunch(layered, ['--print-config'], { environment: { SDLC_HOME: layered.sdlcHome } });
      expect(run.code, `${label}: exit 1`).toBe(1);
      expect(run.stdout, `${label}: nothing on stdout`).toBe('');
      expect(run.stderr, `${label}: names the layer file`).toContain(file);
      expect(run.stderr, `${label}: names the key`).toContain('staleLock');
    }
    expect((await configProblems({ schema: CONFIG_V2, staleLock: 'release' })).length, 'the schema rejects release').toBeGreaterThan(0);
    expect((await committedFileProblems({ schema: CONFIG_V2, gates: ['yarn test'], staleLock: 'release' })).length, 'the committed-file definition rejects release').toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-STALE-INTEGRATOR-LOCK

interface Report {
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
  readonly attention: ReadonlyArray<{ readonly kind: string; readonly stage: string; readonly lock?: string; readonly target?: string; readonly reason?: string }>;
}

interface Released {
  readonly lock: string;
  readonly target: string;
  readonly heldBy: { readonly owner: string; readonly workItemId: string; readonly entryPid: number | null };
  readonly condition: string;
}

interface Context {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sdlcHome: string;
}

/** A fixture repository (WI-0007 is in stage `integrate`, merge target master) with a temporary HOME and sdlc home and `staleLock` as given. */
async function repository(staleLock: string | undefined): Promise<Context> {
  const root = await fixture();
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0324-'))));
  const sdlcHome = join(base, 'sdlc-home');
  await mkdir(join(base, 'home'));
  await mkdir(sdlcHome);
  await setStaleLock(root, staleLock);
  return { root, sdlcHome, env: childEnvironment(join(base, 'home'), sdlcHome) };
}

/** Records the orchestrator configuration of the classification and the state script: the round limits and `staleLock`. */
async function setStaleLock(root: string, staleLock: string | undefined): Promise<void> {
  await write(root, `${ORCHESTRATOR}/config.json`, `${JSON.stringify({ ...ROUND_LIMITS, ...(staleLock === undefined ? {} : { staleLock }) }, null, 2)}\n`);
}

/** Runs the state script; the exit status and its JSON output. */
async function run(context: Context, args: readonly string[]): Promise<{ readonly status: number; readonly output: Record<string, unknown> }> {
  const result = await runStateScript(scripts, context.root, args, context.env);
  return { status: result.status, output: result.stdout.trim() === '' ? {} : JSON.parse(result.stdout) as Record<string, unknown> };
}

/** The classification of the repository (`classifyRepository` of the dispatch preview), computed in a child process. */
async function classified(context: Context): Promise<Report> {
  const module = JSON.stringify(pathToFileURL(join(scripts, 'sdlc-dispatch-preview.mjs')).href);
  const code = `import(${module}).then((preview) => process.stdout.write(JSON.stringify(preview.classifyRepository(${JSON.stringify(context.root)}))));`;
  const result = await runNode(['--input-type=module', '-e', code], context.root, context.env);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Report;
}

function staleLocks(report: Report): Report['attention'] {
  return report.attention.filter((entry) => entry.kind === 'stale-lock');
}

/** The integrator `stale-lock` entry of the primary branch: the only one expected. */
function integratorEntry(report: Report): Report['attention'][number] {
  const entries = staleLocks(report).filter((entry) => entry.lock === 'integrator' && entry.target === 'master');
  expect(entries, 'exactly one stale-lock entry for the integrator lock of master').toHaveLength(1);
  return entries[0] as Report['attention'][number];
}

/** The pid of a process that has ended: a child of this test process that ran to completion. */
function endedPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  if (typeof child.pid !== 'number' || child.status !== 0) throw new Error('could not run a child process');
  return child.pid;
}

/** Records `pid` as the repository's entry session, as scripts/launch.mjs does. */
async function recordEntrySession(root: string, pid: number): Promise<void> {
  await write(root, `${ORCHESTRATOR}/entry.lock/owner.json`, `${JSON.stringify({ pid, name: 'wi-0324-test', repository: root, at: new Date().toISOString() }, null, 2)}\n`);
}

/**
 * Runs `commands` of the state script under an entry session that then ends, after which this test process is the running
 * entry session. Returns the ended session's process id.
 */
async function underEndedSession(context: Context, commands: ReadonlyArray<readonly string[]>): Promise<number> {
  const ended = endedPid();
  await recordEntrySession(context.root, ended);
  for (const args of commands) expect((await run(context, args)).status, `${args.join(' ')} under the ended session`).toBe(0);
  await recordEntrySession(context.root, process.pid);
  return ended;
}

const INTEGRATOR_LOCK = ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007'];

/** The stale lock of the requirement: held by `sdlc-integrator` for WI-0007, taken under an entry session that has ended. */
async function staleIntegratorLock(context: Context): Promise<number> {
  return underEndedSession(context, [INTEGRATOR_LOCK]);
}

function lockFile(root: string, directory = 'sdlc-integrator.lock'): string {
  return join(root, '.git', directory, 'owner.json');
}

async function events(root: string, type: string): Promise<Array<Record<string, unknown>>> {
  let text = '';
  try {
    text = await readFile(join(root, ORCHESTRATOR, 'events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === type);
}

async function exists(path: string): Promise<boolean> {
  return readFile(path).then(() => true, () => false);
}

/** `git -C <directory> <args>`, whose failure is a result: the exit status. A stopped merge, rebase or cherry-pick exits 1. */
async function gitMayFail(directory: string, args: readonly string[]): Promise<number> {
  try {
    await execFileAsync('git', ['-C', directory, '-c', 'user.name=wi-0324 tests', '-c', 'user.email=wi-0324@example.invalid', '-c', 'core.editor=true', ...args], { env: gitEnvironment });
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? 1;
  }
}

/** Commits exactly `files` on the checked-out branch, so the fixture's uncommitted WI-0001 draft stays out. */
async function commitFiles(root: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await git(root, ['add', '--', ...Object.keys(files)]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

/** Expects the command to have released nothing and left the lock exactly as it was. */
async function expectKept(context: Context, before: string, label: string): Promise<void> {
  const result = await run(context, ['release-stale-integrator-locks']);
  expect(result.status, `${label}: exit 0`).toBe(0);
  expect(result.output, `${label}: nothing released`).toEqual({ released: [] });
  expect(await events(context.root, 'stale-lock-released'), `${label}: no stale-lock-released event`).toEqual([]);
  expect(await readFile(lockFile(context.root), 'utf8'), `${label}: the owner record is unchanged`).toBe(before);
}

describe('release-stale-integrator-locks and the stale-lock reason (WI-0324)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0324-10000000_TC-NEEDS-USER-UNCHANGED
  it('WI-0324-10000000_TC-NEEDS-USER-UNCHANGED releases nothing and keeps today\'s reason under needs-user, also after a tracked file is modified', async () => {
    for (const setting of ['needs-user', undefined]) {
      const context = await repository(setting);
      await staleIntegratorLock(context);
      const before = await readFile(lockFile(context.root), 'utf8');
      const label = `staleLock ${setting ?? 'not set'}`;
      await expectKept(context, before, label);
      const clean = integratorEntry(await classified(context));
      expect([clean.stage, clean.reason], `${label}: today's entry`).toEqual(['needs-user', TODAYS_REASON]);

      await write(context.root, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'planned', { note: 'modified' }));
      expect(await git(context.root, ['status', '--porcelain', '--untracked-files=no']), 'a tracked file is modified').toContain(`${ITEMS}/WI-0002/work-item.json`);
      const modified = integratorEntry(await classified(context));
      expect([modified.stage, modified.reason], `${label}: the reason is still exactly today's`).toEqual(['needs-user', TODAYS_REASON]);
      await expectKept(context, before, `${label} with a modified file`);
    }
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-RELEASE-ENDED-SESSION
  it('WI-0324-10000000_TC-RELEASE-ENDED-SESSION reports the lock as today, then releases it, logs one event and prints one entry for an ended entry session, then no longer reports it', async () => {
    const context = await repository(RELEASING);
    const ended = await staleIntegratorLock(context);
    const first = integratorEntry(await classified(context));
    expect([first.stage, first.reason], 'reported as today while its checks pass').toEqual(['needs-user', TODAYS_REASON]);
    expect(staleLocks(await classified(context)), 'only that stale lock').toHaveLength(1);

    const result = await run(context, ['release-stale-integrator-locks']);
    expect(result.status).toBe(0);
    const expected: Released = { lock: 'integrator', target: 'master', heldBy: { owner: 'sdlc-integrator', workItemId: 'WI-0007', entryPid: ended }, condition: 'entry-session-ended' };
    expect(result.output, 'one released entry').toEqual({ released: [expected] });
    const logged = await events(context.root, 'stale-lock-released');
    expect(logged.map(({ at: _at, ...event }) => event), 'exactly one event with the same values').toEqual([{ type: 'stale-lock-released', ...expected }]);
    expect(await exists(lockFile(context.root)), 'the lock is free').toBe(false);
    expect(staleLocks(await classified(context)), 'no stale-lock entry afterwards').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-RELEASE-NO-CLAIM
  it('WI-0324-10000000_TC-RELEASE-NO-CLAIM releases a lock of the running session that has no integrator claim for its merge target, with condition no-integrator-claim', async () => {
    const context = await repository(RELEASING);
    // A work item whose merge target is `main`, with a live integrator claim of the running session: it holds no lock of master.
    await commitFiles(context.root, {
      [`${ITEMS}/WI-0009/work-item.json`]: workItem('WI-0009', 'active', { context: { mergeTarget: { branch: 'main' }, branch: { name: 'WI-0009-branch', created: false } } }),
    }, 'WI-0009 targets main');
    await recordEntrySession(context.root, process.pid);
    expect((await run(context, INTEGRATOR_LOCK)).status, 'the lock is taken under the running session').toBe(0);
    expect((await run(context, ['claim', '--work-item', 'WI-0009', '--stage', 'integrate', '--agent', 'sdlc-integrator'])).status, 'the claim of the other target').toBe(0);
    const entry = integratorEntry(await classified(context));
    expect(entry.reason, 'no integrator of master runs').toBe(TODAYS_REASON);

    const result = await run(context, ['release-stale-integrator-locks']);
    expect(result.status).toBe(0);
    const expected: Released = { lock: 'integrator', target: 'master', heldBy: { owner: 'sdlc-integrator', workItemId: 'WI-0007', entryPid: process.pid }, condition: 'no-integrator-claim' };
    expect(result.output, 'one released entry').toEqual({ released: [expected] });
    expect((await events(context.root, 'stale-lock-released')).map(({ at: _at, ...event }) => event), 'one event').toEqual([{ type: 'stale-lock-released', ...expected }]);
    expect(await exists(lockFile(context.root)), 'the lock is free').toBe(false);
    expect(await exists(join(context.root, ORCHESTRATOR, 'claims', 'WI-0009.json')), 'the claim of the other merge target is still recorded').toBe(true);
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-HOLDER-RUNNING
  it('WI-0324-10000000_TC-HOLDER-RUNNING releases no lock whose holder runs, nor one taken without an entry session while none is recorded', async () => {
    const context = await repository(RELEASING);
    await recordEntrySession(context.root, process.pid);
    expect((await run(context, INTEGRATOR_LOCK)).status).toBe(0);
    expect((await run(context, ['claim', '--work-item', 'WI-0007', '--stage', 'integrate', '--agent', 'sdlc-integrator'])).status, 'the live integrator claim').toBe(0);
    const held = await readFile(lockFile(context.root), 'utf8');
    await expectKept(context, held, 'a live integrator claim of the merge target');
    expect(staleLocks(await classified(context)), 'not stale while the integrator runs').toEqual([]);

    // No claim, no entry session: the lock records no entry session and none is recorded, so its holder cannot be judged gone.
    expect((await run(context, ['release', '--work-item', 'WI-0007'])).status).toBe(0);
    await rm(join(context.root, ORCHESTRATOR, 'entry.lock'), { recursive: true, force: true });
    expect((await run(context, ['unlock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007'])).status).toBe(0);
    expect((await run(context, INTEGRATOR_LOCK)).status).toBe(0);
    const record = JSON.parse(await readFile(lockFile(context.root), 'utf8')) as { entryPid: number | null };
    expect(record.entryPid, 'taken while no entry session was recorded').toBeNull();
    await expectKept(context, await readFile(lockFile(context.root), 'utf8'), 'no entry session recorded');
    expect(staleLocks(await classified(context)), 'not reported either').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-CHECK-BRANCH
  it('WI-0324-10000000_TC-CHECK-BRANCH keeps the lock while the main checkout has another branch checked out, and names that branch and the merge target in the reason', async () => {
    const context = await repository(RELEASING);
    await staleIntegratorLock(context);
    await git(context.root, ['switch', '--quiet', '-c', 'other']);
    const before = await readFile(lockFile(context.root), 'utf8');
    await expectKept(context, before, 'another branch checked out');
    const entry = integratorEntry(await classified(context));
    expect(entry.stage).toBe('needs-user');
    expect(entry.reason?.startsWith(TODAYS_REASON), 'begins with today\'s reason').toBe(true);
    expect(entry.reason, 'names the branch and the merge target').toContain('other');
    expect(entry.reason).toContain('master');
    expect(entry.reason).not.toBe(TODAYS_REASON);

    // A detached HEAD is named as such.
    await git(context.root, ['switch', '--quiet', '--detach', 'master']);
    await expectKept(context, before, 'detached HEAD');
    expect(integratorEntry(await classified(context)).reason, 'a detached HEAD').toMatch(/detached HEAD/u);
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-CHECK-IN-PROGRESS
  it('WI-0324-10000000_TC-CHECK-IN-PROGRESS keeps the lock while a merge, a rebase or a cherry-pick is stopped in the main checkout, and names the operation in the reason', async () => {
    const context = await repository(RELEASING);
    // master and `side` change one file differently, so a merge, a rebase and a cherry-pick of one onto the other conflict.
    await commitFiles(context.root, { 'conflict.txt': 'base\n' }, 'base');
    await git(context.root, ['switch', '--quiet', '-c', 'side']);
    await commitFiles(context.root, { 'conflict.txt': 'side\n' }, 'side');
    await git(context.root, ['switch', '--quiet', 'master']);
    await commitFiles(context.root, { 'conflict.txt': 'master\n' }, 'master');
    await staleIntegratorLock(context);
    const before = await readFile(lockFile(context.root), 'utf8');

    const states: ReadonlyArray<readonly [string, readonly string[], readonly string[], string, string]> = [
      ['merge', ['merge', 'side'], ['merge', '--abort'], 'merge in progress', 'rebase in progress'],
      ['rebase', ['rebase', 'side'], ['rebase', '--abort'], 'rebase in progress', 'merge in progress'],
      ['cherry-pick', ['cherry-pick', 'side'], ['cherry-pick', '--abort'], 'cherry-pick in progress', 'merge in progress'],
    ];
    for (const [label, start, abort, named, other] of states) {
      expect(await gitMayFail(context.root, start), `${label} stops on the conflict`).not.toBe(0);
      await expectKept(context, before, label);
      const entry = integratorEntry(await classified(context));
      expect(entry.stage, `${label}: needs-user`).toBe('needs-user');
      expect(entry.reason?.startsWith(TODAYS_REASON), `${label}: begins with today's reason`).toBe(true);
      expect(entry.reason, `${label}: names the operation`).toContain(named);
      expect(entry.reason, `${label}: names no other operation`).not.toContain(other);
      expect(await gitMayFail(context.root, abort), `${label} is undone`).toBe(0);
    }
    // Nothing is in progress any more: the lock is released.
    const released = await run(context, ['release-stale-integrator-locks']);
    expect((released.output.released as unknown[]).length, 'released once the operations are undone').toBe(1);
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-CHECK-UNCOMMITTED
  it('WI-0324-10000000_TC-CHECK-UNCOMMITTED keeps the lock while a tracked file has a staged or an unstaged change, and names both paths in the reason', async () => {
    const context = await repository(RELEASING);
    await staleIntegratorLock(context);
    const unstaged = `${ITEMS}/WI-0002/work-item.json`;
    const staged = `${ITEMS}/WI-0004/work-item.json`;
    await write(context.root, unstaged, workItem('WI-0002', 'planned', { note: 'unstaged' }));
    await write(context.root, staged, workItem('WI-0004', 'complete', { note: 'staged' }));
    await git(context.root, ['add', '--', staged]);
    const before = await readFile(lockFile(context.root), 'utf8');
    await expectKept(context, before, 'staged and unstaged changes');
    const entry = integratorEntry(await classified(context));
    expect(entry.stage).toBe('needs-user');
    expect(entry.reason?.startsWith(TODAYS_REASON), 'begins with today\'s reason').toBe(true);
    expect(entry.reason, 'names the unstaged path').toContain(unstaged);
    expect(entry.reason, 'names the staged path').toContain(staged);

    // An untracked file is not a change of a tracked file.
    await git(context.root, ['reset', '--quiet', '--', staged]);
    await git(context.root, ['checkout', '--quiet', '--', staged, unstaged]);
    await write(context.root, 'untracked.txt', 'not tracked\n');
    expect((await run(context, ['release-stale-integrator-locks'])).output.released, 'an untracked file does not keep the lock').toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-NOTHING-STARTED
  it('WI-0324-10000000_TC-NOTHING-STARTED releases the lock and changes no claim, item state, ref, checkout or worktree, a worktree stopped in a rebase included', async () => {
    const context = await repository(RELEASING);
    const { root } = context;
    // WI-0007's context branch is checked out in a linked worktree that is stopped in a rebase with a conflict.
    await commitFiles(root, { [`${ITEMS}/WI-0007/work-item.json`]: workItem('WI-0007', 'active') }, 'WI-0007 changed on master');
    const worktree = trackTemporaryDirectory(`${root}-worktree`);
    await git(root, ['worktree', 'add', '--quiet', worktree, 'WI-0007-branch']);
    expect(await gitMayFail(worktree, ['rebase', 'master']), 'the rebase stops on a conflict').not.toBe(0);
    const unmerged = async () => git(worktree, ['diff', '--name-only', '--diff-filter=U']);
    expect(await unmerged(), 'the worktree has an unmerged path').toContain('WI-0007');

    const classifiedBefore = await classified(context);
    expect(classifiedBefore.items.find((item) => item.workItemId === 'WI-0007')?.stage, 'WI-0007 is integrate').toBe('integrate');
    await staleIntegratorLock(context);
    const snapshot = async () => ({
      claims: await directoryContents(join(root, ORCHESTRATOR, 'claims')),
      itemState: await readFile(join(root, ORCHESTRATOR, 'items', 'WI-0007.json'), 'utf8').catch(() => null),
      refs: await git(root, ['for-each-ref']),
      worktreeRefs: await git(worktree, ['for-each-ref']),
      status: await git(root, ['status', '--porcelain']),
      head: await git(worktree, ['rev-parse', 'HEAD']),
      unmerged: await unmerged(),
      rebase: await exists(join(await git(worktree, ['rev-parse', '--absolute-git-dir']), 'rebase-merge', 'git-rebase-todo')),
    });
    const before = await snapshot();
    expect(before.rebase, 'the worktree is stopped in a rebase').toBe(true);

    const result = await run(context, ['release-stale-integrator-locks']);
    expect(result.status).toBe(0);
    expect(result.output.released, 'the lock is released').toHaveLength(1);
    expect(await exists(lockFile(root)), 'the lock is free').toBe(false);
    expect(await snapshot(), 'claims, item state, refs, status, HEAD, unmerged paths and the rebase are as they were').toEqual(before);
    const after = await classified(context);
    expect({ items: after.items, start: after.start }, 'classified like the repository before the lock was taken').toEqual({ items: classifiedBefore.items, start: classifiedBefore.start });
  });

  // SDLC-TEST-CASE: WI-0324-10000000_TC-OTHER-LOCKS-UNCHANGED
  it('WI-0324-10000000_TC-OTHER-LOCKS-UNCHANGED releases no main-checkout, steward, branch or merge-train lock, and release-ended leaves every lock in place', async () => {
    const context = await repository('needs-user');
    const { root } = context;
    const ended = endedPid();
    await recordEntrySession(root, ended);
    const taken = [
      ['lock', '--name', 'main-checkout', '--owner', 'sdlc-implementer', '--work-item', 'WI-0007'],
      ['lock', '--name', 'steward', '--owner', 'sdlc-steward'],
      ['lock', '--name', 'branch', '--work-item', 'WI-0005', '--owner', 'sdlc-branch-refresher', '--pid', String(ended)],
      ['lock', '--name', 'integrator', '--owner', 'sdlc-merge-train', '--pid', String(ended)],
    ];
    for (const args of taken) expect((await run(context, args)).status, args.join(' ')).toBe(0);
    await recordEntrySession(root, process.pid);
    // The main-checkout lock was taken over 15 minutes ago.
    const mainCheckoutFile = lockFile(root, 'sdlc-main-checkout.lock');
    const mainRecord = JSON.parse(await readFile(mainCheckoutFile, 'utf8')) as Record<string, unknown>;
    await writeFile(mainCheckoutFile, `${JSON.stringify({ ...mainRecord, at: new Date(Date.now() - 20 * 60 * 1000).toISOString() }, null, 2)}\n`);

    const records = async () => ({
      mainCheckout: await readFile(mainCheckoutFile, 'utf8'),
      steward: await readFile(join(context.sdlcHome, 'steward', 'sdlc-steward.lock', 'owner.json'), 'utf8'),
      branch: await readFile(lockFile(root, 'sdlc-branch.lock.WI-0005'), 'utf8'),
      integrator: await readFile(lockFile(root), 'utf8'),
    });
    const before = await records();
    const withoutSetting = staleLocks(await classified(context)).map(({ kind, stage, lock, target, reason }) => ({ kind, stage, lock, target, reason }));
    expect(withoutSetting.map((entry) => entry.lock).sort(), 'four stale locks without the setting').toEqual(['branch', 'integrator', 'main-checkout', 'steward']);
    expect(withoutSetting.every((entry) => entry.stage === 'needs-user')).toBe(true);

    await setStaleLock(root, RELEASING);
    const result = await run(context, ['release-stale-integrator-locks']);
    expect(result.status).toBe(0);
    expect(result.output, 'nothing released').toEqual({ released: [] });
    expect(await events(root, 'stale-lock-released'), 'no event').toEqual([]);
    const withSetting = staleLocks(await classified(context)).map(({ kind, stage, lock, target, reason }) => ({ kind, stage, lock, target, reason }));
    expect(withSetting, 'the entries are the ones without the setting').toEqual(withoutSetting);
    const ended2 = await run(context, ['release-ended']);
    expect(ended2.status).toBe(0);
    expect(await records(), 'every owner record is unchanged').toEqual(before);
  });
});

/** The files of `directory` with their contents, by name; {} for a missing directory. */
async function directoryContents(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of await readdir(directory).catch(() => [] as string[])) found[name] = await readFile(join(directory, name), 'utf8');
  return found;
}
