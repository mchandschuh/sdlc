import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  LEGACY_FILES, ORIGIN_URL, bundleCli, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createWorld, git, install, otherSdlcDirectory, parseReport, readJson, refusalLine,
  run, savedWorld, environment, snapshotHome, snapshotRepository, snapshotTree, type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0287: the commands sdlc bind, sdlc unbind, sdlc use and sdlc doctor.

const CURRENT_SCHEMA = 'sdlc-current/v1/sdlc-current.schema.json';
const BINDING_SCHEMA = 'sdlc-binding/v1/sdlc-binding.schema.json';

let one: Checkout;
let two: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0', { origin: ORIGIN_URL });
  two = await createCheckout(world, '2.0.0');
}, 120_000);

afterAll(cleanupWorlds, 120_000);

interface Binding {
  repositoryId: string;
  sdlc: { id: string; version: string; hash: string; node: string; source: Record<string, unknown> };
}

async function installed(world: World, checkout: Checkout, cwd: string, args: readonly string[] = []): Promise<string> {
  const result = await install(world, checkout, { cwd, args });
  expect(result.code, result.stderr).toBe(0);
  return parseReport(result).bundle!.id;
}

// Two installations that the tests below start from; the installer itself is tested in WI-0287.test.ts and WI-0287-bind.test.ts.

/** Both bundles installed from a repository in the legacy layout, which stays unbound. */
const unboundWithBoth = savedWorld(async (): Promise<{ world: World; consumer: string; idOne: string; idTwo: string }> => {
  const world = await createWorld();
  const consumer = await createConsumer(world, 'consumer', { legacy: true });
  return { world, consumer, idOne: await installed(world, one, consumer), idTwo: await installed(world, two, consumer) };
});

/** A repository bound to the first bundle, and the second bundle installed from another one. */
const boundToOne = savedWorld(async (): Promise<{ world: World; consumer: string; idOne: string; idTwo: string }> => {
  const world = await createWorld();
  const consumer = await createConsumer(world, 'consumer');
  const idOne = await installed(world, one, consumer, ['--bind']);
  return { world, consumer, idOne, idTwo: await installed(world, two, await createConsumer(world, 'unbound')) };
});

async function everything(world: World, root: string): Promise<{ home: Record<string, string>; repository: Awaited<ReturnType<typeof snapshotRepository>> }> {
  return { home: await snapshotHome(world), repository: await snapshotRepository(world, root) };
}

describe('WI-0287 sdlc bind, unbind, use and doctor', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0287-10000000_TC-BIND-COMMAND
  it('WI-0287-10000000_TC-BIND-COMMAND sdlc bind and sdlc unbind commit the binding and its removal once and leave the shim alone', async () => {
    const { world, consumer, idOne: id } = await unboundWithBoth();
    const before = await commitCount(world, consumer);

    const bound = await bundleCli(world, id, ['bind', id], consumer);
    expect(bound.code, bound.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(before + 1);
    expect(await commitChanges(world, consumer)).toEqual(['A .sdlc/NOTICE.md', 'A .sdlc/binding.json', 'A scripts/init.mjs', 'A scripts/init.sh', ...LEGACY_FILES.map((path) => `D ${path}`)].sort());
    const binding = await readJson<Binding>(join(consumer, '.sdlc', 'binding.json'));
    expect(await validateAgainstSchema(BINDING_SCHEMA, binding)).toEqual([]);
    const manifest = await readJson<{ id: string; hash: string; version: string }>(join(world.home, '.sdlc', id, 'bundle.json'));
    expect(binding.sdlc).toMatchObject({ id, hash: manifest.hash, version: manifest.version });
    const record = await readJson<{ source: Record<string, unknown> }>(join(world.home, '.sdlc', 'sources', `${id}.json`));
    expect(binding.sdlc.source).toEqual(record.source);

    const again = await bundleCli(world, id, ['bind', id], consumer);
    expect(again.code, again.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(before + 1);

    const bin = await snapshotTree(join(world.home, '.sdlc', 'bin'));
    const unbound = await bundleCli(world, id, ['unbind'], consumer);
    expect(unbound.code, unbound.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(before + 2);
    expect(await commitChanges(world, consumer)).toEqual(['D .sdlc/binding.json']);
    expect(await snapshotTree(join(world.home, '.sdlc', 'bin'))).toEqual(bin);

    const unboundAgain = await bundleCli(world, id, ['unbind'], consumer);
    expect(unboundAgain.code, unboundAgain.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(before + 2);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-BIND-COMMAND-REFUSALS
  it('WI-0287-10000000_TC-BIND-COMMAND-REFUSALS sdlc bind and unbind refuse with exit 1 and change nothing', async () => {
    const { world, consumer, idOne, idTwo } = await unboundWithBoth();
    const refuse = async (args: readonly string[], cwd: string, bundle = idOne, mention?: string): Promise<void> => {
      const before = await everything(world, cwd);
      const result = await bundleCli(world, bundle, args, cwd);
      expect(result.code, `${args.join(' ')}: ${result.stdout}`).toBe(1);
      expect(result.stderr.trim().split('\n'), args.join(' ')).toHaveLength(1);
      if (mention !== undefined) expect(result.stderr).toContain(mention);
      expect(await everything(world, cwd), args.join(' ')).toEqual(before);
    };

    await refuse(['bind', '9.9.9-0123456789ab'], consumer, idOne, '9.9.9-0123456789ab');
    await refuse(['bind', '../outside'], consumer, idOne, '../outside');
    await refuse(['bind'], consumer);
    await rm(join(world.home, '.sdlc', 'sources', `${idOne}.json`));
    await refuse(['bind', idOne], consumer, idOne, 'source');

    const bound = await bundleCli(world, idTwo, ['bind', idTwo], consumer);
    expect(bound.code, bound.stderr).toBe(0);
    const lower = await createConsumer(world, 'lower');
    const source = join(world.home, '.sdlc', 'sources', `${idOne}.json`);
    await writeFile(source, `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/bundle-source/v1', id: idOne, source: { name: 'sdlc', commit: await git(world, one.source, ['rev-parse', 'HEAD']), tree: await git(world, one.source, ['rev-parse', 'HEAD^{tree}']), tag: null } }, null, 2)}\n`);
    await refuse(['bind', idOne], consumer, idTwo, '--allow-downgrade');
    expect((await bundleCli(world, idTwo, ['bind', idOne, '--allow-downgrade'], consumer)).code).toBe(0);
    expect((await readJson<Binding>(join(consumer, '.sdlc', 'binding.json'))).sdlc.version).toBe('1.0.0');

    await git(world, lower, ['checkout', '--quiet', '-b', 'feature']);
    await refuse(['bind', idOne], lower, idOne, 'feature');
    await refuse(['unbind'], lower, idOne, 'feature');
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-BIND-COMMAND-SELF
  it('WI-0287-10000000_TC-BIND-COMMAND-SELF sdlc bind refuses in the sdlc repository itself and changes nothing', async () => {
    const { world, consumer, idOne: id } = await unboundWithBoth();
    // `two.source` is a committed sdlc repository (package.json named sdlc, schemas/ committed), on the branch bind would otherwise accept.
    const branch = await git(world, two.source, ['symbolic-ref', '--short', 'HEAD']);
    expect(['main', 'master']).toContain(branch);

    const before = await everything(world, two.source);
    const commits = await commitCount(world, two.source);
    const refused = await bundleCli(world, id, ['bind', id], two.source);
    expect(refused.code, refused.stdout).toBe(1);
    expect(refused.stderr.trim().split('\n')).toHaveLength(1);
    expect(refused.stderr).toContain('sdlc repository itself');
    expect(await everything(world, two.source)).toEqual(before);
    expect(await commitCount(world, two.source)).toBe(commits);

    // The refusal is about the sdlc repository, not about a repository that merely has a package.json: a consumer binds.
    const bound = await bundleCli(world, id, ['bind', id], consumer);
    expect(bound.code, bound.stderr).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-USE
  it('WI-0287-10000000_TC-USE sdlc use repoints current.json and refuses an id that is not installed', async () => {
    const { world, consumer, idOne, idTwo } = await unboundWithBoth();
    const current = join(world.home, '.sdlc', 'current.json');
    expect((await readJson<{ id: string }>(current)).id).toBe(idOne);

    const used = await bundleCli(world, idOne, ['use', idTwo], consumer);
    expect(used.code, used.stderr).toBe(0);
    const document = await readJson<{ id: string }>(current);
    expect(await validateAgainstSchema(CURRENT_SCHEMA, document)).toEqual([]);
    expect(document.id).toBe(idTwo);
    const plain = join(world.parent, 'plain');
    await mkdir(plain);
    const version = await run(process.execPath, [join(world.home, '.sdlc', 'bin', 'sdlc.mjs'), 'version', '--json'], plain, environment(world));
    expect(version.code, version.stderr).toBe(0);
    expect(JSON.parse(version.stdout)).toMatchObject({ id: idTwo, source: 'current' });

    const bytes = await readFile(current);
    for (const bad of ['9.9.9-0123456789ab', '../outside']) {
      const result = await bundleCli(world, idOne, ['use', bad], consumer);
      expect(result.code, bad).toBe(1);
      expect(result.stderr.trim().split('\n')).toHaveLength(1);
      expect(await readFile(current)).toEqual(bytes);
    }
    expect((await readdir(join(world.home, '.sdlc'))).sort()).toEqual([idOne, idTwo, '.staging', 'bin', 'current.json', 'registry.json', 'sources'].sort());
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-DOCTOR-HEALTHY
  it('WI-0287-10000000_TC-DOCTOR-HEALTHY sdlc doctor and doctor --verify report every check ok in a healthy installation and write nothing', async () => {
    const { world, consumer, idOne: id } = await boundToOne();
    const path = `${join(world.home, '.sdlc', 'bin')}${delimiter}${world.path}`;
    const before = await everything(world, consumer);
    for (const args of [['doctor'], ['doctor', '--verify']]) {
      const result = await bundleCli(world, id, args, consumer, { PATH: path });
      expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
      const lines = result.stdout.trim().split('\n');
      expect(lines.map((line) => line.split(':')[0])).toEqual(['binding', 'init', 'source', 'bundle', 'hooks', 'agents', 'registry', 'PATH', 'node', 'launch', 'notice']);
      for (const line of lines) expect(line, line).toMatch(/^[A-Za-z]+: ok \(/u);
      expect(await everything(world, consumer)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-DOCTOR-PROBLEMS
  it('WI-0287-10000000_TC-DOCTOR-PROBLEMS sdlc doctor reports each broken check with its fix and exit 1, and --verify finds a modified bundle file', async () => {
    const { world, consumer, idOne, idTwo } = await boundToOne();
    const sdlcHome = join(world.home, '.sdlc');
    const good = `${join(sdlcHome, 'bin')}${delimiter}${world.path}`;
    const doctor = async (check: string, options: { path?: string; through?: string; args?: string[] } = {}): Promise<string> => {
      const result = await bundleCli(world, options.through ?? idOne, ['doctor', ...(options.args ?? [])], consumer, { PATH: options.path ?? good });
      expect(result.code, `${check}: ${result.stdout}${result.stderr}`).toBe(1);
      const line = result.stdout.split('\n').find((candidate) => candidate.startsWith(`${check}:`));
      expect(line, `${check}: ${result.stdout}`).toBeDefined();
      expect(line, check).not.toMatch(/^[A-Za-z]+: ok /u);
      expect(line, check).toContain('fix:');
      return line!;
    };
    const bindingPath = join(consumer, '.sdlc', 'binding.json');
    const bindingBytes = await readFile(bindingPath);

    await writeFile(bindingPath, '{ not json');
    await doctor('binding');
    await writeFile(bindingPath, bindingBytes);

    const unsatisfiable = JSON.parse(bindingBytes.toString('utf8')) as Binding;
    unsatisfiable.sdlc.node = '>=999.0.0';
    await writeFile(bindingPath, `${JSON.stringify(unsatisfiable, null, 2)}\n`);
    expect(await doctor('node')).toContain('>=999.0.0');
    await writeFile(bindingPath, bindingBytes);

    await rename(join(sdlcHome, idOne), join(sdlcHome, `${idOne}.moved`));
    expect(await doctor('bundle', { through: idTwo })).toContain(idOne);
    await rename(join(sdlcHome, `${idOne}.moved`), join(sdlcHome, idOne));

    const hook = join(consumer, '.git', 'hooks', 'pre-commit');
    const hookBytes = await readFile(hook);
    await writeFile(hook, '#!/bin/sh\nexit 0\n');
    await chmod(hook, 0o755);
    expect(await doctor('hooks')).toContain('pre-commit');
    await writeFile(hook, hookBytes);
    await chmod(hook, 0o755);

    const registryPath = join(sdlcHome, 'registry.json');
    const registryBytes = await readFile(registryPath);
    const registry = JSON.parse(registryBytes.toString('utf8')) as { repositories: Record<string, unknown> };
    registry.repositories = {};
    await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
    expect(await doctor('registry')).toContain(consumer);
    await writeFile(registryPath, registryBytes);

    expect(await doctor('PATH', { path: world.path })).toContain('init.mjs');
    const other = await otherSdlcDirectory(world);
    const foreign = await doctor('PATH', { path: `${other}${delimiter}${good}` });
    expect(foreign).toContain(join(other, 'sdlc'));
    expect(foreign).toContain('init.mjs');

    const file = join(sdlcHome, idOne, 'bin', 'cli.js');
    await chmod(join(sdlcHome, idOne, 'bin'), 0o755);
    await chmod(file, 0o644);
    await writeFile(file, `${await readFile(file, 'utf8')}\n// modified\n`);
    const plain = await bundleCli(world, idOne, ['doctor'], consumer, { PATH: good });
    expect(plain.code, plain.stdout).toBe(0);
    expect(await doctor('bundle', { args: ['--verify'] })).toContain('bin/cli.js');
  });
});
