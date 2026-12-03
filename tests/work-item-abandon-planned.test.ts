/**
 * WI-0297: `sdlc work-item abandon` abandons a planned work item and every other work item that is not
 * complete, withdrawn or abandoned.
 *
 * Every test builds its own temporary repository (FIX-ABANDON-STATUSES) whose items are cloned from the stored
 * WI-0055 fixture record; no test reads the repository's own .docs data, its branches or worktrees, the user's HOME
 * configuration, or the network.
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
import type { WorkItemAbandonReport } from '../src/core/work-item-abandon.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const ABANDON_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-abandon/v1';
const ABANDON_SCHEMA = 'sdlc-cli-work-item-abandon/v1/sdlc-cli-work-item-abandon.schema.json';
const ABANDON_SUBJECT = (workItemId: string): string => `${workItemId}: chore(work-item): abandon work item`;
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

/** The work items of the fixture, by id: planned never-started ones, other open statuses, and the closed ones. */
const FIXTURE_ITEMS: ReadonlyArray<readonly [string, string]> = [
  ['WI-0001', 'planned'],
  ['WI-0002', 'planned'],
  ['WI-0003', 'accepted'],
  ['WI-0004', 'deferred'],
  ['WI-0005', 'implemented'],
  ['WI-0006', 'implemented'],
  ['WI-0007', 'complete'],
  ['WI-0008', 'withdrawn'],
  ['WI-0009', 'abandoned'],
];
/** Items of FIXTURE_ITEMS that have a context branch with a commit of its own and a worktree. */
const STARTED = ['WI-0005', 'WI-0006'] as const;

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-abandon-planned-home-')));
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

interface StatusFixture {
  readonly repo: string;
  readonly worktreePath: (workItemId: string) => string;
  readonly branchTips: Record<string, string>;
}

function recordPath(repo: string, workItemId: string): string {
  return join(repo, '.docs', 'work-items', workItemId, 'work-item.json');
}

/**
 * FIX-ABANDON-STATUSES: a temporary main checkout `repo` on master (no remote, local identity) whose .gitignore
 * ignores `.claude/.scratch/`, with items WI-0001..WI-0009 of the statuses in FIXTURE_ITEMS cloned from the stored
 * WI-0055 fixture record and request-only WI-0010. WI-0005 and WI-0006 (`implemented`) have a context branch with
 * a commit of its own and a worktree beside `repo`; no other item has a branch or worktree.
 */
async function statusRepository(): Promise<StatusFixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-abandon-planned-')));
  temporaryDirectories.push(parent);
  const repo = join(parent, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=master']);
  await git(repo, ['config', 'user.email', 'work-item-abandon-planned-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'work-item abandon planned tests']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  const template = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete template.dependsOn;
  for (const [workItemId, status] of FIXTURE_ITEMS) {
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
  await mkdir(join(repo, '.docs', 'work-items', 'WI-0010'), { recursive: true });
  await writeFile(join(repo, '.docs', 'work-items', 'WI-0010', 'work-item-request.md'), '# Request-only fixture\n\nNot qualified.\n');
  await writeFile(join(repo, '.gitignore'), '.claude/.scratch/\n');
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await git(repo, ['add', '--', '.']);
  await git(repo, ['commit', '--quiet', '-m', 'fixture']);
  const worktreePath = (workItemId: string): string => join(parent, `repo-${workItemId}-fixture`);
  const branchTips: Record<string, string> = {};
  for (const workItemId of STARTED) {
    await git(repo, ['worktree', 'add', '--quiet', '-b', `${workItemId}-fixture`, worktreePath(workItemId), 'master']);
    await writeFile(join(worktreePath(workItemId), 'work.txt'), `${workItemId} work\n`);
    await git(worktreePath(workItemId), ['add', '--', 'work.txt']);
    await git(worktreePath(workItemId), ['commit', '--quiet', '-m', `${workItemId} work`]);
    branchTips[workItemId] = await git(repo, ['rev-parse', `refs/heads/${workItemId}-fixture`]);
  }
  return { repo, worktreePath, branchTips };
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

/** The master tip, every ref, the worktree list, and the files and status of the main checkout and of one worktree. */
async function snapshot(fixture: StatusFixture, workItemId: string) {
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

function abandon(root: string, workItemId: string) {
  return runCli(['work-item', 'abandon', '--work-item', workItemId, '--repository-root', root, '--json']);
}

async function committedRecord(repo: string, revision: string, workItemId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await git(repo, ['show', `${revision}:.docs/work-items/${workItemId}/work-item.json`])) as Record<string, unknown>;
}

/** Abandon `workItemId`, require one new commit on master that changes only its status, and return the report. */
async function abandonAndCheckCommit(fixture: StatusFixture, workItemId: string, earlierStatus: string): Promise<WorkItemAbandonReport> {
  const t0 = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
  const before = await committedRecord(fixture.repo, t0, workItemId);
  expect(before.status).toBe(earlierStatus);
  const result = await abandon(fixture.repo, workItemId);
  expect(result.code, `${workItemId}: ${result.stderr}`).toBe(0);
  const report = JSON.parse(result.stdout) as WorkItemAbandonReport;
  const tip = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
  expect(tip, workItemId).not.toBe(t0);
  expect(await git(fixture.repo, ['rev-parse', `${tip}^`]), workItemId).toBe(t0);
  expect(await git(fixture.repo, ['log', '-1', '--format=%s', tip]), workItemId).toBe(ABANDON_SUBJECT(workItemId));
  expect(await git(fixture.repo, ['diff', '--name-only', t0, tip]), workItemId).toBe(`.docs/work-items/${workItemId}/work-item.json`);
  expect(await committedRecord(fixture.repo, tip, workItemId), workItemId).toEqual({ ...before, status: 'abandoned' });
  await expect(validateAgainstSchema(ABANDON_SCHEMA, report), workItemId).resolves.toEqual([]);
  expect(report.schema).toBe(ABANDON_SCHEMA_ID);
  expect(report.workItemId).toBe(workItemId);
  expect(report.status).toBe('abandoned');
  expect(report.branch).toBe(`${workItemId}-fixture`);
  expect(report.primaryCommit, workItemId).toBe(tip);
  return report;
}

describe('work-item abandon of planned and other open work items', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0297-10000000_TC-PLANNED-ABANDONED
  it('WI-0297-10000000_TC-PLANNED-ABANDONED abandons a planned work item that was never started by one commit that changes only its status', async () => {
    const fixture = await statusRepository();
    const refsBefore = await git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const secondBefore = await readFile(recordPath(fixture.repo, 'WI-0002'), 'utf8');
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0001-fixture'])).toBe(false);

    const report = await abandonAndCheckCommit(fixture, 'WI-0001', 'planned');
    expect(report.branchTip).toBeNull();
    expect(report.worktreePath).toBeNull();

    const tip = await git(fixture.repo, ['rev-parse', 'refs/heads/master']);
    const refsAfter = await git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
    expect(refsAfter.replace(tip, '<tip>')).toBe(refsBefore.replace(await git(fixture.repo, ['rev-parse', `${tip}^`]), '<tip>'));
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0001-fixture'])).toBe(false);
    expect(await readFile(recordPath(fixture.repo, 'WI-0002'), 'utf8')).toBe(secondBefore);
    expect(await git(fixture.repo, ['branch', '--show-current'])).toBe('master');
    expect(await git(fixture.repo, ['rev-parse', 'HEAD'])).toBe(tip);
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('');

    const validation = await runCli(['work-item', 'validate', '--work-item', 'WI-0001', '--repository-root', fixture.repo, '--json']);
    expect(validation.code, validation.stdout).toBe(0);
    expect((JSON.parse(validation.stdout) as { valid: boolean }).valid).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0297-10000000_TC-OTHER-STATUSES-ABANDONED
  it('WI-0297-10000000_TC-OTHER-STATUSES-ABANDONED abandons work items of the other open statuses, removing the worktree and context branch of one that has them', async () => {
    const fixture = await statusRepository();

    for (const [workItemId, status] of [['WI-0003', 'accepted'], ['WI-0004', 'deferred']] as const) {
      const report = await abandonAndCheckCommit(fixture, workItemId, status);
      expect(report.branchTip, workItemId).toBeNull();
      expect(report.worktreePath, workItemId).toBeNull();
    }

    const worktree = fixture.worktreePath('WI-0005');
    expect(existsSync(worktree)).toBe(true);
    const report = await abandonAndCheckCommit(fixture, 'WI-0005', 'implemented');
    expect(report.branchTip).toBe(fixture.branchTips['WI-0005']);
    expect(report.worktreePath).toBe(worktree);
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0005-fixture'])).toBe(false);
    expect(existsSync(worktree)).toBe(false);
    expect(await git(fixture.repo, ['worktree', 'list', '--porcelain'])).not.toContain(worktree);
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0297-10000000_TC-NOT-ABANDONABLE-REFUSED
  it('WI-0297-10000000_TC-NOT-ABANDONABLE-REFUSED refuses complete, withdrawn, abandoned, request-only and missing work items without the old message, changing nothing', async () => {
    const fixture = await statusRepository();
    const variants: ReadonlyArray<readonly [string, RegExp]> = [
      ['WI-0007', /\bcomplete\b/u],
      ['WI-0008', /\bwithdrawn\b/u],
      ['WI-0009', /\babandoned\b/u],
      ['WI-0010', /work-item\.json/u],
      ['WI-0099', /work-item\.json/u],
    ];
    for (const [workItemId, cause] of variants) {
      const before = await snapshot(fixture, 'WI-0005');
      const result = await abandon(fixture.repo, workItemId);
      expect(result.code, workItemId).toBe(1);
      expect(result.stdout, workItemId).toBe('');
      expect(result.stderr, workItemId).toContain(workItemId);
      expect(result.stderr, workItemId).toMatch(cause);
      expect(result.stderr, workItemId).not.toContain('only an active');
      expect(await snapshot(fixture, 'WI-0005'), workItemId).toEqual(before);
      expect(await git(fixture.repo, ['log', '--format=%s', 'refs/heads/master']), workItemId).not.toContain(ABANDON_SUBJECT(workItemId));
    }
  });

  // SDLC-TEST-CASE: WI-0297-10000000_TC-PLANNED-PRECONDITIONS
  it('WI-0297-10000000_TC-PLANNED-PRECONDITIONS refuses a planned work item from a checkout off the merge target or with an uncommitted record, and an implemented one whose worktree is dirty, changing nothing', async () => {
    const fixture = await statusRepository();
    const record = recordPath(fixture.repo, 'WI-0001');
    const originalRecord = await readFile(record);
    const dirtyWorktree = fixture.worktreePath('WI-0006');

    const variants: ReadonlyArray<readonly [string, string, () => Promise<void>, () => Promise<void>, RegExp]> = [
      ['branch variant', 'WI-0001',
        () => git(fixture.repo, ['switch', '--quiet', '--create', 'side']).then(() => undefined),
        () => git(fixture.repo, ['switch', '--quiet', 'master']).then(() => undefined),
        /\bside\b.*\bmaster\b/su],
      ['dirty record variant', 'WI-0001',
        () => writeFile(record, originalRecord.toString('utf8').replace('Fixture WI-0001', 'Edited WI-0001')),
        () => writeFile(record, originalRecord),
        /\.docs\/work-items\/WI-0001\/work-item\.json.*(?:modified|uncommitted)/su],
      ['dirty worktree variant', 'WI-0006',
        () => writeFile(join(dirtyWorktree, 'notes.txt'), 'untracked\n'),
        () => rm(join(dirtyWorktree, 'notes.txt')),
        /uncommitted.*notes\.txt|notes\.txt.*uncommitted/su],
    ];
    for (const [name, workItemId, prepare, restore, cause] of variants) {
      await prepare();
      const before = await snapshot(fixture, 'WI-0006');
      const result = await abandon(fixture.repo, workItemId);
      expect(result.code, name).toBe(1);
      expect(result.stdout, name).toBe('');
      expect(result.stderr, name).toMatch(cause);
      if (workItemId === 'WI-0006') expect(result.stderr, name).toContain(dirtyWorktree);
      expect(await snapshot(fixture, 'WI-0006'), name).toEqual(before);
      expect(await git(fixture.repo, ['log', '--format=%s', 'refs/heads/master']), name).not.toContain(ABANDON_SUBJECT(workItemId));
      await restore();
    }
    expect(await git(fixture.repo, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', 'refs/heads/WI-0006-fixture'])).toBe(true);
    expect(existsSync(dirtyWorktree)).toBe(true);
  });
});
