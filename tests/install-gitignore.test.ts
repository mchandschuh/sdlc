import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';

// WI-0140: scripts/install.mjs commits the `.claude/.scratch/` ignore rule to the `.gitignore` of the repository it
// runs in, on `main` or `master`, and reports what happened in a `gitignore` entry. Every fixture lives in a temporary
// directory with a temporary HOME beside the consumer repository, so the installer's own HOME writes never show up in
// the consumer's `git status`. The installer directory holds no package.json, so the binding step refuses there and
// makes no commit of its own.

const RULE = '.claude/.scratch/';
const createdParents: string[] = [];

afterEach(async () => {
  await Promise.all(createdParents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
});

interface Layout {
  readonly parent: string;
  readonly home: string;
  readonly installer: string;
}

interface Result {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface GitignoreEntry {
  readonly path: string;
  readonly status: string;
  readonly commit?: string;
  readonly reason?: string;
}

interface Report {
  readonly hooks: string[];
  readonly gitignore: GitignoreEntry;
}

/** The child environment without inherited Git repository variables, isolated from system Git configuration. */
function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) environment[key] = value;
  return { ...environment, GIT_CONFIG_NOSYSTEM: '1', ...extra };
}

async function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: cleanEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', root, ...args], root);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${root}: ${result.stderr}`);
  return result.stdout.trim();
}

async function gitOrNull(root: string, args: readonly string[]): Promise<string | null> {
  const result = await run('git', ['-C', root, ...args], root);
  return result.code === 0 ? result.stdout.trim() : null;
}

/** FIX-INSTALL-REPOSITORY, installer side: copies of this checkout's installer and dispatcher, a stub CLI and dist/. */
async function createLayout(): Promise<Layout> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-install-gitignore-')));
  createdParents.push(parent);
  const sdlc = join(parent, 'sdlc');
  await mkdir(join(sdlc, 'scripts'), { recursive: true });
  for (const name of ['install.mjs', 'git_hooks.mjs']) await writeFile(join(sdlc, 'scripts', name), await readFile(join(process.cwd(), 'scripts', name)));
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout and a runnable CLI.
  await mkdir(join(sdlc, 'dist'));
  await mkdir(join(sdlc, 'bin'));
  await writeFile(join(sdlc, 'bin/cli.js'), 'process.exitCode = 0;\n');
  return { parent, home: join(parent, 'home'), installer: join(sdlc, 'scripts/install.mjs') };
}

/** FIX-INSTALL-REPOSITORY, consumer side: a repository with a local identity on `branch`, with a baseline commit unless `commit` is false. */
async function createConsumer(
  layout: Layout,
  name: string,
  options: { readonly branch?: string; readonly commit?: boolean; readonly gitignore?: string | null } = {},
): Promise<string> {
  const root = join(layout.parent, name);
  await mkdir(root, { recursive: true });
  await git(root, ['init', '--quiet', `--initial-branch=${options.branch ?? 'main'}`]);
  for (const [key, value] of [['user.name', 'gitignore tests'], ['user.email', 'gitignore-tests@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) {
    await git(root, ['config', key, value]);
  }
  await writeFile(join(root, 'README.md'), 'consumer baseline\n');
  await writeFile(join(root, 'notes.txt'), 'baseline notes\n');
  const paths = ['README.md', 'notes.txt'];
  const gitignore = options.gitignore === undefined ? 'node_modules/\n*.log\n' : options.gitignore;
  if (gitignore !== null) {
    await writeFile(join(root, '.gitignore'), gitignore);
    paths.push('.gitignore');
  }
  if (options.commit !== false) {
    await git(root, ['add', '--', ...paths]);
    await git(root, ['commit', '--quiet', '-m', 'consumer baseline']);
  }
  return root;
}

async function install(layout: Layout, cwd: string, args: readonly string[] = []): Promise<Report> {
  const result = await run(process.execPath, [layout.installer, '--link-source', ...args], cwd, { HOME: layout.home });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as Report;
}

async function gitignoreBytes(root: string): Promise<string | null> {
  return existsSync(join(root, '.gitignore')) ? readFile(join(root, '.gitignore'), 'utf8') : null;
}

/** HEAD, every branch, the `.gitignore` bytes (or null when absent) and the porcelain status of a repository. */
async function snapshot(root: string): Promise<{ head: string | null; branches: string; gitignore: string | null; status: string }> {
  return {
    head: await gitOrNull(root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    branches: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
    gitignore: await gitignoreBytes(root),
    status: await git(root, ['status', '--porcelain=v1', '--untracked-files=all']),
  };
}

describe('WI-0140 install.mjs commits the .claude/.scratch/ ignore rule', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0140-10000000_TC-COMMIT-EXISTING
  it('WI-0140-10000000_TC-COMMIT-EXISTING appends the rule to an existing .gitignore and commits only .gitignore on main', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    const previous = await git(consumer, ['rev-parse', 'main']);
    const before = await readFile(join(consumer, '.gitignore'), 'utf8');
    await writeFile(join(consumer, 'notes.txt'), 'staged notes\n');
    await git(consumer, ['add', '--', 'notes.txt']);
    await writeFile(join(consumer, 'scratch.txt'), 'untracked scratch\n');

    const report = await install(layout, consumer);

    const tip = await git(consumer, ['rev-parse', 'main']);
    expect(report.gitignore).toEqual({ path: join(consumer, '.gitignore'), status: 'committed', commit: tip });
    expect(tip).not.toBe(previous);
    expect(await git(consumer, ['rev-parse', `${tip}^`])).toBe(previous);
    expect(await git(consumer, ['diff-tree', '--no-commit-id', '--name-status', '-r', tip])).toBe('M\t.gitignore');
    const expected = `${before}${RULE}\n`;
    expect((await run('git', ['-C', consumer, 'show', `${tip}:.gitignore`], consumer)).stdout).toBe(expected);
    expect(await readFile(join(consumer, '.gitignore'), 'utf8')).toBe(expected);
    expect(await git(consumer, ['diff', '--numstat', previous, tip, '--', '.gitignore'])).toBe('1\t0\t.gitignore');
    expect(await git(consumer, ['show', `${tip}:notes.txt`])).toBe('baseline notes');
    expect(await git(consumer, ['diff', '--cached', '--name-only'])).toBe('notes.txt');
    expect(await git(consumer, ['show', ':notes.txt'])).toBe('staged notes');
    expect(await readFile(join(consumer, 'notes.txt'), 'utf8')).toBe('staged notes\n');
    expect(await git(consumer, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('M  notes.txt\n?? scratch.txt');
    expect(await readFile(join(consumer, 'scratch.txt'), 'utf8')).toBe('untracked scratch\n');
  });

  // SDLC-TEST-CASE: WI-0140-10000000_TC-COMMIT-CREATE
  it('WI-0140-10000000_TC-COMMIT-CREATE creates .gitignore with the rule and commits it on master', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer', { branch: 'master', gitignore: null });
    const previous = await git(consumer, ['rev-parse', 'master']);

    const report = await install(layout, consumer);

    const tip = await git(consumer, ['rev-parse', 'master']);
    expect(report.gitignore).toEqual({ path: join(consumer, '.gitignore'), status: 'committed', commit: tip });
    expect(await git(consumer, ['rev-parse', `${tip}^`])).toBe(previous);
    expect(await git(consumer, ['diff-tree', '--no-commit-id', '--name-status', '-r', tip])).toBe('A\t.gitignore');
    expect((await run('git', ['-C', consumer, 'show', `${tip}:.gitignore`], consumer)).stdout).toBe(`${RULE}\n`);
    expect(await readFile(join(consumer, '.gitignore'), 'utf8')).toBe(`${RULE}\n`);
    expect(await git(consumer, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0140-10000000_TC-RERUN-PRESENT
  it('WI-0140-10000000_TC-RERUN-PRESENT reports the rule present on a second run and changes nothing', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    await writeFile(join(consumer, 'notes.txt'), 'staged notes\n');
    await git(consumer, ['add', '--', 'notes.txt']);
    await writeFile(join(consumer, 'scratch.txt'), 'untracked scratch\n');
    expect((await install(layout, consumer)).gitignore.status).toBe('committed');
    const first = await snapshot(consumer);

    const report = await install(layout, consumer);

    expect(report.gitignore).toEqual({ path: join(consumer, '.gitignore'), status: 'present' });
    expect(await snapshot(consumer)).toEqual(first);
  });

  // SDLC-TEST-CASE: WI-0140-10000000_TC-SDLC-PRESENT
  it('WI-0140-10000000_TC-SDLC-PRESENT is a no-op with the sdlc repository .gitignore on a context branch', async () => {
    const layout = await createLayout();
    const sdlcGitignore = await readFile(join(process.cwd(), '.gitignore'), 'utf8');
    const consumer = await createConsumer(layout, 'consumer', { gitignore: sdlcGitignore });
    await git(consumer, ['checkout', '--quiet', '-b', 'WI-0001-context-branch']);
    const before = await snapshot(consumer);

    const report = await install(layout, consumer);

    expect(report.gitignore).toEqual({ path: join(consumer, '.gitignore'), status: 'present' });
    expect(await snapshot(consumer)).toEqual(before);
    expect(before.gitignore).toBe(sdlcGitignore);
  });

  // SDLC-TEST-CASE: WI-0140-10000000_TC-REFUSE-BRANCH
  it('WI-0140-10000000_TC-REFUSE-BRANCH refuses on a branch other than main or master and still installs the hooks', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    await git(consumer, ['checkout', '--quiet', '-b', 'feature']);
    const before = await snapshot(consumer);

    const report = await install(layout, consumer, ['--hooks']);

    expect(report.gitignore.status).toBe('refused');
    expect(report.gitignore.path).toBe(join(consumer, '.gitignore'));
    expect(report.gitignore.reason).toContain('feature');
    expect(report.gitignore.commit).toBeUndefined();
    const hooksDirectory = join(consumer, '.git', 'hooks');
    expect([...report.hooks].sort()).toEqual(['pre-commit', 'pre-push', 'post-merge', 'post-checkout'].map((name) => join(hooksDirectory, name)).sort());
    expect(await readFile(join(hooksDirectory, 'pre-commit'), 'utf8')).toContain('# >>> sdlc managed hook >>>');
    expect(await snapshot(consumer)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0140-10000000_TC-REFUSE-DIRTY
  it('WI-0140-10000000_TC-REFUSE-DIRTY refuses when .gitignore has unstaged or staged changes', async () => {
    const layout = await createLayout();
    const unstaged = await createConsumer(layout, 'unstaged');
    await writeFile(join(unstaged, '.gitignore'), 'node_modules/\n*.log\ndist/\n');
    const staged = await createConsumer(layout, 'staged');
    await writeFile(join(staged, '.gitignore'), 'node_modules/\n*.log\ncoverage/\n');
    await git(staged, ['add', '--', '.gitignore']);

    for (const consumer of [unstaged, staged]) {
      const before = await snapshot(consumer);
      const report = await install(layout, consumer);
      expect(report.gitignore.status, consumer).toBe('refused');
      expect(report.gitignore.reason, consumer).toContain('.gitignore');
      expect(report.gitignore.commit, consumer).toBeUndefined();
      expect(await snapshot(consumer), consumer).toEqual(before);
    }
    expect((await run('git', ['-C', unstaged, 'status', '--porcelain=v1', '--untracked-files=all'], unstaged)).stdout).toBe(' M .gitignore\n');
    expect((await run('git', ['-C', staged, 'status', '--porcelain=v1', '--untracked-files=all'], staged)).stdout).toBe('M  .gitignore\n');
  });

  // SDLC-TEST-CASE: WI-0140-10000000_TC-REFUSE-COMMIT-FAILS
  it('WI-0140-10000000_TC-REFUSE-COMMIT-FAILS refuses and changes nothing when the commit cannot be made', async () => {
    const layout = await createLayout();
    const rejecting = await createConsumer(layout, 'rejecting');
    await writeFile(join(rejecting, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "fixture hook rejects every commit" >&2\nexit 1\n');
    await chmod(join(rejecting, '.git', 'hooks', 'pre-commit'), 0o755);
    const rejectingBefore = await snapshot(rejecting);

    const rejected = await install(layout, rejecting);

    expect(rejected.gitignore.status).toBe('refused');
    expect(rejected.gitignore.reason).toEqual(expect.any(String));
    expect(rejected.gitignore.reason).not.toBe('');
    expect(rejected.gitignore.commit).toBeUndefined();
    expect(await snapshot(rejecting)).toEqual(rejectingBefore);

    const unborn = await createConsumer(layout, 'unborn', { branch: 'master', commit: false, gitignore: null });
    const unbornBefore = await snapshot(unborn);
    expect(unbornBefore.head).toBeNull();

    const empty = await install(layout, unborn);

    expect(empty.gitignore.status).toBe('refused');
    expect(empty.gitignore.reason).toEqual(expect.any(String));
    expect(empty.gitignore.reason).not.toBe('');
    expect(await snapshot(unborn)).toEqual(unbornBefore);
    expect(existsSync(join(unborn, '.gitignore'))).toBe(false);
  });
});
