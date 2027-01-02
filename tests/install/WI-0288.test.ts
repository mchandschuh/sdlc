import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cp, lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  ARCHIVE_URL, CLI, HOOKS, INSTALLER, REPOSITORY_ID, SECOND_ARCHIVE_URL, SOURCE_URL, TEMPLATE, announced, archiveWithOtherHash, bindingFor, bundleVerifies, createClone, createLaterRepository,
  createPinned, createStandIns, createUnrelatedRepository, everything, installPinned, installedHash, packageRoot, resetWorld, runScript, standInEnvironment, startScript, use, waitFor, withCheckoutRenamedAway,
  type Pinned,
} from '../support/bootstrap.js';
import { PLACEHOLDER } from '../support/build-bundle.js';
import { writeFixtureBundle } from '../support/bundle-install.js';
import { cleanupWorlds, commitCount, createConsumer, createWorld, environment, filesContaining, git, readJson, run, snapshotTree, type World } from '../support/installer.js';
import { runCli } from '../support/bundle-install.js';

// Tests of WI-0288: `sdlc bootstrap`, the setup script it writes and the `--from-bundle` mode of scripts/install.mjs.
// Every run uses the temporary HOME, SDLC_HOME (unset, so <HOME>/.sdlc), TMPDIR and fake yarn of one world; the sdlc home is
// emptied before each scenario because the pinned bundle is built for its path. No test uses the network, a real yarn or a
// real remote.

const TRUSTED_SCHEMA = 'sdlc-trusted-sources/v1/sdlc-trusted-sources.schema.json';
const TRUSTED_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/trusted-sources/v1';
const SCRATCH_RULE = '.claude/.scratch/';

let world: World;
let pinned: Pinned;

beforeAll(async () => {
  world = await createWorld();
  await createStandIns(world);
  pinned = await createPinned(world);
}, 300_000);

afterAll(cleanupWorlds, 120_000);

function archiveBinding(options: { readonly commit?: string } = {}) {
  return bindingFor(pinned, { archives: [{ url: ARCHIVE_URL, sha256: pinned.archiveSha256 }], ...options });
}

function archiveStand(): { readonly archives: Record<string, { file: string }> } {
  return { archives: { [ARCHIVE_URL]: { file: pinned.archive } } };
}

async function trustedSources(): Promise<string[]> {
  const document = await readJson<{ schema: string; urls: string[] }>(join(pinned.home, 'trusted-sources.json'));
  expect(await validateAgainstSchema(TRUSTED_SCHEMA, document)).toEqual([]);
  expect(document.schema).toBe(TRUSTED_SCHEMA_ID);
  return document.urls;
}

/** The refusal of a script run: the exit code, nothing on standard output and exactly one line on standard error. */
function expectOneLine(result: { code: number | null; stdout: string; errorLines: string[] }, code: number): string {
  expect(result.code).toBe(code);
  expect(result.stdout).toBe('');
  expect(result.errorLines).toHaveLength(1);
  return result.errorLines[0]!;
}

/** The clone's setup of AC_001 of WI-0288_REQ_005: the shim, links, current.json, the registry entry, the four hooks and the exclude line. */
async function expectSetUp(clone: string, id = pinned.id): Promise<void> {
  const home = pinned.home;
  const shim = join(home, 'bin', 'sdlc.mjs');
  expect((await stat(shim)).mode & 0o111).not.toBe(0);
  expect(await readFile(shim)).toEqual(await readFile(join(home, id, 'scripts', 'sdlc-shim.mjs')));
  expect(existsSync(join(home, 'bin', 'sdlc'))).toBe(true);
  expect(existsSync(join(home, 'bin', 'init.mjs'))).toBe(true);
  expect(existsSync(join(home, 'current.json'))).toBe(true);
  const registry = await readJson<{ repositories: Record<string, { roots: string[] }> }>(join(home, 'registry.json'));
  expect(registry.repositories[REPOSITORY_ID]?.roots).toEqual([clone]);
  const hooks = join(clone, '.git', 'hooks');
  for (const hook of HOOKS) expect(await readFile(join(hooks, hook), 'utf8')).toContain('# >>> sdlc managed hook >>>');
  const exclude = await readFile(join(clone, '.git', 'info', 'exclude'), 'utf8');
  expect(exclude.split('\n').filter((line) => line === SCRATCH_RULE)).toHaveLength(1);
  // The fixture's binding was committed without the notice, so the setup adds it.
  expect(await git(world, clone, ['status', '--porcelain', '--untracked-files=all'])).toBe('?? SDLC-NOTICE.md');
}

describe('WI-0288 sdlc bootstrap and the generated setup script', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0288-10000000_TC-GENERATE
  it('WI-0288-10000000_TC-GENERATE sdlc bootstrap writes the setup script, with no sdlc code, and commits nothing', async () => {
    const consumer = await createConsumer(world, 'generate-consumer');
    const head = await git(world, consumer, ['rev-parse', 'HEAD']);
    const template = await readFile(TEMPLATE);

    const first = await run(process.execPath, [CLI, 'bootstrap'], consumer, environment(world));
    expect(first.code, first.stderr).toBe(0);
    const second = await run(process.execPath, [CLI, 'bootstrap', '--path', 'tools/setup.mjs'], consumer, environment(world));
    expect(second.code, second.stderr).toBe(0);
    for (const path of ['scripts/install.mjs', 'tools/setup.mjs']) {
      expect(await readFile(join(consumer, path))).toEqual(template);
      expect((await stat(join(consumer, path))).mode & 0o111).not.toBe(0);
    }
    const text = template.toString('utf8');
    const specifiers = [
      ...[...text.matchAll(/\bimport\s*(?:[^'"()]*?\bfrom\s*)?['"]([^'"]+)['"]/gu)].map((match) => match[1]!),
      ...[...text.matchAll(/\b(?:import|require)\(\s*['"]([^'"]+)['"]/gu)].map((match) => match[1]!),
    ];
    expect(specifiers.length).toBeGreaterThan(5);
    expect(specifiers.filter((specifier) => !specifier.startsWith('node:'))).toEqual([]);
    expect(text).not.toContain(packageRoot);
    expect(text).not.toContain(PLACEHOLDER);

    const before = await snapshotTree(consumer, ['.git']);
    const again = await run(process.execPath, [CLI, 'bootstrap'], consumer, environment(world));
    expect(again.code, again.stderr).toBe(0);
    expect(await snapshotTree(consumer, ['.git'])).toEqual(before);
    expect(await git(world, consumer, ['rev-parse', 'HEAD'])).toBe(head);
    expect((await git(world, consumer, ['status', '--porcelain', '--untracked-files=all'])).split('\n').sort()).toEqual(['?? SDLC-NOTICE.md', '?? scripts/install.mjs', '?? tools/setup.mjs']);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-GENERATE-REFUSALS
  it('WI-0288-10000000_TC-GENERATE-REFUSALS sdlc bootstrap refuses an unsafe path, a non-repository and an overwrite of a different file', async () => {
    const consumer = await createConsumer(world, 'refusal-consumer');
    const outside = join(world.parent, 'not-a-repository');
    await mkdir(outside, { recursive: true });
    await mkdir(join(consumer, 'scripts'), { recursive: true });
    await writeFile(join(consumer, 'scripts', 'install.mjs'), 'my own installer\n');
    const cases: { name: string; args: string[]; cwd: string }[] = [
      { name: 'absolute path', args: ['--path', join(world.parent, 'elsewhere.mjs')], cwd: consumer },
      { name: 'path outside', args: ['--path', '../x'], cwd: consumer },
      { name: 'not a repository', args: [], cwd: outside },
      { name: 'other bytes', args: [], cwd: consumer },
    ];
    const state = async (): Promise<unknown[]> => [await snapshotTree(consumer), await snapshotTree(outside), (await readdir(world.parent)).sort()];
    for (const { name, args, cwd } of cases) {
      const before = await state();
      const result = await run(process.execPath, [CLI, 'bootstrap', ...args], cwd, environment(world));
      expect(result.code, name).toBe(1);
      expect(result.stdout, name).toBe('');
      expect(result.stderr.trim().split('\n'), name).toHaveLength(1);
      expect(await state(), name).toEqual(before);
    }
    expect(await readFile(join(consumer, 'scripts', 'install.mjs'), 'utf8')).toBe('my own installer\n');
    expect(existsSync(join(world.parent, 'elsewhere.mjs'))).toBe(false);
    expect(existsSync(join(world.parent, 'x'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-BINDING-REFUSALS
  it('WI-0288-10000000_TC-BINDING-REFUSALS an invalid binding exits 2 and an unsupported Node exits 16, each before anything is written', async () => {
    const good = bindingFor(pinned, { archives: [{ url: ARCHIVE_URL, sha256: pinned.archiveSha256 }] });
    const noCommit = JSON.parse(JSON.stringify(good)) as typeof good;
    delete (noCommit.sdlc.source as { commit?: string }).commit;
    const variants: [string, ReturnType<typeof bindingFor> | string | null][] = [
      ['no binding', null],
      ['not JSON', '{ this is not json'],
      ['short hash', { ...good, sdlc: { ...good.sdlc, hash: good.sdlc.hash.slice(0, 63) } }],
      ['no commit', noCommit],
    ];
    for (const [name, binding] of variants) {
      await resetWorld(world);
      const clone = await createClone(world, binding);
      const before = await everything(world, clone);
      for (const args of [[], ['--print-id']]) {
        const result = await runScript(world, clone, args, archiveStand());
        expect(expectOneLine(result, 2), `${name} ${args.join(' ')}`).toContain('.sdlc/binding.json');
        expect(await everything(world, clone), `${name} ${args.join(' ')}`).toEqual(before);
      }
      expect(await use(world)).toEqual({ fetches: [], clones: [], yarn: 0 });
    }

    await resetWorld(world);
    const clone = await createClone(world, bindingFor(pinned, { archives: [{ url: ARCHIVE_URL, sha256: pinned.archiveSha256 }], node: '>=999' }));
    const before = await everything(world, clone);
    const result = await runScript(world, clone, [], archiveStand());
    const line = expectOneLine(result, 16);
    expect(line).toContain(process.version);
    expect(line).toContain('>=999');
    expect(await everything(world, clone)).toEqual(before);
    expect(await use(world)).toEqual({ fetches: [], clones: [], yarn: 0 });
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-INSTALLED-NOOP
  it('WI-0288-10000000_TC-INSTALLED-NOOP with the pinned bundle installed the script touches no network and no bundle file, prints the id on request and sets the clone up', async () => {
    await resetWorld(world);
    await installPinned(pinned);
    const clone = await createClone(world, archiveBinding());
    const bundle = join(pinned.home, pinned.id);
    const bundleBefore = await snapshotTree(bundle);
    const stand = { ...archiveStand(), git: 'record' as const };

    const homeBefore = await snapshotTree(pinned.home);
    const printed = await runScript(world, clone, ['--print-id'], stand);
    expect(printed.code, printed.stderr).toBe(0);
    expect(printed.stdout).toBe(`${pinned.id}\n`);
    expect(printed.stderr).toBe('');
    expect(await snapshotTree(pinned.home)).toEqual(homeBefore);
    expect(await git(world, clone, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    expect(existsSync(join(clone, '.git', 'hooks', 'pre-commit'))).toBe(false);

    const first = await runScript(world, clone, [], stand);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout.trim().split('\n')).toHaveLength(1);
    expect(await use(world)).toEqual({ fetches: [], clones: [], yarn: 0 });
    expect(await snapshotTree(bundle)).toEqual(bundleBefore);
    await expectSetUp(clone);

    const settled = await everything(world, clone);
    const second = await runScript(world, clone, ['--offline'], stand);
    expect(second.code, second.stderr).toBe(0);
    expect(await everything(world, clone)).toEqual(settled);
    expect(await use(world)).toEqual({ fetches: [], clones: [], yarn: 0 });
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-TRUST
  it('WI-0288-10000000_TC-TRUST an untrusted source exits 15 before any fetch; the allow-list, --yes, an answer and --ci decide as specified', async () => {
    for (const [name, args, input] of [['--ci', ['--ci'], ''], ['the answer n', [], 'n\n'], ['no input', [], '']] as const) {
      await resetWorld(world);
      const clone = await createClone(world, archiveBinding());
      const before = await everything(world, clone);
      const result = await runScript(world, clone, args, archiveStand(), input);
      expect(result.code, name).toBe(15);
      expect(result.stdout, name).toBe('');
      expect(result.stderr, name).toContain(ARCHIVE_URL);
      if (name === '--ci') expect(result.errorLines, name).toHaveLength(1);
      expect(await everything(world, clone), name).toEqual(before);
      expect(await use(world), name).toEqual({ fetches: [], clones: [], yarn: 0 });
    }

    for (const [name, args, input] of [['the answer y', [], 'y\n'], ['--yes', ['--yes'], ''], ['--ci --yes', ['--ci', '--yes'], '']] as const) {
      await resetWorld(world);
      const clone = await createClone(world, archiveBinding());
      const result = await runScript(world, clone, args, archiveStand(), input);
      expect(result.code, `${name}: ${result.stderr}`).toBe(0);
      expect(await installedHash(pinned.home, pinned.id), name).toBe(pinned.hash);
      expect(await trustedSources(), name).toEqual([ARCHIVE_URL]);
      expect((await use(world)).fetches, name).toEqual([ARCHIVE_URL]);
    }

    await resetWorld(world);
    const listed = `${JSON.stringify({ schema: TRUSTED_SCHEMA_ID, urls: [ARCHIVE_URL] }, null, 2)}\n`;
    await mkdir(pinned.home, { recursive: true });
    await writeFile(join(pinned.home, 'trusted-sources.json'), listed);
    const clone = await createClone(world, archiveBinding());
    const trusted = await runScript(world, clone, ['--ci'], archiveStand());
    expect(trusted.code, trusted.stderr).toBe(0);
    expect(await installedHash(pinned.home, pinned.id)).toBe(pinned.hash);
    expect(await readFile(join(pinned.home, 'trusted-sources.json'), 'utf8')).toBe(listed);

    await resetWorld(world);
    const local = await createClone(world, archiveBinding());
    const viaCheckout = await runScript(world, local, ['--ci', '--sdlc', pinned.checkout.source], archiveStand());
    expect(viaCheckout.code, viaCheckout.stderr).toBe(0);
    expect(await installedHash(pinned.home, pinned.id)).toBe(pinned.hash);
    expect(existsSync(join(pinned.home, 'trusted-sources.json'))).toBe(false);
    expect(await use(world)).toMatchObject({ fetches: [] });
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-OFFLINE
  it('WI-0288-10000000_TC-OFFLINE --offline exits 10 without an installed bundle and still installs from a local --sdlc checkout', async () => {
    await resetWorld(world);
    const clone = await createClone(world, archiveBinding());
    const before = await everything(world, clone);
    const refused = await runScript(world, clone, ['--offline', '--yes'], { ...archiveStand(), git: 'record' });
    expectOneLine(refused, 10);
    expect(await everything(world, clone)).toEqual(before);
    expect(await use(world)).toEqual({ fetches: [], clones: [], yarn: 0 });

    const local = await runScript(world, clone, ['--offline', '--sdlc', pinned.checkout.source], { ...archiveStand(), git: 'record' });
    expect(local.code, local.stderr).toBe(0);
    expect(await installedHash(pinned.home, pinned.id)).toBe(pinned.hash);
    const used = await use(world);
    expect(used.fetches).toEqual([]);
    expect(used.clones).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-FRESH-CLONE-INSTALL
  it('WI-0288-10000000_TC-FRESH-CLONE-INSTALL a fresh clone and one script from a local checkout end with the bundle installed, the hooks present and the temporary directory gone', async () => {
    await resetWorld(world);
    const clone = await createClone(world, archiveBinding());
    const commits = await commitCount(world, clone);
    const result = await runScript(world, clone, ['--ci', '--sdlc', pinned.checkout.source]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toHaveLength(1);

    const bundle = join(pinned.home, pinned.id);
    expect(await installedHash(pinned.home, pinned.id)).toBe(pinned.hash);
    expect(await bundleVerifies(bundle)).toBe(true);
    expect(await readdir(world.tmp)).toEqual([]);
    expect(await readFile(join(pinned.home, 'current.json'), 'utf8')).toContain(pinned.id);
    expect(await commitCount(world, clone)).toBe(commits);
    await expectSetUp(clone);

    expect(await filesContaining(pinned.home, pinned.checkout.source, [pinned.id])).toEqual([]);
    for (const hook of HOOKS) expect(await readFile(join(clone, '.git', 'hooks', hook), 'utf8')).not.toContain(pinned.checkout.source);

    await withCheckoutRenamedAway(pinned, async () => {
      const version = await run(process.execPath, [join(pinned.home, 'bin', 'sdlc.mjs'), 'version'], clone, environment(world));
      expect(version.code, version.stderr).toBe(0);
      expect(version.stdout).toContain(pinned.id);
      await git(world, clone, ['add', '--', 'SDLC-NOTICE.md']);
      const committed = await run('git', ['-C', clone, 'commit', '--quiet', '-m', 'through the hooks'], clone, environment(world));
      expect(committed.code, committed.stderr).toBe(0);
    });

    // SDLC_HOME replaces ~/.sdlc for the bundle and the allow-list; the registry stays under HOME.
    await resetWorld(world);
    const custom = join(world.parent, 'custom-sdlc-home');
    const other = await createClone(world, archiveBinding());
    const viaEnvironment = await runScript(world, other, ['--ci', '--sdlc', pinned.checkout.source], { extra: { SDLC_HOME: custom } });
    expect(viaEnvironment.code, viaEnvironment.stderr).toBe(0);
    expect(await installedHash(custom, pinned.id)).toBe(pinned.hash);
    expect(existsSync(join(custom, 'bin', 'sdlc.mjs'))).toBe(true);
    expect(existsSync(join(pinned.home, pinned.id))).toBe(false);
    expect((await readJson<{ repositories: Record<string, { roots: string[] }> }>(join(pinned.home, 'registry.json'))).repositories[REPOSITORY_ID]?.roots).toEqual([other]);
    await git(world, other, ['add', '--', 'SDLC-NOTICE.md']);
    const hooks = await run('git', ['-C', other, 'commit', '--quiet', '--allow-empty', '-m', 'through the hooks'], other, environment(world, { SDLC_HOME: custom }));
    expect(hooks.code, hooks.stderr).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-CLONE-SOURCE
  it('WI-0288-10000000_TC-CLONE-SOURCE a git clone is checked out at the exact pinned commit, not at the tip', async () => {
    await resetWorld(world);
    const later = await createLaterRepository(pinned);
    expect(later.tip).not.toBe(pinned.commit);
    const clone = await createClone(world, bindingFor(pinned, { url: SOURCE_URL }));
    const result = await runScript(world, clone, ['--yes'], { git: 'record', redirect: { from: SOURCE_URL, to: later.directory } });
    expect(result.code, result.stderr).toBe(0);
    const manifest = await readJson<{ sourceCommit: string; hash: string }>(join(pinned.home, pinned.id, 'bundle.json'));
    expect(manifest.sourceCommit).toBe(pinned.commit);
    expect(manifest.hash).toBe(pinned.hash);
    expect(await trustedSources()).toEqual([SOURCE_URL]);
    expect((await use(world)).clones).toHaveLength(1);
    expect(await readdir(world.tmp)).toEqual([]);
    await expectSetUp(clone);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-ARCHIVE-SOURCE
  it('WI-0288-10000000_TC-ARCHIVE-SOURCE a sha256-verified archive is installed without a clone or a build, and only the first archive is used', async () => {
    await resetWorld(world);
    const binding = bindingFor(pinned, {
      url: SOURCE_URL,
      archives: [{ url: ARCHIVE_URL, sha256: pinned.archiveSha256 }, { url: SECOND_ARCHIVE_URL, sha256: pinned.archiveSha256 }],
    });
    const clone = await createClone(world, binding);
    const result = await runScript(world, clone, ['--yes'], { archives: { [ARCHIVE_URL]: { file: pinned.archive }, [SECOND_ARCHIVE_URL]: { file: pinned.archive } }, git: 'record' });
    expect(result.code, result.stderr).toBe(0);
    expect(await installedHash(pinned.home, pinned.id)).toBe(pinned.hash);
    expect(await bundleVerifies(join(pinned.home, pinned.id))).toBe(true);
    expect(await use(world)).toEqual({ fetches: [ARCHIVE_URL], clones: [], yarn: 0 });
    expect(await readdir(world.tmp)).toEqual([]);
    expect(await trustedSources()).toEqual([ARCHIVE_URL]);
    await expectSetUp(clone);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-FETCH-FAILURES
  it('WI-0288-10000000_TC-FETCH-FAILURES authentication, commit, hash, integrity and build failures exit 11 to 14 and install nothing', async () => {
    const other = await archiveWithOtherHash(pinned);
    const unrelated = await createUnrelatedRepository(world);
    const flipped = bindingFor(pinned, { hash: pinned.hash.replace(/^./u, (first) => (first === 'a' ? 'b' : 'a')) });
    const parent = await git(world, pinned.checkout.source, ['rev-parse', 'HEAD~1']);
    const scenarios: { name: string; code: number; line: RegExp; binding: ReturnType<typeof bindingFor>; args: string[]; stand: Parameters<typeof runScript>[3] }[] = [
      { name: 'git authentication', code: 11, line: /authenticat/iu, binding: bindingFor(pinned, { url: SOURCE_URL }), args: ['--yes'], stand: { git: 'auth' } },
      { name: 'HTTP 401', code: 11, line: /HTTP 401/u, binding: archiveBinding(), args: ['--yes'], stand: { archives: { [ARCHIVE_URL]: { status: 401 } } } },
      { name: 'HTTP 403', code: 11, line: /HTTP 403/u, binding: archiveBinding(), args: ['--yes'], stand: { archives: { [ARCHIVE_URL]: { status: 403 } } } },
      { name: 'checkout at another commit', code: 12, line: new RegExp(parent, 'u'), binding: archiveBinding({ commit: parent }), args: ['--ci', '--sdlc', pinned.checkout.source], stand: { git: 'record' } },
      { name: 'clone lacks the commit', code: 12, line: new RegExp(pinned.commit, 'u'), binding: bindingFor(pinned, { url: SOURCE_URL }), args: ['--yes'], stand: { git: 'record', redirect: { from: SOURCE_URL, to: unrelated } } },
      { name: 'tampered archive', code: 13, line: /sha256/u, binding: archiveBinding(), args: ['--yes'], stand: { archives: { [ARCHIVE_URL]: { file: pinned.archive, flip: true } } } },
      {
        name: 'archive with another bundle hash',
        code: 13,
        line: /hash/u,
        binding: bindingFor(pinned, { archives: [{ url: ARCHIVE_URL, sha256: other.sha256 }] }),
        args: ['--yes'],
        stand: { archives: { [ARCHIVE_URL]: { file: other.file } } },
      },
      { name: 'build with another hash', code: 13, line: /hash/u, binding: flipped, args: ['--ci', '--sdlc', pinned.checkout.source], stand: {} },
      { name: 'failing build', code: 14, line: /build/u, binding: archiveBinding(), args: ['--ci', '--sdlc', pinned.checkout.source], stand: { yarnFail: true } },
    ];
    for (const scenario of scenarios) {
      await resetWorld(world);
      const clone = await createClone(world, scenario.binding);
      const before = await everything(world, clone);
      const result = await runScript(world, clone, scenario.args, scenario.stand);
      const line = expectOneLine(result, scenario.code);
      expect(line, scenario.name).toMatch(scenario.line);
      expect(await everything(world, clone), scenario.name).toEqual(before);
      expect(existsSync(pinned.home), scenario.name).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-TEMP-SIGNALS
  it('WI-0288-10000000_TC-TEMP-SIGNALS SIGINT, SIGTERM and SIGHUP while fetching remove the temporary directory and install nothing', async () => {
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
      await resetWorld(world);
      const clone = await createClone(world, bindingFor(pinned, { url: SOURCE_URL }));
      const running = await startScript(world, clone, ['--yes'], { git: 'wait', redirect: { from: SOURCE_URL, to: pinned.checkout.source } });
      await waitFor(() => announced(world));
      expect(await readdir(world.tmp), signal).toHaveLength(1);
      running.signal(signal);
      const ended = await running.exited;
      expect(ended.code, `${signal}: ${ended.stderr}`).toBe(code);
      expect(await readdir(world.tmp), signal).toEqual([]);
      expect(existsSync(join(pinned.home, pinned.id)), signal).toBe(false);
      expect(existsSync(pinned.home), signal).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-FROM-BUNDLE
  it('WI-0288-10000000_TC-FROM-BUNDLE install.mjs --from-bundle sets a clone up from an installed bundle and refuses what it must not do', async () => {
    await resetWorld(world);
    await installPinned(pinned);
    const otherDirectory = join(world.parent, 'other-fixture-bundle');
    const otherBundle = await writeFixtureBundle(otherDirectory, { version: '0.1.0', variant: 'other' });
    const installedOther = await runCli(['bundle', 'install', '--bundle', otherDirectory, '--json'], { home: world.home, sdlcHome: pinned.home });
    expect(installedOther.code, installedOther.stderr.join('\n')).toBe(0);
    const current = `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: otherBundle.id }, null, 2)}\n`;
    await writeFile(join(pinned.home, 'current.json'), current);
    const clone = await createClone(world, archiveBinding());
    const installer = join(pinned.home, pinned.id, 'scripts', 'install.mjs');
    // The copy keeps the directory name <id>, so only its place outside the sdlc home makes the installer refuse it.
    const copy = join(world.parent, 'elsewhere', pinned.id);
    await cp(join(pinned.home, pinned.id), copy, { recursive: true, verbatimSymlinks: true });
    const stand = { git: 'record' as const };
    const refusals: [string, string, string[]][] = [
      ['--bind', installer, ['--from-bundle', '--bind']],
      ['--link-source', installer, ['--from-bundle', '--link-source']],
      ['a copy outside the home', join(copy, 'scripts', 'install.mjs'), ['--from-bundle']],
    ];
    for (const [name, script, args] of refusals) {
      const before = await everything(world, clone);
      const result = await run(process.execPath, [script, ...args], clone, await standInEnvironment(world, stand));
      expect(result.code, name).not.toBe(0);
      expect(result.stdout, name).toBe('');
      expect(result.stderr.trim().split('\n'), name).toHaveLength(1);
      expect(await everything(world, clone), name).toEqual(before);
    }

    const commits = await commitCount(world, clone);
    const ran = await run(process.execPath, [installer, '--from-bundle'], clone, await standInEnvironment(world, stand));
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout.trim().split('\n')).toHaveLength(1);
    expect(ran.stdout.trim().startsWith('{')).toBe(false);
    expect(await readFile(join(pinned.home, 'current.json'), 'utf8')).toBe(current);
    expect(await commitCount(world, clone)).toBe(commits);
    expect((await use(world)).yarn).toBe(0);
    await expectSetUp(clone);
    expect((await lstat(join(pinned.home, 'bin', 'sdlc'))).isFile() || (await lstat(join(pinned.home, 'bin', 'sdlc'))).isSymbolicLink()).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0288-10000000_TC-HELP-AND-SCHEMA
  it('WI-0288-10000000_TC-HELP-AND-SCHEMA the help of the command and of the script is complete and the allow-list schema is closed', async () => {
    const document = { schema: TRUSTED_SCHEMA_ID, urls: [ARCHIVE_URL, 'git@example.invalid:owner/sdlc.git'] };
    expect(await validateAgainstSchema(TRUSTED_SCHEMA, document)).toEqual([]);
    expect(await validateAgainstSchema(TRUSTED_SCHEMA, { ...document, extra: true })).not.toEqual([]);
    expect(await validateAgainstSchema(TRUSTED_SCHEMA, { schema: TRUSTED_SCHEMA_ID })).not.toEqual([]);

    const command = await run(process.execPath, [CLI, 'bootstrap', '--help'], world.parent, environment(world));
    expect(command.code).toBe(0);
    expect(command.stdout).toBe(await readFile(join(packageRoot, 'tests', 'fixtures', 'cli-help', 'bootstrap.txt'), 'utf8'));

    const installer = await run(process.execPath, [INSTALLER, '--help'], world.parent, environment(world));
    expect(installer.code, installer.stderr).toBe(0);
    expect(installer.stdout).toContain('--from-bundle');

    const clone = await createClone(world, null);
    const help = await runScript(world, clone, ['--help']);
    expect(help.code, help.stderr).toBe(0);
    for (const option of ['--sdlc', '--offline', '--ci', '--yes', '--print-id', '--help']) expect(help.stdout, option).toContain(option);
    for (const code of [2, 10, 11, 12, 13, 14, 15, 16]) expect(help.stdout, `exit code ${code}`).toMatch(new RegExp(`^\\s+${code}\\s`, 'mu'));
  });
});
