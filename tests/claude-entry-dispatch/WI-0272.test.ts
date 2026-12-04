/**
 * Tests of WI-0272: the state script commands `escalate` and `escalation-decide`, and the hold of an escalated work item
 * as `needs-user` in the dispatch classification (src/core/work-item-dispatch-agents.ts, through the preview adapter and
 * `sdlc work-item dispatch agents`). Every test builds temporary Git repositories (FIX-TEMPORARY-REPOSITORY); none reads
 * this repository's own `.docs` data. The shared helpers come from tests/support/claude-entry-dispatch.ts.
 */
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/main.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  cleanupTemporaryDirectories, commitAll, git, ITEMS, preview, ROUND_LIMITS, state, task, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
const GUIDELINES = '.docs/repository-guidelines.md';
const AGENTS_SCHEMA_PATH = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';
const ORCHESTRATOR = '.git/sdlc-orchestrator';

const savedEnvironment: Record<string, string | undefined> = {};

// HOME points at an empty temporary directory and no configuration file is named, so no user configuration is read.
beforeAll(async () => {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0272-home-')));
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTemporaryDirectories();
});

/** A guidelines file `sdlc guidelines validate` accepts. */
const GUIDELINES_TEXT = [
  '---', 'version: 1', 'updated: 2026-12-01', 'owner: tests', '---', '# Guidelines', '',
  '## Vision', '', '### Now', '', '### Direction', '', '## Scope', '', '- SCOPE-1: Any work item of this repository.', '',
  '## Bounds', '', '## Constraints', '', '## Roadmap', '', '### Now', '', '### Next', '', '### Later', '', '### Not planned', '',
  '## Escalation areas', '', '- ESCALATION-1: Changes to authentication.', '  Paths: src/auth/**', '- ESCALATION-2: Changes to billing.', '', '## Change log', '',
].join('\n');

/** A request in the front-matter form; with `decision` it records an accepted request, which is planned. */
function request(title: string, decision?: 'accepted'): string {
  return [
    '---', `title: ${title}`, 'priority: medium',
    ...(decision === undefined ? [] : [
      'acceptance:', `  decision: ${decision}`, '  reason: "Decided by the test."', '  guidelinesVersion: 1', '  decidedBy: tests', '  decidedAt: 2026-12-01T18:00:00Z',
    ]),
    '---', '', `Request ${title}.`, '',
  ].join('\n');
}

// ACCEPT has no decision (stage accept with the acceptance setting on); PLAN is an accepted request (plan); IMPLEMENT is
// planned (implement); REVIEW is implemented on its branch (review); INTEGRATE is complete on its branch (integrate).
const ACCEPT = 'WI-0101';
const PLAN = 'WI-0102';
const IMPLEMENT = 'WI-0103';
const REVIEW = 'WI-0104';
const INTEGRATE = 'WI-0105';

/** Writes the orchestrator configuration of the fixture repository: the round limits, generous caps and the acceptance setting. */
async function recordConfig(root: string, acceptance: 'on' | 'off'): Promise<void> {
  const caps = { planner: 10, implementer: 10, reviewer: 10, requestAcceptor: 10 };
  await write(root, `${ORCHESTRATOR}/config.json`, `${JSON.stringify({ ...ROUND_LIMITS, caps, acceptance }, null, 2)}\n`);
}

/** The fixture repository: one work item for each stage the four escalation points stand in, and valid guidelines on master. */
async function repository(): Promise<string> {
  const root = await realpath(trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0272-state-'))));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, GUIDELINES, GUIDELINES_TEXT);
  await write(root, `${ITEMS}/${ACCEPT}/work-item-request.md`, request('Accept'));
  await write(root, `${ITEMS}/${PLAN}/work-item-request.md`, request('Plan', 'accepted'));
  await write(root, `${ITEMS}/${IMPLEMENT}/work-item.json`, workItem(IMPLEMENT, 'planned', { dependsOn: [] }));
  for (const id of [REVIEW, INTEGRATE]) {
    await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`, task('implementation', 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`, task('review', 'planned'));
  }
  await commitAll(root, 'fixture');
  await git(root, ['switch', '--quiet', '-c', `${REVIEW}-branch`]);
  await write(root, `${ITEMS}/${REVIEW}/steps/${REVIEW}-20000000-implementation.yaml`, task('implementation', 'implemented'));
  await commitAll(root, `${REVIEW} implemented`);
  await git(root, ['switch', '--quiet', '-c', `${INTEGRATE}-branch`, 'master']);
  await write(root, `${ITEMS}/${INTEGRATE}/work-item.json`, workItem(INTEGRATE, 'complete'));
  await commitAll(root, `${INTEGRATE} complete`);
  await git(root, ['switch', '--quiet', 'master']);
  await recordConfig(root, 'on');
  return root;
}

interface Item {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly escalation?: { readonly point: string; readonly areas: readonly string[]; readonly agent: string; readonly reason: string; readonly at: string };
}

interface Start {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
}

interface Report {
  readonly items: readonly Item[];
  readonly start: readonly Start[];
}

async function classification(root: string): Promise<Report> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): Report };
  return classifyRepository(root);
}

const item = (report: Report, id: string): Item => report.items.find((entry) => entry.workItemId === id)!;
const starts = (report: Report, id: string): Start[] => report.start.filter((entry) => entry.workItemId === id);

/** `sdlc work-item dispatch agents --json` in `root`, in process. */
async function agentsReport(root: string): Promise<unknown> {
  const stdout: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(root);
    expect(await main(['work-item', 'dispatch', 'agents', '--json'])).toBe(0);
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
  }
  return JSON.parse(stdout.join('\n'));
}

async function eventLog(root: string): Promise<string> {
  return readFile(join(root, ORCHESTRATOR, 'events.jsonl'), 'utf8').catch(() => '');
}

async function itemState(root: string, id: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(root, ORCHESTRATOR, 'items', `${id}.json`), 'utf8').catch(() => '{}')) as Record<string, any>;
}

const lines = (text: string): number => text.split('\n').filter((line) => line.length > 0).length;

/** The `escalate` arguments of one call. */
const escalateArguments = (id: string, point: string, areas: readonly string[], by: string, reason: string): string[] => [
  'escalate', '--work-item', id, '--point', point, ...areas.flatMap((area) => ['--area', area]), '--by', by, '--reason', reason,
];

describe('escalation in the state script and the dispatch classification (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-ESCALATE-HOLDS
  it('WI-0272-10000000_TC-ESCALATE-HOLDS holds an escalated work item as a needs-user question and still starts the other work items', async () => {
    const root = await repository();
    const before = await classification(root);
    expect(item(before, PLAN).stage, 'A is in stage plan').toBe('plan');
    expect(item(before, IMPLEMENT).stage, 'B is in stage implement').toBe('implement');
    expect(starts(before, PLAN).map((entry) => entry.agent), 'A has its planner').toEqual(['sdlc-planner']);
    const events = lines(await eventLog(root));

    const reason = 'The plan changes src/auth/login.ts, which ESCALATION-1 covers.';
    const run = await state(root, escalateArguments(PLAN, 'planning', ['ESCALATION-1'], 'sdlc-planner', reason));
    expect(run.status, 'escalate exits 0').toBe(0);
    const recorded = (await itemState(root, PLAN)).escalation;
    expect(recorded).toMatchObject({ point: 'planning', areas: ['ESCALATION-1'], by: 'sdlc-planner', reason });
    expect(typeof recorded.at, 'the time').toBe('string');
    expect(lines(await eventLog(root)), 'one more event').toBe(events + 1);

    const after = await classification(root);
    const held = item(after, PLAN);
    expect(held.stage, 'A is needs-user').toBe('needs-user');
    expect(held.escalation).toMatchObject({ point: 'planning', areas: ['ESCALATION-1'], agent: 'sdlc-planner', reason });
    for (const part of ['planning', 'ESCALATION-1', 'sdlc-planner', reason]) expect(held.reason, part).toContain(part);
    expect(starts(after, PLAN), 'no start entry names A').toEqual([]);
    expect(item(after, IMPLEMENT).stage, 'B is still implement').toBe('implement');
    expect(starts(after, IMPLEMENT).map((entry) => entry.agent), 'B keeps its implementer').toEqual(starts(before, IMPLEMENT).map((entry) => entry.agent));
    expect(starts(after, IMPLEMENT).length).toBeGreaterThan(0);
    expect(item(after, IMPLEMENT).escalation, 'no other item has the property').toBeUndefined();

    // The response schema's stage list has no `accept` (a gap of WI-0267 that this work item leaves), so the response is
    // validated with the acceptance setting off, where the undecided request is planned.
    await recordConfig(root, 'off');
    const report = await agentsReport(root);
    await expect(validateAgainstSchema(AGENTS_SCHEMA_PATH, report), 'the response validates against the closed schema').resolves.toEqual([]);
    expect((report as Report).items.find((entry) => entry.workItemId === PLAN)?.escalation?.point).toBe('planning');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0272-10000000_TC-APPROVE-RESUMES
  it('WI-0272-10000000_TC-APPROVE-RESUMES returns a work item escalated at each of the four points to its stage and start entry after an approval, and keeps the decision', async () => {
    const root = await repository();
    const before = await classification(root);
    const points = [[ACCEPT, 'accept', 'acceptance'], [PLAN, 'plan', 'planning'], [REVIEW, 'review', 'review'], [INTEGRATE, 'integrate', 'merge']] as const;
    for (const [id, stage] of points) {
      expect(item(before, id).stage, `${id} before the escalation`).toBe(stage);
      expect(starts(before, id).length, `${id} has a start entry`).toBeGreaterThan(0);
    }
    for (const [id, , point] of points) {
      expect((await state(root, escalateArguments(id, point, ['ESCALATION-1', 'ESCALATION-2'], `agent-of-${point}`, `reason at ${point}`))).status).toBe(0);
    }
    const held = await classification(root);
    for (const [id] of points) {
      expect(item(held, id).stage, `${id} is held`).toBe('needs-user');
      expect(starts(held, id), `${id} gets no start entry`).toEqual([]);
    }
    const events = lines(await eventLog(root));

    for (const [id, , point] of points) {
      const run = await state(root, ['escalation-decide', '--work-item', id, '--decision', 'approved', '--by', 'Jane User', '--reason', `fine at ${point}`]);
      expect(run.status, `${id} escalation-decide exits 0`).toBe(0);
      const kept = await itemState(root, id);
      expect(kept.escalation, `${id} has no open escalation`).toBeUndefined();
      expect(kept.needsUser, `${id} is not flagged`).toBeUndefined();
      expect(kept.escalationDecisions).toHaveLength(1);
      expect(kept.escalationDecisions[0]).toMatchObject({
        workItemId: id, point, areas: ['ESCALATION-1', 'ESCALATION-2'], escalatedBy: `agent-of-${point}`, escalationReason: `reason at ${point}`,
        decision: 'approved', decidedBy: 'Jane User', reason: `fine at ${point}`,
      });
      expect(typeof kept.escalationDecisions[0].at, 'the time').toBe('string');
    }
    expect(lines(await eventLog(root)), 'one more event for each decision').toBe(events + points.length);

    const after = await classification(root);
    for (const [id, stage] of points) {
      expect(item(after, id).stage, `${id} has its stage again`).toBe(stage);
      expect(item(after, id).escalation, `${id} has no escalation property`).toBeUndefined();
      expect(starts(after, id), `${id} has its start entry again`).toEqual(starts(before, id));
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0272-10000000_TC-REJECT-HOLDS
  it('WI-0272-10000000_TC-REJECT-HOLDS keeps a rejected work item needs-user until the user clears it', async () => {
    const root = await repository();
    const before = await classification(root);
    expect(item(before, REVIEW).stage).toBe('review');
    expect((await state(root, escalateArguments(REVIEW, 'review', ['ESCALATION-1'], 'sdlc-reviewer', 'the branch changes src/auth'))).status).toBe(0);
    const run = await state(root, ['escalation-decide', '--work-item', REVIEW, '--decision', 'rejected', '--by', 'Jane User', '--reason', 'not this way']);
    expect(run.status).toBe(0);

    for (const attempt of [1, 2]) {
      const report = await classification(root);
      expect(item(report, REVIEW).stage, `needs-user in classification ${attempt}`).toBe('needs-user');
      expect(item(report, REVIEW).reason, 'names the point').toContain('review');
      expect(item(report, REVIEW).reason, 'names the user\'s reason').toContain('not this way');
      expect(starts(report, REVIEW), 'no start entry').toEqual([]);
    }
    const kept = await itemState(root, REVIEW);
    expect(kept.escalationDecisions[0]).toMatchObject({ decision: 'rejected', decidedBy: 'Jane User', reason: 'not this way', point: 'review' });

    expect((await state(root, ['clear', '--work-item', REVIEW, '--key', 'needs-user'])).status).toBe(0);
    const cleared = await classification(root);
    expect(item(cleared, REVIEW).stage, 'review again').toBe('review');
    expect(starts(cleared, REVIEW), 'its reviewer start entry').toEqual(starts(before, REVIEW));
    expect(starts(cleared, REVIEW).length).toBeGreaterThan(0);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0272-10000000_TC-STATE-REFUSALS
  it('WI-0272-10000000_TC-STATE-REFUSALS refuses an invalid escalate and escalation-decide and changes no state and no event log entry', async () => {
    const root = await repository();
    const snapshot = async (): Promise<string> => JSON.stringify([await eventLog(root), await itemState(root, PLAN)]);
    const unchanged = await snapshot();
    const full = escalateArguments(PLAN, 'planning', ['ESCALATION-1'], 'sdlc-planner', 'because');
    const without = (option: string): string[] => {
      const at = full.indexOf(option);
      return [...full.slice(0, at), ...full.slice(at + 2)];
    };
    const invalid: ReadonlyArray<readonly [string, string[]]> = [
      ['a point other than the four', escalateArguments(PLAN, 'deploy', ['ESCALATION-1'], 'sdlc-planner', 'because')],
      ['no --area', without('--area')],
      ['an --area that is not ESCALATION-n', escalateArguments(PLAN, 'planning', ['SCOPE-1'], 'sdlc-planner', 'because')],
      ['no --by', without('--by')],
      ['no --reason', without('--reason')],
      ['a decision other than approved and rejected', ['escalation-decide', '--work-item', PLAN, '--decision', 'maybe', '--by', 'Jane', '--reason', 'x']],
      ['no --by on escalation-decide', ['escalation-decide', '--work-item', PLAN, '--decision', 'approved', '--reason', 'x']],
      ['no --reason on escalation-decide', ['escalation-decide', '--work-item', PLAN, '--decision', 'approved', '--by', 'Jane']],
      ['a work item without an open escalation', ['escalation-decide', '--work-item', PLAN, '--decision', 'approved', '--by', 'Jane', '--reason', 'x']],
    ];
    for (const [label, args] of invalid) {
      const run = await state(root, args);
      expect(run.status, label).toBe(1);
      expect(await snapshot(), `${label} changes nothing`).toBe(unchanged);
    }

    expect((await state(root, full)).status).toBe(0);
    const open = JSON.stringify(await itemState(root, PLAN));
    const again = await state(root, escalateArguments(PLAN, 'planning', ['ESCALATION-2'], 'sdlc-planner', 'another'));
    expect(again.status, 'a second escalate while one is open').toBe(2);
    expect(JSON.stringify(await itemState(root, PLAN)), 'the open escalation as it was').toBe(open);
    expect((await itemState(root, PLAN)).escalation.areas, 'names the first area only').toEqual(['ESCALATION-1']);
  }, TIMEOUT);
});
