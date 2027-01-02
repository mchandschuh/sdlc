import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { createStubClaude, readStubRecord, trustDirectories } from '../support/launch-bundle.js';
import {
  agentCommands, markHookHandler, plantedCopy, scanTree, shell,
} from '../support/legacy-migration.js';
import {
  LEGACY_FILES, cleanupWorlds, createCheckout, createConsumer, createWorld, environment, git, initLine, install, parseReport, readJson, run, savedWorld, snapshotTree, terminal,
  type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0290: the acceptance suite of the installer series. A bound clone keeps working with the checkout renamed away and
// nothing of the sdlc home refers to the checkout; a bound repository tracks only the binding (and its own optional files); two
// clones bound to two versions run at the same time with their own agents and hooks.

afterAll(cleanupWorlds, 120_000);

const sdlcHome = (world: World): string => join(world.home, '.sdlc');

/** WI-0300: a launch from a bundle needs its directory trusted in Claude Code's record, `~/.claude.json`; the world's sdlc home is. */
const trustSdlcHome = (world: World): Promise<void> => trustDirectories(world.home, [sdlcHome(world)]);

/** What a bound clone of a fixture repository that holds a valid work item needs: the clone, the id of its bundle, and a terminal-ready stub `claude`. */
async function boundClone(world: World, checkout: Checkout, name = 'clone'): Promise<{ clone: string; id: string }> {
  const origin = await createConsumer(world, `${name}-origin`, { workItem: 'WI-0001', branch: 'master' });
  const clone = join(world.parent, name);
  await git(world, world.parent, ['clone', '--quiet', origin, clone]);
  const result = await install(world, checkout, { cwd: clone, args: ['--bind'] });
  expect(result.code, result.stderr).toBe(0);
  await trustSdlcHome(world);
  return { clone, id: parseReport(result).bundle!.id };
}

/** A bound clone whose checkout was renamed away after the installation: one installation, which every test that calls this starts from. */
const cloneWithoutCheckout = savedWorld(async (): Promise<{ world: World; original: string; moved: string; clone: string; id: string }> => {
  const world = await createWorld();
  const { source: original } = await createCheckout(world, '1.0.0');
  const { clone, id } = await boundClone(world, { source: original, version: '1.0.0' });
  const moved = join(world.parent, 'moved-checkout');
  await rename(original, moved);
  expect(existsSync(original)).toBe(false);
  return { world, original, moved, clone, id };
});

/** The lines the terminal scripts print, as `name=value` records. */
function fields(stdout: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) result[line.slice(0, at)] = line.slice(at + 1);
  }
  return result;
}

describe('WI-0290 acceptance: no checkout, no tracked artifacts, two clones', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0290-10000000_TC-NO-CHECKOUT-RUN
  it('WI-0290-10000000_TC-NO-CHECKOUT-RUN a bound clone runs the CLI, the hooks, launch, the agent commands and schema validation with the checkout renamed away', async () => {
    const { world, original, moved, clone, id } = await cloneWithoutCheckout();
    const bundle = join(sdlcHome(world), id);
    const stub = await createStubClaude(world.parent);

    const workItem = join(clone, '.docs', 'work-items', 'WI-0001', 'work-item.json');
    const document = JSON.parse(await readFile(workItem, 'utf8')) as Record<string, unknown>;
    const valid = `${JSON.stringify({ ...document, objective: 'A changed fixture objective.' }, null, 2)}\n`;
    const schemas = join(bundle, 'schemas');
    const script = [
      initLine(world.home),
      'echo "VERSION=$(sdlc version --json)"',
      'sdlc work-item list >/dev/null && echo LIST=0 || echo LIST=1',
      'sdlc work-item validate --work-item WI-0001 >/dev/null && echo VALIDATE=0 || echo VALIDATE=1',
      `printf '%s' '${valid.replaceAll("'", "'\\''")}' > '${workItem}'`,
      `git add -- '${workItem}'`,
      'git commit -q -m "valid change" >/dev/null 2>&1 && echo VALID=0 || echo VALID=1',
      `printf '%s' '{ broken' > '${workItem}'`,
      `git add -- '${workItem}'`,
      'git commit -q -m "invalid change" >/dev/null 2>&1 && echo INVALID=0 || echo INVALID=1',
      `git checkout -q HEAD -- '${workItem}'`,
      `node '${join(bundle, 'scripts', 'launch.mjs')}' --repository '${clone}' --dry-run >/dev/null 2>&1 && echo LAUNCH=0 || echo LAUNCH=1`,
      `node '${join(bundle, 'bin', 'schema-validate.js')}' --root '${schemas}' $(find '${schemas}' -type f -name '*.schema.json' | sort) >/dev/null 2>&1 && echo SCHEMAS=0 || echo SCHEMAS=1`,
    ].join('\n');
    const commitsBefore = (await git(world, clone, ['rev-list', '--count', 'HEAD'])).trim();
    const result = await terminal(world, clone, script, { path: [stub.directory, world.path].join(delimiter) });
    expect(result.code, result.stderr).toBe(0);
    const printed = fields(result.stdout);
    expect(JSON.parse(printed.VERSION!)).toMatchObject({ id, version: '1.0.0', source: 'pin' });
    expect([printed.LIST, printed.VALIDATE, printed.VALID, printed.INVALID, printed.LAUNCH, printed.SCHEMAS]).toEqual(['0', '0', '0', '1', '0', '0']);
    expect(Number(await git(world, clone, ['rev-list', '--count', 'HEAD']))).toBe(Number(commitsBefore) + 1);

    // The commands an agent definition of the bundle holds: the guard hook refuses a push, the state script answers.
    const commands = await agentCommands(join(bundle, '.claude', 'agents', 'sdlc-implementer.md'));
    expect(commands.guard).toContain(bundle);
    expect(commands.state).toContain(bundle);
    const guardInput = JSON.stringify({ agent_type: 'sdlc-implementer', tool_name: 'Bash', cwd: clone, tool_input: { command: 'git push origin master' } });
    const guard = await shell(world, clone, commands.guard, guardInput);
    expect(guard.code).toBe(2);
    expect(guard.stderr).toContain('pushing is never allowed');
    const defaults = await readJson<{ gateConcurrency: number }>(join(bundle, 'config', 'defaults.json'));
    const state = await shell(world, clone, `${commands.state} config --key gateConcurrency`, '');
    expect(state.code, state.stderr).toBe(0);
    expect(state.stdout.trim()).toBe(String(defaults.gateConcurrency));
    expect(commands.guard).not.toContain(original);
    expect(commands.guard).not.toContain(moved);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-NO-CHECKOUT-SCAN
  it('WI-0290-10000000_TC-NO-CHECKOUT-SCAN no file name, content or link target of the sdlc home, ~/.claude and the clone hooks names the checkout, and the scan finds a planted path', async () => {
    const { world, original, moved, clone, id } = await cloneWithoutCheckout();
    const stub = await createStubClaude(world.parent);
    const launched = await run(process.execPath, [join(sdlcHome(world), id, 'scripts', 'launch.mjs'), '--repository', clone], clone, environment(world, {
      PATH: [stub.directory, world.path].join(delimiter),
      STUB_RECORD: join(world.parent, 'stub-record.json'),
    }));
    expect(launched.code, launched.stderr).toBe(0);

    const needles = [original, moved];
    const home = await scanTree(sdlcHome(world), needles);
    // WI-0300: a launch from a bundle writes nothing into ~/.claude, so the directory may not exist.
    const claude = existsSync(join(world.home, '.claude')) ? await scanTree(join(world.home, '.claude'), needles) : { hits: [] as string[], files: 0 };
    const hooks = await scanTree(join(clone, '.git', 'hooks'), needles);
    expect(home.hits).toEqual([]);
    expect(claude.hits).toEqual([]);
    expect(hooks.hits).toEqual([]);
    // The scan reached what it must: many files, node_modules and the hooks.
    expect(home.files).toBeGreaterThan(200);
    expect(home.filesUnderNodeModules).toBeGreaterThan(0);
    expect(hooks.files).toBeGreaterThan(0);

    // The same scan finds the path planted in a text file, in a binary file under node_modules and as a link target.
    const planted = await plantedCopy(world, join(sdlcHome(world), id), original);
    const found = await scanTree(planted.root, [original]);
    expect(found.hits.sort()).toEqual(planted.expected);
    expect(found.filesUnderNodeModules).toBeGreaterThan(0);
    expect(found.links).toBeGreaterThan(0);

    // And it finds a file name: a small tree whose directories mirror the checkout's path.
    const mirror = join(world.parent, 'mirror-tree');
    await mkdir(join(mirror, original), { recursive: true });
    await writeFile(join(mirror, original, 'cache.json'), '{}\n');
    const named = await scanTree(mirror, [original]);
    expect(named.hits).toContain(`name:${original.slice(1)}`);
    expect(named.hits.every((hit) => hit.startsWith('name:'))).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-NO-TRACKED-ARTIFACTS
  it('WI-0290-10000000_TC-NO-TRACKED-ARTIFACTS the paths Git tracks after install, bind, hooks, a launch dry run and a commit differ only by the binding and the removed legacy files', async () => {
    const config = `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v2', gates: ['yarn test'] }, null, 2)}\n`;
    for (const variant of ['plain', 'with-own-files'] as const) {
      const world = await createWorld();
      const checkout = await createCheckout(world, '1.0.0');
      const consumer = await createConsumer(world, 'consumer', { legacy: true });
      await mkdir(join(consumer, 'lib'), { recursive: true });
      await writeFile(join(consumer, 'lib', 'code.txt'), 'consumer code\n');
      const own = ['lib/code.txt'];
      if (variant === 'with-own-files') {
        await mkdir(join(consumer, 'scripts'), { recursive: true });
        await writeFile(join(consumer, 'scripts', 'install.mjs'), '// the repository\'s own setup script\n');
        await writeFile(join(consumer, '.sdlc', 'config.json'), config);
        own.push('scripts/install.mjs', '.sdlc/config.json');
      }
      await git(world, consumer, ['add', '--', ...own]);
      await git(world, consumer, ['commit', '--quiet', '--no-verify', '-m', 'own files']);
      const listFiles = async (): Promise<string[]> => (await git(world, consumer, ['ls-files'])).split('\n').filter(Boolean).sort();
      const before = await listFiles();
      for (const path of LEGACY_FILES) expect(before).toContain(path);

      const installed = await install(world, checkout, { cwd: consumer, args: ['--bind'] });
      expect(installed.code, installed.stderr).toBe(0);
      await trustSdlcHome(world);
      const stub = await createStubClaude(world.parent);
      const bundle = join(sdlcHome(world), parseReport(installed).bundle!.id);
      await mkdir(join(consumer, '.claude', '.scratch'), { recursive: true });
      await writeFile(join(consumer, '.claude', '.scratch', 'note.txt'), 'an agent scratch file\n');
      const script = [
        `node '${join(bundle, 'scripts', 'launch.mjs')}' --repository '${consumer}' --dry-run >/dev/null 2>&1 && echo LAUNCH=0 || echo LAUNCH=1`,
        `printf 'changed\\n' >> '${join(consumer, 'lib', 'code.txt')}'`,
        "git commit -q -a -m 'change an existing file' >/dev/null 2>&1 && echo COMMIT=0 || echo COMMIT=1",
      ].join('\n');
      const result = await terminal(world, consumer, script, { path: [stub.directory, world.path].join(delimiter) });
      expect(result.code, result.stderr).toBe(0);
      expect(fields(result.stdout), variant).toMatchObject({ LAUNCH: '0', COMMIT: '0' });

      const after = await listFiles();
      expect(after, variant).toEqual([...before.filter((path) => !LEGACY_FILES.includes(path)), 'SDLC-NOTICE.md', '.sdlc/binding.json', 'scripts/init.mjs', 'scripts/init.sh'].sort());
      for (const path of after.filter((candidate) => !before.includes(candidate))) expect(path.startsWith('.sdlc/') || path === 'scripts/init.mjs' || path === 'scripts/init.sh' || path === 'SDLC-NOTICE.md', `${variant}: ${path}`).toBe(true);
      for (const path of own) expect(after, `${variant}: ${path}`).toContain(path);
      expect(await git(world, consumer, ['status', '--porcelain']), variant).toBe('');
      expect(await git(world, consumer, ['check-ignore', '-q', '--', '.claude/.scratch/note.txt']).catch(() => 'not ignored'), variant).toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-TWO-CLONES
  it('WI-0290-10000000_TC-TWO-CLONES two clones bound to two versions run at the same time, each with its own bundle, hook handler and agent definitions', async () => {
    const world = await createWorld();
    const first = await createCheckout(world, '1.0.0');
    const second = await createCheckout(world, '2.0.0');
    await markHookHandler(world, first, 'ONE');
    await markHookHandler(world, second, 'TWO');
    const a = await boundClone(world, first, 'clone-one');
    const b = await boundClone(world, second, 'clone-two');
    expect(a.id).not.toBe(b.id);
    const bundles = { one: join(sdlcHome(world), a.id), two: join(sdlcHome(world), b.id) };
    const registryPath = join(sdlcHome(world), 'registry.json');
    const bindingOf = (clone: string): Promise<string> => readFile(join(clone, '.sdlc', 'binding.json'), 'utf8');
    const stateBefore = {
      one: await snapshotTree(bundles.one),
      two: await snapshotTree(bundles.two),
      bindingOne: await bindingOf(a.clone),
      bindingTwo: await bindingOf(b.clone),
      registry: await readFile(registryPath, 'utf8'),
    };

    // Both sessions start and are held by a barrier until the commands below have run in both clones.
    const stub = await createStubClaude(world.parent);
    const barrier = join(world.parent, 'release');
    const records = { one: join(world.parent, 'record-one.json'), two: join(world.parent, 'record-two.json') };
    const start = (bundle: string, clone: string, record: string): ReturnType<typeof run> => run(process.execPath, [join(bundle, 'scripts', 'launch.mjs'), '--repository', clone], clone, environment(world, {
      PATH: [stub.directory, world.path].join(delimiter),
      STUB_RECORD: record,
      STUB_PEER: barrier,
      STUB_RESOLVE: '1',
    }));
    const sessions = [start(bundles.one, a.clone, records.one), start(bundles.two, b.clone, records.two)];
    const until = Date.now() + 30_000;
    while (!(existsSync(`${records.one}.started`) && existsSync(`${records.two}.started`))) {
      if (Date.now() > until) throw new Error('the two sessions did not both start');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const logs = { one: join(world.parent, 'hook-one.log'), two: join(world.parent, 'hook-two.log') };
    const work = (clone: string, log: string): ReturnType<typeof terminal> => terminal(world, clone, [
      'echo "VERSION=$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs" version --json)"',
      "printf 'changed\\n' >> README.md",
      "git commit -q -a -m 'change' >/dev/null 2>&1 && echo COMMIT=0 || echo COMMIT=1",
    ].join('\n'), { extraEnvironment: { WI0290_HOOK_LOG: log } });
    const [outcomeOne, outcomeTwo] = await Promise.all([work(a.clone, logs.one), work(b.clone, logs.two)]);
    // Both stubs were still running while the commands ran; now release them.
    expect(existsSync(`${records.one}`)).toBe(false);
    expect(existsSync(`${records.two}`)).toBe(false);
    await writeFile(`${barrier}.started`, 'release');
    const finished = await Promise.all(sessions);
    for (const session of finished) expect(session.code, session.stderr).toBe(0);

    for (const [outcome, id, version] of [[outcomeOne, a.id, '1.0.0'], [outcomeTwo, b.id, '2.0.0']] as const) {
      expect(outcome.code, outcome.stderr).toBe(0);
      const printed = fields(outcome.stdout);
      expect(JSON.parse(printed.VERSION!)).toMatchObject({ id, version, source: 'pin' });
      expect(printed.COMMIT).toBe('0');
    }
    expect((await readFile(logs.one, 'utf8')).split('\n').filter(Boolean)).toEqual(['ONE:dispatch pre-commit']);
    expect((await readFile(logs.two, 'utf8')).split('\n').filter(Boolean)).toEqual(['TWO:dispatch pre-commit']);

    const recordOne = await readStubRecord(records.one);
    const recordTwo = await readStubRecord(records.two);
    expect(recordOne.startedAt).toBeLessThan(recordTwo.endedAt);
    expect(recordTwo.startedAt).toBeLessThan(recordOne.endedAt);
    for (const [record, id, other] of [[recordOne, a.id, b.id], [recordTwo, b.id, a.id]] as const) {
      expect(record.peerStarted).toBe(true);
      expect(record.definition).toContain('.claude/agents/');
      expect(record.hookCommand).toContain(join(sdlcHome(world), id));
      expect(record.hookCommand).not.toContain(join(sdlcHome(world), other));
      expect(record.guardFile).toBe(`${join(sdlcHome(world), id)}/.claude/agents/../hooks/sdlc-agent-guard.mjs`);
      expect(record.guardStatus).toBe(2);
      expect(record.entry).toBe(record.definition!.split('/').at(-1)!.replace(/\.md$/u, ''));
      // WI-0300: the definition resolved is the bundle's own, through --add-dir.
      expect(record.definition!.endsWith(`/${id}/.claude/agents/${record.entry}.md`), record.definition!).toBe(true);
    }
    expect(recordOne.definition).not.toBe(recordTwo.definition);

    expect(await snapshotTree(bundles.one)).toEqual(stateBefore.one);
    expect(await snapshotTree(bundles.two)).toEqual(stateBefore.two);
    expect(await bindingOf(a.clone)).toBe(stateBefore.bindingOne);
    expect(await bindingOf(b.clone)).toBe(stateBefore.bindingTwo);
    expect(await readFile(registryPath, 'utf8')).toBe(stateBefore.registry);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-DOCS-SCAN
  it('WI-0290-10000000_TC-DOCS-SCAN README.md has no Current seed section or seed text, and neither README.md nor SKILL.md holds a path below /home/', async () => {
    const readme = await readFile(join(process.cwd(), 'README.md'), 'utf8');
    const skill = await readFile(join(process.cwd(), 'SKILL.md'), 'utf8');
    expect(readme).not.toMatch(/^#{1,6}\s+Current seed\s*$/imu);
    expect(readme).not.toMatch(/seed/iu);
    expect(readme).not.toMatch(/\/home\/[^/\s]+/u);
    expect(skill).not.toMatch(/\/home\/[^/\s]+/u);
  });
});
