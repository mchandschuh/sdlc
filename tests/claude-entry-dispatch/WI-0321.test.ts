/**
 * Tests of WI-0321: `sdlc work-item paths-check` decides what an ownedPaths entry covers and what a forbiddenFileWrites entry
 * overlaps with the one implementation that `scopeRequestCheck` (the code behind `STATE scope-check`) calls, exported by
 * .claude/scripts/sdlc-dispatch-preview.mjs. The shared helpers come from tests/support/claude-entry-dispatch.ts.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/main.js';
import { cleanupTemporaryDirectories, commitAll, git, preview, trackTemporaryDirectory, write } from '../support/claude-entry-dispatch.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTemporaryDirectories();
});

const TEST_TIMEOUT_MS = 60_000;
const ID = 'WI-0001';
const BRANCH = 'WI-0001-fixture';
const TASK = 'WI-0001-20000000';
const OWNED_ENTRIES = ['src/a', 'docs/', 'x.md'];
const FORBIDDEN_ENTRIES = ['lib/', 'lib/keep', 'y.txt'];
const PATHS = ['src/a/b.ts', 'src/ab.ts', 'docs/z.md', 'x.md', 'x.mdx', 'lib/q.ts', 'lib/keep/f.ts', 'y.txt', 'y.txts'];
/** The paths an ownedPaths entry covers: equal to it or below it at a `/` boundary. */
const COVERED = ['src/a/b.ts', 'docs/z.md', 'x.md'];

interface SharedMatching {
  scopeRequestCheck(root: string, primary: string, workItemId: string, taskUid: string, paths: readonly string[]): {
    problems: string[];
    forbidden: Array<{ path: string; entry: string; nonGoal: string }>;
  };
  ownedPathCovers(entry: string, path: string): boolean;
  pathsOverlap(left: string, right: string): boolean;
  normalizePath(path: string): string;
  collectOwnedPaths(value: unknown, found: Set<string>): void;
}

async function repository(): Promise<string> {
  const root = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-shared-matching-')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, `.docs/work-items/${ID}/work-item.json`, `${JSON.stringify({
    workItemId: ID,
    status: 'active',
    title: 'Shared matching fixture',
    context: { mergeTarget: { branch: 'master' }, branch: { name: BRANCH, created: true } },
    nonGoals: [{ name: 'no-lib-and-y', forbiddenFileWrites: FORBIDDEN_ENTRIES, forbiddenFileReads: [] }],
  }, null, 2)}\n`);
  await write(root, `.docs/work-items/${ID}/steps/${TASK}-implementation.yaml`, `${JSON.stringify({
    workItemId: ID,
    taskUid: TASK,
    taskType: 'implementation',
    governance: { ownedPaths: OWNED_ENTRIES },
    task: { status: 'planned', intent: { ownedPaths: OWNED_ENTRIES }, result: null },
  }, null, 2)}\n`);
  await commitAll(root, 'base');
  await git(root, ['branch', BRANCH]);
  return root;
}

async function pathsCheck(root: string): Promise<{ owned: Map<string, readonly string[]>; forbidden: Map<string, readonly string[]> }> {
  const stdout: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const cwd = process.cwd();
  try {
    process.chdir(root);
    await main(['work-item', 'paths-check', '--work-item', ID, '--json']);
  } finally {
    process.chdir(cwd);
    vi.restoreAllMocks();
  }
  const report = JSON.parse(stdout.join('\n')) as { paths: Array<{ path: string; owners: string[]; forbidden: Array<{ entry: string }> }> };
  return {
    owned: new Map(report.paths.map((entry) => [entry.path, entry.owners])),
    forbidden: new Map(report.paths.map((entry) => [entry.path, entry.forbidden.map((hit) => hit.entry)])),
  };
}

describe('the matching that paths-check shares with scopeRequestCheck (WI-0321)', { timeout: TEST_TIMEOUT_MS }, () => {
  // SDLC-TEST-CASE: WI-0321-10000000_TC-SHARED-MATCHING
  it('WI-0321-10000000_TC-SHARED-MATCHING has paths-check and scopeRequestCheck decide what an entry covers and overlaps the same way', async () => {
    const matching = await preview() as unknown as SharedMatching;

    // The one implementation is exported: an entry covers a path equal to it or below it at a `/` boundary.
    expect(matching.ownedPathCovers('src/a', 'src/a/b.ts')).toBe(true);
    expect(matching.ownedPathCovers('src/a', 'src/a')).toBe(true);
    expect(matching.ownedPathCovers('src/a', 'src/ab.ts')).toBe(false);
    expect(matching.ownedPathCovers('src/a/b.ts', 'src/a')).toBe(false);
    expect(matching.pathsOverlap('src/a', 'src/a/b.ts')).toBe(true);
    expect(matching.pathsOverlap('src/a/b.ts', 'src/a')).toBe(true);
    expect(matching.pathsOverlap('src/a', 'src/ab.ts')).toBe(false);
    expect(matching.normalizePath('./docs/')).toBe('docs');
    const found = new Set<string>();
    matching.collectOwnedPaths({ governance: { ownedPaths: ['docs/'] }, task: { intent: { ownedPaths: [{ path: 'x.md' }] } } }, found);
    expect([...found].sort()).toEqual(['docs', 'x.md']);

    const root = await repository();
    // scopeRequestCheck keeps its results: a covered path is "already inside the ownedPaths" and a path under a
    // forbiddenFileWrites entry is listed with the entry and its non-goal, whichever task owns it.
    const scope = matching.scopeRequestCheck(root, 'master', ID, TASK, PATHS);
    expect(scope.problems).toEqual(COVERED.map((path) => `${path} is already inside the ownedPaths of ${TASK}`));
    expect(scope.forbidden).toEqual([
      { path: 'lib/q.ts', entry: 'lib', nonGoal: 'no-lib-and-y' },
      { path: 'lib/keep/f.ts', entry: 'lib', nonGoal: 'no-lib-and-y' },
      { path: 'lib/keep/f.ts', entry: 'lib/keep', nonGoal: 'no-lib-and-y' },
      { path: 'y.txt', entry: 'y.txt', nonGoal: 'no-lib-and-y' },
    ]);

    // paths-check on a branch that changes the same paths agrees with it for every path.
    await git(root, ['switch', '--quiet', BRANCH]);
    for (const path of PATHS) await write(root, path, `${path}\n`);
    await commitAll(root, 'change the same paths');
    await git(root, ['switch', '--quiet', 'master']);
    const report = await pathsCheck(root);
    for (const path of PATHS) {
      const coveredByScope = scope.problems.some((problem) => problem.startsWith(`${path} is already inside`));
      expect(report.owned.get(path)?.length === 1, `${path} owned`).toBe(coveredByScope);
      const scopeEntries = scope.forbidden.filter((hit) => hit.path === path).map((hit) => hit.entry);
      expect((report.forbidden.get(path) ?? []).map((entry) => matching.normalizePath(entry)), `${path} forbidden entries`).toEqual(scopeEntries);
    }
    expect([...report.owned.keys()].sort()).toEqual([...PATHS].sort());
    // Both are compared with the literal values too, not only with each other.
    expect(PATHS.filter((path) => report.owned.get(path)?.length === 1), 'owned by a task').toEqual(COVERED);
    expect(PATHS.filter((path) => (report.forbidden.get(path) ?? []).length > 0), 'inside a forbiddenFileWrites entry').toEqual(['lib/q.ts', 'lib/keep/f.ts', 'y.txt']);
    expect(report.forbidden.get('lib/keep/f.ts'), 'every entry, as written').toEqual(['lib/', 'lib/keep']);
    for (const path of ['src/ab.ts', 'x.mdx', 'y.txts']) {
      expect(report.owned.get(path), `${path} is owned by no task`).toEqual([]);
      expect(report.forbidden.get(path), `${path} is in no forbidden entry`).toEqual([]);
    }
  });
});
