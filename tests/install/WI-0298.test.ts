import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  bundleCli, cleanupWorlds, createCheckout, createConsumer, createWorld, install, parseReport, readJson, snapshotRepository, type Checkout, type World,
} from '../support/installer.js';
import {
  createRepository, readRegistryRoots, removeTemporaryDirectories, runInstaller, temporaryDirectory, writeFileIn, writeLegacyConfig, writeRegistry,
} from '../support/repository-registry.js';

// Tests of WI-0298: every installer run migrates a `repositories` map that ~/.sdlc/config.json holds, also beside an existing
// registry, refuses a config.json it cannot migrate, and names the migration in `registry.migrated`, also on --dry-run.
// Every fixture is a temporary HOME, a fixture sdlc checkout or a temporary repository.

const REPORT_SCHEMA = 'sdlc-install-report/v1/sdlc-install-report.schema.json';
const REGISTRY_SCHEMA = 'sdlc-registry/v1/sdlc-registry.schema.json';
const CONFIG_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/config/v1';
const REGISTERED_ID = 'ab'.repeat(16);

interface MigratedEntry {
  name: string;
  path: string;
  id: string;
  root: string;
}

interface Migration {
  path: string;
  repositories: MigratedEntry[];
}

type Report = ReturnType<typeof parseReport> & { registry: { migrated?: Migration } };

let checkout: Checkout;

beforeAll(async () => {
  checkout = await createCheckout(await createWorld(), '1.0.0');
}, 180_000);

afterAll(cleanupWorlds, 120_000);
afterEach(removeTemporaryDirectories, 120_000);

/** The first 32 hex characters of the sha256 of `text`: the identity of a repository without a binding or an origin. */
function hash32(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function configPath(home: string): string {
  return join(home, '.sdlc', 'config.json');
}

function registryPath(home: string): string {
  return join(home, '.sdlc', 'registry.json');
}

async function readOrNull(path: string): Promise<string | null> {
  return existsSync(path) ? readFile(path, 'utf8') : null;
}

async function registryRoots(world: World): Promise<Record<string, string[]>> {
  expect(await validateAgainstSchema(REGISTRY_SCHEMA, await readJson(registryPath(world.home)))).toEqual([]);
  return readRegistryRoots(world.home);
}

async function expectValidReport(report: unknown): Promise<void> {
  expect(await validateAgainstSchema(REPORT_SCHEMA, report)).toEqual([]);
}

describe('WI-0298 a leftover repositories map', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0298-10000000_TC-BIND-MIGRATES
  it('WI-0298-10000000_TC-BIND-MIGRATES migrates the legacy map of a --bind run with no registry, removes it from config.json and reports it', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    const alpha = await createConsumer(world, 'alpha', { workItem: 'WI-0001' });
    const beta = await createConsumer(world, 'beta');
    await writeLegacyConfig(world.home, { consumer, alpha, beta }, { gateConcurrency: 2 });
    expect(existsSync(registryPath(world.home))).toBe(false);

    const result = await install(world, checkout, { cwd: consumer, args: ['--bind'] });
    expect(result.code, result.stderr).toBe(0);
    const report = parseReport(result) as Report;
    await expectValidReport(report);
    const binding = await readJson<{ repositoryId: string }>(join(consumer, '.sdlc', 'binding.json'));
    const expected = { [hash32(alpha)]: [alpha], [hash32(beta)]: [beta], [binding.repositoryId]: [consumer] };
    expect(await registryRoots(world)).toEqual(expected);

    expect(await readJson(configPath(world.home))).toEqual({ schema: CONFIG_SCHEMA_ID, gateConcurrency: 2 });
    expect(report.registry.migrated).toEqual({
      path: configPath(world.home),
      repositories: [
        { name: 'consumer', path: consumer, id: binding.repositoryId, root: consumer },
        { name: 'alpha', path: alpha, id: hash32(alpha), root: alpha },
        { name: 'beta', path: beta, id: hash32(beta), root: beta },
      ],
    });

    const listed = await bundleCli(world, report.bundle!.id, ['--repository', 'alpha', 'work-item', 'list', '--json'], consumer);
    expect(listed.code, listed.stderr).toBe(0);
    expect((JSON.parse(listed.stdout) as { items: Array<{ workItemId: string }> }).items.map((item) => item.workItemId)).toEqual(['WI-0001']);
  });

  // SDLC-TEST-CASE: WI-0298-10000000_TC-LEFTOVER-REPAIRED
  it('WI-0298-10000000_TC-LEFTOVER-REPAIRED migrates a leftover map beside a registry, keeps the registry entries and a second run changes nothing', async () => {
    const sandbox = await temporaryDirectory('sdlc-wi0298-repaired-');
    const home = await temporaryDirectory('sdlc-wi0298-repaired-home-');
    const r = await createRepository(join(sandbox, 'r'), 'repository-r');
    const a = await createRepository(join(sandbox, 'a'), 'repository-a');
    const c = await createRepository(join(sandbox, 'c'), 'repository-c');
    await writeRegistry(home, { [REGISTERED_ID]: [r] });
    await writeLegacyConfig(home, { 'repository-a': a }, { custom: { kept: true } });

    const first = await runInstaller(c, home);
    expect(first.code, first.stderr).toBe(0);
    const report = JSON.parse(first.stdout) as Report;
    await expectValidReport(report);
    expect(await readRegistryRoots(home)).toEqual({ [REGISTERED_ID]: [r], [hash32(a)]: [a], [hash32(c)]: [c] });
    expect(await readJson(configPath(home))).toEqual({ schema: CONFIG_SCHEMA_ID, custom: { kept: true } });
    expect(report.registry.migrated).toEqual({ path: configPath(home), repositories: [{ name: 'repository-a', path: a, id: hash32(a), root: a }] });
    expect(report.registry.status).toBe('registered');

    const registryBytes = await readFile(registryPath(home), 'utf8');
    const configBytes = await readFile(configPath(home), 'utf8');
    const second = await runInstaller(c, home);
    expect(second.code, second.stderr).toBe(0);
    expect(await readFile(registryPath(home), 'utf8')).toBe(registryBytes);
    expect(await readFile(configPath(home), 'utf8')).toBe(configBytes);
    const secondReport = JSON.parse(second.stdout) as Report;
    await expectValidReport(secondReport);
    expect(secondReport.registry.migrated).toBeUndefined();
    expect(secondReport.registry.status).toBe('present');

    const open = structuredClone(report) as unknown as { registry: { migrated: Record<string, unknown> } };
    open.registry.migrated.unexpected = true;
    expect(await validateAgainstSchema(REPORT_SCHEMA, open)).not.toEqual([]);
    const inner = structuredClone(report) as unknown as { registry: { migrated: { repositories: Array<Record<string, unknown>> } } };
    inner.registry.migrated.repositories[0].unexpected = true;
    expect(await validateAgainstSchema(REPORT_SCHEMA, inner)).not.toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0298-10000000_TC-LEFTOVER-REFUSED
  it('WI-0298-10000000_TC-LEFTOVER-REFUSED refuses a config.json that cannot be migrated beside a registry and changes neither file', async () => {
    const sandbox = await temporaryDirectory('sdlc-wi0298-refused-');
    const r = await createRepository(join(sandbox, 'r'), 'repository-r');
    const a = await createRepository(join(sandbox, 'a'), 'repository-a');
    const c = await createRepository(join(sandbox, 'c'), 'repository-c');
    const cases: Array<{ name: string; write: (home: string) => Promise<void> }> = [
      { name: 'config.json that is not JSON', write: async (home) => writeFileIn(home, '.sdlc/config.json', '{ not json') },
      { name: 'repositories map with a relative entry', write: async (home) => writeLegacyConfig(home, { good: a, bad: 'relative/repository' }) },
    ];
    for (const refusal of cases) {
      const home = await temporaryDirectory('sdlc-wi0298-refused-home-');
      await writeRegistry(home, { [REGISTERED_ID]: [r] });
      await refusal.write(home);
      const before = [await readOrNull(registryPath(home)), await readOrNull(configPath(home))];
      const result = await runInstaller(c, home);
      expect(result.code, refusal.name).not.toBe(0);
      const lines = result.stderr.trim().split('\n');
      expect(lines, refusal.name).toHaveLength(1);
      expect(lines[0], refusal.name).toContain(configPath(home));
      expect([await readOrNull(registryPath(home)), await readOrNull(configPath(home))], refusal.name).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0298-10000000_TC-DRY-RUN-MIGRATION
  it('WI-0298-10000000_TC-DRY-RUN-MIGRATION reports the migration a --dry-run would perform, with and without a registry, and writes nothing', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    const other = await createConsumer(world, 'other');
    await writeLegacyConfig(world.home, { consumer, other }, { custom: { kept: true } });
    const expected: Migration = {
      path: configPath(world.home),
      repositories: [
        { name: 'consumer', path: consumer, id: hash32(consumer), root: consumer },
        { name: 'other', path: other, id: hash32(other), root: other },
      ],
    };

    async function dryRun(args: string[]): Promise<Report> {
      const registryBefore = await readOrNull(registryPath(world.home));
      const configBefore = await readOrNull(configPath(world.home));
      const repositoryBefore = await snapshotRepository(world, consumer);
      const result = await install(world, checkout, { cwd: consumer, args: ['--dry-run', ...args] });
      expect(result.code, result.stderr).toBe(0);
      const report = parseReport(result) as Report;
      await expectValidReport(report);
      expect(await readOrNull(registryPath(world.home))).toBe(registryBefore);
      expect(await readOrNull(configPath(world.home))).toBe(configBefore);
      expect(await snapshotRepository(world, consumer)).toEqual(repositoryBefore);
      return report;
    }

    const bound = await dryRun(['--bind']);
    expect(bound.registry.status).toBe('would-register');
    expect(bound.registry.migrated).toEqual(expected);
    expect(existsSync(registryPath(world.home))).toBe(false);

    await writeRegistry(world.home, { [REGISTERED_ID]: [other] });
    const linked = await dryRun(['--link-source', '--no-agents']);
    expect(linked.registry.migrated).toEqual(expected);

    await writeFile(configPath(world.home), `${JSON.stringify({ schema: CONFIG_SCHEMA_ID, custom: { kept: true } }, null, 2)}\n`);
    const none = await dryRun(['--link-source', '--no-agents']);
    expect(none.registry.migrated).toBeUndefined();
  });
});
