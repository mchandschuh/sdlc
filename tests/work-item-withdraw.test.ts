/**
 * WI-0143: `sdlc work-item withdraw`.
 *
 * Every test builds its own temporary repository (FIX-WITHDRAW-REPO) and runs the command through main()
 * from src/cli/main.ts with HOME, XDG_CONFIG_HOME and SDLC_CONFIG isolated; no test reads this repository's
 * .docs/work-items data, its branches, or its worktrees.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { Git } from '../src/git/index.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const REPORT_SCHEMA = 'sdlc-cli-work-item-withdraw/v1/sdlc-cli-work-item-withdraw.schema.json';
const WITHDRAW_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-withdraw/v1';
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const V2 = 'https://schemas.handschuh.dev/sdlc/work-item/v2';
const V3 = 'https://schemas.handschuh.dev/sdlc/work-item/v3';
const V4 = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
const FRONT_MATTER_REQUEST = "---\ntitle: 'Quoted: front-matter request'\npriority: high # set at intake\n---\n\nBody line\n\n## Section\n\nSecond paragraph\n";
const PLAIN_REQUEST = '---\ntitle: Plain request\npriority: low\n---\n\nPlain body\n';
const LEGACY_REQUEST = '# Legacy: request title\n\nLegacy body\n\n## Details\n';
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-withdraw-home-')));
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

interface Report {
  readonly schema: string;
  readonly workItemId: string;
  readonly path: string;
  readonly changed: boolean;
  readonly commit: string | null;
  readonly message: string | null;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run Git and return its untrimmed standard output. */
async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

async function masterSha(root: string): Promise<string> {
  return (await git(root, ['rev-parse', 'master'])).trim();
}

function requestPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function recordPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item.json`;
}

/** Run the CLI from `cwd` with captured console output. */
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

async function withdraw(root: string, options: readonly string[]): Promise<RunResult> {
  return run(['work-item', 'withdraw', ...options, '--repository-root', root], root);
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

/** A planned record cloned from a stored fixture record: work-item/v3 or v4 from WI-0055, work-item/v2 from WI-0026. */
async function plannedRecord(root: string, workItemId: string, schema: string, status = 'planned'): Promise<Record<string, unknown>> {
  const template = schema === V2 ? 'WI-0026' : 'WI-0055';
  const record = JSON.parse(await readFile(join(storedWorkItemFixtures, template, 'work-item.json'), 'utf8')) as Record<string, any>;
  delete record.dependsOn;
  record.schema = schema;
  record.workItemId = workItemId;
  record.status = status;
  record.title = `Fixture ${workItemId}: planned title`;
  if (schema !== V2) {
    record.repository = { root, authority: 'local' };
    record.context.branch = { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' };
    record.stepsPath = `.docs/work-items/${workItemId}/steps/`;
  }
  if (schema === V4) delete record.baseline;
  return record;
}

async function writeRecord(root: string, workItemId: string, schema: string, status = 'planned'): Promise<void> {
  await write(root, recordPath(workItemId), `${JSON.stringify(await plannedRecord(root, workItemId, schema, status), null, 2)}\n`);
}

/**
 * FIX-WITHDRAW-REPO: a main checkout on master without a remote and with a local identity. WI-0001 and WI-0002
 * are front-matter requests and WI-0003 a legacy `# Title` request; WI-0004 (v3) and WI-0005 (v4) are planned
 * without context branches; WI-0006 is active; WI-0007 is planned and its context branch exists; WI-0008 is
 * complete and WI-0009 deferred; WI-0010 (request) and WI-0011 (work-item.json) are already withdrawn;
 * WI-0012 (request) and WI-0013 (planned) have a planning branch; WI-0014 to WI-0016 are front-matter
 * requests; WI-0017 is a planned work-item/v2 record.
 */
async function createWithdrawFixture(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-withdraw-')));
  temporaryDirectories.push(root);
  await Git.createRepository({ path: root, initialBranch: 'master' });
  await git(root, ['config', 'user.email', 'work-item-withdraw-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'work-item withdraw tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await write(root, requestPath('WI-0001'), FRONT_MATTER_REQUEST);
  await write(root, requestPath('WI-0002'), PLAIN_REQUEST);
  await write(root, requestPath('WI-0003'), LEGACY_REQUEST);
  await writeRecord(root, 'WI-0004', V3);
  await writeRecord(root, 'WI-0005', V4);
  await writeRecord(root, 'WI-0006', V4, 'active');
  await writeRecord(root, 'WI-0007', V4);
  await writeRecord(root, 'WI-0008', V4, 'complete');
  await writeRecord(root, 'WI-0009', V4, 'deferred');
  await write(root, requestPath('WI-0010'), '---\ntitle: Already withdrawn\npriority: medium\nstatus: withdrawn\n---\n\nBody\n');
  await writeRecord(root, 'WI-0011', V4, 'withdrawn');
  await write(root, requestPath('WI-0012'), PLAIN_REQUEST);
  await writeRecord(root, 'WI-0013', V4);
  for (const workItemId of ['WI-0014', 'WI-0015', 'WI-0016']) await write(root, requestPath(workItemId), `---\ntitle: Request ${workItemId}\npriority: medium\n---\n\nBody of ${workItemId}\n`);
  await writeRecord(root, 'WI-0017', V2);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  for (const branch of ['WI-0007-fixture', 'WI-0012-planning', 'WI-0013-planning']) await git(root, ['branch', branch, 'master']);
  return root;
}

/** The changed paths, parent, and raw message of a commit. */
async function commitFacts(root: string, commit: string): Promise<{ parent: string; paths: string[]; message: string }> {
  return {
    parent: (await git(root, ['rev-parse', `${commit}^`])).trim(),
    paths: (await git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])).split('\n').filter(Boolean),
    // The raw message of the commit object, after its header.
    message: (await git(root, ['cat-file', 'commit', commit])).split('\n\n').slice(1).join('\n\n'),
  };
}

/** Bytes of every working-tree file outside .git. */
async function workingTree(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (directory === root && entry.name === '.git') continue;
      if (entry.isDirectory()) await visit(path);
      else files[relative(root, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  };
  await visit(root);
  return files;
}

/** Master, every branch and its tip, the worktree list, the working tree, the index, and `git status --porcelain`. */
async function snapshot(root: string): Promise<Record<string, unknown>> {
  return {
    master: await masterSha(root),
    branches: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']),
    head: await git(root, ['symbolic-ref', '--quiet', 'HEAD']),
    worktrees: await git(root, ['worktree', 'list', '--porcelain']),
    files: await workingTree(root),
    index: await git(root, ['ls-files', '-s']),
    status: await git(root, ['status', '--porcelain', '--untracked-files=all']),
  };
}

function expectOneLine(result: RunResult): string {
  expect(result.code).toBe(1);
  expect(result.stdout).toEqual([]);
  expect(result.stderr).toHaveLength(1);
  expect(result.stderr[0]).not.toMatch(/[\r\n]/u);
  return result.stderr[0]!;
}

function report(result: RunResult): Report {
  return JSON.parse(result.stdout.join('\n')) as Report;
}

async function listedItems(root: string): Promise<Array<{ workItemId: string; status: string; title: string }>> {
  const result = await run(['work-item', 'list', '--json'], root);
  expect(result.code, result.stderr.join('\n')).toBe(0);
  return (JSON.parse(result.stdout.join('\n')) as { items: Array<{ workItemId: string; status: string; title: string }> }).items;
}

describe('work-item withdraw', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-REQUEST-ONLY
  it('WI-0143-10000000_TC-WITHDRAW-REQUEST-ONLY withdraws a front-matter request and a legacy # Title request with one commit on master', async () => {
    const root = await createWithdrawFixture();
    const reason = 'Superseded by WI-0002.';

    const cases = [
      { workItemId: 'WI-0001', options: ['--reason', reason], before: FRONT_MATTER_REQUEST, title: 'Quoted: front-matter request',
        expected: "---\ntitle: 'Quoted: front-matter request'\npriority: high # set at intake\nstatus: withdrawn\n---\n\nBody line\n\n## Section\n\nSecond paragraph\n" },
      { workItemId: 'WI-0002', options: [], before: PLAIN_REQUEST, title: 'Plain request',
        expected: '---\ntitle: Plain request\npriority: low\nstatus: withdrawn\n---\n\nPlain body\n' },
      { workItemId: 'WI-0003', options: [], before: LEGACY_REQUEST, title: 'Legacy: request title',
        expected: '---\ntitle: "Legacy: request title"\npriority: medium\nstatus: withdrawn\n---\n\nLegacy body\n\n## Details\n' },
    ];
    for (const entry of cases) {
      const parent = await masterSha(root);
      const result = await withdraw(root, ['--work-item', entry.workItemId, ...entry.options]);
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const commit = await masterSha(root);
      expect(commit).not.toBe(parent);
      const facts = await commitFacts(root, commit);
      expect(facts.parent).toBe(parent);
      expect(facts.paths).toEqual([requestPath(entry.workItemId)]);
      const subject = `${entry.workItemId}: withdraw: ${entry.title}`;
      expect(facts.message).toBe(entry.options.length > 0 ? `${subject}\n\n${reason}\n` : `${subject}\n`);
      const committed = await git(root, ['show', `master:${requestPath(entry.workItemId)}`]);
      expect(committed).toBe(entry.expected);
      if (entry.workItemId === 'WI-0003') {
        // The bytes after the closing `---` line equal the bytes after the original heading line.
        expect(committed.slice(committed.indexOf('\n---\n') + '\n---\n'.length)).toBe(LEGACY_REQUEST.slice(LEGACY_REQUEST.indexOf('\n') + 1));
      } else {
        // The front-matter request gains exactly the line before its closing `---` line.
        const lines = entry.before.split('\n');
        const closing = lines.indexOf('---', 1);
        expect(committed.split('\n')).toEqual([...lines.slice(0, closing), 'status: withdrawn', ...lines.slice(closing)]);
      }
    }

    const items = await listedItems(root);
    for (const entry of cases) {
      expect(items.find((item) => item.workItemId === entry.workItemId), entry.workItemId).toEqual(expect.objectContaining({ status: 'withdrawn', title: entry.title }));
    }
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-PLANNED
  it('WI-0143-10000000_TC-WITHDRAW-PLANNED withdraws planned v3 and v4 work items whose context branch does not exist', async () => {
    const root = await createWithdrawFixture();
    for (const [workItemId, schemaPath] of [['WI-0004', 'work-item/v3/work-item.schema.json'], ['WI-0005', 'work-item/v4/work-item.schema.json']] as const) {
      const previous = JSON.parse(await git(root, ['show', `master:${recordPath(workItemId)}`])) as Record<string, unknown>;
      expect(await validateAgainstSchema(schemaPath, previous, packageRoot), `${workItemId} before`).toEqual([]);
      const parent = await masterSha(root);

      const result = await withdraw(root, ['--work-item', workItemId]);
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const commit = await masterSha(root);
      const facts = await commitFacts(root, commit);
      expect(facts.parent).toBe(parent);
      expect(facts.paths).toEqual([recordPath(workItemId)]);
      expect(facts.message).toBe(`${workItemId}: withdraw: Fixture ${workItemId}: planned title\n`);
      const committed = JSON.parse(await git(root, ['show', `master:${recordPath(workItemId)}`])) as Record<string, unknown>;
      expect(committed).toEqual({ ...previous, status: 'withdrawn' });
      expect(await validateAgainstSchema(schemaPath, committed, packageRoot), workItemId).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-REPORT-AND-MASTER-ONLY
  it('WI-0143-10000000_TC-WITHDRAW-REPORT-AND-MASTER-ONLY reports the withdrawal in JSON and plain form, reads master only, and keeps the checkout as it was', async () => {
    const root = await createWithdrawFixture();
    const masterRequest = `---\ntitle: Request WI-0014\npriority: medium\n---\n\nBody of WI-0014\n`;
    // A checkout on another branch whose copy of the request differs from master's, with master checked out nowhere.
    await git(root, ['switch', '--quiet', '-c', 'work']);
    await write(root, requestPath('WI-0014'), '---\ntitle: Branch title\npriority: urgent\n---\n\nBranch body\n');
    await git(root, ['commit', '--quiet', '-am', 'branch copy']);
    await write(root, requestPath('WI-0015'), 'Uncommitted working-tree change\n');
    const before = await snapshot(root);

    const json = await withdraw(root, ['--work-item', 'WI-0014', '--json']);
    expect(json.code, json.stderr.join('\n')).toBe(0);
    const document = report(json);
    expect(await validateAgainstSchema(REPORT_SCHEMA, document, packageRoot)).toEqual([]);
    expect(document).toEqual({
      schema: WITHDRAW_SCHEMA_ID,
      workItemId: 'WI-0014',
      path: requestPath('WI-0014'),
      changed: true,
      commit: await masterSha(root),
      message: 'WI-0014: withdraw: Request WI-0014',
    });
    expect(await git(root, ['show', `master:${requestPath('WI-0014')}`])).toBe(masterRequest.replace('\n---\n\n', '\nstatus: withdrawn\n---\n\n'));

    const plain = await withdraw(root, ['--work-item', 'WI-0015']);
    expect(plain.code, plain.stderr.join('\n')).toBe(0);
    const second = await masterSha(root);
    expect(plain.stdout).toHaveLength(1);
    expect(plain.stdout[0]).toContain('WI-0015');
    expect(plain.stdout[0]).toContain(second);
    expect(await git(root, ['show', `master:${requestPath('WI-0015')}`])).toBe('---\ntitle: Request WI-0015\npriority: medium\nstatus: withdrawn\n---\n\nBody of WI-0015\n');

    // Only master moved: the checkout keeps its branch, working tree, index, and status, and every other branch its tip.
    const otherBranches = (state: Record<string, unknown>) => String(state.branches).split('\n').filter((line) => !line.startsWith('refs/heads/master ')).join('\n');
    const after = await snapshot(root);
    expect(otherBranches(after)).toBe(otherBranches(before));
    expect({ ...after, master: undefined, branches: undefined }).toEqual({ ...before, master: undefined, branches: undefined });
    expect((await git(root, ['branch', '--show-current'])).trim()).toBe('work');

    // From a clean master checkout, the checkout then holds the committed request.
    await git(root, ['checkout', '--quiet', '--', requestPath('WI-0015')]);
    await git(root, ['switch', '--quiet', 'master']);
    expect(await git(root, ['status', '--porcelain'])).toBe('');
    const fromMaster = await withdraw(root, ['--work-item', 'WI-0016']);
    expect(fromMaster.code, fromMaster.stderr.join('\n')).toBe(0);
    const committed = await git(root, ['show', `master:${requestPath('WI-0016')}`]);
    expect(committed).toBe('---\ntitle: Request WI-0016\npriority: medium\nstatus: withdrawn\n---\n\nBody of WI-0016\n');
    expect(await readFile(join(root, requestPath('WI-0016')), 'utf8')).toBe(committed);
    expect(await git(root, ['diff', '--cached', '--name-only'])).toBe('');
    expect(await git(root, ['status', '--porcelain'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-COMMIT-SAFETY
  it('WI-0143-10000000_TC-WITHDRAW-COMMIT-SAFETY fails without a withdraw commit when master moves, and rolls back when staging in a master checkout fails', async () => {
    const moved = await createWithdrawFixture();
    const commitToBranch = Git.prototype.commitToBranch;
    let concurrent = '';
    const spy = vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
      const tip = await masterSha(moved);
      concurrent = (await git(moved, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'concurrent'])).trim();
      await git(moved, ['update-ref', 'refs/heads/master', concurrent, tip]);
      return commitToBranch.call(this, options);
    });
    const movedResult = await withdraw(moved, ['--work-item', 'WI-0001']);
    spy.mockRestore();
    expect(concurrent).not.toBe('');
    expect(await masterSha(moved)).toBe(concurrent);
    expect(await git(moved, ['log', '--format=%s', 'master'])).not.toContain('withdraw');
    const movedLine = expectOneLine(movedResult);
    expect(movedLine).toMatch(/^Unable to commit the WI-0001 withdrawal to master: Branch master moved/u);
    expect(movedLine).toContain(concurrent);

    const locked = await createWithdrawFixture();
    const master = await masterSha(locked);
    const requestBefore = await readFile(join(locked, requestPath('WI-0002')), 'utf8');
    const indexBefore = await git(locked, ['ls-files', '-s']);
    const statusBefore = await git(locked, ['status', '--porcelain']);
    const lock = join(locked, '.git', 'index.lock');
    await writeFile(lock, '');
    let lockedResult: RunResult;
    try {
      lockedResult = await withdraw(locked, ['--work-item', 'WI-0002']);
    } finally {
      await rm(lock, { force: true });
    }
    expect(await masterSha(locked)).toBe(master);
    expect(await readFile(join(locked, requestPath('WI-0002')), 'utf8')).toBe(requestBefore);
    expect(await git(locked, ['ls-files', '-s'])).toBe(indexBefore);
    expect(await git(locked, ['status', '--porcelain'])).toBe(statusBefore);
    const lockedLine = expectOneLine(lockedResult);
    expect(lockedLine).toMatch(/^Unable to commit the WI-0002 withdrawal to master: /u);
    expect(lockedLine).toContain('index.lock');
    expect(lockedLine).toContain('nothing was committed');
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-REFUSALS
  it('WI-0143-10000000_TC-WITHDRAW-REFUSALS refuses planning-branch, started, complete, other-status and unknown work items without changing anything', async () => {
    const root = await createWithdrawFixture();
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['WI-0012', ['WI-0012-planning']],
      ['WI-0013', ['WI-0013-planning']],
      ['WI-0006', ['started', 'active']],
      ['WI-0007', ['started', 'WI-0007-fixture']],
      ['WI-0008', ['complete']],
      ['WI-0009', ['deferred']],
      ['WI-0099', ['WI-0099', 'no work-item.json or request']],
    ];
    for (const [workItemId, fragments] of cases) {
      for (const json of [false, true]) {
        const before = await snapshot(root);
        const result = await withdraw(root, ['--work-item', workItemId, ...(json ? ['--json'] : [])]);
        const line = expectOneLine(result);
        for (const fragment of fragments) expect(line, `${workItemId} ${json}`).toContain(fragment);
        expect(await snapshot(root), `${workItemId} ${json}`).toEqual(before);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-ALREADY-WITHDRAWN
  it('WI-0143-10000000_TC-WITHDRAW-ALREADY-WITHDRAWN succeeds without a commit for items that are already withdrawn', async () => {
    const root = await createWithdrawFixture();
    for (const [workItemId, path] of [['WI-0010', requestPath('WI-0010')], ['WI-0011', recordPath('WI-0011')]] as const) {
      const before = await snapshot(root);
      const result = await withdraw(root, ['--work-item', workItemId, '--json']);
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const document = report(result);
      expect(document).toEqual({ schema: WITHDRAW_SCHEMA_ID, workItemId, path, changed: false, commit: null, message: null });
      expect(await validateAgainstSchema(REPORT_SCHEMA, document, packageRoot)).toEqual([]);
      expect(await snapshot(root), workItemId).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-WITHDRAW-V2-REFUSED
  it('WI-0143-10000000_TC-WITHDRAW-V2-REFUSED refuses a planned work-item/v2 record, which has no withdrawn status, without changing anything', async () => {
    const root = await createWithdrawFixture();
    for (const json of [false, true]) {
      const before = await snapshot(root);
      const line = expectOneLine(await withdraw(root, ['--work-item', 'WI-0017', ...(json ? ['--json'] : [])]));
      expect(line).toContain('work-item/v2');
      expect(await snapshot(root)).toEqual(before);
    }
  });
});
