/**
 * `repository.root` of a work item is an absolute path or a `~/` path, in every work-item schema version, and the
 * planner is told to write a root below the home directory in the `~/` form.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { agentBody, repositoryRoot } from './support/agent-definitions.js';

describe.each(['v2', 'v3', 'v4'])('work-item/%s repository.root', (version) => {
  const schemaPath = `work-item/${version}/work-item.schema.json`;

  async function findings(root: string): Promise<string[]> {
    const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas', schemaPath), 'utf8')) as { examples: Array<Record<string, any>> };
    const record = structuredClone(schema.examples[0]!);
    record.repository.root = root;
    return [...await validateAgainstSchema(schemaPath, record, repositoryRoot)];
  }

  it.each(['/repository', '/home/user/src/github/sdlc', '~/src/github/sdlc'])('accepts %s', async (root) => {
    expect(await findings(root)).toEqual([]);
  });

  it.each(['', '/', '~', '~/', '~user/src', 'src/github/sdlc', './~/src'])('rejects "%s"', async (root) => {
    expect((await findings(root)).join('\n')).toContain('/repository/root [pattern]');
  });
});

it('the planner writes a root below the home directory as ~/', async () => {
  const body = (await agentBody('sdlc-planner.md')).replace(/\s+/gu, ' ');
  expect(body).toContain('`repository.root` is the path of the main checkout; below the home directory write it as `~/...`');
});
