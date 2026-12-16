import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  ORIGIN_URL, bundleCli, cleanupWorlds, createCheckout, createConsumer, createWorld, install, parseReport, savedWorld, snapshotHome, snapshotTree, type Checkout, type RunResult, type World,
} from '../support/installer.js';
import { EVAL_LINE, RECORD_SCHEMA, installBundle, migrate, migrationsDirectory, oneErrorLine, outputLines, readRecords } from '../support/legacy-migration.js';

// WI-0300: `sdlc migrate` removes and records the version-suffixed agent copies that launches from a bundle (WI-0284) left in
// ~/.claude/agents, `sdlc doctor` reports them, its `agents` line checks the bound bundle's definitions and the repository's shadowing
// ones, and the migration record schema lists the removed files. Every test runs with a world of its own (a temporary HOME and sdlc
// home) and the installed bundle's CLI; nothing reads the user's HOME, ~/.sdlc or ~/.claude, runs the real claude or uses the network.

let one: Checkout;
let two: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0', { origin: ORIGIN_URL });
  two = await createCheckout(world, '2.0.0');
}, 120_000);

afterAll(cleanupWorlds);

/** The suffix WI-0284 derived from a bundle id, written here from its rule: `-`, then the id lowercased with each run of other characters one hyphen. */
const suffixOf = (id: string): string => `-${id.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`;

/** A repository bound to the bundle of `one`: one installation, which every test that calls this starts from. */
const boundWorld = savedWorld(async (): Promise<{ world: World; id: string; consumer: string; path: string; agents: string }> => {
  const world = await createWorld();
  const { id, consumer } = await installBundle(world, one, { bind: true });
  return { world, id, consumer, path: `${join(world.home, '.sdlc', 'bin')}${delimiter}${world.path}`, agents: join(world.home, '.claude', 'agents') };
});

function agentsLine(result: RunResult): string {
  const line = result.stdout.split('\n').find((candidate) => candidate.startsWith('agents:'));
  expect(line, `${result.stdout}${result.stderr}`).toBeDefined();
  return line!;
}

async function directoryFiles(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of (await readdir(directory)).sort()) result[name] = await readFile(join(directory, name), 'utf8');
  return result;
}

const RECORD = { schema: 'https://schemas.handschuh.dev/sdlc/migration-record/v1', id: '2026-12-04T20-00-00.000Z', createdAt: '2026-12-04T20:00:00.000Z', rolledBackAt: null };
const LINK = { path: '/home/example/.claude/agents', target: '/home/example/src/sdlc/.claude/agents' };
const COPY = { path: '/home/example/.claude/agents/sdlc-planner-0-12-3-0123456789ab.md' };

describe('WI-0300 migrate, doctor and the migration record', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0300-10000000_TC-MIGRATE-RECORD-SCHEMA
  it('WI-0300-10000000_TC-MIGRATE-RECORD-SCHEMA the migration record schema accepts links, removed files or both, and rejects neither, a removed file without a path and one with another property', async () => {
    const findings = (record: unknown): Promise<string[]> => validateAgainstSchema(RECORD_SCHEMA, record);
    expect(await findings({ ...RECORD, links: [LINK] })).toEqual([]);
    expect(await findings({ ...RECORD, removedFiles: [COPY] })).toEqual([]);
    expect(await findings({ ...RECORD, links: [LINK], removedFiles: [COPY] })).toEqual([]);
    expect(await findings({ ...RECORD })).not.toEqual([]);
    expect(await findings({ ...RECORD, links: [] })).not.toEqual([]);
    expect(await findings({ ...RECORD, removedFiles: [] })).not.toEqual([]);
    expect(await findings({ ...RECORD, links: [LINK], removedFiles: [{}] })).not.toEqual([]);
    expect(await findings({ ...RECORD, links: [LINK], removedFiles: [{ ...COPY, target: '/somewhere' }] })).not.toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-MIGRATE-SUFFIXED-COPIES
  it('WI-0300-10000000_TC-MIGRATE-SUFFIXED-COPIES migrate removes and records exactly the version-suffixed agent copies of earlier launches, and doctor reports them first', async () => {
    const { world, id, consumer, path, agents } = await boundWorld();
    const bundleAgents = (await readdir(join(world.home, '.sdlc', id, '.claude', 'agents'))).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3));
    expect(bundleAgents.length).toBeGreaterThan(1);
    const suffixes = [suffixOf(id), suffixOf('0.12.3-0123456789ab')];
    await mkdir(agents, { recursive: true });
    const copies: string[] = [];
    for (const suffix of suffixes) {
      for (const name of bundleAgents) {
        await writeFile(join(agents, `${name}${suffix}.md`), `a copy of ${name} for ${suffix}\n`);
        copies.push(join(agents, `${name}${suffix}.md`));
      }
    }
    copies.sort();
    // Look-alikes that stay: another agent definition, a name that only has a bundle-shaped suffix, the definition of an sdlc agent, and a development copy (WI-0295).
    const kept = ['my-agent.md', 'my-agent-0-12-3-0123456789ab.md', 'sdlc-planner.md', 'sdlc-planner-dev-0123abcd.md'];
    for (const name of kept) await writeFile(join(agents, name), `${name} stays\n`);
    const keptBefore = Object.fromEntries(Object.entries(await directoryFiles(agents)).filter(([name]) => kept.includes(name)));
    expect(Object.keys(keptBefore)).toEqual([...kept].sort());

    // doctor reports the copies first, with their number and the command that removes them, and still passes.
    const before = await bundleCli(world, id, ['doctor'], consumer, { PATH: path });
    expect(before.code, `${before.stdout}${before.stderr}`).toBe(0);
    expect(agentsLine(before)).toMatch(/^agents: ok \(/u);
    expect(agentsLine(before)).toContain(`${copies.length} version-suffixed agent copies`);
    expect(agentsLine(before)).toContain('sdlc migrate');

    // --dry-run prints one line per copy and changes nothing.
    const homeBefore = await snapshotHome(world);
    const dry = await migrate(world, id, ['--dry-run'], consumer);
    expect(dry.code, dry.stderr).toBe(0);
    expect(outputLines(dry)).toEqual(copies.map((copy) => `would remove agent copy ${copy}`));
    expect(await snapshotHome(world)).toEqual(homeBefore);
    expect(await readRecords(world)).toEqual([]);

    // The removal records exactly the copies, removes them, and prints one line per copy.
    const result = await migrate(world, id, [], consumer);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(outputLines(result)).toEqual([...copies.map((copy) => `removed agent copy ${copy}`), EVAL_LINE]);
    const records = await readRecords(world);
    expect(records).toHaveLength(1);
    const { record } = records[0]!;
    expect(await validateAgainstSchema(RECORD_SCHEMA, record)).toEqual([]);
    expect((record as { removedFiles?: { path: string }[] }).removedFiles).toEqual(copies.map((copy) => ({ path: copy })));
    expect(record.links ?? []).toEqual([]);
    expect(record.rolledBackAt).toBeNull();
    expect(Object.keys(await directoryFiles(agents))).toEqual([...kept].sort());
    expect(Object.fromEntries(Object.entries(await directoryFiles(agents)))).toEqual(keptBefore);

    // doctor no longer names a copy; a second migrate finds nothing.
    const after = await bundleCli(world, id, ['doctor'], consumer, { PATH: path });
    expect(after.code, `${after.stdout}${after.stderr}`).toBe(0);
    expect(agentsLine(after)).toMatch(/^agents: ok \(/u);
    expect(agentsLine(after)).not.toContain('version-suffixed');
    expect(agentsLine(after)).not.toContain('sdlc migrate');
    const again = await migrate(world, id, [], consumer);
    expect(again.code, again.stderr).toBe(0);
    expect(outputLines(again)[0]).toMatch(/^nothing to migrate/u);
    expect(await readRecords(world)).toHaveLength(1);

    // A rollback restores no copy and passes over a record that lists no link.
    const stateBefore = await snapshotTree(agents);
    const refusal = oneErrorLine(await migrate(world, id, ['--rollback'], consumer));
    expect(refusal).toContain('no migration record to roll back');
    expect(refusal).toContain(migrationsDirectory(world));
    expect(await snapshotTree(agents)).toEqual(stateBefore);
    expect((await readRecords(world))[0]!.record.rolledBackAt).toBeNull();
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-DOCTOR-AGENTS
  it('WI-0300-10000000_TC-DOCTOR-AGENTS doctor\'s agents line passes with a ~/.claude/agents link, fails naming a repository definition that shadows a bundle agent, and fails naming the bundle directory when the bound bundle is gone', async () => {
    const { world, id, consumer, path, agents } = await boundWorld();
    const sdlcHome = join(world.home, '.sdlc');
    const bundleDirectory = join(sdlcHome, id, '.claude', 'agents');
    const doctor = (through = id): Promise<RunResult> => bundleCli(world, through, ['doctor'], consumer, { PATH: path });

    // A link into a fixture sdlc checkout no longer fails the check.
    await mkdir(join(world.home, '.claude'), { recursive: true });
    await symlink(join(one.source, '.claude', 'agents'), agents);
    const linked = await doctor();
    expect(linked.code, `${linked.stdout}${linked.stderr}`).toBe(0);
    expect(agentsLine(linked)).toMatch(/^agents: ok \(/u);
    expect(agentsLine(linked)).toContain(bundleDirectory);
    expect(agentsLine(linked)).not.toContain('version-suffixed');

    // An unrelated definition of the repository is no problem.
    const own = join(consumer, '.claude', 'agents');
    await mkdir(own, { recursive: true });
    await writeFile(join(own, 'helper.md'), '---\nname: helper\ndescription: Not a bundle agent.\n---\nHelper.\n');
    expect(agentsLine(await doctor())).toMatch(/^agents: ok \(/u);

    // A definition with the name of a bundle agent shadows it, whatever the file is called.
    await writeFile(join(own, 'sdlc-planner.md'), '---\nname: sdlc-planner\ndescription: Shadows.\n---\nShadow.\n');
    const shadowed = await doctor();
    expect(shadowed.code, `${shadowed.stdout}${shadowed.stderr}`).toBe(1);
    expect(agentsLine(shadowed)).toContain(join(own, 'sdlc-planner.md'));
    expect(agentsLine(shadowed)).not.toContain('helper.md');
    expect(agentsLine(shadowed)).toContain('fix:');
    await rm(join(own, 'sdlc-planner.md'));
    await writeFile(join(own, 'my-reviewer.md'), '---\nname: sdlc-reviewer\ndescription: Shadows.\n---\nShadow.\n');
    expect(agentsLine(await doctor())).toContain(join(own, 'my-reviewer.md'));
    await rm(join(own, 'my-reviewer.md'));
    expect(agentsLine(await doctor())).toMatch(/^agents: ok \(/u);

    // The bound bundle is not installed: through another installed bundle the line fails and names the bound bundle's agent directory.
    const otherId = parseReport(await install(world, two, { cwd: await createConsumer(world, 'unbound'), args: [] })).bundle!.id;
    await rename(join(sdlcHome, id), join(sdlcHome, `${id}.moved`));
    const missing = await doctor(otherId);
    expect(missing.code, `${missing.stdout}${missing.stderr}`).toBe(1);
    expect(agentsLine(missing)).not.toMatch(/^agents: ok /u);
    expect(agentsLine(missing)).toContain(bundleDirectory);
    expect(agentsLine(missing)).toContain('fix:');
  });
});
