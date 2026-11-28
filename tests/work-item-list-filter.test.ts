/**
 * WI-0042: `sdlc work-item list` --status, --search, --sort, and --limit.
 *
 * Every test runs main() from src/cli/main.ts in a temporary fixture repository (FIX-LIST-REPO);
 * no test reads the repository's own .docs/work-items data.
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { discoverWorkItems, WORK_ITEM_LIST_SCHEMA } from '../src/core/discovery.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { createWorkItemFixtureRepository, removeFixtureRepository } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIST_RESPONSE_SCHEMA = 'sdlc-cli-work-item-list/v1/sdlc-cli-work-item-list.schema.json';
const ALL_IDS = ['WI-0001', 'WI-0002', 'WI-0003', 'WI-0004', 'WI-0010', 'WI-0011'];

function record(workItemId: string, status: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ workItemId, status, title: `Fixture ${workItemId}`, ...extra }, null, 2)}\n`;
}

/** FIX-LIST-REPO: qualified and request-only work items with known statuses and unique content tokens. */
const LIST_FIXTURE_FILES: Readonly<Record<string, string>> = {
  '.docs/work-items/WI-0001/work-item.json': record('WI-0001', 'complete', { note: 'json-only-token' }),
  '.docs/work-items/WI-0002/work-item.json': record('WI-0002', 'planned', { note: 'shared-token' }),
  '.docs/work-items/WI-0002/steps/WI-0002-10000000.yaml': 'taskUid: WI-0002-10000000\nnote: yaml-steps-token\n',
  '.docs/work-items/WI-0002/steps/notes.txt': 'txt-steps-token\n',
  '.docs/work-items/WI-0003/work-item-request.md': '# Fixture request WI-0003\n\nrequest-only-token and the literal a.b/c\n',
  '.docs/work-items/WI-0004/work-item.json': record('WI-0004', 'blocked', { note: 'shared-token axb/c' }),
  '.docs/work-items/WI-0010/work-item.json': record('WI-0010', 'planned', { note: 'shared-token Needle-Token' }),
  '.docs/work-items/WI-0011/work-item-request.md': '# Fixture request WI-0011\n\nRequest body.\n',
};

async function createListFixture(): Promise<string> {
  const root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-filter-', files: LIST_FIXTURE_FILES });
  await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  return root;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

async function run(root: string, args: readonly string[]): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(root);
    const code = await main(['work-item', 'list', ...args]);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

interface ListReport {
  readonly schema: string;
  readonly items: Array<{ workItemId: string; status: string; title: string; path: string }>;
  readonly findings: string[];
}

function report(result: RunResult): ListReport {
  return JSON.parse(result.stdout.join('\n')) as ListReport;
}

async function ids(root: string, args: readonly string[]): Promise<string[]> {
  const result = await run(root, [...args, '--json']);
  expect(result.code, `${args.join(' ')} exit code`).toBe(0);
  const parsed = report(result);
  expect(parsed.findings).toEqual([]);
  return parsed.items.map((item) => item.workItemId);
}

async function expectRejected(root: string, args: readonly string[], ...stderrFragments: string[]): Promise<RunResult> {
  const result = await run(root, args);
  expect(result.code, `${args.join(' ')} exit code`).toBe(1);
  expect(result.stdout, `${args.join(' ')} stdout`).toEqual([]);
  for (const fragment of stderrFragments) expect(result.stderr.join('\n'), `${args.join(' ')} stderr`).toContain(fragment);
  return result;
}

const PLAIN_LINE = /^ {2}(\S+) {2}(.{12}) (.+) \((.+)\)$/u;

async function snapshot(root: string): Promise<{ files: Record<string, string>; status: string }> {
  const files: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[relative(root, path)] = (await readFile(path)).toString('base64');
    }
  };
  await walk(root);
  const status = (await execFileAsync('git', ['-C', root, 'status', '--porcelain', '--ignored'], { encoding: 'utf8' })).stdout;
  return { files, status };
}

describe('work-item list filtering, sorting, and limiting', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createListFixture();
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0042-10000000_TC-LIMIT-BOUNDARIES
  it('WI-0042-10000000_TC-LIMIT-BOUNDARIES caps results at --limit including boundary values', async () => {
    expect(await ids(root, ['--limit', '1'])).toEqual(['WI-0001']);
    expect(await ids(root, ['--limit', '3'])).toEqual(['WI-0001', 'WI-0002', 'WI-0003']);
    expect(await ids(root, ['--limit', '100'])).toEqual(ALL_IDS);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-LIMIT-INVALID
  it('WI-0042-10000000_TC-LIMIT-INVALID rejects zero, negative, non-integer, and repeated --limit values', async () => {
    for (const value of ['0', '-1', '1.5', 'abc']) {
      await expectRejected(root, ['--limit', value], '--limit');
      await expectRejected(root, ['--limit', value, '--json'], '--limit');
    }
    await expectRejected(root, ['--limit', '1', '--limit', '2', '--json'], '--limit');
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-STATUS-SELECTION
  it('WI-0042-10000000_TC-STATUS-SELECTION selects items by one or more --status values including written', async () => {
    const plannedRun = await run(root, ['--status', 'planned', '--json']);
    expect(plannedRun.code).toBe(0);
    const planned = report(plannedRun);
    expect(planned.items.map((item) => item.workItemId)).toEqual(['WI-0002', 'WI-0010']);
    expect(planned.items.every((item) => item.status === 'planned')).toBe(true);
    expect(planned.findings).toEqual([]);

    const writtenRun = await run(root, ['--status', 'written', '--json']);
    expect(writtenRun.code).toBe(0);
    const written = report(writtenRun);
    expect(written.items.map((item) => item.workItemId)).toEqual(['WI-0003', 'WI-0011']);
    expect(written.items.every((item) => item.status === 'written' && item.path.endsWith('/work-item-request.md'))).toBe(true);
    expect(written.findings).toEqual([]);

    const unionRun = await run(root, ['--status', 'complete', '--status', 'written', '--json']);
    expect(unionRun.code).toBe(0);
    const union = report(unionRun);
    expect(union.items.map((item) => item.workItemId)).toEqual(['WI-0001', 'WI-0003', 'WI-0011']);
    expect(union.findings).toEqual([]);
    expect(union.items.every((item) => item.status === 'complete' || item.status === 'written')).toBe(true);

    const plain = await run(root, ['--status', 'written']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toEqual([
      'Work items:',
      `  WI-0003  ${'written'.padEnd(12)} Fixture request WI-0003 (.docs/work-items/WI-0003/work-item-request.md)`,
      `  WI-0011  ${'written'.padEnd(12)} Fixture request WI-0011 (.docs/work-items/WI-0011/work-item-request.md)`,
    ]);
    expect(plain.stderr).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-STATUS-UNKNOWN
  it('WI-0042-10000000_TC-STATUS-UNKNOWN rejects unknown --status values', async () => {
    const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/work-item/v3/work-item.schema.json'), 'utf8')) as {
      properties: { status: { enum: string[] } };
    };
    for (const [args, rejected] of [
      [['--status', 'done', '--json'], 'done'],
      [['--status', 'Complete'], 'Complete'],
      [['--status', 'planned', '--status', 'done'], 'done'],
    ] as const) {
      const result = await expectRejected(root, args, '--status', rejected, 'written');
      for (const status of schema.properties.status.enum) expect(result.stderr.join('\n')).toContain(status);
    }
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-STATUS-NO-MATCH
  it('WI-0042-10000000_TC-STATUS-NO-MATCH returns an empty list for a valid status no item has', async () => {
    const json = await run(root, ['--status', 'deferred', '--json']);
    expect(json.code).toBe(0);
    expect(report(json)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, items: [], findings: [] });

    const plain = await run(root, ['--status', 'deferred']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toEqual(['Work items:', '  none']);
    expect(plain.stderr).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-SEARCH-CONTENT
  it('WI-0042-10000000_TC-SEARCH-CONTENT matches literal content in any file under the work-item directory', async () => {
    expect(await ids(root, ['--search', 'json-only-token'])).toEqual(['WI-0001']);
    expect(await ids(root, ['--search', 'request-only-token'])).toEqual(['WI-0003']);
    expect(await ids(root, ['--search', 'yaml-steps-token'])).toEqual(['WI-0002']);
    expect(await ids(root, ['--search', 'txt-steps-token'])).toEqual(['WI-0002']);
    expect(await ids(root, ['--search', 'a.b/c'])).toEqual(['WI-0003']);
    expect(await ids(root, ['--search', 'needle-token'])).toEqual([]);
    expect(await ids(root, ['--search', 'Needle-Token'])).toEqual(['WI-0010']);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-SEARCH-NO-MATCH
  it('WI-0042-10000000_TC-SEARCH-NO-MATCH returns an empty list when --search matches nothing', async () => {
    const json = await run(root, ['--search', 'no-such-content-anywhere', '--json']);
    expect(json.code).toBe(0);
    expect(report(json)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, items: [], findings: [] });
    expect(json.stderr).toEqual([]);

    const plain = await run(root, ['--search', 'no-such-content-anywhere']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toEqual(['Work items:', '  none']);
    expect(plain.stderr).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-SEARCH-INVALID
  it('WI-0042-10000000_TC-SEARCH-INVALID rejects empty and repeated --search values', async () => {
    await expectRejected(root, ['--search', '', '--json'], '--search');
    await expectRejected(root, ['--search', 'alpha', '--search', 'beta', '--json'], '--search');
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-SORT-ORDER
  it('WI-0042-10000000_TC-SORT-ORDER orders items ascending by default and on asc, reversed on desc', async () => {
    const unsorted = await ids(root, []);
    const ascending = await ids(root, ['--sort', 'asc']);
    const descending = await ids(root, ['--sort', 'desc']);
    expect(unsorted).toEqual(ALL_IDS);
    expect(ascending).toEqual(ALL_IDS);
    expect(ascending.indexOf('WI-0003')).toBeLessThan(ascending.indexOf('WI-0010'));
    expect(descending).toEqual([...ALL_IDS].reverse());
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-SORT-THEN-LIMIT
  it('WI-0042-10000000_TC-SORT-THEN-LIMIT applies --sort before --limit', async () => {
    expect(await ids(root, ['--sort', 'desc', '--limit', '2'])).toEqual(['WI-0011', 'WI-0010']);
    expect(await ids(root, ['--sort', 'asc', '--limit', '2'])).toEqual(['WI-0001', 'WI-0002']);
    expect(await ids(root, ['--limit', '2', '--sort', 'desc'])).toEqual(['WI-0011', 'WI-0010']);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-SORT-INVALID
  it('WI-0042-10000000_TC-SORT-INVALID rejects unsupported and repeated --sort values', async () => {
    for (const value of ['up', 'ASC', '']) await expectRejected(root, ['--sort', value, '--json'], '--sort');
    await expectRejected(root, ['--sort', 'asc', '--sort', 'desc', '--json'], '--sort');
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-FILTER-COMBINATIONS
  it('WI-0042-10000000_TC-FILTER-COMBINATIONS combines selector, status, search, sort, and limit', async () => {
    expect(await ids(root, ['--status', 'written', '--limit', '1'])).toEqual(['WI-0003']);
    expect(await ids(root, ['--status', 'planned', '--search', 'shared-token', '--sort', 'desc', '--limit', '1'])).toEqual(['WI-0010']);
    expect(await ids(root, ['--status', 'planned', '--status', 'blocked', '--search', 'shared-token'])).toEqual(['WI-0002', 'WI-0004', 'WI-0010']);
    expect(await ids(root, ['--work-item', 'WI-0001', '--status', 'complete'])).toEqual(['WI-0001']);
    expect(await ids(root, ['--work-item', 'WI-0001', '--status', 'planned'])).toEqual([]);
    expect(await ids(root, ['--work-item', 'WI-0001', '--search', 'request-only-token'])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-WORK-ITEM-UNKNOWN
  it('WI-0042-10000000_TC-WORK-ITEM-UNKNOWN reports unknown, malformed, and repeated --work-item selectors', async () => {
    const json = await run(root, ['--work-item', 'WI-9999', '--json']);
    expect(json.code).toBe(1);
    expect(report(json)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, items: [], findings: ['Work item not found: WI-9999'] });

    const plain = await run(root, ['--work-item', 'WI-9999']);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toEqual(['Work items:', '  none']);
    expect(plain.stderr).toEqual(['Finding: Work item not found: WI-9999']);

    await expectRejected(root, ['--work-item', 'wi-1', '--json'], 'wi-1');
    const repeated = await expectRejected(root, ['--work-item', 'WI-0001', '--work-item', 'WI-0002', '--json']);
    expect(repeated.stderr).toEqual(['Duplicate --work-item option.']);
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-JSON-CONTRACT
  it('WI-0042-10000000_TC-JSON-CONTRACT keeps filtered JSON output conformant with cli-work-item-list/v1', async () => {
    const shapes: ReadonlyArray<readonly string[]> = [
      ['--status', 'planned'],
      ['--search', 'shared-token'],
      ['--sort', 'desc', '--limit', '2'],
      ['--status', 'deferred'],
      ['--work-item', 'WI-9999'],
    ];
    for (const args of shapes) {
      const result = await run(root, [...args, '--json']);
      const document = report(result);
      expect(document.schema).toBe(WORK_ITEM_LIST_SCHEMA);
      await expect(validateAgainstSchema(LIST_RESPONSE_SCHEMA, document, repositoryRoot), args.join(' ')).resolves.toEqual([]);
    }
    for (const args of shapes.slice(0, 3)) {
      const result = await run(root, args);
      expect(result.stdout[0]).toBe('Work items:');
      const lines = result.stdout.slice(1);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const match = PLAIN_LINE.exec(line);
        expect(match, line).not.toBeNull();
        expect(match![2]!.trimEnd().length).toBeGreaterThan(0);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-UNFILTERED-REGRESSION
  it('WI-0042-10000000_TC-UNFILTERED-REGRESSION keeps unfiltered listing, discovery findings, and read-only behavior unchanged', async () => {
    const regression = await createListFixture();
    try {
      const checkedRun = async (args: readonly string[]): Promise<RunResult> => {
        const before = await snapshot(regression);
        const result = await run(regression, args);
        expect(await snapshot(regression), `${args.join(' ')} changed the repository`).toEqual(before);
        return result;
      };

      const unfiltered = await checkedRun(['--json']);
      expect(unfiltered.code).toBe(0);
      expect(report(unfiltered)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, ...await discoverWorkItems(regression) });
      expect(report(unfiltered).items.find((item) => item.workItemId === 'WI-0003')).toEqual({
        workItemId: 'WI-0003',
        status: 'written',
        title: 'Fixture request WI-0003',
        path: '.docs/work-items/WI-0003/work-item-request.md',
      });

      const missingRecord = join(regression, '.docs', 'work-items', 'WI-0012');
      await mkdir(missingRecord, { recursive: true });
      await writeFile(join(missingRecord, 'notes.txt'), 'neither record\n');
      const expectedFinding = `Work item record not found: ${join(missingRecord, 'work-item.json')}`;

      const withFinding = await checkedRun(['--json']);
      expect(withFinding.code).toBe(1);
      expect(report(withFinding)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, ...await discoverWorkItems(regression) });
      expect(report(withFinding).findings).toEqual([expectedFinding]);

      const filtered = await checkedRun(['--status', 'planned', '--json']);
      expect(filtered.code).toBe(1);
      expect(report(filtered).items.map((item) => item.workItemId)).toEqual(['WI-0002', 'WI-0010']);
      expect(report(filtered).findings).toEqual([expectedFinding]);

      const plain = await checkedRun([]);
      expect(plain.code).toBe(1);
      expect(plain.stderr).toEqual([`Finding: ${expectedFinding}`]);
    } finally {
      await removeFixtureRepository(regression);
    }
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-QUALITY-GATES
  it('WI-0042-10000000_TC-QUALITY-GATES keeps WI-0042 commits out of non-goal paths and the test gate on vitest run', async () => {
    const forbidden = [
      'schemas/sdlc-cli-work-item-list/v2',
      'src/core/collection-list.ts',
      'src/cli/command-runner.ts',
      'src/cli/commands/work-item/collection-list.command.ts',
      'src/cli/commands/task',
      'schemas/work-item',
      'schemas/sdlc-task-envelope',
    ];
    const subjects = (await execFileAsync('git', ['-C', repositoryRoot, 'log', '--no-merges', '--format=%s', 'HEAD', '--', ...forbidden], { encoding: 'utf8' })).stdout;
    expect(subjects.split('\n').filter((subject) => subject.startsWith('WI-0042:'))).toEqual([]);
    const packageJson = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(packageJson.scripts).toMatchObject({ test: 'vitest run', typecheck: 'tsc --noEmit', build: 'tsc' });
  });
});
