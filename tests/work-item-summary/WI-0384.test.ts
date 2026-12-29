/** WI-0384: `work-item list` and `summary` show the dependencies of a work item that waits on another repository. */
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  commitFiles,
  createRepository,
  globalReference,
  removeTemporaryDirectories,
  runMain,
  temporaryDirectory,
  workItemRecord,
  writeRegistry,
} from '../support/repository-registry.js';

const TIMEOUT = 60_000;
const LIST_SCHEMA = 'sdlc-cli-work-item-list/v1/sdlc-cli-work-item-list.schema.json';
const SUMMARY_SCHEMA = 'sdlc-cli-work-item-summary/v2/sdlc-cli-work-item-summary.schema.json';

afterEach(removeTemporaryDirectories);

function requestText(dependsOn: readonly string[]): string {
  return `---\ntitle: A request\npriority: medium\ndependsOn:\n${dependsOn.map((entry) => `  - ${entry}\n`).join('')}---\n\nA request.\n`;
}

describe('the dependency line of list and summary (WI-0384)', () => {
  // SDLC-TEST-CASE: WI-0384-10000000_TC-LIST-AND-SUMMARY
  it('WI-0384-10000000_TC-LIST-AND-SUMMARY list and summary show the dependencies of an item that waits on another repository', async () => {
    const parent = await temporaryDirectory('sdlc-wi0384-summary-');
    const home = await temporaryDirectory('sdlc-wi0384-home-');
    const a = await createRepository(parent, 'A', { origin: 'https://github.com/example/a.git', workItems: { 'WI-0001': { status: 'planned' } } });
    const b = await createRepository(parent, 'B', { origin: 'https://github.com/example/b.git', requestId: 'WI-0002' });
    await writeRegistry(home, { ['1'.repeat(32)]: [a], ['2'.repeat(32)]: [b] });
    const foreign = ['WI-0001', globalReference('github.com/example/b', 'WI-0002')];
    await commitFiles(a, {
      '.docs/work-items/WI-0002/work-item-request.md': requestText(foreign),
      '.docs/work-items/WI-0003/work-item.json': await workItemRecord(a, 'WI-0003', 'planned', foreign),
      '.docs/work-items/WI-0004/work-item-request.md': requestText(['WI-0001']),
      '.docs/work-items/WI-0005/work-item.json': await workItemRecord(a, 'WI-0005', 'planned', ['WI-0001']),
    }, 'work items');

    const output = async (args: readonly string[]): Promise<string> => {
      const run = await runMain(args, a, home);
      expect(run.code, `${args.join(' ')}: ${run.stderr}`).toBe(0);
      return run.stdout;
    };
    const line = 'Depends on: WI-0001, B/WI-0002';

    const listed = (await output(['work-item', 'list'])).split('\n');
    const listReport = JSON.parse(await output(['work-item', 'list', '--json'])) as { items: { workItemId: string; dependsOn?: string[] }[] };
    expect(await validateAgainstSchema(LIST_SCHEMA, listReport)).toEqual([]);
    expect(listed.filter((entry) => entry.includes('Depends on'))).toHaveLength(2);
    for (const id of ['WI-0002', 'WI-0003']) {
      const at = listed.findIndex((entry) => entry.trimStart().startsWith(`${id} `));
      expect(listed[at + 1]?.trim(), id).toBe(line);
      expect(listReport.items.find((item) => item.workItemId === id)?.dependsOn, id).toEqual(foreign);
      const summary = (await output(['work-item', 'summary', '--work-item', id])).split('\n');
      expect(summary.filter((entry) => entry.trim() === line), id).toHaveLength(1);
      const report = JSON.parse(await output(['work-item', 'summary', '--work-item', id, '--json'])) as { dependsOn?: string[] };
      expect(report.dependsOn, id).toEqual(foreign);
      expect(await validateAgainstSchema(SUMMARY_SCHEMA, report), id).toEqual([]);
    }
    for (const id of ['WI-0004', 'WI-0005']) {
      expect(listReport.items.find((item) => item.workItemId === id), id).not.toHaveProperty('dependsOn');
      expect(await output(['work-item', 'summary', '--work-item', id])).not.toContain('Depends on');
      const report = JSON.parse(await output(['work-item', 'summary', '--work-item', id, '--json'])) as Record<string, unknown>;
      expect(report, id).not.toHaveProperty('dependsOn');
      expect(await validateAgainstSchema(SUMMARY_SCHEMA, report), id).toEqual([]);
    }
  }, TIMEOUT);
});
