import { afterAll, describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HOOKS, bundleVerifies, createStandIns, createUnrelatedRepository, installedHash, resetWorld, standInEnvironment, use } from '../support/bootstrap.js';
import { PLACEHOLDER } from '../support/build-bundle.js';
import {
  advanceCheckout, cleanupWorlds, createCheckout, createConsumer, createWorld, git, install, readJson, run, savedWorld, snapshotRepository, snapshotTree, type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0299: the repository init script, run the way a terminal runs it, as `eval "$(node scripts/init.mjs ...)"` in
// a `sh` process of a clone. The script a bind committed comes from a real `install.mjs --bind` of a committed fixture sdlc
// checkout. The network is never used: the download and `git clone` of a URL would be recorded by the stand-ins of
// tests/support/bootstrap.ts, and the tests assert that none was made.

const SCRIPT = 'scripts/init.mjs';

let world: World;

afterAll(cleanupWorlds, 120_000);

interface Bound {
  readonly checkout: Checkout;
  readonly consumer: string;
  readonly clone: string;
  readonly id: string;
  readonly commit: string;
  readonly repositoryId: string;
}

let counter = 0;

/** A fixture checkout of `version` and a consumer bound to it by `install.mjs --bind`, with a fresh clone of the consumer. */
async function bind(version: string): Promise<Bound> {
  counter += 1;
  const checkout = await createCheckout(world, version);
  const consumer = await createConsumer(world, `init-consumer-${counter}`);
  const result = await install(world, checkout, { cwd: consumer, args: ['--bind'] });
  expect(result.code, result.stderr).toBe(0);
  const clone = join(world.parent, `init-clone-${counter}`);
  const cloned = await run('git', ['clone', '--quiet', consumer, clone], world.parent, (await standInEnvironment(world)));
  expect(cloned.code, cloned.stderr).toBe(0);
  const binding = await readJson<{ repositoryId: string; sdlc: { id: string; source: { commit: string } } }>(join(consumer, '.sdlc', 'binding.json'));
  return { checkout, consumer, clone, id: binding.sdlc.id, commit: binding.sdlc.source.commit, repositoryId: binding.repositoryId };
}

/** A world with the stand-ins and one bound consumer with its clone: one installation, which every test starts from. `world` is this world. */
const boundConsumer = savedWorld(async (): Promise<{ world: World; bound: Bound }> => {
  world = await createWorld();
  await createStandIns(world);
  return { world, bound: await bind('3.0.0') };
});

/** Evaluate the output of the init script of `clone` in a `sh` that stands for a terminal, then run `after` there. */
async function terminal(clone: string, evaluation: readonly string[], after: string, stand: Parameters<typeof standInEnvironment>[1] = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const script = [...evaluation.map((arguments_) => `eval "$(node scripts/init.mjs ${arguments_})"`), after].join('\n');
  return run('sh', ['-c', script], clone, await standInEnvironment(world, stand));
}

function version(stdout: string): { id: string; source: string } {
  const line = stdout.split('\n').find((candidate) => candidate.startsWith('{'))!;
  return JSON.parse(line) as { id: string; source: string };
}

describe('WI-0299 the repository init script', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0299-10000000_TC-INIT-HOLDS-NO-SDLC
  it('WI-0299-10000000_TC-INIT-HOLDS-NO-SDLC the committed init script imports Node.js built-ins only and holds no path into sdlc', async () => {
    const { bound } = await boundConsumer();
    const text = await git(world, bound.consumer, ['show', `HEAD:${SCRIPT}`]);
    const specifiers = [
      ...[...text.matchAll(/\bimport\s*(?:[^'"()]*?\bfrom\s*)?['"]([^'"]+)['"]/gu)].map((match) => match[1]!),
      ...[...text.matchAll(/\b(?:import|require)\(\s*['"]([^'"]+)['"]/gu)].map((match) => match[1]!),
    ];
    expect(specifiers.length).toBeGreaterThan(5);
    expect(specifiers.filter((specifier) => !specifier.startsWith('node:'))).toEqual([]);
    expect(text).not.toContain(PLACEHOLDER);
    for (const path of [join(world.home, '.sdlc'), join(world.home, '.sdlc', bound.id), bound.checkout.source]) expect(text).not.toContain(path);
    expect(text).not.toMatch(/\/home\//u);
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-INIT-INSTALLED-REGISTERS
  it('WI-0299-10000000_TC-INIT-INSTALLED-REGISTERS with the bundle installed, evaluating the script twice puts the shim first on PATH once, offline and without touching the bundle', async () => {
    const { bound } = await boundConsumer();
    const home = join(world.home, '.sdlc');
    const before = await snapshotTree(join(home, bound.id));
    const usedBefore = await use(world);

    const result = await terminal(bound.clone, ['', ''], 'printf "%s\\n" "$PATH"\ncommand -v sdlc\nsdlc version --json', { git: 'record' });
    expect(result.code, result.stderr).toBe(0);
    const [path, found] = result.stdout.split('\n');
    const entries = path!.split(':');
    expect(entries.filter((entry) => entry === join(home, 'bin'))).toHaveLength(1);
    expect(entries[0]).toBe(join(home, 'bin'));
    expect(found).toBe(join(home, 'bin', 'sdlc'));
    expect(version(result.stdout)).toMatchObject({ id: bound.id, source: 'pin' });
    expect(await use(world)).toEqual(usedBefore);
    expect(await snapshotTree(join(home, bound.id))).toEqual(before);

    // --print-id and --help register nothing and print their text on standard output, as the setup script does.
    const printed = await run(process.execPath, [join(bound.clone, SCRIPT), '--print-id'], bound.clone, await standInEnvironment(world));
    expect([printed.code, printed.stdout, printed.stderr]).toEqual([0, `${bound.id}\n`, '']);
    const help = await run(process.execPath, [join(bound.clone, SCRIPT), '--help'], bound.clone, await standInEnvironment(world));
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('eval "$(node scripts/init.mjs');
    expect(help.stderr).toBe('');
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-INIT-INSTALLS-MISSING
  it('WI-0299-10000000_TC-INIT-INSTALLS-MISSING with an empty home and a moved checkout, the script rebuilds the pinned commit offline, sets the clone up and registers the shell', async () => {
    const { bound } = await boundConsumer();
    const tip = await advanceCheckout(world, bound.checkout);
    expect(tip).not.toBe(bound.commit);
    await resetWorld(world);
    const checkoutBefore = await snapshotRepository(world, bound.checkout.source);

    const result = await terminal(bound.clone, [`--sdlc '${bound.checkout.source}' --offline --ci`], 'sdlc version --json', { git: 'record' });
    expect(result.code, result.stderr).toBe(0);
    const home = join(world.home, '.sdlc');
    expect(version(result.stdout)).toMatchObject({ id: bound.id, source: 'pin' });
    expect(await installedHash(home, bound.id)).toBe((await readJson<{ sdlc: { hash: string } }>(join(bound.clone, '.sdlc', 'binding.json'))).sdlc.hash);
    expect(await bundleVerifies(join(home, bound.id))).toBe(true);
    for (const hook of HOOKS) expect(await readFile(join(bound.clone, '.git', 'hooks', hook), 'utf8')).toContain('# >>> sdlc managed hook >>>');
    const registry = await readJson<{ repositories: Record<string, { roots: string[] }> }>(join(home, 'registry.json'));
    expect(registry.repositories[bound.repositoryId]?.roots).toEqual([bound.clone]);
    expect(await readdir(world.tmp)).toEqual([]);
    const used = await use(world);
    expect(used.fetches).toEqual([]);
    for (const clone of used.clones) expect(clone.slice(clone.indexOf('--') + 1), clone.join(' ')).not.toContainEqual(expect.stringMatching(/^(?:[a-z+]+:\/\/|git@)/u));
    expect(await snapshotRepository(world, bound.checkout.source)).toEqual(checkoutBefore);
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-INIT-FAILURE-LEAVES-PATH
  it('WI-0299-10000000_TC-INIT-FAILURE-LEAVES-PATH a script that cannot install prints one line, nothing to evaluate, and leaves PATH and the home as they were', async () => {
    const { bound } = await boundConsumer();
    await resetWorld(world);
    const unrelated = await createUnrelatedRepository(world);
    const home = join(world.home, '.sdlc');
    const homeBefore = await snapshotTree(home);

    const variants: { args: string[]; code: number; names?: string }[] = [
      { args: ['--offline'], code: 10 },
      { args: ['--sdlc', unrelated, '--offline'], code: 12, names: bound.commit },
    ];
    for (const { args, code, names } of variants) {
      const direct = await run(process.execPath, [join(bound.clone, SCRIPT), ...args], bound.clone, await standInEnvironment(world, { git: 'record' }));
      expect(direct.code, direct.stderr).toBe(code);
      expect(direct.stdout).toBe('');
      expect(direct.stderr.trim().split('\n')).toHaveLength(1);
      if (names !== undefined) expect(direct.stderr).toContain(names);

      const quoted = args.map((argument) => `'${argument}'`).join(' ');
      const shell = await run('sh', ['-c', `printf '%s\\n' "$PATH"\neval "$(node scripts/init.mjs ${quoted})"\nprintf '%s\\n' "$PATH"`], bound.clone, await standInEnvironment(world, { git: 'record' }));
      const [before, after] = shell.stdout.split('\n');
      expect(after).toBe(before);
      expect(shell.stderr.trim().split('\n')).toHaveLength(1);
      expect(await snapshotTree(home)).toEqual(homeBefore);
      expect(await readdir(world.tmp)).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0299-10000000_TC-INIT-TWO-REPOSITORIES
  it('WI-0299-10000000_TC-INIT-TWO-REPOSITORIES two clones bound to two bundles each register their own bundle and leave current.json alone', async () => {
    const { bound: first } = await boundConsumer();
    const second = await bind('3.5.0');
    expect(second.id).not.toBe(first.id);
    const currentPath = join(world.home, '.sdlc', 'current.json');
    expect(existsSync(currentPath)).toBe(true);
    const before = await readFile(currentPath);

    for (const bound of [first, second]) {
      const result = await terminal(bound.clone, [''], 'sdlc version --json');
      expect(result.code, result.stderr).toBe(0);
      expect(version(result.stdout)).toMatchObject({ id: bound.id, source: 'pin' });
    }
    expect(await readFile(currentPath)).toEqual(before);
  });
});
