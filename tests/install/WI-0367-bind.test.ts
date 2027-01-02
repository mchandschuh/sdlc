import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { repositoryIdentity } from '../../src/core/repository-identity.js';
import { bindingDocument, currentDocument, installBundle, removeTemporaryDirectories, writeCurrent } from '../support/sdlc-shim.js';
import {
  cleanupWorlds, commitBindingDocument, commitChanges, commitCount, createCheckout, createConsumer, createRunnableCheckout, createWorld, git,
  install, installShim, parseReport, shimRun, snapshotRepository, type Checkout, type World,
} from '../support/installer.js';

// WI-0367: `sdlc bind --checkout`, and what replaces or removes a checkout binding. Every command runs through the shim of this checkout
// in a temporary HOME against a fixture checkout with a build of its own (tests/support/installer.ts). Nothing reads the user's HOME,
// ~/.sdlc or ~/.claude, the network or the repository's .docs data.

const TIME_LIMIT_MS = 300_000;
const BINDING_PATH = '.sdlc/binding.json';
const RECORDS_LINE = /records that the checkout wrote may not validate/u;

afterAll(async () => {
  await cleanupWorlds();
  await removeTemporaryDirectories();
}, TIME_LIMIT_MS);

interface Box {
  readonly world: World;
  readonly checkout: Checkout;
  readonly home: string;
}

async function box(version = '1.0.0'): Promise<Box> {
  const world = await createWorld();
  const checkout = await createRunnableCheckout(world, 'sdlc', version);
  await installShim(world);
  return { world, checkout, home: join(world.home, '.sdlc') };
}

async function binding(root: string): Promise<{ repositoryId: string; sdlc: Record<string, unknown> }> {
  return JSON.parse(await readFile(join(root, BINDING_PATH), 'utf8')) as { repositoryId: string; sdlc: Record<string, unknown> };
}

async function registeredRoots(world: World, id: string): Promise<string[]> {
  const registry = JSON.parse(await readFile(join(world.home, '.sdlc', 'registry.json'), 'utf8')) as { repositories: Record<string, { roots: string[] }> };
  return registry.repositories[id]?.roots ?? [];
}

async function approvals(home: string): Promise<string> {
  return readFile(join(home, 'checkout-approvals.json'), 'utf8').catch(() => 'absent');
}

/** The one line of a refusal: exit status 1, nothing on standard output, one line on standard error. */
function refused(result: { code: number | null; stdout: string; stderr: string }, what: string): string {
  expect(result.code, `${what}: ${result.stdout}${result.stderr}`).toBe(1);
  expect(result.stdout, what).toBe('');
  const lines = result.stderr.trimEnd().split('\n');
  expect(lines, what).toHaveLength(1);
  return lines[0]!;
}

async function version(world: World, cwd: string): Promise<Record<string, unknown>> {
  const result = await shimRun(world, cwd, ['version', '--json']);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('WI-0367 sdlc bind --checkout', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-BIND-CHECKOUT-COMMIT
  it('WI-0367-10000000_TC-BIND-CHECKOUT-COMMIT bind --checkout commits only the binding and the notice, keeps the repository identity and registers it', async () => {
    const { world, checkout, home } = await box();
    const unbound = await createConsumer(world, 'unbound');
    const identity = await repositoryIdentity(unbound);
    const userFile = join(home, 'repositories', `${basename(unbound)}-${identity.id.slice(0, 8)}`, 'config.json');
    await mkdir(join(userFile, '..'), { recursive: true });
    await writeFile(userFile, `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v2', commitTrailer: 'Fixture trailer' }, null, 2)}\n`);
    const before = await commitCount(world, unbound);

    const first = await shimRun(world, unbound, ['bind', '--checkout', '../sdlc']);
    expect(first.code, first.stderr).toBe(0);
    expect(await commitCount(world, unbound)).toBe(before + 1);
    expect(await commitChanges(world, unbound)).toEqual([`A ${BINDING_PATH}`, 'A SDLC-NOTICE.md']);
    const written = await binding(unbound);
    expect(await validateAgainstSchema('sdlc-binding/v1/sdlc-binding.schema.json', written)).toEqual([]);
    expect(written.repositoryId).toBe(identity.id);
    expect(written.sdlc).toEqual({ kind: 'checkout', directory: '../sdlc' });
    expect(await registeredRoots(world, identity.id)).toContain(unbound);
    const shown = await shimRun(world, unbound, ['config', 'show', '--origin', '--json']);
    expect(shown.code, shown.stderr).toBe(0);
    const layers = JSON.parse(shown.stdout) as { config: { commitTrailer: string }; origins: Record<string, string> };
    expect(layers.config.commitTrailer).toBe('Fixture trailer');
    expect(layers.origins['/commitTrailer']).toBe('user-repository');
    expect(await version(world, unbound)).toMatchObject({ kind: 'checkout', directory: checkout.source });
    const head = await git(world, unbound, ['rev-parse', 'HEAD']);
    const second = await shimRun(world, unbound, ['bind', '--checkout', '../sdlc']);
    expect(second.code, second.stderr).toBe(0);
    expect(await git(world, unbound, ['rev-parse', 'HEAD'])).toBe(head);

    // A repository bound to a bundle whose CLI records its runs and knows no --checkout.
    const stub = await installBundle(home, { variant: 's' });
    const bound = await createConsumer(world, 'bound');
    const previous = bindingDocument(stub, 'e'.repeat(32));
    await commitBindingDocument(world, bound, previous.sdlc, 'e'.repeat(32));
    const marker = join(world.parent, 'marker');
    const count = await commitCount(world, bound);
    const rebound = await shimRun(world, bound, ['bind', '--checkout', '../sdlc'], { STUB_MARKER: marker });
    expect(rebound.code, rebound.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(await commitCount(world, bound)).toBe(count + 1);
    expect(await commitChanges(world, bound)).toEqual(['A SDLC-NOTICE.md', `M ${BINDING_PATH}`]);
    const replaced = await binding(bound);
    expect(replaced.repositoryId).toBe('e'.repeat(32));
    expect(replaced.sdlc).toEqual({ kind: 'checkout', directory: '../sdlc' });
    expect(await validateAgainstSchema('sdlc-binding/v1/sdlc-binding.schema.json', replaced)).toEqual([]);
    expect(await registeredRoots(world, 'e'.repeat(32))).toContain(bound);
    expect(await version(world, bound)).toMatchObject({ kind: 'checkout', directory: checkout.source });
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BIND-NO-COMMIT
  it('WI-0367-10000000_TC-BIND-NO-COMMIT --no-commit writes the binding only, and the two misuses change nothing', async () => {
    const { world, checkout, home } = await box();
    const consumer = await createConsumer(world, 'consumer');
    const head = await git(world, consumer, ['rev-parse', 'HEAD']);

    const written = await shimRun(world, consumer, ['bind', '--checkout', '../sdlc', '--no-commit']);
    expect(written.code, written.stderr).toBe(0);
    expect(await git(world, consumer, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(world, consumer, ['diff', '--cached', '--name-only'])).toBe('');
    expect((await binding(consumer)).sdlc).toEqual({ kind: 'checkout', directory: '../sdlc' });
    expect(await version(world, consumer)).toMatchObject({ kind: 'checkout', directory: checkout.source });

    const bytes = await readFile(join(consumer, BINDING_PATH), 'utf8');
    const index = await git(world, consumer, ['ls-files', '--stage']);
    const again = await shimRun(world, consumer, ['bind', '--checkout', '../sdlc']);
    expect(again.code, again.stderr).toBe(0);
    expect(await git(world, consumer, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(world, consumer, ['ls-files', '--stage'])).toBe(index);
    expect(await readFile(join(consumer, BINDING_PATH), 'utf8')).toBe(bytes);

    const second = await createConsumer(world, 'second');
    expect((await shimRun(world, second, ['bind', '--checkout', '../sdlc'])).code).toBe(0);
    const snapshot = await snapshotRepository(world, second);
    const approved = await approvals(home);
    for (const args of [['bind', '1.0.0-0123456789ab', '--no-commit'], ['bind', '1.0.0-0123456789ab', '--checkout', '../sdlc']]) {
      const result = await shimRun(world, second, args);
      expect(result.code, `${args.join(' ')} ${result.stderr}`).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr, args.join(' ')).toContain('Usage: sdlc bind');
    }
    expect(await snapshotRepository(world, second)).toEqual(snapshot);
    expect(await approvals(home)).toBe(approved);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BIND-REFUSALS
  it('WI-0367-10000000_TC-BIND-REFUSALS a run that would write the binding is refused on another branch, a detached HEAD and with an uncommitted binding', async () => {
    const { world, home } = await box();
    const states: [string, (root: string) => Promise<unknown>, RegExp][] = [
      ['another-branch', (root) => git(world, root, ['switch', '--quiet', '-c', 'feature']), /current branch is feature/u],
      ['detached', (root) => git(world, root, ['checkout', '--quiet', '--detach']), /HEAD is detached/u],
      ['uncommitted', async (root) => {
        await mkdir(join(root, '.sdlc'), { recursive: true });
        await writeFile(join(root, BINDING_PATH), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/binding/v1', repositoryId: 'f'.repeat(32), sdlc: { kind: 'checkout', directory: '../other' } }, null, 2)}\n`);
      }, /uncommitted changes to \.sdlc\/binding\.json/u],
    ];
    for (const [name, enter, cause] of states) {
      const consumer = await createConsumer(world, name);
      await enter(consumer);
      const snapshot = await snapshotRepository(world, consumer);
      const approved = await approvals(home);
      expect(refused(await shimRun(world, consumer, ['bind', '--checkout', '../sdlc']), name), name).toMatch(cause);
      expect(await snapshotRepository(world, consumer), name).toEqual(snapshot);
      expect(await approvals(home), name).toBe(approved);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BIND-HOOKS-REJECT
  it('WI-0367-10000000_TC-BIND-HOOKS-REJECT bind --checkout commits under installed hooks, and a rejected commit leaves no binding and no approval', async () => {
    const { world, checkout, home } = await box();
    const consumer = await createConsumer(world, 'hooked');
    expect((await install(world, checkout, { cwd: consumer })).code).toBe(0);
    // Only the checkout's handler refuses a commit while CHECKOUT_REJECT is set.
    const handler = join(checkout.source, 'scripts', 'git_hooks.mjs');
    await writeFile(handler, (await readFile(handler, 'utf8')).replace('export function preCommit() {\n', "export function preCommit() {\n  if (process.env.CHECKOUT_REJECT === '1') { console.error('refused by the handler of the checkout'); return 1; }\n"));
    const snapshot = await snapshotRepository(world, consumer);
    const approved = await approvals(home);

    const rejected = await shimRun(world, consumer, ['bind', '--checkout', '../sdlc'], { CHECKOUT_REJECT: '1' });
    expect(rejected.code, rejected.stdout).not.toBe(0);
    expect(rejected.stderr).toContain('refused by the handler of the checkout');
    expect(await snapshotRepository(world, consumer)).toEqual(snapshot);
    expect(await approvals(home)).toBe(approved);

    const count = await commitCount(world, consumer);
    const accepted = await shimRun(world, consumer, ['bind', '--checkout', '../sdlc']);
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(count + 1);
    expect(await version(world, consumer)).toMatchObject({ kind: 'checkout', directory: checkout.source });
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BIND-SDLC-REPOSITORY
  it('WI-0367-10000000_TC-BIND-SDLC-REPOSITORY the sdlc repository binds to itself silently and stays refused for a bundle bind', async () => {
    const { world, checkout, home } = await box();
    const count = await commitCount(world, checkout.source);
    const self = await shimRun(world, checkout.source, ['bind', '--checkout']);
    expect(self.code, self.stderr).toBe(0);
    expect(self.stderr).toBe('');
    expect(await commitCount(world, checkout.source)).toBe(count + 1);
    expect(await commitChanges(world, checkout.source)).toEqual([`A ${BINDING_PATH}`]);
    expect((await binding(checkout.source)).sdlc).toEqual({ kind: 'checkout' });

    // A real installed bundle, with its source record.
    const elsewhere = await createConsumer(world, 'elsewhere');
    const installed = await install(world, checkout, { cwd: elsewhere });
    expect(installed.code, installed.stderr).toBe(0);
    const id = parseReport(installed).bundle!.id;
    const head = await git(world, checkout.source, ['rev-parse', 'HEAD']);
    const bytes = await readFile(join(checkout.source, BINDING_PATH), 'utf8');
    expect((await approvals(home)) !== 'absent').toBe(true);
    for (const [name, result] of [
      ['bind', await shimRun(world, checkout.source, ['bind', id])],
      ['install.mjs --bind', await install(world, checkout, { cwd: checkout.source, args: ['--bind'] })],
    ] as const) {
      expect(result.code, name).not.toBe(0);
      const lines = result.stderr.trimEnd().split('\n');
      expect(lines, `${name}: ${result.stderr}`).toHaveLength(1);
      expect(lines[0], name).toContain('sdlc repository');
      expect(await git(world, checkout.source, ['rev-parse', 'HEAD']), name).toBe(head);
      expect(await readFile(join(checkout.source, BINDING_PATH), 'utf8'), name).toBe(bytes);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BIND-WARNING
  it('WI-0367-10000000_TC-BIND-WARNING a named directory gets one warning line, and an absolute one a second line', async () => {
    const { world, checkout } = await box();
    await createRunnableCheckout({ ...world, parent: world.home }, 'sdlc-home-copy');
    const forms: [string, string, number][] = [['relative', '../sdlc', 1], ['home', '~/sdlc-home-copy', 1], ['absolute', checkout.source, 2]];
    for (const [name, directory, count] of forms) {
      const consumer = await createConsumer(world, name);
      // The run gets an empty, closed standard input and no terminal.
      const result = await shimRun(world, consumer, ['bind', '--checkout', directory]);
      expect(result.code, `${name} ${result.stderr}`).toBe(0);
      const lines = result.stderr.trimEnd().split('\n');
      expect(lines, `${name}: ${result.stderr}`).toHaveLength(count);
      expect(lines[0], name).toMatch(/behavior changes whenever that checkout changes/u);
      expect(lines[0], name).toMatch(/may write records that an installed version cannot read/u);
      expect(lines[0], name).toMatch(/machines without that checkout, such as CI, cannot run sdlc/u);
      expect(lines[0], name).toContain('`sdlc bind <id>`');
      if (count === 2) expect(lines[1], name).toMatch(/works on this machine only/u);
      else expect(result.stderr, name).not.toMatch(/this machine only/u);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-REPLACE-CHECKOUT-BINDING
  it('WI-0367-10000000_TC-REPLACE-CHECKOUT-BINDING a bundle bind replaces a checkout binding and says once that its records may not validate', async () => {
    const { world, checkout } = await box('2.0.0');
    const old = await createCheckout(world, '1.0.0');
    const bundled = await createConsumer(world, 'bundled');
    const installed = await install(world, old, { cwd: bundled, args: ['--bind'] });
    expect(installed.code, installed.stderr).toBe(0);
    const oldId = parseReport(installed).bundle!.id;

    const viaCommand = await createConsumer(world, 'via-command');
    const viaInstaller = await createConsumer(world, 'via-installer');
    for (const consumer of [viaCommand, viaInstaller]) {
      expect((await shimRun(world, consumer, ['bind', '--checkout', '../sdlc'])).code).toBe(0);
    }
    const ids = { command: (await binding(viaCommand)).repositoryId, installer: (await binding(viaInstaller)).repositoryId };
    const records = (result: { stdout: string; stderr: string }): number => `${result.stdout}\n${result.stderr}`.split('\n').filter((line) => RECORDS_LINE.test(line)).length;

    const bound = await shimRun(world, viaCommand, ['bind', oldId]);
    expect(bound.code, bound.stderr).toBe(0);
    expect(records(bound), bound.stderr).toBe(1);
    const commandBinding = await binding(viaCommand);
    expect(commandBinding.repositoryId).toBe(ids.command);
    expect(commandBinding.sdlc.id).toBe(oldId);
    expect(commandBinding.sdlc.kind).toBeUndefined();

    const reinstalled = await install(world, checkout, { cwd: viaInstaller, args: ['--bind'] });
    expect(reinstalled.code, reinstalled.stderr).toBe(0);
    expect(records(reinstalled), reinstalled.stderr).toBe(1);
    const newId = parseReport(reinstalled).bundle!.id;
    const installerBinding = await binding(viaInstaller);
    expect(installerBinding.repositoryId).toBe(ids.installer);
    expect(installerBinding.sdlc.id).toBe(newId);
    expect(installerBinding.sdlc.version).toBe('2.0.0');

    // Neither a replaced bundle binding nor a first binding gets the line.
    const other = await shimRun(world, bundled, ['bind', newId]);
    expect(other.code, other.stderr).toBe(0);
    expect(records(other), other.stderr).toBe(0);
    const first = await createConsumer(world, 'first');
    const unbound = await shimRun(world, first, ['bind', newId]);
    expect(unbound.code, unbound.stderr).toBe(0);
    expect(records(unbound), unbound.stderr).toBe(0);
    expect((await binding(first)).sdlc.id).toBe(newId);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-UNBIND-CHECKOUT
  it('WI-0367-10000000_TC-UNBIND-CHECKOUT unbind removes a checkout binding and the repository resolves as unbound', async () => {
    const { world, home } = await box();
    const current = await installBundle(home, { variant: 'u', version: '3.0.0' });
    await writeCurrent(home, currentDocument(current.id));
    const consumer = await createConsumer(world, 'consumer');
    expect((await shimRun(world, consumer, ['bind', '--checkout', '../sdlc'])).code).toBe(0);
    const count = await commitCount(world, consumer);

    const result = await shimRun(world, consumer, ['unbind']);
    expect(result.code, result.stderr).toBe(0);
    expect(await commitCount(world, consumer)).toBe(count + 1);
    expect(await commitChanges(world, consumer)).toEqual([`D ${BINDING_PATH}`]);
    expect(await version(world, consumer)).toMatchObject({ kind: 'bundle', id: current.id, source: 'current' });
  });
});
