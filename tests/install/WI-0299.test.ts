import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { INIT_MARKER } from '../../src/core/repository-bind.js';
import { makeTreeWritable } from '../support/bundle-install.js';
import {
  LEGACY_FILES, ORIGIN_URL, bundleCli, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createWorld, environment, git, install, parseReport, readJson, refusalLine,
  run, savedWorld, setOriginTracking, snapshotHome, snapshotRepository, type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0299: the repository init script that `install.mjs --bind` and `sdlc bind` commit, the refusals of a bind, the
// warning for a commit no remote-tracking branch contains, the recovery lines that name the script and the doctor checks init
// and source. Every run uses the temporary HOME, TMPDIR and fake yarn of a world and a committed fixture sdlc checkout; the
// `origin` of a fixture checkout is only a URL, with its remote-tracking ref set locally, and nothing contacts the network.

const SCRIPT = 'scripts/init.mjs';

let one: Checkout;
let oneOne: Checkout;
let published: Checkout;
let unpublished: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0');
  oneOne = await createCheckout(world, '1.1.0', { initTemplateNote: 'a second template' });
  published = await createCheckout(world, '1.2.0', { origin: ORIGIN_URL });
  await setOriginTracking(world, published);
  unpublished = await createCheckout(world, '1.3.0', { origin: ORIGIN_URL });
  await setOriginTracking(world, unpublished, 'HEAD~1');
}, 240_000);

afterAll(cleanupWorlds, 120_000);

interface Binding {
  repositoryId: string;
  sdlc: { id: string; version: string; source: { commit: string; url?: string } };
}

async function bound(world: World, checkout: Checkout, cwd: string, args: readonly string[] = ['--bind']): Promise<string> {
  const result = await install(world, checkout, { cwd, args });
  expect(result.code, result.stderr).toBe(0);
  return parseReport(result).bundle!.id;
}

/** A repository bound to the bundle of `one`: one installation, which every test that calls this starts from. */
const boundToOne = savedWorld(async (): Promise<{ world: World; consumer: string; id: string }> => {
  const world = await createWorld();
  const consumer = await createConsumer(world, 'consumer');
  return { world, consumer, id: await bound(world, one, consumer) };
});

async function readBinding(root: string): Promise<Binding> {
  return readJson<Binding>(join(root, '.sdlc', 'binding.json'));
}

async function committedScript(world: World, root: string, commit = 'HEAD'): Promise<{ mode: string; bytes: string }> {
  const entry = await git(world, root, ['ls-tree', commit, '--', SCRIPT]);
  return { mode: entry.split(/\s/u)[0]!, bytes: await git(world, root, ['show', `${commit}:${SCRIPT}`]) };
}

async function templateOf(world: World, id: string): Promise<string> {
  return (await readFile(join(world.home, '.sdlc', id, 'scripts', 'init-template.mjs'), 'utf8')).trimEnd();
}

async function state(world: World, root: string): Promise<{ home: Record<string, string>; repository: Awaited<ReturnType<typeof snapshotRepository>> }> {
  return { home: await snapshotHome(world), repository: await snapshotRepository(world, root) };
}

describe('WI-0299 the repository init script, the bind that commits it and the checks around it', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0299-10000000_TC-BIND-COMMITS-INIT
  it('WI-0299-10000000_TC-BIND-COMMITS-INIT install.mjs --bind and sdlc bind commit the binding and the executable init script in one commit', async () => {
    const world = await createWorld();
    const first = await createConsumer(world, 'first', { legacy: true });
    const second = await createConsumer(world, 'second', { legacy: true });
    const countFirst = await commitCount(world, first);
    const countSecond = await commitCount(world, second);

    const id = await bound(world, one, first);
    const viaCli = await bundleCli(world, id, ['bind', id], second);
    expect(viaCli.code, viaCli.stderr).toBe(0);

    const expected = ['A .sdlc/NOTICE.md', 'A .sdlc/binding.json', `A ${SCRIPT}`, 'A scripts/init.sh', ...LEGACY_FILES.map((path) => `D ${path}`)].sort();
    expect(await commitCount(world, first)).toBe(countFirst + 1);
    expect(await commitCount(world, second)).toBe(countSecond + 1);
    expect(await commitChanges(world, first)).toEqual(expected);
    expect(await commitChanges(world, second)).toEqual(expected);
    const template = await templateOf(world, id);
    expect(template.split('\n')).toContain(INIT_MARKER);
    for (const root of [first, second]) {
      const script = await committedScript(world, root);
      expect(script.mode).toBe('100755');
      expect(script.bytes).toBe(template);
    }
    expect((await committedScript(world, first)).bytes).toBe((await committedScript(world, second)).bytes);

    const repeated = await install(world, one, { cwd: first, args: ['--bind'] });
    expect(repeated.code, repeated.stderr).toBe(0);
    expect(parseReport(repeated).binding.status).toBe('unchanged');
    const repeatedCli = await bundleCli(world, id, ['bind', id], second);
    expect(repeatedCli.code, repeatedCli.stderr).toBe(0);
    expect(await commitCount(world, first)).toBe(countFirst + 1);
    expect(await commitCount(world, second)).toBe(countSecond + 1);
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-REBIND-REFRESHES-INIT
  it('WI-0299-10000000_TC-REBIND-REFRESHES-INIT a bind to a bundle whose template differs changes the binding and the script in one commit', async () => {
    const { world, consumer, id: idOne } = await boundToOne();
    const firstScript = (await committedScript(world, consumer)).bytes;
    const count = await commitCount(world, consumer);

    const idTwo = await bound(world, oneOne, consumer);
    expect(idTwo).not.toBe(idOne);
    expect(await commitCount(world, consumer)).toBe(count + 1);
    expect(await commitChanges(world, consumer)).toEqual(['M .sdlc/binding.json', `M ${SCRIPT}`].sort());
    expect((await readBinding(consumer)).sdlc.id).toBe(idTwo);
    const script = await committedScript(world, consumer);
    expect(script.bytes).toBe(await templateOf(world, idTwo));
    expect(script.bytes).not.toBe(firstScript);
    expect(script.mode).toBe('100755');

    const repeated = await install(world, oneOne, { cwd: consumer, args: ['--bind'] });
    expect(repeated.code, repeated.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(count + 1);
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-BIND-ADDS-INIT-TO-BOUND
  it('WI-0299-10000000_TC-BIND-ADDS-INIT-TO-BOUND a repository bound without the script gets one commit that adds only the script', async () => {
    const { world, consumer } = await boundToOne();
    await git(world, consumer, ['rm', '--quiet', '--', SCRIPT]);
    await git(world, consumer, ['commit', '--quiet', '--no-verify', '-m', 'as a bind before the init script left it']);
    const bindingBytes = await readFile(join(consumer, '.sdlc', 'binding.json'));
    const repositoryId = (await readBinding(consumer)).repositoryId;
    const count = await commitCount(world, consumer);

    const rebound = await install(world, one, { cwd: consumer, args: ['--bind'] });
    expect(rebound.code, rebound.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(count + 1);
    expect(await commitChanges(world, consumer)).toEqual([`A ${SCRIPT}`]);
    expect(await readFile(join(consumer, '.sdlc', 'binding.json'))).toEqual(bindingBytes);
    const registry = await readJson<{ repositories: Record<string, { roots: string[] }> }>(join(world.home, '.sdlc', 'registry.json'));
    expect(Object.entries(registry.repositories).filter(([, entry]) => entry.roots.includes(consumer)).map(([id]) => id)).toEqual([repositoryId]);
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-BIND-INIT-REFUSALS
  it('WI-0299-10000000_TC-BIND-INIT-REFUSALS a bind refuses an uncommitted change to the script and a script that is not an sdlc init script, and changes nothing', async () => {
    const { world, consumer: modified, id } = await boundToOne();
    const foreign = await createConsumer(world, 'foreign');
    await mkdir(join(foreign, 'scripts'), { recursive: true });
    await writeFile(join(foreign, SCRIPT), '// the repository\'s own init script\n');
    await git(world, foreign, ['add', '--', SCRIPT]);
    await git(world, foreign, ['commit', '--quiet', '--no-verify', '-m', 'an init script of its own']);
    await writeFile(join(modified, SCRIPT), `${await readFile(join(modified, SCRIPT), 'utf8')}// edited\n`);

    for (const [root, bytes] of [[modified, await readFile(join(modified, SCRIPT))], [foreign, await readFile(join(foreign, SCRIPT))]] as const) {
      const before = await state(world, root);
      const viaInstaller = refusalLine(await install(world, one, { cwd: root, args: ['--bind'] }));
      expect(viaInstaller).toContain(SCRIPT);
      expect(await state(world, root)).toEqual(before);
      const viaCli = refusalLine(await bundleCli(world, id, ['bind', id], root));
      expect(viaCli).toContain(SCRIPT);
      expect(await state(world, root)).toEqual(before);
      expect(await readFile(join(root, SCRIPT))).toEqual(bytes);
    }
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-BIND-UNPUBLISHED-COMMIT
  it('WI-0299-10000000_TC-BIND-UNPUBLISHED-COMMIT install.mjs --bind warns once for a commit on no remote-tracking branch of origin, still binds, and is silent for a published commit', async () => {
    const world = await createWorld();
    const head = await git(world, unpublished.source, ['rev-parse', 'HEAD']);
    const warning = (stderr: string, commit: string): string[] => stderr.split('\n').filter((line) => line.includes(commit) || line.includes('--sdlc'));

    const withOrigin = await createConsumer(world, 'with-origin');
    const countWithOrigin = await commitCount(world, withOrigin);
    const first = await install(world, unpublished, { cwd: withOrigin, args: ['--bind'] });
    expect(first.code, first.stderr).toBe(0);
    expect(await commitCount(world, withOrigin)).toBe(countWithOrigin + 1);
    const binding = await readBinding(withOrigin);
    expect(binding.sdlc.source.commit).toBe(head);
    expect(binding.sdlc.source.url).toBe(ORIGIN_URL);
    expect(first.stderr.trim().split('\n')).toHaveLength(1);
    expect(warning(first.stderr, head)).toHaveLength(1);

    const withoutOrigin = await createConsumer(world, 'without-origin');
    const countWithoutOrigin = await commitCount(world, withoutOrigin);
    const second = await install(world, one, { cwd: withoutOrigin, args: ['--bind'] });
    expect(second.code, second.stderr).toBe(0);
    expect(await commitCount(world, withoutOrigin)).toBe(countWithoutOrigin + 1);
    expect(second.stderr.trim().split('\n')).toHaveLength(1);
    expect(warning(second.stderr, await git(world, one.source, ['rev-parse', 'HEAD']))).toHaveLength(1);

    await setOriginTracking(world, unpublished);
    const other = await createConsumer(world, 'published');
    const countOther = await commitCount(world, other);
    const third = await install(world, unpublished, { cwd: other, args: ['--bind'] });
    expect(third.code, third.stderr).toBe(0);
    expect(await commitCount(world, other)).toBe(countOther + 1);
    expect(warning(third.stderr, head)).toEqual([]);
    await setOriginTracking(world, unpublished, 'HEAD~1');
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-RECOVERY-NAMES-SCRIPT
  it('WI-0299-10000000_TC-RECOVERY-NAMES-SCRIPT the not-installed lines of the shim, the pre-commit hook and init.mjs name the script the repository has, and no script it lacks', async () => {
    const { world, consumer: withScript, id } = await boundToOne();
    const without = await createConsumer(world, 'without-script');
    await bound(world, one, without);
    await git(world, without, ['rm', '--quiet', '--', SCRIPT]);
    await git(world, without, ['commit', '--quiet', '--no-verify', '-m', 'no init script']);
    const home = join(world.home, '.sdlc');
    const shim = join(home, 'bin', 'sdlc.mjs');
    const initMachine = join(home, 'bin', 'init.mjs');
    const repositoryId = (await readBinding(withScript)).repositoryId;
    const outside = join(world.parent, 'outside');
    await mkdir(outside, { recursive: true });
    await makeTreeWritable(join(home, id));
    await rm(join(home, id), { recursive: true, force: true });

    const env = environment(world);
    const single = (result: { code: number | null; stdout: string; stderr: string }): string => {
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim().split('\n')).toHaveLength(1);
      return result.stderr.trim();
    };
    const scriptPath = join(withScript, SCRIPT);

    const viaShim = single(await run(process.execPath, [shim, 'version'], withScript, env));
    const viaRepository = single(await run(process.execPath, [shim, '--repository', repositoryId, 'version'], outside, env));
    const viaInit = single(await run(process.execPath, [initMachine], withScript, env));
    for (const line of [viaShim, viaRepository, viaInit]) expect(line).toContain(scriptPath);
    for (const line of [viaShim, viaRepository]) {
      expect(line).toContain(join(withScript, '.sdlc', 'binding.json'));
      expect(line).toContain(id);
      expect(line).toContain('bundle install');
    }

    const count = await commitCount(world, withScript);
    await writeFile(join(withScript, 'second.txt'), 'second\n');
    await git(world, withScript, ['add', '--', 'second.txt']);
    const commit = await run('git', ['-C', withScript, 'commit', '--quiet', '-m', 'second'], withScript, env);
    expect(commit.code, commit.stderr).not.toBe(0);
    expect(commit.stderr.split('\n').filter((line) => line.includes(scriptPath) && line.includes(id) && line.includes('bundle install'))).toHaveLength(1);
    expect(await commitCount(world, withScript)).toBe(count);

    const shimLine = single(await run(process.execPath, [shim, 'version'], without, env));
    const initLine = single(await run(process.execPath, [initMachine], without, env));
    for (const line of [shimLine, initLine]) {
      expect(line).not.toContain(SCRIPT);
      expect(line).not.toContain('setup script');
    }
    expect(shimLine).toContain('bundle install');
    expect(shimLine).toContain(join(without, '.sdlc', 'binding.json'));
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-DOCTOR-INIT
  it('WI-0299-10000000_TC-DOCTOR-INIT doctor prints the init and source lines after binding, ok when both hold and a fix for each failure', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    const id = await bound(world, published, consumer);
    const path = `${join(world.home, '.sdlc', 'bin')}${delimiter}${world.path}`;
    const names = ['binding', 'init', 'source', 'bundle', 'hooks', 'agents', 'registry', 'PATH', 'node', 'launch', 'notice'];
    const doctor = async (root: string, bundle: string): Promise<{ code: number | null; lines: string[] }> => {
      const result = await bundleCli(world, bundle, ['doctor'], root, { PATH: path });
      const lines = result.stdout.trim().split('\n');
      expect(lines.map((line) => line.split(':')[0]), result.stdout + result.stderr).toEqual(names);
      return { code: result.code, lines };
    };
    const onlyFailing = (lines: string[], name: string): string => {
      for (const line of lines) if (!line.startsWith(`${name}:`)) expect(line, line).toMatch(/^[A-Za-z]+: ok \(/u);
      const line = lines.find((candidate) => candidate.startsWith(`${name}:`))!;
      expect(line).not.toMatch(/^[A-Za-z]+: ok /u);
      expect(line).toContain('fix:');
      return line;
    };

    const healthy = await doctor(consumer, id);
    expect(healthy.code).toBe(0);
    for (const line of healthy.lines) expect(line, line).toMatch(/^[A-Za-z]+: ok \(/u);

    await git(world, consumer, ['rm', '--quiet', '--', SCRIPT]);
    await git(world, consumer, ['commit', '--quiet', '--no-verify', '-m', 'remove the init script']);
    const withoutScript = await doctor(consumer, id);
    expect(withoutScript.code).toBe(1);
    expect(onlyFailing(withoutScript.lines, 'init')).toContain(SCRIPT);

    const bare = await createConsumer(world, 'no-origin');
    const idBare = await bound(world, one, bare);
    const withoutSource = await doctor(bare, idBare);
    expect(withoutSource.code).toBe(1);
    expect(onlyFailing(withoutSource.lines, 'source')).toContain(await git(world, one.source, ['rev-parse', 'HEAD']));
  });
});
