import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  EVAL_LINE, RECORD_SCHEMA, clearMachine, createLegacyMachine, installBundle, linkText, linkTexts, machineState, migrate, migrationsDirectory, oneErrorLine, outputLines, readRecords,
  type LegacyMachine,
} from '../support/legacy-migration.js';
import {
  LEGACY_FILES, ORIGIN_URL, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createWorld, environment, git, initLine, install, makeRunnable, packageRoot, run,
  savedWorld, terminal, type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0290: `sdlc migrate [--dry-run | --rollback]` of an installed bundle on a machine in the legacy layout (a
// ~/.claude/agents link and an `sdlc` link in two PATH directories, all into a fixture checkout), and its record schema.

let one: Checkout;
let legacy: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0');
  legacy = await createCheckout(world, '1.1.0', { origin: ORIGIN_URL });
  await makeRunnable(legacy);
}, 120_000);

afterAll(cleanupWorlds, 120_000);

const removedLine = (item: { path: string; target: string }): string => `removed link ${item.path} (a link to ${item.target})`;
const restoredLine = (item: { path: string; target: string }): string => `restored link ${item.path} (a link to ${item.target})`;

/** The snapshot of a home without the records `migrate` wrote and without the named paths. */
function withoutMigrations(snapshot: Record<string, string>, ...removed: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(snapshot).filter(([path]) => !path.startsWith('.sdlc/migrations') && !removed.includes(path)));
}

/** A legacy machine with the bundle installed: one installation, which every test that calls this starts from. */
const legacyWorld = savedWorld(async (): Promise<{ world: World; machine: LegacyMachine; id: string; consumer: string }> => {
  const world = await createWorld();
  const machine = await createLegacyMachine(world, one);
  const { id, consumer } = await installBundle(world, one);
  return { world, machine, id, consumer };
});

describe('WI-0290 migrate and its rollback', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0290-10000000_TC-MIGRATE-REMOVES
  it('WI-0290-10000000_TC-MIGRATE-REMOVES removes the agents link and both PATH links after recording them, and changes nothing else', async () => {
    const { world, machine, id, consumer } = await legacyWorld();
    const before = await machineState(world, machine, consumer);

    const result = await migrate(world, id, [], consumer, machine);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(outputLines(result)).toEqual([...machine.links.map(removedLine), EVAL_LINE]);
    expect(await linkTexts(machine.links)).toEqual([null, null, null]);

    const records = await readRecords(world);
    expect(records).toHaveLength(1);
    const { file, record } = records[0]!;
    expect(await validateAgainstSchema(RECORD_SCHEMA, record)).toEqual([]);
    expect(basename(file)).toBe(`${record.id}.json`);
    expect(record.links).toEqual(machine.links);
    expect(record.links[2]!.target).not.toMatch(/^\//u);
    expect(record.rolledBackAt).toBeNull();

    const after = await machineState(world, machine, consumer);
    expect(withoutMigrations(after.home)).toEqual(withoutMigrations(before.home, '.claude/agents'));
    expect(after.pathA).toEqual({});
    expect(after.pathB).toEqual({});
    expect(after.checkout).toEqual(before.checkout);
    expect(after.repository).toEqual(before.repository);
    expect(await readdir(world.tmp)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-MIGRATE-KEEPS
  it('WI-0290-10000000_TC-MIGRATE-KEEPS removes only a link into a source checkout, and keeps every look-alike byte for byte', async () => {
    const { world, machine, id, consumer } = await legacyWorld();
    const sdlcHome = join(world.home, '.sdlc');
    const elsewhere = join(world.parent, 'elsewhere');
    await mkdir(join(elsewhere, 'bin'), { recursive: true });
    await mkdir(join(elsewhere, '.claude', 'agents'), { recursive: true });
    await writeFile(join(elsewhere, 'bin', 'cli.js'), '// not sdlc\n');
    const fakeBundle = join(world.parent, 'fake-bundle');
    await mkdir(join(fakeBundle, '.claude', 'scripts'), { recursive: true });
    await mkdir(join(fakeBundle, '.claude', 'agents'), { recursive: true });
    await writeFile(join(fakeBundle, '.claude', 'scripts', 'sdlc-orchestrator-lib.mjs'), '// a bundle has the library too\n');
    await writeFile(join(fakeBundle, 'bundle.json'), '{}\n');
    const dangling = join(world.parent, 'removed-checkout', 'bin', 'cli.js');

    const scenarios: { readonly name: string; readonly build: () => Promise<void> }[] = [
      { name: 'a regular file on PATH, a link into the sdlc home, a directory at the agents path', build: async () => {
        await writeFile(join(machine.pathA, 'sdlc'), '#!/bin/sh\necho other\n');
        await chmod(join(machine.pathA, 'sdlc'), 0o755);
        await symlink(join(sdlcHome, 'bin', 'sdlc.mjs'), join(machine.pathB, 'sdlc'));
        await mkdir(machine.agents, { recursive: true });
        await writeFile(join(machine.agents, 'sdlc-planner-copy.md'), 'a copy\n');
      } },
      { name: 'a link to a directory that is not a checkout, a dangling link, an agents link to a directory without the library', build: async () => {
        await symlink(join(elsewhere, 'bin', 'cli.js'), join(machine.pathA, 'sdlc'));
        await symlink(dangling, join(machine.pathB, 'sdlc'));
        await symlink(join(elsewhere, '.claude', 'agents'), machine.agents, 'dir');
      } },
      { name: 'a link into an installed bundle, an agents link to a directory with a bundle.json', build: async () => {
        await symlink(join(sdlcHome, id, 'bin', 'cli.js'), join(machine.pathA, 'sdlc'));
        await symlink(join(fakeBundle, '.claude', 'agents'), machine.agents, 'dir');
      } },
    ];
    for (const scenario of scenarios) {
      await clearMachine(world, machine);
      await scenario.build();
      const before = await machineState(world, machine, consumer);
      const result = await migrate(world, id, [], consumer, machine);
      expect(result.code, `${scenario.name}: ${result.stderr}`).toBe(0);
      const lines = outputLines(result);
      expect(lines, scenario.name).toHaveLength(1);
      expect(lines[0], scenario.name).toMatch(/^nothing to migrate/u);
      expect(await machineState(world, machine, consumer), scenario.name).toEqual(before);
      expect(await readRecords(world), scenario.name).toEqual([]);
    }

    // Beside a legacy link, only that link goes.
    await clearMachine(world, machine);
    await symlink(machine.links[1]!.target, join(machine.pathA, 'sdlc'));
    await writeFile(join(machine.pathB, 'sdlc'), '#!/bin/sh\necho other\n');
    await mkdir(machine.agents, { recursive: true });
    await writeFile(join(machine.agents, 'sdlc-planner-copy.md'), 'a copy\n');
    const before = await machineState(world, machine, consumer);
    const result = await migrate(world, id, [], consumer, machine);
    expect(result.code, result.stderr).toBe(0);
    expect(outputLines(result)).toEqual([removedLine(machine.links[1]!), EVAL_LINE]);
    const after = await machineState(world, machine, consumer);
    expect(after.pathA).toEqual({});
    expect(after.pathB).toEqual(before.pathB);
    expect(withoutMigrations(after.home)).toEqual(withoutMigrations(before.home));
    const records = await readRecords(world);
    expect(records).toHaveLength(1);
    expect(records[0]!.record.links).toEqual([machine.links[1]]);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-MIGRATE-REFUSALS
  it('WI-0290-10000000_TC-MIGRATE-REFUSALS refuses outside an installed bundle and without init.mjs, and --dry-run and a clean machine change nothing', async () => {
    const { world, machine, id, consumer } = await legacyWorld();
    const before = await machineState(world, machine, consumer);

    const fromCheckout = await run(process.execPath, [join(packageRoot, 'bin', 'cli.js'), 'migrate'], consumer, environment(world, { PATH: machine.path }));
    const checkoutLine = oneErrorLine(fromCheckout);
    expect(checkoutLine).toContain('installed bundle');
    expect(checkoutLine).toContain('${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc migrate');
    expect(await machineState(world, machine, consumer)).toEqual(before);

    const init = join(world.home, '.sdlc', 'bin', 'init.mjs');
    const initBytes = await readFile(init);
    const initMode = (await lstat(init)).mode & 0o777;
    await rm(init);
    const withoutInit = await machineState(world, machine, consumer);
    const initLineText = oneErrorLine(await migrate(world, id, [], consumer, machine));
    expect(initLineText).toContain('install.mjs');
    expect(initLineText).toContain(init);
    expect(await machineState(world, machine, consumer)).toEqual(withoutInit);
    await writeFile(init, initBytes, { mode: initMode });
    expect(await machineState(world, machine, consumer)).toEqual(before);

    const both = oneErrorLine(await migrate(world, id, ['--dry-run', '--rollback'], consumer, machine));
    expect(both).toContain('--dry-run');
    expect(both).toContain('--rollback');
    expect(await machineState(world, machine, consumer)).toEqual(before);

    const dry = await migrate(world, id, ['--dry-run'], consumer, machine);
    expect(dry.code, dry.stderr).toBe(0);
    expect(outputLines(dry)).toEqual(machine.links.map((item) => `would remove link ${item.path} (a link to ${item.target})`));
    expect(await machineState(world, machine, consumer)).toEqual(before);
    expect(await readRecords(world)).toEqual([]);

    await clearMachine(world, machine);
    const clean = await machineState(world, machine, consumer);
    for (const args of [[], ['--dry-run']]) {
      const result = await migrate(world, id, args, consumer, machine);
      expect(result.code, result.stderr).toBe(0);
      expect(outputLines(result)).toHaveLength(1);
      expect(outputLines(result)[0]).toMatch(/^nothing to migrate/u);
      expect(await machineState(world, machine, consumer)).toEqual(clean);
    }
    expect(await readRecords(world)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-ROLLBACK
  it('WI-0290-10000000_TC-ROLLBACK recreates each link with its recorded text, marks the record, accepts a link that is already back, and a later migrate writes a second record', async () => {
    const { world, machine, id, consumer } = await legacyWorld();
    const original = await machineState(world, machine, consumer);
    expect((await migrate(world, id, [], consumer, machine)).code).toBe(0);

    const rolled = await migrate(world, id, ['--rollback'], consumer, machine);
    expect(rolled.code, rolled.stderr).toBe(0);
    expect(outputLines(rolled)).toEqual(machine.links.map(restoredLine));
    expect(await linkTexts(machine.links)).toEqual(machine.links.map((item) => item.target));
    let records = await readRecords(world);
    expect(records).toHaveLength(1);
    expect(await validateAgainstSchema(RECORD_SCHEMA, records[0]!.record)).toEqual([]);
    expect(records[0]!.record.rolledBackAt).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$/u);
    expect(records[0]!.record.links).toEqual(machine.links);
    const restored = await machineState(world, machine, consumer);
    expect(withoutMigrations(restored.home)).toEqual(withoutMigrations(original.home));
    expect(restored.pathA).toEqual(original.pathA);
    expect(restored.pathB).toEqual(original.pathB);
    expect(restored.checkout).toEqual(original.checkout);

    // A migrate after the rollback works again and writes a second record.
    expect((await migrate(world, id, [], consumer, machine)).code).toBe(0);
    expect(await linkTexts(machine.links)).toEqual([null, null, null]);
    records = await readRecords(world);
    expect(records).toHaveLength(2);
    expect(records[0]!.record.rolledBackAt).not.toBeNull();
    expect(records[1]!.record.rolledBackAt).toBeNull();
    expect(records[0]!.record.id).not.toBe(records[1]!.record.id);

    // The agents link is already back (as `install.mjs --link-source` makes it): the rollback accepts it, restores the others, and does not touch it.
    await symlink(machine.links[0]!.target, machine.agents, 'dir');
    const agentsBefore = await lstat(machine.agents);
    const second = await migrate(world, id, ['--rollback'], consumer, machine);
    expect(second.code, second.stderr).toBe(0);
    expect(outputLines(second)).toEqual([`link ${machine.links[0]!.path} (a link to ${machine.links[0]!.target}) was already in place`, restoredLine(machine.links[1]!), restoredLine(machine.links[2]!)]);
    expect(await linkTexts(machine.links)).toEqual(machine.links.map((item) => item.target));
    const agentsAfter = await lstat(machine.agents);
    expect([agentsAfter.ino, agentsAfter.mtimeMs, agentsAfter.ctimeMs]).toEqual([agentsBefore.ino, agentsBefore.mtimeMs, agentsBefore.ctimeMs]);
    records = await readRecords(world);
    expect(records.map((item) => item.record.rolledBackAt !== null)).toEqual([true, true]);
    for (const item of records) expect(await validateAgainstSchema(RECORD_SCHEMA, item.record)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-ROLLBACK-REFUSALS
  it('WI-0290-10000000_TC-ROLLBACK-REFUSALS refuses with one line and changes nothing without a record, with a rolled-back record, and with an occupied path', async () => {
    const { world, machine, id, consumer } = await legacyWorld();
    const sameState = async (state: Awaited<ReturnType<typeof machineState>>): Promise<void> => expect(await machineState(world, machine, consumer)).toEqual(state);

    let state = await machineState(world, machine, consumer);
    const none = oneErrorLine(await migrate(world, id, ['--rollback'], consumer, machine));
    expect(none).toContain('no migration record');
    expect(none).toContain(migrationsDirectory(world));
    await sameState(state);

    expect((await migrate(world, id, [], consumer, machine)).code).toBe(0);
    expect((await migrate(world, id, ['--rollback'], consumer, machine)).code).toBe(0);
    state = await machineState(world, machine, consumer);
    expect(oneErrorLine(await migrate(world, id, ['--rollback'], consumer, machine))).toContain('already rolled back');
    await sameState(state);

    // One of the two recorded PATH paths holds a regular file now: neither the agents link nor the other PATH link comes back.
    expect((await migrate(world, id, [], consumer, machine)).code).toBe(0);
    const occupied = machine.links[1]!.path;
    await writeFile(occupied, 'not the link\n');
    state = await machineState(world, machine, consumer);
    const refusal = oneErrorLine(await migrate(world, id, ['--rollback'], consumer, machine));
    expect(refusal).toContain(occupied);
    expect(await linkText(machine.agents)).toBeNull();
    expect(await linkText(machine.links[2]!.path)).toBeNull();
    expect((await readRecords(world)).at(-1)!.record.rolledBackAt).toBeNull();
    await sameState(state);
    await rm(occupied);

    // The agents path holds the agent copies that an earlier launch from a bundle wrote there (written directly since WI-0300: no launch writes them now).
    await mkdir(machine.agents, { recursive: true });
    await writeFile(join(machine.agents, 'sdlc-planner-0-12-3-0123456789ab.md'), 'a copy of an earlier launch\n');
    expect((await lstat(machine.agents)).isDirectory()).toBe(true);
    expect((await readdir(machine.agents)).length).toBeGreaterThan(0);
    state = await machineState(world, machine, consumer);
    const directoryLine = oneErrorLine(await migrate(world, id, ['--rollback'], consumer, machine));
    expect(directoryLine).toContain(machine.agents);
    expect(directoryLine).toContain('remove it');
    expect(await linkText(occupied)).toBeNull();
    expect(await linkText(machine.links[2]!.path)).toBeNull();
    await sameState(state);
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-LEGACY-END-TO-END
  it('WI-0290-10000000_TC-LEGACY-END-TO-END --bind then migrate leave the installed layout with a passing doctor, and --link-source and --rollback in either order restore the legacy layout', async () => {
    const shimLine = (world: World): string => `'${join(world.home, '.sdlc', 'bin', 'sdlc')}'`;
    // Both orders start from the machine this migration leaves.
    const migratedMachine = savedWorld(async (): Promise<{ world: World; machine: LegacyMachine; consumer: string }> => {
      const world = await createWorld();
      const machine = await createLegacyMachine(world, legacy);
      const consumer = await createConsumer(world, 'consumer', { legacy: true });
      const commitsBefore = await commitCount(world, consumer);
      const bound = await install(world, legacy, { cwd: consumer, args: ['--bind'] });
      expect(bound.code, bound.stderr).toBe(0);
      expect(await commitCount(world, consumer)).toBe(commitsBefore + 1);
      expect(await commitChanges(world, consumer)).toEqual(['A .sdlc/NOTICE.md', 'A .sdlc/binding.json', 'A scripts/init.mjs', 'A scripts/init.sh', ...LEGACY_FILES.map((path) => `D ${path}`)].sort());

      const migrated = await terminal(world, consumer, `${shimLine(world)} migrate`, { path: machine.path });
      expect(migrated.code, migrated.stderr).toBe(0);
      expect(outputLines(migrated)).toEqual([...machine.links.map(removedLine), EVAL_LINE]);
      expect(await linkTexts(machine.links)).toEqual([null, null, null]);
      expect(await commitCount(world, consumer)).toBe(commitsBefore + 1);

      const doctor = await terminal(world, consumer, [initLine(world.home), 'sdlc doctor'].join('\n'), { path: machine.path });
      expect(doctor.code, `${doctor.stdout}${doctor.stderr}`).toBe(0);
      const checks = outputLines(doctor);
      expect(checks.map((line) => line.split(':')[0])).toEqual(['binding', 'init', 'source', 'bundle', 'hooks', 'agents', 'registry', 'PATH', 'node', 'launch', 'notice']);
      for (const line of checks) expect(line, line).toMatch(/^[A-Za-z]+: ok /u);
      return { world, machine, consumer };
    });
    for (const order of ['link-source-first', 'rollback-first'] as const) {
      const { world, machine, consumer } = await migratedMachine();
      const restoreLayout = async (): Promise<void> => {
        const result = await install(world, legacy, { cwd: consumer, args: ['--link-source', '--hooks'] });
        expect(result.code, `${order}: ${result.stderr}`).toBe(0);
      };
      const rollBack = async (): Promise<void> => {
        const result = await terminal(world, consumer, `${shimLine(world)} migrate --rollback`, { path: machine.path });
        expect(result.code, `${order}: ${result.stderr}`).toBe(0);
      };
      if (order === 'link-source-first') {
        await restoreLayout();
        await rollBack();
      } else {
        await rollBack();
        await restoreLayout();
      }
      const tracked = (await git(world, consumer, ['ls-files'])).split('\n');
      for (const path of LEGACY_FILES) expect(tracked, `${order}: ${path}`).toContain(path);
      expect(await linkTexts(machine.links), order).toEqual(machine.links.map((item) => item.target));
      expect(await git(world, consumer, ['status', '--porcelain'])).toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0290-10000000_TC-RECORD-SCHEMA
  it('WI-0290-10000000_TC-RECORD-SCHEMA accepts the records of a migrate and of a rolled-back migrate and rejects a record with another property, a missing property or a link without a target', async () => {
    const { world, machine, id, consumer } = await legacyWorld();
    expect((await migrate(world, id, [], consumer, machine)).code).toBe(0);
    expect((await migrate(world, id, ['--rollback'], consumer, machine)).code).toBe(0);
    expect((await migrate(world, id, [], consumer, machine)).code).toBe(0);
    const records = await readRecords(world);
    expect(records).toHaveLength(2);
    expect(records[0]!.record.rolledBackAt).not.toBeNull();
    expect(records[1]!.record.rolledBackAt).toBeNull();
    for (const item of records) expect(await validateAgainstSchema(RECORD_SCHEMA, item.record)).toEqual([]);

    const good = records[0]!.record as unknown as Record<string, unknown>;
    const links = good.links as Record<string, unknown>[];
    const mutations: [string, Record<string, unknown>][] = [
      ['another property', { ...good, extra: true }],
      ['no schema', Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'schema'))],
      ['no id', Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'id'))],
      ['no createdAt', Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'createdAt'))],
      ['no links', Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'links'))],
      ['no rolledBackAt', Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'rolledBackAt'))],
      ['another schema identifier', { ...good, schema: 'https://schemas.handschuh.dev/sdlc/migration-record/v2' }],
      ['a link without a target', { ...good, links: [{ path: links[0]!.path }] }],
      ['a link without a path', { ...good, links: [{ target: links[0]!.target }] }],
      ['a link with another property', { ...good, links: [{ ...links[0], extra: 1 }] }],
      ['no links at all', { ...good, links: [] }],
      ['a rolledBackAt that is not a timestamp', { ...good, rolledBackAt: 'yesterday' }],
      ['an id that is not a record name', { ...good, id: '../escape' }],
    ];
    for (const [name, mutated] of mutations) expect((await validateAgainstSchema(RECORD_SCHEMA, mutated)).length, name).toBeGreaterThan(0);
  });
});
