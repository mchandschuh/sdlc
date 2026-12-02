/**
 * WI-0266: `sdlc work-item accept` and `sdlc work-item reject`.
 *
 * Every test builds its own temporary repository (FIX-DECISION-REPO) and runs the commands through main() from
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
const REPORT_SCHEMA = 'sdlc-cli-work-item-decision/v1/sdlc-cli-work-item-decision.schema.json';
const DECISION_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-work-item-decision/v1';
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const GIT_USER_NAME = 'work-item decision tests';
const GUIDELINES_PATH = '.docs/repository-guidelines.md';

const FIRST_REQUEST = "---\ntitle: 'Quoted: first request'\npriority: high # set at intake\nauthoredBy: sdlc-steward\nfromRepository: other-repository\ndependsOn:\n  - WI-0002\n---\n\nFirst body\n\n## Section\n\nSecond paragraph\n";
const SECOND_REQUEST = '---\ntitle: Second request\npriority: low\nauthoredBy: sdlc-steward\nfromRepository: other-repository\ndependsOn:\n  - WI-0001\n---\n\nSecond body\n';
const LEGACY_REQUEST = '# Request L1\n\nLegacy body\n\n## Details\n';
const LEGACY_QUOTED_REQUEST = '# Legacy: quoted request\n\nOther legacy body\n';
/** A request that already holds a decision, before a later key, with a comment after it. */
const DECIDED_REQUEST = '---\ntitle: Decided request\npriority: medium\nacceptance:\n  decision: rejected\n  reason: The first reason.\n  guidelinesVersion: null\n  decidedBy: earlier decider\n  decidedAt: 2026-01-02T03:04:05Z\ndependsOn:\n  - WI-0001\n# trailing comment\n---\n\nDecided body\n';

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
const BRANCH_GUIDELINES = GUIDELINES.replace('version: 3', 'version: 5').replace('- BOUND-1: Anything outside the fixture.', '- BOUND-1: Anything outside the fixture.\n- BOUND-7: Only on this branch.');

const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-decision-home-')));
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

interface Acceptance {
  readonly decision: string;
  readonly reason: string;
  readonly clauses?: readonly string[];
  readonly guidelinesVersion: number | null;
  readonly decidedBy: string;
  readonly decidedAt: string;
}

interface Report {
  readonly schema: string;
  readonly workItemId: string;
  readonly path: string;
  readonly decision: string;
  readonly changed: boolean;
  readonly commit: string | null;
  readonly message: string | null;
  readonly acceptance: Acceptance;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

type Verb = 'accept' | 'reject';
const VERBS: readonly Verb[] = ['accept', 'reject'];
const DECISION_OF: Readonly<Record<Verb, string>> = { accept: 'accepted', reject: 'rejected' };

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

async function decide(root: string, verb: Verb, options: readonly string[]): Promise<RunResult> {
  return run(['work-item', verb, ...options], root);
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

interface FixtureOptions {
  /** The guidelines committed on master; none when undefined. */
  readonly guidelines?: string;
}

/**
 * FIX-DECISION-REPO: a main checkout on master without a remote and with a local identity. WI-0001 and WI-0002 are
 * front-matter requests with the origin keys and a dependsOn, WI-0003 and WI-0004 are legacy `# Title` requests,
 * WI-0005 is a planned work-item.json, WI-0006 a withdrawn request, WI-0007 a request with a planning branch,
 * WI-0008 to WI-0010 are plain front-matter requests, and WI-0011 holds a decision before a later key.
 */
async function createDecisionFixture(options: FixtureOptions = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-work-item-decision-')));
  temporaryDirectories.push(root);
  await Git.createRepository({ path: root, initialBranch: 'master' });
  await git(root, ['config', 'user.email', 'work-item-decision-tests@example.invalid']);
  await git(root, ['config', 'user.name', GIT_USER_NAME]);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await write(root, requestPath('WI-0001'), FIRST_REQUEST);
  await write(root, requestPath('WI-0002'), SECOND_REQUEST);
  await write(root, requestPath('WI-0003'), LEGACY_REQUEST);
  await write(root, requestPath('WI-0004'), LEGACY_QUOTED_REQUEST);
  await write(root, '.docs/work-items/WI-0005/work-item.json', `${JSON.stringify({ workItemId: 'WI-0005', status: 'planned', title: 'Planned fixture' }, null, 2)}\n`);
  await write(root, requestPath('WI-0005'), '---\ntitle: Planned fixture request\npriority: medium\n---\n\nBody\n');
  await write(root, requestPath('WI-0006'), '---\ntitle: Withdrawn request\npriority: medium\nstatus: withdrawn\n---\n\nBody\n');
  await write(root, requestPath('WI-0007'), '---\ntitle: Planned request\npriority: medium\n---\n\nBody\n');
  for (const workItemId of ['WI-0008', 'WI-0009', 'WI-0010']) await write(root, requestPath(workItemId), `---\ntitle: Request ${workItemId}\npriority: medium\n---\n\nBody of ${workItemId}\n`);
  await write(root, requestPath('WI-0011'), DECIDED_REQUEST);
  if (options.guidelines !== undefined) await write(root, GUIDELINES_PATH, options.guidelines);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  await git(root, ['branch', 'WI-0007-planning', 'master']);
  return root;
}

/** Leave master and check out a branch whose committed and working-tree guidelines differ from master's. */
async function checkOutBranchWithGuidelines(root: string): Promise<void> {
  await git(root, ['switch', '--quiet', '-c', 'work']);
  await write(root, GUIDELINES_PATH, BRANCH_GUIDELINES);
  await git(root, ['add', '--', GUIDELINES_PATH]);
  await git(root, ['commit', '--quiet', '-m', 'branch guidelines']);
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

async function listedItems(root: string): Promise<Array<{ workItemId: string; status: string; title: string }>> {
  const result = await run(['work-item', 'list', '--json'], root);
  expect(result.code, result.stderr.join('\n')).toBe(0);
  return (JSON.parse(result.stdout.join('\n')) as { items: Array<{ workItemId: string; status: string; title: string }> }).items;
}

async function committedRequest(root: string, workItemId: string): Promise<string> {
  return git(root, ['show', `master:${requestPath(workItemId)}`]);
}

/** The request document of master's request, parsed with the rule `work-item list` applies. */
async function committedDocument(root: string, workItemId: string): Promise<NonNullable<ReturnType<typeof parseRequestDocument>>> {
  const document = parseRequestDocument(await committedRequest(root, workItemId));
  expect(document, workItemId).toBeDefined();
  return document!;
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

/** The mapping the report states, with the time of the run in the window of the run. */
function expectDecidedWithin(acceptance: Acceptance, from: number, to: number): void {
  expect(acceptance.decidedAt).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/u);
  const decidedAt = Date.parse(acceptance.decidedAt);
  expect(decidedAt).toBeGreaterThanOrEqual(from);
  expect(decidedAt).toBeLessThanOrEqual(to);
}

describe('work-item accept and work-item reject', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0266-10000000_TC-RECORD-DECISION
  it('WI-0266-10000000_TC-RECORD-DECISION accept and reject record the decision in one master commit that changes only the request', async () => {
    const root = await createDecisionFixture();
    const cases = [
      { verb: 'accept' as const, workItemId: 'WI-0001', title: 'Quoted: first request', before: FIRST_REQUEST, reason: 'Inside the scope.\nSecond line: with a colon.' },
      { verb: 'reject' as const, workItemId: 'WI-0002', title: 'Second request', before: SECOND_REQUEST, reason: 'Outside the scope.' },
    ];
    for (const entry of cases) {
      const parent = await masterSha(root);
      const started = Math.floor(Date.now() / 1000) * 1000;
      const result = await decide(root, entry.verb, ['--work-item', entry.workItemId, '--reason', entry.reason, '--json']);
      const finished = Date.now();
      const document = report(result);
      const commit = await masterSha(root);
      expect(commit).not.toBe(parent);

      const message = `${entry.workItemId}: request(${entry.verb}): ${entry.title}\n\n${entry.reason}`;
      expect(await validateAgainstSchema(REPORT_SCHEMA, document, packageRoot)).toEqual([]);
      expect(document).toEqual({
        schema: DECISION_SCHEMA_ID,
        workItemId: entry.workItemId,
        path: requestPath(entry.workItemId),
        decision: DECISION_OF[entry.verb],
        changed: true,
        commit,
        message,
        acceptance: { decision: DECISION_OF[entry.verb], reason: entry.reason, guidelinesVersion: null, decidedBy: GIT_USER_NAME, decidedAt: document.acceptance.decidedAt },
      });
      expectDecidedWithin(document.acceptance, started, finished);

      const facts = await commitFacts(root, commit);
      expect(facts.parent).toBe(parent);
      expect(facts.paths).toEqual([requestPath(entry.workItemId)]);
      expect(facts.message).toBe(`${message}\n`);

      // The request gains exactly the acceptance block, as its last key before the closing `---` line.
      const committed = await committedRequest(root, entry.workItemId);
      const lines = entry.before.split('\n');
      const closing = lines.indexOf('---', 1);
      expect(committed.split('\n').slice(0, closing)).toEqual(lines.slice(0, closing));
      expect(withoutAcceptanceBlock(committed)).toEqual(lines);
      expect(committed.indexOf('acceptance:')).toBeGreaterThan(committed.indexOf('dependsOn:'));
      const parsed = await committedDocument(root, entry.workItemId);
      expect(parsed.acceptance).toEqual(document.acceptance);
      expect(parsed.title).toBe(entry.title);
      expect(parsed.body).toBe(parseRequestDocument(entry.before)!.body);
    }

    const items = await listedItems(root);
    expect(items.find((item) => item.workItemId === 'WI-0001')).toEqual(expect.objectContaining({ status: 'accepted', title: 'Quoted: first request' }));
    expect(items.find((item) => item.workItemId === 'WI-0002')).toEqual(expect.objectContaining({ status: 'rejected', title: 'Second request' }));

    // The plain form names the decision, the work item, the path, and the commit, on one line.
    const plain = await decide(root, 'accept', ['--work-item', 'WI-0008', '--reason', 'Plain run.']);
    expect(plain.code, plain.stderr.join('\n')).toBe(0);
    expect(plain.stdout).toHaveLength(1);
    for (const fragment of ['Accepted', 'WI-0008', requestPath('WI-0008'), await masterSha(root)]) expect(plain.stdout[0]).toContain(fragment);
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-CLAUSES-VERSION-BY
  it('WI-0266-10000000_TC-CLAUSES-VERSION-BY records the clauses, the guidelines version of master and the --by name', async () => {
    const root = await createDecisionFixture({ guidelines: GUIDELINES });
    await checkOutBranchWithGuidelines(root);
    expect(await readFile(join(root, GUIDELINES_PATH), 'utf8')).toBe(BRANCH_GUIDELINES);

    const result = await decide(root, 'reject', ['--work-item', 'WI-0001', '--reason', 'Outside the scope.', '--clause', 'BOUND-1', '--clause', 'SCOPE-2', '--by', 'Test Owner', '--json']);
    const document = report(result);
    expect(document.acceptance).toEqual({
      decision: 'rejected',
      reason: 'Outside the scope.',
      clauses: ['BOUND-1', 'SCOPE-2'],
      guidelinesVersion: 3,
      decidedBy: 'Test Owner',
      decidedAt: document.acceptance.decidedAt,
    });
    expect(Object.keys(document.acceptance)).toEqual(['decision', 'reason', 'clauses', 'guidelinesVersion', 'decidedBy', 'decidedAt']);
    const committed = await committedRequest(root, 'WI-0001');
    expect(committed).toContain('  clauses:\n    - BOUND-1\n    - SCOPE-2\n  guidelinesVersion: 3\n  decidedBy: Test Owner\n');
    expect((await committedDocument(root, 'WI-0001')).acceptance).toEqual(document.acceptance);

    // Without --by, the Git user.name of the repository; without --clause, no clauses key.
    const defaulted = report(await decide(root, 'accept', ['--work-item', 'WI-0002', '--reason', 'Inside the scope.', '--json']));
    expect(defaulted.acceptance).toEqual({ decision: 'accepted', reason: 'Inside the scope.', guidelinesVersion: 3, decidedBy: GIT_USER_NAME, decidedAt: defaulted.acceptance.decidedAt });
    expect(await committedRequest(root, 'WI-0002')).not.toContain('clauses');
    // The checkout keeps its branch and its own guidelines file.
    expect((await git(root, ['branch', '--show-current'])).trim()).toBe('work');
    expect(await readFile(join(root, GUIDELINES_PATH), 'utf8')).toBe(BRANCH_GUIDELINES);
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-CLAUSE-REFUSED
  it('WI-0266-10000000_TC-CLAUSE-REFUSED refuses unknown clauses, clauses without guidelines, and invalid guidelines without changing anything', async () => {
    const withGuidelines = await createDecisionFixture({ guidelines: GUIDELINES });
    const refuse = async (root: string, verb: Verb, options: readonly string[], fragments: readonly string[]): Promise<void> => {
      for (const json of [false, true]) {
        const before = await snapshot(root);
        const line = expectOneLine(await decide(root, verb, ['--work-item', 'WI-0001', '--reason', 'A reason.', ...options, ...(json ? ['--json'] : [])]));
        for (const fragment of fragments) expect(line, `${verb} ${options.join(' ')}`).toContain(fragment);
        expect(await snapshot(root), `${verb} ${options.join(' ')}`).toEqual(before);
      }
    };
    await refuse(withGuidelines, 'accept', ['--clause', 'SCOPE-9'], ['SCOPE-9']);
    await refuse(withGuidelines, 'reject', ['--clause', 'SCOPE-1', '--clause', 'SCOPE-1'], ['SCOPE-1', 'twice']);
    // BOUND-7 exists only in the guidelines of the checked-out branch, not in master's.
    await checkOutBranchWithGuidelines(withGuidelines);
    await refuse(withGuidelines, 'reject', ['--clause', 'BOUND-7'], ['BOUND-7']);

    const withoutGuidelines = await createDecisionFixture();
    await refuse(withoutGuidelines, 'accept', ['--clause', 'SCOPE-1'], ['SCOPE-1', GUIDELINES_PATH]);
    await refuse(withoutGuidelines, 'reject', ['--clause', 'SCOPE-1'], ['SCOPE-1', GUIDELINES_PATH]);

    const invalid = await createDecisionFixture({ guidelines: GUIDELINES.replace('## Constraints\n\n- CONSTRAINT-1: Tests never use the network.\n\n', '') });
    await refuse(invalid, 'reject', [], [GUIDELINES_PATH, 'does not validate']);
    await refuse(invalid, 'accept', ['--clause', 'SCOPE-1'], [GUIDELINES_PATH, 'does not validate']);
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-REFUSALS
  it('WI-0266-10000000_TC-REFUSALS refuses a missing request, a qualified work item, a withdrawn request and a planning branch without changing anything', async () => {
    const root = await createDecisionFixture();
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['WI-0099', ['WI-0099', 'no request']],
      ['WI-0005', ['WI-0005', 'work-item.json']],
      ['WI-0006', ['WI-0006', 'withdrawn']],
      ['WI-0007', ['WI-0007', 'WI-0007-planning']],
    ];
    for (const verb of VERBS) {
      for (const [workItemId, fragments] of cases) {
        for (const json of [false, true]) {
          const before = await snapshot(root);
          const result = await decide(root, verb, ['--work-item', workItemId, '--reason', 'A reason.', ...(json ? ['--json'] : [])]);
          const line = expectOneLine(result);
          for (const fragment of fragments) expect(line, `${verb} ${workItemId} ${json}`).toContain(fragment);
          expect(await snapshot(root), `${verb} ${workItemId} ${json}`).toEqual(before);
        }
      }
    }
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-REPEAT-NO-CHANGE
  it('WI-0266-10000000_TC-REPEAT-NO-CHANGE commits nothing when the same decision is recorded again', async () => {
    const root = await createDecisionFixture({ guidelines: GUIDELINES });
    const cases = [
      { verb: 'accept' as const, workItemId: 'WI-0001', options: ['--clause', 'SCOPE-2'] },
      { verb: 'reject' as const, workItemId: 'WI-0002', options: [] },
    ];
    for (const entry of cases) {
      const args = ['--work-item', entry.workItemId, '--reason', 'The same reason.', ...entry.options, '--json'];
      const first = report(await decide(root, entry.verb, args));
      expect(first.changed).toBe(true);
      const before = await snapshot(root);

      const second = report(await decide(root, entry.verb, args));
      expect(second).toEqual({
        schema: DECISION_SCHEMA_ID,
        workItemId: entry.workItemId,
        path: requestPath(entry.workItemId),
        decision: DECISION_OF[entry.verb],
        changed: false,
        commit: null,
        message: null,
        acceptance: first.acceptance,
      });
      expect(await validateAgainstSchema(REPORT_SCHEMA, second, packageRoot)).toEqual([]);
      expect(await snapshot(root)).toEqual(before);
    }
    // The plain form says that nothing was committed.
    const plain = await decide(root, 'accept', ['--work-item', 'WI-0001', '--reason', 'The same reason.', '--clause', 'SCOPE-2']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toHaveLength(1);
    expect(plain.stdout[0]).toContain('already');
    expect(plain.stdout[0]).toContain('nothing was committed');
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-REPLACE-DECISION
  it('WI-0266-10000000_TC-REPLACE-DECISION replaces the recorded decision with a different one in one commit', async () => {
    const root = await createDecisionFixture({ guidelines: GUIDELINES });
    const steps = [
      { verb: 'accept' as const, workItemId: 'WI-0001', reason: 'First reason.', options: ['--clause', 'SCOPE-2'], status: 'accepted' },
      { verb: 'reject' as const, workItemId: 'WI-0001', reason: 'Second reason.', options: [], status: 'rejected' },
      { verb: 'reject' as const, workItemId: 'WI-0002', reason: 'Outside.', options: [], status: 'rejected' },
      { verb: 'accept' as const, workItemId: 'WI-0002', reason: 'Inside after all.', options: [], status: 'accepted' },
      // The decision of this request stands before a later key and a comment; both stay.
      { verb: 'accept' as const, workItemId: 'WI-0011', reason: 'Reconsidered.', options: ['--clause', 'ROADMAP-1'], status: 'accepted' },
    ];
    for (const step of steps) {
      const parent = await masterSha(root);
      const previous = await committedRequest(root, step.workItemId);
      const document = report(await decide(root, step.verb, ['--work-item', step.workItemId, '--reason', step.reason, ...step.options, '--json']));
      const commit = await masterSha(root);
      expect(document.changed).toBe(true);
      expect(document.commit).toBe(commit);
      const facts = await commitFacts(root, commit);
      expect(facts.parent).toBe(parent);
      expect(facts.paths).toEqual([requestPath(step.workItemId)]);

      const committed = await committedRequest(root, step.workItemId);
      expect(committed.match(/^acceptance:$/gmu)).toHaveLength(1);
      expect(withoutAcceptanceBlock(committed)).toEqual(withoutAcceptanceBlock(previous));
      const parsed = await committedDocument(root, step.workItemId);
      expect(parsed.acceptance).toEqual(document.acceptance);
      expect(parsed.acceptance?.reason).toBe(step.reason);
      expect(parsed.acceptance?.clauses).toEqual(step.options.length > 0 ? [step.options[1]] : undefined);
      expect(parsed.acceptance?.decision).toBe(step.status);
      const listed = (await listedItems(root)).find((item) => item.workItemId === step.workItemId);
      expect(listed?.status, `${step.workItemId} ${step.status}`).toBe(step.status);
    }
    const kept = await committedRequest(root, 'WI-0011');
    expect(kept).toContain('dependsOn:\n  - WI-0001\n# trailing comment\n---\n');
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-LEGACY-CONVERSION
  it('WI-0266-10000000_TC-LEGACY-CONVERSION converts a legacy # Title request to front matter as work-item withdraw does', async () => {
    const root = await createDecisionFixture();
    const cases = [
      { verb: 'accept' as const, workItemId: 'WI-0003', title: 'Request L1', quotedTitle: 'Request L1', before: LEGACY_REQUEST, reason: 'Legacy inside.' },
      { verb: 'reject' as const, workItemId: 'WI-0004', title: 'Legacy: quoted request', quotedTitle: '"Legacy: quoted request"', before: LEGACY_QUOTED_REQUEST, reason: 'Legacy outside.' },
    ];
    for (const entry of cases) {
      const document = report(await decide(root, entry.verb, ['--work-item', entry.workItemId, '--reason', entry.reason, '--by', 'legacy decider', '--json']));
      expect(document.message).toBe(`${entry.workItemId}: request(${entry.verb}): ${entry.title}\n\n${entry.reason}`);
      const committed = await committedRequest(root, entry.workItemId);
      const expected = `---\ntitle: ${entry.quotedTitle}\npriority: medium\nacceptance:\n  decision: ${DECISION_OF[entry.verb]}\n  reason: ${entry.reason}\n  guidelinesVersion: null\n  decidedBy: legacy decider\n  decidedAt: ${document.acceptance.decidedAt}\n---\n`;
      expect(committed.startsWith(expected), committed).toBe(true);
      // The bytes after the closing `---` line equal the bytes after the original heading line.
      expect(committed.slice(expected.length)).toBe(entry.before.slice(entry.before.indexOf('\n') + 1));
      expect(await commitFacts(root, await masterSha(root))).toEqual(expect.objectContaining({ paths: [requestPath(entry.workItemId)] }));
    }
    const items = await listedItems(root);
    expect(items.find((item) => item.workItemId === 'WI-0003')).toEqual(expect.objectContaining({ status: 'accepted', title: 'Request L1' }));
    expect(items.find((item) => item.workItemId === 'WI-0004')).toEqual(expect.objectContaining({ status: 'rejected', title: 'Legacy: quoted request' }));
  });

  // SDLC-TEST-CASE: WI-0266-10000000_TC-COMMIT-SAFETY
  it('WI-0266-10000000_TC-COMMIT-SAFETY fails without a decision commit when master moves, and rolls back when staging in a master checkout fails', async () => {
    for (const verb of VERBS) {
      const moved = await createDecisionFixture();
      const commitToBranch = Git.prototype.commitToBranch;
      let concurrent = '';
      const spy = vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
        const tip = await masterSha(moved);
        concurrent = (await git(moved, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'concurrent'])).trim();
        await git(moved, ['update-ref', 'refs/heads/master', concurrent, tip]);
        return commitToBranch.call(this, options);
      });
      const movedResult = await decide(moved, verb, ['--work-item', 'WI-0001', '--reason', 'A reason.']);
      spy.mockRestore();
      expect(concurrent).not.toBe('');
      expect(await masterSha(moved)).toBe(concurrent);
      expect(await git(moved, ['log', '--format=%s', 'master'])).not.toContain('request(');
      const movedLine = expectOneLine(movedResult);
      expect(movedLine).toMatch(new RegExp(`^Unable to commit the WI-0001 request ${verb} to master: Branch master moved`, 'u'));
      expect(movedLine).toContain(concurrent);

      const locked = await createDecisionFixture();
      const master = await masterSha(locked);
      const requestBefore = await readFile(join(locked, requestPath('WI-0002')), 'utf8');
      const indexBefore = await git(locked, ['ls-files', '-s']);
      const statusBefore = await git(locked, ['status', '--porcelain']);
      const lock = join(locked, '.git', 'index.lock');
      await writeFile(lock, '');
      let lockedResult: RunResult;
      try {
        lockedResult = await decide(locked, verb, ['--work-item', 'WI-0002', '--reason', 'A reason.']);
      } finally {
        await rm(lock, { force: true });
      }
      expect(await masterSha(locked)).toBe(master);
      expect(await readFile(join(locked, requestPath('WI-0002')), 'utf8')).toBe(requestBefore);
      expect(await git(locked, ['ls-files', '-s'])).toBe(indexBefore);
      expect(await git(locked, ['status', '--porcelain'])).toBe(statusBefore);
      const lockedLine = expectOneLine(lockedResult);
      expect(lockedLine).toMatch(new RegExp(`^Unable to commit the WI-0002 request ${verb} to master: `, 'u'));
      expect(lockedLine).toContain('index.lock');
      expect(lockedLine).toContain('nothing was committed');
    }
  });
});
