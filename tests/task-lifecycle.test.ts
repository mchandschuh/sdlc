import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isDependencySatisfied, loadTaskLifecyclePolicy, type TaskLifecyclePolicy } from '../src/core/task-lifecycle.js';

/** FIX-SHIPPED-SCHEMAS: the package schemas/ directory, resolved from this file and only read. */
const packageSchemasDirectory = fileURLToPath(new URL('../schemas/', import.meta.url));
const TASK_TYPES = ['decomposition', 'research', 'decision', 'design', 'implementation', 'test-strategy', 'validation', 'review', 'rework', 'delivery'] as const;
/** The shipped task schemas, pinned so that a new shipped task schema is a visible test update. */
const SHIPPED_TASK_SCHEMA_URIS = [
  ...TASK_TYPES.map((type) => `https://schemas.handschuh.dev/sdlc/task-${type}/v1`),
  'https://schemas.handschuh.dev/sdlc/task-test-strategy/v2',
] as const;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function uriFor(type: string, version: string | number = 1): string {
  return `https://schemas.handschuh.dev/sdlc/task-${type}/v${version}`;
}

/** FIX-SCHEMA-DIR: a fresh temporary schemas directory, removed after the test. */
async function createSchemaDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-task-lifecycle-'));
  temporaryDirectories.push(directory);
  return directory;
}

interface FixtureOptions {
  readonly version?: string | number;
  readonly statuses?: readonly string[];
  /** Extra keys merged into x-sdlc-task-lifecycle. */
  readonly lifecycle?: Record<string, unknown>;
  /** Overrides the $id; defaults to the URI of the type and version. */
  readonly id?: string;
}

/** Write a minimal fixture task schema at `<directory>/sdlc-task-<type>/v<N>/sdlc-task-<type>.schema.json`. */
async function writeFixture(directory: string, type: string, options: FixtureOptions = {}): Promise<void> {
  const version = options.version ?? 1;
  const statuses = options.statuses ?? ['planned', 'defined', 'complete'];
  const schemaDirectory = join(directory, `sdlc-task-${type}`, `v${version}`);
  await mkdir(schemaDirectory, { recursive: true });
  const document = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: options.id ?? uriFor(type, version),
    type: 'object',
    properties: { status: { type: 'string', enum: [...statuses] } },
    'x-sdlc-task-lifecycle': {
      statusProperty: '/status',
      resultProperty: '/result',
      initialStatuses: [statuses[0]],
      statuses: Object.fromEntries(statuses.map((status) => [status, { kind: 'state', resultPresence: 'partial' }])),
      ...options.lifecycle,
    },
  };
  await writeFile(join(schemaDirectory, `sdlc-task-${type}.schema.json`), `${JSON.stringify(document, null, 2)}\n`);
}

/** Write raw bytes at the path a URI of `type` and `version` maps to. */
async function writeRawFixture(directory: string, type: string, content: string, version: string | number = 1): Promise<void> {
  const schemaDirectory = join(directory, `sdlc-task-${type}`, `v${version}`);
  await mkdir(schemaDirectory, { recursive: true });
  await writeFile(join(schemaDirectory, `sdlc-task-${type}.schema.json`), content);
}

interface SnapshotEntry {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'symlink' | 'other';
  readonly content?: string;
}

/**
 * The FIX-SCHEMA-DIR snapshot: every entry under `directory`, recursively and without following symlinks,
 * sorted by relative path, with its kind and, for a file, its bytes (for a symlink, its link target).
 */
async function snapshot(directory: string): Promise<readonly SnapshotEntry[]> {
  const entries: SnapshotEntry[] = [];
  async function walk(relative: string): Promise<void> {
    for (const name of (await readdir(join(directory, relative))).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      const full = join(directory, path);
      const stats = await lstat(full);
      if (stats.isSymbolicLink()) {
        entries.push({ path, kind: 'symlink', content: await readlink(full) });
      } else if (stats.isDirectory()) {
        entries.push({ path, kind: 'directory' });
        await walk(path);
      } else if (stats.isFile()) {
        entries.push({ path, kind: 'file', content: (await readFile(full)).toString('base64') });
      } else {
        entries.push({ path, kind: 'other' });
      }
    }
  }
  await walk('');
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the load to reject, but it resolved to a policy.');
}

async function loadError(schemasDirectory: string, uri: unknown): Promise<Error> {
  const error = await rejection(loadTaskLifecyclePolicy(schemasDirectory, uri));
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('loadTaskLifecyclePolicy', () => {
  // SDLC-TEST-CASE: WI-0063-10000000_TC-LOAD-FIXTURE-POLICY
  it('WI-0063-10000000_TC-LOAD-FIXTURE-POLICY loads a fixture lifecycle policy read-only', async () => {
    const directory = await createSchemaDirectory();
    await writeFixture(directory, 'fixture', {
      statuses: ['planned', 'defined', 'complete', 'superseded'],
      lifecycle: {
        dependencySatisfaction: { default: ['defined', 'complete'] },
        transitions: { planned: ['defined'], defined: ['complete', 'superseded'], complete: [], superseded: [] },
        processingStatusMap: { planned: ['unprocessed'] },
        startable: { '*': ['defined'] },
      },
    });
    await writeFixture(directory, 'plain', { version: 2, statuses: ['planned', 'active', 'complete'] });
    const before = await snapshot(directory);

    const fixture = await loadTaskLifecyclePolicy(directory, uriFor('fixture'));
    const plain = await loadTaskLifecyclePolicy(directory, uriFor('plain', 2));

    expect(new Set(fixture.statuses)).toEqual(new Set(['planned', 'defined', 'complete', 'superseded']));
    expect(fixture.statuses).toHaveLength(4);
    expect(fixture.dependencySatisfaction?.default).toEqual(['defined', 'complete']);
    expect(fixture.dependencySatisfaction).toEqual({ default: ['defined', 'complete'] });
    expect(new Set(plain.statuses)).toEqual(new Set(['planned', 'active', 'complete']));
    expect(plain.statuses).toHaveLength(3);
    expect(plain.dependencySatisfaction).toBeUndefined();
    expect(Object.hasOwn(plain, 'dependencySatisfaction')).toBe(false);
    expect(await snapshot(directory)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-LOAD-UNSUPPORTED-URI
  it('WI-0063-10000000_TC-LOAD-UNSUPPORTED-URI rejects unsupported task schema URIs without reading files', async () => {
    const directory = await createSchemaDirectory();
    const upperCase = 'https://schemas.handschuh.dev/sdlc/task-Fixture/v1';
    const zeroPadded = 'https://schemas.handschuh.dev/sdlc/task-fixture/v01';
    const canonical = 'https://schemas.handschuh.dev/sdlc/task-fixture/v1';
    await writeFixture(directory, 'Fixture', { id: upperCase });
    await writeFixture(directory, 'fixture', { version: '01', id: zeroPadded });
    await writeFixture(directory, 'fixture', { id: canonical });
    // The canonical fixture is valid, so a lax mapping of the variants below would load it.
    await expect(loadTaskLifecyclePolicy(directory, canonical)).resolves.toEqual({ statuses: ['planned', 'defined', 'complete'] });

    const uris: readonly unknown[] = [
      upperCase,
      zeroPadded,
      42,
      null,
      'http://schemas.handschuh.dev/sdlc/task-fixture/v1',
      'https://example.com/sdlc/task-fixture/v1',
      'https://schemas.handschuh.dev/other/task-fixture/v1',
      'https://schemas.handschuh.dev/sdlc/x/task-fixture/v1',
      'xhttps://schemas.handschuh.dev/sdlc/task-fixture/v1',
      ` ${canonical}`,
      `${canonical}#/properties/intent`,
      'https://schemas.handschuh.dev/sdlc/work-item/v3',
      'https://schemas.handschuh.dev/sdlc/task-fixture',
      'https://schemas.handschuh.dev/sdlc/task-fixture/v0',
      'https://schemas.handschuh.dev/sdlc/task-../v1',
      'https://schemas.handschuh.dev/sdlc/task-a/b/v1',
      `${canonical}/extra`,
    ];
    const missing = join(directory, 'missing');
    const before = await snapshot(directory);

    for (const uri of uris) {
      const existing = await loadError(directory, uri);
      const absent = await loadError(missing, uri);
      for (const message of [existing.message, absent.message]) {
        expect(message).toContain(String(uri));
        expect(message).toMatch(/unsupported/i);
        expect(message).not.toContain('ENOENT');
        expect(message).not.toContain('.schema.json');
        expect(message).not.toMatch(/does not exist|\$id|x-sdlc-task-lifecycle|statuses/);
      }
      expect(absent.message).toBe(existing.message);
    }

    expect(await snapshot(directory)).toEqual(before);
    expect(existsSync(missing)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-LOAD-UNUSABLE-SCHEMA
  it('WI-0063-10000000_TC-LOAD-UNUSABLE-SCHEMA rejects missing, malformed, mismatched, and metadata-less schemas', async () => {
    const directory = await createSchemaDirectory();
    const baseLifecycle = { statusProperty: '/status', resultProperty: '/result' };
    // (a) missing-file: no file is written.
    await writeRawFixture(directory, 'bad-json', '{not json');
    await writeFixture(directory, 'id-mismatch', { id: uriFor('other') });
    await writeRawFixture(directory, 'no-lifecycle', JSON.stringify({ $id: uriFor('no-lifecycle'), type: 'object' }));
    await writeRawFixture(directory, 'lifecycle-array', JSON.stringify({ $id: uriFor('lifecycle-array'), 'x-sdlc-task-lifecycle': [] }));
    await writeRawFixture(directory, 'no-statuses', JSON.stringify({ $id: uriFor('no-statuses'), 'x-sdlc-task-lifecycle': baseLifecycle }));
    await writeRawFixture(directory, 'statuses-array', JSON.stringify({ $id: uriFor('statuses-array'), 'x-sdlc-task-lifecycle': { ...baseLifecycle, statuses: ['complete'] } }));
    await writeRawFixture(directory, 'statuses-empty', JSON.stringify({ $id: uriFor('statuses-empty'), 'x-sdlc-task-lifecycle': { ...baseLifecycle, statuses: {} } }));
    // (i) a valid fixture under a schemas child, loaded with the directory itself (the package-root form).
    await writeFixture(join(directory, 'schemas'), 'root-form');
    await expect(loadTaskLifecyclePolicy(join(directory, 'schemas'), uriFor('root-form'))).resolves.toEqual({ statuses: ['planned', 'defined', 'complete'] });

    const cases: readonly { readonly type: string; readonly cause: RegExp }[] = [
      { type: 'missing-file', cause: /does not exist/ },
      { type: 'bad-json', cause: /not valid JSON/ },
      { type: 'id-mismatch', cause: /\$id/ },
      { type: 'no-lifecycle', cause: /no x-sdlc-task-lifecycle object/ },
      { type: 'lifecycle-array', cause: /no x-sdlc-task-lifecycle object/ },
      { type: 'no-statuses', cause: /statuses must be a non-empty object/ },
      { type: 'statuses-array', cause: /statuses must be a non-empty object/ },
      { type: 'statuses-empty', cause: /statuses must be a non-empty object/ },
      { type: 'root-form', cause: /does not exist/ },
    ];
    const before = await snapshot(directory);
    const withoutPath = new Map<string, string>();
    for (const { type, cause } of cases) {
      const relativePath = `sdlc-task-${type}/v1/sdlc-task-${type}.schema.json`;
      const error = await loadError(directory, uriFor(type));
      expect(error.message).toContain(relativePath);
      expect(error.message).toMatch(cause);
      withoutPath.set(type, error.message.replace(relativePath, ''));
    }
    const distinct = ['missing-file', 'bad-json', 'id-mismatch', 'no-lifecycle', 'statuses-empty'].map((type) => withoutPath.get(type));
    expect(new Set(distinct).size).toBe(distinct.length);
    expect(await snapshot(directory)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-LOAD-SHIPPED-SCHEMAS
  it('WI-0063-10000000_TC-LOAD-SHIPPED-SCHEMAS loads every shipped task schema', async () => {
    expect(SHIPPED_TASK_SCHEMA_URIS).toHaveLength(11);
    for (const uri of SHIPPED_TASK_SCHEMA_URIS) {
      const policy = await loadTaskLifecyclePolicy(packageSchemasDirectory, uri);
      const [, type, version] = /task-([a-z-]+)\/v(\d+)$/u.exec(uri)!;
      const raw = JSON.parse(await readFile(join(packageSchemasDirectory, `sdlc-task-${type}`, `v${version}`, `sdlc-task-${type}.schema.json`), 'utf8'));
      const declared = Object.keys(raw['x-sdlc-task-lifecycle'].statuses);
      expect(new Set(policy.statuses), uri).toEqual(new Set(declared));
      expect(policy.statuses, uri).toHaveLength(declared.length);
      expect(new Set(declared), uri).toEqual(new Set(raw.properties.status.enum));
    }
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-SATISFACTION-VALID-FORMS
  it('WI-0063-10000000_TC-SATISFACTION-VALID-FORMS accepts every valid dependencySatisfaction form', async () => {
    const directory = await createSchemaDirectory();
    const statuses = ['planned', 'defined', 'awaiting-review', 'complete'];
    const declarations: Readonly<Record<string, unknown>> = {
      'default-only': { default: ['complete'] },
      'by-type-only': { byDependentTaskType: { review: ['complete'] } },
      both: {
        default: ['defined', 'awaiting-review', 'complete'],
        byDependentTaskType: { review: ['complete'], 'implementation-check': ['awaiting-review', 'complete'] },
      },
      'empty-by-type': { byDependentTaskType: {} },
      'empty-declaration': {},
    };
    for (const [type, declaration] of Object.entries(declarations)) {
      await writeFixture(directory, type, { statuses, lifecycle: { dependencySatisfaction: declaration } });
    }

    for (const [type, declaration] of Object.entries(declarations)) {
      const policy = await loadTaskLifecyclePolicy(directory, uriFor(type));
      expect(Object.hasOwn(policy, 'dependencySatisfaction'), type).toBe(true);
      expect(policy.dependencySatisfaction, type).toEqual(declaration);
    }
    for (const type of ['empty-by-type', 'empty-declaration']) {
      const policy = await loadTaskLifecyclePolicy(directory, uriFor(type));
      expect(isDependencySatisfied(policy, 'defined', 'review'), type).toBe(false);
      expect(isDependencySatisfied(policy, 'complete', 'review'), type).toBe(true);
    }
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-SATISFACTION-INVALID
  it('WI-0063-10000000_TC-SATISFACTION-INVALID rejects every malformed dependencySatisfaction declaration', async () => {
    const directory = await createSchemaDirectory();
    const badLists: readonly unknown[] = ['complete', [], ['complete', 1], ['complete', 'complete'], ['complete', 'done'], ['defined']];
    const cases: { readonly declaration: unknown; readonly names: readonly (string | RegExp)[] }[] = [
      { declaration: ['complete'], names: ['dependencySatisfaction'] },
      { declaration: 'complete', names: ['dependencySatisfaction'] },
      { declaration: null, names: ['dependencySatisfaction'] },
      { declaration: { default: ['complete'], startable: { '*': ['defined'] } }, names: ['dependencySatisfaction', 'startable'] },
      { declaration: { byDependentTaskType: [] }, names: ['byDependentTaskType'] },
      { declaration: { byDependentTaskType: { Review: ['complete'] } }, names: ['byDependentTaskType', '"Review"'] },
      { declaration: { byDependentTaskType: { '*': ['complete'] } }, names: ['byDependentTaskType', '"*"'] },
      { declaration: { byDependentTaskType: { '1review': ['complete'] } }, names: ['byDependentTaskType', '"1review"'] },
      { declaration: { byDependentTaskType: { '': ['complete'] } }, names: ['byDependentTaskType', /invalid key/] },
      ...badLists.map((list) => ({ declaration: { default: list }, names: ['default'] })),
      ...badLists.map((list) => ({ declaration: { byDependentTaskType: { review: list } }, names: ['byDependentTaskType.review'] })),
    ];
    const missingComplete = new Set([cases.length - badLists.length - 1, cases.length - 1]);
    for (const [index, { declaration }] of cases.entries()) {
      await writeFixture(directory, `bad-${index}`, { lifecycle: { dependencySatisfaction: declaration } });
    }
    const before = await snapshot(directory);

    for (const [index, { declaration, names }] of cases.entries()) {
      const type = `bad-${index}`;
      const label = `${type}: ${JSON.stringify(declaration)}`;
      const error = await loadError(directory, uriFor(type));
      expect(error.message, label).toContain(`sdlc-task-${type}/v1/sdlc-task-${type}.schema.json`);
      for (const name of names) {
        if (typeof name === 'string') expect(error.message, label).toContain(name);
        else expect(error.message, label).toMatch(name);
      }
      if (missingComplete.has(index)) expect(error.message, label).toMatch(/include "complete"/);
    }
    expect(await snapshot(directory)).toEqual(before);
  });
});

describe('isDependencySatisfied', () => {
  // SDLC-TEST-CASE: WI-0063-10000000_TC-DEFAULT-COMPLETE-ONLY
  it('WI-0063-10000000_TC-DEFAULT-COMPLETE-ONLY lets only complete satisfy when nothing is declared', async () => {
    const directory = await createSchemaDirectory();
    const statuses = ['planned', 'active', 'defined', 'awaiting-review', 'implemented', 'complete', 'superseded'];
    await writeFixture(directory, 'plain', { statuses });
    const policy = await loadTaskLifecyclePolicy(directory, uriFor('plain'));

    for (const status of [...statuses, 'Complete', 'done', '']) {
      for (const dependentType of [...TASK_TYPES, 'unknown-type', '']) {
        expect(isDependencySatisfied(policy, status, dependentType), `${status} for ${dependentType}`).toBe(status === 'complete');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-PROVIDER-DEFAULT-LIST
  it('WI-0063-10000000_TC-PROVIDER-DEFAULT-LIST uses a declared default list as the satisfying set', async () => {
    const directory = await createSchemaDirectory();
    const statuses = ['planned', 'active', 'defined', 'awaiting-review', 'complete', 'superseded'];
    await writeFixture(directory, 'provider', { statuses, lifecycle: { dependencySatisfaction: { default: ['defined', 'awaiting-review', 'complete'] } } });
    const policy = await loadTaskLifecyclePolicy(directory, uriFor('provider'));
    const satisfying = new Set(['defined', 'awaiting-review', 'complete']);

    for (const status of statuses) {
      for (const dependentType of ['implementation', 'review', 'unknown-type']) {
        expect(isDependencySatisfied(policy, status, dependentType), `${status} for ${dependentType}`).toBe(satisfying.has(status));
      }
    }
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-DEPENDENT-TYPE-OVERRIDE
  it('WI-0063-10000000_TC-DEPENDENT-TYPE-OVERRIDE lets an exact dependent-type entry replace the default', async () => {
    const directory = await createSchemaDirectory();
    const statuses = ['planned', 'defined', 'awaiting-review', 'complete'];
    await writeFixture(directory, 'override', {
      statuses,
      lifecycle: {
        dependencySatisfaction: {
          default: ['awaiting-review', 'complete'],
          byDependentTaskType: { review: ['complete'], validation: ['defined', 'awaiting-review', 'complete'] },
        },
      },
    });
    await writeFixture(directory, 'override-only', { statuses, lifecycle: { dependencySatisfaction: { byDependentTaskType: { implementation: ['defined', 'complete'] } } } });
    const first = await loadTaskLifecyclePolicy(directory, uriFor('override'));
    const second = await loadTaskLifecyclePolicy(directory, uriFor('override-only'));

    const expected: readonly (readonly [TaskLifecyclePolicy, string, string, boolean])[] = [
      [first, 'validation', 'defined', true],
      [first, 'validation', 'awaiting-review', true],
      [first, 'validation', 'complete', true],
      [first, 'validation', 'planned', false],
      [first, 'review', 'awaiting-review', false],
      [first, 'review', 'defined', false],
      [first, 'review', 'complete', true],
      [first, 'review', 'planned', false],
      [first, 'implementation', 'defined', false],
      [first, 'implementation', 'awaiting-review', true],
      [first, 'implementation', 'complete', true],
      [first, 'implementation', 'planned', false],
      [first, 'Review', 'awaiting-review', true],
      [first, 'Review', 'defined', false],
      [first, 'Review', 'complete', true],
      [first, 'Review', 'planned', false],
      [second, 'implementation', 'defined', true],
      [second, 'review', 'defined', false],
      [second, 'review', 'complete', true],
    ];
    for (const [policy, dependentType, status, result] of expected) {
      const label = `${policy === first ? 'first' : 'second'}: ${status} for ${dependentType}`;
      expect(isDependencySatisfied(policy, status, dependentType), label).toBe(result);
    }
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-STARTABLE-IGNORED
  it('WI-0063-10000000_TC-STARTABLE-IGNORED ignores the prototype startable key', async () => {
    const directory = await createSchemaDirectory();
    await writeFixture(directory, 'startable-any', { lifecycle: { startable: { '*': ['defined'] } } });
    await writeFixture(directory, 'startable-typed', { lifecycle: { startable: { implementation: ['defined'] } } });

    for (const type of ['startable-any', 'startable-typed']) {
      const policy = await loadTaskLifecyclePolicy(directory, uriFor(type));
      expect(policy.dependencySatisfaction, type).toBeUndefined();
      for (const dependentType of ['implementation', 'review']) {
        expect(isDependencySatisfied(policy, 'defined', dependentType), `${type}: defined for ${dependentType}`).toBe(false);
        expect(isDependencySatisfied(policy, 'complete', dependentType), `${type}: complete for ${dependentType}`).toBe(true);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-PURE-DECISION
  it('WI-0063-10000000_TC-PURE-DECISION decides purely and totally on frozen in-memory policies', () => {
    // FIX-IN-MEMORY-POLICY: built without any file and deeply frozen.
    const plain: TaskLifecyclePolicy = { statuses: ['planned', 'defined', 'complete'] };
    const declared: TaskLifecyclePolicy = {
      statuses: ['planned', 'defined', 'awaiting-review', 'complete'],
      dependencySatisfaction: { default: ['defined', 'complete'], byDependentTaskType: { review: ['complete'], validation: ['awaiting-review', 'complete'] } },
    };
    const originals = [structuredClone(plain), structuredClone(declared)];
    const policies = [deepFreeze(plain), deepFreeze(declared)];
    const statuses = ['planned', 'defined', 'awaiting-review', 'complete', 'done', 'Complete', '__proto__', 'constructor', 'toString', ''];
    const dependentTypes = ['review', 'validation', 'implementation', 'unknown-type', '__proto__', 'constructor', 'toString', ''];

    const table = (): boolean[] => policies.flatMap((policy) => statuses.flatMap((status) => dependentTypes.map((type) => isDependencySatisfied(policy, status, type))));
    const runs = [table(), table(), table()];
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[2]).toEqual(runs[0]);

    for (const type of ['__proto__', 'constructor', 'toString']) {
      // The default result: complete only without a declaration, the default list with one.
      for (const status of ['planned', 'defined', 'awaiting-review', 'complete']) {
        expect(isDependencySatisfied(plain, status, type), `plain: ${status} for ${type}`).toBe(status === 'complete');
        expect(isDependencySatisfied(declared, status, type), `declared: ${status} for ${type}`).toBe(status === 'defined' || status === 'complete');
      }
    }
    for (const status of ['__proto__', 'constructor', 'toString']) {
      for (const policy of policies) {
        for (const type of dependentTypes) expect(isDependencySatisfied(policy, status, type), `${status} for ${type}`).toBe(false);
      }
    }
    expect(policies[0]).toEqual(originals[0]);
    expect(policies[1]).toEqual(originals[1]);
  });

  // SDLC-TEST-CASE: WI-0063-10000000_TC-SHIPPED-SCHEMAS-COMPLETE-ONLY
  it('WI-0063-10000000_TC-SHIPPED-SCHEMAS-COMPLETE-ONLY keeps the complete-only rule for the shipped schemas', async () => {
    let evaluated = 0;
    for (const uri of SHIPPED_TASK_SCHEMA_URIS) {
      const [, type, version] = /task-([a-z-]+)\/v(\d+)$/u.exec(uri)!;
      const raw = JSON.parse(await readFile(join(packageSchemasDirectory, `sdlc-task-${type}`, `v${version}`, `sdlc-task-${type}.schema.json`), 'utf8'));
      const lifecycle = raw['x-sdlc-task-lifecycle'];
      if (Object.hasOwn(lifecycle, 'dependencySatisfaction')) continue;
      evaluated += 1;
      const policy = await loadTaskLifecyclePolicy(packageSchemasDirectory, uri);
      expect(policy.dependencySatisfaction, uri).toBeUndefined();
      for (const status of Object.keys(lifecycle.statuses)) {
        for (const dependentType of TASK_TYPES) {
          expect(isDependencySatisfied(policy, status, dependentType), `${uri}: ${status} for ${dependentType}`).toBe(status === 'complete');
        }
      }
    }
    expect(evaluated).toBe(SHIPPED_TASK_SCHEMA_URIS.length);
    expect(evaluated).toBe(11);
  });
});
