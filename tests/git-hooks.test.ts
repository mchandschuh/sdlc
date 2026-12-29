import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { ALL_GIT_HOOKS, HOOK_NOTICES } from '../scripts/git_hooks.mjs';
import { defineReferencedTestCases } from './support/test-strategy-fixture.js';
import { copyStoredWorkItemFixture } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const installerSource = join(process.cwd(), 'scripts/install.mjs');
const dispatcherSource = join(process.cwd(), 'scripts/git_hooks.mjs');
const cliSource = join(process.cwd(), 'bin/cli.js');
const distSource = join(process.cwd(), 'dist');
const schemasSource = join(process.cwd(), 'schemas');
const packageSource = join(process.cwd(), 'package.json');
const DOCUMENTED_GIT_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
  'post-index-change',
];
const HOOKS = DOCUMENTED_GIT_HOOKS;
const temporaryDirectories: string[] = [];
// WI-0104: time limits sized from each test's slowest duration in repeated runs of this file under concurrent agent
// load (one-minute load average of 40 and more): every limit is at least 10 times that duration. The tests start
// many git and node processes, and a shared CPU stretches them several times over their unloaded duration.
const HOOK_TEST_TIME_LIMIT_MS = 120_000;
// The start-and-branch-enforcement test and the WI-0187 tree-schemas tests copy the built CLI and schemas, start a
// linked worktree, and run the real CLI through the hooks.
const HOOK_INTEGRATION_TEST_TIME_LIMIT_MS = 300_000;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// WI-0088: only these hooks' installed wrappers call the dispatcher; the other 25 get a no-op block.
const DISPATCHING_HOOKS: readonly string[] = ['pre-commit', 'post-merge', 'pre-push'];
const NO_OP_HOOKS = HOOKS.filter((hook) => !DISPATCHING_HOOKS.includes(hook));
const MANAGED_BLOCK = /# >>> sdlc managed hook >>>[\s\S]*?# <<< sdlc managed hook <<</gu;

interface TestRepositoryOptions {
  readonly existingHook?: string;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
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
    child.stdin.end(options.input ?? '');
  });
}

async function createRepository(options: TestRepositoryOptions = {}): Promise<{ root: string; hook: string; log: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-git-hooks-'));
  temporaryDirectories.push(root);
  const log = join(root, 'hook-cli.log');
  const scriptDirectory = join(root, 'scripts');
  const binDirectory = join(root, 'bin');
  const home = join(root, 'home');
  await mkdir(scriptDirectory, { recursive: true });
  await mkdir(binDirectory, { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'sdlc-hook-fixture', version: '0.7.2', type: 'module' }));
  await writeFile(join(scriptDirectory, 'install.mjs'), await readFile(installerSource));
  await writeFile(join(scriptDirectory, 'git_hooks.mjs'), await readFile(dispatcherSource));
  await writeFile(join(binDirectory, 'cli.js'), [
    '#!/usr/bin/env node',
    "import { appendFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    "const workItemId = args[args.indexOf('--work-item') + 1];",
    "const log = process.env.SDLC_HOOK_CLI_LOG;",
    "if (log) appendFileSync(log, `${workItemId}\\n`);",
    "const failed = (process.env.SDLC_HOOK_FAIL_IDS ?? '').split(',').filter(Boolean).includes(workItemId);",
    // WI-0242: the trace check (`hook precommit testCase`, logged as `hook`) fails with a marker listing line and a
    // finding line without a remediation; SDLC_HOOK_NO_REPORT makes a failed validation write no report.
    "if (args[0] === 'hook' && failed) process.stdout.write('added WI-0001-10000000_TC-STUB tests/stub.test.ts:1\\nfinding STUB_TRACE tests/stub.test.ts:1 trace fixture finding\\n');",
    "else if (!failed || !process.env.SDLC_HOOK_NO_REPORT) process.stdout.write(JSON.stringify({ schema: 'sdlc-work-item-validation/v1', workItemId, valid: !failed, findings: failed ? [`invalid fixture for ${workItemId}`] : [] }) + '\\n');",
    "if (failed) process.stderr.write(`validation stderr for ${workItemId}\\n`);",
    // WI-0242: a passing call can also write to stderr, so tests can prove the hook does not forward it.
    "else if (process.env.SDLC_HOOK_PASS_STDERR) process.stderr.write(`passing stderr for ${workItemId}\\n`);",
    'process.exitCode = failed ? 1 : 0;',
    '',
  ].join('\n'));
  await chmod(join(binDirectory, 'cli.js'), 0o755);
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout; an empty dist/ stands in for the build.
  await mkdir(join(root, 'dist'));
  await git(root, ['init', '--quiet']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await writeFile(join(root, 'README.md'), 'fixture baseline\n');
  const hook = join(root, '.git/hooks/pre-commit');
  if (options.existingHook !== undefined) {
    await writeFile(hook, options.existingHook);
    await chmod(hook, 0o755);
  }
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
  await git(root, ['add', '--', 'README.md']);
  await git(root, ['commit', '--quiet', '-m', 'fixture baseline']);
  return { root, hook, log };
}

async function stage(root: string, relativePath: string, content = 'fixture\n'): Promise<void> {
  const path = join(root, relativePath);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content);
  await git(root, ['add', '--', relativePath]);
}

async function commit(root: string, env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', root, 'commit', '-m', 'test commit'], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

async function runDispatcher(root: string, hook: string, args: readonly string[] = [], input = '', env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
  return runProcess(process.execPath, [join(root, 'scripts/git_hooks.mjs'), 'dispatch', hook, ...args], { cwd: root, input, env });
}

describe('unified Git hook dispatcher', { timeout: HOOK_TEST_TIME_LIMIT_MS }, () => {
  it('defines one canonical handler name for every documented Git hook', () => {
    expect(ALL_GIT_HOOKS).toEqual(DOCUMENTED_GIT_HOOKS);
    expect(new Set(ALL_GIT_HOOKS).size).toBe(DOCUMENTED_GIT_HOOKS.length);
  });

  it('routes supported hooks and rejects unknown hook names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-dispatcher-routing-'));
    temporaryDirectories.push(root);
    await git(root, ['init', '--quiet']);
    await git(root, ['checkout', '-b', 'main']);
    await writeFile(join(root, 'package.json'), '{}');
    await mkdir(join(root, 'scripts'), { recursive: true });
    await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
    await git(root, ['add', '--', 'package.json', 'scripts/git_hooks.mjs']);
    await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
    await git(root, ['config', 'user.name', 'sdlc tests']);
    await git(root, ['commit', '--quiet', '-m', 'baseline']);

    for (const hook of HOOKS) {
      const result = await runDispatcher(root, hook);
      expect(result.code, hook).toBe(0);
    }
    const unknown = await runDispatcher(root, 'unknown-hook');
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain('Unknown Git hook');
  });

  // SDLC-TEST-CASE: WI-0088-10000000_TC-WRAPPER-CONTRACT
  it('installs executable uniform wrappers idempotently and preserves existing content', async () => {
    const repository = await createRepository({
      existingHook: '#!/bin/sh\necho existing-hook >> "$SDLC_HOOK_EXISTING_LOG"\nexit 0\n',
    });
    const first = await Promise.all(HOOKS.map((hook) => readFile(join(repository.root, '.git/hooks', hook), 'utf8')));
    const firstMode = (await stat(repository.hook)).mode & 0o111;

    await execFileAsync(process.execPath, [join(repository.root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: repository.root, env: { ...process.env, HOME: join(repository.root, 'home') } });

    const second = await Promise.all(HOOKS.map((hook) => readFile(join(repository.root, '.git/hooks', hook), 'utf8')));
    expect(second).toEqual(first);
    expect(firstMode).not.toBe(0);
    expect(first[HOOKS.indexOf('pre-commit')]).toContain('existing-hook');
    expect(first.every((content, index) => !DISPATCHING_HOOKS.includes(HOOKS[index]!) || content.includes(`git_hooks.mjs" dispatch "${HOOKS[index]}" "$@"`))).toBe(true);
    for (const hook of NO_OP_HOOKS) {
      const blocks = first[HOOKS.indexOf(hook)]!.match(MANAGED_BLOCK) ?? [];
      expect(blocks, hook).toHaveLength(1);
      expect(blocks[0], hook).not.toContain('node');
      expect(blocks[0], hook).not.toContain('git_hooks.mjs');
    }
    const normalized = first.map((content, index) => content.match(/# >>> sdlc managed hook >>>[\s\S]*?# <<< sdlc managed hook <<</u)?.[0]?.replace(`dispatch \"${HOOKS[index]}\"`, 'dispatch \"<hook>\"'));
    expect(new Set(normalized.filter((_, index) => DISPATCHING_HOOKS.includes(HOOKS[index]!))).size).toBe(1);
    expect(new Set(normalized.filter((_, index) => !DISPATCHING_HOOKS.includes(HOOKS[index]!))).size).toBe(1);
    expect(new Set(normalized).size).toBe(2);
  });

  it('executes every actual installed hook wrapper and forwards the wrapper boundary', async () => {
    const repository = await createRepository();
    for (const hook of HOOKS) {
      const wrapper = join(repository.root, '.git/hooks', hook);
      expect((await stat(wrapper)).mode & 0o111, hook).not.toBe(0);
      const result = await runProcess(wrapper, ['wrapper-argument'], { cwd: repository.root, input: `stdin for ${hook}\n` });
      expect(result.code, hook).toBe(0);
    }
  });

  it('replaces legacy split installer blocks without removing unmanaged content', async () => {
    const legacy = [
      '#!/bin/sh',
      'echo unmanaged-hook >> "$SDLC_HOOK_EXISTING_LOG"',
      '# >>> sdlc work-item validation >>>',
      'node old-installer.mjs --run-hook',
      '# <<< sdlc work-item validation <<<',
      '',
    ].join('\n');
    const repository = await createRepository({ existingHook: legacy });
    const content = await readFile(repository.hook, 'utf8');
    expect(content).toContain('unmanaged-hook');
    expect(content).not.toContain('old-installer.mjs');
    expect(content).not.toContain('sdlc work-item validation');
    expect(content).toContain('git_hooks.mjs');
  });

  it('forwards the hook name, original arguments, and stdin through the wrapper', async () => {
    const repository = await createRepository();
    const received = join(repository.root, 'wrapper-received.json');
    await writeFile(join(repository.root, 'scripts/git_hooks.mjs'), [
      "import { appendFileSync } from 'node:fs';",
      "let input = '';",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => appendFileSync('wrapper-received.json', JSON.stringify({ args: process.argv.slice(2), input })));",
      '',
    ].join('\n'));
    const result = await runProcess(join(repository.root, '.git/hooks/pre-push'), ['first', 'argument with spaces'], { cwd: repository.root, input: 'push stdin\n' });
    expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(received, 'utf8'))).toEqual({ args: ['dispatch', 'pre-push', 'first', 'argument with spaces'], input: 'push stdin\n' });
  });

  it('skips unrelated commits and validates each staged work item once', async () => {
    const repository = await createRepository();
    await stage(repository.root, 'README.md');
    await commit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });
    expect(await readFile(repository.log).catch(() => '')).toBe('');

    await stage(repository.root, '.docs/work-items/WI-0002/work-item.json');
    await stage(repository.root, '.docs/work-items/WI-0001/steps/task.yaml');
    await commit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });
    // WI-0059: the staged task record also runs the trace check, which this stub logs by its first argument.
    expect(await readFile(repository.log, 'utf8')).toBe('WI-0001\nWI-0002\nhook\n');
  });

  // SDLC-TEST-CASE: WI-0242-10000000_TC-STUB-VALIDATION-FINDINGS
  it('WI-0242-10000000_TC-STUB-VALIDATION-FINDINGS prints the validation findings with a remediation, blocks the commit, and leaves staged files unchanged', async () => {
    const repository = await createRepository();
    const relativePath = '.docs/work-items/WI-0099/work-item.json';
    const content = '{"invalid":true}\n';
    await stage(repository.root, relativePath, content);

    let failure: { stdout?: string; stderr?: string } | undefined;
    try {
      await commit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0099' });
    } catch (error) {
      failure = error as { stdout?: string; stderr?: string };
    }

    expect(failure).toBeDefined();
    const output = `${failure?.stdout ?? ''}${failure?.stderr ?? ''}`;
    expect(output).toMatch(/^invalid fixture.*\nRemediation: \S/mu);
    expect(output).not.toContain('"workItemId":"WI-0099"');
    expect(output).not.toContain('"valid":false');
    expect(output).toContain('validation stderr for WI-0099');
    expect(await readFile(join(repository.root, relativePath), 'utf8')).toBe(content);
    expect(await git(repository.root, ['status', '--short'])).toContain(`A  ${relativePath}`);
  });

  it('runs preserved unmanaged hook content before a valid work-item commit', async () => {
    const repository = await createRepository({
      existingHook: '#!/bin/sh\necho existing-hook >> "$SDLC_HOOK_EXISTING_LOG"\nexit 0\n',
    });
    await stage(repository.root, '.docs/work-items/WI-0003/work-item.json');
    await commit(repository.root, {
      SDLC_HOOK_CLI_LOG: repository.log,
      SDLC_HOOK_EXISTING_LOG: join(repository.root, 'existing-hook.log'),
    });

    expect(await readFile(join(repository.root, 'existing-hook.log'), 'utf8')).toBe('existing-hook\n');
    expect(await readFile(repository.log, 'utf8')).toBe('WI-0003\n');
  });

  it('installs the post-merge reminder and pre-push release behavior through dispatch', async () => {
    const repository = await createRepository();
    expect(await readFile(join(repository.root, '.git/hooks/post-merge'), 'utf8')).toContain('dispatch "post-merge"');
    expect(await readFile(join(repository.root, '.git/hooks/pre-push'), 'utf8')).toContain('dispatch "pre-push"');
    const result = await runProcess(join(repository.root, '.git/hooks/post-merge'), [], { cwd: repository.root });
    expect(result.code).toBe(0);
    expect(result.output).toContain('Post-merge reminder');
  });

  // SDLC-TEST-CASE: WI-0088-10000000_TC-NOOP-HOOKS-NO-DISPATCH
  it('WI-0088-10000000_TC-NOOP-HOOKS-NO-DISPATCH starts the dispatcher only for pre-commit, pre-push, and post-merge', async () => {
    const repository = await createRepository();
    try {
      // A recording stub in place of the installed dispatcher: it records the hook name, reads its stdin, and exits 0.
      const record = join(repository.root, '.git/dispatched-hooks.log');
      await writeFile(join(repository.root, 'scripts/git_hooks.mjs'), [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(record)}, process.argv[3] + '\\n');`,
        'process.stdin.resume();',
        '',
      ].join('\n'));
      for (const hook of HOOKS) {
        const result = await runProcess(join(repository.root, '.git/hooks', hook), ['wrapper-argument'], { cwd: repository.root, input: `stdin for ${hook}\n` });
        expect(result.code, `${hook}: ${result.output}`).toBe(0);
      }
      expect(await cliLog(record)).toEqual(HOOKS.filter((hook) => DISPATCHING_HOOKS.includes(hook)));

      await rm(record, { force: true });
      const commits = Number(await git(repository.root, ['rev-list', '--count', 'HEAD']));
      await stage(repository.root, 'README.md', 'changed through the installed hooks\n');
      await commit(repository.root);
      await git(repository.root, ['switch', '--quiet', '-c', 'wi-0088-switched']);
      expect(await cliLog(record)).toEqual(['pre-commit']);
      expect(Number(await git(repository.root, ['rev-list', '--count', 'HEAD']))).toBe(commits + 1);
      expect(await git(repository.root, ['branch', '--show-current'])).toBe('wi-0088-switched');
    } finally {
      await rm(repository.root, { recursive: true, force: true });
    }
  });

  // SDLC-TEST-CASE: WI-0088-10000000_TC-NOOP-WRAPPER-DRAINS-STDIN
  it('WI-0088-10000000_TC-NOOP-WRAPPER-DRAINS-STDIN reads 1 MiB of stdin to the end in a no-op wrapper', async () => {
    const repository = await createRepository();
    try {
      const line = `${'0'.repeat(40)} ${'1'.repeat(40)} refs/heads/wi-0088-drain\n`;
      const input = line.repeat(Math.ceil((1024 * 1024) / line.length));
      expect(input.length).toBeGreaterThanOrEqual(1024 * 1024);
      // Wait for both the wrapper's exit and the end of the writing side, so a write error is always observed.
      const result = await new Promise<{ code: number | null; writeError: Error | undefined }>((resolve, reject) => {
        const child = spawn(join(repository.root, '.git/hooks/reference-transaction'), ['prepared'], { cwd: repository.root, stdio: ['pipe', 'ignore', 'ignore'] });
        let code: number | null = null;
        let writeError: Error | undefined;
        let pending = 2;
        const settle = (): void => {
          pending -= 1;
          if (pending === 0) resolve({ code, writeError });
        };
        child.on('error', reject);
        child.stdin.on('error', (error) => { writeError = error; });
        child.stdin.on('close', settle);
        child.on('close', (exitCode) => { code = exitCode; settle(); });
        child.stdin.end(input);
      });
      expect(result.writeError).toBeUndefined();
      expect(result.code).toBe(0);
    } finally {
      await rm(repository.root, { recursive: true, force: true });
    }
  });

  // SDLC-TEST-CASE: WI-0088-10000000_TC-REINSTALL-PREVIOUS-WRAPPERS
  it('WI-0088-10000000_TC-REINSTALL-PREVIOUS-WRAPPERS replaces the previous dispatching blocks of no-op hooks on re-installation', async () => {
    const repository = await createRepository();
    try {
      const hooksDirectory = join(repository.root, '.git/hooks');
      const fresh = await Promise.all(HOOKS.map((hook) => readFile(join(hooksDirectory, hook), 'utf8')));
      // What the previous installer wrote: the dispatching block in every hook; post-commit also has unmanaged content.
      const dispatcher = join(repository.root, 'scripts/git_hooks.mjs');
      const previousBlock = (hook: string): string[] => [
        '# >>> sdlc managed hook >>>',
        `node "${dispatcher}" dispatch "${hook}" "$@"`,
        'status=$?',
        'if [ "$status" -ne 0 ]; then exit "$status"; fi',
        '# <<< sdlc managed hook <<<',
      ];
      for (const hook of HOOKS) {
        const previous = hook === 'post-commit'
          ? ['#!/bin/sh', 'echo unmanaged-post-commit', ...previousBlock(hook), '', 'exit 0', '']
          : ['#!/bin/sh', '', ...previousBlock(hook), ''];
        await writeFile(join(hooksDirectory, hook), previous.join('\n'));
      }

      await execFileAsync(process.execPath, [join(repository.root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: repository.root, env: { ...process.env, HOME: join(repository.root, 'home') } });

      const reinstalled = await Promise.all(HOOKS.map((hook) => readFile(join(hooksDirectory, hook), 'utf8')));
      for (const [index, hook] of HOOKS.entries()) {
        const blocks = reinstalled[index]!.match(MANAGED_BLOCK) ?? [];
        expect(blocks, hook).toHaveLength(1);
        if (DISPATCHING_HOOKS.includes(hook)) {
          expect(blocks[0], hook).toContain(`git_hooks.mjs" dispatch "${hook}" "$@"`);
          continue;
        }
        expect(blocks[0], hook).toBe(fresh[index]!.match(MANAGED_BLOCK)?.[0]);
        expect(reinstalled[index], hook).not.toContain('node');
        expect(reinstalled[index], hook).not.toContain('git_hooks.mjs');
      }
      expect(reinstalled[HOOKS.indexOf('post-commit')]).toContain('echo unmanaged-post-commit');
    } finally {
      await rm(repository.root, { recursive: true, force: true });
    }
  });

  // SDLC-TEST-CASE: WI-0061-10000000_TC-HOOK-INTEGRATION
  it('exercises work-item start and task-processing branch enforcement through installed hooks', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'sdlc-hook-branch-operations-'));
    temporaryDirectories.push(temporaryRoot);
    const root = await realpath(temporaryRoot);
    const worktree = `${root}-WI-0032-hook-delivery-tests`;
    temporaryDirectories.push(worktree);
    try {
      const home = join(root, 'home');
      await mkdir(join(root, 'bin'), { recursive: true });
      await cp(cliSource, join(root, 'bin/cli.js'));
      await chmod(join(root, 'bin/cli.js'), 0o755);
      await cp(distSource, join(root, 'dist'), { recursive: true });
      await cp(schemasSource, join(root, 'schemas'), { recursive: true });
      await cp(packageSource, join(root, 'package.json'));
      await mkdir(join(root, '.claude/scripts'), { recursive: true });
      await cp(join(process.cwd(), '.claude/scripts/sdlc-configuration.mjs'), join(root, '.claude/scripts/sdlc-configuration.mjs'));
      await cp(join(process.cwd(), 'config'), join(root, 'config'), { recursive: true });
      await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
      await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\n');
      await mkdir(join(root, '.docs/work-items'), { recursive: true });
      await copyStoredWorkItemFixture(root, 'WI-0032');
      await defineReferencedTestCases(root, 'WI-0032');
      const implementationTaskPath = join(root, '.docs/work-items/WI-0032/steps/WI-0032-10000000-implementation.yaml');
      const implementationTask = await readFile(implementationTaskPath, 'utf8');
      await writeFile(implementationTaskPath, implementationTask.replace('processingStatus: processing_completed', 'processingStatus: unprocessed'));
      const workItemPath = join(root, '.docs/work-items/WI-0032/work-item.json');
      const workItem = JSON.parse(await readFile(workItemPath, 'utf8')) as { status: string; context: { branch: { created: boolean } } };
      workItem.status = 'planned';
      workItem.context.branch.created = false;
      await writeFile(workItemPath, `${JSON.stringify(workItem, null, 2)}\n`);
      await mkdir(join(root, 'scripts'), { recursive: true });
      await writeFile(join(root, 'scripts/install.mjs'), await readFile(installerSource));
      await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
      await git(root, ['init', '--quiet']);
      await git(root, ['checkout', '-b', 'main']);
      await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
      await git(root, ['config', 'user.name', 'sdlc tests']);
      await writeFile(join(root, 'README.md'), 'fixture baseline\n');
      await git(root, ['add', '--', 'README.md']);
      await git(root, ['commit', '--quiet', '-m', 'fixture baseline']);
      await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
      await git(root, ['add', '--', '.docs/work-items/WI-0032', '.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts', '.claude', 'config']);
      await git(root, ['commit', '--quiet', '-m', 'baseline WI-0032 fixture']);

      const start = await runProcess(process.execPath, [join(root, 'bin/cli.js'), 'work-item', 'start', '--work-item', 'WI-0032', '--json'], { cwd: root, env: { HOME: home } });
      expect(start.code, `${start.output}\nstatus=${await git(root, ['status', '--short'])}`).toBe(0);
      expect(start.output).toContain('"started": true');
      expect(JSON.parse(start.output).worktreePath).toBe(worktree);
      expect(await git(root, ['branch', '--show-current'])).toBe('main');
      expect(await git(root, ['log', '-1', '--format=%s', 'main'])).toBe('WI-0032: chore(work-item): start processing branch');
      expect(await git(root, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${worktree}\nHEAD ${await git(root, ['rev-parse', 'main'])}\nbranch refs/heads/WI-0032-hook-delivery-tests`);
      expect(await git(worktree, ['branch', '--show-current'])).toBe('WI-0032-hook-delivery-tests');

      const taskPath = '.docs/work-items/WI-0032/steps/WI-0032-10000000-implementation.yaml';
      const before = await readFile(join(root, taskPath), 'utf8');
      const processed = before.replace('processingStatus: unprocessed', 'processingStatus: processing_completed');
      await writeFile(join(root, taskPath), processed);
      await git(root, ['add', '--', taskPath]);
      await expect(execFileAsync('git', ['-C', root, 'commit', '-m', 'wrong branch task processing'], { encoding: 'utf8' })).rejects.toThrow();
      expect(await git(root, ['status', '--short'])).toContain(`M  ${taskPath}`);

      await writeFile(join(worktree, taskPath), processed);
      await git(worktree, ['add', '--', taskPath]);
      await git(worktree, ['commit', '--quiet', '-m', 'process WI-0032 implementation task']);
      expect(await git(worktree, ['log', '-1', '--format=%s'])).toBe('process WI-0032 implementation task');
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  }, HOOK_INTEGRATION_TEST_TIME_LIMIT_MS);

  it('exercises the installed primary pre-push wrapper for a local no-remote revision release', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-hook-local-release-'));
    temporaryDirectories.push(root);
    const scriptDirectory = join(root, 'scripts');
    await mkdir(scriptDirectory, { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.7.2', type: 'module' }));
    await writeFile(join(scriptDirectory, 'install.mjs'), await readFile(installerSource));
    await writeFile(join(scriptDirectory, 'git_hooks.mjs'), await readFile(dispatcherSource));
    // WI-0148: `install.mjs --hooks` requires a built sdlc checkout and a runnable CLI; neither is committed.
    await mkdir(join(root, 'dist'));
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin/cli.js'), 'process.exitCode = 0;\n');
    await git(root, ['init', '--quiet']);
    await git(root, ['checkout', '-b', 'main']);
    await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
    await git(root, ['config', 'user.name', 'sdlc tests']);
    await git(root, ['add', '--', 'package.json', 'scripts']);
    await git(root, ['commit', '--quiet', '-m', 'release fixture baseline']);
    await git(root, ['tag', '--annotate', '0.7.2', '-m', 'Release 0.7.2']);
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.7.3', type: 'module' }));
    await mkdir(join(root, '.docs/work-items/WI-0099'), { recursive: true });
    await writeFile(join(root, '.docs/work-items/WI-0099/work-item.json'), JSON.stringify({ status: 'complete', versionSuggestion: { impact: 'revision' } }));
    await git(root, ['add', '--', 'package.json', '.docs/work-items/WI-0099/work-item.json']);
    await git(root, ['commit', '--quiet', '-m', 'complete local revision fixture']);
    const head = await git(root, ['rev-parse', 'HEAD']);
    await git(root, ['tag', '--annotate', '0.7.3', '-m', 'Release 0.7.3']);
    await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: join(root, 'home') } });
    const tagObject = await git(root, ['rev-parse', 'refs/tags/0.7.3']);
    const baseline = await git(root, ['rev-parse', 'HEAD~1']);
    const input = [`refs/heads/main ${head} refs/heads/main ${baseline}`, `refs/tags/0.7.3 ${tagObject} refs/tags/0.7.3 ${'0'.repeat(40)}`].join('\n') + '\n';
    const result = await runProcess(join(root, '.git/hooks/pre-push'), ['origin'], { cwd: root, input });
    expect(result.code).toBe(0);
  });

  it('rejects a primary push when package.json is ahead of calculated impact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-release-ahead-hook-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, 'scripts'), { recursive: true });
    await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
    await writeFile(join(root, 'package.json'), JSON.stringify({ version: '0.9.0' }));
    await git(root, ['init', '--quiet']);
    await git(root, ['checkout', '-b', 'main']);
    await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
    await git(root, ['config', 'user.name', 'sdlc tests']);
    await git(root, ['add', '--', 'package.json', 'scripts/git_hooks.mjs']);
    await git(root, ['commit', '--quiet', '-m', 'baseline']);
    await git(root, ['tag', '--annotate', '0.7.0', '-m', 'Release 0.7.0']);
    const baseline = await git(root, ['rev-parse', 'HEAD']);
    await mkdir(join(root, '.docs/work-items/WI-0099'), { recursive: true });
    await writeFile(join(root, '.docs/work-items/WI-0099/work-item.json'), JSON.stringify({ status: 'complete', versionSuggestion: { impact: 'minor' } }));
    await git(root, ['add', '--', '.docs/work-items/WI-0099/work-item.json']);
    await git(root, ['commit', '--quiet', '-m', 'complete work item']);
    const head = await git(root, ['rev-parse', 'HEAD']);
    const result = await runDispatcher(root, 'pre-push', ['origin'], `refs/heads/main ${head} refs/heads/main ${baseline}\n`);
    expect(result.code).toBe(1);
    expect(result.output).toContain('package.json contains 0.9.0');
  });
});

// WI-0146: the primary-branch pre-push release check in consumer repositories. Each test builds a temporary
// repository on main with a copy of the dispatcher, as 'rejects a primary push when package.json is ahead of
// calculated impact' does, and runs the pre-push handler with ref-update lines on stdin. The handler reads
// package.json at the tip from the checkout, so every run happens with the pushed tip checked out.
const PRE_PUSH_ZERO_SHA = '0'.repeat(40);
const COMPLETED_MINOR_WORK_ITEM = JSON.stringify({ status: 'complete', versionSuggestion: { impact: 'minor' } });

function consumerPackageJson(version: string): string {
  return `${JSON.stringify({ name: 'consumer', version })}\n`;
}

/** A temporary repository on main whose base commit holds the dispatcher and, unless null, package.json. */
async function createPrePushRepository(packageJson: string | null): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-consumer-pre-push-'));
  temporaryDirectories.push(root);
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
  await git(root, ['init', '--quiet']);
  await git(root, ['checkout', '--quiet', '-b', 'main']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  const paths = ['scripts/git_hooks.mjs'];
  if (packageJson !== null) {
    await writeFile(join(root, 'package.json'), packageJson);
    paths.push('package.json');
  }
  await git(root, ['add', '--', ...paths]);
  await git(root, ['commit', '--quiet', '-m', 'base']);
  return root;
}

/** Write and commit the given files; returns the new commit. */
async function commitFiles(root: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  for (const [relativePath, content] of Object.entries(files)) {
    await mkdir(join(root, relativePath, '..'), { recursive: true });
    await writeFile(join(root, relativePath), content);
  }
  await git(root, ['add', '--', ...Object.keys(files)]);
  await git(root, ['commit', '--quiet', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

async function runPrePush(root: string, lines: readonly string[], remoteName = 'origin', env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
  return runDispatcher(root, 'pre-push', [remoteName], `${lines.join('\n')}\n`, env);
}

function mainUpdate(head: string, base: string): string {
  return `refs/heads/main ${head} refs/heads/main ${base}`;
}

function outputLines(output: string): string[] {
  return output.split('\n').filter((line) => line.trim().length > 0);
}

function expectNoStackTrace(output: string): void {
  expect(output).not.toMatch(STACK_FRAME);
  expect(output).not.toContain('ENOENT');
  expect(output).not.toContain('SyntaxError');
}

/** package.json bytes, every tag with the object it names, and HEAD. */
async function releaseState(root: string): Promise<{ packageJson: string | null; tags: string; head: string }> {
  return {
    packageJson: await readFile(join(root, 'package.json'), 'utf8').catch(() => null),
    tags: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags']),
    head: await git(root, ['rev-parse', 'HEAD']),
  };
}

/**
 * The two pushes of TC-LIGHTWEIGHT-TAGS and TC-NO-TAGS from a base commit whose package.json is 0.3.1 and that no
 * annotated SemVer tag reaches: a minor completion that leaves package.json at 0.3.1 must require 0.4.0, and the
 * release 0.4.0 with its annotated tag at the tip must pass. Neither run may change package.json, a tag, or HEAD.
 */
async function expectPackageJsonBaseline(root: string, base: string): Promise<void> {
  const completed = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');
  const beforeMismatch = await releaseState(root);
  const mismatch = await runPrePush(root, [mainUpdate(completed, base)]);
  expect(await releaseState(root)).toEqual(beforeMismatch);
  expect(mismatch.code, mismatch.output).toBe(1);
  expect(outputLines(mismatch.output)).toHaveLength(1);
  expect(mismatch.output).toContain('require 0.4.0');
  expect(mismatch.output).not.toContain('0.1.0');
  expectNoStackTrace(mismatch.output);

  const release = await commitFiles(root, { 'package.json': consumerPackageJson('0.4.0') }, 'release 0.4.0');
  await git(root, ['tag', '--annotate', '0.4.0', '-m', 'Release 0.4.0']);
  const tagObject = await git(root, ['rev-parse', 'refs/tags/0.4.0']);
  const beforeRelease = await releaseState(root);
  const accepted = await runPrePush(root, [mainUpdate(release, base), `refs/tags/0.4.0 ${tagObject} refs/tags/0.4.0 ${PRE_PUSH_ZERO_SHA}`]);
  expect(await releaseState(root)).toEqual(beforeRelease);
  expect(accepted.code, accepted.output).toBe(0);
  expectNoStackTrace(accepted.output);
}

describe('pre-push release check in consumer repositories', { timeout: 30_000 }, () => {
  // SDLC-TEST-CASE: WI-0146-10000000_TC-NO-PACKAGE-JSON
  it('WI-0146-10000000_TC-NO-PACKAGE-JSON skips the release version check in one line without package.json', async () => {
    const root = await createPrePushRepository(null);
    const base = await git(root, ['rev-parse', 'HEAD']);
    const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');

    const skipped = await runPrePush(root, [mainUpdate(head, base)]);
    expect(skipped.code, skipped.output).toBe(0);
    const lines = outputLines(skipped.output);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('package.json');
    expect(lines[0]).toContain('skipped');
    expectNoStackTrace(skipped.output);

    const deletion = await runPrePush(root, [mainUpdate(head, base), `(delete) ${PRE_PUSH_ZERO_SHA} refs/tags/0.1.0 ${head}`]);
    expect(deletion.code, deletion.output).toBe(1);
    expect(deletion.output).toContain('Deleting a primary-branch SemVer release tag is not allowed.');
    expectNoStackTrace(deletion.output);
  });

  // SDLC-TEST-CASE: WI-0146-10000000_TC-LIGHTWEIGHT-TAGS
  it('WI-0146-10000000_TC-LIGHTWEIGHT-TAGS takes the baseline from package.json in the base commit when the SemVer tags are lightweight', async () => {
    const root = await createPrePushRepository(consumerPackageJson('0.3.0'));
    await git(root, ['update-ref', 'refs/tags/0.3.0', 'HEAD']);
    const base = await commitFiles(root, { 'package.json': consumerPackageJson('0.3.1') }, 'release 0.3.1');
    await git(root, ['update-ref', 'refs/tags/0.3.1', 'HEAD']);
    expect(await git(root, ['cat-file', '-t', 'refs/tags/0.3.0'])).toBe('commit');
    expect(await git(root, ['cat-file', '-t', 'refs/tags/0.3.1'])).toBe('commit');

    await expectPackageJsonBaseline(root, base);
  });

  // SDLC-TEST-CASE: WI-0146-10000000_TC-NO-TAGS
  it('WI-0146-10000000_TC-NO-TAGS takes the baseline from package.json in the base commit when there is no tag', async () => {
    const root = await createPrePushRepository(consumerPackageJson('0.3.1'));
    const base = await git(root, ['rev-parse', 'HEAD']);
    expect(await git(root, ['tag', '--list'])).toBe('');

    await expectPackageJsonBaseline(root, base);
  });

  // SDLC-TEST-CASE: WI-0146-10000000_TC-UNPARSABLE-PACKAGE-JSON
  it('WI-0146-10000000_TC-UNPARSABLE-PACKAGE-JSON refuses an unparsable package.json in one line, never a stack trace', async () => {
    const root = await createPrePushRepository('{ "name": "consumer", "version": \n');
    const base = await git(root, ['rev-parse', 'HEAD']);
    const released = await commitFiles(root, {
      '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM,
      'package.json': consumerPackageJson('0.2.0'),
    }, 'complete work item with package.json 0.2.0');

    const fallback = await runPrePush(root, [mainUpdate(released, base)]);
    expect(fallback.code, fallback.output).toBe(1);
    expect(outputLines(fallback.output)).toHaveLength(1);
    expect(fallback.output).toContain('require 0.1.0');
    expectNoStackTrace(fallback.output);

    const broken = await commitFiles(root, { 'package.json': 'version: 0.2.0\n' }, 'break package.json');
    const unparsable = await runPrePush(root, [mainUpdate(broken, base)]);
    expect(unparsable.code, unparsable.output).toBe(1);
    const lines = outputLines(unparsable.output);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('package.json');
    expectNoStackTrace(unparsable.output);
  });

  // SDLC-TEST-CASE: WI-0146-10000000_TC-RELEASE-POLICY-OPT-OUT
  it('WI-0146-10000000_TC-RELEASE-POLICY-OPT-OUT skips the primary-branch release checks with sdlc.releasePolicy false and leaves other branches alone', async () => {
    const root = await createPrePushRepository(consumerPackageJson('0.9.0'));
    await git(root, ['tag', '--annotate', '0.7.0', '-m', 'Release 0.7.0']);
    const base = await git(root, ['rev-parse', 'HEAD']);
    const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');
    const deleteTag = `(delete) ${PRE_PUSH_ZERO_SHA} refs/tags/0.7.0 ${await git(root, ['rev-parse', 'refs/tags/0.7.0'])}`;

    const enforced = await runPrePush(root, [mainUpdate(head, base)]);
    expect(enforced.code, enforced.output).toBe(1);
    expect(enforced.output).toContain('Primary release version mismatch: completed work items require 0.8.0, but package.json contains 0.9.0.');

    await git(root, ['config', '--local', 'sdlc.releasePolicy', 'false']);
    for (const lines of [[mainUpdate(head, base)], [mainUpdate(head, base), deleteTag]]) {
      const optedOut = await runPrePush(root, lines);
      expect(optedOut.code, optedOut.output).toBe(0);
      const printed = outputLines(optedOut.output);
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain('sdlc.releasePolicy');
    }

    await git(root, ['checkout', '--quiet', '-b', 'feature']);
    await git(root, ['tag', '--annotate', '0.8.0', '-m', 'Release 0.8.0']);
    const tagObject = await git(root, ['rev-parse', 'refs/tags/0.8.0']);
    const nonPrimary = await runPrePush(root, [
      `refs/heads/feature ${head} refs/heads/feature ${PRE_PUSH_ZERO_SHA}`,
      `refs/tags/0.8.0 ${tagObject} refs/tags/0.8.0 ${PRE_PUSH_ZERO_SHA}`,
    ]);
    expect(nonPrimary.code, nonPrimary.output).toBe(1);
    expect(nonPrimary.output).toContain('Release tags are only allowed on the primary branch; current branch is feature.');
  });

  // SDLC-TEST-CASE: WI-0146-10000000_TC-ANNOTATED-TAG-PRECEDENCE
  it('WI-0146-10000000_TC-ANNOTATED-TAG-PRECEDENCE keeps an annotated tag reachable from the base ahead of package.json', async () => {
    const root = await createPrePushRepository(consumerPackageJson('0.9.0'));
    await git(root, ['tag', '--annotate', '0.7.0', '-m', 'Release 0.7.0']);
    const base = await git(root, ['rev-parse', 'HEAD']);
    const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');

    const result = await runPrePush(root, [mainUpdate(head, base)]);
    expect(result.code, result.output).toBe(1);
    const lines = outputLines(result.output);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('require 0.8.0');
    expect(lines[0]).toContain('package.json contains 0.9.0');
    expectNoStackTrace(result.output);
  });
});

// WI-0172: the release-remote rule of the primary-branch pre-push check. The remote is the handler's first argument; no
// remote is configured or contacted, and only the temporary repository's local Git configuration applies to the handler.

/** An environment in which Git reads no global and no system configuration. */
async function localConfigurationOnly(): Promise<NodeJS.ProcessEnv> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-release-remote-config-'));
  temporaryDirectories.push(directory);
  const globalConfiguration = join(directory, 'gitconfig');
  await writeFile(globalConfiguration, '');
  return { GIT_CONFIG_GLOBAL: globalConfiguration, GIT_CONFIG_NOSYSTEM: '1' };
}

/** A repository on main whose tip releases 0.4.0 over `base` with its annotated tag, and the ref lines of that push. */
async function createReleasedRepository(): Promise<{ root: string; base: string; release: string; tagLine: string }> {
  const root = await createPrePushRepository(consumerPackageJson('0.3.1'));
  const base = await git(root, ['rev-parse', 'HEAD']);
  const release = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM, 'package.json': consumerPackageJson('0.4.0') }, 'release 0.4.0');
  await git(root, ['tag', '--annotate', '0.4.0', '-m', 'Release 0.4.0']);
  const tagObject = await git(root, ['rev-parse', 'refs/tags/0.4.0']);
  return { root, base, release, tagLine: `refs/tags/0.4.0 ${tagObject} refs/tags/0.4.0 ${PRE_PUSH_ZERO_SHA}` };
}

/** Run the handler for a push to `remoteName`; package.json, the tags and HEAD must be the same after it as before. */
async function pushTo(root: string, remoteName: string, lines: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  const before = await releaseState(root);
  const result = await runPrePush(root, lines, remoteName, env);
  expect(await releaseState(root)).toEqual(before);
  expectNoStackTrace(result.output);
  return result;
}

/** The push is refused with one line that names the remote pushed to, the release remote and the setting. */
function expectRefusedForRemote(result: { code: number | null; output: string }, remoteName: string, releaseRemote: string): void {
  expect(result.code, result.output).toBe(1);
  const lines = outputLines(result.output);
  expect(lines, result.output).toHaveLength(1);
  expect(lines[0]).toContain(`this push to ${remoteName} `);
  expect(lines[0]).toContain(`release remote ${releaseRemote};`);
  expect(lines[0]).toContain('sdlc.releaseRemote');
  expect(lines[0]).toMatch(/Remediation:\s*\S/u);
}

describe('pre-push release remote', { timeout: 30_000 }, () => {
  // SDLC-TEST-CASE: WI-0172-10000000_TC-RELEASE-REMOTE-DEFAULT
  it('WI-0172-10000000_TC-RELEASE-REMOTE-DEFAULT accepts a release pushed to origin and refuses primary-branch and SemVer-tag pushes to another remote when sdlc.releaseRemote is not set', async () => {
    const env = await localConfigurationOnly();
    const { root, base, release, tagLine } = await createReleasedRepository();
    const releaseLines = [mainUpdate(release, base), tagLine];

    const accepted = await pushTo(root, 'origin', releaseLines, env);
    expect(accepted.code, accepted.output).toBe(0);
    expectRefusedForRemote(await pushTo(root, 'backup', releaseLines, env), 'backup', 'origin');
    expectRefusedForRemote(await pushTo(root, 'backup', [tagLine], env), 'backup', 'origin');

    const later = await commitFiles(root, { 'README.md': 'unrelated\n' }, 'unrelated change');
    expectRefusedForRemote(await pushTo(root, 'backup', [mainUpdate(later, release)], env), 'backup', 'origin');
    const otherBranch = await pushTo(root, 'backup', [`refs/heads/feature ${later} refs/heads/feature ${PRE_PUSH_ZERO_SHA}`], env);
    expect(otherBranch.code, otherBranch.output).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0172-10000000_TC-RELEASE-REMOTE-CONFIGURED
  it('WI-0172-10000000_TC-RELEASE-REMOTE-CONFIGURED uses the remote that sdlc.releaseRemote names as the release remote and keeps the release checks for it', async () => {
    const env = await localConfigurationOnly();
    const { root, base, release, tagLine } = await createReleasedRepository();
    await git(root, ['config', '--local', 'sdlc.releaseRemote', 'github']);

    const accepted = await pushTo(root, 'github', [mainUpdate(release, base), tagLine], env);
    expect(accepted.code, accepted.output).toBe(0);
    expectRefusedForRemote(await pushTo(root, 'origin', [mainUpdate(release, base), tagLine], env), 'origin', 'github');

    const completed = await commitFiles(root, { '.docs/work-items/WI-0100/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete another work item');
    const mismatch = await pushTo(root, 'github', [mainUpdate(completed, release)], env);
    expect(mismatch.code, mismatch.output).toBe(1);
    expect(mismatch.output).toContain('Primary release version mismatch: completed work items require 0.5.0');
    expect(mismatch.output).not.toContain('sdlc.releaseRemote');
  });

  // SDLC-TEST-CASE: WI-0172-10000000_TC-RELEASE-REMOTE-OPT-OUT
  it('WI-0172-10000000_TC-RELEASE-REMOTE-OPT-OUT skips the release-remote rule when sdlc.releasePolicy is false', async () => {
    const env = await localConfigurationOnly();
    const root = await createPrePushRepository(consumerPackageJson('0.9.0'));
    const base = await git(root, ['rev-parse', 'HEAD']);
    const head = await commitFiles(root, { 'README.md': 'unrelated\n' }, 'unrelated change');
    await git(root, ['config', '--local', 'sdlc.releasePolicy', 'false']);

    const optedOut = await pushTo(root, 'backup', [mainUpdate(head, base)], env);
    expect(optedOut.code, optedOut.output).toBe(0);
    expect(optedOut.output).not.toContain('sdlc.releaseRemote');
  });

  // SDLC-TEST-CASE: WI-0172-10000000_TC-RELEASE-REMOTE-EMPTY-SETTING
  it('WI-0172-10000000_TC-RELEASE-REMOTE-EMPTY-SETTING takes origin as the release remote when sdlc.releaseRemote is empty', async () => {
    const env = await localConfigurationOnly();
    const { root, base, release, tagLine } = await createReleasedRepository();
    await git(root, ['config', '--local', 'sdlc.releaseRemote', '']);

    const accepted = await pushTo(root, 'origin', [mainUpdate(release, base), tagLine], env);
    expect(accepted.code, accepted.output).toBe(0);
    expectRefusedForRemote(await pushTo(root, 'backup', [mainUpdate(release, base), tagLine], env), 'backup', 'origin');
  });
});

/** Run `git commit` through the installed hooks and capture its exit code and combined output. */
async function tryCommit(root: string, env: NodeJS.ProcessEnv = {}, message = 'test commit'): Promise<{ code: number | null; output: string }> {
  return runProcess('git', ['-C', root, 'commit', '-m', message], { cwd: root, env });
}

/** Commit fixture baseline paths without running the hooks under test. */
async function commitFixture(root: string, paths: readonly string[], message = 'fixture'): Promise<void> {
  await git(root, ['add', '--', ...paths]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
}

async function cliLog(path: string): Promise<string[]> {
  return (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

function requestPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function requestContent(workItemId: string): string {
  return `# Request ${workItemId}\n\nRequest body for ${workItemId}.\n`;
}

/** Raw `git` stdout, untrimmed, so staged blob content keeps its exact bytes. */
async function gitOutputRaw(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

/**
 * FIX-REAL-CLI-HOOK-REPO: a temporary repository on master with the installed hooks and the real CLI built from this
 * checkout (bin/cli.js, dist/, schemas/, package.json) and a committed request-only WI-0001 written inline. No work
 * item is copied from the repository.
 */
async function createRealCliRepository(): Promise<{ root: string; home: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-request-only-real-cli-'));
  temporaryDirectories.push(root);
  const home = join(root, 'home');
  await mkdir(join(root, 'bin'), { recursive: true });
  await cp(cliSource, join(root, 'bin/cli.js'));
  await chmod(join(root, 'bin/cli.js'), 0o755);
  await cp(distSource, join(root, 'dist'), { recursive: true });
  await cp(schemasSource, join(root, 'schemas'), { recursive: true });
  await cp(packageSource, join(root, 'package.json'));
  await mkdir(join(root, '.claude/scripts'), { recursive: true });
  await cp(join(process.cwd(), '.claude/scripts/sdlc-configuration.mjs'), join(root, '.claude/scripts/sdlc-configuration.mjs'));
  await cp(join(process.cwd(), 'config'), join(root, 'config'), { recursive: true });
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\n');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/install.mjs'), await readFile(installerSource));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
  await commitFixture(root, ['.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts', '.claude', 'config'], 'real CLI fixture baseline');
  await mkdir(join(root, '.docs/work-items/WI-0001'), { recursive: true });
  await writeFile(join(root, requestPath('WI-0001')), requestContent('WI-0001'));
  await commitFixture(root, [requestPath('WI-0001')], 'request-only WI-0001');
  return { root, home };
}

const STACK_FRAME = /^ {4}at /mu;

describe('pre-commit request-only work items', { timeout: HOOK_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT
  it('WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT commits an edit to a request-only work item through the installed hooks and the real CLI', async () => {
    const { root } = await createRealCliRepository();
    const path = requestPath('WI-0001');
    await writeFile(join(root, path), `${requestContent('WI-0001')}Appended request line.\n`);
    await git(root, ['add', '--', path]);

    const result = await tryCommit(root);

    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain('ENOENT');
    expect(result.output).not.toContain('Commit blocked');
    expect(await git(root, ['show', 'HEAD', '--', path])).toContain('+Appended request line.');
    expect(await git(root, ['status', '--short', '--', path])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY
  it('WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY commits a brand-new request-only work-item directory', async () => {
    const real = await createRealCliRepository();
    await stage(real.root, requestPath('WI-0002'), '# New request\n\nNew request body.\n');
    const realResult = await tryCommit(real.root);
    expect(realResult.code, realResult.output).toBe(0);

    const stub = await createRepository();
    await stage(stub.root, requestPath('WI-0003'), requestContent('WI-0003'));
    const stubResult = await tryCommit(stub.root, { SDLC_HOOK_CLI_LOG: stub.log, SDLC_HOOK_FAIL_IDS: 'WI-0003' });
    expect(stubResult.code, stubResult.output).toBe(0);

    expect(await git(real.root, ['ls-files', '.docs/work-items/WI-0002'])).toBe(requestPath('WI-0002'));
    expect(await git(stub.root, ['ls-files', '.docs/work-items/WI-0003'])).toBe(requestPath('WI-0003'));
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-VALIDATION-SKIPPED
  it('WI-0049-10000000_TC-VALIDATION-SKIPPED skips validation for a request-only work item even when validation would fail', async () => {
    const repository = await createRepository();
    const path = requestPath('WI-0004');
    await mkdir(join(repository.root, '.docs/work-items/WI-0004'), { recursive: true });
    await writeFile(join(repository.root, path), requestContent('WI-0004'));
    await commitFixture(repository.root, [path]);
    await stage(repository.root, path, `${requestContent('WI-0004')}Edited.\n`);

    const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0004' });

    expect(result.code, result.output).toBe(0);
    expect(await cliLog(repository.log)).not.toContain('WI-0004');
    const notices = result.output.split('\n').filter((line) => line.includes('WI-0004') && line.includes('request-only'));
    expect(notices, result.output).toHaveLength(0);
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-INDEX-CLASSIFICATION
  it('WI-0049-10000000_TC-INDEX-CLASSIFICATION classifies from the index and ignores an uncommitted work-item.json draft', async () => {
    const repository = await createRepository();
    const path = requestPath('WI-0005');
    await mkdir(join(repository.root, '.docs/work-items/WI-0005/steps'), { recursive: true });
    await writeFile(join(repository.root, path), requestContent('WI-0005'));
    await commitFixture(repository.root, [path]);
    await writeFile(join(repository.root, '.docs/work-items/WI-0005/work-item.json'), '{"draft":true}\n');
    await writeFile(join(repository.root, '.docs/work-items/WI-0005/steps/draft.yaml'), 'draft: true\n');
    await stage(repository.root, path, `${requestContent('WI-0005')}Edited.\n`);

    const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0005' });

    expect(result.code, result.output).toBe(0);
    expect(await cliLog(repository.log)).not.toContain('WI-0005');
    const status = (await git(repository.root, ['status', '--porcelain', '--untracked-files=all'])).split('\n');
    expect(status).toContain('?? .docs/work-items/WI-0005/work-item.json');
    expect(status).toContain('?? .docs/work-items/WI-0005/steps/draft.yaml');
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-HEADING-REJECTIONS
  it('WI-0049-10000000_TC-HEADING-REJECTIONS blocks request-only commits whose request lacks a level-one heading', async () => {
    const repository = await createRepository();
    const path = requestPath('WI-0006');
    const head = await git(repository.root, ['rev-parse', 'HEAD']);
    for (const content of ['no heading\n', '## Title\n', '#Title\n', '']) {
      await stage(repository.root, path, content);

      const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });

      const label = JSON.stringify(content);
      expect(result.code, `${label}\n${result.output}`).not.toBe(0);
      expect(result.output.split('\n').filter((line) => line.includes(path)), `${label}\n${result.output}`).toHaveLength(1);
      expect(await cliLog(repository.log), label).not.toContain('WI-0006');
      expect(await git(repository.root, ['status', '--short']), label).toContain(`A  ${path}`);
      expect(await git(repository.root, ['show', `:${path}`]), label).toBe(content.trim());
      expect(await readFile(join(repository.root, path), 'utf8'), label).toBe(content);
      expect(await git(repository.root, ['rev-parse', 'HEAD']), label).toBe(head);
      await git(repository.root, ['rm', '--cached', '--quiet', '--', path]);
      await rm(join(repository.root, path));
    }
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED
  it('WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED keeps validating a work item that has work-item.json', async () => {
    const repository = await createRepository();
    const path = requestPath('WI-0007');
    await mkdir(join(repository.root, '.docs/work-items/WI-0007'), { recursive: true });
    await writeFile(join(repository.root, path), requestContent('WI-0007'));
    await writeFile(join(repository.root, '.docs/work-items/WI-0007/work-item.json'), '{"fixture":true}\n');
    await commitFixture(repository.root, ['.docs/work-items/WI-0007']);
    await stage(repository.root, path, `${requestContent('WI-0007')}Edited.\n`);

    const failed = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0007' });
    expect(failed.code, failed.output).not.toBe(0);
    expect(failed.output).toContain('Work-item validation failed for WI-0007');
    expect(await git(repository.root, ['status', '--short'])).toContain(`M  ${path}`);

    const passed = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });
    expect(passed.code, passed.output).toBe(0);
    expect((await cliLog(repository.log)).filter((line) => line === 'WI-0007')).toHaveLength(2);
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT
  it('WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded', async () => {
    const stub = await createRepository();
    await stage(stub.root, requestPath('WI-0008'), requestContent('WI-0008'));
    await stage(stub.root, '.docs/work-items/WI-0008/steps/WI-0008-10000000-draft.yaml', 'draft: true\n');
    await tryCommit(stub.root, { SDLC_HOOK_CLI_LOG: stub.log });
    expect(await cliLog(stub.log)).toContain('WI-0008');

    const { root } = await createRealCliRepository();
    const addedSteps = '.docs/work-items/WI-0010/steps/WI-0010-10000000-draft.yaml';
    await stage(root, requestPath('WI-0010'), requestContent('WI-0010'));
    await stage(root, addedSteps, 'draft: true\n');
    const added = await tryCommit(root);
    expect(added.code, added.output).not.toBe(0);
    expect(added.output).toContain('Work item record not found: .docs/work-items/WI-0010/work-item.json');
    expect(added.output).not.toContain('ENOENT');
    const addedStatus = await git(root, ['status', '--short']);
    expect(addedStatus).toContain(`A  ${requestPath('WI-0010')}`);
    expect(addedStatus).toContain(`A  ${addedSteps}`);
    await git(root, ['rm', '-r', '--cached', '--quiet', '--', '.docs/work-items/WI-0010']);
    await rm(join(root, '.docs/work-items/WI-0010'), { recursive: true });

    const steps = '.docs/work-items/WI-0011/steps/WI-0011-10000000-draft.yaml';
    await mkdir(join(root, '.docs/work-items/WI-0011/steps'), { recursive: true });
    await writeFile(join(root, requestPath('WI-0011')), requestContent('WI-0011'));
    await writeFile(join(root, steps), 'draft: true\n');
    await commitFixture(root, ['.docs/work-items/WI-0011']);
    await stage(root, steps, 'draft: false\n');
    const modified = await tryCommit(root);
    expect(modified.code, modified.output).not.toBe(0);
    expect(modified.output).toContain('.docs/work-items/WI-0011/work-item.json');
    expect(modified.output).not.toContain('ENOENT');
    expect(modified.output).not.toContain('Node.js v');
    expect(modified.output).not.toMatch(STACK_FRAME);
    expect(await git(root, ['status', '--short'])).toContain(`M  ${steps}`);

    await git(root, ['checkout', 'HEAD', '--', steps]);
    await git(root, ['rm', '--quiet', '--', steps]);
    const deleted = await tryCommit(root);
    expect(deleted.code, deleted.output).toBe(0);
    expect(await git(root, ['ls-files', '.docs/work-items/WI-0011'])).toBe(requestPath('WI-0011'));
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED
  it('WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED blocks a staged deletion of work-item.json while the request remains', async () => {
    const repository = await createRepository();
    const recordPath = '.docs/work-items/WI-0012/work-item.json';
    await mkdir(join(repository.root, '.docs/work-items/WI-0012'), { recursive: true });
    await writeFile(join(repository.root, requestPath('WI-0012')), requestContent('WI-0012'));
    await writeFile(join(repository.root, recordPath), '{"fixture":true}\n');
    await commitFixture(repository.root, ['.docs/work-items/WI-0012']);
    const head = await git(repository.root, ['rev-parse', 'HEAD']);

    for (const removal of [['rm', '--quiet', '--', recordPath], ['rm', '--cached', '--quiet', '--', recordPath]]) {
      await git(repository.root, removal);

      const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });

      const label = removal.join(' ');
      expect(result.code, `${label}\n${result.output}`).not.toBe(0);
      expect(result.output.split('\n').filter((line) => line.includes(recordPath)), `${label}\n${result.output}`).toHaveLength(1);
      expect((await git(repository.root, ['status', '--short'])).split('\n'), label).toContain(`D  ${recordPath}`);
      expect(await git(repository.root, ['rev-parse', 'HEAD']), label).toBe(head);
      await git(repository.root, ['reset', '--quiet', 'HEAD', '--', recordPath]);
      await git(repository.root, ['checkout', '--', recordPath]);
    }
  });

  // SDLC-TEST-CASE: WI-0079-10000000_TC-RM-CACHED-EDIT-KEPT
  it('WI-0079-10000000_TC-RM-CACHED-EDIT-KEPT keeps a locally edited work-item.json when following the remediation after git rm --cached', async () => {
    const repository = await createRepository();
    const recordPath = '.docs/work-items/WI-0015/work-item.json';
    await mkdir(join(repository.root, '.docs/work-items/WI-0015'), { recursive: true });
    await writeFile(join(repository.root, requestPath('WI-0015')), requestContent('WI-0015'));
    await writeFile(join(repository.root, recordPath), '{"v":1}\n');
    await commitFixture(repository.root, ['.docs/work-items/WI-0015']);
    const head = await git(repository.root, ['rev-parse', 'HEAD']);
    const edited = '{"v":2,"edit":true}\n';
    await writeFile(join(repository.root, recordPath), edited);
    await git(repository.root, ['rm', '--cached', '--quiet', '--', recordPath]);

    const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });

    expect(result.code, result.output).not.toBe(0);
    const lines = result.output.split('\n').filter((line) => line.includes(recordPath));
    expect(lines, result.output).toHaveLength(1);
    expect(lines[0]).toContain(`git restore --staged -- ${recordPath}`);
    expect(lines[0]).not.toContain('--staged --worktree');
    expect(await git(repository.root, ['rev-parse', 'HEAD'])).toBe(head);

    await git(repository.root, ['restore', '--staged', '--', recordPath]);

    expect(await readFile(join(repository.root, recordPath), 'utf8')).toBe(edited);
    const status = await execFileAsync('git', ['-C', repository.root, 'status', '--short', '--', recordPath], { encoding: 'utf8' });
    expect(status.stdout).toBe(` M ${recordPath}\n`);
    expect(await git(repository.root, ['rev-parse', 'HEAD'])).toBe(head);
  });

  // SDLC-TEST-CASE: WI-0079-10000000_TC-ABSENT-FILE-WORKTREE-RESTORE
  it('WI-0079-10000000_TC-ABSENT-FILE-WORKTREE-RESTORE names the worktree restore only for a work-item.json absent from the worktree', async () => {
    const repository = await createRepository();
    const recordPath = '.docs/work-items/WI-0016/work-item.json';
    const committed = '{"v":1}\n';
    await mkdir(join(repository.root, '.docs/work-items/WI-0016'), { recursive: true });
    await writeFile(join(repository.root, requestPath('WI-0016')), requestContent('WI-0016'));
    await writeFile(join(repository.root, recordPath), committed);
    await commitFixture(repository.root, ['.docs/work-items/WI-0016']);
    const head = await git(repository.root, ['rev-parse', 'HEAD']);
    await git(repository.root, ['rm', '--quiet', '--', recordPath]);

    const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });

    expect(result.code, result.output).not.toBe(0);
    expect(await git(repository.root, ['rev-parse', 'HEAD'])).toBe(head);
    const lines = result.output.split('\n').filter((line) => line.includes(recordPath));
    expect(lines, result.output).toHaveLength(1);
    const line = lines[0] ?? '';
    const unstage = `git restore --staged -- ${recordPath}`;
    const restoreWorktree = `git restore --worktree -- ${recordPath}`;
    const unstageAt = line.indexOf(unstage);
    const restoreWorktreeAt = line.indexOf(restoreWorktree);
    expect(unstageAt, line).toBeGreaterThanOrEqual(0);
    expect(restoreWorktreeAt, line).toBeGreaterThan(unstageAt);
    const between = line.slice(unstageAt + unstage.length, restoreWorktreeAt);
    expect(between).toMatch(/missing|absent/u);
    expect(between).toContain('worktree');

    await git(repository.root, ['restore', '--staged', '--', recordPath]);
    await git(repository.root, ['restore', '--worktree', '--', recordPath]);

    expect(await readFile(join(repository.root, recordPath), 'utf8')).toBe(committed);
    expect(await git(repository.root, ['status', '--short', '--', recordPath])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-MIXED-COMMIT
  it('WI-0049-10000000_TC-MIXED-COMMIT validates only the qualified work item in a mixed commit', async () => {
    const repository = await createRepository();
    await stage(repository.root, requestPath('WI-0013'), requestContent('WI-0013'));
    await stage(repository.root, '.docs/work-items/WI-0014/work-item.json', '{"fixture":true}\n');

    const blocked = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0014' });
    expect(blocked.code, blocked.output).not.toBe(0);
    const committed = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0013' });
    expect(committed.code, committed.output).toBe(0);

    const log = await cliLog(repository.log);
    expect(log.filter((line) => line === 'WI-0014')).toHaveLength(2);
    expect(log).not.toContain('WI-0013');
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-HOOK-FRONT-MATTER-ACCEPTED
  it('WI-0072-10000000_TC-HOOK-FRONT-MATTER-ACCEPTED accepts front-matter requests, including one written by work-item new', async () => {
    const stub = await createRepository();
    onTestFinished(() => rm(stub.root, { recursive: true, force: true }));
    const stubPath = requestPath('WI-0015');
    await stage(stub.root, stubPath, "---\ntitle: 'Front matter: with # hash'\npriority: low\n---\n\nFront-matter request body.\n");
    const stubResult = await tryCommit(stub.root, { SDLC_HOOK_CLI_LOG: stub.log, SDLC_HOOK_FAIL_IDS: 'WI-0015' });
    expect(stubResult.code, stubResult.output).toBe(0);
    expect(stubResult.output).not.toContain('Commit blocked');
    const notices = stubResult.output.split('\n').filter((line) => line.includes('WI-0015') && line.includes('request-only'));
    expect(notices, stubResult.output).toHaveLength(0);
    expect(await cliLog(stub.log)).not.toContain('WI-0015');
    expect(await git(stub.root, ['ls-files', '.docs/work-items/WI-0015'])).toBe(stubPath);

    const { root, home } = await createRealCliRepository();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const created = await runProcess(process.execPath, [join(root, 'bin/cli.js'), 'work-item', 'new', '--title', 'BUG: hook: check', '--authored-by', 'git-hooks-tests', '--from-repository', 'fixture-repository', '--priority', 'high', '--json'], { cwd: root, env: { HOME: home } });
    expect(created.code, created.output).toBe(0);
    const { requestPath: path } = JSON.parse(created.output) as { requestPath: string };
    const written = await readFile(join(root, path), 'utf8');
    expect(written.startsWith('---\n'), written).toBe(true);
    await writeFile(join(root, path), `${written}Appended request line.\n`);
    await git(root, ['add', '--', path]);

    const result = await tryCommit(root);

    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain('Commit blocked');
    expect(await git(root, ['show', 'HEAD', '--', path])).toContain('+Appended request line.');
    expect(await git(root, ['status', '--short', '--', path])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-HOOK-FRONT-MATTER-BLOCKED
  it('WI-0072-10000000_TC-HOOK-FRONT-MATTER-BLOCKED blocks an unclosed or title-less front-matter request', async () => {
    const repository = await createRepository();
    onTestFinished(() => rm(repository.root, { recursive: true, force: true }));
    const path = requestPath('WI-0016');
    const head = await git(repository.root, ['rev-parse', 'HEAD']);
    for (const content of ['---\ntitle: T\npriority: high\n', '---\npriority: high\n---\n\nBody.\n']) {
      await stage(repository.root, path, content);

      const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log });

      const label = JSON.stringify(content);
      expect(result.code, `${label}\n${result.output}`).not.toBe(0);
      expect(result.output.split('\n').filter((line) => line.includes(path)), `${label}\n${result.output}`).toHaveLength(1);
      expect(await cliLog(repository.log), label).not.toContain('WI-0016');
      expect(await git(repository.root, ['status', '--short']), label).toContain(`A  ${path}`);
      expect(await gitOutputRaw(repository.root, ['show', `:${path}`]), label).toBe(content);
      expect(await readFile(join(repository.root, path), 'utf8'), label).toBe(content);
      expect(await git(repository.root, ['rev-parse', 'HEAD']), label).toBe(head);
      await git(repository.root, ['rm', '--cached', '--quiet', '--', path]);
      await rm(join(repository.root, path));
    }
  });
});

describe('WI-0255 pre-commit and directories without an sdlc record', { timeout: HOOK_TEST_TIME_LIMIT_MS }, () => {
  const FOREIGN_RECORD_CLOSING = (workItemId: string): string => `Work-item validation failed for ${workItemId}. Commit blocked.`;

  // SDLC-TEST-CASE: WI-0255-10000000_TC-HOOK-FOREIGN-COMMIT
  it('WI-0255-10000000_TC-HOOK-FOREIGN-COMMIT commits directories without an sdlc record silently and without validating them', async () => {
    const repository = await createRepository();
    const earlier = ['README.md', 'steps/01.md', 'prompts/p.md'].map((name) => `.docs/work-items/WI-0005/${name}`);
    for (const path of earlier) await stage(repository.root, path, 'earlier format\n');
    await commitFixture(repository.root, ['.docs/work-items/WI-0005'], 'earlier-format WI-0005');
    const head = await git(repository.root, ['rev-parse', 'HEAD']);
    const staged = ['.docs/work-items/WI-0005/README.md', '.docs/work-items/WI-0005/steps/02.md', '.docs/work-items/WI-0006/README.md'];
    for (const path of staged) await stage(repository.root, path, 'changed\n');

    const result = await quietCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0005,WI-0006' });

    expect(result.code, result.output).toBe(0);
    expect(result.output).toBe('');
    expect(await git(repository.root, ['rev-parse', 'HEAD~1'])).toBe(head);
    expect((await git(repository.root, ['show', '--name-only', '--format=', 'HEAD'])).split('\n').sort()).toEqual([...staged].sort());
    expect(await cliLog(repository.log)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0255-10000000_TC-HOOK-MIXED-COMMIT
  it('WI-0255-10000000_TC-HOOK-MIXED-COMMIT still validates a work item staged beside a directory without an sdlc record', async () => {
    const repository = await createRepository();
    await stage(repository.root, '.docs/work-items/WI-0007/README.md', 'earlier format\n');
    await stage(repository.root, '.docs/work-items/WI-0008/work-item.json', '{"fixture":true}\n');
    const head = await git(repository.root, ['rev-parse', 'HEAD']);
    const status = await git(repository.root, ['status', '--short', '--untracked-files=no']);

    const blocked = await quietCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0007,WI-0008' });

    expect(blocked.code, blocked.output).not.toBe(0);
    expect(blocked.output).toContain('invalid fixture for WI-0008');
    expect(blocked.output).toContain(FOREIGN_RECORD_CLOSING('WI-0008'));
    expect(blocked.output).not.toContain('WI-0007');
    expect(await git(repository.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(repository.root, ['status', '--short', '--untracked-files=no'])).toBe(status);

    const passed = await quietCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0007' });

    expect(passed.code, passed.output).toBe(0);
    expect(passed.output).toBe('');
    expect(await cliLog(repository.log)).toEqual(['WI-0008', 'WI-0008']);
  });

  // SDLC-TEST-CASE: WI-0255-10000000_TC-HOOK-LOST-RECORDS-BLOCK
  it('WI-0255-10000000_TC-HOOK-LOST-RECORDS-BLOCK keeps refusing directories that hold or held an sdlc record', async () => {
    const repository = await createRepository();
    const failing = { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0010,WI-0011,WI-0012,WI-0013' };
    const refuse = async (label: string): Promise<{ output: string; staged: string; head: string }> => {
      const head = await git(repository.root, ['rev-parse', 'HEAD']);
      const staged = await git(repository.root, ['status', '--short', '--untracked-files=no']);
      const result = await quietCommit(repository.root, failing);
      expect(result.code, `${label}\n${result.output}`).not.toBe(0);
      expect(await git(repository.root, ['rev-parse', 'HEAD']), label).toBe(head);
      expect(await git(repository.root, ['status', '--short', '--untracked-files=no']), label).toBe(staged);
      return { output: result.output, staged, head };
    };
    const task = (workItemId: string): string => `.docs/work-items/${workItemId}/steps/${workItemId}-10000000-task.yaml`;

    // (a) a staged deletion of work-item.json, the directory keeping only its README.md
    const recordPath = '.docs/work-items/WI-0010/work-item.json';
    await stage(repository.root, recordPath, '{"fixture":true}\n');
    await stage(repository.root, '.docs/work-items/WI-0010/README.md', 'earlier format\n');
    await commitFixture(repository.root, ['.docs/work-items/WI-0010']);
    await git(repository.root, ['rm', '--quiet', '--', recordPath]);
    const deletion = await refuse('deleted work-item.json');
    expect(deletion.output).toContain(`Staged deletion of ${recordPath} is not allowed`);
    await git(repository.root, ['reset', '--quiet', 'HEAD', '--', recordPath]);
    await git(repository.root, ['checkout', '--', recordPath]);

    // (b) a request-only work item whose request is deleted, with a new README.md beside it
    await stage(repository.root, requestPath('WI-0011'), requestContent('WI-0011'));
    await commitFixture(repository.root, ['.docs/work-items/WI-0011']);
    await git(repository.root, ['rm', '--quiet', '--', requestPath('WI-0011')]);
    await stage(repository.root, '.docs/work-items/WI-0011/README.md', 'earlier format\n');
    const removedRequest = await refuse('deleted request');
    expect(removedRequest.output).toContain(FOREIGN_RECORD_CLOSING('WI-0011'));
    expect(await cliLog(repository.log)).toContain('WI-0011');
    await git(repository.root, ['reset', '--hard', '--quiet', 'HEAD']);
    await git(repository.root, ['clean', '--force', '--quiet', '-d', '--', '.docs']);

    // (c) a change to a task record in a directory without a request and a work-item.json
    await stage(repository.root, task('WI-0012'), 'draft: true\n');
    await commitFixture(repository.root, ['.docs/work-items/WI-0012']);
    await stage(repository.root, task('WI-0012'), 'draft: false\n');
    const changedTask = await refuse('changed task record');
    expect(changedTask.output).toContain('Task processing for WI-0012 is staged, but .docs/work-items/WI-0012/work-item.json does not exist');
    await git(repository.root, ['reset', '--hard', '--quiet', 'HEAD']);

    // (d) a new directory holding only a task record
    await stage(repository.root, task('WI-0013'), 'draft: true\n');
    const addedTask = await refuse('added task record');
    expect(addedTask.output).toContain(FOREIGN_RECORD_CLOSING('WI-0013'));
    expect(await cliLog(repository.log)).toContain('WI-0013');
  });
});

// WI-0187: pre-commit in the sdlc repository validates staged work items with the schemas of the tree being
// committed. The fixture is the sdlc repository in miniature: the real CLI, dist/ and schemas/ on master with the
// installed hooks, and WI-0032 started into a linked worktree, so a commit there runs the main checkout's
// dispatcher and CLI, as every worktree of the sdlc repository does.
const TREE_SCHEMAS_NOTICE = 'schemas of the tree being committed';
const TREE_SCHEMAS_WORK_ITEM = 'WI-0032';
const TREE_SCHEMAS_BRANCH = 'WI-0032-hook-delivery-tests';
const TREE_SCHEMAS_RECORD = '.docs/work-items/WI-0032/work-item.json';
const TREE_SCHEMAS_SCHEMA = 'schemas/work-item/v3/work-item.schema.json';

interface TreeSchemasRepository {
  readonly root: string;
  readonly worktree: string;
  readonly home: string;
}

async function createTreeSchemasRepository(): Promise<TreeSchemasRepository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-tree-schemas-')));
  temporaryDirectories.push(root);
  const worktree = `${root}-${TREE_SCHEMAS_BRANCH}`;
  temporaryDirectories.push(worktree);
  const home = join(root, 'home');
  await mkdir(join(root, 'bin'), { recursive: true });
  await cp(cliSource, join(root, 'bin/cli.js'));
  await chmod(join(root, 'bin/cli.js'), 0o755);
  await cp(distSource, join(root, 'dist'), { recursive: true });
  await cp(schemasSource, join(root, 'schemas'), { recursive: true });
  await cp(packageSource, join(root, 'package.json'));
  await mkdir(join(root, '.claude/scripts'), { recursive: true });
  await cp(join(process.cwd(), '.claude/scripts/sdlc-configuration.mjs'), join(root, '.claude/scripts/sdlc-configuration.mjs'));
  await cp(join(process.cwd(), 'config'), join(root, 'config'), { recursive: true });
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\n');
  await copyStoredWorkItemFixture(root, TREE_SCHEMAS_WORK_ITEM);
  await defineReferencedTestCases(root, TREE_SCHEMAS_WORK_ITEM);
  const workItemPath = join(root, TREE_SCHEMAS_RECORD);
  const workItem = JSON.parse(await readFile(workItemPath, 'utf8')) as { status: string; context: { mergeTarget: { branch: string }; branch: { created: boolean } } };
  workItem.status = 'planned';
  workItem.context.mergeTarget.branch = 'master';
  workItem.context.branch.created = false;
  await writeFile(workItemPath, `${JSON.stringify(workItem, null, 2)}\n`);
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/install.mjs'), await readFile(installerSource));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home, SDLC_CONFIG: undefined } });
  await commitFixture(root, ['.docs/work-items/WI-0032', '.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts', '.claude', 'config'], 'tree schemas fixture baseline');
  const start = await runProcess(process.execPath, [join(root, 'bin/cli.js'), 'work-item', 'start', '--work-item', TREE_SCHEMAS_WORK_ITEM, '--json'], { cwd: root, env: { HOME: home, SDLC_CONFIG: undefined } });
  expect(start.code, start.output).toBe(0);
  expect(JSON.parse(start.output).worktreePath).toBe(worktree);
  return { root, worktree, home };
}

/** Commit through the installed hooks with the fixture's HOME and no caller configuration layer. */
async function treeSchemasCommit(repository: TreeSchemasRepository, cwd: string, message: string): Promise<{ code: number | null; output: string }> {
  return runProcess('git', ['-C', cwd, 'commit', '-m', message], { cwd, env: { HOME: repository.home, SDLC_CONFIG: undefined } });
}

/** Rewrite a JSON file of a checkout with a change, and return the new content. */
async function editJson(path: string, change: (value: Record<string, unknown>) => void): Promise<string> {
  const value = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  change(value);
  const content = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path, content);
  return content;
}

function withoutRequired(property: string): (schema: Record<string, unknown>) => void {
  return (schema) => {
    const required = schema.required as string[];
    expect(required).toContain(property);
    schema.required = required.filter((name) => name !== property);
  };
}

function noticeLines(output: string): string[] {
  return output.split('\n').filter((line) => line.includes(TREE_SCHEMAS_NOTICE));
}

describe('WI-0187 pre-commit validates with the schemas of the tree being committed', { timeout: HOOK_INTEGRATION_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0187-10000000_TC-BRANCH-SCHEMA-ACCEPTED
  it('WI-0187-10000000_TC-BRANCH-SCHEMA-ACCEPTED accepts a context-branch record that conforms to a schema change staged with it, and refuses it on master', async () => {
    const repository = await createTreeSchemasRepository();
    const { root, worktree } = repository;

    await editJson(join(worktree, TREE_SCHEMAS_SCHEMA), withoutRequired('objective'));
    const record = await editJson(join(worktree, TREE_SCHEMAS_RECORD), (workItem) => { delete workItem.objective; });
    await git(worktree, ['add', '--', TREE_SCHEMAS_SCHEMA, TREE_SCHEMAS_RECORD]);
    const branchHead = await git(worktree, ['rev-parse', 'HEAD']);

    const accepted = await treeSchemasCommit(repository, worktree, 'drop objective from the work-item schema');

    expect(accepted.code, accepted.output).toBe(0);
    expect(await git(worktree, ['rev-parse', 'HEAD~1'])).toBe(branchHead);
    expect(JSON.parse(await git(worktree, ['show', `HEAD:${TREE_SCHEMAS_RECORD}`]))).not.toHaveProperty('objective');
    expect((JSON.parse(await git(worktree, ['show', `HEAD:${TREE_SCHEMAS_SCHEMA}`])) as { required: string[] }).required).not.toContain('objective');
    expect(noticeLines(accepted.output), accepted.output).toHaveLength(1);

    // The main checkout's index holds the schemas of master, the same as its schemas/ directory.
    await writeFile(join(root, TREE_SCHEMAS_RECORD), record);
    await git(root, ['add', '--', TREE_SCHEMAS_RECORD]);
    const masterHead = await git(root, ['rev-parse', 'HEAD']);

    const refused = await treeSchemasCommit(repository, root, 'drop objective on master');

    expect(refused.code, refused.output).not.toBe(0);
    expect(refused.output).toContain("must have required property 'objective'");
    expect(refused.output).toContain(`Work-item validation failed for ${TREE_SCHEMAS_WORK_ITEM}. Commit blocked.`);
    expect(noticeLines(refused.output), refused.output).toHaveLength(0);
    expect(await git(root, ['rev-parse', 'HEAD'])).toBe(masterHead);
    expect(await git(root, ['branch', '--show-current'])).toBe('master');
  });

  // SDLC-TEST-CASE: WI-0187-10000000_TC-BRANCH-SCHEMA-REFUSED
  it('WI-0187-10000000_TC-BRANCH-SCHEMA-REFUSED refuses a record that violates the branch schemas in the index, whatever the working tree holds', async () => {
    const repository = await createTreeSchemasRepository();
    const { worktree } = repository;
    await editJson(join(worktree, TREE_SCHEMAS_SCHEMA), withoutRequired('objective'));
    await git(worktree, ['add', '--', TREE_SCHEMAS_SCHEMA]);
    const schemaChange = await treeSchemasCommit(repository, worktree, 'drop objective from the work-item schema');
    expect(schemaChange.code, schemaChange.output).toBe(0);
    const head = await git(worktree, ['rev-parse', 'HEAD']);

    // The branch's committed schemas still require title.
    await editJson(join(worktree, TREE_SCHEMAS_RECORD), (workItem) => { delete workItem.title; });
    await git(worktree, ['add', '--', TREE_SCHEMAS_RECORD]);

    const refused = await treeSchemasCommit(repository, worktree, 'drop title');

    expect(refused.code, refused.output).not.toBe(0);
    expect(refused.output).toContain("must have required property 'title'");
    expect(refused.output).toContain(`Work-item validation failed for ${TREE_SCHEMAS_WORK_ITEM}. Commit blocked.`);
    expect(noticeLines(refused.output), refused.output).toHaveLength(1);
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(worktree, ['status', '--short'])).toBe(`M  ${TREE_SCHEMAS_RECORD}`);

    // An unstaged working-tree schema that would accept the record changes nothing: the index decides.
    await editJson(join(worktree, TREE_SCHEMAS_SCHEMA), withoutRequired('title'));

    const stillRefused = await treeSchemasCommit(repository, worktree, 'drop title again');

    expect(stillRefused.code, stillRefused.output).not.toBe(0);
    expect(stillRefused.output).toContain("must have required property 'title'");
    expect(stillRefused.output).toContain(`Work-item validation failed for ${TREE_SCHEMAS_WORK_ITEM}. Commit blocked.`);
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(head);
    expect((await git(worktree, ['status', '--short'])).split('\n').sort()).toEqual([` M ${TREE_SCHEMAS_SCHEMA}`, `M  ${TREE_SCHEMAS_RECORD}`].sort());
  });
});

// WI-0242: one output contract for every handler. A hook that succeeds prints nothing except a notice of HOOK_NOTICES;
// a hook that fails prints its findings first, one per problem, each carrying `Remediation:`, then only the closing
// line of each failed check and the notices that apply.
interface HookNotice {
  readonly id: string;
  readonly hook: string;
  readonly when: string;
  readonly text: (...values: string[]) => string;
}

const NOTICES = HOOK_NOTICES as readonly HookNotice[];
const VALIDATION_CLOSING = (workItemId: string): string => `Work-item validation failed for ${workItemId}. Commit blocked.`;
const TRACE_CLOSING = 'Test-case trace check failed. Fix the findings above and stage the fixes; nothing was changed. Commit blocked.';

function noticeText(id: string, ...values: string[]): string {
  const notice = NOTICES.find((entry) => entry.id === id);
  expect(notice, id).toBeDefined();
  return notice!.text(...values);
}

/** The output is exactly the text, followed by at most one newline. */
function expectExactly(output: string, text: string): void {
  expect([text, `${text}\n`], output).toContain(output);
}

/**
 * The output begins with the first of `starts`, holds every one of them in order, and each finding (from its start to
 * the next start, the last one to the tail) carries `Remediation:` and an action; after the findings come only the
 * `tail` lines, and the findings hold exactly one `Remediation:` each, so there is one finding per problem.
 */
function expectFindingsFirst(output: string, starts: readonly string[], tail: readonly string[] = []): string[] {
  expect(output.startsWith(starts[0]!), output).toBe(true);
  const tailText = tail.map((line) => `${line}\n`).join('');
  expect(output.endsWith(tailText), output).toBe(true);
  const body = output.slice(0, output.length - tailText.length);
  const positions: number[] = [];
  let cursor = 0;
  for (const start of starts) {
    const at = body.indexOf(start, cursor);
    expect(at, `${start}\n${output}`).toBeGreaterThanOrEqual(cursor);
    positions.push(at);
    cursor = at + start.length;
  }
  positions.push(body.length);
  const segments = starts.map((_, index) => body.slice(positions[index], positions[index + 1]));
  for (const segment of segments) expect(segment, output).toMatch(/Remediation:\s*\S/u);
  expect(body.match(/Remediation:/gu) ?? [], output).toHaveLength(starts.length);
  return segments;
}

/** `git commit --quiet` through the installed hooks, with the given environment. */
async function quietCommit(root: string, env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
  return runProcess('git', ['-C', root, 'commit', '--quiet', '-m', 'quiet commit'], { cwd: root, env });
}

describe('WI-0242 successful hooks print only the listed notices', { timeout: HOOK_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0242-10000000_TC-EVERY-HOOK-SILENT
  it('WI-0242-10000000_TC-EVERY-HOOK-SILENT writes nothing from every installed hook wrapper that succeeds, except the post-merge reminder', async () => {
    const repository = await createRepository();
    const branch = await git(repository.root, ['branch', '--show-current']);
    for (const hook of HOOKS) {
      const result = await runProcess(join(repository.root, '.git/hooks', hook), ['wrapper-argument'], { cwd: repository.root, input: `stdin for ${hook}\n` });
      expect(result.code, `${hook}: ${result.output}`).toBe(0);
      if (hook === 'post-merge') expectExactly(result.output, noticeText('post-merge-reminder', branch));
      else expect(result.output, hook).toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0242-10000000_TC-PASSING-COMMIT-SILENT
  it('WI-0242-10000000_TC-PASSING-COMMIT-SILENT prints nothing for a passing commit that runs validation and the trace check and stages a request-only request', async () => {
    const repository = await createRepository();
    const paths = [
      '.docs/work-items/WI-0020/work-item.json',
      '.docs/work-items/WI-0020/steps/WI-0020-10000000-task.yaml',
      requestPath('WI-0021'),
    ];
    await stage(repository.root, paths[0]!, '{"fixture":true}\n');
    await stage(repository.root, paths[1]!, 'fixture: true\n');
    await stage(repository.root, paths[2]!, requestContent('WI-0021'));
    const head = await git(repository.root, ['rev-parse', 'HEAD']);

    const result = await quietCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_PASS_STDERR: '1' });

    expect(result.code, result.output).toBe(0);
    expect(result.output).toBe('');
    expect(await git(repository.root, ['rev-parse', 'HEAD~1'])).toBe(head);
    expect((await git(repository.root, ['show', '--name-only', '--format=', 'HEAD'])).split('\n').sort()).toEqual([...paths].sort());
    // The stub logs the --work-item value of a validation and the first argument, `hook`, of the trace check.
    expect(await cliLog(repository.log)).toEqual(['WI-0020', 'hook']);
  });

  // SDLC-TEST-CASE: WI-0242-10000000_TC-NOTICE-LIST
  it('WI-0242-10000000_TC-NOTICE-LIST exports exactly the four allowed notices, and the pre-push skips print exactly their entry', async () => {
    expect(NOTICES).toHaveLength(6);
    expect(NOTICES.map((notice) => `${notice.hook} ${notice.id}`).sort()).toEqual([
      'post-checkout binding-change-checkout',
      'post-merge binding-change-merge',
      'post-merge post-merge-reminder',
      'pre-commit tree-schemas',
      'pre-push package-json-missing',
      'pre-push release-policy-disabled',
    ]);
    expect(noticeText('post-merge-reminder', 'main')).toMatch(/^Post-merge reminder for main: verify completed work items/u);
    expect(noticeText('tree-schemas', '/sdlc/schemas')).toContain('schemas of the tree being committed');
    expect(noticeText('tree-schemas', '/sdlc/schemas')).toContain('/sdlc/schemas');
    expect(noticeText('release-policy-disabled')).toContain('sdlc.releasePolicy is false');
    expect(noticeText('package-json-missing')).toContain('package.json does not exist');
    for (const notice of NOTICES) expect(notice.when, notice.id).not.toBe('');

    const optedOut = await createPrePushRepository(consumerPackageJson('0.9.0'));
    const optedOutBase = await git(optedOut, ['rev-parse', 'HEAD']);
    const optedOutHead = await commitFiles(optedOut, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');
    await git(optedOut, ['config', '--local', 'sdlc.releasePolicy', 'false']);
    const skipped = await runPrePush(optedOut, [mainUpdate(optedOutHead, optedOutBase)]);
    expect(skipped.code, skipped.output).toBe(0);
    expectExactly(skipped.output, noticeText('release-policy-disabled'));

    const withoutPackage = await createPrePushRepository(null);
    const base = await git(withoutPackage, ['rev-parse', 'HEAD']);
    const head = await commitFiles(withoutPackage, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');
    const missing = await runPrePush(withoutPackage, [mainUpdate(head, base)]);
    expect(missing.code, missing.output).toBe(0);
    expectExactly(missing.output, noticeText('package-json-missing'));
  });
});

describe('WI-0242 the tree-schemas notice', { timeout: HOOK_INTEGRATION_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0242-10000000_TC-TREE-SCHEMAS-NOTICE
  it('WI-0242-10000000_TC-TREE-SCHEMAS-NOTICE prints exactly the tree-schemas notice on an accepted quiet commit and once after the findings of a refused one', async () => {
    const repository = await createTreeSchemasRepository();
    const { root, worktree, home } = repository;
    const env = { HOME: home, SDLC_CONFIG: undefined };
    await editJson(join(worktree, TREE_SCHEMAS_SCHEMA), withoutRequired('objective'));
    await editJson(join(worktree, TREE_SCHEMAS_RECORD), (workItem) => { delete workItem.objective; });
    await git(worktree, ['add', '--', TREE_SCHEMAS_SCHEMA, TREE_SCHEMAS_RECORD]);
    const notice = noticeText('tree-schemas', join(root, 'schemas'));

    const accepted = await quietCommit(worktree, env);

    expect(accepted.code, accepted.output).toBe(0);
    expectExactly(accepted.output, notice);

    const head = await git(worktree, ['rev-parse', 'HEAD']);
    await editJson(join(worktree, TREE_SCHEMAS_RECORD), (workItem) => { delete workItem.title; });
    await git(worktree, ['add', '--', TREE_SCHEMAS_RECORD]);

    const refused = await quietCommit(worktree, env);

    expect(refused.code, refused.output).not.toBe(0);
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(worktree, ['status', '--short'])).toBe(`M  ${TREE_SCHEMAS_RECORD}`);
    const missingAt = refused.output.indexOf("must have required property 'title'");
    expect(missingAt, refused.output).toBeGreaterThanOrEqual(0);
    expect(refused.output.slice(missingAt), refused.output).toMatch(/Remediation:\s*\S/u);
    const lines = refused.output.split('\n').filter((line) => line.length > 0);
    const noticeAt = lines.findIndex((line) => line.includes(TREE_SCHEMAS_NOTICE));
    expect(noticeLines(refused.output), refused.output).toHaveLength(1);
    expect(lines[noticeAt], refused.output).toBe(notice);
    // The notice is the last line: no finding text and no Remediation: follow it.
    expect(noticeAt, refused.output).toBe(lines.length - 1);
    const lastRemediation = lines.map((line, index) => (line.includes('Remediation:') ? index : -1)).filter((index) => index >= 0).at(-1)!;
    expect(lastRemediation, refused.output).toBeLessThan(noticeAt);
    expect(lines.slice(lastRemediation + 1), refused.output).toEqual([VALIDATION_CLOSING(TREE_SCHEMAS_WORK_ITEM), notice]);
  });
});

describe('WI-0242 failed hooks print their findings first, each with a remediation', { timeout: HOOK_INTEGRATION_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0242-10000000_TC-VALIDATION-FINDINGS-REMEDY
  it('WI-0242-10000000_TC-VALIDATION-FINDINGS-REMEDY prints the findings of a failed real validation first, each with a remediation, and not the JSON report', async () => {
    const { root, home } = await createRealCliRepository();
    const recordPath = '.docs/work-items/WI-0030/work-item.json';
    // Schema-invalid (required properties missing) and without a merge target, so the real report holds schema
    // findings, which carry their remediation, and branch-policy findings, which do not.
    const content = `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4', workItemId: 'WI-0030', status: 'planned', stepsPath: '.docs/work-items/WI-0030/steps/' })}\n`;
    await stage(root, recordPath, content);
    const head = await git(root, ['rev-parse', 'HEAD']);
    const env = { HOME: home, SDLC_CONFIG: undefined };
    const report = await runProcess(process.execPath, [join(root, 'bin/cli.js'), 'work-item', 'validate', '--work-item', 'WI-0030', '--json'], { cwd: root, env });
    expect(report.code, report.output).toBe(1);
    const { findings } = JSON.parse(report.output) as { findings: string[] };
    expect(findings.length).toBeGreaterThan(1);
    expect(findings.filter((finding) => !finding.includes('Remediation:')).length, findings.join('\n---\n')).toBeGreaterThan(0);
    // Schema findings name a temporary directory whose random suffix differs between runs.
    const mask = (text: string): string => text.replace(/sdlc-work-item-validation-[^/\s]+/gu, 'sdlc-work-item-validation-<suffix>');
    const closing = VALIDATION_CLOSING('WI-0030');

    const result = await tryCommit(root, env);

    expect(result.code, result.output).not.toBe(0);
    expect(await git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(root, ['status', '--short', '--', recordPath])).toBe(`A  ${recordPath}`);
    expect(await gitOutputRaw(root, ['show', `:${recordPath}`])).toBe(content);
    const output = mask(result.output);
    expect(output.startsWith(mask(findings[0]!)), output).toBe(true);
    const positions: number[] = [];
    let cursor = 0;
    for (const finding of findings) {
      const at = output.indexOf(mask(finding), cursor);
      expect(at, `${finding}\n${output}`).toBeGreaterThanOrEqual(cursor);
      positions.push(at);
      cursor = at + mask(finding).length;
    }
    const closingAt = output.lastIndexOf(closing);
    expect(closingAt, output).toBeGreaterThan(positions.at(-1)!);
    positions.push(closingAt);
    for (let index = 0; index < findings.length; index += 1) {
      expect(output.slice(positions[index], positions[index + 1]), findings[index]).toMatch(/Remediation:\s*\S/u);
    }
    expect(output.slice(closingAt), output).toBe(`${closing}\n`);
    expect(output.indexOf(closing), output).toBe(closingAt);
    expect(output).not.toContain('https://schemas.handschuh.dev/sdlc/work-item-validation/v2');
    for (const property of ['"objects"', '"references"', '"branch"', '"delivery"']) expect(output, property).not.toContain(property);
  });

  // SDLC-TEST-CASE: WI-0242-10000000_TC-FINDINGS-BEFORE-CLOSING-LINES
  it('WI-0242-10000000_TC-FINDINGS-BEFORE-CLOSING-LINES prints every finding of two failed validations and a failed trace check before the first closing line', async () => {
    const repository = await createRepository();
    const paths = [
      '.docs/work-items/WI-0030/work-item.json',
      '.docs/work-items/WI-0031/work-item.json',
      '.docs/work-items/WI-0030/steps/WI-0030-10000000-task.yaml',
    ];
    for (const path of paths) await stage(repository.root, path, '{"fixture":true}\n');
    const head = await git(repository.root, ['rev-parse', 'HEAD']);

    const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, SDLC_HOOK_FAIL_IDS: 'WI-0030,WI-0031,hook' });

    expect(result.code, result.output).not.toBe(0);
    expect(await git(repository.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect((await git(repository.root, ['diff', '--cached', '--name-only'])).split('\n').sort()).toEqual([...paths].sort());
    expectFindingsFirst(result.output, [
      'invalid fixture for WI-0030',
      'validation stderr for WI-0030',
      'invalid fixture for WI-0031',
      'validation stderr for WI-0031',
      'finding STUB_TRACE tests/stub.test.ts:1 trace fixture finding',
      'validation stderr for hook',
    ], [VALIDATION_CLOSING('WI-0030'), VALIDATION_CLOSING('WI-0031'), TRACE_CLOSING]);
    expect(result.output).not.toContain('added WI-0001-10000000_TC-STUB');
  });

  // SDLC-TEST-CASE: WI-0242-10000000_TC-BLOCK-MESSAGES-REMEDY
  it('WI-0242-10000000_TC-BLOCK-MESSAGES-REMEDY prints a finding with a remediation, and nothing before it, for every other block of pre-commit, pre-push and the dispatcher', async () => {
    const outcomes: string[] = [];
    /** Run one commit row in a fresh stub repository; HEAD must not move. */
    const commitRow = async (
      label: string,
      prepare: (root: string) => Promise<void>,
      env: NodeJS.ProcessEnv,
      starts: readonly string[],
      tail: readonly string[] = [],
    ): Promise<string[]> => {
      const repository = await createRepository();
      await prepare(repository.root);
      const head = await git(repository.root, ['rev-parse', 'HEAD']);
      const result = await tryCommit(repository.root, { SDLC_HOOK_CLI_LOG: repository.log, ...env });
      expect(result.code, `${label}\n${result.output}`).not.toBe(0);
      expect(await git(repository.root, ['rev-parse', 'HEAD']), label).toBe(head);
      outcomes.push(label);
      return expectFindingsFirst(result.output, starts, tail);
    };
    const pushRow = async (label: string, run: () => Promise<{ code: number | null; output: string }>, starts: readonly string[]): Promise<string[]> => {
      const result = await run();
      expect(result.code, `${label}\n${result.output}`).not.toBe(0);
      outcomes.push(label);
      return expectFindingsFirst(result.output, starts);
    };

    const planning = await commitRow('planning branch', async (root) => {
      await git(root, ['switch', '--quiet', '-c', 'WI-0002-planning']);
      await stage(root, 'README.md', 'changed on the planning branch\n');
      await stage(root, 'src/new.ts', 'export {};\n');
    }, {}, [
      'WI-0002-planning is a planning branch: commits there may only change files under .docs/work-items/WI-0002/, but README.md is staged.',
      'WI-0002-planning is a planning branch: commits there may only change files under .docs/work-items/WI-0002/, but src/new.ts is staged.',
    ]);
    expect(planning[0]).toContain('git restore --staged -- README.md');
    expect(planning[1]).toContain('git restore --staged -- src/new.ts');

    const deletion = await commitRow('work-item.json deletion', async (root) => {
      await mkdir(join(root, '.docs/work-items/WI-0012'), { recursive: true });
      await writeFile(join(root, '.docs/work-items/WI-0012/work-item.json'), '{"fixture":true}\n');
      await commitFixture(root, ['.docs/work-items/WI-0012']);
      await git(root, ['rm', '--quiet', '--', '.docs/work-items/WI-0012/work-item.json']);
    }, {}, ['Staged deletion of .docs/work-items/WI-0012/work-item.json is not allowed']);
    expect(deletion[0]).toContain('Remediation: unstage the deletion and keep the worktree copy with git restore --staged -- .docs/work-items/WI-0012/work-item.json');

    await commitRow('request without a title', async (root) => {
      await stage(root, requestPath('WI-0006'), 'no heading\n');
    }, {}, [`Invalid work-item request document: ${requestPath('WI-0006')}`]);

    await commitRow('task record without work-item.json', async (root) => {
      await mkdir(join(root, '.docs/work-items/WI-0017/steps'), { recursive: true });
      await writeFile(join(root, requestPath('WI-0017')), requestContent('WI-0017'));
      await writeFile(join(root, '.docs/work-items/WI-0017/steps/WI-0017-10000000-draft.yaml'), 'draft: true\n');
      await commitFixture(root, ['.docs/work-items/WI-0017']);
      await stage(root, '.docs/work-items/WI-0017/steps/WI-0017-10000000-draft.yaml', 'draft: false\n');
    }, {}, ['Task processing for WI-0017 is staged, but .docs/work-items/WI-0017/work-item.json does not exist.']);

    await commitRow('task record off its context branch', async (root) => {
      await mkdir(join(root, '.docs/work-items/WI-0018/steps'), { recursive: true });
      await writeFile(join(root, '.docs/work-items/WI-0018/work-item.json'), `${JSON.stringify({ context: { branch: { name: 'WI-0018-feature' } } })}\n`);
      await writeFile(join(root, '.docs/work-items/WI-0018/steps/WI-0018-10000000-task.yaml'), 'fixture: true\n');
      await commitFixture(root, ['.docs/work-items/WI-0018']);
      await stage(root, '.docs/work-items/WI-0018/steps/WI-0018-10000000-task.yaml', 'fixture: false\n');
    }, {}, ['Task processing for WI-0018 is staged on']);

    const noReport = await commitRow('validation without a report', async (root) => {
      await stage(root, '.docs/work-items/WI-0019/work-item.json', '{"fixture":true}\n');
    }, { SDLC_HOOK_FAIL_IDS: 'WI-0019', SDLC_HOOK_NO_REPORT: '1' }, ['validation stderr for WI-0019'], [VALIDATION_CLOSING('WI-0019')]);
    expect(noReport[0]).toContain('work-item validate --work-item WI-0019');

    await pushRow('SemVer tag from a non-primary branch', async () => {
      const root = await createPrePushRepository(consumerPackageJson('0.9.0'));
      const head = await commitFiles(root, { 'README.md': 'feature\n' }, 'feature change');
      await git(root, ['checkout', '--quiet', '-b', 'feature']);
      await git(root, ['tag', '--annotate', '0.8.0', '-m', 'Release 0.8.0']);
      const tagObject = await git(root, ['rev-parse', 'refs/tags/0.8.0']);
      return runPrePush(root, [`refs/heads/feature ${head} refs/heads/feature ${PRE_PUSH_ZERO_SHA}`, `refs/tags/0.8.0 ${tagObject} refs/tags/0.8.0 ${PRE_PUSH_ZERO_SHA}`]);
    }, ['Release tags are only allowed on the primary branch; current branch is feature.']);

    await pushRow('unparsable package.json', async () => {
      const root = await createPrePushRepository(consumerPackageJson('0.1.0'));
      const base = await git(root, ['rev-parse', 'HEAD']);
      const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM, 'package.json': 'version: 0.2.0\n' }, 'break package.json');
      return runPrePush(root, [mainUpdate(head, base)]);
    }, ['package.json cannot be read or parsed as JSON']);

    await pushRow('release version mismatch', async () => {
      const root = await createPrePushRepository(consumerPackageJson('0.9.0'));
      await git(root, ['tag', '--annotate', '0.7.0', '-m', 'Release 0.7.0']);
      const base = await git(root, ['rev-parse', 'HEAD']);
      const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');
      return runPrePush(root, [mainUpdate(head, base)]);
    }, ['Primary release version mismatch: completed work items require 0.8.0, but package.json contains 0.9.0.']);

    /** A release of 0.4.0 at the tip, from a base whose package.json is 0.3.1 and that no tag reaches. */
    const release = async (): Promise<{ root: string; base: string; head: string }> => {
      const root = await createPrePushRepository(consumerPackageJson('0.3.1'));
      const base = await git(root, ['rev-parse', 'HEAD']);
      const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM, 'package.json': consumerPackageJson('0.4.0') }, 'release 0.4.0');
      return { root, base, head };
    };

    await pushRow('release without its annotated tag', async () => {
      const { root, base, head } = await release();
      return runPrePush(root, [mainUpdate(head, base)]);
    }, ['Primary release requires annotated tag 0.4.0 at the primary branch tip']);

    await pushRow('SemVer tag update other than the release tag', async () => {
      const { root, base, head } = await release();
      await git(root, ['tag', '--annotate', '0.4.0', '-m', 'Release 0.4.0']);
      await git(root, ['tag', '--annotate', '0.9.9', '-m', 'Release 0.9.9']);
      return runPrePush(root, [
        mainUpdate(head, base),
        `refs/tags/0.4.0 ${await git(root, ['rev-parse', 'refs/tags/0.4.0'])} refs/tags/0.4.0 ${PRE_PUSH_ZERO_SHA}`,
        `refs/tags/0.9.9 ${await git(root, ['rev-parse', 'refs/tags/0.9.9'])} refs/tags/0.9.9 ${PRE_PUSH_ZERO_SHA}`,
      ]);
    }, ['SemVer tag update 0.9.9 is not the required immutable primary release tag 0.4.0.']);

    await pushRow('SemVer tag deletion', async () => {
      const root = await createPrePushRepository(consumerPackageJson('0.9.0'));
      await git(root, ['tag', '--annotate', '0.7.0', '-m', 'Release 0.7.0']);
      const base = await git(root, ['rev-parse', 'HEAD']);
      const tagObject = await git(root, ['rev-parse', 'refs/tags/0.7.0']);
      const head = await commitFiles(root, { 'README.md': 'unrelated\n' }, 'unrelated change');
      return runPrePush(root, [mainUpdate(head, base), `(delete) ${PRE_PUSH_ZERO_SHA} refs/tags/0.7.0 ${tagObject}`]);
    }, ['Deleting a primary-branch SemVer release tag is not allowed.']);

    await pushRow('unknown hook name', async () => runDispatcher(await createPrePushRepository(null), 'unknown-hook'), ['Unknown Git hook "unknown-hook".']);

    expect(outcomes).toHaveLength(13);
  });

  // SDLC-TEST-CASE: WI-0242-10000000_TC-PRE-PUSH-NOTICE-AFTER-FINDING
  it('WI-0242-10000000_TC-PRE-PUSH-NOTICE-AFTER-FINDING prints the missing package.json notice after the finding of a refused push', async () => {
    const root = await createPrePushRepository(null);
    const base = await git(root, ['rev-parse', 'HEAD']);
    const head = await commitFiles(root, { '.docs/work-items/WI-0099/work-item.json': COMPLETED_MINOR_WORK_ITEM }, 'complete work item');

    const refused = await runPrePush(root, [mainUpdate(head, base), `(delete) ${PRE_PUSH_ZERO_SHA} refs/tags/0.1.0 ${head}`]);

    expect(refused.code, refused.output).toBe(1);
    const [deletion] = expectFindingsFirst(refused.output, ['Deleting a primary-branch SemVer release tag is not allowed.'], [noticeText('package-json-missing')]);
    expect(deletion).toContain('refs/tags/0.1.0');
  });
});

const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const GUIDELINES_CLOSING = 'Repository guidelines validation failed. Commit blocked.';
/** FIX-GUIDELINES-DOCUMENTS: the Example document of .docs/work-item-request-acceptance/guidelines-template.md. */
const GUIDELINES_EXAMPLE = [
  '---',
  'version: 4',
  'updated: 2026-12-01',
  'owner: Jane Example',
  '---',
  '',
  '# notes-cli: guidelines',
  '',
  '## Vision',
  '',
  '### Now',
  '',
  'notes-cli keeps plain-text notes in a Git repository and finds them again',
  'from the command line, for one person on one machine.',
  '',
  '### Direction',
  '',
  'Sharing a notes repository between a few people, still with plain files and',
  'Git as the only storage.',
  '',
  '## Scope',
  '',
  '- SCOPE-1: Commands that create, find, show and edit notes.',
  '- SCOPE-2: Defects in existing commands, their output and their help.',
  '- SCOPE-3: Import from and export to plain-text formats.',
  '',
  '## Bounds',
  '',
  '- BOUND-1: Storage other than plain files in a Git repository (databases,',
  '  cloud storage).',
  '- BOUND-2: Hosted services, web servers and graphical user interfaces.',
  '',
  '## Constraints',
  '',
  '- CONSTRAINT-1: No new runtime dependency without a stated reason in the plan.',
  "- CONSTRAINT-2: Tests never use the network or the user's home directory.",
  '',
  '## Roadmap',
  '',
  '### Now',
  '',
  '- ROADMAP-1: Full-text search across all notes.',
  '',
  '### Next',
  '',
  '- ROADMAP-2: Shared repositories with merge-friendly note files',
  '  (.docs/roadmaps/2026-12-01/01_sharing/).',
  '',
  '### Later',
  '',
  '- ROADMAP-3: Note templates.',
  '',
  '### Not planned',
  '',
  '- ROADMAP-4: Encryption of notes; Git-level tools already cover it.',
  '',
  '## Change log',
  '',
  '- v4 (2026-12-01): ROADMAP-1 moved from Next to Now; added ROADMAP-4.',
  '- v3 (2026-10-02): Added BOUND-2 after three requests for a web viewer.',
  '- v2 (2026-08-15): Added CONSTRAINT-2.',
  '- v1 (2026-06-01): First version.',
  '',
].join('\n');
const GUIDELINES_WITHOUT_OWNER = GUIDELINES_EXAMPLE.replace('owner: Jane Example\n', '');
const GUIDELINES_DUPLICATE_SCOPE = GUIDELINES_EXAMPLE.replace('- SCOPE-3:', '- SCOPE-2: The same identifier with other text.\n- SCOPE-3:');

/** The findings the real CLI of the repository reports for a guidelines document, from `guidelines validate --file --json`. */
async function guidelinesFindings(root: string, document: string): Promise<string[]> {
  const path = join(root, 'home', 'guidelines-under-test.md');
  await mkdir(join(root, 'home'), { recursive: true });
  await writeFile(path, document);
  const result = await runProcess(process.execPath, [join(root, 'bin/cli.js'), 'guidelines', 'validate', '--file', path, '--json'], { cwd: root });
  expect(result.code, result.output).toBe(1);
  return (JSON.parse(result.output) as { findings: string[] }).findings;
}

describe('WI-0263 pre-commit checks a staged repository guidelines file', { timeout: HOOK_INTEGRATION_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0263-10000000_TC-HOOK-REFUSES
  it('WI-0263-10000000_TC-HOOK-REFUSES refuses staged guidelines that do not validate, whatever the working tree holds', async () => {
    const { root } = await createRealCliRepository();
    const absolute = join(root, GUIDELINES_PATH);
    const ownerFindings = await guidelinesFindings(root, GUIDELINES_WITHOUT_OWNER);
    const scopeFindings = await guidelinesFindings(root, GUIDELINES_DUPLICATE_SCOPE);
    expect(ownerFindings.some((finding) => finding.includes('owner'))).toBe(true);
    expect(scopeFindings.some((finding) => finding.includes('SCOPE-2'))).toBe(true);

    // An invalid file is staged while the working-tree copy is the valid Example.
    await stage(root, GUIDELINES_PATH, GUIDELINES_WITHOUT_OWNER);
    await writeFile(absolute, GUIDELINES_EXAMPLE);
    const head = await git(root, ['rev-parse', 'HEAD']);
    const added = await tryCommit(root);
    expect(added.code, added.output).not.toBe(0);
    expect(await git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await gitOutputRaw(root, ['show', `:${GUIDELINES_PATH}`])).toBe(GUIDELINES_WITHOUT_OWNER);
    const addedSegments = expectFindingsFirst(added.output, ownerFindings.map((finding) => `${GUIDELINES_PATH}: ${finding}`), [GUIDELINES_CLOSING]);
    expect(addedSegments.join('\n')).toContain('owner');
    expect(addedSegments.some((segment) => segment.includes(GUIDELINES_PATH))).toBe(true);

    // A valid committed file is modified in the index to an invalid one, and the valid copy is restored in the working tree.
    await git(root, ['reset', '--quiet', '--', GUIDELINES_PATH]);
    await stage(root, GUIDELINES_PATH, GUIDELINES_EXAMPLE);
    const valid = await tryCommit(root);
    expect(valid.code, valid.output).toBe(0);
    const committed = await git(root, ['rev-parse', 'HEAD']);
    await stage(root, GUIDELINES_PATH, GUIDELINES_DUPLICATE_SCOPE);
    await writeFile(absolute, GUIDELINES_EXAMPLE);
    const modified = await tryCommit(root);
    expect(modified.code, modified.output).not.toBe(0);
    expect(await git(root, ['rev-parse', 'HEAD'])).toBe(committed);
    expect(await gitOutputRaw(root, ['show', `:${GUIDELINES_PATH}`])).toBe(GUIDELINES_DUPLICATE_SCOPE);
    const modifiedSegments = expectFindingsFirst(modified.output, scopeFindings.map((finding) => `${GUIDELINES_PATH}: ${finding}`), [GUIDELINES_CLOSING]);
    expect(modifiedSegments.join('\n')).toContain('SCOPE-2');
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-HOOK-ACCEPTS
  it('WI-0263-10000000_TC-HOOK-ACCEPTS accepts staged valid guidelines and does not check commits that do not stage them', async () => {
    const { root } = await createRealCliRepository();
    const quiet = (output: string): void => {
      for (const text of ['Finding', 'Remediation:', 'Commit blocked']) expect(output, text).not.toContain(text);
    };

    await stage(root, GUIDELINES_PATH, GUIDELINES_EXAMPLE);
    await writeFile(join(root, GUIDELINES_PATH), GUIDELINES_WITHOUT_OWNER);
    const staged = await tryCommit(root);
    expect(staged.code, staged.output).toBe(0);
    quiet(staged.output);
    expect(await gitOutputRaw(root, ['show', `HEAD:${GUIDELINES_PATH}`])).toBe(GUIDELINES_EXAMPLE);

    await git(root, ['checkout', '--quiet', '--', GUIDELINES_PATH]);
    await writeFile(join(root, GUIDELINES_PATH), GUIDELINES_WITHOUT_OWNER);
    await commitFixture(root, [GUIDELINES_PATH], 'an invalid guidelines file, committed without the hooks');
    await stage(root, 'notes.txt', 'An unrelated file.\n');
    const unrelated = await tryCommit(root);
    expect(unrelated.code, unrelated.output).toBe(0);
    quiet(unrelated.output);
    expect(await gitOutputRaw(root, ['show', `HEAD:${GUIDELINES_PATH}`])).toBe(GUIDELINES_WITHOUT_OWNER);
  });
});
