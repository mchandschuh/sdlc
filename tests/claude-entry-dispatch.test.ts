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

  it('returns to review after rework, and asks the user after three review rounds', async () => {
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
