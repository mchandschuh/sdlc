/**
 * WI-0269: `sdlc work-item reconsider` and `sdlc work-item list --stale-decisions`.
 *
 * Every test builds its own temporary repository (FIX-RECONSIDER-REPO) and runs the commands through main() from
 * src/cli/main.ts, with the repository as the working directory and HOME, XDG_CONFIG_HOME and SDLC_CONFIG
 * isolated; no test reads this repository's .docs data, guidelines, branches, or worktrees.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { parseRequestDocument } from '../src/core/work-item-request.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { Git } from '../src/git/index.js';

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const REPORT_SCHEMA = 'sdlc-cli-work-item-reconsider/v1/sdlc-cli-work-item-reconsider.schema.json';
const RECONSIDER_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-reconsider/v1';
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const GIT_USER_NAME = 'work-item reconsider tests';
const GUIDELINES_PATH = '.docs/repository-guidelines.md';

/** An accepted request whose mapping is its last front-matter key, with a single-line reason. */
const ACCEPTED_REQUEST = "---\ntitle: 'Quoted: accepted request'\npriority: high # set at intake\nauthoredBy: sdlc-steward\nfromRepository: other-repository\nacceptance:\n  decision: accepted\n  reason: Inside the scope.\n  guidelinesVersion: 1\n  decidedBy: earlier decider\n  decidedAt: 2026-01-02T03:04:05Z\n---\n\nAccepted body\n\n## Section\n\nSecond paragraph\n";
/** A rejected request: clauses, a reason over several lines, and a later key after the mapping, with a comment. */
const REJECTED_REQUEST = '---\ntitle: Rejected request\npriority: low\nauthoredBy: sdlc-steward\nfromRepository: other-repository\nacceptance:\n  decision: rejected\n  reason: |-\n    Outside the scope.\n    Second line: with a colon.\n  clauses:\n    - BOUND-1\n    - SCOPE-2\n  guidelinesVersion: 2\n  decidedBy: earlier decider\n  decidedAt: 2026-02-03T04:05:06Z\ndependsOn:\n  - WI-0001\n# trailing comment\n---\n\nRejected body\n';
/** Requests that record no decision: a front-matter request and a legacy `# Title` request. */
const PLAIN_REQUEST = '---\ntitle: Plain request\npriority: medium\ndependsOn:\n  - WI-0001\n---\n\nPlain body\n';
const LEGACY_REQUEST = '# Legacy request\n\nLegacy body\n\n## Details\n';

const GUIDELINES = [
  '---', 'version: 3', 'updated: 2026-01-02', 'owner: Fixture Owner', '---', '',
  '# Fixture: guidelines', '',
  '## Vision', '', '### Now', '', 'A fixture repository.', '', '### Direction', '', 'Staying a fixture.', '',
  '## Scope', '', '- SCOPE-1: Commands of the fixture.', '- SCOPE-2: Reports of the fixture.', '',
  '## Bounds', '', '- BOUND-1: Anything outside the fixture.', '',
  '## Constraints', '', '- CONSTRAINT-1: Tests never use the network.', '',
  '## Roadmap', '', '### Now', '', '- ROADMAP-1: Keep the fixture valid.', '', '### Next', '', '### Later', '', '### Not planned', '',
  '## Change log', '', '- v3 (2026-01-02): Third version.', '',
].join('\n');
const WORKING_TREE_GUIDELINES = GUIDELINES.replace('version: 3', 'version: 5');
const INVALID_GUIDELINES = GUIDELINES.replace('## Constraints\n\n- CONSTRAINT-1: Tests never use the network.\n\n', '');

const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-reconsider-home-')));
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

interface ListedItem {
  readonly workItemId: string;
  readonly status: string;
  readonly title: string;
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

async function reconsider(root: string, options: readonly string[]): Promise<RunResult> {
  return run(['work-item', 'reconsider', ...options], root);
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

interface FixtureOptions {
  /** The requests of the repository by work-item identifier; the defaults of the reconsider cases when undefined. */
  readonly requests?: Readonly<Record<string, string>>;
  /** The guidelines committed on master; none when undefined. */
  readonly guidelines?: string;
}

/**
 * FIX-RECONSIDER-REPO: a main checkout on master without a remote and with a local identity. By default WI-0001 is an
 * accepted request, WI-0002 a rejected one, WI-0003 a plain front-matter request, WI-0004 a legacy `# Title` request,
 * WI-0005 a planned work-item.json with a request that records a decision, WI-0006 a withdrawn request that records
 * a decision, and WI-0007 a decided request with a planning branch.
 */
async function createReconsiderFixture(options: FixtureOptions = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-reconsider-')));
  temporaryDirectories.push(root);
  await Git.createRepository({ path: root, initialBranch: 'master' });
  await git(root, ['config', 'user.email', 'work-item-reconsider-tests@example.invalid']);
  await git(root, ['config', 'user.name', GIT_USER_NAME]);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  const mapping = (decision: string): string => `acceptance:\n  decision: ${decision}\n  reason: A reason.\n  guidelinesVersion: null\n  decidedBy: earlier decider\n  decidedAt: 2026-01-02T03:04:05Z\n`;
  const requests = options.requests ?? {
    'WI-0001': ACCEPTED_REQUEST,
    'WI-0002': REJECTED_REQUEST,
    'WI-0003': PLAIN_REQUEST,
    'WI-0004': LEGACY_REQUEST,
    'WI-0005': `---\ntitle: Planned fixture request\npriority: medium\n${mapping('accepted')}---\n\nBody\n`,
    'WI-0006': `---\ntitle: Withdrawn request\npriority: medium\nstatus: withdrawn\n${mapping('rejected')}---\n\nBody\n`,
    'WI-0007': `---\ntitle: Planned request\npriority: medium\n${mapping('accepted')}---\n\nBody\n`,
  };
  for (const [workItemId, text] of Object.entries(requests)) await write(root, requestPath(workItemId), text);
  if (options.requests === undefined) {
    await write(root, '.docs/work-items/WI-0005/work-item.json', `${JSON.stringify({ workItemId: 'WI-0005', status: 'planned', title: 'Planned fixture' }, null, 2)}\n`);
  }
  if (options.guidelines !== undefined) await write(root, GUIDELINES_PATH, options.guidelines);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  if (options.requests === undefined) await git(root, ['branch', 'WI-0007-planning', 'master']);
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
  expect(result.code, result.stderr.join('\n')).toBe(0);
  return JSON.parse(result.stdout.join('\n')) as Report;
}

async function listedItems(root: string, options: readonly string[] = []): Promise<ListedItem[]> {
  const result = await run(['work-item', 'list', ...options, '--json'], root);
  expect(result.code, result.stderr.join('\n')).toBe(0);
  const parsed = JSON.parse(result.stdout.join('\n')) as { items: ListedItem[]; findings: string[] };
  expect(parsed.findings).toEqual([]);
  return parsed.items;
}

async function committedRequest(root: string, workItemId: string): Promise<string> {
  return git(root, ['show', `master:${requestPath(workItemId)}`]);
}

/** The lines of `text` without the `acceptance` block: its key line and the indented lines that follow it. */
function withoutAcceptanceBlock(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf('acceptance:');
  if (start < 0) return lines;
  let end = start + 1;
  while (end < lines.length && /^[ \t]/u.test(lines[end]!)) end += 1;
  return [...lines.slice(0, start), ...lines.slice(end)];
}

describe('work-item reconsider', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0269-10000000_TC-RECONSIDER-DECISION
  it('WI-0269-10000000_TC-RECONSIDER-DECISION reconsider removes an accepted and a rejected decision in one master commit that changes only the request', async () => {
    const root = await createReconsiderFixture();
    const cases = [
      { workItemId: 'WI-0001', title: 'Quoted: accepted request', before: ACCEPTED_REQUEST, reason: 'The guidelines changed.\nSecond line: with a colon.' },
      { workItemId: 'WI-0002', title: 'Rejected request', before: REJECTED_REQUEST, reason: undefined },
    ];
    for (const entry of cases) {
      const parent = await masterSha(root);
      const options = ['--work-item', entry.workItemId, ...(entry.reason === undefined ? [] : ['--reason', entry.reason]), '--json'];
      const result = await reconsider(root, options);
      expect(result.stderr).toEqual([]);
      const document = report(result);
      const commit = await masterSha(root);
      expect(commit).not.toBe(parent);

      const subject = `${entry.workItemId}: request(reconsider): ${entry.title}`;
      const message = entry.reason === undefined ? subject : `${subject}\n\n${entry.reason}`;
      expect(await validateAgainstSchema(REPORT_SCHEMA, document, packageRoot)).toEqual([]);
      expect(document).toEqual({ schema: RECONSIDER_SCHEMA_ID, workItemId: entry.workItemId, path: requestPath(entry.workItemId), changed: true, commit, message });

      const facts = await commitFacts(root, commit);
      expect(facts.parent).toBe(parent);
      expect(facts.paths).toEqual([requestPath(entry.workItemId)]);
      expect(facts.message).toBe(`${message}\n`);

      // The request is the earlier request with exactly the lines of its mapping removed; later keys stay.
      const committed = await committedRequest(root, entry.workItemId);
      expect(committed.split('\n')).toEqual(withoutAcceptanceBlock(entry.before));
      expect(committed).not.toContain('acceptance');
      const parsed = parseRequestDocument(committed);
      expect(parsed).toBeDefined();
      expect(parsed!.acceptance).toBeUndefined();
      const before = parseRequestDocument(entry.before)!;
      expect(parsed).toEqual({ ...before, acceptance: undefined });
      // The checkout on master holds the committed request, so the working tree is clean.
      expect(await readFile(join(root, requestPath(entry.workItemId)), 'utf8')).toBe(committed);
      expect(await git(root, ['status', '--porcelain'])).toBe('');
    }
    expect(await committedRequest(root, 'WI-0002')).toContain('dependsOn:\n  - WI-0001\n# trailing comment\n---\n');

    const items = await listedItems(root);
    expect(items.find((item) => item.workItemId === 'WI-0001')).toEqual(expect.objectContaining({ status: 'written', title: 'Quoted: accepted request' }));
    expect(items.find((item) => item.workItemId === 'WI-0002')).toEqual(expect.objectContaining({ status: 'written', title: 'Rejected request' }));

    // The plain form names the work item, the path, and the commit, on one line.
    const root2 = await createReconsiderFixture();
    const plain = await reconsider(root2, ['--work-item', 'WI-0002']);
    expect(plain.code, plain.stderr.join('\n')).toBe(0);
    expect(plain.stdout).toHaveLength(1);
    for (const fragment of ['Reconsidered', 'WI-0002', requestPath('WI-0002'), await masterSha(root2)]) expect(plain.stdout[0]).toContain(fragment);
  });

  // SDLC-TEST-CASE: WI-0269-10000000_TC-REFUSALS
  it('WI-0269-10000000_TC-REFUSALS reconsider refuses the four targets accept and reject refuse without changing anything', async () => {
    const root = await createReconsiderFixture();
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['WI-0099', ['WI-0099', 'no request']],
      ['WI-0005', ['WI-0005', 'work-item.json']],
      ['WI-0006', ['WI-0006', 'withdrawn']],
      ['WI-0007', ['WI-0007', 'WI-0007-planning']],
    ];
    for (const [workItemId, fragments] of cases) {
      for (const json of [false, true]) {
        const before = await snapshot(root);
        const result = await reconsider(root, ['--work-item', workItemId, '--reason', 'A reason.', ...(json ? ['--json'] : [])]);
        const line = expectOneLine(result);
        for (const fragment of fragments) expect(line, `${workItemId} ${json}`).toContain(fragment);
        expect(await snapshot(root), `${workItemId} ${json}`).toEqual(before);
      }
    }
    // Both decided requests keep their mapping.
    expect(await committedRequest(root, 'WI-0006')).toContain('acceptance:');
    expect(await committedRequest(root, 'WI-0007')).toContain('acceptance:');

    // A malformed identifier and an empty reason are refused before anything is read.
    for (const options of [['--work-item', 'wi-0001'], ['--work-item', 'WI-0001', '--reason', '   ']]) {
      const before = await snapshot(root);
      expectOneLine(await reconsider(root, options));
      expect(await snapshot(root)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0269-10000000_TC-NO-DECISION
  it('WI-0269-10000000_TC-NO-DECISION reconsider commits nothing for a request without a decision', async () => {
    const root = await createReconsiderFixture();
    for (const [workItemId, bytes] of [['WI-0003', PLAIN_REQUEST], ['WI-0004', LEGACY_REQUEST]] as const) {
      const before = await snapshot(root);
      const master = await masterSha(root);
      const document = report(await reconsider(root, ['--work-item', workItemId, '--reason', 'Not decided.', '--json']));
      expect(document).toEqual({ schema: RECONSIDER_SCHEMA_ID, workItemId, path: requestPath(workItemId), changed: false, commit: null, message: null });
      expect(await validateAgainstSchema(REPORT_SCHEMA, document, packageRoot)).toEqual([]);
      expect(await masterSha(root)).toBe(master);
      expect(await committedRequest(root, workItemId)).toBe(bytes);
      expect(await readFile(join(root, requestPath(workItemId)), 'utf8')).toBe(bytes);
      expect(await snapshot(root)).toEqual(before);
    }
    // The plain form says that nothing was committed.
    const plain = await reconsider(root, ['--work-item', 'WI-0003']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toHaveLength(1);
    expect(plain.stdout[0]).toContain('nothing was committed');
  });

  // SDLC-TEST-CASE: WI-0269-10000000_TC-COMMIT-SAFETY
  it('WI-0269-10000000_TC-COMMIT-SAFETY fails without a reconsider commit when master moves, and rolls back when staging in a master checkout fails', async () => {
    const moved = await createReconsiderFixture();
    const commitToBranch = Git.prototype.commitToBranch;
    let concurrent = '';
    const spy = vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
      const tip = await masterSha(moved);
      concurrent = (await git(moved, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'concurrent'])).trim();
      await git(moved, ['update-ref', 'refs/heads/master', concurrent, tip]);
      return commitToBranch.call(this, options);
    });
    const movedResult = await reconsider(moved, ['--work-item', 'WI-0001', '--reason', 'A reason.']);
    spy.mockRestore();
    expect(concurrent).not.toBe('');
    expect(await masterSha(moved)).toBe(concurrent);
    expect(await git(moved, ['log', '--format=%s', 'master'])).not.toContain('request(reconsider)');
    const movedLine = expectOneLine(movedResult);
    expect(movedLine).toMatch(/^Unable to commit the WI-0001 request reconsideration to master: Branch master moved/u);
    expect(movedLine).toContain(concurrent);

    const locked = await createReconsiderFixture();
    const master = await masterSha(locked);
    const requestBefore = await readFile(join(locked, requestPath('WI-0002')), 'utf8');
    expect(requestBefore).toContain('acceptance:');
    const indexBefore = await git(locked, ['ls-files', '-s']);
    const statusBefore = await git(locked, ['status', '--porcelain']);
    const lock = join(locked, '.git', 'index.lock');
    await writeFile(lock, '');
    let lockedResult: RunResult;
    try {
      lockedResult = await reconsider(locked, ['--work-item', 'WI-0002', '--reason', 'A reason.']);
    } finally {
      await rm(lock, { force: true });
    }
    expect(await masterSha(locked)).toBe(master);
    expect(await readFile(join(locked, requestPath('WI-0002')), 'utf8')).toBe(requestBefore);
    expect(await git(locked, ['ls-files', '-s'])).toBe(indexBefore);
    expect(await git(locked, ['status', '--porcelain'])).toBe(statusBefore);
    const lockedLine = expectOneLine(lockedResult);
    expect(lockedLine).toMatch(/^Unable to commit the WI-0002 request reconsideration to master: /u);
    expect(lockedLine).toContain('index.lock');
    expect(lockedLine).toContain('nothing was committed');
  });
});

describe('work-item list --stale-decisions', { timeout: 120_000 }, () => {
  /** A rejected or accepted request that records the guidelines version it was decided under. */
  function decidedRequest(title: string, decision: 'accepted' | 'rejected', version: number | null): string {
    return `---\ntitle: ${title}\npriority: medium\nacceptance:\n  decision: ${decision}\n  reason: A reason.\n  guidelinesVersion: ${version === null ? 'null' : version}\n  decidedBy: earlier decider\n  decidedAt: 2026-01-02T03:04:05Z\n---\n\nBody of ${title}\n`;
  }

  const STALE_REQUESTS: Readonly<Record<string, string>> = {
    'WI-0001': decidedRequest('Rejected under two', 'rejected', 2),
    'WI-0002': decidedRequest('Rejected under none', 'rejected', null),
    'WI-0003': decidedRequest('Rejected under three', 'rejected', 3),
    'WI-0004': decidedRequest('Accepted under one', 'accepted', 1),
    'WI-0005': '---\ntitle: Undecided request\npriority: medium\n---\n\nBody\n',
    'WI-0006': '---\ntitle: Planned fixture request\npriority: medium\n---\n\nBody\n',
  };

  // SDLC-TEST-CASE: WI-0269-10000000_TC-STALE-DECISIONS
  it('WI-0269-10000000_TC-STALE-DECISIONS list --stale-decisions keeps only requests rejected under an older guidelines version than master\'s', async () => {
    const root = await createReconsiderFixture({ requests: STALE_REQUESTS, guidelines: GUIDELINES });
    // A planned work item has no rejected request, and the guidelines of the working tree are not master's.
    await write(root, '.docs/work-items/WI-0006/work-item.json', `${JSON.stringify({ workItemId: 'WI-0006', status: 'planned', title: 'Planned fixture' }, null, 2)}\n`);
    await git(root, ['add', '--', '.']);
    await git(root, ['commit', '--quiet', '-m', 'planned work item']);
    await write(root, GUIDELINES_PATH, WORKING_TREE_GUIDELINES);
    expect(await git(root, ['show', `master:${GUIDELINES_PATH}`])).toContain('version: 3');

    const stale = ['WI-0001', 'WI-0002'];
    expect((await listedItems(root, ['--stale-decisions'])).map((item) => item.workItemId)).toEqual(stale);
    expect((await listedItems(root, ['--status', 'rejected', '--stale-decisions'])).map((item) => item.workItemId)).toEqual(stale);
    const plain = await run(['work-item', 'list', '--stale-decisions'], root);
    expect(plain.code, plain.stderr.join('\n')).toBe(0);
    expect(plain.stderr).toEqual([]);
    expect(plain.stdout).toEqual([
      'Work items:',
      '  WI-0001  rejected     medium Rejected under two',
      '  WI-0002  rejected     medium Rejected under none',
    ]);
    // The plain list is unchanged, and the working-tree guidelines stay as they were.
    const all = await listedItems(root);
    expect(all.map((item) => item.workItemId)).toEqual(['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004', 'WI-0005', 'WI-0006']);
    expect(all.map((item) => item.status)).toEqual(['rejected', 'rejected', 'rejected', 'accepted', 'written', 'planned']);
    expect(await readFile(join(root, GUIDELINES_PATH), 'utf8')).toBe(WORKING_TREE_GUIDELINES);
  });

  // SDLC-TEST-CASE: WI-0269-10000000_TC-STALE-WITHOUT-VALID-GUIDELINES
  it('WI-0269-10000000_TC-STALE-WITHOUT-VALID-GUIDELINES list --stale-decisions lists nothing without guidelines on master and fails on guidelines that do not validate', async () => {
    const requests = { 'WI-0001': decidedRequest('Rejected under one', 'rejected', 1), 'WI-0002': decidedRequest('Rejected under none', 'rejected', null) };

    // No guidelines file on master: nothing is listed, and there is no finding.
    const without = await createReconsiderFixture({ requests });
    const none = await run(['work-item', 'list', '--stale-decisions', '--json'], without);
    expect(none.code, none.stderr.join('\n')).toBe(0);
    expect(JSON.parse(none.stdout.join('\n'))).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1', items: [], findings: [] });
    expect(none.stderr).toEqual([]);
    expect((await listedItems(without)).map((item) => item.workItemId)).toEqual(['WI-0001', 'WI-0002']);

    // Guidelines on master that do not validate: nothing is listed, and one finding names the file.
    const invalid = await createReconsiderFixture({ requests, guidelines: INVALID_GUIDELINES });
    const json = await run(['work-item', 'list', '--stale-decisions', '--json'], invalid);
    expect(json.code).toBe(1);
    const parsed = JSON.parse(json.stdout.join('\n')) as { items: ListedItem[]; findings: string[] };
    expect(parsed.items).toEqual([]);
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toContain(GUIDELINES_PATH);
    const plain = await run(['work-item', 'list', '--stale-decisions'], invalid);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toEqual(['Work items:', '  none']);
    expect(plain.stderr).toHaveLength(1);
    expect(plain.stderr[0]).toMatch(/^Finding: /u);
    expect(plain.stderr[0]).toContain(GUIDELINES_PATH);
    // Without the option the same repository lists both requests without a finding.
    expect((await listedItems(invalid)).map((item) => item.workItemId)).toEqual(['WI-0001', 'WI-0002']);
  });
});
