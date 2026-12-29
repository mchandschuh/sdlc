import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { repositoryIdentity } from '../src/core/repository-identity.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { runStateCommand } from './support/orchestrator-state.js';
import { repositoryTemplate } from './support/repository-template.js';
import { chmod, cp, symlink } from 'node:fs/promises';

const execFileAsync = promisify(execFile);
const scripts = resolve(import.meta.dirname, '..', '.claude', 'scripts');
const temporaryDirectories: string[] = [];
const trackTemporaryDirectory = (directory: string): void => { temporaryDirectories.push(directory); };
// WI-0106: time limits sized from each test's slowest duration in repeated runs of this file under concurrent agent
// load (one-minute load average of 40 and more), the approach WI-0104 uses for tests/git-hooks.test.ts: every limit
// is at least 10 times that duration. The tests build fixture repositories with many git processes and run the
// dispatcher and the orchestrator state script in child processes, and a shared CPU stretches them several times over
// their unloaded duration. The describe blocks whose tests have no limit of their own use DISPATCH_TEST_TIME_LIMIT_MS,
// and so do the per-test limits PRIORITY_TIMEOUT, WI0091_TIMEOUT, USAGE_TIMEOUT, RELOAD_TIMEOUT and WI0124_TIMEOUT.
// HOLD_TIMEOUT (the integration-hold tests of WI-0086, WI-0201 and WI-0097, up to 17 s under load) and WI0147_TIMEOUT
// (the steward-state tests of WI-0147 and WI-0170, up to 8.8 s) use DISPATCH_INTEGRATION_TEST_TIME_LIMIT_MS.
// WAITING_TIMEOUT, WI0152_TIMEOUT, WI0197_TIMEOUT and WI0233_TIMEOUT keep the 120000 ms their work items set, and the
// WI-0232 watcher-signature test, which starts no process, keeps the vitest default: both are at least 10 times over.
const DISPATCH_TEST_TIME_LIMIT_MS = 120_000;
const DISPATCH_INTEGRATION_TEST_TIME_LIMIT_MS = 300_000;

// Fixture Git commands ignore the user's global and system configuration (for example commit signing).
// Every fixture commit has the same author date unless a test passes `--date`: the start list orders the
// two integrator stages by the author date of their branch tip (WI-0188), so fixtures whose commits span a
// second boundary would otherwise change which integrator entry starts. Committer dates are left as they are.
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '@1767225600 +0000' };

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
 * The round limits every classification in this file uses, whatever .claude/sdlc-orchestrator.json holds:
 * fixture() writes them into each fixture repository's own orchestrator configuration, which
 * classifyRepository and the state script read before the live file. Other keys take their DEFAULT_CONFIG values.
 */
const ROUND_LIMITS = { reviewRounds: 3, strategyRounds: 3 } as const;

async function pinRoundLimits(root: string, overrides: Partial<Record<keyof typeof ROUND_LIMITS, number>> = {}): Promise<void> {
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ ...ROUND_LIMITS, ...overrides }, null, 2)}\n`);
}

/**
 * A repository with one work item per stage:
 * WI-0001 written, WI-0002 planned, WI-0003 planned and depending on WI-0002, WI-0004 complete,
 * WI-0005 implemented on its branch, WI-0006 reviewed with changes requested, WI-0007 complete on its
 * branch, WI-0008 in a legacy status, plus an uncommitted draft for WI-0001.
 */
const fixture = repositoryTemplate(async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await pinRoundLimits(root);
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
}, trackTemporaryDirectory);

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

describe('sdlc-claude-entry dispatch preview', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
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

  // SDLC-TEST-CASE: WI-0095-10000000_TC-REVIEW-ROUNDS-PINNED
  it('WI-0095-10000000_TC-REVIEW-ROUNDS-PINNED returns to review after rework, and asks the user after three review rounds', async () => {
    const root = await fixture();
    const steps = `${ITEMS}/WI-0006/steps`;
    const implement = async (note: string) => {
      await write(root, `${steps}/WI-0006-20000000-implementation.yaml`, task('implementation', 'implemented', null, note));
      await commitAll(root, `WI-0006 ${note}`);
    };
    const review = async (note: string) => {
      await write(root, `${steps}/WI-0006-30000000-review.yaml`, task('review', 'reviewed', { decision: 'changes_requested' }, note));
      await commitAll(root, `WI-0006 ${note}`);
    };
    await git(root, ['switch', '--quiet', 'WI-0006-branch']);
    await implement('rework 1');
    expect((await classify(root))['WI-0006']).toEqual({ stage: 'review', round: 2 });
    await review('review round 2');
    expect((await classify(root))['WI-0006']).toEqual({ stage: 'rework', round: 3 });
    await implement('rework 2');
    await review('review round 3');
    expect((await classify(root))['WI-0006']).toEqual({ stage: 'needs-user', round: 3 });
  });

  // SDLC-TEST-CASE: WI-0095-10000000_TC-REVIEW-LIMIT-FROM-FIXTURE
  it('WI-0095-10000000_TC-REVIEW-LIMIT-FROM-FIXTURE a review-round limit of 1 in the fixture configuration sends WI-0006 to the user', async () => {
    const root = await fixture();
    await pinRoundLimits(root, { reviewRounds: 1 });
    const { classifyRepository } = await preview();
    const result = classifyRepository(root) as unknown as { items: Array<{ workItemId: string; stage: string; round?: number }>; start: Array<{ workItemId: string }> };
    const item = result.items.find((entry) => entry.workItemId === 'WI-0006');
    expect({ stage: item?.stage, round: item?.round }).toEqual({ stage: 'needs-user', round: 1 });
    expect(result.start.find((entry) => entry.workItemId === 'WI-0006'), 'WI-0006 is not started').toBeUndefined();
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
    expect(locks).toMatchObject({ integrator: { master: { agent: 'sdlc-integrator' } }, mainCheckout: null });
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
  const { status, stdout } = await runStateCommand([...args, '--repository', root], gitEnvironment);
  return { status, output: stdout.trim() ? JSON.parse(stdout) as Record<string, unknown> : {} };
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
const scopeFixture = repositoryTemplate(async () => {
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
}, trackTemporaryDirectory);

const REQUEST = ['scope-request', '--work-item', 'WI-0009', '--task', 'WI-0009-20000000', '--by', 'sdlc-implementer', '--reason', 'pinned lists fail'];

describe('sdlc-claude-entry scope requests', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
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

  // SDLC-TEST-CASE: WI-0212-10000000_TC-FORBIDDEN-REFUSALS
  it('WI-0212-10000000_TC-FORBIDDEN-REFUSALS refuses the whole request when any path fails a deterministic check, a forbiddenFileReads path included, and records nothing', async () => {
    const root = await scopeFixture();
    // On its context branch, WI-0009 gains a non-goal that forbids reading private/ and forbids no write.
    const nonGoals = [
      { name: 'no-secrets', description: 'x', reason: 'x', forbiddenFileWrites: ['secret/'], forbiddenFileReads: [] },
      { name: 'no-private-reads', description: 'x', reason: 'x', forbiddenFileWrites: [], forbiddenFileReads: ['private/'] },
    ];
    await commitOn(root, 'WI-0009-branch', { [`${ITEMS}/WI-0009/work-item.json`]: workItem('WI-0009', 'active', { nonGoals }) }, 'WI-0009 forbids reading private/');
    const recorded = async (): Promise<unknown> => {
      const file = await itemStateFile(root, 'WI-0009');
      return file === null ? undefined : (JSON.parse(file) as { scopeRequest?: unknown }).scopeRequest;
    };
    const runs: Array<readonly string[]> = [
      ...['src/a.ts', '../outside.ts', '/abs.ts', 'tests/*.ts', 'private/key.pem'].map((bad) => ['tests/fine.test.ts', bad]),
      ['secret/key.txt', 'src/a.ts'],
      ['secret/key.txt', '../outside.ts'],
    ];
    for (const paths of runs) {
      const label = paths.join(' + ');
      const refused = await state(root, [...REQUEST, ...paths.flatMap((path) => ['--path', path])]);
      expect(refused.status, label).toBe(3);
      expect(refused.output.requested, label).toBe(false);
      expect((refused.output.problems as string[]).length, label).toBeGreaterThan(0);
      expect(await recorded(), `${label}: nothing recorded`).toBeUndefined();
      expect((await classify(root))['WI-0009'].stage, `${label}: stage`).toBe('resume');
      if (paths.includes('private/key.pem')) {
        expect(refused.output.problems, 'forbiddenFileReads problem names the path and the entry').toContainEqual(
          expect.stringMatching(/^private\/key\.pem overlaps private, a forbiddenFileReads path of non-goal "no-private-reads"/u),
        );
      }
    }
    expect((await state(root, [...REQUEST.filter((word) => word !== 'WI-0009-20000000' && word !== '--task'), '--task', 'WI-0009-99999999', '--path', 'tests/x.ts'])).status).toBe(3);
    expect(await recorded(), 'unknown task: nothing recorded').toBeUndefined();
    expect((await classify(root))['WI-0009'].stage).toBe('resume');
  });

  // SDLC-TEST-CASE: WI-0212-10000000_TC-FORBIDDEN-RECORDED
  it('WI-0212-10000000_TC-FORBIDDEN-RECORDED records a path under forbiddenFileWrites in the forbidden list, and scope-check reports it', async () => {
    const root = await scopeFixture();
    const requested = await state(root, [...REQUEST, '--path', 'secret/key.txt', '--path', 'tests/other.test.ts']);
    expect(requested.status).toBe(0);
    const forbidden = [{ path: 'secret/key.txt', entry: 'secret', nonGoal: 'no-secrets' }];
    const printed = requested.output.scopeRequest as Record<string, unknown>;
    expect(printed.paths, 'printed paths').toEqual(['secret/key.txt', 'tests/other.test.ts']);
    expect(printed.forbidden, 'printed forbidden').toEqual(forbidden);
    const file = await itemStateFile(root, 'WI-0009');
    const stored = (file === null ? {} : JSON.parse(file) as { scopeRequest?: Record<string, unknown> }).scopeRequest ?? {};
    expect(stored.paths, 'recorded paths').toEqual(['secret/key.txt', 'tests/other.test.ts']);
    expect(stored.forbidden, 'recorded forbidden').toEqual(forbidden);
    expect((await classify(root))['WI-0009'].stage).toBe('scope-request-review');
    const check = await state(root, ['scope-check', '--work-item', 'WI-0009']);
    expect(check.status).toBe(0);
    expect(check.output.problems).toEqual([]);
    expect(check.output.forbidden, 'scope-check forbidden').toEqual(forbidden);
  });

  // SDLC-TEST-CASE: WI-0212-10000000_TC-NO-FORBIDDEN-UNCHANGED
  it('WI-0212-10000000_TC-NO-FORBIDDEN-UNCHANGED gives a scope request that names no forbidden path no forbidden property anywhere', async () => {
    const root = await scopeFixture();
    const requested = await state(root, [...REQUEST, '--path', 'tests/pinned.test.ts', '--path', 'tests/other.test.ts']);
    expect(requested.status).toBe(0);
    expect(requested.output.scopeRequest, 'printed request').not.toHaveProperty('forbidden');
    expect(requested.output, 'printed output').not.toHaveProperty('forbidden');
    const file = await itemStateFile(root, 'WI-0009');
    const stored = (file === null ? {} : JSON.parse(file) as { scopeRequest?: Record<string, unknown> }).scopeRequest;
    expect(stored, 'recorded request').toBeDefined();
    expect(stored, 'recorded request').not.toHaveProperty('forbidden');
    const check = await state(root, ['scope-check', '--work-item', 'WI-0009']);
    expect(check.status).toBe(0);
    expect(check.output, 'scope-check output').not.toHaveProperty('forbidden');
    expect(check.output.request, 'scope-check request').not.toHaveProperty('forbidden');
    const { classifyRepository } = await preview();
    const result = classifyRepository(root) as unknown as { start: Array<{ workItemId: string; agent: string; prompt: string }> };
    const entry = result.start.find((item) => item.workItemId === 'WI-0009');
    expect(entry?.agent).toBe('sdlc-scope-request-reviewer');
    expect(entry?.prompt.split('\n').slice(1), 'reviewer prompt lines').toEqual([
      'Primary branch: master',
      'Work item: WI-0009',
      'Stage: scope-request-review',
      'Branch: WI-0009-branch',
      'Task: WI-0009-20000000',
      'Requested by: sdlc-implementer',
      'Requested paths:',
      '- tests/pinned.test.ts',
      '- tests/other.test.ts',
      'Reason: pinned lists fail',
    ]);
  });

  // WI-0209: time limit of this test, sized from its slowest duration in full-suite runs that other full-suite runs
  // overlap (at least 10 times that duration), the approach WI-0104 and WI-0106 use. It runs the state script and the
  // dispatcher in child processes against a fixture repository, and a shared CPU stretches that several times over.
  const SCOPE_RESOLVE_TEST_TIME_LIMIT_MS = 120_000;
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
  }, SCOPE_RESOLVE_TEST_TIME_LIMIT_MS);
});

describe('sdlc-claude-entry scope requests during rework', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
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

const AMEND_CRITERION = 'WI-0009_REQ_001_AC_001';
const AMEND_CASE = 'WI-0009-10000000_TC-ONE';
const AMEND_WORK_ITEM = `${ITEMS}/WI-0009/work-item.json`;
const AMEND_STRATEGY = `${ITEMS}/WI-0009/steps/WI-0009-10000000-test-strategy.yaml`;
const AMEND_CRITERION_WORDING = 'The file list names every file the work item changes, including those a later merge added.';
const AMEND_CASE_WORDING = JSON.stringify({ procedure: { executionMode: 'operational', target: 'the gates' } });
const AMEND_REASON = 'the file list predates a later merge';
const AMEND = ['amend-request', '--work-item', 'WI-0009', '--by', 'sdlc-implementer', '--reason', AMEND_REASON];
const AMEND_BOTH = [...AMEND, '--target', AMEND_CRITERION, '--text', AMEND_CRITERION_WORDING, '--target', AMEND_CASE, '--text', AMEND_CASE_WORDING];

/**
 * The scope fixture plus, on WI-0009's context branch, one acceptance criterion in its work-item.json and a
 * test-strategy record with one test case. WI-0009's implementation task is `active` there.
 */
const amendmentFixture = repositoryTemplate(async () => {
  const root = await scopeFixture();
  const requirements = {
    items: [{
      id: 'WI-0009_REQ_001', name: 'one', description: 'x', reason: 'x',
      acceptanceCriteria: [{ id: AMEND_CRITERION, description: 'The file list names the files the work item changes.' }],
    }],
  };
  const strategy = {
    taskUid: 'WI-0009-10000000', taskType: 'test-strategy',
    task: {
      status: 'defined',
      result: { testCases: [{ id: AMEND_CASE, title: 'gates', type: 'integration', procedure: { executionMode: 'executable', target: 'a test', steps: ['run it'] } }] },
    },
  };
  await commitOn(root, 'WI-0009-branch', {
    [AMEND_WORK_ITEM]: workItem('WI-0009', 'active', { requirements }),
    [AMEND_STRATEGY]: `${JSON.stringify(strategy, null, 2)}\n`,
  }, 'WI-0009 plan records');
  return root;
}, trackTemporaryDirectory);

async function recordedAmendment(root: string): Promise<Record<string, unknown> | undefined> {
  const file = await itemStateFile(root, 'WI-0009');
  return file === null ? undefined : (JSON.parse(file) as { amendment?: Record<string, unknown> }).amendment;
}

/** The classification of `root` with two reviewer slots, so WI-0005's `review` does not take the only one. */
async function classifyWithTwoReviewers(root: string): Promise<{
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly reason?: string }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string; readonly prompt: string }>;
}> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, ...ROUND_LIMITS, caps: { ...DEFAULT_CONFIG.caps, reviewer: 2 } };
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): Awaited<ReturnType<typeof classifyWithTwoReviewers>> };
  return classifyRepository(root, { config });
}

describe('sdlc-claude-entry amendment requests (WI-0214)', () => {
  // SDLC-TEST-CASE: WI-0214-10000000_TC-AMEND-RECORDED
  it('WI-0214-10000000_TC-AMEND-RECORDED records an acceptance-criterion and a test-case amendment and sends the work item to the reviewer in stage amendment-review', async () => {
    const root = await amendmentFixture();
    expect((await classify(root))['WI-0009'].stage).toBe('resume');
    const requested = await state(root, AMEND_BOTH);
    expect(requested.status).toBe(0);
    expect(requested.output.requested).toBe(true);
    const expected = {
      status: 'requested', branch: 'WI-0009-branch', reason: AMEND_REASON, by: 'sdlc-implementer',
      amendments: [
        { target: AMEND_CRITERION, kind: 'acceptance-criterion', path: AMEND_WORK_ITEM, text: AMEND_CRITERION_WORDING },
        { target: AMEND_CASE, kind: 'test-case', path: AMEND_STRATEGY, text: AMEND_CASE_WORDING },
      ],
    };
    expect(requested.output.amendment, 'printed request').toMatchObject(expected);
    expect(await recordedAmendment(root), 'recorded request').toMatchObject(expected);

    const result = await classifyWithTwoReviewers(root);
    expect(result.items.find((item) => item.workItemId === 'WI-0009')?.stage).toBe('amendment-review');
    const entry = result.start.find((item) => item.workItemId === 'WI-0009');
    expect(entry?.agent).toBe('sdlc-reviewer');
    expect(entry?.stage).toBe('amendment-review');
    expect(entry?.prompt.split('\n').slice(1), 'reviewer prompt lines').toEqual([
      'Primary branch: master',
      'Work item: WI-0009',
      'Stage: amendment-review',
      'Branch: WI-0009-branch',
      'Requested by: sdlc-implementer',
      'Amendments:',
      `- ${AMEND_CRITERION}: ${AMEND_CRITERION_WORDING}`,
      `- ${AMEND_CASE}: ${AMEND_CASE_WORDING}`,
      `Reason: ${AMEND_REASON}`,
    ]);
  });

  // SDLC-TEST-CASE: WI-0214-10000000_TC-AMEND-REFUSED
  it('WI-0214-10000000_TC-AMEND-REFUSED refuses an unknown target or bad test-case wording whole, refuses a second open request, and records nothing', async () => {
    const root = await amendmentFixture();
    const criterion = ['--target', AMEND_CRITERION, '--text', AMEND_CRITERION_WORDING];
    const refusals: Array<[string, readonly string[], string]> = [
      ['unknown target beside a valid one', [...criterion, '--target', 'WI-0009_REQ_001_AC_999', '--text', 'x'], 'WI-0009_REQ_001_AC_999'],
      ['only an unknown target', ['--target', 'WI-0009-10000000_TC-NONE', '--text', '{"title":"x"}'], 'WI-0009-10000000_TC-NONE'],
      ['test-case wording that is not JSON', [...criterion, '--target', AMEND_CASE, '--text', 'a new title'], AMEND_CASE],
      ['test-case wording that is not an object', ['--target', AMEND_CASE, '--text', '["a"]'], AMEND_CASE],
      ['an empty acceptance-criterion wording', ['--target', AMEND_CRITERION, '--text', ' '], AMEND_CRITERION],
      ['an empty JSON object for a test case', ['--target', AMEND_CASE, '--text', '{}'], AMEND_CASE],
      ['the same target twice', [...criterion, '--target', AMEND_CRITERION, '--text', 'another wording'], AMEND_CRITERION],
      ['test-case wording that names id', [...criterion, '--target', AMEND_CASE, '--text', '{"id":"WI-0009-10000000_TC-TWO","title":"x"}'], AMEND_CASE],
    ];
    for (const [label, targets, named] of refusals) {
      const refused = await state(root, [...AMEND, ...targets]);
      expect(refused.status, label).toBe(3);
      expect(refused.output.requested, label).toBe(false);
      expect((refused.output.problems as string[]).some((problem) => problem.includes(named)), `${label}: a problem names ${named}`).toBe(true);
      expect(await recordedAmendment(root), `${label}: nothing recorded`).toBeUndefined();
      expect((await classify(root))['WI-0009'].stage, `${label}: stage`).toBe('resume');
    }
    const unequal = await state(root, [...AMEND, ...criterion, '--target', AMEND_CASE]);
    expect(unequal.status, 'unequal --target and --text counts').toBe(1);
    expect(await recordedAmendment(root), 'unequal counts: nothing recorded').toBeUndefined();
    expect((await classify(root))['WI-0009'].stage, 'unequal counts: stage').toBe('resume');

    expect((await state(root, [...AMEND, ...criterion])).status).toBe(0);
    const first = await recordedAmendment(root);
    expect(first).toBeDefined();
    const second = await state(root, [...AMEND, '--target', AMEND_CASE, '--text', '{"title":"other"}']);
    expect(second.status, 'a second request while one is open').toBe(2);
    expect(await recordedAmendment(root), 'the open request is unchanged').toEqual(first);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0214-10000000_TC-AMEND-RESOLVED
  it('WI-0214-10000000_TC-AMEND-RESOLVED returns an approved request to the implementer and sends a rejected one to the user with its question', async () => {
    const root = await amendmentFixture();
    const approve = ['amend-resolve', '--work-item', 'WI-0009', '--decision', 'approved', '--by', 'sdlc-reviewer'];
    expect((await state(root, AMEND_BOTH)).status).toBe(0);
    expect((await state(root, approve)).status).toBe(0);
    const open = async (): Promise<unknown> => ((await state(root, ['status'])).output.items as Record<string, { amendment?: unknown }>)['WI-0009']?.amendment;
    expect(await open(), 'no open request after approval').toBeUndefined();
    expect((await classify(root))['WI-0009'].stage).toBe('resume');
    expect((await state(root, approve)).status, 'nothing open').toBe(1);

    expect((await state(root, AMEND_BOTH)).status).toBe(0);
    const reject = ['amend-resolve', '--work-item', 'WI-0009', '--decision', 'rejected', '--by', 'sdlc-reviewer'];
    expect((await state(root, reject)).status, 'a rejection needs its question').toBe(1);
    expect(await open(), 'the request stays open').toBeDefined();
    expect((await classify(root))['WI-0009'].stage).toBe('amendment-review');
    const question = 'Does the request allow dropping the second file?';
    expect((await state(root, [...reject, '--reason', question])).status).toBe(0);
    expect(await open(), 'closed after the rejection').toBeUndefined();
    const item = (await classifyWithTwoReviewers(root)).items.find((entry) => entry.workItemId === 'WI-0009');
    expect(item?.stage).toBe('needs-user');
    expect(item?.reason).toContain(question);
  });
});

const CONFLICT_REQUIREMENT = 'WI-0009_REQ_001';
const CONFLICT_REQUIREMENT_WORDING = 'The requirement as it reads after the amendment.';
const OTHER_REQUIREMENT = 'WI-0020_REQ_001';
const OTHER_CRITERION = 'WI-0020_REQ_001_AC_001';
const OTHER_WORK_ITEM = `${ITEMS}/WI-0020/work-item.json`;

/**
 * The amendment fixture plus, on the primary branch, complete WI-0020 whose work-item.json holds the requirement
 * Q (WI-0020_REQ_001) and its acceptance criterion QA (WI-0020_REQ_001_AC_001).
 */
const conflictFixture = repositoryTemplate(async () => {
  const root = await amendmentFixture();
  const requirements = {
    items: [{
      id: OTHER_REQUIREMENT, name: 'other', description: 'y', reason: 'y',
      acceptanceCriteria: [{ id: OTHER_CRITERION, description: 'The other criterion.' }],
    }],
  };
  await commitOnPrimary(root, { [OTHER_WORK_ITEM]: workItem('WI-0020', 'complete', { requirements }) }, 'WI-0020 complete');
  return root;
}, trackTemporaryDirectory);

describe('sdlc-claude-entry conflicting amendment requests (WI-0259)', () => {
  // SDLC-TEST-CASE: WI-0259-10000000_TC-CONFLICT-AMEND-RECORDED
  it('WI-0259-10000000_TC-CONFLICT-AMEND-RECORDED records a requirement amendment and the conflicting requirements of another work item, and the amendment-review prompt names them', async () => {
    const root = await conflictFixture();
    const requested = await state(root, [
      ...AMEND, '--target', CONFLICT_REQUIREMENT, '--text', CONFLICT_REQUIREMENT_WORDING, '--target', AMEND_CRITERION, '--text', AMEND_CRITERION_WORDING,
      '--conflicts-with', OTHER_REQUIREMENT, '--conflicts-with', OTHER_CRITERION,
    ]);
    expect(requested.status).toBe(0);
    expect(requested.output.requested).toBe(true);
    const expected = {
      status: 'requested', branch: 'WI-0009-branch', reason: AMEND_REASON, by: 'sdlc-implementer',
      amendments: [
        { target: CONFLICT_REQUIREMENT, kind: 'requirement', path: AMEND_WORK_ITEM, text: CONFLICT_REQUIREMENT_WORDING },
        { target: AMEND_CRITERION, kind: 'acceptance-criterion', path: AMEND_WORK_ITEM, text: AMEND_CRITERION_WORDING },
      ],
      conflictsWith: [OTHER_REQUIREMENT, OTHER_CRITERION],
    };
    expect(requested.output.amendment, 'printed request').toMatchObject(expected);
    expect(await recordedAmendment(root), 'recorded request').toMatchObject(expected);

    const result = await classifyWithTwoReviewers(root);
    expect(result.items.find((item) => item.workItemId === 'WI-0009')?.stage).toBe('amendment-review');
    const entry = result.start.find((item) => item.workItemId === 'WI-0009');
    expect(entry?.agent).toBe('sdlc-reviewer');
    expect(entry?.prompt.split('\n').slice(1), 'reviewer prompt lines').toEqual([
      'Primary branch: master',
      'Work item: WI-0009',
      'Stage: amendment-review',
      'Branch: WI-0009-branch',
      'Requested by: sdlc-implementer',
      'Amendments:',
      `- ${CONFLICT_REQUIREMENT}: ${CONFLICT_REQUIREMENT_WORDING}`,
      `- ${AMEND_CRITERION}: ${AMEND_CRITERION_WORDING}`,
      `Conflicts with: ${OTHER_REQUIREMENT}, ${OTHER_CRITERION}`,
      `Reason: ${AMEND_REASON}`,
    ]);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0259-10000000_TC-CONFLICT-AMEND-REFUSED
  it('WI-0259-10000000_TC-CONFLICT-AMEND-REFUSED refuses a conflicting requirement that does not exist on the primary branch or is the work item\'s own, and records a request without one as before', async () => {
    const root = await conflictFixture();
    const criterion = ['--target', AMEND_CRITERION, '--text', AMEND_CRITERION_WORDING];
    const refusals: Array<[string, readonly string[], string]> = [
      ['one valid and one unknown conflicting requirement', ['--conflicts-with', OTHER_REQUIREMENT, '--conflicts-with', 'WI-0020_REQ_009'], 'WI-0020_REQ_009'],
      ['a conflicting requirement of a work item that has no work-item.json', ['--conflicts-with', 'WI-0098_REQ_001'], 'WI-0098_REQ_001'],
      ['the work item\'s own requirement', ['--conflicts-with', CONFLICT_REQUIREMENT], CONFLICT_REQUIREMENT],
      ['the work item\'s own criterion beside a valid one', ['--conflicts-with', OTHER_CRITERION, '--conflicts-with', AMEND_CRITERION], AMEND_CRITERION],
      ['a value that is no requirement identifier', ['--conflicts-with', 'not-an-id'], 'not-an-id'],
    ];
    for (const [label, conflicts, named] of refusals) {
      const refused = await state(root, [...AMEND, ...criterion, ...conflicts]);
      expect(refused.status, label).toBe(3);
      expect(refused.output.requested, label).toBe(false);
      expect((refused.output.problems as string[]).some((problem) => problem.includes(named)), `${label}: a problem names ${named}`).toBe(true);
      expect(await recordedAmendment(root), `${label}: nothing recorded`).toBeUndefined();
      expect((await classify(root))['WI-0009'].stage, `${label}: stage`).toBe('resume');
    }
    const plain = await state(root, [...AMEND, ...criterion]);
    expect(plain.status, 'a request without --conflicts-with').toBe(0);
    expect((await recordedAmendment(root))?.conflictsWith, 'no conflicting requirements').toEqual([]);
    const { prompt } = (await classifyWithTwoReviewers(root)).start.find((item) => item.workItemId === 'WI-0009')!;
    expect(prompt, 'no Conflicts with line').not.toContain('Conflicts with:');
  }, 60_000);
});

/** WI-0111 FIX-STARTED-REPO: A active with its branch at master, B active without its branch, C planned with its branch at master. */
const STARTED = { active: 'WI-0010', missing: 'WI-0011', planned: 'WI-0012' } as const;

const startedFixture = repositoryTemplate(async () => {
  const root = await fixture();
  await commitOnPrimary(root, {
    [`${ITEMS}/${STARTED.active}/work-item.json`]: workItem(STARTED.active, 'active'),
    [`${ITEMS}/${STARTED.missing}/work-item.json`]: workItem(STARTED.missing, 'active'),
    [`${ITEMS}/${STARTED.planned}/work-item.json`]: workItem(STARTED.planned, 'planned'),
  }, 'started work items');
  // `work-item start` creates the context branch at the start commit on the primary branch.
  await git(root, ['branch', `${STARTED.active}-branch`, 'master']);
  await git(root, ['branch', `${STARTED.planned}-branch`, 'master']);
  return root;
}, trackTemporaryDirectory);

type StartedItem = { readonly workItemId: string; readonly stage: string; readonly branch?: string; readonly reason?: string; readonly claimedBy?: string };

/** Classify with an implementer cap that leaves a slot for every implementer item, whatever the live configuration holds. */
async function classifyStarted(root: string): Promise<{
  item(id: string): StartedItem | undefined; startOf(id: string): { readonly agent: string; readonly stage: string; readonly prompt: string } | undefined;
}> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, ...ROUND_LIMITS, caps: { ...DEFAULT_CONFIG.caps, implementer: 10 } };
  const { classifyRepository } = await preview() as unknown as {
    classifyRepository(root: string, options: unknown): { items: StartedItem[]; start: Array<{ workItemId: string; agent: string; stage: string; prompt: string }> };
  };
  const result = classifyRepository(root, { config });
  return {
    item: (id) => result.items.find((entry) => entry.workItemId === id),
    startOf: (id) => result.start.find((entry) => entry.workItemId === id),
  };
}

describe('sdlc-claude-entry started work items without branch commits (WI-0111)', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0111-10000000_TC-RESUME-UNCLAIMED
  it('WI-0111-10000000_TC-RESUME-UNCLAIMED resumes an active work item whose context branch has no commits when nobody holds its claim', async () => {
    const root = await startedFixture();
    const result = await classifyStarted(root);
    expect(result.item(STARTED.active)).toMatchObject({ stage: 'resume', branch: `${STARTED.active}-branch` });
    expect(result.item(STARTED.active)?.claimedBy).toBeUndefined();
    const entry = result.startOf(STARTED.active);
    expect(entry).toMatchObject({ agent: 'sdlc-implementer', stage: 'resume' });
    expect(entry?.prompt).toContain('Stage: resume');
  });

  // SDLC-TEST-CASE: WI-0111-10000000_TC-IN-PROGRESS-CLAIMED
  it('WI-0111-10000000_TC-IN-PROGRESS-CLAIMED keeps such a work item in progress while an agent holds its claim, and resumes it after the release', async () => {
    const root = await startedFixture();
    const claimed = await state(root, ['claim', '--work-item', STARTED.active, '--stage', 'implement', '--agent', 'sdlc-implementer']);
    expect(claimed.status, 'claim recorded').toBe(0);
    const whileClaimed = await classifyStarted(root);
    expect(whileClaimed.item(STARTED.active)).toMatchObject({ stage: 'in-progress', claimedBy: 'sdlc-implementer' });
    expect(whileClaimed.startOf(STARTED.active), 'no second implementer').toBeUndefined();

    expect((await state(root, ['release', '--work-item', STARTED.active])).status, 'claim released').toBe(0);
    const released = await classifyStarted(root);
    expect(released.item(STARTED.active)).toMatchObject({ stage: 'resume', branch: `${STARTED.active}-branch` });
    expect(released.startOf(STARTED.active)).toMatchObject({ agent: 'sdlc-implementer', stage: 'resume' });
  });

  // SDLC-TEST-CASE: WI-0111-10000000_TC-MISSING-BRANCH
  it('WI-0111-10000000_TC-MISSING-BRANCH reports an active work item whose context branch does not exist for the user, naming the branch', async () => {
    const root = await startedFixture();
    const result = await classifyStarted(root);
    const item = result.item(STARTED.missing);
    expect(item?.stage).toBe('needs-user');
    expect(item?.reason).toContain(`${STARTED.missing}-branch`);
    expect(result.startOf(STARTED.missing), 'not started').toBeUndefined();
  });

  // SDLC-TEST-CASE: WI-0111-10000000_TC-PLANNED-UNCHANGED
  it('WI-0111-10000000_TC-PLANNED-UNCHANGED classifies planned work items as before, including one whose context branch exists without commits', async () => {
    const root = await startedFixture();
    const result = await classifyStarted(root);
    expect(result.item('WI-0002')?.stage).toBe('implement');
    expect(result.item('WI-0003')?.stage).toBe('blocked');
    expect(result.item(STARTED.planned)?.stage).toBe('implement');
    expect(result.startOf(STARTED.planned)).toMatchObject({ agent: 'sdlc-implementer', stage: 'implement' });
  });
});

describe('sdlc-claude-entry re-review after a rebase', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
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

describe('sdlc-claude-entry re-review after a branch is rewritten again', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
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
  const root = await planningRepository();
  return { root, commit: await git(root, ['rev-parse', 'WI-0001-planning~1']) };
}

const planningRepository = repositoryTemplate(async () => {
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
  return root;
}, trackTemporaryDirectory);

async function planningItem(root: string): Promise<PlanningItem> {
  const { classifyRepository } = await preview();
  const result = classifyRepository(root) as unknown as { items: PlanningItem[]; start: PlanningItem[] };
  const item = result.items.find((entry) => entry.workItemId === 'WI-0001');
  const start = result.start.find((entry) => entry.workItemId === 'WI-0001');
  return { ...item!, prompt: start?.prompt };
}

describe('sdlc-claude-entry planning proportion', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0095-10000000_TC-TIER-PROMPTS
  it('WI-0095-10000000_TC-TIER-PROMPTS passes the recorded tier to the strategy reviewer and the revising planner', async () => {
    const { root } = await planningFixture();
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'drafting', '--tier', 'routine'])).status).toBe(0);
    const revise = await planningItem(root);
    expect(revise.stage).toBe('plan-revise');
    expect(revise.prompt).toContain('Tier: routine');
    await git(root, ['switch', '--quiet', 'WI-0001-planning']);
    await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned', { note: 'revised' }));
    await commitAll(root, 'WI-0001: docs(planning): plan (revised)');
    await git(root, ['switch', '--quiet', 'master']);
    const review = await planningItem(root);
    expect(review).toMatchObject({ stage: 'strategy-review', round: 2 });
    expect(review.prompt).toContain('Tier: routine');
  });

  // SDLC-TEST-CASE: WI-0095-10000000_TC-DECLINE-INTEGRATE
  it('WI-0095-10000000_TC-DECLINE-INTEGRATE sends a plan whose current round the planner declined to plan-integrate, with the reason', async () => {
    const { root, commit } = await planningFixture();
    const declined = await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'findings-declined', '--round', '1', '--reason', 'SR-1 asks for edge cases the request does not mention']);
    expect(declined.status).toBe(0);
    expect(declined.output).toMatchObject({ status: 'findings-declined', round: 1 });
    // WI-0251: the base fixture's WI-0007 is an integration that can start, and it takes the integrator slot before
    // any planning merge; land it, so that the planning merge's start entry carries the prompt.
    await land(root, 'WI-0007-branch');
    const item = await planningItem(root);
    expect(item).toMatchObject({ stage: 'plan-integrate', round: 1 });
    expect(item.prompt).toContain(`Commit: ${commit}`);
    expect(item.prompt).toContain('Declined findings: SR-1 asks for edge cases the request does not mention');

    // Drafting again (a planner revising after all) withdraws the decline.
    const drafting = await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'drafting']);
    expect(drafting.output.round).toBeUndefined();
    expect((await planningItem(root)).stage).toBe('plan-revise');
  });

  // SDLC-TEST-CASE: WI-0095-10000000_TC-DECLINE-ROUND-PROMPT
  it('WI-0095-10000000_TC-DECLINE-ROUND-PROMPT tells the revising planner which round to decline', async () => {
    const { root } = await planningFixture();
    const item = await planningItem(root);
    expect(item).toMatchObject({ stage: 'plan-revise', round: 2 });
    expect(item.prompt).toContain('Findings round: 1');
  });

  // SDLC-TEST-CASE: WI-0095-10000000_TC-STRATEGY-LIMIT-FROM-FIXTURE
  it('WI-0095-10000000_TC-STRATEGY-LIMIT-FROM-FIXTURE a strategy-round limit of 1 in the fixture configuration sends the planning item to the user', async () => {
    const { root } = await planningFixture();
    await pinRoundLimits(root, { strategyRounds: 1 });
    const { classifyRepository } = await preview();
    const result = classifyRepository(root) as unknown as { items: PlanningItem[]; start: PlanningItem[] };
    expect(result.items.find((entry) => entry.workItemId === 'WI-0001')).toMatchObject({ stage: 'needs-user', round: 1 });
    expect(result.start.find((entry) => entry.workItemId === 'WI-0001'), 'WI-0001 is not started').toBeUndefined();
  });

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

/** Classify with an explicit configuration (integrator cap 1, the pinned round limits) and look items up by id. */
async function dispatch(root: string): Promise<HoldResult & { item(id: string): HoldItem | undefined; integrators: HoldStart[] }> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, ...ROUND_LIMITS, caps: { ...DEFAULT_CONFIG.caps, integratorPerTarget: 1 } };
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
const rereviewFixture = repositoryTemplate(async () => {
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
}, trackTemporaryDirectory);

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

const HOLD_TIMEOUT = DISPATCH_INTEGRATION_TEST_TIME_LIMIT_MS;

describe('sdlc-claude-entry integrations held during a re-review', () => {
  // SDLC-TEST-CASE: WI-0086-10000000_TC-HOLD-OPEN-REQUEST
  it('WI-0086-10000000_TC-HOLD-OPEN-REQUEST holds an integration sharing a file with a work item waiting for its re-review and names that work item', async () => {
    const root = await rereviewFixture();
    const before = await dispatch(root);
    expect(before.item(X)?.stage, 'X integrates without the re-review').toBe('integrate');

    await requestReReview(root);
    const after = await dispatch(root);
    expect(after.locks.integrator, 'integrator lock is free').toEqual({});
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
    // Re-pinned by WI-0201: X stays held until the re-reviewed W is integrated.
    expect(after.item(X)?.stage, 'X stays held after the accepted re-review').toBe('blocked');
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
    // WI-0251: the unheld integration Y takes the integrator slot before the planning merge, which is not held.
    expect(result.integrators.map((entry) => [entry.workItemId, entry.stage]), 'the unheld integration Y is the integrator entry').toEqual([[Y, 'integrate']]);
  }, HOLD_TIMEOUT);
});

// WI-0201: a work item whose re-review was accepted is integrated before every integration that shares a
// file with it, until it is merged, sent to rework, handed off or flagged.

/** V (WI-0011) changes only src/w-only.ts, a file W changes and X does not. */
const V = 'WI-0011';

/** Records W's re-review request, commits an accepted review on W's branch and clears the request. */
async function acceptAndClearReReview(root: string): Promise<void> {
  await requestReReview(root);
  await commitReview(root, 'accepted');
  expect((await state(root, ['clear', '--work-item', W, '--key', 'rereview'])).status, 'request cleared').toBe(0);
}

/**
 * Like `acceptAndClearReReview` for any work item of FIX-REREVIEW-REPO: the accepting review commit gets
 * the author date `date`, so the acceptance order does not follow the commit order.
 */
async function acceptReReviewAt(root: string, id: string, date: string): Promise<void> {
  const branch = `${id}-branch`;
  const tip = await git(root, ['rev-parse', branch]);
  expect((await state(root, ['rereview', '--work-item', id, '--tip', tip, '--by', 'sdlc-integrator', '--file', 'src/shared.ts'])).status, `${id} request recorded`).toBe(0);
  await git(root, ['switch', '--quiet', branch]);
  await write(root, `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`, task('review', 'complete', { decision: 'accepted' }));
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '--no-verify', '--date', date, '-m', `${id} re-review (accepted)`]);
  await git(root, ['switch', '--quiet', 'master']);
  expect((await state(root, ['clear', '--work-item', id, '--key', 'rereview'])).status, `${id} request cleared`).toBe(0);
}

/** `STATE handoff` reads the brief from standard input, which `state` never closes. */
async function handOff(root: string, id: string): Promise<void> {
  const pending = execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), 'handoff', '--work-item', id, '--reason', 'rebase conflict', '--repository', root], { encoding: 'utf8', env: gitEnvironment });
  pending.child.stdin?.end('Resolve the rebase conflict.\n');
  await pending;
}

/** Adds V to FIX-REREVIEW-REPO: planned on master, complete on its branch, changing src/w-only.ts. */
async function addV(root: string): Promise<void> {
  await commitOnPrimary(root, {
    [`${ITEMS}/${V}/work-item.json`]: workItem(V, 'planned'),
    [`${ITEMS}/${V}/steps/${V}-20000000-implementation.yaml`]: task('implementation', 'planned'),
    [`${ITEMS}/${V}/steps/${V}-30000000-review.yaml`]: task('review', 'planned'),
  }, `${V} planned`);
  await commitOn(root, `${V}-branch`, { [`${ITEMS}/${V}/work-item.json`]: workItem(V, 'complete'), 'src/w-only.ts': `export const owner = "${V}";\n` }, `${V} complete`, 'master');
}

function namingItems(result: { readonly items: readonly HoldItem[] }, id: string): string[] {
  return result.items.filter((entry) => entry.reason?.includes(id)).map((entry) => entry.workItemId);
}

describe('sdlc-claude-entry integrations held after an accepted re-review (WI-0201)', () => {
  // SDLC-TEST-CASE: WI-0201-10000000_TC-HOLD-AFTER-ACCEPT
  it('WI-0201-10000000_TC-HOLD-AFTER-ACCEPT keeps holding a higher-priority integration sharing a file after the re-review is accepted, before and after the request is cleared', async () => {
    const root = await rereviewFixture();
    await commitOnPrimary(root, {
      [`${ITEMS}/${W}/work-item.json`]: workItem(W, 'planned', { priority: 'medium' }),
      [`${ITEMS}/${X}/work-item.json`]: workItem(X, 'planned', { priority: 'high' }),
    }, 'W medium, X high');
    await requestReReview(root);
    await commitReview(root, 'accepted');
    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, W).reReview, 'the request record is present').toBeDefined();
    const present = await dispatch(root);
    expect(present.item(W)?.stage, 'W integrates').toBe('integrate');
    expectHeld(present);

    expect((await state(root, ['clear', '--work-item', W, '--key', 'rereview'])).status, 'request cleared').toBe(0);
    expect(readItemState(root, W).reReview, 'no open request').toBeUndefined();
    const cleared = await dispatch(root);
    expect(cleared.item(W)?.stage, 'W integrates').toBe('integrate');
    expectHeld(cleared);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-HOLD-AFTER-HANDOFF-REREVIEW
  it('WI-0201-10000000_TC-HOLD-AFTER-HANDOFF-REREVIEW holds an integration sharing a file after a re-review that an implementer requested after a handoff is accepted', async () => {
    const root = await rereviewFixture();
    const steps = `${ITEMS}/${W}/steps`;
    await handOff(root, W);
    expect((await dispatch(root)).item(W)?.stage, 'W is handed to an implementer').toBe('rework');
    await commitOn(root, 'WI-0007-branch', { [`${steps}/${W}-20000000-implementation.yaml`]: task('implementation', 'implemented', null, 'handoff resolved') }, `${W} handoff resolved`);
    const tip = await git(root, ['rev-parse', 'WI-0007-branch']);
    expect((await state(root, ['rereview', '--work-item', W, '--tip', tip, '--by', 'sdlc-implementer', '--file', 'src/shared.ts'])).status, 'request recorded').toBe(0);
    expect((await state(root, ['clear', '--work-item', W, '--key', 'handoff'])).status, 'handoff cleared').toBe(0);
    expect((await dispatch(root)).item(W)).toMatchObject({ stage: 'review', reReview: true });

    // The reviewer completes the tasks in the commit that records the accepted re-review.
    await commitOn(root, 'WI-0007-branch', {
      [`${steps}/${W}-30000000-review.yaml`]: task('review', 'complete', { decision: 'accepted' }),
      [`${steps}/${W}-20000000-implementation.yaml`]: task('implementation', 'complete'),
    }, `${W} re-review (accepted), tasks complete`);
    expect((await state(root, ['clear', '--work-item', W, '--key', 'rereview'])).status, 'request cleared').toBe(0);
    const result = await dispatch(root);
    expect(result.item(W)?.stage, 'W integrates').toBe('integrate');
    expectHeld(result);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-RELEASE-MERGED
  it('WI-0201-10000000_TC-RELEASE-MERGED releases the held integration when the re-reviewed work item is merged', async () => {
    const root = await rereviewFixture();
    await acceptAndClearReReview(root);
    expectHeld(await dispatch(root));

    await git(root, ['merge', '--quiet', '--no-ff', '-m', `Merge branch 'WI-0007-branch'`, 'WI-0007-branch']);
    const after = await dispatch(root);
    expect(after.item(W), 'W is no longer listed').toBeUndefined();
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-RELEASE-REWORK
  it('WI-0201-10000000_TC-RELEASE-REWORK releases the held integration when the re-review requests changes, and does not hold again after the reworked work item\'s ordinary review', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    await commitReview(root, 'changes_requested');
    expect((await state(root, ['clear', '--work-item', W, '--key', 'rereview'])).status, 'request cleared').toBe(0);
    const sent = await dispatch(root);
    expect(sent.item(W)?.stage, 'W is sent to rework').toBe('rework');
    expect(sent.item(X)?.stage, 'X integrates').toBe('integrate');

    await commitOn(root, 'WI-0007-branch', { [`${ITEMS}/${W}/steps/${W}-20000000-implementation.yaml`]: task('implementation', 'implemented', null, 'rework') }, `${W} rework`);
    await commitReview(root, 'accepted');
    const reviewed = await dispatch(root);
    expect(reviewed.item(W)?.stage, 'W integrates').toBe('integrate');
    expect(reviewed.item(X)?.stage, 'X is not held').toBe('integrate');
    expect(reviewed.items.filter((entry) => [W, X].includes(entry.workItemId) && entry.stage === 'blocked'), 'neither is blocked').toEqual([]);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-RELEASE-HANDOFF
  it('WI-0201-10000000_TC-RELEASE-HANDOFF releases the held integration when the re-reviewed work item is handed to an implementer', async () => {
    const root = await rereviewFixture();
    await acceptAndClearReReview(root);
    expectHeld(await dispatch(root));

    await handOff(root, W);
    const after = await dispatch(root);
    expect(after.item(W)?.stage, 'W is handed to an implementer').toBe('rework');
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-RELEASE-NEEDS-USER
  it('WI-0201-10000000_TC-RELEASE-NEEDS-USER releases the held integration when the re-reviewed work item is flagged for the user', async () => {
    const root = await rereviewFixture();
    await acceptAndClearReReview(root);
    expectHeld(await dispatch(root));

    expect((await state(root, ['flag', '--work-item', W, '--by', 'sdlc-integrator', '--reason', 'question for the user'])).status, 'flag recorded').toBe(0);
    const after = await dispatch(root);
    expect(after.item(W)?.stage, 'W needs the user').toBe('needs-user');
    expect(after.item(X)?.stage, 'X is released').toBe('integrate');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-FIRST-ACCEPTED-FIRST
  it('WI-0201-10000000_TC-FIRST-ACCEPTED-FIRST integrates the earlier-accepted of two re-reviewed work items sharing a file first, while the later one still holds its own neighbours', async () => {
    const root = await rereviewFixture();
    await addV(root);
    // X (the higher id) is accepted earlier by author date, but its review is committed after W's.
    await acceptReReviewAt(root, W, '2026-06-02T12:00:00Z');
    await acceptReReviewAt(root, X, '2026-06-01T12:00:00Z');
    const result = await dispatch(root);
    expect(result.item(X)?.stage, 'X, accepted first, integrates').toBe('integrate');
    expect(result.item(X)?.reason ?? '', 'X does not wait for W').not.toContain(W);
    expect(result.item(W)?.stage, 'W waits').toBe('blocked');
    expect(result.item(W)?.reason, 'W names X').toContain(X);
    expect(result.start.find((entry) => entry.workItemId === W), 'W is not started').toBeUndefined();
    expect(result.item(V)?.stage, 'V waits').toBe('blocked');
    expect(result.item(V)?.reason, 'V names W').toContain(W);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-EQUAL-ACCEPTANCE-LOWER-ID
  it('WI-0201-10000000_TC-EQUAL-ACCEPTANCE-LOWER-ID integrates the lower id first when two accepted re-reviews sharing a file have the same acceptance date', async () => {
    const root = await rereviewFixture();
    // The higher id's review is committed first, so the commit order would favour it.
    await acceptReReviewAt(root, X, '2026-06-01T12:00:00Z');
    await acceptReReviewAt(root, W, '2026-06-01T12:00:00Z');
    const result = await dispatch(root);
    expect(result.item(W)?.stage, 'the lower id integrates').toBe('integrate');
    expect(result.item(X)?.stage, 'the higher id waits').toBe('blocked');
    expect(result.item(X)?.reason, 'X names W').toContain(W);
    expect(result.start.find((entry) => entry.workItemId === X), 'X is not started').toBeUndefined();
    expect(result.items.filter((entry) => [W, X].includes(entry.workItemId) && entry.stage === 'blocked').map((entry) => entry.workItemId), 'exactly one is blocked').toEqual([X]);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0201-10000000_TC-UNSHARED-AND-PLANNING
  it('WI-0201-10000000_TC-UNSHARED-AND-PLANNING holds nothing without a re-review, and leaves an unrelated integration and a planning merge alone after an accepted re-review', async () => {
    const root = await rereviewFixture();
    await git(root, ['switch', '--quiet', '-c', 'WI-0001-planning']);
    await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned'));
    await commitAll(root, 'WI-0001: docs(planning): plan');
    const commit = await git(root, ['rev-parse', 'HEAD']);
    await write(root, `${ITEMS}/WI-0001/strategy-review/round-1.json`, `${JSON.stringify({ workItemId: 'WI-0001', round: 1, commit, verdict: 'accept', findings: [] })}\n`);
    await commitAll(root, 'WI-0001: docs(planning): strategy review round 1 (accept)');
    await git(root, ['switch', '--quiet', 'master']);

    const before = await dispatch(root);
    for (const id of [W, X, Y]) expect(before.item(id)?.stage, `${id} integrates`).toBe('integrate');
    expect([...namingItems(before, W), ...namingItems(before, X)], 'nothing waits for W or X').toEqual([]);

    await acceptAndClearReReview(root);
    const after = await dispatch(root);
    expect(after.item(Y)?.stage, 'Y integrates').toBe('integrate');
    expect(after.item(Y)?.reason, 'Y keeps its reason').toBe(before.item(Y)?.reason);
    expect(after.item('WI-0001')?.stage, 'the planning merge is not held').toBe('plan-integrate');
    expect(namingItems(after, W), 'only X waits for W').toEqual([X]);
  }, HOLD_TIMEOUT);
});

// WI-0213: once a work item is merged, `STATE clear --key rereview` keeps no re-review tip, so the state file of a
// merged work item with nothing else recorded is removed; before the merge the kept tip stays as WI-0201 reads it.

/** Merges W's branch, whose work-item.json is `complete`, into the primary branch, as the integrator does. */
async function mergeW(root: string): Promise<void> {
  await git(root, ['merge', '--quiet', '--no-ff', '-m', `Merge branch 'WI-0007-branch'`, 'WI-0007-branch']);
}

/** The post-merge `STATE clear --work-item W --key rereview`: its report and W's entry in `STATE status`. */
async function clearAfterMerge(root: string): Promise<{ status: number; state: unknown; path: string; entry: unknown; listed: boolean }> {
  const cleared = await state(root, ['clear', '--work-item', W, '--key', 'rereview']);
  const report = await state(root, ['status']);
  const items = report.output.items as Record<string, unknown>;
  return { status: cleared.status, state: cleared.output.state, path: cleared.output.path as string, entry: items[W], listed: W in items };
}

describe('sdlc-claude-entry the kept re-review tip after a merge (WI-0213)', () => {
  // SDLC-TEST-CASE: WI-0213-10000000_TC-MERGED-STATE-REMOVED
  it('WI-0213-10000000_TC-MERGED-STATE-REMOVED removes the state file of a merged work item whose accepted re-review request was cleared, and status no longer lists it', async () => {
    const root = await rereviewFixture();
    await acceptAndClearReReview(root);
    await mergeW(root);
    const after = await clearAfterMerge(root);
    expect(after.status, 'the clear exits 0').toBe(0);
    expect(after.state, 'the printed state is empty').toEqual({});
    expect(existsSync(after.path), 'W has no state file').toBe(false);
    expect(after.listed, 'status does not list W').toBe(false);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0213-10000000_TC-MERGED-OPEN-REQUEST
  it('WI-0213-10000000_TC-MERGED-OPEN-REQUEST keeps no tip from a re-review request that is still open when the work item is merged', async () => {
    const root = await rereviewFixture();
    await requestReReview(root);
    await commitReview(root, 'accepted');
    await mergeW(root);
    const after = await clearAfterMerge(root);
    expect(after.status, 'the clear exits 0').toBe(0);
    expect(after.state, 'neither reReview nor clearedReReview remains').toEqual({});
    expect(existsSync(after.path), 'W has no state file').toBe(false);
    expect(after.listed, 'status does not list W').toBe(false);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0213-10000000_TC-MERGED-OTHER-STATE-KEPT
  it('WI-0213-10000000_TC-MERGED-OTHER-STATE-KEPT keeps the other recorded state of a merged work item and drops only the re-review tip', async () => {
    const root = await rereviewFixture();
    await acceptAndClearReReview(root);
    await mergeW(root);
    const flagged = await state(root, ['flag', '--work-item', W, '--by', 'sdlc-integrator', '--reason', 'question for the user']);
    expect(flagged.status, 'flag recorded').toBe(0);
    const after = await clearAfterMerge(root);
    expect(after.status, 'the clear exits 0').toBe(0);
    expect(existsSync(after.path), 'W keeps its state file').toBe(true);
    const recorded = JSON.parse(await readFile(after.path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(recorded), 'only needsUser remains').toEqual(['needsUser']);
    expect(recorded.needsUser, 'the flag is unchanged').toEqual(flagged.output);
    expect(after.entry, 'status lists W with that record only').toEqual({ needsUser: flagged.output });
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0213-10000000_TC-UNMERGED-TIP-KEPT
  it('WI-0213-10000000_TC-UNMERGED-TIP-KEPT keeps the tip on a further clear before the merge, also in W\'s own branch checkout, and the WI-0201 hold still holds', async () => {
    const root = await rereviewFixture();
    await commitOnPrimary(root, {
      [`${ITEMS}/${W}/work-item.json`]: workItem(W, 'planned', { priority: 'medium' }),
      [`${ITEMS}/${X}/work-item.json`]: workItem(X, 'planned', { priority: 'high' }),
    }, 'W medium, X high');
    const tip = await git(root, ['rev-parse', 'WI-0007-branch']);
    await acceptAndClearReReview(root);
    // The reviewer clears from W's own worktree, where W's work-item.json is already complete.
    await git(root, ['switch', '--quiet', 'WI-0007-branch']);
    const again = await state(root, ['clear', '--work-item', W, '--key', 'rereview']);
    await git(root, ['switch', '--quiet', 'master']);
    expect(again.status, 'the second clear exits 0').toBe(0);
    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, W).clearedReReview, 'the kept tip is the recorded tip').toMatchObject({ tip });
    const result = await dispatch(root);
    expect(result.item(W)?.stage, 'W integrates').toBe('integrate');
    expectHeld(result);
  }, HOLD_TIMEOUT);
});

interface ReReviewItem extends HoldItem {
  readonly sharedFiles?: readonly string[];
}

/** Classify with the reviewer cap raised, so W gets a reviewer slot although WI-0005 also awaits review. */
async function dispatchWithReviewers(root: string): Promise<{ item?: ReReviewItem; start: ReadonlyArray<HoldStart & { readonly prompt: string }> }> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, ...ROUND_LIMITS, caps: { ...DEFAULT_CONFIG.caps, reviewer: 5 } };
  const { classifyRepository } = await preview() as unknown as {
    classifyRepository(root: string, options: unknown): { items: readonly ReReviewItem[]; start: ReadonlyArray<HoldStart & { readonly prompt: string }> };
  };
  const result = classifyRepository(root, { config });
  return { item: result.items.find((entry) => entry.workItemId === W), start: result.start };
}

describe('sdlc-claude-entry re-review only after a conflicted rebase', () => {
  // SDLC-TEST-CASE: WI-0122-10000000_TC-CLEAN-REBASE-INTEGRATES
  it('WI-0122-10000000_TC-CLEAN-REBASE-INTEGRATES lists a completed work item rebased onto shared changes as integrate when no re-review request is recorded', async () => {
    const root = await rereviewFixture();
    // A file with several lines at W's base, so W and the primary branch can change it in different hunks.
    const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    await write(root, 'src/lines.ts', `${lines.join('\n')}\n`);
    await commitAll(root, 'master adds src/lines.ts');
    await git(root, ['rebase', '--quiet', 'master', 'WI-0007-branch']);
    await write(root, 'src/lines.ts', `${['W', ...lines.slice(1)].join('\n')}\n`);
    await commitAll(root, 'WI-0007 changes src/lines.ts');
    await git(root, ['switch', '--quiet', 'master']);
    await commitReview(root, 'accepted');

    const oldBase = await git(root, ['merge-base', 'master', 'WI-0007-branch']);
    await write(root, 'src/lines.ts', `${[...lines.slice(0, -1), 'master'].join('\n')}\n`);
    await commitAll(root, 'master changes src/lines.ts');
    await git(root, ['rebase', '--quiet', 'master', 'WI-0007-branch']);
    expect(existsSync(join(root, '.git', 'rebase-merge')) || existsSync(join(root, '.git', 'rebase-apply')), 'the rebase did not stop').toBe(false);
    await git(root, ['switch', '--quiet', 'master']);
    expect((await git(root, ['diff', '--name-only', oldBase, 'master'])).split('\n'), 'the primary branch changed the file').toContain('src/lines.ts');
    expect((await git(root, ['diff', '--name-only', 'master...WI-0007-branch'])).split('\n'), 'W changes the file').toContain('src/lines.ts');

    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, W).reReview, 'no re-review request').toBeUndefined();
    const { item } = await dispatchWithReviewers(root);
    expect(item?.stage, 'W integrates').toBe('integrate');
    expect(item?.reReview, 'no re-review').toBeUndefined();
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0122-10000000_TC-CONFLICT-CLASSIFIED
  it('WI-0122-10000000_TC-CONFLICT-CLASSIFIED sends a work item whose rebase stopped on a conflict back to review with a reason naming the conflict', async () => {
    const root = await rereviewFixture();
    await commitReview(root, 'accepted');
    await requestReReview(root);
    const { item, start } = await dispatchWithReviewers(root);
    expect(item?.stage).toBe('review');
    expect(item?.reReview).toBe(true);
    expect(item?.sharedFiles).toEqual(['src/shared.ts']);
    expect(item?.reason, 'the reason names the conflicted rebase').toMatch(/rebase onto the primary branch stopped on a conflict/u);
    const reviewer = start.find((entry) => entry.workItemId === W);
    expect(reviewer?.agent).toBe('sdlc-reviewer');
    expect(reviewer?.prompt).toMatch(/^Re-review: .*src\/shared\.ts$/mu);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0122-10000000_TC-STATE-REREVIEW-USAGE
  it('WI-0122-10000000_TC-STATE-REREVIEW-USAGE describes rereview as recording a conflicted rebase and refuses a request without files, asking for the conflicted rebase\'s files', async () => {
    const script = await readFile(join(scripts, 'sdlc-orchestrator-state.mjs'), 'utf8');
    const usage = /^\/\/ {3}rereview [^\n]*\n((?:\/\/ {4,}[^\n]*\n)*)/mu.exec(script)?.[0] ?? '';
    expect(usage, 'rereview usage entry').not.toBe('');
    expect(usage.replace(/\s*\/\/\s*/gu, ' '), 'records a rebase that stopped on a conflict').toMatch(/rebase [^.]*stopped on a conflict/u);
    expect(usage, 'old description').not.toContain('onto a primary branch that changed these files too');

    const root = await rereviewFixture();
    const tip = await git(root, ['rev-parse', 'WI-0007-branch']);
    const refused = await stateResult(root, ['rereview', '--work-item', W, '--tip', tip, '--by', 'sdlc-integrator']);
    expect(refused.status, 'refused').toBe(1);
    expect(refused.stderr).toContain('every file both the primary branch and the work item changed');
    expect(refused.stderr).toContain('every file whose conflict was resolved');
    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, W).reReview, 'nothing recorded').toBeUndefined();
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

const PRIORITY_TIMEOUT = DISPATCH_TEST_TIME_LIMIT_MS;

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
    // WI-0233: WI-0003 no longer waits on WI-0002, so WI-0002 and WI-0006 are equal in effective priority, unblocks
    // weight and unblocks count, and only their own priority and the stage order decide.
    await commitOnPrimary(root, { [`${ITEMS}/WI-0003/work-item.json`]: workItem('WI-0003', 'planned', { dependsOn: [] }) }, 'WI-0003 without dependencies');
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

// WI-0188: within one priority, the work item whose branch tip has the oldest author date starts first. WI-0251: an
// integration that can start always starts before a planning merge, so the waiting time decides within each of the
// two integrator stages.

const WAITING_TIMEOUT = 120_000;

/** A `git commit --date` value `hours` after the fixed fixture author date. */
function authorDate(hours: number): string {
  return `@${1_767_225_600 + hours * 3600} +0000`;
}

async function commitAt(root: string, message: string, hours: number): Promise<void> {
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '--no-verify', '--date', authorDate(hours), '-m', message]);
}

/** FIX-INTEGRATOR-QUEUE: a repository with one commit on the primary branch and the pinned round limits. */
const queueRepository = repositoryTemplate(async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-waiting-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await pinRoundLimits(root);
  await write(root, 'README.md', '# queue\n');
  await commitAll(root, 'fixture');
  return root;
}, trackTemporaryDirectory);

/** A work item in stage `integrate`: active on the primary branch, complete on its context branch, whose tip is authored at `hours`. */
async function addIntegration(root: string, id: string, hours: number, priority = 'medium'): Promise<void> {
  await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'active', { priority }));
  await commitAll(root, `${id} started`);
  await git(root, ['switch', '--quiet', '-c', `${id}-branch`]);
  await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'complete', { priority }));
  await commitAt(root, `${id} complete`, hours);
  await git(root, ['switch', '--quiet', 'master']);
}

/** A work item in stage `plan-integrate`: requested on the primary branch, accepted on its planning branch, whose tip is authored at `hours`. */
async function addPlanning(root: string, id: string, hours: number, priority = 'medium'): Promise<void> {
  await write(root, `${ITEMS}/${id}/work-item-request.md`, `---\ntitle: ${id} request\npriority: ${priority}\n---\n\nA request.\n`);
  await commitAll(root, `${id}: request`);
  await git(root, ['switch', '--quiet', '-c', `${id}-planning`]);
  await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'planned', { priority }));
  await commitAt(root, `${id}: docs(planning): plan`, hours);
  const commit = await git(root, ['rev-parse', 'HEAD']);
  await write(root, `${ITEMS}/${id}/strategy-review/round-1.json`, `${JSON.stringify({ workItemId: id, round: 1, commit, verdict: 'accept', findings: [] })}\n`);
  await commitAt(root, `${id}: docs(planning): strategy review round 1 (accept)`, hours);
  await git(root, ['switch', '--quiet', 'master']);
}

/** Land a branch as the integrator does: a merge commit on the primary branch. */
async function land(root: string, branch: string): Promise<void> {
  await git(root, ['merge', '--quiet', '--no-ff', '--no-edit', branch]);
}

type Dispatched = Awaited<ReturnType<typeof dispatch>>;

function integratorEntries(result: Dispatched): Array<[string, string]> {
  return result.integrators.map((entry) => [entry.workItemId, entry.stage]);
}

function stagesOf(result: Dispatched, ids: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(ids.map((id) => [id, result.item(id)?.stage]));
}

function listedIn(result: Dispatched, stage: string): string[] {
  return result.items.filter((entry) => entry.stage === stage).map((entry) => entry.workItemId);
}

describe('sdlc-claude-entry integrator start order by waiting time (WI-0188)', () => {
  // SDLC-TEST-CASE: WI-0188-10000000_TC-INTEGRATE-WHILE-PLANS-ARRIVE
  it('WI-0188-10000000_TC-INTEGRATE-WHILE-PLANS-ARRIVE starts integrations while planning merges of the same priority keep arriving, and still starts planning merges', async () => {
    // Tip author dates: I1 < P1 < P2 < I2 < P3 < P4 < P5. Neither the ids nor the order in which the
    // commits are made follow the author dates.
    const [i1, p1, p2, i2] = ['WI-0024', 'WI-0022', 'WI-0021', 'WI-0023'];
    const [p3, p4, p5] = ['WI-0003', 'WI-0002', 'WI-0001'];
    const root = await queueRepository();
    await addIntegration(root, i2, 4);
    await addPlanning(root, p2, 3);
    await addIntegration(root, i1, 1);
    await addPlanning(root, p1, 2);

    const first = await dispatch(root);
    expect(stagesOf(first, [i1, p1, p2, i2]), 'first classification').toEqual({ [i1]: 'integrate', [p1]: 'plan-integrate', [p2]: 'plan-integrate', [i2]: 'integrate' });
    expect(integratorEntries(first), 'the oldest, an integration, starts first').toEqual([[i1, 'integrate']]);
    expect(listedIn(first, 'plan-integrate').length, 'planning merges wait while an integration starts').toBeGreaterThan(0);

    // WI-0251: an integration starts before every planning merge, the older ones and the one that arrives.
    await land(root, `${i1}-branch`);
    await addPlanning(root, p3, 5);
    const second = await dispatch(root);
    expect(stagesOf(second, [i1, p1, p2, i2, p3]), 'second classification: I1 landed and is complete').toEqual({ [i1]: undefined, [p1]: 'plan-integrate', [p2]: 'plan-integrate', [i2]: 'integrate', [p3]: 'plan-integrate' });
    expect(integratorEntries(second), 'the remaining integration starts before the older planning merges and the one that arrived').toEqual([[i2, 'integrate']]);
    expect(listedIn(second, 'plan-integrate').sort(), 'planning merges wait while an integration starts').toEqual([p3, p2, p1]);

    await land(root, `${i2}-branch`);
    await addPlanning(root, p4, 6);
    const third = await dispatch(root);
    expect(stagesOf(third, [i2, p1, p2, p3, p4]), 'third classification: I2 landed and is complete').toEqual({ [i2]: undefined, [p1]: 'plan-integrate', [p2]: 'plan-integrate', [p3]: 'plan-integrate', [p4]: 'plan-integrate' });
    expect(integratorEntries(third), 'no integration waits: the oldest planning merge starts').toEqual([[p1, 'plan-integrate']]);
    expect(listedIn(third, 'integrate'), 'no integration waits').toEqual([]);

    await land(root, `${p1}-planning`);
    await addPlanning(root, p5, 7);
    const fourth = await dispatch(root);
    expect(stagesOf(fourth, [p1, p2, p3, p4, p5]), 'fourth classification').toEqual({ [p1]: 'implement', [p2]: 'plan-integrate', [p3]: 'plan-integrate', [p4]: 'plan-integrate', [p5]: 'plan-integrate' });
    expect(integratorEntries(fourth), 'a second planning merge in a row: the order is by waiting time, not by turns').toEqual([[p2, 'plan-integrate']]);
    expect(listedIn(fourth, 'plan-integrate').sort(), 'the newer planning merges wait').toEqual([p5, p4, p3, p2]);
  }, WAITING_TIMEOUT);

  // SDLC-TEST-CASE: WI-0188-10000000_TC-EQUAL-WAITING-TODAYS-ORDER
  it('WI-0188-10000000_TC-EQUAL-WAITING-TODAYS-ORDER keeps plan-integrate before integrate, then the lower id, when the tip author dates are equal', async () => {
    const root = await queueRepository();
    await addIntegration(root, 'WI-0013', 1);
    await addIntegration(root, 'WI-0011', 1);
    await addPlanning(root, 'WI-0012', 1);

    const first = await dispatch(root);
    expect(stagesOf(first, ['WI-0011', 'WI-0012', 'WI-0013'])).toEqual({ 'WI-0011': 'integrate', 'WI-0012': 'plan-integrate', 'WI-0013': 'integrate' });
    expect(integratorEntries(first), 'equal dates: an integration first (WI-0251), the lower id').toEqual([['WI-0011', 'integrate']]);

    await land(root, 'WI-0012-planning');
    const second = await dispatch(root);
    expect(stagesOf(second, ['WI-0011', 'WI-0012', 'WI-0013'])).toEqual({ 'WI-0011': 'integrate', 'WI-0012': 'implement', 'WI-0013': 'integrate' });
    expect(integratorEntries(second), 'equal dates in one stage: the lower id, though it was made later').toEqual([['WI-0011', 'integrate']]);
  }, WAITING_TIMEOUT);

  // SDLC-TEST-CASE: WI-0188-10000000_TC-PRIORITY-BEFORE-WAITING
  it('WI-0188-10000000_TC-PRIORITY-BEFORE-WAITING starts a newer high-priority work item of either integrator stage before an older medium one of the other', async () => {
    const planningHigh = await queueRepository();
    await addIntegration(planningHigh, 'WI-0011', 1, 'medium');
    await addPlanning(planningHigh, 'WI-0012', 5, 'high');
    const first = await dispatch(planningHigh);
    expect(stagesOf(first, ['WI-0011', 'WI-0012'])).toEqual({ 'WI-0011': 'integrate', 'WI-0012': 'plan-integrate' });
    expect(integratorEntries(first), 'the older medium integration starts before the newer high planning merge (WI-0251)').toEqual([['WI-0011', 'integrate']]);
    expect(first.start.find((entry) => entry.workItemId === 'WI-0012'), 'the newer high planning merge waits').toBeUndefined();

    const integrationHigh = await queueRepository();
    await addPlanning(integrationHigh, 'WI-0011', 1, 'medium');
    await addIntegration(integrationHigh, 'WI-0012', 5, 'high');
    const second = await dispatch(integrationHigh);
    expect(stagesOf(second, ['WI-0011', 'WI-0012'])).toEqual({ 'WI-0011': 'plan-integrate', 'WI-0012': 'integrate' });
    expect(integratorEntries(second), 'the newer high integration starts first').toEqual([['WI-0012', 'integrate']]);
    expect(second.start.find((entry) => entry.workItemId === 'WI-0011'), 'the older medium planning merge waits').toBeUndefined();
  }, WAITING_TIMEOUT);
});

// WI-0232: request drafts in `.claude/.scratch/sdlc-work-item-new/` of the main checkout. The classification
// counts and lists the drafts awaiting approval, the watcher signs that list, and no integrator starts while
// the request filer holds the main-checkout lock.

const DRAFTS = '.claude/.scratch/sdlc-work-item-new';

interface RequestEntry {
  readonly key: string;
  readonly title: string | null;
  readonly priority: string | null;
  readonly requestedBy: string | null;
  readonly path: string;
}

/** A valid draft `<key>.md`: its header and the three body sections. */
function draft(key: string, title: string, priority: string, requestedBy: string): string {
  return [
    '---', `title: ${JSON.stringify(title)}`, `priority: ${priority}`, `requestedBy: ${JSON.stringify(requestedBy)}`, `key: ${key}`, '---', '',
    '## Observed need', '', 'Something is missing.', '', '## Required behavior', '', 'Add it.', '', '## Scope limits', '', 'Nothing else.', '',
  ].join('\n');
}

async function classifyDrafts(root: string): Promise<{ counts: Record<string, number>; requests: RequestEntry[] }> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): { counts: Record<string, number>; requests: RequestEntry[] } };
  const { counts, requests } = classifyRepository(root);
  return { counts, requests };
}

describe('sdlc-claude-entry request drafts (WI-0232)', () => {
  // SDLC-TEST-CASE: WI-0232-10000000_TC-PREVIEW-REQUESTS
  it('WI-0232-10000000_TC-PREVIEW-REQUESTS counts and lists the drafts in requires-approval/ of the main checkout, and only those', async () => {
    const root = await queueRepository();
    const worktree = `${root}-worktree`;
    temporaryDirectories.push(worktree);
    await git(root, ['worktree', 'add', '--quiet', '-b', 'WI-0001-branch', worktree]);

    const empty = await classifyDrafts(root);
    expect(empty.counts['requires-approval'], 'no draft directory: count').toBe(0);
    expect(empty.requests, 'no draft directory: list').toEqual([]);

    await write(root, `${DRAFTS}/requires-approval/b-key.md`, draft('b-key', 'Second request', 'low', 'sdlc-reviewer WI-0007'));
    await write(root, `${DRAFTS}/requires-approval/a-key.md`, draft('a-key', 'First request: with a colon', 'high', 'sdlc-planner WI-0005'));
    for (const state of ['accepted', 'rejected', 'failed']) await write(root, `${DRAFTS}/${state}/${state}-key.md`, draft(`${state}-key`, `${state} request`, 'medium', 'sdlc-steward'));
    const main = await realpath(root);
    const expected: RequestEntry[] = [
      { key: 'a-key', title: 'First request: with a colon', priority: 'high', requestedBy: 'sdlc-planner WI-0005', path: join(main, DRAFTS, 'requires-approval', 'a-key.md') },
      { key: 'b-key', title: 'Second request', priority: 'low', requestedBy: 'sdlc-reviewer WI-0007', path: join(main, DRAFTS, 'requires-approval', 'b-key.md') },
    ];
    for (const [label, directory] of [['main checkout', root], ['linked worktree', worktree]] as const) {
      const report = await classifyDrafts(directory);
      expect(report.counts['requires-approval'], `${label}: count`).toBe(2);
      expect(report.requests, `${label}: list`).toEqual(expected);
    }
  }, WAITING_TIMEOUT);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-WATCH-SIGNATURE-REQUESTS
  it('WI-0232-10000000_TC-WATCH-SIGNATURE-REQUESTS changes the watcher\'s change signature when a draft is added to or removed from requests, and only then', async () => {
    const { actionableSignature } = await import(join(scripts, 'sdlc-dispatch-watch.mjs')) as { actionableSignature(report: unknown): string };
    const entry = (key: string): RequestEntry => ({ key, title: `${key} title`, priority: 'medium', requestedBy: 'sdlc-implementer WI-0001', path: `/repo/${DRAFTS}/requires-approval/${key}.md` });
    const report = { start: [], items: [{ workItemId: 'WI-0001', stage: 'blocked' }], attention: [], requests: [entry('a-key')] };
    const copy = structuredClone(report);
    const added = { ...report, requests: [entry('a-key'), entry('b-key')] };
    const removed = { ...report, requests: [] };
    const signature = actionableSignature(report);
    expect(actionableSignature(copy), 'equal requests and actionable entries').toBe(signature);
    expect(actionableSignature(added), 'a draft added').not.toBe(signature);
    expect(actionableSignature(removed), 'the draft removed').not.toBe(signature);
    expect(actionableSignature(added), 'added and removed differ').not.toBe(actionableSignature(removed));
  });

  // SDLC-TEST-CASE: WI-0232-10000000_TC-HOLD-INTEGRATIONS-FOR-FILER
  it('WI-0232-10000000_TC-HOLD-INTEGRATIONS-FOR-FILER offers neither integrate nor plan-integrate while the filer holds the main-checkout lock, and offers them when the lock is free or held by another owner', async () => {
    const root = await queueRepository();
    await addIntegration(root, 'WI-0001', 1);
    await addPlanning(root, 'WI-0002', 2);

    expect((await state(root, ['lock', '--name', 'main-checkout', '--owner', 'sdlc-request-filer'])).status, 'the filer takes the lock').toBe(0);
    const held = await dispatch(root);
    expect(stagesOf(held, ['WI-0001', 'WI-0002']), 'both keep their stages').toEqual({ 'WI-0001': 'integrate', 'WI-0002': 'plan-integrate' });
    expect(held.start.filter((entry) => entry.stage === 'integrate' || entry.stage === 'plan-integrate'), 'no integrator start').toEqual([]);

    expect((await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-request-filer'])).status).toBe(0);
    expect((await state(root, ['lock', '--name', 'main-checkout', '--owner', 'sdlc-implementer'])).status, 'an implementer takes the lock').toBe(0);
    const other = await dispatch(root);
    expect(integratorEntries(other), 'another owner: the integrator starts as before').toEqual([['WI-0001', 'integrate']]);

    expect((await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-implementer'])).status).toBe(0);
    const free = await dispatch(root);
    expect(integratorEntries(free), 'lock free: the integrator starts as before').toEqual([['WI-0001', 'integrate']]);
  }, WAITING_TIMEOUT);
});

// WI-0091 characterization: the complete classification report and the complete state-command results,
// compared with the values the scripts produced before WI-0091 changed how they read Git
// (WI0091_EXPECTED below). The fixture's temporary root, commit ids and timestamps are replaced by
// placeholders, so the fixture's own values are compared, not values that differ from run to run.

interface StateResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Like `state`, but keeps standard output as text and standard error. */
async function stateResult(repository: string, args: readonly string[]): Promise<StateResult> {
  return runStateCommand([...args, '--repository', repository], gitEnvironment);
}

type Report = Record<string, unknown> & {
  readonly locks: Record<string, unknown>;
  readonly attention: ReadonlyArray<Record<string, unknown>>;
  readonly items: ReadonlyArray<Record<string, unknown>>;
  readonly start: ReadonlyArray<Record<string, unknown>>;
};

interface WI0091Preview {
  classifyRepository(root: string, options: { readonly config: unknown; readonly primary?: string }): Report;
}

async function wi0091Config(change: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { DEFAULT_CONFIG } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: Record<string, unknown> };
  return { ...structuredClone(DEFAULT_CONFIG), ...change };
}

async function wi0091Classify(root: string, config: unknown): Promise<Report> {
  const { classifyRepository } = await preview() as unknown as WI0091Preview;
  return classifyRepository(root, { config });
}

const TIMESTAMP = /[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z/gu;

/**
 * Replaces the temporary root, every branch commit id (by its subject) and every timestamp (numbered in
 * order of first appearance, so equal timestamps stay equal) with a placeholder.
 */
async function fixtureValues(root: string, value: unknown): Promise<unknown> {
  let text = JSON.stringify(value);
  const real = await realpath(root);
  for (const path of [real, root].sort((left, right) => right.length - left.length)) text = text.split(path).join('<root>');
  for (const line of (await git(root, ['log', '--branches', '--format=%H %s'])).split('\n').filter(Boolean)) {
    text = text.split(line.slice(0, 40)).join(`<commit ${line.slice(41)}>`);
  }
  const timestamps: string[] = [];
  const numbered = (time: string): string => {
    if (!timestamps.includes(time)) timestamps.push(time);
    return `<timestamp ${timestamps.indexOf(time) + 1}>`;
  };
  return JSON.parse(text.replace(TIMESTAMP, numbered)) as unknown;
}

/** The report without what the scripts read from the sdlc repository itself (the steward state and lock). */
function withoutSteward(report: Report): Record<string, unknown> {
  const { steward: _steward, locks, attention, start, ...rest } = report;
  const { steward: _lock, ...ownLocks } = locks;
  return {
    ...rest,
    locks: ownLocks,
    attention: attention.filter((entry) => !String(entry.kind).startsWith('steward') && entry.lock !== 'steward'),
    start: start.filter((entry) => entry.stage !== 'steward'),
  };
}

/** The items and start entries of `ids`. */
function entriesOf(report: Report, ids: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(ids.map((id) => [id, {
    item: report.items.find((entry) => entry.workItemId === id) ?? null,
    start: report.start.find((entry) => entry.workItemId === id) ?? null,
  }]));
}

/** A state command's exit status, printed JSON and standard error, with the fixture's values replaced. */
async function stateValues(root: string, result: StateResult): Promise<unknown> {
  const output = result.stdout.trim() ? JSON.parse(result.stdout) as Record<string, unknown> : null;
  if (output && typeof output.locks === 'object' && output.locks !== null) delete (output.locks as Record<string, unknown>).steward;
  return fixtureValues(root, { status: result.status, output, stderr: result.stderr });
}

function expectSame(label: string, actual: unknown): void {
  expect(actual, label).toEqual(WI0091_EXPECTED[label]);
}

async function itemStateFile(root: string, id: string): Promise<string | null> {
  try {
    return await readFile(join(root, '.git', 'sdlc-orchestrator', 'items', `${id}.json`), 'utf8');
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Commits `files` on `branch` (created from `from` when given), then returns to master. */
async function commitOn(root: string, branch: string, files: Record<string, string>, message: string, from?: string): Promise<void> {
  await git(root, from === undefined ? ['switch', '--quiet', branch] : ['switch', '--quiet', '-c', branch, from]);
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await commitAll(root, message);
  await git(root, ['switch', '--quiet', 'master']);
}

const WI0091_TIMEOUT = DISPATCH_TEST_TIME_LIMIT_MS;

describe('WI-0091 unchanged dispatch results', () => {
  // SDLC-TEST-CASE: WI-0091-10000000_TC-REPORT-CONTEXT-BRANCHES
  it('WI-0091-10000000_TC-REPORT-CONTEXT-BRANCHES reports work items on the primary and context branches as before', async () => {
    const root = await fixture();
    expect((await state(root, ['claim', '--work-item', 'WI-0002', '--stage', 'implement', '--agent', 'sdlc-implementer'])).status).toBe(0);
    expect((await state(root, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007'])).status).toBe(0);
    expect((await state(root, ['lock', '--name', 'main-checkout', '--owner', 'sdlc-implementer', '--work-item', 'WI-0002'])).status).toBe(0);
    expectSame('context-branches/base', await fixtureValues(root, withoutSteward(await wi0091Classify(root, await wi0091Config()))));

    // WI-0010: implementation, review (changes requested), implementation, review (changes requested).
    await git(root, ['stash', '--include-untracked', '--quiet']);
    const steps = `${ITEMS}/WI-0010/steps`;
    await write(root, `${ITEMS}/WI-0010/work-item.json`, workItem('WI-0010', 'planned'));
    await write(root, `${steps}/WI-0010-20000000-implementation.yaml`, task('implementation', 'planned'));
    await write(root, `${steps}/WI-0010-30000000-review.yaml`, task('review', 'planned'));
    await commitAll(root, 'WI-0010 planned');
    await commitOn(root, 'WI-0010-branch', { [`${steps}/WI-0010-20000000-implementation.yaml`]: task('implementation', 'implemented') }, 'WI-0010 implemented', 'master');
    await commitOn(root, 'WI-0010-branch', { [`${steps}/WI-0010-30000000-review.yaml`]: task('review', 'reviewed', { decision: 'changes_requested' }) }, 'WI-0010 review round 1');
    await commitOn(root, 'WI-0010-branch', { [`${steps}/WI-0010-20000000-implementation.yaml`]: task('implementation', 'implemented', null, 'round 2') }, 'WI-0010 implemented again');
    const config = await wi0091Config({ reviewRounds: 2 });
    expectSame('context-branches/round-2-review', await fixtureValues(root, entriesOf(await wi0091Classify(root, config), ['WI-0010'])));
    await commitOn(root, 'WI-0010-branch', { [`${steps}/WI-0010-30000000-review.yaml`]: task('review', 'reviewed', { decision: 'Changes Requested' }) }, 'WI-0010 review round 2');
    expectSame('context-branches/round-2-needs-user', await fixtureValues(root, entriesOf(await wi0091Classify(root, config), ['WI-0010'])));
  }, WI0091_TIMEOUT);

  // SDLC-TEST-CASE: WI-0091-10000000_TC-REPORT-REREVIEW
  it('WI-0091-10000000_TC-REPORT-REREVIEW classifies re-reviews from a request and from a merge of the primary branch as before', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    const tip = await git(root, ['rev-parse', 'WI-0007-branch']);
    expect((await state(root, ['rereview', '--work-item', 'WI-0007', '--tip', tip, '--by', 'sdlc-integrator', '--file', 'src/shared.ts', '--file', 'README.md'])).status).toBe(0);

    // WI-0011: reviewed and complete on its branch, then a merge of a primary-branch commit that changed
    // another part of a file the branch also changed.
    const steps = `${ITEMS}/WI-0011/steps`;
    const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    await write(root, 'src/shared.ts', `${lines.join('\n')}\n`);
    await write(root, 'src/master-only.ts', 'master\n');
    await write(root, `${ITEMS}/WI-0011/work-item.json`, workItem('WI-0011', 'planned'));
    await write(root, `${steps}/WI-0011-20000000-implementation.yaml`, task('implementation', 'planned'));
    await write(root, `${steps}/WI-0011-30000000-review.yaml`, task('review', 'planned'));
    await commitAll(root, 'WI-0011 planned');
    await commitOn(root, 'WI-0011-branch', {
      'src/shared.ts': `${['branch', ...lines.slice(1)].join('\n')}\n`,
      'src/branch-only.ts': 'branch\n',
      [`${steps}/WI-0011-20000000-implementation.yaml`]: task('implementation', 'implemented'),
    }, 'WI-0011 implemented', 'master');
    await commitOn(root, 'WI-0011-branch', {
      [`${steps}/WI-0011-30000000-review.yaml`]: task('review', 'complete', { decision: 'accepted' }),
      [`${ITEMS}/WI-0011/work-item.json`]: workItem('WI-0011', 'complete'),
    }, 'WI-0011 reviewed');
    await write(root, 'src/shared.ts', `${[...lines.slice(0, -1), 'master'].join('\n')}\n`);
    await write(root, 'src/master-only.ts', 'master changed\n');
    await commitAll(root, 'master changes shared.ts');
    await git(root, ['switch', '--quiet', 'WI-0011-branch']);
    await git(root, ['merge', '--quiet', '--no-edit', '--no-verify', 'master']);
    await git(root, ['switch', '--quiet', 'master']);

    const report = await wi0091Classify(root, await wi0091Config({ caps: { ...(await wi0091Config()).caps as Record<string, number>, reviewer: 5 } }));
    expectSame('rereview', await fixtureValues(root, entriesOf(report, ['WI-0007', 'WI-0011'])));
  }, WI0091_TIMEOUT);

  // SDLC-TEST-CASE: WI-0091-10000000_TC-REPORT-PLANNING
  it('WI-0091-10000000_TC-REPORT-PLANNING classifies work items on planning branches as before', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    for (const id of ['WI-0012', 'WI-0013', 'WI-0014']) await write(root, `${ITEMS}/${id}/work-item-request.md`, `# ${id} request\n`);
    await commitAll(root, 'written WI-0012 to WI-0014');
    const plan = async (id: string): Promise<string> => {
      await commitOn(root, `${id}-planning`, { [`${ITEMS}/${id}/work-item.json`]: workItem(id, 'planned') }, `${id}: docs(planning): plan`, 'master');
      return git(root, ['rev-parse', `${id}-planning`]);
    };
    await plan('WI-0012');
    for (const [id, verdict] of [['WI-0013', 'revise'], ['WI-0014', 'accept']] as const) {
      const commit = await plan(id);
      const findings = { workItemId: id, round: 1, commit, verdict, findings: [] };
      await commitOn(root, `${id}-planning`, { [`${ITEMS}/${id}/strategy-review/round-1.json`]: `${JSON.stringify(findings)}\n` }, `${id}: strategy review round 1 (${verdict})`);
    }
    const report = await wi0091Classify(root, await wi0091Config());
    expectSame('planning', await fixtureValues(root, entriesOf(report, ['WI-0001', 'WI-0012', 'WI-0013', 'WI-0014'])));
  }, WI0091_TIMEOUT);

  // SDLC-TEST-CASE: WI-0091-10000000_TC-REPORT-UNREADABLE
  it('WI-0091-10000000_TC-REPORT-UNREADABLE classifies records that cannot be read or are not valid JSON as before', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    await write(root, `${ITEMS}/WI-0015/work-item.json`, '{ "workItemId": "WI-0015", ');
    await write(root, `${ITEMS}/WI-0016/work-item.json`, workItem('WI-0016', 'planned', { dependsOn: ['WI-0099'] }));
    await write(root, `${ITEMS}/WI-0017/work-item.json`, workItem('WI-0017', 'planned'));
    await write(root, `${ITEMS}/WI-0018/work-item.json`, workItem('WI-0018', 'active'));
    await commitAll(root, 'unreadable records');
    const scopeRequest = { status: 'requested', task: 'WI-0018-20000000', branch: 'WI-0018-branch', paths: ['src/x.ts'], overlaps: [], reason: 'r', by: 'sdlc-implementer', at: '2026-01-01T00:00:00.000Z' };
    await write(root, '.git/sdlc-orchestrator/items/WI-0018.json', `${JSON.stringify({ scopeRequest }, null, 2)}\n`);
    const report = await wi0091Classify(root, await wi0091Config());
    expectSame('unreadable', await fixtureValues(root, entriesOf(report, ['WI-0015', 'WI-0016', 'WI-0017', 'WI-0018'])));
  }, WI0091_TIMEOUT);

  // SDLC-TEST-CASE: WI-0091-10000000_TC-STATE-COMMITTED-READS
  it('WI-0091-10000000_TC-STATE-COMMITTED-READS gives the same scope-request, scope-check and overlap results, refusals and errors', async () => {
    const root = await scopeFixture();
    // WI-0005 (planned) owns docs/guide.md on its context branch only.
    await commitOn(root, 'WI-0005-branch', { [`${ITEMS}/WI-0005/steps/WI-0005-20000000-implementation.yaml`]: ownedTask('WI-0005', 'implemented', ['docs/guide.md']) }, 'WI-0005 owns docs/guide.md');
    // WI-0001-planning is cut before WI-0019's plan reaches master; WI-0020-planning after it.
    await commitOn(root, 'WI-0001-planning', {
      [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'planned'),
      [`${ITEMS}/WI-0001/steps/WI-0001-20000000-implementation.yaml`]: ownedTask('WI-0001', 'planned', ['src/a.ts', 'docs/plan.md']),
    }, 'WI-0001: docs(planning): plan', 'master');
    await write(root, `${ITEMS}/WI-0019/work-item.json`, workItem('WI-0019', 'planned'));
    await write(root, `${ITEMS}/WI-0019/steps/WI-0019-20000000-implementation.yaml`, ownedTask('WI-0019', 'planned', ['src/a.ts']));
    await commitAll(root, 'WI-0019 planned');
    await commitOn(root, 'WI-0020-planning', {
      [`${ITEMS}/WI-0020/work-item.json`]: workItem('WI-0020', 'planned'),
      [`${ITEMS}/WI-0020/steps/WI-0020-20000000-implementation.yaml`]: ownedTask('WI-0020', 'planned', ['src/a.ts']),
    }, 'WI-0020: docs(planning): plan', 'master');

    const results: Record<string, unknown> = {};
    const refused = await stateResult(root, [...REQUEST, '--path', 'tests/fine.test.ts', '--path', 'secret/key.txt', '--path', 'src/a.ts', '--path', '../outside.ts']);
    results.refused = await stateValues(root, refused);
    results.refusedState = await itemStateFile(root, 'WI-0009');
    const noRecord = await stateResult(root, ['scope-request', '--work-item', 'WI-0001', '--task', 'WI-0001-20000000', '--by', 'sdlc-implementer', '--reason', 'r', '--path', 'src/b.ts']);
    results.noRecord = await stateValues(root, noRecord);
    results.noRecordState = await itemStateFile(root, 'WI-0001');
    const accepted = await stateResult(root, [...REQUEST, '--path', 'tests/pinned.test.ts', '--path', 'docs/guide.md', '--path', 'docs/new.md']);
    results.accepted = await stateValues(root, accepted);
    const recorded = await itemStateFile(root, 'WI-0009');
    results.acceptedState = recorded === null ? null : await fixtureValues(root, JSON.parse(recorded));
    results.check = await stateValues(root, await stateResult(root, ['scope-check', '--work-item', 'WI-0009']));
    results.classified = await fixtureValues(root, entriesOf(await wi0091Classify(root, await wi0091Config()), ['WI-0009']));
    results.overlap = await stateValues(root, await stateResult(root, ['overlap', '--work-item', 'WI-0001']));
    results.noOverlap = await stateValues(root, await stateResult(root, ['overlap', '--work-item', 'WI-0020']));
    results.noPlanningBranch = await stateValues(root, await stateResult(root, ['overlap', '--work-item', 'WI-0002']));
    expect([refused.status, noRecord.status, accepted.status]).toEqual([3, 3, 0]);
    expectSame('committed-reads', results);
  }, WI0091_TIMEOUT);

  // SDLC-TEST-CASE: WI-0091-10000000_TC-STATE-RECORDS
  it('WI-0091-10000000_TC-STATE-RECORDS gives the same claim, lock, status, release and unlock results and state', async () => {
    const root = await fixture();
    const common = join(root, '.git');
    const claimFile = join(common, 'sdlc-orchestrator', 'claims', 'WI-0002.json');
    const lockFile = join(common, 'sdlc-integrator.lock', 'owner.json');
    const claim = ['claim', '--work-item', 'WI-0002', '--stage', 'implement', '--agent', 'sdlc-implementer', '--round', '1'];
    const lock = ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007'];
    const results: Record<string, unknown> = {};
    results.claim = await stateValues(root, await stateResult(root, claim));
    results.claimFile = await exists(claimFile);
    results.claimAgain = await stateValues(root, await stateResult(root, [...claim.slice(0, -4), '--agent', 'other']));
    results.lock = await stateValues(root, await stateResult(root, lock));
    results.lockFile = await exists(lockFile);
    results.lockAgain = await stateValues(root, await stateResult(root, ['lock', '--name', 'integrator', '--owner', 'other']));
    // WI-0099: `status` shows the whole claim file, including the configuration the claim pins, which is read
    // from the live configuration file; it must be what `config --work-item` prints, and is left out of the
    // comparison with the unchanged script.
    const statusResult = await stateResult(root, ['status']);
    const statusOutput = JSON.parse(statusResult.stdout) as { claims: Array<Record<string, unknown>> };
    const pinned = await stateResult(root, ['config', '--work-item', 'WI-0002']);
    expect(statusOutput.claims.map((entry) => entry.config), 'status shows the pinned configuration').toEqual([JSON.parse(pinned.stdout)]);
    const claimsWithoutConfig = statusOutput.claims.map(({ config: _pinned, ...entry }) => entry);
    results.status = await stateValues(root, { ...statusResult, stdout: JSON.stringify({ ...statusOutput, claims: claimsWithoutConfig }) });
    results.release = await stateValues(root, await stateResult(root, ['release', '--work-item', 'WI-0002']));
    results.claimFileAfterRelease = await exists(claimFile);
    results.unlock = await stateValues(root, await stateResult(root, ['unlock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007']));
    results.lockFileAfterUnlock = await exists(join(common, 'sdlc-integrator.lock'));
    expectSame('state-records', results);

    const outside = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-outside-'));
    temporaryDirectories.push(outside);
    const status = await stateResult(outside, ['status']);
    expect(status.status).toBe(1);
    expect(status.stdout).toBe('');
    expectSame('state-records/outside-git', status.stderr.split(outside).join('<outside>'));
    expect(await readdir(outside)).toEqual([]);
  }, WI0091_TIMEOUT);

  // SDLC-TEST-CASE: WI-0091-10000000_TC-FRESH-RESULTS
  it('WI-0091-10000000_TC-FRESH-RESULTS reflects every change made between classifications in one process', async () => {
    const root = await fixture();
    await git(root, ['stash', '--include-untracked', '--quiet']);
    await commitOn(root, 'WI-0001-planning', { [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'planned') }, 'WI-0001: docs(planning): plan', 'master');
    const config = await wi0091Config();
    const stages = async (): Promise<Record<string, unknown>> => {
      const report = await wi0091Classify(root, config);
      return Object.fromEntries(report.items.map((item) => [item.workItemId, `${String(item.stage)}${item.round === undefined ? '' : ` ${String(item.round)}`}`]));
    };
    const first = await stages();
    expect(first).toMatchObject({ 'WI-0001': 'strategy-review 1', 'WI-0003': 'blocked', 'WI-0005': 'review 1' });

    // Primary branch: the dependency completes and unblocks its dependent.
    await write(root, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'complete'));
    await commitAll(root, 'WI-0002 complete');
    const afterPrimary = await stages();
    expect(afterPrimary).toEqual({ ...first, 'WI-0002': undefined, 'WI-0003': 'implement' });

    // Context branch: a review commit moves the item out of review.
    await commitOn(root, 'WI-0005-branch', { [`${ITEMS}/WI-0005/steps/WI-0005-30000000-review.yaml`]: task('review', 'reviewed', { decision: 'changes_requested' }) }, 'WI-0005 review round 1');
    const afterContext = await stages();
    expect(afterContext).toEqual({ ...afterPrimary, 'WI-0005': 'rework 2' });

    // Planning branch: a strategy round that returns revise.
    const commit = await git(root, ['rev-parse', 'WI-0001-planning']);
    const findings = { workItemId: 'WI-0001', round: 1, commit, verdict: 'revise', findings: [] };
    await commitOn(root, 'WI-0001-planning', { [`${ITEMS}/WI-0001/strategy-review/round-1.json`]: `${JSON.stringify(findings)}\n` }, 'WI-0001: strategy review round 1 (revise)');
    const afterPlanning = await stages();
    expect(afterPlanning).toEqual({ ...afterContext, 'WI-0001': 'plan-revise 2' });

    // Orchestrator state: a needs-user flag.
    expect((await state(root, ['flag', '--work-item', 'WI-0003', '--by', 'sdlc-implementer', '--reason', 'question'])).status).toBe(0);
    const afterFlag = await stages();
    expect(afterFlag).toEqual({ ...afterPlanning, 'WI-0003': 'needs-user' });

    // The last report equals the first report of a new process.
    const last = await wi0091Classify(root, config);
    const program = `const { classifyRepository } = await import(${JSON.stringify(pathToFileURL(join(scripts, 'sdlc-dispatch-preview.mjs')).href)});
const [root, config] = process.argv.slice(1);
process.stdout.write(JSON.stringify(classifyRepository(root, { config: JSON.parse(config) })));`;
    const { stdout } = await execFileAsync('node', ['--input-type=module', '-e', program, root, JSON.stringify(config)], { encoding: 'utf8', env: gitEnvironment });
    const fresh = JSON.parse(stdout) as Report;
    expect(JSON.parse(JSON.stringify({ items: last.items, start: last.start }))).toEqual({ items: fresh.items, start: fresh.start });
  }, WI0091_TIMEOUT);
});

const WI0091_EXPECTED: Record<string, unknown> = {
  "context-branches/base": {
    "schema": "https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch-agents/v1",
    "repository": "<root>",
    "primaryBranch": "master",
    "entry": null,
    "caps": {
      "planner": 2,
      "strategyReviewer": 1,
      "implementer": 2,
      "reviewer": 1,
      "scopeRequestReviewer": 1,
      "requestAcceptor": 1,
      "integratorPerTarget": 1,
      "rebaser": 1
    },
    "urgentCaps": {
      "planner": 3,
      "strategyReviewer": 3,
      "implementer": 3,
      "reviewer": 3,
      "scopeRequestReviewer": 3
    },
    "capacity": {
      "planner": {
        "running": 0,
        "caps": 2,
        "urgentCaps": 3,
        "held": []
      },
      "strategyReviewer": {
        "running": 0,
        "caps": 1,
        "urgentCaps": 3,
        "held": []
      },
      "implementer": {
        "running": 1,
        "caps": 2,
        "urgentCaps": 3,
        "held": []
      },
      "reviewer": {
        "running": 0,
        "caps": 1,
        "urgentCaps": 3,
        "held": []
      },
      "scopeRequestReviewer": {
        "running": 0,
        "caps": 1,
        "urgentCaps": 3,
        "held": []
      }
    },
    "claims": [
      {
        "workItemId": "WI-0002",
        "stage": "implement",
        "agent": "sdlc-implementer",
        "entryPid": null,
        "at": "<timestamp 1>",
        "stale": false
      }
    ],
    "counts": {
      "plan": 1,
      "implement": 1,
      "blocked": 1,
      "review": 1,
      "rework": 1,
      "integrate": 1,
      "other": 1,
      "requires-approval": 0,
      "byEffectivePriority": {
        "startable": {
          "urgent": 0,
          "high": 0,
          "medium": 4,
          "low": 0,
          "nit": 0
        },
        "blocked": {
          "urgent": 0,
          "high": 0,
          "medium": 1,
          "low": 0,
          "nit": 0
        }
      }
    },
    "items": [
      {
        "workItemId": "WI-0001",
        "stage": "plan",
        "reason": "work item is written (request only)",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0002",
        "title": "WI-0002 title",
        "stage": "implement",
        "reason": "planned; no dependencies",
        "claimedBy": "sdlc-implementer",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [
          "WI-0003"
        ],
        "unblocksCount": 1,
        "unblocksWeight": 2
      },
      {
        "workItemId": "WI-0003",
        "title": "WI-0003 title",
        "stage": "blocked",
        "reason": "dependencies not complete: WI-0002",
        "dependsOn": [
          "WI-0002"
        ],
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0005",
        "title": "WI-0005 title",
        "branch": "WI-0005-branch",
        "stage": "review",
        "round": 1,
        "reason": "implementation is implemented and not yet reviewed",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0006",
        "title": "WI-0006 title",
        "branch": "WI-0006-branch",
        "stage": "rework",
        "round": 2,
        "record": ".docs/work-items/WI-0006/steps/WI-0006-30000000-review.yaml",
        "reason": "review round 1 requested changes",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0007",
        "title": "WI-0007 title",
        "branch": "WI-0007-branch",
        "stage": "integrate",
        "reason": "work item is complete on its context branch",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0008",
        "title": "WI-0008 title",
        "stage": "other",
        "reason": "status implemented is outside the dispatch lifecycle",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    ],
    "completed": [
      "WI-0004"
    ],
    "requests": [],
    "pauses": [],
    "ask": [],
    "carryOut": [],
    "withdraw": [],
    "questions": [],
    "locks": {
      "integrator": {
        "master": {
          "owner": "sdlc-integrator",
          "workItemId": "WI-0007",
          "repository": "<root>",
          "entryPid": null,
          "at": "<timestamp 2>"
        },
      },
      "mainCheckout": {
        "owner": "sdlc-implementer",
        "workItemId": "WI-0002",
        "repository": "<root>",
        "entryPid": null,
        "at": "<timestamp 3>"
      }
    },
    "attention": [],
    "start": [
      {
        "workItemId": "WI-0005",
        "stage": "review",
        "agent": "sdlc-reviewer",
        "round": 1,
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0005\nStage: review\nRound: 1",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0006",
        "stage": "rework",
        "agent": "sdlc-implementer",
        "round": 2,
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0006\nStage: rework\nRound: 2\nRecord: .docs/work-items/WI-0006/steps/WI-0006-30000000-review.yaml",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      {
        "workItemId": "WI-0001",
        "stage": "plan",
        "agent": "sdlc-planner",
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0001\nStage: plan\nPlanning branch: WI-0001-planning",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    ]
  },
  "context-branches/round-2-review": {
    "WI-0010": {
      "item": {
        "workItemId": "WI-0010",
        "title": "WI-0010 title",
        "branch": "WI-0010-branch",
        "stage": "review",
        "round": 2,
        "reason": "implementation is implemented and not yet reviewed",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    }
  },
  "context-branches/round-2-needs-user": {
    "WI-0010": {
      "item": {
        "workItemId": "WI-0010",
        "title": "WI-0010 title",
        "branch": "WI-0010-branch",
        "stage": "needs-user",
        "round": 2,
        "reason": "review round 2 still requests changes",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    }
  },
  "rereview": {
    "WI-0007": {
      "item": {
        "workItemId": "WI-0007",
        "title": "WI-0007 title",
        "branch": "WI-0007-branch",
        "stage": "review",
        "round": 0,
        "reReview": true,
        "sharedFiles": [
          "README.md",
          "src/shared.ts"
        ],
        "reason": "its rebase onto the primary branch stopped on a conflict after its last review",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": {
        "workItemId": "WI-0007",
        "stage": "review",
        "agent": "sdlc-reviewer",
        "round": 0,
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0007\nStage: review\nRound: 0\nRe-review: the primary branch also changed README.md, src/shared.ts",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    },
    "WI-0011": {
      "item": {
        "workItemId": "WI-0011",
        "title": "WI-0011 title",
        "branch": "WI-0011-branch",
        "stage": "review",
        "round": 1,
        "reReview": true,
        "sharedFiles": [
          "src/shared.ts"
        ],
        "reason": "the primary branch changed files this work item also changed after its last review",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": {
        "workItemId": "WI-0011",
        "stage": "review",
        "agent": "sdlc-reviewer",
        "round": 1,
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0011\nStage: review\nRound: 1\nRe-review: the primary branch also changed src/shared.ts",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    }
  },
  "planning": {
    "WI-0001": {
      "item": {
        "workItemId": "WI-0001",
        "stage": "plan",
        "reason": "work item is written (request only)",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": {
        "workItemId": "WI-0001",
        "stage": "plan",
        "agent": "sdlc-planner",
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0001\nStage: plan\nPlanning branch: WI-0001-planning",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    },
    "WI-0012": {
      "item": {
        "workItemId": "WI-0012",
        "stage": "strategy-review",
        "branch": "WI-0012-planning",
        "round": 1,
        "commit": "<commit WI-0012: docs(planning): plan>",
        "reason": "strategy round 1 awaits review",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": {
        "workItemId": "WI-0012",
        "stage": "strategy-review",
        "agent": "sdlc-strategy-reviewer",
        "round": 1,
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0012\nStage: strategy-review\nRound: 1\nPlanning branch: WI-0012-planning\nCommit: <commit WI-0012: docs(planning): plan>",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    },
    "WI-0013": {
      "item": {
        "workItemId": "WI-0013",
        "stage": "plan-revise",
        "branch": "WI-0013-planning",
        "round": 2,
        "record": ".docs/work-items/WI-0013/strategy-review/round-1.json",
        "reason": "strategy review round 1 returned revise",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": {
        "workItemId": "WI-0013",
        "stage": "plan-revise",
        "agent": "sdlc-planner",
        "round": 2,
        "capacity": "regular",
        "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0013\nStage: plan-revise\nRound: 2\nPlanning branch: WI-0013-planning\nRecord: .docs/work-items/WI-0013/strategy-review/round-1.json\nFindings round: 1",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      }
    },
    "WI-0014": {
      "item": {
        "workItemId": "WI-0014",
        "stage": "plan-integrate",
        "branch": "WI-0014-planning",
        "round": 1,
        "commit": "<commit WI-0014: docs(planning): plan>",
        "reason": "strategy accepted in round 1",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    }
  },
  "unreadable": {
    "WI-0015": {
      "item": {
        "workItemId": "WI-0015",
        "stage": "needs-user",
        "reason": "work-item.json is not valid JSON on the primary branch",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    },
    "WI-0016": {
      "item": {
        "workItemId": "WI-0016",
        "title": "WI-0016 title",
        "stage": "blocked",
        "reason": "dependencies not complete: WI-0099",
        "dependsOn": [
          "WI-0099"
        ],
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    },
    "WI-0017": {
      "item": {
        "workItemId": "WI-0017",
        "title": "WI-0017 title",
        "stage": "implement",
        "reason": "planned; no dependencies",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    },
    "WI-0018": {
      "item": {
        "workItemId": "WI-0018",
        "title": "WI-0018 title",
        "stage": "needs-user",
        "reason": "a scope request is open but the context branch WI-0018-branch does not exist",
        "priority": "medium",
        "effectivePriority": "medium",
        "unblocks": [],
        "unblocksCount": 0,
        "unblocksWeight": 0
      },
      "start": null
    }
  },
  "committed-reads": {
    "refused": {
      "status": 3,
      "output": {
        "requested": false,
        "problems": [
          "src/a.ts is already inside the ownedPaths of WI-0009-20000000",
          "\"../outside.ts\" is not a repository-relative path (no leading /, no .., no wildcards)"
        ],
        "overlaps": [
          {
            "workItemId": "WI-0019",
            "status": "planned",
            "paths": [
              "src/a.ts"
            ]
          }
        ],
        "forbidden": [
          {
            "path": "secret/key.txt",
            "entry": "secret",
            "nonGoal": "no-secrets"
          }
        ]
      },
      "stderr": ""
    },
    "refusedState": null,
    "noRecord": {
      "status": 3,
      "output": {
        "requested": false,
        "problems": [
          "WI-0001 has no valid work-item.json on master"
        ],
        "overlaps": []
      },
      "stderr": ""
    },
    "noRecordState": null,
    "accepted": {
      "status": 0,
      "output": {
        "requested": true,
        "scopeRequest": {
          "status": "requested",
          "task": "WI-0009-20000000",
          "taskPath": ".docs/work-items/WI-0009/steps/WI-0009-20000000-implementation.yaml",
          "branch": "WI-0009-branch",
          "paths": [
            "tests/pinned.test.ts",
            "docs/guide.md",
            "docs/new.md"
          ],
          "overlaps": [
            {
              "workItemId": "WI-0002",
              "status": "planned",
              "paths": [
                "tests/pinned.test.ts"
              ]
            },
            {
              "workItemId": "WI-0005",
              "status": "planned",
              "paths": [
                "docs/guide.md"
              ]
            }
          ],
          "reason": "pinned lists fail",
          "by": "sdlc-implementer",
          "at": "<timestamp 1>"
        }
      },
      "stderr": ""
    },
    "acceptedState": {
      "scopeRequest": {
        "status": "requested",
        "task": "WI-0009-20000000",
        "taskPath": ".docs/work-items/WI-0009/steps/WI-0009-20000000-implementation.yaml",
        "branch": "WI-0009-branch",
        "paths": [
          "tests/pinned.test.ts",
          "docs/guide.md",
          "docs/new.md"
        ],
        "overlaps": [
          {
            "workItemId": "WI-0002",
            "status": "planned",
            "paths": [
              "tests/pinned.test.ts"
            ]
          },
          {
            "workItemId": "WI-0005",
            "status": "planned",
            "paths": [
              "docs/guide.md"
            ]
          }
        ],
        "reason": "pinned lists fail",
        "by": "sdlc-implementer",
        "at": "<timestamp 1>"
      }
    },
    "check": {
      "status": 0,
      "output": {
        "request": {
          "status": "requested",
          "task": "WI-0009-20000000",
          "taskPath": ".docs/work-items/WI-0009/steps/WI-0009-20000000-implementation.yaml",
          "branch": "WI-0009-branch",
          "paths": [
            "tests/pinned.test.ts",
            "docs/guide.md",
            "docs/new.md"
          ],
          "overlaps": [
            {
              "workItemId": "WI-0002",
              "status": "planned",
              "paths": [
                "tests/pinned.test.ts"
              ]
            },
            {
              "workItemId": "WI-0005",
              "status": "planned",
              "paths": [
                "docs/guide.md"
              ]
            }
          ],
          "reason": "pinned lists fail",
          "by": "sdlc-implementer",
          "at": "<timestamp 1>"
        },
        "problems": [],
        "overlaps": [
          {
            "workItemId": "WI-0002",
            "status": "planned",
            "paths": [
              "tests/pinned.test.ts"
            ]
          },
          {
            "workItemId": "WI-0005",
            "status": "planned",
            "paths": [
              "docs/guide.md"
            ]
          }
        ]
      },
      "stderr": ""
    },
    "classified": {
      "WI-0009": {
        "item": {
          "workItemId": "WI-0009",
          "title": "WI-0009 title",
          "branch": "WI-0009-branch",
          "stage": "scope-request-review",
          "scopeRequest": {
            "status": "requested",
            "task": "WI-0009-20000000",
            "taskPath": ".docs/work-items/WI-0009/steps/WI-0009-20000000-implementation.yaml",
            "branch": "WI-0009-branch",
            "paths": [
              "tests/pinned.test.ts",
              "docs/guide.md",
              "docs/new.md"
            ],
            "overlaps": [
              {
                "workItemId": "WI-0002",
                "status": "planned",
                "paths": [
                  "tests/pinned.test.ts"
                ]
              },
              {
                "workItemId": "WI-0005",
                "status": "planned",
                "paths": [
                  "docs/guide.md"
                ]
              }
            ],
            "reason": "pinned lists fail",
            "by": "sdlc-implementer",
            "at": "<timestamp 1>"
          },
          "reason": "sdlc-implementer asks to add 3 path(s) to WI-0009-20000000: pinned lists fail",
          "priority": "medium",
          "effectivePriority": "medium",
          "unblocks": [],
          "unblocksCount": 0,
          "unblocksWeight": 0
        },
        "start": {
          "workItemId": "WI-0009",
          "stage": "scope-request-review",
          "agent": "sdlc-scope-request-reviewer",
          "capacity": "regular",
          "prompt": "Repository: <root>\nPrimary branch: master\nWork item: WI-0009\nStage: scope-request-review\nBranch: WI-0009-branch\nTask: WI-0009-20000000\nRequested by: sdlc-implementer\nRequested paths:\n- tests/pinned.test.ts\n- docs/guide.md\n- docs/new.md\nReason: pinned lists fail",
          "priority": "medium",
          "effectivePriority": "medium",
          "unblocks": [],
          "unblocksCount": 0,
          "unblocksWeight": 0
        }
      }
    },
    "overlap": {
      "status": 3,
      "output": {
        "base": "<commit scope fixture>",
        "ownedPaths": [
          "src/a.ts",
          "docs/plan.md"
        ],
        "overlaps": [
          {
            "workItemId": "WI-0019",
            "paths": [
              "src/a.ts"
            ]
          }
        ]
      },
      "stderr": ""
    },
    "noOverlap": {
      "status": 0,
      "output": {
        "base": "<commit WI-0019 planned>",
        "ownedPaths": [
          "src/a.ts"
        ],
        "overlaps": []
      },
      "stderr": ""
    },
    "noPlanningBranch": {
      "status": 1,
      "output": {
        "base": null,
        "overlaps": [],
        "error": "no merge base between the primary branch and the planning branch"
      },
      "stderr": ""
    }
  },
  "state-records": {
    "claim": {
      "status": 0,
      "output": {
        "claimed": true,
        "claim": {
          "workItemId": "WI-0002",
          "stage": "implement",
          "agent": "sdlc-implementer",
          "round": 1,
          "entryPid": null,
          "at": "<timestamp 1>"
        }
      },
      "stderr": ""
    },
    "claimFile": true,
    "claimAgain": {
      "status": 2,
      "output": {
        "claimed": false,
        "heldBy": {
          "workItemId": "WI-0002",
          "stage": "implement",
          "agent": "sdlc-implementer",
          "round": 1,
          "entryPid": null,
          "at": "<timestamp 1>"
        }
      },
      "stderr": ""
    },
    "lock": {
      "status": 0,
      "output": {
        "acquired": true,
        "owner": {
          "owner": "sdlc-integrator",
          "workItemId": "WI-0007",
          "repository": "<root>",
          "entryPid": null,
          "at": "<timestamp 1>"
        }
      },
      "stderr": ""
    },
    "lockFile": true,
    "lockAgain": {
      "status": 2,
      "output": {
        "acquired": false,
        "owner": {
          "owner": "sdlc-integrator",
          "workItemId": "WI-0007",
          "repository": "<root>",
          "entryPid": null,
          "at": "<timestamp 1>"
        }
      },
      "stderr": ""
    },
    "status": {
      "status": 0,
      "output": {
        "repository": "<root>",
        "entry": null,
        "claims": [
          {
            "workItemId": "WI-0002",
            "stage": "implement",
            "agent": "sdlc-implementer",
            "round": 1,
            "entryPid": null,
            "at": "<timestamp 1>"
          }
        ],
        "locks": {
          "integrator": {
            "master": {
              "owner": "sdlc-integrator",
              "workItemId": "WI-0007",
              "repository": "<root>",
              "entryPid": null,
              "at": "<timestamp 2>"
            },
          },
          "main-checkout": null
        },
        "items": {}
      },
      "stderr": ""
    },
    "release": {
      "status": 0,
      "output": {
        "released": true,
        "claim": {
          "workItemId": "WI-0002",
          "stage": "implement",
          "agent": "sdlc-implementer",
          "round": 1,
          "entryPid": null,
          "at": "<timestamp 1>"
        }
      },
      "stderr": ""
    },
    "claimFileAfterRelease": false,
    "unlock": {
      "status": 0,
      "output": {
        "released": true
      },
      "stderr": ""
    },
    "lockFileAfterUnlock": false
  },
  "state-records/outside-git": "sdlc-orchestrator-state: not inside a Git repository: <outside>\n"
};

/** One model turn of a fixture transcript: its message id and usage, written as one entry per content block. */
interface FixtureTurn {
  readonly id: string;
  readonly input: number;
  readonly creation: number;
  readonly read: number;
  readonly output: number;
  readonly blocks?: ReadonlyArray<Record<string, unknown>>;
}

/** A fixture subagent transcript and its meta file, in Claude Code's project-directory layout. */
interface FixtureRun {
  readonly id: string;
  readonly agentType: string;
  readonly finished: boolean;
  /** The prompt: the sdlc header lines and anything after them. */
  readonly prompt: readonly string[];
  readonly turns: readonly FixtureTurn[];
  readonly start: string;
  readonly session?: string;
  readonly model?: string;
  readonly description?: string;
  /** Entries written after the generated ones. */
  readonly extra?: ReadonlyArray<Record<string, unknown>>;
}

interface UsageTotals {
  readonly runs?: number;
  readonly durationMs: number;
  readonly turns: number;
  readonly outputTokens: number;
  readonly inputTokens: { readonly uncached: number; readonly cacheCreation: number; readonly cacheRead: number };
}

interface UsageRecord extends UsageTotals {
  readonly agentId: string;
  readonly workItemId: string | null;
  readonly task: string | null;
  readonly stage: string | null;
  readonly round: number | null;
  readonly agent: string;
  readonly model: string | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly finished: boolean;
}

interface UsageReport {
  readonly repository: string;
  readonly runs: readonly UsageRecord[];
  readonly byAgent: Record<string, UsageTotals>;
  readonly byStage: Record<string, UsageTotals>;
  readonly byWorkItem: Record<string, UsageTotals & { readonly tier: string | null }>;
}

interface UsageRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly report?: UsageReport;
}

const RECORD_FIELDS = [
  'agentId', 'workItemId', 'task', 'stage', 'round', 'agent', 'model', 'startedAt', 'endedAt', 'durationMs', 'finished', 'turns',
  'outputTokens', 'inputTokens',
];
const USAGE_TIMEOUT = DISPATCH_TEST_TIME_LIMIT_MS;
const TURN_SPACING_MS = 10_000;

function at(start: string, offsetMs: number): string {
  return new Date(Date.parse(start) + offsetMs).toISOString();
}

/** The `usage` command of the state script, with its stderr and an optional environment (HOME). */
async function usage(root: string, args: readonly string[], env: Record<string, string> = {}): Promise<UsageRun> {
  const result = await runStateCommand(['usage', ...args, '--repository', root], { ...gitEnvironment, ...env });
  return result.status === 0 ? { ...result, report: JSON.parse(result.stdout) as UsageReport } : result;
}

/** FIX-USAGE-REPO: a temporary Git repository with one commit; its path as Git reports it. */
async function usageRepository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-usage-repo-'));
  temporaryDirectories.push(directory);
  await git(directory, ['init', '--quiet', '--initial-branch=master']);
  await git(directory, ['commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'fixture']);
  return git(directory, ['rev-parse', '--show-toplevel']);
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

/** The sdlc prompt header the dispatcher builds. */
function header(root: string, lines: readonly string[]): string[] {
  return [`Repository: ${root}`, 'Primary branch: master', ...lines];
}

/**
 * The transcript entries of a run: the prompt at `start`, then for turn i (from 1) its entries at
 * start + i * 10 s and a tool result 5 s later; then `extra`. The last generated entry is the last tool result.
 */
function entries(run: FixtureRun): Array<Record<string, unknown>> {
  const list: Array<Record<string, unknown>> = [
    { type: 'user', timestamp: run.start, message: { role: 'user', content: run.prompt.join('\n') } },
  ];
  run.turns.forEach((turn, index) => {
    const timestamp = at(run.start, (index + 1) * TURN_SPACING_MS);
    const usageNumbers = { input_tokens: turn.input, cache_creation_input_tokens: turn.creation, cache_read_input_tokens: turn.read, output_tokens: turn.output };
    for (const block of turn.blocks ?? [{ type: 'text', text: 'working' }]) {
      list.push({ type: 'assistant', timestamp, message: { id: turn.id, role: 'assistant', model: run.model ?? 'claude-sonnet-5-5', content: [block], usage: usageNumbers } });
    }
    list.push({
      type: 'user', timestamp: at(timestamp, 5_000),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${turn.id}`, content: 'done' }] },
    });
  });
  return [...list, ...(run.extra ?? [])];
}

/** FIX-TRANSCRIPTS: write `<directory>/<session>/subagents/agent-<id>.jsonl` and its meta file. */
async function writeRun(directory: string, run: FixtureRun): Promise<void> {
  const subagents = join(directory, run.session ?? 'session-1', 'subagents');
  await mkdir(subagents, { recursive: true });
  await writeFile(join(subagents, `agent-${run.id}.jsonl`), entries(run).map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  const meta = { agentType: run.agentType, description: run.description ?? `${run.agentType} run`, ...(run.finished ? { finished: true } : {}) };
  await writeFile(join(subagents, `agent-${run.id}.meta.json`), `${JSON.stringify(meta)}\n`);
}

/** What a generated run sums to, computed from its fixture, not from the command. */
function expectedTotals(runs: readonly FixtureRun[]): UsageTotals {
  const sum = (pick: (turn: FixtureTurn) => number): number => runs.reduce((total, run) => total + run.turns.reduce((part, turn) => part + pick(turn), 0), 0);
  return {
    runs: runs.length,
    durationMs: runs.reduce((total, run) => total + run.turns.length * TURN_SPACING_MS + 5_000, 0),
    turns: runs.reduce((total, run) => total + run.turns.length, 0),
    outputTokens: sum((turn) => turn.output),
    inputTokens: { uncached: sum((turn) => turn.input), cacheCreation: sum((turn) => turn.creation), cacheRead: sum((turn) => turn.read) },
  };
}

/** Every file under `directory`, relative path to content (base64), for before-and-after comparison. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  if (!existsSync(directory)) return files;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(directory, path)] = (await readFile(path)).toString('base64');
  }
  return files;
}

function turn(id: string, input: number, creation: number, read: number, output: number): FixtureTurn {
  return { id, input, creation, read, output };
}

describe('sdlc-orchestrator-state usage', () => {
  // SDLC-TEST-CASE: WI-0096-10000000_TC-RUN-RECORD
  it('WI-0096-10000000_TC-RUN-RECORD reports one record per finished dispatched run with every requested field', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-usage-transcripts-');
    const start = '2026-11-28T10:00:00.000Z';
    // One turn written as two entries sharing a message id and usage; a <synthetic> entry before the
    // first turn; a later entry an hour after the last model turn; an entry without a timestamp.
    await writeRun(transcripts, {
      id: 'aplanner01', agentType: 'sdlc-planner', finished: true, model: 'claude-opus-5-5', start,
      prompt: header(root, ['Work item: WI-0001', 'Stage: plan-revise', 'Round: 2', 'Planning branch: WI-0001-planning']),
      turns: [
        { ...turn('msg_planner_1', 3, 1_000, 20_000, 300), blocks: [{ type: 'thinking', thinking: 'plan' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
        turn('msg_planner_2', 5, 200, 21_000, 450),
      ],
      extra: [
        { type: 'assistant', timestamp: at(start, 25_000), message: { id: 'synthetic-1', role: 'assistant', model: '<synthetic>', content: [], usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } },
        { type: 'attachment', timestamp: at(start, 20_000 + 3_600_000) },
        { type: 'api-request-blob' },
      ],
    });
    await writeRun(transcripts, {
      id: 'ascope01', agentType: 'sdlc-scope-request-reviewer', finished: true, session: 'session-2', start: '2026-11-28T12:00:00.000Z',
      prompt: header(root, ['Work item: WI-0002', 'Stage: scope-request-review', 'Branch: WI-0002-branch', 'Task: WI-0002-20000000', 'Requested by: sdlc-implementer']),
      turns: [turn('msg_scope_1', 7, 30, 400, 60)],
    });

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    const runs = result.report!.runs;
    expect(runs).toHaveLength(2);
    for (const record of runs) expect(Object.keys(record).sort()).toEqual([...RECORD_FIELDS].sort());
    expect(runs.find((record) => record.agentId === 'aplanner01')).toStrictEqual({
      agentId: 'aplanner01', workItemId: 'WI-0001', task: null, stage: 'plan-revise', round: 2, agent: 'sdlc-planner', model: 'claude-opus-5-5',
      startedAt: start, endedAt: '2026-11-28T11:00:20.000Z', durationMs: 3_620_000, finished: true, turns: 2, outputTokens: 750,
      inputTokens: { uncached: 8, cacheCreation: 1_200, cacheRead: 41_000 },
    });
    expect(runs.find((record) => record.agentId === 'ascope01')).toStrictEqual({
      agentId: 'ascope01', workItemId: 'WI-0002', task: 'WI-0002-20000000', stage: 'scope-request-review', round: null,
      agent: 'sdlc-scope-request-reviewer', model: 'claude-sonnet-5-5', startedAt: '2026-11-28T12:00:00.000Z', endedAt: '2026-11-28T12:00:15.000Z',
      durationMs: 15_000, finished: true, turns: 1, outputTokens: 60, inputTokens: { uncached: 7, cacheCreation: 30, cacheRead: 400 },
    });
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-NOT-DISPATCHED
  it('WI-0096-10000000_TC-NOT-DISPATCHED reports no record for other agents and for other repositories', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-usage-transcripts-');
    const start = '2026-11-28T10:00:00.000Z';
    await writeRun(transcripts, {
      id: 'aimpl01', agentType: 'sdlc-implementer', finished: true, start,
      prompt: header(root, ['Work item: WI-0001', 'Stage: implement']), turns: [turn('msg_impl_1', 1, 2, 3, 4)],
    });
    await writeRun(transcripts, {
      id: 'ageneral01', agentType: 'general-purpose', finished: true, start,
      prompt: header(root, ['Work item: WI-0001', 'Stage: implement']), turns: [turn('msg_general_1', 10, 20, 30, 40)],
    });
    await writeRun(transcripts, {
      id: 'aother01', agentType: 'sdlc-reviewer', finished: true, start, session: 'session-2',
      prompt: [`Repository: ${root}-other`, 'Primary branch: master', 'Work item: WI-0001', 'Stage: review', 'Round: 1'],
      turns: [turn('msg_other_1', 100, 200, 300, 400)],
    });

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    const report = result.report!;
    expect(report.runs.map((record) => record.agentId)).toEqual(['aimpl01']);
    expect(Object.keys(report.byAgent)).toEqual(['sdlc-implementer']);
    expect(report.byWorkItem['WI-0001']).toMatchObject({ runs: 1, turns: 1, outputTokens: 4 });
    expect(result.stdout).not.toContain('ageneral01');
    expect(result.stdout).not.toContain('aother01');
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-CUT-OFF
  it('WI-0096-10000000_TC-CUT-OFF reports a transcript not marked finished as unfinished with the usage of its turns', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-usage-transcripts-');
    const run: FixtureRun = {
      id: 'acut01', agentType: 'sdlc-implementer', finished: false, start: '2026-11-29T00:00:00.000Z',
      prompt: header(root, ['Work item: WI-0003', 'Stage: implement']),
      turns: [turn('msg_cut_1', 1, 100, 1_000, 10), turn('msg_cut_2', 2, 200, 2_000, 20), turn('msg_cut_3', 4, 400, 4_000, 40)],
    };
    await writeRun(transcripts, run);

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    const report = result.report!;
    expect(report.runs).toHaveLength(1);
    // The last entry is the tool result of the third turn: 3 * 10 s + 5 s after the prompt.
    expect(report.runs[0]).toMatchObject({
      agentId: 'acut01', finished: false, turns: 3, outputTokens: 70, inputTokens: { uncached: 7, cacheCreation: 700, cacheRead: 7_000 },
      startedAt: '2026-11-29T00:00:00.000Z', endedAt: '2026-11-29T00:00:35.000Z', durationMs: 35_000,
    });
    const { runs: _runs, ...totals } = expectedTotals([run]);
    expect(report.byAgent['sdlc-implementer']).toEqual({ runs: 1, ...totals });
    expect(report.byWorkItem['WI-0003']).toEqual({ runs: 1, ...totals, tier: null });
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-SUMS-AND-TIER
  it('WI-0096-10000000_TC-SUMS-AND-TIER sums runs per agent, stage and work item, with the tier from the event log', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-usage-transcripts-');
    const planner1: FixtureRun = {
      id: 'aplan1', agentType: 'sdlc-planner', finished: true, start: '2026-11-28T10:00:00.000Z',
      prompt: header(root, ['Work item: WI-0001', 'Stage: plan']), turns: [turn('m_p1_1', 1, 10, 100, 1_000), turn('m_p1_2', 2, 20, 200, 2_000)],
    };
    const planner2: FixtureRun = {
      id: 'aplan2', agentType: 'sdlc-planner', finished: true, start: '2026-11-28T11:00:00.000Z',
      prompt: header(root, ['Work item: WI-0001', 'Stage: plan-revise', 'Round: 2']), turns: [turn('m_p2_1', 4, 40, 400, 4_000)],
    };
    const strategy: FixtureRun = {
      id: 'astrat1', agentType: 'sdlc-strategy-reviewer', finished: true, start: '2026-11-28T10:30:00.000Z',
      prompt: header(root, ['Work item: WI-0001', 'Stage: strategy-review', 'Round: 1']),
      turns: [turn('m_s_1', 8, 80, 800, 8_000), turn('m_s_2', 16, 160, 1_600, 16_000), turn('m_s_3', 32, 320, 3_200, 32_000)],
    };
    const implementer: FixtureRun = {
      id: 'aimpl1', agentType: 'sdlc-implementer', finished: true, start: '2026-11-28T12:00:00.000Z', session: 'session-2',
      prompt: header(root, ['Work item: WI-0002', 'Stage: implement']), turns: [turn('m_i_1', 64, 640, 6_400, 64_000)],
    };
    const steward: FixtureRun = {
      id: 'astew1', agentType: 'sdlc-steward', finished: true, start: '2026-11-28T13:00:00.000Z', session: 'session-2',
      prompt: header(root, ['Stage: steward', 'Completed since the last review: WI-0001']), turns: [turn('m_w_1', 128, 1_280, 12_800, 128_000), turn('m_w_2', 256, 2_560, 25_600, 256_000)],
    };
    for (const run of [planner1, planner2, strategy, implementer, steward]) await writeRun(transcripts, run);
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'drafting', '--tier', 'high'])).status).toBe(0);
    expect((await state(root, ['clear', '--work-item', 'WI-0001', '--key', 'planning'])).status).toBe(0);
    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, 'WI-0001').planning, 'item state has no planning entry').toBeUndefined();

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    const report = result.report!;
    expect(report.repository).toBe(root);
    expect(report.runs.map((record) => record.agentId).sort()).toEqual(['aimpl1', 'aplan1', 'aplan2', 'astew1', 'astrat1']);
    expect(report.byAgent).toEqual({
      'sdlc-planner': expectedTotals([planner1, planner2]),
      'sdlc-strategy-reviewer': expectedTotals([strategy]),
      'sdlc-implementer': expectedTotals([implementer]),
      'sdlc-steward': expectedTotals([steward]),
    });
    expect(report.byStage).toEqual({
      plan: expectedTotals([planner1]),
      'plan-revise': expectedTotals([planner2]),
      'strategy-review': expectedTotals([strategy]),
      implement: expectedTotals([implementer]),
      steward: expectedTotals([steward]),
    });
    expect(report.byWorkItem).toEqual({
      'WI-0001': { ...expectedTotals([planner1, planner2, strategy]), tier: 'high' },
      'WI-0002': { ...expectedTotals([implementer]), tier: null },
    });
    expect(report.runs.find((record) => record.agentId === 'astew1')).toMatchObject({ workItemId: null, stage: 'steward', agent: 'sdlc-steward' });
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-READ-ONLY
  it('WI-0096-10000000_TC-READ-ONLY changes no file in the orchestrator state directory or the transcripts directory', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-usage-transcripts-');
    await writeRun(transcripts, {
      id: 'adone01', agentType: 'sdlc-reviewer', finished: true, start: '2026-11-28T10:00:00.000Z',
      prompt: header(root, ['Work item: WI-0001', 'Stage: review', 'Round: 1']), turns: [turn('m_r_1', 1, 2, 3, 4)],
    });
    await writeRun(transcripts, {
      id: 'aopen01', agentType: 'sdlc-implementer', finished: false, start: '2026-11-28T11:00:00.000Z',
      prompt: header(root, ['Work item: WI-0001', 'Stage: rework', 'Round: 2']), turns: [turn('m_o_1', 5, 6, 7, 8)],
    });
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'drafting', '--tier', 'routine'])).status).toBe(0);
    expect((await state(root, ['claim', '--work-item', 'WI-0001', '--stage', 'rework', '--agent', 'sdlc-implementer'])).status).toBe(0);
    const stateDirectory = join(root, '.git', 'sdlc-orchestrator');
    const stateBefore = await snapshot(stateDirectory);
    const transcriptsBefore = await snapshot(transcripts);
    expect(Object.keys(stateBefore).sort()).toEqual(['claims/WI-0001.json', 'events.jsonl', 'items/WI-0001.json']);

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.report!.runs).toHaveLength(2);
    expect(await snapshot(stateDirectory)).toEqual(stateBefore);
    expect(await snapshot(transcripts)).toEqual(transcriptsBefore);
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-DEFAULT-LOCATION
  it('WI-0096-10000000_TC-DEFAULT-LOCATION reads the main working tree\'s Claude Code project directory from the main and a linked worktree', async () => {
    const root = await usageRepository();
    const home = await temporaryDirectory('sdlc-usage-home-');
    const transcripts = join(home, '.claude', 'projects', root.replace(/[^A-Za-z0-9]/gu, '-'));
    await writeRun(transcripts, {
      id: 'aplanhome', agentType: 'sdlc-planner', finished: true, start: '2026-11-28T10:00:00.000Z',
      prompt: header(root, ['Work item: WI-0001', 'Stage: plan']), turns: [turn('m_h_1', 1, 2, 3, 4)],
    });
    const linkedParent = await temporaryDirectory('sdlc-usage-linked-');
    const linked = join(linkedParent, 'linked');
    await git(root, ['worktree', 'add', '--quiet', '-b', 'linked', linked]);

    const fromMain = await usage(root, [], { HOME: home });
    const fromLinked = await usage(linked, [], { HOME: home });
    expect(fromMain.status, fromMain.stderr).toBe(0);
    expect(fromLinked.status, fromLinked.stderr).toBe(0);
    expect(fromMain.report!.repository).toBe(root);
    expect(fromLinked.report!.repository).toBe(root);
    expect(fromMain.report!.runs.map((record) => record.agentId)).toEqual(['aplanhome']);
    expect(fromLinked.report!.runs).toStrictEqual(fromMain.report!.runs);
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-MISSING-DIR
  it('WI-0096-10000000_TC-MISSING-DIR fails with an error naming a missing transcripts directory and writes nothing', async () => {
    const root = await usageRepository();
    expect((await state(root, ['planning', '--work-item', 'WI-0001', '--status', 'drafting', '--tier', 'moderate'])).status).toBe(0);
    const missing = join(await temporaryDirectory('sdlc-usage-missing-'), 'does-not-exist');
    const stateDirectory = join(root, '.git', 'sdlc-orchestrator');
    const before = await snapshot(stateDirectory);
    expect(Object.keys(before)).not.toEqual([]);

    const result = await usage(root, ['--transcripts', missing]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(missing);
    expect(result.stdout).toBe('');
    expect(await snapshot(stateDirectory)).toEqual(before);
    expect(existsSync(missing)).toBe(false);
  }, USAGE_TIMEOUT);

  // SDLC-TEST-CASE: WI-0096-10000000_TC-NO-CONTENT
  it('WI-0096-10000000_TC-NO-CONTENT prints no transcript content beyond the record values', async () => {
    const root = await usageRepository();
    const transcripts = await temporaryDirectory('sdlc-usage-transcripts-');
    const marker = 'UNIQUE-MARKER-5c0ffee-WI0096';
    const blocks = [
      { type: 'text', text: `assistant text ${marker}` },
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: `echo ${marker}` } },
    ];
    for (const [id, finished] of [['amarkdone', true], ['amarkopen', false]] as const) {
      await writeRun(transcripts, {
        id, agentType: 'sdlc-implementer', finished, start: '2026-11-28T10:00:00.000Z', session: id, description: `description ${marker}`,
        prompt: header(root, ['Work item: WI-0001', 'Stage: implement', `Follow the guide; the secret is ${marker}.`]),
        turns: [{ ...turn(`m_${id}`, 1, 2, 3, 4), blocks }],
        extra: [{ type: 'user', timestamp: '2026-11-28T10:00:20.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: `output ${marker}` }] } }],
      });
    }

    const result = await usage(root, ['--transcripts', transcripts]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(marker);
    expect(result.stderr).not.toContain(marker);
    const runs = result.report!.runs;
    expect(runs.map((record) => record.agentId).sort()).toEqual(['amarkdone', 'amarkopen']);
    for (const record of runs) {
      expect(Object.keys(record).sort()).toEqual([...RECORD_FIELDS].sort());
      expect(Object.keys(record.inputTokens).sort()).toEqual(['cacheCreation', 'cacheRead', 'uncached']);
    }
  }, USAGE_TIMEOUT);
});

// WI-0147: the steward state of a consumer repository lives in its Git common directory. WI-0170: the sdlc
// repository's own state lives in ~/.sdlc/steward/state.json. Every script case runs a copy of the scripts
// under test from a disposable sdlc checkout with a temporary HOME, so a failing run can never write this
// checkout or the real HOME.

const WI0147_TIMEOUT = DISPATCH_INTEGRATION_TEST_TIME_LIMIT_MS;
const STEWARD_STATE = '.docs/process-reviews/state.json';

interface StewardReport {
  readonly steward: { readonly every: number; readonly baseline: boolean; readonly completed: number; readonly completedSinceReview: readonly string[]; readonly due: boolean };
  readonly attention: ReadonlyArray<Record<string, unknown>>;
}

interface StewardPreview {
  classifyRepository(root: string): StewardReport;
}

/**
 * A disposable sdlc checkout, `<base>/sdlc`: a Git repository with a committed copy of this checkout's
 * .claude/scripts, plus `files` committed with it. `<base>/node_modules` links this checkout's
 * node_modules, outside the disposable checkout, so the copied scripts resolve their packages.
 */
async function disposableSdlc(files: Record<string, string> = {}): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'sdlc-steward-sdlc-'));
  temporaryDirectories.push(base);
  const sdlc = join(base, 'sdlc');
  await mkdir(sdlc);
  await git(sdlc, ['init', '--quiet', '--initial-branch=master']);
  await cp(scripts, join(sdlc, '.claude', 'scripts'), { recursive: true });
  await symlink(resolve(import.meta.dirname, '..', 'node_modules'), join(base, 'node_modules'), 'dir');
  for (const [path, content] of Object.entries(files)) await write(sdlc, path, content);
  await commitAll(sdlc, 'disposable sdlc checkout');
  // The copied adapter loads the build of its own checkout (WI-0119): this checkout's dist/ and the package.json that
  // makes it an ES module, left untracked as in this repository. They are copies, so the copied scripts read the
  // steward state and lock of the disposable checkout, not of this one.
  await cp(resolve(import.meta.dirname, '..', 'package.json'), join(sdlc, 'package.json'));
  await cp(resolve(import.meta.dirname, '..', 'dist'), join(sdlc, 'dist'), { recursive: true });
  // The orchestrator library reads the shipped defaults of its own checkout (WI-0283).
  await cp(resolve(import.meta.dirname, '..', 'config'), join(sdlc, 'config'), { recursive: true });
  return sdlc;
}

/**
 * Runs `action` while the user file `<home>/.sdlc/config.json` of the temporary HOME `home` sets `sdlcSourceRepository` to
 * `sdlc` (WI-0286): the checkout is the sdlc repository only because that setting names it, not because the scripts
 * run from it. What the call created is removed when `action` ends, so the tests that assert the home holds no `.sdlc`
 * directory, or no file but the steward state, keep their assertions. An existing user file is left as it is.
 */
function withSourceRepository<T>(home: string, sdlc: string, action: () => T): T {
  const directory = join(home, '.sdlc');
  const config = join(directory, 'config.json');
  if (existsSync(config)) return action();
  const created = !existsSync(directory);
  mkdirSync(directory, { recursive: true });
  writeFileSync(config, `${JSON.stringify({ sdlcSourceRepository: sdlc }, null, 2)}\n`);
  const restore = (): void => {
    rmSync(config, { force: true });
    if (created) {
      try {
        rmdirSync(directory);
      } catch {
        // The directory holds a file the action wrote: it stays.
      }
    }
  };
  let result: T;
  try {
    result = action();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

/** A consumer repository on master: WI-0001 to WI-0003 complete, WI-0004 planned. */
async function consumerRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-steward-consumer-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const id of ['WI-0001', 'WI-0002', 'WI-0003']) await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'complete'));
  await write(root, `${ITEMS}/WI-0004/work-item.json`, workItem('WI-0004', 'planned'));
  await commitAll(root, 'consumer work items');
  return root;
}

/** The status (with untracked and ignored files) and the index of a checkout. */
async function checkoutSnapshot(root: string): Promise<{ readonly status: string; readonly index: string }> {
  return {
    status: await git(root, ['status', '--porcelain', '--untracked-files=all', '--ignored']),
    index: await git(root, ['ls-files', '--stage']),
  };
}

/** The temporary HOME of the disposable sdlc checkout `sdlc`: `<base>/home`, outside the checkout. */
function sdlcHome(sdlc: string): string {
  return join(dirname(sdlc), 'home');
}

/** The sdlc repository's steward state file under the temporary HOME `home`. */
function homeStewardFile(home: string): string {
  return join(home, '.sdlc', 'steward', 'state.json');
}

/**
 * Runs the state script of the disposable sdlc checkout `sdlc` for `repository`, always with a temporary
 * HOME (by default sdlcHome(sdlc)), so the script never reads or writes the real ~/.sdlc.
 */
async function sdlcState(sdlc: string, repository: string, args: readonly string[], home = sdlcHome(sdlc)): Promise<StateResult> {
  await mkdir(home, { recursive: true });
  return withSourceRepository(home, sdlc, async () => {
    try {
      const { stdout, stderr } = await execFileAsync('node', [join(sdlc, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), ...args, '--repository', repository], { encoding: 'utf8', env: { ...gitEnvironment, HOME: home } });
      return { status: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { status: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  });
}

/**
 * Runs `operation` in this process with HOME set to `home`, and restores HOME afterwards, so an in-process
 * classification of a disposable sdlc checkout reads its steward state from the temporary HOME.
 */
function withHome<T>(home: string, operation: () => T): T {
  const original = process.env.HOME;
  process.env.HOME = home;
  try {
    expect(homedir(), 'os.homedir() follows HOME').toBe(home);
    return withSourceRepository(home, join(dirname(home), 'sdlc'), operation);
  } finally {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  }
}

async function sdlcPreview(sdlc: string): Promise<StewardPreview> {
  return import(pathToFileURL(join(sdlc, '.claude', 'scripts', 'sdlc-dispatch-preview.mjs')).href) as Promise<StewardPreview>;
}

async function consumerStewardFile(root: string): Promise<string> {
  return join(await realpath(root), '.git', 'sdlc-orchestrator', 'steward.json');
}

/** Every key and string value of a JSON value. */
function jsonStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (typeof value === 'object' && value !== null) return Object.entries(value).flatMap(([key, entry]) => [key, ...jsonStrings(entry)]);
  return [];
}

/** Asserts that a steward state file holds no path: no key or string value starting with `/`, and no fixture root. */
async function expectNoPath(text: string, roots: readonly string[]): Promise<void> {
  const strings = jsonStrings(JSON.parse(text));
  expect(strings.filter((entry) => entry.startsWith('/')), 'absolute paths').toEqual([]);
  for (const root of roots) {
    expect(text, 'fixture root').not.toContain(root);
    expect(text, 'fixture root (real path)').not.toContain(await realpath(root));
  }
}

describe('WI-0147 steward state per repository', () => {
  // SDLC-TEST-CASE: WI-0147-10000000_TC-CONSUMER-BASELINE
  it('WI-0147-10000000_TC-CONSUMER-BASELINE records a consumer\'s steward baseline in its Git common directory and leaves the sdlc checkout unchanged', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    const sdlcBefore = await checkoutSnapshot(sdlc);
    const consumerBefore = await git(consumer, ['status', '--porcelain', '--untracked-files=all']);

    const result = await sdlcState(sdlc, consumer, ['steward-baseline']);
    expect(result.status, result.stderr).toBe(0);
    const file = await consumerStewardFile(consumer);
    expect(JSON.parse(result.stdout)).toMatchObject({ created: true, file });
    const text = await readFile(file, 'utf8');
    expect((JSON.parse(text) as { covered: unknown }).covered).toEqual(['WI-0001', 'WI-0002', 'WI-0003']);
    await expectNoPath(text, [consumer, sdlc]);

    expect(await git(consumer, ['status', '--porcelain', '--untracked-files=all']), 'consumer status').toBe(consumerBefore);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(sdlcBefore);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0147-10000000_TC-CONSUMER-BASELINE-KEPT
  it('WI-0147-10000000_TC-CONSUMER-BASELINE-KEPT keeps an existing consumer steward baseline when steward-baseline runs again', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    expect((await sdlcState(sdlc, consumer, ['steward-baseline'])).status).toBe(0);
    const file = await consumerStewardFile(consumer);
    const first = await readFile(file, 'utf8');

    await write(consumer, `${ITEMS}/WI-0004/work-item.json`, workItem('WI-0004', 'complete'));
    await commitAll(consumer, 'WI-0004 complete');
    const sdlcBefore = await checkoutSnapshot(sdlc);
    const result = await sdlcState(sdlc, consumer, ['steward-baseline']);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ created: false });
    expect(await readFile(file, 'utf8'), 'steward state byte-identical').toBe(first);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(sdlcBefore);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0147-10000000_TC-CONSUMER-DISPATCH
  it('WI-0147-10000000_TC-CONSUMER-DISPATCH decides from the consumer\'s steward state whether the steward is due', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    // A known stewardEvery n = 2 for the consumer; completed work items are WI-0001 to WI-0003.
    await write(consumer, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ stewardEvery: 2 }, null, 2)}\n`);
    const { classifyRepository } = await sdlcPreview(sdlc);

    const missing = classifyRepository(consumer);
    expect(missing.steward).toMatchObject({ every: 2, baseline: false, due: false });
    expect(missing.attention.map((entry) => entry.kind)).toContain('steward-baseline-missing');

    await write(consumer, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: ['WI-0001', 'WI-0002'] }, null, 2)}\n`);
    const below = classifyRepository(consumer);
    expect(below.steward).toMatchObject({ every: 2, baseline: true, completed: 3, completedSinceReview: ['WI-0003'], due: false });
    expect(below.attention.map((entry) => entry.kind)).not.toContain('steward-baseline-missing');

    await write(consumer, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: ['WI-0001'] }, null, 2)}\n`);
    const due = classifyRepository(consumer);
    expect(due.steward).toMatchObject({ every: 2, baseline: true, completed: 3, completedSinceReview: ['WI-0002', 'WI-0003'], due: true });
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0147-10000000_TC-STEWARD-REVIEWED-CONSUMER
  it('WI-0147-10000000_TC-STEWARD-REVIEWED-CONSUMER records the work items a review covered in the consumer\'s steward state', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    const file = await consumerStewardFile(consumer);
    await write(consumer, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: ['WI-0001', 'WI-0002'] }, null, 2)}\n`);
    const sdlcBefore = await checkoutSnapshot(sdlc);

    const result = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0003', '--work-item', 'WI-0001']);
    expect(result.status, result.stderr).toBe(0);
    const text = await readFile(file, 'utf8');
    const covered = (JSON.parse(text) as { covered: string[] }).covered;
    expect([...covered].sort()).toEqual(['WI-0001', 'WI-0002', 'WI-0003']);
    expect(new Set(covered).size, 'each work item once').toBe(covered.length);
    await expectNoPath(text, [consumer, sdlc]);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(sdlcBefore);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0147-10000000_TC-STEWARD-REVIEWED-REFUSED
  it('WI-0147-10000000_TC-STEWARD-REVIEWED-REFUSED refuses steward-reviewed without a work item or with a malformed identifier, and changes nothing', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    const file = await consumerStewardFile(consumer);
    await write(consumer, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: ['WI-0001'] }, null, 2)}\n`);
    const before = await readFile(file, 'utf8');
    const sdlcBefore = await checkoutSnapshot(sdlc);

    const missing = await sdlcState(sdlc, consumer, ['steward-reviewed']);
    expect(missing.status, 'without --work-item').toBe(1);
    expect(missing.stderr).toContain('sdlc-orchestrator-state:');
    const malformed = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0002', '--work-item', 'not-a-work-item']);
    expect(malformed.status, 'with a malformed identifier').toBe(1);
    expect(malformed.stderr).toContain('not-a-work-item');
    expect(await readFile(file, 'utf8'), 'steward state byte-identical').toBe(before);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(sdlcBefore);

    const accepted = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0002']);
    expect(accepted.status, accepted.stderr).toBe(0);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0147-10000000_TC-STEWARD-STATE-UNUSABLE
  it('WI-0147-10000000_TC-STEWARD-STATE-UNUSABLE refuses steward-reviewed without steward state, and both steward commands on a state file without a covered list, and changes nothing', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    const file = await consumerStewardFile(consumer);
    const sdlcBefore = await checkoutSnapshot(sdlc);

    const withoutState = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0001']);
    expect(withoutState.status, 'steward-reviewed without steward state').toBe(1);
    expect(withoutState.stderr).toContain('steward-baseline');
    expect(await exists(file), 'no steward state created').toBe(false);

    // The former shape, keyed by repository root, holds no covered list.
    await write(consumer, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ reviewedAt: null, covered: {} }, null, 2)}\n`);
    const unusable = await readFile(file, 'utf8');
    const baseline = await sdlcState(sdlc, consumer, ['steward-baseline']);
    expect(baseline.status, 'steward-baseline on a state without a covered list').toBe(1);
    expect(baseline.stderr).toContain('sdlc-orchestrator-state:');
    const reviewed = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0001']);
    expect(reviewed.status, 'steward-reviewed on a state without a covered list').toBe(1);
    expect(reviewed.stderr).toContain('sdlc-orchestrator-state:');
    expect(await readFile(file, 'utf8'), 'unusable state byte-identical').toBe(unusable);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(sdlcBefore);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0147-10000000_TC-SDLC-OWN-STATE
  it('WI-0147-10000000_TC-SDLC-OWN-STATE keeps the sdlc repository\'s own steward state in ~/.sdlc/steward/state.json, without a path', async () => {
    const files: Record<string, string> = {};
    for (const id of ['WI-0001', 'WI-0002', 'WI-0003']) files[`${ITEMS}/${id}/work-item.json`] = workItem(id, 'complete');
    const sdlc = await disposableSdlc(files);
    const home = sdlcHome(sdlc);
    const stateFile = homeStewardFile(home);
    await write(home, '.sdlc/steward/state.json', `${JSON.stringify({ reviewedAt: '2026-01-01T00:00:00.000Z', covered: ['WI-0001'] }, null, 2)}\n`);
    const arranged = await readFile(stateFile, 'utf8');

    const kept = await sdlcState(sdlc, sdlc, ['steward-baseline']);
    expect(kept.status, kept.stderr).toBe(0);
    expect(JSON.parse(kept.stdout)).toMatchObject({ created: false });
    expect(await readFile(stateFile, 'utf8'), 'state.json byte-identical').toBe(arranged);

    const { classifyRepository } = await sdlcPreview(sdlc);
    expect(withHome(home, () => classifyRepository(sdlc)).steward).toMatchObject({ baseline: true, completed: 3, completedSinceReview: ['WI-0002', 'WI-0003'] });

    const reviewed = await sdlcState(sdlc, sdlc, ['steward-reviewed', '--work-item', 'WI-0002']);
    expect(reviewed.status, reviewed.stderr).toBe(0);
    const afterReview = await readFile(stateFile, 'utf8');
    const state = JSON.parse(afterReview) as { reviewedAt: unknown; covered: string[] };
    expect(state.reviewedAt).not.toBe('2026-01-01T00:00:00.000Z');
    expect([...state.covered].sort()).toEqual(['WI-0001', 'WI-0002']);
    await expectNoPath(afterReview, [sdlc]);

    await rm(stateFile);
    const created = await sdlcState(sdlc, sdlc, ['steward-baseline']);
    expect(created.status, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({ created: true, file: stateFile });
    const createdText = await readFile(stateFile, 'utf8');
    expect(JSON.parse(createdText)).toEqual({ reviewedAt: null, covered: ['WI-0001', 'WI-0002', 'WI-0003'] });
    await expectNoPath(createdText, [sdlc]);

    expect(await exists(join(sdlc, STEWARD_STATE)), 'no state.json in the sdlc checkout').toBe(false);
    expect(await exists(join(sdlc, '.git', 'sdlc-orchestrator', 'steward.json')), 'no steward.json for the sdlc repository').toBe(false);
  }, WI0147_TIMEOUT);
});

// WI-0170: the sdlc repository's steward state is ~/.sdlc/steward/state.json, never a file in the sdlc
// checkout. Every case runs the scripts of a disposable sdlc checkout with a temporary HOME outside it.

/** A steward state file's text. */
function stewardJson(state: Record<string, unknown>): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/** Completed work-item records for a disposable sdlc checkout. */
function completedItems(ids: readonly string[]): Record<string, string> {
  return Object.fromEntries(ids.map((id) => [`${ITEMS}/${id}/work-item.json`, workItem(id, 'complete')]));
}

/** True when `text` is an ISO 8601 time no earlier than `start` (milliseconds since the epoch). */
function reviewedSince(value: unknown, start: number): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/u.test(value) && Date.parse(value) >= start;
}

describe('WI-0170 sdlc steward state in ~/.sdlc/steward/state.json', () => {
  // SDLC-TEST-CASE: WI-0170-10000000_TC-HOME-BASELINE
  it('WI-0170-10000000_TC-HOME-BASELINE creates the sdlc repository\'s steward baseline in ~/.sdlc/steward/state.json and leaves the sdlc checkout unchanged', async () => {
    const sdlc = await disposableSdlc({
      ...completedItems(['WI-0003', 'WI-0001']),
      [`${ITEMS}/WI-0002/work-item.json`]: workItem('WI-0002', 'active'),
      [`${ITEMS}/WI-0004/work-item.json`]: workItem('WI-0004', 'planned'),
    });
    const homeFile = homeStewardFile(sdlcHome(sdlc));
    const ownStewardFile = join(sdlc, '.git', 'sdlc-orchestrator', 'steward.json');

    const before = await checkoutSnapshot(sdlc);
    const first = await sdlcState(sdlc, sdlc, ['steward-baseline']);
    expect(first.status, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ created: true, file: homeFile });
    const created = await readFile(homeFile, 'utf8');
    expect(JSON.parse(created)).toEqual({ reviewedAt: null, covered: ['WI-0001', 'WI-0003'] });
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index after the first run').toEqual(before);
    expect(await exists(join(sdlc, STEWARD_STATE)), 'no state.json in the sdlc checkout').toBe(false);
    expect(await exists(ownStewardFile), 'no steward.json for the sdlc repository').toBe(false);

    await write(sdlc, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'complete'));
    await commitAll(sdlc, 'WI-0002 complete');
    const beforeSecond = await checkoutSnapshot(sdlc);
    const second = await sdlcState(sdlc, sdlc, ['steward-baseline']);
    expect(second.status, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ created: false });
    expect(await readFile(homeFile, 'utf8'), 'home file byte-identical').toBe(created);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index after the second run').toEqual(beforeSecond);
    expect(await exists(join(sdlc, STEWARD_STATE)), 'no state.json in the sdlc checkout').toBe(false);
    expect(await exists(ownStewardFile), 'no steward.json for the sdlc repository').toBe(false);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0170-10000000_TC-HOME-SEED
  it('WI-0170-10000000_TC-HOME-SEED carries the last committed state.json over to a missing ~/.sdlc/steward/state.json', async () => {
    const first = { reviewedAt: '2026-01-01T00:00:00.000Z', covered: ['WI-0001'] };
    const last = { reviewedAt: '2026-02-02T02:02:02.000Z', covered: ['WI-0001', 'WI-0002', 'WI-0009'] };
    const sdlc = await disposableSdlc({ ...completedItems(['WI-0001', 'WI-0002', 'WI-0003']), [STEWARD_STATE]: stewardJson(first) });
    await write(sdlc, STEWARD_STATE, stewardJson(last));
    await commitAll(sdlc, 'second steward state');
    // The landing of this work item: a branch deletes the file and lands with a merge commit.
    await git(sdlc, ['checkout', '--quiet', '-b', 'remove-state']);
    await git(sdlc, ['rm', '--quiet', STEWARD_STATE]);
    await git(sdlc, ['commit', '--quiet', '--no-verify', '-m', 'remove the steward state']);
    await git(sdlc, ['checkout', '--quiet', 'master']);
    await git(sdlc, ['merge', '--quiet', '--no-ff', '--no-verify', '-m', 'land remove-state', 'remove-state']);
    await write(sdlc, 'README.md', 'unrelated\n');
    await commitAll(sdlc, 'unrelated change');
    expect(await exists(join(sdlc, STEWARD_STATE)), 'state.json is not in the working tree').toBe(false);
    const homeFile = homeStewardFile(sdlcHome(sdlc));

    const before = await checkoutSnapshot(sdlc);
    const seeded = await sdlcState(sdlc, sdlc, ['steward-baseline']);
    expect(seeded.status, seeded.stderr).toBe(0);
    expect(JSON.parse(seeded.stdout)).toMatchObject({ created: true, file: homeFile });
    const text = await readFile(homeFile, 'utf8');
    const state = JSON.parse(text) as { reviewedAt: unknown; covered: unknown };
    expect({ reviewedAt: state.reviewedAt, covered: state.covered }, 'the last committed version').toEqual(last);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index after the first run').toEqual(before);
    expect(await exists(join(sdlc, STEWARD_STATE)), 'state.json not recreated').toBe(false);

    const again = await sdlcState(sdlc, sdlc, ['steward-baseline']);
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ created: false });
    expect(await readFile(homeFile, 'utf8'), 'home file byte-identical').toBe(text);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index after the second run').toEqual(before);
    expect(await exists(join(sdlc, STEWARD_STATE)), 'state.json not recreated').toBe(false);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0170-10000000_TC-HOME-DISPATCH
  it('WI-0170-10000000_TC-HOME-DISPATCH decides from ~/.sdlc/steward/state.json, not from the checkout\'s state.json, whether the sdlc repository has a steward baseline and what is uncovered', async () => {
    const ids = ['WI-0001', 'WI-0002', 'WI-0003'];
    const sdlc = await disposableSdlc({ ...completedItems(ids), [STEWARD_STATE]: stewardJson({ reviewedAt: '2026-01-01T00:00:00.000Z', covered: ids }) });
    const home = sdlcHome(sdlc);
    await mkdir(home, { recursive: true });
    const { classifyRepository } = await sdlcPreview(sdlc);

    const missing = withHome(home, () => classifyRepository(sdlc));
    expect(missing.steward).toMatchObject({ baseline: false });
    expect(missing.attention.map((entry) => entry.kind)).toContain('steward-baseline-missing');
    expect(await exists(join(home, '.sdlc')), 'classifying creates no home file').toBe(false);

    await write(home, '.sdlc/steward/state.json', stewardJson({ reviewedAt: null, covered: ['WI-0001', 'WI-0003'] }));
    const present = withHome(home, () => classifyRepository(sdlc));
    expect(present.steward).toMatchObject({ baseline: true, completed: 3, completedSinceReview: ['WI-0002'] });
    expect(present.attention.map((entry) => entry.kind)).not.toContain('steward-baseline-missing');
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0170-10000000_TC-HOME-REVIEWED
  it('WI-0170-10000000_TC-HOME-REVIEWED records a review of the sdlc repository in ~/.sdlc/steward/state.json and leaves the sdlc checkout unchanged', async () => {
    const sdlc = await disposableSdlc(completedItems(['WI-0001', 'WI-0002', 'WI-0003']));
    const home = sdlcHome(sdlc);
    const homeFile = homeStewardFile(home);
    await write(home, '.sdlc/steward/state.json', stewardJson({ reviewedAt: '2026-01-01T00:00:00.000Z', covered: ['WI-0001', 'WI-0002'] }));
    const before = await checkoutSnapshot(sdlc);
    const start = Date.now();

    const result = await sdlcState(sdlc, sdlc, ['steward-reviewed', '--work-item', 'WI-0003', '--work-item', 'WI-0001']);
    expect(result.status, result.stderr).toBe(0);
    const state = JSON.parse(await readFile(homeFile, 'utf8')) as { reviewedAt: unknown; covered: string[] };
    expect([...state.covered].sort()).toEqual(['WI-0001', 'WI-0002', 'WI-0003']);
    expect(new Set(state.covered).size, 'each work item once').toBe(state.covered.length);
    expect(reviewedSince(state.reviewedAt, start), `reviewedAt ${String(state.reviewedAt)} is the time of the run`).toBe(true);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(before);
    expect(await exists(join(sdlc, STEWARD_STATE)), 'no state.json in the sdlc checkout').toBe(false);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0170-10000000_TC-HOME-REVIEWED-CONSUMER
  it('WI-0170-10000000_TC-HOME-REVIEWED-CONSUMER records the time of a consumer review in ~/.sdlc/steward/state.json only when that file exists', async () => {
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    const consumerFile = await consumerStewardFile(consumer);
    await write(consumer, '.git/sdlc-orchestrator/steward.json', stewardJson({ covered: ['WI-0001', 'WI-0002'] }));
    const home = sdlcHome(sdlc);
    const homeFile = homeStewardFile(home);
    await write(home, '.sdlc/steward/state.json', stewardJson({ reviewedAt: '2026-01-01T00:00:00.000Z', covered: ['WI-0001'] }));
    const before = await checkoutSnapshot(sdlc);
    const start = Date.now();

    const withHomeFile = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0003']);
    expect(withHomeFile.status, withHomeFile.stderr).toBe(0);
    expect((JSON.parse(await readFile(consumerFile, 'utf8')) as { covered: string[] }).covered).toContain('WI-0003');
    const homeState = JSON.parse(await readFile(homeFile, 'utf8')) as { reviewedAt: unknown; covered: unknown };
    expect(reviewedSince(homeState.reviewedAt, start), `reviewedAt ${String(homeState.reviewedAt)} is the time of the run`).toBe(true);
    expect(homeState.covered, 'home covered list unchanged').toEqual(['WI-0001']);

    const emptyHome = await mkdtemp(join(tmpdir(), 'sdlc-steward-home-'));
    temporaryDirectories.push(emptyHome);
    await write(consumer, '.git/sdlc-orchestrator/steward.json', stewardJson({ covered: ['WI-0001'] }));
    const withoutHomeFile = await sdlcState(sdlc, consumer, ['steward-reviewed', '--work-item', 'WI-0002'], emptyHome);
    expect(withoutHomeFile.status, withoutHomeFile.stderr).toBe(0);
    expect((JSON.parse(await readFile(consumerFile, 'utf8')) as { covered: string[] }).covered).toContain('WI-0002');
    expect(await exists(join(emptyHome, '.sdlc')), 'nothing created under <HOME>/.sdlc/').toBe(false);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(before);
  }, WI0147_TIMEOUT);

  // SDLC-TEST-CASE: WI-0170-10000000_TC-HOME-REVIEWED-REFUSED
  it('WI-0170-10000000_TC-HOME-REVIEWED-REFUSED refuses steward-reviewed for the sdlc repository without ~/.sdlc/steward/state.json, even when the checkout holds a state.json, and changes nothing', async () => {
    const sdlc = await disposableSdlc({ ...completedItems(['WI-0001', 'WI-0002']), [STEWARD_STATE]: stewardJson({ reviewedAt: '2026-01-01T00:00:00.000Z', covered: ['WI-0001'] }) });
    const home = sdlcHome(sdlc);
    const checkoutFile = join(sdlc, STEWARD_STATE);
    const committed = await readFile(checkoutFile, 'utf8');
    const before = await checkoutSnapshot(sdlc);

    const result = await sdlcState(sdlc, sdlc, ['steward-reviewed', '--work-item', 'WI-0002']);
    expect(result.status, 'without the home file').toBe(1);
    expect(result.stderr.trim()).not.toBe('');
    expect(await exists(homeStewardFile(home)), 'no home file created').toBe(false);
    expect(await readFile(checkoutFile, 'utf8'), 'checkout state.json byte-identical').toBe(committed);
    expect(await checkoutSnapshot(sdlc), 'sdlc checkout status and index').toEqual(before);
  }, WI0147_TIMEOUT);
});

interface GateEntry {
  readonly command: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly summary: string | null;
}

interface GatesRecord {
  readonly branch: string;
  readonly commit: string;
  readonly passed: boolean;
  readonly gates: readonly GateEntry[];
}

interface GatesShow {
  readonly branch: string;
  readonly tip: string;
  readonly current: boolean;
  readonly result: GatesRecord | null;
}

interface GatesAttention {
  readonly kind: string;
  readonly stage: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly gates?: readonly string[];
  readonly reason: string;
}

interface GatesClassification {
  readonly locks: { readonly integrator: unknown };
  readonly claims: readonly unknown[];
  readonly counts: Record<string, number>;
  readonly attention: readonly GatesAttention[];
  readonly items: ReadonlyArray<HoldItem & { readonly round?: number }>;
  readonly start: readonly HoldStart[];
}

const Z = 'WI-0009';

const GATE_SCRIPTS: Record<string, string> = {
  'gates/ok.mjs': 'process.exit(0);\n',
  // Many lines of noise, then the line that names the failure: a summary must keep the end of the output.
  'gates/fail.mjs': [
    "for (let line = 1; line <= 200; line += 1) console.log(`noise line ${line} of the failing gate`);",
    "console.error('FAILING-GATE-LAST-LINE');",
    'process.exit(7);',
    '',
  ].join('\n'),
  // Counts its runs in a file outside the repository, then exits with the given status.
  'gates/count.mjs': [
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync(process.argv[2], 'run\\n');",
    'process.exit(Number(process.argv[3] ?? 0));',
    '',
  ].join('\n'),
  // Passes only while the committed gates/flag.txt it is run beside reads "ok".
  'gates/flag.mjs': [
    "import { readFileSync } from 'node:fs';",
    "const flag = readFileSync(new URL('./flag.txt', import.meta.url), 'utf8').trim();",
    'console.log(`flag is ${flag}`);',
    "process.exit(flag === 'ok' ? 0 : 1);",
    '',
  ].join('\n'),
  'gates/flag.txt': 'ok\n',
};

const OK_GATE = 'node gates/ok.mjs';
const FAIL_GATE = 'node gates/fail.mjs';
const FLAG_GATE = 'node gates/flag.mjs';

/**
 * FIX-GATES-REPO: the base fixture (its uncommitted draft stashed) with committed gate scripts on master
 * and a second work item, WI-0009, complete on its own context branch beside WI-0007. `effects` is a
 * directory outside the repository where counting gates record their runs.
 */
async function gatesFixture(): Promise<{ root: string; effects: string }> {
  const effects = await mkdtemp(join(tmpdir(), 'sdlc-primary-gates-effects-'));
  temporaryDirectories.push(effects);
  return { root: await gatesRepository(), effects };
}

const gatesRepository = repositoryTemplate(async () => {
  const root = await fixture();
  await git(root, ['stash', '--include-untracked', '--quiet']);
  for (const [path, content] of Object.entries(GATE_SCRIPTS)) await write(root, path, content);
  await write(root, `${ITEMS}/${Z}/work-item.json`, workItem(Z, 'planned'));
  await write(root, `${ITEMS}/${Z}/steps/${Z}-20000000-implementation.yaml`, task('implementation', 'planned'));
  await write(root, `${ITEMS}/${Z}/steps/${Z}-30000000-review.yaml`, task('review', 'planned'));
  await commitAll(root, 'gate scripts and WI-0009 planned');
  await git(root, ['switch', '--quiet', '-c', `${Z}-branch`]);
  await write(root, `${ITEMS}/${Z}/work-item.json`, workItem(Z, 'complete'));
  await commitAll(root, `${Z} complete`);
  await git(root, ['switch', '--quiet', 'master']);
  return root;
}, trackTemporaryDirectory);

/** A gate that counts its runs in `counter` and exits with `status`. */
function countingGate(counter: string, status = 0): string {
  return `node gates/count.mjs ${JSON.stringify(counter)} ${status}`;
}

async function runs(counter: string): Promise<number> {
  try {
    return (await readFile(counter, 'utf8')).split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

/**
 * Write the gate list into the fixture's orchestrator configuration, where `primary-gates` reads it, and
 * return the same configuration (integrator cap 1) for classifyRepository.
 */
async function setGates(root: string, gates: readonly string[]): Promise<Record<string, unknown>> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...DEFAULT_CONFIG, caps: { ...DEFAULT_CONFIG.caps, integratorPerTarget: 1 }, gates };
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

async function classifyWith(root: string, config: Record<string, unknown>): Promise<GatesClassification & { item(id: string): (HoldItem & { round?: number }) | undefined; failures: GatesAttention[] }> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): GatesClassification };
  const result = classifyRepository(root, { config });
  return {
    ...result,
    item: (id) => result.items.find((entry) => entry.workItemId === id),
    failures: result.attention.filter((entry) => entry.kind === 'primary-gates-failed'),
  };
}

async function primaryGates(root: string, args: readonly string[] = []): Promise<{ status: number; result: GatesRecord }> {
  const run = await state(root, ['primary-gates', ...args]);
  return { status: run.status, result: run.output as unknown as GatesRecord };
}

async function showGates(root: string): Promise<{ status: number; show: GatesShow }> {
  const run = await state(root, ['primary-gates-show']);
  return { status: run.status, show: run.output as unknown as GatesShow };
}

/** Every file of the fixture's orchestrator state directory with its content. */
async function stateSnapshot(root: string, withEvents = true): Promise<Record<string, string>> {
  const directory = join(root, '.git', 'sdlc-orchestrator');
  const snapshot: Record<string, string> = {};
  let names: string[];
  try {
    names = (await readdir(directory, { recursive: true })).map(String).sort();
  } catch {
    return snapshot;
  }
  for (const name of names) {
    if (!withEvents && name === 'events.jsonl') continue;
    if ((await stat(join(directory, name))).isFile()) snapshot[name] = await readFile(join(directory, name), 'utf8');
  }
  return snapshot;
}

async function commitOnMaster(root: string, path: string, content: string): Promise<string> {
  await write(root, path, content);
  await commitAll(root, `master changes ${path}`);
  return git(root, ['rev-parse', 'master']);
}

describe('sdlc-claude-entry primary-branch gate result', () => {
  // SDLC-TEST-CASE: WI-0097-10000000_TC-RUN-PASS
  it('WI-0097-10000000_TC-RUN-PASS primary-gates records a passing result for the primary tip', async () => {
    const { root, effects } = await gatesFixture();
    const gates = [OK_GATE, countingGate(join(effects, 'count'))];
    await setGates(root, gates);
    const run = await primaryGates(root);
    expect(run.status).toBe(0);
    expect(run.result.commit).toBe(await git(root, ['rev-parse', 'master']));
    expect(run.result.branch).toBe('master');
    expect(run.result.passed).toBe(true);
    expect(run.result.gates.map((gate) => gate.command), 'every configured gate in order').toEqual(gates);
    expect(run.result.gates.every((gate) => gate.passed && gate.exitCode === 0)).toBe(true);
    const shown = await showGates(root);
    expect(shown.status).toBe(0);
    expect(shown.show.result, 'recorded as printed').toEqual(run.result);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-RUN-FAIL
  it('WI-0097-10000000_TC-RUN-FAIL primary-gates records a failing gate with its exit code and output summary, and still runs the later gates', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    const gates = [OK_GATE, FAIL_GATE, countingGate(counter)];
    await setGates(root, gates);
    const run = await primaryGates(root);
    expect(run.status).toBe(3);
    expect(run.result.passed).toBe(false);
    expect(run.result.gates.map((gate) => gate.command)).toEqual(gates);
    const [first, failing, third] = run.result.gates;
    expect(first.passed).toBe(true);
    expect(failing).toMatchObject({ passed: false, exitCode: 7 });
    expect(failing.summary, 'the end of the output').toContain('FAILING-GATE-LAST-LINE');
    expect(failing.summary).toContain('noise line 200 of the failing gate');
    expect(failing.summary, 'not the start of the output').not.toContain('noise line 1 of the failing gate');
    expect(third.passed, 'the gate after the failure ran').toBe(true);
    expect(await runs(counter)).toBe(1);
    expect((await showGates(root)).show.result, 'recorded as printed').toEqual(run.result);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-CLEAN-CHECKOUT
  it('WI-0097-10000000_TC-CLEAN-CHECKOUT runs the gates on the committed primary tip, not the main checkout, and changes nothing in the main checkout or its refs', async () => {
    const { root } = await gatesFixture();
    await setGates(root, [FLAG_GATE]);
    const tip = await git(root, ['rev-parse', 'master']);
    // The main checkout is on another branch on which the gate fails, with a staged and an unstaged change that also fail it.
    await git(root, ['switch', '--quiet', '-c', 'other']);
    await write(root, 'gates/flag.txt', 'bad\n');
    await commitAll(root, 'other: flag is bad');
    await write(root, 'gates/flag.txt', 'staged\n');
    await git(root, ['add', 'gates/flag.txt']);
    await write(root, 'gates/flag.txt', 'worse\n');
    const snapshot = async (): Promise<string[]> => Promise.all([
      git(root, ['rev-parse', 'HEAD']), git(root, ['status', '--porcelain']), git(root, ['diff', '--cached']),
      git(root, ['for-each-ref', 'refs/heads']), git(root, ['worktree', 'list', '--porcelain']),
    ]);
    const before = await snapshot();
    const run = await primaryGates(root);
    expect(run.status).toBe(0);
    expect(run.result.commit, 'the primary tip, not HEAD').toBe(tip);
    expect(run.result.passed).toBe(true);
    expect(await snapshot(), 'HEAD, status, index, branch refs and worktrees are unchanged').toEqual(before);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-NO-PRIMARY
  it('WI-0097-10000000_TC-NO-PRIMARY primary-gates exits 1 and records nothing when the primary branch does not exist', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    await setGates(root, [countingGate(counter)]);
    const before = await stateSnapshot(root, false);
    expect((await primaryGates(root, ['--primary', 'no-such-branch'])).status).toBe(1);
    expect(await runs(counter), 'no gate ran').toBe(0);
    expect(await stateSnapshot(root, false), 'nothing recorded').toEqual(before);
    // The same gate does run, and is recorded, for a branch that exists.
    expect((await primaryGates(root, ['--primary', 'master'])).status).toBe(0);
    expect(await runs(counter)).toBe(1);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-REUSE
  it('WI-0097-10000000_TC-REUSE a second run on the same primary tip reuses the recorded result', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    await setGates(root, [countingGate(counter, 5)]);
    const first = await primaryGates(root);
    const second = await primaryGates(root);
    expect(first.status).toBe(3);
    expect(second.status, 'same exit status').toBe(3);
    expect(second.result, 'the recorded result').toEqual(first.result);
    expect(await runs(counter), 'the gate ran once').toBe(1);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-NEW-TIP
  it('WI-0097-10000000_TC-NEW-TIP a new primary tip runs the gates again and records the new commit', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    await setGates(root, [countingGate(counter)]);
    const first = await primaryGates(root);
    const tip = await commitOnMaster(root, 'notes.txt', 'a new primary commit\n');
    const second = await primaryGates(root);
    expect(await runs(counter), 'the gate ran again').toBe(2);
    expect(second.status).toBe(0);
    expect(second.result.commit).toBe(tip);
    expect(second.result.commit).not.toBe(first.result.commit);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-HOLD
  it('WI-0097-10000000_TC-HOLD reports a failing primary tip once and holds every integration, which stays visible', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    const config = await setGates(root, [countingGate(counter), FAIL_GATE]);
    const before = await classifyWith(root, config);
    expect(before.item(W)?.stage).toBe('integrate');
    expect(before.item(Z)?.stage).toBe('integrate');

    expect((await primaryGates(root)).status).toBe(3);
    const tip = await git(root, ['rev-parse', 'master']);
    const after = await classifyWith(root, config);
    expect(await runs(counter), 'classifying runs no gate').toBe(1);
    expect(after.locks.integrator, 'integrator lock is free').toEqual({});
    expect(after.claims, 'no agent runs').toEqual([]);
    expect(after.failures, 'reported once').toHaveLength(1);
    const [failure] = after.failures;
    expect(failure).toMatchObject({ stage: 'needs-user', branch: 'master', commit: tip, gates: [FAIL_GATE] });
    expect(failure.reason).toContain(tip);
    expect(failure.reason).toContain(FAIL_GATE);
    for (const id of [W, Z]) {
      const held = after.item(id);
      expect(held?.stage, `${id} is held`).toBe('blocked');
      expect(held?.reason).toContain(tip);
      expect(held?.reason).toContain(FAIL_GATE);
    }
    expect(after.items.some((item) => item.stage === 'integrate')).toBe(false);
    expect(after.counts.integrate).toBeUndefined();
    expect(after.start.filter((entry) => entry.stage === 'integrate'), 'no integrator is started').toEqual([]);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-RELEASE-PASS
  it('WI-0097-10000000_TC-RELEASE-PASS ends the hold when a new primary tip passes', async () => {
    const { root } = await gatesFixture();
    const config = await setGates(root, [FLAG_GATE]);
    await commitOnMaster(root, 'gates/flag.txt', 'bad\n');
    expect((await primaryGates(root)).status).toBe(3);
    const held = await classifyWith(root, config);
    expect([held.item(W)?.stage, held.item(Z)?.stage], 'held while the tip fails').toEqual(['blocked', 'blocked']);

    await commitOnMaster(root, 'gates/flag.txt', 'ok\n');
    expect((await primaryGates(root)).status).toBe(0);
    const released = await classifyWith(root, config);
    expect([released.item(W)?.stage, released.item(Z)?.stage], 'listed again').toEqual(['integrate', 'integrate']);
    expect(released.start.filter((entry) => entry.stage === 'integrate').map((entry) => entry.workItemId), 'the lower id starts').toEqual([W]);
    expect(released.failures).toEqual([]);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-STALE-FAILURE
  it('WI-0097-10000000_TC-STALE-FAILURE a failing result for an earlier commit holds nothing', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    const config = await setGates(root, [countingGate(counter), FAIL_GATE]);
    const failed = await primaryGates(root);
    expect(failed.status).toBe(3);
    const tip = await commitOnMaster(root, 'notes.txt', 'a new primary commit\n');
    const result = await classifyWith(root, config);
    expect(await runs(counter), 'classifying runs no gate').toBe(1);
    expect(result.item(W)?.stage).toBe('integrate');
    expect(result.item(Z)?.stage).toBe('integrate');
    expect(result.failures).toEqual([]);
    const shown = await showGates(root);
    expect(shown.show).toMatchObject({ tip, current: false });
    expect(shown.show.result, 'the failing result is still recorded').toEqual(failed.result);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-SHOW
  it('WI-0097-10000000_TC-SHOW primary-gates-show prints the recorded result against the current tip and writes nothing', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    await setGates(root, [countingGate(counter, 9)]);
    const recorded = await primaryGates(root);
    expect(recorded.status).toBe(3);
    const before = await stateSnapshot(root);

    const current = await showGates(root);
    expect(current.status).toBe(0);
    expect(current.show).toMatchObject({ branch: 'master', tip: await git(root, ['rev-parse', 'master']), current: true });
    expect(current.show.result).toEqual(recorded.result);

    const tip = await commitOnMaster(root, 'notes.txt', 'a new primary commit\n');
    const stale = await showGates(root);
    expect(stale.status).toBe(0);
    expect(stale.show).toMatchObject({ branch: 'master', tip, current: false });
    expect(stale.show.result).toEqual(recorded.result);

    expect(await runs(counter), 'only primary-gates ran the gate').toBe(1);
    expect(await stateSnapshot(root), 'state and event log unchanged').toEqual(before);
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0097-10000000_TC-SHOW-NONE
  it('WI-0097-10000000_TC-SHOW-NONE primary-gates-show with no recorded result prints a null result, and classification without a result is unchanged and runs no gate', async () => {
    const { root, effects } = await gatesFixture();
    const counter = join(effects, 'count');
    const config = await setGates(root, [countingGate(counter)]);
    const before = await stateSnapshot(root);

    const shown = await showGates(root);
    expect(shown.status).toBe(0);
    expect(shown.show).toEqual({ branch: 'master', tip: await git(root, ['rev-parse', 'master']), current: false, result: null });

    const result = await classifyWith(root, config);
    const stages = Object.fromEntries(result.items.map((item) => [item.workItemId, { stage: item.stage, round: item.round }]));
    expect(stages).toEqual({
      'WI-0001': { stage: 'plan', round: undefined },
      'WI-0002': { stage: 'implement', round: undefined },
      'WI-0003': { stage: 'blocked', round: undefined },
      'WI-0005': { stage: 'review', round: 1 },
      'WI-0006': { stage: 'rework', round: 2 },
      'WI-0007': { stage: 'integrate', round: undefined },
      'WI-0008': { stage: 'other', round: undefined },
      [Z]: { stage: 'integrate', round: undefined },
    });
    expect(result.start.filter((entry) => entry.stage === 'integrate').map((entry) => entry.workItemId)).toEqual([W]);
    expect(result.failures).toEqual([]);
    expect(await runs(counter), 'no gate ran').toBe(0);
    expect(await stateSnapshot(root), 'nothing written').toEqual(before);
  }, HOLD_TIMEOUT);
});

// WI-0144: `primary-gates-rerun` runs the gates again on an unchanged primary tip, and `primary-gates-admit`
// lets one work item reach the integrator while the failing result recorded for the current tip holds the
// others. Built on the WI-0097 gate fixture (FIX-GATES-REPOSITORY).

/**
 * A gate that counts its runs in $WI0144_GATE_EFFECTS/count, prints the number of this run, and exits with the
 * status written in $WI0144_GATE_EFFECTS/status, so a test can make it pass or fail without a new commit. The
 * directory comes from the environment, so the configured command is the same in every fixture.
 */
const WI0144_TOGGLE_SCRIPT = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  'const effects = process.env.WI0144_GATE_EFFECTS;',
  "appendFileSync(join(effects, 'count'), 'run\\n');",
  "const run = readFileSync(join(effects, 'count'), 'utf8').split('\\n').filter(Boolean).length;",
  "const status = Number(readFileSync(join(effects, 'status'), 'utf8').trim());",
  'console.log(`toggle gate run ${run} exits ${status}`);',
  'process.exit(status);',
  '',
].join('\n');

const WI0144_TOGGLE_GATE = 'node gates/toggle.mjs';

interface WI0144Fixture {
  readonly root: string;
  readonly effects: string;
  readonly config: Record<string, unknown>;
}

/** The gate fixture with the toggle gate committed on master, set to exit with `status`, after a passing gate. */
async function wi0144Fixture(status: number): Promise<WI0144Fixture> {
  const { root, effects } = await gatesFixture();
  await commitOnMaster(root, 'gates/toggle.mjs', WI0144_TOGGLE_SCRIPT);
  await wi0144SetToggle(effects, status);
  const config = await setGates(root, [OK_GATE, WI0144_TOGGLE_GATE]);
  return { root, effects, config };
}

async function wi0144SetToggle(effects: string, status: number): Promise<void> {
  await writeFile(join(effects, 'status'), `${status}\n`);
}

/** The state script, as state() runs it, with the toggle gate's effects directory in its environment. */
async function wi0144State(root: string, effects: string, args: readonly string[]): Promise<StateRun> {
  const env = { ...gitEnvironment, WI0144_GATE_EFFECTS: effects };
  try {
    const { stdout } = await execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), ...args, '--repository', root], { encoding: 'utf8', env });
    return { status: 0, output: stdout.trim() ? JSON.parse(stdout) as Record<string, unknown> : {} };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { status: failed.code ?? 1, output: failed.stdout?.trim() ? JSON.parse(failed.stdout) as Record<string, unknown> : {} };
  }
}

const WI0144_RECORD = '.git/sdlc-orchestrator/primary-gates/master.json';

async function wi0144Record(root: string): Promise<string> {
  return readFile(join(root, WI0144_RECORD), 'utf8');
}

/** The last event of the fixture's event log. */
async function wi0144LastEvent(root: string): Promise<Record<string, unknown>> {
  const lines = (await readFile(join(root, '.git', 'sdlc-orchestrator', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean);
  return JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
}

/** A record or event without the fields that differ between two runs on different commits at different times. */
function wi0144Shape(value: Record<string, unknown>): Record<string, unknown> {
  const { at: _at, commit: _commit, ...rest } = value;
  return rest;
}

describe('sdlc-claude-entry primary-branch gate rerun and admission (WI-0144)', () => {
  // SDLC-TEST-CASE: WI-0144-10000000_TC-RERUN-PASS
  it('WI-0144-10000000_TC-RERUN-PASS a rerun on an unchanged tip replaces a failing result with a passing one, while plain primary-gates still reuses it', async () => {
    const { root, effects, config } = await wi0144Fixture(1);
    const counter = join(effects, 'count');
    const tip = await git(root, ['rev-parse', 'master']);
    const first = await wi0144State(root, effects, ['primary-gates']);
    expect(first.status).toBe(3);
    expect(await runs(counter)).toBe(1);

    // The gate would pass now, but primary-gates reuses the failing result recorded for this tip.
    await wi0144SetToggle(effects, 0);
    const reused = await wi0144State(root, effects, ['primary-gates']);
    expect(reused.status, 'reuse keeps the failing exit status').toBe(3);
    expect(reused.output, 'the recorded result is printed').toEqual(first.output);
    expect(await runs(counter), 'reuse runs no gate').toBe(1);

    const rerun = await wi0144State(root, effects, ['primary-gates-rerun']);
    expect(rerun.status).toBe(0);
    expect(await runs(counter), 'the rerun ran the gate exactly once more').toBe(2);
    const record = JSON.parse(await wi0144Record(root)) as Record<string, unknown> & GatesRecord;
    expect(record, 'recorded as printed').toEqual(rerun.output);
    expect(record).toMatchObject({ branch: 'master', commit: tip, passed: true });
    expect(record.gates.map((gate) => gate.command), 'every configured gate in order').toEqual([OK_GATE, WI0144_TOGGLE_GATE]);
    const event = await wi0144LastEvent(root);

    const shown = await showGates(root);
    expect(shown.show).toMatchObject({ branch: 'master', tip, current: true });
    expect(shown.show.result).toEqual(record);
    const classified = await classifyWith(root, config);
    expect(classified.item(W)?.stage).toBe('integrate');
    expect(classified.item(Z)?.stage).toBe('integrate');
    expect(classified.failures).toEqual([]);

    // A fresh primary-gates run in an identical fixture whose gate passes from the start.
    const fresh = await wi0144Fixture(0);
    const freshRun = await wi0144State(fresh.root, fresh.effects, ['primary-gates']);
    expect(freshRun.status).toBe(0);
    const freshRecord = JSON.parse(await wi0144Record(fresh.root)) as Record<string, unknown>;
    const freshEvent = await wi0144LastEvent(fresh.root);
    expect(Object.keys(record), 'the same keys in the same order').toEqual(Object.keys(freshRecord));
    expect(wi0144Shape(record), 'the same record apart from at and commit').toEqual(wi0144Shape(freshRecord));
    expect(Object.keys(event), 'the same event fields').toEqual(Object.keys(freshEvent));
    expect(wi0144Shape(event), 'the same event apart from at and commit').toEqual(wi0144Shape(freshEvent));
    expect(event).toMatchObject({ type: 'primary-gates', branch: 'master', commit: tip, passed: true, failing: [] });
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0144-10000000_TC-RERUN-STILL-FAILS
  it('WI-0144-10000000_TC-RERUN-STILL-FAILS a rerun whose gate still fails replaces the record with the new failing result', async () => {
    const { root, effects, config } = await wi0144Fixture(1);
    const counter = join(effects, 'count');
    const tip = await git(root, ['rev-parse', 'master']);
    const first = await wi0144State(root, effects, ['primary-gates']);
    expect(first.status).toBe(3);
    expect((first.output as unknown as GatesRecord).gates[1].summary).toContain('toggle gate run 1 exits 1');

    const rerun = await wi0144State(root, effects, ['primary-gates-rerun']);
    expect(rerun.status).toBe(3);
    expect(await runs(counter), 'the gates ran again').toBe(2);
    const record = JSON.parse(await wi0144Record(root)) as GatesRecord;
    expect(record, 'recorded as printed').toEqual(rerun.output);
    expect(record).toMatchObject({ branch: 'master', commit: tip, passed: false });
    expect(record.gates.map((gate) => gate.command)).toEqual([OK_GATE, WI0144_TOGGLE_GATE]);
    expect(record.gates[1]).toMatchObject({ passed: false, exitCode: 1 });
    expect(record.gates[1].summary, 'the second run').toContain('toggle gate run 2 exits 1');
    expect(record.gates[1].summary, 'not the first run').not.toContain('toggle gate run 1');

    const classified = await classifyWith(root, config);
    expect(classified.failures, 'still reported once').toHaveLength(1);
    expect(classified.failures[0]).toMatchObject({ branch: 'master', commit: tip, gates: [WI0144_TOGGLE_GATE] });
    expect(classified.item(W)?.stage, 'still held').toBe('blocked');
    expect(classified.item(Z)?.stage, 'still held').toBe('blocked');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0144-10000000_TC-RERUN-CANNOT-RUN
  it('WI-0144-10000000_TC-RERUN-CANNOT-RUN a rerun that cannot run the gates leaves the recorded result and the hold as they were', async () => {
    const { root, effects, config } = await wi0144Fixture(1);
    const counter = join(effects, 'count');
    // The primary tip declares a dependency; its checkout borrows the main checkout's node_modules while that exists.
    await commitOnMaster(root, 'package.json', `${JSON.stringify({ name: 'gates-fixture', private: true, dependencies: { 'left-pad': '1.0.0' } }, null, 2)}\n`);
    const tip = await git(root, ['rev-parse', 'master']);
    await mkdir(join(root, 'node_modules'));
    expect((await wi0144State(root, effects, ['primary-gates'])).status).toBe(3);
    expect(await runs(counter)).toBe(1);
    // While the checkout can be prepared, the rerun runs the gates.
    expect((await wi0144State(root, effects, ['primary-gates-rerun'])).status, 'the rerun runs while the checkout can be prepared').toBe(3);
    expect(await runs(counter)).toBe(2);

    await rm(join(root, 'node_modules'), { recursive: true });
    const recordBefore = await wi0144Record(root);
    const stateBefore = await stateSnapshot(root);
    const worktreesBefore = await git(root, ['worktree', 'list', '--porcelain']);
    const rerun = await wi0144State(root, effects, ['primary-gates-rerun']);
    expect(rerun.status, 'the checkout cannot be prepared').toBe(1);
    expect(await runs(counter), 'no gate ran').toBe(2);
    expect(await wi0144Record(root), 'the record is byte for byte as before').toBe(recordBefore);
    expect(await stateSnapshot(root), 'no state and no event written').toEqual(stateBefore);
    expect(await git(root, ['worktree', 'list', '--porcelain']), 'the checkout was removed').toBe(worktreesBefore);

    const classified = await classifyWith(root, config);
    expect(classified.failures, 'the hold stays').toHaveLength(1);
    expect(classified.failures[0]).toMatchObject({ branch: 'master', commit: tip });
    expect(classified.item(W)?.stage).toBe('blocked');
    expect(classified.item(Z)?.stage).toBe('blocked');
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0144-10000000_TC-ADMIT
  it('WI-0144-10000000_TC-ADMIT an admitted work item reaches the ordinary integrator while the other held item stays blocked', async () => {
    const { root, effects } = await gatesFixture();
    const config = await setGates(root, [OK_GATE, FAIL_GATE]);
    const unheld = await classifyWith(root, config);
    expect(unheld.item(W)?.stage).toBe('integrate');
    expect(unheld.item(Z)?.stage).toBe('integrate');
    const ordinary = unheld.start.find((entry) => entry.workItemId === W);
    expect(ordinary, 'W starts when no result is recorded').toBeDefined();

    expect((await wi0144State(root, effects, ['primary-gates'])).status).toBe(3);
    const tip = await git(root, ['rev-parse', 'master']);
    const admitted = await wi0144State(root, effects, ['primary-gates-admit', '--work-item', W]);
    expect(admitted.status).toBe(0);
    expect(admitted.output).toMatchObject({ workItemId: W, branch: 'master', commit: tip });

    const result = await classifyWith(root, config);
    expect(result.item(W)?.stage, 'the admitted item integrates').toBe('integrate');
    expect(result.start.find((entry) => entry.workItemId === W), 'the same start entry as without a result').toEqual(ordinary);
    expect(result.counts.integrate).toBe(1);
    const held = result.item(Z);
    expect(held?.stage, 'the other item is held').toBe('blocked');
    expect(held?.reason).toContain(tip);
    expect(held?.reason).toContain(FAIL_GATE);
    expect(result.start.find((entry) => entry.workItemId === Z)).toBeUndefined();
    expect(result.failures, 'reported once').toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ stage: 'needs-user', branch: 'master', commit: tip, gates: [FAIL_GATE] });
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0144-10000000_TC-ADMIT-LAPSES
  it('WI-0144-10000000_TC-ADMIT-LAPSES an admission no longer applies once the primary tip moves to another failing commit', async () => {
    const { root, effects } = await gatesFixture();
    const config = await setGates(root, [FAIL_GATE]);
    expect((await wi0144State(root, effects, ['primary-gates'])).status).toBe(3);
    expect((await wi0144State(root, effects, ['primary-gates-admit', '--work-item', W])).status).toBe(0);
    expect((await classifyWith(root, config)).item(W)?.stage, 'admitted for the first tip').toBe('integrate');

    const tip = await commitOnMaster(root, 'notes.txt', 'a new primary commit\n');
    expect((await wi0144State(root, effects, ['primary-gates'])).status).toBe(3);
    const result = await classifyWith(root, config);
    const held = result.item(W);
    expect(held?.stage, 'held again').toBe('blocked');
    expect(held?.reason, 'names the new tip').toContain(tip);
    expect(result.start.find((entry) => entry.workItemId === W)).toBeUndefined();
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ commit: tip });
  }, HOLD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0144-10000000_TC-ADMIT-REFUSED
  it('WI-0144-10000000_TC-ADMIT-REFUSED refuses an admission and writes nothing without a failing result for the current tip, and an admission changes nothing for an item that is not integrate-ready', async () => {
    const { root, effects } = await gatesFixture();
    await setGates(root, [OK_GATE]);
    const admit = async (id: string): Promise<StateRun> => wi0144State(root, effects, ['primary-gates-admit', '--work-item', id]);

    const empty = await stateSnapshot(root);
    expect((await admit(W)).status, 'no result recorded').toBe(1);
    expect(await stateSnapshot(root), 'nothing written without a result').toEqual(empty);

    expect((await wi0144State(root, effects, ['primary-gates'])).status).toBe(0);
    const passing = await stateSnapshot(root);
    expect((await admit(W)).status, 'a passing result').toBe(1);
    expect(await stateSnapshot(root), 'nothing written with a passing result').toEqual(passing);

    const config = await setGates(root, [FAIL_GATE]);
    const tip = await commitOnMaster(root, 'notes.txt', 'a failing primary commit\n');
    expect((await wi0144State(root, effects, ['primary-gates'])).status).toBe(3);
    const review = 'WI-0005';
    const without = (await classifyWith(root, config)).item(review);
    expect(without?.stage).toBe('review');

    const admitted = await admit(review);
    expect(admitted.status, 'the admission is recorded').toBe(0);
    const { readItemState } = await orchestratorLib();
    expect(readItemState(root, review)).toMatchObject({ primaryGatesAdmission: { branch: 'master', commit: tip } });
    const withAdmission = (await classifyWith(root, config)).item(review);
    expect(withAdmission?.stage, 'stage unchanged').toBe(without?.stage);
    expect(withAdmission?.reason, 'reason unchanged').toBe(without?.reason);

    // A failing result for an earlier commit is not one for the current tip.
    await commitOnMaster(root, 'notes.txt', 'another primary commit\n');
    const stale = await stateSnapshot(root);
    expect((await admit(W)).status, 'a failing result for an earlier commit').toBe(1);
    expect(await stateSnapshot(root), 'nothing written for an earlier commit').toEqual(stale);
  }, HOLD_TIMEOUT);
});

// WI-0152: the interim classifier blocks on dependencies on other repositories' work items as `work-item dispatch`
// does. Repository B is a second temporary repository (FIX-FOREIGN-REPO); HOME names, for one classification, a
// temporary directory whose .sdlc/config.json holds the registry (FIX-REGISTRY-HOME), and SDLC_CONFIG is unset.

interface WI0152Item {
  readonly workItemId: string;
  readonly stage: string;
  readonly dependsOn?: readonly string[];
  readonly reason: string;
}

/** The global work-item reference form of reference/v1. */
function wi0152Reference(repositoryId: string, workItemId: string): string {
  return `sdlc://repo/${encodeURIComponent(repositoryId)}/${workItemId}#work-item.json%23work-item/${workItemId}`;
}

/** A global task reference: neither a bare ID nor a global work-item reference. */
const WI0152_TASK_REFERENCE = `sdlc://repo/${encodeURIComponent('example.invalid/other/repository')}/WI-0009-20000000#task/WI-0009-20000000`;

/** FIX-FOREIGN-REPO: a repository whose master holds the given work items, each with the given status. */
async function wi0152Foreign(statuses: Readonly<Record<string, string>>, origin?: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-foreign-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  if (origin !== undefined) await git(root, ['remote', 'add', 'origin', origin]);
  await write(root, 'README.md', '# Foreign fixture\n');
  for (const [id, status] of Object.entries(statuses)) await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, status));
  await commitAll(root, 'foreign fixture');
  return root;
}

/** classifyRepository with HOME holding a configuration whose `repositories` is `registry`, and SDLC_CONFIG unset. */
async function wi0152Classify(root: string, registry: Readonly<Record<string, string>>): Promise<Map<string, WI0152Item>> {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-home-'));
  temporaryDirectories.push(home);
  await write(home, '.sdlc/config.json', `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: registry }, null, 2)}\n`);
  const saved = { HOME: process.env.HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  try {
    const { classifyRepository } = await preview();
    const items = classifyRepository(root).items as unknown as readonly WI0152Item[];
    return new Map(items.map((item) => [item.workItemId, item]));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * FIX-GIT-PROCESS-LOG: a `git` wrapper first on PATH that appends its arguments, one process per line, to a log and
 * runs the real git with them unchanged. Fixture commands run with gitEnvironment, captured before it is installed.
 */
async function wi0152RecordGit(): Promise<{ read(): Promise<string[][]>; restore(): void }> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-git-log-'));
  temporaryDirectories.push(directory);
  const realGit = (await execFileAsync('sh', ['-c', 'command -v git'], { encoding: 'utf8' })).stdout.trim();
  const log = join(directory, 'git.log');
  await writeFile(log, '');
  await write(directory, 'bin/git', `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
  await chmod(join(directory, 'bin', 'git'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${join(directory, 'bin')}:${saved ?? ''}`;
  return {
    read: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => line.split(' ')),
    restore: () => { process.env.PATH = saved; },
  };
}

/** The subcommand of one recorded process: the first argument after the `-C <path>` and `-c <setting>` options. */
function wi0152Subcommand(args: readonly string[]): string | undefined {
  let index = 0;
  while (args[index] === '-C' || args[index] === '-c') index += 2;
  return args[index];
}

const WI0152_TIMEOUT = 120_000;

describe('sdlc-claude-entry dispatch preview with dependencies on other repositories (WI-0152)', () => {
  // SDLC-TEST-CASE: WI-0152-10000000_TC-PREVIEW-FOREIGN
  it('WI-0152-10000000_TC-PREVIEW-FOREIGN blocks on foreign, current-repository global and invalid entries as work-item dispatch does', async () => {
    const foreign = await wi0152Foreign({ 'WI-0002': 'complete' }, 'https://example.invalid/owner/foreign.git');
    const entry = wi0152Reference('example.invalid/owner/foreign', 'WI-0002');
    const root = await fixture();
    await git(root, ['remote', 'add', 'origin', 'git@example.invalid:owner/current.git']);
    const current = wi0152Reference('example.invalid/owner/current', 'WI-0012');
    await commitOnPrimary(root, {
      [`${ITEMS}/WI-0010/work-item.json`]: workItem('WI-0010', 'planned', { dependsOn: [entry] }),
      [`${ITEMS}/WI-0006/work-item.json`]: workItem('WI-0006', 'planned', { dependsOn: [entry] }),
      [`${ITEMS}/WI-0011/work-item.json`]: workItem('WI-0011', 'planned', { dependsOn: [current] }),
      [`${ITEMS}/WI-0012/work-item.json`]: workItem('WI-0012', 'complete'),
      [`${ITEMS}/WI-0013/work-item.json`]: workItem('WI-0013', 'planned', { dependsOn: [WI0152_TASK_REFERENCE] }),
    }, 'WI-0152 dependents');

    const complete = await wi0152Classify(root, { other: foreign });
    expect(complete.get('WI-0010')?.stage).toBe('implement');
    expect(complete.get('WI-0006')?.stage).toBe('rework');
    expect(complete.get('WI-0011')?.stage).toBe('implement');

    await write(foreign, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'active'));
    await commitAll(foreign, 'WI-0002 active');
    await write(foreign, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'complete'));
    const incomplete = await wi0152Classify(root, { other: foreign });

    await git(foreign, ['checkout', '--quiet', '--', '.']);
    await git(foreign, ['rm', '--quiet', '-r', '--', `${ITEMS}/WI-0002`]);
    await git(foreign, ['commit', '--quiet', '-m', 'WI-0002 removed']);
    const missing = await wi0152Classify(root, { other: foreign });
    const unavailable = await wi0152Classify(root, { self: root });

    for (const [cause, items] of [['incomplete', incomplete], ['missing', missing], ['repository unavailable', unavailable]] as const) {
      for (const id of ['WI-0010', 'WI-0006']) {
        expect(items.get(id)?.stage, `${cause} ${id}`).toBe('blocked');
        expect(items.get(id)?.dependsOn, `${cause} ${id}`).toEqual([entry]);
        expect(items.get(id)?.reason, `${cause} ${id}`).toContain(`${cause === 'repository unavailable' ? 'example.invalid/owner/foreign' : 'other'}/WI-0002 (${cause})`);
      }
    }

    await commitOnPrimary(root, { [`${ITEMS}/WI-0012/work-item.json`]: workItem('WI-0012', 'active') }, 'WI-0012 active');
    const currentIncomplete = await wi0152Classify(root, { other: foreign });
    expect(currentIncomplete.get('WI-0011')?.stage).toBe('blocked');
    expect(currentIncomplete.get('WI-0011')?.dependsOn).toEqual([current]);

    for (const [name, items] of [['complete', complete], ['current incomplete', currentIncomplete]] as const) {
      expect(items.get('WI-0013')?.stage, name).toBe('blocked');
      expect(items.get('WI-0013')?.dependsOn, name).toEqual([WI0152_TASK_REFERENCE]);
      expect(items.get('WI-0013')?.reason, name).toContain(`${WI0152_TASK_REFERENCE} (invalid)`);
    }
  }, WI0152_TIMEOUT);

  // SDLC-TEST-CASE: WI-0152-10000000_TC-PREVIEW-GIT-PROCESSES
  it('WI-0152-10000000_TC-PREVIEW-GIT-PROCESSES reads a foreign repository with a number of git processes that does not grow with the records read, and never fetches', async () => {
    const counts: number[] = [];
    for (const dependencies of [['WI-0002'], ['WI-0002', 'WI-0003', 'WI-0004']]) {
      const foreign = await wi0152Foreign({ 'WI-0002': 'complete', 'WI-0003': 'complete', 'WI-0004': 'complete' });
      const root = await fixture();
      const ids = dependencies.map((_, index) => `WI-00${String(20 + index)}`);
      await commitOnPrimary(root, Object.fromEntries(ids.map((id, index) => [
        `${ITEMS}/${id}/work-item.json`,
        workItem(id, 'planned', { dependsOn: [wi0152Reference(`local/${foreign.split('/').at(-1)!}`, dependencies[index]!)] }),
      ])), 'WI-0152 dependents');
      const log = await wi0152RecordGit();
      let items: Map<string, WI0152Item>;
      try {
        items = await wi0152Classify(root, { other: foreign });
      } finally {
        log.restore();
      }
      const processes = await log.read();
      for (const id of ids) expect(items.get(id)?.stage, id).toBe('implement');
      for (const args of processes) expect(['fetch', 'pull', 'ls-remote', 'push'], args.join(' ')).not.toContain(wi0152Subcommand(args));
      counts.push(processes.filter((args) => args[0] === '-C' && args[1] === foreign).length);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBe(counts[0]);
  }, WI0152_TIMEOUT);
});

// WI-0197: `validate --work-item <ID>` runs the work-item validation of the sdlc checkout the state script
// belongs to, with the schemas of the worktree's own tree in the sdlc repository and the installed schemas
// elsewhere. Every case runs the state script and CLI of a disposable sdlc checkout (scripts, bin/, dist/,
// package.json and schemas/ of this checkout) with a temporary HOME and without the caller's SDLC_CONFIG.

const WI0197_TIMEOUT = 120_000;
const WI0197_ITEM = 'WI-0001';
const WI0197_BRANCH = 'WI-0001-tree-schemas';
const WI0197_RECORD = `${ITEMS}/${WI0197_ITEM}/work-item.json`;
const WI0197_SCHEMA = 'schemas/work-item/v4/work-item.schema.json';
const checkoutRoot = resolve(import.meta.dirname, '..');

interface ValidationResponse {
  readonly valid: boolean;
  readonly objects: ReadonlyArray<{ readonly findings?: readonly string[] }>;
}

/**
 * A work-item/v4 record of WI0197_ITEM whose context branch is WI0197_BRANCH. `omit` drops
 * `context.branch.rationale` (which only the schema requires) and `scope[0].reason`.
 */
function wi0197Record(omit: { readonly rationale?: boolean; readonly scopeReason?: boolean } = {}): string {
  const branch = { name: WI0197_BRANCH, created: true, ...(omit.rationale ? {} : { rationale: 'Isolates the change.' }) };
  const record = {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4',
    workItemId: WI0197_ITEM,
    status: 'active',
    title: 'tree schemas',
    objective: 'Validate with the schemas of the tree.',
    repository: { root: '/repository', authority: 'local' },
    context: { mergeTarget: { branch: 'master' }, branch },
    request: { source: 'conversation', text: 'request', sha256: '0'.repeat(64) },
    scope: [{ name: 'scope', description: 'The change.', ...(omit.scopeReason ? {} : { reason: 'The request.' }) }],
    nonGoals: [],
    requirements: {
      items: [{
        id: `${WI0197_ITEM}_REQ_001`, name: 'requirement', description: 'A requirement.', reason: 'The request.',
        acceptanceCriteria: [{ id: `${WI0197_ITEM}_REQ_001_AC_001`, description: 'A criterion.' }],
      }],
    },
    stepsPath: `${ITEMS}/${WI0197_ITEM}/steps/`,
    versionSuggestion: { impact: 'minor', rationale: 'A change.', disclaimer: 'Inferred.' },
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}

/**
 * A disposable sdlc checkout (disposableSdlc) that also holds this checkout's bin/, package.json and schemas/,
 * committed, and its built dist/, ignored as in this repository.
 */
async function disposableSdlcCli(): Promise<string> {
  const sdlc = await disposableSdlc({ '.gitignore': 'dist/\n' });
  for (const path of ['bin', 'schemas', 'package.json']) await cp(join(checkoutRoot, path), join(sdlc, path), { recursive: true });
  await commitAll(sdlc, 'cli and schemas');
  await cp(join(checkoutRoot, 'dist'), join(sdlc, 'dist'), { recursive: true });
  return sdlc;
}

/**
 * FIX-DISPOSABLE-SDLC-WORKTREE: a disposable sdlc checkout with a linked worktree `<base>/worktree` on
 * WI0197_BRANCH, the record's context branch, where a commit removes `rationale` from the `required` list of
 * `context.branch` in the work-item/v4 schema, which master still requires, and adds `record`.
 */
async function treeSchemasWorktree(record: string): Promise<{ readonly sdlc: string; readonly worktree: string }> {
  const sdlc = await disposableSdlcCli();
  const worktree = join(dirname(sdlc), 'worktree');
  await git(sdlc, ['worktree', 'add', '--quiet', '-b', WI0197_BRANCH, worktree, 'master']);
  const schemaPath = join(worktree, WI0197_SCHEMA);
  const schema = JSON.parse(await readFile(schemaPath, 'utf8')) as { properties: { context: { properties: { branch: { required: string[] } } } } };
  const branch = schema.properties.context.properties.branch;
  expect(branch.required, 'master requires context.branch.rationale').toContain('rationale');
  branch.required = branch.required.filter((name) => name !== 'rationale');
  await writeFile(schemaPath, `${JSON.stringify(schema, null, 2)}\n`);
  await write(worktree, WI0197_RECORD, record);
  await commitAll(worktree, 'drop rationale from the required properties and add the record');
  return { sdlc, worktree };
}

/** The environment of a run: Git isolated from the user's configuration, HOME `home`, no caller SDLC_CONFIG. */
function wi0197Environment(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...gitEnvironment, HOME: home };
  delete environment.SDLC_CONFIG;
  return { ...environment, ...extra };
}

/** Runs `node <args>` in `cwd` with the temporary HOME of `sdlc`. */
async function wi0197Run(sdlc: string, cwd: string, args: readonly string[], extra: Record<string, string> = {}): Promise<StateResult> {
  const home = sdlcHome(sdlc);
  await mkdir(home, { recursive: true });
  return withSourceRepository(home, sdlc, async () => {
    try {
      const { stdout, stderr } = await execFileAsync('node', args, { cwd, encoding: 'utf8', env: wi0197Environment(home, extra), maxBuffer: 16 * 1024 * 1024 });
      return { status: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  });
}

/** `STATE validate ...` of the disposable checkout `sdlc`, run in `cwd` as an agent runs it. */
async function stateValidate(sdlc: string, cwd: string, args: readonly string[], extra: Record<string, string> = {}): Promise<StateResult> {
  return wi0197Run(sdlc, cwd, [join(sdlc, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'validate', ...args], extra);
}

/** The disposable checkout's CLI run directly: `work-item validate --work-item <ID> --json` in `cwd`. */
async function cliValidate(sdlc: string, cwd: string, extra: Record<string, string> = {}): Promise<StateResult> {
  return wi0197Run(sdlc, cwd, [join(sdlc, 'bin', 'cli.js'), 'work-item', 'validate', '--work-item', WI0197_ITEM, '--json'], extra);
}

function validationResponse(run: StateResult): ValidationResponse {
  return JSON.parse(run.stdout) as ValidationResponse;
}

function findings(response: ValidationResponse): string[] {
  return response.objects.flatMap((object) => object.findings ?? []);
}

/** HEAD, the index and the porcelain status of a worktree. */
async function worktreeState(worktree: string): Promise<{ readonly head: string; readonly index: string; readonly status: string }> {
  return {
    head: await git(worktree, ['rev-parse', 'HEAD']),
    index: await git(worktree, ['ls-files', '--stage']),
    status: await git(worktree, ['status', '--porcelain', '--untracked-files=all']),
  };
}

describe('WI-0197 STATE validate with the schemas of the worktree\'s tree', () => {
  // SDLC-TEST-CASE: WI-0197-10000000_TC-TREE-SCHEMAS-ACCEPTED
  it('WI-0197-10000000_TC-TREE-SCHEMAS-ACCEPTED validate accepts a record that conforms to the linked worktree\'s schemas but not to the main checkout\'s', async () => {
    const { sdlc, worktree } = await treeSchemasWorktree(wi0197Record({ rationale: true }));

    const command = await stateValidate(sdlc, worktree, ['--work-item', WI0197_ITEM]);
    expect(command.status, command.stderr).toBe(0);
    const accepted = validationResponse(command);
    expect(accepted.valid, findings(accepted).join('\n')).toBe(true);

    const direct = await cliValidate(sdlc, worktree);
    expect(direct.status, 'the checkout\'s schemas reject the record').toBe(1);
    const refused = validationResponse(direct);
    expect(refused.valid).toBe(false);
    expect(findings(refused).some((finding) => finding.includes('rationale')), findings(refused).join('\n')).toBe(true);
  }, WI0197_TIMEOUT);

  // SDLC-TEST-CASE: WI-0197-10000000_TC-TREE-SCHEMAS-REFUSED
  it('WI-0197-10000000_TC-TREE-SCHEMAS-REFUSED validate still fails a record that violates the linked worktree\'s schemas, with the CLI\'s findings, and changes nothing', async () => {
    const { sdlc, worktree } = await treeSchemasWorktree(wi0197Record({ rationale: true, scopeReason: true }));
    const before = await worktreeState(worktree);

    const command = await stateValidate(sdlc, worktree, ['--work-item', WI0197_ITEM]);
    expect(command.status, command.stderr).toBe(1);
    const response = validationResponse(command);
    expect(response.valid).toBe(false);
    const reported = findings(response);
    expect(reported.some((finding) => finding.includes('reason')), reported.join('\n')).toBe(true);
    expect(reported.some((finding) => finding.includes('rationale')), 'the worktree\'s schemas do not require rationale').toBe(false);

    const direct = await cliValidate(sdlc, worktree);
    expect(direct.status).toBe(1);
    expect(findings(validationResponse(direct)).some((finding) => finding.includes('reason')), 'the direct run reports the same property').toBe(true);
    expect(await worktreeState(worktree), 'HEAD, index and status').toEqual(before);
  }, WI0197_TIMEOUT);

  // SDLC-TEST-CASE: WI-0197-10000000_TC-VALIDATE-USAGE
  it('WI-0197-10000000_TC-VALIDATE-USAGE validate refuses a missing or malformed --work-item', async () => {
    const { sdlc, worktree } = await treeSchemasWorktree(wi0197Record({ rationale: true }));
    const cases: ReadonlyArray<{ readonly args: readonly string[]; readonly problem: RegExp }> = [
      { args: [], problem: /missing --work-item/u },
      { args: ['--work-item', 'not-an-id'], problem: /"not-an-id" is not a work-item identifier/u },
    ];
    for (const { args, problem } of cases) {
      const run = await stateValidate(sdlc, worktree, args);
      expect(run.status, args.join(' ')).toBe(1);
      expect(run.stdout, args.join(' ')).toBe('');
      const lines = run.stderr.trimEnd().split('\n');
      expect(lines, args.join(' ')).toHaveLength(1);
      expect(lines[0], args.join(' ')).toMatch(/^sdlc-orchestrator-state: /u);
      expect(lines[0], 'the line names the problem with --work-item').toMatch(problem);
    }
  }, WI0197_TIMEOUT);

  // SDLC-TEST-CASE: WI-0197-10000000_TC-CONSUMER-INSTALLED-SCHEMAS
  it('WI-0197-10000000_TC-CONSUMER-INSTALLED-SCHEMAS validate keeps the installed CLI\'s schemas in a consumer repository that has a schemas/ directory of its own', async () => {
    const sdlc = await disposableSdlcCli();
    const consumer = join(dirname(sdlc), 'consumer');
    await mkdir(consumer);
    await git(consumer, ['init', '--quiet', '--initial-branch=master']);
    await write(consumer, 'schemas/README.md', 'The consumer\'s own schemas, none of them sdlc schemas.\n');
    await write(consumer, WI0197_RECORD, wi0197Record());
    await commitAll(consumer, 'consumer schemas and record');

    const command = await stateValidate(sdlc, consumer, ['--work-item', WI0197_ITEM]);
    expect(command.status, command.stderr).toBe(0);
    expect(validationResponse(command).valid, findings(validationResponse(command)).join('\n')).toBe(true);
    const direct = await cliValidate(sdlc, consumer);
    expect(direct.status, direct.stderr).toBe(0);
    expect(validationResponse(direct).valid).toBe(true);
  }, WI0197_TIMEOUT);

  // SDLC-TEST-CASE: WI-0197-10000000_TC-CALLER-CONFIG-KEPT
  it('WI-0197-10000000_TC-CALLER-CONFIG-KEPT validate keeps the caller\'s SDLC_CONFIG layer when it selects the worktree\'s schemas', async () => {
    const { sdlc, worktree } = await treeSchemasWorktree(wi0197Record({ rationale: true }));
    const layer = join(dirname(sdlc), 'caller-config');
    const config = `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', unsupportedByTheCaller: true }, null, 2)}\n`;
    await write(layer, 'config.json', config);

    const command = await stateValidate(sdlc, worktree, ['--work-item', WI0197_ITEM], { SDLC_CONFIG: layer });
    expect(command.status, command.stdout).toBe(1);
    expect(command.stderr).toContain('unsupportedByTheCaller');
    expect(command.stdout, 'no passing response').not.toMatch(/"valid": true/u);
    const direct = await cliValidate(sdlc, worktree, { SDLC_CONFIG: layer });
    expect(direct.status).toBe(1);
    expect(direct.stderr).toContain('unsupportedByTheCaller');
    expect(await readFile(join(layer, 'config.json'), 'utf8'), 'the caller\'s layer is unchanged').toBe(config);
  }, WI0197_TIMEOUT);
});

interface ReloadReport {
  readonly caps: Record<string, number>;
  readonly steward: { readonly every: number };
  readonly attention: ReadonlyArray<{ readonly kind: string; readonly stage: string; readonly reason: string }>;
  readonly items: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly claimedBy?: string }>;
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
}

interface SessionLib {
  recordSession(root: string, session: { overrides?: Record<string, unknown> }): Record<string, unknown>;
}

const RELOAD_TIMEOUT = DISPATCH_TEST_TIME_LIMIT_MS;

/** A complete, valid fixture configuration; tests change copies of it. */
const BASE_CONFIG = {
  caps: { planner: 2, strategyReviewer: 1, implementer: 1, reviewer: 1, scopeRequestReviewer: 1, requestAcceptor: 1, integratorPerTarget: 1, rebaser: 1 },
  planner: { model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 },
  advisor: 'off',
  stewardEvery: 5,
  reviewRounds: 3,
  strategyRounds: 3,
  staleLock: 'needs-user',
  gates: ['gate one', 'gate two'],
  gateConcurrency: 2,
  commitTrailer: '',
};

function withChanges(changes: Record<string, unknown>): Record<string, unknown> {
  return { ...structuredClone(BASE_CONFIG), ...changes };
}

/**
 * Writes the fixture configuration file as the config.json of its own temporary directory, which SDLC_CONFIG names
 * until the test ends (the environment layer, the one configuration layer that needs no repository identity), and
 * returns its path.
 */
async function configFile(content: Record<string, unknown>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-orchestrator-config-'));
  temporaryDirectories.push(directory);
  const path = join(directory, 'config.json');
  await writeFile(path, `${JSON.stringify(content, null, 2)}\n`);
  process.env.SDLC_CONFIG = directory;
  return path;
}

afterEach(() => {
  delete process.env.SDLC_CONFIG;
});

/** Records the session as scripts/launch.mjs does, with the launch overrides (the layer files are read at every classification). */
async function recordSession(root: string, _file: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const { recordSession: record } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as SessionLib;
  record(root, { overrides });
}

async function reclassify(root: string): Promise<ReloadReport> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): ReloadReport };
  return classifyRepository(root);
}

/** Runs the state script and returns its exit code and raw standard output (gates print plain lines). */
async function stateText(root: string, args: readonly string[]): Promise<{ status: number; stdout: string }> {
  const { status, stdout } = await runStateCommand([...args, '--repository', root], gitEnvironment);
  return { status, stdout: stdout.trim() };
}

async function printedConfig(root: string): Promise<Record<string, unknown>> {
  const printed = await stateText(root, ['config']);
  expect(printed.status, 'config exits 0').toBe(0);
  return JSON.parse(printed.stdout) as Record<string, unknown>;
}

async function configChangedEvents(root: string): Promise<Array<{ type: string; config: Record<string, unknown> }>> {
  let text = '';
  try {
    text = await readFile(join(root, '.git', 'sdlc-orchestrator', 'events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { type: string; config: Record<string, unknown> }).filter((event) => event.type === 'config-changed');
}

function configInvalid(report: ReloadReport): ReloadReport['attention'] {
  return report.attention.filter((entry) => entry.kind === 'config-invalid');
}

function started(report: ReloadReport, agent: string): number {
  return report.start.filter((entry) => entry.agent === agent).length;
}

function stageOf(report: ReloadReport, id: string): string | undefined {
  return report.items.find((item) => item.workItemId === id)?.stage;
}

describe('sdlc-claude-entry configuration reload (WI-0099)', () => {
  // SDLC-TEST-CASE: WI-0099-10000000_TC-RELOAD-CLASSIFICATION
  it('WI-0099-10000000_TC-RELOAD-CLASSIFICATION applies a valid file change at the next classification', async () => {
    const { root } = await planningFixture();
    const file = await configFile(BASE_CONFIG);
    await recordSession(root, file);

    const before = await reclassify(root);
    expect(before.caps.implementer, 'initial implementer cap').toBe(1);
    expect(started(before, 'sdlc-implementer'), 'one implementer under cap 1').toBe(1);
    expect(stageOf(before, 'WI-0006'), 'review round 1 under reviewRounds 3').toBe('rework');
    expect(stageOf(before, 'WI-0001'), 'strategy round 1 under strategyRounds 3').toBe('plan-revise');
    expect(before.steward.every).toBe(5);

    // The cap in its own edit, so the round limits cannot change the start count.
    const capEdit = withChanges({ caps: { ...BASE_CONFIG.caps, implementer: 2 } });
    await writeFile(file, `${JSON.stringify(capEdit)}\n`);
    const capped = await reclassify(root);
    expect(capped.caps, 'caps follow the file').toEqual(capEdit.caps);
    expect(started(capped, 'sdlc-implementer'), 'two implementers under cap 2').toBe(2);

    const roundsEdit = { ...capEdit, reviewRounds: 1, strategyRounds: 1, stewardEvery: 7 };
    const text = `${JSON.stringify(roundsEdit, null, 2)}\n`;
    await writeFile(file, text);
    const after = await reclassify(root);
    expect(stageOf(after, 'WI-0006'), 'review round 1 reaches reviewRounds 1').toBe('needs-user');
    expect(stageOf(after, 'WI-0001'), 'strategy round 1 reaches strategyRounds 1').toBe('needs-user');
    expect(after.steward.every, 'steward interval follows the file').toBe(7);
    expect(await readFile(file, 'utf8'), 'the configuration file is not written').toBe(text);
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-RELOAD-STATE-SCRIPT
  it('WI-0099-10000000_TC-RELOAD-STATE-SCRIPT prints the new gates and values from the state script after the next classification', async () => {
    const root = await fixture();
    const file = await configFile(BASE_CONFIG);
    await recordSession(root, file);
    const text = `${JSON.stringify(withChanges({ gates: ['gate three', 'gate one'], reviewRounds: 2 }), null, 2)}\n`;
    await writeFile(file, text);

    expect((await stateText(root, ['gates'])).stdout, 'old gates before the classification').toBe('gate one\ngate two');
    expect((await stateText(root, ['config', '--key', 'reviewRounds'])).stdout, 'old reviewRounds before the classification').toBe('3');
    await reclassify(root);
    const gates = await stateText(root, ['gates']);
    expect(gates.status).toBe(0);
    expect(gates.stdout, 'new gates, one per line, in file order').toBe('gate three\ngate one');
    expect((await stateText(root, ['config', '--key', 'reviewRounds'])).stdout, 'new reviewRounds').toBe('2');
    expect(await readFile(file, 'utf8'), 'the configuration file is not written').toBe(text);
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-LAUNCH-OPTIONS-PRECEDENCE
  it('WI-0099-10000000_TC-LAUNCH-OPTIONS-PRECEDENCE keeps launch options over the file when the file changes the same keys', async () => {
    const root = await fixture();
    const file = await configFile(BASE_CONFIG);
    await recordSession(root, file, { caps: { implementer: 2 }, gates: ['launch gate'] });
    await writeFile(file, `${JSON.stringify(withChanges({ caps: { ...BASE_CONFIG.caps, implementer: 3 }, gates: ['file gate'], stewardEvery: 9 }))}\n`);

    const report = await reclassify(root);
    const config = await printedConfig(root);
    expect(report.caps.implementer, 'launch cap in the report').toBe(2);
    expect((config.caps as Record<string, number>).implementer, 'launch cap in the configuration').toBe(2);
    expect(config.gates, 'launch gates').toEqual(['launch gate']);
    expect(config.stewardEvery, 'the rest of the edit applies').toBe(9);
    expect(report.steward.every).toBe(9);
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-LEGACY-SESSION-KEEPS-CONFIG
  it('WI-0099-10000000_TC-LEGACY-SESSION-KEEPS-CONFIG keeps the configuration of a session stored without a record of its options', async () => {
    const root = await fixture();
    const stored = withChanges({ caps: { ...BASE_CONFIG.caps, implementer: 4 } });
    const storedPath = join(root, '.git', 'sdlc-orchestrator', 'config.json');
    await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify(stored, null, 2)}\n`);
    const bytes = await readFile(storedPath, 'utf8');

    for (const run of [1, 2]) {
      const report = await reclassify(root);
      expect(report.caps, `classification ${run} keeps the stored caps`).toEqual(stored.caps);
      expect(configInvalid(report), `classification ${run} reports nothing`).toEqual([]);
    }
    // WI-0237: a stored configuration without urgentCaps is read with the default urgent caps.
    const urgentCaps = { planner: 3, strategyReviewer: 3, implementer: 3, reviewer: 3, scopeRequestReviewer: 3 };
    expect(await printedConfig(root), 'config prints the stored configuration').toEqual({ ...stored, urgentCaps, stabilityImproverEvery: 5, acceptance: 'off', scoring: 'off', worktreePreparation: [], testRunners: [], sdlcSourceRepository: null, modelPolicy: null, modelFunction: { timeoutMs: 2000, maxTimeoutMs: 10000 } });
    expect(await readFile(storedPath, 'utf8'), 'the stored configuration is not rewritten').toBe(bytes);
    expect(await configChangedEvents(root), 'no change is logged').toEqual([]);
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-RUNNING-AGENT-KEEPS-VALUES
  it('WI-0099-10000000_TC-RUNNING-AGENT-KEEPS-VALUES keeps the values of a work item claimed before a change and gives the new ones to a later claim', async () => {
    const root = await fixture();
    const file = await configFile(BASE_CONFIG);
    await recordSession(root, file);
    expect((await state(root, ['claim', '--work-item', 'WI-0002', '--stage', 'implement', '--agent', 'sdlc-implementer'])).status, 'first claim').toBe(0);
    const claimBefore = ((await state(root, ['status'])).output.claims as Array<Record<string, unknown>>).find((claim) => claim.workItemId === 'WI-0002');

    await writeFile(file, `${JSON.stringify(withChanges({ gates: ['new gate'], reviewRounds: 5 }))}\n`);
    const report = await reclassify(root);
    expect((await state(root, ['claim', '--work-item', 'WI-0006', '--stage', 'rework', '--agent', 'sdlc-implementer'])).status, 'second claim').toBe(0);

    expect((await stateText(root, ['gates', '--work-item', 'WI-0002'])).stdout, 'first work item keeps its gates').toBe('gate one\ngate two');
    expect((await stateText(root, ['config', '--work-item', 'WI-0002', '--key', 'reviewRounds'])).stdout, 'first work item keeps reviewRounds').toBe('3');
    expect((await stateText(root, ['gates', '--work-item', 'WI-0006'])).stdout, 'second work item gets the new gates').toBe('new gate');
    expect((await stateText(root, ['config', '--work-item', 'WI-0006', '--key', 'reviewRounds'])).stdout, 'second work item gets the new reviewRounds').toBe('5');
    expect((await stateText(root, ['gates'])).stdout, 'without a work item: the new gates').toBe('new gate');

    const claims = (await state(root, ['status'])).output.claims as Array<Record<string, unknown>>;
    expect(claims.find((claim) => claim.workItemId === 'WI-0002'), 'the first claim is unchanged').toEqual(claimBefore);
    expect(claimBefore).toMatchObject({ agent: 'sdlc-implementer', stage: 'implement' });
    expect(report.items.find((item) => item.workItemId === 'WI-0002')?.claimedBy, 'the claimed item').toBe('sdlc-implementer');
    expect(report.start.find((entry) => entry.workItemId === 'WI-0002'), 'the claimed item is not started again').toBeUndefined();
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-INVALID-JSON-KEEPS-LAST-VALID
  it('WI-0099-10000000_TC-INVALID-JSON-KEEPS-LAST-VALID keeps the last valid configuration for a file that is not JSON and reports it as one attention entry', async () => {
    const root = await fixture();
    const file = await configFile(BASE_CONFIG);
    // The last valid configuration differs from the built-in defaults in a launch option (implementer 4)
    // and in file values outside the options (reviewer 2, stewardEvery 6), so a fallback to the defaults,
    // or to the options over the defaults, is detected.
    await recordSession(root, file, { caps: { implementer: 4 } });
    const valid = withChanges({ caps: { ...BASE_CONFIG.caps, reviewer: 2 }, stewardEvery: 6 });
    const lastValidCaps = { ...valid.caps, implementer: 4 };
    await writeFile(file, `${JSON.stringify(valid)}\n`);
    await reclassify(root);
    const lastValid = await printedConfig(root);
    expect(lastValid.caps, 'the valid change is in force').toEqual(lastValidCaps);
    expect(lastValid.stewardEvery, 'the valid steward interval is in force').toBe(6);
    const events = (await configChangedEvents(root)).length;

    const invalid = '{ "caps": { "implementer": 3 }\n';
    await writeFile(file, invalid);
    for (const run of [1, 2]) {
      const report = await reclassify(root);
      const entries = configInvalid(report);
      expect(entries, `classification ${run}: one config-invalid entry`).toHaveLength(1);
      expect(entries[0].stage, `classification ${run}: asks the user`).toBe('needs-user');
      expect(entries[0].reason, `classification ${run}: names the file`).toContain(file);
      expect(entries[0].reason, `classification ${run}: names the problem`).toContain('not valid JSON');
      expect(report.caps, `classification ${run}: last valid caps`).toEqual(lastValidCaps);
      expect(report.steward.every, `classification ${run}: last valid steward interval`).toBe(6);
    }
    expect(await printedConfig(root), 'config prints the last valid configuration').toEqual(lastValid);
    expect((await configChangedEvents(root)).length, 'no change is logged').toBe(events);
    expect(await readFile(file, 'utf8'), 'the invalid file is not repaired').toBe(invalid);
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-INVALID-VALUES-THEN-VALID
  it('WI-0099-10000000_TC-INVALID-VALUES-THEN-VALID keeps the last valid configuration for a file that fails the checks until it is fixed', async () => {
    const root = await fixture();
    const file = await configFile(BASE_CONFIG);
    // The last valid configuration differs from the built-in defaults in a file value outside the launch
    // options (implementer 1) and in a launch option (stewardEvery 7), so a fallback to the defaults, or to
    // the options over the defaults, is detected.
    await recordSession(root, file, { stewardEvery: 7 });

    await writeFile(file, `${JSON.stringify(withChanges({ caps: { ...BASE_CONFIG.caps, integratorPerTarget: 2 } }))}\n`);
    const rejected = await reclassify(root);
    const entries = configInvalid(rejected);
    expect(entries, 'one config-invalid entry').toHaveLength(1);
    expect(entries[0].stage).toBe('needs-user');
    expect(entries[0].reason, 'names the file').toContain(file);
    expect(entries[0].reason, 'names the problem').toContain('caps.integratorPerTarget');
    expect(rejected.caps.integratorPerTarget, 'the invalid value is not applied').toBe(1);
    expect(rejected.caps, 'the last valid caps').toEqual(BASE_CONFIG.caps);
    expect(rejected.steward.every, 'the last valid steward interval').toBe(7);
    const printed = await printedConfig(root);
    expect((printed.caps as Record<string, number>).integratorPerTarget, 'config keeps the last valid value').toBe(1);
    expect(printed.caps, 'config keeps the last valid caps').toEqual(BASE_CONFIG.caps);

    const fixed = withChanges({ caps: { ...BASE_CONFIG.caps, reviewer: 2 } });
    await writeFile(file, `${JSON.stringify(fixed)}\n`);
    const after = await reclassify(root);
    expect(configInvalid(after), 'the entry is gone once the file is valid').toEqual([]);
    expect(after.caps, 'the fixed file applies').toEqual(fixed.caps);
    expect(after.steward.every, 'the launch option still applies').toBe(7);
  }, RELOAD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0099-10000000_TC-CHANGE-EVENT
  it('WI-0099-10000000_TC-CHANGE-EVENT logs each change of the effective configuration once with the new values', async () => {
    const root = await fixture();
    const file = await configFile(BASE_CONFIG);
    await recordSession(root, file);
    await reclassify(root);
    await reclassify(root);
    expect(await configChangedEvents(root), 'an unchanged file logs nothing').toEqual([]);

    await writeFile(file, `${JSON.stringify(withChanges({ stewardEvery: 8 }))}\n`);
    await reclassify(root);
    const logged = await configChangedEvents(root);
    expect(logged, 'one event for the change').toHaveLength(1);
    expect(logged[0].config, 'the event carries the new effective configuration').toEqual(await printedConfig(root));
    expect(logged[0].config.stewardEvery, 'with the changed value').toBe(8);
    await reclassify(root);
    expect(await configChangedEvents(root), 'the change is not logged again').toHaveLength(1);
  }, RELOAD_TIMEOUT);
});

// WI-0149: a repository's own configuration file is a layer between the shared files and the launch options.
// WI-0283 moved that file: it is now the per-user repository file `<sdlc home>/repositories/<slug>-<id8>/config.json`
// (every key), and `.claude/sdlc-orchestrator.json` is no layer any more. The launch tests run scripts/launch.mjs as
// a process against temporary repositories, with a temporary HOME and a stub `claude` first on PATH; they assert only
// keys the repository file sets, the layers read, or comparisons between two runs, never values of a file of the
// sdlc checkout.

const WI0149_TIMEOUT = 60_000;
const sdlcCheckout = resolve(import.meta.dirname, '..');
const launcher = join(sdlcCheckout, 'scripts', 'launch.mjs');

interface LaunchRepository {
  readonly root: string;
  readonly file: string;
  readonly env: NodeJS.ProcessEnv;
}

interface LaunchRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface PrintedConfig {
  readonly layers: Array<{ readonly layer: string; readonly location: string | null; readonly present: boolean }>;
  readonly origins: Record<string, string>;
  readonly config: Record<string, unknown> & { caps: Record<string, number>; planner: Record<string, unknown>; reviewRounds: number; gates: string[] };
}

// FIX-LAUNCH-REPOSITORY: a Git repository on master, with a temporary HOME and a stub `claude` that fails, so a
// run that wrongly reaches the preflight never starts Claude Code.
async function launchRepository(): Promise<LaunchRepository> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0149-launch-')));
  temporaryDirectories.push(parent);
  const root = join(parent, 'repository');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  const bin = join(parent, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 1\n');
  await chmod(join(bin, 'claude'), 0o755);
  await mkdir(join(parent, 'home'));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) env[key] = value;
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: join(parent, 'home'), PATH: `${bin}:${process.env.PATH ?? ''}` });
  delete env.SDLC_HOME;
  return { root, file: await perUserRepositoryFile(join(parent, 'home', '.sdlc'), root), env };
}

/** `<sdlc home>/repositories/<slug>-<id8>/config.json` of the repository at `root`, by the identity function of WI-0281. */
async function perUserRepositoryFile(sdlcHome: string, root: string): Promise<string> {
  const identity = await repositoryIdentity(root);
  return join(sdlcHome, 'repositories', `${identity.slug}-${identity.id.slice(0, 8)}`, 'config.json');
}

async function writeRepositoryConfig(repository: LaunchRepository, content: unknown): Promise<void> {
  await mkdir(dirname(repository.file), { recursive: true });
  await writeFile(repository.file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

/** The names of the layers a printed configuration read. */
function presentLayers(printed: PrintedConfig): string[] {
  return printed.layers.filter((layer) => layer.present).map((layer) => layer.layer);
}

function launch(repository: LaunchRepository, args: readonly string[], target = repository.root): LaunchRun {
  const result = spawnSync(process.execPath, [launcher, '--repository', target, ...args], { encoding: 'utf8', env: repository.env, cwd: repository.root });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function printConfig(repository: LaunchRepository, args: readonly string[] = [], target?: string): PrintedConfig {
  const run = launch(repository, ['--print-config', ...args], target);
  expect(run.status, run.stderr).toBe(0);
  const printed = JSON.parse(run.stdout) as PrintedConfig;
  expect(Object.keys(printed).sort(), 'one cli-config-show/v1 document').toEqual(['config', 'layers', 'origins', 'repository', 'schema']);
  return printed;
}

/** Objects merge key by key; arrays and scalars replace, as the configuration layers are documented to merge. */
function overlay(base: unknown, layer: unknown): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isRecord(base) || !isRecord(layer)) return structuredClone(layer);
  const result: Record<string, unknown> = structuredClone(base);
  for (const [key, value] of Object.entries(layer)) result[key] = key in result ? overlay(result[key], value) : structuredClone(value);
  return result;
}

async function defaultConfig(): Promise<Record<string, unknown>> {
  const { DEFAULT_CONFIG } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: Record<string, unknown> };
  return structuredClone(DEFAULT_CONFIG);
}

async function storedConfig(root: string): Promise<string> {
  return readFile(join(root, '.git', 'sdlc-orchestrator', 'config.json'), 'utf8');
}

describe('sdlc-claude-entry repository orchestrator configuration (WI-0149)', () => {
  // SDLC-TEST-CASE: WI-0149-10000000_TC-LAYERED-PRINT-CONFIG
  it('WI-0149-10000000_TC-LAYERED-PRINT-CONFIG prints the repository file\'s keys over the sdlc file and under the launch options, with the files read', async () => {
    const repository = await launchRepository();
    const base = printConfig(repository);
    const layer = {
      caps: { implementer: base.config.caps.implementer + 1 },
      planner: { upgradeAfterFailedRounds: (base.config.planner.upgradeAfterFailedRounds as number) + 1 },
      reviewRounds: base.config.reviewRounds + 1,
    };
    await writeRepositoryConfig(repository, layer);

    const layered = printConfig(repository);
    expect(presentLayers(layered), 'the defaults, then the repository file').toEqual(['defaults', 'user-repository']);
    expect(layered.layers.find((entry) => entry.layer === 'user-repository')?.location, 'read from the per-user repository file').toBe(repository.file);
    const expected = structuredClone(base.config);
    expected.caps.implementer = layer.caps.implementer;
    expected.planner.upgradeAfterFailedRounds = layer.planner.upgradeAfterFailedRounds;
    expected.reviewRounds = layer.reviewRounds;
    expect(layered.config, 'the file\'s keys over the run without it; every other key unchanged').toEqual(expected);

    const implementers = layer.caps.implementer + 1;
    const withOption = printConfig(repository, ['--implementers', String(implementers)]);
    expect(presentLayers(withOption)).toEqual(['defaults', 'user-repository', 'flags']);
    expect(withOption.config, 'the option over the file; the file\'s other keys kept').toEqual({ ...expected, caps: { ...expected.caps, implementer: implementers } });
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-GATES-REPLACE
  it('WI-0149-10000000_TC-GATES-REPLACE replaces the sdlc file\'s gates with the repository file\'s, and those with --gate', async () => {
    const repository = await launchRepository();
    const gates = ['wi0149 repository gate one', 'wi0149 repository gate two'];
    await writeRepositoryConfig(repository, { gates });
    expect(printConfig(repository).config.gates, 'exactly the repository file\'s gates').toEqual(gates);
    const options = ['wi0149 option gate one', 'wi0149 option gate two'];
    expect(printConfig(repository, ['--gate', options[0], '--gate', options[1]]).config.gates, 'exactly the --gate values').toEqual(options);
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-INVALID-REPOSITORY-FILE
  it('WI-0149-10000000_TC-INVALID-REPOSITORY-FILE refuses a repository file with a rejected value, an unknown key or invalid JSON, naming the file and the key', async () => {
    const repository = await launchRepository();
    const cases = [
      { content: { caps: { implementer: 0 } }, key: 'caps.implementer' },
      { content: { wi0149UnknownKey: true }, key: 'wi0149UnknownKey' },
      { content: '{ "caps": { "implementer": 3 }\n', key: undefined },
    ];
    for (const { content, key } of cases) {
      await writeRepositoryConfig(repository, content);
      for (const mode of ['--print-config', '--dry-run']) {
        const run = launch(repository, [mode]);
        const label = `${mode} with ${typeof content === 'string' ? 'invalid JSON' : JSON.stringify(content)}`;
        expect(run.status, `${label}: exit 1`).toBe(1);
        expect(run.stdout, `${label}: nothing on stdout`).toBe('');
        expect(run.stderr, `${label}: names the repository file`).toContain(repository.file);
        if (key !== undefined) expect(run.stderr, `${label}: names the key`).toContain(key);
      }
    }
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-DOCUMENTED
  it('WI-0149-10000000_TC-DOCUMENTED documents the repository file and the precedence in SKILL.md and launch.mjs --help', async () => {
    const help = spawnSync(process.execPath, [launcher, '--help'], { encoding: 'utf8' });
    expect(help.status, help.stderr).toBe(0);
    const texts = { 'SKILL.md': await readFile(join(sdlcCheckout, 'SKILL.md'), 'utf8'), 'launch.mjs --help': help.stdout };
    for (const [name, text] of Object.entries(texts)) {
      const flat = text.replace(/\s+/gu, ' ');
      // WI-0283 replaced the four layers by six: the layers in order, each with its path, and the gates rule.
      expect(flat, `${name}: the six layers in order`).toMatch(/defaults\W.*\buser\W.*user-repository\W.*\brepository\W.*\benvironment\W.*\bflags\b/u);
      expect(flat, `${name}: the per-user repository file`).toContain('<sdlc home>/repositories/<slug>-<id8>/config.json');
      expect(flat, `${name}: the committed file`).toContain('.sdlc/config.json');
      expect(flat, `${name}: the gates rule`).toMatch(/gates?\b.*replace|replace.*\bgates?\b/iu);
    }
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-SESSION-LAYERED-RELOAD
  it('WI-0149-10000000_TC-SESSION-LAYERED-RELOAD records and reloads the session configuration with the repository file layered in', async () => {
    const root = await fixture();
    const defaults = await defaultConfig();
    const defaultCaps = defaults.caps as Record<string, number>;
    // The user file (<sdlc home>/config.json) sets stewardEvery (the repository file sets it too) and reviewRounds (it
    // does not); the launch option sets caps.implementer, which the repository file sets too.
    const userFile = join(process.env.HOME!, '.sdlc', 'config.json');
    await mkdir(dirname(userFile), { recursive: true });
    await writeFile(userFile, `${JSON.stringify({ stewardEvery: 6, reviewRounds: 4 })}\n`);
    const repositoryFile = await perUserRepositoryFile(join(process.env.HOME!, '.sdlc'), root);
    await mkdir(dirname(repositoryFile), { recursive: true });
    await writeFile(repositoryFile, `${JSON.stringify({ stewardEvery: 8, caps: { implementer: 3 }, gates: ['repository gate'] })}\n`);
    await recordSession(root, '', { caps: { implementer: 2 } });
    const recorded = { ...defaults, stewardEvery: 8, reviewRounds: 4, caps: { ...defaultCaps, implementer: 2 }, gates: ['repository gate'] };
    expect(JSON.parse(await storedConfig(root)), 'recorded: defaults, user file, repository file, option').toEqual(recorded);

    await writeFile(repositoryFile, `${JSON.stringify({ stewardEvery: 9, caps: { implementer: 5 }, gates: ['repository gate two'] })}\n`);
    const report = await reclassify(root);
    const reloaded = { ...recorded, stewardEvery: 9, gates: ['repository gate two'] };
    expect(JSON.parse(await storedConfig(root)), 'reloaded: the repository file\'s new values under the option').toEqual(reloaded);
    expect(report.steward.every, 'the report has the new value').toBe(9);
    expect(report.caps.implementer, 'the option still wins').toBe(2);
    expect(configInvalid(report)).toEqual([]);
    expect(await printedConfig(root), 'the state script prints the layered result').toEqual(reloaded);
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-SESSION-INVALID-REPOSITORY-FILE
  it('WI-0149-10000000_TC-SESSION-INVALID-REPOSITORY-FILE keeps the last valid layered configuration when the repository file becomes invalid in a session', async () => {
    const root = await fixture();
    const userFile = join(process.env.HOME!, '.sdlc', 'config.json');
    await mkdir(dirname(userFile), { recursive: true });
    await writeFile(userFile, `${JSON.stringify({ stewardEvery: 6 })}\n`);
    const repositoryFile = await perUserRepositoryFile(join(process.env.HOME!, '.sdlc'), root);
    await mkdir(dirname(repositoryFile), { recursive: true });
    await writeFile(repositoryFile, `${JSON.stringify({ caps: { reviewer: 2 } })}\n`);
    await recordSession(root, '');
    const lastValid = await storedConfig(root);
    expect((JSON.parse(lastValid) as { caps: Record<string, number> }).caps.reviewer, 'the repository file is in the recorded configuration').toBe(2);

    await writeFile(repositoryFile, `${JSON.stringify({ caps: { implementer: 0 } })}\n`);
    for (const run of [1, 2]) {
      const report = await reclassify(root);
      const entries = configInvalid(report);
      expect(entries, `classification ${run}: one config-invalid entry`).toHaveLength(1);
      expect(entries[0].reason, `classification ${run}: names the repository file as the invalid file`).toContain(`configuration file ${repositoryFile} is not valid`);
      expect(entries[0].reason, `classification ${run}: names the key`).toContain('caps.implementer');
      expect(report.caps, `classification ${run}: the last valid caps`).toEqual((JSON.parse(lastValid) as { caps: Record<string, number> }).caps);
      expect(report.steward.every, `classification ${run}: the last valid steward interval`).toBe(6);
    }
    expect(await storedConfig(root), 'config.json keeps the last valid layered result').toBe(lastValid);
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-LEGACY-SESSION-NO-REPOSITORY-LAYER
  it('WI-0149-10000000_TC-LEGACY-SESSION-NO-REPOSITORY-LAYER keeps a session recorded without a repository file as it was launched', async () => {
    const root = await fixture();
    const file = await configFile({ stewardEvery: 6 });
    // session.json and config.json as the previous launch.mjs recorded them: the sdlc file and the overrides only.
    const stored = { ...(await defaultConfig()), stewardEvery: 6, reviewRounds: 2 };
    await write(root, '.git/sdlc-orchestrator/session.json', `${JSON.stringify({ configFile: file, overrides: { reviewRounds: 2 } }, null, 2)}\n`);
    await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify(stored, null, 2)}\n`);
    const bytes = await storedConfig(root);
    const repositoryFile = await perUserRepositoryFile(join(process.env.HOME!, '.sdlc'), root);
    await mkdir(dirname(repositoryFile), { recursive: true });
    await writeFile(repositoryFile, `${JSON.stringify({ stewardEvery: 9, caps: { implementer: 5 } })}\n`);

    for (const run of [1, 2]) {
      const report = await reclassify(root);
      expect(report.steward.every, `classification ${run}: the session's steward interval`).toBe(6);
      expect(report.caps.implementer, `classification ${run}: the session's implementer cap`).toBe((stored.caps as Record<string, number>).implementer);
      expect(configInvalid(report), `classification ${run}: nothing reported`).toEqual([]);
    }
    expect(await storedConfig(root), 'config.json is not rewritten').toBe(bytes);
    expect(await configChangedEvents(root), 'no change is logged').toEqual([]);
  }, WI0149_TIMEOUT);

  // SDLC-TEST-CASE: WI-0149-10000000_TC-WITHOUT-REPOSITORY-FILE
  it('WI-0149-10000000_TC-WITHOUT-REPOSITORY-FILE gives the sdlc file\'s configuration without a repository file and in the sdlc repository', async () => {
    const repository = await launchRepository();
    const without = printConfig(repository);
    expect(presentLayers(without), 'only the shipped defaults').toEqual(['defaults']);
    expect(without.config, 'the defaults').toEqual(await defaultConfig());

    const reviewers = without.config.caps.reviewer + 1;
    const withOption = printConfig(repository, ['--reviewers', String(reviewers)]);
    expect(presentLayers(withOption)).toEqual(['defaults', 'flags']);
    expect(withOption.config, 'only caps.reviewer changes').toEqual({ ...without.config, caps: { ...without.config.caps, reviewer: reviewers } });

    const sdlc = printConfig(repository, [], sdlcCheckout);
    expect(sdlc.layers.map((layer) => layer.layer), 'the sdlc repository lists each layer once').toEqual(['defaults', 'user', 'user-repository', 'repository', 'environment', 'flags']);
    expect(sdlc.layers.find((layer) => layer.layer === 'defaults')?.location).toBe(join(sdlcCheckout, 'config', 'defaults.json'));
  }, WI0149_TIMEOUT);
});

// WI-0124: `release-ended` releases the claims of an entry session that has ended, when a dispatcher
// session starts. The entry session is the `entry.lock` owner record that scripts/launch.mjs writes; an
// ended session is one whose pid belongs to a process that has exited.

const WI0124_TIMEOUT = DISPATCH_TEST_TIME_LIMIT_MS;
const ORCHESTRATOR = '.git/sdlc-orchestrator';

/** The pid of a process that has exited: a child of this test process that ran to completion. */
function endedPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  if (typeof child.pid !== 'number' || child.status !== 0) throw new Error('could not run a child process');
  return child.pid;
}

/** Records `pid` as the repository's entry session, as scripts/launch.mjs does. */
async function recordEntrySession(root: string, pid: number): Promise<void> {
  const owner = { pid, name: 'wi-0124-test', repository: root, at: new Date().toISOString() };
  await write(root, `${ORCHESTRATOR}/entry.lock/owner.json`, `${JSON.stringify(owner, null, 2)}\n`);
}

/**
 * Runs `commands` with the state script under an entry session that then ends, after which this test
 * process holds the repository as the running session. Returns the ended session's pid.
 */
async function underEndedSession(root: string, commands: ReadonlyArray<readonly string[]>): Promise<number> {
  const ended = endedPid();
  await recordEntrySession(root, ended);
  for (const args of commands) {
    const result = await state(root, args);
    expect(result.status, `${args.join(' ')} under the ended session`).toBe(0);
  }
  await recordEntrySession(root, process.pid);
  return ended;
}

function claimArgs(id: string, stage: string, agent: string): string[] {
  return ['claim', '--work-item', id, '--stage', stage, '--agent', agent];
}

function claimFile(root: string, id: string): string {
  return join(root, ORCHESTRATOR, 'claims', `${id}.json`);
}

async function claimRecord(root: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(claimFile(root, id), 'utf8')) as Record<string, unknown>;
}

/** The `release-ended` events of the repository's event log, in order. */
async function releaseEvents(root: string): Promise<Array<Record<string, unknown>>> {
  let text = '';
  try {
    text = await readFile(join(root, ORCHESTRATOR, 'events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'release-ended');
}

async function releaseEnded(root: string): Promise<{ status: number; released: unknown }> {
  const result = await state(root, ['release-ended']);
  return { status: result.status, released: result.output.released };
}

describe('WI-0124 release of the claims of an ended dispatcher session', () => {
  // SDLC-TEST-CASE: WI-0124-10000000_TC-RELEASE-ENDED
  it('WI-0124-10000000_TC-RELEASE-ENDED release-ended releases every claim of an ended entry session', async () => {
    const root = await fixture();
    const ended = await underEndedSession(root, [claimArgs('WI-0002', 'implement', 'sdlc-implementer'), [...claimArgs('WI-0005', 'review', 'sdlc-reviewer'), '--round', '1']]);
    const claims = [await claimRecord(root, 'WI-0002'), await claimRecord(root, 'WI-0005')];
    expect(claims.map((claim) => claim.entryPid), 'claims recorded by the ended session').toEqual([ended, ended]);

    const result = await releaseEnded(root);
    expect(result.status).toBe(0);
    expect(result.released, 'released lists exactly the two claim records').toEqual(claims);
    expect(existsSync(claimFile(root, 'WI-0002')), 'WI-0002 claim file removed').toBe(false);
    expect(existsSync(claimFile(root, 'WI-0005')), 'WI-0005 claim file removed').toBe(false);
  }, WI0124_TIMEOUT);

  // SDLC-TEST-CASE: WI-0124-10000000_TC-EVENT-LOG
  it('WI-0124-10000000_TC-EVENT-LOG logs each release with the work item, stage, agent and ended session', async () => {
    const root = await fixture();
    const ended = await underEndedSession(root, [claimArgs('WI-0002', 'implement', 'sdlc-implementer'), claimArgs('WI-0007', 'integrate', 'sdlc-integrator')]);
    expect((await state(root, [...claimArgs('WI-0006', 'rework', 'sdlc-implementer'), '--round', '2'])).status, 'claim of the running session').toBe(0);

    expect((await releaseEnded(root)).status).toBe(0);
    const events = await releaseEvents(root);
    for (const event of events) expect(typeof event.at, 'event time').toBe('string');
    expect(events.map(({ at: _at, ...event }) => event), 'one release-ended event per released claim').toEqual([
      { type: 'release-ended', workItemId: 'WI-0002', stage: 'implement', agent: 'sdlc-implementer', endedSession: ended },
      { type: 'release-ended', workItemId: 'WI-0007', stage: 'integrate', agent: 'sdlc-integrator', endedSession: ended },
    ]);
    expect(events.some((event) => event.workItemId === 'WI-0006'), 'no event for the kept claim').toBe(false);
  }, WI0124_TIMEOUT);

  // SDLC-TEST-CASE: WI-0124-10000000_TC-KEEP-RUNNING
  it('WI-0124-10000000_TC-KEEP-RUNNING never releases a claim of the running session, and changes nothing when nothing has ended', async () => {
    const root = await fixture();
    await recordEntrySession(root, process.pid);
    expect((await state(root, claimArgs('WI-0002', 'implement', 'sdlc-implementer'))).status, 'claim of the running session').toBe(0);
    const running = await readFile(claimFile(root, 'WI-0002'), 'utf8');
    expect((JSON.parse(running) as { entryPid: unknown }).entryPid).toBe(process.pid);

    const first = await releaseEnded(root);
    expect(first, 'nothing to release').toEqual({ status: 0, released: [] });
    expect(await readFile(claimFile(root, 'WI-0002'), 'utf8'), 'running claim unchanged after the first run').toBe(running);
    expect(await releaseEvents(root), 'no release-ended event').toEqual([]);

    await underEndedSession(root, [claimArgs('WI-0005', 'review', 'sdlc-reviewer')]);
    const endedClaim = await claimRecord(root, 'WI-0005');
    const second = await releaseEnded(root);
    expect(second.status).toBe(0);
    expect(second.released, 'only the ended session claim is released').toEqual([endedClaim]);
    expect(await readFile(claimFile(root, 'WI-0002'), 'utf8'), 'running claim unchanged after the second run').toBe(running);
    expect(existsSync(claimFile(root, 'WI-0005')), 'ended claim removed').toBe(false);
    expect((await releaseEvents(root)).map((event) => event.workItemId), 'events name only the ended claim').toEqual(['WI-0005']);
  }, WI0124_TIMEOUT);

  // SDLC-TEST-CASE: WI-0124-10000000_TC-FLAG-KEPT
  it('WI-0124-10000000_TC-FLAG-KEPT keeps a flagged work item flagged after its ended-session claim is released', async () => {
    const root = await fixture();
    const reason = 'the implementer stopped twice on the same precondition';
    expect((await state(root, ['flag', '--work-item', 'WI-0002', '--by', 'sdlc-claude-entry', '--reason', reason])).status, 'flag').toBe(0);
    await underEndedSession(root, [claimArgs('WI-0002', 'implement', 'sdlc-implementer')]);
    const claim = await claimRecord(root, 'WI-0002');
    const flagged = await itemStateFile(root, 'WI-0002');
    expect(flagged, 'item state holds the flag').toContain(reason);

    const result = await releaseEnded(root);
    expect(result.status).toBe(0);
    expect(result.released, 'the claim is released').toEqual([claim]);
    expect(existsSync(claimFile(root, 'WI-0002')), 'claim file removed').toBe(false);
    expect(await itemStateFile(root, 'WI-0002'), 'item state, and its needsUser record, unchanged').toBe(flagged);

    const item = (await wi0091Classify(root, await wi0091Config())).items.find((entry) => entry.workItemId === 'WI-0002');
    expect(item?.stage, 'still needs-user').toBe('needs-user');
    expect(String(item?.reason), 'reason is the flag').toContain(reason);
    expect(String(item?.reason), 'reason is not a stale claim').not.toContain('stale claim');
  }, WI0124_TIMEOUT);

  // SDLC-TEST-CASE: WI-0124-10000000_TC-UNCLAIMED
  it('WI-0124-10000000_TC-UNCLAIMED classifies a released work item like an unclaimed one, and the release starts nothing', async () => {
    const root = await fixture();
    const { DEFAULT_CONFIG } = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: { caps: Record<string, number> } };
    const config = await wi0091Config({ caps: { ...DEFAULT_CONFIG.caps, implementer: 3 } });
    await recordEntrySession(root, process.pid);
    const unclaimed = await wi0091Classify(root, config);
    const before = unclaimed.items.find((entry) => entry.workItemId === 'WI-0002');
    expect(before?.stage, 'unclaimed stage').toBe('implement');
    expect(unclaimed.start.find((entry) => entry.workItemId === 'WI-0002'), 'unclaimed start entry').toBeDefined();

    await underEndedSession(root, [claimArgs('WI-0002', 'implement', 'sdlc-implementer')]);
    expect((await wi0091Classify(root, config)).items.find((entry) => entry.workItemId === 'WI-0002')?.stage, 'stale claim before the release').toBe('needs-user');
    expect((await releaseEnded(root)).status).toBe(0);

    const released = await wi0091Classify(root, config);
    const after = released.items.find((entry) => entry.workItemId === 'WI-0002');
    expect(after?.stage, 'same stage as unclaimed').toBe(before?.stage);
    expect(after?.claimedBy, 'no claimedBy').toBeUndefined();
    expect(released.start.find((entry) => entry.workItemId === 'WI-0002'), 'listed in start').toMatchObject({ workItemId: 'WI-0002', stage: before?.stage, agent: 'sdlc-implementer' });
    const claimsDirectory = join(root, ORCHESTRATOR, 'claims');
    expect((existsSync(claimsDirectory) ? await readdir(claimsDirectory) : []).filter((name) => name.endsWith('.json')), 'no claim file written').toEqual([]);
    expect(await itemStateFile(root, 'WI-0002'), 'no item state written').toBeNull();
  }, WI0124_TIMEOUT);

  // SDLC-TEST-CASE: WI-0124-10000000_TC-LOCKS-UNCHANGED
  it('WI-0124-10000000_TC-LOCKS-UNCHANGED leaves a lock taken by an ended session to its stale handling', async () => {
    const root = await fixture();
    await underEndedSession(root, [['lock', '--name', 'integrator', '--owner', 'sdlc-integrator'], claimArgs('WI-0007', 'integrate', 'sdlc-integrator')]);
    const lockOwnerFile = join(root, '.git', 'sdlc-integrator.lock', 'owner.json');
    const lockBefore = await readFile(lockOwnerFile, 'utf8');
    const claim = await claimRecord(root, 'WI-0007');

    const result = await releaseEnded(root);
    expect(result.status).toBe(0);
    expect(result.released, 'the claim is released').toEqual([claim]);
    expect(existsSync(claimFile(root, 'WI-0007')), 'claim file removed').toBe(false);
    expect(await readFile(lockOwnerFile, 'utf8'), 'integrator lock and owner record unchanged').toBe(lockBefore);

    const report = await wi0091Classify(root, await wi0091Config());
    expect(report.attention.find((entry) => entry.kind === 'stale-lock' && entry.lock === 'integrator'), 'stale integrator lock still reported').toMatchObject({ kind: 'stale-lock', lock: 'integrator', stage: 'needs-user' });
  }, WI0124_TIMEOUT);
});

describe('sdlc-claude-entry dispatch waits for the work items a request declares (WI-0156)', () => {
  // SDLC-TEST-CASE: WI-0156-10000000_TC-DISPATCH-SCRIPT-REQUEST-BLOCKED
  it('WI-0156-10000000_TC-DISPATCH-SCRIPT-REQUEST-BLOCKED holds a waiting request blocked and gives its planner slot to the dependency', async () => {
    const root = await fixture();
    await commitOnPrimary(root, {
      [`${ITEMS}/WI-0012/work-item-request.md`]: '---\ntitle: Waiting request\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n  - WI-0099\n---\n\nPlan after WI-0001.\n',
    }, 'WI-0012 requested high, waiting on WI-0001');
    const blocked = (result: PriorityResult): void => {
      const waiting = result.items.find((entry) => entry.workItemId === 'WI-0012');
      expect(waiting?.stage).toBe('blocked');
      expect(waiting?.dependsOn).toEqual(['WI-0001', 'WI-0099']);
      expect(result.start.some((entry) => entry.workItemId === 'WI-0012')).toBe(false);
    };

    const first = await dispatchWithCaps(root, { planner: 1 });
    blocked(first);
    expect(first.started('sdlc-planner'), 'the medium dependency takes the planner slot').toEqual([['WI-0001', 'plan']]);

    // WI-0001's work-item.json committed only on its planning branch does not count.
    await git(root, ['switch', '--quiet', '-c', 'WI-0001-planning']);
    await write(root, `${ITEMS}/WI-0001/work-item.json`, workItem('WI-0001', 'planned'));
    await commitAll(root, 'WI-0001: docs(planning): plan');
    await git(root, ['switch', '--quiet', 'master']);
    blocked(await dispatchWithCaps(root, { planner: 1 }));

    await commitOnPrimary(root, {
      [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'planned'),
      [`${ITEMS}/WI-0099/work-item.json`]: workItem('WI-0099', 'planned'),
    }, 'WI-0001 and WI-0099 planned');
    const third = await dispatchWithCaps(root, { planner: 1 });
    expect(third.stageOf('WI-0012')).toBe('plan');
    expect(third.started('sdlc-planner'), 'the high request takes the planner slot').toEqual([['WI-0012', 'plan']]);
  }, PRIORITY_TIMEOUT);
});

/** The `acceptance` mapping of a front-matter request for WI-0265, with the given decision. */
function acceptanceYaml(decision: string): string {
  return `acceptance:\n  decision: ${decision}\n  reason: The request is ${decision}.\n  guidelinesVersion: 3\n  decidedBy: sdlc-request-acceptor\n  decidedAt: 2026-12-01T18:00:00Z\n`;
}

/**
 * FIX-DISPATCH-REPO for WI-0265, the repository tests/work-item-dispatch.test.ts builds: a rejected request R
 * (WI-0001), a request W without a decision (WI-0002), an accepted request A (WI-0003) whose `dependsOn` is [R, W],
 * and a request M (WI-0004) with a malformed `acceptance` mapping whose `dependsOn` is [W].
 */
async function rejectedDependencyFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-rejected-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await pinRoundLimits(root);
  await write(root, `${ITEMS}/WI-0001/work-item-request.md`, `---\ntitle: Rejected request\npriority: medium\n${acceptanceYaml('rejected')}---\n\nBody.\n`);
  await write(root, `${ITEMS}/WI-0002/work-item-request.md`, '---\ntitle: Written request\npriority: medium\n---\n\nBody.\n');
  await write(root, `${ITEMS}/WI-0003/work-item-request.md`, `---\ntitle: Accepted dependant\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n${acceptanceYaml('accepted')}---\n\nBody.\n`);
  await write(root, `${ITEMS}/WI-0004/work-item-request.md`, `---\ntitle: Malformed decision\npriority: medium\ndependsOn:\n  - WI-0002\n${acceptanceYaml('deferred')}---\n\nBody.\n`);
  await commitAll(root, 'rejected dependency fixture');
  return root;
}

describe('sdlc-claude-entry dispatch marks a rejected request a request waits for (WI-0265)', () => {
  // SDLC-TEST-CASE: WI-0265-10000000_TC-PREVIEW-REJECTED-DEPENDENCY
  it('WI-0265-10000000_TC-PREVIEW-REJECTED-DEPENDENCY reads the dependsOn of a decided request and marks only the rejected request it waits for', async () => {
    const result = await dispatchWithCaps(await rejectedDependencyFixture(), { planner: 5 });
    const items = result.items as ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly reason?: string; readonly dependsOn?: readonly string[] }>;
    const dependant = items.find((entry) => entry.workItemId === 'WI-0003');
    expect(dependant?.stage).toBe('blocked');
    expect(dependant?.dependsOn).toEqual(['WI-0001', 'WI-0002']);
    expect(dependant?.reason).toBe('waits for planning of WI-0001 (rejected), WI-0002');
    expect(result.start.some((entry) => entry.workItemId === 'WI-0003')).toBe(false);
    const malformed = items.find((entry) => entry.workItemId === 'WI-0004');
    expect(malformed?.stage).toBe('plan');
    expect(malformed?.dependsOn).toBeUndefined();
  }, PRIORITY_TIMEOUT);
});

// WI-0233: waiting sets, effective priority and priority-weighted unblocking order the start list of every role;
// a planning wait (`wait-planning`) or a request's front-matter dependsOn holds a request until the plans it waits
// for land on the primary branch.

const WI0233_TIMEOUT = 120_000;

interface RankedEntry {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent?: string;
  readonly reason?: string;
  readonly dependsOn?: readonly string[];
  readonly priority?: string;
  readonly effectivePriority?: string;
  readonly priorityFrom?: string;
  readonly unblocks?: readonly string[];
  readonly unblocksCount?: number;
  readonly unblocksWeight?: number;
}

interface RankedReport {
  readonly items: readonly RankedEntry[];
  readonly start: readonly RankedEntry[];
  readonly counts: Record<string, unknown>;
  readonly steward: { readonly due: boolean };
}

type Ranked = RankedReport & {
  item(id: string): RankedEntry | undefined;
  started(agent: string): Array<[string, string]>;
};

const RANK_KEYS = ['priority', 'effectivePriority', 'priorityFrom', 'unblocks', 'unblocksCount', 'unblocksWeight'];
const PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low', 'nit'];

function ranked(report: RankedReport): Ranked {
  return {
    ...report,
    item: (id) => report.items.find((entry) => entry.workItemId === id),
    started: (agent) => report.start.filter((entry) => entry.agent === agent).map((entry) => [entry.workItemId, entry.stage]),
  };
}

/** Classify with an explicit configuration (the pinned round limits, `caps` over the default caps, and `change`). */
async function rank(root: string, caps: Record<string, number> = {}, change: Record<string, unknown> = {}, module?: unknown): Promise<Ranked> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...structuredClone(DEFAULT_CONFIG), ...ROUND_LIMITS, ...change, caps: { ...DEFAULT_CONFIG.caps, ...caps } };
  const { classifyRepository } = (module ?? await preview()) as { classifyRepository(root: string, options: unknown): RankedReport };
  return ranked(classifyRepository(root, { config }));
}

/** A planned work item on the primary branch, with the given priority (none when undefined) and dependsOn. */
function planned(id: string, priority: string | undefined, dependsOn: readonly string[] = []): Record<string, string> {
  return { [`${ITEMS}/${id}/work-item.json`]: workItem(id, 'planned', { dependsOn, ...(priority === undefined ? {} : { priority }) }) };
}

/** A request-only work item: a front-matter request with the given priority and, when any, dependsOn. */
function requested(id: string, priority: string, dependsOn: readonly string[] = []): Record<string, string> {
  const declared = dependsOn.length === 0 ? '' : `dependsOn:\n${dependsOn.map((entry) => `  - ${entry}\n`).join('')}`;
  return { [`${ITEMS}/${id}/work-item-request.md`]: `---\ntitle: ${id} request\npriority: ${priority}\n${declared}---\n\nA request.\n` };
}

/** A planned work item in stage `review`: implemented on its context branch. */
async function addReview(root: string, id: string, priority: string, dependsOn: readonly string[] = []): Promise<void> {
  const steps = `${ITEMS}/${id}/steps`;
  await commitOnPrimary(root, {
    ...planned(id, priority, dependsOn),
    [`${steps}/${id}-20000000-implementation.yaml`]: task('implementation', 'planned'),
    [`${steps}/${id}-30000000-review.yaml`]: task('review', 'planned'),
  }, `${id} planned`);
  await commitOn(root, `${id}-branch`, { [`${steps}/${id}-20000000-implementation.yaml`]: task('implementation', 'implemented') }, `${id} implemented`, 'master');
}

/** A planned work item in stage `rework`: implemented, then reviewed with changes requested, on its context branch. */
async function addRework(root: string, id: string, priority: string): Promise<void> {
  await addReview(root, id, priority);
  await commitOn(root, `${id}-branch`, { [`${ITEMS}/${id}/steps/${id}-30000000-review.yaml`]: task('review', 'reviewed', { decision: 'changes_requested' }) }, `${id} review round 1`);
}

async function waitPlanning(root: string, id: string, on: readonly string[]): Promise<StateResult> {
  return stateResult(root, ['wait-planning', '--work-item', id, ...on.flatMap((entry) => ['--on', entry]), '--by', 'sdlc-planner', '--reason', 'r']);
}

function waitingFields(entry: RankedEntry | undefined): Record<string, unknown> {
  return Object.fromEntries(RANK_KEYS.filter((key) => entry !== undefined && key in entry).map((key) => [key, (entry as unknown as Record<string, unknown>)[key]]));
}

describe('sdlc-claude-entry effective priority and weighted unblocking (WI-0233)', () => {
  // SDLC-TEST-CASE: WI-0233-10000000_TC-INHERIT-CHAIN
  it('WI-0233-10000000_TC-INHERIT-CHAIN inherits priority through one and several levels and starts the low item a chain of urgent work waits on', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, {
      ...planned('WI-0300', 'low'), ...planned('WI-0301', 'medium', ['WI-0300']), ...planned('WI-0302', 'urgent', ['WI-0301']), ...planned('WI-0304', 'high'),
    }, 'a chain of waiting work items');
    const result = await rank(root, { implementer: 1 });
    expect(waitingFields(result.item('WI-0301')), 'one level').toEqual({ priority: 'medium', effectivePriority: 'urgent', priorityFrom: 'WI-0302', unblocks: ['WI-0302'], unblocksCount: 1, unblocksWeight: 4 });
    expect(waitingFields(result.item('WI-0300')), 'two levels, from the urgent item itself').toEqual({ priority: 'low', effectivePriority: 'urgent', priorityFrom: 'WI-0302', unblocks: ['WI-0301', 'WI-0302'], unblocksCount: 2, unblocksWeight: 6 });
    expect(waitingFields(result.item('WI-0302')), 'urgent on its own').toEqual({ priority: 'urgent', effectivePriority: 'urgent', unblocks: [], unblocksCount: 0, unblocksWeight: 0 });
    expect(result.item('WI-0302'), 'no priorityFrom').not.toHaveProperty('priorityFrom');
    expect(result.item('WI-0304')?.effectivePriority).toBe('high');
    expect(result.started('sdlc-implementer'), 'the low item urgent work waits on starts before the high item').toEqual([['WI-0300', 'implement']]);
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-HIGHEST-WAITER
  it('WI-0233-10000000_TC-HIGHEST-WAITER takes the highest priority among several waiters and names the waiter that set it', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, {
      ...planned('WI-0310', 'medium'), ...planned('WI-0311', 'low', ['WI-0310']), ...planned('WI-0312', 'high', ['WI-0310']), ...planned('WI-0313', 'high', ['WI-0310']),
      ...planned('WI-0320', 'high'), ...planned('WI-0321', 'high', ['WI-0320']),
    }, 'several waiters');
    const result = await rank(root);
    expect(waitingFields(result.item('WI-0310')), 'the first high waiter by id, not the first or last waiter').toEqual({
      priority: 'medium', effectivePriority: 'high', priorityFrom: 'WI-0312', unblocks: ['WI-0311', 'WI-0312', 'WI-0313'], unblocksCount: 3, unblocksWeight: 7,
    });
    expect(result.item('WI-0320')?.effectivePriority, 'as high as its waiter').toBe('high');
    expect(result.item('WI-0320'), 'its own priority is not raised').not.toHaveProperty('priorityFrom');
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-WEIGHTS
  it('WI-0233-10000000_TC-WEIGHTS weights waiters by their own priority: one urgent outranks three low, nit adds nothing but counts, unstated counts as medium', async () => {
    const urgentWaiter = await queueRepository();
    await addRework(urgentWaiter, 'WI-0331', 'urgent');
    await commitOnPrimary(urgentWaiter, {
      ...planned('WI-0332', 'urgent'), ...planned('WI-0333', 'urgent', ['WI-0332']),
      ...planned('WI-0334', 'low', ['WI-0331']), ...planned('WI-0335', 'low', ['WI-0331']), ...planned('WI-0336', 'low', ['WI-0331']),
    }, 'one urgent waiter against three low ones');
    // WI-0237: with urgentCaps 0 the two urgent candidates still share the one implementer slot.
    const first = await rank(urgentWaiter, { implementer: 1 }, { urgentCaps: { implementer: 0 } });
    expect(first.item('WI-0331')?.stage).toBe('rework');
    expect(first.item('WI-0332')?.stage).toBe('implement');
    expect([first.item('WI-0332')?.unblocksWeight, first.item('WI-0332')?.unblocksCount], 'X: one urgent waiter').toEqual([4, 1]);
    expect([first.item('WI-0331')?.unblocksWeight, first.item('WI-0331')?.unblocksCount], 'Y: three low waiters').toEqual([3, 3]);
    expect(first.started('sdlc-implementer'), 'weight before count, stage and id').toEqual([['WI-0332', 'implement']]);

    const nitWaiter = await queueRepository();
    await commitOnPrimary(nitWaiter, { ...planned('WI-0341', 'medium'), ...planned('WI-0342', 'medium'), ...planned('WI-0343', 'nit', ['WI-0342']) }, 'a nit waiter');
    const second = await rank(nitWaiter, { implementer: 1 });
    expect([second.item('WI-0342')?.unblocksWeight, second.item('WI-0342')?.unblocksCount], 'Z: one nit waiter').toEqual([0, 1]);
    expect([second.item('WI-0341')?.unblocksWeight, second.item('WI-0341')?.unblocksCount], 'V: no waiter').toEqual([0, 0]);
    expect(second.started('sdlc-implementer'), 'count before id').toEqual([['WI-0342', 'implement']]);

    const ownPriorities = await queueRepository();
    await commitOnPrimary(ownPriorities, {
      ...planned('WI-0351', 'medium'), ...planned('WI-0352', undefined, ['WI-0351']),
      ...planned('WI-0361', 'medium'), ...planned('WI-0362', 'low', ['WI-0361']), ...planned('WI-0363', 'urgent', ['WI-0362']),
    }, 'unstated and inherited priorities');
    const third = await rank(ownPriorities);
    expect(third.item('WI-0352')?.priority, 'unstated priority').toBe('medium');
    expect(third.item('WI-0351')?.unblocksWeight, 'an unstated priority weighs as medium').toBe(2);
    expect(third.item('WI-0362')?.effectivePriority, 'W1 is urgent through W2').toBe('urgent');
    expect([third.item('WI-0361')?.unblocks, third.item('WI-0361')?.unblocksWeight], 'own priorities: low 1 plus urgent 4').toEqual([['WI-0362', 'WI-0363'], 5]);
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-WAITING-SOURCES-RECORDS
  it('WI-0233-10000000_TC-WAITING-SOURCES-RECORDS counts work-item.json dependsOn, request front-matter dependsOn and recorded planning waits as waiting, also for waiters that are not blocked', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...planned('WI-0401', 'low'), ...planned('WI-0411', 'low'), ...requested('WI-0412', 'urgent', ['WI-0411']), ...requested('WI-0421', 'low'), ...requested('WI-0422', 'urgent') }, 'targets and request waiters');
    await addReview(root, 'WI-0402', 'urgent', ['WI-0401']);
    const recorded = await waitPlanning(root, 'WI-0422', ['WI-0421']);
    expect(recorded.status, recorded.stderr).toBe(0);
    const result = await rank(root);
    for (const [target, waiter, stage] of [['WI-0401', 'WI-0402', 'review'], ['WI-0411', 'WI-0412', 'plan'], ['WI-0421', 'WI-0422', 'blocked']] as const) {
      expect(result.item(waiter)?.stage, `${waiter} stage`).toBe(stage);
      expect(waitingFields(result.item(target)), `${target} through ${waiter}`).toEqual({ priority: 'low', effectivePriority: 'urgent', priorityFrom: waiter, unblocks: [waiter], unblocksCount: 1, unblocksWeight: 4 });
    }
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-WAITING-SOURCES-HOLDS
  it('WI-0233-10000000_TC-WAITING-SOURCES-HOLDS counts integrations held for a re-review and after an accepted re-review as waiting on the re-reviewed item', async () => {
    const priorities = { [`${ITEMS}/${W}/work-item.json`]: workItem(W, 'planned', { priority: 'low' }), [`${ITEMS}/${X}/work-item.json`]: workItem(X, 'planned', { priority: 'urgent' }) };
    const during = await rereviewFixture();
    await commitOnPrimary(during, priorities, 'W low, X urgent');
    await requestReReview(during);
    const held = await rank(during, { integratorPerTarget: 1 });
    expect(held.item(W)).toMatchObject({ stage: 'review' });
    expect(held.item(X)?.stage, 'X is held during the re-review').toBe('blocked');
    expect(held.item(X)?.reason).toContain(W);
    expect(waitingFields(held.item(W)), 'W during its re-review').toEqual({ priority: 'low', effectivePriority: 'urgent', priorityFrom: X, unblocks: [X], unblocksCount: 1, unblocksWeight: 4 });

    const after = await rereviewFixture();
    await commitOnPrimary(after, priorities, 'W low, X urgent');
    await acceptAndClearReReview(after);
    const accepted = await rank(after, { integratorPerTarget: 1 });
    expect(accepted.item(W)?.stage).toBe('integrate');
    expect(accepted.item(X)?.stage, 'X is held after the accepted re-review').toBe('blocked');
    expect(accepted.item(X)?.reason).toContain(W);
    expect(waitingFields(accepted.item(W)), 'W after its accepted re-review').toEqual({ priority: 'low', effectivePriority: 'urgent', priorityFrom: X, unblocks: [X], unblocksCount: 1, unblocksWeight: 4 });
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-SET-RULES
  it('WI-0233-10000000_TC-SET-RULES ignores complete items, ends on cycles and counts a shared waiter once', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, {
      ...planned('WI-0501', 'medium'), [`${ITEMS}/WI-0502/work-item.json`]: workItem('WI-0502', 'complete', { dependsOn: ['WI-0501'], priority: 'urgent' }), ...planned('WI-0503', 'low', ['WI-0501']),
      ...planned('WI-0511', 'medium', ['WI-0512']), ...planned('WI-0512', 'medium', ['WI-0511']),
      ...planned('WI-0521', 'urgent', ['WI-0522', 'WI-0523']), ...planned('WI-0522', 'high', ['WI-0524']), ...planned('WI-0523', 'low', ['WI-0524']), ...planned('WI-0524', 'nit'),
    }, 'complete waiter, cycle and diamond');
    const result = await rank(root);
    expect(result.item('WI-0502'), 'a complete item has no entry').toBeUndefined();
    expect(result.items.filter((entry) => entry.unblocks?.includes('WI-0502')), 'a complete item is in no unblocks list').toEqual([]);
    expect(result.item('WI-0501')?.unblocks, 'only the open waiter').toEqual(['WI-0503']);
    expect(result.item('WI-0501')?.effectivePriority, 'the complete urgent waiter raises nothing').toBe('medium');
    expect(result.item('WI-0511')?.unblocks, 'cycle: A').toEqual(['WI-0512']);
    expect(result.item('WI-0512')?.unblocks, 'cycle: B').toEqual(['WI-0511']);
    expect(waitingFields(result.item('WI-0524')), 'diamond: A once, in id order').toEqual({
      priority: 'nit', effectivePriority: 'urgent', priorityFrom: 'WI-0521', unblocks: ['WI-0521', 'WI-0522', 'WI-0523'], unblocksCount: 3, unblocksWeight: 8,
    });
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-REPORT-FIELDS
  it('WI-0233-10000000_TC-REPORT-FIELDS reports priority, effectivePriority, priorityFrom, unblocks, unblocksCount and unblocksWeight on every entry, and the breakdown in counts', async () => {
    const sdlc = await disposableSdlc();
    const root = await fixture();
    await commitOnPrimary(root, { [`${ITEMS}/WI-0003/work-item.json`]: workItem('WI-0003', 'planned', { dependsOn: ['WI-0002'], priority: 'urgent' }) }, 'WI-0003 urgent');
    expect((await state(root, ['claim', '--work-item', 'WI-0002', '--stage', 'implement', '--agent', 'sdlc-implementer'])).status).toBe(0);
    // The steward is due: stewardEvery 1, and the baseline covers none of the completed work items (WI-0004).
    await write(root, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: [] }, null, 2)}\n`);
    const result = await rank(root, {}, { stewardEvery: 1 }, await sdlcPreview(sdlc));
    expect(result.steward.due, 'steward due').toBe(true);
    const steward = result.start.filter((entry) => entry.stage === 'steward');
    expect(steward, 'one steward entry').toHaveLength(1);
    for (const key of RANK_KEYS) expect(steward[0], `steward entry: ${key}`).not.toHaveProperty(key);
    const entries = [...result.items, ...result.start.filter((entry) => entry.stage !== 'steward')];
    expect(result.start.length, 'start entries besides the steward').toBeGreaterThan(1);
    for (const entry of entries) {
      const label = `${entry.workItemId} ${entry.agent ?? 'item'}`;
      for (const key of ['priority', 'effectivePriority', 'unblocks', 'unblocksCount', 'unblocksWeight']) expect(entry, `${label}: ${key}`).toHaveProperty(key);
      expect(entry.unblocksCount, `${label}: count`).toBe(entry.unblocks?.length);
      const raised = PRIORITY_ORDER.indexOf(entry.effectivePriority ?? '') < PRIORITY_ORDER.indexOf(entry.priority ?? '');
      expect('priorityFrom' in entry, `${label}: priorityFrom exactly when raised`).toBe(raised);
    }
    expect(result.item('WI-0001')?.priority, 'a # Title request').toBe('medium');
    expect(waitingFields(result.item('WI-0002')), 'WI-0002 through WI-0003').toMatchObject({ priority: 'medium', effectivePriority: 'urgent', priorityFrom: 'WI-0003' });
    const breakdown = result.counts.byEffectivePriority as Record<string, Record<string, number>>;
    expect(breakdown).toEqual({
      startable: { urgent: 0, high: 0, medium: 4, low: 0, nit: 0 },
      blocked: { urgent: 1, high: 0, medium: 0, low: 0, nit: 0 },
    });
    expect(Object.keys(breakdown.startable!), 'startable keys').toEqual(PRIORITY_ORDER);
    expect(Object.keys(breakdown.blocked!), 'blocked keys').toEqual(PRIORITY_ORDER);
    const stages = new Map<string, number>();
    for (const entry of result.items) stages.set(entry.stage, (stages.get(entry.stage) ?? 0) + 1);
    const { byEffectivePriority: _breakdown, 'requires-approval': _drafts, ...perStage } = result.counts;
    expect(perStage, 'per-stage counts').toEqual(Object.fromEntries(stages));
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-NO-RECORD-WRITES
  it('WI-0233-10000000_TC-NO-RECORD-WRITES ordering writes nothing: no file, ref, index or orchestrator state changes and no record names the new values', async () => {
    const root = await fixture();
    await commitOnPrimary(root, requested('WI-0012', 'high'), 'WI-0012 requested');
    expect((await waitPlanning(root, 'WI-0012', ['WI-0001'])).status).toBe(0);
    expect((await state(root, ['claim', '--work-item', 'WI-0005', '--stage', 'review', '--agent', 'sdlc-reviewer'])).status).toBe(0);
    const snapshot = async (): Promise<Record<string, unknown>> => {
      const directory = join(root, ORCHESTRATOR);
      const files: Record<string, string> = {};
      const walk = async (path: string): Promise<void> => {
        for (const entry of await readdir(path, { withFileTypes: true })) {
          if (entry.isDirectory()) await walk(join(path, entry.name));
          else files[relative(directory, join(path, entry.name))] = await readFile(join(path, entry.name), 'utf8');
        }
      };
      await walk(directory);
      return {
        refs: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
        index: await git(root, ['ls-files', '--stage']),
        status: await git(root, ['status', '--porcelain', '--untracked-files=all']),
        files,
      };
    };
    const before = await snapshot();
    const first = await rank(root);
    expect(first.item('WI-0002')?.unblocks, 'the classification has waiters').toEqual(['WI-0003']);
    expect(first.item('WI-0001')?.unblocks, 'and a recorded wait').toEqual(['WI-0012']);
    await rank(root);
    expect(await snapshot(), 'nothing changed').toEqual(before);
    for (const ref of (await git(root, ['for-each-ref', '--format=%(refname)'])).split('\n')) {
      const search = spawnSync('git', ['-C', root, 'grep', '-l', '-E', 'effectivePriority|priorityFrom|unblocksWeight|unblocks', ref], { encoding: 'utf8', env: gitEnvironment });
      expect([search.status, search.stdout], `no committed file of ${ref} names the values`).toEqual([1, '']);
    }
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-INTEGRATOR-ORDER
  it('WI-0233-10000000_TC-INTEGRATOR-ORDER orders integrations and planning merges by the four keys before the waited-longest rule', async () => {
    const urgent = await queueRepository();
    await addIntegration(urgent, 'WI-0701', 5, 'urgent');
    await addPlanning(urgent, 'WI-0702', 1, 'low');
    expect(integratorEntries(await dispatch(urgent)), 'the urgent integration before the older low planning merge').toEqual([['WI-0701', 'integrate']]);

    const inherited = await queueRepository();
    await addIntegration(inherited, 'WI-0711', 5, 'low');
    await addPlanning(inherited, 'WI-0712', 1, 'medium');
    await commitOnPrimary(inherited, planned('WI-0713', 'urgent', ['WI-0711']), 'WI-0713 waits on WI-0711');
    const second = await dispatch(inherited);
    expect((second.item('WI-0711') as RankedEntry | undefined)?.effectivePriority).toBe('urgent');
    expect(integratorEntries(second), 'the integration urgent through its waiter').toEqual([['WI-0711', 'integrate']]);

    const weighted = await queueRepository();
    await addIntegration(weighted, 'WI-0721', 5, 'medium');
    await addIntegration(weighted, 'WI-0722', 1, 'medium');
    await commitOnPrimary(weighted, planned('WI-0723', 'medium', ['WI-0721']), 'WI-0723 waits on WI-0721');
    const third = await dispatch(weighted);
    expect((third.item('WI-0721') as RankedEntry | undefined)?.unblocksWeight).toBe(2);
    expect(integratorEntries(third), 'the newer candidate with the higher weight').toEqual([['WI-0721', 'integrate']]);

    const equal = await queueRepository();
    await addPlanning(equal, 'WI-0731', 5, 'medium');
    await addIntegration(equal, 'WI-0732', 1, 'medium');
    expect(integratorEntries(await dispatch(equal)), 'equal in the four keys: the older tip, whatever stage and id say').toEqual([['WI-0732', 'integrate']]);
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-CAPS-CLAIMS-STEWARD
  it('WI-0233-10000000_TC-CAPS-CLAIMS-STEWARD keeps caps, claims, the integrator lock and the steward\'s last place under the new order', async () => {
    const sdlc = await disposableSdlc();
    const root = await queueRepository();
    await commitOnPrimary(root, {
      ...planned('WI-0601', 'urgent'), ...planned('WI-0602', 'high'), ...planned('WI-0603', 'medium'), ...planned('WI-0604', 'low'),
      [`${ITEMS}/WI-0620/work-item.json`]: workItem('WI-0620', 'complete'),
    }, 'four implement candidates and a completed work item');
    await addIntegration(root, 'WI-0611', 1, 'urgent');
    expect((await state(root, ['claim', '--work-item', 'WI-0601', '--stage', 'implement', '--agent', 'sdlc-implementer'])).status).toBe(0);
    expect((await state(root, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0611'])).status).toBe(0);
    await write(root, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: [] }, null, 2)}\n`);
    const result = await rank(root, { implementer: 2 }, { stewardEvery: 1 }, await sdlcPreview(sdlc));
    expect(result.item('WI-0611')?.stage).toBe('integrate');
    expect(result.started('sdlc-implementer'), 'the claim uses one of two slots; the second-ranked candidate starts').toEqual([['WI-0602', 'implement']]);
    expect(result.started('sdlc-integrator'), 'the integrator lock keeps the urgent integration out').toEqual([]);
    expect(result.start.at(-1)?.stage, 'the steward is last').toBe('steward');
  }, WI0233_TIMEOUT);
});

describe('sdlc-claude-entry planning waits (WI-0233)', () => {
  // SDLC-TEST-CASE: WI-0233-10000000_TC-WAIT-BLOCKS-UNTIL-PLANNED
  it('WI-0233-10000000_TC-WAIT-BLOCKS-UNTIL-PLANNED wait-planning holds a request blocked until the plan it waits for lands on the primary branch, then returns it to plan', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...requested('WI-0801', 'high'), ...requested('WI-0802', 'low') }, 'W and A requested');
    const recorded = await waitPlanning(root, 'WI-0801', ['WI-0802']);
    expect(recorded.status, recorded.stderr).toBe(0);
    const status = JSON.parse((await stateResult(root, ['status'])).stdout) as { items: Record<string, { planningWait?: Record<string, unknown> }> };
    expect(status.items['WI-0801']?.planningWait).toEqual({ on: ['WI-0802'], by: 'sdlc-planner', reason: 'r', at: expect.stringMatching(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/u) });

    const expectWaiting = (result: Ranked, label: string): void => {
      expect(result.item('WI-0801'), label).toMatchObject({ stage: 'blocked', dependsOn: ['WI-0802'], reason: 'waits for planning of WI-0802' });
      expect(result.start.some((entry) => entry.workItemId === 'WI-0801'), `${label}: not started`).toBe(false);
    };
    const first = await rank(root, { planner: 1 });
    expectWaiting(first, 'recorded wait');
    expect(first.started('sdlc-planner'), 'the planner slot goes to the dependency').toEqual([['WI-0802', 'plan']]);
    const stateBefore = await itemStateFile(root, 'WI-0801');

    await commitOn(root, 'WI-0802-planning', { [`${ITEMS}/WI-0802/work-item.json`]: workItem('WI-0802', 'planned') }, 'WI-0802: docs(planning): plan', 'master');
    const second = await rank(root, { planner: 1 });
    expectWaiting(second, 'a plan on the planning branch only');
    expect(second.item('WI-0802')?.stage).toBe('strategy-review');

    await commitOnPrimary(root, { [`${ITEMS}/WI-0802/work-item.json`]: workItem('WI-0802', 'planned') }, 'WI-0802 planned');
    const third = await rank(root, { planner: 1 });
    expect(third.item('WI-0801')?.stage, 'plan once the plan landed').toBe('plan');
    expect(third.started('sdlc-planner'), 'and started').toEqual([['WI-0801', 'plan']]);
    expect(await itemStateFile(root, 'WI-0801'), 'nothing written when the wait ended').toBe(stateBefore);
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-WAIT-EXTENDED
  it('WI-0233-10000000_TC-WAIT-EXTENDED a later wait-planning extends the recorded wait and blocks the request again', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...requested('WI-0811', 'medium'), ...requested('WI-0812', 'medium'), ...requested('WI-0813', 'medium') }, 'W, A and B requested');
    expect((await waitPlanning(root, 'WI-0811', ['WI-0812'])).status).toBe(0);
    await commitOnPrimary(root, { [`${ITEMS}/WI-0812/work-item.json`]: workItem('WI-0812', 'planned') }, 'A planned');
    expect((await rank(root)).item('WI-0811')?.stage, 'the first wait ended').toBe('plan');

    expect((await waitPlanning(root, 'WI-0811', ['WI-0813'])).status).toBe(0);
    const status = JSON.parse((await stateResult(root, ['status'])).stdout) as { items: Record<string, { planningWait?: { on?: unknown } }> };
    expect(status.items['WI-0811']?.planningWait?.on, 'A and B, each once').toEqual(['WI-0812', 'WI-0813']);
    expect((await rank(root)).item('WI-0811'), 'blocked on B only').toMatchObject({ stage: 'blocked', dependsOn: ['WI-0813'], reason: 'waits for planning of WI-0813' });

    await commitOnPrimary(root, { [`${ITEMS}/WI-0813/work-item.json`]: workItem('WI-0813', 'planned') }, 'B planned');
    expect((await rank(root)).item('WI-0811')?.stage, 'the second wait ended').toBe('plan');
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-WAIT-PLANNING-REFUSED
  it('WI-0233-10000000_TC-WAIT-PLANNING-REFUSED wait-planning refuses missing options, malformed ids and a wait on itself, and records nothing', async () => {
    const root = await queueRepository();
    expect((await waitPlanning(root, 'WI-0821', ['WI-0822'])).status).toBe(0);
    const before = await itemStateFile(root, 'WI-0821');
    expect(before).not.toBeNull();
    const complete = { '--work-item': 'WI-0821', '--on': 'WI-0823', '--by': 'sdlc-planner', '--reason': 'r' };
    const runs: Array<[string, Record<string, string>]> = [
      ...Object.keys(complete).map((omitted) => [`without ${omitted}`, Object.fromEntries(Object.entries(complete).filter(([name]) => name !== omitted))] as [string, Record<string, string>]),
      ['a malformed --work-item', { ...complete, '--work-item': 'wi-1' }],
      ['a list in --on', { ...complete, '--on': 'WI-0001,WI-0002' }],
      ['a wait on itself', { ...complete, '--on': 'WI-0821' }],
    ];
    for (const [label, options] of runs) {
      const result = await stateResult(root, ['wait-planning', ...Object.entries(options).flat()]);
      expect(result.status, label).toBe(1);
      expect(result.stderr.trim().split('\n'), `${label}: one stderr line`).toHaveLength(1);
      expect(await itemStateFile(root, 'WI-0821'), `${label}: state unchanged`).toBe(before);
    }
  }, WI0233_TIMEOUT);

  // SDLC-TEST-CASE: WI-0233-10000000_TC-REQUEST-DEPENDS-BLOCKED
  it('WI-0233-10000000_TC-REQUEST-DEPENDS-BLOCKED a request whose front-matter dependsOn names a request-only item is blocked before any planner runs', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...requested('WI-0832', 'medium', ['WI-0833']), ...requested('WI-0833', 'medium'), ...requested('WI-0831', 'medium') }, 'W waits on A; B requested');
    expect(await itemStateFile(root, 'WI-0832'), 'no orchestrator state').toBeNull();
    expect((await rank(root)).item('WI-0832'), 'blocked on A').toMatchObject({ stage: 'blocked', dependsOn: ['WI-0833'], reason: 'waits for planning of WI-0833' });

    expect((await waitPlanning(root, 'WI-0832', ['WI-0831'])).status).toBe(0);
    expect((await rank(root)).item('WI-0832'), 'request entries first, then the recorded wait').toMatchObject({ stage: 'blocked', dependsOn: ['WI-0833', 'WI-0831'], reason: 'waits for planning of WI-0833, WI-0831' });

    await commitOnPrimary(root, { [`${ITEMS}/WI-0833/work-item.json`]: workItem('WI-0833', 'planned'), [`${ITEMS}/WI-0831/work-item.json`]: workItem('WI-0831', 'planned') }, 'A and B planned');
    expect((await rank(root)).item('WI-0832')?.stage, 'plan once both plans landed').toBe('plan');
  }, WI0233_TIMEOUT);
});

// WI-0251: the one integrator slot goes to an `integrate` candidate whenever one can start, whatever the effective
// priority, unblocking and waiting time of the `plan-integrate` candidates; a planning merge starts only when no
// integration can. Within each stage the existing order decides.

const WI0251_TIMEOUT = 180_000;

/** Commit a change to `path` on `branch`, authored at `hours`, and return to the primary branch. */
async function changeOnBranch(root: string, branch: string, path: string, hours: number): Promise<void> {
  await git(root, ['switch', '--quiet', branch]);
  await write(root, path, `export const owner = ${JSON.stringify(branch)};\n`);
  await commitAt(root, `${branch} changes ${path}`, hours);
  await git(root, ['switch', '--quiet', 'master']);
}

function startedStages(result: Ranked): string[] {
  return result.start.map((entry) => entry.stage);
}

describe('sdlc-claude-entry integrations before planning merges (WI-0251)', () => {
  // SDLC-TEST-CASE: WI-0251-10000000_TC-INTEGRATE-BEATS-URGENT-PLAN
  it('WI-0251-10000000_TC-INTEGRATE-BEATS-URGENT-PLAN a low integration takes the integrator slot from an urgent, older, waited-on planning merge, and no planning merge starts', async () => {
    const root = await queueRepository();
    // Id order: the planning merge, a candidate of another role, the integration; WI-0004 waits on the planning merge.
    await addPlanning(root, 'WI-0001', 1, 'urgent');
    await commitOnPrimary(root, { ...planned('WI-0002', 'high'), ...planned('WI-0004', 'medium', ['WI-0001']) }, 'WI-0002 and WI-0004 planned');
    await addIntegration(root, 'WI-0003', 9, 'low');

    const result = await rank(root);
    expect(Object.fromEntries(['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004'].map((id) => [id, result.item(id)?.stage])), 'stages').toEqual({
      'WI-0001': 'plan-integrate', 'WI-0002': 'implement', 'WI-0003': 'integrate', 'WI-0004': 'blocked',
    });
    const planning = result.item('WI-0001');
    const integration = result.item('WI-0003');
    expect(planning?.effectivePriority, 'the planning merge is urgent').toBe('urgent');
    expect(integration?.effectivePriority, 'the integration is low').toBe('low');
    expect(planning?.unblocksWeight ?? 0, 'the planning merge unblocks more').toBeGreaterThan(integration?.unblocksWeight ?? 0);

    expect(result.started('sdlc-integrator'), 'the integration takes the integrator slot').toEqual([['WI-0003', 'integrate']]);
    expect(startedStages(result), 'no planning merge starts').not.toContain('plan-integrate');
    expect(result.started('sdlc-implementer'), 'the other role starts as before').toEqual([['WI-0002', 'implement']]);
    expect(result.counts['plan-integrate'], 'the planning merge held back is counted').toBe(1);
    expect((result.counts.byEffectivePriority as { startable: Record<string, number> }).startable.urgent, 'and is among the startable items').toBe(1);
  }, WI0251_TIMEOUT);

  // SDLC-TEST-CASE: WI-0251-10000000_TC-PLAN-INTEGRATE-WITHOUT-INTEGRATE
  it('WI-0251-10000000_TC-PLAN-INTEGRATE-WITHOUT-INTEGRATE a planning merge starts when no integration exists, when every completed work item is held blocked, and once the only integration has landed', async () => {
    // No integration at all: two planning merges.
    const planningOnly = await queueRepository();
    await addPlanning(planningOnly, 'WI-0001', 1);
    await addPlanning(planningOnly, 'WI-0002', 2);
    const first = await rank(planningOnly);
    expect(Object.fromEntries(['WI-0001', 'WI-0002'].map((id) => [id, first.item(id)?.stage])), 'only planning merges').toEqual({ 'WI-0001': 'plan-integrate', 'WI-0002': 'plan-integrate' });
    expect(first.started('sdlc-integrator').map(([, stage]) => stage), 'one planning merge starts').toEqual(['plan-integrate']);

    // The only completed work item is held: WI-0002 shares src/shared.ts with WI-0001, whose re-review waits.
    const held = await queueRepository();
    await addIntegration(held, 'WI-0001', 1);
    await changeOnBranch(held, 'WI-0001-branch', 'src/shared.ts', 1);
    await addIntegration(held, 'WI-0002', 2);
    await changeOnBranch(held, 'WI-0002-branch', 'src/shared.ts', 2);
    await addPlanning(held, 'WI-0003', 3);
    const tip = await git(held, ['rev-parse', 'WI-0001-branch']);
    expect((await state(held, ['rereview', '--work-item', 'WI-0001', '--tip', tip, '--by', 'sdlc-integrator', '--file', 'src/shared.ts'])).status, 'rereview recorded').toBe(0);
    const second = await rank(held);
    expect(Object.fromEntries(['WI-0001', 'WI-0002', 'WI-0003'].map((id) => [id, second.item(id)?.stage])), 'the completed work item is held').toEqual({
      'WI-0001': 'review', 'WI-0002': 'blocked', 'WI-0003': 'plan-integrate',
    });
    expect(second.started('sdlc-integrator'), 'the planning merge starts').toEqual([['WI-0003', 'plan-integrate']]);
    expect(second.start.find((entry) => entry.workItemId === 'WI-0002'), 'the held work item does not start').toBeUndefined();

    // One integration and an older planning merge: the integration first, the planning merge once it has landed.
    const landing = await queueRepository();
    await addPlanning(landing, 'WI-0001', 1);
    await addIntegration(landing, 'WI-0002', 5);
    const before = await rank(landing);
    expect(Object.fromEntries(['WI-0001', 'WI-0002'].map((id) => [id, before.item(id)?.stage])), 'before landing').toEqual({ 'WI-0001': 'plan-integrate', 'WI-0002': 'integrate' });
    expect(before.started('sdlc-integrator'), 'the integration starts before the older planning merge').toEqual([['WI-0002', 'integrate']]);
    expect(startedStages(before), 'no planning merge starts while the integration can').not.toContain('plan-integrate');
    await land(landing, 'WI-0002-branch');
    const after = await rank(landing);
    expect(Object.fromEntries(['WI-0001', 'WI-0002'].map((id) => [id, after.item(id)?.stage])), 'after landing').toEqual({ 'WI-0001': 'plan-integrate', 'WI-0002': undefined });
    expect(after.started('sdlc-integrator'), 'the planning merge starts once no integration waits').toEqual([['WI-0001', 'plan-integrate']]);
  }, WI0251_TIMEOUT);

  // SDLC-TEST-CASE: WI-0251-10000000_TC-INTEGRATION-ORDER
  it('WI-0251-10000000_TC-INTEGRATION-ORDER among integrations, effective priority, unblocking, wait and id still decide, with an urgent planning merge present', async () => {
    const cases: Array<{ name: string; build(root: string): Promise<void>; winner: string }> = [
      {
        name: 'priority', winner: 'WI-0003',
        async build(root) {
          await addIntegration(root, 'WI-0002', 2, 'medium');
          await addIntegration(root, 'WI-0003', 5, 'high');
        },
      },
      {
        name: 'unblocking', winner: 'WI-0003',
        async build(root) {
          await addIntegration(root, 'WI-0002', 2, 'medium');
          await addIntegration(root, 'WI-0003', 5, 'medium');
          await commitOnPrimary(root, planned('WI-0004', 'medium', ['WI-0003']), 'WI-0004 waits on WI-0003');
        },
      },
      {
        name: 'wait', winner: 'WI-0003',
        async build(root) {
          await addIntegration(root, 'WI-0002', 5, 'medium');
          await addIntegration(root, 'WI-0003', 2, 'medium');
        },
      },
      {
        name: 'id', winner: 'WI-0002',
        async build(root) {
          await addIntegration(root, 'WI-0003', 3, 'medium');
          await addIntegration(root, 'WI-0002', 3, 'medium');
        },
      },
    ];
    for (const { name, build, winner } of cases) {
      const root = await queueRepository();
      await addPlanning(root, 'WI-0001', 1, 'urgent');
      await build(root);
      const result = await rank(root);
      expect(Object.fromEntries(['WI-0001', 'WI-0002', 'WI-0003'].map((id) => [id, result.item(id)?.stage])), `${name}: stages`).toEqual({
        'WI-0001': 'plan-integrate', 'WI-0002': 'integrate', 'WI-0003': 'integrate',
      });
      expect(result.item('WI-0001')?.effectivePriority, `${name}: the planning merge is urgent`).toBe('urgent');
      if (name === 'unblocking') {
        expect([result.item('WI-0002')?.effectivePriority, result.item('WI-0003')?.effectivePriority], 'unblocking: equal effective priority').toEqual(['medium', 'medium']);
        expect(result.item('WI-0003')?.unblocksWeight ?? 0, 'unblocking: the waited-on integration unblocks more').toBeGreaterThan(result.item('WI-0002')?.unblocksWeight ?? 0);
      }
      expect(result.started('sdlc-integrator'), `${name}: the integration the existing order puts first`).toEqual([[winner, 'integrate']]);
      expect(startedStages(result), `${name}: no planning merge starts`).not.toContain('plan-integrate');
    }
  }, WI0251_TIMEOUT);
});

// WI-0237: urgent caps. A non-urgent candidate starts only while its role's running agents are below caps[role]; a
// candidate whose effectivePriority is urgent starts while they are below caps[role] + urgentCaps[role].

interface RoleCapacity {
  readonly running: number;
  readonly caps: number;
  readonly urgentCaps: number;
  readonly held: readonly string[];
}

interface CapacityEntry extends RankedEntry {
  readonly capacity?: string;
}

type Reserved = Omit<Ranked, 'start'> & {
  readonly caps: Record<string, number>;
  readonly urgentCaps: Record<string, number>;
  readonly capacity: Record<string, RoleCapacity>;
  readonly start: readonly CapacityEntry[];
};

interface UrgentCapsLib {
  readonly DEFAULT_CONFIG: Record<string, unknown> & { readonly urgentCaps?: Record<string, number> };
  validateConfig(config: unknown): string[];
  loadConfig(root: string): Record<string, unknown> & { readonly urgentCaps?: Record<string, number> };
}

const URGENT_CAPS_DEFAULT = { planner: 3, strategyReviewer: 3, implementer: 3, reviewer: 3, scopeRequestReviewer: 3 };

/** Classify with an explicit configuration: `caps` over the default caps and, when given, `urgentCaps` as the configured map. */
async function reserve(root: string, caps: Record<string, number>, urgentCaps?: Record<string, number>): Promise<Reserved> {
  return await rank(root, caps, urgentCaps === undefined ? {} : { urgentCaps }) as unknown as Reserved;
}

/** The start entries of `agent` as [work item, capacity] pairs, in start-list order. */
function capacities(result: Reserved, agent: string): Array<[string, string | undefined]> {
  return result.start.filter((entry) => entry.agent === agent).map((entry) => [entry.workItemId, entry.capacity]);
}

async function claimAs(root: string, ids: readonly string[], stage = 'implement', agent = 'sdlc-implementer'): Promise<void> {
  for (const id of ids) expect((await state(root, ['claim', '--work-item', id, '--stage', stage, '--agent', agent])).status, `claim ${id}`).toBe(0);
}

/** An agent finished: its claim is released and its work item is complete on the primary branch. */
async function finish(root: string, id: string): Promise<void> {
  expect((await state(root, ['release', '--work-item', id])).status, `release ${id}`).toBe(0);
  await commitOnPrimary(root, { [`${ITEMS}/${id}/work-item.json`]: workItem(id, 'complete', { priority: 'medium' }) }, `${id} complete`);
}

/** `ids` as planned medium work items, each claimed by an implementer. */
async function mediumImplementations(root: string, ids: readonly string[]): Promise<void> {
  await commitOnPrimary(root, Object.assign({}, ...ids.map((id) => planned(id, 'medium'))) as Record<string, string>, 'medium implementations');
  await claimAs(root, ids);
}

const WI0237_TIMEOUT = 120_000;

describe('sdlc-claude-entry urgent caps (WI-0237)', () => {
  // SDLC-TEST-CASE: WI-0237-10000000_TC-URGENT-CAPS-CONFIG
  it('WI-0237-10000000_TC-URGENT-CAPS-CONFIG defaults urgentCaps to 3 per non-integrator role, lets a configured value override one role, and reports the effective map', async () => {
    const { DEFAULT_CONFIG, validateConfig, loadConfig } = await orchestratorLib() as unknown as UrgentCapsLib;
    expect(DEFAULT_CONFIG.urgentCaps, 'the defaults').toEqual(URGENT_CAPS_DEFAULT);
    expect(DEFAULT_CONFIG.urgentCaps, 'no integrator key').not.toHaveProperty('integrator');
    expect(validateConfig(DEFAULT_CONFIG), 'DEFAULT_CONFIG').toEqual([]);
    const zero = Object.fromEntries(Object.keys(URGENT_CAPS_DEFAULT).map((role) => [role, 0]));
    expect(validateConfig({ ...structuredClone(DEFAULT_CONFIG), urgentCaps: zero }), 'every role 0').toEqual([]);

    const root = await queueRepository();
    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): Record<string, unknown> };
    const keyAfterCaps = (report: Record<string, unknown>): string | undefined => Object.keys(report)[Object.keys(report).indexOf('caps') + 1];
    expect(loadConfig(root).urgentCaps, 'no urgentCaps in the effective configuration').toEqual(URGENT_CAPS_DEFAULT);
    const defaults = classifyRepository(root);
    expect(defaults.urgentCaps, 'the report: defaults').toEqual(URGENT_CAPS_DEFAULT);
    expect(keyAfterCaps(defaults), 'urgentCaps after caps').toBe('urgentCaps');

    await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ ...ROUND_LIMITS, urgentCaps: { implementer: 1 } }, null, 2)}\n`);
    const overridden = { ...URGENT_CAPS_DEFAULT, implementer: 1 };
    expect(loadConfig(root).urgentCaps, 'one role configured, the others default').toEqual(overridden);
    const configured = classifyRepository(root);
    expect(configured.urgentCaps, 'the report: one role configured').toEqual(overridden);
    expect(keyAfterCaps(configured), 'urgentCaps after caps').toBe('urgentCaps');
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-URGENT-CAPS-INVALID
  it('WI-0237-10000000_TC-URGENT-CAPS-INVALID rejects urgentCaps.integrator, an unknown role, and a negative, fractional or non-number value', async () => {
    const { DEFAULT_CONFIG, validateConfig } = await orchestratorLib() as unknown as UrgentCapsLib;
    const changes: Array<[string, Record<string, unknown>, string]> = [
      ['integrator 0', { integrator: 0 }, 'urgentCaps.integrator'],
      ['integrator 1', { integrator: 1 }, 'urgentCaps.integrator'],
      ['an unknown role', { tester: 1 }, 'urgentCaps.tester'],
      ['a negative value', { implementer: -1 }, 'urgentCaps.implementer'],
      ['a fraction', { implementer: 1.5 }, 'urgentCaps.implementer'],
      ['a string', { reviewer: '3' }, 'urgentCaps.reviewer'],
    ];
    for (const [label, change, name] of changes) {
      const config = { ...structuredClone(DEFAULT_CONFIG), urgentCaps: { ...DEFAULT_CONFIG.urgentCaps, ...change } };
      const errors = validateConfig(config);
      expect(errors.filter((error) => error.includes(name)), `${label}: an error names ${name}`).not.toEqual([]);
      expect(errors.filter((error) => !error.includes('urgentCaps')), `${label}: no other error`).toEqual([]);
    }
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-URGENT-REGULAR-FIRST
  it('WI-0237-10000000_TC-URGENT-REGULAR-FIRST starts an urgent candidate within the regular cap without entering the reserve', async () => {
    const root = await queueRepository();
    await mediumImplementations(root, ['WI-0901']);
    await commitOnPrimary(root, { ...planned('WI-0902', 'urgent'), ...planned('WI-0903', 'urgent') }, 'two urgent implementations');
    const result = await reserve(root, { implementer: 2 }, { implementer: 3 });
    expect(capacities(result, 'sdlc-implementer'), 'the last regular slot, then the reserve').toEqual([['WI-0902', 'regular'], ['WI-0903', 'reserve']]);
    expect(result.capacity.implementer, 'running counts the claims only').toEqual({ running: 1, caps: 2, urgentCaps: 3, held: [] });
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-RESERVE-LIMIT
  it('WI-0237-10000000_TC-RESERVE-LIMIT with the regular cap full, starts urgent candidates in the reserve up to caps + urgentCaps and no further', async () => {
    const root = await queueRepository();
    await mediumImplementations(root, ['WI-0911']);
    const urgent = ['WI-0912', 'WI-0913', 'WI-0914', 'WI-0915'];
    await commitOnPrimary(root, Object.assign({}, ...urgent.map((id) => planned(id, 'urgent'))) as Record<string, string>, 'four urgent implementations');
    const limited = await reserve(root, { implementer: 1 }, { implementer: 2 });
    expect(capacities(limited, 'sdlc-implementer'), 'two reserve starts').toEqual([['WI-0912', 'reserve'], ['WI-0913', 'reserve']]);
    expect(limited.capacity.implementer, 'the other two are held').toEqual({ running: 1, caps: 1, urgentCaps: 2, held: ['WI-0914', 'WI-0915'] });

    const disabled = await reserve(root, { implementer: 1 }, { implementer: 0 });
    expect(capacities(disabled, 'sdlc-implementer'), 'urgentCaps 0: no reserve').toEqual([]);
    expect(disabled.capacity.implementer, 'all four held').toEqual({ running: 1, caps: 1, urgentCaps: 0, held: urgent });
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-NON-URGENT-HELD
  it('WI-0237-10000000_TC-NON-URGENT-HELD with the regular cap full, starts no non-urgent candidate, also when there are no urgent candidates', async () => {
    const root = await queueRepository();
    await mediumImplementations(root, ['WI-0921', 'WI-0922']);
    await commitOnPrimary(root, { ...planned('WI-0923', 'medium'), ...planned('WI-0924', 'low') }, 'medium and low implementations');
    const full = await reserve(root, { implementer: 2 }, { implementer: 3 });
    expect(capacities(full, 'sdlc-implementer'), 'the idle reserve is not used').toEqual([]);
    expect(full.capacity.implementer, 'no urgent candidate is held').toEqual({ running: 2, caps: 2, urgentCaps: 3, held: [] });

    await finish(root, 'WI-0922');
    const below = await reserve(root, { implementer: 2 }, { implementer: 3 });
    expect(capacities(below, 'sdlc-implementer'), 'below caps again: the first non-urgent candidate').toEqual([['WI-0923', 'regular']]);
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-REPLENISHMENT
  it('WI-0237-10000000_TC-REPLENISHMENT follows the replenishment example step by step', async () => {
    const root = await queueRepository();
    await mediumImplementations(root, ['WI-0931', 'WI-0932', 'WI-0933', 'WI-0934']);
    await commitOnPrimary(root, { ...planned('WI-0935', 'medium'), ...planned('WI-0941', 'urgent') }, 'M and U1');
    const caps = { implementer: 4 };
    const urgentCaps = { implementer: 3 };
    const first = await reserve(root, caps, urgentCaps);
    expect(capacities(first, 'sdlc-implementer'), 'four medium running: U1 starts as the fifth').toEqual([['WI-0941', 'reserve']]);

    await claimAs(root, ['WI-0941']);
    await finish(root, 'WI-0934');
    await commitOnPrimary(root, planned('WI-0942', 'urgent'), 'U2');
    const second = await reserve(root, caps, urgentCaps);
    expect(second.capacity.implementer.running, 'running 4').toBe(4);
    expect(capacities(second, 'sdlc-implementer'), 'a medium finished: M waits, U2 starts').toEqual([['WI-0942', 'reserve']]);

    await claimAs(root, ['WI-0942']);
    await finish(root, 'WI-0932');
    await finish(root, 'WI-0933');
    const third = await reserve(root, caps, urgentCaps);
    expect(third.capacity.implementer.running, 'running 3').toBe(3);
    expect(capacities(third, 'sdlc-implementer'), 'running 3: M starts').toEqual([['WI-0935', 'regular']]);
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-INHERITED-URGENT-RESERVE
  it('WI-0237-10000000_TC-INHERITED-URGENT-RESERVE lets a low or medium item that an urgent item waits on use the reserve, for each record source and through several levels', async () => {
    const qualified = (entry: CapacityEntry | undefined): Record<string, unknown> => ({
      agent: entry?.agent, capacity: entry?.capacity, effectivePriority: entry?.effectivePriority, priorityFrom: entry?.priorityFrom,
    });
    const startOf = (result: Reserved, id: string): CapacityEntry | undefined => result.start.find((entry) => entry.workItemId === id);

    const dependsOn = await queueRepository();
    await mediumImplementations(dependsOn, ['WI-0950']);
    await commitOnPrimary(dependsOn, { ...planned('WI-0951', 'low'), ...planned('WI-0952', 'urgent', ['WI-0951']) }, '(a) W depends on X');
    const a = await reserve(dependsOn, { implementer: 1 }, { implementer: 1 });
    expect(qualified(startOf(a, 'WI-0951')), '(a) work-item.json dependsOn').toEqual({ agent: 'sdlc-implementer', capacity: 'reserve', effectivePriority: 'urgent', priorityFrom: 'WI-0952' });
    expect(a.item('WI-0952')?.stage, '(a) W is blocked').toBe('blocked');
    expect(startOf(a, 'WI-0952'), '(a) W is not started').toBeUndefined();

    const frontMatter = await queueRepository();
    await mediumImplementations(frontMatter, ['WI-0950']);
    await commitOnPrimary(frontMatter, { ...planned('WI-0951', 'low'), ...requested('WI-0952', 'urgent', ['WI-0951']) }, '(b) W requests on X');
    const b = await reserve(frontMatter, { implementer: 1 }, { implementer: 1 });
    expect(qualified(startOf(b, 'WI-0951')), '(b) request front-matter dependsOn').toEqual({ agent: 'sdlc-implementer', capacity: 'reserve', effectivePriority: 'urgent', priorityFrom: 'WI-0952' });

    const planningWait = await queueRepository();
    await commitOnPrimary(planningWait, { ...requested('WI-0950', 'medium'), ...requested('WI-0951', 'low'), ...requested('WI-0952', 'urgent') }, '(c) requests');
    await claimAs(planningWait, ['WI-0950'], 'plan', 'sdlc-planner');
    const recorded = await waitPlanning(planningWait, 'WI-0952', ['WI-0951']);
    expect(recorded.status, recorded.stderr).toBe(0);
    const c = await reserve(planningWait, { planner: 1 }, { planner: 1 });
    expect(qualified(startOf(c, 'WI-0951')), '(c) recorded planning wait').toEqual({ agent: 'sdlc-planner', capacity: 'reserve', effectivePriority: 'urgent', priorityFrom: 'WI-0952' });
    expect(c.item('WI-0952')?.stage, '(c) W is blocked').toBe('blocked');
    expect(startOf(c, 'WI-0952'), '(c) W is not started').toBeUndefined();

    const levels = await queueRepository();
    await mediumImplementations(levels, ['WI-0950']);
    await commitOnPrimary(levels, { ...planned('WI-0951', 'low'), ...planned('WI-0952', 'medium', ['WI-0951']), ...planned('WI-0953', 'urgent', ['WI-0952']) }, '(d) U waits on M waits on X');
    const d = await reserve(levels, { implementer: 1 }, { implementer: 1 });
    expect(qualified(startOf(d, 'WI-0951')), '(d) several levels').toEqual({ agent: 'sdlc-implementer', capacity: 'reserve', effectivePriority: 'urgent', priorityFrom: 'WI-0953' });
    expect(startOf(d, 'WI-0952'), '(d) M is not started').toBeUndefined();
    expect(startOf(d, 'WI-0953'), '(d) U is not started').toBeUndefined();
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-REREVIEW-HOLD-RESERVE
  it('WI-0237-10000000_TC-REREVIEW-HOLD-RESERVE lets the item whose re-review holds an urgent integration use the reviewer reserve', async () => {
    const root = await rereviewFixture();
    await commitOnPrimary(root, {
      [`${ITEMS}/${W}/work-item.json`]: workItem(W, 'planned', { priority: 'low' }), [`${ITEMS}/${X}/work-item.json`]: workItem(X, 'planned', { priority: 'urgent' }),
    }, 'W low, X urgent');
    await requestReReview(root);
    await claimAs(root, ['WI-0005'], 'review', 'sdlc-reviewer');
    const result = await reserve(root, { reviewer: 1, integratorPerTarget: 1 }, { reviewer: 1 });
    expect(result.item(X)?.stage, 'X is held during the re-review').toBe('blocked');
    expect(result.item(X)?.reason).toContain(W);
    const started = result.start.find((entry) => entry.workItemId === W);
    expect({ agent: started?.agent, capacity: started?.capacity, effectivePriority: started?.effectivePriority, priorityFrom: started?.priorityFrom }, 'W in the reviewer reserve').toEqual({
      agent: 'sdlc-reviewer', capacity: 'reserve', effectivePriority: 'urgent', priorityFrom: X,
    });
    expect(result.capacity.reviewer, 'the reviewer cap is full of the claim').toEqual({ running: 1, caps: 1, urgentCaps: 1, held: [] });
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-NOT-URGENT-NO-RESERVE
  it('WI-0237-10000000_TC-NOT-URGENT-NO-RESERVE keeps an item no urgent item waits on out of the reserve, also after its urgent waiter completes or stops waiting', async () => {
    const root = await queueRepository();
    await mediumImplementations(root, ['WI-0960']);
    await commitOnPrimary(root, {
      ...planned('WI-0961', 'medium'), ...requested('WI-0962', 'urgent'), ...planned('WI-0963', 'low'), ...planned('WI-0964', 'urgent', ['WI-0963']),
    }, 'Y, the urgent request U, X and its urgent waiter W');
    const startOf = (result: Reserved, id: string): CapacityEntry | undefined => result.start.find((entry) => entry.workItemId === id);
    const waiting = await reserve(root, { implementer: 1 });
    expect(waiting.item('WI-0962')?.stage, 'an urgent item elsewhere').toBe('plan');
    expect(startOf(waiting, 'WI-0963')?.capacity, '(a) X while W waits on it').toBe('reserve');
    expect(startOf(waiting, 'WI-0961'), '(a) Y').toBeUndefined();

    const expectRegularOnly = (result: Reserved, label: string): void => {
      expect(result.item('WI-0963')?.effectivePriority, `${label}: X is not urgent`).not.toBe('urgent');
      expect(startOf(result, 'WI-0963'), `${label}: X is not started`).toBeUndefined();
      expect(result.capacity.implementer.held, `${label}: X is not held`).not.toContain('WI-0963');
      expect(startOf(result, 'WI-0961'), `${label}: Y`).toBeUndefined();
    };
    const complete = await queueRepository();
    await mediumImplementations(complete, ['WI-0960']);
    await commitOnPrimary(complete, {
      ...planned('WI-0961', 'medium'), ...requested('WI-0962', 'urgent'), ...planned('WI-0963', 'low'),
      [`${ITEMS}/WI-0964/work-item.json`]: workItem('WI-0964', 'complete', { dependsOn: ['WI-0963'], priority: 'urgent' }),
    }, 'W complete');
    expectRegularOnly(await reserve(complete, { implementer: 1 }), '(b) W complete');

    await commitOnPrimary(root, planned('WI-0964', 'urgent', []), 'W no longer waits on X');
    expectRegularOnly(await reserve(root, { implementer: 1 }), '(c) W stopped waiting');
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-INTEGRATOR-ONE
  it('WI-0237-10000000_TC-INTEGRATOR-ONE never starts more than one integrator, whatever the urgent candidates, and keeps the integrator lock', async () => {
    const root = await queueRepository();
    await addIntegration(root, 'WI-0971', 1, 'urgent');
    await addIntegration(root, 'WI-0972', 2, 'urgent');
    await addPlanning(root, 'WI-0973', 3, 'urgent');
    const caps = { integratorPerTarget: 1 };
    const free = await reserve(root, caps);
    expect(free.urgentCaps, 'every other urgent cap 3').toEqual(URGENT_CAPS_DEFAULT);
    expect(capacities(free, 'sdlc-integrator'), 'one integrator, regular').toEqual([['WI-0971', 'regular']]);
    expect(free.capacity, 'no integrator capacity').not.toHaveProperty('integrator');

    await claimAs(root, ['WI-0979'], 'integrate', 'sdlc-integrator');
    const claimed = await reserve(root, caps);
    expect(capacities(claimed, 'sdlc-integrator'), 'an integrator claim').toEqual([]);
    expect(claimed.capacity, 'no integrator capacity').not.toHaveProperty('integrator');

    expect((await state(root, ['release', '--work-item', 'WI-0979'])).status).toBe(0);
    expect((await state(root, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0971'])).status).toBe(0);
    const locked = await reserve(root, caps);
    expect(capacities(locked, 'sdlc-integrator'), 'the integrator lock').toEqual([]);
    expect(locked.capacity, 'no integrator capacity').not.toHaveProperty('integrator');
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-CLAIMS-NO-WRITES
  it('WI-0237-10000000_TC-CLAIMS-NO-WRITES does not start a claimed urgent candidate, counts its claim, and writes nothing', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...planned('WI-0981', 'urgent'), ...planned('WI-0982', 'urgent'), ...planned('WI-0983', 'medium') }, 'U, U2 and M');
    await claimAs(root, ['WI-0981']);
    const snapshot = async (): Promise<Record<string, unknown>> => {
      const directory = join(root, ORCHESTRATOR);
      const files: Record<string, string> = {};
      const walk = async (path: string): Promise<void> => {
        for (const entry of await readdir(path, { withFileTypes: true })) {
          if (entry.isDirectory()) await walk(join(path, entry.name));
          else files[relative(directory, join(path, entry.name))] = await readFile(join(path, entry.name), 'utf8');
        }
      };
      await walk(directory);
      return {
        refs: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
        index: await git(root, ['ls-files', '--stage']),
        status: await git(root, ['status', '--porcelain', '--untracked-files=all']),
        files,
      };
    };
    const before = await snapshot();
    const result = await reserve(root, { implementer: 1 }, { implementer: 1 });
    expect(capacities(result, 'sdlc-implementer'), 'only U2, in the reserve').toEqual([['WI-0982', 'reserve']]);
    expect(result.capacity.implementer.running, 'the claim counts').toBe(1);
    expect(await snapshot(), 'nothing changed').toEqual(before);
  }, WI0237_TIMEOUT);

  // SDLC-TEST-CASE: WI-0237-10000000_TC-STATUS-RESERVE
  it('WI-0237-10000000_TC-STATUS-RESERVE shows reserve use per role in the sdlc-status summary line', async () => {
    const root = await queueRepository();
    await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ ...ROUND_LIMITS, caps: { implementer: 4, reviewer: 3 }, urgentCaps: { implementer: 3 } }, null, 2)}\n`);
    await claimAs(root, ['WI-0991', 'WI-0992', 'WI-0993', 'WI-0994', 'WI-0995']);
    await claimAs(root, ['WI-0996', 'WI-0997'], 'review', 'sdlc-reviewer');
    const summaries = async (): Promise<[string, string]> => {
      const run = async (args: readonly string[]): Promise<string> => (await execFileAsync('node', [join(scripts, 'sdlc-status.mjs'), '--repository', root, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout;
      const line = (await run(['--line'])).split('\n')[0] ?? '';
      const full = (await run([])).split('\n')[1] ?? '';
      return [line, full];
    };
    for (const summary of await summaries()) {
      expect(summary, 'the implementer reserve').toContain('implementer 5/4+3');
      expect(summary, 'nothing for the reviewer').not.toMatch(/reviewer [0-9]+\//u);
    }
    expect((await state(root, ['release', '--work-item', 'WI-0995'])).status).toBe(0);
    for (const summary of await summaries()) expect(summary, 'at caps: nothing').not.toMatch(/implementer [0-9]+\//u);
  }, WI0237_TIMEOUT);
});

// WI-0150: a request written by `sdlc work-item new` states its origin (`authoredBy`, `fromRepository`) in its
// front matter; the classification still reads that request's front-matter dependsOn.

describe('sdlc-claude-entry dispatch reads the dependsOn of a request that states its origin (WI-0150)', () => {
  // SDLC-TEST-CASE: WI-0150-10000000_TC-PREVIEW-ORIGIN
  it('WI-0150-10000000_TC-PREVIEW-ORIGIN holds a request that states its origin blocked on its front-matter dependsOn, and reads no dependsOn from one whose origin value is empty', async () => {
    const root = await queueRepository();
    const request = (id: string, authoredBy: string): string =>
      `---\ntitle: ${id} request\npriority: medium\nauthoredBy: ${authoredBy}\nfromRepository: "other-repository: a #1"\ndependsOn:\n  - WI-0852\n---\n\nA request.\n`;
    await commitOnPrimary(root, {
      [`${ITEMS}/WI-0851/work-item-request.md`]: request('WI-0851', '"sdlc-reviewer WI-0007"'),
      [`${ITEMS}/WI-0853/work-item-request.md`]: request('WI-0853', '""'),
      ...requested('WI-0852', 'medium'),
    }, 'WI-0851 and WI-0853 state their origin and wait on WI-0852');

    const waiting = await rank(root);
    expect(waiting.item('WI-0851'), 'blocked on WI-0852').toMatchObject({ stage: 'blocked', dependsOn: ['WI-0852'], reason: 'waits for planning of WI-0852' });
    expect(waiting.item('WI-0853')?.stage, 'an empty origin value breaks the request rule: no dependsOn is read').toBe('plan');
    expect(waiting.item('WI-0853')?.dependsOn ?? [], 'no dependency listed').toEqual([]);

    await commitOnPrimary(root, { [`${ITEMS}/WI-0852/work-item.json`]: workItem('WI-0852', 'planned') }, 'WI-0852 planned');
    expect((await rank(root)).item('WI-0851')?.stage, 'plan once WI-0852 is planned').toBe('plan');
  }, WI0233_TIMEOUT);
});

// WI-0131: the user's decision to merge a work item past its review-round limit, recorded with the state
// script's merge-as-is and carried to the integrator by the classification.

const DECIDED = 'WI-0020';
const ALSO_AT_LIMIT = 'WI-0021';
const BELOW_LIMIT = 'WI-0022';
const ACCEPTED = 'WI-0023';
const DECISION_ROUNDS = 2;
const DECISION_TIMEOUT = 60_000;
const USER_REASON = 'the user accepts FIND-001; it is tracked as a separate work item';

interface DecisionFinding {
  readonly id: string;
  readonly severity: string;
  readonly status: string;
  readonly message: string;
}

const DECIDED_FINDINGS: readonly DecisionFinding[] = [
  { id: 'FIND-001', severity: 'required', status: 'open', message: 'an open required finding' },
  { id: 'FIND-002', severity: 'advisory', status: 'open', message: 'an open advisory finding' },
  { id: 'FIND-003', severity: 'required', status: 'resolved', message: 'a resolved required finding' },
];

interface DecisionItem {
  readonly workItemId: string;
  readonly stage: string;
  readonly round?: number;
  readonly reason?: string;
  readonly reReview?: boolean;
}

interface DecisionStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly prompt: string;
}

interface DecisionReport {
  readonly items: readonly DecisionItem[];
  readonly start: readonly DecisionStart[];
}

interface DecisionFixture {
  readonly root: string;
  /** A linked worktree of the decided work item's context branch. */
  readonly worktree: string;
}

function reviewPath(id: string): string {
  return `${ITEMS}/${id}/steps/${id}-30000000-review.yaml`;
}

function implementationPath(id: string): string {
  return `${ITEMS}/${id}/steps/${id}-20000000-implementation.yaml`;
}

/**
 * Commits one implementation-then-review round per entry of `decisions` on the context branch of `id`,
 * created from master; the last review record carries `findings`.
 */
async function reviewRoundsOn(root: string, id: string, decisions: readonly string[], findings: readonly DecisionFinding[]): Promise<void> {
  for (const [index, decision] of decisions.entries()) {
    const round = index + 1;
    await commitOn(root, `${id}-branch`, { [implementationPath(id)]: task('implementation', 'implemented', null, `round ${round}`) }, `${id} implemented (round ${round})`, round === 1 ? 'master' : undefined);
    const last = round === decisions.length;
    const result = { decision, findings: last ? findings : [] };
    await commitOn(root, `${id}-branch`, { [reviewPath(id)]: task('review', decision === 'accepted' ? 'complete' : 'reviewed', result) }, `${id} review round ${round} (${decision})`);
  }
}

/**
 * FIX-DECISION-REPO: the base fixture with the review-round limit pinned to 2 and four more work items.
 * WI-0020 (priority high, so it takes the integrator slot before WI-0007) and WI-0021 ended round 2 with
 * changes requested; WI-0020's last record has an open required, an open advisory and a resolved
 * required finding. WI-0022 ended round 1 with changes requested, below the limit; WI-0023's latest
 * review accepted. WI-0020's context branch has a linked worktree.
 */
async function decisionFixture(): Promise<DecisionFixture> {
  const root = await decisionRepository();
  const parent = await mkdtemp(join(tmpdir(), 'sdlc-merge-as-is-worktree-'));
  temporaryDirectories.push(parent);
  const worktree = join(parent, DECIDED);
  await git(root, ['worktree', 'add', '--quiet', worktree, `${DECIDED}-branch`]);
  return { root, worktree };
}

const decisionRepository = repositoryTemplate(async () => {
  const root = await fixture();
  await rm(join(root, ITEMS, 'WI-0001', 'work-item.json'));
  await pinRoundLimits(root, { reviewRounds: DECISION_ROUNDS });
  for (const id of [DECIDED, ALSO_AT_LIMIT, BELOW_LIMIT, ACCEPTED]) {
    await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'active', id === DECIDED ? { priority: 'high' } : {}));
    await write(root, implementationPath(id), task('implementation', 'planned'));
    await write(root, reviewPath(id), task('review', 'planned'));
  }
  await commitAll(root, 'WI-0020 to WI-0023 active');
  await reviewRoundsOn(root, DECIDED, ['changes_requested', 'changes_requested'], DECIDED_FINDINGS);
  await reviewRoundsOn(root, ALSO_AT_LIMIT, ['changes_requested', 'changes_requested'], [DECIDED_FINDINGS[0]]);
  await reviewRoundsOn(root, BELOW_LIMIT, ['changes_requested'], [DECIDED_FINDINGS[0]]);
  await reviewRoundsOn(root, ACCEPTED, ['changes_requested', 'accepted'], [{ ...DECIDED_FINDINGS[0], status: 'resolved' }]);
  return root;
}, trackTemporaryDirectory);

async function decisionReport(root: string): Promise<DecisionReport & { item(id: string): DecisionItem | undefined; startOf(id: string): DecisionStart | undefined }> {
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): DecisionReport };
  const report = classifyRepository(root);
  return {
    ...report,
    item: (id) => report.items.find((entry) => entry.workItemId === id),
    startOf: (id) => report.start.find((entry) => entry.workItemId === id),
  };
}

interface DecisionRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `merge-as-is` from inside the fixture repository, whose relative review record paths it names. */
async function mergeAsIs(root: string, args: readonly string[]): Promise<DecisionRun> {
  try {
    const { stdout, stderr } = await execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), 'merge-as-is', ...args, '--repository', root], { cwd: root, encoding: 'utf8', env: gitEnvironment });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

/** The arguments that record the user's decision for WI-0020's latest review record. */
const DECISION_ARGS = ['--work-item', DECIDED, '--review', reviewPath(DECIDED), '--finding', 'FIND-001', '--reason', USER_REASON];

async function itemState(root: string, id: string): Promise<string | null> {
  try {
    return await readFile(join(root, '.git', 'sdlc-orchestrator', 'items', `${id}.json`), 'utf8');
  } catch {
    return null;
  }
}

async function eventLines(root: string): Promise<string[]> {
  try {
    return (await readFile(join(root, '.git', 'sdlc-orchestrator', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** The working-tree status of both checkouts, the refs, and the review record's bytes in the worktree. */
async function gitSnapshot(fixtureRepo: DecisionFixture): Promise<Record<string, string>> {
  return {
    mainStatus: await git(fixtureRepo.root, ['status', '--porcelain', '--untracked-files=all']),
    worktreeStatus: await git(fixtureRepo.worktree, ['status', '--porcelain', '--untracked-files=all']),
    refs: await git(fixtureRepo.root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    reviewRecord: await readFile(join(fixtureRepo.worktree, reviewPath(DECIDED)), 'utf8'),
  };
}

function userDecisionLine(prompt: string | undefined): string | undefined {
  return prompt?.split('\n').find((line) => line.startsWith('User decision:'));
}

describe('WI-0131 merge-as-is decision', () => {
  // SDLC-TEST-CASE: WI-0131-10000000_TC-RECORD-DECISION
  it('WI-0131-10000000_TC-RECORD-DECISION merge-as-is records the decision for the latest review record at the round limit and changes no file or ref', async () => {
    const repo = await decisionFixture();
    const before = await gitSnapshot(repo);
    const eventsBefore = await eventLines(repo.root);

    const run = await mergeAsIs(repo.root, DECISION_ARGS);
    expect(run.status, run.stderr).toBe(0);
    const printed = JSON.parse(run.stdout) as Record<string, unknown>;
    const stored = JSON.parse(await itemState(repo.root, DECIDED) ?? '{}') as { mergeAsIs?: Record<string, unknown> };
    for (const [label, decision] of [['printed', printed], ['stored', stored.mergeAsIs]] as const) {
      expect(decision, label).toMatchObject({
        workItemId: DECIDED,
        review: reviewPath(DECIDED),
        round: DECISION_ROUNDS,
        acceptedFindings: ['FIND-001'],
        reason: USER_REASON,
        decidedBy: 'user',
      });
      expect(String(decision?.at), `${label} time`).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/u);
    }
    expect(stored.mergeAsIs, 'the printed decision is the stored one').toEqual(printed);

    const eventsAfter = await eventLines(repo.root);
    expect(eventsAfter.slice(0, eventsBefore.length), 'earlier events kept').toEqual(eventsBefore);
    const added = eventsAfter.slice(eventsBefore.length).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(added, 'one new event').toHaveLength(1);
    expect(added[0]).toMatchObject({ type: 'merge-as-is', workItemId: DECIDED });

    expect(await gitSnapshot(repo), 'no working tree, index, ref or review record changed').toEqual(before);
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-RECORD-REFUSED
  it('WI-0131-10000000_TC-RECORD-REFUSED merge-as-is refuses a work item off the round limit, a wrong record, a wrong or missing finding, and a missing reason, and records nothing', async () => {
    const repo = await decisionFixture();
    const ids = [DECIDED, BELOW_LIMIT, ACCEPTED];
    const statesBefore = await Promise.all(ids.map((id) => itemState(repo.root, id)));
    const refusals: Array<[string, string[]]> = [
      ['below the round limit', ['--work-item', BELOW_LIMIT, '--review', reviewPath(BELOW_LIMIT), '--finding', 'FIND-001', '--reason', USER_REASON]],
      ['latest review accepted', ['--work-item', ACCEPTED, '--review', reviewPath(ACCEPTED), '--finding', 'FIND-001', '--reason', USER_REASON]],
      ['not the latest review record', ['--work-item', DECIDED, '--review', implementationPath(DECIDED), '--finding', 'FIND-001', '--reason', USER_REASON]],
      ['a resolved finding', ['--work-item', DECIDED, '--review', reviewPath(DECIDED), '--finding', 'FIND-001', '--finding', 'FIND-003', '--reason', USER_REASON]],
      ['a finding not in the record', ['--work-item', DECIDED, '--review', reviewPath(DECIDED), '--finding', 'FIND-001', '--finding', 'FIND-999', '--reason', USER_REASON]],
      ['an open required finding not named', ['--work-item', DECIDED, '--review', reviewPath(DECIDED), '--finding', 'FIND-002', '--reason', USER_REASON]],
      ['no reason', ['--work-item', DECIDED, '--review', reviewPath(DECIDED), '--finding', 'FIND-001']],
      ['an empty reason', ['--work-item', DECIDED, '--review', reviewPath(DECIDED), '--finding', 'FIND-001', '--reason', '']],
    ];
    for (const [label, args] of refusals) {
      const run = await mergeAsIs(repo.root, args);
      expect(run.status, label).toBe(1);
      expect(`${run.stderr}${run.stdout}`.trim(), `${label}: a message`).not.toBe('');
    }
    expect(await Promise.all(ids.map((id) => itemState(repo.root, id))), 'no item state changed').toEqual(statesBefore);
    expect((await decisionReport(repo.root)).item(DECIDED)?.stage, 'WI-0020 still needs the user').toBe('needs-user');
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-DECISION-INTEGRATES
  it('WI-0131-10000000_TC-DECISION-INTEGRATES a recorded decision lists the work item integrate and gives the integrator the decision in its prompt', async () => {
    const repo = await decisionFixture();
    const before = await decisionReport(repo.root);
    expect(before.item(DECIDED)?.stage).toBe('needs-user');
    expect(before.startOf(DECIDED), 'not started without a decision').toBeUndefined();

    expect((await mergeAsIs(repo.root, DECISION_ARGS)).status).toBe(0);
    const after = await decisionReport(repo.root);
    expect(after.item(DECIDED)?.stage).toBe('integrate');
    const entry = after.startOf(DECIDED);
    expect(entry?.agent).toBe('sdlc-integrator');
    const line = userDecisionLine(entry?.prompt);
    expect(line, 'a User decision: line').toBeDefined();
    expect(line).toContain(reviewPath(DECIDED));
    expect(line).toContain(USER_REASON);
    expect(line).toContain('FIND-001');
    expect(line).toContain('FIND-002');
    expect(line, 'a resolved finding is not open').not.toContain('FIND-003');
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-DECISION-AFTER-REBASE
  it('WI-0131-10000000_TC-DECISION-AFTER-REBASE the decision still covers the review record after the context branch is rebased onto a moved primary branch', async () => {
    const repo = await decisionFixture();
    expect((await mergeAsIs(repo.root, DECISION_ARGS)).status).toBe(0);
    const reviewCommit = async () => git(repo.root, ['log', '-1', '--format=%H', `${DECIDED}-branch`, '--', reviewPath(DECIDED)]);
    const commitBefore = await reviewCommit();
    const contentBefore = await git(repo.root, ['show', `${DECIDED}-branch:${reviewPath(DECIDED)}`]);

    await write(repo.root, 'notes.txt', 'the primary branch moved\n');
    await commitAll(repo.root, 'master moves');
    await git(repo.worktree, ['rebase', '--quiet', 'master']);

    expect(await reviewCommit(), 'the review commit id changed').not.toBe(commitBefore);
    expect(await git(repo.root, ['show', `${DECIDED}-branch:${reviewPath(DECIDED)}`]), 'the record content is the same').toBe(contentBefore);
    const after = await decisionReport(repo.root);
    expect(after.item(DECIDED)?.stage).toBe('integrate');
    expect(userDecisionLine(after.startOf(DECIDED)?.prompt), 'a User decision: line').toBeDefined();
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-NO-DECISION-NAMES-COMMAND
  it('WI-0131-10000000_TC-NO-DECISION-NAMES-COMMAND without a decision the work item stays needs-user, and its reason names the merge-as-is command that records one', async () => {
    const repo = await decisionFixture();
    const before = await decisionReport(repo.root);
    const item = before.item(DECIDED);
    expect(item?.stage).toBe('needs-user');
    expect(item?.round).toBe(DECISION_ROUNDS);
    const reason = item?.reason ?? '';
    expect(reason.startsWith(`review round ${DECISION_ROUNDS} still requests changes`), reason).toBe(true);
    for (const part of ['merge-as-is', `--work-item ${DECIDED}`, `--review ${reviewPath(DECIDED)}`, '--finding FIND-001']) expect(reason, part).toContain(part);
    expect(reason, 'an advisory finding need not be accepted').not.toContain('--finding FIND-002');
    expect(before.startOf(DECIDED), 'not started').toBeUndefined();

    const named = /merge-as-is((?: --(?!reason\b)[a-z-]+ \S+)+)/u.exec(reason)?.[1].trim().split(/\s+/u) ?? [];
    expect(named.length, 'options named in the reason').toBeGreaterThan(0);
    const run = await mergeAsIs(repo.root, [...named, '--reason', USER_REASON]);
    expect(run.status, run.stderr).toBe(0);
    expect((await decisionReport(repo.root)).item(DECIDED)?.stage).toBe('integrate');
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-LATER-REVIEW-NOT-COVERED
  it('WI-0131-10000000_TC-LATER-REVIEW-NOT-COVERED a later review record that requests changes, and another work item, are not covered by the decision', async () => {
    const repo = await decisionFixture();
    expect((await mergeAsIs(repo.root, DECISION_ARGS)).status).toBe(0);
    const before = await decisionReport(repo.root);
    expect(before.item(DECIDED)?.stage).toBe('integrate');
    expect(before.item(ALSO_AT_LIMIT)?.stage, 'another work item at the limit').toBe('needs-user');

    // A re-review in the same round: the record changes and still requests changes.
    await write(repo.worktree, reviewPath(DECIDED), task('review', 'reviewed', { decision: 'changes_requested', findings: DECIDED_FINDINGS }, 're-review'));
    await commitAll(repo.worktree, `${DECIDED} re-review (changes_requested)`);
    const after = await decisionReport(repo.root);
    expect(after.item(DECIDED)?.stage, 'the changed record is not covered').toBe('needs-user');
    expect(after.startOf(DECIDED), 'not started').toBeUndefined();
    expect(after.item(ALSO_AT_LIMIT)?.stage).toBe('needs-user');
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-DECISION-REREVIEW
  it('WI-0131-10000000_TC-DECISION-REREVIEW an open re-review request still sends a work item with a decision to review', async () => {
    const repo = await decisionFixture();
    expect((await mergeAsIs(repo.root, DECISION_ARGS)).status).toBe(0);
    expect((await decisionReport(repo.root)).item(DECIDED)?.stage).toBe('integrate');

    const tip = await git(repo.root, ['rev-parse', `${DECIDED}-branch`]);
    expect((await state(repo.root, ['rereview', '--work-item', DECIDED, '--tip', tip, '--by', 'sdlc-integrator', '--file', 'src/shared.ts'])).status).toBe(0);
    const after = await decisionReport(repo.root);
    expect(after.item(DECIDED)).toMatchObject({ stage: 'review', reReview: true });
    expect(after.start.find((entry) => entry.workItemId === DECIDED && entry.agent === 'sdlc-integrator'), 'no integrator').toBeUndefined();
  }, DECISION_TIMEOUT);

  // SDLC-TEST-CASE: WI-0131-10000000_TC-GUARD-INTEGRATOR-WRITE
  it('WI-0131-10000000_TC-GUARD-INTEGRATOR-WRITE the guard lets the integrator write the work item\'s work-item.json only while a decision is recorded, and never its task records', async () => {
    const repo = await decisionFixture();
    const guard = await import(resolve(import.meta.dirname, '..', '.claude', 'hooks', 'sdlc-agent-guard.mjs')) as { decide(role: string, input: unknown): string | undefined };
    const edit = (path: string) => (guard.decide('integrator', { tool_name: 'Edit', tool_input: { file_path: join(repo.worktree, path) }, cwd: repo.worktree }) === undefined ? 0 : 2);
    const record = `${ITEMS}/${DECIDED}/work-item.json`;
    expect(edit(record), 'work-item.json without a decision').toBe(2);

    expect((await mergeAsIs(repo.root, DECISION_ARGS)).status).toBe(0);
    expect(edit(record), 'work-item.json with a decision').toBe(0);
    expect(edit(reviewPath(DECIDED)), 'the review record').toBe(2);
    expect(edit(implementationPath(DECIDED)), 'the implementation record').toBe(2);
    expect(edit(`${ITEMS}/${ALSO_AT_LIMIT}/work-item.json`), 'another work item\'s record').toBe(2);
  }, DECISION_TIMEOUT);
});

describe('WI-0143 dispatch preview of withdrawn work items', () => {
  // SDLC-TEST-CASE: WI-0143-10000000_TC-PREVIEW-WITHDRAWN
  it('WI-0143-10000000_TC-PREVIEW-WITHDRAWN gives a withdrawn request stage other in the dispatch preview and starts no agent for it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-preview-withdrawn-'));
    temporaryDirectories.push(root);
    await git(root, ['init', '--quiet', '--initial-branch=master']);
    await pinRoundLimits(root);
    await write(root, `${ITEMS}/WI-0001/work-item-request.md`, '---\ntitle: Withdrawn request\npriority: urgent\nstatus: withdrawn\n---\n\nBody.\n');
    await write(root, `${ITEMS}/WI-0002/work-item-request.md`, '---\ntitle: Written request\npriority: medium\n---\n\nBody.\n');
    await write(root, `${ITEMS}/WI-0003/work-item.json`, workItem('WI-0003', 'withdrawn'));
    await write(root, `${ITEMS}/WI-0004/work-item.json`, workItem('WI-0004', 'planned', { dependsOn: ['WI-0003'] }));
    await commitAll(root, 'withdrawn fixture');

    const { classifyRepository } = await preview();
    const result = classifyRepository(root) as unknown as {
      items: Array<{ workItemId: string; stage: string; reason: string }>;
      start: Array<{ workItemId: string; stage: string }>;
    };
    const stages = Object.fromEntries(result.items.map((item) => [item.workItemId, item.stage]));
    expect(stages).toEqual({ 'WI-0001': 'other', 'WI-0002': 'plan', 'WI-0003': 'other', 'WI-0004': 'blocked' });
    expect(result.items.find((item) => item.workItemId === 'WI-0001')?.reason).toContain('withdrawn');
    const started = result.start.map((entry) => entry.workItemId);
    expect(started).not.toContain('WI-0001');
    expect(started).toContain('WI-0002');
  });
});

// WI-0110: the sdlc-stability-improver cadence. FIX-CADENCE-REPOSITORY is a temporary repository with one
// planned, startable work item (WI-0020) and work items completed on master as each case needs. Its
// coverage record and claims are written only by the state script, into the fixture's own Git common
// directory, and its own sdlc-orchestrator/config.json keeps the state script from reading the live file.

interface StabilityStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly prompt: string;
}

const STABILITY_TIMEOUT = 60_000;
const COVERAGE = '.git/sdlc-orchestrator/stability-improver.json';

const cadenceFixture = repositoryTemplate(async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-stability-improver-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await pinRoundLimits(root);
  await write(root, `${ITEMS}/WI-0020/work-item.json`, workItem('WI-0020', 'planned', { dependsOn: [] }));
  await commitAll(root, 'WI-0020 planned');
  return root;
}, trackTemporaryDirectory);

/** Commit each id as a work item complete on master. */
async function complete(root: string, ...ids: readonly string[]): Promise<void> {
  for (const id of ids) await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'complete'));
  await commitAll(root, `${ids.join(', ')} complete`);
}

/** The start list of a classification with DEFAULT_CONFIG, the pinned round limits and `every`. */
async function cadenceStart(root: string, every: number): Promise<StabilityStart[]> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...structuredClone(DEFAULT_CONFIG), ...ROUND_LIMITS, stabilityImproverEvery: every };
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): { start: StabilityStart[] } };
  return classifyRepository(root, { config }).start;
}

function improverEntries(start: readonly StabilityStart[]): StabilityStart[] {
  return start.filter((entry) => entry.workItemId === 'stability-improver');
}

function completedLine(entry: StabilityStart | undefined): string | undefined {
  return entry?.prompt.split('\n').find((line) => line.startsWith('Completed since the last review: '));
}

async function coverageText(root: string): Promise<string> {
  return readFile(join(root, COVERAGE), 'utf8');
}

describe('sdlc-stability-improver cadence (WI-0110)', () => {
  // SDLC-TEST-CASE: WI-0110-10000000_TC-DUE-AT-THRESHOLD
  it('WI-0110-10000000_TC-DUE-AT-THRESHOLD starts the stability improver once 5 completed work items are not covered, and not at 4', async () => {
    const root = await cadenceFixture();
    expect((await state(root, ['stability-baseline'])).output, 'a record that covers nothing').toMatchObject({ created: true });
    await complete(root, 'WI-0001', 'WI-0002', 'WI-0003', 'WI-0004');
    expect(improverEntries(await cadenceStart(root, 5)), '4 uncovered').toEqual([]);

    await complete(root, 'WI-0005');
    const due = await cadenceStart(root, 5);
    const entries = improverEntries(due);
    expect(entries, '5 uncovered').toHaveLength(1);
    expect(entries[0]).toMatchObject({ stage: 'stability-improver', agent: 'sdlc-stability-improver' });
    const lines = entries[0].prompt.split('\n');
    expect(lines).toContain(`Repository: ${root}`);
    expect(lines).toContain('Primary branch: master');
    expect(lines).toContain('Stage: stability-improver');
    expect(lines, 'the five ids in identifier order').toContain('Completed since the last review: WI-0001, WI-0002, WI-0003, WI-0004, WI-0005');

    // The not-due comparison: the same repository with all five covered.
    expect((await state(root, ['stability-reviewed', '--covered', 'WI-0001,WI-0002,WI-0003,WI-0004,WI-0005'])).status).toBe(0);
    const notDue = await cadenceStart(root, 5);
    expect(improverEntries(notDue), 'all covered').toEqual([]);
    expect(notDue.map((entry) => entry.workItemId), 'the comparison is not of empty lists').toContain('WI-0020');
    expect(due.filter((entry) => entry.workItemId !== 'stability-improver'), 'other start entries unchanged').toEqual(notDue);
  }, STABILITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0110-10000000_TC-CONFIGURED-THRESHOLD
  it('WI-0110-10000000_TC-CONFIGURED-THRESHOLD follows stabilityImproverEvery, and rejects values that are not integers of at least 1', async () => {
    const root = await cadenceFixture();
    expect((await state(root, ['stability-baseline'])).status).toBe(0);
    await complete(root, 'WI-0001');
    expect(improverEntries(await cadenceStart(root, 2)), '1 uncovered').toEqual([]);
    await complete(root, 'WI-0002');
    expect(improverEntries(await cadenceStart(root, 2)), '2 uncovered').toHaveLength(1);

    const lib = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as { DEFAULT_CONFIG: Record<string, unknown>; validateConfig(config: unknown): string[] };
    expect(lib.DEFAULT_CONFIG.stabilityImproverEvery, 'default').toBe(5);
    expect(lib.validateConfig(lib.DEFAULT_CONFIG), 'default is valid').toEqual([]);
    expect(lib.validateConfig({ ...structuredClone(lib.DEFAULT_CONFIG), stabilityImproverEvery: 3 }), '3 is valid').toEqual([]);
    for (const value of [0, 1.5]) {
      expect(lib.validateConfig({ ...structuredClone(lib.DEFAULT_CONFIG), stabilityImproverEvery: value }), String(value))
        .toContain('stabilityImproverEvery must be an integer of at least 1');
    }
  }, STABILITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0110-10000000_TC-REVIEWED-AND-CLAIMED
  it('WI-0110-10000000_TC-REVIEWED-AND-CLAIMED resets the count after a recorded review, and holds the agent while it is claimed', async () => {
    const root = await cadenceFixture();
    expect((await state(root, ['stability-baseline'])).status).toBe(0);
    await complete(root, 'WI-0001', 'WI-0002');
    const claim = await state(root, ['claim', '--work-item', 'stability-improver', '--stage', 'stability-improver', '--agent', 'sdlc-stability-improver']);
    expect(claim.status, 'claim').toBe(0);
    expect(improverEntries(await cadenceStart(root, 2)), 'claimed').toEqual([]);
    expect((await state(root, ['release', '--work-item', 'stability-improver'])).status, 'release').toBe(0);
    expect(improverEntries(await cadenceStart(root, 2)), 'released').toHaveLength(1);

    expect((await state(root, ['stability-reviewed', '--covered', 'WI-0001,WI-0002'])).status, 'stability-reviewed').toBe(0);
    expect(improverEntries(await cadenceStart(root, 2)), 'reviewed').toEqual([]);
    await complete(root, 'WI-0003');
    expect(improverEntries(await cadenceStart(root, 2)), 'one new completion').toEqual([]);
    await complete(root, 'WI-0004');
    const entries = improverEntries(await cadenceStart(root, 2));
    expect(entries, 'two new completions').toHaveLength(1);
    expect(completedLine(entries[0]), 'only the two new work items').toBe('Completed since the last review: WI-0003, WI-0004');
  }, STABILITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0110-10000000_TC-BASELINE
  it('WI-0110-10000000_TC-BASELINE does not start the agent without a coverage record, and stability-baseline records one only once', async () => {
    const root = await cadenceFixture();
    await complete(root, 'WI-0001', 'WI-0002', 'WI-0003');
    expect(improverEntries(await cadenceStart(root, 2)), 'no record').toEqual([]);

    const first = await state(root, ['stability-baseline']);
    expect(first.status, 'first baseline').toBe(0);
    expect(first.output, 'first baseline').toMatchObject({ created: true });
    expect(JSON.parse(await coverageText(root)), 'the completed work items are covered').toMatchObject({ covered: ['WI-0001', 'WI-0002', 'WI-0003'] });
    expect(improverEntries(await cadenceStart(root, 2)), 'after the baseline').toEqual([]);

    await complete(root, 'WI-0004');
    const before = await coverageText(root);
    const second = await state(root, ['stability-baseline']);
    expect(second.status, 'second baseline').toBe(0);
    expect(second.output, 'second baseline').toMatchObject({ created: false });
    expect(await coverageText(root), 'record unchanged').toBe(before);
    const entries = improverEntries(await cadenceStart(root, 1));
    expect(entries, 'the new completion counts as uncovered').toHaveLength(1);
    expect(completedLine(entries[0])).toBe('Completed since the last review: WI-0004');
  }, STABILITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0110-10000000_TC-REVIEWED-REJECTS
  it('WI-0110-10000000_TC-REVIEWED-REJECTS rejects stability-reviewed without --covered or with a malformed entry, and changes nothing', async () => {
    const root = await cadenceFixture();
    await complete(root, 'WI-0001', 'WI-0002');
    expect((await state(root, ['stability-baseline'])).output, 'a coverage record exists').toMatchObject({ created: true });
    await complete(root, 'WI-0003');
    const before = await coverageText(root);
    expect(JSON.parse(before), 'record before').toMatchObject({ covered: ['WI-0001', 'WI-0002'] });

    expect((await state(root, ['stability-reviewed'])).status, 'without --covered').toBe(1);
    expect(await coverageText(root), 'unchanged after a missing --covered').toBe(before);
    expect((await state(root, ['stability-reviewed', '--covered', 'WI-0003,not-a-work-item'])).status, 'malformed entry').toBe(1);
    expect(await coverageText(root), 'unchanged after a malformed entry; WI-0003 is not added').toBe(before);
  }, STABILITY_TIMEOUT);

  // SDLC-TEST-CASE: WI-0110-10000000_TC-REVIEWED-NO-RECORD
  it('WI-0110-10000000_TC-REVIEWED-NO-RECORD refuses stability-reviewed in a repository without a coverage record and creates none', async () => {
    const root = await cadenceFixture();
    await complete(root, 'WI-0001');
    expect(existsSync(join(root, COVERAGE)), 'no record before').toBe(false);
    expect((await state(root, ['stability-reviewed', '--covered', 'WI-0001'])).status, 'without a record').toBe(1);
    expect(existsSync(join(root, COVERAGE)), 'no record created').toBe(false);
  }, STABILITY_TIMEOUT);
});

// WI-0173: an open blocking question of the human-questions inbox (.docs/human-questions-design.md, WI-0123) holds
// exactly the work items in its `blocks`. Entries are committed on the primary branch as
// .docs/human-questions/HQ-####.json, with every required field of the design's entry table.
describe('sdlc-claude-entry work items held by open blocking inbox questions (WI-0173)', () => {
  const WI0173_TIMEOUT = 60_000;
  const QUESTIONS = '.docs/human-questions';
  // FIX-INBOX-DISPATCH-REPO: A is the planned WI-0002 (`implement`), B the request-only WI-0001 (`plan`), and C a
  // planned WI-0011 (`implement`) that no question blocks, from which A's question comes.
  const A = 'WI-0002';
  const B = 'WI-0001';
  const C = 'WI-0011';
  const CAPS = { implementer: 10, planner: 10 };

  interface QuestionOrigin { readonly agent: string; readonly stage: string; readonly workItemId: string }

  type QuestionState = 'open' | 'answered' | 'resolved' | 'withdrawn';

  /**
   * One inbox entry as the design defines it: `open` unless a state is given (`true` is `answered`, WI-0173; WI-0252
   * adds `resolved` and `withdrawn`), blocking the work items in `blocks`, none when `blocks` is empty.
   */
  function question(id: string, blocks: readonly string[], origin: QuestionOrigin, given: boolean | QuestionState = false): Record<string, string> {
    const state: QuestionState = given === true ? 'answered' : given === false ? 'open' : given;
    const answered = state === 'answered' || state === 'resolved';
    const entry = {
      schema: 'https://schemas.handschuh.dev/sdlc/human-question/v1',
      questionId: id,
      state,
      title: `${origin.workItemId}: which way should the work go on?`,
      text: 'The work can go on in two ways; the evidence is in the branch.',
      options: [
        { id: 'A', label: 'Go on as recommended', action: { kind: 'continue' } },
        { id: 'B', label: 'Something else', action: { kind: 'user' } },
      ],
      allowOther: false,
      origin: { ...origin, round: null, priority: 'medium', askedAt: '2026-11-30T00:00:00Z' },
      blocks,
      answer: answered
        ? { optionId: 'A', text: 'Go on as recommended.', action: { kind: 'continue' }, by: 'user', via: 'cli', answeredAt: '2026-11-30T01:00:00Z' }
        : null,
      resolution: state === 'resolved' ? { by: 'sdlc-claude-entry', at: '2026-11-30T02:00:00Z', outcome: 'Went on as recommended.' } : null,
      withdrawal: state === 'withdrawn' ? { by: 'sdlc-claude-entry', at: '2026-11-30T02:00:00Z', reason: 'The question no longer applies.' } : null,
    };
    return { [`${QUESTIONS}/${id}.json`]: `${JSON.stringify(entry, null, 2)}\n` };
  }

  const FROM_C: QuestionOrigin = { agent: 'sdlc-implementer', stage: 'implement', workItemId: C };
  const FROM_B: QuestionOrigin = { agent: 'sdlc-planner', stage: 'plan', workItemId: B };

  async function inboxRepository(): Promise<string> {
    const root = await fixture();
    await commitOnPrimary(root, { [`${ITEMS}/${C}/work-item.json`]: workItem(C, 'planned', { dependsOn: [] }) }, `${C} planned`);
    return root;
  }

  type Dispatched = Awaited<ReturnType<typeof dispatchWithCaps>>;

  /** Each work item's stage and reason, as the classification lists them. */
  function classified(result: Dispatched): Record<string, { stage: string; reason?: string }> {
    return Object.fromEntries(result.items.map((entry) => [entry.workItemId, { stage: entry.stage, reason: (entry as { reason?: string }).reason }]));
  }

  function others(result: Dispatched, held: readonly string[]): { items: Record<string, unknown>; start: unknown[] } {
    return {
      items: Object.fromEntries(Object.entries(classified(result)).filter(([id]) => !held.includes(id))),
      start: result.start.filter((entry) => !held.includes(entry.workItemId)),
    };
  }

  function reasonOf(result: Dispatched, id: string): string | undefined {
    return classified(result)[id]?.reason;
  }

  // SDLC-TEST-CASE: WI-0173-10000000_TC-BLOCKING-HOLDS
  it('WI-0173-10000000_TC-BLOCKING-HOLDS holds exactly the work items open blocking questions block and keeps dispatching the others', async () => {
    const root = await inboxRepository();
    const before = await dispatchWithCaps(root, CAPS);
    expect(before.stageOf(A), 'A implements').toBe('implement');
    expect(before.stageOf(C), 'C implements').toBe('implement');
    expect(before.stageOf(B), 'B is planned').toBe('plan');
    for (const id of [A, B, C]) expect(before.startOf(id), `${id} starts without the inbox`).toBeDefined();

    await commitOnPrimary(root, { ...question('HQ-0001', [A], FROM_C), ...question('HQ-0002', [B], FROM_B) }, 'HQ-0001 and HQ-0002: question');
    const after = await dispatchWithCaps(root, CAPS);
    expect(after.stageOf(A), 'A is held').toBe('blocked');
    expect(after.stageOf(B), 'B is held').toBe('blocked');
    expect(reasonOf(after, A), 'A names its question').toContain('HQ-0001');
    expect(reasonOf(after, B), 'B names its question').toContain('HQ-0002');
    expect(after.startOf(A), 'A is not started').toBeUndefined();
    expect(after.startOf(B), 'B is not started').toBeUndefined();
    expect(others(after, [A, B]), 'every other work item, C included, is classified and started as before').toEqual(others(before, [A, B]));
    expect(after.startOf(C), 'C, where the question came from, still starts').toMatchObject({ workItemId: C, stage: 'implement' });
  }, WI0173_TIMEOUT);

  // SDLC-TEST-CASE: WI-0173-10000000_TC-NON-BLOCKING-RELEASES
  it('WI-0173-10000000_TC-NON-BLOCKING-RELEASES releases a work item when its open question becomes non-blocking', async () => {
    const root = await inboxRepository();
    const before = await dispatchWithCaps(root, CAPS);
    expect(before.startOf(A), 'A starts without the inbox').toBeDefined();

    await commitOnPrimary(root, question('HQ-0001', [A], FROM_C), 'HQ-0001: question');
    const held = await dispatchWithCaps(root, CAPS);
    expect(held.stageOf(A), 'A is held by the blocking question').toBe('blocked');
    expect(held.startOf(A), 'A is not started').toBeUndefined();

    await commitOnPrimary(root, question('HQ-0001', [], FROM_C), 'HQ-0001: no longer blocking');
    const entry = JSON.parse(await git(root, ['show', `master:${QUESTIONS}/HQ-0001.json`])) as { state: string; blocks: unknown[] };
    expect(entry, 'the question is still open and blocks nothing').toMatchObject({ state: 'open', blocks: [] });
    const released = await dispatchWithCaps(root, CAPS);
    expect(classified(released)[A], 'A has its stage and reason without the question').toEqual(classified(before)[A]);
    expect(released.stageOf(A)).toBe('implement');
    expect(released.startOf(A), 'A starts again').toEqual(before.startOf(A));
  }, WI0173_TIMEOUT);

  // SDLC-TEST-CASE: WI-0173-10000000_TC-ANSWERED-RELEASES
  it('WI-0173-10000000_TC-ANSWERED-RELEASES releases a work item when the blocking question that held it is answered', async () => {
    const root = await inboxRepository();
    const before = await dispatchWithCaps(root, CAPS);
    expect(before.startOf(A), 'A starts without the inbox').toBeDefined();

    await commitOnPrimary(root, { ...question('HQ-0001', [A], FROM_C), ...question('HQ-0002', [B], FROM_B) }, 'HQ-0001 and HQ-0002: question');
    const held = await dispatchWithCaps(root, CAPS);
    for (const id of [A, B]) {
      expect(held.stageOf(id), `${id} is held`).toBe('blocked');
      expect(held.startOf(id), `${id} is not started`).toBeUndefined();
    }

    await commitOnPrimary(root, question('HQ-0001', [A], FROM_C, true), 'HQ-0001: answer');
    const answered = await dispatchWithCaps(root, CAPS);
    expect(classified(answered)[A], 'A has its stage and reason without the question').toEqual(classified(before)[A]);
    expect(answered.stageOf(A)).toBe('implement');
    // WI-0311: the answered `continue` question reaches A's agent as the last line of its prompt.
    const beforeStart = before.startOf(A) as { readonly prompt: string };
    expect(answered.startOf(A), 'A starts again, its prompt ending with the Questions line').toEqual({ ...beforeStart, prompt: `${beforeStart.prompt}\nQuestions: HQ-0001` });
    expect(answered.stageOf(B), 'B is still held').toBe('blocked');
    expect(reasonOf(answered, B), 'B still names its question').toContain('HQ-0002');
    expect(answered.startOf(B), 'B is still not started').toBeUndefined();
  }, WI0173_TIMEOUT);

  // WI-0252: the question comes first in the order of rules, so it holds a work item that would otherwise be
  // `needs-user` or `in-progress`, and names itself in the reason of one that is already `blocked`.
  // FIX-INBOX-DISPATCH-REPOSITORIES: F is WI-0002, flagged for the user; N is WI-0011, `active` with no context branch
  // (`needs-user` without a flag); S is WI-0012, a startable planned item that no question names and from which the
  // questions come; P is WI-0013, `active` with a context branch that has no commits and a claim, so `in-progress`; D is
  // WI-0003, planned and blocked on WI-0002, which is not complete; O is WI-0008, the fixture's legacy status,
  // classified `other`.
  const F = 'WI-0002';
  const N = 'WI-0011';
  const S = 'WI-0012';
  const P = 'WI-0013';
  const D = 'WI-0003';
  const O = 'WI-0008';
  const FROM_S: QuestionOrigin = { agent: 'sdlc-implementer', stage: 'implement', workItemId: S };

  type ClassifiedItem = Dispatched['items'][number] & { readonly reason?: string; readonly claimedBy?: string; readonly dependsOn?: readonly string[] };

  /** The classification's item of `id`, whole. */
  function itemOf(result: Dispatched, id: string): ClassifiedItem | undefined {
    return result.items.find((entry) => entry.workItemId === id) as ClassifiedItem | undefined;
  }

  /** The reason the classification gives an item an open question of `origin` holds. */
  function waitingFor(id: string, origin: QuestionOrigin): string {
    return `waiting for the answer to ${id}: ${origin.workItemId}: which way should the work go on?`;
  }

  /** The fixture repository with N, S and P committed on the primary branch, and P's context branch created at its tip. */
  async function heldStagesRepository(): Promise<string> {
    const root = await fixture();
    await commitOnPrimary(root, {
      [`${ITEMS}/${N}/work-item.json`]: workItem(N, 'active'),
      [`${ITEMS}/${S}/work-item.json`]: workItem(S, 'planned', { dependsOn: [] }),
      [`${ITEMS}/${P}/work-item.json`]: workItem(P, 'active'),
    }, `${N} active without a branch, ${S} planned and ${P} active`);
    await git(root, ['branch', `${P}-branch`, 'master']);
    return root;
  }

  // SDLC-TEST-CASE: WI-0252-10000000_TC-NEEDS-USER-HELD
  it('WI-0252-10000000_TC-NEEDS-USER-HELD holds a flagged work item and an unflagged needs-user work item on an open blocking question, with only the question in their reasons', async () => {
    const root = await heldStagesRepository();
    expect((await state(root, ['flag', '--work-item', F, '--by', 'sdlc-reviewer', '--reason', 'question for the user'])).status, 'flag recorded').toBe(0);
    const before = await dispatchWithCaps(root, CAPS);
    for (const id of [F, N]) expect(before.stageOf(id), `${id} needs the user without the question`).toBe('needs-user');
    expect(reasonOf(before, F), 'F is flagged').toContain('question for the user');
    expect(reasonOf(before, N), 'N has no context branch').toContain('does not exist');
    expect(before.startOf(S), 'S starts without the question').toMatchObject({ workItemId: S, stage: 'implement' });

    await commitOnPrimary(root, question('HQ-0001', [F, N], FROM_S), 'HQ-0001: question');
    const after = await dispatchWithCaps(root, CAPS);
    for (const id of [F, N]) {
      expect(after.stageOf(id), `${id} is held`).toBe('blocked');
      expect(reasonOf(after, id), `${id} names only the question`).toBe(waitingFor('HQ-0001', FROM_S));
      expect(after.startOf(id), `${id} is not started`).toBeUndefined();
    }
    expect(itemOf(after, S), 'S is classified as before').toEqual(itemOf(before, S));
    expect(after.startOf(S), 'S starts as before').toEqual(before.startOf(S));
    expect(others(after, [F, N]), 'every other work item is classified and started as before').toEqual(others(before, [F, N]));
  }, WI0173_TIMEOUT);

  // SDLC-TEST-CASE: WI-0252-10000000_TC-CLAIMED-AND-BLOCKED-HELD
  it('WI-0252-10000000_TC-CLAIMED-AND-BLOCKED-HELD holds a claimed in-progress work item on an open blocking question without touching its claim, and adds the question to the reason of a blocked one', async () => {
    const root = await heldStagesRepository();
    await claimAs(root, [P]);
    const claim = await readFile(claimFile(root, P), 'utf8');
    const before = await dispatchWithCaps(root, CAPS);
    expect(before.stageOf(P), 'P is in progress without the question').toBe('in-progress');
    expect(before.stageOf(D), 'D is blocked on its dependency').toBe('blocked');
    expect(itemOf(before, P)?.claimedBy, 'P is claimed').toBe('sdlc-implementer');
    expect(itemOf(before, D)?.dependsOn, 'D waits on WI-0002').toEqual(['WI-0002']);

    await commitOnPrimary(root, question('HQ-0001', [P, D], FROM_S), 'HQ-0001: question');
    const after = await dispatchWithCaps(root, CAPS);
    expect(after.stageOf(P), 'P is held').toBe('blocked');
    expect(reasonOf(after, P), 'P names only the question').toBe(waitingFor('HQ-0001', FROM_S));
    expect(itemOf(after, P)?.claimedBy, 'P keeps its claimant').toBe(itemOf(before, P)?.claimedBy);
    expect(await readFile(claimFile(root, P), 'utf8'), 'the claim record is unchanged').toBe(claim);
    expect(after.stageOf(D), 'D stays blocked').toBe('blocked');
    expect(itemOf(after, D)?.dependsOn, 'D keeps its dependsOn').toEqual(itemOf(before, D)?.dependsOn);
    expect(reasonOf(after, D), 'D names its dependency, then the question').toBe(`${reasonOf(before, D)}; ${waitingFor('HQ-0001', FROM_S)}`);
    for (const id of [P, D]) expect(after.startOf(id), `${id} is not started`).toBeUndefined();
    expect(others(after, [P, D]), 'every other work item is classified and started as before').toEqual(others(before, [P, D]));
  }, WI0173_TIMEOUT);

  // SDLC-TEST-CASE: WI-0252-10000000_TC-OTHER-QUESTIONS-HOLD-NOTHING
  it('WI-0252-10000000_TC-OTHER-QUESTIONS-HOLD-NOTHING lets answered, resolved, withdrawn and non-blocking questions hold no needs-user, in-progress or blocked work item, and never holds an other work item', async () => {
    const heldStages = [N, P, D];
    const snapshot = (result: Dispatched, ids: readonly string[]) => ({
      items: ids.map((id) => itemOf(result, id)),
      start: ids.map((id) => result.startOf(id)),
    });

    const first = await heldStagesRepository();
    await claimAs(first, [P]);
    const unasked = await dispatchWithCaps(first, CAPS);
    expect(heldStages.map((id) => unasked.stageOf(id)), 'needs-user, in-progress and blocked without the inbox').toEqual(['needs-user', 'in-progress', 'blocked']);
    expect(unasked.stageOf(O), 'O is other').toBe('other');
    await commitOnPrimary(first, {
      ...question('HQ-0001', heldStages, FROM_S, 'answered'),
      ...question('HQ-0002', heldStages, FROM_S, 'resolved'),
      ...question('HQ-0003', heldStages, FROM_S, 'withdrawn'),
      ...question('HQ-0004', [], { agent: 'sdlc-implementer', stage: 'implement', workItemId: N }),
    }, 'HQ-0001 to HQ-0004: answered, resolved, withdrawn and non-blocking questions');
    const asked = await dispatchWithCaps(first, CAPS);
    expect(snapshot(asked, [...heldStages, O]), 'the four work items and their start entries are as before').toEqual(snapshot(unasked, [...heldStages, O]));
    // WI-0311: S, where the answered `continue` question HQ-0001 came from, starts with the Questions line at the end of its prompt.
    const withQuestionsLine = (entries: unknown[]): unknown[] => entries.map((entry) => (
      (entry as { workItemId: string }).workItemId === S ? { ...(entry as { prompt: string }), prompt: `${(entry as { prompt: string }).prompt}\nQuestions: HQ-0001` } : entry));
    const unaskedAll = others(unasked, []);
    expect(others(asked, []), 'every work item is classified and started as before, S with the Questions line').toEqual({ items: unaskedAll.items, start: withQuestionsLine(unaskedAll.start) });

    const second = await heldStagesRepository();
    await claimAs(second, [P]);
    const quiet = await dispatchWithCaps(second, CAPS);
    expect(quiet.stageOf(O), 'O is other').toBe('other');
    await commitOnPrimary(second, question('HQ-0001', [O], FROM_S), 'HQ-0001: question that names the other work item');
    const named = await dispatchWithCaps(second, CAPS);
    expect(itemOf(named, O), 'O keeps stage other and its reason').toEqual(itemOf(quiet, O));
    expect(named.stageOf(O)).toBe('other');
    expect(snapshot(named, heldStages), 'work items the question does not name are as before').toEqual(snapshot(quiet, heldStages));
    expect(others(named, []), 'every work item is classified and started as before').toEqual(others(quiet, []));
  }, WI0173_TIMEOUT);
});

interface HeldEntry {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason?: string;
  readonly agent?: string;
  readonly prompt?: string;
}

const HELD_TIMEOUT = 60_000;
const HELD_CAPS = { planner: 9, implementer: 9, reviewer: 9, integrator: 9 } as const;

/** Classify FIX-DISPATCH-REPOSITORY with `caps` and look items and start entries up by id. */
async function heldClassification(root: string, caps: Record<string, number> = HELD_CAPS): Promise<{
  item(id: string): HeldEntry | undefined; startOf(id: string): HeldEntry | undefined; started(agent: string): Array<[string, string]>; stages: Record<string, string>;
}> {
  const result = await dispatchWithCaps(root, caps);
  const items = result.items as ReadonlyArray<HeldEntry>;
  const start = result.start as ReadonlyArray<HeldEntry>;
  return {
    item: (id) => items.find((entry) => entry.workItemId === id),
    startOf: (id) => start.find((entry) => entry.workItemId === id),
    started: result.started,
    stages: Object.fromEntries(items.map((entry) => [entry.workItemId, entry.stage])),
  };
}

/** Every file of the fixture's work-item state directory with its bytes; {} when the directory does not exist. */
async function itemStateFiles(root: string): Promise<Record<string, string>> {
  const directory = join(root, '.git', 'sdlc-orchestrator', 'items');
  if (!existsSync(directory)) return {};
  const names = (await readdir(directory)).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(join(directory, name), 'utf8')] as [string, string])));
}

async function statusItems(root: string): Promise<Record<string, Record<string, unknown>>> {
  const status = await state(root, ['status']);
  expect(status.status).toBe(0);
  return status.output.items as Record<string, Record<string, unknown>>;
}

describe('sdlc-claude-entry work items held for manual handling (WI-0178)', () => {
  // SDLC-TEST-CASE: WI-0178-10000000_TC-HOLD-RECORDED
  it('WI-0178-10000000_TC-HOLD-RECORDED records a hold with its reason in the work item\'s orchestrator state', async () => {
    const root = await fixture();
    const held = await state(root, ['hold', '--work-item', 'WI-0002', '--reason', 'handled by hand']);
    expect(held.status).toBe(0);
    const items = await statusItems(root);
    expect(items['WI-0002']?.hold).toMatchObject({ reason: 'handled by hand' });
    for (const [id, item] of Object.entries(items)) {
      if (id !== 'WI-0002') expect(item.hold, `${id} has no hold`).toBeUndefined();
    }
  }, HELD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0178-10000000_TC-HOLD-REFUSED
  it('WI-0178-10000000_TC-HOLD-REFUSED refuses a hold without a work item or with a malformed identifier, and writes no state', async () => {
    const root = await fixture();
    expect((await state(root, ['flag', '--work-item', 'WI-0005', '--by', 'sdlc-reviewer', '--reason', 'existing state'])).status).toBe(0);
    const itemsBefore = await statusItems(root);
    const filesBefore = await itemStateFiles(root);
    for (const [label, args] of [['without --work-item', ['hold', '--reason', 'r']], ['a malformed --work-item', ['hold', '--work-item', 'wi-2', '--reason', 'r']]] as Array<[string, string[]]>) {
      const refused = await stateResult(root, args);
      expect(refused.status, label).toBe(1);
      expect(refused.stderr.trim(), `${label}: an error on stderr`).not.toBe('');
      expect(await statusItems(root), `${label}: status unchanged`).toEqual(itemsBefore);
      expect(await itemStateFiles(root), `${label}: state files unchanged`).toEqual(filesBefore);
    }
    expect((await state(root, ['hold', '--work-item', 'WI-0002'])).status, 'a well-formed hold is accepted').toBe(0);
  }, HELD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0178-10000000_TC-HELD-REQUEST
  it('WI-0178-10000000_TC-HELD-REQUEST starts no planner for a held request-only work item and reports it as held', async () => {
    const root = await fixture();
    const before = await heldClassification(root);
    expect(before.item('WI-0001')?.stage).toBe('plan');
    expect(before.startOf('WI-0001')).toBeDefined();

    expect((await state(root, ['hold', '--work-item', 'WI-0001'])).status).toBe(0);
    const after = await heldClassification(root);
    expect(after.item('WI-0001')?.stage).toBe('blocked');
    expect(after.item('WI-0001')?.reason).toMatch(/^held for manual handling/u);
    expect(after.startOf('WI-0001')).toBeUndefined();
    const { 'WI-0001': _held, ...others } = after.stages;
    const { 'WI-0001': _before, ...othersBefore } = before.stages;
    expect(others, 'every other work item keeps its stage').toEqual(othersBefore);
  }, HELD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0178-10000000_TC-HELD-BRANCH-STAGES
  it('WI-0178-10000000_TC-HELD-BRANCH-STAGES starts no agent for held work items that would be implement, review, rework or integrate, and names each recorded reason', async () => {
    const root = await fixture();
    const stages = { 'WI-0002': 'implement', 'WI-0005': 'review', 'WI-0006': 'rework', 'WI-0007': 'integrate' } as const;
    const before = await heldClassification(root);
    for (const [id, stage] of Object.entries(stages)) {
      expect(before.item(id)?.stage, id).toBe(stage);
      expect(before.startOf(id), `${id} starts before the hold`).toBeDefined();
    }

    for (const id of Object.keys(stages)) expect((await state(root, ['hold', '--work-item', id, '--reason', `taken over ${id}`])).status, id).toBe(0);
    const after = await heldClassification(root);
    for (const id of Object.keys(stages)) {
      expect(after.item(id)?.stage, id).toBe('blocked');
      expect(after.item(id)?.reason, id).toMatch(/^held for manual handling/u);
      expect(after.item(id)?.reason, id).toContain(`taken over ${id}`);
      expect(after.startOf(id), `${id} does not start`).toBeUndefined();
    }
    expect(after.item('WI-0001')?.stage).toBe(before.item('WI-0001')?.stage);
    expect(after.startOf('WI-0001')).toEqual(before.startOf('WI-0001'));
    expect(after.item('WI-0003')?.stage).toBe('blocked');
    expect(after.item('WI-0003')?.reason).toBe(before.item('WI-0003')?.reason);
  }, HELD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0178-10000000_TC-HELD-FREES-SLOT
  it('WI-0178-10000000_TC-HELD-FREES-SLOT gives the agent slot of a held work item to the next candidate of that role', async () => {
    const root = await fixture();
    // As in WI-0073-10000000_TC-DISPATCH-PRIORITY-BEFORE-STAGE: WI-0003 no longer waits on WI-0002, so WI-0002 unblocks
    // nothing and the stage order puts WI-0006's rework ahead of WI-0002's implement.
    await commitOnPrimary(root, { [`${ITEMS}/WI-0003/work-item.json`]: workItem('WI-0003', 'planned', { dependsOn: [] }) }, 'WI-0003 without dependencies');
    const before = await heldClassification(root, { implementer: 1 });
    expect(before.started('sdlc-implementer')).toEqual([['WI-0006', 'rework']]);

    expect((await state(root, ['hold', '--work-item', 'WI-0006'])).status).toBe(0);
    const after = await heldClassification(root, { implementer: 1 });
    expect(after.started('sdlc-implementer')).toEqual([['WI-0002', 'implement']]);
  }, HELD_TIMEOUT);

  // SDLC-TEST-CASE: WI-0178-10000000_TC-HOLD-CLEARED
  it('WI-0178-10000000_TC-HOLD-CLEARED dispatches a work item as before once its hold is cleared', async () => {
    const root = await fixture();
    const before = await heldClassification(root);
    for (const id of ['WI-0001', 'WI-0002']) expect((await state(root, ['hold', '--work-item', id, '--reason', 'manual'])).status, id).toBe(0);
    const held = await heldClassification(root);
    for (const id of ['WI-0001', 'WI-0002']) expect(held.item(id)?.stage, `${id} held`).toBe('blocked');

    for (const id of ['WI-0001', 'WI-0002']) expect((await state(root, ['clear', '--work-item', id, '--key', 'hold'])).status, id).toBe(0);
    const items = await statusItems(root);
    for (const id of ['WI-0001', 'WI-0002']) expect(items[id]?.hold, `${id} has no hold`).toBeUndefined();
    const after = await heldClassification(root);
    for (const id of ['WI-0001', 'WI-0002']) {
      expect({ stage: after.item(id)?.stage, reason: after.item(id)?.reason }, id).toEqual({ stage: before.item(id)?.stage, reason: before.item(id)?.reason });
      const entry = (classified: Awaited<ReturnType<typeof heldClassification>>) => {
        const start = classified.startOf(id);
        return start && { stage: start.stage, agent: start.agent, prompt: start.prompt };
      };
      expect(entry(before), `${id} starts before the hold`).toBeDefined();
      expect(entry(after), id).toEqual(entry(before));
    }
  }, HELD_TIMEOUT);
});

// WI-0262: one integrator per merge target. The start list starts at most one integrator for each merge-target
// branch, the integrator lock is one lock per merge target, and the cap is `caps.integratorPerTarget`.

const WI0262_TIMEOUT = 180_000;

interface TargetReport {
  readonly items: readonly RankedEntry[];
  readonly start: ReadonlyArray<RankedEntry & { readonly prompt: string }>;
  readonly counts: Record<string, unknown>;
  readonly caps: Record<string, number>;
  readonly locks: { readonly integrator: Record<string, Record<string, unknown>> };
  readonly attention: ReadonlyArray<Record<string, unknown>>;
}

/** FIX-TWO-TARGET-REPOSITORIES: the integrator queue repository, with a `main` branch beside `master`. */
const twoTargetRepository = repositoryTemplate(async () => {
  const root = await queueRepository();
  await git(root, ['branch', 'main']);
  return root;
}, trackTemporaryDirectory);

/** A repository whose only branch is `main`. */
async function mainOnlyRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-main-only-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=main']);
  await write(root, 'README.md', '# main only\n');
  await commitAll(root, 'fixture');
  return root;
}

/** A work item in stage `integrate`, like addIntegration, whose merge target is `target`. */
async function addTargetIntegration(root: string, id: string, hours: number, priority: string, target: string): Promise<void> {
  const context = { mergeTarget: { branch: target }, branch: { name: `${id}-branch`, created: false } };
  await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'active', { priority, context }));
  await commitAll(root, `${id} started`);
  await git(root, ['switch', '--quiet', '-c', `${id}-branch`]);
  await write(root, `${ITEMS}/${id}/work-item.json`, workItem(id, 'complete', { priority, context }));
  await commitAt(root, `${id} complete`, hours);
  await git(root, ['switch', '--quiet', 'master']);
}

async function classifyTargets(root: string): Promise<TargetReport> {
  return await rank(root) as unknown as TargetReport;
}

function integratorStarts(result: TargetReport): Array<[string, string]> {
  return result.start.filter((entry) => entry.agent === 'sdlc-integrator').map((entry) => [entry.workItemId, entry.stage]);
}

function promptOf(result: TargetReport, id: string): string {
  return result.start.find((entry) => entry.workItemId === id)?.prompt ?? '';
}

function staleLocks(result: TargetReport): Array<Record<string, unknown>> {
  return result.attention.filter((entry) => entry.kind === 'stale-lock');
}

function sortedPairs(pairs: ReadonlyArray<readonly [string, string]>): Array<readonly [string, string]> {
  return [...pairs].sort((left, right) => (left.join() < right.join() ? -1 : 1));
}

function lockArgs(target: string | undefined, owner: string, id = 'WI-0007'): string[] {
  return ['lock', '--name', 'integrator', ...(target === undefined ? [] : ['--target', target]), '--owner', owner, '--work-item', id];
}

describe('one integrator per merge target (WI-0262)', () => {
  // SDLC-TEST-CASE: WI-0262-10000000_TC-START-PER-TARGET
  it('WI-0262-10000000_TC-START-PER-TARGET starts one integrator per merge target, the first of each target in the existing order, and an integrator claim holds only its own target', async () => {
    const root = await twoTargetRepository();
    await addTargetIntegration(root, 'WI-0001', 1, 'urgent', 'master');
    await addTargetIntegration(root, 'WI-0002', 2, 'high', 'master');
    await addTargetIntegration(root, 'WI-0003', 3, 'low', 'main');
    // A planning merge whose work item is claimed, and a work item without a record, for the claims below.
    await addPlanning(root, 'WI-0004', 4);

    const free = await classifyTargets(root);
    expect(integratorStarts(free), 'one integrator for each merge target').toEqual([['WI-0001', 'integrate'], ['WI-0003', 'integrate']]);
    expect(promptOf(free, 'WI-0001'), 'the master integration names its merge target').toContain('\nPrimary branch: master\n');
    expect(promptOf(free, 'WI-0003'), 'the main integration names its merge target').toContain('\nPrimary branch: main\n');
    expect(free.caps.integratorPerTarget, 'the classification reports the cap').toBe(1);

    const withClaim = async (id: string, stage: string): Promise<Array<[string, string]>> => {
      await claimAs(root, [id], stage, 'sdlc-integrator');
      const result = await classifyTargets(root);
      expect((await state(root, ['release', '--work-item', id])).status, `release ${id}`).toBe(0);
      return integratorStarts(result);
    };
    expect(await withClaim('WI-0001', 'integrate'), 'a claim of a master integration holds master only').toEqual([['WI-0003', 'integrate']]);
    expect(await withClaim('WI-0003', 'integrate'), 'a claim of a main integration holds main only').toEqual([['WI-0001', 'integrate']]);
    expect(await withClaim('WI-0004', 'plan-integrate'), 'a planning merge claim counts for the primary branch').toEqual([['WI-0003', 'integrate']]);
    expect(await withClaim('WI-0999', 'integrate'), 'a claim without a record counts for the primary branch').toEqual([['WI-0003', 'integrate']]);
  }, WI0262_TIMEOUT);

  // SDLC-TEST-CASE: WI-0262-10000000_TC-PLAN-INTEGRATE-PER-TARGET
  it('WI-0262-10000000_TC-PLAN-INTEGRATE-PER-TARGET lets an integration of another merge target start beside a planning merge, and holds the planning merge behind an integration of the primary branch', async () => {
    const root = await twoTargetRepository();
    await addPlanning(root, 'WI-0001', 1);
    await addTargetIntegration(root, 'WI-0002', 2, 'medium', 'main');
    const beside = await classifyTargets(root);
    expect(sortedPairs(integratorStarts(beside)), 'the planning merge starts beside the main integration').toEqual([['WI-0001', 'plan-integrate'], ['WI-0002', 'integrate']]);

    await addTargetIntegration(root, 'WI-0003', 3, 'medium', 'master');
    const behind = await classifyTargets(root);
    expect(sortedPairs(integratorStarts(behind)), 'the planning merge waits behind the master integration').toEqual([['WI-0002', 'integrate'], ['WI-0003', 'integrate']]);
    expect(behind.start.find((entry) => entry.workItemId === 'WI-0001'), 'no start entry for the planning merge').toBeUndefined();
    expect(behind.items.find((entry) => entry.workItemId === 'WI-0001')?.stage, 'it stays a candidate').toBe('plan-integrate');
    expect(behind.counts['plan-integrate'], 'and is counted').toBe(1);
  }, WI0262_TIMEOUT);

  // SDLC-TEST-CASE: WI-0262-10000000_TC-STATE-LOCK-PER-TARGET
  it('WI-0262-10000000_TC-STATE-LOCK-PER-TARGET holds one integrator lock per merge target, refuses a second lock of one target, releases one target only, and reports the locks by target', async () => {
    const root = await twoTargetRepository();
    const locksOf = async (): Promise<Record<string, unknown>> => (await state(root, ['status'])).output.locks as Record<string, unknown>;
    const empty = await locksOf();
    expect(empty.integrator, 'no lock held').toEqual({});
    expect(empty['main-checkout'], 'main-checkout entry unchanged').toBeNull();
    expect(empty, 'steward entry unchanged').toHaveProperty('steward');

    const master = await state(root, lockArgs('master', 'owner-master', 'WI-0001'));
    const main = await state(root, lockArgs('main', 'owner-main', 'WI-0002'));
    expect([master.status, main.status], 'both targets lock').toEqual([0, 0]);
    const again = await state(root, lockArgs('master', 'someone-else', 'WI-0003'));
    expect(again.status, 'a second lock of one target is refused').toBe(2);
    expect(again.output.acquired).toBe(false);
    expect(again.output.owner, 'with the holder\'s record').toEqual(master.output.owner);

    const held = await locksOf();
    expect(held.integrator, 'both records reported by target, the holder unchanged').toEqual({ main: main.output.owner, master: master.output.owner });
    expect(held['main-checkout']).toBeNull();

    expect((await state(root, ['unlock', '--name', 'integrator', '--target', 'master', '--owner', 'owner-master', '--work-item', 'WI-0001'])).output.released).toBe(true);
    expect((await locksOf()).integrator, 'only main is left').toEqual({ main: main.output.owner });
    expect((await state(root, ['unlock', '--name', 'integrator', '--target', 'main', '--owner', 'owner-main', '--work-item', 'WI-0002'])).output.released).toBe(true);
    expect((await locksOf()).integrator, 'none is left').toEqual({});
  }, WI0262_TIMEOUT);

  // SDLC-TEST-CASE: WI-0262-10000000_TC-STATE-LOCK-DEFAULT-PRIMARY
  it('WI-0262-10000000_TC-STATE-LOCK-DEFAULT-PRIMARY takes and releases the primary branch\'s lock, the sdlc-integrator.lock directory, without --target', async () => {
    const both = await twoTargetRepository();
    const lockDirectory = join(both, '.git', 'sdlc-integrator.lock');
    expect((await state(both, lockArgs(undefined, 'sdlc-integrator'))).status, 'lock without a target').toBe(0);
    expect(existsSync(lockDirectory), 'the lock of today is the primary branch\'s').toBe(true);
    expect((await state(both, lockArgs('master', 'other'))).status, 'master is the primary branch').toBe(2);
    expect((await state(both, lockArgs('main', 'other'))).status, 'main is another target').toBe(0);
    const held = ((await state(both, ['status'])).output.locks as { integrator: Record<string, unknown> }).integrator;
    expect(Object.keys(held).sort(), 'both are reported by branch').toEqual(['main', 'master']);
    expect((await state(both, ['unlock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0007'])).output.released, 'unlock without a target').toBe(true);
    expect(existsSync(lockDirectory), 'the primary branch\'s lock is gone').toBe(false);
    expect(Object.keys(((await state(both, ['status'])).output.locks as { integrator: Record<string, unknown> }).integrator), 'main stays held').toEqual(['main']);

    const only = await mainOnlyRepository();
    expect((await state(only, lockArgs(undefined, 'sdlc-integrator'))).status, 'lock without a target, main only').toBe(0);
    expect(existsSync(join(only, '.git', 'sdlc-integrator.lock')), 'main is the primary branch without master').toBe(true);
    expect((await state(only, lockArgs('main', 'other'))).status, 'main is held').toBe(2);
  }, WI0262_TIMEOUT);

  // SDLC-TEST-CASE: WI-0262-10000000_TC-DISPATCH-TARGET-LOCKS
  it('WI-0262-10000000_TC-DISPATCH-TARGET-LOCKS keeps the integrator candidates of a target whose lock is held from starting, planning merges included, and no others', async () => {
    const root = await twoTargetRepository();
    await addPlanning(root, 'WI-0001', 1);
    await addTargetIntegration(root, 'WI-0002', 2, 'medium', 'main');

    const main = await state(root, lockArgs('main', 'sdlc-integrator', 'WI-0002'));
    expect(main.status).toBe(0);
    const mainHeld = await classifyTargets(root);
    expect(integratorStarts(mainHeld), 'the planning merge starts, the main integration waits').toEqual([['WI-0001', 'plan-integrate']]);
    expect(mainHeld.locks.integrator, 'reported as status reports it').toEqual({ main: main.output.owner });
    expect(mainHeld.locks.integrator, 'only main').not.toHaveProperty('master');

    expect((await state(root, ['unlock', '--name', 'integrator', '--target', 'main', '--owner', 'sdlc-integrator', '--work-item', 'WI-0002'])).status).toBe(0);
    const master = await state(root, lockArgs('master', 'sdlc-integrator', 'WI-0003'));
    expect(master.status).toBe(0);
    const masterHeld = await classifyTargets(root);
    expect(integratorStarts(masterHeld), 'the main integration starts, the planning merge waits').toEqual([['WI-0002', 'integrate']]);
    expect(masterHeld.start.find((entry) => entry.workItemId === 'WI-0001'), 'no start entry for the planning merge').toBeUndefined();
    expect(masterHeld.locks.integrator, 'only master').toEqual({ master: master.output.owner });
  }, WI0262_TIMEOUT);

  // SDLC-TEST-CASE: WI-0262-10000000_TC-STALE-TARGET-LOCK
  it('WI-0262-10000000_TC-STALE-TARGET-LOCK reports a held integrator lock stale by its target when no integrator of that target runs, and not while one does', async () => {
    const running = await twoTargetRepository();
    await addTargetIntegration(running, 'WI-0001', 1, 'medium', 'master');
    await recordEntrySession(running, process.pid);
    expect((await state(running, lockArgs('master', 'sdlc-integrator', 'WI-0001'))).status).toBe(0);
    expect((await state(running, lockArgs('main', 'sdlc-integrator', 'WI-0002'))).status).toBe(0);
    await claimAs(running, ['WI-0001'], 'integrate', 'sdlc-integrator');

    const first = await classifyTargets(running);
    expect(staleLocks(first), 'only the lock of main, which no integrator runs for').toMatchObject([{ lock: 'integrator', target: 'main', stage: 'needs-user' }]);
    expect(staleLocks(first).map((entry) => entry.target), 'master is not reported').not.toContain('master');

    // The work item merged: it is complete on the primary branch and no longer among the items, its claim stays.
    await commitOnPrimary(running, { [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'complete') }, 'WI-0001 complete');
    const second = await classifyTargets(running);
    expect(second.items.find((entry) => entry.workItemId === 'WI-0001'), 'the merged work item is not among the items').toBeUndefined();
    expect(staleLocks(second), 'the claim still counts for master').toMatchObject([{ lock: 'integrator', target: 'main', stage: 'needs-user' }]);
    expect(staleLocks(second)).toHaveLength(1);

    // A lock taken under an entry session that ended is stale although an integrator of its target runs.
    const ended = await twoTargetRepository();
    await addTargetIntegration(ended, 'WI-0003', 1, 'medium', 'main');
    await underEndedSession(ended, [lockArgs('main', 'sdlc-integrator', 'WI-0003')]);
    await claimAs(ended, ['WI-0003'], 'integrate', 'sdlc-integrator');
    const third = await classifyTargets(ended);
    expect(staleLocks(third), 'the session that took the lock is gone').toMatchObject([{ lock: 'integrator', target: 'main', stage: 'needs-user' }]);
    expect(staleLocks(third)).toHaveLength(1);
  }, WI0262_TIMEOUT);

  // SDLC-TEST-CASE: WI-0262-10000000_TC-CONFIG-PER-TARGET
  it('WI-0262-10000000_TC-CONFIG-PER-TARGET makes the integrator cap caps.integratorPerTarget, fixed at 1, in the defaults and the sdlc file, and rejects caps.integrator', async () => {
    interface ConfigLib {
      readonly DEFAULT_CONFIG: { readonly caps: Record<string, number> } & Record<string, unknown>;
      validateConfig(config: unknown): string[];
    }
    const lib = await import(join(scripts, 'sdlc-orchestrator-lib.mjs')) as ConfigLib;
    expect(lib.DEFAULT_CONFIG.caps.integratorPerTarget, 'the default cap').toBe(1);
    expect(lib.DEFAULT_CONFIG.caps, 'no integrator key').not.toHaveProperty('integrator');
    // The shipped defaults file is the one source of the defaults since WI-0283.
    const file = JSON.parse(await readFile(join(scripts, '..', '..', 'config', 'defaults.json'), 'utf8')) as { caps: Record<string, number> };
    expect(file.caps.integratorPerTarget, 'the defaults file\'s cap').toBe(1);
    expect(file.caps, 'no integrator key in the defaults file').not.toHaveProperty('integrator');

    const withCaps = (caps: Record<string, number>) => ({ ...structuredClone(lib.DEFAULT_CONFIG), caps });
    const base = lib.DEFAULT_CONFIG.caps;
    expect(lib.validateConfig(lib.DEFAULT_CONFIG), 'the defaults are valid').toEqual([]);
    for (const value of [2, 0]) {
      expect(lib.validateConfig(withCaps({ ...base, integratorPerTarget: value })).some((problem) => problem.includes('caps.integratorPerTarget')), `integratorPerTarget ${value} is rejected`).toBe(true);
    }
    expect(lib.validateConfig(withCaps({ ...base, integrator: 1 })).some((problem) => problem.includes('"caps.integrator"')), 'caps.integrator is rejected').toBe(true);

    expect((await classifyTargets(await queueRepository())).caps.integratorPerTarget, 'the classification reports the cap').toBe(1);
  }, WI0262_TIMEOUT);
});

const WI0127_TIMEOUT = 60_000;

/** The events appended to a temporary repository's own orchestrator event log, oldest first. */
async function wi0127Events(root: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(root, '.git', 'sdlc-orchestrator', 'events.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The last event of the temporary repository's event log. */
async function wi0127LastEvent(root: string): Promise<Record<string, unknown> | undefined> {
  return (await wi0127Events(root)).at(-1);
}

/** The owner record of a lock in the temporary repository, or null when the lock is free. */
async function wi0127LockRecord(root: string, name: 'integrator' | 'main-checkout'): Promise<Record<string, unknown> | null> {
  const lock = join(root, '.git', `sdlc-${name}.lock`);
  if (!existsSync(lock)) return null;
  return JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')) as Record<string, unknown>;
}

const MAIN_CHECKOUT_LOCK = ['lock', '--name', 'main-checkout', '--owner', 'sdlc-implementer'] as const;

describe('WI-0127 unlock releases a lock only for its holder', () => {
  // SDLC-TEST-CASE: WI-0127-10000000_TC-HOLDER-RELEASE
  it('WI-0127-10000000_TC-HOLDER-RELEASE releases a lock for its holder and records the caller in the unlock event', async () => {
    const root = await fixture();
    expect((await state(root, [...MAIN_CHECKOUT_LOCK, '--work-item', 'WI-0001'])).status, 'main-checkout taken').toBe(0);
    const held = await wi0127LockRecord(root, 'main-checkout');
    expect(held).toMatchObject({ owner: 'sdlc-implementer', workItemId: 'WI-0001' });

    const anonymous = await state(root, ['unlock', '--name', 'main-checkout']);
    expect(anonymous.status, 'unlock without --owner').toBe(1);
    expect(await wi0127LockRecord(root, 'main-checkout'), 'lock and owner record unchanged').toEqual(held);

    const release = await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-implementer', '--work-item', 'WI-0001']);
    expect(release).toEqual({ status: 0, output: { released: true } });
    expect(await wi0127LockRecord(root, 'main-checkout'), 'main-checkout free').toBeNull();
    const releaseEvent = await wi0127LastEvent(root);
    expect(releaseEvent).toMatchObject({ type: 'unlock', lock: 'main-checkout', owner: 'sdlc-implementer', workItemId: 'WI-0001', released: true });

    expect((await state(root, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator'])).status, 'integrator taken').toBe(0);
    const integrator = await state(root, ['unlock', '--name', 'integrator', '--owner', 'sdlc-integrator']);
    expect(integrator).toEqual({ status: 0, output: { released: true } });
    expect(await wi0127LockRecord(root, 'integrator'), 'integrator free').toBeNull();
    const integratorEvent = await wi0127LastEvent(root);
    expect(integratorEvent).toMatchObject({ type: 'unlock', lock: 'integrator', owner: 'sdlc-integrator', released: true });
    expect(integratorEvent, 'no work item named').not.toHaveProperty('workItemId');
  }, WI0127_TIMEOUT);

  // SDLC-TEST-CASE: WI-0127-10000000_TC-REFUSED-OTHER-OWNER
  it('WI-0127-10000000_TC-REFUSED-OTHER-OWNER refuses to release a lock held by another owner, names the holder, and writes an unlock-refused event', async () => {
    const root = await fixture();
    expect((await state(root, [...MAIN_CHECKOUT_LOCK, '--work-item', 'WI-0001'])).status, 'main-checkout taken').toBe(0);
    const held = await wi0127LockRecord(root, 'main-checkout');

    const refused = await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-integrator', '--work-item', 'WI-0001']);
    expect(refused.status, 'refusal status').toBe(2);
    expect(refused.output.released).toBe(false);
    expect(refused.output.heldBy).toMatchObject({ owner: 'sdlc-implementer', workItemId: 'WI-0001' });
    expect(await wi0127LockRecord(root, 'main-checkout'), 'lock and owner record unchanged').toEqual(held);
    expect(await wi0127LastEvent(root)).toMatchObject({
      type: 'unlock-refused', lock: 'main-checkout', owner: 'sdlc-integrator', workItemId: 'WI-0001',
      heldBy: { owner: 'sdlc-implementer', workItemId: 'WI-0001' },
    });
  }, WI0127_TIMEOUT);

  // SDLC-TEST-CASE: WI-0127-10000000_TC-REFUSED-OTHER-WORK-ITEM
  it('WI-0127-10000000_TC-REFUSED-OTHER-WORK-ITEM refuses to release a lock held by the same agent type for a different work item', async () => {
    const root = await fixture();
    expect((await state(root, [...MAIN_CHECKOUT_LOCK, '--work-item', 'WI-0084'])).status, 'main-checkout taken for WI-0084').toBe(0);
    const held = await wi0127LockRecord(root, 'main-checkout');
    const holder = { owner: 'sdlc-implementer', workItemId: 'WI-0084' };

    const otherItem = await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-implementer', '--work-item', 'WI-0086']);
    expect(otherItem.status, 'another work item').toBe(2);
    expect(otherItem.output.released).toBe(false);
    expect(otherItem.output.heldBy).toMatchObject(holder);
    expect(await wi0127LastEvent(root)).toMatchObject({ type: 'unlock-refused', lock: 'main-checkout', owner: 'sdlc-implementer', workItemId: 'WI-0086', heldBy: holder });

    const noItem = await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-implementer']);
    expect(noItem.status, 'no work item').toBe(2);
    expect(noItem.output.released).toBe(false);
    expect(noItem.output.heldBy).toMatchObject(holder);
    const noItemEvent = await wi0127LastEvent(root);
    expect(noItemEvent).toMatchObject({ type: 'unlock-refused', lock: 'main-checkout', owner: 'sdlc-implementer', heldBy: holder });
    expect(noItemEvent, 'no work item named').not.toHaveProperty('workItemId');

    expect(await wi0127LockRecord(root, 'main-checkout'), 'lock and owner record unchanged').toEqual(held);
  }, WI0127_TIMEOUT);

  // SDLC-TEST-CASE: WI-0127-10000000_TC-FREE-LOCK
  it('WI-0127-10000000_TC-FREE-LOCK reports that nothing was released when the lock is free, without an error', async () => {
    const root = await fixture();
    const free = await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-implementer', '--work-item', 'WI-0001']);
    expect(free).toEqual({ status: 0, output: { released: false } });
    expect(await wi0127LockRecord(root, 'main-checkout'), 'still free').toBeNull();
    expect(await wi0127LastEvent(root)).toMatchObject({ type: 'unlock', lock: 'main-checkout', owner: 'sdlc-implementer', workItemId: 'WI-0001', released: false });
  }, WI0127_TIMEOUT);

  // SDLC-TEST-CASE: WI-0127-10000000_TC-STALE-OVERRIDE
  it('WI-0127-10000000_TC-STALE-OVERRIDE releases a stale lock on the user\'s answer through the recorded override', async () => {
    const root = await fixture();
    expect((await state(root, [...MAIN_CHECKOUT_LOCK, '--work-item', 'WI-0001'])).status, 'main-checkout taken').toBe(0);
    // An owner record far in the past without a live entry session: stale by the age rule, not by a pid.
    const ownerFile = join(root, '.git', 'sdlc-main-checkout.lock', 'owner.json');
    const record = { ...(await wi0127LockRecord(root, 'main-checkout')), entryPid: null, at: '2000-01-01T00:00:00.000Z' };
    await writeFile(ownerFile, `${JSON.stringify(record, null, 2)}\n`);
    const staleMainCheckout = (report: Report) => report.attention.filter((entry) => entry.kind === 'stale-lock' && entry.lock === 'main-checkout');

    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): Report };
    expect(staleMainCheckout(classifyRepository(root)), 'reported as a stale lock').toHaveLength(1);

    const reason = 'the user released the stale main-checkout lock';
    const override = await state(root, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-claude-entry', '--override', reason]);
    expect(override.status, 'override').toBe(0);
    expect(override.output.released).toBe(true);
    expect(override.output.heldBy).toMatchObject({ owner: 'sdlc-implementer', workItemId: 'WI-0001' });

    const after = classifyRepository(root);
    expect(after.locks.mainCheckout, 'main-checkout free').toBeNull();
    expect(staleMainCheckout(after), 'no stale main-checkout entry').toEqual([]);
    expect(await wi0127LastEvent(root)).toMatchObject({
      type: 'unlock', lock: 'main-checkout', owner: 'sdlc-claude-entry', released: true,
      heldBy: { owner: 'sdlc-implementer', workItemId: 'WI-0001', at: '2000-01-01T00:00:00.000Z' }, reason,
    });
  }, WI0127_TIMEOUT);
});

// WI-0119: the interim script is an adapter. `classifyRepository` returns the report of `sdlc work-item dispatch
// agents` for the repository, in process and synchronously, so the watcher, the status script and the state script
// keep their import; the tests above prove the rules through it.

import { vi } from 'vitest';
import { main } from '../src/cli/main.js';

const WI0119_TIMEOUT = 120_000;

/**
 * Runs `operation` with HOME an empty temporary directory and SDLC_CONFIG unset, so neither the command nor the adapter
 * reads the user's ~/.sdlc/config.json or ~/.sdlc/steward/state.json, and restores both afterwards.
 */
async function withIsolatedHome<T>(operation: () => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-agents-home-'));
  temporaryDirectories.push(home);
  const saved = { HOME: process.env.HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  try {
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The `--json` report of `sdlc work-item dispatch agents`, run in process through `main` from `root`. */
async function wi0119Command(root: string): Promise<Report> {
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const original = process.cwd();
  try {
    process.chdir(root);
    expect(await main(['work-item', 'dispatch', 'agents', '--json'])).toBe(0);
  } finally {
    process.chdir(original);
    log.mockRestore();
    error.mockRestore();
  }
  return JSON.parse(output.join('\n')) as Report;
}

describe('the dispatch preview script as an adapter over work-item dispatch agents (WI-0119)', () => {
  // SDLC-TEST-CASE: WI-0119-10000000_TC-ADAPTER-EQUALS-COMMAND
  it('WI-0119-10000000_TC-ADAPTER-EQUALS-COMMAND returns the report of the dispatch agents command, also for a given configuration', () => withIsolatedHome(async () => {
    const root = await fixture();
    // Orchestrator state: a planning branch, a needs-user flag, a claim, and the claim of an ended entry session.
    await commitOn(root, 'WI-0001-planning', { [`${ITEMS}/WI-0001/work-item.json`]: workItem('WI-0001', 'planned', { note: 'planned' }) }, 'WI-0001 planning', 'master');
    await write(root, '.git/sdlc-orchestrator/items/WI-0008.json', `${JSON.stringify({ needsUser: { by: 'sdlc-implementer', reason: 'question' } })}\n`);
    const ended = Number((await execFileAsync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })).stdout);
    await write(root, '.git/sdlc-orchestrator/claims/WI-0002.json', `${JSON.stringify({ workItemId: 'WI-0002', stage: 'implement', agent: 'sdlc-implementer', at: '2026-01-01T00:00:00.000Z', entryPid: null })}\n`);
    await write(root, '.git/sdlc-orchestrator/claims/WI-0004.json', `${JSON.stringify({ workItemId: 'WI-0004', stage: 'plan', agent: 'sdlc-planner', at: '2026-01-01T00:00:00.000Z', entryPid: ended })}\n`);
    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options?: { config?: unknown }): Report };

    const fromCommand = withoutSteward(await wi0119Command(root));
    const first = classifyRepository(root);
    expect(first, 'synchronous').not.toBeInstanceOf(Promise);
    expect(first.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch-agents/v1');
    expect(withoutSteward(first)).toEqual(fromCommand);
    expect(first.items.map((entry) => entry.stage)).toEqual(expect.arrayContaining(['strategy-review', 'needs-user', 'rework']));
    expect(first.start.length).toBeGreaterThan(0);

    // The repository's effective configuration: the stored one over the defaults.
    const library = await import(pathToFileURL(join(scripts, 'sdlc-orchestrator-lib.mjs')).href) as { loadConfig(root: string): Record<string, unknown> };
    const config = library.loadConfig(root);
    expect(config.reviewRounds).toBe(3);
    expect(withoutSteward(classifyRepository(root, { config }))).toEqual(fromCommand);
  }), WI0119_TIMEOUT);
});

// WI-0145: sdlc-status and the dispatch watcher present the `primary-gates-failed` attention entry, which has
// a branch and a commit but no work item and no lock.

const WI0145_TIMEOUT = DISPATCH_INTEGRATION_TEST_TIME_LIMIT_MS;

/** A needs-user report whose only attention entry is a failing primary tip, in the shape WI-0097 produces. */
function wi0145Report(entry: Partial<GatesAttention> = {}): { start: unknown[]; items: unknown[]; attention: GatesAttention[] } {
  return {
    start: [],
    items: [{ workItemId: 'WI-0001', stage: 'in-progress' }],
    attention: [{
      kind: 'primary-gates-failed', stage: 'needs-user', branch: 'master', commit: 'a'.repeat(40), gates: ['node gates/fail.mjs'],
      reason: 'the gates fail on the tip of the primary branch master', ...entry,
    }],
  };
}

async function wi0145Signature(report: unknown): Promise<string> {
  const { actionableSignature } = await import(join(scripts, 'sdlc-dispatch-watch.mjs')) as { actionableSignature(report: unknown): string };
  return actionableSignature(report);
}

describe('sdlc-status and the dispatch watcher present the primary-gates-failed entry (WI-0145)', () => {
  // SDLC-TEST-CASE: WI-0145-10000000_TC-STATUS-ENTRY
  it('WI-0145-10000000_TC-STATUS-ENTRY sdlc-status lists a failing primary tip by branch and commit with its reason, and other needs-user entries as before', async () => {
    const { root } = await gatesFixture();
    const config = await setGates(root, [OK_GATE, FAIL_GATE]);
    expect((await primaryGates(root)).status, 'a failing result is recorded for the primary tip').toBe(3);
    // A work item the user is asked about, and an integrator lock that no integrator of this session holds.
    expect((await state(root, ['flag', '--work-item', 'WI-0005', '--by', 'sdlc-reviewer', '--reason', 'question for the user'])).status, 'flag recorded').toBe(0);
    await recordEntrySession(root, process.pid);
    expect((await state(root, lockArgs(undefined, 'sdlc-integrator', 'WI-0005'))).status, 'lock taken').toBe(0);

    const report = await classifyWith(root, config);
    expect(report.failures, 'one failing primary entry').toHaveLength(1);
    const entry = report.failures[0];
    expect(entry.branch).toBe('master');
    const tip = await git(root, ['rev-parse', 'master']);
    expect(entry.commit).toBe(tip);
    const lock = report.attention.find((attention) => attention.kind === 'stale-lock') as unknown as { lock: string; reason: string };
    expect(lock, 'the stale lock is reported').toMatchObject({ lock: 'integrator', stage: 'needs-user' });
    expect(report.item('WI-0005'), 'the flagged work item needs the user').toMatchObject({ stage: 'needs-user' });

    const { stdout } = await execFileAsync('node', [join(scripts, 'sdlc-status.mjs'), '--repository', root], { encoding: 'utf8', env: gitEnvironment });
    const lines = stdout.split('\n');
    const heading = lines.indexOf('Waiting for you:');
    expect(heading, 'the waiting list is printed').toBeGreaterThanOrEqual(0);
    const waiting = lines.slice(heading + 1).filter((line) => line.startsWith('  '));
    expect(waiting, 'one line for each of the three entries').toHaveLength(3);
    for (const line of waiting) expect(line, 'no undefined label').not.toContain('undefined');
    const gateLines = waiting.filter((line) => line.endsWith(`: ${entry.reason}`));
    expect(gateLines, 'exactly one line carries the entry\'s reason').toHaveLength(1);
    const label = gateLines[0].slice(2, gateLines[0].length - `: ${entry.reason}`.length);
    expect(label, 'the branch').toContain('master');
    expect(label, 'the commit, at least its first 7 characters').toContain(tip.slice(0, 7));
    expect(waiting.filter((line) => line.startsWith('  WI-0005: ')), 'the work item keeps its id label').toHaveLength(1);
    expect(waiting.filter((line) => line.startsWith('  integrator lock: ')), 'the stale lock keeps its `<lock> lock` label').toHaveLength(1);
  }, WI0145_TIMEOUT);

  // SDLC-TEST-CASE: WI-0145-10000000_TC-WATCH-NEW-TIP
  it('WI-0145-10000000_TC-WATCH-NEW-TIP the watcher signature changes when the failing primary commit or branch changes', async () => {
    const signature = await wi0145Signature(wi0145Report());
    expect(await wi0145Signature(wi0145Report({ commit: 'b'.repeat(40) })), 'a failure on another commit').not.toBe(signature);
    expect(await wi0145Signature(wi0145Report({ branch: 'main' })), 'a failure on another branch').not.toBe(signature);
  });

  // SDLC-TEST-CASE: WI-0145-10000000_TC-WATCH-SAME-TIP
  it('WI-0145-10000000_TC-WATCH-SAME-TIP the watcher signature stays the same for the same failing primary tip', async () => {
    expect(await wi0145Signature(wi0145Report()), 'two separately built reports with the same entry').toBe(await wi0145Signature(wi0145Report()));
  });
});

// WI-0231: `pause` and `resume` of the state script keep the user's pauses of dispatching in the repository's
// orchestrator state, and the classification leaves a paused stage out of `start`, before the caps apply.

const WI0231_TIMEOUT = 120_000;
// Caps no fixture reaches, so that every candidate of a stage that is not paused starts.
const WI0231_CAPS = { planner: 20, strategyReviewer: 20, implementer: 20, reviewer: 20, scopeRequestReviewer: 20 };

interface PauseEntry {
  readonly stage: string;
  readonly reason: string | null;
  readonly at: string;
}

type Paused = RankedReport & {
  readonly pauses: readonly PauseEntry[];
  readonly claims: readonly unknown[];
  readonly locks: Record<string, unknown>;
  item(id: string): RankedEntry | undefined;
  started(agent: string): Array<[string, string]>;
  stages(): string[];
};

function paused(report: RankedReport): Paused {
  const complete = report as RankedReport & { pauses: PauseEntry[]; claims: unknown[]; locks: Record<string, unknown> };
  return { ...complete, ...ranked(report), stages: () => report.start.map((entry) => entry.stage) };
}

/** Classifies `root` with the configuration of `rank`, caps high enough that every candidate starts. */
async function pausedRank(root: string, caps: Record<string, number> = WI0231_CAPS, change: Record<string, unknown> = {}, module?: unknown): Promise<Paused> {
  return paused(await rank(root, caps, change, module));
}

/** The report without what a pause changes: its `start` list and its `pauses`. */
function withoutPauseKeys(report: RankedReport): Record<string, unknown> {
  const { start: _start, ...rest } = report;
  const { pauses: _pauses, ...others } = rest as Record<string, unknown>;
  return Object.fromEntries(Object.entries(others).filter(([, value]) => typeof value !== 'function'));
}

/** The report of the dispatch preview run as its own process, as the dispatcher runs it. */
async function classifyInProcess(repository: string, directory = scripts): Promise<Paused> {
  const { stdout } = await execFileAsync('node', [join(directory, 'sdlc-dispatch-preview.mjs'), '--repository', repository], { encoding: 'utf8', env: gitEnvironment, maxBuffer: 64 * 1024 * 1024 });
  return paused(JSON.parse(stdout) as RankedReport);
}

/** Every file under the repository's orchestrator state directory, with its bytes, by path relative to it. */
async function stateFiles(root: string): Promise<Record<string, string>> {
  const base = join(await realpath(root), '.git', 'sdlc-orchestrator');
  const files: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[relative(base, path)] = await readFile(path, 'utf8');
    }
  };
  if (await exists(base)) await walk(base);
  return files;
}

/** The events of the repository's event log of the given types, without their times. */
async function pauseEvents(root: string): Promise<Array<Record<string, unknown>>> {
  const text = (await stateFiles(root))['events.jsonl'] ?? '';
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.type === 'pause' || event.type === 'resume').map(({ at: _at, ...event }) => event);
}

async function workingTreeAndIndex(root: string): Promise<{ readonly status: string; readonly index: string }> {
  return { status: await git(root, ['status', '--porcelain', '--untracked-files=all']), index: await git(root, ['ls-files', '--stage']) };
}

async function pauseCommand(root: string, stage: string, reason?: string): Promise<StateResult> {
  return stateResult(root, ['pause', '--stage', stage, ...(reason === undefined ? [] : ['--reason', reason])]);
}

async function resumeCommand(root: string, stage: string): Promise<StateResult> {
  return stateResult(root, ['resume', '--stage', stage]);
}

/** A repository with a work item in each of `plan`, `strategy-review`, `plan-revise` and `plan-integrate`. */
async function planningStages(): Promise<string> {
  const root = await queueRepository();
  await commitOnPrimary(root, { ...requested('WI-0901', 'medium'), ...requested('WI-0902', 'medium'), ...requested('WI-0903', 'medium') }, 'three requests');
  await addPlanning(root, 'WI-0904', 1);
  await commitOn(root, 'WI-0902-planning', { [`${ITEMS}/WI-0902/work-item.json`]: workItem('WI-0902', 'planned') }, 'WI-0902: docs(planning): plan', 'master');
  await git(root, ['switch', '--quiet', '-c', 'WI-0903-planning', 'master']);
  await write(root, `${ITEMS}/WI-0903/work-item.json`, workItem('WI-0903', 'planned'));
  await commitAll(root, 'WI-0903: docs(planning): plan');
  const commit = await git(root, ['rev-parse', 'HEAD']);
  const findings = { workItemId: 'WI-0903', round: 1, commit, verdict: 'revise', findings: [{ id: 'SR-1', severity: 'required' }] };
  await write(root, `${ITEMS}/WI-0903/strategy-review/round-1.json`, `${JSON.stringify(findings)}\n`);
  await commitAll(root, 'WI-0903: docs(planning): strategy review round 1 (revise)');
  await git(root, ['switch', '--quiet', 'master']);
  return root;
}

describe('sdlc-claude-entry pause and resume of a stage (WI-0231)', () => {
  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSE-RECORDED
  it('WI-0231-10000000_TC-PAUSE-RECORDED records pauses with and without a reason, reports them from a later process with the recorded time, and logs one event each', async () => {
    const root = await fixture();
    const before = await classifyInProcess(root);
    expect(before.pauses, 'no pause before').toEqual([]);
    expect(before.stages(), 'the plan and implement entries start').toEqual(expect.arrayContaining(['plan', 'implement']));
    const filesBefore = await stateFiles(root);
    const treeBefore = await workingTreeAndIndex(root);

    const first = await pauseCommand(root, 'plan', 'no new plans while the backlog is reviewed');
    const second = await pauseCommand(root, 'implement');
    expect([first.status, second.status], `${first.stderr}${second.stderr}`).toEqual([0, 0]);
    const recorded = [JSON.parse(first.stdout) as PauseEntry, JSON.parse(second.stdout) as PauseEntry];
    expect(recorded.map(({ stage, reason }) => ({ stage, reason }))).toEqual([{ stage: 'plan', reason: 'no new plans while the backlog is reviewed' }, { stage: 'implement', reason: null }]);

    const filesAfter = await stateFiles(root);
    expect(Object.keys(filesAfter).filter((name) => !(name in filesBefore)).sort(), 'only the pause file and the event log are new').toEqual(['events.jsonl', 'pauses.json']);
    for (const name of Object.keys(filesBefore)) expect(filesAfter[name], `${name} is unchanged`).toBe(filesBefore[name]);
    expect(await workingTreeAndIndex(root), 'the working tree and the index are untouched').toEqual(treeBefore);
    expect(await pauseEvents(root), 'one pause event each, naming the stage and the reason').toEqual([
      { type: 'pause', stage: 'plan', reason: 'no new plans while the backlog is reviewed' },
      { type: 'pause', stage: 'implement', reason: null },
    ]);

    for (const run of [await classifyInProcess(root), await classifyInProcess(root)]) {
      expect(run.pauses, 'each later process reports both pauses with the recorded time').toEqual(recorded);
      expect(run.stages().filter((stage) => stage === 'plan' || stage === 'implement'), 'and starts neither stage').toEqual([]);
      expect(run.start.length, 'the other stages still start').toBe(before.start.length - before.stages().filter((stage) => stage === 'plan' || stage === 'implement').length);
    }
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSE-REFUSED
  it('WI-0231-10000000_TC-PAUSE-REFUSED refuses pause and resume without a stage or with a name that is no stage, recording, removing and logging nothing', async () => {
    const root = await fixture();
    expect((await pauseCommand(root, 'plan', 'held')).status, 'one pause is recorded').toBe(0);
    const before = await stateFiles(root);
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['pauses.json', 'events.jsonl']));

    const refusals: Array<[readonly string[], string]> = [
      [['pause'], 'missing --stage'],
      [['resume'], 'missing --stage'],
      [['pause', '--stage', 'Plan'], 'is not a stage a start entry can have'],
      [['pause', '--stage', 'WI-0001'], 'is not a stage a start entry can have'],
      [['pause', '--stage', 'needs-user'], 'is not a stage a start entry can have'],
      [['resume', '--stage', 'blocked'], 'is not a stage a start entry can have'],
      [['resume', '--stage', 'nothing', '--reason', 'x'], 'is not a stage a start entry can have'],
    ];
    for (const [args, message] of refusals) {
      const result = await stateResult(root, args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr, args.join(' ')).toContain(message);
      expect(result.stderr, `${args.join(' ')} is refused as a stage problem, not as an unknown command`).not.toContain('unknown command');
      expect(result.stdout, args.join(' ')).toBe('');
      expect(await stateFiles(root), `${args.join(' ')} changes no file of the state directory, the event log included`).toEqual(before);
    }

    const accepted = await pauseCommand(root, 'implement');
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(readPausedStages(await stateFiles(root)), 'a valid stage is recorded next to the first pause').toEqual(['plan', 'implement']);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSED-STAGE-NOT-STARTED
  it('WI-0231-10000000_TC-PAUSED-STAGE-NOT-STARTED lists no start entry for a paused stage and leaves every item, count and other report key as without the pause', async () => {
    const root = await fixture();
    const before = await pausedRank(root);
    expect(before.item('WI-0001')?.stage).toBe('plan');
    expect(before.stages(), 'the plan entry starts without the pause').toContain('plan');
    expect(before.pauses).toEqual([]);

    const recorded = await pauseCommand(root, 'plan', 'planning is on hold');
    expect(recorded.status, recorded.stderr).toBe(0);
    const after = await pausedRank(root);
    expect(after.stages(), 'no entry has the paused stage').not.toContain('plan');
    expect(after.start, 'every other entry is as before').toEqual(before.start.filter((entry) => entry.stage !== 'plan'));
    expect(after.start.length, 'and there are some').toBeGreaterThan(0);
    expect(after.items, 'every item keeps its stage and reason').toEqual(before.items);
    expect(after.item('WI-0001')?.stage, 'the paused work item stays in `plan`').toBe('plan');
    expect(after.counts, 'counts keep every value').toEqual(before.counts);
    expect(withoutPauseKeys(after), 'the report equals the one without the pause except for start and pauses').toEqual(withoutPauseKeys(before));
    expect(after.pauses).toEqual([{ stage: 'plan', reason: 'planning is on hold', at: (JSON.parse(recorded.stdout) as PauseEntry).at }]);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PLANNING-STAGES-NOT-HELD
  it('WI-0231-10000000_TC-PLANNING-STAGES-NOT-HELD keeps dispatching plan-revise, strategy-review and plan-integrate while plan is paused', async () => {
    const root = await planningStages();
    const before = await pausedRank(root);
    expect(['WI-0901', 'WI-0902', 'WI-0903', 'WI-0904'].map((id) => before.item(id)?.stage)).toEqual(['plan', 'strategy-review', 'plan-revise', 'plan-integrate']);
    expect(before.start.map((entry) => entry.stage).sort(), 'every planning stage starts without the pause').toEqual(['plan', 'plan-integrate', 'plan-revise', 'strategy-review']);

    expect((await pauseCommand(root, 'plan')).status).toBe(0);
    const after = await pausedRank(root);
    expect(after.start.map((entry) => entry.stage).sort(), 'only the plan entry is left out').toEqual(['plan-integrate', 'plan-revise', 'strategy-review']);
    expect(after.start, 'the other three entries are those of the classification without the pause').toEqual(before.start.filter((entry) => entry.stage !== 'plan'));
    expect(after.items, 'every item keeps its stage').toEqual(before.items);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSED-FREES-SLOT
  it('WI-0231-10000000_TC-PAUSED-FREES-SLOT gives the planner slot a paused plan candidate would have taken to a plan-revise candidate', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...requested('WI-0911', 'high'), ...requested('WI-0912', 'medium') }, 'two requests');
    await git(root, ['switch', '--quiet', '-c', 'WI-0912-planning', 'master']);
    await write(root, `${ITEMS}/WI-0912/work-item.json`, workItem('WI-0912', 'planned', { priority: 'medium' }));
    await commitAll(root, 'WI-0912: docs(planning): plan');
    const commit = await git(root, ['rev-parse', 'HEAD']);
    await write(root, `${ITEMS}/WI-0912/strategy-review/round-1.json`, `${JSON.stringify({ workItemId: 'WI-0912', round: 1, commit, verdict: 'revise', findings: [{ id: 'SR-1', severity: 'required' }] })}\n`);
    await commitAll(root, 'WI-0912: docs(planning): strategy review round 1 (revise)');
    await git(root, ['switch', '--quiet', 'master']);

    const caps = { ...WI0231_CAPS, planner: 1 };
    const before = await pausedRank(root, caps);
    expect([before.item('WI-0911')?.stage, before.item('WI-0912')?.stage]).toEqual(['plan', 'plan-revise']);
    expect(before.started('sdlc-planner'), 'the high plan candidate takes the only planner slot').toEqual([['WI-0911', 'plan']]);

    expect((await pauseCommand(root, 'plan')).status).toBe(0);
    const after = await pausedRank(root, caps);
    expect(after.started('sdlc-planner'), 'the paused candidate takes no slot: the plan-revise candidate starts').toEqual([['WI-0912', 'plan-revise']]);
    expect([after.item('WI-0911')?.stage, after.item('WI-0912')?.stage], 'both keep their stages').toEqual(['plan', 'plan-revise']);
    expect(after.counts, 'the paused candidate is still counted as startable').toEqual(before.counts);
  }, WI0231_TIMEOUT);
});

function readPausedStages(files: Record<string, string>): string[] {
  return (JSON.parse(files['pauses.json'] ?? '{"pauses":[]}') as { pauses: PauseEntry[] }).pauses.map((entry) => entry.stage);
}

interface StatusRun {
  readonly claims: unknown;
  readonly locks: unknown;
  readonly items: unknown;
}

async function statusOf(sdlc: string, root: string): Promise<StatusRun> {
  const result = await sdlcState(sdlc, root, ['status']);
  expect(result.status, result.stderr).toBe(0);
  const { claims, locks, items } = JSON.parse(result.stdout) as StatusRun;
  return { claims, locks, items };
}

describe('sdlc-claude-entry pause and resume of every stage and of one (WI-0231)', () => {
  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSE-ALL
  it('WI-0231-10000000_TC-PAUSE-ALL drops only the steward\'s entry while steward is paused, empties the start list while all stages are paused, changing no claim, lock, item state, stage or count, and restores it on resume', async () => {
    const sdlc = await disposableSdlc();
    const root = await queueRepository();
    await commitOnPrimary(root, {
      ...planned('WI-0621', 'high'), ...planned('WI-0622', 'medium'), ...planned('WI-0623', 'low'), ...requested('WI-0624', 'medium'),
      [`${ITEMS}/WI-0630/work-item.json`]: workItem('WI-0630', 'complete'),
    }, 'three implement candidates, a request and a completed work item');
    expect((await sdlcState(sdlc, root, ['claim', '--work-item', 'WI-0621', '--stage', 'implement', '--agent', 'sdlc-implementer'])).status).toBe(0);
    expect((await sdlcState(sdlc, root, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator', '--work-item', 'WI-0622'])).status).toBe(0);
    await write(root, '.git/sdlc-orchestrator/steward.json', `${JSON.stringify({ covered: [] }, null, 2)}\n`);
    const module = await sdlcPreview(sdlc);
    const classify = async (): Promise<Paused> => pausedRank(root, WI0231_CAPS, { stewardEvery: 1 }, module);

    const first = await classify();
    const status = await statusOf(sdlc, root);
    expect(first.stages(), 'work-item entries and the steward start').toEqual(expect.arrayContaining(['implement', 'plan', 'steward']));
    expect(first.pauses).toEqual([]);

    expect((await sdlcState(sdlc, root, ['pause', '--stage', 'steward'])).status).toBe(0);
    const withoutSteward = await classify();
    expect(withoutSteward.stages(), 'no steward entry').not.toContain('steward');
    expect(withoutSteward.start, 'the work-item entries are those of the first classification').toEqual(first.start.filter((entry) => entry.stage !== 'steward'));
    expect(withoutSteward.pauses.map((entry) => entry.stage)).toEqual(['steward']);
    expect((await sdlcState(sdlc, root, ['resume', '--stage', 'steward'])).status).toBe(0);
    expect((await classify()).start, 'the steward starts again').toEqual(first.start);

    const all = await sdlcState(sdlc, root, ['pause', '--stage', 'all', '--reason', 'the backlog is under review']);
    expect(all.status, all.stderr).toBe(0);
    const held = await classify();
    expect(held.start, 'nothing starts, the steward included').toEqual([]);
    expect(held.pauses).toEqual([{ stage: 'all', reason: 'the backlog is under review', at: (JSON.parse(all.stdout) as PauseEntry).at }]);
    expect(withoutPauseKeys(held), 'items, counts and every other key are as before').toEqual(withoutPauseKeys(first));
    expect(held.items.map((entry) => [entry.workItemId, entry.stage, entry.reason])).toEqual(first.items.map((entry) => [entry.workItemId, entry.stage, entry.reason]));
    expect(await statusOf(sdlc, root), 'claims, locks and item states are unchanged').toEqual(status);

    expect((await sdlcState(sdlc, root, ['resume', '--stage', 'all'])).status).toBe(0);
    const resumed = await classify();
    expect(resumed.start, 'the start list is restored').toEqual(first.start);
    expect(resumed.pauses).toEqual([]);
    expect(await statusOf(sdlc, root), 'claims, locks and item states are unchanged').toEqual(status);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSE-INTEGRATE-ORDER
  it('WI-0231-10000000_TC-PAUSE-INTEGRATE-ORDER lets a planning merge start while integrate is paused, and an integration while plan-integrate is paused', async () => {
    const root = await queueRepository();
    await addIntegration(root, 'WI-0951', 1);
    await addPlanning(root, 'WI-0952', 2);
    const entries = (report: Paused): Array<[string, string]> => report.start.map((entry) => [entry.workItemId, entry.stage]);
    const before = await pausedRank(root);
    expect([before.item('WI-0951')?.stage, before.item('WI-0952')?.stage]).toEqual(['integrate', 'plan-integrate']);
    expect(entries(before), 'the integration takes the integrator slot and holds the planning merge').toEqual([['WI-0951', 'integrate']]);

    expect((await pauseCommand(root, 'integrate')).status).toBe(0);
    const integrationPaused = await pausedRank(root);
    expect(entries(integrationPaused), 'a paused integration does not hold the planning merge').toEqual([['WI-0952', 'plan-integrate']]);
    expect(integrationPaused.items, 'both keep their stages').toEqual(before.items);
    expect(integrationPaused.counts, 'and the counts').toEqual(before.counts);

    expect((await resumeCommand(root, 'integrate')).status).toBe(0);
    expect((await pauseCommand(root, 'plan-integrate')).status).toBe(0);
    const planningPaused = await pausedRank(root);
    expect(entries(planningPaused), 'a paused planning merge leaves the integration as it was').toEqual([['WI-0951', 'integrate']]);
    expect(planningPaused.start, 'with the same entry').toEqual(before.start);
    expect(planningPaused.items).toEqual(before.items);
    expect(planningPaused.counts).toEqual(before.counts);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSE-STABILITY
  it('WI-0231-10000000_TC-PAUSE-STABILITY accepts stability-improver as a stage and drops the stability improver\'s start entry while it, or all stages, are paused', async () => {
    const root = await queueRepository();
    await commitOnPrimary(root, { ...planned('WI-0641', 'medium'), [`${ITEMS}/WI-0650/work-item.json`]: workItem('WI-0650', 'complete') }, 'an implement candidate and a completed work item');
    await write(root, '.git/sdlc-orchestrator/stability-improver.json', `${JSON.stringify({ reviewedAt: null, covered: [] }, null, 2)}\n`);
    const classify = async (): Promise<Paused> => pausedRank(root, WI0231_CAPS, { stabilityImproverEvery: 1 });
    const first = await classify();
    expect(first.stages(), 'the stability improver is due and starts, with the implement entry').toEqual(expect.arrayContaining(['implement', 'stability-improver']));

    expect((await pauseCommand(root, 'stability-improver')).status).toBe(0);
    const held = await classify();
    expect(held.stages(), 'no stability-improver entry').not.toContain('stability-improver');
    expect(held.start, 'every other entry is as before').toEqual(first.start.filter((entry) => entry.stage !== 'stability-improver'));
    expect((await resumeCommand(root, 'stability-improver')).status).toBe(0);

    expect((await pauseCommand(root, 'all')).status).toBe(0);
    expect((await classify()).start, 'nothing starts while all stages are paused').toEqual([]);
    expect((await resumeCommand(root, 'all')).status).toBe(0);
    expect((await classify()).start, 'the start list is restored').toEqual(first.start);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-RESUME-ONE
  it('WI-0231-10000000_TC-RESUME-ONE resumes one stage, logs the resume, keeps the other pause in force, and restores the start list once no pause is left', async () => {
    const root = await fixture();
    const before = await pausedRank(root);
    const tree = await workingTreeAndIndex(root);
    const stages = (report: Paused): string[] => report.stages().filter((stage) => stage === 'plan' || stage === 'implement');
    expect(stages(before).sort()).toEqual(['implement', 'plan']);

    expect((await pauseCommand(root, 'plan', 'no plans')).status).toBe(0);
    expect((await pauseCommand(root, 'implement')).status).toBe(0);
    expect(stages(await pausedRank(root))).toEqual([]);

    const resumed = await resumeCommand(root, 'plan');
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout), 'the record removed is printed').toMatchObject({ resumed: true, stage: 'plan', pause: { stage: 'plan', reason: 'no plans' } });
    const afterPlan = await pausedRank(root);
    expect(stages(afterPlan), 'plan starts again, implement is still paused').toEqual(['plan']);
    expect(afterPlan.pauses.map((entry) => entry.stage), 'the other pause stays in force').toEqual(['implement']);
    expect(afterPlan.start, 'plan\'s entry is the one of the classification without a pause').toEqual(before.start.filter((entry) => entry.stage !== 'implement'));

    expect((await resumeCommand(root, 'implement')).status).toBe(0);
    const afterBoth = await pausedRank(root);
    expect(afterBoth.start, 'the start list equals the one before the first pause').toEqual(before.start);
    expect(afterBoth.pauses, 'no pause is left').toEqual([]);
    expect(await workingTreeAndIndex(root), 'the working tree and the index are untouched').toEqual(tree);
    expect(await pauseEvents(root), 'every set and removal is logged, in order').toEqual([
      { type: 'pause', stage: 'plan', reason: 'no plans' },
      { type: 'pause', stage: 'implement', reason: null },
      { type: 'resume', stage: 'plan' },
      { type: 'resume', stage: 'implement' },
    ]);

    // A resume removes the record of its own name only: `all` stays in force when `plan` is resumed.
    expect((await pauseCommand(root, 'all')).status).toBe(0);
    expect((await resumeCommand(root, 'plan')).status, 'a name that is not paused is not an error').toBe(0);
    const held = await pausedRank(root);
    expect(held.pauses.map((entry) => entry.stage)).toEqual(['all']);
    expect(held.start).toEqual([]);
  }, WI0231_TIMEOUT);

  // SDLC-TEST-CASE: WI-0231-10000000_TC-PAUSE-REPOSITORY-SCOPE
  it('WI-0231-10000000_TC-PAUSE-REPOSITORY-SCOPE applies a pause in a linked worktree of the repository and after its entry session ended, and not in another repository', async () => {
    const repositoryA = await fixture();
    const repositoryB = await fixture();
    const worktreeBase = await mkdtemp(join(tmpdir(), 'sdlc-dispatch-worktree-'));
    temporaryDirectories.push(worktreeBase);
    const worktree = join(worktreeBase, 'linked');
    await git(repositoryA, ['worktree', 'add', '--quiet', '-b', 'linked-worktree', worktree, 'master']);
    const tree = await workingTreeAndIndex(repositoryA);

    const ended = await underEndedSession(repositoryA, [['pause', '--stage', 'plan', '--reason', 'held by the user'], claimArgs('WI-0002', 'implement', 'sdlc-implementer')]);
    const record = JSON.parse(await readFile(join(repositoryA, ORCHESTRATOR, 'pauses.json'), 'utf8')) as { pauses: PauseEntry[] };
    expect(record.pauses, 'the pause is recorded in the orchestrator state of repository A').toEqual([{ stage: 'plan', reason: 'held by the user', at: expect.any(String) }]);
    const released = await releaseEnded(repositoryA);
    expect(released.status).toBe(0);
    expect((released.released as Array<{ entryPid: number }>).map((claim) => claim.entryPid), 'the ended session\'s claim is released').toEqual([ended]);
    expect(JSON.parse(await readFile(join(repositoryA, ORCHESTRATOR, 'pauses.json'), 'utf8')), 'release-ended leaves the pause').toEqual(record);

    const fromMain = await classifyInProcess(repositoryA);
    const fromWorktree = await classifyInProcess(worktree);
    for (const report of [fromMain, fromWorktree]) {
      expect(report.pauses, 'reported after the session that recorded it ended').toEqual(record.pauses);
      expect(report.stages(), 'and applied').not.toContain('plan');
      expect(report.stages(), 'while the other stages start').toContain('implement');
    }
    const entriesOfStart = (report: Paused): Array<[string, string]> => report.start.map((entry) => [entry.workItemId, entry.stage]);
    expect(entriesOfStart(fromWorktree), 'the linked worktree classifies like the main checkout').toEqual(entriesOfStart(fromMain));

    const other = await classifyInProcess(repositoryB);
    expect(other.pauses, 'another repository reports no pause').toEqual([]);
    expect(other.stages(), 'and starts its plan entry').toContain('plan');
    expect(await workingTreeAndIndex(repositoryA), 'the working tree and the index of A are untouched').toEqual(tree);
  }, WI0231_TIMEOUT);
});

// WI-0243: an edit draft (a header with `workItem`) in requires-approval/ is listed with its target.

describe('sdlc-claude-entry edit drafts in the approval queue (WI-0243)', () => {
  // SDLC-TEST-CASE: WI-0243-10000000_TC-EDIT-QUEUE-LISTING
  it('WI-0243-10000000_TC-EDIT-QUEUE-LISTING lists an edit draft of requires-approval/ with its workItem, a null priority and a null title when it gives none, leaves new-request entries without workItem, and counts both kinds', async () => {
    const root = await queueRepository();
    const edit = (key: string, target: string, ...lines: string[]): string => [
      '---', `workItem: ${target}`, `requestedBy: ${JSON.stringify('sdlc-reviewer WI-0159')}`, `key: ${key}`, ...lines, '---', '', 'The corrected request body.', '',
    ].join('\n');
    await write(root, `${DRAFTS}/requires-approval/c-new.md`, draft('c-new', 'A new request', 'low', 'sdlc-planner WI-0005'));
    await write(root, `${DRAFTS}/requires-approval/a-edit-title.md`, edit('a-edit-title', 'WI-0001', `title: ${JSON.stringify('Corrected: title')}`));
    await write(root, `${DRAFTS}/requires-approval/b-edit-body.md`, edit('b-edit-body', 'WI-0002'));
    await write(root, `${DRAFTS}/accepted/d-edit.md`, edit('d-edit', 'WI-0003'));

    const report = await classifyDrafts(root);
    const main = await realpath(root);
    const path = (key: string): string => join(main, DRAFTS, 'requires-approval', `${key}.md`);
    expect(report.requests, 'the entries, in key order').toEqual([
      { key: 'a-edit-title', workItem: 'WI-0001', title: 'Corrected: title', priority: null, requestedBy: 'sdlc-reviewer WI-0159', path: path('a-edit-title') },
      { key: 'b-edit-body', workItem: 'WI-0002', title: null, priority: null, requestedBy: 'sdlc-reviewer WI-0159', path: path('b-edit-body') },
      { key: 'c-new', title: 'A new request', priority: 'low', requestedBy: 'sdlc-planner WI-0005', path: path('c-new') },
    ]);
    expect(Object.hasOwn(report.requests[2], 'workItem'), 'a new-request entry has no workItem key').toBe(false);
    expect(report.counts['requires-approval'], 'both kinds are counted, and accepted/ is not').toBe(3);
  }, WAITING_TIMEOUT);

  // SDLC-TEST-CASE: WI-0243-10000000_TC-EDIT-QUEUE-SCHEMA
  it('WI-0243-10000000_TC-EDIT-QUEUE-SCHEMA keeps the report of work-item dispatch agents valid against its closed response schema when requests holds an edit draft', async () => {
    const root = await queueRepository();
    const edit = (key: string, target: string, ...lines: string[]): string => [
      '---', `workItem: ${target}`, `requestedBy: ${JSON.stringify('sdlc-reviewer WI-0159')}`, `key: ${key}`, ...lines, '---', '', 'The corrected request body.', '',
    ].join('\n');
    await write(root, `${DRAFTS}/requires-approval/c-new.md`, draft('c-new', 'A new request', 'low', 'sdlc-planner WI-0005'));
    await write(root, `${DRAFTS}/requires-approval/a-edit-title.md`, edit('a-edit-title', 'WI-0001', `title: ${JSON.stringify('Corrected: title')}`));
    await write(root, `${DRAFTS}/requires-approval/b-edit-body.md`, edit('b-edit-body', 'WI-0002'));

    const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string): { requests: RequestEntry[] } & Record<string, unknown> };
    const report = classifyRepository(root);
    const schemaPath = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';
    expect(report.requests.map((entry) => Object.hasOwn(entry, 'workItem')), 'edit entries carry workItem, the new entry does not').toEqual([true, true, false]);
    expect(await validateAgainstSchema(schemaPath, report), 'the report with both kinds of draft validates').toEqual([]);

    const malformed = { ...report, requests: report.requests.map((entry, index) => (index === 0 ? { ...entry, workItem: 'WI-' } : entry)) };
    expect((await validateAgainstSchema(schemaPath, malformed)).length, 'a workItem that is not WI- and one or more digits is rejected').toBeGreaterThan(0);
  }, WAITING_TIMEOUT);
});

// WI-0202: `land-plan` lands an accepted or declined plan in one run under the integrator lock. Every case runs the
// state script of this checkout (and its built CLI, for the validation after the merge) on a temporary repository
// (FIX-LAND-PLAN) with a temporary HOME, no SDLC_CONFIG, and Git isolated from the user's configuration.

const LAND_TIMEOUT = 180_000;
const LAND_ITEM = 'WI-0001';
const LAND_BRANCH = `${LAND_ITEM}-planning`;
const LAND_TRAILER = 'Co-Authored-By: Landing Tests <landing-tests@example.invalid>';
const LAND_OWNED = 'src/landed.ts';

/** A work-item/v4 record that the CLI validates; its stepsPath names no directory, so the loose task file is not validated. */
function landRecord(dependsOn: readonly string[] = []): string {
  const record = {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4',
    workItemId: LAND_ITEM,
    status: 'planned',
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
    title: 'land fixture',
    objective: 'Land the plan.',
    repository: { root: '/repository', authority: 'local' },
    context: { mergeTarget: { branch: 'master' }, branch: { name: `${LAND_ITEM}-land-fixture`, created: false, rationale: 'Isolates the change.' } },
    request: { source: 'conversation', text: 'request', sha256: '0'.repeat(64) },
    scope: [{ name: 'scope', description: 'The change.', reason: 'The request.' }],
    nonGoals: [],
    requirements: {
      items: [{
        id: `${LAND_ITEM}_REQ_001`, name: 'requirement', description: 'A requirement.', reason: 'The request.',
        acceptanceCriteria: [{ id: `${LAND_ITEM}_REQ_001_AC_001`, description: 'A criterion.' }],
      }],
    },
    stepsPath: `${ITEMS}/${LAND_ITEM}/plan-steps/`,
    versionSuggestion: { impact: 'minor', rationale: 'A change.', disclaimer: 'Inferred.' },
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}

interface LandOptions {
  /** `revise` leaves the round returning revise; the default accepts the newest planning commit. */
  readonly verdict?: 'accept' | 'revise';
  /** The planning record the CLI reports invalid (the bare record of planningFixture()). */
  readonly invalidRecord?: boolean;
  /** A plan merged on the primary branch after the planning branch was cut, owning a path the plan owns. */
  readonly overlap?: boolean;
  /** A configured commitTrailer. */
  readonly trailer?: string;
  /** A planning commit that also changes a path outside the work item's directory. */
  readonly outside?: boolean;
  /** A file under the work item's directory, added on the planning branch and, differently, on the primary branch. */
  readonly conflict?: boolean;
  /** A planning commit made after the round, which the round does not name. */
  readonly newer?: boolean;
  /**
   * The plan depends on WI-0010, which is on the primary branch, so the reverse dependency map changes after the merge:
   * `changes` lets the dependents commit succeed, `fails` makes the repository's commit-msg hook refuse it.
   */
  readonly dependents?: 'changes' | 'fails';
}

interface LandFixture {
  readonly root: string;
  readonly worktree: string;
  readonly home: string;
  /** The newest planning commit the round names. */
  readonly commit: string;
  /** The planning commit before it. */
  readonly earlier: string;
}

/** FIX-LAND-PLAN: the planning fixture with a linked planning worktree, a commit-msg hook and a local Git identity. */
async function landFixture(options: LandOptions = {}): Promise<LandFixture> {
  const { root, commit: earlier } = await planningFixture();
  await git(root, ['config', 'user.name', 'land tests']);
  await git(root, ['config', 'user.email', 'land-tests@example.invalid']);
  await write(root, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ ...ROUND_LIMITS, commitTrailer: options.trailer ?? '' }, null, 2)}\n`);
  const worktree = `${root}-${LAND_BRANCH}`;
  temporaryDirectories.push(worktree);
  // The primary branch already has the reverse dependency map of its work items, as the repository does, and the planning branch
  // has that commit, so the map does not change when the plan has no dependency and a fast-forward stays possible.
  if (options.dependents !== undefined) {
    await write(root, `${ITEMS}/WI-0010/work-item.json`, workItem('WI-0010', 'planned'));
    await commitAll(root, 'WI-0010 planned');
  }
  await execFileAsync('node', [join(scripts, '..', '..', 'bin', 'cli.js'), 'work-item', 'update-dependents'], { cwd: root, env: gitEnvironment });
  await commitAll(root, 'the reverse dependency map');
  await git(root, ['worktree', 'add', '--quiet', worktree, LAND_BRANCH]);
  await git(worktree, ['merge', '--quiet', '--no-edit', 'master']);
  if (options.invalidRecord !== true) await write(worktree, `${ITEMS}/${LAND_ITEM}/work-item.json`, landRecord(options.dependents === undefined ? [] : ['WI-0010']));
  await write(worktree, `${ITEMS}/${LAND_ITEM}/steps/${LAND_ITEM}-20000000-implementation.yaml`, ownedTask(LAND_ITEM, 'planned', [LAND_OWNED]));
  if (options.outside === true) await write(worktree, 'src/outside.ts', 'export const outside = true;\n');
  if (options.conflict === true) await write(worktree, `${ITEMS}/${LAND_ITEM}/notes.md`, 'planning notes\n');
  await commitAll(worktree, `${LAND_ITEM}: docs(planning): plan for landing`);
  const commit = await git(worktree, ['rev-parse', 'HEAD']);
  const findings = { workItemId: LAND_ITEM, round: 1, commit, verdict: options.verdict ?? 'accept', findings: [{ id: 'SR-1', severity: 'required' }] };
  await write(worktree, `${ITEMS}/${LAND_ITEM}/strategy-review/round-1.json`, `${JSON.stringify(findings)}\n`);
  await commitAll(worktree, `${LAND_ITEM}: docs(planning): strategy review round 1`);
  if (options.newer === true) {
    await write(worktree, `${ITEMS}/${LAND_ITEM}/steps/${LAND_ITEM}-20000000-implementation.yaml`, ownedTask(LAND_ITEM, 'active', [LAND_OWNED]));
    await commitAll(worktree, `${LAND_ITEM}: docs(planning): plan revised after the round`);
  }
  if (options.overlap === true) {
    await write(root, `${ITEMS}/WI-0010/work-item.json`, workItem('WI-0010', 'planned'));
    await write(root, `${ITEMS}/WI-0010/steps/WI-0010-20000000-implementation.yaml`, ownedTask('WI-0010', 'planned', [LAND_OWNED]));
    await commitAll(root, 'WI-0010 planned, owning a path of the plan');
  }
  if (options.conflict === true) {
    await write(root, `${ITEMS}/${LAND_ITEM}/notes.md`, 'primary notes\n');
    await commitAll(root, 'notes on the primary branch');
  }
  // The hook records that Git ran it for the merge and the owner record of the integrator lock it saw.
  const hook = [
    '#!/bin/sh',
    'common="$(cd "$(git rev-parse --git-common-dir)" && pwd)"',
    'mkdir -p "$common/hook-record"',
    'echo ran > "$common/hook-record/ran"',
    'if [ -f "$common/sdlc-integrator.lock/owner.json" ]; then cp "$common/sdlc-integrator.lock/owner.json" "$common/hook-record/owner.json"; fi',
    ...(options.dependents === 'fails' ? ['if grep -q "record dependents" "$1"; then echo "the dependents commit is refused" >&2; exit 1; fi'] : []),
    '',
  ].join('\n');
  await write(root, '.git/hooks/commit-msg', hook);
  await chmod(join(root, '.git', 'hooks', 'commit-msg'), 0o755);
  const home = await mkdtemp(join(tmpdir(), 'sdlc-land-home-'));
  temporaryDirectories.push(home);
  return { root, worktree, home, commit, earlier };
}

/** Runs the state script for the fixture with a temporary HOME and without the caller's SDLC_CONFIG. */
async function landRun(fixture: LandFixture, args: readonly string[]): Promise<StateResult> {
  const environment: NodeJS.ProcessEnv = { ...gitEnvironment, HOME: fixture.home };
  delete environment.SDLC_CONFIG;
  let run: StateResult;
  try {
    const { stdout, stderr } = await execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), ...args, '--repository', fixture.root], { encoding: 'utf8', env: environment, maxBuffer: 16 * 1024 * 1024 });
    run = { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    run = { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
  return landSettled(fixture, run);
}

/** The `primary-gates-verify` events of the fixture's event log with `phase`, in order. */
async function landVerificationEvents(root: string, phase: 'start' | 'end'): Promise<Array<Record<string, unknown>>> {
  const log = join(root, '.git', 'sdlc-orchestrator', 'events.jsonl');
  if (!existsSync(log)) return [];
  return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.type === 'primary-gates-verify' && event.phase === phase);
}

/**
 * Returns `run` once every verification of the primary branch that the command started (a detached process) has ended, so
 * that none outlives the fixture the test removes afterwards.
 */
async function landSettled(fixture: LandFixture, run: StateResult): Promise<StateResult> {
  const deadline = Date.now() + 120_000;
  while ((await landVerificationEvents(fixture.root, 'end')).length < (await landVerificationEvents(fixture.root, 'start')).length) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the verification of the primary branch to end');
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
  return run;
}

function landArguments(fixture: LandFixture, extra: readonly string[] = [], round = 1, commit = fixture.commit): string[] {
  return ['land-plan', '--work-item', LAND_ITEM, '--round', String(round), '--commit', commit, ...extra];
}

interface LandReport {
  readonly workItemId: string;
  readonly mergeCommit: string | null;
  readonly overlaps: ReadonlyArray<{ readonly workItemId: string; readonly paths: readonly string[] }>;
  readonly cleanup: ReadonlyArray<{ readonly step: string; readonly outcome: string; readonly error?: string }>;
  readonly validation: { readonly outcome: string; readonly findings: readonly string[] } | null;
  readonly dependents: { readonly outcome: string; readonly changed: boolean; readonly commit: string | null; readonly error?: string } | null;
  readonly refusal: { readonly lock: string; readonly holder: { readonly owner?: string } } | null;
  readonly failure: { readonly phase: string; readonly name: string; readonly message: string } | null;
}

function landReport(run: StateResult): LandReport {
  return JSON.parse(run.stdout) as LandReport;
}

/** Every ref, the main checkout's HEAD, index and status, the planning worktree, the item's state and the locks. */
async function landSnapshot(fixture: LandFixture): Promise<Record<string, string | null>> {
  const read = async (path: string): Promise<string | null> => (existsSync(path) ? readFile(path, 'utf8') : null);
  const common = join(fixture.root, '.git');
  return {
    refs: await git(fixture.root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    head: await git(fixture.root, ['rev-parse', 'HEAD']),
    branch: await git(fixture.root, ['branch', '--show-current']),
    index: await git(fixture.root, ['ls-files', '--stage']),
    status: await git(fixture.root, ['status', '--porcelain', '--untracked-files=all']),
    worktrees: await git(fixture.root, ['worktree', 'list', '--porcelain']),
    worktreeStatus: existsSync(fixture.worktree) ? await git(fixture.worktree, ['status', '--porcelain', '--untracked-files=all']) : null,
    state: await read(join(common, 'sdlc-orchestrator', 'items', `${LAND_ITEM}.json`)),
    integratorLock: await read(join(common, 'sdlc-integrator.lock', 'owner.json')),
    mainCheckoutLock: await read(join(common, 'sdlc-main-checkout.lock', 'owner.json')),
  };
}

async function landClassified(root: string): Promise<{ readonly stage: string; readonly round?: number; readonly commit?: string } | undefined> {
  const { classifyRepository } = await preview();
  const items = classifyRepository(root).items as ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly round?: number; readonly commit?: string }>;
  return items.find((item) => item.workItemId === LAND_ITEM);
}

/** The paragraphs of the message of the commit `revision`. */
async function landParagraphs(root: string, revision: string): Promise<string[]> {
  return (await git(root, ['log', '-1', '--format=%B', revision])).split(/\n\s*\n/u).map((paragraph) => paragraph.trim());
}

/** The commit's parents, first parent first. */
async function landParents(root: string, revision: string): Promise<string[]> {
  return (await git(root, ['rev-list', '--parents', '-n', '1', revision])).split(' ').slice(1);
}

function oneLineOf(run: StateResult): string {
  const lines = run.stderr.trimEnd().split('\n');
  expect(lines, run.stderr).toHaveLength(1);
  return lines[0] ?? '';
}

describe('WI-0202 land-plan', () => {
  // SDLC-TEST-CASE: WI-0202-10000000_TC-LAND-ACCEPTED
  it('WI-0202-10000000_TC-LAND-ACCEPTED lands an accepted plan with an overlap as a no-ff merge with the prescribed message, under the integrator lock, and cleans up', async () => {
    const fixture = await landFixture({ overlap: true });
    const { root } = fixture;
    expect((await state(root, ['planning', '--work-item', LAND_ITEM, '--status', 'drafting', '--tier', 'routine'])).status).toBe(0);
    expect(await landClassified(root)).toMatchObject({ stage: 'plan-integrate', round: 1, commit: fixture.commit });
    const previous = await git(root, ['rev-parse', 'master']);
    const planning = await git(root, ['rev-parse', LAND_BRANCH]);

    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stderr).toBe('');
    const tip = await git(root, ['rev-parse', 'master']);
    expect(await landParents(root, tip), 'a merge of the previous tip and the planning tip').toEqual([previous, planning]);
    const paragraphs = await landParagraphs(root, tip);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]).toBe(`Merge branch '${LAND_BRANCH}'`);
    expect(paragraphs[1]).toMatch(/^Overlaps:/u);
    expect(paragraphs[1]).toContain('WI-0010');
    expect(paragraphs[1]).toContain(LAND_OWNED);
    expect(paragraphs[2]).toBe(LAND_TRAILER);
    expect(paragraphs.some((paragraph) => paragraph.startsWith('Declined findings:'))).toBe(false);

    const report = landReport(run);
    expect(report).toMatchObject({ workItemId: LAND_ITEM, mergeCommit: tip, failure: null, refusal: null, validation: { outcome: 'succeeded' } });
    expect(report.dependents, 'the map did not change, so nothing was committed').toEqual({ outcome: 'succeeded', changed: false, commit: null });
    expect(report.overlaps).toEqual([{ workItemId: 'WI-0010', paths: [LAND_OWNED] }]);
    expect(report.cleanup.map((entry) => [entry.step, entry.outcome])).toEqual([
      ['worktree-remove', 'succeeded'], ['branch-delete', 'succeeded'], ['worktree-prune', 'succeeded'], ['confirm', 'succeeded'], ['clear-planning-state', 'succeeded'],
    ]);
    expect(await git(root, ['branch', '--list', LAND_BRANCH])).toBe('');
    expect(await git(root, ['worktree', 'list', '--porcelain'])).not.toContain(LAND_BRANCH);
    expect(existsSync(fixture.worktree)).toBe(false);
    const itemState = join(root, '.git', 'sdlc-orchestrator', 'items', `${LAND_ITEM}.json`);
    expect(existsSync(itemState) ? (JSON.parse(await readFile(itemState, 'utf8')) as Record<string, unknown>).planning : undefined).toBeUndefined();

    // The repository's commit-msg hook ran for the merge, so the merge did not bypass hooks, while the lock was held.
    const record = join(root, '.git', 'hook-record');
    expect(existsSync(join(record, 'ran')), 'the hook ran').toBe(true);
    expect(JSON.parse(await readFile(join(record, 'owner.json'), 'utf8'))).toMatchObject({ owner: 'sdlc-integrator', workItemId: LAND_ITEM });
    expect(existsSync(join(root, '.git', 'sdlc-integrator.lock')), 'the lock is free afterwards').toBe(false);
    expect(await git(root, ['tag', '--list'])).toBe('');
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-LAND-DECLINED
  it('WI-0202-10000000_TC-LAND-DECLINED lands a declined round with a Declined findings paragraph and two parents although a fast-forward is possible, and uses the configured trailer', async () => {
    const configured = 'Configured-Trailer: from the configuration';
    const fixture = await landFixture({ verdict: 'revise', trailer: configured });
    const { root } = fixture;
    const reason = 'The findings ask for edge cases the request does not mention';
    expect((await state(root, ['planning', '--work-item', LAND_ITEM, '--status', 'findings-declined', '--round', '1', '--reason', reason])).status).toBe(0);
    expect(await landClassified(root)).toMatchObject({ stage: 'plan-integrate', round: 1, commit: fixture.commit });
    const previous = await git(root, ['rev-parse', 'master']);
    const planning = await git(root, ['rev-parse', LAND_BRANCH]);

    const run = await landRun(fixture, landArguments(fixture, ['--trailer', 'Argument-Trailer: from the option']));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const tip = await git(root, ['rev-parse', 'master']);
    expect(await landParents(root, tip), 'two parents although master has not moved').toEqual([previous, planning]);
    const paragraphs = await landParagraphs(root, tip);
    expect(paragraphs[0]).toBe(`Merge branch '${LAND_BRANCH}'`);
    const declined = paragraphs.filter((paragraph) => paragraph.startsWith('Declined findings:'));
    expect(declined).toHaveLength(1);
    expect(declined[0]?.toLowerCase()).toContain('round 1');
    expect(declined[0]).toContain(reason);
    expect(paragraphs.some((paragraph) => paragraph.startsWith('Overlaps:'))).toBe(false);
    expect(paragraphs.at(-1)).toBe(configured);
    expect(paragraphs.join('\n')).not.toContain('Argument-Trailer');
    expect(landReport(run)).toMatchObject({ mergeCommit: tip, overlaps: [], failure: null });
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-NO-TRAILER
  it('WI-0202-10000000_TC-NO-TRAILER refuses with exit 1 and changes nothing when neither a configured trailer nor --trailer is given', async () => {
    const fixture = await landFixture();
    const before = await landSnapshot(fixture);
    const run = await landRun(fixture, landArguments(fixture));
    expect(run.status).toBe(1);
    expect(oneLineOf(run)).toMatch(/trailer/u);
    expect(await landSnapshot(fixture), 'nothing changed').toEqual(before);
    expect(existsSync(join(fixture.root, '.git', 'sdlc-integrator.lock')), 'the lock is free').toBe(false);
  }, LAND_TIMEOUT);


  /** The command refused before the merge: exit 3, one line naming the check, no merge, nothing changed. */
  async function expectCheckFailed(fixture: LandFixture, args: readonly string[], check: string, before: Record<string, string | null>): Promise<void> {
    const run = await landRun(fixture, args);
    expect(run.status, run.stdout + run.stderr).toBe(3);
    expect(oneLineOf(run), `the line names ${check}`).toContain(` check ${check}:`);
    const report = landReport(run);
    expect(report.mergeCommit).toBeNull();
    expect(report.cleanup).toEqual([]);
    expect(report.failure).toMatchObject({ phase: 'check', name: check });
    expect(await landSnapshot(fixture), 'nothing changed').toEqual(before);
    expect(existsSync(join(fixture.root, '.git', 'sdlc-integrator.lock')), 'the lock is free').toBe(false);
  }

  // SDLC-TEST-CASE: WI-0202-10000000_TC-REFUSE-UNACCEPTED
  it('WI-0202-10000000_TC-REFUSE-UNACCEPTED refuses a plan without an accepting round for its newest planning commit or a recorded decline, exactly where the classification does not list it', async () => {
    const variants: ReadonlyArray<{ readonly name: string; readonly options: LandOptions; readonly prepare?: (fixture: LandFixture) => Promise<void>; readonly commit?: (fixture: LandFixture) => string }> = [
      { name: 'revise without a decline', options: { verdict: 'revise' } },
      {
        name: 'revise with a decline for another round', options: { verdict: 'revise' },
        prepare: async (fixture) => { expect((await state(fixture.root, ['planning', '--work-item', LAND_ITEM, '--status', 'findings-declined', '--round', '2', '--reason', 'declined another round'])).status).toBe(0); },
      },
      { name: 'a commit before the newest planning commit', options: {}, commit: (fixture) => fixture.earlier },
      { name: 'a planning commit newer than the round names', options: { newer: true } },
    ];
    for (const variant of variants) {
      const fixture = await landFixture(variant.options);
      await variant.prepare?.(fixture);
      const commit = variant.commit?.(fixture) ?? fixture.commit;
      const listed = await landClassified(fixture.root);
      expect(listed?.stage === 'plan-integrate' && listed.round === 1 && listed.commit === commit, `${variant.name}: the classification does not list this round and commit`).toBe(false);
      await expectCheckFailed(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER], 1, commit), 'strategy-review', await landSnapshot(fixture));
    }
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-REFUSE-PRECONDITIONS
  it('WI-0202-10000000_TC-REFUSE-PRECONDITIONS refuses every other failed check before the merge with one line and nothing changed', async () => {
    const variants: ReadonlyArray<{ readonly check: string; readonly options: LandOptions; readonly introduce?: (fixture: LandFixture) => Promise<void> }> = [
      {
        check: 'request-only', options: {},
        introduce: async ({ root }) => { await write(root, `${ITEMS}/${LAND_ITEM}/work-item.json`, workItem(LAND_ITEM, 'planned')); await commitAll(root, 'a record on the primary branch'); },
      },
      { check: 'planning-worktree', options: {}, introduce: async ({ worktree }) => { await write(worktree, 'uncommitted.txt', 'not committed\n'); } },
      { check: 'planning-paths', options: { outside: true } },
      { check: 'main-checkout', options: {}, introduce: async ({ root }) => { await write(root, `${ITEMS}/WI-0002/work-item.json`, 'modified\n'); } },
      {
        check: 'main-checkout', options: {},
        introduce: async ({ root }) => { await write(root, 'staged.txt', 'staged\n'); await git(root, ['add', 'staged.txt']); },
      },
      { check: 'main-checkout', options: {}, introduce: async ({ root }) => { await git(root, ['switch', '--quiet', '-c', 'other-branch', 'master']); } },
    ];
    const names = new Set<string>();
    for (const variant of variants) {
      const fixture = await landFixture(variant.options);
      await variant.introduce?.(fixture);
      if (variant.check === 'request-only') expect(await landClassified(fixture.root), 'the classification no longer lists a plan').not.toMatchObject({ stage: 'plan-integrate' });
      await expectCheckFailed(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]), variant.check, await landSnapshot(fixture));
      names.add(variant.check);
    }
    expect([...names].sort(), 'four different checks').toEqual(['main-checkout', 'planning-paths', 'planning-worktree', 'request-only']);
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-LOCK-HELD
  it('WI-0202-10000000_TC-LOCK-HELD refuses with exit 2 and changes nothing while the integrator lock or the main-checkout lock is held', async () => {
    const held = await landFixture();
    expect((await state(held.root, ['lock', '--name', 'integrator', '--owner', 'another-agent', '--work-item', 'WI-0099'])).status).toBe(0);
    const before = await landSnapshot(held);
    expect(before.integratorLock).toContain('another-agent');
    const run = await landRun(held, landArguments(held, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(2);
    const line = oneLineOf(run);
    expect(line).toContain('integrator lock');
    expect(line).toContain('another-agent');
    const report = landReport(run);
    expect(report.refusal).toMatchObject({ lock: 'integrator', holder: { owner: 'another-agent' } });
    expect(report.mergeCommit).toBeNull();
    expect(await landSnapshot(held), 'nothing changed, the holder\'s lock and owner record included').toEqual(before);

    const filing = await landFixture();
    expect((await state(filing.root, ['lock', '--name', 'main-checkout', '--owner', 'sdlc-request-filer'])).status).toBe(0);
    const filingBefore = await landSnapshot(filing);
    const second = await landRun(filing, landArguments(filing, ['--trailer', LAND_TRAILER]));
    expect(second.status, second.stdout + second.stderr).toBe(2);
    const secondLine = oneLineOf(second);
    expect(secondLine).toContain('main-checkout lock');
    expect(secondLine).toContain('sdlc-request-filer');
    expect(landReport(second).refusal).toMatchObject({ lock: 'main-checkout', holder: { owner: 'sdlc-request-filer' } });
    expect(await landSnapshot(filing), 'nothing changed, the integrator lock is free').toEqual(filingBefore);
    expect(filingBefore.integratorLock).toBeNull();
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-MERGE-CONFLICT
  it('WI-0202-10000000_TC-MERGE-CONFLICT aborts a conflicting merge, reports it, and keeps the planning branch, its worktree and the planning state', async () => {
    const fixture = await landFixture({ conflict: true });
    const { root } = fixture;
    expect((await state(root, ['planning', '--work-item', LAND_ITEM, '--status', 'drafting', '--tier', 'routine'])).status).toBe(0);
    const before = await landSnapshot(fixture);
    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(3);
    expect(oneLineOf(run)).toContain('merge');
    const report = landReport(run);
    expect(report.mergeCommit).toBeNull();
    expect(report.cleanup).toEqual([]);
    expect(report.failure).toMatchObject({ phase: 'merge', name: 'merge' });
    expect(await git(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).catch(() => '')).toBe('');
    expect(await landSnapshot(fixture), 'the primary tip, the checkout, the planning branch, worktree and state are as before').toEqual(before);
    expect(before.state).toContain('planning');
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-VALIDATION-FAILS
  it('WI-0202-10000000_TC-VALIDATION-FAILS keeps the merge and finishes the cleanup when the merged work item does not validate', async () => {
    const fixture = await landFixture({ invalidRecord: true });
    const { root } = fixture;
    const planning = await git(root, ['rev-parse', LAND_BRANCH]);
    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(3);
    const tip = await git(root, ['rev-parse', 'master']);
    const report = landReport(run);
    expect(report.mergeCommit).toBe(tip);
    expect((await landParents(root, tip))[1]).toBe(planning);
    expect(report.failure).toMatchObject({ phase: 'validation', name: 'validation' });
    expect(oneLineOf(run)).toContain('validation');
    expect(report.validation?.outcome).toBe('failed');
    expect(report.validation?.findings.length).toBeGreaterThan(0);
    expect(report.cleanup.map((entry) => entry.outcome)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(await git(root, ['branch', '--list', LAND_BRANCH])).toBe('');
    expect(await git(root, ['worktree', 'list', '--porcelain'])).not.toContain(LAND_BRANCH);
    expect(existsSync(join(root, '.git', 'sdlc-integrator.lock'))).toBe(false);
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-CLEANUP-FAILS
  it('WI-0202-10000000_TC-CLEANUP-FAILS runs every later cleanup step, forces nothing and reports the Git errors when the planning worktree cannot be removed', async () => {
    const fixture = await landFixture();
    const { root } = fixture;
    // A locked worktree is clean, but Git refuses to remove it without a force option.
    await git(root, ['worktree', 'lock', fixture.worktree]);
    const planning = await git(root, ['rev-parse', LAND_BRANCH]);
    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(3);
    const tip = await git(root, ['rev-parse', 'master']);
    const report = landReport(run);
    expect(report.mergeCommit).toBe(tip);
    expect(report.cleanup.map((entry) => entry.step)).toEqual(['worktree-remove', 'branch-delete', 'worktree-prune', 'confirm', 'clear-planning-state']);
    const byStep = new Map(report.cleanup.map((entry) => [entry.step, entry]));
    for (const step of ['worktree-remove', 'branch-delete']) {
      expect(byStep.get(step)?.outcome, step).toBe('failed');
      expect(byStep.get(step)?.error?.length ?? 0, `${step} carries Git's error`).toBeGreaterThan(0);
    }
    expect(byStep.get('worktree-prune')?.outcome).toBe('succeeded');
    expect(byStep.get('confirm')).toMatchObject({ outcome: 'failed' });
    expect(byStep.get('confirm')?.error).toContain(LAND_BRANCH);
    expect(byStep.get('clear-planning-state')?.outcome).toBe('succeeded');
    expect(report.failure).toMatchObject({ phase: 'cleanup', name: 'worktree-remove' });
    expect(oneLineOf(run)).toContain('worktree-remove');
    expect(await git(root, ['worktree', 'list', '--porcelain'])).toContain(fixture.worktree);
    expect(await git(root, ['rev-parse', LAND_BRANCH]), 'the branch was not forced away').toBe(planning);
    expect(existsSync(join(root, '.git', 'sdlc-integrator.lock'))).toBe(false);
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-RECORD-DEPENDENTS
  it('WI-0202-10000000_TC-RECORD-DEPENDENTS records the reverse dependency map in a commit of its own after the merge and the validation, and before the cleanup report', async () => {
    const fixture = await landFixture({ dependents: 'changes' });
    const { root } = fixture;
    expect((await state(root, ['planning', '--work-item', LAND_ITEM, '--status', 'drafting', '--tier', 'routine'])).status).toBe(0);
    const previous = await git(root, ['rev-parse', 'master']);

    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stderr).toBe('');
    const report = landReport(run);
    const tip = await git(root, ['rev-parse', 'master']);
    expect(report.mergeCommit, 'the merge is the first landing').not.toBe(tip);
    expect(await landParents(root, tip), 'the dependents commit sits on the merge').toEqual([report.mergeCommit]);
    expect(await landParents(root, report.mergeCommit ?? ''), 'the merge has the previous tip as first parent').toHaveLength(2);
    expect((await landParents(root, report.mergeCommit ?? ''))[0]).toBe(previous);
    expect(await landParagraphs(root, tip)).toEqual([`${LAND_ITEM}: chore(work-item): record dependents`, LAND_TRAILER]);
    expect((await git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', tip])).split('\n'), 'only the map is committed').toEqual(['.docs/work-item-dependents.json']);
    expect(JSON.parse(await readFile(join(root, '.docs', 'work-item-dependents.json'), 'utf8'))).toMatchObject({ dependents: { 'WI-0010': [LAND_ITEM] } });
    expect(await git(root, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    expect(report).toMatchObject({ failure: null, validation: { outcome: 'succeeded' }, dependents: { outcome: 'succeeded', changed: true, commit: tip } });
    expect(report.cleanup.map((entry) => entry.outcome), 'the cleanup ran after it').toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(existsSync(join(root, '.git', 'sdlc-integrator.lock')), 'the lock is free afterwards').toBe(false);
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-DEPENDENTS-FAILS
  it('WI-0202-10000000_TC-DEPENDENTS-FAILS puts the map back as the merge left it when its commit fails, keeps the merge, finishes the cleanup and reports the step', async () => {
    const fixture = await landFixture({ dependents: 'fails' });
    const { root } = fixture;
    expect((await state(root, ['planning', '--work-item', LAND_ITEM, '--status', 'drafting', '--tier', 'routine'])).status).toBe(0);
    const mapBefore = await readFile(join(root, '.docs', 'work-item-dependents.json'), 'utf8');

    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(3);
    expect(oneLineOf(run)).toContain('record-dependents');
    const report = landReport(run);
    const tip = await git(root, ['rev-parse', 'master']);
    expect(report.mergeCommit, 'the merge stays and is the primary tip').toBe(tip);
    expect(await landParents(root, tip)).toHaveLength(2);
    expect(report.failure).toMatchObject({ phase: 'dependents', name: 'record-dependents' });
    expect(report.dependents).toMatchObject({ outcome: 'failed', changed: false, commit: null });
    expect(report.dependents?.error?.length ?? 0).toBeGreaterThan(0);
    expect(await readFile(join(root, '.docs', 'work-item-dependents.json'), 'utf8'), 'the map is as the merge left it').toBe(mapBefore);
    expect(await git(root, ['status', '--porcelain', '--untracked-files=all']), 'no staged or modified file is left').toBe('');
    expect(report.cleanup.map((entry) => entry.outcome), 'every cleanup step still ran').toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(await git(root, ['branch', '--list', LAND_BRANCH])).toBe('');
    expect(existsSync(join(root, '.git', 'sdlc-integrator.lock'))).toBe(false);
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-TARGET-LOCK
  it('WI-0202-10000000_TC-TARGET-LOCK takes and releases the integrator lock of the primary branch as a merge target, and is refused while that target\'s lock is held', async () => {
    const held = await landFixture();
    expect((await state(held.root, ['lock', '--name', 'integrator', '--target', 'master', '--owner', 'another-agent', '--work-item', 'WI-0099'])).status).toBe(0);
    const before = await landSnapshot(held);
    const refused = await landRun(held, landArguments(held, ['--trailer', LAND_TRAILER]));
    expect(refused.status, refused.stdout + refused.stderr).toBe(2);
    expect(oneLineOf(refused)).toContain('another-agent');
    expect(landReport(refused).refusal).toMatchObject({ lock: 'integrator', holder: { owner: 'another-agent', workItemId: 'WI-0099' } });
    expect(await landSnapshot(held), 'nothing changed, the holder\'s lock included').toEqual(before);

    const fixture = await landFixture();
    const run = await landRun(fixture, landArguments(fixture, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const events = (await readFile(join(fixture.root, '.git', 'sdlc-orchestrator', 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((event) => event.type === 'lock' && event.lock === 'integrator')).toMatchObject({ target: 'master', owner: 'sdlc-integrator' });
    expect(events.find((event) => event.type === 'unlock' && event.lock === 'integrator')).toMatchObject({ target: 'master', owner: 'sdlc-integrator', workItemId: LAND_ITEM, released: true });
    expect(existsSync(join(fixture.root, '.git', 'sdlc-integrator.lock')), 'the target lock is free afterwards').toBe(false);
  }, LAND_TIMEOUT);

  // SDLC-TEST-CASE: WI-0202-10000000_TC-STARTS-VERIFICATION
  it('WI-0202-10000000_TC-STARTS-VERIFICATION starts the verification of the primary branch for the merge commit of a landed plan, once, and for no refused, failed or conflicting run', async () => {
    // A landed plan: one start event for the merge commit, whose verification ends.
    const landed = await landFixture();
    const run = await landRun(landed, landArguments(landed, ['--trailer', LAND_TRAILER]));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const merge = landReport(run).mergeCommit;
    expect(merge).toBe(await git(landed.root, ['rev-parse', 'master']));
    const starts = await landVerificationEvents(landed.root, 'start');
    expect(starts, 'one verification started').toHaveLength(1);
    expect(starts[0]).toMatchObject({ branch: 'master', commit: merge });
    const ends = await landVerificationEvents(landed.root, 'end');
    expect(ends, 'and ended').toHaveLength(1);
    expect(ends[0]).toMatchObject({ branch: 'master', commit: merge, outcome: 'passed' });

    // A landing whose dependents step adds a commit: the verification is of the merge commit, started once, right after the merge.
    const recorded = await landFixture({ dependents: 'changes' });
    const recordedRun = await landRun(recorded, landArguments(recorded, ['--trailer', LAND_TRAILER]));
    expect(recordedRun.status, recordedRun.stdout + recordedRun.stderr).toBe(0);
    const recordedReport = landReport(recordedRun);
    expect(recordedReport.dependents).toMatchObject({ outcome: 'succeeded', changed: true });
    const recordedStarts = await landVerificationEvents(recorded.root, 'start');
    expect(recordedStarts).toHaveLength(1);
    expect(recordedStarts[0]).toMatchObject({ branch: 'master', commit: recordedReport.mergeCommit });
    expect(await landVerificationEvents(recorded.root, 'end')).toHaveLength(1);

    // No merge commit, no verification: a held lock (exit 2), a failed check (exit 3) and a conflicting merge (exit 3).
    const held = await landFixture();
    expect((await state(held.root, ['lock', '--name', 'integrator', '--target', 'master', '--owner', 'another-agent', '--work-item', 'WI-0099'])).status).toBe(0);
    expect((await landRun(held, landArguments(held, ['--trailer', LAND_TRAILER]))).status).toBe(2);
    const outside = await landFixture({ outside: true });
    expect((await landRun(outside, landArguments(outside, ['--trailer', LAND_TRAILER]))).status).toBe(3);
    const conflicting = await landFixture({ conflict: true });
    const conflict = await landRun(conflicting, landArguments(conflicting, ['--trailer', LAND_TRAILER]));
    expect(conflict.status, conflict.stdout + conflict.stderr).toBe(3);
    expect(landReport(conflict).failure).toMatchObject({ phase: 'merge' });
    for (const fixture of [held, outside, conflicting]) {
      expect(await landVerificationEvents(fixture.root, 'start'), 'no verification started without a merge commit').toEqual([]);
    }
  }, LAND_TIMEOUT * 2);
});

// WI-0175: flag and clear accept the pseudo work items `steward` and `stability-improver`, and the classification
// starts no flagged agent. FIX-STEWARD-REPOSITORY and FIX-STABILITY-REPOSITORY are temporary repositories
// built with the WI-0110 cadence fixture, and the state script runs against them only through `--repository`.
// The steward state of such a repository is its own `steward.json` in the Git common directory, so no case reads
// or writes the live steward state, and none asserts what the live steward lock decides.

interface FlaggedStart {
  readonly workItemId: string;
  readonly stage: string;
  readonly agent: string;
  readonly prompt: string;
}

interface FlaggedReport {
  readonly start: readonly FlaggedStart[];
  readonly attention: ReadonlyArray<Record<string, unknown>>;
  readonly steward: Record<string, unknown>;
}

interface StateOutcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const WI0175_TIMEOUT = DISPATCH_INTEGRATION_TEST_TIME_LIMIT_MS;
const DISPATCH_AGENTS_SCHEMA = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';

/** The classification of `root` with DEFAULT_CONFIG, the pinned round limits and the given intervals. */
async function flaggedClassification(root: string, intervals: { readonly stewardEvery: number; readonly stabilityImproverEvery: number }): Promise<FlaggedReport> {
  const { DEFAULT_CONFIG } = await orchestratorLib();
  const config = { ...structuredClone(DEFAULT_CONFIG), ...ROUND_LIMITS, ...intervals };
  const { classifyRepository } = await preview() as unknown as { classifyRepository(root: string, options: unknown): FlaggedReport };
  return classifyRepository(root, { config });
}

/** The state script for `root`, with its exit status and both streams. */
async function stateOutcome(root: string, args: readonly string[]): Promise<StateOutcome> {
  try {
    const { stdout, stderr } = await execFileAsync('node', [join(scripts, 'sdlc-orchestrator-state.mjs'), ...args, '--repository', root], { encoding: 'utf8', env: gitEnvironment });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

function flaggedAgentEntries(report: FlaggedReport): ReadonlyArray<Record<string, unknown>> {
  return report.attention.filter((entry) => entry.kind === 'flagged-agent');
}

function startOf(report: FlaggedReport, id: string): FlaggedStart[] {
  return report.start.filter((entry) => entry.workItemId === id);
}

/** Every file below `directory` with its bytes, keyed by its path below `directory`; empty when there is none. */
async function filesBelow(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  let names: string[];
  try {
    names = await readdir(directory, { recursive: true });
  } catch {
    return found;
  }
  for (const name of names.sort()) {
    const path = join(directory, name);
    if ((await stat(path)).isFile()) found[name] = await readFile(path, 'utf8');
  }
  return found;
}

describe('sdlc-claude-entry flagged non-item agents (WI-0175)', () => {
  // SDLC-TEST-CASE: WI-0175-10000000_TC-STEWARD-FLAG-STOP
  it('WI-0175-10000000_TC-STEWARD-FLAG-STOP stops the steward while it is flagged and starts it again after clear', async () => {
    // The steward lock is the sdlc checkout's, so the scripts run from a disposable sdlc checkout: the live lock
    // decides nothing here. The consumer repository has WI-0001 to WI-0003 complete and WI-0004 planned.
    const sdlc = await disposableSdlc();
    const consumer = await consumerRepository();
    await write(consumer, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ stewardEvery: 2 }, null, 2)}\n`);
    const { classifyRepository } = await sdlcPreview(sdlc) as unknown as { classifyRepository(root: string): FlaggedReport };
    expect((await sdlcState(sdlc, consumer, ['steward-baseline'])).status, 'a baseline covering WI-0001 to WI-0003').toBe(0);
    await complete(consumer, 'WI-0005');
    expect(classifyRepository(consumer).steward, 'one uncovered work item is below stewardEvery').toMatchObject({ every: 2, due: false });

    const flag = await sdlcState(sdlc, consumer, ['flag', '--work-item', 'steward', '--by', 'sdlc-claude-entry', '--reason', 'the steward failed twice']);
    expect(flag.status, flag.stderr).toBe(0);
    const expected = { kind: 'flagged-agent', stage: 'needs-user', workItemId: 'steward', reason: 'flagged by sdlc-claude-entry: the steward failed twice' };
    const notDue = classifyRepository(consumer);
    expect(startOf(notDue, 'steward'), 'flagged, not due').toEqual([]);
    expect(flaggedAgentEntries(notDue), 'flagged, not due').toEqual([expected]);
    expect(await validateAgainstSchema(DISPATCH_AGENTS_SCHEMA, notDue), 'the flagged steward report validates against the closed response schema').toEqual([]);

    await complete(consumer, 'WI-0006');
    const flaggedDue = classifyRepository(consumer);
    expect(flaggedDue.steward, 'the steward is due').toMatchObject({ every: 2, due: true, completedSinceReview: ['WI-0005', 'WI-0006'] });
    expect(startOf(flaggedDue, 'steward'), 'flagged and due').toEqual([]);
    expect(flaggedAgentEntries(flaggedDue), 'flagged and due').toEqual([expected]);
    expect(flaggedDue.start.map((entry) => entry.workItemId), 'the classification still starts other agents').toContain('WI-0004');

    const cleared = await sdlcState(sdlc, consumer, ['clear', '--work-item', 'steward', '--key', 'needs-user']);
    expect(cleared.status, cleared.stderr).toBe(0);
    const after = classifyRepository(consumer);
    expect(flaggedAgentEntries(after), 'the flag is gone').toEqual([]);
    const entries = startOf(after, 'steward');
    expect(entries, 'the due steward starts again').toHaveLength(1);
    expect(entries[0]).toMatchObject({ stage: 'steward', agent: 'sdlc-steward' });
    expect(completedLine(entries[0]), 'the uncovered completed work items').toBe('Completed since the last review: WI-0005, WI-0006');
    expect(after.steward, 'the flag does not change the steward report').toEqual(flaggedDue.steward);
  }, WI0175_TIMEOUT);

  // SDLC-TEST-CASE: WI-0175-10000000_TC-STABILITY-FLAG-STOP
  it('WI-0175-10000000_TC-STABILITY-FLAG-STOP stops the stability improver while it is flagged, due or not, and starts it again after clear', async () => {
    const root = await cadenceFixture();
    const intervals = { stewardEvery: 1000, stabilityImproverEvery: 5 };
    expect((await stateOutcome(root, ['stability-baseline'])).status, 'a coverage record covering nothing').toBe(0);
    await complete(root, 'WI-0001', 'WI-0002', 'WI-0003', 'WI-0004');
    expect(improverEntries((await flaggedClassification(root, intervals)).start), 'four uncovered work items are below the threshold').toEqual([]);

    const flag = await stateOutcome(root, ['flag', '--work-item', 'stability-improver', '--by', 'sdlc-claude-entry', '--reason', 'the improver failed twice']);
    expect(flag.status, flag.stderr).toBe(0);
    const expected = { kind: 'flagged-agent', stage: 'needs-user', workItemId: 'stability-improver', reason: 'flagged by sdlc-claude-entry: the improver failed twice' };
    const below = await flaggedClassification(root, intervals);
    expect(improverEntries(below.start), 'flagged, below the threshold').toEqual([]);
    expect(flaggedAgentEntries(below), 'flagged, below the threshold').toEqual([expected]);
    expect(await validateAgainstSchema(DISPATCH_AGENTS_SCHEMA, below), 'the flagged stability improver report validates against the closed response schema').toEqual([]);

    await complete(root, 'WI-0005');
    const atThreshold = await flaggedClassification(root, intervals);
    expect(improverEntries(atThreshold.start), 'flagged, at the threshold').toEqual([]);
    expect(flaggedAgentEntries(atThreshold), 'flagged, at the threshold').toEqual([expected]);
    expect(atThreshold.start.map((entry) => entry.workItemId), 'the classification still starts other agents').toContain('WI-0020');

    const cleared = await stateOutcome(root, ['clear', '--work-item', 'stability-improver', '--key', 'needs-user']);
    expect(cleared.status, cleared.stderr).toBe(0);
    const after = await flaggedClassification(root, intervals);
    expect(flaggedAgentEntries(after), 'the flag is gone').toEqual([]);
    const entries = improverEntries(after.start);
    expect(entries, 'the due stability improver starts again').toHaveLength(1);
    expect(entries[0]).toMatchObject({ stage: 'stability-improver', agent: 'sdlc-stability-improver' });
    expect(completedLine(entries[0]), 'the uncovered completed work items').toBe('Completed since the last review: WI-0001, WI-0002, WI-0003, WI-0004, WI-0005');
  }, WI0175_TIMEOUT);

  // SDLC-TEST-CASE: WI-0175-10000000_TC-FLAG-REFUSED
  it('WI-0175-10000000_TC-FLAG-REFUSED refuses flag and clear for a name that is neither a work-item identifier nor a pseudo work item, and writes no state', async () => {
    const root = await cadenceFixture();
    const items = join(root, '.git', 'sdlc-orchestrator', 'items');
    const before = await filesBelow(items);
    for (const name of ['reviewer', 'Steward', 'stability-improver-2', 'WI-0001-x']) {
      const flag = await stateOutcome(root, ['flag', '--work-item', name, '--by', 'sdlc-claude-entry', '--reason', 'failed twice']);
      expect(flag.status, `flag ${name}`).toBe(1);
      expect(flag.stderr, `flag ${name}`).toContain('is not a work-item identifier');
      const clear = await stateOutcome(root, ['clear', '--work-item', name, '--key', 'needs-user']);
      expect(clear.status, `clear ${name}`).toBe(1);
      expect(clear.stderr, `clear ${name}`).toContain('is not a work-item identifier');
    }
    expect(await filesBelow(items), 'no orchestrator item state written').toEqual(before);

    const steward = await stateOutcome(root, ['flag', '--work-item', 'steward', '--by', 'sdlc-claude-entry', '--reason', 'failed twice']);
    expect(steward.status, 'the refusals come from the name check, not from the repository').toBe(0);
    expect(Object.keys(await filesBelow(items)), 'the steward flag writes one item state').toEqual(['steward.json']);
  }, WI0175_TIMEOUT);
});
