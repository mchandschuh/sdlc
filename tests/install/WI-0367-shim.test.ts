import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { bindDirectory, currentDocument, installBundle, removeTemporaryDirectories, writeCurrent } from '../support/sdlc-shim.js';
import {
  STUB_LAUNCHER, addWorktree, cleanupWorlds, cloneRepository, commitBindingDocument, copyBuild, createConsumer, createInstallation,
  createRunnableCheckout, createWorld, environment, git, installShim, run, setPackageVersion, shimEnvironment, shimRun, snapshotRepository,
  terminal, type Checkout, type RunResult, type World,
} from '../support/installer.js';

// WI-0367: the shim and a checkout binding. Every command runs through the shim of this checkout in a temporary HOME against fixture
// checkouts with builds of their own (tests/support/installer.ts) and stub bundles (tests/support/sdlc-shim.ts). Nothing reads the
// user's HOME, ~/.sdlc or ~/.claude, the network or the repository's .docs data.

const TIME_LIMIT_MS = 600_000;
const VERSION_SCHEMA = 'sdlc-cli-version/v2/sdlc-cli-version.schema.json';
const VERSION_V2 = 'https://schemas.handschuh.dev/sdlc/cli-version/v2';
const APPROVALS_SCHEMA = 'sdlc-checkout-approvals/v1/sdlc-checkout-approvals.schema.json';

afterAll(async () => {
  await cleanupWorlds();
  await removeTemporaryDirectories();
}, TIME_LIMIT_MS);

interface Box {
  readonly world: World;
  readonly checkout: Checkout;
  /** The sdlc home of the world. */
  readonly home: string;
}

async function box(): Promise<Box> {
  const world = await createWorld();
  const checkout = await createRunnableCheckout(world);
  await installShim(world);
  return { world, checkout, home: join(world.home, '.sdlc') };
}

async function bindCheckout(world: World, cwd: string, ...args: string[]): Promise<void> {
  const result = await shimRun(world, cwd, ['bind', '--checkout', ...args]);
  expect(result.code, result.stderr).toBe(0);
}

async function json(world: World, cwd: string, extra: Record<string, string> = {}, leading: string[] = []): Promise<Record<string, unknown>> {
  const result = await shimRun(world, cwd, [...leading, 'version', '--json'], extra);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** The one line of a refusal: exit status 1, nothing on standard output, one line on standard error. */
function refused(result: RunResult, what: string): string {
  expect(result.code, `${what}: ${result.stdout}${result.stderr}`).toBe(1);
  expect(result.stdout, what).toBe('');
  const lines = result.stderr.trimEnd().split('\n');
  expect(lines, `${what}: ${result.stderr}`).toHaveLength(1);
  return lines[0]!;
}

/** Make the CLI of `checkout` append a line to `$CHECKOUT_MARKER` whenever it runs (an uncommitted change). */
async function recordRuns(checkout: Checkout): Promise<void> {
  const path = join(checkout.source, 'bin', 'cli.js');
  const text = await readFile(path, 'utf8');
  const lines = text.split('\n');
  lines.splice(1, 0, "if (process.env.CHECKOUT_MARKER) (await import('node:fs')).appendFileSync(process.env.CHECKOUT_MARKER, 'ran\\n');");
  await writeFile(path, lines.join('\n'));
}

describe('WI-0367 the shim follows a checkout binding', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-SELF-BINDING
  it('WI-0367-10000000_TC-SELF-BINDING the sdlc repository bound to itself runs its main checkout from everywhere, and the worktree its own code by node', async () => {
    const { world, checkout, home } = await box();
    const third = await installBundle(home, { variant: 't', version: '7.0.0' });
    await writeCurrent(home, currentDocument(third.id));
    await bindCheckout(world, checkout.source);
    await mkdir(join(checkout.source, 'docs', 'sub'), { recursive: true });
    const worktree = await addWorktree(world, checkout.source, 'elsewhere/sdlc-worktree', 'other-version');
    await setPackageVersion(world, worktree, '9.9.9', true);
    copyBuild(checkout.source, worktree);

    for (const cwd of [checkout.source, join(checkout.source, 'docs', 'sub'), worktree]) {
      const result = await shimRun(world, cwd, ['version', '--json']);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr, cwd).toBe('');
      expect(JSON.parse(result.stdout), cwd).toMatchObject({ kind: 'checkout', directory: checkout.source, version: '1.0.0', source: 'pin' });
    }
    const own = await run(process.execPath, ['./bin/cli.js', 'version', '--json'], worktree, environment(world));
    expect(own.code, own.stderr).toBe(0);
    expect(JSON.parse(own.stdout)).toMatchObject({ kind: 'checkout', directory: worktree, version: '9.9.9', source: 'direct' });
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-SELF-BINDING-ONLY-SDLC
  it('WI-0367-10000000_TC-SELF-BINDING-ONLY-SDLC a consumer can neither bind to itself nor run a hand-made self binding', async () => {
    const { world, home } = await box();
    const current = await installBundle(home, { variant: 'c' });
    await writeCurrent(home, currentDocument(current.id));
    const consumer = await createConsumer(world, 'consumer');
    const marker = join(world.parent, 'marker');
    const snapshot = await snapshotRepository(world, consumer);

    const line = refused(await shimRun(world, consumer, ['bind', '--checkout']), 'bind --checkout');
    expect(line).toContain('sdlc bind --checkout <directory>');
    expect(await snapshotRepository(world, consumer)).toEqual(snapshot);
    expect(existsSync(join(home, 'checkout-approvals.json'))).toBe(false);

    await commitBindingDocument(world, consumer, { kind: 'checkout' });
    for (const args of [['version'], ['work-item', 'list']]) {
      const refusal = refused(await shimRun(world, consumer, args, { STUB_MARKER: marker }), args.join(' '));
      expect(refusal).toContain('is not an sdlc checkout');
      expect(refusal).not.toMatch(/sdlc bind --checkout(?! <directory>)/u);
    }
    expect(existsSync(marker)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-SHIM-RUNS-CHECKOUT
  it('WI-0367-10000000_TC-SHIM-RUNS-CHECKOUT a command runs the checkout with its output and status, whatever current.json names', async () => {
    const { world, checkout, home } = await box();
    const other = await installBundle(home, { variant: 'o', version: '8.0.0' });
    await writeCurrent(home, currentDocument(other.id));
    const consumer = await createConsumer(world, 'consumer');
    await bindCheckout(world, consumer, '../sdlc');
    const sub = join(consumer, 'sub');
    await mkdir(sub);

    const args = ['doctor', '--verify'];
    const direct = await run(process.execPath, [join(checkout.source, 'bin', 'cli.js'), ...args], sub, shimEnvironment(world));
    expect(direct.code).toBe(1);
    expect(direct.stdout).not.toBe('');
    const marker = join(world.parent, 'marker');
    const through = await shimRun(world, sub, args, { STUB_MARKER: marker });
    expect({ code: through.code, stdout: through.stdout }).toEqual({ code: direct.code, stdout: direct.stdout });
    expect(through.stderr).not.toContain('current.json');

    const third = await installBundle(home, { variant: 'n', version: '9.0.0' });
    const used = await shimRun(world, consumer, ['use', third.id]);
    expect(used.code, used.stderr).toBe(0);
    expect(JSON.parse(await readFile(join(home, 'current.json'), 'utf8'))).toMatchObject({ id: third.id });
    const after = await shimRun(world, sub, args, { STUB_MARKER: marker });
    expect({ code: after.code, stdout: after.stdout }).toEqual({ code: direct.code, stdout: direct.stdout });
    expect(after.stderr).not.toContain('current.json');
    expect(await json(world, sub)).toMatchObject({ kind: 'checkout', directory: checkout.source });
    expect(existsSync(marker)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-SHIM-ORDER
  it('WI-0367-10000000_TC-SHIM-ORDER SDLC_BUNDLE conflicts with a checkout binding, and --repository selects the checkout', async () => {
    const { world, checkout, home } = await box();
    const bundle = await installBundle(home, { variant: 'e' });
    const consumer = await createConsumer(world, 'consumer');
    await bindCheckout(world, consumer, '../sdlc');

    const line = refused(await shimRun(world, consumer, ['version', '--json'], { SDLC_BUNDLE: bundle.id }), 'SDLC_BUNDLE');
    for (const part of [bundle.id, checkout.source, '--force-binding-override']) expect(line).toContain(part);

    const forced = await shimRun(world, consumer, ['--force-binding-override', 'version', '--json'], { SDLC_BUNDLE: bundle.id });
    expect(forced.code, forced.stderr).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({ kind: 'bundle', id: bundle.id, source: 'env' });
    expect(forced.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(forced.stderr).toContain('warning');

    expect(await json(world, world.tmp, {}, ['--repository', 'consumer'])).toMatchObject({ kind: 'checkout', directory: checkout.source, source: 'pin' });
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-MOVING-BETWEEN-REPOSITORIES
  it('WI-0367-10000000_TC-MOVING-BETWEEN-REPOSITORIES each directory gets its own answer in one environment, in both orders', async () => {
    const { world, checkout, home } = await box();
    const [a, b, current] = [
      await installBundle(home, { variant: 'a', version: '2.0.0' }),
      await installBundle(home, { variant: 'b', version: '3.0.0' }),
      await installBundle(home, { variant: 'z', version: '4.0.0' }),
    ];
    await writeCurrent(home, currentDocument(current.id));
    const repositories = { a: join(world.parent, 'bound-a'), checkout: await createConsumer(world, 'bound-checkout'), b: join(world.parent, 'bound-b'), unbound: join(world.parent, 'unbound') };
    await mkdir(repositories.unbound);
    await mkdir(repositories.a);
    await mkdir(repositories.b);
    await bindDirectory(repositories.a, a);
    await bindDirectory(repositories.b, b);
    await bindCheckout(world, repositories.checkout, '../sdlc');

    const order = ['a', 'checkout', 'b', 'unbound'] as const;
    const visits = [...order, ...[...order].reverse()];
    const script = visits.map((name, index) => `cd '${repositories[name]}' && sdlc version --json 2>'${join(world.tmp, `error-${index}`)}'`).join('\n');
    const result = await terminal(world, world.tmp, script, { path: shimEnvironment(world).PATH });
    expect(result.code, result.stderr).toBe(0);
    const answers = result.stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(answers).toHaveLength(8);
    const expected = {
      a: { kind: 'bundle', id: a.id, source: 'pin' },
      checkout: { kind: 'checkout', directory: checkout.source, source: 'pin' },
      b: { kind: 'bundle', id: b.id, source: 'pin' },
      unbound: { kind: 'bundle', id: current.id, source: 'current' },
    };
    for (const [index, name] of visits.entries()) {
      expect(answers[index], `${index} ${name}`).toMatchObject(expected[name]);
      const error = await readFile(join(world.tmp, `error-${index}`), 'utf8');
      if (name === 'unbound') expect(error, name).toContain('current.json');
      else expect(error, `${index} ${name}`).toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-UNAPPROVED-CLONE
  it('WI-0367-10000000_TC-UNAPPROVED-CLONE an unapproved clone is refused by the shim and sdlc launch with the command that approves it', async () => {
    const { world, checkout, home } = await box();
    await recordRuns(checkout);
    const installation = await createInstallation('1.0.0', { world });
    const origin = await createConsumer(world, 'origin');
    await bindCheckout(world, origin, '../sdlc');
    const clone = await cloneRepository(world, origin, 'clone');
    const marker = join(world.parent, 'checkout-ran');
    const launched = join(world.parent, 'launcher-ran');
    await writeFile(join(checkout.source, 'scripts', 'launch.mjs'), STUB_LAUNCHER);
    const env = { CHECKOUT_MARKER: marker, STUB_RECORD: launched };

    const parts = [clone, checkout.source, '`sdlc bind --checkout ../sdlc`'];
    for (const args of [['version'], ['work-item', 'list']]) {
      const line = refused(await shimRun(world, clone, args, env), args.join(' '));
      for (const part of parts) expect(line).toContain(part);
    }
    const launch = refused(await shimRun(world, installation.consumer, ['launch', '--repository', clone, '--dry-run'], env), 'launch');
    for (const part of parts) expect(launch).toContain(part);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(launched)).toBe(false);

    const snapshot = await snapshotRepository(world, clone);
    await bindCheckout(world, clone, '../sdlc');
    expect(await snapshotRepository(world, clone)).toEqual(snapshot);
    expect(await json(world, clone)).toMatchObject({ kind: 'checkout', directory: checkout.source });

    await rm(join(home, 'checkout-approvals.json'));
    await git(world, clone, ['switch', '--quiet', '-c', 'another']);
    refused(await shimRun(world, clone, ['version']), 'after the approval was removed');
    const onBranch = await snapshotRepository(world, clone);
    await bindCheckout(world, clone, checkout.source);
    expect(await snapshotRepository(world, clone)).toEqual(onBranch);
    expect(await json(world, clone)).toMatchObject({ kind: 'checkout', directory: checkout.source });

    // A clone of the sdlc repository bound to itself, on a detached HEAD.
    const self = await createRunnableCheckout(world, 'self');
    await bindCheckout(world, self.source);
    const selfClone = await cloneRepository(world, self.source, 'self-clone');
    copyBuild(self.source, selfClone);
    await writeFile(join(selfClone, '.git', 'info', 'exclude'), 'node_modules/\ndist/\n');
    await git(world, selfClone, ['checkout', '--quiet', '--detach']);
    const line = refused(await shimRun(world, selfClone, ['version']), 'self clone');
    expect(line).toContain('`sdlc bind --checkout`');
    const before = await snapshotRepository(world, selfClone);
    await bindCheckout(world, selfClone);
    expect(await snapshotRepository(world, selfClone)).toEqual(before);
    expect(await json(world, selfClone)).toMatchObject({ kind: 'checkout', directory: selfClone });
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-APPROVAL-SCOPE
  it('WI-0367-10000000_TC-APPROVAL-SCOPE an approval covers the worktrees, not another clone or another directory, and lives in the sdlc home', async () => {
    const { world, home } = await box();
    const second = await createRunnableCheckout(world, 'sdlc-two');
    const consumer = await createConsumer(world, 'consumer');
    await bindCheckout(world, consumer, '../sdlc');
    expect(await git(world, consumer, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    expect((await git(world, consumer, ['ls-files'])).split('\n').sort()).toEqual(['.sdlc/binding.json', 'README.md', 'SDLC-NOTICE.md']);

    const worktree = await addWorktree(world, consumer, 'elsewhere/worktree', 'wt');
    expect((await shimRun(world, worktree, ['version'])).code).toBe(0);
    const clone = await cloneRepository(world, consumer, 'second-clone');
    expect(refused(await shimRun(world, clone, ['version']), 'second clone')).toContain('is not approved');

    const path = join(consumer, '.sdlc', 'binding.json');
    const binding = JSON.parse(await readFile(path, 'utf8')) as { repositoryId: string };
    await commitBindingDocument(world, consumer, { kind: 'checkout', directory: '../sdlc-two' }, binding.repositoryId);
    const changed = refused(await shimRun(world, consumer, ['version']), 'changed directory');
    expect(changed).toContain('is not approved');
    expect(changed).toContain(second.source);

    const approvals = JSON.parse(await readFile(join(home, 'checkout-approvals.json'), 'utf8')) as Record<string, unknown>;
    expect(await validateAgainstSchema(APPROVALS_SCHEMA, approvals)).toEqual([]);
    expect((await validateAgainstSchema(APPROVALS_SCHEMA, { ...approvals, unknown: true })).length).toBeGreaterThan(0);
    expect(existsSync(join(home, 'config.json'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-CHECKOUT-UNUSABLE
  it('WI-0367-10000000_TC-CHECKOUT-UNUSABLE a missing, foreign or unbuilt checkout stops every run with the line of its case', async () => {
    const world = await createWorld();
    const home = join(world.home, '.sdlc');
    const installation = await createInstallation('1.0.0', { world });
    await installShim(world);
    await writeCurrent(home, currentDocument(installation.id));
    const names = ['gone', 'other', 'unbuilt'] as const;
    const checkouts: Record<string, Checkout> = {};
    const consumers: Record<string, string> = {};
    for (const name of names) {
      checkouts[name] = await createRunnableCheckout(world, `sdlc-${name}`);
      consumers[name] = await createConsumer(world, `consumer-${name}`);
      await bindCheckout(world, consumers[name]!, `../sdlc-${name}`);
    }
    const launched = join(world.parent, 'launcher-ran');
    await writeFile(join(checkouts.unbuilt!.source, 'scripts', 'launch.mjs'), STUB_LAUNCHER);
    await rename(checkouts.gone!.source, join(world.parent, 'moved-away'));
    await rm(checkouts.other!.source, { recursive: true, force: true });
    await mkdir(join(checkouts.other!.source, 'bin'), { recursive: true });
    await writeFile(join(checkouts.other!.source, 'package.json'), '{ "name": "another-package", "version": "1.0.0" }\n');
    await writeFile(join(checkouts.other!.source, 'bin', 'cli.js'), 'console.log("another package ran");\n');
    await git(world, checkouts.other!.source, ['init', '--quiet']);
    await rm(join(checkouts.unbuilt!.source, 'dist'), { recursive: true, force: true });

    const lines: Record<string, string> = {};
    for (const name of names) {
      for (const args of [['version'], ['work-item', 'list']]) {
        const line = refused(await shimRun(world, consumers[name]!, args), `${name} ${args.join(' ')}`);
        expect(line, name).toContain(checkouts[name]!.source);
        expect(line, name).toContain('fix:');
        lines[name] = line;
      }
    }
    expect(new Set(Object.values(lines).map((line) => line.replace(/sdlc-(gone|other|unbuilt)/gu, 'sdlc-x'))).size).toBe(3);
    expect(lines.unbuilt).toContain('has no build');

    // The three checks come before the approval.
    const approvalsPath = join(home, 'checkout-approvals.json');
    const approvals = JSON.parse(await readFile(approvalsPath, 'utf8')) as { approvals: { repository: string }[] };
    await writeFile(approvalsPath, `${JSON.stringify({ ...approvals, approvals: approvals.approvals.filter((entry) => entry.repository !== consumers.gone) }, null, 2)}\n`);
    expect(refused(await shimRun(world, consumers.gone!, ['version']), 'gone and unapproved')).toBe(refused(await shimRun(world, consumers.gone!, ['work-item', 'list']), 'again'));
    expect(refused(await shimRun(world, consumers.gone!, ['version']), 'gone and unapproved')).toBe(lines.gone);

    const launch = refused(await shimRun(world, installation.consumer, ['launch', '--repository', consumers.unbuilt!, '--dry-run'], { STUB_RECORD: launched }), 'launch');
    expect(launch).toContain(checkouts.unbuilt!.source);
    expect(launch).toContain('has no build');
    expect(existsSync(launched)).toBe(false);

    const unbound = await createConsumer(world, 'unbound');
    const snapshot = await snapshotRepository(world, unbound);
    const recorded = await readFile(approvalsPath, 'utf8');
    for (const name of names) {
      const line = refused(await shimRun(world, unbound, ['bind', '--checkout', `../sdlc-${name}`]), `bind ${name}`);
      expect(line, name).toContain(checkouts[name]!.source);
    }
    expect(existsSync(join(unbound, '.sdlc', 'binding.json'))).toBe(false);
    expect(await snapshotRepository(world, unbound)).toEqual(snapshot);
    expect(await readFile(approvalsPath, 'utf8')).toBe(recorded);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-VERSION-CHECKOUT
  it('WI-0367-10000000_TC-VERSION-CHECKOUT version names the checkout, its version, commit and uncommitted changes without a warning', async () => {
    const { world, checkout } = await box();
    const consumer = await createConsumer(world, 'consumer');
    await bindCheckout(world, consumer, '../sdlc');
    const commit = await git(world, checkout.source, ['rev-parse', 'HEAD']);
    const read = async (): Promise<{ text: string; document: Record<string, unknown> }> => {
      const text = await shimRun(world, consumer, ['version']);
      const answer = await shimRun(world, consumer, ['version', '--json']);
      for (const result of [text, answer]) {
        expect(result.code, result.stderr).toBe(0);
        expect(result.stderr).toBe('');
      }
      expect(text.stdout.trimEnd().split('\n')).toHaveLength(1);
      for (const part of [checkout.source, '1.0.0', commit.slice(0, 7), 'pin']) expect(text.stdout).toContain(part);
      const document = JSON.parse(answer.stdout) as Record<string, unknown>;
      expect(await validateAgainstSchema(VERSION_SCHEMA, document)).toEqual([]);
      expect(document).toEqual({ schema: VERSION_V2, kind: 'checkout', directory: checkout.source, version: '1.0.0', commit, dirty: document.dirty, source: 'pin' });
      return { text: text.stdout, document };
    };

    const clean = await read();
    expect(clean.document.dirty).toBe(false);
    expect(clean.text).not.toContain('uncommitted changes');
    await writeFile(join(checkout.source, 'SKILL.md'), `${await readFile(join(checkout.source, 'SKILL.md'), 'utf8')}\nchanged\n`);
    const changed = await read();
    expect(changed.document.dirty).toBe(true);
    expect(changed.text).toContain('uncommitted changes');
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-VERSION-JSON-V2
  it('WI-0367-10000000_TC-VERSION-JSON-V2 a bundle answers in cli-version/v2, and the schema rejects mixed and incomplete answers', async () => {
    const { world, checkout, home } = await box();
    const [pinned, current, named] = [
      await installBundle(home, { variant: 'p', version: '2.0.0' }),
      await installBundle(home, { variant: 'q', version: '3.0.0' }),
      await installBundle(home, { variant: 'r', version: '4.0.0' }),
    ];
    await writeCurrent(home, currentDocument(current.id));
    const repository = join(world.parent, 'bound');
    const unbound = join(world.parent, 'unbound');
    await mkdir(repository);
    await mkdir(unbound);
    await bindDirectory(repository, pinned);

    const sources: [string, Record<string, string>, typeof pinned, string][] = [
      [repository, {}, pinned, 'pin'],
      [unbound, {}, current, 'current'],
      [unbound, { SDLC_BUNDLE: named.id }, named, 'env'],
    ];
    for (const [cwd, extra, bundle, source] of sources) {
      const answer = await json(world, cwd, extra);
      expect(answer, source).toEqual({ schema: VERSION_V2, kind: 'bundle', id: bundle.id, version: bundle.version, source });
      expect(await validateAgainstSchema(VERSION_SCHEMA, answer), source).toEqual([]);
      const text = await shimRun(world, cwd, ['version'], extra);
      expect(text.stdout, source).toBe(`sdlc ${bundle.version} (bundle ${bundle.id}, source ${source})\n`);
    }

    const bundle = { schema: VERSION_V2, kind: 'bundle', id: pinned.id, version: '2.0.0', source: 'pin' };
    const live = { schema: VERSION_V2, kind: 'checkout', directory: '/opt/sdlc', version: '1.0.0', commit: 'a'.repeat(40), dirty: false, source: 'pin' };
    const { kind: _kind, ...withoutKind } = bundle;
    for (const [name, defective] of [
      ['a checkout with an id', { ...live, id: pinned.id }],
      ['a bundle with a directory', { ...bundle, directory: '/opt/sdlc' }],
      ['no kind', withoutKind],
      ['an unknown member', { ...bundle, unknown: true }],
      ['another source', { ...bundle, source: 'file' }],
    ] as const) {
      expect((await validateAgainstSchema(VERSION_SCHEMA, defective)).length, name).toBeGreaterThan(0);
    }

    const direct = await run(process.execPath, [join(checkout.source, 'bin', 'cli.js'), 'version', '--json'], checkout.source, environment(world));
    expect(direct.code, direct.stderr).toBe(0);
    const own = JSON.parse(direct.stdout) as Record<string, unknown>;
    expect(await validateAgainstSchema(VERSION_SCHEMA, own)).toEqual([]);
    expect(own).toMatchObject({ kind: 'checkout', directory: checkout.source, source: 'direct' });
  });
});
