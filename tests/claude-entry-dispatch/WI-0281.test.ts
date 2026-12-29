/**
 * Test of WI-0281 for the dispatch preview (.claude/scripts/sdlc-dispatch-preview.mjs, through the classification of
 * src/core/work-item-dispatch-agents.ts): the dependency resolution reads the registered repositories from
 * ~/.sdlc/registry.json. Repository B is a temporary repository whose origin is configured and never fetched; HOME is a
 * temporary directory for the one classification and SDLC_CONFIG is unset, so no user configuration is read. The
 * shared helpers come from tests/support/claude-entry-dispatch.ts.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupTemporaryDirectories, commitAll, fixture, git, ITEMS, preview, trackTemporaryDirectory, workItem, write,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
const FOREIGN_ID = 'example.invalid/owner/foreign';

afterEach(cleanupTemporaryDirectories);

interface Classification {
  readonly workItemId: string;
  readonly stage: string;
  readonly dependsOn?: readonly string[];
  readonly reason: string;
}

/** FIX-FOREIGN-REPOSITORIES: repository B, whose master holds WI-0002 with the given status. */
async function foreignRepository(status: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0281-foreign-')));
  trackTemporaryDirectory(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['remote', 'add', 'origin', `https://${FOREIGN_ID}.git`]);
  await write(root, 'README.md', '# Foreign fixture\n');
  await write(root, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', status));
  await commitAll(root, 'foreign fixture');
  return root;
}

/** classifyRepository(root) with a temporary HOME whose registry.json registers `roots` (id to roots) and no configuration. */
async function classifyWithRegistry(root: string, roots: Readonly<Record<string, readonly string[]>>): Promise<Map<string, Classification>> {
  const home = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0281-home-')));
  const repositories = Object.fromEntries(Object.entries(roots).map(([id, list]) => [id, { roots: list }]));
  await write(home, '.sdlc/registry.json', `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/registry/v1', repositories }, null, 2)}\n`);
  const saved = { HOME: process.env.HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  try {
    const { classifyRepository } = await preview();
    return new Map((classifyRepository(root).items as unknown as readonly Classification[]).map((item) => [item.workItemId, item]));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('sdlc-claude-entry dispatch preview with the repository registry (WI-0281)', () => {
  // SDLC-TEST-CASE: WI-0281-10000000_TC-PREVIEW-REGISTRY
  it('WI-0281-10000000_TC-PREVIEW-REGISTRY classifies a dependency on a repository registered only in registry.json from that repository\'s primary branch', async () => {
    const foreign = await foreignRepository('complete');
    const idOfForeign = createHash('sha256').update(FOREIGN_ID).digest('hex').slice(0, 32);
    const entry = `sdlc://repo/${encodeURIComponent(FOREIGN_ID)}/WI-0002#work-item.json%23work-item/WI-0002`;
    const root = await fixture();
    await write(root, `${ITEMS}/WI-0010/work-item.json`, workItem('WI-0010', 'planned', { dependsOn: [entry] }));
    await commitAll(root, 'WI-0010 depends on the foreign work item');

    const complete = await classifyWithRegistry(root, { [idOfForeign]: [foreign] });
    expect(complete.get('WI-0010')?.stage).toBe('implement');

    await write(foreign, `${ITEMS}/WI-0002/work-item.json`, workItem('WI-0002', 'active'));
    await commitAll(foreign, 'WI-0002 active');
    const active = await classifyWithRegistry(root, { [idOfForeign]: [foreign] });
    expect(active.get('WI-0010')?.stage).toBe('blocked');
    expect(active.get('WI-0010')?.dependsOn).toEqual([entry]);
    expect(active.get('WI-0010')?.reason).toContain(`${foreign.split('/').at(-1)}/WI-0002 (incomplete)`);

    // The registry does not name the repository: it is unavailable, not found some other way.
    const unnamed = await classifyWithRegistry(root, { [createHash('sha256').update(root).digest('hex').slice(0, 32)]: [root] });
    expect(unnamed.get('WI-0010')?.stage).toBe('blocked');
    expect(unnamed.get('WI-0010')?.reason).toContain(`${FOREIGN_ID}/WI-0002 (repository unavailable)`);
  }, TIMEOUT);
});
