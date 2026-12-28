import { afterAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { bindingFromManifest, parseBinding, readBinding, writeBinding, type RepositoryBinding } from '../../src/core/repository-binding.js';
import { temporaryDirectory, removeTemporaryDirectories } from '../support/build-bundle.js';
import {
  addWorktree, cleanupWorlds, createConsumer, createRunnableCheckout, createWorld, git, installShim, shimRun,
} from '../support/installer.js';

// WI-0367: the checkout form of `.sdlc/binding.json`. The library tests run in temporary directories; the others run the shim of
// this checkout in a temporary HOME against a fixture checkout with a build of its own (tests/support/installer.ts). Nothing reads the
// user's HOME, ~/.sdlc or ~/.claude, the network or the repository's .docs data.

const TIME_LIMIT_MS = 300_000;
const SCHEMA = 'sdlc-binding/v1/sdlc-binding.schema.json';
const BINDING = 'https://schemas.handschuh.dev/sdlc/binding/v1';
const ID = 'a'.repeat(32);

afterAll(async () => {
  await cleanupWorlds();
  await removeTemporaryDirectories();
}, TIME_LIMIT_MS);

function document(sdlc: unknown): Record<string, unknown> {
  return { schema: BINDING, repositoryId: ID, sdlc };
}

const manifest = { version: '1.2.3', hash: 'c'.repeat(64), id: '1.2.3-cccccccccccc', lockfileSha256: 'd'.repeat(64), node: '>=22' };
const source = { name: 'sdlc', commit: '0123456789abcdef0123456789abcdef01234567', tree: 'fedcba9876543210fedcba9876543210fedcba98', tag: null };

describe('WI-0367 the checkout form of the binding', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0367-10000000_TC-BINDING-FORMS
  it('WI-0367-10000000_TC-BINDING-FORMS the schema and the library accept the checkout forms and the bundle form and reject every other shape', async () => {
    const bundle = bindingFromManifest(manifest, { repositoryId: ID, source });
    const accepted: unknown[] = [
      document({ kind: 'checkout' }),
      document({ kind: 'checkout', directory: '../sdlc' }),
      document({ kind: 'checkout', directory: '~/src/sdlc' }),
      document({ kind: 'checkout', directory: '/opt/sdlc' }),
      bundle,
    ];
    for (const [index, value] of accepted.entries()) {
      expect(await validateAgainstSchema(SCHEMA, value), `accepted ${index}`).toEqual([]);
      expect(parseBinding(JSON.stringify(value), 'the binding'), `accepted ${index}`).toEqual(value);
    }

    const directory = await temporaryDirectory('sdlc-wi0367-forms-');
    const written = document({ kind: 'checkout', directory: '../sdlc' }) as unknown as RepositoryBinding;
    await writeBinding(directory, written);
    expect(await readBinding(directory)).toEqual({ status: 'bound', binding: written });
    await writeBinding(directory, bundle);
    const read = JSON.parse(await readFile(join(directory, '.sdlc', 'binding.json'), 'utf8')) as { sdlc: Record<string, unknown> };
    expect(Object.keys(read.sdlc)).toEqual(['version', 'hash', 'id', 'source', 'archives', 'lockfileSha256', 'node']);
    expect(await readFile(join(directory, '.sdlc', 'binding.json'), 'utf8')).toBe(`${JSON.stringify(bundle, null, 2)}\n`);

    const rejected: [string, unknown][] = [
      ['an empty directory', document({ kind: 'checkout', directory: '' })],
      ['a number as directory', document({ kind: 'checkout', directory: 7 })],
      ['another kind', document({ kind: 'bundle' })],
      ['a hash member', document({ kind: 'checkout', hash: 'c'.repeat(64) })],
      ['an unknown member', document({ kind: 'checkout', folder: '../sdlc' })],
      ['a bundle form with a kind', document({ ...bundle.sdlc, kind: 'checkout' })],
    ];
    for (const [name, value] of rejected) {
      expect((await validateAgainstSchema(SCHEMA, value)).length, name).toBeGreaterThan(0);
      expect(() => parseBinding(JSON.stringify(value), 'the binding'), name).toThrow();
      const target = await temporaryDirectory('sdlc-wi0367-rejected-');
      await expect(writeBinding(target, value as RepositoryBinding), name).rejects.toThrow();
      expect(await readdir(target), name).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-BINDING-EXTRA-FIELDS
  it('WI-0367-10000000_TC-BINDING-EXTRA-FIELDS a commit, tag or version beside kind checkout is refused with one line that names sdlc install', async () => {
    const world = await createWorld();
    await createRunnableCheckout(world);
    await installShim(world);
    const consumer = await createConsumer(world, 'consumer');
    const bound = await shimRun(world, consumer, ['bind', '--checkout', '../sdlc']);
    expect(bound.code, bound.stderr).toBe(0);
    expect((await shimRun(world, consumer, ['version'])).code).toBe(0);
    const path = join(consumer, '.sdlc', 'binding.json');
    const original = JSON.parse(await readFile(path, 'utf8')) as { sdlc: Record<string, unknown> };

    for (const [member, value] of [['commit', '0123456789abcdef0123456789abcdef01234567'], ['tag', 'v1.0.0'], ['version', '1.0.0']] as const) {
      const changed = { ...original, sdlc: { ...original.sdlc, [member]: value } };
      await mkdir(join(consumer, '.sdlc'), { recursive: true });
      const { writeFile } = await import('node:fs/promises');
      await writeFile(path, `${JSON.stringify(changed, null, 2)}\n`);
      for (const args of [['version'], ['work-item', 'list']]) {
        const result = await shimRun(world, consumer, args);
        expect(result.code, `${member} ${args.join(' ')}`).toBe(1);
        expect(result.stdout, member).toBe('');
        const lines = result.stderr.trimEnd().split('\n');
        expect(lines, member).toHaveLength(1);
        expect(lines[0], member).toContain(`sdlc.${member}`);
        expect(lines[0], member).toContain('sdlc install <version>');
      }
      let message = '';
      try {
        parseBinding(JSON.stringify(changed), path);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, member).toContain(`sdlc.${member}`);
      expect(message, member).toContain('sdlc install <version>');
    }
  });

  // SDLC-TEST-CASE: WI-0367-10000000_TC-PATH-FORMS
  it('WI-0367-10000000_TC-PATH-FORMS a relative, a home and an absolute directory resolve to the same checkout from every working tree', async () => {
    const world = await createWorld();
    const checkout = await createRunnableCheckout(world);
    const underHome = await createRunnableCheckout({ ...world, parent: world.home }, 'sdlc-home-copy');
    await installShim(world);
    const forms: [string, string, string][] = [
      ['relative', '../sdlc', checkout.source],
      ['home', '~/sdlc-home-copy', underHome.source],
      ['absolute', checkout.source, checkout.source],
    ];
    for (const [name, directory, expected] of forms) {
      const consumer = await createConsumer(world, `consumer-${name}`);
      const bound = await shimRun(world, consumer, ['bind', '--checkout', directory]);
      expect(bound.code, bound.stderr).toBe(0);
      await mkdir(join(consumer, 'sub', 'deeper'), { recursive: true });
      // The worktree lies under another parent directory, where `../sdlc` from its root names nothing.
      const worktree = await addWorktree(world, consumer, join('elsewhere', name, 'worktree'), `wt-${name}`);
      expect((await git(world, worktree, ['rev-parse', '--show-toplevel']))).toBe(worktree);
      for (const cwd of [consumer, join(consumer, 'sub', 'deeper'), worktree]) {
        const result = await shimRun(world, cwd, ['version', '--json']);
        expect(result.code, `${name} ${cwd} ${result.stderr}`).toBe(0);
        expect((JSON.parse(result.stdout) as { directory: string }).directory, `${name} ${cwd}`).toBe(expected);
      }
    }
  });
});
