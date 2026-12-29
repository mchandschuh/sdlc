/**
 * Tests of WI-0216: `sdlc release check`. Each test builds a temporary Git repository on master with annotated,
 * lightweight and off-master SemVer tags and work-item records, runs the command through `main` and reads its text and
 * `--json` reports. Git ignores the user's configuration (tests/support/git-config-isolation.ts).
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { repositoryTemplate } from './support/repository-template.js';

const execFileAsync = promisify(execFile);
const SCHEMA_PATH = 'sdlc-cli-release-check/v1/sdlc-cli-release-check.schema.json';
const TEST_TIME_LIMIT_MS = 120_000;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=release-check tests', '-c', 'user.email=release-check-tests@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
  return (await execFileAsync('git', ['-C', root, ...identity, ...args], { encoding: 'utf8' })).stdout.trim();
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

type Impact = 'major' | 'minor' | 'revision';

interface ItemOptions {
  readonly status?: string;
  readonly impact?: Impact;
  /** A work-item/v2 record without versionSuggestion, instead of a work-item/v4 record. */
  readonly v2?: boolean;
  readonly title?: string;
  /** A record that `sdlc work-item validate` rejects: it has no `objective`. */
  readonly invalid?: boolean;
}

const recordPath = (id: string): string => `.docs/work-items/${id}/work-item.json`;

/** A work-item record that `sdlc work-item validate` accepts (unless `invalid`). */
function record(id: string, options: ItemOptions): string {
  const text = `Fixture request of ${id}.`;
  const value: Record<string, unknown> = {
    schema: `https://schemas.handschuh.dev/sdlc/work-item/v${options.v2 ? 2 : 4}`,
    workItemId: id,
    status: options.status ?? 'complete',
    title: options.title ?? `Fixture ${id}`,
    objective: `Fixture objective of ${id}.`,
    repository: { root: '/sdlc-fixture/repo', authority: 'local' },
    context: { mergeTarget: { branch: 'master' }, branch: { name: `${id}-fixture`, created: true, rationale: 'Fixture context branch.' } },
    request: { source: 'conversation', text, sha256: createHash('sha256').update(text).digest('hex') },
    scope: [{ name: 'fixture', description: 'Fixture scope.', reason: 'Fixture reason.' }],
    nonGoals: [{ name: 'fixture', description: 'Fixture non-goal.', reason: 'Fixture reason.', forbiddenFileWrites: [], forbiddenFileReads: [] }],
    requirements: {
      items: [{
        id: `${id}_REQ_001`, name: 'fixture', description: 'Fixture requirement.', reason: 'Fixture reason.',
        acceptanceCriteria: [{ id: `${id}_REQ_001_AC_001`, description: 'Fixture criterion.' }],
      }],
    },
    stepsPath: `.docs/work-items/${id}/steps/`,
    ...(options.v2 ? {} : { versionSuggestion: { impact: options.impact ?? 'revision', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' } }),
  };
  if (options.invalid) delete value.objective;
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Writes the records and commits everything on the checked-out branch. */
async function commitItems(root: string, items: Readonly<Record<string, ItemOptions>>, message = 'records'): Promise<void> {
  for (const [id, options] of Object.entries(items)) await write(root, recordPath(id), record(id, options));
  await git(root, ['add', '-A', '--', '.']);
  await git(root, ['commit', '--quiet', '--allow-empty', '-m', message]);
}

const annotatedTag = (root: string, name: string, ref = 'HEAD'): Promise<string> => git(root, ['tag', '-a', '-m', name, name, ref]);
const lightweightTag = (root: string, name: string, ref = 'HEAD'): Promise<string> => git(root, ['tag', name, ref]);

/** A commit on `branch` (cut from master when it does not exist) that is not on master; the checkout returns to master. */
async function offMaster(root: string, branch: string, tag: (name: string) => Promise<unknown>): Promise<void> {
  const exists = (await git(root, ['branch', '--list', branch])).length > 0;
  await git(root, ['switch', '--quiet', ...(exists ? [branch] : ['-c', branch])]);
  await git(root, ['commit', '--quiet', '--allow-empty', '-m', `off master on ${branch}`]);
  await tag(branch);
  await git(root, ['switch', '--quiet', 'master']);
}

async function emptyRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-release-check-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, 'README.md', 'fixture\n');
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'base']);
  return root;
}

/**
 * FIX-RELEASE-REPOSITORY of the methodology case: annotated `0.12.0` on master, annotated `0.13.0` and `0.14.0` on
 * commits of the branch `side` that are not on master, and on master since `0.12.0` two completed valid work items,
 * WI-0001 (major) and WI-0002 (minor).
 */
const methodologyRepository = repositoryTemplate(async () => {
  const root = await emptyRepository();
  await annotatedTag(root, '0.12.0');
  await offMaster(root, 'side', () => annotatedTag(root, '0.13.0'));
  await offMaster(root, 'side', () => annotatedTag(root, '0.14.0'));
  await commitItems(root, { 'WI-0001': { impact: 'major' }, 'WI-0002': { impact: 'minor' } });
  return root;
}, (directory) => temporaryDirectories.push(directory));

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    const lines = (entries: string[]): string[] => entries.length === 0 ? [] : entries.join('\n').split('\n');
    return { code, stdout: lines(stdout), stderr: lines(stderr) };
  } finally {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  }
}

interface Gate {
  id: string;
  outcome: string;
  detail: string | null;
}

interface Report {
  schema: string;
  baseline: string;
  version: string | null;
  workItems: Array<{ workItemId: string; impact: string | null }>;
  gates: Gate[];
  firstFailingGate: string | null;
}

/** Runs `release check --json` and checks that the report validates and that the exit status follows the gates. */
async function checkJson(root: string): Promise<{ report: Report; code: number }> {
  const result = await run(['release', 'check', '--json'], root);
  expect(result.stderr, 'stderr of --json').toEqual([]);
  const report = JSON.parse(result.stdout.join('\n')) as Report;
  expect(await validateAgainstSchema(SCHEMA_PATH, report), 'the report validates against its schema').toEqual([]);
  expect(report.gates.map((gate) => gate.id)).toEqual(['R1', 'R2', 'R3', 'R4']);
  const firstFailed = report.gates.find((gate) => gate.outcome === 'failed')?.id ?? null;
  expect(report.firstFailingGate).toBe(firstFailed);
  expect(result.code).toBe(report.gates.every((gate) => gate.outcome === 'passed') ? 0 : 1);
  return { report, code: result.code };
}

const outcomes = (report: Report): Record<string, string> => Object.fromEntries(report.gates.map((gate) => [gate.id, gate.outcome]));
const set = (report: Report): Array<[string, string | null]> => report.workItems.map((item) => [item.workItemId, item.impact]);
const ALL_PASSED = { R1: 'passed', R2: 'passed', R3: 'passed', R4: 'passed' };

/** The one line of a text report that begins with a gate's id. */
function gateLine(text: readonly string[], id: string): string {
  const lines = text.filter((line) => new RegExp(`^\\s*${id}\\b`, 'u').test(line));
  expect(lines, `one line for ${id}`).toHaveLength(1);
  return lines[0]!;
}

async function workingTree(root: string, directory = root): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, await workingTree(root, path));
    else files[relative(root, path)] = (await readFile(path)).toString('base64');
  }
  return files;
}

async function repositoryState(root: string): Promise<Record<string, unknown>> {
  return {
    refs: await git(root, ['for-each-ref', '--format=%(refname) %(objecttype) %(objectname)']),
    head: await git(root, ['symbolic-ref', 'HEAD']),
    commit: await git(root, ['rev-parse', 'HEAD']),
    index: await git(root, ['ls-files', '-s']),
    status: await git(root, ['--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=all']),
    files: await workingTree(root),
  };
}

/** The inputs of TC-GATE-R1 Input B: a `1.0.0` tag off master and a change to a tracked file that is not staged. */
async function failingRepository(): Promise<string> {
  const root = await methodologyRepository();
  await lightweightTag(root, '1.0.0', 'side');
  await write(root, 'README.md', 'changed\n');
  return root;
}

/** The repository of TC-NO-BASELINE: the only SemVer tags are lightweight or on a commit that is not on master. */
async function noBaselineRepository(): Promise<string> {
  const root = await emptyRepository();
  await lightweightTag(root, '0.3.0');
  await offMaster(root, 'side', () => annotatedTag(root, '0.4.0'));
  await commitItems(root, { 'WI-0001': { impact: 'minor' } });
  return root;
}

describe('sdlc release check (WI-0216)', { timeout: TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0216-10000000_TC-VERSION-RULE
  it('WI-0216-10000000_TC-VERSION-RULE ignores lightweight and off-master tags and takes only the work items completed since the baseline', async () => {
    const root = await emptyRepository();
    await commitItems(root, { 'WI-0002': { status: 'planned', impact: 'revision' }, 'WI-0003': { impact: 'major' }, 'WI-0004': { status: 'active', impact: 'major' } });
    await annotatedTag(root, '0.5.0');
    await commitItems(root, { 'WI-0001': { impact: 'minor' } });
    await lightweightTag(root, '0.7.0');
    await offMaster(root, 'side', () => annotatedTag(root, '0.8.0'));
    await commitItems(root, { 'WI-0002': { impact: 'revision' }, 'WI-0003': { impact: 'major', title: 'Changed after the baseline' } });

    const { report } = await checkJson(root);
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-release-check/v1');
    expect(report.baseline).toBe('0.5.0');
    expect(report.version).toBe('0.6.0');
    expect(set(report)).toEqual([['WI-0001', 'minor'], ['WI-0002', 'revision']]);
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-HIGHEST-BASELINE
  it('WI-0216-10000000_TC-HIGHEST-BASELINE takes the highest reachable annotated tag as the baseline, comparing versions as numbers', async () => {
    const root = await emptyRepository();
    await annotatedTag(root, '0.9.0');
    await commitItems(root, { 'WI-0001': { impact: 'major' } });
    await annotatedTag(root, '0.10.0');
    await commitItems(root, { 'WI-0002': { impact: 'minor' } });
    // The newest and nearest annotated tag, but not the highest.
    await annotatedTag(root, '0.9.1');

    const { report, code } = await checkJson(root);
    expect(report.baseline).toBe('0.10.0');
    expect(report.version).toBe('0.11.0');
    expect(set(report)).toEqual([['WI-0002', 'minor']]);
    expect(outcomes(report)).toEqual(ALL_PASSED);
    expect(code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-IMPACT-LEVELS
  it('WI-0216-10000000_TC-IMPACT-LEVELS raises the baseline by the highest impact, major also while the major version is 0', async () => {
    const root = await emptyRepository();
    await annotatedTag(root, '0.4.2');

    await commitItems(root, { 'WI-0001': { impact: 'revision' } });
    const revision = (await checkJson(root)).report;
    expect([revision.baseline, revision.version]).toEqual(['0.4.2', '0.4.3']);

    await commitItems(root, { 'WI-0002': { impact: 'minor' }, 'WI-0003': { v2: true } });
    const minor = (await checkJson(root)).report;
    expect([minor.baseline, minor.version]).toEqual(['0.4.2', '0.5.0']);
    expect(set(minor)).toEqual([['WI-0001', 'revision'], ['WI-0002', 'minor'], ['WI-0003', null]]);

    await commitItems(root, { 'WI-0004': { impact: 'major' } });
    const major = (await checkJson(root)).report;
    expect([major.baseline, major.version]).toEqual(['0.4.2', '1.0.0']);
    expect(set(major)).toEqual([['WI-0001', 'revision'], ['WI-0002', 'minor'], ['WI-0003', null], ['WI-0004', 'major']]);
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-NO-BASELINE
  it('WI-0216-10000000_TC-NO-BASELINE refuses with one line when no annotated SemVer tag is reachable from master', async () => {
    const root = await noBaselineRepository();
    for (const args of [['release', 'check'], ['release', 'check', '--json']]) {
      const result = await run(args, root);
      expect(result.code).toBe(1);
      expect(result.stdout).toEqual([]);
      expect(result.stderr).toHaveLength(1);
      expect(result.stderr[0]).toMatch(/no annotated SemVer tag is reachable from master/u);
    }
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-METHODOLOGY-CASE
  it('WI-0216-10000000_TC-METHODOLOGY-CASE passes every gate with off-master tags above the baseline and prints every value', async () => {
    const root = await methodologyRepository();
    const { report, code } = await checkJson(root);
    expect(code).toBe(0);
    expect(report.baseline).toBe('0.12.0');
    expect(report.version).toBe('1.0.0');
    expect(set(report)).toEqual([['WI-0001', 'major'], ['WI-0002', 'minor']]);
    expect(outcomes(report)).toEqual(ALL_PASSED);
    expect(report.firstFailingGate).toBeNull();

    const text = await run(['release', 'check'], root);
    expect(text.code).toBe(0);
    expect(text.stderr).toEqual([]);
    const printed = text.stdout.join('\n');
    expect(printed).toMatch(/^Baseline: 0\.12\.0$/mu);
    expect(printed).toMatch(/^Version: 1\.0\.0$/mu);
    expect(printed).toMatch(/^\s*WI-0001\s+major$/mu);
    expect(printed).toMatch(/^\s*WI-0002\s+minor$/mu);
    for (const id of ['R1', 'R2', 'R3', 'R4']) expect(gateLine(text.stdout, id)).toMatch(/: passed$/u);
    expect(printed).not.toContain('First failing gate');
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-GATE-R1
  it('WI-0216-10000000_TC-GATE-R1 fails R1 on another branch and with an uncommitted change and names it first', async () => {
    const otherBranch = await methodologyRepository();
    await git(otherBranch, ['switch', '--quiet', '-c', 'other']);
    const a = await checkJson(otherBranch);
    expect(a.code).toBe(1);
    expect(outcomes(a.report)).toMatchObject({ R1: 'failed', R2: 'passed', R4: 'passed' });
    expect(a.report.firstFailingGate).toBe('R1');

    const root = await failingRepository();
    const text = await run(['release', 'check'], root);
    expect(text.code).toBe(1);
    expect(gateLine(text.stdout, 'R1')).toMatch(/: failed\b/u);
    expect(gateLine(text.stdout, 'R2')).toMatch(/: passed$/u);
    expect(gateLine(text.stdout, 'R3')).toMatch(/: passed$/u);
    expect(gateLine(text.stdout, 'R4')).toMatch(/: failed\b/u);
    expect(text.stdout.at(-1)).toMatch(/^First failing gate: R1\b/u);

    await git(root, ['add', '--', 'README.md']);
    const b = await checkJson(root);
    expect(b.code).toBe(1);
    expect(outcomes(b.report)).toEqual({ R1: 'failed', R2: 'passed', R3: 'passed', R4: 'failed' });
    expect(b.report.firstFailingGate).toBe('R1');
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-GATE-R2
  it('WI-0216-10000000_TC-GATE-R2 fails R2 for an empty completed set and for a set without an impact', async () => {
    const empty = await emptyRepository();
    await commitItems(empty, { 'WI-0001': { status: 'planned', impact: 'minor' } });
    await annotatedTag(empty, '0.1.0');
    const withoutImpact = await emptyRepository();
    await annotatedTag(withoutImpact, '0.1.0');
    await commitItems(withoutImpact, { 'WI-0001': { v2: true } });

    for (const [root, expected] of [[empty, []], [withoutImpact, [['WI-0001', null]]]] as const) {
      const { report, code } = await checkJson(root);
      expect(code).toBe(1);
      expect(report.version).toBeNull();
      expect(set(report)).toEqual(expected);
      expect(outcomes(report)).toMatchObject({ R1: 'passed', R2: 'failed' });
      expect(outcomes(report).R4).not.toBe('passed');
      expect(report.firstFailingGate).toBe('R2');
    }
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-GATE-R3
  it('WI-0216-10000000_TC-GATE-R3 fails R3 for an invalid work item with an impact and ignores one without', async () => {
    const invalid = await emptyRepository();
    await annotatedTag(invalid, '0.1.0');
    await commitItems(invalid, { 'WI-0007': { impact: 'minor', invalid: true } });
    const a = await checkJson(invalid);
    expect(a.code).toBe(1);
    expect(outcomes(a.report)).toMatchObject({ R1: 'passed', R2: 'passed', R3: 'failed' });
    expect(a.report.gates[2]!.detail).toContain('WI-0007');
    expect(a.report.firstFailingGate).toBe('R3');

    const ignored = await emptyRepository();
    await annotatedTag(ignored, '0.1.0');
    await commitItems(ignored, { 'WI-0001': { impact: 'minor' }, 'WI-0002': { v2: true, invalid: true } });
    expect((await run(['work-item', 'validate', '--work-item', 'WI-0002'], ignored)).code).toBe(1);
    const b = await checkJson(ignored);
    expect(b.code).toBe(0);
    expect(outcomes(b.report)).toEqual(ALL_PASSED);
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-GATE-R4
  it('WI-0216-10000000_TC-GATE-R4 fails R4 for a tag of the version\'s name and for a SemVer tag above the version', async () => {
    const inputs: ReadonlyArray<(root: string) => Promise<unknown>> = [
      (root) => lightweightTag(root, '1.0.0', 'side'),
      (root) => lightweightTag(root, '1.2.0', 'master'),
      (root) => annotatedTag(root, '1.1.0', 'side'),
    ];
    for (const addTag of inputs) {
      const root = await methodologyRepository();
      await addTag(root);
      const { report, code } = await checkJson(root);
      expect(code).toBe(1);
      expect(report.baseline).toBe('0.12.0');
      expect(report.version).toBe('1.0.0');
      expect(outcomes(report)).toEqual({ R1: 'passed', R2: 'passed', R3: 'passed', R4: 'failed' });
      expect(report.firstFailingGate).toBe('R4');
    }
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-READ-ONLY
  it('WI-0216-10000000_TC-READ-ONLY changes no ref, index entry or file when it passes, fails or refuses', async () => {
    const passing = await methodologyRepository();
    await write(passing, '.git/info/exclude', 'ignored.txt\n');
    await write(passing, 'ignored.txt', 'ignored\n');
    await write(passing, 'untracked.txt', 'untracked\n');
    for (const [root, code] of [[passing, 0], [await failingRepository(), 1], [await noBaselineRepository(), 1]] as const) {
      for (const args of [['release', 'check'], ['release', 'check', '--json']]) {
        const before = await repositoryState(root);
        expect((await run(args, root)).code).toBe(code);
        expect(await repositoryState(root)).toEqual(before);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0216-10000000_TC-UNREADABLE-RECORD
  it('WI-0216-10000000_TC-UNREADABLE-RECORD refuses instead of dropping a work-item.json at the tip that is not JSON', async () => {
    const root = await emptyRepository();
    await annotatedTag(root, '0.1.0');
    await commitItems(root, { 'WI-0001': { impact: 'minor' } });
    await write(root, recordPath('WI-0002'), '{"status": "complete",\n');
    await commitItems(root, {});
    const result = await run(['release', 'check', '--json'], root);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toContain(recordPath('WI-0002'));
  });
});
