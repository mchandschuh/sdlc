import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repositoryIdentity } from '../src/core/repository-identity.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import {
  branchTips,
  commitFiles,
  createRepository,
  git,
  globalReference,
  installerReport,
  readRegistryRoots,
  readRegistryText,
  registryFile,
  removeTemporaryDirectories,
  runInstaller,
  runMain,
  sdlcEntries,
  temporaryDirectory,
  writeFileIn,
  writeLegacyConfig,
  writeRegistry,
} from './support/repository-registry.js';

// WI-0281: the repository identity, the registry `~/.sdlc/registry.json` that scripts/install.mjs maintains, and the
// readers of it (`sdlc --repository`, the dependency resolution, `sdlc repository list`). Every fixture is a temporary
// repository or a temporary HOME; origin URLs are configured with `git remote add` and never fetched.

const REGISTRY_SCHEMA_PATH = 'sdlc-registry/v1/sdlc-registry.schema.json';
const LIST_SCHEMA_PATH = 'sdlc-cli-repository-list/v1/sdlc-cli-repository-list.schema.json';

/** The first 32 hex characters of the sha256 of `text`, computed independently of the library. */
function hash32(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function bindingFile(repositoryId: string): Record<string, string> {
  return { '.sdlc/binding.json': `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/binding/v1', repositoryId }, null, 2)}\n` };
}

function workItemIds(stdout: string): string[] {
  return (JSON.parse(stdout) as { items: Array<{ workItemId: string }> }).items.map((item) => item.workItemId);
}

async function expectRegistryValid(home: string): Promise<void> {
  expect(await validateAgainstSchema(REGISTRY_SCHEMA_PATH, JSON.parse(await readRegistryText(home)))).toEqual([]);
}

afterEach(removeTemporaryDirectories);

describe('WI-0281 repository identity', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0281-10000000_TC-IDENTITY-BINDING
  it('WI-0281-10000000_TC-IDENTITY-BINDING takes the identity from the binding committed on the primary branch and refuses an invalid one', async () => {
    const parent = await temporaryDirectory('sdlc-identity-binding-');
    const x = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const y = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const root = await createRepository(parent, 'bound');
    await commitFiles(root, bindingFile(x), 'bind');
    expect(await repositoryIdentity(root)).toEqual({ id: x, source: 'binding', root, slug: 'bound' });

    await writeFile(join(root, '.sdlc', 'binding.json'), JSON.stringify({ repositoryId: y }));
    expect((await repositoryIdentity(root)).id, 'working-tree copy').toBe(x);
    await git(root, ['checkout', '--quiet', '--', '.sdlc/binding.json']);

    await git(root, ['switch', '--quiet', '--create', 'older', 'HEAD~1']);
    expect(await readFile(join(root, 'README.md'), 'utf8')).toContain('bound');
    expect(await git(root, ['ls-files', '.sdlc/binding.json'])).toBe('');
    expect(await repositoryIdentity(root), 'checked-out branch without the file').toEqual({ id: x, source: 'binding', root, slug: 'bound' });

    const onMain = await createRepository(parent, 'on-main', { branch: 'main' });
    await commitFiles(onMain, bindingFile(y), 'bind');
    expect(await repositoryIdentity(onMain)).toEqual({ id: y, source: 'binding', root: onMain, slug: 'on-main' });

    const noId = await createRepository(parent, 'no-id');
    await commitFiles(noId, { '.sdlc/binding.json': '{"schema":"x"}\n' }, 'bind without repositoryId');
    await expect(repositoryIdentity(noId)).rejects.toThrow(/\.sdlc\/binding\.json.*master/u);
    const notJson = await createRepository(parent, 'not-json');
    await commitFiles(notJson, { '.sdlc/binding.json': 'not json' }, 'bind with garbage');
    await expect(repositoryIdentity(notJson)).rejects.toThrow(/\.sdlc\/binding\.json.*master/u);
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-IDENTITY-FALLBACKS
  it('WI-0281-10000000_TC-IDENTITY-FALLBACKS falls back to the normalized origin, then to the root path, and never reads the legacy pin as a binding', async () => {
    const sandbox = await temporaryDirectory('sdlc-identity-fallbacks-');
    const scp = await createRepository(join(sandbox, 'one'), 'llm', { origin: 'git@example.invalid:owner/llm.git' });
    const https = await createRepository(join(sandbox, 'two'), 'llm', { origin: 'https://example.invalid/owner/llm' });
    await commitFiles(https, { '.sdlc/version.json': '{"version":"1.4.0"}\n' }, 'legacy pin');
    const remote = hash32('example.invalid/owner/llm');
    expect(await repositoryIdentity(scp)).toEqual({ id: remote, source: 'remote', root: scp, slug: 'llm' });
    expect(await repositoryIdentity(https)).toEqual({ id: remote, source: 'remote', root: https, slug: 'llm' });

    const first = await createRepository(join(sandbox, 'three'), 'llm');
    const second = await createRepository(join(sandbox, 'four'), 'llm');
    const firstIdentity = await repositoryIdentity(first);
    const secondIdentity = await repositoryIdentity(second);
    expect(firstIdentity).toEqual({ id: hash32(first), source: 'path', root: first, slug: 'llm' });
    expect(secondIdentity).toEqual({ id: hash32(second), source: 'path', root: second, slug: 'llm' });
    expect(firstIdentity.id).not.toBe(secondIdentity.id);

    const missing = join(sandbox, 'does-not-exist');
    expect(await repositoryIdentity(missing)).toEqual({ id: hash32(missing), source: 'path', root: missing, slug: 'does-not-exist' });
    const outside = await temporaryDirectory('sdlc-identity-outside-');
    expect(await repositoryIdentity(outside)).toEqual({ id: hash32(outside), source: 'path', root: outside, slug: basename(outside) });
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-IDENTITY-WORKTREE
  it('WI-0281-10000000_TC-IDENTITY-WORKTREE resolves a linked worktree on a branch without the binding to its main checkout and registers that root', async () => {
    const sandbox = await temporaryDirectory('sdlc-identity-worktree-');
    const id = 'cccccccccccccccccccccccccccccccc';
    const main = await createRepository(sandbox, 'main-checkout');
    await commitFiles(main, bindingFile(id), 'bind');
    const worktree = join(sandbox, 'another-name');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'older', worktree, 'HEAD~1']);
    expect(await git(worktree, ['ls-files', '.sdlc/binding.json'])).toBe('');

    const expected = { id, source: 'binding', root: main, slug: 'main-checkout' };
    expect(await repositoryIdentity(main)).toEqual(expected);
    expect(await repositoryIdentity(worktree)).toEqual(expected);

    const home = await temporaryDirectory('sdlc-identity-worktree-home-');
    const run = await runInstaller(worktree, home);
    expect(run.code, run.stderr).toBe(0);
    expect(installerReport(run).registry).toEqual({ path: registryFile(home), id, root: main, status: 'registered' });
    expect(await readRegistryRoots(home)).toEqual({ [id]: [main] });
    expect(await readRegistryText(home)).not.toContain(worktree);
  });
});

describe('WI-0281 registry registration by scripts/install.mjs', { timeout: 180_000 }, () => {
  // SDLC-TEST-CASE: WI-0281-10000000_TC-INSTALL-REGISTERS
  it('WI-0281-10000000_TC-INSTALL-REGISTERS registers the repository under its identity, changes nothing on a rerun, follows an identity change and refuses an invalid committed binding', async () => {
    const sandbox = await temporaryDirectory('sdlc-install-registers-');
    const home = await temporaryDirectory('sdlc-install-registers-home-');
    const withOrigin = await createRepository(join(sandbox, 'one'), 'with-origin', { origin: 'https://example.invalid/owner/one.git' });
    const withoutOrigin = await createRepository(join(sandbox, 'two'), 'without-origin');

    const first = await runInstaller(withOrigin, home);
    expect(first.code, first.stderr).toBe(0);
    const originId = hash32('example.invalid/owner/one');
    expect(await repositoryIdentity(withOrigin)).toEqual(expect.objectContaining({ id: originId }));
    expect(installerReport(first).registry).toEqual({ path: registryFile(home), id: originId, root: withOrigin, status: 'registered' });
    expect(await sdlcEntries(home)).toEqual(['registry.json']);
    expect(await readRegistryRoots(home)).toEqual({ [originId]: [withOrigin] });
    await expectRegistryValid(home);
    const bytes = await readRegistryText(home);

    const again = await runInstaller(withOrigin, home);
    expect(again.code, again.stderr).toBe(0);
    expect(installerReport(again).registry.status).toBe('present');
    expect(await readRegistryText(home)).toBe(bytes);

    const second = await runInstaller(withoutOrigin, home);
    expect(second.code, second.stderr).toBe(0);
    const pathId = hash32(withoutOrigin);
    expect(await readRegistryRoots(home)).toEqual({ [originId]: [withOrigin], [pathId]: [withoutOrigin] });

    const committed = 'dddddddddddddddddddddddddddddddd';
    await commitFiles(withOrigin, bindingFile(committed), 'bind');
    const rebound = await runInstaller(withOrigin, home);
    expect(rebound.code, rebound.stderr).toBe(0);
    expect(installerReport(rebound).registry).toEqual({ path: registryFile(home), id: committed, root: withOrigin, status: 'registered' });
    expect(await readRegistryRoots(home)).toEqual({ [committed]: [withOrigin], [pathId]: [withoutOrigin] });
    await expectRegistryValid(home);

    await commitFiles(withoutOrigin, { '.sdlc/binding.json': '{"schema":"x"}\n' }, 'bind without repositoryId');
    const before = await readRegistryText(home);
    const refused = await runInstaller(withoutOrigin, home);
    expect(refused.code).not.toBe(0);
    const lines = refused.stderr.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('.sdlc/binding.json');
    expect(lines[0]).toContain('master');
    expect(await readRegistryText(home)).toBe(before);
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-SAME-NAME-CLONES
  it('WI-0281-10000000_TC-SAME-NAME-CLONES keeps same-named repositories and clones registered and reports an ambiguous --repository name without running the command', async () => {
    const sandbox = await temporaryDirectory('sdlc-same-name-');
    const home = await temporaryDirectory('sdlc-same-name-home-');
    const origin = 'https://example.invalid/owner/llm.git';
    const unrelatedOne = await createRepository(join(sandbox, 'p1'), 'llm', { requestId: 'WI-0011' });
    const unrelatedTwo = await createRepository(join(sandbox, 'p2'), 'llm', { requestId: 'WI-0012' });
    const cloneOne = await createRepository(join(sandbox, 'p3'), 'llm', { origin, requestId: 'WI-0021' });
    const cloneTwo = await createRepository(join(sandbox, 'p4'), 'llm', { origin, requestId: 'WI-0022' });
    const cloneCopy = await createRepository(join(sandbox, 'p5'), 'llm-copy', { origin, requestId: 'WI-0023' });
    const caller = await createRepository(join(sandbox, 'p6'), 'caller', { requestId: 'WI-0099' });
    const all = [unrelatedOne, unrelatedTwo, cloneOne, cloneTwo, cloneCopy, caller];
    for (const root of all.slice(0, 5)) {
      const run = await runInstaller(root, home);
      expect(run.code, run.stderr).toBe(0);
    }

    const cloneId = hash32('example.invalid/owner/llm');
    const idOne = hash32(unrelatedOne);
    const idTwo = hash32(unrelatedTwo);
    expect(await readRegistryRoots(home)).toEqual({ [idOne]: [unrelatedOne], [idTwo]: [unrelatedTwo], [cloneId]: [cloneOne, cloneTwo, cloneCopy] });
    await expectRegistryValid(home);

    const tipsBefore = await Promise.all(all.map(branchTips));
    const ambiguous = await runMain(['--repository', 'llm', 'work-item', 'new', '--title', 'T', '--authored-by', 'a', '--from-repository', 'r'], caller, home);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stdout).toBe('');
    expect(ambiguous.stderr.split('\n')).toHaveLength(1);
    expect(ambiguous.stderr).toContain('"llm"');
    for (const [id, root] of [[idOne, unrelatedOne], [idTwo, unrelatedTwo], [cloneId, cloneOne], [cloneId, cloneTwo]] as const) {
      expect(ambiguous.stderr).toContain(`${id} ${root}`);
    }
    expect(ambiguous.stderr).not.toContain(cloneCopy);

    const copy = await runMain(['--repository', 'llm-copy', 'work-item', 'list', '--json'], caller, home);
    expect(copy.code, copy.stderr).toBe(0);
    expect(workItemIds(copy.stdout)).toEqual(['WI-0023']);
    const unrelated = await runMain(['--repository', idTwo, 'work-item', 'list', '--json'], caller, home);
    expect(unrelated.code, unrelated.stderr).toBe(0);
    expect(workItemIds(unrelated.stdout)).toEqual(['WI-0012']);
    const clones = await runMain(['--repository', cloneId, 'work-item', 'list', '--json'], caller, home);
    expect(clones.code).toBe(1);
    expect(clones.stdout).toBe('');
    expect(clones.stderr.split('\n')).toHaveLength(1);
    for (const root of [cloneOne, cloneTwo, cloneCopy]) expect(clones.stderr).toContain(root);
    expect(await Promise.all(all.map(branchTips))).toEqual(tipsBefore);
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-INSTALL-MIGRATES
  it('WI-0281-10000000_TC-INSTALL-MIGRATES migrates the repositories map once, keeps other configuration and refuses an invalid file without changing any', async () => {
    const sandbox = await temporaryDirectory('sdlc-install-migrates-');
    const home = await temporaryDirectory('sdlc-install-migrates-home-');
    const first = await createRepository(join(sandbox, 'a'), 'first');
    const worktree = join(sandbox, 'a', 'first-worktree');
    await git(first, ['worktree', 'add', '--quiet', '-b', 'side', worktree]);
    const gone = join(sandbox, 'removed', 'repository');
    const third = await createRepository(join(sandbox, 'c'), 'third');
    await writeLegacyConfig(home, { first, worktree, gone }, { schemaRegistryRoot: sandbox, custom: { kept: true } });
    const run = await runInstaller(third, home);
    expect(run.code, run.stderr).toBe(0);
    expect(await readRegistryRoots(home)).toEqual({ [hash32(first)]: [first], [hash32(gone)]: [gone], [hash32(third)]: [third] });
    await expectRegistryValid(home);
    const config = JSON.parse(await readFile(join(home, '.sdlc', 'config.json'), 'utf8')) as Record<string, unknown>;
    expect(config).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', schemaRegistryRoot: sandbox, custom: { kept: true } });

    const registryBytes = await readRegistryText(home);
    const configBytes = await readFile(join(home, '.sdlc', 'config.json'), 'utf8');
    const second = await runInstaller(third, home);
    expect(second.code, second.stderr).toBe(0);
    expect(await readRegistryText(home)).toBe(registryBytes);
    expect(await readFile(join(home, '.sdlc', 'config.json'), 'utf8')).toBe(configBytes);

    const refusals: Array<{ name: string; setup: (directory: string) => Promise<void>; file: string }> = [
      { name: 'registry that is not JSON', file: 'registry.json', setup: async (directory) => { await writeFileIn(directory, '.sdlc/registry.json', 'not json'); } },
      {
        name: 'registry with an unknown property',
        file: 'registry.json',
        setup: async (directory) => { await writeFileIn(directory, '.sdlc/registry.json', `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/registry/v1', repositories: {}, extra: 1 })}\n`); },
      },
      { name: 'config.json that is not JSON', file: 'config.json', setup: async (directory) => { await writeFileIn(directory, '.sdlc/config.json', '{ not json'); } },
    ];
    for (const refusal of refusals) {
      const refusedHome = await temporaryDirectory('sdlc-install-migrates-refused-');
      await writeLegacyConfig(refusedHome, { first });
      await refusal.setup(refusedHome);
      const before = await Promise.all(['registry.json', 'config.json'].map((name) => readFile(join(refusedHome, '.sdlc', name), 'utf8').catch(() => null)));
      const refused = await runInstaller(third, refusedHome);
      expect(refused.code, refusal.name).not.toBe(0);
      const lines = refused.stderr.trim().split('\n');
      expect(lines, refusal.name).toHaveLength(1);
      expect(lines[0], refusal.name).toContain(join(refusedHome, '.sdlc', refusal.file));
      const after = await Promise.all(['registry.json', 'config.json'].map((name) => readFile(join(refusedHome, '.sdlc', name), 'utf8').catch(() => null)));
      expect(after, refusal.name).toEqual(before);
    }
  });
});

describe('WI-0281 registry readers', { timeout: 180_000 }, () => {
  /** B (origin example.invalid/owner/b) with WI-0002 of the given status on master, and A with a planned WI-0001 that depends on it. */
  async function dependencyRepositories(status: string): Promise<{ a: string; b: string; reference: string; idOfB: string }> {
    const sandbox = await temporaryDirectory('sdlc-registry-dependencies-');
    const b = await createRepository(join(sandbox, 'b'), 'repository-b', { origin: 'https://example.invalid/owner/b.git', workItems: { 'WI-0002': { status } } });
    const reference = globalReference('example.invalid/owner/b', 'WI-0002');
    const a = await createRepository(join(sandbox, 'a'), 'repository-a', { workItems: { 'WI-0001': { status: 'planned', dependsOn: [reference] } } });
    return { a, b, reference, idOfB: hash32('example.invalid/owner/b') };
  }

  interface DependencyResults {
    readonly validate: { category: string; resolved: boolean } | undefined;
    readonly next: { selected: string | undefined; reasons: string[] };
    readonly dispatch: { stage: string | undefined; reason: string | undefined };
  }

  async function dependencyResults(a: string, home: string): Promise<DependencyResults> {
    const validate = await runMain(['work-item', 'validate', '--work-item', 'WI-0001', '--json'], a, home);
    const report = JSON.parse(validate.stdout) as { references?: Array<{ path: string; category: string; resolved: boolean }> };
    const reference = report.references?.find((candidate) => candidate.path === '$.dependsOn[0]');
    const next = await runMain(['work-item', 'next', '--json'], a, home);
    const selection = JSON.parse(next.stdout) as { workItem: { workItemId: string } | null; skipped: Array<{ blockedBy: Array<{ reason: string }> }> };
    const dispatch = await runMain(['work-item', 'dispatch', '--json'], a, home);
    const item = (JSON.parse(dispatch.stdout) as { items: Array<{ workItemId: string; stage: string; reason: string }> }).items.find((candidate) => candidate.workItemId === 'WI-0001');
    return {
      validate: reference === undefined ? undefined : { category: reference.category, resolved: reference.resolved },
      next: { selected: selection.workItem?.workItemId, reasons: selection.skipped.flatMap((entry) => entry.blockedBy.map((blocker) => blocker.reason)) },
      dispatch: { stage: item?.stage, reason: item?.reason },
    };
  }

  // SDLC-TEST-CASE: WI-0281-10000000_TC-REGISTRY-DEPENDENCIES
  it('WI-0281-10000000_TC-REGISTRY-DEPENDENCIES reads the registry for validate, next and dispatch, and ignores the configuration map while the registry exists', async () => {
    const complete = await dependencyRepositories('complete');
    const home = await temporaryDirectory('sdlc-registry-dependencies-home-');
    await writeRegistry(home, { [complete.idOfB]: [complete.b] });
    const satisfied = await dependencyResults(complete.a, home);
    expect(satisfied.validate).toEqual({ category: 'target', resolved: true });
    expect(satisfied.next.selected).toBe('WI-0001');
    expect(satisfied.dispatch.stage).toBe('implement');

    const active = await dependencyRepositories('active');
    const blockedHome = await temporaryDirectory('sdlc-registry-dependencies-home-');
    await writeRegistry(blockedHome, { [active.idOfB]: [active.b] });
    const blocked = await dependencyResults(active.a, blockedHome);
    expect(blocked.validate).toEqual({ category: 'target', resolved: true });
    expect(blocked.next.selected).toBeUndefined();
    expect(blocked.next.reasons).toEqual(['incomplete']);
    expect(blocked.dispatch.stage).toBe('blocked');

    // The registry names another repository only; the configuration map naming B is not read.
    const other = await createRepository(await temporaryDirectory('sdlc-registry-dependencies-other-'), 'other');
    const unnamedHome = await temporaryDirectory('sdlc-registry-dependencies-home-');
    await writeRegistry(unnamedHome, { [hash32(other)]: [other] });
    await writeLegacyConfig(unnamedHome, { b: complete.b });
    const unavailable = await dependencyResults(complete.a, unnamedHome);
    expect(unavailable.validate).toEqual({ category: 'pending', resolved: false });
    expect(unavailable.next.selected).toBeUndefined();
    expect(unavailable.next.reasons).toEqual(['unavailable']);
    expect(unavailable.dispatch.stage).toBe('blocked');
    expect(unavailable.dispatch.reason).toContain('repository unavailable');
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-LEGACY-CONFIG-READ
  it('WI-0281-10000000_TC-LEGACY-CONFIG-READ reads the configuration map unchanged while no registry exists and neither creates the registry nor rewrites the configuration', async () => {
    const sandbox = await temporaryDirectory('sdlc-legacy-config-');
    const home = await temporaryDirectory('sdlc-legacy-config-home-');
    const main = await createRepository(join(sandbox, 'm'), 'main-checkout', { requestId: 'WI-0030' });
    const worktree = join(sandbox, 'm', 'side-worktree');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'side', worktree]);
    await commitFiles(worktree, { '.docs/work-items/WI-0031/work-item-request.md': '---\ntitle: Side\npriority: medium\n---\n\nSide.\n' }, 'side work item');
    const caller = await createRepository(join(sandbox, 'x'), 'caller', { requestId: 'WI-0099' });
    const dependency = await dependencyRepositoriesIn(sandbox);
    await writeLegacyConfig(home, { 'main-name': main, 'worktree-name': worktree, b: dependency.b });
    const configBefore = await readFile(join(home, '.sdlc', 'config.json'), 'utf8');

    const fromMain = await runMain(['--repository', 'main-name', 'work-item', 'list', '--json'], caller, home);
    expect(fromMain.code, fromMain.stderr).toBe(0);
    expect(workItemIds(fromMain.stdout)).toEqual(['WI-0030']);
    const fromWorktree = await runMain(['--repository', 'worktree-name', 'work-item', 'list', '--json'], caller, home);
    expect(fromWorktree.code, fromWorktree.stderr).toBe(0);
    expect(workItemIds(fromWorktree.stdout).sort()).toEqual(['WI-0030', 'WI-0031']);

    const listed = await runMain(['repository', 'list', '--json'], caller, home);
    expect(listed.code, listed.stderr).toBe(0);
    const listing = JSON.parse(listed.stdout) as { legacy: boolean; repositories: Array<{ root: string }> };
    expect(listing.legacy).toBe(true);
    expect(listing.repositories.map((repository) => repository.root).sort()).toEqual([main, worktree, dependency.b].sort());

    const validated = await runMain(['work-item', 'validate', '--work-item', 'WI-0001', '--json'], dependency.a, home);
    const report = JSON.parse(validated.stdout) as { references?: Array<{ path: string; category: string; resolved: boolean }> };
    expect(report.references?.find((reference) => reference.path === '$.dependsOn[0]')).toEqual(expect.objectContaining({ category: 'target', resolved: true }));

    expect(await sdlcEntries(home)).toEqual(['config.json']);
    expect(await readFile(join(home, '.sdlc', 'config.json'), 'utf8')).toBe(configBefore);
  });

  /** The dependency repositories of {@link dependencyRepositories} with a complete WI-0002, below `sandbox`. */
  async function dependencyRepositoriesIn(sandbox: string): Promise<{ a: string; b: string }> {
    const b = await createRepository(join(sandbox, 'dep-b'), 'repository-b', { origin: 'https://example.invalid/owner/b.git', workItems: { 'WI-0002': { status: 'complete' } } });
    const a = await createRepository(join(sandbox, 'dep-a'), 'repository-a', {
      workItems: { 'WI-0001': { status: 'planned', dependsOn: [globalReference('example.invalid/owner/b', 'WI-0002')] } },
    });
    return { a, b };
  }

  // SDLC-TEST-CASE: WI-0281-10000000_TC-REPOSITORY-SELECT
  it('WI-0281-10000000_TC-REPOSITORY-SELECT selects by directory name or id through the registry only and refuses an unknown, missing or removed name without running a command', async () => {
    const sandbox = await temporaryDirectory('sdlc-repository-select-');
    const home = await temporaryDirectory('sdlc-repository-select-home-');
    const a = await createRepository(join(sandbox, 'x'), 'registered-a', { requestId: 'WI-0001' });
    const b = await createRepository(join(sandbox, 'y'), 'caller-b', { requestId: 'WI-0007' });
    const idOfA = hash32(a);
    await writeRegistry(home, { [idOfA]: [a] });
    await writeLegacyConfig(home, { unregistered: b });

    const byName = await runMain(['--repository', 'registered-a', 'work-item', 'list', '--json'], b, home);
    expect(byName.code, byName.stderr).toBe(0);
    expect(workItemIds(byName.stdout)).toEqual(['WI-0001']);
    const byId = await runMain(['--repository', idOfA, 'work-item', 'list', '--json'], b, home);
    expect(byId.code, byId.stderr).toBe(0);
    expect(workItemIds(byId.stdout)).toEqual(['WI-0001']);

    const unregistered = await runMain(['--repository', 'unregistered', 'work-item', 'list'], b, home);
    expect(unregistered.code).toBe(1);
    expect(unregistered.stdout).toBe('');
    expect(unregistered.stderr.split('\n')).toHaveLength(1);
    expect(unregistered.stderr).toContain('"unregistered"');
    expect(unregistered.stderr).toContain(registryFile(home));

    const bare = await runMain(['--repository'], b, home);
    expect(bare.code).toBe(1);
    expect(bare.stdout).toBe('');
    expect(bare.stderr.split('\n')).toHaveLength(1);
    expect(bare.stderr).toContain('--repository');

    await rm(a, { recursive: true, force: true });
    const removed = await runMain(['--repository', 'registered-a', 'work-item', 'list'], b, home);
    expect(removed.code).toBe(1);
    expect(removed.stdout).toBe('');
    expect(removed.stderr.split('\n')).toHaveLength(1);
    expect(removed.stderr).toContain(a);
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-REPOSITORY-LIST
  it('WI-0281-10000000_TC-REPOSITORY-LIST lists every registered root in order, writes nothing, and fails with one line for an invalid registry or an unknown option', async () => {
    const home = await temporaryDirectory('sdlc-repository-list-home-');
    const cwd = await temporaryDirectory('sdlc-repository-list-cwd-');
    const idLow = '11111111111111111111111111111111';
    const idHigh = '99999999999999999999999999999999';
    const idCopy = '55555555555555555555555555555555';
    await writeRegistry(home, {
      [idHigh]: ['/srv/b/llm'],
      [idCopy]: ['/srv/d/llm', '/srv/c/llm', '/srv/e/llm-copy'],
      [idLow]: ['/srv/a/alpha', '/srv/f/llm'],
    });
    const bytes = await readRegistryText(home);
    const expected = [
      { id: idLow, slug: 'alpha', root: '/srv/a/alpha' },
      { id: idLow, slug: 'llm', root: '/srv/f/llm' },
      { id: idCopy, slug: 'llm', root: '/srv/d/llm' },
      { id: idCopy, slug: 'llm', root: '/srv/c/llm' },
      { id: idHigh, slug: 'llm', root: '/srv/b/llm' },
      { id: idCopy, slug: 'llm-copy', root: '/srv/e/llm-copy' },
    ];

    const human = await runMain(['repository', 'list'], cwd, home);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout.split('\n')).toEqual(expected.map((entry) => `${entry.slug}  ${entry.id}  ${entry.root}`));
    const json = await runMain(['repository', 'list', '--json'], cwd, home);
    expect(json.code, json.stderr).toBe(0);
    const response = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(response).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/cli-repository-list/v1', path: registryFile(home), legacy: false, repositories: expected });
    expect(await validateAgainstSchema(LIST_SCHEMA_PATH, response)).toEqual([]);
    expect(await readRegistryText(home)).toBe(bytes);
    expect(await sdlcEntries(home)).toEqual(['registry.json']);

    const emptyHome = await temporaryDirectory('sdlc-repository-list-empty-');
    const emptyHuman = await runMain(['repository', 'list'], cwd, emptyHome);
    expect(emptyHuman).toEqual({ code: 0, stdout: 'No repositories registered.', stderr: '' });
    const emptyJson = await runMain(['repository', 'list', '--json'], cwd, emptyHome);
    expect(JSON.parse(emptyJson.stdout)).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/cli-repository-list/v1', path: registryFile(emptyHome), legacy: false, repositories: [] });
    expect(await sdlcEntries(emptyHome)).toEqual([]);

    for (const [name, content] of [['not JSON', 'not json'], ['breaks sdlc-registry/v1', JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/registry/v1', repositories: { short: { roots: ['/x'] } } })]] as const) {
      const invalidHome = await temporaryDirectory('sdlc-repository-list-invalid-');
      await writeFileIn(invalidHome, '.sdlc/registry.json', `${content}\n`);
      for (const args of [['repository', 'list'], ['repository', 'list', '--json']]) {
        const run = await runMain(args, cwd, invalidHome);
        expect(run.code, `${name} ${args.join(' ')}`).toBe(1);
        expect(run.stdout).toBe('');
        expect(run.stderr.split('\n'), name).toHaveLength(1);
        expect(run.stderr, name).toContain(registryFile(invalidHome));
        expect(run.stderr).not.toMatch(/\n\s+at /u);
      }
    }
    const unknown = await runMain(['repository', 'list', '--bogus'], cwd, home);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('--bogus');
  });
});
