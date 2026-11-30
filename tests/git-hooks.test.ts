import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { ALL_GIT_HOOKS } from '../scripts/git_hooks.mjs';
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
    "process.stdout.write(JSON.stringify({ schema: 'sdlc-work-item-validation/v1', workItemId, valid: !failed, findings: failed ? ['invalid fixture'] : [] }) + '\\n');",
    "if (failed) process.stderr.write(`validation stderr for ${workItemId}\\n`);",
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
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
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

async function runDispatcher(root: string, hook: string, args: readonly string[] = [], input = ''): Promise<{ code: number | null; output: string }> {
  return runProcess(process.execPath, [join(root, 'scripts/git_hooks.mjs'), 'dispatch', hook, ...args], { cwd: root, input });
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

    await execFileAsync(process.execPath, [join(repository.root, 'scripts/install.mjs'), '--hooks'], { cwd: repository.root, env: { ...process.env, HOME: join(repository.root, 'home') } });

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
    const installedConfig = JSON.parse(await readFile(join(repository.root, 'home/.sdlc/config.json'), 'utf8')) as Record<string, unknown>;
    expect(installedConfig.repositoryRoot).toBeUndefined();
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

  it('prints the complete validation response, blocks the commit, and leaves staged files unchanged', async () => {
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
    expect(output).toContain('"workItemId":"WI-0099"');
    expect(output).toContain('"valid":false');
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

      await execFileAsync(process.execPath, [join(repository.root, 'scripts/install.mjs'), '--hooks'], { cwd: repository.root, env: { ...process.env, HOME: join(repository.root, 'home') } });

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
      await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
      await git(root, ['add', '--', '.docs/work-items/WI-0032', '.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts']);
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
    await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--hooks'], { cwd: root, env: { ...process.env, HOME: join(root, 'home') } });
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

async function runPrePush(root: string, lines: readonly string[]): Promise<{ code: number | null; output: string }> {
  return runDispatcher(root, 'pre-push', ['origin'], `${lines.join('\n')}\n`);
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
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\n');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/install.mjs'), await readFile(installerSource));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(dispatcherSource));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
  await commitFixture(root, ['.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts'], 'real CLI fixture baseline');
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
    expect(notices, result.output).toHaveLength(1);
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
    expect(notices, stubResult.output).toHaveLength(1);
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
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--hooks'], { cwd: root, env: { ...process.env, HOME: home, SDLC_CONFIG: undefined } });
  await commitFixture(root, ['.docs/work-items/WI-0032', '.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts'], 'tree schemas fixture baseline');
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
