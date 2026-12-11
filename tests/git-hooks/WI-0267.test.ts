/**
 * Tests of WI-0267: the pre-commit hook refuses a commit that adds `work-item.json` to a work item whose request records
 * the decision `rejected`, in the index or on the primary branch. Each test builds a temporary repository (FIX-HOOK-REPO)
 * with the hooks installed and the real CLI built from this checkout, and a stored work-item fixture of tests/fixtures;
 * no test reads this repository's own `.docs` data.
 */
import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { defineReferencedTestCases } from '../support/test-strategy-fixture.js';
import { copyStoredWorkItemFixture } from '../support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const TIME_LIMIT_MS = 300_000;
const WORK_ITEM = 'WI-0032';
const REQUEST_PATH = `.docs/work-items/${WORK_ITEM}/work-item-request.md`;
const RECORD_PATH = `.docs/work-items/${WORK_ITEM}/work-item.json`;
const BASELINE_PATHS = ['.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts', '.claude', 'config'];

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout.trim();
}

async function runProcess(command: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** A request document in the front-matter form, with the decision when given. */
function request(decision?: 'accepted' | 'rejected'): string {
  return [
    '---', 'title: Hook fixture request', 'priority: medium',
    ...(decision === undefined ? [] : [
      'acceptance:', `  decision: ${decision}`, '  reason: "Decided by the test."', '  guidelinesVersion: 1', '  decidedBy: tests', '  decidedAt: 2026-12-01T18:00:00Z',
    ]),
    '---', '', 'The request.', '',
  ].join('\n');
}

interface HookRepository {
  readonly root: string;
  readonly home: string;
}

/**
 * FIX-HOOK-REPO: a repository on master with the installed hooks and the real CLI built from this checkout (bin/cli.js, dist/,
 * schemas/, package.json), and the request of WI-0032 committed on master as `committed`. The stored fixture of WI-0032 is
 * copied into the working tree afterwards, as the work-item.json and task records a planner would add.
 */
async function hookRepository(committed: string): Promise<HookRepository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0267-hook-')));
  temporaryDirectories.push(root);
  const home = join(root, 'home');
  await mkdir(join(root, 'bin'), { recursive: true });
  await cp(join(process.cwd(), 'bin/cli.js'), join(root, 'bin/cli.js'));
  await chmod(join(root, 'bin/cli.js'), 0o755);
  await cp(join(process.cwd(), 'dist'), join(root, 'dist'), { recursive: true });
  await cp(join(process.cwd(), 'schemas'), join(root, 'schemas'), { recursive: true });
  await cp(join(process.cwd(), 'package.json'), join(root, 'package.json'));
  await mkdir(join(root, '.claude/scripts'), { recursive: true });
  await cp(join(process.cwd(), '.claude/scripts/sdlc-configuration.mjs'), join(root, '.claude/scripts/sdlc-configuration.mjs'));
  await cp(join(process.cwd(), 'config'), join(root, 'config'), { recursive: true });
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\n');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/install.mjs'), await readFile(join(process.cwd(), 'scripts/install.mjs')));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(join(process.cwd(), 'scripts/git_hooks.mjs')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
  await mkdir(join(root, '.docs/work-items', WORK_ITEM), { recursive: true });
  await writeFile(join(root, REQUEST_PATH), committed);
  await commitWithoutHooks(root, [...BASELINE_PATHS, REQUEST_PATH], 'baseline with the request');
  return { root, home };
}

async function commitWithoutHooks(root: string, paths: readonly string[], message: string): Promise<void> {
  await git(root, ['add', '--', ...paths]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

/** Copies the stored fixture of WI-0032 (work-item.json, task records and their strategy) over the request and stages it. */
async function stagePlanning(repository: HookRepository): Promise<void> {
  const request = await readFile(join(repository.root, REQUEST_PATH), 'utf8');
  await copyStoredWorkItemFixture(repository.root, WORK_ITEM);
  await defineReferencedTestCases(repository.root, WORK_ITEM);
  await writeFile(join(repository.root, REQUEST_PATH), request);
  const record = JSON.parse(await readFile(join(repository.root, RECORD_PATH), 'utf8')) as { status: string; context: { mergeTarget: { branch: string }; branch: { created: boolean } } };
  record.status = 'planned';
  record.context.mergeTarget.branch = 'master';
  record.context.branch.created = false;
  await writeFile(join(repository.root, RECORD_PATH), `${JSON.stringify(record, null, 2)}\n`);
  await git(repository.root, ['add', '--', `.docs/work-items/${WORK_ITEM}`]);
}

async function tryCommit(repository: HookRepository, message: string): Promise<{ code: number | null; output: string }> {
  return runProcess('git', ['-C', repository.root, 'commit', '-m', message], { cwd: repository.root, env: { HOME: repository.home, SDLC_CONFIG: undefined } });
}

/** The finding of a refused commit: one line that names the work item, its request path and `rejected`, with its remediation. */
function expectRejectedFinding(output: string): void {
  const lines = output.split('\n').filter((line) => line.includes(REQUEST_PATH) && line.includes('rejected'));
  expect(lines, output).toHaveLength(1);
  expect(lines[0], output).toContain(WORK_ITEM);
  expect(lines[0], output).toMatch(/Remediation:\s*\S/u);
}

async function expectRefused(repository: HookRepository, label: string): Promise<void> {
  const head = await git(repository.root, ['rev-parse', 'HEAD']);
  const staged = await git(repository.root, ['diff', '--cached', '--name-status']);
  expect(staged, `${label}: the record is staged`).toContain(RECORD_PATH);

  const result = await tryCommit(repository, `${label} commit`);

  expect(result.code, `${label}\n${result.output}`).not.toBe(0);
  expectRejectedFinding(result.output);
  expect(await git(repository.root, ['rev-parse', 'HEAD']), `${label}: HEAD unchanged`).toBe(head);
  expect(await git(repository.root, ['diff', '--cached', '--name-status']), `${label}: the staged entries unchanged`).toBe(staged);
}

describe('pre-commit and a rejected request (WI-0267)', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0267-10000000_TC-HOOK-REFUSES-REJECTED
  it('WI-0267-10000000_TC-HOOK-REFUSES-REJECTED refuses to add work-item.json for a request rejected in the index or on the primary branch', async () => {
    // Rejected on master, and so in the index.
    const onMaster = await hookRepository(request('rejected'));
    await stagePlanning(onMaster);
    await expectRefused(onMaster, 'rejected on master');

    // A planning branch cut while the request had no decision; the rejection reaches master afterwards.
    const planning = await hookRepository(request());
    await git(planning.root, ['branch', `${WORK_ITEM}-planning`, 'master']);
    await writeFile(join(planning.root, REQUEST_PATH), request('rejected'));
    await commitWithoutHooks(planning.root, [REQUEST_PATH], 'reject the request');
    await git(planning.root, ['switch', '--quiet', `${WORK_ITEM}-planning`]);
    expect(await readFile(join(planning.root, REQUEST_PATH), 'utf8'), 'the planning branch holds the request without a decision').toBe(request());
    await stagePlanning(planning);
    await expectRefused(planning, 'rejected on master only');

    // The request in the index records the rejection and the committed one does not.
    const inIndex = await hookRepository(request());
    await stagePlanning(inIndex);
    await writeFile(join(inIndex.root, REQUEST_PATH), request('rejected'));
    await git(inIndex.root, ['add', '--', REQUEST_PATH]);
    await expectRefused(inIndex, 'rejected in the index only');
  });

  // SDLC-TEST-CASE: WI-0267-10000000_TC-HOOK-ADDS-UNREJECTED
  it('WI-0267-10000000_TC-HOOK-ADDS-UNREJECTED lets a valid work-item.json be added for an accepted or undecided request', async () => {
    for (const decision of ['accepted', undefined] as const) {
      const label = decision ?? 'undecided';
      const repository = await hookRepository(request(decision));
      await stagePlanning(repository);
      const head = await git(repository.root, ['rev-parse', 'HEAD']);

      const result = await tryCommit(repository, `${label} commit`);

      expect(result.code, `${label}\n${result.output}`).toBe(0);
      expect(result.output, label).not.toContain('rejected');
      expect(await git(repository.root, ['rev-list', '--count', `${head}..HEAD`]), `${label}: one commit`).toBe('1');
      expect(await git(repository.root, ['ls-tree', '--name-only', 'HEAD', RECORD_PATH]), `${label}: the record is committed`).toBe(RECORD_PATH);
    }
  });
});
