import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import {
  COPIED_DIRECTORIES, COPIED_FILES, DEVELOPMENT_ONLY_PACKAGE, EXCLUDED_PATHS, HOOK_WITH_PLACEHOLDER, LIBRARY_WITH_PLACEHOLDER, PLACEHOLDER, SCRIPT_WITH_PLACEHOLDER, TOP_LEVEL,
  build, createFakeYarn, createFixtureSource, createWorkItemRepository, git, hasExecuteBit, invocations, listFiles, packageRoot, readManifest, recomputeHash, removeTemporaryDirectories,
  run, sha256, snapshot, symbolicLinks, temporaryDirectory, trimmedPackageText,
  type FakeYarn, type FixtureSource, type Manifest, type ProcessResult,
} from './support/build-bundle.js';

// WI-0279: scripts/build-bundle.mjs builds a relocatable, content-addressed bundle from the tracked files of the HEAD
// commit of the checkout it belongs to. Every build here runs on a fixture source repository (a temporary copy of an
// allow-list of this checkout's runtime files) with a fake `yarn` first on PATH, a temporary HOME where a command
// reads one, and no network; the real `yarn` run is recorded as the operational case TC-REAL-BUILD.

const MANIFEST_SCHEMA = 'sdlc-bundle/v1/sdlc-bundle.schema.json';
const BUNDLE_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/bundle/v1';
/** Time limit of each test and of the shared build, at least ten times the slowest duration of a test of this file in full-suite runs (under 2 seconds). */
const BUILD_TEST_TIME_LIMIT_MS = 120_000;
const PLACEHOLDER_DIRECTORIES = ['.claude/agents', '.claude/hooks', '.claude/scripts', 'scripts'];
const ANOTHER_FINAL_PATH = '/opt/sdlc-bundle-final';

afterAll(removeTemporaryDirectories);

interface SharedBuild {
  readonly fixture: FixtureSource;
  readonly yarn: FakeYarn;
  readonly out: string;
  readonly result: ProcessResult;
  readonly manifest: Manifest;
  readonly before: Record<string, string>;
  readonly after: Record<string, string>;
  readonly startedAt: number;
  readonly finishedAt: number;
}

/** One clean build of a fixture source with the default final path, shared by the tests that only read its result. */
let shared: SharedBuild;

beforeAll(async () => {
  const fixture = await createFixtureSource();
  const yarn = await createFakeYarn(fixture.parent);
  const out = join(fixture.parent, 'bundle-shared');
  const before = await snapshot(fixture.source);
  const startedAt = Date.now();
  const result = await build(fixture.source, out, { yarn });
  const finishedAt = Date.now();
  if (result.code !== 0) throw new Error(`the shared build failed: ${result.stderr}`);
  shared = { fixture, yarn, out, result, manifest: await readManifest(out), before, after: await snapshot(fixture.source), startedAt, finishedAt };
}, BUILD_TEST_TIME_LIMIT_MS);

/** Every text file of the bundle's directories that carry the placeholder, with its content. */
async function placeholderFiles(out: string): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for (const directory of PLACEHOLDER_DIRECTORIES) {
    for (const path of await listFiles(join(out, directory))) files.push({ path: `${directory}/${path}`, text: await readFile(join(out, directory, path), 'utf8') });
  }
  return files;
}

/** The text of a command run by bash with an empty HOME, as the agent definitions' expressions are. */
async function shell(script: string, home: string): Promise<ProcessResult> {
  return run('bash', ['-c', script], home, { HOME: home });
}

describe('WI-0279 bundle build', { timeout: BUILD_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0279-10000000_TC-FILE-SET
  it('WI-0279-10000000_TC-FILE-SET writes the stated file set from the tracked files of HEAD and leaves out every excluded path', async () => {
    const { source, parent } = await createFixtureSource();
    const yarn = await createFakeYarn(parent);
    const committedSkill = await readFile(join(source, 'SKILL.md'));
    await writeFile(join(source, 'SKILL.md'), 'uncommitted edit of a tracked file\n');
    await writeFile(join(source, 'scripts/untracked-script.mjs'), 'export const untracked = true;\n');
    await writeFile(join(source, 'config/untracked.json'), '{}\n');
    const out = join(parent, 'bundle');
    const result = await build(source, out, { yarn });
    expect(result.code, result.stderr).toBe(0);

    expect((await readdir(out)).sort()).toEqual([...TOP_LEVEL].sort());
    expect((await readdir(join(out, '.claude'))).sort()).toEqual(['agents', 'hooks', 'scripts']);
    const files = await listFiles(out, ['node_modules']);
    for (const path of EXCLUDED_PATHS) expect(files, path).not.toContain(path);
    const segments = new Set(files.flatMap((path) => path.split('/')));
    for (const segment of ['src', 'tests', '.docs', '.git', 'worktrees', 'settings.json', 'settings.local.json', 'sdlc-orchestrator.json']) expect(segments.has(segment), segment).toBe(false);
    expect(files.some((path) => path.startsWith('.claude/') && !/^\.claude\/(agents|hooks|scripts)\//u.test(path))).toBe(false);

    const bundled = JSON.parse(await readFile(join(out, 'package.json'), 'utf8')) as Record<string, unknown>;
    const original = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(bundled).not.toHaveProperty('devDependencies');
    expect(original).toHaveProperty('devDependencies');
    for (const key of ['name', 'version', 'type', 'engines', 'dependencies']) expect(bundled[key], key).toEqual(original[key]);

    // The bundle holds HEAD: the edit and the untracked files are not in it.
    expect(await readFile(join(out, 'SKILL.md'))).toEqual(committedSkill);
    expect(files).not.toContain('scripts/untracked-script.mjs');
    expect(files).not.toContain('config/untracked.json');
    for (const path of [...COPIED_FILES, 'bin/cli.js', 'scripts/launch.mjs', '.claude/hooks/sdlc-agent-guard.mjs']) expect(files, path).toContain(path);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-DEFAULTS-NEUTRAL
  it('WI-0279-10000000_TC-DEFAULTS-NEUTRAL ships a neutral config/defaults.json that the orchestrator configuration rules accept', async () => {
    const tracked = await git(packageRoot, ['ls-files', '--', 'config/defaults.json']);
    expect(tracked).toBe('config/defaults.json');
    const repositoryFile = await readFile(join(packageRoot, 'config/defaults.json'), 'utf8');
    const bundledFile = join(shared.out, 'config/defaults.json');
    expect(await readFile(bundledFile, 'utf8')).toBe(repositoryFile);
    const defaults = JSON.parse(repositoryFile) as Record<string, unknown>;
    // Since WI-0283 the defaults are complete; they stay neutral: no trailer and no gate.
    expect(defaults).toMatchObject({ commitTrailer: '', gates: [] });

    // The dev repository's own policy (the yarn gates) is committed in .sdlc/config.json, which is not shipped; its
    // personal trailer is in the developer's per-user file, and .claude/sdlc-orchestrator.json is gone.
    const own = JSON.parse(await readFile(join(packageRoot, '.sdlc/config.json'), 'utf8')) as { commitTrailer?: string; gates: string[] };
    expect(own.commitTrailer).toBeUndefined();
    expect(own.gates.length).toBeGreaterThan(0);
    expect(existsSync(join(shared.out, '.sdlc'))).toBe(false);
    expect(existsSync(join(shared.out, '.claude/sdlc-orchestrator.json'))).toBe(false);

    // The resolution of the bundle's own module accepts the shipped defaults as the only layer.
    const home = await temporaryDirectory('sdlc-bb-home-');
    const resolved = await run(process.execPath, ['--input-type=module', '-e', [
      "import { pathToFileURL } from 'node:url';",
      "const library = await import(pathToFileURL(process.env.LIBRARY).href);",
      'const resolution = library.resolveConfiguration({ sdlcRoot: process.env.SDLC_ROOT, environment: { HOME: process.env.HOME }, homeDirectory: process.env.HOME });',
      "console.log(JSON.stringify({ problems: resolution.problems, present: resolution.layers.filter((layer) => layer.present).map((layer) => layer.layer), commitTrailer: resolution.config?.commitTrailer, gates: resolution.config?.gates }));",
    ].join('\n')], home, { HOME: home, LIBRARY: join(shared.out, '.claude/scripts/sdlc-configuration.mjs'), SDLC_ROOT: shared.out });
    expect(resolved.code, resolved.stderr).toBe(0);
    expect(JSON.parse(resolved.stdout)).toEqual({ problems: [], present: ['defaults'], commitTrailer: '', gates: [] });
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-FROZEN-INSTALL
  it('WI-0279-10000000_TC-FROZEN-INSTALL installs with a frozen lockfile outside the checkout, ships the production install and writes nothing into the source', async () => {
    const calls = await invocations(shared.yarn);
    const installs = calls.filter((call) => call.args[0] === 'install');
    expect(installs).toHaveLength(2);
    const [development, production] = installs;
    for (const call of installs) {
      expect(call.args, call.cwd).toContain('--frozen-lockfile');
      expect(call.cwd.startsWith(`${shared.fixture.source}/`) || call.cwd === shared.fixture.source, call.cwd).toBe(false);
      expect(call.cwd.startsWith(`${shared.out}/`) || call.cwd === shared.out, call.cwd).toBe(false);
      expect(call.lockfileSha256).toBe(sha256(await readFile(join(shared.fixture.source, 'yarn.lock'))));
      expect(call.packageJsonSha256).toBe(sha256(await readFile(join(shared.fixture.source, 'package.json'))));
      expect(call.nodeModulesBefore).toBe(false);
    }
    expect(development!.args).not.toContain('--production');
    expect(production!.args).toContain('--production');
    expect(production!.cwd).not.toBe(development!.cwd);
    const build = calls.find((call) => call.args[0] === 'build');
    expect(build?.args).toContain('--sourceMap');
    expect(build?.cwd).toBe(development!.cwd);
    expect(calls.indexOf(build!)).toBeGreaterThan(calls.indexOf(development!));

    // Only the production install is shipped: the package the non-production install adds is not in the bundle.
    const modules = (await readdir(join(shared.out, 'node_modules'))).sort();
    expect(modules).toEqual(['runtime-marker']);
    expect(modules).not.toContain(DEVELOPMENT_ONLY_PACKAGE);
    // The source's tracked and untracked files, its ignored files and its Git state are the same after the build.
    expect(shared.after).toEqual(shared.before);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-BUILD-FAILURES
  it('WI-0279-10000000_TC-BUILD-FAILURES exits 1 with a message and no bundle.json when the install fails or the options are wrong', async () => {
    const { source, parent } = await createFixtureSource();
    const yarn = await createFakeYarn(parent);
    const before = await snapshot(source);

    const failing = join(parent, 'bundle-failing');
    const failed = await build(source, failing, { yarn, fail: 'install' });
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('install');
    expect(failed.stderr).toContain('fake yarn: install failed');
    expect(existsSync(join(failing, 'bundle.json'))).toBe(false);
    expect(existsSync(failing)).toBe(false);

    const noOut = await build(source, join(parent, 'unused'), { yarn, omitOut: true });
    expect(noOut.code).toBe(1);
    expect(noOut.stderr).toContain('--out');
    expect(noOut.stdout).toBe('');

    const occupied = join(parent, 'occupied');
    await mkdir(occupied);
    await writeFile(join(occupied, 'existing.txt'), 'kept\n');
    const refusedOccupied = await build(source, occupied, { yarn });
    expect(refusedOccupied.code).toBe(1);
    expect(refusedOccupied.stderr).toContain('not empty');
    expect(await readFile(join(occupied, 'existing.txt'), 'utf8')).toBe('kept\n');

    const refusedInside = await build(source, join(source, 'inside-bundle'), { yarn });
    expect(refusedInside.code).toBe(1);
    expect(refusedInside.stderr).toContain('inside');
    const refusedFinal = await build(source, join(parent, 'bundle-relative'), { yarn, finalPath: 'relative/path' });
    expect(refusedFinal.code).toBe(1);
    expect(refusedFinal.stderr).toContain('--final-path');
    const refusedQuote = await build(source, join(parent, "bundle'quoted"), { yarn });
    expect(refusedQuote.code).toBe(1);
    expect(refusedQuote.stderr).toContain('--final-path');
    expect(existsSync(join(parent, "bundle'quoted"))).toBe(false);
    const quotedWithFinal = await build(source, join(parent, "bundle'quoted"), { yarn, finalPath: ANOTHER_FINAL_PATH });
    expect(quotedWithFinal.code, quotedWithFinal.stderr).toBe(0);
    const refusedOption = await build(source, join(parent, 'bundle-unknown'), { yarn, extraArguments: ['--install'] });
    expect(refusedOption.code).toBe(1);
    expect(refusedOption.stderr).toContain('--install');
    expect(await snapshot(source)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-PLACEHOLDER
  it('WI-0279-10000000_TC-PLACEHOLDER replaces the placeholder and the home-derived root with the final path in the bundle only', async () => {
    const { source } = shared.fixture;
    const home = await temporaryDirectory('sdlc-bb-home-');
    const finalPath = await realpath(shared.out);

    // Default final path: the output directory.
    const files = await placeholderFiles(shared.out);
    const agents = files.filter((file) => file.path.startsWith('.claude/agents/'));
    expect(agents).toHaveLength(13);
    for (const file of files) expect(file.text.includes(PLACEHOLDER), file.path).toBe(false);
    for (const file of files.filter((candidate) => !candidate.path.startsWith('scripts/'))) expect(file.text.includes('$HOME/.claude/agents'), file.path).toBe(false);
    expect(await readFile(join(shared.out, SCRIPT_WITH_PLACEHOLDER), 'utf8')).toContain(`export const home = '${finalPath}';`);
    expect(await readFile(join(shared.out, HOOK_WITH_PLACEHOLDER), 'utf8')).toContain(`'${finalPath}/hooks'`);
    expect(await readFile(join(shared.out, LIBRARY_WITH_PLACEHOLDER), 'utf8')).toContain(`'${finalPath}/.claude/scripts'`);
    // The fixture source still holds the placeholder in each of them.
    for (const path of [SCRIPT_WITH_PLACEHOLDER, HOOK_WITH_PLACEHOLDER, LIBRARY_WITH_PLACEHOLDER]) expect(await readFile(join(source, path), 'utf8')).toContain(PLACEHOLDER);

    // With an empty HOME, every expression that names the guard, the state script or the CLI resolves to the bundle and
    // to files that exist in it. (The definitions hold no `SDLC_REPO` line since WI-0286: the sdlc repository is the one
    // the user setting `sdlcSourceRepository` names, found with the state script's `filing-target`.)
    let expressions = 0;
    for (const agent of agents) {
      expect(agent.text.includes('SDLC_REPO'), agent.path).toBe(false);
      const found = [...agent.text.matchAll(/"([^"\n]*\/\.claude\/agents\/\.\.[^"\n]*)"/gu)].map((match) => match[1]!);
      expect(found.length, agent.path).toBeGreaterThan(0);
      for (const expression of found) {
        const evaluated = await shell(`printf %s "${expression}"`, home);
        expect(evaluated.code, `${agent.path}: ${evaluated.stderr}`).toBe(0);
        expect(evaluated.stdout.startsWith(`${finalPath}/.claude/agents/..`), `${agent.path}: ${expression}`).toBe(true);
        expect(existsSync(evaluated.stdout), `${agent.path}: ${expression}`).toBe(true);
        expressions += 1;
      }
    }
    expect(expressions).toBeGreaterThanOrEqual(10);

    // Another final path stands in every rewritten expression, and the output directory's own path in none of them.
    const otherOut = join(shared.fixture.parent, 'bundle-final-path');
    const second = await build(source, otherOut, { yarn: await createFakeYarn(shared.fixture.parent, 'fake-yarn-final-path'), finalPath: ANOTHER_FINAL_PATH });
    expect(second.code, second.stderr).toBe(0);
    const secondFiles = await placeholderFiles(otherOut);
    for (const file of secondFiles) {
      expect(file.text.includes(PLACEHOLDER), file.path).toBe(false);
      expect(file.text.includes(otherOut), file.path).toBe(false);
      expect(file.text.includes(finalPath), file.path).toBe(false);
    }
    expect(await readFile(join(otherOut, SCRIPT_WITH_PLACEHOLDER), 'utf8')).toContain(`export const home = '${ANOTHER_FINAL_PATH}';`);
    const planner = secondFiles.find((file) => file.path === '.claude/agents/sdlc-planner.md')!;
    expect(planner.text).toContain(`node "${ANOTHER_FINAL_PATH}/.claude/agents/../scripts/sdlc-orchestrator-state.mjs"`);
    expect(planner.text).toContain(`command: 'node "${ANOTHER_FINAL_PATH}/.claude/agents/../hooks/sdlc-agent-guard.mjs" planner --agent sdlc-planner'`);
    expect((await readManifest(otherOut)).files.find((file) => file.path === SCRIPT_WITH_PLACEHOLDER)?.installedSha256).toBe(sha256(await readFile(join(otherOut, SCRIPT_WITH_PLACEHOLDER))));
    // The source files are byte-identical after both builds.
    expect(await snapshot(source)).toEqual(shared.before);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-HASH-FORMULA
  it('WI-0279-10000000_TC-HASH-FORMULA computes the hash and id from the sorted lines of the pre-replacement bytes, the modes and the lockfile', async () => {
    const { source } = shared.fixture;
    const manifest = shared.manifest;
    expect(await recomputeHash(source, shared.out)).toBe(manifest.hash);
    expect(manifest.hash).toMatch(/^[0-9a-f]{64}$/u);
    const version = (JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as { version: string }).version;
    expect(manifest.id).toBe(`${version}-${manifest.hash.slice(0, 12)}`);
    expect(manifest.lockfileSha256).toBe(sha256(await readFile(join(source, 'yarn.lock'))));
    // The trimmed package.json is hashed as written, and no other formula reproduces the hash.
    expect(await readFile(join(shared.out, 'package.json'), 'utf8')).toBe(await trimmedPackageText(source));
    expect(await recomputeHash(source, shared.out, 'without-mode')).not.toBe(manifest.hash);
    expect(await recomputeHash(source, shared.out, 'shipped-bytes')).not.toBe(manifest.hash);
    // node_modules is not hashed byte by byte and the execute bits are the ones the formula names.
    const executable = (await Promise.all(manifest.files.map(async (file) => [file.path, (await hasExecuteBit(join(shared.out, file.path))) ? '755' : '644'] as const)));
    for (const [path, mode] of executable) expect(manifest.files.find((file) => file.path === path)?.mode, path).toBe(mode);
    expect(manifest.files.some((file) => file.mode === '755')).toBe(true);
    expect(manifest.files.some((file) => file.path.startsWith('node_modules/'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-HASH-SENSITIVITY
  it('WI-0279-10000000_TC-HASH-SENSITIVITY changes the hash with a byte of a script, an agent definition or a schema, an execute bit and the lockfile', async () => {
    const { source, parent } = await createFixtureSource();
    const yarn = await createFakeYarn(parent);
    const base = await git(source, ['rev-parse', 'HEAD']);
    const baseline = await build(source, join(parent, 'bundle-baseline'), { yarn });
    expect(baseline.code, baseline.stderr).toBe(0);
    const baselineHash = (await readManifest(join(parent, 'bundle-baseline'))).hash;

    const variants: [string, () => Promise<void>][] = [
      ['script byte', async () => { await writeFile(join(source, SCRIPT_WITH_PLACEHOLDER), `${await readFile(join(source, SCRIPT_WITH_PLACEHOLDER), 'utf8')}// changed\n`); }],
      ['agent definition byte', async () => { await writeFile(join(source, '.claude/agents/sdlc-planner.md'), `${await readFile(join(source, '.claude/agents/sdlc-planner.md'), 'utf8')}\nchanged\n`); }],
      ['schema byte', async () => { await writeFile(join(source, 'schemas/sdlc-bundle/v1/sdlc-bundle.schema.json'), `${await readFile(join(source, 'schemas/sdlc-bundle/v1/sdlc-bundle.schema.json'), 'utf8')}\n`); }],
      ['execute bit', async () => { await chmod(join(source, SCRIPT_WITH_PLACEHOLDER), 0o755); }],
      ['lockfile line', async () => { await writeFile(join(source, 'yarn.lock'), `${await readFile(join(source, 'yarn.lock'), 'utf8')}# changed\n`); }],
    ];
    const hashes = new Set<string>([baselineHash]);
    for (const [index, [name, change]] of variants.entries()) {
      await git(source, ['reset', '--quiet', '--hard', base]);
      await change();
      await git(source, ['commit', '--quiet', '--no-verify', '-a', '-m', name]);
      const out = join(parent, `bundle-variant-${index}`);
      const result = await build(source, out, { yarn });
      expect(result.code, `${name}: ${result.stderr}`).toBe(0);
      const manifest = await readManifest(out);
      expect(manifest.hash, name).not.toBe(baselineHash);
      expect(manifest.id, name).not.toContain(baselineHash.slice(0, 12));
      hashes.add(manifest.hash);
    }
    expect(hashes.size).toBe(variants.length + 1);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-HASH-REPRODUCIBLE
  it('WI-0279-10000000_TC-HASH-REPRODUCIBLE gives the same hash and id for two copies of one commit in different directories at different times', async () => {
    const { source, parent } = await createFixtureSource();
    const yarn = await createFakeYarn(parent);
    const copy = join(parent, 'other-copy-of-the-source');
    await git(parent, ['clone', '--quiet', source, copy]);
    expect(await git(copy, ['rev-parse', 'HEAD'])).toBe(await git(source, ['rev-parse', 'HEAD']));

    const firstOut = join(parent, 'bundle-one');
    const first = await build(source, firstOut, { yarn });
    expect(first.code, first.stderr).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const secondOut = join(parent, 'elsewhere', 'bundle-two');
    const second = await build(copy, secondOut, { yarn, finalPath: ANOTHER_FINAL_PATH });
    expect(second.code, second.stderr).toBe(0);

    const one = await readManifest(firstOut);
    const two = await readManifest(secondOut);
    expect(two.hash).toBe(one.hash);
    expect(two.id).toBe(one.id);
    expect(two.sourceCommit).toBe(one.sourceCommit);
    expect(two.builtAt).not.toBe(one.builtAt);
    expect(two.files.map((file) => file.sha256)).toEqual(one.files.map((file) => file.sha256));
    // What differs is the shipped bytes of the files that carry the final path.
    const differing = one.files.filter((file, index) => file.installedSha256 !== two.files[index]!.installedSha256).map((file) => file.path);
    expect(differing).toContain(SCRIPT_WITH_PLACEHOLDER);
    expect(differing.length).toBeGreaterThan(1);
    expect(one.files.filter((file) => file.sha256 !== file.installedSha256).map((file) => file.path)).toEqual(differing);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-MANIFEST
  it('WI-0279-10000000_TC-MANIFEST lists every file of the bundle with the digests, and records the version, the commit, the platform and the build time', async () => {
    const { source } = shared.fixture;
    const manifest = shared.manifest;
    expect(manifest.schema).toBe(BUNDLE_SCHEMA_ID);
    const listed = manifest.files.map((file) => file.path);
    const actual = await listFiles(shared.out, ['node_modules', 'bundle.json']);
    expect(listed).toEqual(actual);
    expect(listed.some((path) => path === 'bundle.json' || path.startsWith('node_modules/'))).toBe(false);
    const sourceFiles = new Set<string>(COPIED_FILES);
    for (const directory of COPIED_DIRECTORIES) for (const path of await listFiles(join(source, directory))) sourceFiles.add(`${directory}/${path}`);
    for (const file of manifest.files) {
      const installed = await readFile(join(shared.out, file.path));
      expect(file.installedSha256, file.path).toBe(sha256(installed));
      expect(file.mode, file.path).toBe((await hasExecuteBit(join(shared.out, file.path))) ? '755' : '644');
      // The digest the hash uses is that of the bytes before any replacement: the source's, or the build's own output.
      expect(file.sha256, file.path).toBe(sourceFiles.has(file.path) ? sha256(await readFile(join(source, file.path))) : sha256(installed));
    }
    expect(manifest.version).toBe((JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as { version: string }).version);
    expect(manifest.node).toBe((JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node);
    expect(manifest.platform).toBe(`${process.platform}-${process.arch}`);
    expect(manifest.sourceCommit).toBe(await git(source, ['rev-parse', 'HEAD']));
    expect(manifest.lockfileSha256).toBe(sha256(await readFile(join(source, 'yarn.lock'))));
    expect(manifest.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
    expect(Date.parse(manifest.builtAt)).toBeGreaterThanOrEqual(shared.startedAt - 1_000);
    expect(Date.parse(manifest.builtAt)).toBeLessThanOrEqual(shared.finishedAt + 1_000);
    // bundle.json is the last file the build wrote.
    expect((await readdir(shared.out)).includes('bundle.json')).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-MANIFEST-SCHEMA
  it('WI-0279-10000000_TC-MANIFEST-SCHEMA accepts the generated manifest and rejects a missing or unknown property and each malformed value', async () => {
    const manifest = shared.manifest as unknown as Record<string, unknown>;
    expect(await validateAgainstSchema(MANIFEST_SCHEMA, manifest, packageRoot)).toEqual([]);
    const required = ['schema', 'id', 'version', 'hash', 'lockfileSha256', 'node', 'platform', 'sourceCommit', 'builtAt', 'files'];
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', MANIFEST_SCHEMA), 'utf8')) as { required: string[]; additionalProperties: boolean };
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual([...required].sort());
    for (const property of required) {
      const { [property]: _removed, ...rest } = manifest;
      expect((await validateAgainstSchema(MANIFEST_SCHEMA, rest, packageRoot)).length, `without ${property}`).toBeGreaterThan(0);
    }
    const files = shared.manifest.files;
    const variants: [string, Record<string, unknown>][] = [
      ['an unknown property', { ...manifest, extra: true }],
      ['an id without the 12 hex characters', { ...manifest, id: `${shared.manifest.version}-0123456789a` }],
      ['an id without the version', { ...manifest, id: '0123456789ab' }],
      ['a hash of 63 characters', { ...manifest, hash: shared.manifest.hash.slice(1) }],
      ['an uppercase hash', { ...manifest, hash: shared.manifest.hash.toUpperCase().replace(/[^A-F0-9]/gu, 'A') }],
      ['a sourceCommit of 39 characters', { ...manifest, sourceCommit: shared.manifest.sourceCommit.slice(1) }],
      ['a builtAt without the Z suffix', { ...manifest, builtAt: shared.manifest.builtAt.replace(/Z$/u, '') }],
      ['a file entry without installedSha256', { ...manifest, files: [{ path: files[0]!.path, mode: files[0]!.mode, sha256: files[0]!.sha256 }] }],
      ['a file entry with an unknown mode', { ...manifest, files: [{ ...files[0]!, mode: '600' }] }],
      ['a file entry with an unknown property', { ...manifest, files: [{ ...files[0]!, size: 1 }] }],
    ];
    for (const [name, document] of variants) expect((await validateAgainstSchema(MANIFEST_SCHEMA, document, packageRoot)).length, name).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-NO-CHECKOUT-PATHS
  it('WI-0279-10000000_TC-NO-CHECKOUT-PATHS holds no path of the checkout it was built from, as given or with its symbolic links resolved', async () => {
    const { source, parent } = await createFixtureSource();
    const yarn = await createFakeYarn(parent);
    const link = join(parent, 'linked-source');
    await symlink(source, link);
    const out = join(parent, 'bundle');
    const result = await build(link, out, { yarn, finalPath: ANOTHER_FINAL_PATH });
    expect(result.code, result.stderr).toBe(0);
    const needles = [link, source, join(tmpdir(), 'sdlc-bundle-')].map((path) => Buffer.from(path));
    const files = await listFiles(out);
    expect(files).toContain('node_modules/runtime-marker/package.json');
    for (const path of files) {
      const bytes = await readFile(join(out, path));
      for (const needle of needles) expect(bytes.includes(needle), `${path} holds ${needle.toString()}`).toBe(false);
    }
    expect(result.stdout).toContain(out);
    expect(result.stdout).not.toContain(source);
    expect(await symbolicLinks(out)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0279-10000000_TC-RENAMED-AWAY
  it('WI-0279-10000000_TC-RENAMED-AWAY runs the CLI, the hook dispatcher and the launcher of the bundle after the checkout it was built from is renamed', async () => {
    expect(existsSync(join(packageRoot, 'dist', 'cli', 'main.js')), 'run yarn build before the tests').toBe(true);
    const { source, parent } = await createFixtureSource();
    const yarn = await createFakeYarn(parent);
    const out = join(parent, 'bundle');
    const built = await build(source, out, { yarn, mode: 'real' });
    expect(built.code, built.stderr).toBe(0);
    const version = (JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as { version: string }).version;
    const listRepository = await createWorkItemRepository(parent, 'list-repository', []);
    const conforming = await createWorkItemRepository(parent, 'conforming-repository', [{ id: 'WI-0002' }]);
    const violating = await createWorkItemRepository(parent, 'violating-repository', [{ id: 'WI-0002', extra: { bogusRecordProperty: true } }]);
    const launchRepository = await createWorkItemRepository(parent, 'launch-repository', []);
    const hooks = join(launchRepository, '.git/hooks');
    await mkdir(hooks, { recursive: true });
    for (const name of ['pre-commit', 'post-merge', 'pre-push']) {
      await writeFile(join(hooks, name), ['#!/bin/sh', '# >>> sdlc managed hook >>>', `node "${join(out, 'scripts/git_hooks.mjs')}" dispatch "${name}" "$@"`, '# <<< sdlc managed hook <<<', ''].join('\n'));
      await chmod(join(hooks, name), 0o755);
    }
    const home = await temporaryDirectory('sdlc-bb-home-');
    await mkdir(join(home, '.claude'), { recursive: true });
    await symlink(join(out, '.claude/agents'), join(home, '.claude/agents'));
    // WI-0300: a launch from a bundle refuses an --add-dir folder that Claude Code's record does not trust; the bundle's folder is trusted here.
    await writeFile(join(home, '.claude.json'), `${JSON.stringify({ projects: { [out]: { hasTrustDialogAccepted: true } } })}\n`);
    const stubs = join(parent, 'stubs');
    await mkdir(stubs);
    await writeFile(join(stubs, 'claude'), '#!/bin/sh\necho "stub claude 0.0.0"\n');
    await chmod(join(stubs, 'claude'), 0o755);
    const environment = { HOME: home, PATH: `${stubs}${delimiter}${process.env.PATH ?? ''}` };

    // The checkout the bundle was built from is gone.
    const renamed = `${source}-renamed-away`;
    await rename(source, renamed);
    expect(existsSync(source)).toBe(false);

    const versionRun = await run(process.execPath, [join(out, 'bin/cli.js'), '--version'], parent, environment);
    expect(versionRun.code, versionRun.stderr).toBe(0);
    expect(versionRun.stdout.trim()).toBe(version);

    const list = await run(process.execPath, [join(out, 'bin/cli.js'), 'work-item', 'list', '--json'], listRepository, environment);
    expect(list.code, list.stderr).toBe(0);
    const report = JSON.parse(list.stdout) as { items: { workItemId: string }[]; findings: unknown[] };
    expect(report.items.map((item) => item.workItemId)).toEqual(['WI-0001']);
    expect(report.findings).toEqual([]);

    const accepted = await run(process.execPath, [join(out, 'scripts/git_hooks.mjs'), 'dispatch', 'pre-commit'], conforming, environment);
    expect(accepted.code, `${accepted.stdout}${accepted.stderr}`).toBe(0);
    const refused = await run(process.execPath, [join(out, 'scripts/git_hooks.mjs'), 'dispatch', 'pre-commit'], violating, environment);
    expect(refused.code, `${refused.stdout}${refused.stderr}`).toBe(1);
    expect(`${refused.stdout}${refused.stderr}`).toContain('[additionalProperties]');

    const launch = await run(process.execPath, [join(out, 'scripts/launch.mjs'), '--dry-run', '--repository', launchRepository], launchRepository, environment);
    expect(launch.code, `${launch.stdout}${launch.stderr}`).toBe(0);
    expect(launch.stdout).toContain(`repository: ${launchRepository}`);
    expect(launch.stdout).toContain(`command: claude --add-dir ${out} --agent sdlc-claude-entry`);
    for (const result of [versionRun, list, accepted, refused, launch]) expect(`${result.stdout}${result.stderr}`).not.toContain(renamed);
  });
});
