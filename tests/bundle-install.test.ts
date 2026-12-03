import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readlink, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBundle } from '../src/core/bundle-install.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import {
  entriesOf, makeTreeWritable, removeTemporaryDirectories, rewriteManifest, runCli, runCliChild, runKilledInstall, snapshotTree, temporaryDirectory,
  treeDifferences, writeFixtureBundle, type Environment, type FixtureBundle,
} from './support/bundle-install.js';

// WI-0280: `sdlc bundle install` and `sdlc bundle list`. Every fixture is a temporary bundle directory written by the test
// with a manifest computed by the formula of WI-0279_REQ_003_AC_001, every command runs with its own temporary HOME and
// SDLC_HOME and no SDLC_CONFIG, and the real ~/.sdlc, ~/.claude and this checkout's .docs data are never read or written.

const execFileAsync = promisify(execFile);
const INSTALL_SCHEMA_PATH = 'sdlc-cli-bundle-install/v1/sdlc-cli-bundle-install.schema.json';
const LIST_SCHEMA_PATH = 'sdlc-cli-bundle-list/v1/sdlc-cli-bundle-list.schema.json';
const INSTALL_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-bundle-install/v1';
const LIST_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-bundle-list/v1';
const superuser = process.getuid?.() === 0;

// Each test starts the CLI in this process or in child processes that load the TypeScript sources.
vi.setConfig({ testTimeout: 120_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaryDirectories();
});

interface Sandbox {
  readonly parent: string;
  readonly home: string;
  /** SDLC_HOME: a directory that does not exist yet. */
  readonly sdlcHome: string;
  readonly environment: Environment;
}

async function sandbox(): Promise<Sandbox> {
  const parent = await temporaryDirectory();
  const home = join(parent, 'home');
  await mkdir(home);
  const sdlcHome = join(parent, 'sdlc-home');
  return { parent, home, sdlcHome, environment: { home, sdlcHome } };
}

async function bundleIn(parent: string, name: string, options: Parameters<typeof writeFixtureBundle>[1] = {}): Promise<FixtureBundle> {
  return writeFixtureBundle(join(parent, name), options);
}

function installJson(run: { stdout: string[] }): { schema: string; status: string; id: string; version: string; path: string } {
  return JSON.parse(run.stdout.join('\n')) as { schema: string; status: string; id: string; version: string; path: string };
}

interface ListedJson {
  schema: string;
  home: string;
  bundles: { id: string; version: string; path: string; sizeBytes: number; referencedBy: string[] }[];
}

function listJson(run: { stdout: string[] }): ListedJson {
  return JSON.parse(run.stdout.join('\n')) as ListedJson;
}

async function writeConfig(sdlcHome: string, repositories: Record<string, string>): Promise<void> {
  await mkdir(sdlcHome, { recursive: true });
  await writeFile(join(sdlcHome, 'config.json'), JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories }));
}

describe('bundle install and bundle list (WI-0280)', () => {
  // SDLC-TEST-CASE: WI-0280-10000000_TC-INSTALL-CREATE
  it('WI-0280-10000000_TC-INSTALL-CREATE creates the directory with the source files, and a second install reports unchanged and modifies nothing', async () => {
    const { parent, sdlcHome, environment } = await sandbox();
    const bundle = await bundleIn(parent, 'source');
    const outsideBefore = await readFile(bundle.outsideFile, 'utf8');

    const first = await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment);
    expect(first.stderr).toEqual([]);
    expect(first.code).toBe(0);
    expect(installJson(first)).toEqual({ schema: INSTALL_SCHEMA, status: 'created', id: bundle.id, version: bundle.version, path: join(sdlcHome, bundle.id) });
    const installed = join(sdlcHome, bundle.id);
    expect(await treeDifferences(bundle.directory, installed)).toEqual([]);
    expect(await readlink(join(installed, 'node_modules', 'outside-link'))).toBe(bundle.outsideFile);
    expect(await readlink(join(installed, 'node_modules', '.bin', 'pkg'))).toBe('../pkg/index.js');
    expect(await readFile(bundle.outsideFile, 'utf8')).toBe(outsideBefore);
    expect(await entriesOf(join(sdlcHome, '.staging'))).toEqual([]);
    expect(await entriesOf(sdlcHome)).toEqual(['.staging', bundle.id]);

    const homeBefore = await snapshotTree(sdlcHome);
    const second = await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment);
    expect(second.stderr).toEqual([]);
    expect(second.code).toBe(0);
    expect(installJson(second)).toEqual({ schema: INSTALL_SCHEMA, status: 'unchanged', id: bundle.id, version: bundle.version, path: installed });
    expect(await snapshotTree(sdlcHome)).toEqual(homeBefore);

    const human = await runCli(['bundle', 'install', '--bundle', bundle.directory], environment);
    expect(human.stdout).toEqual([`unchanged ${bundle.id} ${installed}`]);
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-HOME-LOCATION
  it('WI-0280-10000000_TC-HOME-LOCATION installs into SDLC_HOME when it is set and into ~/.sdlc otherwise', async () => {
    const first = await sandbox();
    const bundle = await bundleIn(first.parent, 'source');
    const unset: Environment = { home: first.home };
    const created = await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], unset);
    expect(created.code).toBe(0);
    expect(installJson(created).path).toBe(join(first.home, '.sdlc', bundle.id));
    expect((await lstat(join(first.home, '.sdlc', bundle.id, 'bundle.json'))).isFile()).toBe(true);
    const listed = await runCli(['bundle', 'list', '--json'], unset);
    expect(listJson(listed).home).toBe(join(first.home, '.sdlc'));
    expect(listJson(listed).bundles.map((entry) => entry.id)).toEqual([bundle.id]);
    // An empty SDLC_HOME counts as unset.
    const empty = await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], { home: first.home, sdlcHome: '' });
    expect(installJson(empty).status).toBe('unchanged');
    expect(installJson(empty).path).toBe(join(first.home, '.sdlc', bundle.id));

    const second = await sandbox();
    const other = await bundleIn(second.parent, 'source');
    const set = await runCli(['bundle', 'install', '--bundle', other.directory, '--json'], second.environment);
    expect(set.code).toBe(0);
    expect(installJson(set).path).toBe(join(second.sdlcHome, other.id));
    expect((await lstat(join(second.sdlcHome, other.id, 'bundle.json'))).isFile()).toBe(true);
    await expect(lstat(join(second.home, '.sdlc'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-READ-ONLY
  it.skipIf(superuser)('WI-0280-10000000_TC-READ-ONLY cannot write to an installed bundle, and its files stay readable and executable', async () => {
    const { parent, sdlcHome, environment } = await sandbox();
    const bundle = await bundleIn(parent, 'source');
    expect((await runCli(['bundle', 'install', '--bundle', bundle.directory], environment)).code).toBe(0);
    const installed = join(sdlcHome, bundle.id);
    const before = await snapshotTree(installed);

    const denied = { code: expect.stringMatching(/^(EACCES|EPERM)$/u) };
    await expect(writeFile(join(installed, 'SKILL.md'), 'changed')).rejects.toMatchObject(denied);
    await expect(writeFile(join(installed, 'new-file.txt'), 'new')).rejects.toMatchObject(denied);
    await expect(writeFile(join(installed, 'schemas', 'nested', 'new-file.txt'), 'new')).rejects.toMatchObject(denied);
    await expect(writeFile(join(installed, 'bin', 'new-file.txt'), 'new')).rejects.toMatchObject(denied);
    await expect(rm(join(installed, 'SKILL.md'))).rejects.toMatchObject(denied);
    await expect(rm(join(installed, 'schemas', 'nested', 'deeper', 'schema.json'))).rejects.toMatchObject(denied);
    await expect(rm(join(installed, 'bundle.json'))).rejects.toMatchObject(denied);
    expect(await snapshotTree(installed)).toEqual(before);

    for (const entry of bundle.manifest.files) {
      expect((await readFile(join(installed, entry.path))).length).toBeGreaterThan(0);
      expect(((await stat(join(installed, entry.path))).mode & 0o111) !== 0).toBe(entry.mode === '755');
    }
    expect(bundle.executables).toEqual(['bin/cli.js']);
    expect((await readFile(join(installed, 'bundle.json'), 'utf8')).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-KILL-AFTER-STAGING
  it('WI-0280-10000000_TC-KILL-AFTER-STAGING leaves no installed directory after a kill once staging completed, and the next install succeeds', async () => {
    const { parent, sdlcHome, environment } = await sandbox();
    const bundle = await bundleIn(parent, 'source');

    const killed = await runKilledInstall(bundle.directory, environment);
    expect(killed.signal).toBe('SIGKILL');
    expect(killed.stdout).not.toContain('ran to completion');
    await expect(lstat(join(sdlcHome, bundle.id))).rejects.toMatchObject({ code: 'ENOENT' });
    const leftovers = await readdir(join(sdlcHome, '.staging'));
    expect(leftovers).toHaveLength(1);
    // The staged copy is complete, bundle.json included, so the kill came after the staging step.
    expect(await treeDifferences(bundle.directory, join(sdlcHome, '.staging', leftovers[0]!))).toEqual([]);

    const listed = await runCli(['bundle', 'list', '--json'], environment);
    expect(listed.code).toBe(0);
    expect(listJson(listed).bundles).toEqual([]);
    const next = await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment);
    expect(next.code).toBe(0);
    expect(installJson(next).status).toBe('created');
    expect(installJson(await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment)).status).toBe('unchanged');
    expect(await treeDifferences(bundle.directory, join(sdlcHome, bundle.id))).toEqual([]);
    // The read-only leftover of the killed run is made writable before the temporary directory is removed.
    await makeTreeWritable(join(sdlcHome, '.staging'));
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-CONCURRENT
  it('WI-0280-10000000_TC-CONCURRENT converges two concurrent installs of one bundle on one valid directory', async () => {
    // The rename that loses to another install, forced: the install runs to its rename while a second install completes.
    const forced = await sandbox();
    const bundle = await bundleIn(forced.parent, 'source');
    let inner: Awaited<ReturnType<typeof installBundle>> | undefined;
    const outer = await installBundle(bundle.directory, { home: forced.sdlcHome, afterStaging: async () => { inner = await installBundle(bundle.directory, { home: forced.sdlcHome }); } });
    expect(inner?.status).toBe('created');
    expect(outer.status).toBe('unchanged');
    expect(await entriesOf(join(forced.sdlcHome, '.staging'))).toEqual([]);
    expect(await treeDifferences(bundle.directory, join(forced.sdlcHome, bundle.id))).toEqual([]);

    // Two processes started together, repeated so that the window of the rename is hit.
    for (let round = 0; round < 3; round += 1) {
      const { parent, sdlcHome, environment } = await sandbox();
      const source = await bundleIn(parent, 'source');
      const args = ['bundle', 'install', '--bundle', source.directory, '--json'];
      const runs = await Promise.all([runCliChild(args, environment), runCliChild(args, environment)]);
      expect(runs.map((run) => run.code)).toEqual([0, 0]);
      expect(runs.map((run) => (JSON.parse(run.stdout) as { status: string }).status).sort()).toEqual(['created', 'unchanged']);
      expect(await treeDifferences(source.directory, join(sdlcHome, source.id))).toEqual([]);
      expect(installJson(await runCli(args, environment)).status).toBe('unchanged');
      expect(await entriesOf(join(sdlcHome, '.staging'))).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-VERIFY-EXISTING
  it('WI-0280-10000000_TC-VERIFY-EXISTING fails an install whose installed directory disagrees with its manifest and leaves the home as it is', async () => {
    const alterations: Record<string, (installed: string, bundle: FixtureBundle) => Promise<void>> = {
      'a listed file altered': async (installed) => { await chmod(join(installed, 'SKILL.md'), 0o644); await writeFile(join(installed, 'SKILL.md'), 'altered\n'); },
      'a sha256 entry of the manifest altered': async (installed) => {
        await chmod(installed, 0o755);
        await chmod(join(installed, 'bundle.json'), 0o644);
        await rewriteManifest(installed, (manifest) => { manifest.files[0].sha256 = '0'.repeat(64); });
      },
    };
    for (const [name, alter] of Object.entries(alterations)) {
      const { parent, sdlcHome, environment } = await sandbox();
      const bundle = await bundleIn(parent, 'source');
      expect((await runCli(['bundle', 'install', '--bundle', bundle.directory], environment)).code, name).toBe(0);
      const installed = join(sdlcHome, bundle.id);
      await alter(installed, bundle);
      const before = await snapshotTree(sdlcHome);

      const run = await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment);
      expect(run.code, name).toBe(1);
      expect(run.stdout, name).toEqual([]);
      expect(run.stderr, name).toHaveLength(1);
      expect(run.stderr[0], name).toContain(bundle.id);
      expect(await snapshotTree(sdlcHome), name).toEqual(before);
      expect(await entriesOf(join(sdlcHome, '.staging')), name).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-VERIFY-SOURCE
  it('WI-0280-10000000_TC-VERIFY-SOURCE installs nothing from a source bundle that disagrees with its manifest', async () => {
    const variations: Record<string, (source: FixtureBundle) => Promise<void>> = {
      'a listed file altered': async (source) => { await writeFile(join(source.directory, 'SKILL.md'), 'altered\n'); },
      'a listed file missing': async (source) => { await rm(join(source.directory, 'schemas', 'nested', 'deeper', 'schema.json')); },
      'a listed file replaced by a symbolic link': async (source) => { await rm(join(source.directory, 'SKILL.md')); await symlink(source.outsideFile, join(source.directory, 'SKILL.md')); },
      'hash altered': async (source) => rewriteManifest(source.directory, (manifest) => { manifest.hash = `${manifest.hash.slice(0, 63)}${manifest.hash.endsWith('0') ? '1' : '0'}`; }),
      'a files sha256 altered': async (source) => rewriteManifest(source.directory, (manifest) => { manifest.files[1].sha256 = '1'.repeat(64); }),
      'bundle.json missing': async (source) => { await rm(join(source.directory, 'bundle.json')); },
      'bundle.json lacking a required property': async (source) => rewriteManifest(source.directory, (manifest) => { delete manifest.node; }),
    };
    for (const [name, vary] of Object.entries(variations)) {
      for (const homeExists of [false, true]) {
        const { parent, sdlcHome, environment } = await sandbox();
        if (homeExists) {
          await mkdir(sdlcHome);
          await writeFile(join(sdlcHome, 'unrelated.txt'), 'unrelated\n');
        }
        const source = await bundleIn(parent, 'source');
        await vary(source);
        const before = homeExists ? await snapshotTree(sdlcHome) : undefined;

        const run = await runCli(['bundle', 'install', '--bundle', source.directory, '--json'], environment);
        const label = `${name}, home ${homeExists ? 'exists' : 'absent'}`;
        expect(run.code, label).toBe(1);
        expect(run.stdout, label).toEqual([]);
        expect(run.stderr, label).toHaveLength(1);
        expect(run.stderr[0], label).not.toContain('\n');
        if (before === undefined) await expect(lstat(sdlcHome), label).rejects.toMatchObject({ code: 'ENOENT' });
        else expect(await snapshotTree(sdlcHome), label).toEqual(before);
      }
    }
    // An unaltered copy of the same bundle installs.
    const { parent, environment } = await sandbox();
    const clean = await bundleIn(parent, 'source');
    expect(installJson(await runCli(['bundle', 'install', '--bundle', clean.directory, '--json'], environment)).status).toBe('created');
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-LIST-BUNDLES
  it('WI-0280-10000000_TC-LIST-BUNDLES lists the installed ids with their sizes and ignores everything else', async () => {
    const { parent, sdlcHome, environment } = await sandbox();
    const first = await bundleIn(parent, 'first', { version: '0.1.0', variant: 'a' });
    const second = await bundleIn(parent, 'second', { version: '0.2.0', variant: 'b' });
    // Installed in the reverse order of the ids.
    for (const bundle of [second, first]) expect((await runCli(['bundle', 'install', '--bundle', bundle.directory], environment)).code).toBe(0);
    await mkdir(join(sdlcHome, '.staging', 'leftover'), { recursive: true });
    await writeFile(join(sdlcHome, '.staging', 'leftover', 'file.txt'), 'x'.repeat(100));
    await writeFile(join(sdlcHome, '0.3.0-0123456789ab'), 'a plain file named like an id');
    await mkdir(join(sdlcHome, 'not-a-bundle'));
    await writeFile(join(sdlcHome, 'not-a-bundle', 'bundle.json'), '{}');
    await mkdir(join(sdlcHome, '0.4.0-0123456789ab'));

    const ids = [first.id, second.id].sort();
    const expected = ids.map((id) => ({ id, size: id === first.id ? first.regularBytes : second.regularBytes }));
    const json = await runCli(['bundle', 'list', '--json'], environment);
    expect(json.code).toBe(0);
    expect(listJson(json).home).toBe(sdlcHome);
    expect(listJson(json).bundles.map(({ id, sizeBytes }) => ({ id, size: sizeBytes }))).toEqual(expected);
    const human = await runCli(['bundle', 'list'], environment);
    expect(human.code).toBe(0);
    expect(human.stdout).toHaveLength(2);
    expected.forEach(({ id, size }, index) => {
      expect(human.stdout[index]).toContain(id);
      expect(human.stdout[index]).toContain(String(size));
    });

    for (const emptyHome of [join(parent, 'empty'), join(parent, 'absent')]) {
      if (emptyHome.endsWith('empty')) await mkdir(emptyHome);
      const environmentOfEmpty: Environment = { home: environment.home, sdlcHome: emptyHome };
      const jsonEmpty = await runCli(['bundle', 'list', '--json'], environmentOfEmpty);
      expect(jsonEmpty.code).toBe(0);
      expect(listJson(jsonEmpty).bundles).toEqual([]);
      const humanEmpty = await runCli(['bundle', 'list'], environmentOfEmpty);
      expect(humanEmpty.code).toBe(0);
      expect(humanEmpty.stdout).toEqual([`No bundles installed in ${emptyHome}.`]);
    }
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-LIST-REFERENCES
  it('WI-0280-10000000_TC-LIST-REFERENCES names the registered repositories whose pin references a bundle', async () => {
    const { parent, home, sdlcHome, environment } = await sandbox();
    const first = await bundleIn(parent, 'first', { version: '0.1.0', variant: 'a' });
    const second = await bundleIn(parent, 'second', { version: '0.2.0', variant: 'b' });
    for (const bundle of [first, second]) expect((await runCli(['bundle', 'install', '--bundle', bundle.directory], environment)).code).toBe(0);

    const git = async (root: string, args: readonly string[]): Promise<void> => {
      await execFileAsync('git', ['-C', root, '-c', 'user.name=bundle tests', '-c', 'user.email=bundle-tests@example.invalid', '-c', 'commit.gpgsign=false', ...args], { env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } });
    };
    const repository = async (name: string, files: Record<string, string>, branch = 'master'): Promise<string> => {
      const root = join(parent, name);
      await mkdir(root);
      await git(root, ['init', '--quiet', `--initial-branch=${branch}`]);
      await writeFile(join(root, 'README.md'), `${name}\n`);
      for (const [path, content] of Object.entries(files)) {
        await mkdir(join(root, path, '..'), { recursive: true });
        await writeFile(join(root, path), content);
      }
      await git(root, ['add', '--all']);
      await git(root, ['commit', '--quiet', '-m', 'fixture']);
      return root;
    };
    const pin = (version: string): Record<string, string> => ({ '.sdlc/version.json': `${JSON.stringify({ version })}\n` });
    const pinned = await repository('pinned-repo', pin(first.version));
    const mainBranch = await repository('main-branch-repo', pin(first.version), 'main');
    const notJson = await repository('not-json-repo', { '.sdlc/version.json': 'not json\n' });
    const noPin = await repository('no-pin-repo', {});
    const notAString = await repository('not-a-string-repo', { '.sdlc/version.json': '{"version":1}\n' });
    const otherVersion = await repository('other-version-repo', pin('9.9.9'));
    // A pin that is in the working tree but not committed does not count.
    const uncommitted = await repository('uncommitted-repo', {});
    await mkdir(join(uncommitted, '.sdlc'));
    await writeFile(join(uncommitted, '.sdlc', 'version.json'), `${JSON.stringify({ version: second.version })}\n`);
    await writeConfig(sdlcHome, {
      'pinned-repo': pinned, 'main-branch-repo': mainBranch, 'not-json-repo': notJson, 'no-pin-repo': noPin, 'not-a-string-repo': notAString,
      'other-version-repo': otherVersion, 'uncommitted-repo': uncommitted, 'missing-repo': join(parent, 'does-not-exist'),
    });

    const json = await runCli(['bundle', 'list', '--json'], environment);
    expect(json.stderr).toEqual([]);
    expect(json.code).toBe(0);
    const byId = new Map(listJson(json).bundles.map((bundle) => [bundle.id, bundle.referencedBy]));
    expect(byId.get(first.id)).toEqual(['main-branch-repo', 'pinned-repo']);
    expect(byId.get(second.id)).toEqual([]);
    const human = await runCli(['bundle', 'list'], environment);
    expect(human.code).toBe(0);
    const line = (id: string): string => human.stdout.find((entry) => entry.startsWith(id)) ?? '';
    expect(line(first.id)).toContain('main-branch-repo, pinned-repo');
    expect(line(first.id)).not.toContain('unreferenced');
    expect(line(second.id)).toContain('unreferenced');
  });

  // SDLC-TEST-CASE: WI-0280-10000000_TC-REPORT-SCHEMAS
  it('WI-0280-10000000_TC-REPORT-SCHEMAS validates the --json responses against closed schemas', async () => {
    const { parent, environment } = await sandbox();
    const bundle = await bundleIn(parent, 'source');
    const created = installJson(await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment));
    const unchanged = installJson(await runCli(['bundle', 'install', '--bundle', bundle.directory, '--json'], environment));
    const withBundles = listJson(await runCli(['bundle', 'list', '--json'], environment));
    const empty = listJson(await runCli(['bundle', 'list', '--json'], { home: environment.home, sdlcHome: join(parent, 'empty') }));
    expect([created.status, unchanged.status]).toEqual(['created', 'unchanged']);
    expect(withBundles.bundles).toHaveLength(1);
    expect(empty.bundles).toEqual([]);

    for (const [path, id, responses] of [[INSTALL_SCHEMA_PATH, INSTALL_SCHEMA, [created, unchanged]], [LIST_SCHEMA_PATH, LIST_SCHEMA, [withBundles, empty]]] as const) {
      const schema = JSON.parse(await readFile(join(process.cwd(), 'schemas', path), 'utf8')) as { $id: string; additionalProperties: boolean; required: string[] };
      expect(schema.$id).toBe(id);
      expect(schema.additionalProperties).toBe(false);
      for (const response of responses) expect(await validateAgainstSchema(path, response)).toEqual([]);
      const response = responses[0] as Record<string, unknown>;
      for (const property of schema.required) {
        const { [property]: _removed, ...without } = response;
        expect((await validateAgainstSchema(path, without)).length, `${path} without ${property}`).toBeGreaterThan(0);
      }
      expect(schema.required.sort()).toEqual(Object.keys(response).sort());
      expect((await validateAgainstSchema(path, { ...response, unknown: true })).length, `${path} with an unknown property`).toBeGreaterThan(0);
    }
    expect((await validateAgainstSchema(INSTALL_SCHEMA_PATH, { ...created, status: 'replaced' })).length).toBeGreaterThan(0);
    const [entry] = withBundles.bundles;
    expect((await validateAgainstSchema(LIST_SCHEMA_PATH, { ...withBundles, bundles: [{ ...entry, extra: 1 }] })).length).toBeGreaterThan(0);
    for (const property of Object.keys(entry!)) {
      const { [property]: _removed, ...without } = entry as unknown as Record<string, unknown>;
      expect((await validateAgainstSchema(LIST_SCHEMA_PATH, { ...withBundles, bundles: [without] })).length, `a bundle without ${property}`).toBeGreaterThan(0);
    }
  });
});
