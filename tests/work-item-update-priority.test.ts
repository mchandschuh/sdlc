import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { parseRequestDocument } from '../src/core/work-item-request.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const REPORT_SCHEMA = 'sdlc-cli-work-item-update-priority/v1/sdlc-cli-work-item-update-priority.schema.json';
const CORE_MODULE = '../src/core/work-item-update-priority.js';
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const V4 = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
const V2 = 'https://schemas.handschuh.dev/sdlc/work-item/v2';
/** A front-matter request whose priority carries a comment and whose title is quoted. */
const FRONT_MATTER_MEDIUM = "---\ntitle: 'Quoted: fixture title'\npriority: medium # set at intake\n---\n\nBody line\n\n## Section\n\nSecond paragraph\n";
const LEGACY_REQUEST = '# Legacy fixture title\n\nLegacy body\n';
const ACTIVE = 'WI-0007';
const ACTIVE_BRANCH = 'WI-0007-fixture';
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-update-priority-home-')));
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

interface Branch {
  readonly branch: string;
  readonly commit: string;
  readonly paths: readonly string[];
}

interface Report {
  readonly schema: string;
  readonly workItemId: string;
  readonly priority: string;
  readonly changed: boolean;
  readonly branches: readonly Branch[];
  readonly message: string | null;
}

interface Seams {
  readonly beforeBranchesMove?: () => Promise<void> | void;
  readonly afterBranchesMoved?: () => Promise<void> | void;
}

type UpdatePriority = (repositoryRoot: string, options: { readonly workItemId: string; readonly priority: string }, seams?: Seams) => Promise<Report>;

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** FIX-UPDATE-PRIORITY-REPOSITORY: the main checkout `repo` on master, with linked worktrees beside it. */
interface Fixture {
  readonly parent: string;
  readonly repo: string;
  readonly worktree: (branch: string) => string;
}

/** The core function, imported when a test runs so that the other tests run while it does not exist. */
async function updatePriority(): Promise<UpdatePriority> {
  const module = await import(CORE_MODULE) as { updateWorkItemPriority: UpdatePriority };
  return module.updateWorkItemPriority;
}

/** Run Git and return its untrimmed standard output. */
async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

async function tip(root: string, branch: string): Promise<string> {
  return (await git(root, ['rev-parse', `refs/heads/${branch}`])).trim();
}

function requestPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function recordPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item.json`;
}

function record(workItemId: string, status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: V4,
    workItemId,
    status,
    title: `Fixture ${workItemId}`,
    type: 'feature',
    objective: `Fixture objective of ${workItemId}.`,
    context: { mergeTarget: { branch: 'master' }, branch: { name: `${workItemId}-fixture`, created: status === 'active' } },
    requirements: { items: [{ id: `${workItemId}_REQ_001`, description: 'A nested value.' }] },
    ...extra,
  };
}

async function writeAt(root: string, path: string, content: string): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), content);
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ['add', '-A', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', message]);
}

/**
 * FIX-UPDATE-PRIORITY-REPOSITORY: a main checkout on master (local identity, no remote) with request-only
 * WI-0001 (front matter, medium), planned WI-0002 (front matter, medium, no priority in work-item.json), planned
 * WI-0003 (legacy request), request-only WI-0004 (legacy request), WI-0005 (a work-item/v2 record), request-only
 * WI-0006 (front matter, medium), and active WI-0007 (front matter, medium) whose context branch WI-0007-fixture
 * has a commit of its own and is checked out in a linked worktree beside `repo`.
 */
async function createFixture(): Promise<Fixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-update-priority-')));
  temporaryDirectories.push(parent);
  const repo = join(parent, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=master']);
  await git(repo, ['config', 'user.email', 'update-priority-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'update-priority tests']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await writeAt(repo, 'README.md', 'fixture\n');
  await writeAt(repo, requestPath('WI-0001'), FRONT_MATTER_MEDIUM);
  await writeAt(repo, requestPath('WI-0002'), FRONT_MATTER_MEDIUM);
  await writeAt(repo, recordPath('WI-0002'), `${JSON.stringify(record('WI-0002', 'planned'), null, 2)}\n`);
  await writeAt(repo, requestPath('WI-0003'), LEGACY_REQUEST);
  await writeAt(repo, recordPath('WI-0003'), `${JSON.stringify(record('WI-0003', 'planned'), null, 2)}\n`);
  await writeAt(repo, requestPath('WI-0004'), LEGACY_REQUEST);
  await writeAt(repo, requestPath('WI-0005'), FRONT_MATTER_MEDIUM);
  await writeAt(repo, recordPath('WI-0005'), `${JSON.stringify(record('WI-0005', 'planned', { schema: V2 }), null, 2)}\n`);
  await writeAt(repo, requestPath('WI-0006'), FRONT_MATTER_MEDIUM);
  await writeAt(repo, requestPath(ACTIVE), FRONT_MATTER_MEDIUM);
  await writeAt(repo, recordPath(ACTIVE), `${JSON.stringify(record(ACTIVE, 'active', { priority: 'medium' }), null, 2)}\n`);
  await commitAll(repo, 'fixture');
  const fixture: Fixture = { parent, repo, worktree: (branch) => join(parent, `repo-${branch}`) };
  await git(repo, ['branch', '--no-track', ACTIVE_BRANCH, 'master']);
  await git(repo, ['worktree', 'add', '--quiet', fixture.worktree(ACTIVE_BRANCH), ACTIVE_BRANCH]);
  await writeAt(fixture.worktree(ACTIVE_BRANCH), 'src/feature.txt', 'context branch work\n');
  await commitAll(fixture.worktree(ACTIVE_BRANCH), 'context branch work');
  return fixture;
}

/** Add the request-only WI-0006 planning branch at master in a linked worktree, optionally with a committed work-item.json. */
async function addPlanningBranch(fixture: Fixture, withRecord: boolean): Promise<string> {
  const branch = 'WI-0006-planning';
  await git(fixture.repo, ['branch', '--no-track', branch, 'master']);
  await git(fixture.repo, ['worktree', 'add', '--quiet', fixture.worktree(branch), branch]);
  if (withRecord) {
    await writeAt(fixture.worktree(branch), recordPath('WI-0006'), `${JSON.stringify(record('WI-0006', 'planned'), null, 2)}\n`);
    await commitAll(fixture.worktree(branch), 'WI-0006: plan');
  }
  return branch;
}

/** The refs and, for every checkout, its status, index entries, and the bytes of the named paths. */
async function repositoryState(fixture: Fixture, checkouts: readonly string[], paths: readonly string[] = []): Promise<Record<string, unknown>> {
  const state: Record<string, unknown> = { refs: await git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']) };
  for (const checkout of checkouts) {
    const bytes: Record<string, string | null> = {};
    for (const path of paths) bytes[path] = await readFile(join(checkout, path), 'utf8').catch(() => null);
    state[checkout] = {
      status: await git(checkout, ['status', '--porcelain', '--ignored']),
      index: await git(checkout, ['ls-files', '-s']),
      bytes,
    };
  }
  return state;
}

/** Run the CLI with captured console output from the main checkout. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

async function updateCli(fixture: Fixture, options: readonly string[]): Promise<RunResult> {
  return run(['work-item', 'update-priority', ...options, '--repository-root', fixture.repo], fixture.repo);
}

function report(result: RunResult): Report {
  expect(result.code, result.stderr.join('\n')).toBe(0);
  expect(result.stderr).toEqual([]);
  return JSON.parse(result.stdout.join('\n')) as Report;
}

/** The one line a refusal prints: exactly one non-empty stderr line without a line break. */
function oneLine(result: RunResult): string {
  expect(result.code).toBe(1);
  expect(result.stdout).toEqual([]);
  expect(result.stderr).toHaveLength(1);
  expect(result.stderr[0]).not.toMatch(/[\r\n]/u);
  expect(result.stderr[0]!.trim()).not.toBe('');
  return result.stderr[0]!;
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected update-priority to fail.');
}

async function show(root: string, revision: string, path: string): Promise<string> {
  return git(root, ['show', `${revision}:${path}`]);
}

async function changedPaths(root: string, from: string, to: string): Promise<string[]> {
  return (await git(root, ['diff', '--name-only', from, to])).split('\n').filter(Boolean).sort();
}

function subject(workItemId: string, priority: string): string {
  return `${workItemId}: chore(work-item): set priority to ${priority}`;
}

/** Commit one unrelated file in `checkout`, moving the branch it has checked out. */
async function commitUnrelated(checkout: string, name: string): Promise<string> {
  await writeAt(checkout, name, `${name}\n`);
  await git(checkout, ['add', '--', name]);
  await git(checkout, ['commit', '--quiet', '-m', `unrelated ${name}`]);
  return (await git(checkout, ['rev-parse', 'HEAD'])).trim();
}

async function indexLock(checkout: string): Promise<string> {
  const path = (await git(checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'])).trim();
  expect(isAbsolute(path)).toBe(true);
  return path;
}

describe('work-item update-priority', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0165-10000000_TC-REQUEST-ONLY
  it('WI-0165-10000000_TC-REQUEST-ONLY changes the front-matter priority of a request-only work item in one master commit', async () => {
    const fixture = await createFixture();
    const old = await tip(fixture.repo, 'master');
    const oldRequest = await show(fixture.repo, old, requestPath('WI-0001'));

    const result = report(await updateCli(fixture, ['--work-item', 'WI-0001', '--priority', 'high', '--json']));

    const next = await tip(fixture.repo, 'master');
    expect((await git(fixture.repo, ['rev-list', '--count', `${old}..master`])).trim()).toBe('1');
    expect((await git(fixture.repo, ['rev-parse', `${next}^`])).trim()).toBe(old);
    expect((await git(fixture.repo, ['log', '-1', '--format=%s', next])).trim()).toBe(subject('WI-0001', 'high'));
    expect(await changedPaths(fixture.repo, old, next)).toEqual([requestPath('WI-0001')]);
    const before = parseRequestDocument(oldRequest)!;
    const after = parseRequestDocument(await show(fixture.repo, 'master', requestPath('WI-0001')))!;
    expect(after).toEqual({ title: before.title, priority: 'high', body: before.body });
    expect(await show(fixture.repo, 'master', requestPath('WI-0001'))).toBe(oldRequest.replace('priority: medium #', 'priority: high #'));
    expect(await git(fixture.repo, ['status', '--porcelain', '--', requestPath('WI-0001')])).toBe('');
    await expect(validateAgainstSchema(REPORT_SCHEMA, result)).resolves.toEqual([]);
    expect(result).toMatchObject({ workItemId: 'WI-0001', priority: 'high', changed: true });
    expect(result.branches).toEqual([{ branch: 'master', commit: next, paths: [requestPath('WI-0001')] }]);
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-QUALIFIED
  it('WI-0165-10000000_TC-QUALIFIED changes both files of a qualified work item on master and leaves a legacy request alone', async () => {
    const fixture = await createFixture();

    // Input A: a front-matter request and a work-item.json without priority.
    const oldA = await tip(fixture.repo, 'master');
    const oldRecordText = await show(fixture.repo, oldA, recordPath('WI-0002'));
    const oldRequest = await show(fixture.repo, oldA, requestPath('WI-0002'));
    const a = await updateCli(fixture, ['--work-item', 'WI-0002', '--priority', 'urgent']);
    expect(a.code, a.stderr.join('\n')).toBe(0);
    const nextA = await tip(fixture.repo, 'master');
    expect((await git(fixture.repo, ['rev-list', '--count', `${oldA}..master`])).trim()).toBe('1');
    expect(await changedPaths(fixture.repo, oldA, nextA)).toEqual([recordPath('WI-0002'), requestPath('WI-0002')].sort());
    expect((await git(fixture.repo, ['diff', '--numstat', oldA, nextA, '--', recordPath('WI-0002')])).split('\t').slice(0, 2)).toEqual(['1', '0']);
    const recordA = JSON.parse(await show(fixture.repo, nextA, recordPath('WI-0002'))) as Record<string, unknown>;
    expect(recordA).toEqual({ ...(JSON.parse(oldRecordText) as Record<string, unknown>), priority: 'urgent' });
    const before = parseRequestDocument(oldRequest)!;
    expect(parseRequestDocument(await show(fixture.repo, nextA, requestPath('WI-0002')))).toEqual({ title: before.title, priority: 'urgent', body: before.body });

    // Input B: a legacy request, which states no priority, is left unchanged.
    const oldB = nextA;
    const b = await updateCli(fixture, ['--work-item', 'WI-0003', '--priority', 'low']);
    expect(b.code, b.stderr.join('\n')).toBe(0);
    const nextB = await tip(fixture.repo, 'master');
    expect((await git(fixture.repo, ['rev-list', '--count', `${oldB}..master`])).trim()).toBe('1');
    expect(await changedPaths(fixture.repo, oldB, nextB)).toEqual([recordPath('WI-0003')]);
    expect((JSON.parse(await show(fixture.repo, nextB, recordPath('WI-0003'))) as Record<string, unknown>).priority).toBe('low');
    expect(await show(fixture.repo, nextB, requestPath('WI-0003'))).toBe(LEGACY_REQUEST);
    expect(await git(fixture.repo, ['status', '--porcelain'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-UNCHANGED
  it('WI-0165-10000000_TC-UNCHANGED commits nothing when the work item already has the priority', async () => {
    const fixture = await createFixture();
    const worktree = fixture.worktree(ACTIVE_BRANCH);
    const first = report(await updateCli(fixture, ['--work-item', ACTIVE, '--priority', 'high', '--json']));
    expect(first.branches.map((branch) => branch.branch)).toEqual(['master', ACTIVE_BRANCH]);
    const before = await repositoryState(fixture, [fixture.repo, worktree]);

    const again = report(await updateCli(fixture, ['--work-item', ACTIVE, '--priority', 'high', '--json']));

    await expect(validateAgainstSchema(REPORT_SCHEMA, again)).resolves.toEqual([]);
    expect(again).toMatchObject({ workItemId: ACTIVE, priority: 'high', changed: false, branches: [], message: null });
    expect(await repositoryState(fixture, [fixture.repo, worktree])).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-CONTEXT-BRANCH
  it('WI-0165-10000000_TC-CONTEXT-BRANCH changes master and the context branch together and brings the context worktree in line', async () => {
    const fixture = await createFixture();
    const worktree = fixture.worktree(ACTIVE_BRANCH);
    await writeAt(worktree, 'untracked.txt', 'untracked\n');
    await writeAt(worktree, 'README.md', 'staged change\n');
    await git(worktree, ['add', '--', 'README.md']);
    const statusBefore = await git(worktree, ['status', '--porcelain']);
    expect(statusBefore).not.toBe('');
    const oldTips = { master: await tip(fixture.repo, 'master'), [ACTIVE_BRANCH]: await tip(fixture.repo, ACTIVE_BRANCH) };

    const result = report(await updateCli(fixture, ['--work-item', ACTIVE, '--priority', 'low', '--json']));

    const paths = [recordPath(ACTIVE), requestPath(ACTIVE)].sort();
    for (const branch of ['master', ACTIVE_BRANCH]) {
      const old = oldTips[branch]!;
      const next = await tip(fixture.repo, branch);
      expect((await git(fixture.repo, ['rev-list', '--count', `${old}..${branch}`])).trim(), branch).toBe('1');
      expect((await git(fixture.repo, ['rev-parse', `${next}^`])).trim(), branch).toBe(old);
      expect((await git(fixture.repo, ['log', '-1', '--format=%s', next])).trim(), branch).toBe(subject(ACTIVE, 'low'));
      expect(await changedPaths(fixture.repo, old, next), branch).toEqual(paths);
      const oldRecord = JSON.parse(await show(fixture.repo, old, recordPath(ACTIVE))) as Record<string, unknown>;
      expect(JSON.parse(await show(fixture.repo, next, recordPath(ACTIVE))), branch).toEqual({ ...oldRecord, priority: 'low' });
      const oldRequest = parseRequestDocument(await show(fixture.repo, old, requestPath(ACTIVE)))!;
      expect(parseRequestDocument(await show(fixture.repo, next, requestPath(ACTIVE))), branch).toEqual({ ...oldRequest, priority: 'low' });
    }
    expect(await git(worktree, ['status', '--porcelain'])).toBe(statusBefore);
    expect(await git(fixture.repo, ['status', '--porcelain', '--', ...paths])).toBe('');
    await expect(validateAgainstSchema(REPORT_SCHEMA, result)).resolves.toEqual([]);
    expect(result.changed).toBe(true);
    expect(result.branches).toEqual([
      { branch: 'master', commit: await tip(fixture.repo, 'master'), paths },
      { branch: ACTIVE_BRANCH, commit: await tip(fixture.repo, ACTIVE_BRANCH), paths },
    ]);
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-INVALID-INPUT
  it('WI-0165-10000000_TC-INVALID-INPUT refuses invalid options and work items whose priority cannot be recorded without a change', async () => {
    const fixture = await createFixture();
    const checkouts = [fixture.repo, fixture.worktree(ACTIVE_BRANCH)];
    const before = await repositoryState(fixture, checkouts);
    const refused = async (options: readonly string[]): Promise<string> => {
      const line = oneLine(await updateCli(fixture, options));
      expect(await repositoryState(fixture, checkouts), options.join(' ')).toEqual(before);
      return line;
    };

    const critical = await refused(['--work-item', 'WI-0001', '--priority', 'critical']);
    for (const priority of ['urgent', 'high', 'medium', 'low', 'nit']) expect(critical).toContain(priority);
    expect(await refused(['--work-item', 'WI-0001', '--priority', 'high', '--priority', 'high'])).toContain('--priority');
    expect(await refused(['--work-item', '165', '--priority', 'high'])).toContain('--work-item');
    expect(await refused(['--work-item', 'WI-0099', '--priority', 'high'])).toContain('WI-0099');
    expect(await refused(['--work-item', 'WI-0004', '--priority', 'high'])).toMatch(/states no priority/u);
    expect(await refused(['--work-item', 'WI-0005', '--priority', 'high'])).toContain('work-item/v2');

    for (const [options, missing] of [[['--work-item', 'WI-0001'], 'priority'], [['--priority', 'high'], 'work-item']] as const) {
      const result = await updateCli(fixture, options);
      expect(result.code).toBe(1);
      expect(result.stderr.join('\n')).toContain(missing);
      expect(await repositoryState(fixture, checkouts)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-PLANNING-IN-PROGRESS
  it('WI-0165-10000000_TC-PLANNING-IN-PROGRESS refuses a request-only work item with a planning branch and leaves it untouched', async () => {
    for (const withRecord of [false, true]) {
      const fixture = await createFixture();
      const branch = await addPlanningBranch(fixture, withRecord);
      const planning = fixture.worktree(branch);
      const before = await repositoryState(fixture, [fixture.repo, planning], [requestPath('WI-0006'), recordPath('WI-0006')]);

      const line = oneLine(await updateCli(fixture, ['--work-item', 'WI-0006', '--priority', 'high']));

      expect(line).toContain(branch);
      expect(await repositoryState(fixture, [fixture.repo, planning], [requestPath('WI-0006'), recordPath('WI-0006')]), `withRecord ${withRecord}`).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-DIRTY-WORKTREE
  it('WI-0165-10000000_TC-DIRTY-WORKTREE refuses an uncommitted change to a file it would change, in the context worktree or the main checkout', async () => {
    // Input A: an unstaged edit of work-item.json in the context worktree.
    const fixtureA = await createFixture();
    const worktree = fixtureA.worktree(ACTIVE_BRANCH);
    await writeFile(join(worktree, recordPath(ACTIVE)), `${await readFile(join(worktree, recordPath(ACTIVE)), 'utf8')}\n`);
    const beforeA = await repositoryState(fixtureA, [fixtureA.repo, worktree], [recordPath(ACTIVE)]);
    const lineA = oneLine(await updateCli(fixtureA, ['--work-item', ACTIVE, '--priority', 'low']));
    expect(lineA).toContain(recordPath(ACTIVE));
    expect(lineA).toContain(worktree);
    expect(await repositoryState(fixtureA, [fixtureA.repo, worktree], [recordPath(ACTIVE)])).toEqual(beforeA);

    // Input B: a staged change of the request in the main checkout on master.
    const fixtureB = await createFixture();
    await writeFile(join(fixtureB.repo, requestPath('WI-0001')), `${FRONT_MATTER_MEDIUM}Staged line\n`);
    await git(fixtureB.repo, ['add', '--', requestPath('WI-0001')]);
    const beforeB = await repositoryState(fixtureB, [fixtureB.repo], [requestPath('WI-0001')]);
    const lineB = oneLine(await updateCli(fixtureB, ['--work-item', 'WI-0001', '--priority', 'high']));
    expect(lineB).toContain(requestPath('WI-0001'));
    expect(lineB).toContain(fixtureB.repo);
    expect(await repositoryState(fixtureB, [fixtureB.repo], [requestPath('WI-0001')])).toEqual(beforeB);
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-MOVED-BRANCH
  it('WI-0165-10000000_TC-MOVED-BRANCH fails with no commit on either branch when master or the context branch moves', async () => {
    const update = await updatePriority();
    for (const moved of [ACTIVE_BRANCH, 'master']) {
      const fixture = await createFixture();
      const worktree = fixture.worktree(ACTIVE_BRANCH);
      const other = moved === 'master' ? ACTIVE_BRANCH : 'master';
      const otherTip = await tip(fixture.repo, other);
      let seamCommit = '';
      let afterSeam: Record<string, unknown> = {};

      const message = await rejection(update(fixture.repo, { workItemId: ACTIVE, priority: 'low' }, {
        beforeBranchesMove: async () => {
          seamCommit = await commitUnrelated(moved === 'master' ? fixture.repo : worktree, 'moved.txt');
          afterSeam = await repositoryState(fixture, [fixture.repo, worktree]);
        },
      }));

      expect(message, moved).not.toMatch(/[\r\n]/u);
      expect(message, moved).toContain(moved);
      expect(await tip(fixture.repo, moved), moved).toBe(seamCommit);
      expect(await tip(fixture.repo, other), moved).toBe(otherTip);
      expect(await git(fixture.repo, ['log', '--format=%s', 'master', ACTIVE_BRANCH]), moved).not.toContain(subject(ACTIVE, 'low'));
      expect(await repositoryState(fixture, [fixture.repo, worktree]), moved).toEqual(afterSeam);
    }
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-ROLLBACK
  it('WI-0165-10000000_TC-ROLLBACK puts both branches and both checkouts back when a checkout cannot be brought in line', async () => {
    const update = await updatePriority();
    for (const locked of ['main checkout', 'context worktree'] as const) {
      const fixture = await createFixture();
      const worktree = fixture.worktree(ACTIVE_BRANCH);
      const lockPath = await indexLock(locked === 'main checkout' ? fixture.repo : worktree);
      const paths = [requestPath(ACTIVE), recordPath(ACTIVE)];
      const before = await repositoryState(fixture, [fixture.repo, worktree], paths);
      const tips = { master: await tip(fixture.repo, 'master'), context: await tip(fixture.repo, ACTIVE_BRANCH) };
      let moved = false;

      const message = await rejection(update(fixture.repo, { workItemId: ACTIVE, priority: 'low' }, {
        afterBranchesMoved: async () => {
          moved = await tip(fixture.repo, 'master') !== tips.master && await tip(fixture.repo, ACTIVE_BRANCH) !== tips.context;
          await writeFile(lockPath, '');
        },
      }));
      await rm(lockPath, { force: true });

      expect(moved, locked).toBe(true);
      expect(message, locked).not.toMatch(/[\r\n]/u);
      expect(message.trim(), locked).not.toBe('');
      expect(await tip(fixture.repo, 'master'), locked).toBe(tips.master);
      expect(await tip(fixture.repo, ACTIVE_BRANCH), locked).toBe(tips.context);
      expect(await repositoryState(fixture, [fixture.repo, worktree], paths), locked).toEqual(before);
    }
  });
});
