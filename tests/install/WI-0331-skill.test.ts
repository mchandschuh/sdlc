import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { build, createFakeYarn, createFixtureSource, git as buildGit, readManifest } from '../support/build-bundle.js';
import {
  bundleCliOf, cleanupWorlds, createCheckout, createConsumer, createInstallation, install, installationEnvironment, parseReport, run, sdlc, snapshotTree, type Installation, type RunResult,
} from '../support/installer.js';

// Tests of WI-0331 `sdlc skill install`, `sdlc skill status` and the re-linking that `use`, `bind` and `bundle install` do. Every run
// uses the temporary HOME and sdlc home of a world and bundles built from fixture checkouts; skill directories live in that HOME
// or in the world's parent directory, never in the user's real ~/.claude or ~/.cline.

const CHECKS_SCHEMA = 'sdlc-cli-checks/v1/sdlc-cli-checks.schema.json';
const DIRECTORIES_SCHEMA = 'sdlc-skill-directories/v1/sdlc-skill-directories.schema.json';

let inst: Installation;

beforeAll(async () => {
  inst = await createInstallation('1.0.0');
}, 600_000);

afterAll(cleanupWorlds, 120_000);

beforeEach(async () => {
  for (const path of [join(inst.sdlcHome, 'skills.json'), join(inst.world.parent, 'skills'), join(inst.world.home, '.claude'), join(inst.world.home, '.cline'), join(inst.consumer, 'x')]) await rm(path, { recursive: true, force: true });
});

const skills = (...args: string[]): Promise<RunResult> => sdlc(inst, ['skill', ...args]);
const directory = (name: string): string => join(inst.world.parent, 'skills', name);
const bundleSkill = (id = inst.id): string => join(inst.sdlcHome, id, 'SKILL.md');
const recorded = async (): Promise<{ schema: string; directories: string[] }> => JSON.parse(await readFile(join(inst.sdlcHome, 'skills.json'), 'utf8')) as { schema: string; directories: string[] };
const lines = (text: string): string[] => text.trimEnd().split('\n').filter(Boolean);

describe('WI-0331 sdlc skill install and skill status', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-SKILL-INSTALL
  it('WI-0331-10000000_TC-SKILL-INSTALL skill install links, remembers, maps --tool, warns for a repository directory, and reads no input', async () => {
    const d = directory('d');
    const first = await skills('install', '--dir', d);
    expect(first.code, first.stderr).toBe(0);
    expect(lines(first.stdout)).toEqual([`created ${join(d, 'SKILL.md')}`]);
    expect(await readlink(join(d, 'SKILL.md'))).toBe(bundleSkill());
    const remembered = await readFile(join(inst.sdlcHome, 'skills.json'), 'utf8');
    const second = await skills('install', '--dir', d);
    expect(second.code, second.stderr).toBe(0);
    expect(lines(second.stdout)).toEqual([`unchanged ${join(d, 'SKILL.md')}`]);
    expect(await readFile(join(inst.sdlcHome, 'skills.json'), 'utf8')).toBe(remembered);
    expect(await validateAgainstSchema(DIRECTORIES_SCHEMA, JSON.parse(remembered))).toEqual([]);
    expect((await recorded()).directories).toEqual([d]);

    const claude = await skills('install', '--tool', 'claude');
    const cline = await skills('install', '--tool', 'cline');
    expect([claude.code, cline.code], `${claude.stderr}${cline.stderr}`).toEqual([0, 0]);
    expect(await readlink(join(inst.world.home, '.claude', 'skills', 'sdlc', 'SKILL.md'))).toBe(bundleSkill());
    expect(await readlink(join(inst.world.home, '.cline', 'skills', 'sdlc', 'SKILL.md'))).toBe(bundleSkill());

    const inside = await skills('install', '--dir', join(inst.consumer, 'x'));
    expect(inside.code, inside.stderr).toBe(0);
    expect(inside.stderr).toContain('machine-specific');
    expect(inside.stderr).toContain('commit');
    const known = (await recorded()).directories;
    expect(new Set(known).size).toBe(known.length);
    expect(known.every((entry) => entry.startsWith('/'))).toBe(true);
    expect(known).toHaveLength(4);
    expect(existsSync(join(inst.sdlcHome, 'config.json'))).toBe(false);

    // A repository selected by name is the one whose binding chooses the bundle, from a directory that has no binding.
    const elsewhere = join(inst.world.parent, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    const named = directory('named');
    const selected = await bundleCliOf(inst, ['--repository', 'consumer', 'skill', 'install', '--dir', named], { cwd: elsewhere });
    expect(selected.code, selected.stderr).toBe(0);
    expect(await readlink(join(named, 'SKILL.md'))).toBe(bundleSkill());
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-SKILL-INSTALL-REPLACE
  it('WI-0331-10000000_TC-SKILL-INSTALL-REPLACE a link elsewhere is replaced; a regular file is refused without --force and backed up with it', async () => {
    const linked = directory('linked');
    const checkout = join(inst.world.parent, 'pre-bundle-checkout');
    await mkdir(checkout, { recursive: true });
    await writeFile(join(checkout, 'SKILL.md'), 'a skill of a source checkout\n');
    await mkdir(linked, { recursive: true });
    await symlink(join(checkout, 'SKILL.md'), join(linked, 'SKILL.md'));
    const replaced = await skills('install', '--dir', linked);
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(lines(replaced.stdout)).toEqual([`replaced ${join(linked, 'SKILL.md')}`]);
    expect(await readlink(join(linked, 'SKILL.md'))).toBe(bundleSkill());

    const regular = directory('regular');
    await mkdir(regular, { recursive: true });
    await writeFile(join(regular, 'SKILL.md'), 'my own skill text\n');
    const refused = await skills('install', '--dir', regular);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe(`sdlc: ${join(regular, 'SKILL.md')} is a regular file, not a link; fix: sdlc skill install --dir ${regular} --force\n`);
    expect(await readFile(join(regular, 'SKILL.md'), 'utf8')).toBe('my own skill text\n');
    const forced = await skills('install', '--dir', regular, '--force');
    expect(forced.code, forced.stderr).toBe(0);
    expect(lines(forced.stdout)).toEqual([`replaced ${join(regular, 'SKILL.md')}`]);
    expect(await readFile(join(regular, 'SKILL.md.sdlc.bak'), 'utf8')).toBe('my own skill text\n');
    expect(await readlink(join(regular, 'SKILL.md'))).toBe(bundleSkill());
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-SKILL-INSTALL-REFUSALS
  it('WI-0331-10000000_TC-SKILL-INSTALL-REFUSALS without a binding skill install exits 3; without a directory it is a usage error', async () => {
    const unbound = join(inst.world.parent, 'unbound-directory');
    await mkdir(unbound, { recursive: true });
    const d = directory('refused');
    const before = await snapshotTree(inst.world.parent, ['skills']);
    const noBinding = await bundleCliOf(inst, ['skill', 'install', '--dir', d], { cwd: unbound });
    expect(noBinding.code).toBe(3);
    expect(noBinding.stderr).toBe(`sdlc: no sdlc binding for ${unbound}; fix: sdlc bind\n`);
    const noDirectory = await bundleCliOf(inst, ['skill', 'install']);
    expect(noDirectory.code).toBe(2);
    expect(existsSync(d)).toBe(false);
    expect(existsSync(join(inst.world.home, '.claude', 'skills'))).toBe(false);
    expect(existsSync(join(inst.sdlcHome, 'skills.json'))).toBe(false);
    expect(await snapshotTree(inst.world.parent, ['skills'])).toEqual(before);

    // A failure to write is one `sdlc: <what failed>; fix: <command>` line with exit status 1, never the raw error of the system.
    const regular = join(inst.world.parent, 'skills', 'a-file');
    await mkdir(join(inst.world.parent, 'skills'), { recursive: true });
    await writeFile(regular, 'not a directory\n');
    const notDirectory = await skills('install', '--dir', regular);
    expect(notDirectory.code).toBe(1);
    expect(notDirectory.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(notDirectory.stderr).toMatch(/^sdlc: .+; fix: .+\n$/u);
    expect(notDirectory.stderr).not.toContain('EEXIST:');
    const locked = join(inst.world.parent, 'skills', 'read-only');
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o555);
    const denied = await skills('install', '--dir', join(locked, 'below'));
    await chmod(locked, 0o755);
    if (denied.code !== 0) {
      expect(denied.code).toBe(1);
      expect(denied.stderr).toMatch(/^sdlc: .+; fix: .+\n$/u);
      expect(denied.stderr).not.toContain('EACCES:');
      expect(existsSync(join(inst.sdlcHome, 'skills.json'))).toBe(false);
    }
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-SKILL-STATUS
  it('WI-0331-10000000_TC-SKILL-STATUS skill status reports current, stale, copy and missing with the exact messages, also as JSON', async () => {
    const [d1, d2, d3, d4] = ['one', 'two', 'three', 'four'].map(directory) as [string, string, string, string];
    for (const d of [d1, d2, d3, d4]) expect((await skills('install', '--dir', d)).code).toBe(0);
    const checkout = join(inst.world.parent, 'source-checkout-skill');
    await mkdir(checkout, { recursive: true });
    await writeFile(join(checkout, 'SKILL.md'), 'source checkout skill\n');
    await rm(join(d2, 'SKILL.md'));
    await symlink(join(checkout, 'SKILL.md'), join(d2, 'SKILL.md'));
    await rm(join(d3, 'SKILL.md'));
    await writeFile(join(d3, 'SKILL.md'), 'a copy\n');
    await rm(d4, { recursive: true });

    const human = await skills('status');
    expect(human.code, human.stderr).toBe(0);
    const expected = [
      `${d1}/SKILL.md is current`,
      `sdlc: ${d2}/SKILL.md links into ${join(checkout, 'SKILL.md')}, not the bound bundle; fix: sdlc skill install --dir ${d2}`,
      `sdlc: ${d3}/SKILL.md is a regular file, not a link; fix: sdlc skill install --dir ${d3} --force`,
      `sdlc: skill directory ${d4} is missing; fix: sdlc skill install --dir ${d4}`,
    ];
    expect(lines(human.stdout)).toEqual(expected);

    const json = await skills('status', '--json');
    expect(json.code, json.stderr).toBe(0);
    const document = JSON.parse(json.stdout) as { checks: Array<{ name: string; status: string; message: string; fix: string | null }> };
    expect(await validateAgainstSchema(CHECKS_SCHEMA, document)).toEqual([]);
    expect(document.checks.map((check) => check.name)).toEqual([d1, d2, d3, d4].map((d) => `skill:${d}`));
    expect(document.checks.map((check) => check.status)).toEqual(['ok', 'warn', 'warn', 'warn']);
    expect(document.checks[0]!.fix).toBeNull();
    for (const [index, check] of document.checks.entries()) {
      if (index === 0) continue;
      const match = /^sdlc: (.*); fix: (.*)$/u.exec(expected[index]!)!;
      expect([check.message, check.fix]).toEqual([match[1], match[2]]);
    }

    // A repository selected by name is compared with the bundle of its own binding, not with that of the working directory.
    const registryPath = join(inst.world.home, '.sdlc', 'registry.json');
    const registryBytes = await readFile(registryPath, 'utf8');
    const other = join(inst.world.parent, 'status-other');
    await run('git', ['clone', '--quiet', inst.consumer, other], inst.world.parent, installationEnvironment(inst));
    await writeFile(join(other, '.sdlc', 'binding.json'), (await readFile(join(other, '.sdlc', 'binding.json'), 'utf8')).replaceAll(inst.id, '9.9.9-aaaaaaaaaaaa'));
    const registry = JSON.parse(registryBytes) as { repositories: Record<string, { roots: string[] }> };
    registry.repositories['a'.repeat(32)] = { roots: [other] };
    await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
    try {
      const named = await bundleCliOf(inst, ['--repository', 'status-other', 'skill', 'status', '--json'], { cwd: inst.consumer });
      expect(named.code, named.stderr).toBe(0);
      const found = JSON.parse(named.stdout) as { checks: Array<{ message: string }> };
      expect(found.checks[0]!.message).toBe(`${d1}/SKILL.md links into ${bundleSkill()}, not the bound bundle`);
    } finally {
      await writeFile(registryPath, registryBytes);
    }
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-SKILL-RELINK
  it('WI-0331-10000000_TC-SKILL-RELINK use, bind and bundle install re-link the remembered directories and pass over deleted ones and regular files', async () => {
    const world = inst.world;
    const [a, b, c] = ['relink-a', 'relink-b', 'relink-c'].map(directory) as [string, string, string];
    const bundles: string[] = [];
    for (const version of ['1.1.0', '1.2.0']) {
      const checkout = await createCheckout(world, version);
      const other = await createConsumer(world, `bundle-source-${version}`);
      const installed = await install(world, checkout, { cwd: other, args: ['--bind'] });
      expect(installed.code, installed.stderr).toBe(0);
      bundles.push(parseReport(installed).bundle!.id);
    }
    const [y, z] = bundles as [string, string];
    for (const d of [a, b, c]) expect((await skills('install', '--dir', d)).code).toBe(0);
    await rm(b, { recursive: true });
    await rm(join(c, 'SKILL.md'));
    await writeFile(join(c, 'SKILL.md'), 'my copy\n');
    const remembered = await readFile(join(inst.sdlcHome, 'skills.json'), 'utf8');
    const masked = (text: string): string => text.replace(/[0-9a-f]{7,40}/gu, '<hex>').replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/gu, '<time>');
    const check = async (id: string): Promise<void> => {
      expect(await readlink(join(a, 'SKILL.md'))).toBe(bundleSkill(id));
      expect(existsSync(b)).toBe(false);
      expect(await readFile(join(c, 'SKILL.md'), 'utf8')).toBe('my copy\n');
    };

    // use: the same command with the directories remembered and without them prints the same.
    const used = await sdlc(inst, ['use', y]);
    expect(used.code, used.stderr).toBe(0);
    await check(y);
    await rm(join(inst.sdlcHome, 'skills.json'));
    const usedWithout = await sdlc(inst, ['use', y]);
    expect(usedWithout.stdout).toBe(used.stdout);
    await writeFile(join(inst.sdlcHome, 'skills.json'), remembered);

    // bind: a repository bound to another bundle, bound to z.
    const consumerWith = await createConsumer(world, 'rebind-with');
    const consumerWithout = await createConsumer(world, 'rebind-without');
    const bound = await sdlc(inst, ['bind', z], { cwd: consumerWith });
    expect(bound.code, bound.stderr).toBe(0);
    await check(z);
    await rm(join(inst.sdlcHome, 'skills.json'));
    const boundWithout = await sdlc(inst, ['bind', z], { cwd: consumerWithout });
    expect(boundWithout.code, boundWithout.stderr).toBe(0);
    expect(masked(boundWithout.stdout).replaceAll('rebind-without', 'rebind-with')).toBe(masked(bound.stdout));
    await writeFile(join(inst.sdlcHome, 'skills.json'), remembered);

    // bundle install: a bundle w that is not installed yet.
    const fixture = await createFixtureSource();
    const manifestPath = join(fixture.source, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.version = '1.3.0';
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await buildGit(fixture.source, ['add', '--', 'package.json']);
    await buildGit(fixture.source, ['commit', '--quiet', '--no-verify', '-m', 'version 1.3.0']);
    const yarn = await createFakeYarn(fixture.parent);
    const probe = join(fixture.parent, 'probe');
    expect((await build(fixture.source, probe, { yarn, mode: 'real' })).code).toBe(0);
    const w = (await readManifest(probe)).id;
    const out = join(fixture.parent, 'bundle');
    expect((await build(fixture.source, out, { yarn, mode: 'real', finalPath: join(inst.sdlcHome, w) })).code).toBe(0);
    const installedW = await sdlc(inst, ['bundle', 'install', '--bundle', out, '--json']);
    expect(installedW.code, installedW.stderr).toBe(0);
    await check(w);
    expect(Object.keys(JSON.parse(installedW.stdout) as object).sort()).toEqual(Object.keys(JSON.parse((await sdlc(inst, ['bundle', 'install', '--bundle', out, '--json'])).stdout) as object).sort());
    expect(installedW.stdout).not.toContain('SKILL');
    expect((await lstat(join(a, 'SKILL.md'))).isSymbolicLink()).toBe(true);
  });
});
