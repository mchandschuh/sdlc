/** WI-0384: the dispatch preview and `wait-planning` with dependencies on other repositories' work items. */
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  childEnvironment,
  cleanupTemporaryDirectories,
  pinRoundLimits,
  preview,
  runStateScript,
  scripts,
  type ProcessRun,
} from '../support/claude-entry-dispatch.js';
import {
  commitFiles,
  createRepository,
  git,
  globalReference,
  removeTemporaryDirectories,
  runMain,
  temporaryDirectory,
  workItemRecord,
  writeFileIn,
  writeRegistry,
} from '../support/repository-registry.js';

const TIMEOUT = 90_000;
const A = 'github.com/example/a';
const B = 'github.com/example/b';
const C = 'github.com/example/c';
const D = 'github.com/example/d';
const AGENTS_SCHEMA = 'sdlc-cli-work-item-dispatch-agents/v1/sdlc-cli-work-item-dispatch-agents.schema.json';

afterEach(async () => {
  await removeTemporaryDirectories();
  await cleanupTemporaryDirectories();
});

interface Item {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly dependsOn?: readonly string[];
}

interface Report {
  readonly items: readonly Item[];
  readonly start: readonly { readonly workItemId: string; readonly stage: string; readonly agent: string }[];
  readonly ask: readonly { readonly key: string; readonly blocks: readonly string[] }[];
}

function requestPathOf(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function recordPathOf(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item.json`;
}

function requestText(dependsOn: readonly string[] = [], extra = ''): string {
  const declared = dependsOn.length === 0 ? '' : `dependsOn:\n${dependsOn.map((entry) => `  - ${entry}\n`).join('')}`;
  return `---\ntitle: A request\npriority: medium\n${extra}${declared}---\n\nA request.\n`;
}

const REJECTED = 'acceptance:\n  decision: rejected\n  reason: Not wanted.\n  guidelinesVersion: null\n  decidedBy: tests\n  decidedAt: 2026-01-01T00:00:00Z\n';

/** Commits the request, also when its text is the committed one already. */
async function commitRequest(root: string, workItemId: string, dependsOn: readonly string[] = [], extra = ''): Promise<void> {
  await writeFileIn(root, requestPathOf(workItemId), requestText(dependsOn, extra));
  await git(root, ['add', '--all', '--', '.']);
  await git(root, ['commit', '--quiet', '--allow-empty', '-m', `request ${workItemId}`]);
}

async function commitRecord(root: string, workItemId: string, status: string, dependsOn: readonly string[] = []): Promise<void> {
  await commitFiles(root, { [recordPathOf(workItemId)]: await workItemRecord(root, workItemId, status, dependsOn) }, `${workItemId} ${status}`);
}

interface Home {
  readonly parent: string;
  readonly home: string;
}

async function temporaryHome(): Promise<Home> {
  return { parent: await temporaryDirectory('sdlc-wi0384-preview-'), home: await temporaryDirectory('sdlc-wi0384-home-') };
}

async function register(home: string, roots: readonly string[]): Promise<void> {
  await writeRegistry(home, Object.fromEntries(roots.map((root, index) => [String(index + 1).repeat(32).slice(0, 32), [root]])));
}

/** A repository of the fixtures with the round limits the classifications of these tests use. */
async function repository(parent: string, directory: string, workItems: Readonly<Record<string, { readonly status: string }>>): Promise<string> {
  const origin = `https://github.com/example/${directory.toLowerCase()}.git`;
  const root = await createRepository(parent, directory, { origin, workItems });
  await pinRoundLimits(root);
  return root;
}

/** The dispatch preview of `root` with `home` as HOME, checked against the schema of the agents' classification. */
async function classify(root: string, home: string): Promise<Report & { item(workItemId: string): Item }> {
  const saved = { HOME: process.env.HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  try {
    const { classifyRepository } = await preview();
    const report = classifyRepository(root) as unknown as Report;
    expect(await validateAgainstSchema(AGENTS_SCHEMA, report)).toEqual([]);
    return { ...report, item: (workItemId) => report.items.find((item) => item.workItemId === workItemId)! };
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function startsOf(report: Report, workItemId: string): readonly string[] {
  return report.start.filter((entry) => entry.workItemId === workItemId).map((entry) => entry.stage);
}

function asksOf(report: Report, workItemId: string): number {
  return report.ask.filter((entry) => entry.blocks.includes(workItemId)).length;
}

async function stateCommand(root: string, home: string, args: readonly string[]): Promise<ProcessRun> {
  return runStateScript(scripts, root, args, childEnvironment(home, undefined));
}

async function waitPlanning(root: string, home: string, workItemId: string, on: readonly string[]): Promise<ProcessRun> {
  return stateCommand(root, home, ['wait-planning', '--work-item', workItemId, ...on.flatMap((value) => ['--on', value]), '--by', 'sdlc-planner', '--reason', 'r']);
}

async function recordedWait(root: string, home: string, workItemId: string): Promise<unknown> {
  const run = await stateCommand(root, home, ['status']);
  return (JSON.parse(run.stdout) as { items: Record<string, { planningWait?: { on?: unknown } }> }).items[workItemId]?.planningWait?.on;
}

describe('the dispatch preview with dependencies on other repositories (WI-0384)', () => {
  // SDLC-TEST-CASE: WI-0384-10000000_TC-PREVIEW-HOLDS
  it('WI-0384-10000000_TC-PREVIEW-HOLDS the preview holds a request on a foreign work item and starts no planner', async () => {
    const { parent, home } = await temporaryHome();
    const planned = { status: 'planned' };
    const a = await repository(parent, 'A', { 'WI-0001': planned, 'WI-0002': planned });
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, requestId: 'WI-0002' });
    const c = await createRepository(parent, 'C', { origin: `https://${C}.git`, workItems: { 'WI-0002': planned } });
    await register(home, [a, b, c]);
    const reference = globalReference(B, 'WI-0002');
    await commitRequest(a, 'WI-0003', ['WI-0001', reference]);

    const held = async (label: string, cause: string, name: string): Promise<void> => {
      const report = await classify(a, home);
      expect(report.item('WI-0003').stage, label).toBe('blocked');
      expect(report.item('WI-0003').dependsOn, label).toEqual([reference]);
      expect(report.item('WI-0003').reason, label).toContain(`${name} (${cause}`);
      expect(startsOf(report, 'WI-0003'), label).toEqual([]);
    };
    await held('request only', 'not planned', 'B/WI-0002');
    await writeFileIn(a, '.git/sdlc-orchestrator/config.json', `${JSON.stringify({ reviewRounds: 3, strategyRounds: 3, scoring: 'on' })}\n`);
    await held('request only, scoring on', 'not planned', 'B/WI-0002');
    await pinRoundLimits(a);
    await git(b, ['switch', '--quiet', '-c', 'WI-0002-planning']);
    await commitRecord(b, 'WI-0002', 'planned');
    await git(b, ['switch', '--quiet', 'master']);
    await writeFileIn(b, recordPathOf('WI-0002'), await workItemRecord(b, 'WI-0002', 'planned'));
    await held('working tree and planning branch', 'not planned', 'B/WI-0002');
    await git(b, ['clean', '--quiet', '--force', '-d']);
    await git(b, ['rm', '--quiet', '-r', '.docs/work-items/WI-0002']);
    await git(b, ['commit', '--quiet', '-m', 'remove']);
    await held('no work item', 'missing', 'B/WI-0002');
    await register(home, [a, c]);
    await held('not registered', 'repository unavailable', `${B}/WI-0002`);
    await register(home, [a, join(parent, 'gone'), c]);
    await held('directory missing', 'repository unavailable', `${B}/WI-0002`);

    await register(home, [a, b, c]);
    await commitRecord(b, 'WI-0002', 'planned');
    const report = await classify(a, home);
    expect(report.item('WI-0003').stage).toBe('plan');
    expect(startsOf(report, 'WI-0003')).toEqual(['plan']);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-PREVIEW-DEAD-DEPENDENCY
  it('WI-0384-10000000_TC-PREVIEW-DEAD-DEPENDENCY the preview asks the user for a dead declared wait and ends a recorded one', async () => {
    const { parent, home } = await temporaryHome();
    const a = await repository(parent, 'A', {});
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, requestId: 'WI-0002' });
    await register(home, [a, b]);
    const reference = globalReference(B, 'WI-0002');
    await commitRequest(a, 'WI-0004');

    const dead = [['withdrawn', 'status: withdrawn\n'], ['rejected', REJECTED]] as const;
    for (const [word, extra] of dead) {
      await commitRequest(b, 'WI-0002', [], extra);
      await commitRequest(a, 'WI-0003', [reference]);
      const report = await classify(a, home);
      expect(report.item('WI-0003').stage, word).toBe('needs-user');
      expect(report.item('WI-0003').reason, word).toContain('B/WI-0002');
      expect(report.item('WI-0003').reason, word).toContain(word);
      expect(asksOf(report, 'WI-0003'), word).toBe(1);
      expect(startsOf(report, 'WI-0003'), word).toEqual([]);
      // The same wait, recorded by a planner instead of declared, ends.
      expect((await waitPlanning(a, home, 'WI-0004', [reference])).status).toBe(0);
      const recorded = await classify(a, home);
      expect(recorded.item('WI-0004').stage, word).toBe('plan');
      expect(startsOf(recorded, 'WI-0004'), word).toEqual(['plan']);
    }
    for (const status of ['abandoned', 'withdrawn']) {
      await commitRecord(b, 'WI-0002', status);
      const report = await classify(a, home);
      for (const id of ['WI-0003', 'WI-0004']) {
        expect(report.item(id).stage, `${status} ${id}`).toBe('plan');
        expect(report.item(id).reason, `${status} ${id}`).toContain(`B/WI-0002 is ${status}`);
        expect(startsOf(report, id), `${status} ${id}`).toEqual(['plan']);
      }
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-PREVIEW-CYCLE
  it('WI-0384-10000000_TC-PREVIEW-CYCLE the preview reports a declared or recorded cycle across repositories', async () => {
    const { parent, home } = await temporaryHome();
    const a = await repository(parent, 'A', {});
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, workItems: {} });
    await register(home, [a, b]);
    await commitRequest(b, 'WI-0002', ['WI-0003']);
    await commitRequest(b, 'WI-0003', [globalReference(A, 'WI-0001')]);
    const reference = globalReference(B, 'WI-0002');
    await commitRequest(a, 'WI-0001', [reference]);

    const reported = async (label: string): Promise<void> => {
      const report = await classify(a, home);
      expect(report.item('WI-0001').stage, label).toBe('needs-user');
      expect(report.item('WI-0001').reason, label).toContain('WI-0001 -> B/WI-0002 -> B/WI-0003 -> WI-0001');
      expect(asksOf(report, 'WI-0001'), label).toBe(1);
      expect(startsOf(report, 'WI-0001'), label).toEqual([]);
    };
    await reported('declared');
    await commitRequest(a, 'WI-0001');
    expect((await waitPlanning(a, home, 'WI-0001', [reference])).status).toBe(0);
    await reported('recorded');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-WAIT-PLANNING
  it('WI-0384-10000000_TC-WAIT-PLANNING wait-planning records a global reference and holds the item until it is planned', async () => {
    const { parent, home } = await temporaryHome();
    const a = await repository(parent, 'A', {});
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, requestId: 'WI-0002' });
    const d = await createRepository(parent, 'D', { origin: `https://${D}.git`, workItems: { 'WI-0001': { status: 'planned' } } });
    await register(home, [a, b]);
    await commitRequest(a, 'WI-0003');
    await commitRequest(a, 'WI-0004');
    const foreign = globalReference(B, 'WI-0002');
    const unregistered = globalReference(D, 'WI-0001');

    expect((await waitPlanning(a, home, 'WI-0004', [foreign, 'WI-0003'])).status).toBe(0);
    expect((await waitPlanning(a, home, 'WI-0004', [foreign, globalReference(A, 'WI-0003'), unregistered])).status).toBe(0);
    expect(await recordedWait(a, home, 'WI-0004')).toEqual([foreign, 'WI-0003', unregistered]);
    const item = (await classify(a, home)).item('WI-0004');
    expect(item.stage).toBe('blocked');
    expect(item.dependsOn).toEqual([foreign, 'WI-0003', unregistered]);
    for (const part of ['B/WI-0002 (not planned)', 'WI-0003', '(repository unavailable)']) expect(item.reason).toContain(part);

    await commitRecord(b, 'WI-0002', 'planned');
    const first = (await classify(a, home)).item('WI-0004');
    expect(first.dependsOn).toEqual(['WI-0003', unregistered]);
    expect(first.reason).not.toContain('WI-0002');
    await commitRecord(a, 'WI-0003', 'planned');
    const second = (await classify(a, home)).item('WI-0004');
    expect(second.dependsOn).toEqual([unregistered]);
    expect(second.reason).not.toContain('WI-0003');
    await register(home, [a, b, d]);
    const released = await classify(a, home);
    expect(released.item('WI-0004').stage).toBe('plan');
    expect(startsOf(released, 'WI-0004')).toEqual(['plan']);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-WAIT-PLANNING-REFUSALS
  it('WI-0384-10000000_TC-WAIT-PLANNING-REFUSALS wait-planning refuses other forms and the waiting item itself', async () => {
    const { parent, home } = await temporaryHome();
    const a = await repository(parent, 'A', {});
    await register(home, [a]);
    await commitRequest(a, 'WI-0003');
    await commitRequest(a, 'WI-0004');
    expect((await waitPlanning(a, home, 'WI-0004', ['WI-0003'])).status).toBe(0);
    const task = `sdlc://repo/${encodeURIComponent(B)}/WI-0002#steps%2FWI-0002-20000000-implementation.yaml%23task/WI-0002-20000000`;
    for (const value of [task, 'B/WI-0002', 'wi-0002', globalReference(A, 'WI-0004')]) {
      const run = await waitPlanning(a, home, 'WI-0004', [value]);
      expect(run.status, value).toBe(1);
      const lines = `${run.stderr}${run.stdout}`.split('\n').filter(Boolean);
      expect(lines, value).toHaveLength(1);
      expect(lines[0], value).toContain('--on');
      expect(lines[0], value).toContain(value);
      expect(await recordedWait(a, home, 'WI-0004'), value).toEqual(['WI-0003']);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-BARE-UNCHANGED
  it('WI-0384-10000000_TC-BARE-UNCHANGED dependencies on bare identifiers are declared, held and shown as before', async () => {
    const { parent, home } = await temporaryHome();
    const a = await repository(parent, 'A', { 'WI-0006': { status: 'active' } });
    await register(home, [a]);
    await commitRequest(a, 'WI-0001', [], REJECTED);
    await commitRequest(a, 'WI-0002');
    const json = async (args: readonly string[]): Promise<string> => {
      const run = await runMain([...args, '--json'], a, home);
      expect(run.code, `${args.join(' ')}: ${run.stderr}`).toBe(0);
      return run.stdout;
    };
    const created = JSON.parse(await json(['work-item', 'new', '--title', 'Waits', '--authored-by', 'tests', '--from-repository', 'a', '--depends-on', 'WI-0001'])) as { workItemId: string };
    await json(['work-item', 'new', 'edit', '--work-item', created.workItemId, '--add-dependency', 'WI-0002']);
    expect(await git(a, ['show', `master:${requestPathOf(created.workItemId)}`])).toContain('\ndependsOn:\n  - WI-0001\n  - WI-0002\n');

    const core = JSON.parse(await json(['work-item', 'dispatch'])) as { items: Item[] };
    const waiting = core.items.find((item) => item.workItemId === created.workItemId)!;
    expect(waiting.reason).toBe('request waits on dependencies without a work-item.json: WI-0001 (rejected), WI-0002');
    expect((await classify(a, home)).item(created.workItemId).reason).toBe('waits for planning of WI-0001 (rejected), WI-0002');

    await commitRequest(a, 'WI-0004', ['WI-0005']);
    await commitRequest(a, 'WI-0005', ['WI-0004']);
    await commitRecord(a, 'WI-0007', 'planned', ['WI-0006']);
    const cycle = await classify(a, home);
    for (const id of ['WI-0004', 'WI-0005', 'WI-0007']) expect(cycle.item(id).stage, id).toBe('blocked');
    const next = JSON.parse(await json(['work-item', 'next'])) as { findings: string[] };
    expect(next.findings).toEqual([]);
    await commitRecord(a, 'WI-0006', 'complete');
    expect((await classify(a, home)).item('WI-0007').stage).not.toBe('blocked');

    for (const args of [['work-item', 'list'], ['work-item', 'summary', '--work-item', created.workItemId], ['work-item', 'summary', '--work-item', 'WI-0007']]) {
      const human = await runMain(args, a, home);
      expect(human.stdout).not.toContain('Depends on');
      expect(await json(args)).not.toContain('"dependsOn"');
    }
  }, TIMEOUT);
});
