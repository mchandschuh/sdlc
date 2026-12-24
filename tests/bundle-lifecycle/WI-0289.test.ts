import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readdir, readlink, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBundle as installFixture } from '../../src/core/bundle-install.js';
import { main } from '../../src/cli/main.js';
import { pruneBundles } from '../../src/core/bundle-prune.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { bundleMembers, gunzipArchive, overwriteFile, readTarGz, writeTarGz, type TarMember } from '../support/bundle-archive.js';
import {
  commandEnvironment, entriesOf, makeTreeWritable, packageRoot, removeTemporaryDirectories, sha256, snapshotTree, temporaryDirectory, treeDifferences, writeFixtureBundle,
  type ChildRun, type CliRun, type Environment, type FixtureBundle,
} from '../support/bundle-install.js';
import { commitFiles, createRepository, git } from '../support/repository-registry.js';
import {
  bindingDocument, copyShim, currentDocument, installBundle as installStub, runShim, snapshot, stubOutput, writeCurrent, writeRegistry,
} from '../support/sdlc-shim.js';

// WI-0289: `sdlc bundle prune`, `sdlc uninstall`, `sdlc bundle pack` and the archive form of `sdlc bundle install`. Every
// fixture is a temporary home, repository, PATH directory or archive that the test writes; every command runs with its own
// temporary HOME and SDLC_HOME and no SDLC_CONFIG, and the real ~/.sdlc, ~/.claude and this checkout's .docs data are never
// read or written. The archives that exercise the member rules are written by the tar writer of tests/support/bundle-archive.ts,
// which does not import the code under test.

vi.setConfig({ testTimeout: 120_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaryDirectories();
});

const INSTALL_SCHEMA_PATH = 'sdlc-cli-bundle-install/v1/sdlc-cli-bundle-install.schema.json';
const PRUNE_SCHEMA_PATH = 'sdlc-cli-bundle-prune/v1/sdlc-cli-bundle-prune.schema.json';
const PACK_SCHEMA_PATH = 'sdlc-cli-bundle-pack/v1/sdlc-cli-bundle-pack.schema.json';
const UNINSTALL_SCHEMA_PATH = 'sdlc-cli-uninstall/v1/sdlc-cli-uninstall.schema.json';
const HOOKS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'] as const;
const START = '# >>> sdlc managed hook >>>';
const END = '# <<< sdlc managed hook <<<';

export interface CliOptions {
  /** The PATH of the run; the process's PATH when absent. */
  readonly path?: string;
  /** The working directory of the run; the temporary HOME when absent. */
  readonly cwd?: string;
}

/** Run the CLI in this process like `runCli` of tests/support/bundle-install.ts, with a PATH and a working directory of the test's choosing. */
export async function runSdlc(args: readonly string[], environment: Environment, options: CliOptions = {}): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const wanted = { ...commandEnvironment(environment), ...(options.path !== undefined ? { PATH: options.path } : {}) };
  const saved = new Map<string, string | undefined>();
  for (const name of new Set([...Object.keys(process.env), ...Object.keys(wanted)])) saved.set(name, process.env[name]);
  const originalLog = console.log;
  const originalError = console.error;
  const originalCwd = process.cwd();
  try {
    for (const name of saved.keys()) {
      const value = wanted[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.chdir(options.cwd ?? environment.home);
    console.log = (...values: unknown[]) => { stdout.push(values.map(String).join(' ')); };
    console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(' ')); };
    const code = await main([...args]);
    return { code, stdout, stderr };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalCwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const MAIN_URL = pathToFileURL(join(packageRoot, 'src', 'cli', 'main.ts')).href;
const LOADER_URL = pathToFileURL(join(packageRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

/** Start the CLI in a separate process (it loads the TypeScript sources) and return the promise of its end. */
export function startSdlcChild(args: readonly string[], environment: Environment): Promise<ChildRun> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(commandEnvironment(environment))) if (value !== undefined) env[name] = value;
  const script = `const { main } = await import(${JSON.stringify(MAIN_URL)}); process.exitCode = await main(process.argv.slice(1));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', LOADER_URL, '--input-type=module', '--eval', script, ...args], { cwd: environment.home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

interface Sandbox {
  readonly parent: string;
  /** The temporary HOME, which holds the registry in `.sdlc`. */
  readonly userHome: string;
  /** SDLC_HOME. */
  readonly sdlcHome: string;
  readonly environment: Environment;
}

async function sandbox(): Promise<Sandbox> {
  const parent = await temporaryDirectory('sdlc-wi0289-');
  const userHome = join(parent, 'home');
  await mkdir(userHome);
  const sdlcHome = join(parent, 'sdlc-home');
  return { parent, userHome, sdlcHome, environment: { home: userHome, sdlcHome } };
}

/** Install the fixture bundle of `variant` into the home of the sandbox with the production install function. */
async function install(box: Sandbox, variant: string): Promise<FixtureBundle> {
  const bundle = await writeFixtureBundle(join(box.parent, `source-${variant}`), { variant, home: box.sdlcHome });
  await installFixture(bundle.directory, { home: box.sdlcHome });
  return bundle;
}

async function setAge(box: Sandbox, id: string, seconds: number): Promise<void> {
  const time = new Date(1_700_000_000_000 + seconds * 1000);
  await utimes(join(box.sdlcHome, id), time, time);
}

function bindingText(bundle: Pick<FixtureBundle, 'id' | 'version' | 'manifest'>): string {
  return `${JSON.stringify(bindingDocument({ id: bundle.id, version: bundle.version, hash: bundle.manifest.hash as string }), null, 2)}\n`;
}

/** Commit `.sdlc/binding.json` naming the bundle into the checkout at `root` (the branch it has checked out). */
async function commitBinding(root: string, bundle: Pick<FixtureBundle, 'id' | 'version' | 'manifest'>): Promise<void> {
  await commitFiles(root, { '.sdlc/binding.json': bindingText(bundle) }, `bind ${bundle.id}`);
}

const REPOSITORY_ID = '0123456789abcdef0123456789abcdef';

interface ReportedBundle { id: string; action: string; reason: string }
interface PruneReport { schema: string; home: string; dryRun: boolean; keep: number; bundles: ReportedBundle[] }

function reportOf(run: { stdout: string[] }): PruneReport {
  return JSON.parse(run.stdout.join('\n')) as PruneReport;
}

function byId(report: PruneReport): Record<string, { action: string; reason: string }> {
  return Object.fromEntries(report.bundles.map((entry) => [entry.id, { action: entry.action, reason: entry.reason }]));
}

async function installedIds(home: string): Promise<string[]> {
  return (await entriesOf(home)).filter((name) => /^[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{12}$/u.test(name));
}

/** Exactly one non-empty line on standard error, nothing on standard output, exit status 1. */
function expectRefused(run: { code: number; stdout: string[]; stderr: string[] }): void {
  expect(run.code).toBe(1);
  expect(run.stdout).toEqual([]);
  expect(run.stderr).toHaveLength(1);
  expect(run.stderr[0]).not.toBe('');
  expect(run.stderr[0]).not.toContain('\n');
}

describe('bundle prune (WI-0289)', () => {
  // SDLC-TEST-CASE: WI-0289-10000000_TC-PRUNE-DRY-RUN
  it('WI-0289-10000000_TC-PRUNE-DRY-RUN reports what it would remove without --yes and changes nothing', async () => {
    const box = await sandbox();
    const bundles = [await install(box, 'a'), await install(box, 'b'), await install(box, 'c'), await install(box, 'd')];
    for (const [index, bundle] of bundles.entries()) await setAge(box, bundle.id, index * 1000);
    const current = bundles[3]!;
    await writeCurrent(box.sdlcHome, currentDocument(current.id));
    const before = await snapshotTree(box.sdlcHome);

    const json = await runSdlc(['bundle', 'prune', '--keep', '0', '--json'], box.environment);
    expect(json.stderr).toEqual([]);
    expect(json.code).toBe(0);
    const report = reportOf(json);
    expect(report).toMatchObject({ schema: 'https://schemas.handschuh.dev/sdlc/cli-bundle-prune/v1', home: box.sdlcHome, dryRun: true, keep: 0 });
    expect(report.bundles.map((entry) => entry.id).sort()).toEqual(bundles.map((bundle) => bundle.id).sort());
    expect(byId(report)[current.id]).toEqual({ action: 'keep', reason: 'current' });
    for (const bundle of bundles.slice(0, 3)) expect(byId(report)[bundle.id]).toEqual({ action: 'remove', reason: 'unreferenced' });

    const human = await runSdlc(['bundle', 'prune', '--keep', '0'], box.environment);
    expect(human.code).toBe(0);
    expect(human.stderr).toEqual([]);
    expect(human.stdout).toHaveLength(4);
    expect([...human.stdout].sort()).toEqual(report.bundles.map((entry) => `${entry.action} ${entry.id} ${entry.reason}`).sort());

    const defaults = await runSdlc(['bundle', 'prune', '--json'], box.environment);
    expect(reportOf(defaults).keep).toBe(2);
    expect(reportOf(defaults).bundles.filter((entry) => entry.action === 'remove')).toHaveLength(1);

    expect(await snapshotTree(box.sdlcHome)).toEqual(before);
    for (const bundle of bundles) expect((await lstat(join(box.sdlcHome, bundle.id))).isDirectory()).toBe(true);
    expect(await entriesOf(join(box.sdlcHome, '.staging'))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-PRUNE-SELECTION
  it('WI-0289-10000000_TC-PRUNE-SELECTION keeps the current, every referenced and the newest unreferenced bundle with --yes and removes the rest', async () => {
    const box = await sandbox();
    const variants = ['current', 'head', 'primary', 'worktree', 'u1', 'u2', 'u3'];
    const made = new Map<string, FixtureBundle>();
    for (const variant of variants) made.set(variant, await install(box, variant));
    const id = (variant: string): string => made.get(variant)!.id;

    // The repository: its primary branch names `primary`, the checked-out feature branch `head`, a linked worktree `worktree`.
    const repository = await createRepository(box.parent, 'repository');
    await commitBinding(repository, made.get('primary')!);
    await git(repository, ['checkout', '--quiet', '-b', 'feature']);
    await commitBinding(repository, made.get('head')!);
    const worktree = join(box.parent, 'repository-worktree');
    await git(repository, ['worktree', 'add', '--quiet', '-b', 'third', worktree, 'master']);
    await commitBinding(worktree, made.get('worktree')!);
    await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repository] });
    await writeCurrent(box.sdlcHome, currentDocument(id('current')));

    // Ages: the unreferenced bundles in id order are newest, middle, oldest, so that neither id order nor reverse id order selects the right one.
    const unreferenced = ['u1', 'u2', 'u3'].map((variant) => id(variant)).sort();
    await setAge(box, unreferenced[0]!, 5000);
    await setAge(box, unreferenced[1]!, 3000);
    await setAge(box, unreferenced[2]!, 1000);
    for (const [index, variant] of ['current', 'head', 'primary', 'worktree'].entries()) await setAge(box, id(variant), 100 + index);
    const before = await snapshotTree(box.sdlcHome);

    const run = await runSdlc(['bundle', 'prune', '--yes', '--keep', '1', '--json'], box.environment);
    expect(run.stderr).toEqual([]);
    expect(run.code).toBe(0);
    const report = reportOf(run);
    expect(report.dryRun).toBe(false);
    expect(byId(report)).toEqual({
      [id('current')]: { action: 'keep', reason: 'current' },
      [id('head')]: { action: 'keep', reason: 'referenced' },
      [id('primary')]: { action: 'keep', reason: 'referenced' },
      [id('worktree')]: { action: 'keep', reason: 'referenced' },
      [unreferenced[0]!]: { action: 'keep', reason: 'newest-unreferenced' },
      [unreferenced[1]!]: { action: 'remove', reason: 'unreferenced' },
      [unreferenced[2]!]: { action: 'remove', reason: 'unreferenced' },
    });
    const remaining = await installedIds(box.sdlcHome);
    expect(remaining).toEqual([id('current'), id('head'), id('primary'), id('worktree'), unreferenced[0]!].sort());
    const after = await snapshotTree(box.sdlcHome);
    for (const kept of remaining) {
      const prefix = (path: string): boolean => path === kept || path.startsWith(`${kept}/`);
      expect(Object.fromEntries(Object.entries(after).filter(([path]) => prefix(path)))).toEqual(Object.fromEntries(Object.entries(before).filter(([path]) => prefix(path))));
    }
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-PRUNE-RECHECK
  it('WI-0289-10000000_TC-PRUNE-RECHECK keeps a bundle that a repository references after the removal list was made', async () => {
    const box = await sandbox();
    const first = await install(box, 'first');
    const second = await install(box, 'second');
    const byIdMap = new Map([[first.id, first], [second.id, second]]);
    const repository = await createRepository(box.parent, 'repository');
    await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repository] });
    const before = await snapshotTree(box.sdlcHome);
    const called: string[] = [];

    const result = await pruneBundles({
      home: box.sdlcHome,
      homeDirectory: box.userHome,
      yes: true,
      keep: 0,
      beforeRemove: async (id) => {
        called.push(id);
        // The first bundle on the removal list comes to be referenced after the list was made.
        if (called.length === 1) await commitBinding(repository, byIdMap.get(id)!);
      },
    });

    const late = called[0]!;
    const other = [first.id, second.id].find((id) => id !== late)!;
    expect(called).toHaveLength(2);
    expect(result.bundles.find((entry) => entry.id === late)).toEqual({ id: late, action: 'keep', reason: 'referenced' });
    expect(result.bundles.find((entry) => entry.id === other)).toEqual({ id: other, action: 'remove', reason: 'unreferenced' });
    expect(await installedIds(box.sdlcHome)).toEqual([late]);
    const after = await snapshotTree(box.sdlcHome);
    expect(Object.fromEntries(Object.entries(after).filter(([path]) => path === late || path.startsWith(`${late}/`)))).toEqual(
      Object.fromEntries(Object.entries(before).filter(([path]) => path === late || path.startsWith(`${late}/`))),
    );
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-PRUNE-CONCURRENT
  it('WI-0289-10000000_TC-PRUNE-CONCURRENT starts the shim in a bound repository all through prune --yes and the bound bundle survives', async () => {
    const box = await sandbox();
    const bound = await installStub(box.sdlcHome, { variant: 'bound' });
    const others = [];
    for (let index = 0; index < 10; index += 1) others.push(await installStub(box.sdlcHome, { variant: `other-${index}` }));
    const repository = await createRepository(box.parent, 'bound-repository');
    await commitFiles(repository, { '.sdlc/binding.json': `${JSON.stringify(bindingDocument(bound), null, 2)}\n` }, 'bind');
    await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repository] });
    const shim = await copyShim(join(box.parent, 'shim'));
    const boundBefore = await snapshot(bound.directory);

    let finished = false;
    const prune = startSdlcChild(['bundle', 'prune', '--yes', '--keep', '0'], box.environment).finally(() => { finished = true; });
    const runs = [];
    let duringPrune = 0;
    do {
      runs.push(await runShim(shim, { cwd: repository, userHome: box.userHome, sdlcHome: box.sdlcHome }));
      if (!finished) duringPrune += 1;
    } while (!finished);
    const pruned = await prune;

    expect(pruned.stderr).toBe('');
    expect(pruned.code).toBe(0);
    // At least one start ended while the prune child was still running.
    expect(duringPrune).toBeGreaterThanOrEqual(1);
    for (const run of runs) {
      expect(run.stderr).toBe('');
      expect(run.code).toBe(0);
      expect(stubOutput(run).id).toBe(bound.id);
    }
    expect(await installedIds(box.sdlcHome)).toEqual([bound.id]);
    expect(await snapshot(bound.directory)).toEqual(boundBefore);
    const manifest = JSON.parse(await readFile(join(bound.directory, 'bundle.json'), 'utf8')) as { id: string };
    expect(manifest.id).toBe(bound.id);
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-PRUNE-REFUSALS
  it('WI-0289-10000000_TC-PRUNE-REFUSALS refuses and removes nothing when it cannot tell what is referenced', async () => {
    const cases: { readonly label: string; readonly args: string[]; readonly prepare?: (box: Sandbox) => Promise<void> }[] = [
      { label: 'negative keep', args: ['--keep', '-1'] },
      { label: 'keep that is not a number', args: ['--keep', 'two'] },
      { label: 'keep that is not an integer', args: ['--keep', '1.5'] },
      { label: 'registry that is not JSON', args: [], prepare: async (box) => { await writeRegistry(box.userHome, '{not json'); } },
      { label: 'registry that is not sdlc-registry/v1', args: [], prepare: async (box) => { await writeRegistry(box.userHome, '{"schema":"https://schemas.handschuh.dev/sdlc/registry/v1","repositories":{"x":{"roots":["/a"]}}}'); } },
      { label: 'current.json that is not sdlc-current/v1', args: [], prepare: async (box) => { await writeCurrent(box.sdlcHome, { schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: 'not-an-id' }); } },
      { label: 'current.json that is not JSON', args: [], prepare: async (box) => { await writeCurrent(box.sdlcHome, 'nope'); } },
      {
        label: 'binding at HEAD that is not a valid binding',
        args: [],
        prepare: async (box) => {
          const repository = await createRepository(box.parent, 'repository');
          await commitFiles(repository, { '.sdlc/binding.json': '{"schema":"https://schemas.handschuh.dev/sdlc/binding/v1"}\n' }, 'broken binding');
          await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repository] });
        },
      },
    ];
    for (const refusal of cases) {
      const box = await sandbox();
      await install(box, 'x');
      await install(box, 'y');
      await refusal.prepare?.(box);
      const before = await snapshotTree(box.sdlcHome);
      const run = await runSdlc(['bundle', 'prune', '--yes', ...refusal.args], box.environment);
      expect(run.code, refusal.label).toBe(1);
      expect(run.stdout, refusal.label).toEqual([]);
      expect(run.stderr, refusal.label).toHaveLength(1);
      expect(run.stderr[0], refusal.label).not.toBe('');
      expect(await snapshotTree(box.sdlcHome), refusal.label).toEqual(before);
      expect(await installedIds(box.sdlcHome), refusal.label).toHaveLength(2);
    }
  });
});

/** The text of the shim block that scripts/install.mjs writes, written here by the test. */
function shimBlock(name: string): string {
  const failClosed = name === 'pre-commit' || name === 'pre-push';
  return [
    START,
    'if [ -f .sdlc/binding.json ]; then',
    '  if [ -f "${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs" ]; then',
    ...(failClosed
      ? [`    node "\${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs" hook ${name} "$@"`, '    sdlc_status=$?', '    if [ "$sdlc_status" -ne 0 ]; then exit "$sdlc_status"; fi']
      : [`    node "\${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs" hook ${name} "$@" || :`]),
    '  else',
    `    echo "sdlc: the shim does not exist" >&2`,
    ...(failClosed ? ['    exit 1'] : []),
    '  fi',
    ...(name === 'pre-push' ? ['else', '  IFS= read -r _ && cat >/dev/null', '  :'] : []),
    'fi',
    END,
  ].join('\n');
}

/** The block the sdlc repository's own hooks carry: it calls a dispatcher script by absolute path, not the shim. */
function dispatchingBlock(name: string): string {
  return [START, `node "/opt/sdlc/scripts/git_hooks.mjs" dispatch "${name}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', END].join('\n');
}

function hookWithUserLines(name: string, block: string): string {
  return ['#!/bin/sh', `echo user-before-${name}`, '', block, '', `echo user-after-${name}`, 'exit 0', ''].join('\n');
}

function withoutBlock(content: string): string {
  const lines = content.split('\n');
  const start = lines.indexOf(START);
  const end = lines.indexOf(END);
  return [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
}

async function writeHook(root: string, name: string, content: string): Promise<string> {
  const path = join(root, '.git', 'hooks', name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  await chmod(path, 0o755);
  return path;
}

async function fileExists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

describe('uninstall (WI-0289)', () => {
  // SDLC-TEST-CASE: WI-0289-10000000_TC-UNINSTALL-REMOVES
  it('WI-0289-10000000_TC-UNINSTALL-REMOVES removes the PATH link into the home, the shim blocks and the registry, and with --purge the bundles', async () => {
    const box = await sandbox();
    const first = await install(box, 'a');
    const second = await install(box, 'b');
    await mkdir(join(box.sdlcHome, 'bin'), { recursive: true });
    await writeFile(join(box.sdlcHome, 'bin', 'sdlc'), '#!/bin/sh\n');
    const repositories = [await createRepository(box.parent, 'repo-one'), await createRepository(box.parent, 'repo-two')];
    const hookPaths: string[] = [];
    for (const repository of repositories) {
      for (const name of HOOKS) hookPaths.push(await writeHook(repository, name, hookWithUserLines(name, shimBlock(name))));
    }
    // One hook of the first repository holds nothing but the block.
    const blockOnly = await writeHook(repositories[0]!, 'post-checkout', `#!/bin/sh\n\n${shimBlock('post-checkout')}\n`);
    const registerBoth = async (): Promise<void> => { await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repositories[0]!], ['f'.repeat(32)]: [repositories[1]!] }); };
    await registerBoth();
    const pathDirectories = [join(box.parent, 'bin-one'), join(box.parent, 'bin-two')];
    const linkAgain = async (): Promise<void> => {
      for (const directory of pathDirectories) {
        await mkdir(directory, { recursive: true });
        await symlink(join(box.sdlcHome, 'bin', 'sdlc'), join(directory, 'sdlc'));
      }
    };
    await linkAgain();
    const path = [...pathDirectories, process.env.PATH ?? ''].join(':');
    const registryPath = join(box.userHome, '.sdlc', 'registry.json');

    const run = await runSdlc(['uninstall', '--json'], box.environment, { path });
    expect(run.stderr).toEqual([]);
    expect(run.code).toBe(0);
    const report = JSON.parse(run.stdout.join('\n')) as { pathLinks: string[]; hooks: { path: string; result: string }[]; registry: string[]; bundles: string[]; purge: boolean };
    expect(report.purge).toBe(false);
    expect(report.pathLinks.sort()).toEqual(pathDirectories.map((directory) => join(directory, 'sdlc')).sort());
    expect(report.registry).toEqual([registryPath]);
    expect(report.bundles).toEqual([]);
    for (const directory of pathDirectories) expect(await fileExists(join(directory, 'sdlc'))).toBe(false);
    expect(await fileExists(registryPath)).toBe(false);
    for (const hookPath of hookPaths) {
      if (hookPath === blockOnly) expect(await fileExists(hookPath)).toBe(false);
      else {
        const content = await readFile(hookPath, 'utf8');
        expect(content).not.toContain(START);
        const name = hookPath.split('/').at(-1)!;
        expect(content).toBe(withoutBlock(hookWithUserLines(name, shimBlock(name))));
        expect(content).toContain(`echo user-before-${name}`);
        expect(content).toContain(`echo user-after-${name}`);
      }
    }
    expect(report.hooks.map((entry) => entry.path).sort()).toEqual([...hookPaths].sort());
    expect(await installedIds(box.sdlcHome)).toEqual([first.id, second.id].sort());

    // Put the registry and the links back and purge.
    await registerBoth();
    await linkAgain();
    const purged = await runSdlc(['uninstall', '--purge'], box.environment, { path });
    expect(purged.stderr).toEqual([]);
    expect(purged.code).toBe(0);
    expect(purged.stdout.length).toBeGreaterThan(0);
    expect(await installedIds(box.sdlcHome)).toEqual([]);
    for (const directory of pathDirectories) expect(await fileExists(join(directory, 'sdlc'))).toBe(false);
    expect(await fileExists(registryPath)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-UNINSTALL-KEEPS
  it('WI-0289-10000000_TC-UNINSTALL-KEEPS never touches a regular file at the PATH location, a link elsewhere, user hook lines or a committed binding', async () => {
    const box = await sandbox();
    const bundle = await install(box, 'a');
    const bound = await createRepository(box.parent, 'bound');
    await commitFiles(bound, { '.sdlc/binding.json': bindingText(bundle), 'src/tracked.txt': 'tracked\n' }, 'bind');
    const boundHook = await writeHook(bound, 'pre-commit', hookWithUserLines('pre-commit', shimBlock('pre-commit')));
    const dispatching = await createRepository(box.parent, 'dispatching');
    const dispatchingHooks: string[] = [];
    for (const name of HOOKS) dispatchingHooks.push(await writeHook(dispatching, name, hookWithUserLines(name, dispatchingBlock(name))));
    await writeRegistry(box.userHome, { [REPOSITORY_ID]: [bound], ['e'.repeat(32)]: [dispatching] });

    const regularDirectory = join(box.parent, 'bin-regular');
    const linkDirectory = join(box.parent, 'bin-link');
    await mkdir(regularDirectory);
    await mkdir(linkDirectory);
    await writeFile(join(regularDirectory, 'sdlc'), '#!/bin/sh\necho mine\n');
    await chmod(join(regularDirectory, 'sdlc'), 0o755);
    const outside = join(box.parent, 'elsewhere.txt');
    await writeFile(outside, 'not in the home\n');
    await symlink(outside, join(linkDirectory, 'sdlc'));
    const path = [regularDirectory, linkDirectory, process.env.PATH ?? ''].join(':');

    const evidence = async (): Promise<Record<string, string>> => ({
      regular: `${(await stat(join(regularDirectory, 'sdlc'))).mode} ${await readFile(join(regularDirectory, 'sdlc'), 'utf8')}`,
      link: await readlink(join(linkDirectory, 'sdlc')),
      outside: await readFile(outside, 'utf8'),
      head: (await git(bound, ['rev-parse', 'HEAD'])).trim(),
      headBinding: await git(bound, ['show', 'HEAD:.sdlc/binding.json']),
      index: await git(bound, ['ls-files', '--stage', '--', '.sdlc/binding.json', 'src/tracked.txt']),
      workingBinding: await readFile(join(bound, '.sdlc', 'binding.json'), 'utf8'),
      tracked: await readFile(join(bound, 'src', 'tracked.txt'), 'utf8'),
      status: await git(bound, ['status', '--porcelain']),
      dispatching: (await Promise.all(dispatchingHooks.map((hook) => readFile(hook, 'utf8')))).join('\n--\n'),
      otherFiles: (await readdir(bound)).sort().join(','),
    });
    const before = await evidence();
    const hookBefore = await readFile(boundHook, 'utf8');
    expect(before.status).toBe('');

    const run = await runSdlc(['uninstall', '--purge'], box.environment, { path });
    expect(run.stderr).toEqual([]);
    expect(run.code).toBe(0);
    expect(await evidence()).toEqual(before);
    expect(await readFile(boundHook, 'utf8')).toBe(withoutBlock(hookBefore));
    expect(await readFile(boundHook, 'utf8')).toContain('echo user-before-pre-commit');
    expect((await stat(boundHook)).mode & 0o777).toBe(0o755);
    expect(await installedIds(box.sdlcHome)).toEqual([]);
    expect(await fileExists(join(box.userHome, '.sdlc', 'registry.json'))).toBe(false);
  });
});

describe('bundle pack and the archive install (WI-0289)', () => {
  async function pack(box: Sandbox, bundle: FixtureBundle, name = 'bundle.tar.gz'): Promise<{ archive: string; bytes: Buffer; hash: string }> {
    const archive = join(box.parent, name);
    const run = await runSdlc(['bundle', 'pack', '--id', bundle.id, '--out', archive, '--json'], box.environment);
    expect(run.stderr).toEqual([]);
    expect(run.code).toBe(0);
    const bytes = await readFile(archive);
    return { archive, bytes, hash: sha256(bytes) };
  }

  async function installArchive(box: Sandbox, archive: string, extra: readonly string[]): ReturnType<typeof runSdlc> {
    return runSdlc(['bundle', 'install', '--archive', archive, ...extra], box.environment);
  }

  function isSafeName(name: string): boolean {
    return name.length > 0 && !name.startsWith('/') && !name.split('/').some((part) => part === '..' || part === '.' || part === '');
  }

  // SDLC-TEST-CASE: WI-0289-10000000_TC-PACK
  it('WI-0289-10000000_TC-PACK writes a safe archive of an installed bundle and refuses an unknown or altered one', async () => {
    const box = await sandbox();
    const bundle = await install(box, 'a');
    const outsideBytes = await readFile(bundle.outsideFile);
    const installed = join(box.sdlcHome, bundle.id);
    const archive = join(box.parent, 'out', 'bundle.tar.gz');
    await mkdir(dirname(archive));

    const run = await runSdlc(['bundle', 'pack', '--id', bundle.id, '--out', archive, '--json'], box.environment);
    expect(run.stderr).toEqual([]);
    expect(run.code).toBe(0);
    const report = JSON.parse(run.stdout.join('\n')) as { schema: string; id: string; archive: string; sizeBytes: number; sha256: string };
    const bytes = await readFile(archive);
    expect(report).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/cli-bundle-pack/v1', id: bundle.id, archive, sizeBytes: bytes.length, sha256: sha256(bytes) });

    const members = readTarGz(bytes);
    for (const member of members) {
      expect(['file', 'directory'], member.name).toContain(member.type);
      expect(isSafeName(member.name), member.name).toBe(true);
    }
    const files = new Map(members.filter((member) => member.type === 'file').map((member) => [member.name, member.content!]));
    expect(files.has('bundle.json')).toBe(true);
    // The archive is portable (WI-0355): each listed file has the bytes of its sha256 and bundle.json says so.
    for (const entry of bundle.manifest.files) {
      expect(sha256(files.get(entry.path)!), entry.path).toBe(entry.sha256);
    }
    const installedManifest = JSON.parse(await readFile(join(installed, 'bundle.json'), 'utf8')) as FixtureBundle['manifest'];
    expect(JSON.parse(files.get('bundle.json')!.toString('utf8'))).toEqual({ ...installedManifest, portable: true, files: installedManifest.files.map((file) => ({ ...file, installedSha256: file.sha256 })) });
    expect(files.get('node_modules/pkg/index.js')).toEqual(await readFile(join(installed, 'node_modules', 'pkg', 'index.js')));
    expect(members.some((member) => member.name.startsWith('node_modules/outside-link') || member.name === 'node_modules/.bin/pkg')).toBe(false);
    expect(gunzipArchive(bytes).indexOf(outsideBytes)).toBe(-1);
    expect((files.size + members.filter((member) => member.type === 'directory').length)).toBe(members.length);

    // The default output is `<id>.tar.gz` in the working directory.
    const defaults = await runSdlc(['bundle', 'pack', '--id', bundle.id], box.environment);
    expect(defaults.code).toBe(0);
    expect(defaults.stdout).toEqual([`packed ${bundle.id} ${join(box.userHome, `${bundle.id}.tar.gz`)} ${sha256(await readFile(join(box.userHome, `${bundle.id}.tar.gz`)))}`]);

    // An id that is not installed, a malformed id and an installed bundle with an altered listed file write no archive.
    const unknown = join(box.parent, 'unknown.tar.gz');
    expectRefused(await runSdlc(['bundle', 'pack', '--id', '0.1.0-ffffffffffff', '--out', unknown], box.environment));
    expectRefused(await runSdlc(['bundle', 'pack', '--id', '../escape', '--out', unknown], box.environment));
    const altered = await install(box, 'b');
    await makeTreeWritable(join(box.sdlcHome, altered.id));
    await overwriteFile(join(box.sdlcHome, altered.id, 'SKILL.md'), 'tampered\n');
    const refused = join(box.parent, 'altered.tar.gz');
    const alteredRun = await runSdlc(['bundle', 'pack', '--id', altered.id, '--out', refused], box.environment);
    expectRefused(alteredRun);
    expect(await fileExists(unknown)).toBe(false);
    expect(await fileExists(refused)).toBe(false);
    expect((await readdir(box.parent)).filter((name) => name.startsWith('unknown') || name.startsWith('altered'))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-ARCHIVE-INSTALL
  it('WI-0289-10000000_TC-ARCHIVE-INSTALL installs an archive with its correct hash as created and then unchanged', async () => {
    const source = await sandbox();
    const bundle = await install(source, 'a');
    const { archive, hash } = await pack(source, bundle);

    const target = await sandbox();
    const first = await installArchive(target, archive, ['--expect-hash', hash, '--json']);
    expect(first.stderr).toEqual([]);
    expect(first.code).toBe(0);
    const created = JSON.parse(first.stdout.join('\n')) as Record<string, unknown>;
    expect(created).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/cli-bundle-install/v1', status: 'created', id: bundle.id, version: bundle.version, path: join(target.sdlcHome, bundle.id) });
    expect(await validateAgainstSchema(INSTALL_SCHEMA_PATH, created)).toEqual([]);

    const installed = join(target.sdlcHome, bundle.id);
    const original = join(source.sdlcHome, bundle.id);
    // The install puts the final path of the target home into the files (WI-0355): the expected bytes are those of the source
    // installation with its path replaced, and bundle.json lists their digests.
    const forTarget = (bytes: Buffer): string => bytes.toString('utf8').split(original).join(installed);
    const listed = bundle.manifest.files.map((file) => file.path);
    const expected = JSON.parse(await readFile(join(original, 'bundle.json'), 'utf8')) as FixtureBundle['manifest'];
    for (const file of expected.files) file.installedSha256 = sha256(forTarget(await readFile(join(original, file.path))));
    expect(await readFile(join(installed, 'bundle.json'), 'utf8')).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    for (const entry of [...listed, 'bundle.json']) {
      if (entry !== 'bundle.json') expect(await readFile(join(installed, entry), 'utf8'), entry).toBe(forTarget(await readFile(join(original, entry))));
      expect((await stat(join(installed, entry))).mode & 0o111, entry).toBe((await stat(join(original, entry))).mode & 0o111);
    }
    for (const executable of bundle.executables) expect((await stat(join(installed, executable))).mode & 0o111).not.toBe(0);
    expect(await readFile(join(installed, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe(await readFile(join(original, 'node_modules', 'pkg', 'index.js'), 'utf8'));
    expect(await entriesOf(target.sdlcHome)).toEqual(['.staging', bundle.id]);
    expect(await entriesOf(join(target.sdlcHome, '.staging'))).toEqual([]);

    const homeBefore = await snapshotTree(target.sdlcHome);
    const second = await installArchive(target, archive, ['--expect-hash', hash, '--json']);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout.join('\n'))).toEqual({ ...created, status: 'unchanged' });
    expect(await snapshotTree(target.sdlcHome)).toEqual(homeBefore);

    // The directory form is unchanged: it installs the same id into a third home.
    const third = await sandbox();
    const directory = await runSdlc(['bundle', 'install', '--bundle', bundle.directory, '--json'], third.environment);
    expect(directory.code).toBe(0);
    expect(JSON.parse(directory.stdout.join('\n'))).toMatchObject({ status: 'created', id: bundle.id, path: join(third.sdlcHome, bundle.id) });
    expect(await treeDifferences(bundle.directory, join(third.sdlcHome, bundle.id))).toEqual([]);
  });

  async function craft(box: Sandbox, bundle: FixtureBundle, name: string, extra: readonly TarMember[]): Promise<{ archive: string; hash: string }> {
    const members = [...(await bundleMembers(bundle.directory)), ...extra];
    const bytes = writeTarGz(members);
    const archive = join(box.parent, `${name}.tar.gz`);
    await writeFile(archive, bytes);
    return { archive, hash: sha256(bytes) };
  }

  // SDLC-TEST-CASE: WI-0289-10000000_TC-ARCHIVE-UNSAFE
  it('WI-0289-10000000_TC-ARCHIVE-UNSAFE installs nothing from an archive with a .. member, an absolute member, a symbolic link, a hard link or an escape through an earlier member', async () => {
    const box = await sandbox();
    const bundle = await writeFixtureBundle(join(box.parent, 'source'), { variant: 'a' });
    const outsideDirectory = join(box.parent, 'outside-directory');
    await mkdir(outsideDirectory);
    const absoluteTarget = join(box.parent, 'absolute', 'escape.txt');
    const marker = Buffer.from('escaped\n');
    const unsafe: { name: string; extra: TarMember[] }[] = [
      { name: 'dotdot', extra: [{ name: '../escape.txt', type: 'file', content: marker }] },
      { name: 'absolute', extra: [{ name: absoluteTarget, type: 'file', content: marker }] },
      { name: 'symlink', extra: [{ name: 'link-to-outside', type: 'symlink', linkname: outsideDirectory }] },
      { name: 'hardlink', extra: [{ name: 'hard-link', type: 'hardlink', linkname: 'bin/cli.js' }] },
      { name: 'through-link', extra: [{ name: 'out', type: 'symlink', linkname: outsideDirectory }, { name: 'out/escape.txt', type: 'file', content: marker }] },
      { name: 'device', extra: [{ name: 'dev-null', type: 'character-device' }] },
    ];
    const escapes = [join(outsideDirectory, 'escape.txt'), absoluteTarget, join(box.sdlcHome, 'escape.txt'), join(box.sdlcHome, '.staging', 'escape.txt'), join(box.parent, 'escape.txt')];
    for (const entry of unsafe) {
      const { archive, hash } = await craft(box, bundle, entry.name, entry.extra);
      const run = await installArchive(box, archive, ['--expect-hash', hash]);
      expectRefused(run);
      expect(await fileExists(join(box.sdlcHome, bundle.id)), entry.name).toBe(false);
      expect(await entriesOf(join(box.sdlcHome, '.staging')), entry.name).toEqual([]);
      expect(await installedIds(box.sdlcHome), entry.name).toEqual([]);
      for (const escape of escapes) expect(await fileExists(escape), `${entry.name}: ${escape}`).toBe(false);
      expect(await readdir(outsideDirectory), entry.name).toEqual([]);
    }
    // The same archive without the unsafe member installs, so the refusals above are the member's doing.
    const good = await craft(box, bundle, 'good', []);
    const installed = await installArchive(box, good.archive, ['--expect-hash', good.hash]);
    expect(installed.code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-ARCHIVE-HASH
  it('WI-0289-10000000_TC-ARCHIVE-HASH installs nothing for a wrong, missing or malformed hash or a tampered archive', async () => {
    const source = await sandbox();
    const bundle = await install(source, 'a');
    const other = await install(source, 'b');
    const { archive, bytes, hash } = await pack(source, bundle, 'a.tar.gz');
    const otherPacked = await pack(source, other, 'b.tar.gz');

    const box = await sandbox();
    const nothingInstalled = async (label: string): Promise<void> => {
      expect(await installedIds(box.sdlcHome), label).toEqual([]);
      expect(await entriesOf(join(box.sdlcHome, '.staging')), label).toEqual([]);
    };
    const attempts: { label: string; args: string[] }[] = [
      { label: 'hash of another archive', args: ['--expect-hash', otherPacked.hash] },
      { label: '63 characters', args: ['--expect-hash', hash.slice(0, 63)] },
      { label: 'upper case', args: ['--expect-hash', hash.toUpperCase()] },
      { label: 'a prefix of the hash', args: ['--expect-hash', hash.slice(0, 32)] },
      { label: 'the option twice', args: ['--expect-hash', hash, '--expect-hash', hash] },
      { label: 'no hash', args: [] },
    ];
    for (const attempt of attempts) {
      const run = await installArchive(box, archive, attempt.args);
      expectRefused(run);
      await nothingInstalled(attempt.label);
    }

    // One byte of the archive file altered, the hash of the original given.
    const flipped = Buffer.from(bytes);
    flipped[Math.floor(flipped.length / 2)] = flipped[Math.floor(flipped.length / 2)]! ^ 0xff;
    const flippedPath = join(source.parent, 'flipped.tar.gz');
    await writeFile(flippedPath, flipped);
    expectRefused(await installArchive(box, flippedPath, ['--expect-hash', hash]));
    await nothingInstalled('flipped byte');

    // A listed file altered inside a well-formed archive, whose own correct hash is given.
    const members = readTarGz(bytes).map((member) => (member.name === 'SKILL.md' ? { ...member, content: Buffer.from('tampered\n') } : member));
    const tampered = writeTarGz(members);
    const tamperedPath = join(source.parent, 'tampered.tar.gz');
    await writeFile(tamperedPath, tampered);
    const run = await installArchive(box, tamperedPath, ['--expect-hash', sha256(tampered)]);
    expectRefused(run);
    expect(run.stderr[0]).toContain(bundle.id);
    await nothingInstalled('altered listed file');
  });

  // SDLC-TEST-CASE: WI-0289-10000000_TC-PRINT-ID
  it('WI-0289-10000000_TC-PRINT-ID prints the bundle id of a safe archive and installs nothing', async () => {
    const source = await sandbox();
    const bundle = await install(source, 'a');
    const { archive, hash } = await pack(source, bundle);

    const box = await sandbox();
    const without = await installArchive(box, archive, ['--print-id']);
    expect(without.stderr).toEqual([]);
    expect(without.code).toBe(0);
    expect(without.stdout).toEqual([bundle.id]);
    const withHash = await installArchive(box, archive, ['--print-id', '--expect-hash', hash]);
    expect(withHash.code).toBe(0);
    expect(withHash.stdout).toEqual([bundle.id]);
    expect(await fileExists(box.sdlcHome)).toBe(false);

    // In a home that exists nothing changes either.
    const existing = await install(box, 'c');
    const before = await snapshotTree(box.sdlcHome);
    expect((await installArchive(box, archive, ['--print-id'])).stdout).toEqual([bundle.id]);
    expect(await snapshotTree(box.sdlcHome)).toEqual(before);
    expect(await installedIds(box.sdlcHome)).toEqual([existing.id]);

    // An unsafe archive and a wrong hash print nothing and create nothing.
    const fresh = await sandbox();
    const members = [...(await bundleMembers(bundle.directory)), { name: '../escape.txt', type: 'file' as const, content: Buffer.from('x') }];
    const unsafeBytes = writeTarGz(members);
    const unsafePath = join(fresh.parent, 'unsafe.tar.gz');
    await writeFile(unsafePath, unsafeBytes);
    expectRefused(await installArchive(fresh, unsafePath, ['--print-id']));
    expectRefused(await installArchive(fresh, unsafePath, ['--print-id', '--expect-hash', sha256(unsafeBytes)]));
    expectRefused(await installArchive(fresh, archive, ['--print-id', '--expect-hash', sha256('another archive')]));
    expect(await fileExists(fresh.sdlcHome)).toBe(false);
    expect(await fileExists(join(fresh.parent, 'escape.txt'))).toBe(false);
  });
});

describe('the report schemas (WI-0289)', () => {
  function objectNodes(node: unknown, found: Record<string, unknown>[] = []): Record<string, unknown>[] {
    if (Array.isArray(node)) for (const item of node) objectNodes(item, found);
    else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (record.type === 'object' && typeof record.properties === 'object') found.push(record);
      for (const [key, value] of Object.entries(record)) if (key !== 'examples') objectNodes(value, found);
    }
    return found;
  }

  // SDLC-TEST-CASE: WI-0289-10000000_TC-REPORT-SCHEMAS
  it('WI-0289-10000000_TC-REPORT-SCHEMAS validates the three new reports against closed schemas', async () => {
    const box = await sandbox();
    const first = await install(box, 'a');
    await install(box, 'b');
    await install(box, 'c');
    await setAge(box, first.id, 10);
    const repository = await createRepository(box.parent, 'repository');
    await commitBinding(repository, first);
    await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repository] });
    await mkdir(join(box.sdlcHome, 'bin'), { recursive: true });
    await writeFile(join(box.sdlcHome, 'bin', 'sdlc'), '#!/bin/sh\n');
    const hook = await writeHook(repository, 'pre-commit', hookWithUserLines('pre-commit', shimBlock('pre-commit')));
    const pathDirectory = join(box.parent, 'bin');
    await mkdir(pathDirectory);
    await symlink(join(box.sdlcHome, 'bin', 'sdlc'), join(pathDirectory, 'sdlc'));
    const path = `${pathDirectory}:${process.env.PATH ?? ''}`;

    const reports: { schemaPath: string; id: string; report: Record<string, any> }[] = [];
    const json = async (args: string[], schemaPath: string, id: string): Promise<void> => {
      const run = await runSdlc(args, box.environment, { path });
      expect(run.stderr, args.join(' ')).toEqual([]);
      expect(run.code, args.join(' ')).toBe(0);
      reports.push({ schemaPath, id, report: JSON.parse(run.stdout.join('\n')) as Record<string, any> });
    };
    await json(['bundle', 'prune', '--keep', '0', '--json'], PRUNE_SCHEMA_PATH, 'cli-bundle-prune');
    await json(['bundle', 'prune', '--yes', '--keep', '0', '--json'], PRUNE_SCHEMA_PATH, 'cli-bundle-prune');
    await json(['bundle', 'pack', '--id', first.id, '--out', join(box.parent, 'a.tar.gz'), '--json'], PACK_SCHEMA_PATH, 'cli-bundle-pack');
    await json(['uninstall', '--json'], UNINSTALL_SCHEMA_PATH, 'cli-uninstall');
    await writeRegistry(box.userHome, { [REPOSITORY_ID]: [repository] });
    await symlink(join(box.sdlcHome, 'bin', 'sdlc'), join(pathDirectory, 'sdlc'));
    await json(['uninstall', '--purge', '--json'], UNINSTALL_SCHEMA_PATH, 'cli-uninstall');
    expect(hook).toBeTruthy();
    // The reports have content to validate: a removed bundle, a removed link, an edited hook, the registry, a purged bundle.
    expect(reports[1]!.report.bundles.some((entry: ReportedBundle) => entry.action === 'remove')).toBe(true);
    expect(reports[3]!.report.pathLinks).toHaveLength(1);
    expect(reports[3]!.report.hooks).toHaveLength(1);
    expect(reports[3]!.report.registry).toHaveLength(1);
    expect(reports[4]!.report.bundles.length).toBeGreaterThan(0);

    for (const { schemaPath, id, report } of reports) {
      expect(await validateAgainstSchema(schemaPath, report), `${id} valid`).toEqual([]);
      for (const property of Object.keys(report)) {
        const missing = { ...report };
        delete missing[property];
        expect((await validateAgainstSchema(schemaPath, missing)).length, `${id} without ${property}`).toBeGreaterThan(0);
      }
      expect((await validateAgainstSchema(schemaPath, { ...report, extra: true })).length, `${id} with an unknown property`).toBeGreaterThan(0);
      // A nested object that has a property too many or too few is rejected as well.
      for (const [property, value] of Object.entries(report)) {
        if (!Array.isArray(value) || value.length === 0 || typeof value[0] !== 'object' || value[0] === null) continue;
        const item = value[0] as Record<string, unknown>;
        expect((await validateAgainstSchema(schemaPath, { ...report, [property]: [{ ...item, extra: 1 }, ...value.slice(1)] })).length, `${id}.${property} item with an unknown property`).toBeGreaterThan(0);
        const [firstKey] = Object.keys(item);
        const { [firstKey!]: _removed, ...rest } = item;
        expect((await validateAgainstSchema(schemaPath, { ...report, [property]: [rest, ...value.slice(1)] })).length, `${id}.${property} item without ${firstKey}`).toBeGreaterThan(0);
      }
      const schema = JSON.parse(await readFile(join(process.cwd(), 'schemas', schemaPath), 'utf8')) as Record<string, unknown>;
      expect(schema.$id, id).toBe(`https://schemas.handschuh.dev/sdlc/${id}/v1`);
      expect(schema.additionalProperties, id).toBe(false);
      const nodes = objectNodes(schema);
      expect(nodes.length, id).toBeGreaterThan(0);
      for (const node of nodes) {
        expect(node.additionalProperties, `${id} nested object`).toBe(false);
        expect([...(node.required as string[])].sort(), `${id} required`).toEqual(Object.keys(node.properties as object).sort());
      }
    }
  });
});
