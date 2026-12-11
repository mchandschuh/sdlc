import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BINDING_PATH,
  bindingFindings,
  bindingFromManifest,
  bundleDirectory,
  generateRepositoryId,
  readBinding,
  writeBinding,
  type RepositoryBinding,
} from '../src/core/repository-binding.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { removeTemporaryDirectories, temporaryDirectory } from './support/repository-registry.js';

// WI-0281: `.sdlc/binding.json` (schema sdlc-binding/v1), its reader and writer, and the bundle directory function.
// Every fixture is an in-memory value or a temporary directory; nothing is built, installed or fetched.

const BINDING_SCHEMA_PATH = 'sdlc-binding/v1/sdlc-binding.schema.json';
const BUNDLE_SCHEMA_PATH = 'sdlc-bundle/v1/sdlc-bundle.schema.json';
const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const BUNDLE_ID = `1.2.3-${HASH.slice(0, 12)}`;
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const TREE = 'fedcba9876543210fedcba9876543210fedcba98';

/** FIX-BINDING: a complete binding, every property present, written here and never read from a build. */
function completeBinding(): Record<string, any> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/binding/v1',
    repositoryId: '0123456789abcdef0123456789abcdef',
    sdlc: {
      version: '1.2.3',
      hash: HASH,
      id: BUNDLE_ID,
      source: { name: 'sdlc', url: 'https://example.invalid/owner/sdlc.git', commit: COMMIT, tree: TREE, tag: 'v1.2.3' },
      archives: [{ url: 'https://example.invalid/releases/sdlc-1.2.3.tgz', sha256: HASH }],
      lockfileSha256: HASH.split('').reverse().join(''),
      node: 'v22.11.0',
    },
  };
}

/** FIX-BINDING: a bundle manifest with the properties sdlc-bundle/v1 requires. */
function bundleManifest(): Record<string, any> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/bundle/v1',
    id: BUNDLE_ID,
    version: '1.2.3',
    hash: HASH,
    lockfileSha256: HASH.split('').reverse().join(''),
    node: 'v22.11.0',
    platform: 'linux-x64',
    sourceCommit: COMMIT,
    builtAt: '2026-12-01T10:00:00Z',
    files: [{ path: 'bin/cli.js', mode: '755', sha256: HASH, installedSha256: HASH }],
  };
}

function variant(change: (binding: Record<string, any>) => void): Record<string, any> {
  const binding = completeBinding();
  change(binding);
  return binding;
}

async function findings(value: unknown): Promise<string[]> {
  return validateAgainstSchema(BINDING_SCHEMA_PATH, value);
}

/** A recursive listing of a directory, relative paths with `/` for directories. */
async function listing(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.map((entry) => join(entry.parentPath, entry.name)).sort();
}

afterEach(removeTemporaryDirectories);

describe('WI-0281 binding file schema and library', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0281-10000000_TC-BINDING-SCHEMA
  it('WI-0281-10000000_TC-BINDING-SCHEMA accepts the stated shapes and rejects every malformed or unsafe value', async () => {
    const accepted: Array<[string, Record<string, any>]> = [
      ['complete', completeBinding()],
      ['without source.url', variant((b) => { delete b.sdlc.source.url; })],
      ['ssh url', variant((b) => { b.sdlc.source.url = 'ssh://git@example.invalid/owner/sdlc.git'; })],
      ['scp url', variant((b) => { b.sdlc.source.url = 'git@example.invalid:owner/sdlc.git'; })],
      ['tag null', variant((b) => { b.sdlc.source.tag = null; })],
      ['empty archives', variant((b) => { b.sdlc.archives = []; })],
      ['prerelease version', variant((b) => { b.sdlc.version = '1.2.3-rc.1'; b.sdlc.id = `1.2.3-rc.1-${HASH.slice(0, 12)}`; })],
    ];
    for (const [name, binding] of accepted) {
      expect(await findings(binding), name).toEqual([]);
      expect(bindingFindings(binding), `${name} (library)`).toEqual([]);
    }

    const rejected: Array<[string, Record<string, any>]> = [];
    for (const name of ['schema', 'repositoryId', 'sdlc']) rejected.push([`missing ${name}`, variant((b) => { delete b[name]; })]);
    for (const name of ['version', 'hash', 'id', 'source', 'archives', 'lockfileSha256', 'node']) rejected.push([`missing sdlc.${name}`, variant((b) => { delete b.sdlc[name]; })]);
    for (const name of ['name', 'commit', 'tree', 'tag']) rejected.push([`missing source.${name}`, variant((b) => { delete b.sdlc.source[name]; })]);
    for (const name of ['url', 'sha256']) rejected.push([`missing archive.${name}`, variant((b) => { delete b.sdlc.archives[0][name]; })]);
    rejected.push(['unknown top-level', variant((b) => { b.extra = 1; })]);
    rejected.push(['unknown in sdlc', variant((b) => { b.sdlc.extra = 1; })]);
    rejected.push(['unknown in source', variant((b) => { b.sdlc.source.extra = 1; })]);
    rejected.push(['unknown in archive', variant((b) => { b.sdlc.archives[0].extra = 1; })]);
    for (const id of ['0123456789abcdef0123456789abcde', '0123456789abcdef0123456789abcde/', '0123456789ABCDEF0123456789abcdef']) {
      rejected.push([`repositoryId ${id}`, variant((b) => { b.repositoryId = id; })]);
    }
    rejected.push(['version 1.2', variant((b) => { b.sdlc.version = '1.2'; })]);
    for (const id of ['1.2.3', '1.2.3-0123456789AB', '../x', '1.2.3-0123456789abc', '1.2.3-0123456789ab/..', '1.2.3-a..b-0123456789ab']) {
      rejected.push([`id ${id}`, variant((b) => { b.sdlc.id = id; })]);
    }
    for (const digest of [HASH.slice(1), HASH.toUpperCase()]) {
      rejected.push([`hash ${digest.length}`, variant((b) => { b.sdlc.hash = digest; })]);
      rejected.push([`lockfileSha256 ${digest.length}`, variant((b) => { b.sdlc.lockfileSha256 = digest; })]);
      rejected.push([`archive sha256 ${digest.length}`, variant((b) => { b.sdlc.archives[0].sha256 = digest; })]);
    }
    for (const object of [COMMIT.slice(1), COMMIT.toUpperCase()]) {
      rejected.push([`commit ${object.length}`, variant((b) => { b.sdlc.source.commit = object; })]);
      rejected.push([`tree ${object.length}`, variant((b) => { b.sdlc.source.tree = object; })]);
    }
    const badUrls = [
      'file:///tmp/sdlc',
      '/srv/sdlc.git',
      'https://user:secret@example.invalid/sdlc.git',
      'https://ghp_0123456789abcdef@example.invalid/sdlc.git',
      'https://user@example.invalid/sdlc.git',
      'https://example.invalid/sdlc.tgz?token=x',
    ];
    for (const url of badUrls) {
      rejected.push([`source.url ${url}`, variant((b) => { b.sdlc.source.url = url; })]);
      rejected.push([`archive url ${url}`, variant((b) => { b.sdlc.archives[0].url = url; })]);
    }
    for (const url of ['ssh://deploy@example.invalid/owner/sdlc.git', 'deploy@example.invalid:owner/sdlc.git']) {
      rejected.push([`source.url ${url}`, variant((b) => { b.sdlc.source.url = url; })]);
    }
    // The ssh forms are for source.url only: an archive is fetched over https.
    rejected.push(['archive ssh url', variant((b) => { b.sdlc.archives[0].url = 'ssh://git@example.invalid/owner/sdlc.tgz'; })]);
    for (const [name, binding] of rejected) {
      expect((await findings(binding)).length, name).toBeGreaterThan(0);
      expect(bindingFindings(binding).length, `${name} (library)`).toBeGreaterThan(0);
    }
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-BINDING-WRITE-READ
  it('WI-0281-10000000_TC-BINDING-WRITE-READ writes a binding built from a manifest and reads it back, and writes nothing for an invalid one', async () => {
    const manifest = bundleManifest();
    expect(await validateAgainstSchema(BUNDLE_SCHEMA_PATH, manifest)).toEqual([]);
    const first = generateRepositoryId();
    const second = generateRepositoryId();
    expect(first).toMatch(/^[0-9a-f]{32}$/u);
    expect(second).toMatch(/^[0-9a-f]{32}$/u);
    expect(first).not.toBe(second);

    const source = completeBinding().sdlc.source;
    const binding = bindingFromManifest(manifest as never, { repositoryId: first, source, archives: [] });
    expect(binding.sdlc).toEqual(expect.objectContaining({ version: manifest.version, hash: manifest.hash, id: manifest.id, lockfileSha256: manifest.lockfileSha256, node: manifest.node }));

    const directory = await temporaryDirectory('sdlc-binding-write-');
    const written = await writeBinding(directory, binding);
    expect(written).toBe(join(directory, BINDING_PATH));
    const text = await readFile(written, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(await findings(JSON.parse(text))).toEqual([]);
    expect(text).not.toContain(directory);
    expect(text).not.toContain(process.env.HOME ?? '\0');
    expect(JSON.parse(text)).toEqual(binding);
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(['repositoryId', 'schema', 'sdlc']);
    expect(await readBinding(directory)).toEqual({ status: 'bound', binding });

    const empty = await temporaryDirectory('sdlc-binding-refused-');
    const tokenUrl = variant((b) => { b.sdlc.source.url = 'https://ghp_0123456789abcdef@example.invalid/sdlc.git'; });
    const malformedId = variant((b) => { b.sdlc.id = '1.2.3-0123456789AB'; });
    for (const invalid of [tokenUrl, malformedId, { ...binding, repositoryId: 'short' }]) {
      await expect(writeBinding(empty, invalid as RepositoryBinding)).rejects.toThrow();
      expect(await listing(empty)).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-BINDING-LEGACY
  it('WI-0281-10000000_TC-BINDING-LEGACY reads the legacy pin as legacy with one warning and refuses an invalid binding file', async () => {
    const neither = await temporaryDirectory('sdlc-binding-neither-');
    expect(await readBinding(neither)).toEqual({ status: 'unbound' });

    const legacy = await temporaryDirectory('sdlc-binding-legacy-');
    await mkdir(join(legacy, '.sdlc'));
    await writeFile(join(legacy, '.sdlc', 'version.json'), '{"version":"1.4.0"}\n');
    const reading = await readBinding(legacy);
    expect(reading.status).toBe('legacy');
    if (reading.status !== 'legacy') throw new Error('unreachable');
    expect(reading.version).toBe('1.4.0');
    expect(reading.warning.split('\n')).toHaveLength(1);
    expect(reading.warning).toContain('.sdlc/version.json');
    expect(reading.warning).toContain('.sdlc/binding.json');

    const notJson = await temporaryDirectory('sdlc-binding-not-json-');
    await mkdir(join(notJson, '.sdlc'));
    await writeFile(join(notJson, '.sdlc', 'binding.json'), 'not json');
    await expect(readBinding(notJson)).rejects.toThrow(join(notJson, '.sdlc', 'binding.json'));

    const missingId = await temporaryDirectory('sdlc-binding-missing-id-');
    await mkdir(join(missingId, '.sdlc'));
    const incomplete = completeBinding();
    delete incomplete.repositoryId;
    await writeFile(join(missingId, '.sdlc', 'binding.json'), JSON.stringify(incomplete));
    await writeFile(join(missingId, '.sdlc', 'version.json'), '{"version":"1.4.0"}\n');
    await expect(readBinding(missingId)).rejects.toThrow(join(missingId, '.sdlc', 'binding.json'));
  });

  // SDLC-TEST-CASE: WI-0281-10000000_TC-MALICIOUS-ID
  it('WI-0281-10000000_TC-MALICIOUS-ID rejects a bundle id with a separator, a parent segment or a wrong shape before any path is built', async () => {
    const sandbox = await temporaryDirectory('sdlc-binding-malicious-');
    const home = join(sandbox, 'a', 'home');
    await mkdir(home, { recursive: true });
    const malicious = ['../../outside', '1.2.3-0123456789ab/..', '1.2.3-0123456789ab/x', '1.2.3', '1.2.3-0123456789AB', '1.2.3-0123456789abc'];
    const directories: string[] = [];
    for (const [index, id] of malicious.entries()) {
      const directory = join(sandbox, `repository-${index}`);
      await mkdir(join(directory, '.sdlc'), { recursive: true });
      await writeFile(join(directory, '.sdlc', 'binding.json'), JSON.stringify(variant((b) => { b.sdlc.id = id; })));
      directories.push(directory);
    }
    const before = await listing(sandbox);
    for (const [index, id] of malicious.entries()) {
      await expect(readBinding(directories[index]!), id).rejects.toThrow(JSON.stringify(id));
      expect(() => bundleDirectory(home, id), id).toThrow();
    }
    expect(bundleDirectory(home, '1.2.3-0123456789ab')).toBe(join(home, '1.2.3-0123456789ab'));
    expect(bundleDirectory(home, '1.2.3-rc.1-0123456789ab')).toBe(join(home, '1.2.3-rc.1-0123456789ab'));
    expect(await listing(sandbox)).toEqual(before);
  });
});
