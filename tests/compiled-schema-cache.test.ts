import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

// Document validation keeps compiled schemas in the process. These tests prove that a kept schema gives the findings a
// fresh one gives, and that it is not used once any file of its registry has changed.

const DIALECT = 'https://json-schema.org/draft/2020-12/schema';
const ROOT_SCHEMA = 'outer/outer.schema.json';
let root: string;

async function writeSchema(path: string, schema: Record<string, unknown>): Promise<void> {
  const file = join(root, 'schemas', path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ $schema: DIALECT, ...schema }));
}

const inner = (value: string): Record<string, unknown> => ({ $id: 'https://example.invalid/inner', type: 'string', const: value });
/** The findings without the path of the temporary document, which differs in every call. */
const validate = async (value: unknown): Promise<string[]> => (await validateAgainstSchema(ROOT_SCHEMA, value, root)).map((finding) => finding.replace(/FAIL \S+/u, 'FAIL <document>'));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sdlc-compiled-schema-cache-'));
  await writeSchema(ROOT_SCHEMA, {
    $id: 'https://example.invalid/outer',
    type: 'object',
    properties: { name: { $ref: 'https://example.invalid/inner' }, note: { type: 'string', format: 'not-a-known-format' } },
  });
  await writeSchema('inner/inner.schema.json', inner('one'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('compiled schemas kept in the process', () => {
  it('reports the same findings for a repeated document, the warnings of compiling included', async () => {
    const first = await validate({ name: 'bad' });
    expect(first).toEqual([expect.stringContaining('not-a-known-format')]);
    expect(first[0]).toContain('/name [const] must be equal to constant');
    expect(await validate({ name: 'bad' })).toEqual(first);
    expect(await validate({ name: 'one' })).toEqual([]);
    expect(await validate({ name: 'bad' })).toEqual(first);
  });

  it('uses the new content after a referenced schema changes to one of the same size', async () => {
    expect(await validate({ name: 'one' })).toEqual([]);
    await writeSchema('inner/inner.schema.json', inner('two'));
    expect(await validate({ name: 'one' })).toEqual([expect.stringContaining('/name [const]')]);
    expect(await validate({ name: 'two' })).toEqual([]);
  });

  it('reports a schema that stops compiling, and recovers when it is restored', async () => {
    expect(await validate({ name: 'one' })).toEqual([]);
    await rm(join(root, 'schemas', 'inner'), { recursive: true });
    expect(await validate({ name: 'one' })).toEqual([expect.stringContaining('[schema]')]);
    await writeSchema('inner/inner.schema.json', inner('one'));
    expect(await validate({ name: 'one' })).toEqual([]);
  });
});
