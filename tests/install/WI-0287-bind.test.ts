import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  LEGACY_FILES, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createWorld, environment, git, install, makeRunnable, packageRoot, parseReport, readJson, refusalLine, run, savedWorld,
  snapshotHome, snapshotRepository, snapshotTree, type Checkout, type World,
} from '../support/installer.js';

// Tests of WI-0287: --bind and its migration and refusals, --dry-run and the --link-source rollback.

const REPORT_SCHEMA = 'sdlc-install-report/v1/sdlc-install-report.schema.json';
const BINDING_SCHEMA = 'sdlc-binding/v1/sdlc-binding.schema.json';

interface Binding {
  repositoryId: string;
  sdlc: { version: string; hash: string; id: string; lockfileSha256: string; node: string; source: { commit: string; tree: string } };
}

let one: Checkout;
let oneOne: Checkout;
let two: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0');
  oneOne = await createCheckout(world, '1.1.0');
  two = await createCheckout(world, '2.0.0');
}, 180_000);

afterAll(cleanupWorlds, 120_000);

async function readBinding(root: string): Promise<Binding> {
  return readJson<Binding>(join(root, '.sdlc', 'binding.json'));
}

/** A repository bound to the bundle of `one`: one installation, which every test that calls this starts from. */
const boundToOne = savedWorld(async (): Promise<{ world: World; consumer: string; id: string }> => {
  const world = await createWorld();
  const consumer = await createConsumer(world, 'consumer');
  const result = await install(world, one, { cwd: consumer, args: ['--bind'] });
  expect(result.code, result.stderr).toBe(0);
  return { world, consumer, id: parseReport(result).bundle!.id };
});

/** Everything a refusal must leave as it was: HOME (the sdlc home and the registry included), the repository, and an empty TMPDIR. */
async function state(world: World, root: string): Promise<{ home: Record<string, string>; repository: Awaited<ReturnType<typeof snapshotRepository>> }> {
  expect(await readdir(world.tmp)).toEqual([]);
  return { home: await snapshotHome(world), repository: await snapshotRepository(world, root) };
}

describe('WI-0287 --bind, --dry-run and --link-source', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0287-10000000_TC-BIND-MIGRATE
  it('WI-0287-10000000_TC-BIND-MIGRATE commits the binding and removes the legacy pin and entry scripts in one commit, and a rerun commits nothing', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer', { legacy: true });
    await writeFile(join(consumer, 'other.txt'), 'staged\n');
    await git(world, consumer, ['add', '--', 'other.txt']);
    const before = await commitCount(world, consumer);

    const first = await install(world, one, { cwd: consumer, args: ['--bind'] });
    expect(first.code, first.stderr).toBe(0);
    const report = parseReport(first);
    expect(await validateAgainstSchema(REPORT_SCHEMA, report)).toEqual([]);
    expect(await commitCount(world, consumer)).toBe(before + 1);
    expect(await commitChanges(world, consumer)).toEqual(['A .sdlc/NOTICE.md', 'A .sdlc/binding.json', 'A scripts/init.mjs', 'A scripts/init.sh', ...LEGACY_FILES.map((path) => `D ${path}`)].sort());
    expect(await git(world, consumer, ['diff', '--cached', '--name-only'])).toBe('other.txt');
    const head = await git(world, consumer, ['rev-parse', 'HEAD']);
    expect(report.binding).toEqual({ status: 'committed', id: report.bundle!.id, version: '1.0.0', commit: head });

    const binding = await readBinding(consumer);
    expect(await validateAgainstSchema(BINDING_SCHEMA, binding)).toEqual([]);
    const manifest = await readJson<{ id: string; hash: string; version: string; lockfileSha256: string; node: string }>(join(world.home, '.sdlc', report.bundle!.id, 'bundle.json'));
    expect(binding.sdlc).toMatchObject({ id: manifest.id, hash: manifest.hash, version: manifest.version, lockfileSha256: manifest.lockfileSha256, node: manifest.node });
    expect(binding.sdlc.source).toMatchObject({ commit: await git(world, one.source, ['rev-parse', 'HEAD']), tree: await git(world, one.source, ['rev-parse', 'HEAD^{tree}']) });
    const registry = await readJson<{ repositories: Record<string, { roots: string[] }> }>(join(world.home, '.sdlc', 'registry.json'));
    expect(Object.entries(registry.repositories).filter(([, entry]) => entry.roots.includes(consumer)).map(([id]) => id)).toEqual([binding.repositoryId]);

    const second = await install(world, one, { cwd: consumer, args: ['--bind'] });
    expect(second.code, second.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(before + 1);
    expect(parseReport(second).binding.status).toBe('unchanged');
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-OTHER-VERSION
  it('WI-0287-10000000_TC-OTHER-VERSION changes nothing without --bind when the repository is bound to another bundle, and --bind rebinds and keeps current.json', async () => {
    const { world, consumer, id: idOfOne } = await boundToOne();
    const repositoryId = (await readBinding(consumer)).repositoryId;
    const before = await state(world, consumer);

    const refused = await install(world, oneOne, { cwd: consumer });
    const line = refusalLine(refused);
    expect(line).toContain(idOfOne);
    expect(line).toMatch(/1\.1\.0-[0-9a-f]{12}/u);
    expect(line).toContain('--bind');
    expect(await state(world, consumer)).toEqual(before);
    expect((await readdir(join(world.home, '.sdlc'))).filter((name) => name.startsWith('1.1.0'))).toEqual([]);

    const rebound = await install(world, oneOne, { cwd: consumer, args: ['--bind'] });
    expect(rebound.code, rebound.stderr).toBe(0);
    const binding = await readBinding(consumer);
    expect(binding.sdlc.id).toBe(parseReport(rebound).bundle!.id);
    expect(binding.sdlc.version).toBe('1.1.0');
    expect(binding.repositoryId).toBe(repositoryId);
    expect((await readJson<{ id: string }>(join(world.home, '.sdlc', 'current.json'))).id).toBe(idOfOne);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-DOWNGRADE
  it('WI-0287-10000000_TC-DOWNGRADE refuses a lower version without --allow-downgrade and binds it with the flag', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    expect((await install(world, two, { cwd: consumer, args: ['--bind'] })).code).toBe(0);
    const before = await state(world, consumer);

    const line = refusalLine(await install(world, one, { cwd: consumer, args: ['--bind'] }));
    expect(line).toContain('2.0.0');
    expect(line).toContain('1.0.0');
    expect(line).toContain('--allow-downgrade');
    expect(await state(world, consumer)).toEqual(before);

    const allowed = await install(world, one, { cwd: consumer, args: ['--bind', '--allow-downgrade'] });
    expect(allowed.code, allowed.stderr).toBe(0);
    const binding = await readBinding(consumer);
    expect(binding.sdlc.version).toBe('1.0.0');
    expect(binding.sdlc.id).toBe(parseReport(allowed).bundle!.id);
    expect(await commitChanges(world, consumer)).toEqual(['M .sdlc/binding.json']);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-BIND-REFUSALS
  it('WI-0287-10000000_TC-BIND-REFUSALS refuses off main or master, on a detached HEAD, with a dirty binding and in the sdlc repository, and restores after a rejected commit', async () => {
    const { world, consumer: dirty } = await boundToOne();
    const first = await createConsumer(world, 'feature-consumer');
    expect((await install(world, one, { cwd: first })).code).toBe(0);
    await git(world, first, ['checkout', '--quiet', '-b', 'feature']);
    let before = await state(world, first);
    expect(refusalLine(await install(world, one, { cwd: first, args: ['--bind'] }))).toContain('feature');
    expect(await state(world, first)).toEqual(before);

    await git(world, first, ['checkout', '--quiet', '--detach']);
    before = await state(world, first);
    expect(refusalLine(await install(world, one, { cwd: first, args: ['--bind'] }))).toContain('detached');
    expect(await state(world, first)).toEqual(before);

    await writeFile(join(dirty, '.sdlc', 'binding.json'), `${await readFile(join(dirty, '.sdlc', 'binding.json'), 'utf8')}\n`);
    before = await state(world, dirty);
    expect(refusalLine(await install(world, one, { cwd: dirty, args: ['--bind'] }))).toContain('.sdlc/binding.json');
    expect(await state(world, dirty)).toEqual(before);

    const self = await createCheckout(world, '1.0.0');
    await makeRunnable(self);
    before = await state(world, self.source);
    expect(refusalLine(await install(world, self, { cwd: self.source, args: ['--bind'] }))).toContain('sdlc repository itself');
    expect(await state(world, self.source)).toEqual(before);

    const rejecting = await createConsumer(world, 'rejecting-consumer', { legacy: true });
    await writeFile(join(rejecting, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });
    await writeFile(join(rejecting, 'other.txt'), 'staged\n');
    await git(world, rejecting, ['add', '--', 'other.txt']);
    const kept = await snapshotRepository(world, rejecting);
    const rejected = await install(world, one, { cwd: rejecting, args: ['--bind'] });
    expect(rejected.code).not.toBe(0);
    const after = await snapshotRepository(world, rejecting);
    expect({ ...after, hooks: {}, exclude: null }).toEqual({ ...kept, hooks: {}, exclude: null });
    expect(existsSync(join(rejecting, '.sdlc', 'binding.json'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-DRY-RUN
  it('WI-0287-10000000_TC-DRY-RUN reports and writes nothing, and exits as the real run would', async () => {
    const { world, consumer } = await boundToOne();
    const before = await state(world, consumer);

    const plain = await install(world, oneOne, { cwd: consumer, args: ['--dry-run'] });
    const line = refusalLine(plain);
    expect(line).toContain('--bind');
    expect(await state(world, consumer)).toEqual(before);

    const bound = await install(world, oneOne, { cwd: consumer, args: ['--dry-run', '--bind'] });
    expect(bound.code, bound.stderr).toBe(0);
    const report = parseReport(bound);
    expect(await validateAgainstSchema(REPORT_SCHEMA, report)).toEqual([]);
    expect(report.dryRun).toBe(true);
    expect(report.binding.status).toBe('would-commit');
    expect(report.binding.id).toBe(report.bundle!.id);
    expect(report.bundle!.id).toMatch(/^1\.1\.0-/u);
    expect(report.steps!.some((step) => step.includes(`binding that names the bundle ${report.bundle!.id}`))).toBe(true);
    expect(await state(world, consumer)).toEqual(before);

    const legacy = await install(world, oneOne, { cwd: consumer, args: ['--dry-run', '--link-source'] });
    expect(legacy.code, legacy.stderr).toBe(0);
    const legacyReport = parseReport(legacy);
    expect(await validateAgainstSchema(REPORT_SCHEMA, legacyReport)).toEqual([]);
    expect(legacyReport).toMatchObject({ mode: 'link-source', dryRun: true });
    expect(await state(world, consumer)).toEqual(before);
    expect(existsSync(join(world.home, '.claude'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-LINK-SOURCE
  it('WI-0287-10000000_TC-LINK-SOURCE restores the pin, the entry scripts and the agents link, keeps the binding and leaves the sdlc home and PATH alone', async () => {
    const world = await createWorld();
    const checkout = await createCheckout(world, '1.0.0');
    await makeRunnable(checkout);
    const consumer = await createConsumer(world, 'consumer', { legacy: true });
    expect((await install(world, checkout, { cwd: consumer, args: ['--bind'] })).code).toBe(0);
    const sdlcHome = await snapshotTree(join(world.home, '.sdlc'));
    const before = await commitCount(world, consumer);

    const result = await install(world, checkout, { cwd: consumer, args: ['--link-source', '--hooks'] });
    expect(result.code, result.stderr).toBe(0);
    const report = parseReport(result);
    expect(await validateAgainstSchema(REPORT_SCHEMA, report)).toEqual([]);
    expect(report.mode).toBe('link-source');
    // The legacy layout makes two commits: the binding commit, and the .gitignore step's.
    expect(await commitCount(world, consumer)).toBe(before + 2);
    expect(report.binding.status).toBe('committed');
    expect(await commitChanges(world, consumer, report.binding.commit)).toEqual(LEGACY_FILES.map((path) => `A ${path}`).sort());
    const entry = await readFile(join(checkout.source, 'scripts', 'repository-entry.mjs'));
    for (const path of LEGACY_FILES.slice(1)) expect(Buffer.from(await git(world, consumer, ['show', `HEAD:${path}`]) + '\n'), path).toEqual(Buffer.from(`${entry.toString('utf8').trimEnd()}\n`));
    expect(JSON.parse(await git(world, consumer, ['show', 'HEAD:.sdlc/version.json']))).toEqual({ version: '1.0.0' });
    expect((await git(world, consumer, ['cat-file', '-t', 'HEAD:.sdlc/binding.json']))).toBe('blob');
    expect(await realpath(join(world.home, '.claude', 'agents'))).toBe(join(checkout.source, '.claude', 'agents'));
    expect(await snapshotTree(join(world.home, '.sdlc'))).toEqual(sdlcHome);
    expect((await readdir(world.home)).sort()).toEqual(['.claude', '.sdlc']);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-LINK-SOURCE-MESSAGES
  it('WI-0287-10000000_TC-LINK-SOURCE-MESSAGES names install.mjs --link-source in the entry script and a source launch when the agents link is missing', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer', { legacy: true });
    const entry = await run(process.execPath, [join(consumer, '.sdlc', 'scripts', 'launch.mjs')], consumer, environment(world));
    expect(entry.code).not.toBe(0);
    expect(entry.stderr).toContain('install.mjs --link-source');

    const launch = await run(process.execPath, [join(packageRoot, 'scripts', 'launch.mjs'), '--repository', consumer, '--dry-run'], consumer, environment(world));
    expect(launch.code).not.toBe(0);
    const linkLine = launch.stderr.split('\n').find((line) => line.includes('is not linked to'));
    expect(linkLine).toBeDefined();
    expect(linkLine).toContain('install.mjs --link-source');
  });
});
