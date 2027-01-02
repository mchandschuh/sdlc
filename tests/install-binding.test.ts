import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';

// WI-0169: scripts/install.mjs binds a repository other than the sdlc repository to the installing
// checkout's version by committing `.sdlc/version.json` and six entry scripts, byte copies of
// scripts/repository-entry.mjs. Every fixture lives in a temporary directory with a temporary HOME;
// the sdlc checkout is a temporary copy holding stub sdlc scripts and a stub bin/cli.js.

const ENTRY_NAMES = [
  'launch.mjs',
  'sdlc-status.mjs',
  'sdlc-dispatch-watch.mjs',
  'sdlc-dispatch-preview.mjs',
  'sdlc-orchestrator-state.mjs',
  'sdlc-run-usage.mjs',
] as const;
const PIN = '.sdlc/version.json';
const BINDING_PATHS = [PIN, ...ENTRY_NAMES.map((name) => `.sdlc/scripts/${name}`)];
const VERSION = '1.4.2';
const createdParents: string[] = [];

afterEach(async () => {
  await Promise.all(createdParents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })));
});

interface Layout {
  readonly parent: string;
  readonly sdlc: string;
  readonly home: string;
  readonly log: string;
  readonly installer: string;
}

interface Result {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Binding {
  readonly status: string;
  readonly version?: string;
  readonly commit?: string;
  readonly reason?: string;
}

interface Report {
  readonly repositoryRoot: string;
  readonly hooks: string[];
  readonly agents: { readonly status: string };
  readonly binding: Binding;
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

const STUB_SCRIPT = [
  "import { appendFileSync } from 'node:fs';",
  'appendFileSync(process.env.SDLC_BINDING_TEST_LOG, JSON.stringify({ script: process.argv[1], args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");',
  'process.stdout.write(`stub:${process.argv[1]}\\n`);',
  "process.exitCode = Number(process.env.SDLC_BINDING_STUB_STATUS ?? '0');",
  '',
].join('\n');

/** The stub bin/cli.js: prints `version` for --version and exits with `status`, writing `stderr` first. */
async function writeCli(sdlc: string, options: { readonly version: string; readonly status?: number; readonly stderr?: string }): Promise<void> {
  await mkdir(join(sdlc, 'bin'), { recursive: true });
  await writeFile(join(sdlc, 'bin/cli.js'), [
    '#!/usr/bin/env node',
    options.stderr ? `process.stderr.write(${JSON.stringify(options.stderr)});` : '',
    `process.stdout.write(${JSON.stringify(`${options.version}\n`)});`,
    `process.exitCode = ${options.status ?? 0};`,
    '',
  ].join('\n'));
  await chmod(join(sdlc, 'bin/cli.js'), 0o755);
}

async function writePackage(sdlc: string, version: string | null): Promise<void> {
  const record: Record<string, string> = { name: 'sdlc', type: 'module' };
  if (version !== null) record.version = version;
  await writeFile(join(sdlc, 'package.json'), `${JSON.stringify(record, null, 2)}\n`);
}

/** FIX-SDLC-CHECKOUT: a temporary sdlc checkout with the real installer and entry script and stub sdlc scripts. */
async function createLayout(options: { readonly version?: string | null; readonly entry?: boolean } = {}): Promise<Layout> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-install-binding-')));
  createdParents.push(parent);
  const sdlc = join(parent, 'sdlc');
  await mkdir(join(sdlc, 'scripts'), { recursive: true });
  const sources = ['install.mjs', 'git_hooks.mjs', 'notice-template.md', ...(options.entry === false ? [] : ['repository-entry.mjs'])];
  for (const name of sources) await writeFile(join(sdlc, 'scripts', name), await readFile(join(process.cwd(), 'scripts', name)));
  await writePackage(sdlc, options.version === undefined ? VERSION : options.version);
  await mkdir(join(sdlc, '.claude/agents'), { recursive: true });
  await writeFile(join(sdlc, '.claude/agents/fixture-agent.md'), '---\nname: fixture-agent\ndescription: fixture\n---\nfixture\n');
  await writeCli(sdlc, { version: VERSION });
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout; an empty dist/ stands in for the build.
  await mkdir(join(sdlc, 'dist'));
  await mkdir(join(sdlc, '.claude/scripts'), { recursive: true });
  for (const name of ENTRY_NAMES) await writeFile(targetPath(sdlc, name), STUB_SCRIPT);
  // WI-0140: an sdlc checkout commits the .claude/.scratch/ ignore rule, so the installer leaves its .gitignore alone.
  await writeFile(join(sdlc, '.gitignore'), '.claude/.scratch/\n');
  return { parent, sdlc, home: join(parent, 'home'), log: join(parent, 'stub.log'), installer: join(sdlc, 'scripts/install.mjs') };
}

function targetPath(sdlc: string, name: string): string {
  return name === 'launch.mjs' ? join(sdlc, 'scripts', name) : join(sdlc, '.claude/scripts', name);
}

/** FIX-CONSUMER-REPOSITORY: a separate repository with a local identity, on `branch`, with a baseline commit unless `commit` is false. */
async function createConsumer(layout: Layout, name: string, options: { readonly branch?: string; readonly commit?: boolean } = {}): Promise<string> {
  const root = join(layout.parent, name);
  await mkdir(root, { recursive: true });
  await git(root, ['init', '--quiet', `--initial-branch=${options.branch ?? 'main'}`]);
  for (const [key, value] of [['user.name', 'binding tests'], ['user.email', 'binding-tests@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) {
    await git(root, ['config', key, value]);
  }
  await writeFile(join(root, 'README.md'), 'consumer baseline\n');
  await writeFile(join(root, 'notes.txt'), 'baseline notes\n');
  // WI-0140: a baseline .gitignore with the .claude/.scratch/ rule, so the installer makes no .gitignore commit.
  await writeFile(join(root, '.gitignore'), '.claude/.scratch/\n');
  if (options.commit !== false) {
    await git(root, ['add', '--', 'README.md', 'notes.txt', '.gitignore']);
    await git(root, ['commit', '--quiet', '-m', 'consumer baseline']);
  }
  return root;
}

async function install(layout: Layout, cwd: string, args: readonly string[] = [], installer = layout.installer): Promise<Report> {
  const result = await run(process.execPath, [installer, '--link-source', ...args], cwd, { HOME: layout.home });
  // The one line a run without a binding commit prints: the notice it left in the working tree has to be committed.
  expect(result.stderr.replace(/^sdlc: commit SDLC-NOTICE\.md, .*\n$/u, '')).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as Report;
}

async function runEntry(layout: Layout, root: string, name: string, cwd: string, env: NodeJS.ProcessEnv = {}): Promise<Result> {
  return run(process.execPath, [join(root, '.sdlc/scripts', name), 'one', '--two'], cwd, { HOME: layout.home, SDLC_BINDING_TEST_LOG: layout.log, ...env });
}

async function readLog(layout: Layout): Promise<Array<{ script: string; args: string[]; cwd: string }>> {
  const content = await readFile(layout.log, 'utf8').catch(() => '');
  return content.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { script: string; args: string[]; cwd: string });
}

async function readTree(directory: string, base = directory): Promise<Record<string, string>> {
  if (!existsSync(directory)) return {};
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, await readTree(path, base));
    else files[relative(base, path)] = await readFile(path, 'utf8');
  }
  return files;
}

/** HEAD, every branch, the `.sdlc/` bytes and the porcelain status of a repository. */
async function snapshot(root: string): Promise<{ head: string | null; branches: string; sdlc: Record<string, string>; status: string }> {
  return {
    head: await gitOrNull(root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    branches: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
    sdlc: await readTree(join(root, '.sdlc')),
    status: await git(root, ['status', '--porcelain=v1', '--untracked-files=all']),
  };
}

/** The porcelain status with the notice, which every run leaves in the working tree also when it cannot commit. */
function withNotice(status: string): string {
  return [...status.split('\n').filter(Boolean), '?? SDLC-NOTICE.md'].sort().join('\n');
}

function oneLine(stderr: string): string {
  const lines = stderr.split('\n').filter((line) => line !== '');
  expect(lines).toHaveLength(1);
  expect(stderr.endsWith('\n')).toBe(true);
  return lines[0]!;
}

describe('WI-0169 install.mjs binds a repository to an sdlc version', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0169-10000000_TC-BIND-COMMIT
  it('WI-0169-10000000_TC-BIND-COMMIT commits the version pin, the six entry scripts and the notice, and only them, on main', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    const previous = await git(consumer, ['rev-parse', 'main']);
    await writeFile(join(consumer, 'notes.txt'), 'staged notes\n');
    await git(consumer, ['add', '--', 'notes.txt']);
    await writeFile(join(consumer, 'scratch.txt'), 'untracked scratch\n');

    const report = await install(layout, consumer);

    const tip = await git(consumer, ['rev-parse', 'main']);
    expect(report.binding).toEqual({ status: 'committed', version: VERSION, commit: tip });
    expect(await git(consumer, ['rev-parse', `${tip}^`])).toBe(previous);
    expect((await git(consumer, ['diff-tree', '--no-commit-id', '--name-status', '-r', tip])).split('\n').sort())
      .toEqual([...BINDING_PATHS, 'SDLC-NOTICE.md'].map((path) => `A\t${path}`).sort());
    expect(JSON.parse(await git(consumer, ['show', `${tip}:${PIN}`]))).toEqual({ version: VERSION });
    const entry = await readFile(join(process.cwd(), 'scripts/repository-entry.mjs'), 'utf8');
    for (const name of ENTRY_NAMES) {
      const committed = (await run('git', ['-C', consumer, 'show', `${tip}:.sdlc/scripts/${name}`], consumer)).stdout;
      expect(committed, name).toBe(entry);
      expect(await readFile(join(consumer, '.sdlc/scripts', name), 'utf8'), name).toBe(entry);
    }
    for (const path of BINDING_PATHS) {
      const content = await readFile(join(consumer, path), 'utf8');
      expect(content, path).not.toContain(layout.parent);
      expect(content, path).not.toContain(layout.sdlc);
      expect(content, path).not.toContain(layout.home);
    }
    expect(await git(consumer, ['show', `${tip}:notes.txt`])).toBe('baseline notes');
    expect(await git(consumer, ['diff', '--cached', '--name-only'])).toBe('notes.txt');
    expect(await git(consumer, ['show', ':notes.txt'])).toBe('staged notes');
    expect(await git(consumer, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('M  notes.txt\n?? scratch.txt');
    expect(await readFile(join(consumer, 'scratch.txt'), 'utf8')).toBe('untracked scratch\n');
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-RERUN-AND-REBIND
  it('WI-0169-10000000_TC-RERUN-AND-REBIND changes nothing on a rerun and rebinds by committing only the pin', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    expect((await install(layout, consumer)).binding.status).toBe('committed');
    const bound = await snapshot(consumer);

    expect((await install(layout, consumer)).binding).toEqual({ status: 'unchanged', version: VERSION });
    expect(await snapshot(consumer)).toEqual(bound);

    await git(consumer, ['checkout', '--quiet', '-b', 'side']);
    const side = await snapshot(consumer);
    expect((await install(layout, consumer)).binding).toEqual({ status: 'unchanged', version: VERSION });
    expect(await snapshot(consumer)).toEqual(side);
    await git(consumer, ['checkout', '--quiet', 'main']);

    await writePackage(layout.sdlc, '1.5.0');
    const report = await install(layout, consumer);
    const tip = await git(consumer, ['rev-parse', 'main']);
    expect(report.binding).toEqual({ status: 'committed', version: '1.5.0', commit: tip });
    expect(await git(consumer, ['rev-parse', `${tip}^`])).toBe(bound.head);
    expect(await git(consumer, ['diff-tree', '--no-commit-id', '--name-status', '-r', tip])).toBe(`M\t${PIN}`);
    expect(JSON.parse(await readFile(join(consumer, PIN), 'utf8'))).toEqual({ version: '1.5.0' });
    expect(await git(consumer, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-ENTRY-RUNS-TARGET
  it('WI-0169-10000000_TC-ENTRY-RUNS-TARGET runs the sdlc script of its own name with the caller\'s arguments and exit status', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    expect((await install(layout, consumer)).binding.status).toBe('committed');
    const subdirectory = join(consumer, 'sub', 'dir');
    await mkdir(subdirectory, { recursive: true });

    for (const name of ENTRY_NAMES) {
      for (const status of [0, 3]) {
        await rm(layout.log, { force: true });
        const result = await runEntry(layout, consumer, name, subdirectory, { SDLC_BINDING_STUB_STATUS: String(status) });
        expect(result.code, `${name} ${status}`).toBe(status);
        expect(result.stdout, name).toContain(`stub:${targetPath(layout.sdlc, name)}`);
        expect(await readLog(layout), name).toEqual([{ script: targetPath(layout.sdlc, name), args: ['one', '--two'], cwd: subdirectory }]);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-ENTRY-VERSION-MISMATCH
  it('WI-0169-10000000_TC-ENTRY-VERSION-MISMATCH refuses when the checkout or its CLI reports another version', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    expect((await install(layout, consumer)).binding.status).toBe('committed');
    const names = ['launch.mjs', 'sdlc-status.mjs'];

    async function expectRefused(fragments: readonly string[]): Promise<void> {
      for (const name of names) {
        const result = await runEntry(layout, consumer, name, consumer);
        expect(result.code, name).toBe(1);
        expect(result.stdout, name).toBe('');
        const line = oneLine(result.stderr);
        for (const fragment of fragments) expect(line, name).toContain(fragment);
        expect(await readLog(layout), name).toEqual([]);
      }
    }

    await writePackage(layout.sdlc, '1.9.0');
    await expectRefused([VERSION, '1.9.0', 'install.mjs']);

    await writePackage(layout.sdlc, VERSION);
    await writeCli(layout.sdlc, { version: '2.0.0' });
    await expectRefused([VERSION, 'bin/cli.js', '2.0.0', 'install.mjs']);

    await writeCli(layout.sdlc, { version: VERSION, status: 2, stderr: 'cli failure\nsecond line\n' });
    await expectRefused([VERSION, 'bin/cli.js', 'install.mjs']);
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-ENTRY-UNRESOLVED
  it('WI-0169-10000000_TC-ENTRY-UNRESOLVED refuses when the sdlc checkout or the pin cannot be found', async () => {
    const layout = await createLayout();
    const consumer = await createConsumer(layout, 'consumer');
    expect((await install(layout, consumer)).binding.status).toBe('committed');

    const unlinked = await runEntry(layout, consumer, 'launch.mjs', consumer, { HOME: join(layout.parent, 'empty-home') });
    expect(unlinked.code).toBe(1);
    const linkLine = oneLine(unlinked.stderr);
    expect(linkLine).toContain('~/.claude/agents');
    expect(linkLine).toContain('install.mjs');
    expect(await readLog(layout)).toEqual([]);

    await rm(join(consumer, PIN));
    const unpinned = await runEntry(layout, consumer, 'launch.mjs', consumer);
    expect(unpinned.code).toBe(1);
    expect(oneLine(unpinned.stderr)).toContain(PIN);
    expect(await readLog(layout)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-SELF
  it('WI-0169-10000000_TC-SELF reports self and writes nothing in its own repository and its worktrees', async () => {
    const layout = await createLayout();
    await git(layout.sdlc, ['init', '--quiet', '--initial-branch=master']);
    for (const [key, value] of [['user.name', 'binding tests'], ['user.email', 'binding-tests@example.invalid'], ['commit.gpgsign', 'false']] as const) {
      await git(layout.sdlc, ['config', key, value]);
    }
    await git(layout.sdlc, ['add', '--', '.']);
    await git(layout.sdlc, ['commit', '--quiet', '-m', 'sdlc fixture']);
    const worktree = join(layout.parent, 'sdlc-worktree');
    await git(layout.sdlc, ['worktree', 'add', '--quiet', '-b', 'other', worktree]);
    const before = { main: await snapshot(layout.sdlc), worktree: await snapshot(worktree) };

    expect((await install(layout, layout.sdlc)).binding).toEqual({ status: 'self' });
    expect((await install(layout, worktree)).binding).toEqual({ status: 'self' });

    expect({ main: await snapshot(layout.sdlc), worktree: await snapshot(worktree) }).toEqual(before);
    expect(existsSync(join(layout.sdlc, '.sdlc'))).toBe(false);
    expect(existsSync(join(worktree, '.sdlc'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-REFUSE-BRANCH-OR-DIRTY
  it('WI-0169-10000000_TC-REFUSE-BRANCH-OR-DIRTY refuses on another branch or with an uncommitted pin change and still installs the hooks', async () => {
    const layout = await createLayout();
    const feature = await createConsumer(layout, 'feature', { branch: 'feature' });
    const featureBefore = await snapshot(feature);
    const hooked = await install(layout, feature, ['--hooks']);
    expect(hooked.binding.status).toBe('refused');
    expect(hooked.binding.reason).toContain('feature');
    const hooksDirectory = join(feature, await git(feature, ['rev-parse', '--git-path', 'hooks']));
    expect([...hooked.hooks].sort()).toEqual(['pre-commit', 'pre-push', 'post-merge', 'post-checkout'].map((name) => join(hooksDirectory, name)).sort());
    expect(await readFile(join(hooksDirectory, 'pre-commit'), 'utf8')).toContain('# >>> sdlc managed hook >>>');
    expect(await snapshot(feature)).toEqual({ ...featureBefore, status: withNotice(featureBefore.status) });

    const unstaged = await createConsumer(layout, 'unstaged');
    const staged = await createConsumer(layout, 'staged');
    for (const root of [unstaged, staged]) expect((await install(layout, root)).binding.status).toBe('committed');
    await writePackage(layout.sdlc, '1.5.0');
    await writeFile(join(unstaged, PIN), '{ "version": "local" }\n');
    await writeFile(join(staged, PIN), '{ "version": "staged" }\n');
    await git(staged, ['add', '--', PIN]);

    for (const root of [unstaged, staged]) {
      const before = await snapshot(root);
      const report = await install(layout, root);
      expect(report.binding.status, root).toBe('refused');
      expect(report.binding.reason, root).toContain(PIN);
      expect(await snapshot(root), root).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0169-10000000_TC-REFUSE-CANNOT-COMMIT
  it('WI-0169-10000000_TC-REFUSE-CANNOT-COMMIT refuses and leaves nothing behind when it cannot make the binding commit', async () => {
    const layout = await createLayout();
    const rejecting = await createConsumer(layout, 'rejecting');
    const hook = join(rejecting, await git(rejecting, ['rev-parse', '--git-path', 'hooks']), 'pre-commit');
    await mkdir(dirname(hook), { recursive: true });
    await writeFile(hook, '#!/bin/sh\necho "consumer hook rejects every commit" >&2\nexit 1\n');
    await chmod(hook, 0o755);
    await writeFile(join(rejecting, 'scratch.txt'), 'untracked scratch\n');
    const empty = await createConsumer(layout, 'empty', { branch: 'master', commit: false });

    const noVersion = await createLayout({ version: null });
    const noEntry = await createLayout({ entry: false });
    const runs: Array<{ readonly layout: Layout; readonly root: string }> = [
      { layout, root: rejecting },
      { layout, root: empty },
      { layout: noVersion, root: await createConsumer(noVersion, 'consumer') },
      { layout: noEntry, root: await createConsumer(noEntry, 'consumer') },
    ];

    for (const { layout: checkout, root } of runs) {
      const before = await snapshot(root);
      const report = await install(checkout, root);
      expect(report.binding.status, root).toBe('refused');
      expect(typeof report.binding.reason, root).toBe('string');
      expect(report.binding.reason!.length, root).toBeGreaterThan(0);
      expect(await snapshot(root), root).toEqual({ ...before, status: withNotice(before.status) });
      for (const path of BINDING_PATHS) expect(existsSync(join(root, path)), `${root} ${path}`).toBe(false);
      expect(existsSync(join(root, '.sdlc')), root).toBe(false);
    }
  });
});
