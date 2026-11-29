import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { guardedRepositoryRoot } from './support/live-work-items-guard.js';

// WI-0107: agents keep temporary files in `.claude/.scratch/<id>/` of their worktree. vitest must not
// collect test files there, and must still collect every test file under `tests/`. The collection root
// is a temporary directory; the repository's working tree and its scratch directories are never written.

const root = guardedRepositoryRoot;
const vitest = join(root, 'node_modules/vitest/vitest.mjs');
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface ChildRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** List the test files vitest collects for `collectionRoot` with the repository's vitest.config.ts. */
function listCollectedFiles(collectionRoot: string): Promise<ChildRun> {
  const args = [vitest, 'list', '--filesOnly', '--json', '--root', collectionRoot, '--config', join(root, 'vitest.config.ts')];
  return new Promise((resolvePromise) => {
    execFile(process.execPath, args, { cwd: collectionRoot, env: { ...process.env, NO_COLOR: '1' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

/**
 * FIX-COLLECTION-ROOT: a temporary root whose `tests/` mirrors the names of the repository's
 * `tests/*.test.ts` files, and whose `.claude/.scratch/WI-0000/` holds one collectable test file named
 * like one of them.
 */
async function createCollectionRoot(): Promise<{ collectionRoot: string; testFiles: string[]; scratchFile: string }> {
  const collectionRoot = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-vitest-collection-')));
  temporaryDirectories.push(collectionRoot);
  const names = (await readdir(join(root, 'tests'), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => entry.name)
    .sort();
  expect(names.length).toBeGreaterThan(0);
  const body = "import { expect, it } from 'vitest';\n\nit('runs', () => {\n  expect(true).toBe(true);\n});\n";
  await mkdir(join(collectionRoot, 'tests'), { recursive: true });
  for (const name of names) await writeFile(join(collectionRoot, 'tests', name), body);
  const scratchFile = join('.claude', '.scratch', 'WI-0000', names[0]!);
  await mkdir(join(collectionRoot, '.claude', '.scratch', 'WI-0000'), { recursive: true });
  await writeFile(join(collectionRoot, scratchFile), body);
  return { collectionRoot, testFiles: names.map((name) => join('tests', name)), scratchFile };
}

describe('vitest test collection', () => {
  // SDLC-TEST-CASE: WI-0107-10000000_TC-SCRATCH-LEFT-OUT
  it('WI-0107-10000000_TC-SCRATCH-LEFT-OUT leaves a scratch test file out of the collected list and keeps every tests/ file', async () => {
    const { collectionRoot, testFiles, scratchFile } = await createCollectionRoot();

    const run = await listCollectedFiles(collectionRoot);
    expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
    const collected = (JSON.parse(run.stdout) as Array<{ file: string }>).map((entry) => relative(collectionRoot, entry.file).split(sep).join('/')).sort();

    expect(collected).not.toContain(scratchFile.split(sep).join('/'));
    expect(collected.filter((file) => file.startsWith('.claude/.scratch/'))).toEqual([]);
    expect(collected).toEqual(testFiles.map((file) => file.split(sep).join('/')).sort());
  }, 60_000);
});
