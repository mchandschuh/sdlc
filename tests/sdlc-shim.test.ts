import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import {
  BINDING_SCHEMA_PATH,
  BUNDLE_SCHEMA_PATH,
  CURRENT_SCHEMA_PATH,
  REGISTRY_SCHEMA_PATH,
  SHIM_SOURCE,
  VERSION_SCHEMA_PATH,
  alive,
  bindDirectory,
  bindingDocument,
  copyShim,
  currentDocument,
  exists,
  installBundle,
  lines,
  removeTemporaryDirectories,
  rewriteManifest,
  runShim,
  snapshot,
  startShim,
  stubOutput,
  temporaryDirectory,
  waitFor,
  writeBindingFile,
  writeCurrent,
  writeRegistry,
  type FixtureBundle,
  type ShimRun,
} from './support/sdlc-shim.js';

// WI-0282: scripts/sdlc-shim.mjs, the version-independent file `sdlc` on PATH runs. Every case runs a copy of the shim as
// a child process against hand-written fixture bundles in a temporary SDLC_HOME, with a temporary HOME and no inherited
// SDLC_* variable (tests/support/sdlc-shim.ts); the shim is never run against a real bundle, and nothing here reads the
// real ~/.sdlc or ~/.claude, the network or the repository's own .docs data.

// Several cases start many child processes; a loaded machine (concurrent gate runs) must not turn that into a timeout.
vi.setConfig({ testTimeout: 60000 });

afterEach(removeTemporaryDirectories);

interface Sandbox {
  readonly root: string;
  /** SDLC_HOME. */
  readonly home: string;
  /** The temporary HOME; the registry lives in `<userHome>/.sdlc`. */
  readonly userHome: string;
  /** Parent of the repositories. */
  readonly repos: string;
  readonly shim: string;
}

async function sandbox(): Promise<Sandbox> {
  const root = await temporaryDirectory();
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  const repos = join(root, 'repos');
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true }), mkdir(repos, { recursive: true })]);
  return { root, home, userHome, repos, shim: await copyShim(join(home, 'bin')) };
}

async function repository(parent: string, name: string, bundle?: FixtureBundle): Promise<string> {
  const directory = join(parent, name);
  await mkdir(directory, { recursive: true });
  if (bundle !== undefined) await bindDirectory(directory, bundle);
  return directory;
}

function run(box: Sandbox, cwd: string, args: readonly string[] = [], env: Record<string, string | undefined> = {}, stdin?: string): Promise<ShimRun> {
  return runShim(box.shim, { args, cwd, userHome: box.userHome, sdlcHome: box.home, env, stdin });
}

/** A run that must have been refused: exit status 1, nothing on standard output, exactly one standard error line. */
function expectRefusal(result: ShimRun): string {
  expect(result.code).toBe(1);
  expect(result.signal).toBeNull();
  expect(result.stdout).toBe('');
  const written = lines(result.stderr);
  expect(written, result.stderr).toHaveLength(1);
  return written[0]!;
}

describe('WI-0282 the version-independent shim', () => {
  // SDLC-TEST-CASE: WI-0282-10000000_TC-STANDALONE
  it('WI-0282-10000000_TC-STANDALONE imports only built-in modules and runs from any location with the home of its environment', async () => {
    const source = await readFile(SHIM_SOURCE, 'utf8');
    const specifiers = [
      ...[...source.matchAll(/^\s*import\s[^;]*?from\s*['"]([^'"]+)['"]/gmu)].map((match) => match[1]!),
      ...[...source.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gmu)].map((match) => match[1]!),
      ...[...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/gu)].map((match) => match[1]!),
    ];
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier.startsWith('node:'), specifier).toBe(true);
    expect(source.match(/\bimport\s*\(/gu)?.length ?? 0).toBe(source.match(/\bimport\s*\(\s*['"]/gu)?.length ?? 0);
    expect(source).not.toMatch(/\brequire\s*\(/u);
    expect(source).not.toContain('{{SDLC_HOME}}');
    expect(source).not.toContain('.claude/agents');

    // A copy inside <SDLC_HOME>/bin and a copy elsewhere, with SDLC_HOME set.
    const box = await sandbox();
    const bundle = await installBundle(box.home, { variant: 'standalone' });
    expect(await validateAgainstSchema(BUNDLE_SCHEMA_PATH, bundle.manifest)).toEqual([]);
    const repo = await repository(box.repos, 'bound', bundle);
    expect(await validateAgainstSchema(BINDING_SCHEMA_PATH, bindingDocument(bundle))).toEqual([]);
    const elsewhere = await copyShim(join(box.root, 'elsewhere', 'deeper'));
    for (const shim of [box.shim, elsewhere]) {
      const result = await runShim(shim, { args: ['work-item', 'list'], cwd: repo, userHome: box.userHome, sdlcHome: box.home });
      expect(result.code, result.stderr).toBe(0);
      expect(stubOutput(result).id).toBe(bundle.id);
    }

    // SDLC_HOME unset and empty: the bundle comes from <HOME>/.sdlc, never from the directory of the copy.
    const userHome = join(box.root, 'user-two');
    const defaultHome = join(userHome, '.sdlc');
    const inHome = await installBundle(defaultHome, { variant: 'in-home' });
    const homeRepo = await repository(box.repos, 'home-bound', inHome);
    const own = join(box.root, 'own');
    const decoy = await installBundle(own, { variant: 'in-home' });
    expect(decoy.id).toBe(inHome.id);
    await writeFile(join(decoy.directory, 'bin', 'cli.js'), "console.log('DECOY');\n");
    const ownCopy = await copyShim(own);
    for (const sdlcHome of [undefined, '']) {
      const result = await runShim(ownCopy, { cwd: homeRepo, userHome, sdlcHome, args: ['x'] });
      expect(result.code, result.stderr).toBe(0);
      expect(stubOutput(result).id).toBe(inHome.id);
    }

    // A copy in the bin directory of one home uses the home of its environment.
    const homeA = join(box.root, 'home-a');
    const homeB = join(box.root, 'home-b');
    const inB = await installBundle(homeB, { variant: 'standalone' });
    const inA = await installBundle(homeA, { variant: 'standalone' });
    expect(inA.id).toBe(inB.id);
    await writeFile(join(inA.directory, 'bin', 'cli.js'), "console.log('HOME-A');\n");
    const copyInA = await copyShim(join(homeA, 'bin'));
    const result = await runShim(copyInA, { cwd: repo, userHome: box.userHome, sdlcHome: homeB });
    expect(result.code, result.stderr).toBe(0);
    expect(stubOutput(result).id).toBe(inB.id);
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-PRECEDENCE
  it('WI-0282-10000000_TC-PRECEDENCE chooses SDLC_BUNDLE, then --repository, then the nearest binding, then current.json', async () => {
    const box = await sandbox();
    const [E, B, P, Q, C] = await Promise.all(['e', 'b', 'p', 'q', 'c'].map((variant) => installBundle(box.home, { variant })));
    const registered = await repository(box.repos, 'r', B);
    await writeRegistry(box.userHome, { ['1'.repeat(32)]: [registered] });
    const a = await repository(box.repos, 'a', P);
    const sub = await repository(a, 'sub', Q);
    const below = join(sub, 'below', 'again');
    await mkdir(below, { recursive: true });
    await writeCurrent(box.home, currentDocument(C!.id));
    // The sixth working directory lies above the repository A and has no binding of its own.
    const outside = box.repos;
    const roots = [box.home, box.userHome, box.repos];
    const before = await snapshot(...roots);

    const ids: string[] = [];
    const cases: [string, readonly string[], Record<string, string | undefined>][] = [
      [a, ['--repository', '1'.repeat(32), 'work-item', 'list'], { SDLC_BUNDLE: E!.id }],
      [a, ['--repository', 'r', 'work-item', 'list'], {}],
      [a, ['work-item', 'list'], {}],
      [sub, ['work-item', 'list'], {}],
      [below, ['work-item', 'list'], {}],
      [outside, ['work-item', 'list'], {}],
    ];
    for (const [cwd, args, env] of cases) {
      const result = await run(box, cwd, args, env);
      expect(result.code, result.stderr).toBe(0);
      ids.push(stubOutput(result).id);
    }
    expect(ids).toEqual([E!.id, B!.id, P!.id, Q!.id, Q!.id, C!.id]);
    expect(await snapshot(...roots)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-CURRENT-STRICT
  it('WI-0282-10000000_TC-CURRENT-STRICT warns once for current.json, makes SDLC_STRICT an error and refuses when nothing resolves', async () => {
    const box = await sandbox();
    const C = await installBundle(box.home, { variant: 'c' });
    const P = await installBundle(box.home, { variant: 'p' });
    const bound = await repository(box.repos, 'bound', P);
    const free = join(box.repos, 'free');
    await mkdir(free, { recursive: true });
    const marker = join(box.root, 'marker');
    const env = { STUB_MARKER: marker };
    await writeCurrent(box.home, currentDocument(C.id));

    const warned = await run(box, free, ['work-item', 'list'], env);
    expect(warned.code, warned.stderr).toBe(0);
    expect(stubOutput(warned).id).toBe(C.id);
    expect(lines(warned.stderr)).toHaveLength(1);
    expect(warned.stderr).toContain('current.json');
    expect(await exists(marker)).toBe(true);
    await rm(marker);

    const strict = await run(box, free, ['work-item', 'list'], { ...env, SDLC_STRICT: '1' });
    expect(expectRefusal(strict)).toContain('SDLC_STRICT');
    expect(await exists(marker)).toBe(false);

    const pinned = await run(box, bound, ['work-item', 'list'], { ...env, SDLC_STRICT: '1' });
    expect(pinned.code, pinned.stderr).toBe(0);
    expect(stubOutput(pinned).id).toBe(P.id);
    expect(pinned.stderr).toBe('');
    await rm(marker);

    await rm(join(box.home, 'current.json'));
    for (const strictValue of [undefined, '1']) {
      const result = await run(box, free, ['work-item', 'list'], { ...env, SDLC_STRICT: strictValue });
      expectRefusal(result);
      expect(await exists(marker)).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-REPOSITORY-OPTION
  it('WI-0282-10000000_TC-REPOSITORY-OPTION selects a registered repository by id or directory name and refuses everything else', async () => {
    const box = await sandbox();
    const [B, P, P2] = await Promise.all(['b', 'p', 'p2'].map((variant) => installBundle(box.home, { variant })));
    const marker = join(box.root, 'marker');
    const env = { STUB_MARKER: marker };
    const idR = 'a'.repeat(32);
    const idS = 'b'.repeat(32);
    const rMain = await repository(join(box.repos, 'one'), 'r-main', B);
    const rOther = await repository(join(box.repos, 'two'), 'r-other', P2);
    const cwd = await repository(box.repos, 'cwd', P);
    const registryPath = await writeRegistry(box.userHome, { [idR]: [rMain], [idS]: [rOther] });
    expect(await validateAgainstSchema(REGISTRY_SCHEMA_PATH, JSON.parse(await readFile(registryPath, 'utf8')))).toEqual([]);

    for (const [name, rest] of [[idR, ['work-item', 'list']], ['r-main', ['--json', 'two words']]] as const) {
      const result = await run(box, cwd, ['--repository', name, ...rest], env);
      expect(result.code, result.stderr).toBe(0);
      const seen = stubOutput(result);
      expect(seen.id).toBe(B.id);
      expect(seen.args).toEqual(['--repository', name, ...rest]);
    }
    await rm(marker);

    // Two roots with one directory name under two ids, and one id with three roots.
    const llm1 = await repository(join(box.repos, 'x'), 'llm', B);
    const llm2 = await repository(join(box.repos, 'y'), 'llm', P2);
    const idT = 'c'.repeat(32);
    const triple = await Promise.all(['t1', 't2', 't3'].map((parent) => repository(join(box.repos, parent), 'clone', B)));
    await writeRegistry(box.userHome, { [idR]: [rMain], ['d'.repeat(32)]: [llm1], ['e'.repeat(32)]: [llm2], [idT]: triple });
    const ambiguousName = expectRefusal(await run(box, cwd, ['--repository', 'llm', 'work-item'], env));
    expect(ambiguousName).toContain('--repository');
    expect(ambiguousName).toContain('"llm"');
    for (const root of [llm1, llm2]) expect(ambiguousName).toContain(root);
    const ambiguousId = expectRefusal(await run(box, cwd, ['--repository', idT, 'work-item'], env));
    for (const root of triple) expect(ambiguousId).toContain(root);

    expect(expectRefusal(await run(box, cwd, ['--repository', 'unknown', 'work-item'], env))).toContain('"unknown"');
    expect(expectRefusal(await run(box, cwd, ['--repository'], env))).toContain('--repository');
    expect(expectRefusal(await run(box, cwd, ['--repository', '', 'work-item'], env))).toContain('--repository');

    const unbound = await repository(box.repos, 'unbound');
    await writeRegistry(box.userHome, { [idS]: [unbound] });
    expect(expectRefusal(await run(box, cwd, ['--repository', 'unbound', 'work-item'], env))).toContain(unbound);

    await rm(join(box.userHome, '.sdlc', 'registry.json'));
    expect(expectRefusal(await run(box, cwd, ['--repository', 'r-main', 'work-item'], env))).toContain('registry.json');
    expect(await exists(marker)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-VERIFY
  it('WI-0282-10000000_TC-VERIFY verifies a bundle against the binding and its own manifest before it runs', async () => {
    const marker = (box: Sandbox) => join(box.root, 'marker');
    const consistent = await sandbox();
    const A = await installBundle(consistent.home, { variant: 'consistent' });
    const bound = await repository(consistent.repos, 'bound', A);
    const free = join(consistent.repos, 'free');
    await mkdir(free, { recursive: true });
    await writeCurrent(consistent.home, currentDocument(A.id));
    const outcomes = [
      await run(consistent, bound, ['x']),
      await run(consistent, free, ['x'], { SDLC_BUNDLE: A.id }),
      await run(consistent, free, ['x']),
    ];
    for (const outcome of outcomes) {
      expect(outcome.code, outcome.stderr).toBe(0);
      expect(stubOutput(outcome).id).toBe(A.id);
    }

    type Tamper = (bundle: FixtureBundle, box: Sandbox) => Promise<void>;
    const other = 'f'.repeat(64);
    const variants: [string, Tamper, string][] = [
      ['a listed file has other bytes', (bundle) => writeFile(join(bundle.directory, 'lib', 'data.txt'), 'tampered\n'), 'lib/data.txt was modified'],
      ['bin/cli.js has other bytes', (bundle) => writeFile(join(bundle.directory, 'bin', 'cli.js'), 'process.exit(0);\n'), 'bin/cli.js was modified'],
      ['a listed file is missing', (bundle) => rm(join(bundle.directory, 'lib', 'data.txt')), 'lib/data.txt is missing'],
      ['the manifest hash differs from the binding', (bundle) => rewriteManifest(bundle, (manifest) => (manifest.hash = other)), `bundle.json has the hash ${other}`],
      ['the manifest id differs from the binding', (bundle) => rewriteManifest(bundle, (manifest) => (manifest.id = `9.9.9-${bundle.hash.slice(0, 12)}`)), 'bundle.json has the id 9.9.9-'],
      ['a files sha256 entry was altered', (bundle) => rewriteManifest(bundle, (manifest) => (manifest.files[1].sha256 = other)), 'does not follow from the manifest'],
      ['bundle.json is not JSON', (bundle) => writeFile(join(bundle.directory, 'bundle.json'), 'this is not json'), 'bundle.json is not valid JSON'],
      ['the binding hash differs from the manifest', async (bundle, box) => {
        const document = bindingDocument({ id: bundle.id, version: bundle.version, hash: other });
        await writeBindingFile(join(box.repos, 'bound'), document);
      }, `the binding the hash ${other}`],
    ];
    for (const [name, tamper, disagreement] of variants) {
      const box = await sandbox();
      const bundle = await installBundle(box.home, { variant: 'consistent' });
      const repo = await repository(box.repos, 'bound', bundle);
      await tamper(bundle, box);
      const env = { STUB_MARKER: marker(box) };
      const line = expectRefusal(await run(box, repo, ['x'], env));
      expect(line, name).toContain(bundle.id);
      expect(line, name).toContain(disagreement);
      expect(await exists(marker(box)), name).toBe(false);
    }

    // The altered file is detected for a bundle named by SDLC_BUNDLE or by current.json as well.
    for (const through of ['env', 'current'] as const) {
      const box = await sandbox();
      const bundle = await installBundle(box.home, { variant: 'consistent' });
      const free = join(box.repos, 'free');
      await mkdir(free, { recursive: true });
      await writeFile(join(bundle.directory, 'lib', 'data.txt'), 'tampered\n');
      if (through === 'current') await writeCurrent(box.home, currentDocument(bundle.id));
      const result = await run(box, free, ['x'], { STUB_MARKER: marker(box), ...(through === 'env' ? { SDLC_BUNDLE: bundle.id } : {}) });
      const line = expectRefusal(result);
      expect(line, through).toContain(bundle.id);
      expect(line, through).toContain('lib/data.txt was modified');
      expect(await exists(marker(box)), through).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-FORWARD
  it('WI-0282-10000000_TC-FORWARD forwards the arguments, the working directory, the standard streams and the exit status', async () => {
    const box = await sandbox();
    const bundle = await installBundle(box.home, { variant: 'forward' });
    const repo = await repository(box.repos, 'bound', bundle);
    const sub = join(repo, 'deep', 'er');
    await mkdir(sub, { recursive: true });
    const args = ['work-item', '', 'two words', '--version', '--json'];
    const echoed = await run(box, sub, args, { STUB_READ_STDIN: '1' }, 'hello');
    expect(echoed.code, echoed.stderr).toBe(0);
    expect(stubOutput(echoed)).toEqual({ id: bundle.id, args, cwd: sub, stdin: 'hello' });
    expect(echoed.stderr).toBe('');

    const failing = await run(box, sub, ['x'], { STUB_MODE: 'exit3' });
    expect(failing).toMatchObject({ code: 3, signal: null, stdout: 'out-text', stderr: 'err-text' });
    const silent = await run(box, sub, ['x'], { STUB_MODE: 'silent' });
    expect(silent).toMatchObject({ code: 0, signal: null, stdout: '', stderr: '' });
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-SIGNALS
  it('WI-0282-10000000_TC-SIGNALS forwards SIGTERM and SIGINT to the bundle and ends with the signal of a signalled bundle', async () => {
    const box = await sandbox();
    const bundle = await installBundle(box.home, { variant: 'signals' });
    const repo = await repository(box.repos, 'bound', bundle);
    const pids: number[] = [];
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const files = { ready: join(box.root, `ready-${signal}`), seen: join(box.root, `seen-${signal}`), pid: join(box.root, `pid-${signal}`) };
      const started = startShim(box.shim, {
        args: ['x'],
        cwd: repo,
        userHome: box.userHome,
        sdlcHome: box.home,
        env: { STUB_MODE: 'wait-signal', STUB_READY_FILE: files.ready, STUB_SIGNAL_FILE: files.seen, STUB_PID_FILE: files.pid },
      });
      await waitFor(() => exists(files.ready));
      pids.push(Number(await readFile(files.pid, 'utf8')));
      started.kill(signal);
      const finished = await started.finished;
      expect(finished, signal).toMatchObject({ code: 7, signal: null });
      expect(await readFile(files.seen, 'utf8')).toBe(signal);
    }
    const selfPid = join(box.root, 'pid-self');
    const self = await run(box, repo, ['x'], { STUB_MODE: 'self-sigterm', STUB_PID_FILE: selfPid });
    expect(self).toMatchObject({ code: null, signal: 'SIGTERM' });
    pids.push(Number(await readFile(selfPid, 'utf8')));
    await waitFor(async () => pids.every((pid) => !alive(pid)), 5000);
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-MISSING-BUNDLE
  it('WI-0282-10000000_TC-MISSING-BUNDLE exits 1 with an actionable line for a bundle that is not installed and never falls back', async () => {
    const box = await sandbox();
    const present = await installBundle(box.home, { variant: 'present' });
    const marker = join(box.root, 'marker');
    const env = { STUB_MARKER: marker };
    await writeCurrent(box.home, currentDocument(present.id));
    const missing = { id: '3.1.4-0123456789ab', version: '3.1.4', hash: '0123456789abcdef'.repeat(4) };
    const repo = join(box.repos, 'bound');
    const bindingPath = await writeBindingFile(repo, bindingDocument(missing));
    const free = join(box.repos, 'free');
    await mkdir(free, { recursive: true });

    const lineOfBinding = expectRefusal(await run(box, repo, ['x'], env));
    const lineOfEnvironment = expectRefusal(await run(box, free, ['x'], { ...env, SDLC_BUNDLE: missing.id }));
    await writeCurrent(box.home, currentDocument(missing.id));
    const lineOfCurrent = expectRefusal(await run(box, free, ['x'], env));
    expect(lineOfBinding).toContain(bindingPath);
    expect(lineOfEnvironment).toContain('SDLC_BUNDLE');
    expect(lineOfCurrent).toContain(join(box.home, 'current.json'));
    for (const line of [lineOfBinding, lineOfEnvironment, lineOfCurrent]) {
      expect(line).toContain(missing.id);
      expect(line).toContain('bundle install');
    }
    expect(await exists(marker)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-INVALID-INPUTS
  it('WI-0282-10000000_TC-INVALID-INPUTS refuses invalid binding files, current.json, registry and ids before a path is built', async () => {
    const root = await temporaryDirectory();
    const home = join(root, 'a', 'home');
    const userHome = join(root, 'user');
    await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true })]);
    const shim = await copyShim(join(home, 'bin'));
    const marker = join(root, 'marker');
    // Where a join of the home and `../outside` lands: a runnable stub that writes the marker.
    await mkdir(join(root, 'a', 'outside', 'bin'), { recursive: true });
    await writeFile(join(root, 'a', 'outside', 'bin', 'cli.js'), `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'outside\\n');\n`);
    const installed = await installBundle(home, { variant: 'installed' });
    await writeCurrent(home, currentDocument(installed.id));
    const box = { root, home, userHome, repos: join(root, 'repos'), shim } satisfies Sandbox;
    const env = { STUB_MARKER: marker };
    const free = join(box.repos, 'free');
    await mkdir(free, { recursive: true });
    const outsideBinding = bindingDocument({ id: 'x', version: '1.0.0', hash: 'a'.repeat(64) }) as { sdlc: Record<string, unknown> };
    outsideBinding.sdlc.id = '../outside';

    const refused = async (cwd: string, args: readonly string[], extra: Record<string, string | undefined>, names: string) => {
      const line = expectRefusal(await run(box, cwd, args, { ...env, ...extra }));
      expect(line).toContain(names);
      expect(await exists(marker)).toBe(false);
    };

    const traversal = join(box.repos, 'traversal');
    await refused(traversal, ['x'], {}, (await writeBindingFile(traversal, outsideBinding)));
    await writeCurrent(home, currentDocument('../outside'));
    await refused(free, ['x'], {}, join(home, 'current.json'));
    await writeCurrent(home, currentDocument(installed.id));
    await refused(free, ['x'], { SDLC_BUNDLE: '../outside' }, 'SDLC_BUNDLE');

    const notJson = join(box.repos, 'not-json');
    await refused(notJson, ['x'], {}, await writeBindingFile(notJson, 'this is not json'));
    const noId = join(box.repos, 'no-id');
    const withoutId = bindingDocument({ id: 'x', version: '1.0.0', hash: 'a'.repeat(64) }) as { sdlc: Record<string, unknown> };
    delete withoutId.sdlc.id;
    await refused(noId, ['x'], {}, await writeBindingFile(noId, withoutId));
    await writeCurrent(home, 'this is not json');
    await refused(free, ['x'], {}, join(home, 'current.json'));
    await writeCurrent(home, { schema: 'https://schemas.handschuh.dev/sdlc/current/v1' });
    await refused(free, ['x'], {}, join(home, 'current.json'));
    await writeCurrent(home, currentDocument(installed.id));
    await refused(free, ['--repository', 'x', 'work-item'], {}, await writeRegistry(userHome, 'this is not json'));
    await refused(free, ['--repository', 'x', 'work-item'], {}, await writeRegistry(userHome, JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/registry/v1', repositories: { nope: { roots: ['/x'] } } })));
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-VERSION
  it('WI-0282-10000000_TC-VERSION reports the id, version and source of the resolution without running the bundle', async () => {
    const box = await sandbox();
    const [E, B, P, C] = [
      await installBundle(box.home, { variant: 'e', version: '1.2.3' }),
      await installBundle(box.home, { variant: 'b', version: '2.0.0-rc.1' }),
      await installBundle(box.home, { variant: 'p', version: '3.4.5' }),
      await installBundle(box.home, { variant: 'c', version: '0.0.9' }),
    ];
    const registered = await repository(box.repos, 'registered', B);
    await writeRegistry(box.userHome, { ['1'.repeat(32)]: [registered] });
    const pinned = await repository(box.repos, 'pinned', P);
    const free = join(box.repos, 'free');
    await mkdir(free, { recursive: true });
    await writeCurrent(box.home, currentDocument(C.id));
    const marker = join(box.root, 'marker');
    const env = { STUB_MARKER: marker };

    const sources: [string, string, readonly string[], Record<string, string>, FixtureBundle, string][] = [
      ['env', free, [], { SDLC_BUNDLE: E.id }, E, 'env'],
      ['pin', pinned, [], {}, P, 'pin'],
      ['repository', free, ['--repository', 'registered'], {}, B, 'pin'],
      ['current', free, [], {}, C, 'current'],
    ];
    for (const [name, cwd, prefix, extra, bundle, source] of sources) {
      const plain = await run(box, cwd, [...prefix, 'version'], { ...env, ...extra });
      expect(plain.code, `${name} ${plain.stderr}`).toBe(0);
      const written = lines(plain.stdout);
      expect(written, name).toHaveLength(1);
      for (const part of [bundle.id, bundle.version, source]) expect(written[0], name).toContain(part);
      const json = await run(box, cwd, [...prefix, 'version', '--json'], { ...env, ...extra });
      expect(json.code, `${name} ${json.stderr}`).toBe(0);
      const response = JSON.parse(json.stdout);
      expect(response).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/cli-version/v1', id: bundle.id, version: bundle.version, source });
      expect(await validateAgainstSchema(VERSION_SCHEMA_PATH, response), name).toEqual([]);
      if (source === 'current') expect(lines(json.stderr)).toHaveLength(1);
      else expect(json.stderr, name).toBe('');
    }
    expect(await exists(marker)).toBe(false);

    for (const flag of ['--version', 'work-item']) {
      const forwarded = await run(box, pinned, flag === 'work-item' ? ['work-item', 'list'] : ['--version'], env);
      expect(forwarded.code, forwarded.stderr).toBe(0);
      expect(stubOutput(forwarded).id).toBe(P.id);
    }
    await rm(marker);

    await writeFile(join(P.directory, 'lib', 'data.txt'), 'tampered\n');
    const altered = await run(box, pinned, ['version'], env);
    for (const line of [expectRefusal(altered), expectRefusal(await run(box, pinned, ['version', '--json'], env))]) {
      expect(line).toContain(P.id);
      expect(line).toContain('lib/data.txt was modified');
    }
    expect(await exists(marker)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-CONCURRENT
  it('WI-0282-10000000_TC-CONCURRENT runs two repositories pinned to different bundles at the same time against one home', async () => {
    const box = await sandbox();
    const BX = await installBundle(box.home, { variant: 'x' });
    const BY = await installBundle(box.home, { variant: 'y' });
    const x = await repository(box.repos, 'x', BX);
    const y = await repository(box.repos, 'y', BY);
    const startX = join(box.root, 'start-x');
    const startY = join(box.root, 'start-y');
    const start = (cwd: string, args: string[], env: Record<string, string>) => startShim(box.shim, { args, cwd, userHome: box.userHome, sdlcHome: box.home, env });
    const processes = await Promise.all([
      start(x, ['version', '--json'], {}).finished,
      start(y, ['version', '--json'], {}).finished,
      start(x, ['work-item'], { STUB_MODE: 'wait-peer', STUB_SELF_FILE: startX, STUB_PEER_FILE: startY }).finished,
      start(y, ['work-item'], { STUB_MODE: 'wait-peer', STUB_SELF_FILE: startY, STUB_PEER_FILE: startX }).finished,
    ]);
    const [versionX, versionY, forwardedX, forwardedY] = processes;
    for (const result of processes) expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(versionX!.stdout).id).toBe(BX.id);
    expect(JSON.parse(versionY!.stdout).id).toBe(BY.id);
    expect(JSON.parse(forwardedX!.stdout)).toEqual({ id: BX.id, sawPeer: BY.id });
    expect(JSON.parse(forwardedY!.stdout)).toEqual({ id: BY.id, sawPeer: BX.id });
  });

  // SDLC-TEST-CASE: WI-0282-10000000_TC-SCHEMAS
  it('WI-0282-10000000_TC-SCHEMAS closes the current.json and version response schemas and rejects every listed defect', async () => {
    const id = '1.2.3-0123456789ab';
    const documents: [string, Record<string, unknown>, Record<string, unknown>][] = [
      [CURRENT_SCHEMA_PATH, { schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id }, {}],
      [VERSION_SCHEMA_PATH, { schema: 'https://schemas.handschuh.dev/sdlc/cli-version/v1', id, version: '1.2.3', source: 'pin' }, { source: 'file' }],
    ];
    for (const [path, document, extraDefect] of documents) {
      expect(await validateAgainstSchema(path, document), path).toEqual([]);
      for (const source of ['pin', 'env', 'current']) {
        if (path === VERSION_SCHEMA_PATH) expect(await validateAgainstSchema(path, { ...document, source }), `${path} ${source}`).toEqual([]);
      }
      for (const property of Object.keys(document)) {
        const { [property]: _removed, ...without } = document;
        expect((await validateAgainstSchema(path, without)).length, `${path} without ${property}`).toBeGreaterThan(0);
      }
      expect((await validateAgainstSchema(path, { ...document, unknown: true })).length, `${path} with an unknown property`).toBeGreaterThan(0);
      for (const badId of ['1.2.3', '1.2.3-0123456789AB', '1.2.3-0123456789abc', '../x']) {
        expect((await validateAgainstSchema(path, { ...document, id: badId })).length, `${path} with id ${badId}`).toBeGreaterThan(0);
      }
      if (Object.keys(extraDefect).length > 0) expect((await validateAgainstSchema(path, { ...document, ...extraDefect })).length, `${path} with a source outside the three`).toBeGreaterThan(0);
    }
  });
});
