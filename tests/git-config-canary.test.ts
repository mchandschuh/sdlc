import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCliCommand } from './support/in-process.js';

// One commit in each way the suite starts Git: by a test helper, by the code under test, by a spawned CLI and by a Git hook.
// tests/git-config-isolation.test.ts runs this file again under a hostile global Git configuration, with the isolation, where
// every test must pass, and without it, where every test must fail. So each test fails only for the Git it is about: the
// repositories are prepared by Git that reads no global configuration at all.

const execFileAsync = promisify(execFile);
const cli = resolve(import.meta.dirname, '..', 'bin', 'cli.js');
const NEW_REQUEST = ['work-item', 'new', '--title', 'canary', '--authored-by', 'canary-tests', '--from-repository', 'canary', '--request', 'A request.'];
let scratch: string;

beforeAll(async () => { scratch = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-git-canary-'))); });
afterAll(() => rm(scratch, { recursive: true, force: true }));

async function prepare(root: string, args: readonly string[]): Promise<string> {
  const environment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: environment })).stdout.trim();
}

/** A repository on master with one commit and a local identity. */
async function repository(name: string): Promise<string> {
  const root = join(scratch, name);
  await prepare(scratch, ['init', '--quiet', '--initial-branch=master', root]);
  await prepare(root, ['config', 'user.name', 'canary tests']);
  await prepare(root, ['config', 'user.email', 'canary-tests@example.invalid']);
  await writeFile(join(root, 'README.md'), 'canary\n');
  await prepare(root, ['add', '--', 'README.md']);
  await prepare(root, ['commit', '--quiet', '-m', 'canary']);
  return root;
}

const commits = (root: string): Promise<string> => prepare(root, ['rev-list', '--count', 'master']);

describe('a commit by every way the suite starts Git', () => {
  it('Git started by a test helper', async () => {
    const root = await repository('helper');
    await writeFile(join(root, 'new.txt'), 'new\n');
    await execFileAsync('git', ['-C', root, 'add', '--', 'new.txt']);
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'by a helper']);
    expect(await commits(root)).toBe('2');
  });

  it('Git started by the code under test', async () => {
    const root = await repository('code');
    const result = await runCliCommand(NEW_REQUEST, { cwd: root, environment: process.env });
    expect(result.status, result.stderr).toBe(0);
    expect(await commits(root)).toBe('2');
  });

  it('Git started by a spawned CLI', async () => {
    const root = await repository('spawned');
    await execFileAsync(process.execPath, [cli, ...NEW_REQUEST], { cwd: root });
    expect(await commits(root)).toBe('2');
  });

  it('Git started by a Git hook', async () => {
    const target = await repository('hook-target');
    await writeFile(join(target, 'new.txt'), 'new\n');
    await prepare(target, ['add', '--', 'new.txt']);
    // The commit that runs the hook overrides the hostile values in its own repository; the commit the hook makes does not.
    const root = await repository('hook');
    const hooks = join(root, '.git', 'hooks');
    await prepare(root, ['config', 'core.hooksPath', hooks]);
    await prepare(root, ['config', 'commit.gpgsign', 'false']);
    await writeFile(join(hooks, 'pre-commit'), `#!/bin/sh\nunset GIT_DIR GIT_INDEX_FILE GIT_PREFIX GIT_EXEC_PATH\nexec git -C '${target}' commit --quiet -m 'by a hook'\n`, { mode: 0o755 });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '--allow-empty', '-m', 'runs the hook']);
    expect(await commits(target)).toBe('2');
  });
});
