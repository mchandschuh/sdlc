import { chmod, cp, lstat, mkdir, readFile, readdir, readlink, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeYarn, createFixtureSource, run as runBuild } from '../support/build-bundle.js';
import {
  bundleScript, cleanup, createLaunchRepository, createStubClaude, git, installBundle, launch, listTree, packageRoot, readStubRecord, temporaryDirectory, temporarySdlcHome,
  type InstalledBundle, type LaunchRepository, type LaunchResult, type StubClaude, type StubRecord,
} from '../support/launch-bundle.js';
import { cleanupWorlds, createCheckout, createConsumer, createWorld, environment, git as worldGit, install, parseReport, run as runProcess, type Checkout, type World } from '../support/installer.js';

// WI-0295: the development mode. The sdlc repository runs from its own main checkout: scripts/launch.mjs of a source checkout, run for the
// checkout's own repository, writes suffixed copies of the checkout's agent definitions instead of needing the `~/.claude/agents` link,
// puts the checkout's `sdlc` first on the session's PATH and reports a build older than the sources; scripts/install.mjs writes the
// missing per-user repository file from a legacy `.claude/sdlc-orchestrator.json`. Every test passes its own HOME and sdlc home, runs a
// committed fixture checkout (a temporary copy of the runtime files of this checkout with its built dist) with a stub `claude`, and never
// touches this checkout, a real ~/.sdlc or ~/.claude, the real `claude`, the real `yarn` or the network.

const TIME_LIMIT_MS = 300_000;
const ENTRY = 'sdlc-claude-entry';
const HOME_DERIVATION = '$(cd "$HOME/.claude/agents" && pwd -P)';
const MANAGED_START = '# >>> sdlc managed hook >>>';
const MANAGED_END = '# <<< sdlc managed hook <<<';
const CONFIG_V2 = 'https://schemas.handschuh.dev/sdlc/config/v2';

afterAll(async () => {
  await cleanup();
  await cleanupWorlds();
});

let template: string;
let stub: StubClaude;
let installerCheckout: Checkout;

/** A committed fixture sdlc checkout with a built dist and the runtime packages, from the fixture source and the fake yarn in mode `real`. */
async function buildTemplate(): Promise<string> {
  const fixture = await createFixtureSource();
  const yarn = await createFakeYarn(fixture.parent);
  const environmentOfYarn = { PATH: `${yarn.directory}${delimiter}${process.env.PATH ?? ''}`, FAKE_YARN_RECORD: yarn.record, FAKE_YARN_CHECKOUT: packageRoot, FAKE_YARN_MODE: 'real' };
  for (const args of [['install'], ['build']]) {
    const result = await runBuild(join(yarn.directory, 'yarn'), args, fixture.source, environmentOfYarn);
    if (result.code !== 0) throw new Error(`fake yarn ${args.join(' ')} failed: ${result.stderr}`);
  }
  await writeFile(join(fixture.source, '.git', 'info', 'exclude'), 'node_modules/\ndist/\n');
  await writeFile(join(fixture.source, 'tsconfig.json'), '{}\n');
  await git(fixture.source, ['add', '--', 'tsconfig.json']);
  await git(fixture.source, ['commit', '--quiet', '--no-verify', '-m', 'fixture tsconfig']);
  return fixture.source;
}

beforeAll(async () => {
  template = await buildTemplate();
  stub = await createStubClaude(await temporaryDirectory('sdlc-wi0295-stub-'));
  installerCheckout = await createCheckout(await createWorld(), '1.0.0');
}, TIME_LIMIT_MS);

/** Every file below `directory` (links not followed), as seconds-resolution times set to `seconds` from now. */
async function setModificationTimes(directory: string, secondsFromNow: number): Promise<void> {
  const time = Date.now() / 1000 + secondsFromNow;
  for (const path of await listTree(directory)) {
    const stat = await lstat(join(directory, path));
    if (stat.isFile()) await utimes(join(directory, path), time, time);
  }
}

async function setTime(path: string, secondsFromNow: number): Promise<void> {
  const time = Date.now() / 1000 + secondsFromNow;
  await utimes(path, time, time);
}

/** A copy of the template checkout: dispatching hooks that call its own dispatcher, and a build newer than every source file. */
async function freshCheckout(): Promise<string> {
  const root = join(await temporaryDirectory('sdlc-wi0295-checkout-'), 'checkout');
  await cp(template, root, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  const hooks = join(root, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  for (const hook of ['pre-commit', 'post-merge', 'pre-push']) {
    const text = ['#!/bin/sh', MANAGED_START, `node "${join(root, 'scripts', 'git_hooks.mjs')}" dispatch "${hook}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', MANAGED_END, ''].join('\n');
    await writeFile(join(hooks, hook), text);
    await chmod(join(hooks, hook), 0o755);
  }
  await setModificationTimes(join(root, 'dist'), 30);
  return root;
}

async function freshHome(): Promise<string> {
  const home = join(await temporaryDirectory('sdlc-wi0295-run-'), 'home');
  await mkdir(home);
  return home;
}

function repositoryOf(checkout: string): LaunchRepository {
  return { directory: checkout, record: `${checkout}-stub-record.json` };
}

/** Run the launch.mjs of the fixture checkout for its own repository. */
function launchOwn(checkout: string, home: string, sdlcHome: string, options: { dryRun?: boolean; extraEnvironment?: NodeJS.ProcessEnv } = {}): Promise<LaunchResult> {
  return launch({ script: join(checkout, 'scripts', 'launch.mjs'), home, sdlcHome, stub, repository: repositoryOf(checkout), ...options });
}

function status(checkout: string): Promise<string> {
  return git(checkout, ['status', '--porcelain', '--untracked-files=all']);
}

/** The agent directory of a HOME as `<file name>` -> content. */
async function directoryContents(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const file of (await readdir(directory)).sort()) result[file] = await readFile(join(directory, file), 'utf8');
  return result;
}

function entryName(record: StubRecord): string {
  return record.args[record.args.indexOf('--agent') + 1]!;
}

function recordedPath(record: StubRecord): string {
  const line = record.allEnvironment.find((entry) => entry.startsWith('PATH='));
  if (line === undefined) throw new Error('the stub recorded no PATH');
  return line.slice('PATH='.length);
}

/** Run `sdlc --version` the way a shell finds it with `path`. */
async function sessionVersion(path: string, cwd: string): Promise<string> {
  const result = await runBuild('sh', ['-c', 'sdlc --version'], cwd, { PATH: path });
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function packageVersion(checkout: string): Promise<string> {
  return (JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8')) as { version: string }).version;
}

describe('WI-0295 the development launch of the sdlc repository', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0295-10000000_TC-DEV-COPIES
  it('WI-0295-10000000_TC-DEV-COPIES the launch of the checkout\'s own repository writes suffixed copies that run the checkout, without the link', async () => {
    const checkout = await freshCheckout();
    const home = await freshHome();
    const sdlcHome = await temporarySdlcHome();
    const statusBefore = await status(checkout);

    const dry = await launchOwn(checkout, home, sdlcHome, { dryRun: true });
    expect(dry.code, dry.stderr).toBe(0);
    const dryWords = dry.command!.split(' ');
    const dryEntry = dryWords[dryWords.indexOf('--agent') + 1]!;
    expect(dryEntry.startsWith(`${ENTRY}-`), dry.command).toBe(true);
    expect(await listTree(home)).toEqual([]);

    const launched = await launchOwn(checkout, home, sdlcHome, { extraEnvironment: { STUB_RESOLVE: '1' } });
    expect(launched.code, launched.stderr).toBe(0);
    const record = await readStubRecord(repositoryOf(checkout).record);
    const entry = entryName(record);
    expect(entry).toBe(dryEntry);
    const suffix = entry.slice(ENTRY.length);
    expect(suffix).toMatch(/^-dev-/u);
    // No bundle id yields it: a bundle's suffix is `-<semVer>-<hash12>` and starts with a digit after the hyphen.
    expect(suffix).not.toMatch(/^-[0-9]/u);

    const agentDirectory = join(home, '.claude', 'agents');
    expect((await lstat(join(home, '.claude'))).isDirectory()).toBe(true);
    expect((await lstat(agentDirectory)).isSymbolicLink()).toBe(false);
    expect((await lstat(agentDirectory)).isDirectory()).toBe(true);
    const sources = await directoryContents(join(checkout, '.claude', 'agents'));
    const copies = await directoryContents(agentDirectory);
    expect(Object.keys(copies)).toEqual(Object.keys(sources).map((file) => `${file.slice(0, -3)}${suffix}.md`));
    for (const file of await readdir(agentDirectory)) expect((await lstat(join(agentDirectory, file))).isFile(), file).toBe(true);
    for (const [file, source] of Object.entries(sources)) {
      const name = file.slice(0, -3);
      const copy = copies[`${name}${suffix}.md`]!;
      expect(copy, name).not.toContain('$HOME/.claude/agents');
      let lines = copy.split('\n');
      if (name === ENTRY) {
        const added = lines.findIndex((line) => line.includes('carry the suffix'));
        expect(added, name).toBeGreaterThan(0);
        expect(lines[added - 1], name).toBe('');
        expect(lines[added + 1], name).toBe('');
        lines = [...lines.slice(0, added), ...lines.slice(added + 2)];
      }
      const expected = source.split(HOME_DERIVATION).join(join(checkout, '.claude', 'agents'));
      expect(lines.join('\n').split(suffix).join(''), name).toBe(expected);
      expect(copy, name).toContain(`name: ${name}${suffix}`);
    }

    // The guard of the entry copy is the checkout's, run for the suffixed agent name, and refuses a push every role is refused.
    expect(record.definition).toBe(join(agentDirectory, `${ENTRY}${suffix}.md`));
    expect(record.guardFile).toBe(`${checkout}/.claude/agents/../hooks/sdlc-agent-guard.mjs`);
    expect(resolve(record.guardFile!)).toBe(join(checkout, '.claude', 'hooks', 'sdlc-agent-guard.mjs'));
    expect(record.guardStatus).toBe(2);

    expect(await status(checkout)).toBe(statusBefore);

    // A copy runs the checkout's files as they are at each run: a later commit that changes the state script shows in a copy written before it.
    const reviewer = copies[`sdlc-reviewer${suffix}.md`]!;
    const stateScript = /node "([^"]*sdlc-orchestrator-state\.mjs)"/u.exec(reviewer)![1]!;
    expect(stateScript).toBe(`${checkout}/.claude/agents/../scripts/sdlc-orchestrator-state.mjs`);
    const scriptPath = join(checkout, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');
    const original = await readFile(scriptPath, 'utf8');
    const lines = original.split('\n');
    const insertAt = lines[0]!.startsWith('#!') ? 1 : 0;
    lines.splice(insertAt, 0, "console.log('state script changed after the launch');", 'process.exit(0);');
    await writeFile(scriptPath, lines.join('\n'));
    await git(checkout, ['add', '--', '.claude/scripts/sdlc-orchestrator-state.mjs']);
    await git(checkout, ['commit', '--quiet', '--no-verify', '-m', 'change the state script']);
    const ran = await runBuild(process.execPath, [stateScript, 'config', '--key', 'gates'], checkout, {});
    expect(ran.stdout.trim()).toBe('state script changed after the launch');
  });

  // SDLC-TEST-CASE: WI-0295-10000000_TC-DEV-COEXIST
  it('WI-0295-10000000_TC-DEV-COEXIST the development launch and bundle launches of another repository share one HOME', async () => {
    const checkout = await freshCheckout();
    const home = await freshHome();
    const sdlcHome = await temporarySdlcHome();
    const bundle: InstalledBundle = await installBundle({ version: '97.4.0', sdlcHome, home: await freshHome() });
    const consumer = await createLaunchRepository(await temporaryDirectory('sdlc-wi0295-repo-'), 'consumer', bundle.directory);

    const first = await launch({ script: bundleScript(bundle), home, sdlcHome, stub, repository: consumer });
    expect(first.code, first.stderr).toBe(0);
    const agentDirectory = join(home, '.claude', 'agents');
    const bundleCopies = await directoryContents(agentDirectory);
    const bundleFiles = Object.keys(bundleCopies);
    expect(bundleFiles.length).toBeGreaterThan(0);

    const development = await launchOwn(checkout, home, sdlcHome);
    expect(development.code, development.stderr).toBe(0);
    const again = await launch({ script: bundleScript(bundle), home, sdlcHome, stub, repository: consumer });
    expect(again.code, again.stderr).toBe(0);
    for (const result of [first, development, again]) for (const line of result.errorLines) expect(line).not.toContain('.claude/agents');

    const after = await directoryContents(agentDirectory);
    expect((await lstat(agentDirectory)).isDirectory()).toBe(true);
    for (const file of bundleFiles) expect(after[file], file).toBe(bundleCopies[file]);
    const suffix = entryName(await readStubRecord(repositoryOf(checkout).record)).slice(ENTRY.length);
    const developmentFiles = (await readdir(join(checkout, '.claude', 'agents'))).map((file) => `${file.slice(0, -3)}${suffix}.md`);
    for (const file of developmentFiles) expect(Object.keys(after), file).toContain(file);
    expect(Object.keys(after)).toHaveLength(bundleFiles.length + developmentFiles.length);
  });

  // SDLC-TEST-CASE: WI-0295-10000000_TC-DEV-LINK
  it('WI-0295-10000000_TC-DEV-LINK with the link to its own agents the development launch is as before; with another link it refuses', async () => {
    const checkout = await freshCheckout();
    const sdlcHome = await temporarySdlcHome();

    // A link to the checkout's own agents: the launch is as before, writes no copy, and still gives the session the checkout's `sdlc`.
    const linkedHome = await freshHome();
    await mkdir(join(linkedHome, '.claude'));
    await symlink(join(checkout, '.claude', 'agents'), join(linkedHome, '.claude', 'agents'));
    const agentsBefore = await directoryContents(join(checkout, '.claude', 'agents'));
    const statusBefore = await status(checkout);
    const linked = await launchOwn(checkout, linkedHome, sdlcHome);
    expect(linked.code, linked.stderr).toBe(0);
    const record = await readStubRecord(repositoryOf(checkout).record);
    expect(record.args.slice(0, 2)).toEqual(['--agent', ENTRY]);
    expect(await listTree(linkedHome)).toEqual(['.claude', '.claude/agents']);
    expect(await readlink(join(linkedHome, '.claude', 'agents'))).toBe(join(checkout, '.claude', 'agents'));
    expect(await directoryContents(join(checkout, '.claude', 'agents'))).toEqual(agentsBefore);
    expect(await status(checkout)).toBe(statusBefore);
    const path = recordedPath(record);
    expect(await sessionVersion(path, checkout)).toContain(await packageVersion(checkout));

    // A link to another directory of agent definitions: the error of a launch from a source checkout, and nothing is written there.
    const otherHome = await freshHome();
    const other = join(await temporaryDirectory('sdlc-wi0295-other-'), 'agents');
    await cp(join(checkout, '.claude', 'agents'), other, { recursive: true });
    await mkdir(join(otherHome, '.claude'));
    await symlink(other, join(otherHome, '.claude', 'agents'));
    const otherBefore = await directoryContents(other);
    const refused = await launchOwn(checkout, otherHome, sdlcHome);
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.errorLines.some((line) => line.includes(`~/.claude/agents is not linked to ${join(checkout, '.claude', 'agents')}`)), refused.stderr).toBe(true);
    expect(await directoryContents(other)).toEqual(otherBefore);
    expect(await listTree(otherHome)).toEqual(['.claude', '.claude/agents']);
    expect(await readlink(join(otherHome, '.claude', 'agents'))).toBe(other);
  });

  // SDLC-TEST-CASE: WI-0295-10000000_TC-DEV-PATH
  it('WI-0295-10000000_TC-DEV-PATH the development session\'s `sdlc` runs the checkout\'s CLI', async () => {
    const checkout = await freshCheckout();
    const home = await freshHome();
    const sdlcHome = await temporarySdlcHome();
    const marker = join(await temporaryDirectory('sdlc-wi0295-marker-'), 'bin');
    await mkdir(marker);
    await writeFile(join(marker, 'sdlc'), '#!/bin/sh\necho another-sdlc\n');
    await chmod(join(marker, 'sdlc'), 0o755);
    const statusBefore = await status(checkout);

    const launched = await launchOwn(checkout, home, sdlcHome, { extraEnvironment: { PATH: [marker, stub.directory, process.env.PATH ?? ''].join(delimiter) } });
    expect(launched.code, launched.stderr).toBe(0);
    const path = recordedPath(await readStubRecord(repositoryOf(checkout).record));
    const entries = path.split(delimiter);
    expect(entries[0]).not.toBe(marker);
    expect(entries.filter((entry) => entry === entries[0])).toHaveLength(1);
    expect(entries).toContain(marker);
    expect(await status(checkout)).toBe(statusBefore);

    expect(await sessionVersion(path, checkout)).toBe(await packageVersion(checkout));
    const manifestPath = join(checkout, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.version = '97.5.0';
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await git(checkout, ['add', '--', 'package.json']);
    await git(checkout, ['commit', '--quiet', '--no-verify', '-m', 'new version']);
    expect(await sessionVersion(path, checkout)).toBe('97.5.0');
  });

  // SDLC-TEST-CASE: WI-0295-10000000_TC-STALE-BUILD
  it('WI-0295-10000000_TC-STALE-BUILD the launch of the own repository reports a build older than the primary branch in one line', async () => {
    const checkout = await freshCheckout();
    const sdlcHome = await temporarySdlcHome();
    const consumer = await createLaunchRepository(await temporaryDirectory('sdlc-wi0295-repo-'), 'consumer', checkout);
    const consumerHome = await freshHome();
    await mkdir(join(consumerHome, '.claude'));
    await symlink(join(checkout, '.claude', 'agents'), join(consumerHome, '.claude', 'agents'));
    const stale = (result: LaunchResult): string[] => result.errorLines.filter((line) => line.includes('older than'));

    // A tracked file of src/ modified after the newest file of dist/.
    await setModificationTimes(join(checkout, 'dist'), 0);
    await setTime(join(checkout, 'src', 'planted.ts'), 120);
    const own = await launchOwn(checkout, await freshHome(), sdlcHome, { dryRun: true });
    expect(own.code, own.stderr).toBe(0);
    expect(stale(own)).toHaveLength(1);
    expect(stale(own)[0]).toContain('master');
    expect(stale(own)[0]).toContain('yarn build');
    const other = await launch({ script: join(checkout, 'scripts', 'launch.mjs'), home: consumerHome, sdlcHome, stub, repository: consumer, dryRun: true });
    expect(other.code, other.stderr).toBe(0);
    expect(stale(other)).toEqual([]);

    // A build newer than every tracked file of src/ and tsconfig.json.
    await setModificationTimes(join(checkout, 'dist'), 300);
    const fresh = await launchOwn(checkout, await freshHome(), sdlcHome, { dryRun: true });
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(stale(fresh)).toEqual([]);

    // tsconfig.json is tracked as well.
    await setTime(join(checkout, 'tsconfig.json'), 600);
    const config = await launchOwn(checkout, await freshHome(), sdlcHome, { dryRun: true });
    expect(config.code, config.stderr).toBe(0);
    expect(stale(config)).toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0295-10000000_TC-OTHER-REPOSITORIES
  it('WI-0295-10000000_TC-OTHER-REPOSITORIES a launch of another repository from a source checkout is unchanged', async () => {
    const checkout = await freshCheckout();
    const sdlcHome = await temporarySdlcHome();
    const consumer = await createLaunchRepository(await temporaryDirectory('sdlc-wi0295-repo-'), 'consumer', checkout);
    const script = join(checkout, 'scripts', 'launch.mjs');

    const bare = await freshHome();
    const refused = await launch({ script, home: bare, sdlcHome, stub, repository: consumer });
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.errorLines.some((line) => line.includes(`~/.claude/agents is not linked to ${join(checkout, '.claude', 'agents')}`)), refused.stderr).toBe(true);
    expect(await listTree(bare)).toEqual([]);

    const linkedHome = await freshHome();
    await mkdir(join(linkedHome, '.claude'));
    await symlink(join(checkout, '.claude', 'agents'), join(linkedHome, '.claude', 'agents'));
    const launched = await launch({ script, home: linkedHome, sdlcHome, stub, repository: consumer });
    expect(launched.code, launched.stderr).toBe(0);
    expect(await listTree(linkedHome)).toEqual(['.claude', '.claude/agents']);
    const record = await readStubRecord(consumer.record);
    expect(record.args.slice(0, 2)).toEqual(['--agent', ENTRY]);
    expect(recordedPath(record)).toBe(`${stub.directory}${delimiter}${process.env.PATH ?? ''}`);
    expect(existsSync(join(consumer.directory, '.git', 'sdlc-orchestrator', 'bin'))).toBe(false);
  });
});

const LEGACY_CONFIGURATION = {
  caps: { planner: 2, strategyReviewer: 2, implementer: 3, reviewer: 2, scopeRequestReviewer: 1, integratorPerTarget: 1 },
  planner: { model: 'opus', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 },
  advisor: 'opus',
  stewardEvery: 7,
  reviewRounds: 5,
  strategyRounds: 4,
  staleLock: 'needs-user',
  gates: ['legacy gate'],
  commitTrailer: 'Co-Authored-By: Legacy Trailer <legacy@example.invalid>',
};
const LEGACY_PATH = '.claude/sdlc-orchestrator.json';

/** The JSON Pointers of the scalar and array values below `value`, objects followed member by member. */
function leafPointers(value: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(value).flatMap(([key, member]) => {
    const pointer = `${prefix}/${key}`;
    return member !== null && typeof member === 'object' && !Array.isArray(member) ? leafPointers(member as Record<string, unknown>, pointer) : [pointer];
  });
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** The per-user repository files of the sdlc home of a world: `repositories/<name>/config.json`. */
async function userRepositoryFiles(world: World): Promise<string[]> {
  const directory = join(world.home, '.sdlc', 'repositories');
  if (!existsSync(directory)) return [];
  return (await readdir(directory)).map((name) => join(directory, name, 'config.json')).filter((path) => existsSync(path));
}

/** Where the configuration resolution reads the per-user repository file of the repository at `root`: `<home>/repositories/<slug>-<id8>/config.json`. */
function userRepositoryFile(world: World, root: string, id: string): string {
  return join(world.home, '.sdlc', 'repositories', `${root.slice(root.lastIndexOf('/') + 1)}-${id.slice(0, 8)}`, 'config.json');
}

describe('WI-0295 the per-user repository file of install.mjs', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0295-10000000_TC-USER-CONFIG-WRITE
  it('WI-0295-10000000_TC-USER-CONFIG-WRITE install.mjs writes the per-user repository file from the legacy configuration', async () => {
    const world = await createWorld();
    // The primary branch committed the legacy file and deleted it in a later commit, and commits a team policy file.
    const deleted = await createConsumer(world, 'deleted');
    await writeJson(join(deleted, LEGACY_PATH), LEGACY_CONFIGURATION);
    await worldGit(world, deleted, ['add', '--', LEGACY_PATH]);
    await worldGit(world, deleted, ['commit', '--quiet', '--no-verify', '-m', 'legacy configuration']);
    await worldGit(world, deleted, ['rm', '--quiet', '--', LEGACY_PATH]);
    await writeJson(join(deleted, '.sdlc', 'config.json'), { gates: ['yarn test'], reviewRounds: 3, strategyRounds: 2 });
    await worldGit(world, deleted, ['add', '--', '.sdlc/config.json']);
    await worldGit(world, deleted, ['commit', '--quiet', '--no-verify', '-m', 'move the policy']);
    expect(existsSync(join(deleted, LEGACY_PATH))).toBe(false);

    const first = await install(world, installerCheckout, { cwd: deleted });
    expect(first.code, first.stderr).toBe(0);
    const report = parseReport(first);
    const file = userRepositoryFile(world, deleted, report.registry.id);
    expect(first.stderr.split('\n').filter((line) => line.includes(file))).toHaveLength(1);
    const written = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const { gates: _gates, reviewRounds: _reviewRounds, strategyRounds: _strategyRounds, ...machine } = LEGACY_CONFIGURATION;
    expect(written).toEqual({ schema: CONFIG_V2, ...machine });
    expect(Object.keys(written).sort()).toEqual(['advisor', 'caps', 'commitTrailer', 'planner', 'schema', 'staleLock', 'stewardEvery']);
    expect(await userRepositoryFiles(world)).toEqual([file]);

    // The configuration resolution reads that file for the repository, and reports every one of its values with the origin user-repository.
    const shim = join(world.home, '.sdlc', 'bin', 'sdlc.mjs');
    const shown = await runProcess(process.execPath, [shim, 'config', 'show', '--origin', '--json'], deleted, environment(world));
    expect(shown.code, shown.stderr).toBe(0);
    const origins = (JSON.parse(shown.stdout) as { origins: Record<string, string> }).origins;
    // The pointers of the values the written file sets: the defaults of a newer build may hold more keys (caps), which stay `defaults`.
    const owned = leafPointers(machine);
    expect(owned.length).toBeGreaterThanOrEqual(13);
    for (const pointer of owned) expect(origins[pointer], pointer).toBe('user-repository');
    expect(origins['/gates']).toBe('repository');

    // The main checkout holds a legacy file, and no policy file is committed: every key of it is written.
    const present = await createConsumer(world, 'present');
    await writeJson(join(present, LEGACY_PATH), LEGACY_CONFIGURATION);
    const second = await install(world, installerCheckout, { cwd: present });
    expect(second.code, second.stderr).toBe(0);
    const secondFile = userRepositoryFile(world, present, parseReport(second).registry.id);
    expect(second.stderr.split('\n').filter((line) => line.includes(secondFile))).toHaveLength(1);
    expect(JSON.parse(await readFile(secondFile, 'utf8'))).toEqual({ schema: CONFIG_V2, ...LEGACY_CONFIGURATION });

    // A clone set up from the installed bundle (`--from-bundle`) is a writing run too.
    const bundled = await createConsumer(world, 'bundled');
    await writeJson(join(bundled, LEGACY_PATH), LEGACY_CONFIGURATION);
    const fromBundle = await runProcess(process.execPath, [join(report.bundle!.path, 'scripts', 'install.mjs'), '--from-bundle'], bundled, environment(world));
    expect(fromBundle.code, fromBundle.stderr).toBe(0);
    const registry = await readFile(join(world.home, '.sdlc', 'registry.json'), 'utf8');
    const id = Object.entries((JSON.parse(registry) as { repositories: Record<string, { roots: string[] }> }).repositories).find(([, entry]) => entry.roots.includes(bundled))![0];
    const bundledFile = userRepositoryFile(world, bundled, id);
    expect(fromBundle.stderr.split('\n').filter((line) => line.includes(bundledFile))).toHaveLength(1);
    expect(JSON.parse(await readFile(bundledFile, 'utf8'))).toEqual({ schema: CONFIG_V2, ...LEGACY_CONFIGURATION });
  });

  // SDLC-TEST-CASE: WI-0295-10000000_TC-USER-CONFIG-KEEP
  it('WI-0295-10000000_TC-USER-CONFIG-KEEP install.mjs never overwrites a per-user repository file and writes none in a dry run, a refused run or without a legacy file', async () => {
    // An existing file keeps its bytes.
    const kept = await createWorld();
    const repository = await createConsumer(kept, 'kept');
    await writeJson(join(repository, LEGACY_PATH), LEGACY_CONFIGURATION);
    const probe = await install(kept, installerCheckout, { cwd: repository, args: ['--dry-run'] });
    expect(probe.code, probe.stderr).toBe(0);
    expect(await userRepositoryFiles(kept)).toEqual([]);
    const file = userRepositoryFile(kept, repository, parseReport(probe).registry.id);
    const existing = `${JSON.stringify({ schema: CONFIG_V2, stewardEvery: 9 })}\n`;
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, existing);
    const run = await install(kept, installerCheckout, { cwd: repository });
    expect(run.code, run.stderr).toBe(0);
    expect(await readFile(file, 'utf8')).toBe(existing);
    expect(run.stderr).not.toContain('per-user repository file');
    expect(await userRepositoryFiles(kept)).toEqual([file]);

    // A dry run and a refused run (--bind on a branch other than main or master) write none.
    const quiet = await createWorld();
    const dryRepository = await createConsumer(quiet, 'dry');
    await writeJson(join(dryRepository, LEGACY_PATH), LEGACY_CONFIGURATION);
    const dry = await install(quiet, installerCheckout, { cwd: dryRepository, args: ['--dry-run'] });
    expect(dry.code, dry.stderr).toBe(0);
    expect(await userRepositoryFiles(quiet)).toEqual([]);
    const featureRepository = await createConsumer(quiet, 'feature', { branch: 'feature' });
    await writeJson(join(featureRepository, LEGACY_PATH), LEGACY_CONFIGURATION);
    const refused = await install(quiet, installerCheckout, { cwd: featureRepository, args: ['--bind'] });
    expect(refused.code).not.toBe(0);
    expect(await userRepositoryFiles(quiet)).toEqual([]);

    // A repository with no legacy file in its main checkout or in the history of its primary branch gets none.
    const none = await createWorld();
    const plain = await createConsumer(none, 'plain');
    const written = await install(none, installerCheckout, { cwd: plain });
    expect(written.code, written.stderr).toBe(0);
    expect(written.stderr).not.toContain('per-user repository file');
    expect(await userRepositoryFiles(none)).toEqual([]);
  });
});
