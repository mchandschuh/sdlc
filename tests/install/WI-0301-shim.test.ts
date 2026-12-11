import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  bindDirectory,
  copyShim,
  exists,
  installBundle,
  lines,
  removeTemporaryDirectories,
  runShim,
  snapshot,
  stubOutput,
  temporaryDirectory,
  writeRegistry,
  type FixtureBundle,
  type ShimRun,
} from '../support/sdlc-shim.js';

// Tests of WI-0301: the shim refuses a SDLC_BUNDLE that differs from the binding that applies, and accepts
// --force-binding-override. Every case runs a copy of scripts/sdlc-shim.mjs as a child process against hand-written
// stub bundles in a temporary SDLC_HOME, with a temporary HOME and no inherited SDLC_* variable
// (tests/support/sdlc-shim.ts); nothing reads the real ~/.sdlc or ~/.claude, the network or the repository's .docs data.

vi.setConfig({ testTimeout: 60000 });

afterEach(removeTemporaryDirectories);

const FLAG = '--force-binding-override';
const REGISTERED = '1'.repeat(32);

interface Box {
  readonly root: string;
  readonly home: string;
  readonly userHome: string;
  readonly repos: string;
  readonly shim: string;
  /** The file every stub bundle appends a line to when it runs. */
  readonly marker: string;
  readonly E: FixtureBundle;
  readonly B: FixtureBundle;
  /** The repository bound to B, registered in the registry of the temporary HOME. */
  readonly r: string;
}

async function box(): Promise<Box> {
  const root = await temporaryDirectory();
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  const repos = join(root, 'repos');
  await Promise.all([home, userHome, repos].map((directory) => mkdir(directory, { recursive: true })));
  const [E, B] = await Promise.all([installBundle(home, { variant: 'e' }), installBundle(home, { variant: 'b' })]);
  const r = join(repos, 'r');
  await mkdir(r, { recursive: true });
  await bindDirectory(r, B);
  await writeRegistry(userHome, { [REGISTERED]: [r] });
  return { root, home, userHome, repos, shim: await copyShim(join(home, 'bin')), marker: join(root, 'marker'), E, B, r };
}

function run(world: Box, cwd: string, args: readonly string[], env: Record<string, string | undefined> = {}): Promise<ShimRun> {
  return runShim(world.shim, { args, cwd, userHome: world.userHome, sdlcHome: world.home, env: { STUB_MARKER: world.marker, ...env } });
}

describe('WI-0301 the shim and a conflicting SDLC_BUNDLE', () => {
  // SDLC-TEST-CASE: WI-0301-10000000_TC-OVERRIDE-REFUSED
  it('WI-0301-10000000_TC-OVERRIDE-REFUSED the shim refuses a SDLC_BUNDLE that differs from the binding that applies', async () => {
    const world = await box();
    const subdirectory = join(world.r, 'sub', 'deeper');
    await mkdir(subdirectory, { recursive: true });
    const roots = [world.home, world.userHome, world.repos];
    const before = await snapshot(...roots);
    const cases: [string, string, readonly string[]][] = [
      ['the root of the repository', world.r, ['work-item', 'list']],
      ['a subdirectory of the repository', subdirectory, ['work-item', 'list']],
      ['outside the repository with --repository', world.repos, ['--repository', REGISTERED, 'work-item', 'list']],
    ];
    for (const [description, cwd, args] of cases) {
      const result = await run(world, cwd, args, { SDLC_BUNDLE: world.E.id });
      expect(result.code, `${description}: ${result.stdout}`).toBe(1);
      expect(result.signal).toBeNull();
      expect(result.stdout, description).toBe('');
      const written = lines(result.stderr);
      expect(written, `${description}: ${result.stderr}`).toHaveLength(1);
      for (const part of [world.E.id, world.B.id, FLAG]) expect(written[0], description).toContain(part);
      expect(await exists(world.marker), description).toBe(false);
      expect(await snapshot(...roots), description).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0301-10000000_TC-OVERRIDE-UNCHANGED
  it('WI-0301-10000000_TC-OVERRIDE-UNCHANGED the shim selects as before when no SDLC_BUNDLE conflicts, and the flag then has no effect', async () => {
    const world = await box();
    const free = join(world.repos, 'free');
    await mkdir(free, { recursive: true });
    const cases: [string, string, readonly string[], Record<string, string>, FixtureBundle][] = [
      ['SDLC_BUNDLE equal to the binding', world.r, ['work-item', 'list'], { SDLC_BUNDLE: world.B.id }, world.B],
      ['SDLC_BUNDLE where no binding applies', free, ['work-item', 'list'], { SDLC_BUNDLE: world.E.id }, world.E],
      ['a bound repository without SDLC_BUNDLE', world.r, ['work-item', 'list'], {}, world.B],
      ['the flag without SDLC_BUNDLE', world.r, [FLAG, 'work-item', 'list'], {}, world.B],
      ['the flag with SDLC_BUNDLE equal to the binding', world.r, [FLAG, 'work-item', 'list'], { SDLC_BUNDLE: world.B.id }, world.B],
    ];
    for (const [description, cwd, args, env, expected] of cases) {
      const result = await run(world, cwd, args, env);
      expect(result.code, `${description}: ${result.stderr}`).toBe(0);
      expect(result.stderr, description).toBe('');
      const output = stubOutput(result);
      expect(output.id, description).toBe(expected.id);
      expect(output.args, description).toEqual(['work-item', 'list']);
    }
  });

  // SDLC-TEST-CASE: WI-0301-10000000_TC-OVERRIDE-FORCED
  it('WI-0301-10000000_TC-OVERRIDE-FORCED with --force-binding-override the shim runs the SDLC_BUNDLE bundle and warns once', async () => {
    const world = await box();
    const cases: [string, string, readonly string[], readonly string[]][] = [
      ['the flag first, inside the repository', world.r, [FLAG, 'work-item', 'list'], ['work-item', 'list']],
      ['--repository, then the flag', world.repos, ['--repository', REGISTERED, FLAG, 'work-item', 'list'], ['--repository', REGISTERED, 'work-item', 'list']],
      ['the flag, then --repository', world.repos, [FLAG, '--repository', REGISTERED, 'work-item', 'list'], ['--repository', REGISTERED, 'work-item', 'list']],
    ];
    for (const [description, cwd, args, forwarded] of cases) {
      const result = await run(world, cwd, args, { SDLC_BUNDLE: world.E.id });
      expect(result.code, `${description}: ${result.stderr}`).toBe(0);
      const written = lines(result.stderr);
      expect(written, `${description}: ${result.stderr}`).toHaveLength(1);
      for (const part of [world.E.id, world.B.id]) expect(written[0], description).toContain(part);
      const output = stubOutput(result);
      expect(output.id, description).toBe(world.E.id);
      expect(output.args, description).toEqual(forwarded);
    }

    // `version` is answered after the flag, for the bundle of SDLC_BUNDLE.
    const version = await run(world, world.r, [FLAG, 'version', '--json'], { SDLC_BUNDLE: world.E.id });
    expect(version.code, version.stderr).toBe(0);
    expect(JSON.parse(version.stdout)).toMatchObject({ id: world.E.id, version: world.E.version, source: 'env' });
    const written = lines(version.stderr);
    expect(written, version.stderr).toHaveLength(1);
    for (const part of [world.E.id, world.B.id]) expect(written[0]).toContain(part);
  });
});
