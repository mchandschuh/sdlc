/**
 * Tests of WI-0328: the `rebase-compare` command of the orchestrator state script, and the usage entry of `rereview`
 * that names it. Each test runs the script of this checkout against a temporary Git repository, with a temporary
 * `HOME` and no `SDLC_HOME` or `SDLC_CONFIG`. The shared helpers come from tests/support/claude-entry-dispatch.ts.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { childEnvironment, cleanupTemporaryDirectories, git, listing, repositorySnapshot, runStateScript, scripts, trackTemporaryDirectory, write } from '../support/claude-entry-dispatch.js';
import type { ProcessRun } from '../support/claude-entry-dispatch.js';

afterEach(cleanupTemporaryDirectories);

const TEST_TIMEOUT_MS = 60_000;
const NO_SUCH_COMMIT = '0123456789abcdef0123456789abcdef01234567';

const lines = (...text: readonly string[]): string => `${text.join('\n')}\n`;
const SHARED_BASE = ['one', 'two', 'three', 'four', 'five', 'six'];
const SHARED_MAIN = ['main-1', 'main-2'];
const SHARED_BRANCH = ['branch-1', 'branch-2', 'branch-3'];
const BRANCH_ONLY_BASE = ['line-1', 'line-2', 'line-3', 'line-4', 'line-5', 'line-6', 'line-7', 'line-8', 'line-9', 'line-10'];
const BRANCH_ONLY_TOP = ['top-1', 'top-2', 'top-3'];
const withEighthChanged = (text: readonly string[]): string[] => text.map((line) => (line === 'line-8' ? 'line-8 changed' : line));

interface Scenario {
  readonly root: string;
  readonly oldBase: string;
  readonly acceptedTip: string;
  /** The primary branch's tip after its change: the new base of every rebased tip made by `rebased`. */
  readonly newBase: string;
  /** A commit on the new base whose files are `files` (paths mapped to their full text): a rebased tip written as a resolution. */
  rebased(name: string, files: Readonly<Record<string, string>>): Promise<string>;
}

/**
 * A repository on master. The accepted branch, cut from `oldBase`, appends branch-1 to branch-3 to shared.txt (only when
 * `branchTouchesShared`) and changes line 8 of branch-only.txt. The primary branch then appends main-1 and main-2 to
 * shared.txt, at the place where the branch appends, and adds three lines at the top of branch-only.txt, which moves the branch's
 * hunk there to other line numbers. untouched.txt is changed by neither.
 */
async function scenario(branchTouchesShared = true): Promise<Scenario> {
  const root = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-rebase-compare-')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, 'shared.txt', lines(...SHARED_BASE));
  await write(root, 'branch-only.txt', lines(...BRANCH_ONLY_BASE));
  await write(root, 'untouched.txt', lines('untouched'));
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'base']);
  const oldBase = await git(root, ['rev-parse', 'HEAD']);

  await git(root, ['switch', '--quiet', '-c', 'accepted']);
  if (branchTouchesShared) await write(root, 'shared.txt', lines(...SHARED_BASE, ...SHARED_BRANCH));
  await write(root, 'branch-only.txt', lines(...withEighthChanged(BRANCH_ONLY_BASE)));
  await git(root, ['commit', '--quiet', '-am', 'the accepted change']);
  const acceptedTip = await git(root, ['rev-parse', 'HEAD']);

  await git(root, ['switch', '--quiet', 'master']);
  await write(root, 'shared.txt', lines(...SHARED_BASE, ...SHARED_MAIN));
  await write(root, 'branch-only.txt', lines(...BRANCH_ONLY_TOP, ...BRANCH_ONLY_BASE));
  await git(root, ['commit', '--quiet', '-am', 'the primary branch moves on']);
  const newBase = await git(root, ['rev-parse', 'HEAD']);

  return {
    root,
    oldBase,
    acceptedTip,
    newBase,
    async rebased(name, files) {
      await git(root, ['switch', '--quiet', '-c', name, newBase]);
      for (const [path, text] of Object.entries(files)) await write(root, path, text);
      await git(root, ['commit', '--quiet', '--allow-empty', '-am', `the rebased change ${name}`]);
      const tip = await git(root, ['rev-parse', 'HEAD']);
      await git(root, ['switch', '--quiet', 'master']);
      return tip;
    },
  };
}

/** The files of the rebased tips below, keeping both additions (the branch's after the primary branch's) and the branch's other change. */
const keptBoth = (): Record<string, string> => ({
  'shared.txt': lines(...SHARED_BASE, ...SHARED_MAIN, ...SHARED_BRANCH),
  'branch-only.txt': lines(...withEighthChanged([...BRANCH_ONLY_TOP, ...BRANCH_ONLY_BASE])),
});

function environment(): NodeJS.ProcessEnv {
  return childEnvironment(trackTemporaryDirectory(join(tmpdir(), `sdlc-rebase-compare-home-${process.pid}`)), undefined);
}

function compare(root: string, args: readonly string[]): Promise<ProcessRun> {
  return runStateScript(scripts, root, ['rebase-compare', ...args], environment());
}

function compareAll(s: Scenario, rebasedTip: string, extra: readonly string[] = []): Promise<ProcessRun> {
  return compare(s.root, ['--old-base', s.oldBase, '--accepted-tip', s.acceptedTip, '--rebased-tip', rebasedTip, ...extra]);
}

/** The content of every file of the orchestrator state directory of the repository's Git common directory. */
async function stateDirectory(root: string): Promise<Record<string, string>> {
  const directory = join(root, '.git', 'sdlc-orchestrator');
  const found: Record<string, string> = {};
  for (const name of await listing(directory)) found[name] = name.endsWith('/') ? '' : await readFile(join(directory, name), 'utf8');
  return found;
}

/** What a read-only command must leave as it was: refs, HEAD, index, status and the orchestrator state. */
async function observe(root: string): Promise<unknown> {
  return {
    refs: await git(root, ['for-each-ref']),
    head: await git(root, ['rev-parse', 'HEAD']),
    ...(await repositorySnapshot(root)),
    state: await stateDirectory(root),
  };
}

/** Gives the orchestrator state directory some content, so that a command that writes an event or an item state would change it. */
async function seedState(root: string): Promise<void> {
  const seeded = await runStateScript(scripts, root, ['flag', '--work-item', 'WI-0001', '--by', 'sdlc-tests', '--reason', 'seed the state'], environment());
  expect(seeded.status, seeded.stderr).toBe(0);
  expect(Object.keys(await stateDirectory(root)).length, 'the state directory has content').toBeGreaterThan(0);
}

function outcome(run: ProcessRun): { readonly outcome: string; readonly files: string[] } {
  return JSON.parse(run.stdout) as { outcome: string; files: string[] };
}

/** Runs the comparison and requires the outcome `different` naming exactly `files`, with nothing changed by the run. */
async function expectDifferent(s: Scenario, rebasedTip: string, files: readonly string[]): Promise<void> {
  const before = await observe(s.root);
  const run = await compareAll(s, rebasedTip);
  expect(run.status, run.stderr).toBe(1);
  expect(outcome(run).outcome).toBe('different');
  expect(outcome(run).files, 'exactly the file concerned').toEqual(files);
  expect(await observe(s.root), 'the run changed nothing').toEqual(before);
}

describe('the rebase-compare command of the orchestrator state script (WI-0328)', { timeout: TEST_TIMEOUT_MS }, () => {
  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-BOTH-KEPT
  it('WI-0328-10000000_TC-COMPARE-BOTH-KEPT two additions at the same place, resolved by keeping both, compare identical', async () => {
    const s = await scenario();
    const rebased = await s.rebased('resolved', keptBoth());
    await seedState(s.root);
    const before = await observe(s.root);
    const run = await compareAll(s, rebased);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ outcome: 'identical', files: [] });
    expect(await observe(s.root), 'the run changed nothing').toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-CLEAN-REBASE
  it('WI-0328-10000000_TC-COMPARE-CLEAN-REBASE a rebase without a conflict compares identical although the line numbers moved', async () => {
    const s = await scenario(false);
    await git(s.root, ['switch', '--quiet', 'accepted']);
    await git(s.root, ['rebase', '--quiet', 'master']);
    const rebased = await git(s.root, ['rev-parse', 'HEAD']);
    await git(s.root, ['switch', '--quiet', 'master']);
    // The primary branch moves on again: its tip is no longer the new base of the rebased tip.
    await write(s.root, 'untouched.txt', lines('untouched', 'and changed later on the primary branch'));
    await git(s.root, ['commit', '--quiet', '-am', 'a further commit on the primary branch']);
    const run = await compareAll(s, rebased);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ outcome: 'identical', files: [] });
    const named = await compareAll(s, rebased, ['--primary', 'master']);
    expect(named.status, named.stderr).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-DROPPED-PRIMARY-LINE
  it('WI-0328-10000000_TC-COMPARE-DROPPED-PRIMARY-LINE a resolution that drops a line of the primary branch differs', async () => {
    const s = await scenario();
    const rebased = await s.rebased('dropped', { ...keptBoth(), 'shared.txt': lines(...SHARED_BASE, 'main-1', ...SHARED_BRANCH) });
    await seedState(s.root);
    await expectDifferent(s, rebased, ['shared.txt']);
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-CHANGED-BRANCH-LINE
  it('WI-0328-10000000_TC-COMPARE-CHANGED-BRANCH-LINE a resolution that changes a line of the branch\'s addition differs', async () => {
    const s = await scenario();
    const rebased = await s.rebased('changed', { ...keptBoth(), 'shared.txt': lines(...SHARED_BASE, ...SHARED_MAIN, 'branch-1', 'branch-2 changed', 'branch-3') });
    await expectDifferent(s, rebased, ['shared.txt']);
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-SPLIT-ADDITION
  it('WI-0328-10000000_TC-COMPARE-SPLIT-ADDITION a resolution that splits the branch\'s addition around the primary branch\'s lines differs', async () => {
    const s = await scenario();
    // The branch's three lines, unchanged and in order, in two hunks: one before and two behind the primary branch's lines.
    const rebased = await s.rebased('split', { ...keptBoth(), 'shared.txt': lines(...SHARED_BASE, 'branch-1', ...SHARED_MAIN, 'branch-2', 'branch-3') });
    await expectDifferent(s, rebased, ['shared.txt']);
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-FILE-SET
  it('WI-0328-10000000_TC-COMPARE-FILE-SET a file added to or missing from the rebased change differs', async () => {
    const s = await scenario();
    const extra = await s.rebased('extra', { ...keptBoth(), 'untouched.txt': lines('untouched', 'a line the accepted change never adds') });
    await expectDifferent(s, extra, ['untouched.txt']);
    const { 'branch-only.txt': _left, ...withoutBranchOnly } = keptBoth();
    const missing = await s.rebased('missing', withoutBranchOnly);
    await expectDifferent(s, missing, ['branch-only.txt']);
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-COMPARE-CANNOT-RUN
  it('WI-0328-10000000_TC-COMPARE-CANNOT-RUN a comparison that cannot run exits 1 and never reports identical', async () => {
    const s = await scenario();
    const rebased = await s.rebased('resolved', keptBoth());
    await seedState(s.root);
    const options = { '--old-base': s.oldBase, '--accepted-tip': s.acceptedTip, '--rebased-tip': rebased };
    const requests: Array<readonly string[]> = Object.keys(options).map((missing) => Object.entries(options).filter(([name]) => name !== missing).flat());
    requests.push(['--old-base', s.oldBase, '--accepted-tip', NO_SUCH_COMMIT, '--rebased-tip', rebased]);
    requests.push(['--old-base', s.oldBase, '--accepted-tip', s.acceptedTip, '--rebased-tip', 'no-such-branch']);
    requests.push(['--old-base', s.oldBase, '--accepted-tip', s.acceptedTip, '--rebased-tip', rebased, '--primary', 'no-such-branch']);
    for (const request of requests) {
      const before = await observe(s.root);
      const run = await compare(s.root, request);
      expect(run.status, `exit status of ${request.join(' ')}`).toBe(1);
      expect(run.stderr.trim().split('\n'), `one line on standard error for ${request.join(' ')}`).toHaveLength(1);
      expect(run.stderr.trim(), 'a line, not an empty message').not.toBe('');
      expect(run.stderr, 'the command exists and refuses the request itself').not.toContain('unknown command');
      expect(run.stdout, 'no outcome on standard output').not.toContain('identical');
      expect(await observe(s.root), 'the run changed nothing').toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0328-10000000_TC-REREVIEW-USAGE
  it('WI-0328-10000000_TC-REREVIEW-USAGE the rereview usage text states the identical exception, and rereview still refuses a request without files', async () => {
    const script = await readFile(join(scripts, 'sdlc-orchestrator-state.mjs'), 'utf8');
    const entry = /^\/\/ {3}rereview [^\n]*\n((?:\/\/ {4,}[^\n]*\n)*)/mu.exec(script)?.[0] ?? '';
    expect(entry, 'rereview usage entry').not.toBe('');
    const usage = entry.replace(/\s*\/\/\s*/gu, ' ').replace(/\s+/gu, ' ');
    expect(usage, 'it records a rebase that stopped on a conflict, unless the comparison reports the change identical').toMatch(
      /rebase [^.]*stopped on a conflict, unless `rebase-compare` reports the (?:rebased )?change `?identical`?/u,
    );

    const s = await scenario();
    await seedState(s.root);
    const before = await observe(s.root);
    const refused = await runStateScript(scripts, s.root, ['rereview', '--work-item', 'WI-0001', '--tip', s.acceptedTip, '--by', 'sdlc-integrator'], environment());
    expect(refused.status, 'refused').toBe(1);
    expect(refused.stderr).toContain('every file both the primary branch and the work item changed');
    expect(await observe(s.root), 'nothing was recorded').toEqual(before);
  });
});
