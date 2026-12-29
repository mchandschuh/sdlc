/**
 * Tests of WI-0308: the dispatch classification records no waits for a work-item.json whose status is `withdrawn` or
 * `abandoned`, so such a record raises no work item it depends on (its effectivePriority, priorityFrom, unblocks and
 * unblocksWeight), directly or through a chain of waiters, while a `deferred` record keeps waiting as before. Every test
 * builds a temporary Git repository on master (FIX-WAITERS-REPOSITORY) with the shared helpers of
 * tests/support/claude-entry-dispatch.ts and classifies it through the dispatch preview adapter (`classifyRepository`,
 * which runs the built classification of src/core/work-item-dispatch-agents.ts from dist/). No test reads this
 * repository's own `.docs` data, the user's HOME or configuration, or the network.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanupTemporaryDirectories, commitAll, git, ITEMS, preview, ROUND_LIMITS, scripts, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;

interface WaitingEntry {
  readonly workItemId: string;
  readonly stage: string;
  readonly priority?: string;
  readonly effectivePriority?: string;
  readonly priorityFrom?: string;
  readonly unblocks?: readonly string[];
  readonly unblocksWeight?: number;
}

interface WaitingReport {
  readonly items: readonly WaitingEntry[];
  readonly start: ReadonlyArray<{ readonly workItemId: string; readonly stage: string; readonly agent: string }>;
}

const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0308-home-')));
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
  await cleanupTemporaryDirectories();
});

/** FIX-WAITERS-REPOSITORY: a temporary Git repository on master whose files are committed once. */
async function waitersRepository(files: Readonly<Record<string, string>>): Promise<string> {
  const root = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0308-')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  await commitAll(root, 'fixture');
  return root;
}

/** The work-item.json of one work item of the fixture, at the given status, priority and dependsOn. */
function record(id: string, status: string, priority: string, dependsOn: readonly string[] = []): [string, string] {
  return [`${ITEMS}/${id}/work-item.json`, workItem(id, status, { priority, dependsOn })];
}

/** The dispatch classification of `root` with the round limits and three implementer slots, so every planned item starts. */
async function classify(root: string): Promise<{ item(id: string): WaitingEntry | undefined; started(id: string): boolean; order(id: string): number }> {
  const { DEFAULT_CONFIG } = (await import(join(scripts, 'sdlc-orchestrator-lib.mjs'))) as { DEFAULT_CONFIG: { caps: Record<string, number> } };
  const config = { ...structuredClone(DEFAULT_CONFIG), ...ROUND_LIMITS, caps: { ...DEFAULT_CONFIG.caps, implementer: 3 } };
  const { classifyRepository } = (await preview()) as unknown as { classifyRepository(root: string, options: { config: unknown }): WaitingReport };
  const report = classifyRepository(root, { config });
  return {
    item: (id) => report.items.find((entry) => entry.workItemId === id),
    started: (id) => report.start.some((entry) => entry.workItemId === id),
    order: (id) => report.start.findIndex((entry) => entry.workItemId === id),
  };
}

describe('sdlc-claude-entry dispatch waits of withdrawn and abandoned records (WI-0308)', () => {
  // SDLC-TEST-CASE: WI-0308-10000000_TC-WITHDRAWN-WAITER
  it('WI-0308-10000000_TC-WITHDRAWN-WAITER a withdrawn work-item.json raises none of the work items it depends on and starts nothing', async () => {
    const root = await waitersRepository(Object.fromEntries([
      record('WI-0001', 'planned', 'low'),
      record('WI-0002', 'planned', 'medium'),
      record('WI-0003', 'withdrawn', 'urgent', ['WI-0001']),
    ]));
    const result = await classify(root);
    expect(result.item('WI-0001'), 'keeps its own priority').toMatchObject({ priority: 'low', effectivePriority: 'low', unblocks: [], unblocksWeight: 0 });
    expect(result.item('WI-0001'), 'no priorityFrom').not.toHaveProperty('priorityFrom');
    expect(result.item('WI-0003')?.stage, 'withdrawn stays other').toBe('other');
    expect(result.started('WI-0003'), 'no start entry names the withdrawn item').toBe(false);
    expect(result.order('WI-0002'), 'WI-0002 starts').toBeGreaterThanOrEqual(0);
    expect(result.order('WI-0002'), 'the medium item starts before the low one it would have been raised over').toBeLessThan(result.order('WI-0001'));
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0308-10000000_TC-WITHDRAWN-CHAIN
  it('WI-0308-10000000_TC-WITHDRAWN-CHAIN a withdrawn work item at the end of a chain raises no waiter along the chain', async () => {
    const root = await waitersRepository(Object.fromEntries([
      record('WI-0010', 'planned', 'low'),
      record('WI-0011', 'planned', 'medium', ['WI-0010']),
      record('WI-0012', 'withdrawn', 'urgent', ['WI-0011']),
    ]));
    const result = await classify(root);
    expect(result.item('WI-0011'), 'the waiter keeps its own priority').toMatchObject({ effectivePriority: 'medium', unblocks: [] });
    expect(result.item('WI-0011'), 'no priorityFrom').not.toHaveProperty('priorityFrom');
    expect(result.item('WI-0010'), 'raised to medium by WI-0011 and by nothing else').toMatchObject({
      effectivePriority: 'medium', priorityFrom: 'WI-0011', unblocks: ['WI-0011'], unblocksWeight: 2,
    });
    expect(result.item('WI-0012')?.stage, 'withdrawn stays other').toBe('other');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0308-10000000_TC-OTHER-STATUSES
  it('WI-0308-10000000_TC-OTHER-STATUSES an abandoned work item raises nothing, and a deferred work item keeps raising its dependency', async () => {
    const root = await waitersRepository(Object.fromEntries([
      record('WI-0020', 'planned', 'low'),
      record('WI-0021', 'abandoned', 'urgent', ['WI-0020']),
      record('WI-0023', 'planned', 'low'),
      record('WI-0022', 'deferred', 'urgent', ['WI-0023']),
    ]));
    const result = await classify(root);
    expect(result.item('WI-0020'), 'the abandoned item raises nothing').toMatchObject({ effectivePriority: 'low', unblocks: [] });
    expect(result.item('WI-0020'), 'no priorityFrom').not.toHaveProperty('priorityFrom');
    expect(result.item('WI-0023'), 'the deferred item keeps waiting').toMatchObject({
      effectivePriority: 'urgent', priorityFrom: 'WI-0022', unblocks: ['WI-0022'], unblocksWeight: 4,
    });
    expect(result.item('WI-0021')?.stage, 'abandoned stays other').toBe('other');
    expect(result.item('WI-0022')?.stage, 'deferred stays other').toBe('other');
    expect(result.started('WI-0021'), 'no start entry names the abandoned item').toBe(false);
    expect(result.started('WI-0022'), 'no start entry names the deferred item').toBe(false);
  }, TIMEOUT);
});
