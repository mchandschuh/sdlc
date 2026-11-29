import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const scripts = resolve(import.meta.dirname, '..', '.claude', 'scripts');
const temporaryDirectories: string[] = [];

// Fixture Git commands ignore the user's global and system configuration (for example commit signing).
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

interface Classified {
  readonly stage: string;
  readonly round?: number;
}

interface PreviewModule {
  classifyRepository(root: string): {
    readonly locks: { readonly integrator: unknown; readonly mainCheckout: unknown; readonly steward: unknown };
    readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly round?: number }>;
  };
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=dispatch tests', '-c', 'user.email=dispatch-tests@example.invalid'];
  return (await execFileAsync('git', ['-C', root, ...identity, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout.trim();
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

function workItem(id: string, status: string, extra: Record<string, unknown> = {}): string {
  const context = { mergeTarget: { branch: 'master' }, branch: { name: `${id}-branch`, created: false } };
  return `${JSON.stringify({ workItemId: id, status, title: `${id} title`, context, ...extra }, null, 2)}\n`;
}

function task(type: string, status: string, result: unknown = null, note = ''): string {
  return `taskType: ${type}\ntask:\n  status: ${status}\n  result: ${JSON.stringify(result)}\n${note ? `# ${note}\n` : ''}`;
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

const ITEMS = '.docs/work-items';

/**
 * A repository with one work item per stage:
 * WI-0001 written, WI-0002 planned, WI-0003 planned and depending on WI-0002, WI-0004 complete,
 * WI-0005 implemented on its branch, WI-0006 reviewed with changes requested, WI-0007 complete on its
 * branch, WI-0008 in a legacy status, plus an uncommitted draft for WI-0001.
 */
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `${ITEMS}/WI-0001/work-item-request.md`, '# Written item\n');
  await write(root, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'planned', { dependsOn: [] }));
  await write(root, `${ITEMS}/WI-0003/work-item.json`, workItem('WI-0003', 'planned', { dependsOn: ['WI-0002'] }));
  await write(root, `${ITEMS}/WI-0004/work-item.json`, workItem('WI-0004', 'complete'));
  await write(root, `${ITEMS}/WI-0008/work-item.json`, workItem('WI-0008', 'implemented'));
  for (const id of ['WI-0005', 'WI-0006', 'WI-0007']) {
    await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`, task('implementation', 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`, task('review', 'planned'));
  }
  await commitAll(root, 'fixture');

  await git(root, ['switch', '--quiet', '-c', 'WI-0005-branch']);
  await write(root, `${ITEMS}/WI-0005/steps/WI-0005-20000000-implementation.yaml`, task('implementation', 'implemented'));
  await commitAll(root, 'WI-0005 implemented');

  await git(root, ['switch', '--quiet', '-c', 'WI-0006-branch', 'master']);
  await write(root, `${ITEMS}/WI-0006/steps/WI-0006-20000000-implementation.yaml`, task('implementation', 'implemented'));
  await commitAll(root, 'WI-0006 implemented');
  await write(root, `${ITEMS}/WI-0006/steps/WI-0006-30000000-review.yaml`, task('review', 'reviewed', { decision: 'changes_requested' }));
  await commitAll(root, 'WI-0006 review round 1');

  await git(root, ['switch', '--quiet', '-c', 'WI-0007-branch', 'master']);
  await write(root, `${ITEMS}/WI-0007/work-item.json`, workItem('WI-0007', 'complete'));
  await commitAll(root, 'WI-0007 complete');
  await git(root, ['switch', '--quiet', 'master']);

  await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned'));
  return root;
}

async function preview(): Promise<PreviewModule> {
  return import(join(scripts, 'sdlc-dispatch-preview.mjs')) as Promise<PreviewModule>;
}

async function classify(root: string): Promise<Record<string, Classified>> {
  const { classifyRepository } = await preview();
  return Object.fromEntries(classifyRepository(root).items.map((item) => [item.workItemId, { stage: item.stage, round: item.round }]));
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('sdlc-claude-entry dispatch preview', () => {
  it('classifies each work item into the stage that needs an agent next, from committed state only', async () => {
    const stages = await classify(await fixture());
    expect(stages['WI-0001']).toEqual({ stage: 'plan', round: undefined });
    expect(stages['WI-0002']).toEqual({ stage: 'implement', round: undefined });
    expect(stages['WI-0003']).toEqual({ stage: 'blocked', round: undefined });
    expect(stages['WI-0004']).toBeUndefined();
    expect(stages['WI-0005']).toEqual({ stage: 'review', round: 1 });
    expect(stages['WI-0006']).toEqual({ stage: 'rework', round: 2 });
    expect(stages['WI-0007']).toEqual({ stage: 'integrate', round: undefined });
    expect(stages['WI-0008']).toEqual({ stage: 'other', round: undefined });
  });

  it('unblocks a dependent work item once its dependency is complete', async () => {
    const root = await fixture();
    await write(root, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'complete'));
    await commitAll(root, 'WI-0002 complete');
    expect((await classify(root))['WI-0003']).toEqual({ stage: 'implement', round: undefined });
  });

  it('holds rework while the work item has an incomplete dependency', async () => {
    const root = await fixture();
    await write(root, `${ITEMS}/WI-0006/work-item.json`, workItem('WI-0006', 'planned', { dependsOn: ['WI-0002'] }));
    await commitAll(root, 'WI-0006 depends on WI-0002');
    expect((await classify(root))['WI-0006']).toEqual({ stage: 'blocked', round: undefined });
  });

  it('reports a held integrator lock and no planner lock', async () => {
    const root = await fixture();
    await mkdir(join(root, '.git', 'sdlc-integrator.lock'));
    await writeFile(join(root, '.git', 'sdlc-integrator.lock', 'owner.json'), JSON.stringify({ agent: 'sdlc-integrator' }));
    const { classifyRepository } = await preview();
    const { locks } = classifyRepository(root);
    // The steward lock lives in the sdlc repository itself, not the fixture, so it is not asserted here.
    expect(locks).toMatchObject({ integrator: { agent: 'sdlc-integrator' }, mainCheckout: null });
    expect(locks).not.toHaveProperty('planner');
  });

  it('signs only what the dispatcher acts on, so changes elsewhere do not wake it', async () => {
    const { actionableSignature } = await import(join(scripts, 'sdlc-dispatch-watch.mjs')) as { actionableSignature(report: unknown): string };
    const base = {
      start: [{ workItemId: 'WI-0001', stage: 'plan', agent: 'sdlc-planner', model: 'opus' }],
      items: [{ workItemId: 'WI-0001', stage: 'plan' }, { workItemId: 'WI-0002', stage: 'blocked' }],
      attention: [] as unknown[],
    };
    const signature = actionableSignature(base);
    const blockedChanged = { ...base, items: [base.items[0], { workItemId: 'WI-0002', stage: 'in-progress' }] };
    const startChanged = { ...base, start: [{ ...base.start[0], stage: 'plan-revise', round: 2 }] };
    const modelChanged = { ...base, start: [{ ...base.start[0], model: 'fable' }] };
    const integratorStarts = { ...base, start: [...base.start, { workItemId: 'WI-0003', stage: 'integrate', agent: 'sdlc-integrator' }] };
    const needsUser = { ...base, items: [base.items[0], { workItemId: 'WI-0002', stage: 'needs-user', reason: 'three review rounds' }] };
    const staleLock = { ...base, attention: [{ kind: 'stale-lock', stage: 'needs-user', lock: 'integrator' }] };
    const info = { ...base, attention: [{ kind: 'steward-baseline-missing', stage: 'info' }] };
    expect(actionableSignature(blockedChanged), 'non-start item changed').toBe(signature);
    expect(actionableSignature(startChanged), 'start entry stage and round').not.toBe(signature);
    expect(actionableSignature(modelChanged), 'start entry model').not.toBe(signature);
    // Releasing the integrator lock shows up as an integrator in the start list.
    expect(actionableSignature(integratorStarts), 'integrator added to start').not.toBe(signature);
    expect(actionableSignature(needsUser), 'item needs the user').not.toBe(signature);
    expect(actionableSignature(staleLock), 'needs-user attention').not.toBe(signature);
    expect(actionableSignature(info), 'info attention').toBe(signature);
  });
});

interface StateRun {
  readonly status: number;
  readonly output: Record<string, unknown>;
}

async function state(root: string, args: readonly string[]): Promise<StateRun> {
  try {
    const { stdout } = await execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), ...args, '--repository', root], { encoding: 'utf8', env: gitEnvironment });
    return { status: 0, output: stdout.trim() ? JSON.parse(stdout) as Record<string, unknown> : {} };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { status: failed.code ?? 1, output: failed.stdout?.trim() ? JSON.parse(failed.stdout) as Record<string, unknown> : {} };
  }
}

function ownedTask(id: string, status: string, owned: readonly string[]): string {
  const list = owned.map((path) => `    - ${path}`).join('\n');
  return [
    `taskUid: ${id}-20000000`, 'taskType: implementation', 'governance:', '  ownedPaths:', list.replace(/^  /gmu, ''),
    'task:', `  status: ${status}`, '  result: null', '  intent:', '    ownedPaths:', list, '',
  ].join('\n');
}

/**
 * The base fixture plus WI-0009, active with a commit on its branch, owning src/a.ts and forbidding
 * secret/; WI-0002 (planned) owns tests/pinned.test.ts.
 */
async function scopeFixture(): Promise<string> {
  const root = await fixture();
  await git(root, ['stash', '--include-untracked', '--quiet']);
  await write(root, `${ITEMS}/WI-0002/steps/WI-0002-20000000-implementation.yaml`, ownedTask('WI-0002', 'planned', ['tests/pinned.test.ts']));
  const nonGoals = [{ name: 'no-secrets', description: 'x', reason: 'x', forbiddenFileWrites: ['secret/'], forbiddenFileReads: [] }];
  await write(root, `${ITEMS}/WI-0009/work-item.json`, workItem('WI-0009', 'active', { nonGoals }));
  await write(root, `${ITEMS}/WI-0009/steps/WI-0009-20000000-implementation.yaml`, ownedTask('WI-0009', 'planned', ['src/a.ts']));
  await commitAll(root, 'scope fixture');
  await git(root, ['switch', '--quiet', '-c', 'WI-0009-branch']);
  await write(root, `${ITEMS}/WI-0009/steps/WI-0009-20000000-implementation.yaml`, ownedTask('WI-0009', 'active', ['src/a.ts']));
  await commitAll(root, 'WI-0009 started');
  await git(root, ['switch', '--quiet', 'master']);
  return root;
}

const REQUEST = ['scope-request', '--work-item', 'WI-0009', '--task', 'WI-0009-20000000', '--by', 'sdlc-implementer', '--reason', 'pinned lists fail'];

describe('sdlc-claude-entry scope requests', () => {
  it('records every requested path, then lists the item for the scope-request reviewer with those paths', async () => {
    const root = await scopeFixture();
    expect((await classify(root))['WI-0009'].stage).toBe('resume');
    const requested = await state(root, [...REQUEST, '--path', 'tests/pinned.test.ts', '--path', './tests/other.test.ts', '--path', 'tests/pinned.test.ts']);
    expect(requested.status).toBe(0);
    const scopeRequest = requested.output.scopeRequest as { paths: string[]; overlaps: Array<{ workItemId: string; paths: string[] }> };
    expect(scopeRequest.paths).toEqual(['tests/pinned.test.ts', 'tests/other.test.ts']);
    expect(scopeRequest.overlaps).toEqual([{ workItemId: 'WI-0002', status: 'planned', paths: ['tests/pinned.test.ts'] }]);

    const { classifyRepository } = await preview();
    const result = classifyRepository(root) as unknown as { items: Array<{ workItemId: string; stage: string }>; start: Array<{ workItemId: string; stage: string; agent: string; prompt: string }> };
    expect(result.items.find((item) => item.workItemId === 'WI-0009')?.stage).toBe('scope-request-review');
    const entry = result.start.find((item) => item.workItemId === 'WI-0009');
    expect(entry?.agent).toBe('sdlc-scope-request-reviewer');
    expect(entry?.prompt).toContain('Task: WI-0009-20000000');
    expect(entry?.prompt).toContain('- tests/pinned.test.ts\n- tests/other.test.ts');
    expect(entry?.prompt).toContain('Reason: pinned lists fail');
    expect((await state(root, ['scope-check', '--work-item', 'WI-0009'])).status).toBe(0);
  });

  it('refuses a second request while one is open', async () => {
    const root = await scopeFixture();
    expect((await state(root, [...REQUEST, '--path', 'tests/a.test.ts'])).status).toBe(0);
    expect((await state(root, [...REQUEST, '--path', 'tests/b.test.ts'])).status).toBe(2);
  });

  it('refuses the whole request when any path fails a deterministic check, and records nothing', async () => {
    const root = await scopeFixture();
    for (const bad of ['secret/key.txt', 'src/a.ts', '../outside.ts', '/abs.ts', 'tests/*.ts']) {
      const refused = await state(root, [...REQUEST, '--path', 'tests/fine.test.ts', '--path', bad]);
      expect(refused.status, bad).toBe(3);
      expect((refused.output.problems as string[]).length, bad).toBeGreaterThan(0);
    }
    expect((await state(root, [...REQUEST.filter((word) => word !== 'WI-0009-20000000' && word !== '--task'), '--task', 'WI-0009-99999999', '--path', 'tests/x.ts'])).status).toBe(3);
    expect((await classify(root))['WI-0009'].stage).toBe('resume');
  });

  it('returns an approved request to the implementer and sends a rejected one to the user', async () => {
    const root = await scopeFixture();
    expect((await state(root, [...REQUEST, '--path', 'tests/a.test.ts'])).status).toBe(0);
    expect((await state(root, ['scope-resolve', '--work-item', 'WI-0009', '--decision', 'approved', '--by', 'sdlc-scope-request-reviewer'])).status).toBe(0);
    expect((await classify(root))['WI-0009'].stage).toBe('resume');
    expect((await state(root, ['scope-resolve', '--work-item', 'WI-0009', '--decision', 'approved', '--by', 'x'])).status, 'nothing open').toBe(1);

    expect((await state(root, [...REQUEST, '--path', 'tests/b.test.ts'])).status).toBe(0);
    expect((await state(root, ['scope-resolve', '--work-item', 'WI-0009', '--decision', 'rejected', '--by', 'sdlc-scope-request-reviewer'])).status, 'reason required').toBe(1);
    expect((await state(root, ['scope-resolve', '--work-item', 'WI-0009', '--decision', 'rejected', '--by', 'sdlc-scope-request-reviewer', '--reason', 'not needed'])).status).toBe(0);
    const { classifyRepository } = await preview();
    const item = classifyRepository(root).items.find((entry) => entry.workItemId === 'WI-0009') as { stage: string; reason: string };
    expect(item.stage).toBe('needs-user');
    expect(item.reason).toContain('tests/b.test.ts rejected: not needed');
  });
});

describe('sdlc-claude-entry scope requests during rework', () => {
  it('returns an approved rework item to an implementer when the task was set back to active', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    expect((await classify(root))['WI-0006'].stage).toBe('rework');
    await git(root, ['switch', '--quiet', 'WI-0006-branch']);
    await write(root, `${ITEMS}/WI-0006/steps/WI-0006-20000000-implementation.yaml`, `taskUid: WI-0006-20000000\n${task('implementation', 'active')}`);
    await commitAll(root, 'WI-0006 rework in progress');
    await git(root, ['switch', '--quiet', 'master']);
    const request = ['scope-request', '--work-item', 'WI-0006', '--task', 'WI-0006-20000000', '--by', 'sdlc-implementer', '--reason', 'r', '--path', 'tests/a.test.ts'];
    expect((await state(root, request)).status).toBe(0);
    expect((await classify(root))['WI-0006'].stage).toBe('scope-request-review');
    // The reviewer's approval commit touches the implementation record, as an implementer commit would.
    await git(root, ['switch', '--quiet', 'WI-0006-branch']);
    await write(root, `${ITEMS}/WI-0006/steps/WI-0006-20000000-implementation.yaml`, `taskUid: WI-0006-20000000\n${task('implementation', 'active', null, 'ownedPaths extended')}`);
    await commitAll(root, 'WI-0006 scope');
    await git(root, ['switch', '--quiet', 'master']);
    expect((await state(root, ['scope-resolve', '--work-item', 'WI-0006', '--decision', 'approved', '--by', 'sdlc-scope-request-reviewer'])).status).toBe(0);
    expect((await classify(root))['WI-0006'].stage).toBe('resume');
  });
});

describe('sdlc-claude-entry re-review after a rebase', () => {
  it('sends a rebased, completed work item back to review until a review commit lands on the rebased tip', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    expect((await classify(root))['WI-0007'].stage).toBe('integrate');
    const tip = await git(root, ['rev-parse', 'WI-0007-branch']);
    const request = ['rereview', '--work-item', 'WI-0007', '--tip', tip, '--by', 'sdlc-integrator', '--file', 'src/shared.ts', '--file', 'README.md'];
    expect((await state(root, request)).status).toBe(0);

    // WI-0005 also awaits review; lift the reviewer cap so WI-0007 is started too.
    const { DEFAULT_CONFIG } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: { caps: Record<string, number> } };
    const config = { ...DEFAULT_CONFIG, caps: { ...DEFAULT_CONFIG.caps, reviewer: 5 } };
    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): unknown };
    const result = classifyRepository(root, { config }) as { items: Array<{ workItemId: string; stage: string; sharedFiles?: string[] }>; start: Array<{ workItemId: string; prompt: string }> };
    const item = result.items.find((entry) => entry.workItemId === 'WI-0007');
    expect(item?.stage).toBe('review');
    expect(item?.sharedFiles).toEqual(['README.md', 'src/shared.ts']);
    expect(result.start.find((entry) => entry.workItemId === 'WI-0007')?.prompt).toContain('Re-review: the primary branch also changed README.md, src/shared.ts');

    // A commit that is not a review leaves the request standing.
    await git(root, ['switch', '--quiet', 'WI-0007-branch']);
    await write(root, 'notes.txt', 'unrelated\n');
    await commitAll(root, 'unrelated');
    expect((await classify(root))['WI-0007'].stage).toBe('review');
    // The re-review commit satisfies it without anyone clearing the state.
    await write(root, `${ITEMS}/WI-0007/steps/WI-0007-30000000-review.yaml`, task('review', 'complete', { decision: 'accepted' }));
    await commitAll(root, 'WI-0007 re-review');
    await git(root, ['switch', '--quiet', 'master']);
    expect((await classify(root))['WI-0007'].stage).toBe('integrate');
  });

  it('refuses a re-review request without files or with a malformed tip', async () => {
    const root = await fixture();
    expect((await state(root, ['rereview', '--work-item', 'WI-0007', '--tip', 'abc1234', '--by', 'x'])).status).toBe(1);
    expect((await state(root, ['rereview', '--work-item', 'WI-0007', '--tip', 'HEAD', '--by', 'x', '--file', 'a'])).status).toBe(1);
  });
});

describe('sdlc-claude-entry re-review after a branch is rewritten again', () => {
  it('keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    const oldTip = await git(root, ['rev-parse', 'WI-0007-branch']);
    // The branch is rewritten (another rebase), so the recorded tip is no longer on it.
    await git(root, ['switch', '--quiet', 'WI-0007-branch']);
    await write(root, `${ITEMS}/WI-0007/work-item.json`, workItem('WI-0007', 'complete', { note: 'rewritten' }));
    await git(root, ['add', '-A']);
    await git(root, ['commit', '--quiet', '--no-verify', '--amend', '-m', 'WI-0007 complete (rebased)']);
    await git(root, ['switch', '--quiet', 'master']);
    expect(await git(root, ['rev-parse', 'WI-0007-branch'])).not.toBe(oldTip);
    expect((await state(root, ['rereview', '--work-item', 'WI-0007', '--tip', oldTip, '--by', 'sdlc-implementer', '--file', 'src/a.ts'])).status).toBe(0);
    expect((await classify(root))['WI-0007'].stage).toBe('review');

    await git(root, ['switch', '--quiet', 'WI-0007-branch']);
    await write(root, `${ITEMS}/WI-0007/steps/WI-0007-30000000-review.yaml`, task('review', 'complete', { decision: 'accepted' }));
    await commitAll(root, 'WI-0007 re-review');
    await git(root, ['switch', '--quiet', 'master']);
    expect((await classify(root))['WI-0007'].stage, 'off-branch tip stays conservative').toBe('review');
    expect((await state(root, ['clear', '--work-item', 'WI-0007', '--key', 'rereview'])).status).toBe(0);
    expect((await classify(root))['WI-0007'].stage).toBe('integrate');
  });
});

interface PlanningItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly round?: number;
  readonly prompt?: string;
}

/** The base fixture with WI-0001 planned on WI-0001-planning and strategy round 1 returning revise. */
async function planningFixture(): Promise<{ root: string; commit: string }> {
  const root = await fixture();
  await git(root, ['stash', '--include-untracked', '--quiet']);
  await git(root, ['switch', '--quiet', '-c', 'WI-0001-planning']);
  await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned'));
  await commitAll(root, 'WI-0001: docs(planning): plan');
  const commit = await git(root, ['rev-parse', 'HEAD']);
  const findings = { workItemId: 'WI-0001', round: 1, commit, verdict: 'revise', findings: [{ id: 'SR-1', severity: 'required' }] };
  await write(root, `${ITEMS}/WI-0001/strategy-review/round-1.json`, `${JSON.stringify(findings)}\n`);
  await commitAll(root, 'WI-0001: docs(planning): strategy review round 1 (revise)');
  await git(root, ['switch', '--quiet', 'master']);
  return { root, commit };
}

async function planningItem(root: string): Promise<PlanningItem> {
  const { classifyRepository } = await preview();
  const result = classifyRepository(root) as unknown as { items: PlanningItem[]; start: PlanningItem[] };
  const item = result.items.find((entry) => entry.workItemId === 'WI-0001');
  const start = result.start.find((entry) => entry.workItemId === 'WI-0001');
  return { ...item!, prompt: start?.prompt };
}

describe('sdlc-claude-entry planning proportion', () => {
  it('sends a decline recorded for another round to the user, and refuses one without a round or reason', async () => {
    const { root } = await planningFixture();
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'findings-declined', '--round', '2', '--reason', 'x'])).status).toBe(0);
    expect((await planningItem(root)).stage).toBe('needs-user');
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'findings-declined', '--reason', 'x'])).status).toBe(1);
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'findings-declined', '--round', '0', '--reason', 'x'])).status).toBe(1);
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'findings-declined', '--round', '1'])).status).toBe(1);
  });
});

interface HoldItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason?: string;
  readonly reReview?: boolean;
  readonly claimedBy?: string;
}

interface HoldStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
}

interface HoldResult {
  readonly locks: { readonly integrator: unknown };
  readonly claims: readonly unknown[];
  readonly items: readonly HoldItem[];
  readonly start: readonly HoldStart[];
}

interface OrchestratorLib {
  readonly DEFAULT_CONFIG: { readonly caps: Record<string, number> } & Record<string, unknown>;
  readItemState(root: string, workItemId: string): Record<string, unknown>;
}

const W = 'WI-0007';
const X = 'WI-0009';
const Y = 'WI-0010';

async function orchestratorLib(): Promise<OrchestratorLib> {
  return import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as Promise<OrchestratorLib>;
}

/** Classify with an explicit configuration (integrator cap 1) and look items up by id. */
async function dispatch(root: string): Promise<HoldResult & { item(id: string): HoldItem | undefined; integrators: HoldStart[] }> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, caps: { ...DEFAULT_CONFIG.caps, integrator: 1 } };
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): HoldResult };
  const result = classifyRepository(root, { config });
  return {
    ...result,
    item: (id) => result.items.find((entry) => entry.workItemId === id),
    integrators: result.start.filter((entry) => entry.agent === 'sdlc-integrator'),
  };
}

/**
 * FIX-REREVIEW-REPO: the base fixture with three completed work items on their context branches.
 * W (WI-0007) changes src/shared.ts and its own src/w-only.ts; X (WI-0009) also changes src/shared.ts;
 * Y (WI-0010) changes only src/y-only.ts. X and Y are added to master after W's branch was cut.
 */
async function rereviewFixture(): Promise<string> {
  const root = await fixture();
  await git(root, ['stash', '--include-untracked', '--quiet']);
  await git(root, ['switch', '--quiet', 'WI-0007-branch']);
  await write(root, 'src/shared.ts', 'export const owner = "W";\n');
  await write(root, 'src/w-only.ts', 'export const w = 1;\n');
  await commitAll(root, 'WI-0007 changes');
  await git(root, ['switch', '--quiet', 'master']);
  for (const id of [X, Y]) {
    await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`, task('implementation', 'planned'));
    await write(root, `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`, task('review', 'planned'));
  }
  await commitAll(root, 'WI-0009 and WI-0010 planned');
  for (const [id, path] of [[X, 'src/shared.ts'], [Y, 'src/y-only.ts']] as const) {
    await git(root, ['switch', '--quiet', '-c', `${id}-branch`, 'master']);
    await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'complete'));
    await write(root, path, `export const owner = "${id}";\n`);
    await commitAll(root, `${id} complete`);
  }
  await git(root, ['switch', '--quiet', 'master']);
  return root;
}

async function requestReReview(root: string): Promise<void> {
  const tip = await git(root, ['rev-parse', 'WI-0007-branch']);
  const recorded = await state(root, ['rereview', '--work-item', W, '--tip', tip, '--by', 'sdlc-integrator', '--file', 'src/shared.ts']);
  expect(recorded.status, 'rereview recorded').toBe(0);
}

async function commitReview(root: string, decision: string): Promise<void> {
  await git(root, ['switch', '--quiet', 'WI-0007-branch']);
  await write(root, `${ITEMS}/${W}/steps/${W}-30000000-review.yaml`, task('review', decision === 'accepted' ? 'complete' : 'reviewed', { decision }));
  await commitAll(root, `${W} review (${decision})`);
  await git(root, ['switch', '--quiet', 'master']);
}

function expectHeld(result: { item(id: string): HoldItem | undefined; start: readonly HoldStart[] }): void {
  const held = result.item(X);
  expect(held?.stage, 'X is held').toBe('blocked');
  expect(held?.reason, 'X names the work item it waits for').toContain(W);
  expect(result.start.find((entry) => entry.workItemId === X), 'X is not started').toBeUndefined();
}

const HOLD_TIMEOUT = 60_000;

describe('sdlc-claude-entry integrations held during a re-review', () => {
  // SDLC-TEST-CASE: WI-0086-10000000_TC-HOLD-OPEN-REQUEST
  it('WI-0086-10000000_TC-HOLD-OPEN-REQUEST holds an integration sharing a file with a work item waiting for its re-review and names that work item', async () => {
    const root = await rereviewFixture();
    const before = await dispatch(root);
    expect(before.item(X)?.stage, 'X integrates without the re-review').toBe('integrate');

    await requestReReview(root);
    const after = await dispatch(root);
    expect(after.locks.integrator, 'integrator lock is free').toBeNull();
    expect(after.claims, 'no agent runs').toEqual([]);
    expect(after.item(W)).toMatchObject({ stage: 'review', reReview: true });
    expectHeld(after);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-HOLD-WHILE-CLAIMED
  it('WI-0086-10000000_TC-HOLD-WHILE-CLAIMED keeps the hold while a reviewer holds the claim on the waiting work item', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    expect((await state(root, ['claim', '--work-item', W, '--stage', 'review', '--agent', 'sdlc-reviewer'])).status, 'claim recorded').toBe(0);
    const result = await dispatch(root);
    expect(result.item(W)).toMatchObject({ stage: 'review', reReview: true, claimedBy: 'sdlc-reviewer' });
    expectHeld(result);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-HOLD-ENDS-AFTER-REREVIEW
  it('WI-0086-10000000_TC-HOLD-ENDS-AFTER-REREVIEW ends the hold when the re-review is committed, although the request record stays', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    expectHeld(await dispatch(root));

    await commitReview(root, 'accepted');
    const after = await dispatch(root);
    expect(after.item(W)?.stage, 'W is re-reviewed').toBe('integrate');
    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, W).reReview, 'the request record stays').toBeDefined();
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-HOLD-MERGE-DERIVED
  it('WI-0086-10000000_TC-HOLD-MERGE-DERIVED applies the hold to a re-review found from a merge of the primary branch, without a request', async () => {
    const root = await rereviewFixture();
    await commitReview(root, 'accepted');
    // The primary branch changes W's own file, not the file W and X share.
    await write(root, 'src/w-only.ts', 'export const w = 2;\n');
    await commitAll(root, 'master changes src/w-only.ts');
    await git(root, ['switch', '--quiet', 'WI-0007-branch']);
    await git(root, ['merge', '--quiet', '--no-ff', '-m', 'merge master', 'master']).catch(() => undefined);
    await write(root, 'src/w-only.ts', 'export const w = 3;\n');
    await git(root, ['add', 'src/w-only.ts']);
    await git(root, ['commit', '--quiet', '--no-verify', '--no-edit']);
    expect(await git(root, ['rev-list', '--count', '--merges', 'master..WI-0007-branch']), 'W has a merge').toBe('1');
    await git(root, ['switch', '--quiet', 'master']);

    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, W).reReview, 'no re-review request').toBeUndefined();
    const result = await dispatch(root);
    expect(result.item(W)).toMatchObject({ stage: 'review', reReview: true });
    expectHeld(result);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-RELEASE-MERGED
  it('WI-0086-10000000_TC-RELEASE-MERGED releases a held integration when the waiting work item is merged', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    expectHeld(await dispatch(root));

    await git(root, ['merge', '--quiet', '--no-ff', '-m', `Merge branch 'WI-0007-branch'`, 'WI-0007-branch']);
    expect(JSON.parse(await git(root, ['show', `master:${ITEMS}/${W}/work-item.json`])).status, 'W is complete on master').toBe('complete');
    const after = await dispatch(root);
    expect(after.item(W), 'W is no longer listed').toBeUndefined();
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
    expect(after.integrators.map((entry) => [entry.workItemId, entry.stage])).toContainEqual([X, 'integrate']);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-RELEASE-REWORK
  it('WI-0086-10000000_TC-RELEASE-REWORK releases a held integration when the waiting work item is sent to rework', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    expectHeld(await dispatch(root));

    await commitReview(root, 'changes_requested');
    const after = await dispatch(root);
    expect(after.item(W)?.stage, 'W is sent to rework').toBe('rework');
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-RELEASE-NEEDS-USER
  it('WI-0086-10000000_TC-RELEASE-NEEDS-USER releases a held integration when the waiting work item is flagged for the user', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    expectHeld(await dispatch(root));

    expect((await state(root, ['flag', '--work-item', W, '--by', 'sdlc-reviewer', '--reason', 'question for the user'])).status, 'flag recorded').toBe(0);
    const after = await dispatch(root);
    expect(after.item(W)?.stage, 'W needs the user').toBe('needs-user');
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-NO-SHARED-FILE
  it('WI-0086-10000000_TC-NO-SHARED-FILE does not hold an integration that shares no file with the waiting work item', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    const result = await dispatch(root);
    expect(result.item(Y)?.stage, 'Y integrates').toBe('integrate');
    expect(result.integrators.map((entry) => [entry.workItemId, entry.stage]), 'Y is the integrate entry').toEqual([[Y, 'integrate']]);
    expect(result.item(X)?.stage, 'X is held in the same result').toBe('blocked');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-ORDER-UNCHANGED
  it('WI-0086-10000000_TC-ORDER-UNCHANGED keeps the existing order for completed work items sharing files without a waiting re-review', async () => {
    const root = await rereviewFixture();
    const result = await dispatch(root);
    expect(result.item(W)?.stage).toBe('integrate');
    expect(result.item(X)?.stage).toBe('integrate');
    expect(result.integrators.map((entry) => [entry.workItemId, entry.stage]), 'only the lower id starts').toEqual([[W, 'integrate']]);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0086-10000000_TC-PLAN-INTEGRATE-NOT-HELD
  it('WI-0086-10000000_TC-PLAN-INTEGRATE-NOT-HELD does not hold a planning integration while a re-review waits', async () => {
    const root = await rereviewFixture();
    await git(root, ['switch', '--quiet', '-c', 'WI-0001-planning']);
    await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned'));
    await commitAll(root, 'WI-0001: docs(planning): plan');
    const commit = await git(root, ['rev-parse', 'HEAD']);
    await write(root, `${ITEMS}/WI-0001/strategy-review/round-1.json`, `${JSON.stringify({ workItemId: 'WI-0001', round: 1, commit, verdict: 'accept', findings: [] })}\n`);
    await commitAll(root, 'WI-0001: docs(planning): strategy review round 1 (accept)');
    await git(root, ['switch', '--quiet', 'master']);

    await requestReReview(root);
    const result = await dispatch(root);
    expect(result.item('WI-0001')?.stage).toBe('plan-integrate');
    expect(result.integrators.map((entry) => [entry.workItemId, entry.stage]), 'the planning item is the integrator entry').toEqual([['WI-0001', 'plan-integrate']]);
  }, HOLD_TIMEOUT);
});

interface PriorityResult {
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly dependsOn?: readonly string[] }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
}

/** Classify FIX-DISPATCH-REPO with an explicit configuration whose implementer and planner caps are given. */
async function dispatchWithCaps(root: string, caps: Record<string, number>): Promise<PriorityResult & {
  stageOf(id: string): string | undefined; started(agent: string): Array<[string, string]>; startOf(id: string): PriorityResult['start'][number] | undefined;
}> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, caps: { ...DEFAULT_CONFIG.caps, ...caps } };
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): PriorityResult };
  const result = classifyRepository(root, { config });
  return {
    ...result,
    stageOf: (id) => result.items.find((entry) => entry.workItemId === id)?.stage,
    started: (agent) => result.start.filter((entry) => entry.agent === agent).map((entry) => [entry.workItemId, entry.stage]),
    startOf: (id) => result.start.find((entry) => entry.workItemId === id),
  };
}

/**
 * Write files and commit exactly those paths on the primary branch, so the fixture's uncommitted WI-0001
 * work-item.json draft stays uncommitted and WI-0001 stays request-only (`plan`).
 */
async function commitOnPrimary(root: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await git(root, ['add', '--', ...Object.keys(files)]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

const PRIORITY_TIMEOUT = 60_000;

describe('sdlc-claude-entry start order by priority (WI-0073)', () => {
  // SDLC-TEST-CASE: WI-0073-10000000_TC-DISPATCH-PRIORITY-START
  it('WI-0073-10000000_TC-DISPATCH-PRIORITY-START starts the higher-priority implement and plan work items first under a cap', async () => {
    const root = await fixture();
    await commitOnPrimary(root, {
      [`${ITEMS}/WI-0011/work-item.json`]: workItem('WI-0011', 'planned', { dependsOn: [], priority: 'high' }),
      [`${ITEMS}/WI-0012/work-item-request.md`]: '---\ntitle: High request\npriority: high\n---\n\nA request with a priority.\n',
    }, 'WI-0011 planned high and WI-0012 requested high');
    const result = await dispatchWithCaps(root, { implementer: 1, planner: 1 });
    expect(result.stageOf('WI-0011')).toBe('implement');
    expect(result.stageOf('WI-0002')).toBe('implement');
    expect(result.stageOf('WI-0012')).toBe('plan');
    expect(result.stageOf('WI-0001')).toBe('plan');
    expect(result.started('sdlc-implementer'), 'the high work item takes the implementer slot').toEqual([['WI-0011', 'implement']]);
    expect(result.started('sdlc-planner'), 'the high request takes the planner slot').toEqual([['WI-0012', 'plan']]);
    expect(result.startOf('WI-0002')).toBeUndefined();
    expect(result.startOf('WI-0006')).toBeUndefined();
    expect(result.startOf('WI-0001')).toBeUndefined();
  }, PRIORITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0073-10000000_TC-DISPATCH-PRIORITY-BEFORE-STAGE
  it('WI-0073-10000000_TC-DISPATCH-PRIORITY-BEFORE-STAGE puts priority before the stage order, which still decides between equal priorities', async () => {
    const root = await fixture();
    const before = await dispatchWithCaps(root, { implementer: 1 });
    expect(before.stageOf('WI-0002')).toBe('implement');
    expect(before.stageOf('WI-0006')).toBe('rework');
    expect(before.started('sdlc-implementer'), 'equal priority: rework before implement').toEqual([['WI-0006', 'rework']]);

    await commitOnPrimary(root, { [`${ITEMS}/WI-0002/work-item.json`]: workItem('WI-0002', 'planned', { dependsOn: [], priority: 'urgent' }) }, 'WI-0002 urgent');
    const after = await dispatchWithCaps(root, { implementer: 1 });
    expect(after.stageOf('WI-0006')).toBe('rework');
    expect(after.started('sdlc-implementer'), 'urgent implement before medium rework').toEqual([['WI-0002', 'implement']]);
    expect(after.startOf('WI-0006')).toBeUndefined();
  }, PRIORITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0073-10000000_TC-DISPATCH-BLOCKED-NOT-STARTED
  it('WI-0073-10000000_TC-DISPATCH-BLOCKED-NOT-STARTED keeps an urgent work item with an incomplete dependency blocked and starts its dependency', async () => {
    const root = await fixture();
    await commitOnPrimary(root, { [`${ITEMS}/WI-0003/work-item.json`]: workItem('WI-0003', 'planned', { dependsOn: ['WI-0002'], priority: 'urgent' }) }, 'WI-0003 urgent');
    const result = await dispatchWithCaps(root, { implementer: 3 });
    const blocked = result.items.find((entry) => entry.workItemId === 'WI-0003');
    expect(blocked?.stage).toBe('blocked');
    expect(blocked?.dependsOn).toEqual(['WI-0002']);
    expect(result.startOf('WI-0003')).toBeUndefined();
    expect(result.startOf('WI-0002')).toMatchObject({ workItemId: 'WI-0002', stage: 'implement', agent: 'sdlc-implementer' });
  }, PRIORITY_TIMEOUT);
});
