import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  cleanupWorlds, commitCount, createCheckout, createConsumer, createWorld, environment, filesContaining, git, install, mode, packageRoot, parseReport, readJson, run,
  snapshotHome, snapshotRepository, type Checkout, type InstallReport,
} from '../support/installer.js';

// Tests of WI-0287: the default run of scripts/install.mjs (global step, per-repository steps, rerun, the sdlc repository itself).

const REPORT_SCHEMA = 'sdlc-install-report/v1/sdlc-install-report.schema.json';
const SOURCE_SCHEMA = 'sdlc-bundle-source/v1/sdlc-bundle-source.schema.json';
const CURRENT_SCHEMA = 'sdlc-current/v1/sdlc-current.schema.json';

let checkout: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  checkout = await createCheckout(world, '1.0.0', { origin: 'https://example.invalid/owner/sdlc.git', tag: 'v1.0.0' });
}, 120_000);

afterAll(cleanupWorlds, 120_000);

describe('WI-0287 the default installer run', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0287-10000000_TC-GLOBAL-STEP
  it('WI-0287-10000000_TC-GLOBAL-STEP installs the bundle, the shim, init.mjs, current.json and the source record from a clean HOME', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    const result = await install(world, checkout, { cwd: consumer });
    expect(result.code, result.stderr).toBe(0);
    const report = parseReport(result);
    expect(await validateAgainstSchema(REPORT_SCHEMA, report)).toEqual([]);
    const id = report.bundle!.id;
    const sdlcHome = join(world.home, '.sdlc');
    const head = await git(world, checkout.source, ['rev-parse', 'HEAD']);
    const tree = await git(world, checkout.source, ['rev-parse', 'HEAD^{tree}']);

    const manifest = await readJson<{ id: string; sourceCommit: string }>(join(sdlcHome, id, 'bundle.json'));
    expect(manifest.sourceCommit).toBe(head);
    const planner = await readFile(join(sdlcHome, id, '.claude', 'agents', 'sdlc-planner.md'), 'utf8');
    expect(planner).toContain(join(sdlcHome, id));
    const shimBytes = await readFile(join(sdlcHome, id, 'scripts', 'sdlc-shim.mjs'));
    expect(await readFile(join(sdlcHome, 'bin', 'sdlc.mjs'))).toEqual(shimBytes);
    expect((await mode(join(sdlcHome, 'bin', 'sdlc.mjs'))) & 0o111).not.toBe(0);
    expect((await stat(join(sdlcHome, 'bin', 'sdlc'))).mode & 0o111).not.toBe(0);
    expect(await readFile(join(sdlcHome, 'bin', 'init.mjs'))).toEqual(await readFile(join(sdlcHome, id, 'scripts', 'init.mjs')));

    const env = environment(world);
    const viaMjs = await run(process.execPath, [join(sdlcHome, 'bin', 'sdlc.mjs'), 'version', '--json'], consumer, env);
    const viaLink = await run(join(sdlcHome, 'bin', 'sdlc'), ['version', '--json'], consumer, env);
    expect(viaLink.code, viaLink.stderr).toBe(0);
    expect(viaLink.stdout).toBe(viaMjs.stdout);

    const current = await readJson<{ id: string }>(join(sdlcHome, 'current.json'));
    expect(await validateAgainstSchema(CURRENT_SCHEMA, current)).toEqual([]);
    expect(current.id).toBe(id);
    const record = await readJson<{ id: string; source: { commit: string; tree: string; tag: string | null; url?: string } }>(join(sdlcHome, 'sources', `${id}.json`));
    expect(await validateAgainstSchema(SOURCE_SCHEMA, record)).toEqual([]);
    expect(record.source).toMatchObject({ commit: head, tree, tag: 'v1.0.0', url: 'https://example.invalid/owner/sdlc.git' });

    expect((await readdir(world.home)).sort()).toEqual(['.sdlc']);
    expect(await filesContaining(world.home, checkout.source, [`.sdlc/${id}`])).toEqual([]);
    const hooks = join(consumer, '.git', 'hooks');
    expect(await filesContaining(hooks, checkout.source)).toEqual([]);
    expect(await filesContaining(join(consumer, '.git', 'info'), checkout.source)).toEqual([]);
    expect(await readdir(world.tmp)).toEqual([]);
    expect(await realpath(join(sdlcHome, 'bin', 'sdlc'))).toBe(join(sdlcHome, 'bin', 'sdlc.mjs'));
    expect((await lstat(join(sdlcHome, 'bin', 'sdlc'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(sdlcHome, 'bin', 'sdlc'))).toBe('sdlc.mjs');
    expect(await commitCount(world, consumer)).toBe(1);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-GLOBAL-RERUN
  it('WI-0287-10000000_TC-GLOBAL-RERUN changes nothing on a rerun, keeps another current.json, honors SDLC_HOME and links the skill to the bundle', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    const first = await install(world, checkout, { cwd: consumer });
    expect(first.code, first.stderr).toBe(0);
    const id = parseReport(first).bundle!.id;
    const before = await snapshotHome(world, ['.sdlc/registry.json']);
    const second = await install(world, checkout, { cwd: consumer });
    expect(second.code, second.stderr).toBe(0);
    const report = parseReport(second);
    expect([report.bundle!.status, report.source!.status, report.shim!.status, report.init!.status, report.current!.status]).toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged', 'present']);
    expect(await snapshotHome(world, ['.sdlc/registry.json'])).toEqual(before);

    // current.json names the first bundle; installing a second bundle from another checkout keeps its bytes.
    const other = await createCheckout(world, '2.0.0');
    const currentBytes = await readFile(join(world.home, '.sdlc', 'current.json'));
    const third = await install(world, other, { cwd: consumer });
    expect(third.code, third.stderr).toBe(0);
    expect(parseReport(third).bundle!.id).not.toBe(id);
    expect(await readFile(join(world.home, '.sdlc', 'current.json'))).toEqual(currentBytes);
    expect((await readJson<{ id: string }>(join(world.home, '.sdlc', 'current.json'))).id).toBe(id);

    // SDLC_HOME names another directory; --skill links the SKILL.md of the bundle.
    const second_world = await createWorld();
    const repository = await createConsumer(second_world, 'consumer');
    const custom = join(second_world.parent, 'custom-sdlc');
    const skillDirectory = join(second_world.parent, 'skills', 'sdlc');
    const fourth = await install(second_world, checkout, { cwd: repository, args: ['--skill', skillDirectory], extraEnvironment: { SDLC_HOME: custom } });
    expect(fourth.code, fourth.stderr).toBe(0);
    const customId = parseReport(fourth).bundle!.id;
    for (const path of [join(customId, 'bundle.json'), join('bin', 'sdlc.mjs'), join('bin', 'init.mjs'), join('sources', `${customId}.json`), 'current.json']) expect(existsSync(join(custom, path)), path).toBe(true);
    expect(await readdir(join(second_world.home, '.sdlc'))).toEqual(['registry.json']);
    const link = join(skillDirectory, 'SKILL.md');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(join(custom, customId, 'SKILL.md'));
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-PER-REPOSITORY
  it('WI-0287-10000000_TC-PER-REPOSITORY registers the repository, installs the hooks and the exclude rule once and commits nothing', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer');
    await git(world, consumer, ['checkout', '--quiet', '-b', 'feature']);
    await writeFile(join(consumer, 'staged.txt'), 'staged\n');
    await git(world, consumer, ['add', '--', 'staged.txt']);
    await writeFile(join(consumer, 'README.md'), 'changed readme\n');
    await writeFile(join(consumer, 'untracked.txt'), 'untracked\n');
    const worktree = join(world.parent, 'consumer-worktree');
    await git(world, consumer, ['worktree', 'add', '--quiet', '-b', 'other', worktree]);
    const before = await snapshotRepository(world, consumer);
    const commitsBefore = await commitCount(world, consumer);

    const first = await install(world, checkout, { cwd: consumer });
    expect(first.code, first.stderr).toBe(0);
    const report = parseReport(first);
    const hooks = join(consumer, '.git', 'hooks');
    for (const name of ['pre-commit', 'pre-push', 'post-merge', 'post-checkout']) {
      const text = await readFile(join(hooks, name), 'utf8');
      expect(text, name).toContain('# >>> sdlc managed hook >>>');
      expect(text, name).toContain(`bin/sdlc.mjs" hook ${name}`);
    }
    const registry = await readJson<{ repositories: Record<string, { roots: string[] }> }>(join(world.home, '.sdlc', 'registry.json'));
    expect(registry.repositories[report.registry.id]?.roots).toEqual([consumer]);

    const second = await install(world, checkout, { cwd: worktree });
    expect(second.code, second.stderr).toBe(0);
    const exclude = await readFile(join(consumer, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((line) => line === '.claude/.scratch/')).toHaveLength(1);

    const after = await snapshotRepository(world, consumer);
    const { ['SDLC-NOTICE.md']: notice, ...files } = (after as { files: Record<string, string> }).files;
    expect(notice).toBeDefined();
    expect(await git(world, consumer, ['status', '--porcelain', '--', 'SDLC-NOTICE.md'])).toBe('?? SDLC-NOTICE.md');
    Object.assign(after, { files, status: (after as { status: string }).status.replace('?? SDLC-NOTICE.md\n', '') });
    expect({ ...after, hooks: {}, exclude: null }).toEqual({ ...before, hooks: {}, exclude: null });
    expect(existsSync(join(consumer, '.gitignore'))).toBe(false);
    expect(await commitCount(world, consumer)).toBe(commitsBefore);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-SELF
  it('WI-0287-10000000_TC-SELF commits nothing in the sdlc repository itself, writes no .sdlc path there and installs its 28 hooks', async () => {
    const world = await createWorld();
    const self = await createCheckout(world, '1.0.0');
    // The hooks of the sdlc repository itself need dist/ and a runnable bin/cli.js, which a fixture checkout lacks.
    await symlink(join(packageRoot, 'dist'), join(self.source, 'dist'));
    await symlink(join(packageRoot, 'node_modules'), join(self.source, 'node_modules'));
    const linked = join(world.parent, 'self-worktree');
    await git(world, self.source, ['worktree', 'add', '--quiet', '-b', 'other', linked]);
    const refs = await git(world, self.source, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const tracked = await git(world, self.source, ['ls-files', '.sdlc']);

    for (const cwd of [self.source, linked]) {
      const result = await install(world, self, { cwd });
      expect(result.code, result.stderr).toBe(0);
      expect(parseReport(result).binding.status).toBe('self');
      expect(await git(world, self.source, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refs);
      expect(await git(world, self.source, ['ls-files', '.sdlc'])).toBe(tracked);
      expect(await readdir(join(self.source, '.sdlc'))).toEqual(['config.json']);
    }
    const hooks = join(self.source, '.git', 'hooks');
    const managed: string[] = [];
    for (const name of await readdir(hooks)) {
      const text = await readFile(join(hooks, name), 'utf8');
      if (text.includes('# >>> sdlc managed hook >>>')) managed.push(name);
      const dispatches = text.includes(`${join(self.source, 'scripts', 'git_hooks.mjs')}" dispatch`);
      expect(dispatches, name).toBe(['pre-commit', 'pre-push', 'post-merge'].includes(name));
    }
    expect(managed).toHaveLength(28);
  });

  // SDLC-TEST-CASE: WI-0287-10000000_TC-HELP-AND-SCHEMAS
  it('WI-0287-10000000_TC-HELP-AND-SCHEMAS names every option in the help of the installer and init.mjs and closes the two schemas', async () => {
    const world = await createWorld();
    const consumer = await createConsumer(world, 'consumer', { legacy: true });
    const homeBefore = await snapshotHome(world);
    const repositoryBefore = await snapshotRepository(world, consumer);
    const installerHelp = await run(process.execPath, [join(checkout.source, 'scripts', 'install.mjs'), '--help'], consumer, environment(world));
    expect(installerHelp.code).toBe(0);
    for (const option of ['--bind', '--allow-downgrade', '--dry-run', '--link-source', '--hooks', '--skill', '--no-agents']) expect(installerHelp.stdout, option).toContain(option);
    const initHelp = await run(process.execPath, [join(checkout.source, 'scripts', 'init.mjs'), '--help'], consumer, environment(world));
    expect(initHelp.code).toBe(0);
    expect(initHelp.stdout).toContain('--remove');
    expect(initHelp.stdout).toContain('eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"');
    expect(await snapshotHome(world)).toEqual(homeBefore);
    expect(await snapshotRepository(world, consumer)).toEqual(repositoryBefore);

    const documents: InstallReport[] = [];
    const bound = await install(world, checkout, { cwd: consumer, args: ['--bind'] });
    expect(bound.code, bound.stderr).toBe(0);
    documents.push(parseReport(bound));
    const dry = await createConsumer(world, 'dry-consumer');
    const dryRun = await install(world, checkout, { cwd: dry, args: ['--dry-run'] });
    expect(dryRun.code, dryRun.stderr).toBe(0);
    documents.push(parseReport(dryRun));
    const legacy = await createConsumer(world, 'legacy-consumer');
    const linked = await install(world, checkout, { cwd: legacy, args: ['--link-source'] });
    expect(linked.code, linked.stderr).toBe(0);
    documents.push(parseReport(linked));
    documents.push(parseReport(await install(world, checkout, { cwd: dry })));
    const record = await readJson<Record<string, unknown>>(join(world.home, '.sdlc', 'sources', `${documents[0]!.bundle!.id}.json`));

    for (const document of documents) {
      expect(await validateAgainstSchema(REPORT_SCHEMA, document)).toEqual([]);
      expect((await validateAgainstSchema(REPORT_SCHEMA, { ...document, unknown: true })).length).toBeGreaterThan(0);
      expect((await validateAgainstSchema(REPORT_SCHEMA, { ...document, binding: { ...document.binding, unknown: true } })).length).toBeGreaterThan(0);
    }
    expect(await validateAgainstSchema(SOURCE_SCHEMA, record)).toEqual([]);
    expect((await validateAgainstSchema(SOURCE_SCHEMA, { ...record, unknown: true })).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(SOURCE_SCHEMA, { ...record, source: { ...(record.source as object), unknown: true } })).length).toBeGreaterThan(0);
  });
});
