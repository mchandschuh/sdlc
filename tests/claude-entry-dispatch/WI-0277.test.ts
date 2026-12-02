/**
 * Tests of WI-0277: a test about the dispatch preview, the state script or the dispatch classification goes in a
 * file of its own work item, `tests/claude-entry-dispatch/<work-item id>.test.ts`, and not at the end of
 * tests/claude-entry-dispatch.test.ts, so two work items never append at the same place. The shared helpers come
 * from tests/support/claude-entry-dispatch.ts. This file is the first of its kind.
 */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classify, cleanupTemporaryDirectories, fixture, git, trackTemporaryDirectory } from '../support/claude-entry-dispatch.js';

afterEach(cleanupTemporaryDirectories);

const repositoryRoot = resolve(import.meta.dirname, '..', '..');
const SHARED_FILE = 'tests/claude-entry-dispatch.test.ts';
// Sized as WI-0106 sizes the limits of tests/claude-entry-dispatch.test.ts: the tests start many git processes, and a shared CPU stretches them several times.
const DISPATCH_TEST_TIME_LIMIT_MS = 120_000;

type Layout = 'file-per-work-item' | 'shared-file';

/**
 * Builds a repository whose first commit holds tests/claude-entry-dispatch.test.ts of the checkout under test, makes
 * two branches from it that each add one test under their own made-up work-item id in the given layout, and
 * rebases the second branch onto the first.
 */
async function rebaseTwoWorkItems(layout: Layout): Promise<{ status: number; conflicted: string[]; files: string[] }> {
  const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-claude-entry-dispatch-rebase-')));
  await git(directory, ['init', '--quiet', '--initial-branch=master']);
  const source = await readFile(join(repositoryRoot, SHARED_FILE), 'utf8');
  await mkdir(join(directory, 'tests'), { recursive: true });
  await writeFile(join(directory, SHARED_FILE), source);
  await git(directory, ['add', '--', SHARED_FILE]);
  await git(directory, ['commit', '--quiet', '-m', 'base']);
  const ids = ['WI-9001', 'WI-9002'];
  for (const id of ids) {
    await git(directory, ['checkout', '--quiet', '-b', id, 'master']);
    const block = `describe('${id}', () => {\n  it('${id} classifies a fixture', async () => {\n    expect(await classify(await fixture())).toBeDefined();\n  });\n});\n`;
    const path = layout === 'file-per-work-item' ? `tests/claude-entry-dispatch/${id}.test.ts` : SHARED_FILE;
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), layout === 'file-per-work-item' ? block : `${source}\n${block}`);
    await git(directory, ['add', '--', path]);
    await git(directory, ['commit', '--quiet', '-m', id]);
  }
  let status = 0;
  try {
    await git(directory, ['rebase', ids[0]]);
  } catch (error) {
    status = Number((error as { code?: number }).code ?? 1);
  }
  const conflicted = (await git(directory, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
  if (status !== 0) await git(directory, ['rebase', '--abort']);
  const files = (await git(directory, ['ls-tree', '-r', '--name-only', 'HEAD'])).split('\n').filter(Boolean);
  return { status, conflicted, files };
}

describe('dispatch tests of their own file per work item (WI-0277)', { timeout: DISPATCH_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0277-10000000_TC-DISPATCH-HELPERS
  it('WI-0277-10000000_TC-DISPATCH-HELPERS builds the dispatch fixture repository and classifies it through the shared helper module without importing the shared test file', async () => {
    const stages = await classify(await fixture());
    expect(stages['WI-0001']?.stage, 'the written work item').toBe('plan');
    expect(stages['WI-0002']?.stage, 'the planned work item').toBe('implement');
    expect(stages['WI-0003']?.stage, 'the planned work item that depends on a planned one').toBe('blocked');

    const importsSharedTest = /\bfrom\s+['"][^'"]*claude-entry-dispatch\.test(?:\.js|\.ts)?['"]/u;
    for (const file of [import.meta.filename, join(repositoryRoot, 'tests', 'support', 'claude-entry-dispatch.ts')]) {
      expect(importsSharedTest.test(await readFile(file, 'utf8')), `${file} imports ${SHARED_FILE}`).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0277-10000000_TC-DISPATCH-REBASE
  it('WI-0277-10000000_TC-DISPATCH-REBASE rebases two work items that add dispatch tests in files of their own without a conflict, and conflicts at the end of the shared file', async () => {
    const own = await rebaseTwoWorkItems('file-per-work-item');
    expect(own.status, 'rebase of files per work item').toBe(0);
    expect(own.conflicted).toEqual([]);
    expect(own.files).toEqual(expect.arrayContaining(['tests/claude-entry-dispatch/WI-9001.test.ts', 'tests/claude-entry-dispatch/WI-9002.test.ts', SHARED_FILE]));

    const control = await rebaseTwoWorkItems('shared-file');
    expect(control.status, 'rebase of blocks appended to the shared file').not.toBe(0);
    expect(control.conflicted).toContain(SHARED_FILE);
  });
});
