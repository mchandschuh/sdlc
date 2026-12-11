import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_GIT_HOOKS } from '../scripts/git_hooks.mjs';

// WI-0053: hooks installed from an sdlc checkout into a separate consumer repository must
// resolve sdlc-owned files (git_hooks.mjs, bin/cli.js) from the installed script directory and
// consumer data from the consumer repository. Every fixture lives in a temporary directory; the
// repository's own .docs/work-items data is never read.

const execFileAsync = promisify(execFile);
// WI-0209: time limit of the WI-0053 hooks tests, sized from the slowest duration of its listed test in full-suite runs that other
// full-suite runs overlap (at least 10 times that duration), the approach WI-0104 and WI-0106 use. The tests start many
// git and node processes, and a shared CPU stretches them several times over their unloaded duration.
const FOREIGN_HOOKS_TEST_TIME_LIMIT_MS = 120_000;
const installerSource = join(process.cwd(), 'scripts/install.mjs');
const dispatcherSource = join(process.cwd(), 'scripts/git_hooks.mjs');
const START = '# >>> sdlc managed hook >>>';
const END = '# <<< sdlc managed hook <<<';
const WORK_ITEM_ID = 'WI-0099';
const WORK_ITEM_PATH = `.docs/work-items/${WORK_ITEM_ID}/work-item.json`;
// WI-0088: only these hooks' wrappers call the dispatcher of a checkout (a repository other than the sdlc repository gets the shim
// block in four hooks instead, WI-0285; the tests that run the dispatcher through a hook write that wrapper themselves).
const DISPATCHING_HOOKS: readonly string[] = ['pre-commit', 'post-merge', 'pre-push'];
// WI-0285: the hooks `install.mjs --hooks` writes in a repository other than the sdlc repository, each calling the shim.
const SHIM_HOOKS: readonly string[] = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'];
const SHIM_CALL = '"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs"';
const createdParents: string[] = [];

// Fixture teardown: delete every temporary parent created by a test.
afterEach(async () => {
  await Promise.all(createdParents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
});

interface Layout {
  readonly parent: string;
  readonly sdlc: string;
  readonly consumer: string;
  readonly home: string;
  readonly log: string;
}

interface CliInvocation {
  readonly path: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

const STUB_CLI = [
  '#!/usr/bin/env node',
  "import { appendFileSync } from 'node:fs';",
  'const args = process.argv.slice(2);',
  "const workItemId = args[args.indexOf('--work-item') + 1];",
  'const log = process.env.SDLC_HOOK_CLI_LOG;',
  'if (log) appendFileSync(log, JSON.stringify({ path: process.argv[1], args, cwd: process.cwd() }) + "\\n");',
  "const failed = (process.env.SDLC_HOOK_FAIL_IDS ?? '').split(',').filter(Boolean).includes(workItemId);",
  "process.stdout.write(JSON.stringify({ workItemId, valid: !failed }) + '\\n');",
  'process.exitCode = failed ? 1 : 0;',
  '',
].join('\n');

async function git(root: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return result.stdout.trim();
}

async function runProcess(command: string, args: readonly string[], options: { cwd: string; input?: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
    // A hook that passes without reading its input (WI-0285: an unbound repository's hooks) can exit before the write ends.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

async function writeStubCli(sdlc: string): Promise<void> {
  await mkdir(join(sdlc, 'bin'), { recursive: true });
  await writeFile(join(sdlc, 'bin/cli.js'), STUB_CLI);
  await chmod(join(sdlc, 'bin/cli.js'), 0o755);
}

// FIX-SDLC-INSTALL and FIX-CONSUMER-REPO: sibling directories under one real temporary parent.
// The sdlc fixture carries poison data (a different package version and a work item declaring a
// different branch) so any read of sdlc data instead of consumer data changes the outcome.
async function createLayout(): Promise<Layout> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-foreign-hooks-')));
  createdParents.push(parent);
  const sdlc = join(parent, 'sdlc-install');
  const consumer = join(parent, 'consumer');
  const home = join(parent, 'home');
  const log = join(parent, 'cli.log');
  await mkdir(join(sdlc, 'scripts'), { recursive: true });
  await writeFile(join(sdlc, 'scripts/install.mjs'), await readFile(installerSource));
  await writeFile(join(sdlc, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
  await writeFile(join(sdlc, 'package.json'), `${JSON.stringify({ name: 'sdlc-fixture', version: '99.0.0', type: 'module' })}\n`);
  await mkdir(join(sdlc, `.docs/work-items/${WORK_ITEM_ID}`), { recursive: true });
  await writeFile(join(sdlc, WORK_ITEM_PATH), `${JSON.stringify({ status: 'complete', context: { branch: { name: 'sdlc-fixture-branch' } }, versionSuggestion: { impact: 'major' } })}\n`);
  await writeStubCli(sdlc);
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout; an empty dist/ stands in for the build.
  await mkdir(join(sdlc, 'dist'));

  await mkdir(consumer, { recursive: true });
  await git(consumer, ['init', '--quiet']);
  await git(consumer, ['checkout', '--quiet', '-b', 'main']);
  await git(consumer, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(consumer, ['config', 'user.name', 'sdlc tests']);
  await writeFile(join(consumer, 'package.json'), `${JSON.stringify({ name: 'consumer', version: '0.7.2', type: 'module' })}\n`);
  await writeFile(join(consumer, 'README.md'), 'consumer baseline\n');
  await git(consumer, ['add', '--', 'package.json', 'README.md']);
  await git(consumer, ['commit', '--quiet', '-m', 'consumer baseline']);
  return { parent, sdlc, consumer, home, log };
}

async function install(layout: Layout, options: { cwd?: string; installer?: string; home?: string } = {}): Promise<{ repositoryRoot: string; hooks: string[] }> {
  const { stdout } = await execFileAsync(process.execPath, [options.installer ?? join(layout.sdlc, 'scripts/install.mjs'), '--link-source', '--hooks'], {
    cwd: options.cwd ?? layout.consumer,
    env: { ...process.env, HOME: options.home ?? layout.home },
  });
  return JSON.parse(stdout) as { repositoryRoot: string; hooks: string[] };
}

// WI-0138: run the installer and report its exit status and output instead of throwing on failure.
async function installResult(layout: Layout, options: { home?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [join(layout.sdlc, 'scripts/install.mjs'), '--link-source', '--hooks'], {
      cwd: layout.consumer,
      env: { ...process.env, HOME: options.home ?? layout.home },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === 'number' ? failure.code : 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

function hookPath(layout: Layout, name: string): string {
  return join(layout.consumer, '.git/hooks', name);
}

/** The content of every hook of ALL_GIT_HOOKS, in its order, and an empty text for a hook that is not installed. */
async function readHooks(layout: Layout): Promise<string[]> {
  return Promise.all(ALL_GIT_HOOKS.map((name) => readFile(hookPath(layout, name), 'utf8').catch(() => '')));
}

/**
 * The wrapper the installer wrote before WI-0285, written by the test: the three dispatching hooks call the dispatcher beside
 * the layout's sdlc checkout. The tests that run the dispatcher through a hook of the consumer repository use it instead of
 * the installed shim hooks, which run a bundle of an sdlc home.
 */
async function writeDispatchingHooks(layout: Layout): Promise<void> {
  const directory = join(layout.consumer, '.git/hooks');
  await mkdir(directory, { recursive: true });
  for (const name of DISPATCHING_HOOKS) {
    await writeFile(hookPath(layout, name), ['#!/bin/sh', START, expectedCommand(layout.sdlc, name), 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', END, ''].join('\n'));
    await chmod(hookPath(layout, name), 0o755);
  }
}

/** The shim call of a hook's managed block, as the installer writes it. */
function expectedShimCall(name: string): string {
  return `node ${SHIM_CALL} hook ${name} "$@"`;
}

function managedBlocks(content: string): string[] {
  return content.match(/# >>> sdlc managed hook >>>[\s\S]*?# <<< sdlc managed hook <<</gu) ?? [];
}

function expectedCommand(sdlc: string, name: string): string {
  return `node "${join(sdlc, 'scripts/git_hooks.mjs')}" dispatch "${name}" "$@"`;
}

async function readLog(log: string): Promise<CliInvocation[]> {
  const content = await readFile(log, 'utf8').catch(() => '');
  return content.split('\n').filter(Boolean).map((line) => JSON.parse(line) as CliInvocation);
}

async function commit(root: string, env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
  return runProcess('git', ['-C', root, 'commit', '-m', 'consumer test commit'], { cwd: root, env });
}

async function stageWorkItem(layout: Layout, branch = 'main'): Promise<void> {
  await mkdir(join(layout.consumer, `.docs/work-items/${WORK_ITEM_ID}`), { recursive: true });
  await writeFile(join(layout.consumer, WORK_ITEM_PATH), `${JSON.stringify({ workItemId: WORK_ITEM_ID, status: 'planned', context: { branch: { name: branch } } })}\n`);
  await git(layout.consumer, ['add', '--', WORK_ITEM_PATH]);
}

describe('WI-0053 hooks installed into a foreign repository', { timeout: FOREIGN_HOOKS_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0053-10000000_TC-FOREIGN-WRAPPER-PATH
  it('WI-0053-10000000_TC-FOREIGN-WRAPPER-PATH references the dispatcher beside the running installer in every hook', async () => {
    const layout = await createLayout();
    const result = await install(layout);
    expect(result.repositoryRoot).toBe(layout.consumer);
    expect([...result.hooks].sort()).toEqual(SHIM_HOOKS.map((name) => hookPath(layout, name)).sort());
    await expect(stat(join(layout.consumer, 'scripts'))).rejects.toThrow();
    await expect(stat(join(layout.consumer, 'bin'))).rejects.toThrow();
    const hooks = await readHooks(layout);
    for (const [index, name] of ALL_GIT_HOOKS.entries()) {
      const content = hooks[index]!;
      if (!SHIM_HOOKS.includes(name)) {
        await expect(stat(hookPath(layout, name)), name).rejects.toThrow();
        continue;
      }
      expect((await stat(hookPath(layout, name))).mode & 0o111, name).not.toBe(0);
      const blocks = managedBlocks(content);
      expect(blocks, name).toHaveLength(1);
      expect(blocks[0], name).toContain(expectedShimCall(name));
      expect(content, name).not.toContain('git_hooks.mjs');
      expect(content, name).not.toContain(layout.sdlc);
      expect(content, name).not.toContain(join(layout.consumer, 'scripts'));
    }
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC
  it('WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC runs pass-through hooks and a normal commit in the consumer repository', async () => {
    const layout = await createLayout();
    await install(layout);
    // The consumer repository has no .sdlc/binding.json, so a hook passes silently and starts no sdlc process.
    const postMerge = await runProcess(hookPath(layout, 'post-merge'), ['0'], { cwd: layout.consumer });
    expect(postMerge.code, postMerge.output).toBe(0);
    expect(postMerge.output).toBe('');

    const before = await git(layout.consumer, ['rev-list', '--count', 'HEAD']);
    await writeFile(join(layout.consumer, 'README.md'), 'consumer change\n');
    await git(layout.consumer, ['add', '--', 'README.md']);
    const result = await commit(layout.consumer, { SDLC_HOOK_CLI_LOG: layout.log });
    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain('MODULE_NOT_FOUND');
    expect(Number(await git(layout.consumer, ['rev-list', '--count', 'HEAD']))).toBe(Number(before) + 1);
    expect(await readLog(layout.log)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-REINSTALL-STALE-BLOCK
  it('WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content', async () => {
    const layout = await createLayout();
    // FIX-STALE-WRAPPER: what the defective installer wrote, plus a legacy split block.
    const stale = [
      '#!/bin/sh',
      'echo unmanaged-before',
      '# >>> sdlc work-item validation >>>',
      'node old-installer.mjs --run-hook',
      '# <<< sdlc work-item validation <<<',
      START,
      `node "${join(layout.consumer, 'scripts/git_hooks.mjs')}" dispatch "pre-commit" "$@"`,
      'status=$?',
      'if [ "$status" -ne 0 ]; then exit "$status"; fi',
      END,
      'echo unmanaged-after',
      'exit 0',
      '',
    ].join('\n');
    await mkdir(join(layout.consumer, '.git/hooks'), { recursive: true });
    await writeFile(hookPath(layout, 'pre-commit'), stale);
    await chmod(hookPath(layout, 'pre-commit'), 0o755);

    await install(layout);
    const first = await readHooks(layout);
    await install(layout);
    const second = await readHooks(layout);
    expect(second).toEqual(first);

    const preCommit = first[ALL_GIT_HOOKS.indexOf('pre-commit')]!;
    const blocks = managedBlocks(preCommit);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain(expectedShimCall('pre-commit'));
    expect(preCommit).not.toContain(join(layout.consumer, 'scripts'));
    expect(preCommit).not.toContain('old-installer.mjs');
    expect(preCommit).not.toContain('sdlc work-item validation');
    expect(preCommit).toContain('echo unmanaged-before');
    expect(preCommit).toContain('echo unmanaged-after');
    expect(preCommit.indexOf(START)).toBeLessThan(preCommit.lastIndexOf('exit 0'));

    await writeFile(join(layout.consumer, 'README.md'), 'repaired hook commit\n');
    await git(layout.consumer, ['add', '--', 'README.md']);
    const result = await commit(layout.consumer);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('unmanaged-before');
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI
  it('WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI validates staged consumer work items with the CLI beside the dispatcher', async () => {
    const layout = await createLayout();
    await writeDispatchingHooks(layout);
    const sdlcDataBefore = [await readFile(join(layout.sdlc, 'package.json'), 'utf8'), await readFile(join(layout.sdlc, WORK_ITEM_PATH), 'utf8')];

    // A committed consumer work item declares branch main; the sdlc fixture's poison copy declares
    // another branch, so the task-processing branch check passes only if it reads consumer data.
    await stageWorkItem(layout, 'main');
    const stepPath = `.docs/work-items/${WORK_ITEM_ID}/steps/${WORK_ITEM_ID}-10000000-test-strategy.yaml`;
    await mkdir(join(layout.consumer, `.docs/work-items/${WORK_ITEM_ID}/steps`), { recursive: true });
    await writeFile(join(layout.consumer, stepPath), 'processingStatus: unprocessed\n');
    await git(layout.consumer, ['add', '--', stepPath]);
    const first = await commit(layout.consumer, { SDLC_HOOK_CLI_LOG: layout.log });
    expect(first.code, first.output).toBe(0);

    await writeFile(join(layout.consumer, stepPath), 'processingStatus: processing_completed\n');
    await writeFile(join(layout.consumer, WORK_ITEM_PATH), `${JSON.stringify({ workItemId: WORK_ITEM_ID, status: 'active', context: { branch: { name: 'main' } } })}\n`);
    await git(layout.consumer, ['add', '--', stepPath, WORK_ITEM_PATH]);
    const head = await git(layout.consumer, ['rev-parse', 'HEAD']);
    const second = await commit(layout.consumer, { SDLC_HOOK_CLI_LOG: layout.log });
    expect(second.code, second.output).toBe(0);
    expect(second.output).not.toContain('sdlc-fixture-branch');
    expect(await git(layout.consumer, ['rev-parse', 'HEAD~1'])).toBe(head);

    const expected = { path: join(layout.sdlc, 'bin/cli.js'), args: ['work-item', 'validate', '--work-item', WORK_ITEM_ID, '--json'], cwd: layout.consumer };
    // WI-0059: a staged task record also runs the test-case trace check with the same CLI in the consumer root.
    const traceCheck = { path: join(layout.sdlc, 'bin/cli.js'), args: ['hook', 'precommit', 'testCase'], cwd: layout.consumer };
    expect(await readLog(layout.log)).toEqual([expected, traceCheck, expected, traceCheck]);
    expect([await readFile(join(layout.sdlc, 'package.json'), 'utf8'), await readFile(join(layout.sdlc, WORK_ITEM_PATH), 'utf8')]).toEqual(sdlcDataBefore);
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA
  it('WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA checks consumer package, work-item, and tag data in pre-push', async () => {
    const layout = await createLayout();
    await git(layout.consumer, ['tag', '--annotate', '0.7.2', '-m', 'Release 0.7.2']);
    const baseline = await git(layout.consumer, ['rev-parse', 'HEAD']);
    await writeDispatchingHooks(layout);
    await mkdir(join(layout.consumer, `.docs/work-items/${WORK_ITEM_ID}`), { recursive: true });
    await writeFile(join(layout.consumer, WORK_ITEM_PATH), `${JSON.stringify({ status: 'complete', context: { branch: { name: 'main' } }, versionSuggestion: { impact: 'revision' } })}\n`);
    await writeFile(join(layout.consumer, 'package.json'), `${JSON.stringify({ name: 'consumer', version: '0.7.3', type: 'module' })}\n`);
    await git(layout.consumer, ['add', '--', 'package.json', WORK_ITEM_PATH]);
    const committed = await commit(layout.consumer, { SDLC_HOOK_CLI_LOG: layout.log });
    expect(committed.code, committed.output).toBe(0);
    const head = await git(layout.consumer, ['rev-parse', 'HEAD']);
    await git(layout.consumer, ['tag', '--annotate', '0.7.3', '-m', 'Release 0.7.3']);
    const tagObject = await git(layout.consumer, ['rev-parse', 'refs/tags/0.7.3']);
    const zero = '0'.repeat(40);

    // The consumer's revision work item, tag 0.7.2, and package.json 0.7.3 agree. The sdlc fixture's
    // package.json (99.0.0) and major work item would make the push fail if they were read.
    const accepted = await runProcess(hookPath(layout, 'pre-push'), ['origin'], {
      cwd: layout.consumer,
      input: `refs/heads/main ${head} refs/heads/main ${baseline}\nrefs/tags/0.7.3 ${tagObject} refs/tags/0.7.3 ${zero}\n`,
    });
    expect(accepted.code, accepted.output).toBe(0);
    expect(accepted.output).not.toContain('99.0.0');

    // Negative: the consumer's package.json disagrees with its own completed work item.
    await writeFile(join(layout.consumer, 'package.json'), `${JSON.stringify({ name: 'consumer', version: '0.9.0', type: 'module' })}\n`);
    await git(layout.consumer, ['add', '--', 'package.json']);
    expect((await commit(layout.consumer)).code).toBe(0);
    const mismatchHead = await git(layout.consumer, ['rev-parse', 'HEAD']);
    const rejected = await runProcess(hookPath(layout, 'pre-push'), ['origin'], {
      cwd: layout.consumer,
      input: `refs/heads/main ${mismatchHead} refs/heads/main ${baseline}\n`,
    });
    expect(rejected.code).toBe(1);
    expect(rejected.output).toContain('completed work items require 0.7.3, but package.json contains 0.9.0');
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-MISSING-CLI-FAILS-CLOSED
  it('WI-0053-10000000_TC-MISSING-CLI-FAILS-CLOSED blocks the commit when the sdlc CLI is missing or fails', async () => {
    const layout = await createLayout();
    await writeDispatchingHooks(layout);
    // A decoy consumer CLI that always passes: it must never be used in place of the sdlc CLI.
    await mkdir(join(layout.consumer, 'bin'), { recursive: true });
    await writeFile(join(layout.consumer, 'bin/cli.js'), 'process.exitCode = 0;\n');
    await rm(join(layout.sdlc, 'bin/cli.js'));
    await stageWorkItem(layout);
    const head = await git(layout.consumer, ['rev-parse', 'HEAD']);

    const missing = await commit(layout.consumer, { SDLC_HOOK_CLI_LOG: layout.log });
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain(`Work-item validation failed for ${WORK_ITEM_ID}. Commit blocked.`);
    expect(missing.output).toContain(join(layout.sdlc, 'bin/cli.js'));
    expect(await git(layout.consumer, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(layout.consumer, ['diff', '--cached', '--name-only'])).toBe(WORK_ITEM_PATH);

    await writeStubCli(layout.sdlc);
    const failing = await commit(layout.consumer, { SDLC_HOOK_CLI_LOG: layout.log, SDLC_HOOK_FAIL_IDS: WORK_ITEM_ID });
    expect(failing.code).not.toBe(0);
    expect(failing.output).toContain(`Work-item validation failed for ${WORK_ITEM_ID}. Commit blocked.`);
    expect(await git(layout.consumer, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(layout.consumer, ['diff', '--cached', '--name-only'])).toBe(WORK_ITEM_PATH);
    expect((await readLog(layout.log)).map((entry) => entry.path)).toEqual([join(layout.sdlc, 'bin/cli.js')]);
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE
  it('WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration', async () => {
    const layout = await createLayout();
    const subdirectory = join(layout.consumer, 'nested/directory');
    await mkdir(subdirectory, { recursive: true });
    // FIX-CONFIG-HOME: one HOME without ~/.sdlc/config.json, one pointing repositoryDirectory elsewhere.
    const emptyHome = join(layout.parent, 'home-empty');
    const configHome = join(layout.parent, 'home-config');
    const unrelated = join(layout.parent, 'unrelated-repository');
    await mkdir(join(configHome, '.sdlc'), { recursive: true });
    await mkdir(join(unrelated, 'scripts'), { recursive: true });
    await writeFile(join(configHome, '.sdlc/config.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositoryDirectory: unrelated })}\n`);
    const configBefore = await readFile(join(configHome, '.sdlc/config.json'), 'utf8');

    const variants = [
      { cwd: layout.consumer, installer: join(layout.sdlc, 'scripts/install.mjs'), home: emptyHome },
      { cwd: subdirectory, installer: join(layout.sdlc, 'scripts/install.mjs'), home: emptyHome },
      { cwd: layout.consumer, installer: '../sdlc-install/scripts/install.mjs', home: emptyHome },
      { cwd: subdirectory, installer: '../../../sdlc-install/scripts/install.mjs', home: emptyHome },
      { cwd: layout.consumer, installer: join(layout.sdlc, 'scripts/install.mjs'), home: configHome },
    ];
    const snapshots: string[][] = [];
    for (const variant of variants) {
      const result = await install(layout, variant);
      expect(result.repositoryRoot).toBe(layout.consumer);
      snapshots.push((await readHooks(layout)).map((content) => managedBlocks(content).join('\n')));
    }
    for (const snapshot of snapshots) expect(snapshot).toEqual(snapshots[0]);
    for (const [index, name] of ALL_GIT_HOOKS.entries()) {
      if (SHIM_HOOKS.includes(name)) {
        expect(snapshots[0]![index], name).toContain(expectedShimCall(name));
        expect(snapshots[0]![index], name).not.toContain('git_hooks.mjs');
      } else expect(snapshots[0]![index], name).toBe('');
      expect(snapshots[0]![index], name).not.toContain(unrelated);
      expect(snapshots[0]![index], name).not.toContain(join(layout.consumer, 'scripts'));
    }
    expect(await readFile(join(configHome, '.sdlc/config.json'), 'utf8')).toBe(configBefore);

    // The dispatcher resolves the same CLI regardless of HOME and configuration.
    await writeDispatchingHooks(layout);
    await stageWorkItem(layout);
    const result = await commit(layout.consumer, { HOME: configHome, SDLC_HOOK_CLI_LOG: layout.log });
    expect(result.code, result.output).toBe(0);
    expect((await readLog(layout.log)).map((entry) => entry.path)).toEqual([join(layout.sdlc, 'bin/cli.js')]);
  });

  // SDLC-TEST-CASE: WI-0053-10000000_TC-SELF-HOSTED-REGRESSION
  it('WI-0053-10000000_TC-SELF-HOSTED-REGRESSION keeps self-hosted installs pointing at the repository scripts and CLI', async () => {
    const layout = await createLayout();
    // Install the sdlc fixture's hooks into the sdlc fixture itself, as the sdlc repository does.
    await git(layout.sdlc, ['init', '--quiet']);
    await git(layout.sdlc, ['config', 'user.email', 'sdlc-tests@example.invalid']);
    await git(layout.sdlc, ['config', 'user.name', 'sdlc tests']);
    const result = await install(layout, { cwd: layout.sdlc });
    expect(result.repositoryRoot).toBe(layout.sdlc);
    const preCommit = await readFile(join(layout.sdlc, '.git/hooks/pre-commit'), 'utf8');
    expect(managedBlocks(preCommit)[0]!.split('\n')[1]).toBe(expectedCommand(layout.sdlc, 'pre-commit'));
    await writeFile(join(layout.sdlc, WORK_ITEM_PATH), `${JSON.stringify({ workItemId: WORK_ITEM_ID, status: 'planned' })}\n`);
    await git(layout.sdlc, ['add', '--', 'package.json', 'scripts', 'bin', WORK_ITEM_PATH]);
    const committed = await commit(layout.sdlc, { SDLC_HOOK_CLI_LOG: layout.log });
    expect(committed.code, committed.output).toBe(0);
    // WI-0059: the staged dispatcher source contains `SDLC-TEST-CASE:`, so the trace check runs as well.
    expect(await readLog(layout.log)).toEqual([
      { path: join(layout.sdlc, 'bin/cli.js'), args: ['work-item', 'validate', '--work-item', WORK_ITEM_ID, '--json'], cwd: layout.sdlc },
      { path: join(layout.sdlc, 'bin/cli.js'), args: ['hook', 'precommit', 'testCase'], cwd: layout.sdlc },
    ]);
  });
});

describe('WI-0138 installer repository registry', () => {
  const CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';

  // SDLC-TEST-CASE: WI-0138-10000000_TC-INSTALL-CREATES-REGISTRY
  it('WI-0138-10000000_TC-INSTALL-CREATES-REGISTRY creates ~/.sdlc/config.json with the repository registry entry', async () => {
    const layout = await createLayout();
    const result = await installResult(layout);
    expect(result.code, result.stderr).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0138-10000000_TC-INSTALL-KEEPS-CONFIG
  it('WI-0138-10000000_TC-INSTALL-KEEPS-CONFIG adds the entry to an existing config, keeps the rest, and is idempotent', async () => {
    const layout = await createLayout();
    const configPath = join(layout.home, '.sdlc/config.json');
    const earlier = {
      schema: CONFIG_SCHEMA,
      schemaRegistryRoot: join(layout.parent, 'registry'),
      unknownToTheCli: { nested: [1, 'two'] },
      repositories: { other: join(layout.parent, 'other-repository') },
    };
    await mkdir(join(layout.home, '.sdlc'), { recursive: true });
    await writeFile(configPath, `${JSON.stringify(earlier)}\n`);

    const first = await installResult(layout);
    expect(first.code, first.stderr).toBe(0);
    const afterFirst = await readFile(configPath, 'utf8');
    const { repositories: _migrated, ...withoutRepositories } = earlier;
    expect(JSON.parse(afterFirst)).toEqual(withoutRepositories);

    const second = await installResult(layout);
    expect(second.code, second.stderr).toBe(0);
    expect(await readFile(configPath, 'utf8')).toBe(afterFirst);
  });

  // SDLC-TEST-CASE: WI-0138-10000000_TC-INSTALL-INVALID-CONFIG
  it('WI-0138-10000000_TC-INSTALL-INVALID-CONFIG refuses a config that is not valid JSON and leaves it unchanged', async () => {
    const layout = await createLayout();
    const configPath = join(layout.home, '.sdlc/config.json');
    const invalid = '{ "schema": "https://schemas.handschuh.dev/sdlc/config/v1",\n  not json\n';
    await mkdir(join(layout.home, '.sdlc'), { recursive: true });
    await writeFile(configPath, invalid);

    const result = await installResult(layout);
    expect(result.code).not.toBe(0);
    const lines = result.stderr.replace(/\n$/u, '').split('\n');
    expect(lines, result.stderr).toHaveLength(1);
    expect(lines[0]).toContain(configPath);
    expect(await readFile(configPath, 'utf8')).toBe(invalid);
  });
});

// WI-0148: the installer checks its arguments and the hook prerequisites before it changes anything.
interface InstallerRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runInstaller(layout: Layout, args: readonly string[]): Promise<InstallerRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(layout.sdlc, 'scripts/install.mjs'), '--link-source', ...args], {
      cwd: layout.consumer,
      env: { ...process.env, HOME: layout.home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// FIX-INSTALL-LAYOUT: the createLayout layout plus `.claude/agents` in the sdlc fixture, so a full install would link it.
async function createInstallLayout(): Promise<Layout> {
  const layout = await createLayout();
  await mkdir(join(layout.sdlc, '.claude/agents'), { recursive: true });
  await writeFile(join(layout.sdlc, '.claude/agents/fixture-agent.md'), '---\nname: fixture-agent\ndescription: fixture\n---\nfixture\n');
  return layout;
}

function stderrLines(run: InstallerRun): string[] {
  return run.stderr.split('\n').filter((line) => line.length > 0);
}

/** Nothing changed: no ~/.sdlc/config.json, no ~/.claude/agents, and no consumer hook with an sdlc managed block. */
async function expectNothingChanged(layout: Layout): Promise<void> {
  await expect(stat(join(layout.home, '.sdlc/config.json'))).rejects.toThrow();
  await expect(stat(join(layout.home, '.claude/agents'))).rejects.toThrow();
  for (const name of ALL_GIT_HOOKS) {
    const content = await readFile(hookPath(layout, name), 'utf8').catch(() => '');
    expect(content, name).not.toContain(START);
  }
}

describe('WI-0148 installer help, argument checks, and hook prerequisites', () => {
  // SDLC-TEST-CASE: WI-0148-10000000_TC-INSTALL-HELP
  it('WI-0148-10000000_TC-INSTALL-HELP prints usage for -h and --help and changes nothing', async () => {
    const layout = await createInstallLayout();
    for (const flag of ['-h', '--help']) {
      const run = await runInstaller(layout, [flag]);
      expect(run.code, `${flag}: ${run.stderr}`).toBe(0);
      for (const text of ['-h', '--help', '--hooks', '--skill <dir>', '--no-agents', 'Git hooks', '~/.sdlc/config.json', 'repositories', 'SKILL.md', '~/.claude/agents']) {
        expect(run.stdout, `${flag} names ${text}`).toContain(text);
      }
      await expectNothingChanged(layout);
    }
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-INSTALL-UNKNOWN-OPTION
  it('WI-0148-10000000_TC-INSTALL-UNKNOWN-OPTION rejects --hook with one line before changing anything', async () => {
    const layout = await createInstallLayout();
    const run = await runInstaller(layout, ['--hook']);
    expect(run.code).not.toBe(0);
    expect(stderrLines(run)).toHaveLength(1);
    expect(stderrLines(run)[0]).toContain('--hook');
    await expectNothingChanged(layout);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-INSTALL-STRAY-ARGUMENT
  it('WI-0148-10000000_TC-INSTALL-STRAY-ARGUMENT rejects a stray argument with one line before changing anything', async () => {
    const layout = await createInstallLayout();
    const run = await runInstaller(layout, ['--hooks', 'extra']);
    expect(run.code).not.toBe(0);
    expect(stderrLines(run)).toHaveLength(1);
    expect(stderrLines(run)[0]).toContain('extra');
    await expectNothingChanged(layout);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-INSTALL-DIST-MISSING
  it('WI-0148-10000000_TC-INSTALL-DIST-MISSING fails before changing anything when dist/ is not built', async () => {
    const layout = await createInstallLayout();
    await rm(join(layout.sdlc, 'dist'), { recursive: true });
    const run = await runInstaller(layout, ['--hooks']);
    expect(run.code).not.toBe(0);
    expect(stderrLines(run)).toHaveLength(1);
    expect(stderrLines(run)[0]).toContain(join(layout.sdlc, 'dist'));
    expect(stderrLines(run)[0]).toContain('yarn build');
    await expectNothingChanged(layout);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-INSTALL-CLI-NOT-RUNNABLE
  it('WI-0148-10000000_TC-INSTALL-CLI-NOT-RUNNABLE fails before changing anything when the sdlc CLI cannot run', async () => {
    const layout = await createInstallLayout();
    // A CLI that always fails and writes to stderr: its output must not reach the installer's one line.
    await writeFile(join(layout.sdlc, 'bin/cli.js'), "process.stderr.write('broken cli\\nsecond line\\n');\nprocess.exit(1);\n");
    const run = await runInstaller(layout, ['--hooks']);
    expect(run.code).not.toBe(0);
    expect(stderrLines(run)).toHaveLength(1);
    expect(stderrLines(run)[0]).toContain(join(layout.sdlc, 'bin/cli.js'));
    expect(stderrLines(run)[0]).toContain('yarn install');
    expect(stderrLines(run)[0]).toContain('yarn build');
    await expectNothingChanged(layout);
  });

  // SDLC-TEST-CASE: WI-0148-10000000_TC-INSTALL-PREREQUISITES-PRESENT
  it('WI-0148-10000000_TC-INSTALL-PREREQUISITES-PRESENT installs the hooks when dist/ exists and the CLI runs', async () => {
    const layout = await createInstallLayout();
    const run = await runInstaller(layout, ['--hooks']);
    expect(run.code, run.stderr).toBe(0);
    const report = JSON.parse(run.stdout) as { hooks: string[] };
    expect([...report.hooks].sort()).toEqual(SHIM_HOOKS.map((name) => hookPath(layout, name)).sort());
    for (const name of SHIM_HOOKS) {
      const blocks = managedBlocks(await readFile(hookPath(layout, name), 'utf8'));
      expect(blocks, name).toHaveLength(1);
      expect(blocks[0], name).toContain(expectedShimCall(name));
    }
  });
});

// WI-0187: a stub CLI that also records whether SDLC_CONFIG is set, written only by the WI-0187 test, so the
// invocations that STUB_CLI records for the WI-0053 tests stay as they are.
const CONFIG_RECORDING_STUB_CLI = [
  '#!/usr/bin/env node',
  "import { appendFileSync } from 'node:fs';",
  'const args = process.argv.slice(2);',
  'const log = process.env.SDLC_HOOK_CLI_LOG;',
  'if (log) appendFileSync(log, JSON.stringify({ path: process.argv[1], args, cwd: process.cwd(), sdlcConfig: process.env.SDLC_CONFIG ?? null }) + "\\n");',
  "process.stdout.write(JSON.stringify({ valid: true }) + '\\n');",
  '',
].join('\n');

describe('WI-0187 consumer repositories keep the installed CLI schemas', () => {
  // SDLC-TEST-CASE: WI-0187-10000000_TC-CONSUMER-OWN-SCHEMAS
  it('WI-0187-10000000_TC-CONSUMER-OWN-SCHEMAS validates a consumer with a schemas/ directory of its own with the installed CLI and no configuration layer', async () => {
    const layout = await createLayout();
    await writeFile(join(layout.sdlc, 'bin/cli.js'), CONFIG_RECORDING_STUB_CLI);
    await writeDispatchingHooks(layout);
    // The consumer's committed package.json is named "consumer"; the sdlc fixture's is named "sdlc-fixture".
    await mkdir(join(layout.consumer, 'schemas/work-item/v3'), { recursive: true });
    await writeFile(join(layout.consumer, 'schemas/work-item/v3/work-item.schema.json'), `${JSON.stringify({ type: 'object', required: ['consumer'] })}\n`);
    await git(layout.consumer, ['add', '--', 'schemas']);
    const schemas = await commit(layout.consumer, { HOME: layout.home, SDLC_CONFIG: undefined, SDLC_HOOK_CLI_LOG: layout.log });
    expect(schemas.code, schemas.output).toBe(0);
    expect(await git(layout.consumer, ['ls-files', '--', 'package.json', 'schemas'])).toBe('package.json\nschemas/work-item/v3/work-item.schema.json');

    await stageWorkItem(layout);
    const result = await commit(layout.consumer, { HOME: layout.home, SDLC_CONFIG: undefined, SDLC_HOOK_CLI_LOG: layout.log });

    expect(result.code, result.output).toBe(0);
    expect(await readLog(layout.log)).toEqual([
      { path: join(layout.sdlc, 'bin/cli.js'), args: ['work-item', 'validate', '--work-item', WORK_ITEM_ID, '--json'], cwd: layout.consumer, sdlcConfig: null },
    ]);
    expect(result.output.split('\n').filter((line) => line.includes('schemas of the tree being committed')), result.output).toHaveLength(0);
  });
});
