import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

// WI-0059: the test-case trace check runs from the installed pre-commit hook. Every scenario commits with a real
// `git commit` in a temporary repository whose hooks were installed by scripts/install.mjs --hooks, so git supplies
// GIT_INDEX_FILE and the rest of the hook environment. The repository's own .docs/work-items data is never read.

const execFileAsync = promisify(execFile);
const originalCwd = process.cwd();
const realCliModule = join(originalCwd, 'dist/cli/main.js');
const SCHEMA_V2 = 'sdlc-cli-hook-precommit-test-case/v2/sdlc-cli-hook-precommit-test-case.schema.json';
const SCHEMA_V3 = 'sdlc-cli-hook-precommit-test-case/v3/sdlc-cli-hook-precommit-test-case.schema.json';
const createdParents: string[] = [];

/** Fixture marker text is assembled from parts so this file contains only its own real trace markers. */
const PREFIX = ['/', '/', ' SDLC', '-TEST-CASE:'].join('');
const marker = (id: string): string => `${PREFIX} ${id}`;
const STRATEGY = 'WI-0001-10000000';
const IMPLEMENTATION = 'WI-0001-20000000';
const tc = (name: string): string => `${STRATEGY}_TC-${name}`;
const STEPS = '.docs/work-items/WI-0001/steps';
const STRATEGY_PATH = `${STEPS}/${STRATEGY}-test-strategy.yaml`;
const IMPLEMENTATION_PATH = `${STEPS}/${IMPLEMENTATION}-implementation.yaml`;
const WORK_ITEM_PATH = '.docs/work-items/WI-0001/work-item.json';

/** Required cases by execution mode; N is executable but not required. */
const DEFAULT_CASES: Readonly<Record<string, string>> = { A: 'executable', B: 'executable', M: 'manual', I: 'inspection', O: 'operational', N: 'executable' };
const DEFAULT_REQUIRED = ['A', 'B', 'M', 'I', 'O'];

interface Layout {
  readonly parent: string;
  readonly sdlc: string;
  readonly home: string;
  readonly log: string;
}

interface Result {
  readonly code: number | null;
  readonly output: string;
}

afterEach(async () => {
  await Promise.all(createdParents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
});

/** The child environment without any inherited Git repository variables, so only the hook run sets them. */
function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) environment[key] = value;
  return { ...environment, ...extra };
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: cleanEnvironment() });
  return result.stdout.trim();
}

async function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: cleanEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

/**
 * FIX-HOOKED-REPOSITORY, sdlc side: the real dispatcher and installer, and a bin/cli.js that logs each call and
 * forwards every command to the real built CLI except `work-item validate`, which passes. Record validity is out
 * of scope here and is covered by the work-item validation tests.
 */
async function createLayout(): Promise<Layout> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-trace-hook-')));
  createdParents.push(parent);
  const sdlc = join(parent, 'sdlc');
  await mkdir(join(sdlc, 'scripts'), { recursive: true });
  await mkdir(join(sdlc, 'bin'), { recursive: true });
  for (const name of ['install.mjs', 'git_hooks.mjs']) await writeFile(join(sdlc, 'scripts', name), await readFile(join(originalCwd, 'scripts', name)));
  await writeFile(join(sdlc, 'bin/cli.js'), [
    '#!/usr/bin/env node',
    "import { appendFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    'if (process.env.SDLC_TRACE_TEST_LOG) appendFileSync(process.env.SDLC_TRACE_TEST_LOG, JSON.stringify(args) + "\\n");',
    "if (args[0] === 'work-item' && args[1] === 'validate') process.exitCode = 0;",
    `else process.exitCode = await (await import(${JSON.stringify(realCliModule)})).main(args);`,
    '',
  ].join('\n'));
  await chmod(join(sdlc, 'bin/cli.js'), 0o755);
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout; an empty dist/ stands in for the build.
  await mkdir(join(sdlc, 'dist'));
  return { parent, sdlc, home: join(parent, 'home'), log: join(parent, 'cli.log') };
}

async function createRepository(layout: Layout, name: string): Promise<string> {
  const root = join(layout.parent, name);
  await mkdir(root, { recursive: true });
  await git(root, ['init', '--quiet', '--initial-branch=main']);
  for (const [key, value] of [['user.name', 'trace tests'], ['user.email', 'trace-tests@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    await git(root, ['config', key!, value!]);
  }
  await write(root, 'README.md', ['fixture']);
  return root;
}

/**
 * The hooks of a repository whose hooks call the dispatcher beside the layout's sdlc checkout, written by the test: the
 * wrapper the installer wrote before WI-0285, which `install.mjs --hooks` no longer writes in a repository other than the
 * sdlc repository (its hooks call the shim, which runs a bundle of an sdlc home).
 */
async function installHooks(layout: Layout, root: string): Promise<void> {
  const directory = join(root, '.git/hooks');
  await mkdir(directory, { recursive: true });
  for (const name of ['pre-commit', 'post-merge', 'pre-push']) {
    const wrapper = ['#!/bin/sh', '# >>> sdlc managed hook >>>', `node "${join(layout.sdlc, 'scripts/git_hooks.mjs')}" dispatch "${name}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', '# <<< sdlc managed hook <<<', ''];
    await writeFile(join(directory, name), wrapper.join('\n'));
    await chmod(join(directory, name), 0o755);
  }
}

async function write(root: string, path: string, content: readonly string[] | string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === 'string' ? content : `${content.join('\n')}\n`);
}

function strategyRecord(cases: Readonly<Record<string, string>> = DEFAULT_CASES, required: readonly string[] = DEFAULT_REQUIRED, taskUid = STRATEGY): string {
  return YAML.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: taskUid.replace(/-[0-9]{8}$/u, ''),
    taskUid,
    taskType: 'test-strategy',
    task: {
      status: 'complete',
      result: {
        status: 'defined',
        testCases: Object.entries(cases).map(([name, executionMode]) => ({ id: `${taskUid}_TC-${name}`, procedure: { executionMode } })),
        minimumRequiredTestCaseRefs: required.map((name) => `${taskUid}#test-case/${taskUid}_TC-${name}`),
      },
    },
  });
}

function implementationRecord(status: string, options: { names?: readonly string[]; title?: string; strategy?: string; taskUid?: string } = {}): string {
  const strategy = options.strategy ?? STRATEGY;
  const taskUid = options.taskUid ?? IMPLEMENTATION;
  return YAML.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: taskUid.replace(/-[0-9]{8}$/u, ''),
    taskUid,
    taskType: 'implementation',
    title: options.title ?? 'Implement the fixture',
    task: {
      status,
      intent: { objectives: [{ id: `${taskUid}_OBJ-001`, testCaseRefs: (options.names ?? ['A', 'B']).map((name) => `${strategy}#test-case/${strategy}_TC-${name}`) }] },
    },
  });
}

/** Write the fixture work item; the hook requires task-record edits on the work item's context branch. */
async function writeWorkItem(root: string, branch = 'main', workItemId = 'WI-0001'): Promise<void> {
  await write(root, `.docs/work-items/${workItemId}/work-item.json`, JSON.stringify({ workItemId, context: { branch: { name: branch } } }));
}

async function commitAll(root: string, message = 'history'): Promise<void> {
  await git(root, ['add', '--all']);
  await git(root, ['commit', '--quiet', '-m', message]);
}

/**
 * A hooked fixture repository: the work item, the default strategy, the implementation task at `status`, and the
 * given marker files are committed first (modelling history), then the hooks are installed.
 */
async function hookedRepository(layout: Layout, options: { name?: string; status?: string | null; markers?: Readonly<Record<string, readonly string[]>>; branch?: string } = {}): Promise<string> {
  const root = await createRepository(layout, options.name ?? 'repository');
  await writeWorkItem(root, options.branch ?? 'main');
  await write(root, STRATEGY_PATH, strategyRecord());
  if (options.status !== null) await write(root, IMPLEMENTATION_PATH, implementationRecord(options.status ?? 'planned'));
  for (const [path, names] of Object.entries(options.markers ?? {})) await write(root, path, ['import { it } from "vitest";', ...names.map((name) => marker(tc(name))), "it('fixture', () => {});"]);
  await commitAll(root, 'baseline');
  await installHooks(layout, root);
  return root;
}

async function commit(layout: Layout, root: string, args: readonly string[] = ['-m', 'change']): Promise<Result> {
  return run('git', ['commit', ...args], root, { SDLC_TRACE_TEST_LOG: layout.log });
}

async function head(root: string): Promise<string> {
  return git(root, ['rev-parse', 'HEAD']);
}

async function stage(root: string, path: string, content: readonly string[] | string): Promise<void> {
  await write(root, path, content);
  await git(root, ['add', '--', path]);
}

async function traceCalls(layout: Layout): Promise<number> {
  const log = await readFile(layout.log, 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean).filter((line) => line === JSON.stringify(['hook', 'precommit', 'testCase'])).length;
}

async function expectBlocked(layout: Layout, root: string, codes: readonly string[], args?: readonly string[]): Promise<Result> {
  const before = await head(root);
  const result = await commit(layout, root, args);
  expect(result.code, result.output).not.toBe(0);
  for (const code of codes) expect(result.output).toContain(`finding ${code}`);
  expect(result.output).toContain('Test-case trace check failed');
  expect(await head(root)).toBe(before);
  return result;
}

async function expectCommitted(layout: Layout, root: string, args?: readonly string[]): Promise<Result> {
  const before = await head(root);
  const result = await commit(layout, root, args);
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain('finding ');
  expect(await git(root, ['rev-parse', 'HEAD~1'])).toBe(before);
  return result;
}

describe('WI-0059 pre-commit test-case trace enforcement', () => {
  // SDLC-TEST-CASE: WI-0059-10000000_TC-VALID-MARKER-COMMIT
  it('WI-0059-10000000_TC-VALID-MARKER-COMMIT commits a marker for a defined test case', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout);
    await stage(root, 'tests/a.test.ts', [marker(tc('A'))]);
    const result = await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(1);
    // A passing check is quiet: the per-marker listing is printed only when the commit is blocked.
    expect(result.output).not.toContain(`added ${tc('A')}`);
    expect(await git(root, ['show', '--name-only', '--format=', 'HEAD'])).toBe('tests/a.test.ts');
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-UNDEFINED-MARKER-BLOCKED
  it('WI-0059-10000000_TC-UNDEFINED-MARKER-BLOCKED blocks markers for undefined test cases', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout);
    await stage(root, 'tests/a.test.ts', [marker(tc('NOPE')), marker('WI-0001-90000000_TC-X')]);
    const result = await expectBlocked(layout, root, ['TEST_CASE_UNDEFINED']);
    expect(result.output).toContain(`TEST_CASE_UNDEFINED ${tc('NOPE')}`);
    expect(result.output).toContain('TEST_CASE_UNDEFINED WI-0001-90000000_TC-X');
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-TRIGGER-SCOPE
  it('WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/n.test.ts': ['N'] } });
    await stage(root, 'README.md', ['unrelated change']);
    await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(0);

    await stage(root, IMPLEMENTATION_PATH, implementationRecord('planned', { title: 'Renamed without a status change' }));
    await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(1);

    await stage(root, 'tests/a.test.ts', [marker(tc('A'))]);
    await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(2);

    await stage(root, 'tests/n.test.ts', ["it('fixture', () => {});"]);
    await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(3);
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-FAILURE-OUTPUT
  it('WI-0059-10000000_TC-FAILURE-OUTPUT prints findings with remediation and changes nothing', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout);
    await stage(root, 'tests/a.test.ts', [marker(tc('NOPE'))]);
    const snapshot = async (): Promise<string[]> => [
      await head(root),
      await git(root, ['diff', '--cached']),
      await git(root, ['status', '--porcelain']),
      await readFile(join(root, 'tests/a.test.ts'), 'utf8'),
      await readFile(join(root, STRATEGY_PATH), 'utf8'),
    ];
    const before = await snapshot();
    const result = await expectBlocked(layout, root, ['TEST_CASE_UNDEFINED']);
    expect(result.output).toMatch(/finding TEST_CASE_UNDEFINED \S+ tests\/a\.test\.ts:1 .* Remediation: Define /u);
    expect(result.output).toContain('Commit blocked.');
    expect(await snapshot()).toEqual(before);
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED
  it('WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout);
    await stage(root, 'tests/a.test.ts', [marker(tc('A'))]);
    await expectCommitted(layout, root);
    await stage(root, 'tests/b.test.ts', [marker(tc('A'))]);
    const result = await expectBlocked(layout, root, ['DUPLICATE_MARKER']);
    expect(result.output).toContain('tests/a.test.ts:1, tests/b.test.ts:1');
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-REQUIRED-MARKER-DELETED
  it('WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    await git(root, ['rm', '--quiet', '--', 'tests/a.test.ts']);
    const result = await expectBlocked(layout, root, ['REQUIRED_MARKER_REMOVED']);
    expect(result.output).toContain(tc('A'));

    const { A: _removed, ...remaining } = DEFAULT_CASES;
    await stage(root, STRATEGY_PATH, strategyRecord(remaining, DEFAULT_REQUIRED.filter((name) => name !== 'A')));
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('planned', { names: ['B'] }));
    await expectCommitted(layout, root);
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-MARKER-ORPHANED
  it('WI-0059-10000000_TC-MARKER-ORPHANED blocks removing a test case whose marker remains', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    const { A: _removed, ...remaining } = DEFAULT_CASES;
    await stage(root, STRATEGY_PATH, strategyRecord(remaining, DEFAULT_REQUIRED.filter((name) => name !== 'A')));
    const result = await expectBlocked(layout, root, ['MARKER_ORPHANED']);
    expect(result.output).toContain(`MARKER_ORPHANED ${tc('A')} tests/a.test.ts:2`);
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-TRANSITION-MISSING-MARKER
  it('WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    for (const status of ['implemented', 'implemented-unproven', 'complete']) {
      await stage(root, IMPLEMENTATION_PATH, implementationRecord(status));
      const result = await expectBlocked(layout, root, ['REQUIRED_MARKER_MISSING']);
      expect(result.output).toContain(`REQUIRED_MARKER_MISSING ${tc('B')} ${IMPLEMENTATION_PATH}`);
      expect(result.output).not.toContain(`REQUIRED_MARKER_MISSING ${tc('A')}`);
      for (const exempt of ['M', 'I', 'O', 'N']) expect(result.output).not.toContain(tc(exempt));
    }

    // implemented -> complete: an implemented task with the gap is history, committed before the hooks exist.
    const history = await hookedRepository(layout, { name: 'implemented-history', status: 'implemented', markers: { 'tests/a.test.ts': ['A'] } });
    await stage(history, IMPLEMENTATION_PATH, implementationRecord('complete'));
    await expectBlocked(layout, history, ['REQUIRED_MARKER_MISSING']);

    // A validation task moving to complete is checked like an implementation task.
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('planned'));
    const validation = YAML.parse(implementationRecord('complete', { taskUid: 'WI-0001-80000000' })) as Record<string, unknown>;
    await stage(root, `${STEPS}/WI-0001-80000000-validation.yaml`, YAML.stringify({ ...validation, taskType: 'validation' }));
    await expectBlocked(layout, root, ['REQUIRED_MARKER_MISSING']);

    // A task record added directly at complete.
    const added = await hookedRepository(layout, { name: 'added-at-complete', status: null, markers: { 'tests/a.test.ts': ['A'] } });
    await stage(added, IMPLEMENTATION_PATH, implementationRecord('complete'));
    const result = await expectBlocked(layout, added, ['REQUIRED_MARKER_MISSING']);
    expect(result.output).toContain(tc('B'));
  }, 60_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-TRANSITION-DUPLICATE-MARKER
  it('WI-0059-10000000_TC-TRANSITION-DUPLICATE-MARKER blocks a transition while a required test case has two markers', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A', 'B'], 'tests/b.test.ts': ['A'] } });
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('complete'));
    const result = await expectBlocked(layout, root, ['DUPLICATE_MARKER']);
    expect(result.output).toContain(`DUPLICATE_MARKER ${tc('A')}`);
    expect(result.output).not.toContain('REQUIRED_MARKER_MISSING');
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-TRANSITION-COMPLETE
  it('WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'], 'tests/b.test.ts': ['B'] } });
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('implemented'));
    await expectCommitted(layout, root);
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('complete'));
    await expectCommitted(layout, root);

    const gaps = await hookedRepository(layout, { name: 'gaps', markers: { 'tests/a.test.ts': ['A'] } });
    await stage(gaps, IMPLEMENTATION_PATH, implementationRecord('active'));
    await expectCommitted(layout, gaps);

    // A design task may name test cases but completes before tests exist, so it is not checked.
    const design = YAML.parse(implementationRecord('complete', { taskUid: 'WI-0001-15000000' })) as Record<string, unknown>;
    await stage(gaps, `${STEPS}/WI-0001-15000000-design.yaml`, YAML.stringify({ ...design, taskType: 'design' }));
    await expectCommitted(layout, gaps);

    const completed = await hookedRepository(layout, { name: 'completed-history', status: 'complete', markers: { 'tests/a.test.ts': ['A'] } });
    await stage(completed, IMPLEMENTATION_PATH, implementationRecord('complete', { title: 'Edited without a status change' }));
    await expectCommitted(layout, completed);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-INDEX-NOT-WORKTREE
  it('WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    await write(root, 'tests/b.test.ts', [marker(tc('B'))]);
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('implemented'));
    await expectBlocked(layout, root, ['REQUIRED_MARKER_MISSING']);

    await git(root, ['add', '--', 'tests/b.test.ts']);
    await rm(join(root, 'tests/b.test.ts'));
    await expectCommitted(layout, root);
    expect(await git(root, ['show', 'HEAD:tests/b.test.ts'])).toContain(tc('B'));
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-HISTORICAL-GAPS
  it('WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps', async () => {
    const layout = await createLayout();
    const root = await legacyRepository(layout);
    const legacy = (await readFile(join(root, 'tests/legacy.test.ts'), 'utf8')).replace("it('first', () => {});", "it('first edited', () => {});");
    await stage(root, 'tests/legacy.test.ts', legacy);
    await expectCommitted(layout, root);

    await stage(root, 'src/unrelated.ts', ['export const unrelated = 1;']);
    await expectCommitted(layout, root);

    const legacyTask = join(root, '.docs/work-items/WI-0002/steps/WI-0002-10000000-implementation.yaml');
    await stage(root, '.docs/work-items/WI-0002/steps/WI-0002-10000000-implementation.yaml', (await readFile(legacyTask, 'utf8')).replace('Legacy task', 'Legacy task, edited'));
    await expectCommitted(layout, root);

    const skill = (await readFile(join(root, 'SKILL.md'), 'utf8')).replace('# Guide', '# Guide, edited');
    await stage(root, 'SKILL.md', skill);
    await expectCommitted(layout, root);

    // Concluding a conflicted merge diffs against one parent, so the other parent's history must not count.
    const merged = await createRepository(layout, 'merge');
    await writeWorkItem(merged, 'feature');
    await write(merged, STRATEGY_PATH, strategyRecord());
    await write(merged, IMPLEMENTATION_PATH, implementationRecord('planned'));
    await commitAll(merged, 'baseline');
    await git(merged, ['branch', 'feature']);
    await write(merged, 'tests/a.test.ts', [marker(tc('A')), marker(tc('A'))]);
    await write(merged, IMPLEMENTATION_PATH, implementationRecord('complete'));
    await write(merged, 'README.md', ['main side']);
    await commitAll(merged, 'main history with gaps');
    await git(merged, ['switch', '--quiet', 'feature']);
    await write(merged, 'README.md', ['feature side']);
    await commitAll(merged, 'feature change');
    await installHooks(layout, merged);
    await run('git', ['merge', '--no-edit', 'main'], merged);
    expect(await git(merged, ['diff', '--name-only', '--diff-filter=U'])).toBe('README.md');
    await stage(merged, 'README.md', ['resolved']);
    const before = await head(merged);
    const result = await commit(layout, merged, ['--no-edit']);
    expect(result.code, result.output).toBe(0);
    expect(await git(merged, ['rev-parse', 'HEAD^1'])).toBe(before);
    expect(await git(merged, ['rev-parse', 'HEAD^2'])).toBe(await git(merged, ['rev-parse', 'main']));
  }, 60_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-TOUCHED-LINES-CHECKED
  it('WI-0059-10000000_TC-TOUCHED-LINES-CHECKED still checks marker lines added to a file with legacy gaps', async () => {
    const layout = await createLayout();
    const root = await legacyRepository(layout);
    const original = await readFile(join(root, 'tests/legacy.test.ts'), 'utf8');
    await stage(root, 'tests/legacy.test.ts', `${original}${marker(tc('GHOST-NEW'))}\n`);
    const undefinedResult = await expectBlocked(layout, root, ['TEST_CASE_UNDEFINED']);
    const newLine = original.split('\n').length;
    expect(findingLines(undefinedResult.output)).toEqual([`finding TEST_CASE_UNDEFINED ${tc('GHOST-NEW')} tests/legacy.test.ts:${newLine}`]);

    await stage(root, 'tests/legacy.test.ts', `${original}${PREFIX} TC-002\n`);
    const malformedResult = await expectBlocked(layout, root, ['MALFORMED_MARKER']);
    expect(findingLines(malformedResult.output)).toEqual([`finding MALFORMED_MARKER tests/legacy.test.ts:${newLine}`]);
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT
  it('WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences', async () => {
    const layout = await createLayout();
    const root = await createRepository(layout, 'repository');
    await writeWorkItem(root);
    await write(root, STRATEGY_PATH, strategyRecord());
    await write(root, 'SKILL.md', skillDocument('WI-0041-10000000_TC-TRACE-001'));
    await write(root, 'docs/guide.markdown', ['# Guide', '', '~~~ts', marker('WI-0041-10000000_TC-OTHER'), '~~~', '']);
    await commitAll(root, 'baseline');
    await installHooks(layout, root);

    await stage(root, 'SKILL.md', skillDocument('WI-0041-10000000_TC-TRACE-001').replace('Copy the identifier.', 'Copy the canonical identifier.'));
    await expectCommitted(layout, root);
    await stage(root, 'SKILL.md', skillDocument('WI-0041-10000000_TC-TRACE-002').replace('Copy the identifier.', 'Copy the canonical identifier.'));
    await expectCommitted(layout, root);
    await stage(root, 'docs/guide.markdown', ['# Guide', '', '~~~ts', marker('WI-0041-10000000_TC-OTHER'), '~~~', '', '````', marker(tc('UNDEFINED-EXAMPLE')), '```', '````', '']);
    await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(3);
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY
  it('WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    const line = marker('WI-0041-10000000_TC-TRACE-001');
    for (const [path, content] of [
      ['docs/outside.md', ['# Example', '', line, '']],
      ['docs/after.md', ['# Example', '', '```ts', 'code();', '```', line, '']],
      ['src/example.ts', [line]],
    ] as const) {
      await stage(root, path, content);
      const result = await expectBlocked(layout, root, ['TEST_CASE_UNDEFINED']);
      expect(result.output).toContain(`TEST_CASE_UNDEFINED WI-0041-10000000_TC-TRACE-001 ${path}:`);
      await git(root, ['rm', '--quiet', '--cached', '--', path]);
      await rm(join(root, path));
    }

    await stage(root, 'docs/fenced.md', ['```ts', marker(tc('B')), '```', '']);
    await expectCommitted(layout, root);
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('implemented'));
    const result = await expectBlocked(layout, root, ['REQUIRED_MARKER_MISSING']);
    expect(result.output).toContain(`REQUIRED_MARKER_MISSING ${tc('B')}`);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-NON-SDLC-CONSUMER
  it('WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks', async () => {
    const layout = await createLayout();
    const root = await createRepository(layout, 'consumer');
    await commitAll(root, 'baseline');
    await installHooks(layout, root);
    const foreign = [`${PREFIX} TC-001`, marker('ABC-1-10000000_TC-X')];
    await stage(root, 'tests/a.test.ts', foreign);
    await expectCommitted(layout, root);
    await stage(root, 'tests/a.test.ts', [...foreign, `${PREFIX} TC-001`, marker('ABC-1-10000000_TC-X')]);
    await expectCommitted(layout, root);
    await git(root, ['rm', '--quiet', '--', 'tests/a.test.ts']);
    await expectCommitted(layout, root);

    await writeWorkItem(root);
    await write(root, IMPLEMENTATION_PATH, implementationRecord('planned', { strategy: 'ABC-1-10000000', names: ['X'] }));
    await write(root, 'tests/b.test.ts', foreign);
    await git(root, ['add', '--all']);
    await expectCommitted(layout, root);
    await stage(root, IMPLEMENTATION_PATH, implementationRecord('complete', { strategy: 'ABC-1-10000000', names: ['X'] }));
    await expectCommitted(layout, root);
    expect(await traceCalls(layout)).toBe(5);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-COMMIT-ALL
  it('WI-0059-10000000_TC-COMMIT-ALL checks the temporary index of git commit -a', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    const original = await readFile(join(root, 'tests/a.test.ts'), 'utf8');
    await write(root, 'tests/a.test.ts', original.replace(`${marker(tc('A'))}\n`, ''));
    expect(await git(root, ['diff', '--cached', '--name-only'])).toBe('');
    await expectBlocked(layout, root, ['REQUIRED_MARKER_REMOVED'], ['-a', '-m', 'commit all']);
    expect(await git(root, ['show', 'HEAD:tests/a.test.ts'])).toContain(tc('A'));
    expect(await git(root, ['diff', '--cached', '--name-only'])).toBe('');

    await write(root, 'tests/a.test.ts', original);
    await write(root, 'README.md', ['changed by commit -a']);
    await expectCommitted(layout, root, ['-a', '-m', 'commit all']);
    expect(await git(root, ['show', '--name-only', '--format=', 'HEAD'])).toBe('README.md');
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-PARTIAL-COMMIT
  it('WI-0059-10000000_TC-PARTIAL-COMMIT checks only what git commit <path> commits', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout);
    await stage(root, 'tests/bad.test.ts', [marker(tc('NOPE'))]);
    await write(root, 'README.md', ['partial change']);
    await expectCommitted(layout, root, ['-m', 'partial', '--', 'README.md']);
    expect(await git(root, ['show', '--name-only', '--format=', 'HEAD'])).toBe('README.md');
    expect(await git(root, ['diff', '--cached', '--name-only'])).toBe('tests/bad.test.ts');

    await expectBlocked(layout, root, ['TEST_CASE_UNDEFINED'], ['-m', 'bad', '--', 'tests/bad.test.ts']);
    expect(await git(root, ['diff', '--cached', '--name-only'])).toBe('tests/bad.test.ts');
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-LINKED-WORKTREE
  it('WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout, { branch: 'feature', markers: { 'tests/a.test.ts': ['A'] } });
    const worktree = join(layout.parent, 'worktree');
    await git(root, ['worktree', 'add', '--quiet', '-b', 'feature', worktree]);
    await stage(worktree, IMPLEMENTATION_PATH, implementationRecord('implemented'));
    const result = await expectBlocked(layout, worktree, ['REQUIRED_MARKER_MISSING']);
    expect(result.output).toContain(tc('B'));

    await stage(worktree, 'tests/b.test.ts', [marker(tc('B'))]);
    await expectCommitted(layout, worktree);
    expect(await git(root, ['rev-parse', 'feature'])).toBe(await head(worktree));
    expect(await git(root, ['rev-parse', 'main'])).not.toBe(await head(worktree));
  }, 30_000);

  // SDLC-TEST-CASE: WI-0059-10000000_TC-RESPONSE-SCHEMA-V3
  it('WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema', async () => {
    const v2 = JSON.parse(await readFile(join(originalCwd, 'schemas', SCHEMA_V2), 'utf8')) as { $id: string };
    const v3 = JSON.parse(await readFile(join(originalCwd, 'schemas', SCHEMA_V3), 'utf8')) as { $id: string; additionalProperties: boolean };
    expect(v2.$id).toBe('https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v2');
    expect(JSON.stringify(v2)).not.toContain('REQUIRED_MARKER_MISSING');
    expect(v3.$id).toBe('https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v3');
    expect(v3.additionalProperties).toBe(false);

    const layout = await createLayout();
    const passing = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    await stage(passing, 'tests/b.test.ts', [marker(tc('B'))]);
    const missing = await hookedRepository(layout, { name: 'missing', markers: { 'tests/a.test.ts': ['A'] } });
    await stage(missing, IMPLEMENTATION_PATH, implementationRecord('complete'));
    const consumer = await createRepository(layout, 'consumer');
    await stage(consumer, 'tests/a.test.ts', [`${PREFIX} TC-001`]);

    const reports: Array<{ schema: string; valid: boolean; findings: Array<{ code: string; line: number | null }> }> = [];
    for (const root of [passing, missing, consumer]) {
      const result = await execFileAsync(process.execPath, [join(layout.sdlc, 'bin/cli.js'), 'hook', 'precommit', 'testCase', '--json'], { cwd: root, env: cleanEnvironment() }).catch((error: { stdout: string }) => ({ stdout: error.stdout }));
      const report = JSON.parse(result.stdout) as (typeof reports)[number];
      await expect(validateAgainstSchema(SCHEMA_V3, report)).resolves.toEqual([]);
      reports.push(report);
    }
    expect(reports.map((report) => report.schema)).toEqual([v3.$id, v3.$id, v3.$id]);
    expect(reports.map((report) => report.valid)).toEqual([true, false, true]);
    expect(reports[1]!.findings.map((finding) => [finding.code, finding.line])).toEqual([['REQUIRED_MARKER_MISSING', null]]);
    expect(reports[2]!.findings).toEqual([]);
  }, 30_000);
});

// WI-0069: deleting the only marker of a minimum required test case is accepted when the strategy in the index defines
// the case with a non-executable procedure.executionMode, and stays blocked when it defines the case as executable.
describe('WI-0069 removing the only marker of a non-executable required test case', () => {
  /** The remediation text of the finding line for `code` and `testCaseId`. */
  const remediationOf = (output: string, code: string, testCaseId: string): string => {
    const line = output.split('\n').find((candidate) => candidate.startsWith(`finding ${code} ${testCaseId} `));
    expect(line, output).toBeDefined();
    const separator = ' Remediation: ';
    expect(line).toContain(separator);
    return line!.slice(line!.indexOf(separator) + separator.length);
  };

  // SDLC-TEST-CASE: WI-0069-10000000_TC-NON-EXECUTABLE-DELETION-ACCEPTED
  it('WI-0069-10000000_TC-NON-EXECUTABLE-DELETION-ACCEPTED accepts deleting the only marker of a required case the staged strategy defines as non-executable', async () => {
    const layout = await createLayout();
    for (const mode of ['operational', 'inspection', 'manual', 'provider']) {
      // A is executable and required at HEAD; the commit retypes it and deletes its only marker together.
      const root = await hookedRepository(layout, { name: `retyped-${mode}`, markers: { 'tests/a.test.ts': ['A'] } });
      await stage(root, STRATEGY_PATH, strategyRecord({ ...DEFAULT_CASES, A: mode }));
      await git(root, ['rm', '--quiet', '--', 'tests/a.test.ts']);
      await expectCommitted(layout, root);
      expect(await git(root, ['show', '--name-only', '--format=', 'HEAD'])).toBe([STRATEGY_PATH, 'tests/a.test.ts'].sort().join('\n'));
    }

    // M is manual and required at HEAD; the commit deletes its only marker and leaves the strategy unchanged.
    const unchanged = await hookedRepository(layout, { name: 'already-manual', markers: { 'tests/m.test.ts': ['M'] } });
    await git(unchanged, ['rm', '--quiet', '--', 'tests/m.test.ts']);
    await expectCommitted(layout, unchanged);
    expect(await git(unchanged, ['show', '--name-only', '--format=', 'HEAD'])).toBe('tests/m.test.ts');
    // Every commit ran the trace check, so the acceptance is the rule's decision, not a skipped check.
    expect(await traceCalls(layout)).toBe(5);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0069-10000000_TC-EXECUTABLE-DELETION-BLOCKED
  it('WI-0069-10000000_TC-EXECUTABLE-DELETION-BLOCKED blocks deleting the only marker of a required case the staged strategy defines as executable, with both remediation options', async () => {
    const layout = await createLayout();
    // A is executable and required at HEAD and in the index.
    const unchanged = await hookedRepository(layout, { markers: { 'tests/a.test.ts': ['A'] } });
    await git(unchanged, ['rm', '--quiet', '--', 'tests/a.test.ts']);
    const unchangedResult = await expectBlocked(layout, unchanged, ['REQUIRED_MARKER_REMOVED']);

    // O is operational at HEAD; the commit retypes it to executable and deletes its only marker together.
    const retyped = await hookedRepository(layout, { name: 'retyped-executable', markers: { 'tests/o.test.ts': ['O'] } });
    await stage(retyped, STRATEGY_PATH, strategyRecord({ ...DEFAULT_CASES, O: 'executable' }));
    await git(retyped, ['rm', '--quiet', '--', 'tests/o.test.ts']);
    const retypedResult = await expectBlocked(layout, retyped, ['REQUIRED_MARKER_REMOVED']);

    for (const [result, testCaseId] of [[unchangedResult, tc('A')], [retypedResult, tc('O')]] as const) {
      const remediation = remediationOf(result.output, 'REQUIRED_MARKER_REMOVED', testCaseId);
      expect(remediation).toContain(testCaseId);
      expect(remediation.replaceAll(testCaseId, '')).toContain(STRATEGY);
      expect(remediation).toMatch(/restore/iu);
      expect(remediation).toContain('marker');
      expect(remediation).toContain('executionMode');
      expect(remediation).toMatch(/remove/iu);
      expect(remediation).toContain('same commit');
    }
  }, 60_000);
});

/** Finding lines, each cut before its message. */
function findingLines(output: string): string[] {
  return output.split('\n').filter((line) => line.startsWith('finding ')).map((line) => line.split(' ').slice(0, 4).join(' ').replace(/ (?:Malformed|Test)$/u, ''));
}

function skillDocument(exampleId: string): string {
  return ['# Guide', '', 'Copy the identifier.', '', '```typescript', marker(exampleId), "it('maps requirements to tests', () => {});", '```', ''].join('\n');
}

/**
 * FIX-LEGACY-REPOSITORY: history committed before the hooks are installed, with a duplicated marker, an
 * undefined marker, a malformed marker, the SKILL.md example, and an implemented legacy task whose test-case
 * references have no test-strategy task.
 */
async function legacyRepository(layout: Layout): Promise<string> {
  const root = await createRepository(layout, 'legacy');
  await writeWorkItem(root);
  await writeWorkItem(root, 'main', 'WI-0002');
  await write(root, STRATEGY_PATH, strategyRecord());
  await write(root, IMPLEMENTATION_PATH, implementationRecord('planned'));
  await write(root, 'tests/legacy.test.ts', [
    'import { it } from "vitest";',
    marker(tc('A')),
    "it('first', () => {});",
    marker(tc('A')),
    "it('second', () => {});",
    marker(tc('GHOST')),
    `${PREFIX} TC-001`,
    "it('third', () => {});",
  ]);
  await write(root, 'SKILL.md', skillDocument('WI-0041-10000000_TC-TRACE-001'));
  await write(root, '.docs/work-items/WI-0002/steps/WI-0002-10000000-implementation.yaml', implementationRecord('implemented', { strategy: 'WI-0002-10000000', taskUid: 'WI-0002-10000000', title: 'Legacy task', names: ['LEGACY'] }));
  await commitAll(root, 'legacy history');
  await installHooks(layout, root);
  return root;
}

// WI-0242: a failed trace check prints its finding lines first, each with its remediation, and not the per-marker
// listing; the closing line follows the findings.
describe('WI-0242 failed trace check output', () => {
  // SDLC-TEST-CASE: WI-0242-10000000_TC-TRACE-FINDINGS-FIRST
  it('WI-0242-10000000_TC-TRACE-FINDINGS-FIRST prints the finding lines of a failed trace check first, with their remediation, and no marker listing', async () => {
    const layout = await createLayout();
    const root = await hookedRepository(layout);
    await stage(root, 'tests/a.test.ts', [marker(tc('A')), marker(tc('NOPE'))]);

    const result = await expectBlocked(layout, root, ['TEST_CASE_UNDEFINED']);

    const lines = result.output.split('\n');
    expect(lines[0], result.output).toMatch(/^finding TEST_CASE_UNDEFINED /u);
    expect(lines[0], result.output).toContain(tc('NOPE'));
    expect(lines[0], result.output).toMatch(/Remediation:\s*\S/u);
    const closingAt = lines.findIndex((line) => line.includes('Test-case trace check failed'));
    expect(closingAt, result.output).toBeGreaterThan(0);
    const listing = lines.filter((line) => /^(?:added|modified|deleted|malformed|skipped) /u.test(line));
    expect(listing, result.output).toEqual([]);
    expect(result.output).not.toContain(`added ${tc('A')} tests/a.test.ts:1`);
    expect(result.output).not.toContain(`added ${tc('NOPE')} tests/a.test.ts:2`);
  }, 30_000);
});
