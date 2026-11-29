import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { startWorkItem, type WorkItemStartReport } from '../src/core/work-item-start.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const START_SCHEMA = 'sdlc-work-item-start/v2/sdlc-work-item-start.schema.json';
const START_SUBJECT = (workItemId: string): string => `${workItemId}: chore(work-item): start processing branch`;
const PLANNED = ['WI-0001', 'WI-0002', 'WI-0003'] as const;
const OTHER_STATUSES = [['WI-0005', 'implemented'], ['WI-0006', 'complete'], ['WI-0007', 'blocked'], ['WI-0008', 'accepted']] as const;
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-start-home-')));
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

interface StartFixture {
  readonly parent: string;
  readonly repo: string;
  readonly worktreePath: (workItemId: string) => string;
}

function recordPath(repo: string, workItemId: string): string {
  return join(repo, '.docs', 'work-items', workItemId, 'work-item.json');
}

/**
 * FIX-START-REPO: a temporary main checkout `repo` on master (no remote, local identity) with planned v3 items
 * WI-0001..WI-0003 cloned from the stored WI-0055 fixture record, items WI-0005..WI-0008 in other statuses, and
 * request-only WI-0004. Worktrees are created beside `repo` inside the same temporary parent directory.
 */
async function startRepository(): Promise<StartFixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-start-')));
  temporaryDirectories.push(parent);
  const repo = join(parent, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=master']);
  await git(repo, ['config', 'user.email', 'work-item-start-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'work-item start tests']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  const template = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete template.dependsOn;
  const items: Array<readonly [string, string]> = [...PLANNED.map((id) => [id, 'planned'] as const), ...OTHER_STATUSES];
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
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await git(repo, ['add', '--', '.']);
  await git(repo, ['commit', '--quiet', '-m', 'fixture']);
  return { parent, repo, worktreePath: (workItemId) => join(parent, `repo-${workItemId}-fixture`) };
}

interface Snapshot {
  readonly refs: string;
  readonly worktrees: string;
  readonly status: string;
  readonly branch: string;
  readonly master: string;
  readonly record: string | null;
  readonly parentListing: readonly string[];
}

/** The repository snapshot the strategy compares before and after each start. */
async function snapshot(fixture: StartFixture, workItemId: string): Promise<Snapshot> {
  const path = recordPath(fixture.repo, workItemId);
  return {
    refs: await git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']),
    worktrees: await git(fixture.repo, ['worktree', 'list', '--porcelain']),
    status: await git(fixture.repo, ['status', '--porcelain']),
    branch: await git(fixture.repo, ['branch', '--show-current']),
    master: await git(fixture.repo, ['rev-parse', 'refs/heads/master']),
    record: existsSync(path) ? (await readFile(path)).toString('base64') : null,
    parentListing: (await readdir(fixture.parent)).sort(),
  };
}

/** Commit an unrelated file to master with an ordinary commit in the main checkout. */
async function moveMaster(repo: string, name: string): Promise<string> {
  await writeFile(join(repo, name), `${name}\n`);
  await git(repo, ['add', '--', name]);
  await git(repo, ['commit', '--quiet', '-m', `unrelated ${name}`]);
  return git(repo, ['rev-parse', 'refs/heads/master']);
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

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected start to fail.');
}

describe('work-item start in a dedicated worktree', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0061-10000000_TC-PRIMARY-COMMIT
  it('WI-0061-10000000_TC-PRIMARY-COMMIT commits active status and created on the primary branch', async () => {
    const fixture = await startRepository();
    const t0 = await git(fixture.repo, ['rev-parse', 'master']);

    await startWorkItem(fixture.repo, 'WI-0001');

    const tip = await git(fixture.repo, ['rev-parse', 'master']);
    expect(tip).not.toBe(t0);
    expect(await git(fixture.repo, ['rev-parse', `${tip}^`])).toBe(t0);
    expect(await git(fixture.repo, ['log', '-1', '--format=%s', 'master'])).toBe(START_SUBJECT('WI-0001'));
    expect(await git(fixture.repo, ['diff', '--name-only', t0, 'master'])).toBe('.docs/work-items/WI-0001/work-item.json');
    const before = JSON.parse(await git(fixture.repo, ['show', `${t0}:.docs/work-items/WI-0001/work-item.json`])) as Record<string, any>;
    const after = JSON.parse(await git(fixture.repo, ['show', 'master:.docs/work-items/WI-0001/work-item.json'])) as Record<string, any>;
    expect(before.status).toBe('planned');
    expect(after.status).toBe('active');
    expect(before.context.branch.created).toBe(false);
    expect(after.context.branch.created).toBe(true);
    const expected = structuredClone(before);
    expected.status = 'active';
    expected.context.branch.created = true;
    expect(after).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-MAIN-CHECKOUT-UNCHANGED
  it('WI-0061-10000000_TC-MAIN-CHECKOUT-UNCHANGED keeps the main checkout on master and clean', async () => {
    const fixture = await startRepository();
    const t0 = await git(fixture.repo, ['rev-parse', 'master']);

    await startWorkItem(fixture.repo, 'WI-0001');

    expect(await git(fixture.repo, ['branch', '--show-current'])).toBe('master');
    const tip = await git(fixture.repo, ['rev-parse', 'master']);
    expect(tip).not.toBe(t0);
    expect(await git(fixture.repo, ['rev-parse', 'HEAD'])).toBe(tip);
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('');
    const committed = (await execFileAsync('git', ['-C', fixture.repo, 'show', 'master:.docs/work-items/WI-0001/work-item.json'], { encoding: 'buffer' })).stdout;
    expect((await readFile(recordPath(fixture.repo, 'WI-0001'))).equals(committed)).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-CAS-MOVED-TIP
  it('WI-0061-10000000_TC-CAS-MOVED-TIP fails without mutation when master moves during start', async () => {
    const fixture = await startRepository();
    const t0 = await git(fixture.repo, ['rev-parse', 'master']);
    const before = await snapshot(fixture, 'WI-0001');
    let t1 = '';

    const message = await rejection(startWorkItem(fixture.repo, 'WI-0001', {
      beforePrimaryCommit: async () => { t1 = await moveMaster(fixture.repo, 'race.txt'); },
    }));

    expect(t1).not.toBe('');
    expect(message).toContain('master');
    expect(message).toContain(t1);
    const after = await snapshot(fixture, 'WI-0001');
    expect(after.master).toBe(t1);
    expect(await git(fixture.repo, ['rev-parse', `${t1}^`])).toBe(t0);
    expect(await git(fixture.repo, ['log', '--format=%s', 'master'])).not.toContain(START_SUBJECT('WI-0001'));
    expect(await gitSucceeds(fixture.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/WI-0001-fixture'])).toBe(false);
    expect(after.worktrees.replace(t1, t0)).toBe(before.worktrees);
    expect(after.refs.replace(t1, t0)).toBe(before.refs);
    expect(after.status).toBe(before.status);
    expect(after.branch).toBe(before.branch);
    expect(after.record).toBe(before.record);
    expect(after.parentListing).toEqual(before.parentListing);
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-BRANCH-AND-WORKTREE
  it('WI-0061-10000000_TC-BRANCH-AND-WORKTREE creates the branch at the start commit and its dedicated worktree', async () => {
    const fixture = await startRepository();
    const before = await git(fixture.repo, ['worktree', 'list', '--porcelain']);

    await startWorkItem(fixture.repo, 'WI-0001');

    const tip = await git(fixture.repo, ['rev-parse', 'master']);
    expect(await git(fixture.repo, ['rev-parse', 'refs/heads/WI-0001-fixture'])).toBe(tip);
    const after = await git(fixture.repo, ['worktree', 'list', '--porcelain']);
    const beforePaths = before.split(/\n\n/u).map((entry) => entry.split('\n')[0]);
    const added = after.split(/\n\n/u).filter((entry) => !beforePaths.includes(entry.split('\n')[0]));
    expect(added).toHaveLength(1);
    expect(added[0]).toContain(`worktree ${fixture.worktreePath('WI-0001')}\n`);
    expect(added[0]).toContain('branch refs/heads/WI-0001-fixture');
    expect(await git(fixture.worktreePath('WI-0001'), ['branch', '--show-current'])).toBe('WI-0001-fixture');
    expect(await git(fixture.worktreePath('WI-0001'), ['status', '--porcelain'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-REPORT-SCHEMA-AND-MESSAGE
  it('WI-0061-10000000_TC-REPORT-SCHEMA-AND-MESSAGE reports the worktree in the v2 response and the human message', async () => {
    const fixture = await startRepository();

    const json = await runCli(['work-item', 'start', '--work-item', 'WI-0001', '--repository-root', fixture.repo, '--json']);
    expect(json.code, json.stderr).toBe(0);
    const report = JSON.parse(json.stdout) as WorkItemStartReport & Record<string, unknown>;
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/work-item-start/v2');
    expect(report.workItemId).toBe('WI-0001');
    expect(report.started).toBe(true);
    expect(report.status).toBe('active');
    expect(report.branch).toBe('WI-0001-fixture');
    expect(report.primaryCommit).toBe(await git(fixture.repo, ['rev-parse', 'master']));
    expect(isAbsolute(report.worktreePath)).toBe(true);
    expect(report.worktreePath).toBe(fixture.worktreePath('WI-0001'));
    expect(await git(fixture.repo, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${report.worktreePath}\n`);
    await expect(validateAgainstSchema(START_SCHEMA, report)).resolves.toEqual([]);

    const human = await runCli(['work-item', 'start', '--work-item', 'WI-0002', '--repository-root', fixture.repo]);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain(fixture.worktreePath('WI-0002'));
    expect(human.stdout).toMatch(/\bonly\b/u);
    expect(human.stdout).toMatch(/\bworktree\b/u);

    const { worktreePath: _omitted, ...incomplete } = report;
    expect((await validateAgainstSchema(START_SCHEMA, incomplete)).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-NOT-PLANNED
  it('WI-0061-10000000_TC-NOT-PLANNED refuses to start a work item that is not planned', async () => {
    const fixture = await startRepository();
    const variants: ReadonlyArray<readonly [string, RegExp]> = [
      ['WI-0004', /work-item\.json/u],
      ...OTHER_STATUSES.map(([workItemId, status]) => [workItemId, new RegExp(`\\b${status}\\b`, 'u')] as const),
    ];
    for (const [workItemId, cause] of variants) {
      const before = await snapshot(fixture, workItemId);
      const message = await rejection(startWorkItem(fixture.repo, workItemId));
      expect(message, workItemId).toContain(workItemId);
      expect(message, workItemId).toMatch(cause);
      expect(message, workItemId).toContain('planned');
      expect(await snapshot(fixture, workItemId), workItemId).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-PRECONDITION-FAILURES
  it('WI-0061-10000000_TC-PRECONDITION-FAILURES refuses unsafe starts before any commit', async () => {
    const variants: ReadonlyArray<readonly [string, (fixture: StartFixture) => Promise<void>, RegExp]> = [
      ['another branch', async (fixture) => { await git(fixture.repo, ['switch', '--quiet', '-c', 'elsewhere']); }, /\belsewhere\b.*\bmaster\b/su],
      ['working-tree change', async (fixture) => {
        await writeFile(recordPath(fixture.repo, 'WI-0001'), (await readFile(recordPath(fixture.repo, 'WI-0001'), 'utf8')).replace('Fixture WI-0001', 'Edited WI-0001'));
      }, /work-item\.json.*(?:modified|uncommitted)/su],
      ['index-only change', async (fixture) => {
        const path = recordPath(fixture.repo, 'WI-0001');
        const original = await readFile(path);
        await writeFile(path, original.toString('utf8').replace('Fixture WI-0001', 'Staged WI-0001'));
        await git(fixture.repo, ['add', '--', '.docs/work-items/WI-0001/work-item.json']);
        await writeFile(path, original);
      }, /work-item\.json.*(?:modified|uncommitted)/su],
      ['existing branch', async (fixture) => { await git(fixture.repo, ['branch', 'WI-0001-fixture']); }, /WI-0001-fixture.*already exists/su],
      ['existing worktree path', async (fixture) => { await mkdir(fixture.worktreePath('WI-0001')); }, /repo-WI-0001-fixture.*already exists/su],
    ];
    for (const [name, prepare, cause] of variants) {
      const fixture = await startRepository();
      const t0 = await git(fixture.repo, ['rev-parse', 'master']);
      await prepare(fixture);
      const before = await snapshot(fixture, 'WI-0001');
      const message = await rejection(startWorkItem(fixture.repo, 'WI-0001'));
      expect(message, name).toMatch(cause);
      expect(await git(fixture.repo, ['rev-parse', 'master']), name).toBe(t0);
      expect(await snapshot(fixture, 'WI-0001'), name).toEqual(before);
    }

    const fixture = await startRepository();
    await writeFile(join(fixture.repo, 'scratch.txt'), 'untracked\n');
    await writeFile(join(fixture.repo, 'README.md'), 'unrelated tracked change\n');
    const report = await startWorkItem(fixture.repo, 'WI-0002');
    expect(report.started).toBe(true);
    expect(await readFile(join(fixture.repo, 'scratch.txt'), 'utf8')).toBe('untracked\n');
    expect(await readFile(join(fixture.repo, 'README.md'), 'utf8')).toBe('unrelated tracked change\n');
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('M README.md\n?? scratch.txt');
    expect(await git(fixture.repo, ['show', 'master:README.md'])).toBe('fixture');
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-POST-COMMIT-ROLLBACK
  it('WI-0061-10000000_TC-POST-COMMIT-ROLLBACK rolls back the primary commit when branch or worktree creation fails', async () => {
    const branchFixture = await startRepository();
    const branchBefore = await snapshot(branchFixture, 'WI-0001');
    const branchMessage = await rejection(startWorkItem(branchFixture.repo, 'WI-0001', {
      afterBranchCreated: () => { throw new Error('simulated branch creation failure'); },
    }));
    expect(branchMessage).toContain('simulated branch creation failure');
    expect(await snapshot(branchFixture, 'WI-0001')).toEqual(branchBefore);

    const worktreeFixture = await startRepository();
    const worktreeBefore = await snapshot(worktreeFixture, 'WI-0001');
    let partialWorktree = false;
    const worktreeMessage = await rejection(startWorkItem(worktreeFixture.repo, 'WI-0001', {
      afterWorktreeAdded: async () => {
        partialWorktree = existsSync(worktreeFixture.worktreePath('WI-0001'))
          && (await git(worktreeFixture.repo, ['worktree', 'list', '--porcelain'])).includes(worktreeFixture.worktreePath('WI-0001'));
        throw new Error('simulated worktree creation failure');
      },
    }));
    expect(partialWorktree).toBe(true);
    expect(worktreeMessage).toContain('simulated worktree creation failure');
    expect(await snapshot(worktreeFixture, 'WI-0001')).toEqual(worktreeBefore);

    const movedFixture = await startRepository();
    let startCommit = '';
    let seamCommit = '';
    const movedMessage = await rejection(startWorkItem(movedFixture.repo, 'WI-0001', {
      afterPrimaryCommit: async () => {
        startCommit = await git(movedFixture.repo, ['rev-parse', 'master']);
        seamCommit = await moveMaster(movedFixture.repo, 'after-start.txt');
      },
      afterWorktreeAdded: () => { throw new Error('simulated worktree creation failure'); },
    }));
    expect(startCommit).not.toBe('');
    expect(movedMessage).toContain(startCommit);
    expect(movedMessage).toMatch(/\brevert\b/iu);
    expect(existsSync(movedFixture.worktreePath('WI-0001'))).toBe(false);
    expect(await git(movedFixture.repo, ['worktree', 'list', '--porcelain'])).not.toContain(movedFixture.worktreePath('WI-0001'));
    expect(await gitSucceeds(movedFixture.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/WI-0001-fixture'])).toBe(false);
    expect(await git(movedFixture.repo, ['rev-parse', 'master'])).toBe(seamCommit);
    expect(await git(movedFixture.repo, ['rev-parse', `${seamCommit}^`])).toBe(startCommit);
    expect(await git(movedFixture.repo, ['log', '-1', '--format=%s', startCommit])).toBe(START_SUBJECT('WI-0001'));
    expect(await git(movedFixture.repo, ['branch', '--show-current'])).toBe('master');
    expect(await git(movedFixture.repo, ['status', '--porcelain'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-INDEX-LOCK-ROLLBACK
  it('WI-0061-10000000_TC-INDEX-LOCK-ROLLBACK rolls back a start commit whose staging fails and names what the rollback leaves', async () => {
    const stagingFixture = await startRepository();
    const stagingLock = join(stagingFixture.repo, '.git', 'index.lock');
    const stagingBefore = await snapshot(stagingFixture, 'WI-0001');
    let stagingStartCommit = '';
    const stagingMessage = await rejection(startWorkItem(stagingFixture.repo, 'WI-0001', {
      beforePrimaryCommit: () => writeFile(stagingLock, ''),
    }).finally(async () => {
      stagingStartCommit = (await git(stagingFixture.repo, ['reflog', '--format=%H %gs', 'refs/heads/master']))
        .split('\n').find((line) => line.endsWith(START_SUBJECT('WI-0001')))?.split(' ')[0] ?? '';
      await rm(stagingLock, { force: true });
    }));
    expect(stagingStartCommit).not.toBe('');
    expect(stagingMessage).not.toContain('nothing was committed');
    expect(stagingMessage).toContain(stagingStartCommit);
    expect(stagingMessage).toContain('as they were');
    expect(await snapshot(stagingFixture, 'WI-0001')).toEqual(stagingBefore);

    const leftFixture = await startRepository();
    const leftLock = join(leftFixture.repo, '.git', 'index.lock');
    const leftBefore = await snapshot(leftFixture, 'WI-0001');
    const leftMessage = await rejection(startWorkItem(leftFixture.repo, 'WI-0001', {
      afterPrimaryCommit: async () => {
        await writeFile(leftLock, '');
        throw new Error('simulated failure with the index locked');
      },
    }).finally(() => rm(leftLock, { force: true })));
    expect(leftMessage).toContain('simulated failure with the index locked');
    expect(leftMessage).not.toContain('as they were');
    expect(leftMessage).toContain('git reset -- .docs/work-items/WI-0001/work-item.json');
    const leftAfter = await snapshot(leftFixture, 'WI-0001');
    expect({ ...leftAfter, status: leftBefore.status }).toEqual(leftBefore);
    expect(leftAfter.status).toContain('.docs/work-items/WI-0001/work-item.json');
    await git(leftFixture.repo, ['reset', '--quiet', '--', '.docs/work-items/WI-0001/work-item.json']);
    expect(await snapshot(leftFixture, 'WI-0001')).toEqual(leftBefore);
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-INVALID-RECORD-NOT-COMMITTED
  it('WI-0061-10000000_TC-INVALID-RECORD-NOT-COMMITTED refuses to commit a record that fails validation', async () => {
    const fixture = await startRepository();
    const path = recordPath(fixture.repo, 'WI-0003');
    const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    record.dependsOn = ['WI-0099'];
    await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
    await git(fixture.repo, ['add', '--', '.docs/work-items/WI-0003/work-item.json']);
    await git(fixture.repo, ['commit', '--quiet', '-m', 'WI-0003 depends on a missing item']);
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('');
    const before = await snapshot(fixture, 'WI-0003');

    const message = await rejection(startWorkItem(fixture.repo, 'WI-0003'));

    expect(message).toMatch(/\$\.dependsOn\[0\]|WI-0099/u);
    expect(await snapshot(fixture, 'WI-0003')).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-RESTART-NOOP
  it('WI-0061-10000000_TC-RESTART-NOOP makes re-running start on a started item a no-op', async () => {
    const fixture = await startRepository();
    const first = await startWorkItem(fixture.repo, 'WI-0001');
    expect(first.started).toBe(true);
    const before = await snapshot(fixture, 'WI-0001');

    for (const root of [fixture.repo, first.worktreePath]) {
      const again = await startWorkItem(root, 'WI-0001');
      expect(again.started, root).toBe(false);
      expect(again.status, root).toBe('active');
      expect(again.worktreePath, root).toBe(first.worktreePath);
      expect(await snapshot(fixture, 'WI-0001'), root).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-RESTART-PARTIAL-STATE
  it('WI-0061-10000000_TC-RESTART-PARTIAL-STATE fails clearly on a started item with a missing branch or worktree', async () => {
    const fixture = await startRepository();
    await startWorkItem(fixture.repo, 'WI-0001');
    await git(fixture.repo, ['worktree', 'remove', fixture.worktreePath('WI-0001')]);
    const missingWorktree = await snapshot(fixture, 'WI-0001');
    const worktreeMessage = await rejection(startWorkItem(fixture.repo, 'WI-0001'));
    expect(worktreeMessage).toMatch(/worktree/iu);
    expect(worktreeMessage).toMatch(/missing|no linked worktree|not checked out/iu);
    expect(await snapshot(fixture, 'WI-0001')).toEqual(missingWorktree);

    await startWorkItem(fixture.repo, 'WI-0002');
    await git(fixture.repo, ['worktree', 'remove', fixture.worktreePath('WI-0002')]);
    await git(fixture.repo, ['branch', '-D', 'WI-0002-fixture']);
    const missingBranch = await snapshot(fixture, 'WI-0002');
    const branchMessage = await rejection(startWorkItem(fixture.repo, 'WI-0002'));
    expect(branchMessage).toMatch(/branch WI-0002-fixture/u);
    expect(branchMessage).toMatch(/missing|does not exist/iu);
    expect(await snapshot(fixture, 'WI-0002')).toEqual(missingBranch);
  });
});

describe('work-item start keeps the complexity ratings', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0098-10000000_TC-START-KEEPS-COMPLEXITY
  it('WI-0098-10000000_TC-START-KEEPS-COMPLEXITY keeps complexity in the started record', async () => {
    const fixture = await startRepository();
    const recordFile = '.docs/work-items/WI-0001/work-item.json';
    const planned = JSON.parse(await readFile(recordPath(fixture.repo, 'WI-0001'), 'utf8')) as Record<string, unknown>;
    planned.complexity = { planning: 'high', implementation: 'moderate', testing: 'routine' };
    await writeFile(recordPath(fixture.repo, 'WI-0001'), `${JSON.stringify(planned, null, 2)}\n`);
    await git(fixture.repo, ['add', '--', recordFile]);
    await git(fixture.repo, ['commit', '--quiet', '-m', 'WI-0001 is rated']);
    const committed = JSON.parse(await git(fixture.repo, ['show', `master:${recordFile}`])) as Record<string, unknown>;
    expect(committed.status).toBe('planned');
    expect(committed.complexity).toEqual({ planning: 'high', implementation: 'moderate', testing: 'routine' });

    const result = await runCli(['work-item', 'start', '--work-item', 'WI-0001', '--repository-root', fixture.repo, '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect((JSON.parse(result.stdout) as WorkItemStartReport).started).toBe(true);

    const started = JSON.parse(await git(fixture.repo, ['show', `master:${recordFile}`])) as Record<string, unknown>;
    expect(started.status).toBe('active');
    expect(started.complexity).toEqual(committed.complexity);
    const inWorktree = JSON.parse(await readFile(recordPath(fixture.worktreePath('WI-0001'), 'WI-0001'), 'utf8')) as Record<string, unknown>;
    expect(inWorktree.status).toBe('active');
    expect(inWorktree.complexity).toEqual(committed.complexity);
  });
});
