/** WI-0384: declaring a dependency on another repository's work item with `work-item new` and `work-item new edit`. */
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { parseRequestDocument } from '../../src/core/work-item-request.js';
import {
  branchTips,
  commitFiles,
  createRepository,
  git,
  globalReference,
  packageRoot,
  removeTemporaryDirectories,
  runMain,
  temporaryDirectory,
  writeFileIn,
  writeRegistry,
  type ProcessRun,
  type RepositoryOptions,
} from '../support/repository-registry.js';

const TIMEOUT = 60_000;
const A = 'github.com/example/a';
const B = 'github.com/example/b';
const A_REGISTRY_ID = 'a'.repeat(32);
const B_REGISTRY_ID = 'b'.repeat(32);
const BINDING_ID = 'c'.repeat(32);

afterEach(removeTemporaryDirectories);

function requestPathOf(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function requestText(dependsOn: readonly string[], extra = ''): string {
  return `---\ntitle: Declaring request\npriority: medium\n${extra}authoredBy: tests\nfromRepository: a\ndependsOn:\n${dependsOn.map((entry) => `  - ${entry}\n`).join('')}---\n\nThe request.\n`;
}

function binding(repositoryId: string): Record<string, string> {
  return { '.sdlc/binding.json': `${JSON.stringify({ repositoryId }, null, 2)}\n` };
}

interface Fixture {
  readonly parent: string;
  readonly home: string;
  readonly a: string;
  readonly b: string;
  readonly registry: Record<string, string[]>;
  repository(directory: string, options?: RepositoryOptions): Promise<string>;
}

/**
 * A (the repository the commands run in, with a planned WI-0001 and the request-only WI-0002) and B (a request-only
 * WI-0002 and a planned WI-0003), both with an origin and registered in a temporary HOME.
 */
async function repositories(): Promise<Fixture> {
  const parent = await temporaryDirectory('sdlc-wi0384-new-');
  const home = await temporaryDirectory('sdlc-wi0384-home-');
  const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: { 'WI-0001': { status: 'planned' } } });
  const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, workItems: { 'WI-0003': { status: 'planned' } } });
  const notice = await readFile(new URL('../../scripts/notice-template.md', import.meta.url), 'utf8');
  for (const root of [a, b]) await commitFiles(root, { 'SDLC-NOTICE.md': notice }, 'notice');
  await commitFiles(b, { [requestPathOf('WI-0002')]: '---\ntitle: B request\npriority: medium\n---\n\nB.\n' }, 'request');
  const registry: Record<string, string[]> = { [A_REGISTRY_ID]: [a], [B_REGISTRY_ID]: [b] };
  await writeRegistry(home, registry);
  return { parent, home, a, b, registry, repository: (directory, options) => createRepository(parent, directory, options) };
}

function newArgs(dependencies: readonly string[]): string[] {
  return ['work-item', 'new', '--title', 'Use them', '--authored-by', 'tests', '--from-repository', 'a',
    ...dependencies.flatMap((value) => ['--depends-on', value]), '--json'];
}

function editArgs(workItemId: string, options: readonly string[]): string[] {
  return ['work-item', 'new', 'edit', '--work-item', workItemId, ...options, '--json'];
}

/** The request of `workItemId` as committed on master. */
async function committedRequest(root: string, workItemId: string): Promise<string> {
  return git(root, ['show', `master:${requestPathOf(workItemId)}`]);
}

async function declared(root: string, workItemId: string): Promise<readonly string[] | undefined> {
  return parseRequestDocument(await committedRequest(root, workItemId))?.dependsOn;
}

/** Runs `work-item new` and returns the `dependsOn` it committed. */
async function declare(fixture: Fixture, dependencies: readonly string[]): Promise<readonly string[] | undefined> {
  const run = await runMain(newArgs(dependencies), fixture.a, fixture.home);
  expect(run.stderr).toBe('');
  expect(run.code).toBe(0);
  return declared(fixture.a, (JSON.parse(run.stdout) as { workItemId: string }).workItemId);
}

/** What a refusal must leave as it was: the branch tips, the working tree and the index. */
async function snapshot(root: string): Promise<readonly string[]> {
  return [await branchTips(root), await git(root, ['status', '--porcelain', '--untracked-files=all']), await git(root, ['ls-files', '--stage'])];
}

/** One refusal: exit 1, nothing on stdout, one stderr line holding each of `parts`, and the repository unchanged. */
async function expectRefusal(fixture: Fixture, args: readonly string[], parts: readonly string[]): Promise<ProcessRun> {
  const before = await snapshot(fixture.a);
  const run = await runMain(args, fixture.a, fixture.home);
  const label = `${args.join(' ')}: ${run.stderr}`;
  expect(run.code, label).toBe(1);
  expect(run.stdout, label).toBe('');
  expect(run.stderr.split('\n').filter(Boolean), label).toHaveLength(1);
  for (const part of parts) expect(run.stderr, label).toContain(part);
  expect(await snapshot(fixture.a), label).toEqual(before);
  return run;
}

/** The front matter of a request as the schemas see it. */
function frontMatter(document: string): unknown {
  return YAML.parse(document.split('---\n')[1]!);
}

async function requestSchema(version: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(packageRoot, 'schemas', `work-item-request/${version}/work-item-request.schema.json`), 'utf8')) as Record<string, any>;
}

/** The schema without what a new version may change freely: `$id`, title, descriptions and examples. */
function structure(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(structure);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, entry]) => !['$id', 'title', 'description', 'examples'].includes(key) || (typeof entry === 'object' && !Array.isArray(entry)))
    .map(([key, entry]) => [key, structure(entry)]));
}

describe('work-item new and new edit with dependencies on other repositories (WI-0384)', () => {
  // SDLC-TEST-CASE: WI-0384-10000000_TC-REQUEST-FORMS
  it('WI-0384-10000000_TC-REQUEST-FORMS the request rule and the new schema version accept both forms and reject every other entry', async () => {
    const schemaPath = 'work-item-request/v3/work-item-request.schema.json';
    const reference = globalReference(B, 'WI-0002');
    const valid = requestText(['WI-0002', reference, 'WI-0001']);
    expect(parseRequestDocument(valid)?.dependsOn).toEqual(['WI-0002', reference, 'WI-0001']);
    expect(await validateAgainstSchema(schemaPath, frontMatter(valid))).toEqual([]);

    const task = `sdlc://repo/${encodeURIComponent(B)}/WI-0002#steps%2FWI-0002-20000000-implementation.yaml%23task/WI-0002-20000000`;
    const invalid: readonly (readonly string[])[] = [
      [task],
      [`sdlc://repo/${encodeURIComponent(B)}/WI-0002#design.md%23work-item/WI-0002`],
      [`sdlc://repo/${encodeURIComponent(B)}/WI-0002#work-item.json%23work-item/WI-0003`],
      ['other/WI-0002'],
      ['wi-0002'],
      [reference, reference],
    ];
    for (const entries of invalid) {
      const document = requestText(entries);
      expect(parseRequestDocument(document), entries.join(' ')).toBeUndefined();
      expect((await validateAgainstSchema(schemaPath, frontMatter(document))).length, entries.join(' ')).toBeGreaterThan(0);
    }

    // The new version equals the latest earlier one but for the items of dependsOn.
    const [earlier, added] = [await requestSchema('v2'), await requestSchema('v3')];
    expect(added.$id).toBe('https://schemas.handschuh.dev/sdlc/work-item-request/v3');
    const [earlierStructure, addedStructure] = [structure(earlier), structure(added)] as [Record<string, any>, Record<string, any>];
    const items = addedStructure.properties.dependsOn.items;
    delete addedStructure.properties.dependsOn.items;
    delete earlierStructure.properties.dependsOn.items;
    expect(addedStructure).toEqual(earlierStructure);
    expect(JSON.stringify(items)).toContain('"$ref":"https://schemas.handschuh.dev/sdlc/reference/v1');

    // The commands report a document with another entry as they report a repeated bare identifier.
    const fixture = await repositories();
    const report = async (entries: readonly string[]): Promise<readonly ProcessRun[]> => {
      await commitFiles(fixture.a, { [requestPathOf('WI-0002')]: requestText(entries) }, `request ${entries.join(' ')}`);
      const runs: ProcessRun[] = [];
      for (const args of [['work-item', 'list'], ['work-item', 'summary', '--work-item', 'WI-0002'], ['work-item', 'next']]) {
        runs.push(await runMain(args, fixture.a, fixture.home));
      }
      return runs;
    };
    const repeated = await report(['WI-0001', 'WI-0001']);
    expect(repeated.map((run) => run.code)).toEqual([1, 1, 1]);
    expect(await report([task])).toEqual(repeated);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-NEW-DECLARES
  it('WI-0384-10000000_TC-NEW-DECLARES work-item new stores one global reference for each form of a foreign work item and the bare id for its own', async () => {
    const fixture = await repositories();
    const third = globalReference(B, 'WI-0003');
    const expected = ['WI-0001', globalReference(B, 'WI-0002'), third];
    expect(await declare(fixture, ['WI-0001', 'B/WI-0002', third])).toEqual(expected);
    expect(await declare(fixture, ['WI-0001', `${B_REGISTRY_ID}/WI-0002`, third])).toEqual(expected);
    expect(await declare(fixture, ['A/WI-0001'])).toEqual(['WI-0001']);
    expect(await declare(fixture, [globalReference(A, 'WI-0001')])).toEqual(['WI-0001']);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-NEW-REFUSALS
  it('WI-0384-10000000_TC-NEW-REFUSALS work-item new refuses every dependency it cannot keep, with one line and no change', async () => {
    const fixture = await repositories();
    const first = await createRepository(join(fixture.parent, 'x'), 'twin', { origin: 'https://github.com/example/twin-x.git' });
    const second = await createRepository(join(fixture.parent, 'y'), 'twin', { origin: 'https://github.com/example/twin-y.git' });
    const unbound = await fixture.repository('unbound');
    const bound = await fixture.repository('bound');
    await commitFiles(bound, binding(BINDING_ID), 'bind');
    const gone = join(fixture.parent, 'gone');
    await writeRegistry(fixture.home, {
      ...fixture.registry,
      ['1'.repeat(32)]: [first],
      ['2'.repeat(32)]: [second],
      ['3'.repeat(32)]: [unbound],
      ['4'.repeat(32)]: [bound],
      ['5'.repeat(32)]: [gone],
    });
    // WI-0004 only in B's working tree, WI-0005 only on another branch of B.
    await git(fixture.b, ['switch', '--quiet', '-c', 'other']);
    await commitFiles(fixture.b, { [requestPathOf('WI-0005')]: '# On a branch\n' }, 'branch request');
    await git(fixture.b, ['switch', '--quiet', 'master']);
    await writeFileIn(fixture.b, requestPathOf('WI-0004'), '# Uncommitted\n');

    const refused = async (values: readonly string[], ...parts: readonly string[]): Promise<void> => {
      await expectRefusal(fixture, newArgs(values), ['--depends-on', values.at(-1)!, ...parts]);
    };
    await refused(['nowhere/WI-0002'], 'A', 'B', 'twin', 'unbound', 'bound', 'gone');
    await refused(['twin/WI-0002'], '1'.repeat(32), first, '2'.repeat(32), second);
    await refused(['B/WI-0004']);
    await refused(['B/WI-0005']);
    await refused(['B/WI-0099']);
    await refused([globalReference('github.com/example/gone', 'WI-0001')], gone);
    await refused(['WI-0001', globalReference(A, 'WI-0001')]);
    await refused(['B/WI-0002', globalReference(B, 'WI-0002')]);
    await refused(['unbound/WI-0001'], 'sdlc bind', 'origin');
    await refused([globalReference(`local/${basename(bound)}`, 'WI-0001')], globalReference(BINDING_ID, 'WI-0001'));
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-NEW-FILE
  it('WI-0384-10000000_TC-NEW-FILE work-item new --file commits global references byte for byte and checks them', async () => {
    const fixture = await repositories();
    const unbound = await fixture.repository('unbound');
    const bound = await fixture.repository('bound');
    await commitFiles(bound, binding(BINDING_ID), 'bind');
    await writeRegistry(fixture.home, { ...fixture.registry, ['3'.repeat(32)]: [unbound], ['4'.repeat(32)]: [bound] });
    const inputs = await temporaryDirectory('sdlc-wi0384-input-');
    const document = async (name: string, entries: readonly string[]): Promise<string> => {
      await writeFileIn(inputs, name, requestText(entries));
      return join(inputs, name);
    };
    for (const entries of [['WI-0001', globalReference(B, 'WI-0002')], [globalReference(A, 'WI-0001')]]) {
      const path = await document(`committed-${entries.length}.md`, entries);
      const run = await runMain(['work-item', 'new', '--file', path, '--json'], fixture.a, fixture.home);
      expect(run.code, run.stderr).toBe(0);
      expect(await committedRequest(fixture.a, (JSON.parse(run.stdout) as { workItemId: string }).workItemId)).toBe(await readFile(path, 'utf8'));
    }
    const refused: readonly (readonly [readonly string[], readonly string[]])[] = [
      [[globalReference(B, 'WI-0099')], [globalReference(B, 'WI-0099')]],
      [[globalReference('github.com/example/unregistered', 'WI-0001')], [globalReference('github.com/example/unregistered', 'WI-0001')]],
      [['WI-0001', globalReference(A, 'WI-0001')], [globalReference(A, 'WI-0001')]],
      // A repository with neither origin nor binding can only be referenced by its directory name.
      [[globalReference('local/unbound', 'WI-0001')], [globalReference('local/unbound', 'WI-0001'), 'sdlc bind']],
      [[globalReference('local/bound', 'WI-0001')], [globalReference('local/bound', 'WI-0001'), globalReference(BINDING_ID, 'WI-0001')]],
    ];
    for (const [index, [entries, parts]] of refused.entries()) {
      await expectRefusal(fixture, ['work-item', 'new', '--file', await document(`refused-${index}.md`, entries), '--json'], parts);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-EDIT-DEPENDENCIES
  it('WI-0384-10000000_TC-EDIT-DEPENDENCIES new edit adds and removes a foreign work item whatever form names it', async () => {
    const fixture = await repositories();
    const original = requestText(['WI-0001'], '# A comment that stays.\n');
    await commitFiles(fixture.a, { [requestPathOf('WI-0002')]: original }, 'request');
    const reference = globalReference(B, 'WI-0002');
    const edit = async (options: readonly string[]): Promise<{ readonly changed: boolean }> => {
      const run = await runMain(editArgs('WI-0002', options), fixture.a, fixture.home);
      expect(run.code, run.stderr).toBe(0);
      return JSON.parse(run.stdout) as { changed: boolean };
    };
    const added = original.replace('  - WI-0001\n', `  - WI-0001\n  - ${reference}\n`);

    expect((await edit(['--add-dependency', 'B/WI-0002'])).changed).toBe(true);
    expect(await committedRequest(fixture.a, 'WI-0002')).toBe(added);
    const tips = await branchTips(fixture.a);
    expect((await edit(['--add-dependency', reference])).changed).toBe(false);
    expect(await branchTips(fixture.a)).toBe(tips);

    expect((await edit(['--remove-dependency', 'B/WI-0002'])).changed).toBe(true);
    expect(await committedRequest(fixture.a, 'WI-0002')).toBe(original);
    await edit(['--add-dependency', reference]);
    expect((await edit(['--remove-dependency', reference])).changed).toBe(true);
    expect(await committedRequest(fixture.a, 'WI-0002')).toBe(original);

    await edit(['--add-dependency', reference]);
    await writeRegistry(fixture.home, { [A_REGISTRY_ID]: [fixture.a] });
    expect((await edit(['--remove-dependency', reference])).changed).toBe(true);
    expect(await committedRequest(fixture.a, 'WI-0002')).toBe(original);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-EDIT-REFUSALS
  it('WI-0384-10000000_TC-EDIT-REFUSALS new edit refuses the values it cannot keep and changes nothing', async () => {
    const fixture = await repositories();
    const first = await createRepository(join(fixture.parent, 'x'), 'twin', { origin: 'https://github.com/example/twin-x.git' });
    const second = await createRepository(join(fixture.parent, 'y'), 'twin', { origin: 'https://github.com/example/twin-y.git' });
    const unbound = await fixture.repository('unbound');
    await writeRegistry(fixture.home, { ...fixture.registry, ['1'.repeat(32)]: [first], ['2'.repeat(32)]: [second], ['3'.repeat(32)]: [unbound] });
    await commitFiles(fixture.a, { [requestPathOf('WI-0002')]: requestText(['WI-0001']) }, 'request');

    const added = ['nowhere/WI-0002', 'twin/WI-0002', 'B/WI-0099', 'unbound/WI-0001', globalReference('local/B', 'WI-0002'), 'A/WI-0002', globalReference(A, 'WI-0002')];
    for (const value of added) {
      await expectRefusal(fixture, editArgs('WI-0002', ['--add-dependency', value]), ['--add-dependency']);
    }
    const task = `sdlc://repo/${encodeURIComponent(B)}/WI-0002#steps%2FWI-0002-20000000-implementation.yaml%23task/WI-0002-20000000`;
    for (const value of [task, 'nowhere/WI-0002', 'twin/WI-0002']) {
      await expectRefusal(fixture, editArgs('WI-0002', ['--remove-dependency', value]), ['--remove-dependency']);
    }
    await expectRefusal(fixture, editArgs('WI-0002', ['--add-dependency', 'B/WI-0002', '--remove-dependency', globalReference(B, 'WI-0002')]), ['--add-dependency', '--remove-dependency']);
  }, TIMEOUT);
});
