import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readlink, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { bindDirectory, currentDocument, installBundle, removeTemporaryDirectories, writeCurrent, writeRegistry } from '../support/sdlc-shim.js';
import {
  cleanup, createStubClaude, listTree, readStubRecord, temporaryDirectory, type StubClaude,
} from '../support/launch-bundle.js';
import {
  cleanupWorlds, commitBindingDocument, createConsumer, createRunnableCheckout, createWorld, environment, git, install, installShim,
  parseReport, run, shimEnvironment, shimRun, type Checkout, type RunResult, type World,
} from '../support/installer.js';

// WI-0367: the parts that follow a checkout binding besides the shim: the Git hooks, `sdlc launch`, the linked skill, `sdlc doctor`, the
// installer, `bundle prune` and the other readers of the binding. Every run is in a temporary HOME against fixture checkouts with builds
// of their own (tests/support/installer.ts) and a stub `claude`; nothing reads the user's HOME, ~/.sdlc or ~/.claude, the network, a
// real `claude` or the repository's .docs data.

const TIME_LIMIT_MS = 600_000;

afterAll(async () => {
  await cleanup();
  await cleanupWorlds();
  await removeTemporaryDirectories();
}, TIME_LIMIT_MS);

let stub: StubClaude;

beforeAll(async () => {
  stub = await createStubClaude(await temporaryDirectory('sdlc-wi0367-stub-'));
});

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

/** Run the installer of the checkout in `cwd` and require success; the installed bundle's id. */
async function installed(world: World, checkout: Checkout, cwd: string, args: readonly string[] = []): Promise<string> {
  const result = await install(world, checkout, { cwd, args });
  expect(result.code, result.stderr).toBe(0);
  return parseReport(result).bundle!.id;
}

async function bindCheckout(world: World, cwd: string, ...args: string[]): Promise<void> {
  const result = await shimRun(world, cwd, ['bind', '--checkout', ...args]);
  expect(result.code, result.stderr).toBe(0);
}

/** A repository on `main` whose committed binding names `bundle`. */
async function bundleBound(world: World, name: string, bundle: { id: string; version: string; hash: string }, repositoryId: string): Promise<string> {
  const root = await createConsumer(world, name);
  await bindDirectory(root, bundle as never, repositoryId);
  await git(world, root, ['add', '--', '.sdlc/binding.json']);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'bound to a bundle']);
  return root;
}

async function commitFile(world: World, root: string, name: string, extra: Record<string, string> = {}): Promise<RunResult> {
  await writeFile(join(root, name), `${name}\n`);
  await git(world, root, ['add', '--', name]);
  return run('git', ['-C', root, 'commit', '--quiet', '-m', `add ${name}`], root, shimEnvironment(world, extra));
}

describe('WI-0367 the parts that follow a checkout binding', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-HOOKS-FOLLOW-CHECKOUT
  it('WI-0367-10000000_TC-HOOKS-FOLLOW-CHECKOUT the Git hooks run the checkout, and fail closed without a usable approved checkout', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const home = join(world.home, '.sdlc');
    const consumer = await createConsumer(world, 'consumer');
    await installed(world, checkout, consumer);
    await bindCheckout(world, consumer, '../sdlc');
    // Only the checkout's handler refuses a commit while CHECKOUT_REJECT is set.
    const handler = join(checkout.source, 'scripts', 'git_hooks.mjs');
    await writeFile(handler, (await readFile(handler, 'utf8')).replace('export function preCommit() {\n', "export function preCommit() {\n  if (process.env.CHECKOUT_REJECT === '1') { console.error('refused by the handler of the checkout'); return 1; }\n"));

    const accepted = await commitFile(world, consumer, 'accepted.txt');
    expect(accepted.code, accepted.stderr).toBe(0);
    const head = await git(world, consumer, ['rev-parse', 'HEAD']);
    const rejected = await commitFile(world, consumer, 'rejected.txt', { CHECKOUT_REJECT: '1' });
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain('refused by the handler of the checkout');
    expect(await git(world, consumer, ['rev-parse', 'HEAD'])).toBe(head);

    await rename(join(checkout.source, 'dist'), join(world.parent, 'dist-kept'));
    const unbuilt = await commitFile(world, consumer, 'unbuilt.txt');
    expect(unbuilt.code).not.toBe(0);
    expect(unbuilt.stderr).toContain(`the checkout ${checkout.source} has no build`);
    expect(await git(world, consumer, ['rev-parse', 'HEAD'])).toBe(head);
    await rename(join(world.parent, 'dist-kept'), join(checkout.source, 'dist'));

    await rm(join(home, 'checkout-approvals.json'));
    const unapproved = await commitFile(world, consumer, 'unapproved.txt');
    expect(unapproved.code).not.toBe(0);
    expect(unapproved.stderr).toContain(`is not approved to run the checkout ${checkout.source}`);
    expect(await git(world, consumer, ['rev-parse', 'HEAD'])).toBe(head);

    // The sdlc repository keeps its own hooks, which run its main checkout.
    const self = await createRunnableCheckout(world, 'self');
    await installed(world, self, self.source);
    await bindCheckout(world, self.source);
    expect(await readFile(join(self.source, '.git', 'hooks', 'pre-commit'), 'utf8')).toContain(`node "${join(self.source, 'scripts', 'git_hooks.mjs')}" dispatch "pre-commit"`);
    const own = await commitFile(world, self.source, 'own.txt');
    expect(own.code, own.stderr).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-LAUNCH-FOLLOWS-CHECKOUT
  it('WI-0367-10000000_TC-LAUNCH-FOLLOWS-CHECKOUT sdlc launch starts the checkout\'s development launch for a repository bound to it', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const consumer = await createConsumer(world, 'consumer');
    await installed(world, checkout, consumer);
    await bindCheckout(world, consumer, '../sdlc');
    const record = join(world.tmp, 'stub-record.json');
    const env = { PATH: [join(world.home, '.sdlc', 'bin'), stub.directory, world.path].join(delimiter), STUB_RECORD: record };

    const dry = await shimRun(world, consumer, ['launch', '--dry-run'], env);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stderr).not.toContain('.claude/agents');
    const direct = await run(process.execPath, [join(checkout.source, 'scripts', 'launch.mjs'), '--dry-run'], consumer, shimEnvironment(world, env));
    expect(direct.code, direct.stderr).toBe(0);
    expect(dry.stdout).toBe(direct.stdout);

    const launched = await shimRun(world, consumer, ['launch'], env);
    expect(launched.code, launched.stderr).toBe(0);
    expect(launched.stderr).not.toContain('~/.claude/agents is not linked');
    const recorded = await readStubRecord(record);
    const entry = recorded.args[recorded.args.indexOf('--agent') + 1]!;
    expect(entry).toMatch(/^sdlc-claude-entry-dev-[0-9a-f]{8}$/u);
    expect(recorded.args).not.toContain('--add-dir');
    const suffix = entry.slice('sdlc-claude-entry'.length);
    const agents = join(world.home, '.claude', 'agents');
    const copy = await readFile(join(agents, `sdlc-reviewer${suffix}.md`), 'utf8');
    expect(copy).toContain(`name: sdlc-reviewer${suffix}`);
    expect(copy).toContain(`${checkout.source}/.claude/agents/../scripts/sdlc-orchestrator-state.mjs`);

    const session = Object.fromEntries(recorded.allEnvironment.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    const version = await run('sh', ['-c', 'sdlc version --json'], consumer, session);
    expect(version.code, version.stderr).toBe(0);
    expect(JSON.parse(version.stdout)).toMatchObject({ kind: 'checkout', directory: checkout.source });

    // A tracked file of the checkout's src/ newer than its dist/: the stale-build line is for the checkout's own repository only.
    await mkdir(join(checkout.source, 'src'), { recursive: true });
    await writeFile(join(checkout.source, 'src', 'planted.ts'), 'export {};\n');
    await git(world, checkout.source, ['add', '--', 'src/planted.ts']);
    const later = new Date(Date.now() + 3_600_000);
    await utimes(join(checkout.source, 'src', 'planted.ts'), later, later);
    const own = await run(process.execPath, [join(checkout.source, 'scripts', 'launch.mjs'), '--dry-run'], checkout.source, shimEnvironment(world, env));
    expect(own.stderr).toContain(`the build of ${checkout.source} (dist/) is older than its sources`);
    const bound = await shimRun(world, consumer, ['launch', '--dry-run'], env);
    expect(bound.code, bound.stderr).toBe(0);
    expect(bound.stderr).not.toContain('older than its sources');
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-LAUNCH-OTHER-REPOSITORIES-UNCHANGED
  it('WI-0367-10000000_TC-LAUNCH-OTHER-REPOSITORIES-UNCHANGED a launch from a checkout of a repository not bound to it is as before', async () => {
    const { world, checkout, home } = await box();
    await createRunnableCheckout(world, 'sdlc-two');
    const bundle = await installBundle(home, { variant: 'b' });
    const repositories = [
      await createConsumer(world, 'unbound'),
      await bundleBound(world, 'bundle-bound', bundle, 'c'.repeat(32)),
      await createConsumer(world, 'second'),
    ];
    await commitBindingDocument(world, repositories[2]!, { kind: 'checkout', directory: '../sdlc-two' });
    for (const repository of repositories) {
      const result = await run(process.execPath, [join(checkout.source, 'scripts', 'launch.mjs'), '--dry-run'], repository, environment(world, { PATH: [stub.directory, world.path].join(delimiter) }));
      expect(result.code, `${repository} ${result.stderr}`).toBe(1);
      expect(result.stderr, repository).toContain(`~/.claude/agents is not linked to ${join(checkout.source, '.claude', 'agents')}`);
    }
    expect((await listTree(world.home)).filter((path) => path.startsWith('.claude'))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-SKILL-FOLLOWS-CHECKOUT
  it('WI-0367-10000000_TC-SKILL-FOLLOWS-CHECKOUT the skill links name the checkout\'s SKILL.md under a checkout binding', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const bundled = await createConsumer(world, 'bundled');
    const id = await installed(world, checkout, bundled, ['--bind']);
    const home = join(world.home, '.sdlc');
    const bound = await createConsumer(world, 'consumer');
    await bindCheckout(world, bound, '../sdlc');
    const [first, second] = [join(world.parent, 'skill-a'), join(world.parent, 'skill-b')];

    const linked = await shimRun(world, bound, ['skill', 'install', '--dir', first]);
    expect(linked.code, linked.stderr).toBe(0);
    expect(await readlink(join(first, 'SKILL.md'))).toBe(join(checkout.source, 'SKILL.md'));
    const status = await shimRun(world, bound, ['skill', 'status']);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain(`${first}/SKILL.md is current`);

    const bundleLinked = await shimRun(world, bundled, ['skill', 'install', '--dir', second]);
    expect(bundleLinked.code, bundleLinked.stderr).toBe(0);
    expect(await readlink(join(second, 'SKILL.md'))).toBe(join(home, id, 'SKILL.md'));
    await bindCheckout(world, bundled, '../sdlc');
    expect(await readlink(join(second, 'SKILL.md'))).toBe(join(checkout.source, 'SKILL.md'));
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-DOCTOR-CHECKOUT
  it('WI-0367-10000000_TC-DOCTOR-CHECKOUT doctor exits 0 with one ok binding line that names the live checkout', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const consumer = await createConsumer(world, 'consumer');
    await installed(world, checkout, consumer);
    await bindCheckout(world, consumer, '../sdlc');
    const self = await createRunnableCheckout(world, 'self');
    await installed(world, self, self.source);
    await bindCheckout(world, self.source);

    for (const [root, directory] of [[consumer, checkout.source], [self.source, self.source]] as const) {
      const result = await shimRun(world, root, ['doctor']);
      expect(result.code, `${root}\n${result.stdout}${result.stderr}`).toBe(0);
      const lines = result.stdout.trimEnd().split('\n');
      const binding = lines.filter((line) => line.startsWith('binding: ok'));
      expect(binding, result.stdout).toHaveLength(1);
      expect(binding[0]).toContain('a live checkout of sdlc is used');
      expect(binding[0]).toContain(directory);
      for (const line of lines) expect(line).toMatch(/^[^ ]+: (ok \(|warn: )/u);
      const json = await shimRun(world, root, ['doctor', '--json']);
      expect(json.code, json.stderr).toBe(0);
      const checks = (JSON.parse(json.stdout) as { checks: { name: string; status: string }[] }).checks;
      expect(checks.find((check) => check.name === 'binding')!.status).toBe('ok');
      expect(checks.filter((check) => check.status === 'fail')).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-INSTALL-WITH-CHECKOUT-BINDING
  it('WI-0367-10000000_TC-INSTALL-WITH-CHECKOUT-BINDING the installer accepts a committed checkout binding and leaves it', async () => {
    const { world, checkout } = await box();
    const consumer = await createConsumer(world, 'consumer');
    await bindCheckout(world, consumer, '../sdlc');
    const self = await createRunnableCheckout(world, 'self');
    await bindCheckout(world, self.source);

    for (const [root, installer] of [[consumer, checkout], [self.source, self]] as const) {
      const head = await git(world, root, ['rev-parse', 'HEAD']);
      const bytes = await readFile(join(root, '.sdlc', 'binding.json'), 'utf8');
      const result = await install(world, installer, { cwd: root });
      expect(result.code, result.stderr).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).not.toContain('is not a valid sdlc binding');
      expect(output).not.toContain('Run install.mjs --bind');
      const { repositoryId } = JSON.parse(bytes) as { repositoryId: string };
      const registry = JSON.parse(await readFile(join(world.home, '.sdlc', 'registry.json'), 'utf8')) as { repositories: Record<string, { roots: string[] }> };
      expect(registry.repositories[repositoryId]?.roots).toContain(root);
      expect(await git(world, root, ['rev-parse', 'HEAD'])).toBe(head);
      expect(await readFile(join(root, '.sdlc', 'binding.json'), 'utf8')).toBe(bytes);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-PRUNE-WITH-CHECKOUT-BINDING
  it('WI-0367-10000000_TC-PRUNE-WITH-CHECKOUT-BINDING a repository bound to a checkout references no bundle and does not stop a prune', async () => {
    const { world, home } = await box();
    const bundles = [];
    for (const [index, variant] of ['c', 'r', 'x', 'y', 'z'].entries()) {
      const bundle = await installBundle(home, { variant });
      bundles.push(bundle);
      // A later one of the list is newer.
      const time = Date.now() / 1000 - (5 - index) * 1000;
      await utimes(bundle.directory, time, time);
    }
    const [current, referenced, oldest, older, newest] = bundles as [typeof bundles[number], typeof bundles[number], typeof bundles[number], typeof bundles[number], typeof bundles[number]];
    await writeCurrent(home, currentDocument(current.id));
    const bound = await bundleBound(world, 'bundle-bound', referenced, 'c'.repeat(32));
    const consumer = await createConsumer(world, 'consumer');
    await bindCheckout(world, consumer, '../sdlc');
    const { repositoryId } = JSON.parse(await readFile(join(consumer, '.sdlc', 'binding.json'), 'utf8')) as { repositoryId: string };
    await writeRegistry(world.home, { ['c'.repeat(32)]: [bound], [repositoryId]: [consumer] });

    const result = await shimRun(world, consumer, ['bundle', 'prune', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout) as { bundles: { id: string; action: string; reason: string }[] };
    const decision = (id: string): string => {
      const found = report.bundles.find((bundle) => bundle.id === id)!;
      return `${found.action} ${found.reason}`;
    };
    expect(decision(current.id)).toBe('keep current');
    expect(decision(referenced.id)).toBe('keep referenced');
    expect(decision(newest.id)).toBe('keep newest-unreferenced');
    expect(decision(older.id)).toBe('keep newest-unreferenced');
    expect(decision(oldest.id)).toBe('remove unreferenced');
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-READERS-NAME-CHECKOUT
  it('WI-0367-10000000_TC-READERS-NAME-CHECKOUT the other readers of the binding follow the checkout form or say that it names a checkout', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const home = join(world.home, '.sdlc');
    const consumer = await createConsumer(world, 'consumer');
    const id = await installed(world, checkout, consumer, ['--bind']);
    const bundleBinding = JSON.parse(await readFile(join(consumer, '.sdlc', 'binding.json'), 'utf8')) as { repositoryId: string; sdlc: unknown };
    await git(world, consumer, ['switch', '--quiet', '-c', 'to-checkout']);
    await commitBindingDocument(world, consumer, { kind: 'checkout', directory: '../sdlc' }, bundleBinding.repositoryId);
    await bindCheckout(world, consumer, '../sdlc');
    await git(world, consumer, ['switch', '--quiet', 'main']);
    const env = shimEnvironment(world);
    const merge = (branch: string): Promise<RunResult> => run('git', ['-C', consumer, 'merge', '--quiet', '--no-ff', '-m', `merge ${branch}`, branch], consumer, env);

    const toCheckout = await merge('to-checkout');
    expect(toCheckout.code, toCheckout.stderr).toBe(0);
    const registered = await run(process.execPath, [join(home, 'bin', 'init.mjs')], consumer, env);
    expect(registered.code, registered.stderr).toBe(0);
    expect(registered.stdout).toContain('PATH=$__sdlc_bin');
    expect(registered.stdout).toContain(`__sdlc_bin='${join(home, 'bin')}'`);
    expect(registered.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(registered.stderr).toContain('the checkout ../sdlc');

    await mkdir(join(consumer, 'local'), { recursive: true });
    const scripts: [string, RunResult][] = [];
    for (const template of ['init-template.mjs', 'bootstrap-template.mjs']) {
      const path = join(consumer, 'local', template);
      await writeFile(path, await readFile(join(checkout.source, 'scripts', template), 'utf8'));
      await chmod(path, 0o755);
      scripts.push([template, await run(process.execPath, [path], consumer, env)]);
    }
    const currentBefore = await readFile(join(home, 'current.json'), 'utf8');
    scripts.push(['use', await shimRun(world, world.tmp, ['use', consumer], { SDLC_BUNDLE: id })]);
    expect(await readFile(join(home, 'current.json'), 'utf8')).toBe(currentBefore);
    for (const [name, result] of scripts) {
      expect(result.code, name).not.toBe(0);
      const lines = result.stderr.trimEnd().split('\n');
      expect(lines, `${name}: ${result.stderr}`).toHaveLength(1);
      expect(lines[0], name).toContain('checkout');
    }

    await git(world, consumer, ['switch', '--quiet', '-c', 'to-bundle']);
    await commitBindingDocument(world, consumer, bundleBinding.sdlc, bundleBinding.repositoryId);
    await git(world, consumer, ['switch', '--quiet', 'main']);
    const toBundle = await merge('to-bundle');
    expect(toBundle.code, toBundle.stderr).toBe(0);

    const notice = (result: RunResult): string[] => `${result.stdout}\n${result.stderr}`.split('\n').filter((line) => line.includes('.sdlc/binding.json changed'));
    for (const [name, result] of [['to the checkout', toCheckout], ['to the bundle', toBundle]] as const) {
      expect(notice(result), `${name}: ${result.stdout}${result.stderr}`).toHaveLength(1);
      expect(notice(result)[0], name).toContain('the checkout ../sdlc');
      expect(notice(result)[0], name).toContain(`bundle ${id}`);
    }
    for (const result of [toCheckout, toBundle, registered, ...scripts.map(([, result]) => result)]) {
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/invalid|damaged|unreadable/iu);
    }
    expect(existsSync(join(consumer, '.sdlc', 'binding.json'))).toBe(true);
  });
});
