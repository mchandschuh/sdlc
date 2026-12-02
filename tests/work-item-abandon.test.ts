/**
 * WI-0135: `sdlc work-item abandon` abandons a started work item.
 *
 * Every test builds its own temporary repository (FIX-ABANDON-REPO) whose items are cloned from the stored
 * WI-0055 fixture record and started with `startWorkItem`; no test reads the repository's own .docs data,
 * its branches or worktrees, the user's HOME configuration, or the network.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { abandonWorkItem, type WorkItemAbandonReport } from '../src/core/work-item-abandon.js';
import { startWorkItem } from '../src/core/work-item-start.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const ABANDON_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-abandon/v1';
const ABANDON_SCHEMA = 'sdlc-cli-work-item-abandon/v1/sdlc-cli-work-item-abandon.schema.json';
const ABANDON_SUBJECT = (workItemId: string): string => `${workItemId}: chore(work-item): abandon work item`;
const PLANNED = ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0005'] as const;
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-abandon-home-')));
  temporaryDirectories.push(home);
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.SDLC_CONFIG;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout.trim();
}

async function gitSucceeds(root: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(root, args);
    return true;
  } catch {
    return false;
  }
}

interface AbandonFixture {
  readonly parent: string;
  readonly repo: string;
  readonly worktreePath: (workItemId: string) => string;
}

function recordPath(repo: string, workItemId: string): string {
  return join(repo, '.docs', 'work-items', workItemId, 'work-item.json');
}

/**
 * FIX-ABANDON-REPO: a temporary main checkout `repo` on master (no remote, local identity) whose .gitignore
 * ignores `.claude/.scratch/`, with planned v3 items WI-0001, WI-0002, WI-0003 and WI-0005 cloned from the
 * stored WI-0055 fixture record, complete WI-0006, and request-only WI-0004. Items started with
 * `startWorkItem` get their worktrees beside `repo` inside the same temporary parent directory.
 */
async function abandonRepository(): Promise<AbandonFixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-abandon-')));
  temporaryDirectories.push(parent);
  const repo = join(parent, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=master']);
  await git(repo, ['config', 'user.email', 'work-item-abandon-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'work-item abandon tests']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  const template = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete template.dependsOn;
  const items: Array<readonly [string, string]> = [...PLANNED.map((id) => [id, 'planned'] as const), ['WI-0006', 'complete']];
  for (const [workItemId, status] of items) {
    const record = structuredClone(template);
    record.workItemId = workItemId;
    record.status = status;
    record.title = `Fixture ${workItemId}`;
    record.repository = { root: repo, authority: 'local' };
    record.context.mergeTarget = { branch: 'master' };
    record.context.branch = { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' };
    record.stepsPath = `.docs/work-items/${workItemId}/steps/`;
    await mkdir(join(repo, '.docs', 'work-items', workItemId), { recursive: true });
    await writeFile(recordPath(repo, workItemId), `${JSON.stringify(record, null, 2)}\n`);
  }
  await mkdir(join(repo, '.docs', 'work-items', 'WI-0004'), { recursive: true });
  await writeFile(join(repo, '.docs', 'work-items', 'WI-0004', 'work-item-request.md'), '# Request-only fixture\n\nNot qualified.\n');
  await writeFile(join(repo, '.gitignore'), '.claude/.scratch/\n');
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await git(repo, ['add', '--', '.']);
  await git(repo, ['commit', '--quiet', '-m', 'fixture']);
  return { parent, repo, worktreePath: (workItemId) => join(parent, `repo-${workItemId}-fixture`) };
}

/** Start `workItemId` and commit one change of its own on its context branch, in its worktree; returns the branch tip. */
async function startWithWork(fixture: AbandonFixture, workItemId: string): Promise<string> {
  const report = await startWorkItem(fixture.repo, workItemId);
  await writeFile(join(report.worktreePath, 'work.txt'), `${workItemId} work\n`);
  await git(report.worktreePath, ['add', '--', 'work.txt']);
  await git(report.worktreePath, ['commit', '--quiet', '-m', `${workItemId} work`]);
  return git(fixture.repo, ['rev-parse', `refs/heads/${workItemId}-fixture`]);
}

async function treeDigest(directory: string): Promise<Record<string, string> | null> {
  if (!existsSync(directory)) return null;
  const files: Record<string, string> = {};
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) await visit(path);
      else files[relative(directory, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  };
  await visit(directory);
  return files;
}

interface Snapshot {
  readonly refs: string;
  readonly worktrees: string;
  readonly status: string;
  readonly branch: string;
  readonly master: string;
  readonly files: Record<string, string> | null;
  readonly worktreeFiles: Record<string, string> | null;
  readonly worktreeStatus: string | null;
}

/** The master tip, every ref, the worktree list, and the files and status of the main checkout and of one worktree. */
async function snapshot(fixture: AbandonFixture, workItemId: string): Promise<Snapshot> {
  const worktree = fixture.worktreePath(workItemId);
  return {
    refs: await git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']),
    worktrees: await git(fixture.repo, ['worktree', 'list', '--porcelain']),
    status: await git(fixture.repo, ['status', '--porcelain', '--untracked-files=all']),
    branch: await git(fixture.repo, ['branch', '--show-current']),
    master: await git(fixture.repo, ['rev-parse', 'refs/heads/master']),
    files: await treeDigest(fixture.repo),
    worktreeFiles: await treeDigest(worktree),
    worktreeStatus: existsSync(worktree) ? await git(worktree, ['status', '--porcelain', '--untracked-files=all']) : null,
  };
}

/** Commit an unrelated file to master with an ordinary commit in the main checkout. */
async function moveMaster(repo: string, name: string): Promise<string> {
  await writeFile(join(repo, name), `${name}\n`);
  await git(repo, ['add', '--', name]);
  await git(repo, ['commit', '--quiet', '-m', `unrelated ${name}`]);
  return git(repo, ['rev-parse', 'refs/heads/master']);
}

/** Run Git in `root` and report whether it exited 0 with its stdout; a rebase that stops on a conflict exits 1. */
async function gitResult(root: string, args: readonly string[]): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  try {
    return { ok: true, stdout: await git(root, args) };
  } catch (error) {
    return { ok: false, stdout: String((error as { stdout?: unknown }).stdout ?? '') };
  }
}

/**
 * WI-0227: make the worktree of `workItemId` stop a rebase of its context branch on a conflict. The work item has
 * its own `work.txt` (see startWithWork) and the merge target gets a different `work.txt`, so `git rebase [flags]
 * master` stops with an add/add conflict. Returns the context branch tip, which a stopped rebase leaves unchanged.
 */
async function stopRebase(fixture: AbandonFixture, workItemId: string, flags: readonly string[] = []): Promise<string> {
  const branchTip = await git(fixture.repo, ['rev-parse', `refs/heads/${workItemId}-fixture`]);
  await writeFile(join(fixture.repo, 'work.txt'), `target work before ${workItemId}\n`);
  await git(fixture.repo, ['add', '--', 'work.txt']);
  await git(fixture.repo, ['commit', '--quiet', '-m', `target work.txt before ${workItemId}`]);
  const rebase = await gitResult(fixture.worktreePath(workItemId), ['rebase', ...flags, 'master']);
  expect(rebase.ok, 'the rebase must stop on a conflict').toBe(false);
  expect(await git(fixture.worktreePath(workItemId), ['status', '--porcelain'])).toMatch(/^(?:AA|UU) work\.txt$/mu);
  return branchTip;
}

/** The stanza of `git worktree list --porcelain` for the worktree at `path`. */
async function worktreeStanza(repo: string, path: string): Promise<string> {
  const stanza = (await git(repo, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/u).find((entry) => entry.startsWith(`worktree ${path}\n`));
  if (stanza === undefined) throw new Error(`No worktree ${path} is listed.`);
  return stanza;
}

async function runCli(args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    vi.restoreAllMocks();
  }
}

function abandon(root: string, workItemId: string, json = true) {
  return runCli(['work-item', 'abandon', '--work-item', workItemId, '--repository-root', root, ...(json ? ['--json'] : [])]);
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected abandon to fail.');
}

async function committedStatus(repo: string, revision: string, workItemId: string): Promise<unknown> {
  return (JSON.parse(await git(repo, ['show', `${revision}:.docs/work-items/${workItemId}/work-item.json`])) as Record<string, unknown>).status;
}

describe('work-item abandon', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0135-10000000_TC-ABANDON-COMMIT
  it('WI-0135-10000000_TC-ABANDON-COMMIT commits abandoned to the merge target and removes the context worktree and branch', async () => {
    const fixture = await abandonRepository();
    const branchTip = await startWithWork(fixture, 'WI-0001');
    const t0 = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);

    const result = await abandon(fixture.repo, 'WI-0001', false);
    expect(result.code, result.stderr).toBe(0);

    const tip = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
    expect(tip).not.toBe(t0);
    expect(await git(fixture.repo, ['rev-parse', `${tip}^`])).toBe(t0);
    expect(await git(fixture.repo, ['log', '-1', '--format=%s', tip])).toBe(ABANDON_SUBJECT('WI-0001'));
    const body = await git(fixture.repo, ['log', '-1', '--format=%b', tip]);
    expect(body).toContain('WI-0001-fixture');
    expect(body).toContain(branchTip);
    expect(await git(fixture.repo, ['diff', '--name-only', t0, tip])).toBe('.docs/work-items/WI-0001/work-item.json');
    const before = JSON.parse(await git(fixture.repo, ['show', `${t0}:.docs/work-items/WI-0001/work-item.json`])) as Record<string, unknown>;
    const after = JSON.parse(await git(fixture.repo, ['show', `${tip}:.docs/work-items/WI-0001/work-item.json`])) as Record<string, unknown>;
    expect(before.status).toBe('active');
    expect(after).toEqual({ ...before, status: 'abandoned' });

    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0001-fixture'])).toBe(false);
    expect(existsSync(fixture.worktreePath('WI-0001'))).toBe(false);
    expect(await git(fixture.repo, ['worktree', 'list', '--porcelain'])).not.toContain(fixture.worktreePath('WI-0001'));
    expect(await git(fixture.repo, ['branch', '--show-current'])).toBe('master');
    expect(await git(fixture.repo, ['rev-parse', 'HEAD'])).toBe(tip);
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('');

    const validation = await runCli(['work-item', 'validate', '--work-item', 'WI-0001', '--repository-root', fixture.repo, '--json']);
    expect(validation.code, validation.stdout).toBe(0);
    expect((JSON.parse(validation.stdout) as { valid: boolean }).valid).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-REPORT-AND-MESSAGE
  it('WI-0135-10000000_TC-REPORT-AND-MESSAGE reports the abandon in the cli-work-item-abandon/v1 response and in a human message', async () => {
    const fixture = await abandonRepository();
    const firstTip = await startWithWork(fixture, 'WI-0001');
    const secondTip = await startWithWork(fixture, 'WI-0002');

    const json = await abandon(fixture.repo, 'WI-0001');
    expect(json.code, json.stderr).toBe(0);
    const report = JSON.parse(json.stdout) as WorkItemAbandonReport;
    const primaryCommit = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
    await expect(validateAgainstSchema(ABANDON_SCHEMA, report)).resolves.toEqual([]);
    expect(report.schema).toBe(ABANDON_SCHEMA_ID);
    expect(report.workItemId).toBe('WI-0001');
    expect(report.status).toBe('abandoned');
    expect(report.branch).toBe('WI-0001-fixture');
    expect(report.branchTip).toBe(firstTip);
    expect(report.primaryCommit).toBe(primaryCommit);
    expect(report.worktreePath).toBe(fixture.worktreePath('WI-0001'));
    expect(typeof report.message).toBe('string');
    expect(report.message).toContain(primaryCommit);
    expect(report.message).toContain(firstTip);

    const schema = JSON.parse(await readFile(join(process.cwd(), 'schemas', ABANDON_SCHEMA), 'utf8')) as { additionalProperties: unknown; required: string[] };
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(['branch', 'branchTip', 'message', 'primaryCommit', 'schema', 'status', 'workItemId', 'worktreePath']);
    expect((await validateAgainstSchema(ABANDON_SCHEMA, { ...report, extra: true })).length).toBeGreaterThan(0);

    const human = await abandon(fixture.repo, 'WI-0002', false);
    expect(human.code, human.stderr).toBe(0);
    const secondCommit = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
    expect(human.stdout.trim().length).toBeGreaterThan(0);
    expect(human.stdout).not.toContain('{');
    expect(human.stdout).toContain(secondCommit);
    expect(human.stdout).toContain(secondTip);
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-IGNORED-FILES-AND-MISSING-BRANCH
  it('WI-0135-10000000_TC-IGNORED-FILES-AND-MISSING-BRANCH removes ignored files with the worktree, and abandons an active item whose branch and worktree are already gone', async () => {
    const fixture = await abandonRepository();
    await startWithWork(fixture, 'WI-0001');
    const scratch = join(fixture.worktreePath('WI-0001'), '.claude', '.scratch', 'WI-0001', 'implementer-notes.txt');
    await mkdir(join(scratch, '..'), { recursive: true });
    await writeFile(scratch, 'scratch\n');
    expect(await git(fixture.worktreePath('WI-0001'), ['status', '--porcelain', '--untracked-files=all'])).toBe('');

    const first = await abandon(fixture.repo, 'WI-0001');
    expect(first.code, first.stderr).toBe(0);
    expect(await committedStatus(fixture.repo, 'refs/heads/master', 'WI-0001')).toBe('abandoned');
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(fixture.worktreePath('WI-0001'))).toBe(false);
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0001-fixture'])).toBe(false);

    await startWorkItem(fixture.repo, 'WI-0002');
    await git(fixture.repo, ['worktree', 'remove', fixture.worktreePath('WI-0002')]);
    await git(fixture.repo, ['branch', '-D', 'WI-0002-fixture']);
    const second = await abandon(fixture.repo, 'WI-0002');
    expect(second.code, second.stderr).toBe(0);
    const report = JSON.parse(second.stdout) as WorkItemAbandonReport;
    expect(report.branchTip).toBeNull();
    expect(report.worktreePath).toBeNull();
    await expect(validateAgainstSchema(ABANDON_SCHEMA, report)).resolves.toEqual([]);
    const tip = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
    expect(report.primaryCommit).toBe(tip);
    expect(await git(fixture.repo, ['log', '-1', '--format=%s', tip])).toBe(ABANDON_SUBJECT('WI-0002'));
    expect(await committedStatus(fixture.repo, tip, 'WI-0002')).toBe('abandoned');
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-NOT-ACTIVE
  it('WI-0135-10000000_TC-NOT-ACTIVE refuses to abandon a work item that is not active, changing nothing', async () => {
    const fixture = await abandonRepository();
    await startWithWork(fixture, 'WI-0001');
    expect((await abandon(fixture.repo, 'WI-0001')).code).toBe(0);
    await startWithWork(fixture, 'WI-0002');
    const variants: ReadonlyArray<readonly [string, RegExp]> = [
      ['WI-0004', /work-item\.json/u],
      ['WI-0099', /work-item\.json/u],
      ['WI-0005', /\bplanned\b/u],
      ['WI-0006', /\bcomplete\b/u],
      ['WI-0001', /\babandoned\b/u],
    ];
    for (const [workItemId, cause] of variants) {
      const before = await snapshot(fixture, 'WI-0002');
      const result = await abandon(fixture.repo, workItemId, workItemId !== 'WI-0005');
      expect(result.code, workItemId).toBe(1);
      expect(result.stdout, workItemId).toBe('');
      expect(result.stderr, workItemId).toContain(workItemId);
      expect(result.stderr, workItemId).toMatch(cause);
      expect(await snapshot(fixture, 'WI-0002'), workItemId).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-PRECONDITIONS
  it('WI-0135-10000000_TC-PRECONDITIONS refuses unsafe abandons before any commit, changing nothing', async () => {
    const fixture = await abandonRepository();
    await startWithWork(fixture, 'WI-0001');
    const worktree = fixture.worktreePath('WI-0001');
    const record = recordPath(fixture.repo, 'WI-0001');
    const originalRecord = await readFile(record);
    const variants: ReadonlyArray<readonly [string, string, () => Promise<void>, () => Promise<void>, RegExp]> = [
      ['from the context worktree', worktree, async () => undefined, async () => undefined, /\bWI-0001-fixture\b.*\bmaster\b/su],
      ['modified record in the checkout', fixture.repo,
        () => writeFile(record, originalRecord.toString('utf8').replace('Fixture WI-0001', 'Edited WI-0001')),
        () => writeFile(record, originalRecord),
        /work-item\.json.*(?:modified|uncommitted)/su],
      ['modified tracked file in the worktree', fixture.repo,
        () => writeFile(join(worktree, 'README.md'), 'changed\n'),
        () => git(worktree, ['checkout', '--', 'README.md']).then(() => undefined),
        /uncommitted.*README\.md|README\.md.*uncommitted/su],
      ['untracked file in the worktree', fixture.repo,
        () => writeFile(join(worktree, 'notes.txt'), 'untracked\n'),
        () => rm(join(worktree, 'notes.txt')),
        /uncommitted.*notes\.txt|notes\.txt.*uncommitted/su],
    ];
    for (const [name, root, prepare, restore, cause] of variants) {
      await prepare();
      const before = await snapshot(fixture, 'WI-0001');
      const result = await abandon(root, 'WI-0001');
      expect(result.code, name).toBe(1);
      expect(result.stderr, name).toMatch(cause);
      expect(await snapshot(fixture, 'WI-0001'), name).toEqual(before);
      expect(await git(fixture.repo, ['log', '--format=%s', 'refs/heads/master']), name).not.toContain(ABANDON_SUBJECT('WI-0001'));
      await restore();
    }
    expect(await git(worktree, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    expect(await git(fixture.repo, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-CAS-MOVED-TIP
  it('WI-0135-10000000_TC-CAS-MOVED-TIP fails without an abandon commit when the merge target moves during abandon', async () => {
    const fixture = await abandonRepository();
    const branchTip = await startWithWork(fixture, 'WI-0001');
    const t0 = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
    const before = await snapshot(fixture, 'WI-0001');
    let t1 = '';

    const message = await rejection(abandonWorkItem(fixture.repo, 'WI-0001', {
      beforePrimaryCommit: async () => { t1 = await moveMaster(fixture.repo, 'race.txt'); },
    }));

    expect(t1).not.toBe('');
    expect(message).toContain('master');
    expect(message).toContain(t1);
    expect(await git(fixture.repo, ['rev-parse', 'refs/heads/master'])).toBe(t1);
    expect(await git(fixture.repo, ['rev-parse', `${t1}^`])).toBe(t0);
    expect(await committedStatus(fixture.repo, t1, 'WI-0001')).toBe('active');
    expect(await git(fixture.repo, ['log', '--format=%s', 'refs/heads/master'])).not.toContain(ABANDON_SUBJECT('WI-0001'));
    expect(await git(fixture.repo, ['rev-parse', 'refs/heads/WI-0001-fixture'])).toBe(branchTip);
    const after = await snapshot(fixture, 'WI-0001');
    expect(after.worktrees.replace(t1, t0)).toBe(before.worktrees);
    expect(after.worktreeFiles).toEqual(before.worktreeFiles);
    expect(after.worktreeStatus).toBe(before.worktreeStatus);
    expect(after.refs.replace(t1, t0)).toBe(before.refs);
    expect(after.status).toBe(before.status);
    expect((await readFile(recordPath(fixture.repo, 'WI-0001'))).equals(Buffer.from(await git(fixture.repo, ['show', `${t1}:.docs/work-items/WI-0001/work-item.json`]) + '\n'))).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0227-10000000_TC-REBASE-CONFLICT-REFUSED
  it('WI-0227-10000000_TC-REBASE-CONFLICT-REFUSED refuses to abandon a work item whose context worktree stopped rebasing the context branch on a conflict, changing nothing', async () => {
    const fixture = await abandonRepository();
    await startWithWork(fixture, 'WI-0001');
    const worktree = fixture.worktreePath('WI-0001');
    const branchTip = await stopRebase(fixture, 'WI-0001');
    expect(await worktreeStanza(fixture.repo, worktree)).toContain('\ndetached');
    const before = await snapshot(fixture, 'WI-0001');

    const result = await abandon(fixture.repo, 'WI-0001');

    expect(result.code, result.stdout).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(worktree);
    expect(result.stderr).toContain('rebase');
    expect(await snapshot(fixture, 'WI-0001')).toEqual(before);
    expect(await git(fixture.repo, ['rev-parse', 'refs/heads/WI-0001-fixture'])).toBe(branchTip);
    expect(await git(fixture.repo, ['log', '--format=%s', 'refs/heads/master'])).not.toContain(ABANDON_SUBJECT('WI-0001'));
    expect(await committedStatus(fixture.repo, 'refs/heads/master', 'WI-0001')).toBe('active');
  });

  // SDLC-TEST-CASE: WI-0227-10000000_TC-APPLY-AND-BISECT-REFUSED
  it('WI-0227-10000000_TC-APPLY-AND-BISECT-REFUSED refuses to abandon a work item whose context worktree is in a stopped apply-backend rebase or a bisect of the context branch, changing nothing', async () => {
    const fixture = await abandonRepository();
    await startWithWork(fixture, 'WI-0001');
    await startWithWork(fixture, 'WI-0002');

    // Variant apply: `git rebase --apply` keeps its state in rebase-apply, not rebase-merge.
    const applyWorktree = fixture.worktreePath('WI-0001');
    const applyTip = await stopRebase(fixture, 'WI-0001', ['--apply']);
    expect(await worktreeStanza(fixture.repo, applyWorktree)).toContain('\ndetached');

    // Variant bisect: enough commits that Git checks out a commit to test, leaving no uncommitted change.
    const bisectWorktree = fixture.worktreePath('WI-0002');
    const good = await git(bisectWorktree, ['rev-parse', 'HEAD~1']);
    for (const name of ['second', 'third', 'fourth']) {
      await writeFile(join(bisectWorktree, `${name}.txt`), `${name}\n`);
      await git(bisectWorktree, ['add', '--', `${name}.txt`]);
      await git(bisectWorktree, ['commit', '--quiet', '-m', `WI-0002 ${name}`]);
    }
    const bisectTip = await git(fixture.repo, ['rev-parse', 'refs/heads/WI-0002-fixture']);
    await git(bisectWorktree, ['bisect', 'start']);
    await git(bisectWorktree, ['bisect', 'bad', 'HEAD']);
    await git(bisectWorktree, ['bisect', 'good', good]);
    expect(await worktreeStanza(fixture.repo, bisectWorktree)).toContain('\ndetached');
    expect(await git(bisectWorktree, ['status', '--porcelain', '--untracked-files=all'])).toBe('');

    const variants: ReadonlyArray<readonly [string, string, string, string, string]> = [
      ['apply', 'WI-0001', applyWorktree, applyTip, 'rebase'],
      ['bisect', 'WI-0002', bisectWorktree, bisectTip, 'bisect'],
    ];
    for (const [name, workItemId, worktree, branchTip, operation] of variants) {
      const before = await snapshot(fixture, workItemId);
      const result = await abandon(fixture.repo, workItemId);
      expect(result.code, name).toBe(1);
      expect(result.stdout, name).toBe('');
      expect(result.stderr, name).toContain(worktree);
      expect(result.stderr, name).toContain(operation);
      expect(await snapshot(fixture, workItemId), name).toEqual(before);
      expect(await git(fixture.repo, ['rev-parse', `refs/heads/${workItemId}-fixture`]), name).toBe(branchTip);
      expect(await git(fixture.repo, ['log', '--format=%s', 'refs/heads/master']), name).not.toContain(ABANDON_SUBJECT(workItemId));
    }
  });

  // SDLC-TEST-CASE: WI-0227-10000000_TC-OTHER-BRANCH-REBASE
  it('WI-0227-10000000_TC-OTHER-BRANCH-REBASE abandons a work item while another work item\'s worktree is stopped in a rebase of its own branch', async () => {
    const fixture = await abandonRepository();
    await startWithWork(fixture, 'WI-0001');
    await startWithWork(fixture, 'WI-0002');
    const otherWorktree = fixture.worktreePath('WI-0002');
    const otherTip = await stopRebase(fixture, 'WI-0002');
    const otherStanza = await worktreeStanza(fixture.repo, otherWorktree);
    const otherStatus = await git(otherWorktree, ['status', '--porcelain', '--untracked-files=all']);
    const otherFiles = await treeDigest(otherWorktree);
    expect(otherStanza).toContain('\ndetached');

    const result = await abandon(fixture.repo, 'WI-0001');

    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as WorkItemAbandonReport;
    expect(report.worktreePath).toBe(fixture.worktreePath('WI-0001'));
    expect(await git(fixture.repo, ['log', '-1', '--format=%s', 'refs/heads/master'])).toBe(ABANDON_SUBJECT('WI-0001'));
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0001-fixture'])).toBe(false);
    expect(await git(fixture.repo, ['worktree', 'list', '--porcelain'])).not.toContain(fixture.worktreePath('WI-0001'));
    expect(await git(fixture.repo, ['rev-parse', 'refs/heads/WI-0002-fixture'])).toBe(otherTip);
    expect(await worktreeStanza(fixture.repo, otherWorktree)).toBe(otherStanza);
    expect(await git(otherWorktree, ['status', '--porcelain', '--untracked-files=all'])).toBe(otherStatus);
    expect(await treeDigest(otherWorktree)).toEqual(otherFiles);
  });
});
