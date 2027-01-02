import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readdir, readFile, rename, symlink } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { createStubClaude, readStubRecord, trustDirectories } from '../support/launch-bundle.js';
import {
  cleanupWorlds, commitCount, createCheckout, createConsumer, createWorld, environment, filesContaining, git, install, otherSdlcDirectory, packageRoot, parseReport, run, savedWorld,
  snapshotHome, terminal, type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0287: init.mjs on one terminal, the PATH of a launched session, and a clone that works without the checkout.

let one: Checkout;
let two: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0');
  two = await createCheckout(world, '2.0.0');
}, 120_000);

afterAll(cleanupWorlds, 120_000);

async function bound(world: World, checkout: Checkout, cwd: string): Promise<string> {
  const result = await install(world, checkout, { cwd, args: ['--bind'] });
  expect(result.code, result.stderr).toBe(0);
  return parseReport(result).bundle!.id;
}

/** A repository bound to the bundle of `one`: one installation, which every test that calls this starts from. */
const boundToOne = savedWorld(async (): Promise<{ world: World; consumer: string; id: string }> => {
  const world = await createWorld();
  const consumer = await createConsumer(world, 'consumer');
  return { world, consumer, id: await bound(world, one, consumer) };
});

const sdlcBin = (world: World): string => join(world.home, '.sdlc', 'bin');
const initScript = (world: World): string => join(sdlcBin(world), 'init.mjs');

/** The lines the terminal scripts print, as `name=value` records. */
function fields(stdout: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) result[line.slice(0, at)] = line.slice(at + 1);
  }
  return result;
}

function occurrences(path: string, entry: string): number {
  return path.split(delimiter).filter((part) => part === entry).length;
}

describe('WI-0287 init.mjs, the session PATH and a clone without the checkout', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0287-10000000_TC-TERMINAL-INIT
  it('WI-0287-10000000_TC-TERMINAL-INIT evaluating init.mjs twice puts the shim on that terminal\'s PATH once, --remove takes it off, and nothing else changes', async () => {
    const { world, consumer, id } = await boundToOne();
    const bin = sdlcBin(world);
    const home = await snapshotHome(world);
    const processPath = process.env.PATH;

    const script = [
      `eval "$(node '${initScript(world)}')"`,
      `eval "$(node '${initScript(world)}')"`,
      'echo "PATH1=$PATH"',
      'echo "FOUND=$(command -v sdlc)"',
      'echo "VERSION=$(sdlc version --json)"',
      `eval "$(node '${initScript(world)}' --remove)"`,
      'echo "PATH2=$PATH"',
    ].join('\n');
    const result = await terminal(world, consumer, script);
    expect(result.code, result.stderr).toBe(0);
    const printed = fields(result.stdout);
    expect(printed.PATH1!.split(delimiter)[0]).toBe(bin);
    expect(occurrences(printed.PATH1!, bin)).toBe(1);
    expect(printed.PATH1!.split(delimiter).slice(1)).toEqual(world.path.split(delimiter));
    expect(printed.FOUND).toBe(join(bin, 'sdlc'));
    expect(JSON.parse(printed.VERSION!)).toMatchObject({ id, version: '1.0.0', source: 'pin' });
    expect(printed.PATH2).toBe(world.path);
    expect(result.stderr).toContain(id);

    const other = await otherSdlcDirectory(world);
    const second = await terminal(world, consumer, [`eval "$(node '${initScript(world)}')"`, 'echo "PATH1=$PATH"', 'echo "FOUND=$(command -v sdlc)"'].join('\n'), {
      path: [other, world.path, bin].join(delimiter),
    });
    expect(second.code, second.stderr).toBe(0);
    const again = fields(second.stdout);
    expect(again.PATH1!.split(delimiter)[0]).toBe(bin);
    expect(occurrences(again.PATH1!, bin)).toBe(1);
    expect(again.PATH1!.split(delimiter)).toEqual([bin, other, ...world.path.split(delimiter)]);
    expect(again.FOUND).toBe(join(bin, 'sdlc'));

    expect(await snapshotHome(world)).toEqual(home);
    expect(process.env.PATH).toBe(processPath);
    expect(await readdir(world.home)).toEqual(['.sdlc']);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-TERMINAL-TWO-REPOSITORIES
  it('WI-0287-10000000_TC-TERMINAL-TWO-REPOSITORIES two terminals in two repositories bound to different versions each run their own bundle, and init refuses without a usable binding', async () => {
    const { world, consumer: first, id: idOne } = await boundToOne();
    const second = await createConsumer(world, 'second');
    const unbound = await createConsumer(world, 'unbound');
    const missing = await createConsumer(world, 'missing');
    const idTwo = await bound(world, two, second);
    await bound(world, one, missing);
    const sdlcHome = join(world.home, '.sdlc');
    const version = (directory: string): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      terminal(world, directory, [`eval "$(node '${initScript(world)}')"`, 'sdlc version --json'].join('\n'));
    const [a, b] = await Promise.all([version(first), version(second)]);
    expect(a.code, a.stderr).toBe(0);
    expect(b.code, b.stderr).toBe(0);
    expect(JSON.parse(a.stdout)).toMatchObject({ id: idOne, source: 'pin' });
    expect(JSON.parse(b.stdout)).toMatchObject({ id: idTwo, source: 'pin' });

    // `missing` is bound to the first bundle; take that bundle away from under it, after moving the first repository's own binding to the second one.
    await rename(join(sdlcHome, idOne), join(sdlcHome, `${idOne}.moved`));
    for (const directory of [unbound, missing]) {
      const refused = await run(process.execPath, [initScript(world)], directory, environment(world));
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe('');
      expect(refused.stderr.trim().split('\n')).toHaveLength(1);
      const evaluated = await terminal(world, directory, [`eval "$(node '${initScript(world)}' 2>/dev/null)"`, 'echo "PATH=$PATH"'].join('\n'));
      expect(fields(evaluated.stdout).PATH).toBe(world.path);
    }
    const missingLine = (await run(process.execPath, [initScript(world)], missing, environment(world))).stderr;
    expect(missingLine).toContain(idOne);
    expect(missingLine).toContain('not installed');
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-SESSION-PATH
  it('WI-0287-10000000_TC-SESSION-PATH a bundle launch puts the shim first on the session\'s PATH once and a source launch leaves PATH alone', async () => {
    const { world, consumer, id } = await boundToOne();
    const bin = sdlcBin(world);
    const stub = await createStubClaude(world.parent);
    const record = join(world.parent, 'stub-record.json');
    // WI-0300: a launch from a bundle needs its --add-dir folder trusted in Claude Code's record.
    await trustDirectories(world.home, [join(world.home, '.sdlc')]);
    const bundleLaunch = join(world.home, '.sdlc', id, 'scripts', 'launch.mjs');
    const launched = async (script: string, path: string, home = world.home): Promise<string> => {
      const result = await run(process.execPath, [script, '--repository', consumer], consumer, environment(world, { HOME: home, PATH: path, STUB_RECORD: record }));
      expect(result.code, result.stderr).toBe(0);
      const entry = (await readStubRecord(record)).allEnvironment.find((line) => line.startsWith('PATH='));
      return entry!.slice('PATH='.length);
    };

    const withoutBin = [stub.directory, world.path].join(delimiter);
    const first = await launched(bundleLaunch, withoutBin);
    expect(first.split(delimiter)[0]).toBe(bin);
    expect(occurrences(first, bin)).toBe(1);
    expect(first.split(delimiter).slice(1)).toEqual(withoutBin.split(delimiter));
    const withBin = [stub.directory, bin, world.path].join(delimiter);
    const second = await launched(bundleLaunch, withBin);
    expect(second.split(delimiter)[0]).toBe(bin);
    expect(occurrences(second, bin)).toBe(1);

    const sourceHome = join(world.parent, 'source-home');
    await mkdir(join(sourceHome, '.claude'), { recursive: true });
    await symlink(join(packageRoot, '.claude', 'agents'), join(sourceHome, '.claude', 'agents'));
    const source = await launched(join(packageRoot, 'scripts', 'launch.mjs'), withoutBin, sourceHome);
    expect(source).toBe(withoutBin);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-NO-CHECKOUT
  it('WI-0287-10000000_TC-NO-CHECKOUT installed and bound from a clean HOME, a clone works with the checkout renamed away', async () => {
    const world = await createWorld();
    const checkout = await createCheckout(world, '1.0.0');
    const origin = await createConsumer(world, 'origin', { workItem: 'WI-0001', branch: 'master' });
    const clone = join(world.parent, 'clone');
    await git(world, world.parent, ['clone', '--quiet', origin, clone]);
    const id = await bound(world, checkout, clone);
    const checkoutPath = checkout.source;
    await rename(checkoutPath, `${checkoutPath}-renamed`);
    const stub = await createStubClaude(world.parent);
    const home = join(world.home, '.sdlc');
    // WI-0300: a launch from a bundle needs its --add-dir folder trusted in Claude Code's record.
    await trustDirectories(world.home, [home]);

    const workItem = join(clone, '.docs', 'work-items', 'WI-0001', 'work-item.json');
    const document = JSON.parse(await readFile(workItem, 'utf8')) as Record<string, unknown>;
    const valid = `${JSON.stringify({ ...document, objective: 'A changed fixture objective.' }, null, 2)}\n`;
    const script = [
      `eval "$(node '${initScript(world)}' 2>/dev/null)"`,
      'echo "VERSION=$(sdlc version --json)"',
      'sdlc work-item list >/dev/null && echo LIST=0 || echo LIST=1',
      'sdlc work-item validate --work-item WI-0001 >&2 && echo VALIDATE=0 || echo VALIDATE=1',
      `printf '%s' '${valid.replaceAll("'", "'\\''")}' > '${workItem}'`,
      `git add -- '${workItem}'`,
      'git commit -q -m "valid change" >&2 && echo VALID=0 || echo VALID=1',
      `printf '%s' '{ broken' > '${workItem}'`,
      `git add -- '${workItem}'`,
      'git commit -q -m "invalid change" >/dev/null 2>&1 && echo INVALID=0 || echo INVALID=1',
      `git checkout -q HEAD -- '${workItem}'`,
      `node '${join(home, id, 'scripts', 'launch.mjs')}' --repository '${clone}' --dry-run >/dev/null 2>&1 && echo LAUNCH=0 || echo LAUNCH=1`,
    ].join('\n');
    const before = await commitCount(world, clone);
    const result = await terminal(world, clone, script, { path: [stub.directory, world.path].join(delimiter) });
    expect(result.code, result.stderr).toBe(0);
    const printed = fields(result.stdout);
    expect(JSON.parse(printed.VERSION!)).toMatchObject({ id, source: 'pin' });
    expect([printed.LIST, printed.VALIDATE, printed.VALID, printed.LAUNCH]).toEqual(['0', '0', '0', '0']);
    expect(printed.INVALID).toBe('1');
    expect(await commitCount(world, clone)).toBe(before + 1);

    expect(await filesContaining(world.home, checkoutPath, [`.sdlc/${id}`])).toEqual([]);
    expect(await filesContaining(join(clone, '.git', 'hooks'), checkoutPath)).toEqual([]);
    expect(await filesContaining(join(clone, '.git', 'info'), checkoutPath)).toEqual([]);
    expect((await readdir(join(clone, '.sdlc'))).sort()).toEqual(['NOTICE.md', 'binding.json']);
  });
});
