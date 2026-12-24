import { chmod, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { installArchive } from '../../src/core/bundle-archive.js';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { bundleMembers, gunzipArchive, overwriteFile, readTarGz, writeTarGz, type TarMember } from '../support/bundle-archive.js';
import {
  build, createFakeYarn, createFixtureSource, git, HOOK_WITH_PLACEHOLDER, LIBRARY_WITH_PLACEHOLDER, packageRoot, readManifest, removeTemporaryDirectories as removeFixtureSources,
  SCRIPT_WITH_PLACEHOLDER, type FakeYarn, type FixtureSource, type Manifest,
} from '../support/build-bundle.js';
import {
  entriesOf, makeTreeWritable, removeTemporaryDirectories, rewriteManifest, runCli, sha256, snapshotTree, temporaryDirectory, type CliRun,
} from '../support/bundle-install.js';
import { commitFiles, createRepository } from '../support/repository-registry.js';
import { bindingDocument, copyShim, runShim } from '../support/sdlc-shim.js';

// WI-0355: `sdlc bundle pack` writes a portable archive and `sdlc bundle install` puts the final path of the installing home
// into it. The bundles are built by the scripts/build-bundle.mjs of a fixture source repository with the fake yarn of
// tests/support/build-bundle.ts; every command runs with a temporary HOME and SDLC_HOME and without SDLC_CONFIG, so the real
// ~/.sdlc, ~/.claude, the real yarn and the network are never used.

vi.setConfig({ testTimeout: 180_000 });

const MANIFEST_SCHEMA = 'sdlc-bundle/v1/sdlc-bundle.schema.json';
const DERIVATION = '$HOME/.claude/agents';

interface Home {
  readonly parent: string;
  /** The temporary HOME. */
  readonly userHome: string;
  /** SDLC_HOME. */
  readonly sdlcHome: string;
}

async function newHome(name = 'sdlc-home'): Promise<Home> {
  const parent = await temporaryDirectory('sdlc-wi0355-');
  const userHome = join(parent, 'home');
  await mkdir(userHome);
  return { parent, userHome, sdlcHome: join(parent, name) };
}

function cli(home: Home, args: readonly string[]): Promise<CliRun> {
  return runCli(args, { home: home.userHome, sdlcHome: home.sdlcHome });
}

interface Fixture {
  readonly fixture: FixtureSource;
  readonly yarn: FakeYarn;
}

async function fixtureSource(): Promise<Fixture> {
  const fixture = await createFixtureSource();
  return { fixture, yarn: await createFakeYarn(fixture.parent) };
}

interface Built {
  readonly out: string;
  readonly manifest: Manifest;
}

/** Build the fixture commit into a new directory below the home's parent, with the HOME of `home` and the given final-path arguments. */
async function buildBundle(from: Fixture, home: Home, name: string, args: readonly string[]): Promise<Built> {
  const out = join(home.parent, name);
  vi.stubEnv('HOME', home.userHome);
  try {
    const result = await build(from.fixture.source, out, { yarn: from.yarn, extraArguments: args });
    expect(result.code, result.stderr).toBe(0);
  } finally {
    vi.unstubAllEnvs();
  }
  return { out, manifest: await readManifest(out) };
}

async function installDirectory(home: Home, directory: string): Promise<CliRun> {
  const run = await cli(home, ['bundle', 'install', '--bundle', directory, '--json']);
  expect(run.stderr).toEqual([]);
  expect(run.code).toBe(0);
  return run;
}

/** Build for `home` and install there. */
async function builtAndInstalled(from: Fixture, home: Home, name = 'out'): Promise<Built> {
  const built = await buildBundle(from, home, name, ['--final-home', home.sdlcHome]);
  await installDirectory(home, built.out);
  return built;
}

interface Packed {
  readonly archive: string;
  readonly bytes: Buffer;
  readonly hash: string;
  readonly report: { readonly sha256: string; readonly id: string };
}

async function pack(home: Home, id: string, name = 'bundle.tar.gz'): Promise<Packed> {
  const archive = join(home.parent, name);
  const run = await cli(home, ['bundle', 'pack', '--id', id, '--out', archive, '--json']);
  expect(run.stderr).toEqual([]);
  expect(run.code).toBe(0);
  const bytes = await readFile(archive);
  return { archive, bytes, hash: sha256(bytes), report: JSON.parse(run.stdout.join('\n')) as Packed['report'] };
}

function installPacked(home: Home, packed: Pick<Packed, 'archive' | 'hash'>): Promise<CliRun> {
  return cli(home, ['bundle', 'install', '--archive', packed.archive, '--expect-hash', packed.hash, '--json']);
}

/** Exit status 1, nothing on standard output and one line on standard error, which is returned. */
function refusal(run: CliRun): string {
  expect(run.code).toBe(1);
  expect(run.stdout).toEqual([]);
  expect(run.stderr).toHaveLength(1);
  expect(run.stderr[0]).not.toContain('\n');
  return run.stderr[0]!;
}

function differing(manifest: Manifest): string[] {
  return manifest.files.filter((file) => file.installedSha256 !== file.sha256).map((file) => file.path);
}

function memberFiles(bytes: Buffer): Map<string, Buffer> {
  return new Map(readTarGz(bytes).filter((member) => member.type === 'file').map((member) => [member.name, member.content!]));
}

/** The listed files and bundle.json of `installed` have the bytes and the execute bits of those of the build output `built`. */
async function expectSameAsBuild(installed: string, built: string): Promise<void> {
  const manifest = await readManifest(installed);
  for (const path of [...manifest.files.map((file) => file.path), 'bundle.json']) {
    expect((await readFile(join(installed, path))).equals(await readFile(join(built, path))), path).toBe(true);
    expect((await stat(join(installed, path))).mode & 0o111, path).toBe((await stat(join(built, path))).mode & 0o111);
  }
}

/** Every regular file below `root`, node_modules included, whose bytes hold `needle`. */
async function filesHolding(root: string, needle: string): Promise<string[]> {
  const found: string[] = [];
  for (const [path, entry] of Object.entries(await snapshotTree(root))) {
    if (entry.type === 'file' && (await readFile(join(root, path))).includes(needle)) found.push(path);
  }
  return found;
}

/** Write the members of an archive into an empty directory, with their modes. */
async function extractMembers(members: readonly TarMember[], directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const member of members) {
    const target = join(directory, member.name);
    if (member.type === 'directory') await mkdir(target, { recursive: true });
    else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, member.content!);
      await chmod(target, member.mode ?? 0o644);
    }
  }
}

async function writeArchive(path: string, members: readonly TarMember[]): Promise<Pick<Packed, 'archive' | 'hash'>> {
  const bytes = writeTarGz(members);
  await writeFile(path, bytes);
  return { archive: path, hash: sha256(bytes) };
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

/** A bundle built for home A, installed there and packed: shared by the cases that change neither. */
let shared: { readonly from: Fixture; readonly a: Home; readonly built: Built; readonly packed: Packed };

beforeAll(async () => {
  const from = await fixtureSource();
  const a = await newHome('sdlc-home-a');
  const built = await builtAndInstalled(from, a);
  shared = { from, a, built, packed: await pack(a, built.manifest.id) };
}, 180_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  // Makes the installed, read-only bundles writable before it removes them.
  await removeTemporaryDirectories();
  await removeFixtureSources();
}, 180_000);

describe('the portable bundle archive (WI-0355)', () => {
  // SDLC-TEST-CASE: WI-0355-10000000_TC-PACK-PORTABLE
  it('WI-0355-10000000_TC-PACK-PORTABLE packs every listed file with its sha256 bytes, a manifest marked portable and no path of the building machine', async () => {
    const { a, built, from } = shared;
    const { id } = built.manifest;
    const installed = join(a.sdlcHome, id);
    const before = await snapshotTree(installed);

    const out = join(a.parent, 'portable.tar.gz');
    const run = await cli(a, ['bundle', 'pack', '--id', id, '--out', out, '--json']);
    expect(run.stderr).toEqual([]);
    expect(run.code).toBe(0);
    const bytes = await readFile(out);
    expect((JSON.parse(run.stdout.join('\n')) as { sha256: string }).sha256).toBe(sha256(bytes));
    expect(await snapshotTree(installed)).toEqual(before);

    const manifest = await readManifest(installed);
    const changed = differing(manifest);
    for (const prefix of ['.claude/agents/', 'scripts/', '.claude/hooks/', '.claude/scripts/']) {
      expect(changed.some((path) => path.startsWith(prefix)), prefix).toBe(true);
    }
    for (const path of [SCRIPT_WITH_PLACEHOLDER, HOOK_WITH_PLACEHOLDER, LIBRARY_WITH_PLACEHOLDER]) expect(changed).toContain(path);
    const files = memberFiles(bytes);
    for (const entry of manifest.files) expect(sha256(files.get(entry.path)!), entry.path).toBe(entry.sha256);
    const archived = JSON.parse(files.get('bundle.json')!.toString('utf8')) as Record<string, unknown>;
    expect(archived).toEqual({ ...manifest, portable: true, files: manifest.files.map((file) => ({ ...file, installedSha256: file.sha256 })) });
    expect(await validateAgainstSchema(MANIFEST_SCHEMA, archived, packageRoot)).toEqual([]);

    const paths = [a.sdlcHome, a.userHome, built.out, from.fixture.source];
    const needles = [...new Set([...paths, ...(await Promise.all(paths.map((path) => realpath(path))))])];
    const search = (content: Buffer): string[] => needles.filter((needle) => content.includes(needle));
    const members = readTarGz(bytes);
    expect(members.some((member) => member.name.startsWith('node_modules/') && member.type === 'file')).toBe(true);
    for (const member of members) {
      expect(search(Buffer.from(member.name)), member.name).toEqual([]);
      if (member.content !== undefined) expect(search(member.content), member.name).toEqual([]);
    }
    expect(search(gunzipArchive(bytes))).toEqual([]);
    // The search can fail: the same search finds a path planted in a copy of a member, and finds the paths in the installed bundle.
    expect(search(Buffer.concat([files.get('bundle.json')!, Buffer.from(a.sdlcHome)]))).toContain(a.sdlcHome);
    expect((await filesHolding(installed, a.sdlcHome)).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-PACK-NOT-RESTORABLE
  it('WI-0355-10000000_TC-PACK-NOT-RESTORABLE refuses a bundle built for another final path, names the file and writes no archive', async () => {
    const home = await newHome();
    const built = await buildBundle(shared.from, home, 'out', ['--final-path', join(home.parent, 'elsewhere', 'bundle')]);
    await installDirectory(home, built.out);
    const directory = join(home.parent, 'archives');
    await mkdir(directory);

    const line = refusal(await cli(home, ['bundle', 'pack', '--id', built.manifest.id, '--out', join(directory, 'bundle.tar.gz')]));
    const files = differing(built.manifest);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((path) => line.includes(path))).toHaveLength(1);
    expect(await readdir(directory)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-INSTALL-RELOCATES
  it('WI-0355-10000000_TC-INSTALL-RELOCATES installs an archive packed under one home into another as a build for that home gives it, with one id and hash', async () => {
    const { from, a, built, packed } = shared;
    const { id, hash, version } = built.manifest;
    const b = await newHome('sdlc-home-b');

    const first = await installPacked(b, packed);
    expect(first.stderr).toEqual([]);
    expect(first.code).toBe(0);
    const installed = join(b.sdlcHome, id);
    expect(JSON.parse(first.stdout.join('\n'))).toMatchObject({ status: 'created', id, path: installed });
    const forB = await buildBundle(from, b, 'out-b', ['--final-home', b.sdlcHome]);
    await expectSameAsBuild(installed, forB.out);
    const manifest = await readManifest(installed);
    expect(manifest).not.toHaveProperty('portable');
    expect(await filesHolding(installed, a.sdlcHome)).toEqual([]);
    expect(await filesHolding(installed, `${installed}/.claude/agents`)).toContain('.claude/agents/sdlc-implementer.md');
    for (const path of await filesHolding(installed, DERIVATION)) expect(path.startsWith('.claude/agents/'), path).toBe(false);

    const before = await snapshotTree(b.sdlcHome);
    const second = await installPacked(b, packed);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout.join('\n'))).toMatchObject({ status: 'unchanged', id });
    expect(await snapshotTree(b.sdlcHome)).toEqual(before);

    const shim = await copyShim(join(b.parent, 'shim'));
    const chosen = await runShim(shim, { args: ['version', '--json'], cwd: b.userHome, userHome: b.userHome, sdlcHome: b.sdlcHome, env: { SDLC_BUNDLE: id } });
    expect(chosen.code, chosen.stderr).toBe(0);
    expect(JSON.parse(chosen.stdout)).toMatchObject({ id });
    const bound = await createRepository(b.parent, 'bound');
    await commitFiles(bound, { '.sdlc/binding.json': `${JSON.stringify(bindingDocument({ id, version, hash }), null, 2)}\n` }, 'bind');
    const pinned = await runShim(shim, { args: ['version', '--json'], cwd: bound, userHome: b.userHome, sdlcHome: b.sdlcHome });
    expect(pinned.code, pinned.stderr).toBe(0);
    expect(JSON.parse(pinned.stdout)).toMatchObject({ id, source: 'pin' });

    const c = await newHome('sdlc-home-c');
    expect((await installPacked(c, packed)).code).toBe(0);
    const archived = JSON.parse(memberFiles(packed.bytes).get('bundle.json')!.toString('utf8')) as Manifest;
    for (const other of [archived, manifest, await readManifest(join(c.sdlcHome, id)), forB.manifest]) {
      expect([other.id, other.hash]).toEqual([id, hash]);
    }
    const fresh = await newHome();
    const printed = await cli(fresh, ['bundle', 'install', '--archive', packed.archive, '--print-id']);
    expect(printed.code).toBe(0);
    expect(printed.stdout).toEqual([id]);
    expect(await exists(fresh.sdlcHome)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-INSTALL-ATOMIC
  it('WI-0355-10000000_TC-INSTALL-ATOMIC has the final path in the staged copy before the rename and no <home>/<id> before it', async () => {
    const { built, packed } = shared;
    const { id } = built.manifest;
    const agent = '.claude/agents/sdlc-implementer.md';
    const b = await newHome('sdlc-home-b');
    const target = join(b.sdlcHome, id);
    const seen: { targetExists?: boolean; agent?: string; manifest?: Manifest; agentSha256?: string } = {};

    await expect(installArchive(packed.archive, {
      home: b.sdlcHome,
      expectHash: packed.hash,
      afterStaging: async (staging) => {
        seen.targetExists = await exists(target);
        const bytes = await readFile(join(staging, agent));
        seen.agent = bytes.toString('utf8');
        seen.agentSha256 = sha256(bytes);
        seen.manifest = await readManifest(staging);
        throw new Error('the install is stopped after the staging');
      },
    })).rejects.toThrow('the install is stopped after the staging');

    expect(seen.targetExists).toBe(false);
    expect(seen.agent).toContain(`${target}/.claude/agents`);
    expect(seen.agent).not.toContain(DERIVATION);
    expect(seen.manifest).not.toHaveProperty('portable');
    expect(seen.manifest!.files.find((file) => file.path === agent)?.installedSha256).toBe(seen.agentSha256);
    expect(await exists(target)).toBe(false);
    expect(await entriesOf(join(b.sdlcHome, '.staging'))).toEqual([]);

    const run = await installPacked(b, packed);
    expect(run.code, run.stderr.join('\n')).toBe(0);
    expect(JSON.parse(run.stdout.join('\n'))).toMatchObject({ status: 'created', id });
    await expect(writeFile(join(target, agent), 'changed\n')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(writeFile(join(target, 'new-file'), 'new\n')).rejects.toMatchObject({ code: 'EACCES' });
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-INSTALL-EXTRACTED-DIRECTORY
  it('WI-0355-10000000_TC-INSTALL-EXTRACTED-DIRECTORY puts the final path in place for bundle install --bundle of the extracted members', async () => {
    const { from, built, packed } = shared;
    const { id } = built.manifest;
    const d = await newHome('sdlc-home-d');
    const extracted = join(d.parent, 'extracted');
    await extractMembers(readTarGz(packed.bytes), extracted);
    const before = await snapshotTree(extracted);

    const run = await installDirectory(d, extracted);
    const installed = join(d.sdlcHome, id);
    expect(JSON.parse(run.stdout.join('\n'))).toMatchObject({ status: 'created', id, path: installed });
    const forD = await buildBundle(from, d, 'out-d', ['--final-home', d.sdlcHome]);
    await expectSameAsBuild(installed, forD.out);
    expect(await readManifest(installed)).not.toHaveProperty('portable');
    expect(await snapshotTree(extracted)).toEqual(before);
    // The archive itself still installs into another new home.
    expect((await installPacked(await newHome('sdlc-home-other'), packed)).code).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-INSTALL-REFUSALS
  it('WI-0355-10000000_TC-INSTALL-REFUSALS installs nothing under a final path the build would refuse or from a manifest that disagrees with the portable form', async () => {
    const { from, built, packed } = shared;
    const { id } = built.manifest;
    const nothingCreated = async (home: Home): Promise<void> => {
      expect(await exists(join(home.sdlcHome, id)), home.sdlcHome).toBe(false);
      expect(await entriesOf(join(home.sdlcHome, '.staging')), home.sdlcHome).toEqual([]);
      expect(await entriesOf(home.sdlcHome), home.sdlcHome).toEqual([]);
    };

    for (const character of ['$', "'", '"', '`', '\\', '\n']) {
      const home = await newHome(`sdlc-home-${character}-x`);
      const line = refusal(await installPacked(home, packed));
      // A line break, a double quote and a backslash are shown escaped, so that the message stays one line.
      expect(line, JSON.stringify(character)).toContain(JSON.stringify(join(home.sdlcHome, id)).slice(1, -1));
      await nothingCreated(home);
    }

    const elsewhere = await newHome();
    const other = await buildBundle(from, elsewhere, 'out', ['--final-path', join(elsewhere.parent, 'elsewhere', 'bundle')]);
    const control = await newHome();
    await installDirectory(control, other.out);
    await rewriteManifest(other.out, (manifest) => { manifest.portable = true; });
    const changed = differing(other.manifest);
    const archive = await writeArchive(join(elsewhere.parent, 'disagrees.tar.gz'), await bundleMembers(other.out));
    const directoryHome = await newHome();
    const archiveHome = await newHome();
    for (const [home, run] of [
      [directoryHome, await cli(directoryHome, ['bundle', 'install', '--bundle', other.out, '--json'])],
      [archiveHome, await installPacked(archiveHome, archive)],
    ] as const) {
      const line = refusal(run);
      expect(changed.filter((path) => line.includes(path))).toHaveLength(1);
      await nothingCreated(home);
    }
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-REPRODUCIBLE
  it('WI-0355-10000000_TC-REPRODUCIBLE packs two builds of one commit, made at different times for different homes, to the same bytes', async () => {
    const from = await fixtureSource();
    const a = await newHome('sdlc-home-a');
    const b = await newHome('sdlc-home-b');
    const first = await builtAndInstalled(from, a, 'out-first');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = await builtAndInstalled(from, b, 'out-second');
    const packedA = await pack(a, first.manifest.id);
    const packedB = await pack(b, second.manifest.id);

    expect(packedA.bytes.equals(packedB.bytes)).toBe(true);
    expect(packedB.report.sha256).toBe(packedA.report.sha256);
    expect([second.manifest.id, second.manifest.hash]).toEqual([first.manifest.id, first.manifest.hash]);
    const committed = new Date(await git(from.fixture.source, ['show', '-s', '--format=%cI', 'HEAD'])).toISOString();
    for (const built of [first, second]) {
      expect(built.manifest.builtAt).toBe(committed);
      expect(await validateAgainstSchema(MANIFEST_SCHEMA, built.manifest, packageRoot)).toEqual([]);
    }

    const script = join(from.fixture.source, SCRIPT_WITH_PLACEHOLDER);
    await writeFile(script, `${await readFile(script, 'utf8')}// a later commit\n`);
    await git(from.fixture.source, ['add', '--', SCRIPT_WITH_PLACEHOLDER]);
    await git(from.fixture.source, ['commit', '--quiet', '--no-verify', '-m', 'a later commit']);
    const c = await newHome('sdlc-home-c');
    const later = await builtAndInstalled(from, c, 'out-later');
    const packedC = await pack(c, later.manifest.id);
    expect(later.manifest.id).not.toBe(first.manifest.id);
    expect(packedC.report.sha256).not.toBe(packedA.report.sha256);
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-NATIVE-FILE
  it('WI-0355-10000000_TC-NATIVE-FILE refuses a bundle whose node_modules holds a native file and names the file', async () => {
    const bundleWith = async (path?: string, content?: Buffer): Promise<{ home: Home; id: string }> => {
      const home = await newHome();
      const built = await buildBundle(shared.from, home, 'out', ['--final-home', home.sdlcHome]);
      if (path !== undefined) {
        await mkdir(dirname(join(built.out, path)), { recursive: true });
        await writeFile(join(built.out, path), content!);
      }
      await installDirectory(home, built.out);
      return { home, id: built.manifest.id };
    };
    const expectRefused = async (home: Home, id: string, path: string): Promise<void> => {
      const directory = join(home.parent, 'archives');
      await mkdir(directory, { recursive: true });
      const line = refusal(await cli(home, ['bundle', 'pack', '--id', id, '--out', join(directory, 'bundle.tar.gz')]));
      expect(line).toContain(path);
      expect(await readdir(directory), path).toEqual([]);
    };

    const nativeFiles: [string, Buffer][] = [
      ['node_modules/native-package/build/Release/addon.node', Buffer.from('arbitrary bytes')],
      ['node_modules/tool-package/bin/tool', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])],
    ];
    for (const [path, content] of nativeFiles) {
      const { home, id } = await bundleWith(path, content);
      await expectRefused(home, id, path);
    }

    // The bundle without an added file is packed. A Mach-O and a PE binary planted into it are refused as well.
    const { home, id } = await bundleWith();
    await pack(home, id, 'without.tar.gz');
    const modules = join(home.sdlcHome, id, 'node_modules');
    await makeTreeWritable(join(home.sdlcHome, id));
    for (const [path, magic] of [['tool-package/bin/mac', [0xcf, 0xfa, 0xed, 0xfe]], ['tool-package/bin/universal', [0xca, 0xfe, 0xba, 0xbe]], ['tool-package/bin/windows', [0x4d, 0x5a, 0x90, 0x00]]] as const) {
      const file = join(modules, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, Buffer.from(magic));
      await expectRefused(home, id, `node_modules/${path}`);
      await overwriteFile(file, 'a script\n');
    }
    await pack(home, id, 'again.tar.gz');
  });

  // SDLC-TEST-CASE: WI-0355-10000000_TC-EARLIER-FORMS
  it('WI-0355-10000000_TC-EARLIER-FORMS installs a directory and an archive without portable byte for byte, and runs and packs a bundle installed earlier', async () => {
    const { from } = shared;
    const origin = await newHome();
    const built = await buildBundle(from, origin, 'out', ['--final-path', join(origin.parent, 'elsewhere', 'bundle')]);
    const { id } = built.manifest;
    expect(built.manifest).not.toHaveProperty('portable');
    const directoryHome = await newHome();
    const archiveHome = await newHome();
    const archive = await writeArchive(join(origin.parent, 'earlier.tar.gz'), await bundleMembers(built.out));
    const runs = [[directoryHome, await installDirectory(directoryHome, built.out)], [archiveHome, await installPacked(archiveHome, archive)]] as const;
    for (const [home, run] of runs) {
      expect(run.code, run.stderr.join('\n')).toBe(0);
      expect(JSON.parse(run.stdout.join('\n'))).toMatchObject({ status: 'created', id });
      const installed = join(home.sdlcHome, id);
      await expectSameAsBuild(installed, built.out);
      expect(await filesHolding(installed, join(origin.parent, 'elsewhere', 'bundle'))).toContain('.claude/agents/sdlc-implementer.md');
      expect(await filesHolding(installed, home.sdlcHome)).toEqual([]);
    }

    const e = await newHome('sdlc-home-e');
    const earlier = await buildBundle(from, e, 'out', ['--final-home', e.sdlcHome]);
    await rewriteManifest(earlier.out, (manifest) => { manifest.builtAt = '2020-01-02T03:04:05.678Z'; });
    await mkdir(join(earlier.out, 'node_modules', '.bin'), { recursive: true });
    await symlink('../runtime-marker/package.json', join(earlier.out, 'node_modules', '.bin', 'tool'));
    await installDirectory(e, earlier.out);
    const again = await installDirectory(e, earlier.out);
    expect(JSON.parse(again.stdout.join('\n'))).toMatchObject({ status: 'unchanged', id: earlier.manifest.id });
    const shim = await copyShim(join(e.parent, 'shim'));
    const version = await runShim(shim, { args: ['version'], cwd: e.userHome, userHome: e.userHome, sdlcHome: e.sdlcHome, env: { SDLC_BUNDLE: earlier.manifest.id } });
    expect(version.code, version.stderr).toBe(0);
    expect(version.stdout).toContain(earlier.manifest.id);
    const packed = await pack(e, earlier.manifest.id);
    const names = readTarGz(packed.bytes).map((member) => member.name);
    expect(names).toContain('node_modules/runtime-marker/package.json');
    expect(names).not.toContain('node_modules/.bin/tool');
  });
});
