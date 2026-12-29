/**
 * Tests of WI-0349: the `progress` command of the orchestrator state script. Each test runs the script of this checkout
 * against a temporary Git repository with work items, branches, commits with chosen author dates, an event log and locks
 * of its own, with a temporary `HOME` and sdlc home. Event and commit times are set relative to the time of the run.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readlink, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  childEnvironment, cleanupTemporaryDirectories, git, ITEMS, listing, runStateScript, scripts, sdlcCheckoutRoot, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';
import type { ProcessRun } from '../support/claude-entry-dispatch.js';

afterEach(cleanupTemporaryDirectories);

const TEST_TIMEOUT_MS = 120_000;
const SCHEMA_FILE = 'sdlc-orchestrator-progress/v1/sdlc-orchestrator-progress.schema.json';
const SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/orchestrator-progress/v1';
const DEFAULTS = { repeat: 2, stageAgeMinutes: 1440, eventGapMinutes: 3 };
const DAY = 24 * 60;

type Finding = Record<string, unknown> & { readonly kind: string; readonly workItemId?: string };

interface Report {
  readonly schema: string;
  readonly thresholds: Record<string, number>;
  readonly workItemId: string | null;
  readonly findings: Finding[];
}

interface Repository {
  readonly root: string;
  readonly sdlcHome: string;
  readonly environment: NodeJS.ProcessEnv;
  /** The time `minutes` before the start of the test, at a whole second. */
  ago(minutes: number): string;
  /** Writes `files` and commits them (also without any) on the checked-out branch with that author date; the commit id. */
  commit(subject: string, minutesAgo: number, files?: Readonly<Record<string, string>>): Promise<string>;
  /** Appends the events to the event log, in the given order. */
  log(...events: ReadonlyArray<Record<string, unknown>>): Promise<void>;
  /** One run: a claim and the release `ended` types it, each the given minutes ago. */
  run(id: string, from: number, to: number, options?: { readonly stage?: string; readonly agent?: string; readonly ended?: boolean }): Promise<void>;
}

async function repository(): Promise<Repository> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0349-'))));
  const root = join(base, 'project');
  const home = join(base, 'home');
  const sdlcHome = join(base, 'sdlc-home');
  await mkdir(root);
  await mkdir(home);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const ago = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();
  const commit = async (subject: string, minutesAgo: number, files: Readonly<Record<string, string>> = {}): Promise<string> => {
    for (const [path, content] of Object.entries(files)) await write(root, path, content);
    await git(root, ['add', '-A']);
    await git(root, ['commit', '--quiet', '--no-verify', '--allow-empty', `--date=@${Date.parse(ago(minutesAgo)) / 1000} +0000`, '-m', subject]);
    return git(root, ['rev-parse', 'HEAD']);
  };
  const log = async (...events: ReadonlyArray<Record<string, unknown>>): Promise<void> => {
    await mkdir(join(root, '.git', 'sdlc-orchestrator'), { recursive: true });
    await appendFile(join(root, '.git', 'sdlc-orchestrator', 'events.jsonl'), events.map((event) => `${JSON.stringify(event)}\n`).join(''));
  };
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await commit('initial', 30 * DAY, { 'README.md': 'project\n' });
  return {
    root,
    sdlcHome,
    environment: childEnvironment(home, sdlcHome),
    ago,
    commit,
    log,
    async run(id, from, to, options = {}) {
      const stage = options.stage ?? 'implement';
      const agent = options.agent ?? 'sdlc-implementer';
      await log(
        { at: ago(from), type: 'claim', workItemId: id, stage, agent, entryPid: null },
        { at: ago(to), type: options.ended === true ? 'release-ended' : 'release', workItemId: id, stage, agent },
      );
    },
  };
}

/** Commits the work-item.json of a work item on the checked-out branch. */
function plan(repo: Repository, id: string, minutesAgo: number, status = 'planned'): Promise<string> {
  return repo.commit(`${id}: docs(planning): plan`, minutesAgo, { [`${ITEMS}/${id}/work-item.json`]: workItem(id, status) });
}

/** Creates `branch` from master, commits `subject` on it with that author date, and returns to master; the commit id. */
async function onBranch(repo: Repository, branch: string, subject: string, minutesAgo: number, files: Readonly<Record<string, string>> = {}): Promise<string> {
  const exists = (await git(repo.root, ['branch', '--list', branch])) !== '';
  await git(repo.root, ['switch', '--quiet', ...(exists ? [] : ['-c']), branch]);
  const commit = await repo.commit(subject, minutesAgo, files);
  await git(repo.root, ['switch', '--quiet', 'master']);
  return commit;
}

/** `git merge --no-ff <branch>` into master with that author date. */
async function land(repo: Repository, branch: string, minutesAgo: number): Promise<void> {
  await git(repo.root, ['merge', '--quiet', '--no-ff', '--no-commit', branch]);
  await repo.commit(`Merge branch '${branch}'`, minutesAgo);
}

function progress(repo: Repository, args: readonly string[] = [], from = repo.root): Promise<ProcessRun> {
  return runStateScript(scripts, from, ['progress', ...args], repo.environment);
}

/** Runs `progress --json` and checks its response against the schema and that its exit status follows its findings. */
async function report(repo: Repository, args: readonly string[] = [], from = repo.root): Promise<Report> {
  const result = await progress(repo, ['--json', ...args], from);
  expect(result.stderr).toBe('');
  const parsed = JSON.parse(result.stdout) as Report;
  expect(await validateAgainstSchema(SCHEMA_FILE, parsed, sdlcCheckoutRoot), 'the response validates against its schema').toEqual([]);
  expect(result.status, 'exit status 1 exactly with findings').toBe(parsed.findings.length === 0 ? 0 : 1);
  return parsed;
}

const ofKind = (parsed: Report, kind: string): Finding[] => parsed.findings.filter((finding) => finding.kind === kind);

/** The review task record of `id` with a result that holds the findings of `ids`; no result for null. */
function reviewRecord(id: string, ids: readonly string[] | null, summary = 'review'): string {
  const result = ids === null ? null : { summary, findings: ids.map((finding) => ({ id: finding, message: finding })) };
  return `taskType: review\ntask:\n  status: planned\n  result: ${JSON.stringify(result)}\n`;
}

const reviewPath = (id: string): string => `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`;

/** Commits a review result of `id` on its context branch. */
function review(repo: Repository, id: string, minutesAgo: number, ids: readonly string[], summary: string): Promise<string> {
  return onBranch(repo, `${id}-branch`, `${id}: review(x): ${summary}`, minutesAgo, { [reviewPath(id)]: reviewRecord(id, ids, summary) });
}

const rereview = (repo: Repository, id: string, minutesAgo: number): Promise<void> => repo.log({ at: repo.ago(minutesAgo), type: 'rereview', workItemId: id });

/** Writes the owner record of a lock directory. */
async function lock(directory: string, owner: Record<string, unknown>): Promise<void> {
  await write(directory, 'owner.json', `${JSON.stringify(owner, null, 2)}\n`);
}

/** The pid of a process that has ended. */
function endedPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  return child.pid as number;
}

/** A content hash of every file below `directory`, the Git directory included, without running Git. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of await listing(directory)) {
    const path = join(directory, name);
    if (name.endsWith('/')) found[name] = '';
    else found[name] = createHash('sha256').update(await readFile(path).catch(async () => Buffer.from(await readlink(path)))).digest('hex');
  }
  return found;
}

/** A repository with nothing to report: one open work item with a recent commit and a released run that committed. */
async function cleanRepository(): Promise<Repository> {
  const repo = await repository();
  await plan(repo, 'WI-0001', 10);
  await repo.run('WI-0001', 11, 9, { stage: 'plan', agent: 'sdlc-planner' });
  return repo;
}

/**
 * A repository with a finding of each of the five kinds: WI-0001 has two runs without a commit and a stage without one for
 * ten days, WI-0002 two re-review events after its review, the log a silent interval after a release, and the main
 * checkout a modified tracked file and a stale main-checkout lock.
 */
async function findingsRepository(): Promise<Repository> {
  const repo = await repository();
  await plan(repo, 'WI-0001', 10 * DAY);
  await plan(repo, 'WI-0002', 5);
  // A work item no event names.
  await plan(repo, 'WI-0003', 10 * DAY);
  await review(repo, 'WI-0002', 100, ['F-1'], 'round 1');
  await repo.run('WI-0001', 9 * DAY, 9 * DAY - 1);
  await repo.run('WI-0001', 9 * DAY - 2, 9 * DAY - 3);
  await rereview(repo, 'WI-0002', 60);
  await rereview(repo, 'WI-0002', 50);
  await write(repo.root, 'README.md', 'changed\n');
  await lock(join(repo.root, '.git', 'sdlc-main-checkout.lock'), { owner: 'sdlc-integrator', entryPid: null, repository: repo.root, at: repo.ago(120) });
  return repo;
}

const KINDS = ['runs-without-progress', 'repeated-rereviews', 'stage-age', 'event-gap', 'main-checkout'];

describe('progress (WI-0349)', { timeout: TEST_TIMEOUT_MS }, () => {
  // SDLC-TEST-CASE: WI-0349-10000000_TC-REPORT-CONTRACT
  it('WI-0349-10000000_TC-REPORT-CONTRACT states its thresholds, gives each finding the fields of its kind, exits by the findings and validates against its closed schema', async () => {
    const clean = await cleanRepository();
    const repo = await findingsRepository();
    const given = ['--repeat', '2', '--stage-age', '60', '--event-gap', '5'];
    const used = { repeat: 2, stageAgeMinutes: 60, eventGapMinutes: 5 };

    for (const [options, thresholds] of [[[], DEFAULTS], [given, used]] as const) {
      const none = await report(clean, options);
      expect(none).toEqual({ schema: SCHEMA_ID, thresholds, workItemId: null, findings: [] });
      const noneText = await progress(clean, options);
      expect(noneText.status).toBe(0);
      expect(noneText.stdout).toContain(`Thresholds: --repeat ${thresholds.repeat}, --stage-age ${thresholds.stageAgeMinutes} minutes, --event-gap ${thresholds.eventGapMinutes} minutes`);
      expect(noneText.stdout).toContain('No findings.');

      const all = await report(repo, options);
      expect(all.thresholds).toEqual(thresholds);
      expect([...new Set(all.findings.map((finding) => finding.kind))]).toEqual(KINDS);

      expect(ofKind(all, 'runs-without-progress')).toMatchObject([{ workItemId: 'WI-0001', threshold: thresholds.repeat, runs: [{}, {}] }]);
      expect(ofKind(all, 'repeated-rereviews')).toMatchObject([{ workItemId: 'WI-0002', threshold: thresholds.repeat, events: [repo.ago(60), repo.ago(50)] }]);
      for (const finding of ofKind(all, 'stage-age')) expect(finding).toMatchObject({ threshold: thresholds.stageAgeMinutes, commit: {} });
      expect(ofKind(all, 'stage-age')).toMatchObject([{ workItemId: 'WI-0001', event: {} }, { workItemId: 'WI-0003', event: null }]);
      for (const finding of ofKind(all, 'event-gap')) expect(finding).toMatchObject({ threshold: thresholds.eventGapMinutes, before: {}, after: {} });
      const checkout = ofKind(all, 'main-checkout');
      expect(checkout.map((finding) => finding.problem)).toEqual(['modified-files', 'stale-lock']);
      for (const finding of checkout) {
        expect(finding.threshold).toBeNull();
        for (const property of ['workItemId', 'event', 'before', 'after']) expect(finding).not.toHaveProperty(property);
      }

      const text = await progress(repo, options);
      expect(text.status).toBe(1);
      expect(text.stdout).toContain(`Thresholds: --repeat ${thresholds.repeat}, --stage-age ${thresholds.stageAgeMinutes} minutes, --event-gap ${thresholds.eventGapMinutes} minutes`);
      expect(text.stdout).toContain(`runs-without-progress WI-0001: 2 consecutive runs of sdlc-implementer (implement) without a commit; threshold ${thresholds.repeat} runs`);
      expect(text.stdout).toContain(`claimed ${repo.ago(9 * DAY)}, released ${repo.ago(9 * DAY - 1)}`);
      expect(text.stdout).toMatch(new RegExp(`repeated-rereviews WI-0002: 2 re-review events since review commit [0-9a-f]{12} .*; threshold ${thresholds.repeat} events`, 'u'));
      expect(text.stdout).toMatch(new RegExp(`stage-age WI-0001: in stage implement .* threshold of ${thresholds.stageAgeMinutes} minutes; stage entered at: unknown\\n  newest commit [0-9a-f]{12} .*\\n  newest event: release of WI-0001`, 'u'));
      expect(text.stdout).toMatch(new RegExp(`event-gap: [0-9]+ seconds without an event; threshold ${thresholds.eventGapMinutes} minutes\\n  from release of WI-0001 at`, 'u'));
      expect(text.stdout).toContain(`main-checkout: the main checkout ${repo.root} has modified tracked files\n   M README.md`);
      expect(text.stdout).toContain('main-checkout: the holder of the main-checkout lock is gone');
      expect(text.stdout).toContain(`${all.findings.length} findings.`);

      expect(await validateAgainstSchema(SCHEMA_FILE, { ...all, extra: true }, sdlcCheckoutRoot), 'an extra property').not.toEqual([]);
      for (const finding of all.findings) {
        expect(await validateAgainstSchema(SCHEMA_FILE, { ...all, findings: [{ ...finding, extra: true }] }, sdlcCheckoutRoot), `an extra property of ${finding.kind}`).not.toEqual([]);
        expect(await validateAgainstSchema(SCHEMA_FILE, { ...all, findings: [{ ...finding, kind: 'another-kind' }] }, sdlcCheckoutRoot), `an unknown kind in place of ${finding.kind}`).not.toEqual([]);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-CHANGES-NOTHING
  it('WI-0349-10000000_TC-CHANGES-NOTHING leaves the state directory, the refs, the index and the working tree as they were', async () => {
    const clean = await cleanRepository();
    const repo = await findingsRepository();
    for (const current of [clean, repo]) {
      // A recorded session whose layers resolve to another configuration than the stored one: recomputing it would store it.
      await write(current.root, '.git/sdlc-orchestrator/session.json', `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/orchestrator-session/v1', overrides: {} })}\n`);
      await write(current.root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ reviewRounds: 7 })}\n`);
      await write(current.root, '.git/sdlc-orchestrator/claims/WI-0001.json', `${JSON.stringify({ workItemId: 'WI-0001', stage: 'implement', agent: 'sdlc-implementer', entryPid: null, at: current.ago(5) })}\n`);
      await write(current.root, '.git/sdlc-orchestrator/items/WI-0001.json', `${JSON.stringify({ planning: { status: 'drafting' } })}\n`);
      await write(current.root, 'untracked.txt', 'untracked\n');
      // A tracked file whose time changed while its content did not: a status that takes the index lock rewrites the index.
      await utimes(join(current.root, ITEMS, 'WI-0001', 'work-item.json'), new Date(), new Date(Date.now() - 3 * DAY * 60_000));

      const before = await snapshot(current.root);
      for (const args of [[], ['--json'], ['--work-item', 'WI-0001']]) {
        expect((await progress(current, args)).stderr).toBe('');
      }
      expect(await snapshot(current.root)).toEqual(before);
      expect(await listing(current.sdlcHome), 'nothing is made in the sdlc home').toEqual([]);
    }
    expect((await progress(repo)).status, 'the second repository has findings').toBe(1);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-WORK-ITEM-FILTER
  it('WI-0349-10000000_TC-WORK-ITEM-FILTER keeps only the three work-item findings of the named work item', async () => {
    const repo = await repository();
    await plan(repo, 'WI-0001', 10 * DAY);
    await plan(repo, 'WI-0002', 10 * DAY);
    await plan(repo, 'WI-0003', 5);
    await review(repo, 'WI-0001', 10 * DAY - 1, ['F-1'], 'round 1');
    for (const id of ['WI-0001', 'WI-0002']) {
      await repo.run(id, 9 * DAY, 9 * DAY - 1);
      await repo.run(id, 9 * DAY - 2, 9 * DAY - 3);
    }
    await rereview(repo, 'WI-0001', 8 * DAY);
    await rereview(repo, 'WI-0001', 8 * DAY - 1);
    await write(repo.root, 'README.md', 'changed\n');
    const all = await report(repo);
    expect([...new Set(all.findings.map((finding) => finding.kind))]).toEqual(KINDS);

    const first = await report(repo, ['--work-item', 'WI-0001']);
    expect(first.workItemId).toBe('WI-0001');
    expect(first.findings.map((finding) => [finding.kind, finding.workItemId])).toEqual([
      ['runs-without-progress', 'WI-0001'], ['repeated-rereviews', 'WI-0001'], ['stage-age', 'WI-0001'],
    ]);
    const second = await report(repo, ['--work-item', 'WI-0002']);
    expect(second.findings.map((finding) => [finding.kind, finding.workItemId])).toEqual([['runs-without-progress', 'WI-0002'], ['stage-age', 'WI-0002']]);
    const third = await report(repo, ['--work-item', 'WI-0003']);
    expect(third.findings).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-REFUSALS
  it('WI-0349-10000000_TC-REFUSALS refuses an invalid threshold, an invalid or unknown work item and an unknown option with one line', async () => {
    const repo = await findingsRepository();
    const before = await snapshot(repo.root);
    for (const [args, named] of [
      [['--repeat', '0'], '--repeat'],
      [['--stage-age', 'x'], '--stage-age'],
      [['--event-gap', '-1'], '--event-gap'],
      [['--event-gap', '1.5'], '--event-gap'],
      [['--work-item', 'wi-1'], 'wi-1'],
      [['--work-item', 'WI-0999'], 'WI-0999'],
      [['--verbose', 'yes'], '--verbose'],
      [['--verbose'], '--verbose'],
      // Names that every object inherits are unknown options too.
      [['--constructor', 'x'], '--constructor'],
      [['--toString', 'x'], '--toString'],
      [['--hasOwnProperty', 'x'], '--hasOwnProperty'],
      [['--valueOf', 'x'], '--valueOf'],
      [['--__proto__', 'x'], '--__proto__'],
      [['--constructor'], '--constructor'],
    ] as const) {
      for (const form of [[], ['--json']]) {
        const result = await progress(repo, [...form, ...args]);
        expect(result.status, args.join(' ')).toBe(1);
        expect(result.stdout, args.join(' ')).toBe('');
        expect(result.stderr.trimEnd().split('\n'), args.join(' ')).toHaveLength(1);
        expect(result.stderr).toContain(named);
      }
    }
    expect(await snapshot(repo.root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-RUNS-STREAK
  it('WI-0349-10000000_TC-RUNS-STREAK reports consecutive runs without a commit at the threshold', async () => {
    const repo = await repository();
    await plan(repo, 'WI-0001', 200);
    await repo.commit('WI-0002: other work', 95);
    await repo.commit('WI-0002: more other work', 75);
    await repo.run('WI-0001', 100, 90);
    await repo.run('WI-0001', 80, 70, { ended: true });

    const found = ofKind(await report(repo), 'runs-without-progress');
    expect(found).toEqual([{
      kind: 'runs-without-progress', workItemId: 'WI-0001', agent: 'sdlc-implementer', stage: 'implement',
      runs: [{ claimedAt: repo.ago(100), releasedAt: repo.ago(90) }, { claimedAt: repo.ago(80), releasedAt: repo.ago(70) }],
      threshold: 2,
    }]);
    expect(ofKind(await report(repo, ['--repeat', '3']), 'runs-without-progress')).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-RUNS-BROKEN
  it('WI-0349-10000000_TC-RUNS-BROKEN makes no streak across progress, another stage or agent, an open claim or a pseudo work item', async () => {
    const repo = await repository();
    for (const id of ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004']) await plan(repo, id, 500);
    await onBranch(repo, 'WI-0001-branch', 'WI-0001: feat: progress', 85);
    await repo.run('WI-0001', 100, 90);
    await repo.run('WI-0001', 89, 80);
    await repo.run('WI-0001', 79, 70);
    await repo.run('WI-0002', 100, 90);
    await repo.run('WI-0002', 89, 80, { stage: 'rework' });
    await repo.run('WI-0002', 79, 70);
    await repo.run('WI-0003', 100, 90);
    await repo.run('WI-0003', 89, 80, { agent: 'sdlc-reviewer' });
    await repo.run('WI-0003', 79, 70);
    await repo.run('WI-0004', 100, 90);
    await repo.log({ at: repo.ago(80), type: 'claim', workItemId: 'WI-0004', stage: 'implement', agent: 'sdlc-implementer' });
    for (const id of ['steward', 'stability-improver']) {
      await repo.run(id, 60, 50, { stage: id, agent: `sdlc-${id}` });
      await repo.run(id, 40, 30, { stage: id, agent: `sdlc-${id}` });
    }
    expect(ofKind(await report(repo), 'runs-without-progress')).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-RUNS-COMMITS
  it('WI-0349-10000000_TC-RUNS-COMMITS counts a commit on the context or planning branch, rebased or landed since, and a landing merge as progress', async () => {
    const repo = await repository();
    const ids = ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004', 'WI-0005'];
    for (const id of ids) await plan(repo, id, 500);
    // The second run of each work item, 80 to 60 minutes ago, holds its only commit of the two runs, at 70 minutes.
    for (const id of ids) {
      await repo.run(id, 100, 90);
      await repo.run(id, 80, 60);
    }
    await onBranch(repo, 'WI-0001-branch', 'WI-0001: feat: on the context branch', 70);
    await onBranch(repo, 'WI-0002-planning', 'WI-0002: docs(planning): on the planning branch', 70);
    await onBranch(repo, 'WI-0003-branch', 'WI-0003: feat: rebased later', 70, { 'rebased.txt': 'rebased\n' });
    await repo.commit('unrelated', 20, { 'unrelated.txt': 'unrelated\n' });
    await git(repo.root, ['switch', '--quiet', 'WI-0003-branch']);
    await git(repo.root, ['rebase', '--quiet', 'master']);
    await git(repo.root, ['switch', '--quiet', 'master']);
    // WI-0004's branch commit is older than both runs; its landing merge lies in the second.
    await onBranch(repo, 'WI-0004-branch', 'WI-0004: feat: landed during the run', 300, { 'landed.txt': 'landed\n' });
    await land(repo, 'WI-0004-branch', 70);
    // WI-0005's commit lies in the second run; its branch landed after it and both branches are gone.
    await onBranch(repo, 'WI-0005-branch', 'WI-0005: feat: merged after the run', 70, { 'merged.txt': 'merged\n' });
    await land(repo, 'WI-0005-branch', 10);
    await git(repo.root, ['branch', '--quiet', '-d', 'WI-0005-branch']);

    expect(ofKind(await report(repo), 'runs-without-progress')).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-REREVIEWS-COUNTED
  it('WI-0349-10000000_TC-REREVIEWS-COUNTED counts the re-reviews since the last review and those that recorded a finding', async () => {
    const repo = await repository();
    await plan(repo, 'WI-0001', 500);
    await review(repo, 'WI-0001', 100, ['F-1'], 'round 1');
    await rereview(repo, 'WI-0001', 90);
    await review(repo, 'WI-0001', 80, ['F-1'], 're-review 1');
    await rereview(repo, 'WI-0001', 70);
    await review(repo, 'WI-0001', 60, ['F-1', 'F-2'], 're-review 2');
    // As after a rebase: the review commits get committer dates later than both events, and keep their author dates.
    await repo.commit('unrelated', 20, { 'unrelated.txt': 'unrelated\n' });
    await git(repo.root, ['switch', '--quiet', 'WI-0001-branch']);
    await git(repo.root, ['rebase', '--quiet', 'master']);
    const [second, first, original] = (await git(repo.root, ['log', '-3', '--format=%H'])).split('\n');
    await git(repo.root, ['switch', '--quiet', 'master']);

    expect(ofKind(await report(repo), 'repeated-rereviews')).toEqual([{
      kind: 'repeated-rereviews', workItemId: 'WI-0001', rereviews: 2, reviews: 2, reviewsWithFindings: 1,
      events: [repo.ago(90), repo.ago(70)],
      lastReview: { commit: original, authoredAt: repo.ago(100) },
      commits: [{ commit: first, authoredAt: repo.ago(80), addedFinding: false }, { commit: second, authoredAt: repo.ago(60), addedFinding: true }],
      threshold: 2,
    }]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-REREVIEWS-RESET
  it('WI-0349-10000000_TC-REREVIEWS-RESET reports neither one re-review nor re-reviews before a later review', async () => {
    const repo = await repository();
    await plan(repo, 'WI-0001', 500);
    await plan(repo, 'WI-0002', 500);
    await review(repo, 'WI-0001', 100, ['F-1'], 'round 1');
    await rereview(repo, 'WI-0001', 90);
    await review(repo, 'WI-0001', 80, ['F-1', 'F-2'], 're-review 1');
    await review(repo, 'WI-0002', 100, ['F-1'], 'round 1');
    await rereview(repo, 'WI-0002', 90);
    await review(repo, 'WI-0002', 80, ['F-1'], 're-review 1');
    await rereview(repo, 'WI-0002', 70);
    await review(repo, 'WI-0002', 60, ['F-1', 'F-2'], 're-review 2');
    await review(repo, 'WI-0002', 40, ['F-1', 'F-2'], 'round 2');
    expect(ofKind(await report(repo), 'repeated-rereviews')).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-STAGE-AGE
  it('WI-0349-10000000_TC-STAGE-AGE reports an open work item without a commit or an event for longer than the stage age, with its stage', async () => {
    const repo = await repository();
    const old = await plan(repo, 'WI-0001', 10 * DAY);
    await plan(repo, 'WI-0002', 10 * DAY);
    await plan(repo, 'WI-0003', 10 * DAY);
    await plan(repo, 'WI-0004', 10 * DAY, 'complete');
    await repo.commit('WI-0005: request: withdrawn', 10 * DAY, { [`${ITEMS}/WI-0005/work-item-request.md`]: '---\ntitle: "t"\npriority: medium\nstatus: withdrawn\n---\n\nText.\n' });
    await repo.commit('WI-0002: docs(planning): recent', 30);
    for (const id of ['WI-0001', 'WI-0002', 'WI-0004', 'WI-0005']) await repo.log({ at: repo.ago(9 * DAY), type: 'agent-finished', workItemId: id });
    await repo.log({ at: repo.ago(9 * DAY), type: 'agent-finished', workItemId: 'WI-0003' }, { at: repo.ago(30), type: 'guard-block', workItemId: 'WI-0003' });

    expect(ofKind(await report(repo), 'stage-age')).toEqual([{
      kind: 'stage-age', workItemId: 'WI-0001', stage: 'implement',
      commit: { commit: old, authoredAt: repo.ago(10 * DAY) },
      event: { type: 'agent-finished', at: repo.ago(9 * DAY), workItemId: 'WI-0001' },
      stageEnteredAt: 'unknown', threshold: 1440,
    }]);
    expect(ofKind(await report(repo, ['--stage-age', String(11 * DAY)]), 'stage-age')).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-EVENT-GAP
  it('WI-0349-10000000_TC-EVENT-GAP reports a silent interval that a run end opens or closes, with its two bounding events', async () => {
    const repo = await repository();
    const START = 1000;
    const at = (minute: number): string => repo.ago(START - minute);
    const event = (minute: number, type: string): Record<string, unknown> => ({ at: at(minute), type, workItemId: 'WI-0001' });
    await repo.log(
      event(0, 'release'), event(10, 'claim'),
      event(11, 'release-ended'), event(21, 'claim'),
      event(22, 'agent-finished'), event(32, 'lock'),
      { at: at(33), type: 'unlock' }, event(43, 'release'),
      { at: at(44), type: 'unlock' }, event(54, 'release-ended'),
      { at: at(55), type: 'unlock' }, event(65, 'agent-finished'),
      event(66, 'claim'), event(76, 'gate-start'),
      event(77, 'release'), event(79, 'claim'),
    );

    const open = (from: number, type: string, to: number, next: string): Record<string, unknown> => ({
      kind: 'event-gap', before: event(from, type), after: event(to, next), intervalSeconds: 600, agentEndedAt: at(from), startAvailable: 'unknown', threshold: 3,
    });
    const close = (from: number, to: number, type: string): Record<string, unknown> => ({
      kind: 'event-gap', before: { at: at(from), type: 'unlock' }, after: event(to, type), intervalSeconds: 600, agentEndedAt: 'unknown', startAvailable: 'unknown', threshold: 3,
    });
    expect(ofKind(await report(repo), 'event-gap')).toEqual([
      open(0, 'release', 10, 'claim'), open(11, 'release-ended', 21, 'claim'), open(22, 'agent-finished', 32, 'lock'),
      close(33, 43, 'release'), close(44, 54, 'release-ended'), close(55, 65, 'agent-finished'),
    ]);
    expect(ofKind(await report(repo, ['--event-gap', '11']), 'event-gap')).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-CHECKOUT-STATE
  it('WI-0349-10000000_TC-CHECKOUT-STATE reports the main checkout off the primary branch or with modified tracked files, from any worktree', async () => {
    const repo = await repository();
    const files = Object.fromEntries(Array.from({ length: 12 }, (_value, index) => [`file-${String(index).padStart(2, '0')}.txt`, 'as committed\n']));
    await repo.commit('files', 5, files);
    const worktree = join(repo.root, '..', 'linked');
    await git(repo.root, ['worktree', 'add', '--quiet', '-b', 'linked-work', worktree, 'master']);
    await write(repo.root, 'untracked.txt', 'untracked\n');
    // The linked worktree has another branch and a modified file of its own throughout.
    await write(worktree, 'README.md', 'changed in the worktree\n');
    const both = async (): Promise<Finding[]> => {
      const fromMain = ofKind(await report(repo), 'main-checkout');
      expect(ofKind(await report(repo, [], worktree), 'main-checkout'), 'from the linked worktree').toEqual(fromMain);
      return fromMain;
    };
    expect(await both()).toEqual([]);

    await git(repo.root, ['switch', '--quiet', '-c', 'topic']);
    await write(repo.root, 'README.md', 'changed\n');
    expect(await both()).toEqual([
      { kind: 'main-checkout', problem: 'branch', checkout: repo.root, primaryBranch: 'master', branch: 'topic', threshold: null },
      { kind: 'main-checkout', problem: 'modified-files', checkout: repo.root, status: [' M README.md'], threshold: null },
    ]);

    await git(repo.root, ['checkout', '--quiet', '--', 'README.md']);
    await git(repo.root, ['checkout', '--quiet', '--detach']);
    expect(await both()).toEqual([{ kind: 'main-checkout', problem: 'branch', checkout: repo.root, primaryBranch: 'master', branch: null, threshold: null }]);
    expect((await progress(repo)).stdout).toContain(`main-checkout: the main checkout ${repo.root} has a detached HEAD, not master`);

    for (const name of Object.keys(files)) await write(repo.root, name, 'changed\n');
    await git(repo.root, ['add', '--', 'file-00.txt']);
    const [, modified] = await both();
    expect(modified.status, 'staged and unstaged changes, the first 10 lines').toEqual(['M  file-00.txt', ...Object.keys(files).slice(1, 10).map((name) => ` M ${name}`)]);
  });

  // SDLC-TEST-CASE: WI-0349-10000000_TC-STALE-LOCKS
  it('WI-0349-10000000_TC-STALE-LOCKS reports each lock the classification judges stale, with its name and owner, and no other', async () => {
    const repo = await repository();
    await plan(repo, 'WI-0001', 5);
    const gitDirectory = join(repo.root, '.git');
    const directories = {
      branch: join(gitDirectory, 'sdlc-branch.lock.WI-0001'),
      integrator: join(gitDirectory, 'sdlc-integrator.lock'),
      'main-checkout': join(gitDirectory, 'sdlc-main-checkout.lock'),
      steward: join(repo.sdlcHome, 'steward', 'sdlc-steward.lock'),
    };
    const hold = async (holder: Record<string, unknown>): Promise<Record<string, Record<string, unknown>>> => {
      const owners = {
        branch: { owner: 'sdlc-branch-refresher', workItemId: 'WI-0001', repository: repo.root, ...holder },
        integrator: { owner: 'sdlc-integrator', workItemId: 'WI-0001', repository: repo.root, ...holder },
        'main-checkout': { owner: 'sdlc-integrator', repository: repo.root, ...holder },
        steward: { owner: 'sdlc-steward', repository: repo.root, ...holder },
      };
      for (const [name, directory] of Object.entries(directories)) await lock(directory, owners[name as keyof typeof owners]);
      return owners;
    };

    const gone = endedPid();
    const owners = await hold({ entryPid: gone, pid: gone, at: repo.ago(1) });
    const found = ofKind(await report(repo), 'main-checkout');
    const stale = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'main-checkout', problem: 'stale-lock', lock: name, owner: owners[name], ...extra, threshold: null });
    expect([...found].sort((left, right) => String(left.lock).localeCompare(String(right.lock)))).toEqual([
      stale('branch', { workItemId: 'WI-0001' }), stale('integrator', { target: 'master' }), stale('main-checkout'), stale('steward'),
    ]);
    const text = (await progress(repo)).stdout;
    expect(text).toContain('main-checkout: the holder of the branch lock of WI-0001 is gone');
    expect(text).toContain(`owner ${JSON.stringify(owners.steward)}`);

    await hold({ entryPid: null, pid: process.pid, at: repo.ago(1) });
    expect(ofKind(await report(repo), 'main-checkout')).toEqual([]);
  });
});
