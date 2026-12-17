/**
 * Tests of WI-0311: the dispatch classification routes the `answered` questions of the human-questions inbox by their
 * answer's action (the `Questions:` line, the holds and their reasons, the `carryOut` list), lists every needs-user
 * condition as an `ask` entry and the stale open questions as `withdraw` entries, and lists the inbox entries (`questions`)
 * that the dispatch watcher's signature includes. Every test builds temporary repositories (FIX-INBOX-DISPATCH-REPOSITORY,
 * FIX-NEEDS-USER-REPOSITORY, FIX-OTHER-NEEDS-USER-REPOSITORIES) with the shared helpers of
 * tests/support/claude-entry-dispatch.ts and tests/support/primary-gates.ts, and classifies them through the dispatch
 * preview adapter (`classifyRepository`), which delegates to `classifyRepositoryAgents`; no test reads this repository's own
 * `.docs` data or orchestrator state, the user's configuration, or the network. Every inbox entry a test commits is validated
 * against human-question/v1 first.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  cleanupTemporaryDirectories, fixture, git, ITEMS, pinRoundLimits, preview, ROUND_LIMITS, scripts, state, task, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';
import { gatesFixture, primaryGates, setGates } from '../support/primary-gates.js';

const TIMEOUT = 180_000;
const QUESTIONS = '.docs/human-questions';
const ORCHESTRATOR = '.git/sdlc-orchestrator';
const HUMAN_QUESTION_PATH = 'human-question/v1/human-question.schema.json';
const RESPONSE_SCHEMA_PATH = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';
const SCRIPTS_COMMAND = 'node SCRIPTS/sdlc-orchestrator-state.mjs';

afterEach(async () => {
  delete process.env.SDLC_CONFIG;
  await cleanupTemporaryDirectories();
});

// ---------------------------------------------------------------------------------------------------------------
// The report, and the helpers that classify a repository.

interface ReportItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason?: string;
  readonly round?: number;
  readonly claimedBy?: string;
  readonly dependsOn?: readonly string[];
  readonly priority?: string;
}

interface ReportStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly prompt: string;
}

interface AskOption {
  readonly id: string;
  readonly label: string;
  readonly action: { readonly kind: string; readonly lock?: string; readonly openFindings?: readonly string[]; readonly reason?: string };
}

interface AskEntry {
  readonly key: string;
  readonly origin: { readonly agent: string; readonly stage: string; readonly round: number | null; readonly workItemId: string | null; readonly priority: string };
  readonly blocks: readonly string[];
  readonly title: string;
  readonly text: string;
  readonly options: readonly AskOption[];
  readonly allowOther: boolean;
  readonly otherAction: { readonly kind: string };
}

interface Report {
  readonly items: readonly ReportItem[];
  readonly start: readonly ReportStart[];
  readonly attention: ReadonlyArray<{ readonly kind: string; readonly stage: string; readonly reason: string; readonly lock?: string; readonly target?: string; readonly workItemId?: string; readonly file?: string; readonly branch?: string; readonly commit?: string }>;
  readonly ask: readonly AskEntry[];
  readonly carryOut: ReadonlyArray<{ readonly questionId: string; readonly workItemId: string | null; readonly action: { readonly kind: string; readonly lock?: string }; readonly command: string }>;
  readonly withdraw: ReadonlyArray<{ readonly questionId: string; readonly key: string; readonly reason: string }>;
  readonly questions: ReadonlyArray<{ readonly questionId: string; readonly state: string }>;
}

/** The orchestrator configuration of a classification: the library defaults with room for every agent and the fixture's round limits. */
async function configuration(overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { DEFAULT_CONFIG } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: { caps: Record<string, number> } & Record<string, unknown> };
  return { ...DEFAULT_CONFIG, ...ROUND_LIMITS, caps: { ...DEFAULT_CONFIG.caps, planner: 10, implementer: 10, reviewer: 10, integratorPerTarget: 3 }, ...overrides };
}

/** The classification of `root` (`classifyRepository` of the dispatch preview) under `config`, or under the repository's own when none is given. */
async function classified(root: string, config?: Record<string, unknown>): Promise<Report> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options?: unknown): Report };
  return classifyRepository(root, { config: config ?? await configuration() });
}

function itemOf(report: Report, id: string): ReportItem {
  const item = report.items.find((entry) => entry.workItemId === id);
  if (item === undefined) throw new Error(`${id} is not classified`);
  return item;
}

function startOf(report: Report, id: string): ReportStart | undefined {
  return report.start.find((entry) => entry.workItemId === id);
}

/** Writes `files` and commits exactly those paths on the checked-out branch, so the base fixture's uncommitted WI-0001 draft stays out. */
async function commitFiles(root: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await git(root, ['add', '--', ...Object.keys(files)]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

// ---------------------------------------------------------------------------------------------------------------
// Inbox entries, each valid against human-question/v1.

type Action = { readonly kind: string; readonly [key: string]: unknown };
type QuestionState = 'open' | 'answered' | 'resolved' | 'withdrawn';

interface QuestionSpec {
  readonly id: string;
  readonly state: QuestionState;
  /** The work items the question blocks. */
  readonly blocks?: readonly string[];
  /** `origin.workItemId`: a work item, or null. */
  readonly origin?: string | null;
  /** The action of the first option, which an answer chooses. */
  readonly action?: Action;
  /** The answer's `text` (null: none); for a free-text answer the text of the answer. */
  readonly text?: string | null;
  readonly free?: boolean;
  readonly key?: string;
  readonly label?: string;
}

function questionEntry(spec: QuestionSpec): Record<string, unknown> {
  const action = spec.action ?? { kind: 'continue' };
  const answered = spec.state === 'answered' || spec.state === 'resolved';
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/human-question/v1',
    questionId: spec.id,
    state: spec.state,
    title: `${spec.origin ?? 'repository'}: question ${spec.id}`,
    text: 'What should happen next? The evidence is in the branch.',
    options: [{ id: 'A', label: spec.label ?? `Option with the action ${action.kind}`, action }, { id: 'B', label: 'Something else', action: { kind: 'user' } }],
    allowOther: true,
    otherAction: { kind: 'user' },
    origin: { agent: 'sdlc-implementer', stage: 'implement', round: null, workItemId: spec.origin ?? null, priority: 'medium', askedAt: '2026-11-30T00:00:00Z' },
    blocks: spec.blocks ?? [],
    ...(spec.key === undefined ? {} : { key: spec.key }),
    answer: answered
      ? (spec.free === true
        ? { optionId: null, text: spec.text ?? 'A free-text answer.', action: { kind: 'user' }, by: 'user', via: 'cli', answeredAt: '2026-11-30T01:00:00Z' }
        : { optionId: 'A', text: spec.text ?? null, action, by: 'user', via: 'cli', answeredAt: '2026-11-30T01:00:00Z' })
      : null,
    resolution: spec.state === 'resolved' ? { by: 'sdlc-claude-entry', at: '2026-11-30T02:00:00Z', outcome: 'Carried out.' } : null,
    withdrawal: spec.state === 'withdrawn' ? { by: 'sdlc-claude-entry', at: '2026-11-30T02:00:00Z', reason: 'The question no longer applies.' } : null,
  };
}

/** Commits the entries `specs` describe on the primary branch, after checking that each validates against human-question/v1. */
async function commitQuestions(root: string, specs: readonly QuestionSpec[], message: string): Promise<void> {
  const files: Record<string, string> = {};
  for (const spec of specs) {
    const entry = questionEntry(spec);
    expect(await validateAgainstSchema(HUMAN_QUESTION_PATH, entry), `${spec.id} validates against human-question/v1`).toEqual([]);
    files[`${QUESTIONS}/${spec.id}.json`] = `${JSON.stringify(entry, null, 2)}\n`;
  }
  await commitFiles(root, files, message);
}

/** The fixture with the planned work items `ids` committed: WI-0002 (`implement`), WI-0001 (request only, `plan`) and the new ones start without the inbox. */
async function repositoryWith(planned: readonly string[]): Promise<string> {
  const root = await fixture();
  await commitFiles(root, Object.fromEntries(planned.map((id) => [`${ITEMS}/${id}/work-item.json`, workItem(id, 'planned', { dependsOn: [] })])), `${planned.join(', ')} planned`);
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// FIX-INBOX-DISPATCH-REPOSITORY

describe('the dispatch classification routes the answered questions of the inbox (WI-0311)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0311-10000000_TC-CONTINUE-QUESTIONS-LINE
  it('WI-0311-10000000_TC-CONTINUE-QUESTIONS-LINE puts the answered continue questions of a work item into its start prompt and holds nothing', async () => {
    const A = 'WI-0002';
    const B = 'WI-0001';
    const C = 'WI-0011';
    const root = await repositoryWith([C]);
    const before = await classified(root);
    for (const id of [A, B, C]) expect(startOf(before, id), `${id} starts without the inbox`).toBeDefined();

    await commitQuestions(root, [
      { id: 'HQ-0001', state: 'answered', blocks: [A], origin: C, action: { kind: 'continue' } },
      { id: 'HQ-0002', state: 'answered', blocks: [], origin: C, action: { kind: 'continue' } },
      { id: 'HQ-0003', state: 'resolved', blocks: [A], origin: C, action: { kind: 'continue' } },
      { id: 'HQ-0004', state: 'open', blocks: [], origin: A },
      { id: 'HQ-0005', state: 'answered', blocks: [], origin: B, action: { kind: 'user' } },
    ], 'HQ-0001 to HQ-0005');
    const after = await classified(root);

    for (const id of [A, B, C]) expect(itemOf(after, id), `${id} keeps its stage and reason`).toEqual(itemOf(before, id));
    expect(startOf(after, A), 'A: the prompt of the entry without the inbox, then the line').toEqual({ ...startOf(before, A), prompt: `${startOf(before, A)?.prompt}\nQuestions: HQ-0001` });
    expect(startOf(after, C), 'C: the questions it blocks nothing of and the one it came from').toEqual({ ...startOf(before, C), prompt: `${startOf(before, C)?.prompt}\nQuestions: HQ-0001, HQ-0002` });
    expect(startOf(after, B), 'B: unchanged').toEqual(startOf(before, B));
    const lines = after.start.flatMap((entry) => entry.prompt.split('\n').filter((line) => line.startsWith('Questions:')));
    expect(lines.sort(), 'no other Questions line').toEqual(['Questions: HQ-0001', 'Questions: HQ-0001, HQ-0002']);
    for (const entry of after.start.filter((candidate) => candidate.prompt.includes('Questions:'))) expect(entry.prompt.split('\n').at(-1), `${entry.workItemId}: the line is the last`).toMatch(/^Questions: /u);
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-CARRIED-OUT-HOLD
  it('WI-0311-10000000_TC-CARRIED-OUT-HOLD holds the work items of an answered question the dispatcher carries out until the question is resolved or withdrawn', async () => {
    const [flagged, planning, claimed, dependent] = ['WI-0002', 'WI-0001', 'WI-0013', 'WI-0003'];
    const root = await fixture();
    await commitFiles(root, { [`${ITEMS}/${claimed}/work-item.json`]: workItem(claimed, 'active') }, `${claimed} active`);
    await git(root, ['branch', `${claimed}-branch`, 'master']);
    expect((await state(root, ['flag', '--work-item', flagged, '--by', 'sdlc-implementer', '--reason', 'needs a decision'])).status, 'flag').toBe(0);
    expect((await state(root, ['claim', '--work-item', claimed, '--stage', 'implement', '--agent', 'sdlc-implementer'])).status, 'claim').toBe(0);
    const unasked = await classified(root);
    expect([flagged, planning, claimed, dependent].map((id) => itemOf(unasked, id).stage), 'needs-user, plan, in-progress and blocked without the inbox').toEqual(['needs-user', 'plan', 'in-progress', 'blocked']);

    const specs: QuestionSpec[] = [
      { id: 'HQ-0001', state: 'answered', blocks: [flagged], origin: flagged, action: { kind: 'clear-flag' } },
      { id: 'HQ-0002', state: 'answered', blocks: [planning], origin: planning, action: { kind: 'restart-planning' } },
      { id: 'HQ-0003', state: 'answered', blocks: [claimed], origin: claimed, action: { kind: 'release-claim' } },
      { id: 'HQ-0004', state: 'answered', blocks: [dependent], origin: null, action: { kind: 'unlock', lock: 'main-checkout' } },
    ];
    await commitQuestions(root, specs, 'HQ-0001 to HQ-0004: answered');
    const held = await classified(root);
    [flagged, planning, claimed].forEach((id, index) => {
      expect(itemOf(held, id).stage, `${id} is held`).toBe('blocked');
      expect(itemOf(held, id).reason, `${id} says its answer is being carried out`).toBe(`answer to HQ-000${index + 1} is being carried out`);
    });
    expect(itemOf(held, claimed).claimedBy, 'the claimed work item keeps its claimant').toBe(itemOf(unasked, claimed).claimedBy);
    expect(itemOf(held, dependent).stage, 'the dependent work item stays blocked').toBe('blocked');
    expect(itemOf(held, dependent).dependsOn, 'and keeps its dependsOn').toEqual(itemOf(unasked, dependent).dependsOn);
    expect(itemOf(held, dependent).reason, 'its reason, then the answer being carried out').toBe(`${itemOf(unasked, dependent).reason}; answer to HQ-0004 is being carried out`);
    for (const id of [flagged, planning, claimed, dependent]) expect(startOf(held, id), `${id} is not started`).toBeUndefined();

    await commitQuestions(root, [{ ...specs[0], state: 'resolved' }, { ...specs[1], state: 'withdrawn' }], 'HQ-0001 resolved and HQ-0002 withdrawn');
    const released = await classified(root);
    for (const id of [flagged, planning]) {
      expect(itemOf(released, id), `${id} has the item it has without the inbox`).toEqual(itemOf(unasked, id));
      expect(startOf(released, id), `${id} has the start entry it has without the inbox`).toEqual(startOf(unasked, id));
    }
    expect(startOf(released, planning), 'the planning work item starts again').toBeDefined();
    expect([claimed, dependent].map((id) => [itemOf(released, id).stage, itemOf(released, id).reason]), 'the other two stay held').toEqual([
      ['blocked', 'answer to HQ-0003 is being carried out'], ['blocked', `${itemOf(unasked, dependent).reason}; answer to HQ-0004 is being carried out`],
    ]);
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-USER-STEP-HOLD
  it('WI-0311-10000000_TC-USER-STEP-HOLD holds the work items of an answered question whose step is the user\'s, with the answer in the reason, and not those of a steward answer', async () => {
    const [userStep, mergeAsIs, close, free, steward] = ['WI-0002', 'WI-0011', 'WI-0012', 'WI-0013', 'WI-0014'];
    const root = await repositoryWith([mergeAsIs, close, free, steward]);
    const before = await classified(root);
    for (const id of [userStep, mergeAsIs, close, free, steward]) expect(startOf(before, id), `${id} starts without the inbox`).toBeDefined();

    await commitQuestions(root, [
      { id: 'HQ-0001', state: 'answered', blocks: [userStep], origin: userStep, action: { kind: 'user' }, text: 'I will edit the file myself.', label: 'Handle it myself' },
      { id: 'HQ-0002', state: 'answered', blocks: [mergeAsIs], origin: mergeAsIs, action: { kind: 'merge-as-is', openFindings: ['FIND-001'] }, label: 'Merge it as it is' },
      { id: 'HQ-0003', state: 'answered', blocks: [close], origin: close, action: { kind: 'close', reason: 'user decision' }, label: 'Close the work item' },
      { id: 'HQ-0004', state: 'answered', blocks: [free], origin: free, free: true, text: 'Do it in two steps instead.' },
      { id: 'HQ-0005', state: 'answered', blocks: [steward], origin: steward, action: { kind: 'steward', proposal: 'File a request for it.' } },
    ], 'HQ-0001 to HQ-0005: answered');
    const after = await classified(root);

    const expected: Array<[string, string]> = [
      [userStep, 'answered HQ-0001; the step is yours: I will edit the file myself.'],
      [mergeAsIs, 'answered HQ-0002; the step is yours: Merge it as it is'],
      [close, 'answered HQ-0003; the step is yours: Close the work item'],
      [free, 'answered HQ-0004; the step is yours: Do it in two steps instead.'],
    ];
    for (const [id, reason] of expected) {
      expect([itemOf(after, id).stage, itemOf(after, id).reason], `${id} is held with the step named`).toEqual(['blocked', reason]);
      expect(startOf(after, id), `${id} is not started`).toBeUndefined();
    }
    expect(itemOf(after, steward), 'the steward answer holds nothing').toEqual(itemOf(before, steward));
    expect(startOf(after, steward), 'and its work item starts as before').toEqual(startOf(before, steward));
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-CARRY-OUT-LIST
  it('WI-0311-10000000_TC-CARRY-OUT-LIST lists one carryOut entry with the exact state-script command for each answered question the dispatcher carries out', async () => {
    const [a, b, c, d, e] = ['WI-0002', 'WI-0003', 'WI-0005', 'WI-0006', 'WI-0011'];
    const root = await repositoryWith([e]);
    const specs: QuestionSpec[] = [
      { id: 'HQ-0001', state: 'answered', blocks: [a], origin: a, action: { kind: 'clear-flag' } },
      { id: 'HQ-0002', state: 'answered', blocks: [b], origin: b, action: { kind: 'restart-planning' } },
      { id: 'HQ-0003', state: 'answered', blocks: [c], origin: c, action: { kind: 'release-claim' } },
      { id: 'HQ-0004', state: 'answered', origin: null, action: { kind: 'unlock', lock: 'main-checkout' } },
      { id: 'HQ-0005', state: 'answered', origin: d, action: { kind: 'unlock', lock: 'branch' } },
      { id: 'HQ-0006', state: 'answered', blocks: [e], origin: null, action: { kind: 'clear-flag' }, text: 'Clear it anyway.' },
      { id: 'HQ-0007', state: 'answered', origin: null, action: { kind: 'unlock', lock: 'other; rm -rf' } },
      { id: 'HQ-0008', state: 'answered', origin: a, action: { kind: 'continue' } },
      { id: 'HQ-0009', state: 'answered', origin: a, action: { kind: 'user' } },
      { id: 'HQ-0010', state: 'answered', origin: a, action: { kind: 'merge-as-is', openFindings: [] } },
      { id: 'HQ-0011', state: 'answered', origin: a, action: { kind: 'close', reason: 'user decision' } },
      { id: 'HQ-0012', state: 'answered', origin: a, action: { kind: 'steward', proposal: 'File a request.' } },
      { id: 'HQ-0013', state: 'open', origin: a, action: { kind: 'clear-flag' } },
      { id: 'HQ-0014', state: 'resolved', origin: a, action: { kind: 'clear-flag' } },
    ];
    await commitQuestions(root, specs, 'HQ-0001 to HQ-0014');
    const first = await classified(root);
    const expected = [
      { questionId: 'HQ-0001', workItemId: a, action: { kind: 'clear-flag' }, command: `${SCRIPTS_COMMAND} clear --work-item ${a} --key needs-user` },
      { questionId: 'HQ-0002', workItemId: b, action: { kind: 'restart-planning' }, command: `${SCRIPTS_COMMAND} clear --work-item ${b} --key planning` },
      { questionId: 'HQ-0003', workItemId: c, action: { kind: 'release-claim' }, command: `${SCRIPTS_COMMAND} release --work-item ${c}` },
      { questionId: 'HQ-0004', workItemId: null, action: { kind: 'unlock', lock: 'main-checkout' }, command: `${SCRIPTS_COMMAND} unlock --name main-checkout --owner sdlc-claude-entry --override 'answer to HQ-0004'` },
      { questionId: 'HQ-0005', workItemId: d, action: { kind: 'unlock', lock: 'branch' }, command: `${SCRIPTS_COMMAND} unlock --name branch --work-item ${d} --owner sdlc-claude-entry --override 'answer to HQ-0005'` },
    ];
    expect(first.carryOut, 'exactly the five entries, in id order').toEqual(expected);
    expect([itemOf(first, e).stage, itemOf(first, e).reason], 'a clear-flag without a work item is the user\'s step').toEqual(['blocked', 'answered HQ-0006; the step is yours: Clear it anyway.']);

    await commitQuestions(root, [{ ...specs[0], state: 'resolved' }], 'HQ-0001 resolved');
    expect((await classified(root)).carryOut, 'only the last four remain').toEqual(expected.slice(1));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-NEEDS-USER-REPOSITORY

const F = 'WI-0002';
const R = 'WI-0010';
const P = 'WI-0011';
const C = 'WI-0012';
const M = 'WI-0013';
const LOCK_KEY = 'needs-user:lock:main-checkout';

/** The pid of a process that has ended: a child of this test process that ran to completion. */
function endedPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  if (typeof child.pid !== 'number' || child.status !== 0) throw new Error('could not run a child process');
  return child.pid;
}

/** Records `pid` as the repository's entry session, as scripts/launch.mjs does. */
async function recordEntrySession(root: string, pid: number): Promise<void> {
  await write(root, `${ORCHESTRATOR}/entry.lock/owner.json`, `${JSON.stringify({ pid, name: 'wi-0311-test', repository: root, at: new Date().toISOString() }, null, 2)}\n`);
}

/** Runs `commands` of the state script under an entry session that then ends, after which this test process is the running entry session. */
async function underEndedSession(root: string, commands: ReadonlyArray<readonly string[]>): Promise<void> {
  await recordEntrySession(root, endedPid());
  for (const args of commands) expect((await state(root, args)).status, `${args.join(' ')} under the ended session`).toBe(0);
  await recordEntrySession(root, process.pid);
}

/**
 * The fixture with exactly six needs-user conditions and an empty inbox: F (WI-0002, priority high) flagged for the user, R
 * (WI-0010) at its last allowed review round with an open required finding, P (WI-0011) whose last allowed strategy round
 * still returns revise, C (WI-0012) whose claim's entry session is gone, M (WI-0013) active without its context branch, and
 * a stale main-checkout lock. The round limits are 2 and 1.
 */
async function needsUserRepository(): Promise<string> {
  const root = await fixture();
  await pinRoundLimits(root, { reviewRounds: 2, strategyRounds: 1 });
  const steps = `${ITEMS}/${R}/steps`;
  await commitFiles(root, {
    [`${ITEMS}/${F}/work-item.json`]: workItem(F, 'planned', { dependsOn: [], priority: 'high' }),
    [`${ITEMS}/${R}/work-item.json`]: workItem(R, 'active'),
    [`${steps}/${R}-20000000-implementation.yaml`]: task('implementation', 'planned'),
    [`${steps}/${R}-30000000-review.yaml`]: task('review', 'planned'),
    [`${ITEMS}/${P}/work-item-request.md`]: '---\ntitle: A request\npriority: medium\n---\n\nThe request.\n',
    [`${ITEMS}/${C}/work-item.json`]: workItem(C, 'planned', { dependsOn: [] }),
    [`${ITEMS}/${M}/work-item.json`]: workItem(M, 'active'),
  }, 'work items of the needs-user conditions');

  // R: two review rounds that request changes; the last record has an open required finding.
  const findings = [{ id: 'FIND-001', severity: 'required', status: 'open', message: 'an open required finding' }, { id: 'FIND-002', severity: 'advisory', status: 'open', message: 'an open advisory finding' }];
  await git(root, ['switch', '--quiet', '-c', `${R}-branch`, 'master']);
  for (const round of [1, 2]) {
    await commitFiles(root, { [`${steps}/${R}-20000000-implementation.yaml`]: task('implementation', 'implemented', null, `round ${round}`) }, `${R} implemented (round ${round})`);
    await commitFiles(root, { [`${steps}/${R}-30000000-review.yaml`]: task('review', 'reviewed', { decision: 'changes_requested', findings: round === 2 ? findings : [] }) }, `${R} review round ${round}`);
  }

  // P: a planning branch whose strategy round 1 returns revise.
  await git(root, ['switch', '--quiet', '-c', `${P}-planning`, 'master']);
  await commitFiles(root, { [`${ITEMS}/${P}/work-item.json`]: workItem(P, 'planned') }, `${P}: planning`);
  const commit = await git(root, ['rev-parse', 'HEAD']);
  await commitFiles(root, { [`${ITEMS}/${P}/strategy-review/round-1.json`]: `${JSON.stringify({ workItemId: P, round: 1, commit, verdict: 'revise', findings: [{ id: 'SR-1', severity: 'required' }] })}\n` }, `${P}: strategy review round 1 (revise)`);
  await git(root, ['switch', '--quiet', 'master']);

  expect((await state(root, ['flag', '--work-item', F, '--by', 'sdlc-implementer', '--reason', 'needs a decision of the user'])).status, 'flag').toBe(0);
  await underEndedSession(root, [['claim', '--work-item', C, '--stage', 'implement', '--agent', 'sdlc-implementer'], ['lock', '--name', 'main-checkout', '--owner', 'sdlc-implementer', '--work-item', C]]);
  return root;
}

/** `entry` completed to an open question, as `sdlc question ask` writes it, to check it against human-question/v1. */
function asQuestion(entry: AskEntry): Record<string, unknown> {
  return { schema: 'https://schemas.handschuh.dev/sdlc/human-question/v1', questionId: 'HQ-0001', state: 'open', ...entry, origin: { ...entry.origin, askedAt: '2026-11-30T00:00:00Z' }, answer: null, resolution: null, withdrawal: null };
}

function firstLine(text: string): string {
  return text.split('\n')[0].trim();
}

describe('the dispatch classification asks the needs-user conditions as questions (WI-0311)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0311-10000000_TC-ASK-ENTRIES
  it('WI-0311-10000000_TC-ASK-ENTRIES lists one ask entry per needs-user condition with its key, origin, blocks, title, text and option actions', async () => {
    const root = await needsUserRepository();
    const report = await classified(root, await configuration({ reviewRounds: 2, strategyRounds: 1 }));
    expect(report.items.filter((item) => item.stage === 'needs-user').map((item) => item.workItemId), 'the five work-item conditions, in the order of items').toEqual([F, R, P, C, M]);
    expect(report.attention.filter((entry) => entry.stage === 'needs-user').map((entry) => entry.lock), 'and the lock').toEqual(['main-checkout']);

    const round = (id: string): number | undefined => itemOf(report, id).round;
    expect(report.ask.map((entry) => entry.key)).toEqual([
      `needs-user:${F}:flag`, `needs-user:${R}:review-round-limit:${round(R)}`, `needs-user:${P}:strategy-round-limit:${round(P)}`, `needs-user:${C}:stale-claim`, `needs-user:${M}:missing-context-branch`, LOCK_KEY,
    ]);
    expect(round(R), 'R is at its last allowed review round').toBe(2);
    expect(round(P), 'P is at its last allowed strategy round').toBe(1);
    expect(report.ask.map((entry) => entry.options.map((option) => option.action.kind))).toEqual([
      ['clear-flag', 'user'], ['merge-as-is', 'close', 'user'], ['restart-planning', 'user'], ['release-claim', 'user'], ['user'], ['unlock', 'user'],
    ]);
    expect(report.ask[1].options[0].action, 'merge-as-is names the open required finding only').toEqual({ kind: 'merge-as-is', openFindings: ['FIND-001'] });
    expect(report.ask[1].options[1].action, 'close has a reason').toEqual({ kind: 'close', reason: 'user decision' });
    expect(report.ask[5].options[0].action, 'the lock is named').toEqual({ kind: 'unlock', lock: 'main-checkout' });
    expect(report.ask.map((entry) => entry.options.map((option) => option.id))[1], 'ids in order').toEqual(['A', 'B', 'C']);

    const subjects = [F, R, P, C, M];
    report.ask.slice(0, 5).forEach((entry, index) => {
      const id = subjects[index];
      expect(entry.origin, `${id}: origin`).toEqual({ agent: 'sdlc-claude-entry', stage: 'needs-user', round: [R, P].includes(id) ? round(id) : null, workItemId: id, priority: id === F ? 'high' : 'medium' });
      expect(entry.blocks, `${id}: blocks`).toEqual([id]);
      expect(entry.text, `${id}: text is the reason`).toBe(itemOf(report, id).reason);
      expect(entry.title, `${id}: title`).toBe(`${id}: ${firstLine(itemOf(report, id).reason as string)}`);
    });
    const lock = report.attention.find((entry) => entry.lock === 'main-checkout');
    expect(report.ask[5].origin, 'the lock: origin').toEqual({ agent: 'sdlc-claude-entry', stage: 'dispatch', round: null, workItemId: null, priority: 'medium' });
    expect(report.ask[5].blocks, 'the lock blocks nothing').toEqual([]);
    expect([report.ask[5].title, report.ask[5].text], 'the lock: title and text').toEqual([`main-checkout: ${firstLine(lock?.reason ?? '')}`, lock?.reason]);
    for (const entry of report.ask) {
      expect([entry.allowOther, entry.otherAction], `${entry.key}: free text is the user's`).toEqual([true, { kind: 'user' }]);
      expect(await validateAgainstSchema(HUMAN_QUESTION_PATH, asQuestion(entry)), `${entry.key} completes to a valid question`).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-ASK-OTHER-CONDITIONS
  it('WI-0311-10000000_TC-ASK-OTHER-CONDITIONS lists one ask entry with its key and options for each of the other needs-user conditions', async () => {
    const { root } = await gatesFixture();
    const [invalid, scope, amendment, escalated, branchLocked] = ['WI-0040', 'WI-0041', 'WI-0042', 'WI-0043', 'WI-0044'];
    await commitFiles(root, {
      [`${ITEMS}/${invalid}/work-item.json`]: '{ "workItemId": "WI-0040", \n',
      [`${ITEMS}/${scope}/work-item.json`]: workItem(scope, 'planned', { dependsOn: [] }),
      [`${ITEMS}/${amendment}/work-item.json`]: workItem(amendment, 'planned', { dependsOn: [] }),
      [`${ITEMS}/${escalated}/work-item.json`]: workItem(escalated, 'planned', { dependsOn: [] }),
    }, 'work items of the other needs-user conditions');
    await write(root, `${ORCHESTRATOR}/items/${scope}.json`, `${JSON.stringify({ scopeRequest: { status: 'requested', by: 'sdlc-implementer', task: `${scope}-20000000`, paths: ['a.ts'], reason: 'needs a file' } })}\n`);
    await write(root, `${ORCHESTRATOR}/items/${amendment}.json`, `${JSON.stringify({ amendment: { status: 'requested', by: 'sdlc-implementer', amendments: [{ target: `${amendment}_REQ_001`, text: 'new wording' }], reason: 'cannot be met' } })}\n`);
    expect((await state(root, ['escalate', '--work-item', escalated, '--point', 'planning', '--area', 'ESCALATION-1', '--by', 'sdlc-planner', '--reason', 'touches an area'])).status, 'escalate').toBe(0);
    await underEndedSession(root, [
      ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007'],
      ['lock', '--name', 'integrator', '--target', 'release', '--owner', 'sdlc-integrator', '--work-item', 'WI-0009'],
      ['lock', '--name', 'branch', '--work-item', branchLocked, '--owner', 'sdlc-branch-refresher', '--pid', String(endedPid())],
      ['claim', '--work-item', 'steward', '--stage', 'steward', '--agent', 'sdlc-steward'],
    ]);
    const config = await setGates(root, ['node gates/fail.mjs']);
    expect((await primaryGates(root)).result.passed, 'the primary-branch gates fail').toBe(false);
    const tip = await git(root, ['rev-parse', 'master']);

    const report = await classified(root, config);
    const entryOf = (key: string): AskEntry => {
      const entries = report.ask.filter((candidate) => candidate.key === key);
      expect(entries, `${key}: exactly one ask entry`).toHaveLength(1);
      return entries[0];
    };
    const kinds = (entry: AskEntry): string[] => entry.options.map((option) => option.action.kind);
    for (const key of [`needs-user:${invalid}:invalid-record`, `needs-user:${scope}:scope-request-without-branch`, `needs-user:${amendment}:amendment-request-without-branch`, `needs-user:${escalated}:escalation`, 'needs-user:lock:integrator:release', `needs-user:primary-gates-failed:master:${tip}`]) {
      expect(kinds(entryOf(key)), `${key}: the user only`).toEqual(['user']);
    }
    expect(report.ask, 'the other conditions of the repository are asked once each: nothing else is listed').toHaveLength(9);
    const primaryLock = entryOf('needs-user:lock:integrator:master');
    expect(primaryLock.options.map((option) => option.action), 'the integrator lock of the primary branch').toEqual([{ kind: 'unlock', lock: 'integrator' }, { kind: 'user' }]);
    const branchLock = entryOf(`needs-user:lock:branch:${branchLocked}`);
    expect(branchLock.options.map((option) => option.action), 'the branch lock').toEqual([{ kind: 'unlock', lock: 'branch' }, { kind: 'user' }]);
    expect([branchLock.origin.workItemId, branchLock.blocks], 'names its work item and blocks nothing').toEqual([branchLocked, []]);
    const steward = entryOf('needs-user:steward:stale-claim');
    expect([steward.origin.workItemId, steward.blocks, kinds(steward)], 'the steward claim has no work item and the user only').toEqual([null, [], ['user']]);
    expect(entryOf(`needs-user:${invalid}:invalid-record`).blocks, 'a work-item condition blocks its work item').toEqual([invalid]);
    for (const entry of report.ask) expect(await validateAgainstSchema(HUMAN_QUESTION_PATH, asQuestion(entry)), `${entry.key} completes to a valid question`).toEqual([]);

    // The invalid configuration file of a session: the classification without a configuration of its own reads the layers.
    const other = await fixture();
    const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0311-config-')));
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'config.json');
    await writeFile(file, `${JSON.stringify({ caps: { implementer: 3 } })}\n`);
    process.env.SDLC_CONFIG = directory;
    const { recordSession } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { recordSession(root: string, session: { overrides: Record<string, unknown> }): void };
    recordSession(other, { overrides: {} });
    await writeFile(file, '{ "caps": { "implementer": 3 }\n');
    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): Report };
    const invalidConfiguration = classifyRepository(other);
    const configEntries = invalidConfiguration.ask.filter((entry) => entry.key === `needs-user:config-invalid:${file}`);
    expect(configEntries, 'one ask entry for the invalid configuration file').toHaveLength(1);
    expect(kinds(configEntries[0]), 'the user only').toEqual(['user']);
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-ASK-LEFT-OUT
  it('WI-0311-10000000_TC-ASK-LEFT-OUT leaves out the ask entry of a condition whose question is open or answered, and keeps a held condition out of withdraw', async () => {
    const root = await needsUserRepository();
    const config = await configuration({ reviewRounds: 2, strategyRounds: 1 });
    const keys = (report: Report): string[] => report.ask.map((entry) => entry.key);
    const rKey = keys(await classified(root, config))[1];
    await commitQuestions(root, [
      { id: 'HQ-0001', state: 'open', blocks: [F], origin: F, key: `needs-user:${F}:flag` },
      { id: 'HQ-0002', state: 'answered', origin: null, key: LOCK_KEY, action: { kind: 'user' } },
      { id: 'HQ-0003', state: 'resolved', blocks: [R], origin: R, key: rKey },
      { id: 'HQ-0004', state: 'withdrawn', blocks: [R], origin: R, key: rKey },
    ], 'questions with the keys of conditions');
    const report = await classified(root, config);
    expect(keys(report), 'only the entries of R, P, C and M').toEqual([rKey, `needs-user:${P}:strategy-round-limit:1`, `needs-user:${C}:stale-claim`, `needs-user:${M}:missing-context-branch`]);
    expect(itemOf(report, F).stage, 'F is held by its question').toBe('blocked');
    expect(itemOf(report, F).reason, 'naming it').toContain('HQ-0001');
    expect(report.withdraw, 'neither the open question of F nor the answered one of the lock is withdrawn').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-WITHDRAW-LIST
  it('WI-0311-10000000_TC-WITHDRAW-LIST lists for withdrawal only the open needs-user questions whose condition is no longer reported', async () => {
    const W = 'WI-0002';
    const reported = 'WI-0003';
    const root = await fixture();
    expect((await state(root, ['flag', '--work-item', reported, '--by', 'sdlc-implementer', '--reason', 'needs a decision'])).status, 'flag').toBe(0);
    expect((await classified(root)).ask.map((entry) => entry.key), 'the flag of WI-0003 is the one condition').toEqual([`needs-user:${reported}:flag`]);
    await commitQuestions(root, [
      { id: 'HQ-0001', state: 'open', blocks: [], origin: W, key: `needs-user:${W}:flag` },
      { id: 'HQ-0002', state: 'open', blocks: [], origin: reported, key: `needs-user:${reported}:flag` },
      { id: 'HQ-0003', state: 'answered', blocks: [], origin: W, key: 'needs-user:WI-0004:flag' },
      { id: 'HQ-0004', state: 'open', blocks: [], origin: W },
      { id: 'HQ-0005', state: 'open', blocks: [], origin: W, key: `other:${W}:flag` },
    ], 'HQ-0001 to HQ-0005');
    const report = await classified(root);
    expect(report.withdraw).toHaveLength(1);
    expect(report.withdraw[0]).toMatchObject({ questionId: 'HQ-0001', key: `needs-user:${W}:flag` });
    expect(report.withdraw[0].reason.length, 'with a reason').toBeGreaterThan(0);
    expect(report.ask, 'the reported condition has its open question, so no ask entry').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-WATCH-SIGNATURE
  it('WI-0311-10000000_TC-WATCH-SIGNATURE lists every inbox entry\'s id and state and changes the watcher signature when an entry is added or answered', async () => {
    const { actionableSignature } = await import(join(scripts, 'sdlc-dispatch-watch.mjs')) as { actionableSignature(report: unknown): string };
    const root = await fixture();
    const first: QuestionSpec = { id: 'HQ-0001', state: 'open', origin: 'WI-0002' };
    const second: QuestionSpec = { id: 'HQ-0002', state: 'open', origin: 'WI-0002' };
    await commitQuestions(root, [first, second], 'HQ-0001 and HQ-0002');
    const opened = await classified(root);
    expect(opened.questions, 'both entries').toEqual([{ questionId: 'HQ-0001', state: 'open' }, { questionId: 'HQ-0002', state: 'open' }]);

    await commitQuestions(root, [{ ...first, state: 'answered', action: { kind: 'user' } }], 'HQ-0001 answered');
    const answered = await classified(root);
    expect(answered.questions, 'the state changed').toEqual([{ questionId: 'HQ-0001', state: 'answered' }, { questionId: 'HQ-0002', state: 'open' }]);
    expect(actionableSignature(answered), 'an answer changes the signature').not.toBe(actionableSignature(opened));
    for (const member of ['start', 'ask', 'carryOut', 'withdraw'] as const) expect(answered[member], `${member} is the same: the answer routes nothing`).toEqual(opened[member]);

    await commitQuestions(root, [{ id: 'HQ-0003', state: 'open', origin: 'WI-0002' }], 'HQ-0003');
    const added = await classified(root);
    expect(added.questions.map((entry) => entry.questionId), 'the new entry is listed').toEqual(['HQ-0001', 'HQ-0002', 'HQ-0003']);
    expect(actionableSignature(added), 'a new entry changes the signature').not.toBe(actionableSignature(answered));
    for (const member of ['start', 'ask', 'carryOut', 'withdraw'] as const) expect(added[member], `${member} is the same: the new entry routes nothing`).toEqual(answered[member]);

    await commitFiles(root, { 'README.md': '# An unrelated change\n' }, 'a file outside .docs');
    expect(actionableSignature(await classified(root)), 'a commit outside .docs leaves it').toBe(actionableSignature(added));
    expect(actionableSignature({ start: [], items: [], attention: [] }), 'a report without questions has none').toBe(JSON.stringify({ start: [], ask: [], attention: [], requests: [], questions: [] }));
  });

  // SDLC-TEST-CASE: WI-0311-10000000_TC-RESPONSE-SCHEMA
  it('WI-0311-10000000_TC-RESPONSE-SCHEMA validates a report with all four new lists and rejects one without a list or with an unknown entry member', async () => {
    const root = await needsUserRepository();
    await commitQuestions(root, [
      { id: 'HQ-0001', state: 'answered', origin: F, action: { kind: 'clear-flag' } },
      { id: 'HQ-0002', state: 'open', blocks: [], origin: C, key: 'needs-user:WI-0099:flag' },
    ], 'HQ-0001 and HQ-0002');
    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): Record<string, unknown> };
    const report = classifyRepository(root, { config: await configuration({ reviewRounds: 2, strategyRounds: 1 }) });
    const members = ['ask', 'carryOut', 'withdraw', 'questions'] as const;
    for (const member of members) expect((report[member] as unknown[]).length, `${member} is not empty`).toBeGreaterThan(0);
    expect(await validateAgainstSchema(RESPONSE_SCHEMA_PATH, report), 'the report validates').toEqual([]);
    for (const member of members) {
      const { [member]: _removed, ...without } = report;
      expect((await validateAgainstSchema(RESPONSE_SCHEMA_PATH, without)).length, `${member} removed`).toBeGreaterThan(0);
      const entries = report[member] as Array<Record<string, unknown>>;
      expect((await validateAgainstSchema(RESPONSE_SCHEMA_PATH, { ...report, [member]: [{ ...entries[0], unknown: true }, ...entries.slice(1)] })).length, `${member}: an extra entry property`).toBeGreaterThan(0);
    }
  });
});
