/**
 * WI-0042: `sdlc work-item list` --status, --search, --sort, and --limit.
 *
 * Every test runs main() from src/cli/main.ts in a temporary fixture repository (FIX-LIST-REPO);
 * no test reads the repository's own .docs/work-items data.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

const PLAIN_LINE = /^ {2}(\S+) {2}(.{12}) (.+)$/u;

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
      `  WI-0003  ${'written'.padEnd(12)} ${'medium'.padEnd(6)} Fixture request WI-0003`,
      `  WI-0011  ${'written'.padEnd(12)} ${'medium'.padEnd(6)} Fixture request WI-0011`,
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

      // WI-0255: a directory without work-item-request.md, work-item.json or a task record is not an sdlc work item.
      const missingRecord = join(regression, '.docs', 'work-items', 'WI-0012');
      await mkdir(missingRecord, { recursive: true });
      await writeFile(join(missingRecord, 'notes.txt'), 'neither record\n');

      const withFinding = await checkedRun(['--json']);
      expect(withFinding.code).toBe(0);
      expect(report(withFinding)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, ...await discoverWorkItems(regression) });
      expect(report(withFinding).findings).toEqual([]);

      const filtered = await checkedRun(['--status', 'planned', '--json']);
      expect(filtered.code).toBe(0);
      expect(report(filtered).items.map((item) => item.workItemId)).toEqual(['WI-0002', 'WI-0010']);
      expect(report(filtered).findings).toEqual([]);

      const plain = await checkedRun([]);
      expect(plain.code).toBe(0);
      expect(plain.stderr).toEqual([]);
    } finally {
      await removeFixtureRepository(regression);
    }
  });
});

/**
 * WI-0078: plain `work-item list` lines drop the record path and fit titles to the terminal width.
 *
 * FIX-WIDTH-REPO is separate from FIX-LIST-REPO so the WI-0042 id lists stay unchanged. No item
 * states a priority, so every line prefix `  <id>  <status padded to 12> medium ` is 31 characters,
 * and all titles are ASCII.
 */
const WIDTH = 60;
const WIDTH_PREFIX_LENGTH = 31;
const LONG_TITLE = `Long title ${'x'.repeat(100)}`;

interface WidthItem {
  readonly workItemId: string;
  readonly status: string;
  readonly title: string;
  readonly path: string;
}

const WIDTH_ITEMS: readonly WidthItem[] = [
  { workItemId: 'WI-0001', status: 'planned', title: 'Short qualified title', path: '.docs/work-items/WI-0001/work-item.json' },
  { workItemId: 'WI-0002', status: 'written', title: 'Short request title', path: '.docs/work-items/WI-0002/work-item-request.md' },
  { workItemId: 'WI-0003', status: 'active', title: 'T'.repeat(WIDTH - WIDTH_PREFIX_LENGTH), path: '.docs/work-items/WI-0003/work-item.json' },
  { workItemId: 'WI-0004', status: 'complete', title: 'U'.repeat(WIDTH + 1 - WIDTH_PREFIX_LENGTH), path: '.docs/work-items/WI-0004/work-item.json' },
  { workItemId: 'WI-0005', status: 'written', title: LONG_TITLE, path: '.docs/work-items/WI-0005/work-item-request.md' },
];

function widthItem(workItemId: string): WidthItem {
  const item = WIDTH_ITEMS.find((candidate) => candidate.workItemId === workItemId);
  if (!item) throw new Error(`No width fixture item ${workItemId}`);
  return item;
}

/** The unshortened plain line of a fixture item: `  <id>  <status padded to 12> medium <title>`. */
function fullLine(item: WidthItem): string {
  return `  ${item.workItemId}  ${item.status.padEnd(12)} ${'medium'.padEnd(6)} ${item.title}`;
}

function widthFixtureFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const item of WIDTH_ITEMS) {
    files[item.path] = item.path.endsWith('work-item-request.md')
      ? `# ${item.title}\n\nRequest body.\n`
      : `${JSON.stringify({ workItemId: item.workItemId, status: item.status, title: item.title }, null, 2)}\n`;
  }
  return files;
}

/** The terminal state standard output presents to the command: a terminal of `columns`, or not a terminal. */
type TerminalState = { readonly terminal: true; readonly columns: number } | { readonly terminal: false };

/** Run `work-item list` with standard output set to `state`, restoring the previous isTTY and columns afterwards. */
async function runWithTerminal(root: string, state: TerminalState, args: readonly string[]): Promise<RunResult> {
  const stdout = process.stdout as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>(
    ['isTTY', 'columns'].map((key) => [key, Object.getOwnPropertyDescriptor(stdout, key)]),
  );
  Object.defineProperty(stdout, 'isTTY', { value: state.terminal, configurable: true, writable: true });
  Object.defineProperty(stdout, 'columns', { value: state.terminal ? state.columns : undefined, configurable: true, writable: true });
  try {
    return await run(root, args);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(stdout, key, descriptor);
      else delete stdout[key];
    }
  }
}

describe('WI-0078 work-item list lines without record paths, fitted to the terminal width', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-width-', files: widthFixtureFiles() });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0078-10000000_TC-PATH-DROPPED
  it('WI-0078-10000000_TC-PATH-DROPPED prints qualified and request-only item lines without the record path', async () => {
    for (const workItemId of ['WI-0001', 'WI-0002']) {
      const item = widthItem(workItemId);
      for (const state of [{ terminal: false }, { terminal: true, columns: 200 }] as const) {
        const label = `${workItemId} ${JSON.stringify(state)}`;
        const result = await runWithTerminal(root, state, ['--work-item', workItemId]);
        expect(result.code, label).toBe(0);
        expect(result.stderr, label).toEqual([]);
        expect(result.stdout, label).toEqual(['Work items:', `  ${workItemId}  ${item.status.padEnd(12)} ${'medium'.padEnd(6)} ${item.title}`]);
        const line = result.stdout[1]!;
        const afterTitle = line.slice(line.indexOf(item.title) + item.title.length);
        for (const forbidden of ['work-item.json', 'work-item-request.md', '.docs/work-items']) expect(line, label).not.toContain(forbidden);
        expect(afterTitle, label).not.toContain('(');
      }
    }
    expect(widthItem('WI-0002').status).toBe('written');
  });

  // SDLC-TEST-CASE: WI-0078-10000000_TC-WIDTH-FITS
  it('WI-0078-10000000_TC-WIDTH-FITS prints titles in full when the line fits the terminal, including a line exactly as wide', async () => {
    const result = await runWithTerminal(root, { terminal: true, columns: WIDTH }, []);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    for (const workItemId of ['WI-0001', 'WI-0002', 'WI-0003']) {
      expect(result.stdout, workItemId).toContain(fullLine(widthItem(workItemId)));
    }
    expect(result.stdout).toContain('  WI-0003  active       medium ' + 'T'.repeat(29));
    expect(result.stdout.find((line) => line.startsWith('  WI-0003  '))!.length).toBe(WIDTH);
    for (const line of result.stdout.slice(1)) expect(line.length, line).toBeLessThanOrEqual(WIDTH);
  });

  // SDLC-TEST-CASE: WI-0078-10000000_TC-WIDTH-SHORTENS
  it('WI-0078-10000000_TC-WIDTH-SHORTENS shortens lines too wide for the terminal to exactly its width', async () => {
    const result = await runWithTerminal(root, { terminal: true, columns: WIDTH }, []);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toHaveLength(1 + WIDTH_ITEMS.length);
    expect(result.stdout[0]).toBe('Work items:');
    expect(fullLine(widthItem('WI-0004')).length).toBe(WIDTH + 1);
    expect(fullLine(widthItem('WI-0005')).length).toBeGreaterThan(120);
    for (const workItemId of ['WI-0004', 'WI-0005']) {
      const item = widthItem(workItemId);
      const expected = fullLine(item).slice(0, WIDTH);
      expect(expected.length).toBe(WIDTH);
      expect(expected.startsWith(`  ${workItemId}  ${item.status.padEnd(12)} ${'medium'.padEnd(6)} `)).toBe(true);
      expect(result.stdout.filter((line) => line.startsWith(`  ${workItemId}  `)), workItemId).toEqual([expected]);
    }
  });

  // SDLC-TEST-CASE: WI-0078-10000000_TC-NOT-TERMINAL-FULL
  it('WI-0078-10000000_TC-NOT-TERMINAL-FULL prints every title in full when standard output is not a terminal', async () => {
    const result = await runWithTerminal(root, { terminal: false }, []);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toEqual(['Work items:', ...WIDTH_ITEMS.map(fullLine)]);
    expect(LONG_TITLE.length).toBeGreaterThan(50);
    const long = result.stdout.find((line) => line.startsWith('  WI-0005  '))!;
    expect(long.endsWith(LONG_TITLE)).toBe(true);
    expect(long.length).toBeGreaterThan(120);
  });

  // SDLC-TEST-CASE: WI-0078-10000000_TC-JSON-UNCHANGED
  it('WI-0078-10000000_TC-JSON-UNCHANGED keeps full titles and paths in JSON output on a narrow terminal', async () => {
    const result = await runWithTerminal(root, { terminal: true, columns: WIDTH }, ['--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    const document = report(result);
    expect(document.schema).toBe(WORK_ITEM_LIST_SCHEMA);
    await expect(validateAgainstSchema(LIST_RESPONSE_SCHEMA, document, repositoryRoot)).resolves.toEqual([]);
    expect(document.findings).toEqual([]);
    expect(document.items).toEqual(WIDTH_ITEMS.map((item) => ({ ...item })));
    expect(document.items.find((item) => item.workItemId === 'WI-0005')!.title).toBe(LONG_TITLE);
  });
});

/**
 * WI-0158: `sdlc work-item list --priority`.
 *
 * FIX-PRIORITY-REPO is separate from FIX-LIST-REPO and FIX-WIDTH-REPO so their id lists stay
 * unchanged. Priorities are stated in work-item.json (WI-0001 to WI-0003) and in request front
 * matter (WI-0005, WI-0006); WI-0004 (work-item.json) and WI-0007 (`# Title` request) state none
 * and count as `medium`. No item states `high`.
 */
const PRIORITY_VALUES = ['urgent', 'high', 'medium', 'low', 'nit'] as const;

function priorityRequest(title: string, priority: string, body: string): string {
  return `---\ntitle: ${title}\npriority: ${priority}\n---\n\n${body}\n`;
}

const PRIORITY_FIXTURE_FILES: Readonly<Record<string, string>> = {
  '.docs/work-items/WI-0001/work-item.json': record('WI-0001', 'planned', { priority: 'urgent' }),
  '.docs/work-items/WI-0002/work-item.json': record('WI-0002', 'active', { priority: 'medium' }),
  '.docs/work-items/WI-0003/work-item.json': record('WI-0003', 'planned', { priority: 'low', note: 'combo-token' }),
  '.docs/work-items/WI-0004/work-item.json': record('WI-0004', 'planned'),
  '.docs/work-items/WI-0005/work-item-request.md': priorityRequest('Fixture request WI-0005', 'urgent', 'combo-token request body.'),
  '.docs/work-items/WI-0006/work-item-request.md': priorityRequest('Fixture request WI-0006', 'nit', 'Request body.'),
  '.docs/work-items/WI-0007/work-item-request.md': '# Fixture request WI-0007\n\nRequest body.\n',
};

describe('WI-0158 work-item list --priority filter', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-priority-', files: PRIORITY_FIXTURE_FILES });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0158-10000000_TC-PRIORITY-SELECTION
  it('WI-0158-10000000_TC-PRIORITY-SELECTION selects work items by one or more --priority values, counting items that state none as medium', async () => {
    expect(await ids(root, ['--priority', 'urgent'])).toEqual(['WI-0001', 'WI-0005']);
    expect(await ids(root, ['--priority', 'medium'])).toEqual(['WI-0002', 'WI-0004', 'WI-0007']);
    expect(await ids(root, ['--priority', 'low', '--priority', 'nit'])).toEqual(['WI-0003', 'WI-0006']);
    expect(await ids(root, ['--priority', 'nit', '--priority', 'low'])).toEqual(['WI-0003', 'WI-0006']);

    const plain = await run(root, ['--priority', 'urgent']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toEqual([
      'Work items:',
      `  WI-0001  ${'planned'.padEnd(12)} ${'urgent'.padEnd(6)} Fixture WI-0001`,
      `  WI-0005  ${'written'.padEnd(12)} ${'urgent'.padEnd(6)} Fixture request WI-0005`,
    ]);
    expect(plain.stderr).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0158-10000000_TC-PRIORITY-COMBINED
  it('WI-0158-10000000_TC-PRIORITY-COMBINED combines --priority with the other filters, sort, and limit, and lists nothing for an unused priority', async () => {
    expect(await ids(root, ['--status', 'planned'])).toEqual(['WI-0001', 'WI-0003', 'WI-0004']);
    expect(await ids(root, ['--priority', 'urgent', '--status', 'planned'])).toEqual(['WI-0001']);
    expect(await ids(root, ['--search', 'combo-token'])).toEqual(['WI-0003', 'WI-0005']);
    expect(await ids(root, ['--priority', 'urgent', '--search', 'combo-token'])).toEqual(['WI-0005']);
    expect(await ids(root, ['--sort', 'desc', '--limit', '2'])).toEqual(['WI-0007', 'WI-0006']);
    expect(await ids(root, ['--priority', 'medium', '--sort', 'desc', '--limit', '2'])).toEqual(['WI-0007', 'WI-0004']);
    expect(await ids(root, ['--limit', '1', '--priority', 'low'])).toEqual(['WI-0003']);
    expect(await ids(root, ['--work-item', 'WI-0001', '--priority', 'urgent'])).toEqual(['WI-0001']);
    expect(await ids(root, ['--work-item', 'WI-0001', '--priority', 'low'])).toEqual([]);

    const json = await run(root, ['--priority', 'high', '--json']);
    expect(json.code).toBe(0);
    expect(report(json)).toEqual({ schema: WORK_ITEM_LIST_SCHEMA, items: [], findings: [] });
    expect(json.stderr).toEqual([]);

    const plain = await run(root, ['--priority', 'high']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toEqual(['Work items:', '  none']);
    expect(plain.stderr).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0158-10000000_TC-PRIORITY-HELP
  it('WI-0158-10000000_TC-PRIORITY-HELP names --priority and its values in the work-item list help', async () => {
    const result = await run(root, ['--help']);
    expect(result.code).toBe(0);
    const help = result.stdout.join('\n');
    expect(help).toContain('--priority');
    for (const priority of PRIORITY_VALUES) expect(help, priority).toContain(priority);
  });

  // SDLC-TEST-CASE: WI-0158-10000000_TC-PRIORITY-INVALID
  it('WI-0158-10000000_TC-PRIORITY-INVALID rejects unknown, wrongly cased, empty, and mixed --priority values before any output', async () => {
    for (const [args, rejected] of [
      [['--priority', 'critical'], 'critical'],
      [['--priority', 'Urgent'], 'Urgent'],
      [['--priority', ''], '(empty)'],
      [['--priority', 'high', '--priority', 'critical'], 'critical'],
    ] as const) {
      await expectRejected(root, args, '--priority', rejected, ...PRIORITY_VALUES);
      await expectRejected(root, [...args, '--json'], '--priority', rejected, ...PRIORITY_VALUES);
    }
  });

  // SDLC-TEST-CASE: WI-0158-10000000_TC-PRIORITY-JSON-CONTRACT
  it('WI-0158-10000000_TC-PRIORITY-JSON-CONTRACT keeps the cli-work-item-list/v1 response and its four item keys with --priority', async () => {
    for (const args of [['--priority', 'urgent'], ['--priority', 'medium', '--status', 'planned']]) {
      const result = await run(root, [...args, '--json']);
      expect(result.code, args.join(' ')).toBe(0);
      const document = report(result);
      expect(document.schema).toBe(WORK_ITEM_LIST_SCHEMA);
      await expect(validateAgainstSchema(LIST_RESPONSE_SCHEMA, document, repositoryRoot), args.join(' ')).resolves.toEqual([]);
      expect(document.items.length, args.join(' ')).toBeGreaterThan(0);
      for (const item of document.items) expect(Object.keys(item).sort(), item.workItemId).toEqual(['path', 'status', 'title', 'workItemId']);
    }
  });
});

/**
 * WI-0166: plain `work-item list` lines show the priority between the status and the title.
 *
 * Reuses FIX-PRIORITY-REPO (PRIORITY_FIXTURE_FILES) unchanged: WI-0004 (work-item.json) and WI-0007
 * (`# Title` request) state no priority and show `medium`.
 */
const PRIORITY_COLUMN_ITEMS: ReadonlyArray<{ readonly workItemId: string; readonly status: string; readonly priority: string; readonly title: string }> = [
  { workItemId: 'WI-0001', status: 'planned', priority: 'urgent', title: 'Fixture WI-0001' },
  { workItemId: 'WI-0002', status: 'active', priority: 'medium', title: 'Fixture WI-0002' },
  { workItemId: 'WI-0003', status: 'planned', priority: 'low', title: 'Fixture WI-0003' },
  { workItemId: 'WI-0004', status: 'planned', priority: 'medium', title: 'Fixture WI-0004' },
  { workItemId: 'WI-0005', status: 'written', priority: 'urgent', title: 'Fixture request WI-0005' },
  { workItemId: 'WI-0006', status: 'written', priority: 'nit', title: 'Fixture request WI-0006' },
  { workItemId: 'WI-0007', status: 'written', priority: 'medium', title: 'Fixture request WI-0007' },
];

/** The full plain line `  <id>  <status padded to 12> <priority padded to 6> <title>`. */
function priorityColumnLine(item: (typeof PRIORITY_COLUMN_ITEMS)[number]): string {
  return `  ${item.workItemId}  ${item.status.padEnd(12)} ${item.priority.padEnd(6)} ${item.title}`;
}

describe('WI-0166 work-item list priority column', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-priority-column-', files: PRIORITY_FIXTURE_FILES });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0166-10000000_TC-PRIORITY-COLUMN
  it('WI-0166-10000000_TC-PRIORITY-COLUMN prints each item priority between its status and its title, medium when none is stated', async () => {
    const result = await runWithTerminal(root, { terminal: false }, []);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toEqual(['Work items:', ...PRIORITY_COLUMN_ITEMS.map(priorityColumnLine)]);
    expect(result.stdout[4]).toBe('  WI-0004  planned      medium Fixture WI-0004');
    expect(result.stdout[7]).toBe('  WI-0007  written      medium Fixture request WI-0007');
  });

  // SDLC-TEST-CASE: WI-0166-10000000_TC-PRIORITY-COLUMN-WIDTH
  it('WI-0166-10000000_TC-PRIORITY-COLUMN-WIDTH fits lines with the priority column to the terminal width', async () => {
    const fitting = PRIORITY_COLUMN_ITEMS[0]!;
    const width = priorityColumnLine(fitting).length;
    const longer = PRIORITY_COLUMN_ITEMS.filter((item) => priorityColumnLine(item).length > width);
    expect(longer.map((item) => item.workItemId)).toEqual(['WI-0005', 'WI-0006', 'WI-0007']);

    const result = await runWithTerminal(root, { terminal: true, columns: width }, []);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toHaveLength(1 + PRIORITY_COLUMN_ITEMS.length);
    expect(result.stdout).toContain(priorityColumnLine(fitting));
    expect(result.stdout).toContain(`  WI-0001  ${'planned'.padEnd(12)} urgent Fixture WI-0001`);
    for (const item of longer) {
      const expected = priorityColumnLine(item).slice(0, width);
      expect(expected.startsWith(`  ${item.workItemId}  ${item.status.padEnd(12)} ${item.priority.padEnd(6)} `), item.workItemId).toBe(true);
      expect(result.stdout.filter((line) => line.startsWith(`  ${item.workItemId}  `)), item.workItemId).toEqual([expected]);
    }
    for (const line of result.stdout.slice(1)) expect(line.length, line).toBeLessThanOrEqual(width);
  });

  // SDLC-TEST-CASE: WI-0166-10000000_TC-PRIORITY-COLUMN-HELP
  it('WI-0166-10000000_TC-PRIORITY-COLUMN-HELP describes the ID, status, priority, and title columns in the work-item list help', async () => {
    const result = await run(root, ['--help']);
    expect(result.code).toBe(0);
    const help = result.stdout.join('\n').replace(/\s+/gu, ' ');
    expect(help).toContain('ID, status, priority, and title');
    expect(help).not.toContain('ID, status, and title');
  });

  // SDLC-TEST-CASE: WI-0166-10000000_TC-PRIORITY-JSON-UNCHANGED
  it('WI-0166-10000000_TC-PRIORITY-JSON-UNCHANGED keeps the cli-work-item-list/v1 response and its four item keys', async () => {
    const result = await run(root, ['--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    const document = report(result);
    expect(document.schema).toBe(WORK_ITEM_LIST_SCHEMA);
    await expect(validateAgainstSchema(LIST_RESPONSE_SCHEMA, document, repositoryRoot)).resolves.toEqual([]);
    expect(document.items.map((item) => item.workItemId)).toEqual(PRIORITY_COLUMN_ITEMS.map((item) => item.workItemId));
    for (const item of document.items) expect(Object.keys(item).sort(), item.workItemId).toEqual(['path', 'status', 'title', 'workItemId']);
  });
});

/**
 * WI-0167: `sdlc work-item list --search` does not search field names.
 *
 * FIX-SEARCH-REPO is separate from the other fixtures so their id lists stay unchanged. WI-0001 to
 * WI-0003 hold `priority` only as a field name (a request front-matter key, work-item.json property
 * names, YAML task-record keys, nested ones included); WI-0004 mentions it in its request body.
 * WI-0011 to WI-0015 hold SEARCH_VALUE_TOKEN once each: in a front-matter title value, a JSON value,
 * a YAML value, and, in a field-name position, in a `.json` and a `.yaml` file that do not parse.
 * WI-0021 declares WI-0042 only in its request front-matter `dependsOn`. WI-0031 and WI-0032 hold
 * SEARCH_COMMENT_TOKEN only in a `#` comment: of a YAML task record, and of request front matter.
 * WI-0041 (WI-0246) holds `priority` only as a mapping key inside an item of a YAML sequence, and
 * SEARCH_SEQUENCE_VALUE_TOKEN only as a value of that same sequence item.
 */
const SEARCH_VALUE_TOKEN = 'kept-value-token';
const SEARCH_COMMENT_TOKEN = 'kept-comment-token';
const SEARCH_SEQUENCE_VALUE_TOKEN = 'kept-sequence-item-value-token';

function searchRequest(title: string, body: string): string {
  return `---\ntitle: ${title}\npriority: high\n---\n\n${body}\n`;
}

const SEARCH_FIXTURE_FILES: Readonly<Record<string, string>> = {
  '.docs/work-items/WI-0001/work-item-request.md': searchRequest('Fixture request WI-0001', 'Request body.'),
  '.docs/work-items/WI-0002/work-item.json': record('WI-0002', 'planned', { priority: 'low', details: { priority: 'nit' } }),
  '.docs/work-items/WI-0003/work-item.json': record('WI-0003', 'planned'),
  '.docs/work-items/WI-0003/steps/WI-0003-10000000.yaml': 'taskUid: WI-0003-10000000\npriority: low\ntask:\n  intent:\n    priority: nit\n',
  '.docs/work-items/WI-0004/work-item-request.md': searchRequest('Fixture request WI-0004', 'Raise the priority of the search.'),
  '.docs/work-items/WI-0011/work-item-request.md': searchRequest(`Fixture request ${SEARCH_VALUE_TOKEN}`, 'Request body.'),
  '.docs/work-items/WI-0012/work-item.json': record('WI-0012', 'planned', { details: { notes: ['other', SEARCH_VALUE_TOKEN] } }),
  '.docs/work-items/WI-0013/work-item.json': record('WI-0013', 'planned'),
  '.docs/work-items/WI-0013/steps/WI-0013-10000000.yaml': `taskUid: WI-0013-10000000\ntask:\n  intent:\n    - note: ${SEARCH_VALUE_TOKEN}\n`,
  '.docs/work-items/WI-0014/work-item.json': record('WI-0014', 'planned'),
  '.docs/work-items/WI-0014/notes/broken.json': `{ "${SEARCH_VALUE_TOKEN}": \n`,
  '.docs/work-items/WI-0015/work-item.json': record('WI-0015', 'planned'),
  '.docs/work-items/WI-0015/notes/broken.yaml': `${SEARCH_VALUE_TOKEN}: [unclosed\n`,
  '.docs/work-items/WI-0021/work-item-request.md': '---\ntitle: Fixture request WI-0021\npriority: high\ndependsOn:\n  - WI-0042\n---\n\nRequest body.\n',
  '.docs/work-items/WI-0031/work-item.json': record('WI-0031', 'planned'),
  '.docs/work-items/WI-0031/steps/WI-0031-10000000.yaml': `# ${SEARCH_COMMENT_TOKEN} in a task-record comment\ntaskUid: WI-0031-10000000\ntask:\n  intent: {} # trailing comment\n`,
  '.docs/work-items/WI-0032/work-item-request.md': `---\n# ${SEARCH_COMMENT_TOKEN} in a front-matter comment\ntitle: Fixture request WI-0032\npriority: high\n---\n\nRequest body.\n`,
  '.docs/work-items/WI-0041/work-item.json': record('WI-0041', 'planned'),
  '.docs/work-items/WI-0041/steps/WI-0041-10000000.yaml': `taskUid: WI-0041-10000000\ntask:\n  intent:\n    inputs:\n      - id: WI-0041-10000000_INPUT-001\n        priority: low\n        purpose: ${SEARCH_SEQUENCE_VALUE_TOKEN}\n`,
};

/** The `--search` description of the help, its wrapped lines joined with single spaces. */
function searchHelpDescription(help: string): string {
  const lines = help.split('\n');
  const start = lines.findIndex((line) => line.trimStart().startsWith('--search '));
  expect(start, '--search help line').toBeGreaterThanOrEqual(0);
  const block = [lines[start]!];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s{20,}\S/u.test(line)) break;
    block.push(line);
  }
  return block.join(' ').replace(/^\s*--search <text>/u, '').replace(/\s+/gu, ' ').trim();
}

describe('WI-0167 work-item list --search without field names', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-search-', files: SEARCH_FIXTURE_FILES });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0167-10000000_TC-SEARCH-SKIPS-FIELD-NAMES
  it('WI-0167-10000000_TC-SEARCH-SKIPS-FIELD-NAMES does not list items whose only occurrence of the searched text is a field name', async () => {
    expect(await ids(root, ['--search', 'priority'])).toEqual(['WI-0004']);

    const plain = await run(root, ['--search', 'priority']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toEqual(['Work items:', `  WI-0004  ${'written'.padEnd(12)} ${'high'.padEnd(6)} Fixture request WI-0004`]);
    expect(plain.stderr).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0167-10000000_TC-SEARCH-KEEPS-VALUES
  it('WI-0167-10000000_TC-SEARCH-KEEPS-VALUES keeps matching front-matter values, JSON and YAML values, and the text of files that do not parse', async () => {
    expect(await ids(root, ['--search', SEARCH_VALUE_TOKEN])).toEqual(['WI-0011', 'WI-0012', 'WI-0013', 'WI-0014', 'WI-0015']);
  });

  // SDLC-TEST-CASE: WI-0167-10000000_TC-SEARCH-HELP
  it('WI-0167-10000000_TC-SEARCH-HELP states in the --search help that field names are not searched', async () => {
    const result = await run(root, ['--help']);
    expect(result.code).toBe(0);
    expect(searchHelpDescription(result.stdout.join('\n'))).toContain('field names');
  });

  // SDLC-TEST-CASE: WI-0167-10000000_TC-SEARCH-FRONT-MATTER-DEPENDS-ON
  it('WI-0167-10000000_TC-SEARCH-FRONT-MATTER-DEPENDS-ON matches a request front-matter dependsOn entry but not its key', async () => {
    expect(await ids(root, ['--search', 'WI-0042'])).toEqual(['WI-0021']);
    expect(await ids(root, ['--search', 'dependsOn'])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0167-10000000_TC-SEARCH-KEEPS-COMMENTS
  it('WI-0167-10000000_TC-SEARCH-KEEPS-COMMENTS keeps matching comments of YAML task records and of request front matter', async () => {
    expect(await ids(root, ['--search', SEARCH_COMMENT_TOKEN])).toEqual(['WI-0031', 'WI-0032']);
  });

  // SDLC-TEST-CASE: WI-0246-10000000_TC-SEARCH-SKIPS-SEQUENCE-ITEM-KEYS
  it('WI-0246-10000000_TC-SEARCH-SKIPS-SEQUENCE-ITEM-KEYS does not list an item whose only occurrence of the searched text is a mapping key inside a YAML sequence item', async () => {
    expect(await ids(root, ['--search', 'priority'])).toEqual(['WI-0004']);
    // Positive control: WI-0041 and its sequence item are discovered and searched, so the assertion above is not vacuous.
    expect(await ids(root, ['--search', SEARCH_SEQUENCE_VALUE_TOKEN])).toEqual(['WI-0041']);
  });
});

/**
 * FIX-READER-REPO for WI-0143: a withdrawn request (WI-0001), a withdrawn work-item.json (WI-0002), a request
 * without `status` (WI-0003), and a planned work-item.json (WI-0004).
 */
const WITHDRAWN_FIXTURE_FILES: Readonly<Record<string, string>> = {
  '.docs/work-items/WI-0001/work-item-request.md': '---\ntitle: Withdrawn request WI-0001\npriority: high\nstatus: withdrawn\n---\n\nRequest body.\n',
  '.docs/work-items/WI-0002/work-item.json': record('WI-0002', 'withdrawn'),
  '.docs/work-items/WI-0003/work-item-request.md': priorityRequest('Written request WI-0003', 'medium', 'Request body.'),
  '.docs/work-items/WI-0004/work-item.json': record('WI-0004', 'planned'),
};

describe('WI-0143 work-item list withdrawn status', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-withdrawn-', files: WITHDRAWN_FIXTURE_FILES });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0143-10000000_TC-LIST-WITHDRAWN
  it('WI-0143-10000000_TC-LIST-WITHDRAWN shows withdrawn for both kinds of directory and filters them with --status withdrawn', async () => {
    const all = await run(root, ['--json']);
    expect(all.code).toBe(0);
    expect(report(all).findings).toEqual([]);
    expect(report(all).items.map((item) => [item.workItemId, item.status])).toEqual([
      ['WI-0001', 'withdrawn'],
      ['WI-0002', 'withdrawn'],
      ['WI-0003', 'written'],
      ['WI-0004', 'planned'],
    ]);

    expect(await ids(root, ['--status', 'withdrawn'])).toEqual(['WI-0001', 'WI-0002']);

    const plain = await run(root, ['--status', 'withdrawn']);
    expect(plain.code).toBe(0);
    expect(plain.stderr).toEqual([]);
    expect(plain.stdout).toEqual([
      'Work items:',
      `  WI-0001  ${'withdrawn'.padEnd(12)} ${'high'.padEnd(6)} Withdrawn request WI-0001`,
      `  WI-0002  ${'withdrawn'.padEnd(12)} ${'medium'.padEnd(6)} Fixture WI-0002`,
    ]);
  });
});

describe('WI-0135 work-item list --status abandoned', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0135-10000000_TC-LIST-STATUS
  it('WI-0135-10000000_TC-LIST-STATUS lists abandoned work items with --status abandoned', async () => {
    const root = await createListFixture();
    try {
      await mkdir(join(root, '.docs', 'work-items', 'WI-0020'), { recursive: true });
      await writeFile(join(root, '.docs', 'work-items', 'WI-0020', 'work-item.json'), record('WI-0020', 'abandoned'));
      await execFileAsync('git', ['-C', root, 'add', '--', '.docs/work-items/WI-0020/work-item.json']);
      await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'abandoned fixture']);

      const listed = await run(root, ['--status', 'abandoned', '--json']);
      expect(listed.code, listed.stderr.join('\n')).toBe(0);
      expect(report(listed)).toEqual({
        schema: WORK_ITEM_LIST_SCHEMA,
        items: [{ workItemId: 'WI-0020', status: 'abandoned', title: 'Fixture WI-0020', path: '.docs/work-items/WI-0020/work-item.json' }],
        findings: [],
      });

      const rejected = await expectRejected(root, ['--status', 'abandon'], '--status', 'abandon');
      expect(rejected.stderr.join('\n')).toMatch(/Accepted values: [^\n]*\babandoned\b/u);
    } finally {
      await removeFixtureRepository(root);
    }
  });
});

/** The `acceptance` mapping of a front-matter request for WI-0265, with the given decision. */
function decisionRequest(title: string, decision: 'accepted' | 'rejected', extra = ''): string {
  return `---\ntitle: ${title}\npriority: medium\n${extra}acceptance:\n  decision: ${decision}\n  reason: The request is ${decision}.\n  guidelinesVersion: null\n  decidedBy: sdlc-request-acceptor\n  decidedAt: 2026-12-01T18:00:00Z\n---\n\nRequest body.\n`;
}

/**
 * FIX-LIST-REPO for WI-0265: an accepted request (WI-0001), a rejected request (WI-0002), a request without
 * `acceptance` (WI-0003), a withdrawn request with a rejected mapping (WI-0004), an accepted work-item.json
 * (WI-0005), and a planned work-item.json (WI-0006).
 */
const DECISION_FIXTURE_FILES: Readonly<Record<string, string>> = {
  '.docs/work-items/WI-0001/work-item-request.md': decisionRequest('Accepted request WI-0001', 'accepted'),
  '.docs/work-items/WI-0002/work-item-request.md': decisionRequest('Rejected request WI-0002', 'rejected'),
  '.docs/work-items/WI-0003/work-item-request.md': priorityRequest('Written request WI-0003', 'medium', 'Request body.'),
  '.docs/work-items/WI-0004/work-item-request.md': decisionRequest('Withdrawn request WI-0004', 'rejected', 'status: withdrawn\n'),
  '.docs/work-items/WI-0005/work-item.json': record('WI-0005', 'accepted'),
  '.docs/work-items/WI-0006/work-item.json': record('WI-0006', 'planned'),
};

describe('WI-0265 work-item list request decisions', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-decisions-', files: DECISION_FIXTURE_FILES });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0265-10000000_TC-LIST-DECISIONS
  it('WI-0265-10000000_TC-LIST-DECISIONS shows accepted and rejected for request-only work items and filters them with --status', async () => {
    const all = await run(root, ['--json']);
    expect(all.code).toBe(0);
    expect(report(all).findings).toEqual([]);
    expect(report(all).items.map((item) => [item.workItemId, item.status])).toEqual([
      ['WI-0001', 'accepted'],
      ['WI-0002', 'rejected'],
      ['WI-0003', 'written'],
      ['WI-0004', 'withdrawn'],
      ['WI-0005', 'accepted'],
      ['WI-0006', 'planned'],
    ]);

    expect(await ids(root, ['--status', 'rejected'])).toEqual(['WI-0002']);
    expect(await ids(root, ['--status', 'accepted'])).toEqual(['WI-0001', 'WI-0005']);

    const plain = await run(root, ['--status', 'rejected']);
    expect(plain.code).toBe(0);
    expect(plain.stderr).toEqual([]);
    expect(plain.stdout).toEqual([
      'Work items:',
      `  WI-0002  ${'rejected'.padEnd(12)} ${'medium'.padEnd(6)} Rejected request WI-0002`,
    ]);
  });
});

/**
 * WI-0225: the help and response-schema descriptions name `withdrawn` beside `written` for request-only entries.
 * FIX-LIST-HELP: the help of `work-item list`, run in the existing fixture repository.
 * FIX-RESPONSE-SCHEMAS: the list v1 and next v3 response schema files, read from the package root.
 */
const NEXT_RESPONSE_SCHEMA = 'sdlc-cli-work-item-next/v3/sdlc-cli-work-item-next.schema.json';

/** Collapse whitespace, so a help or description is read regardless of where it wraps lines. */
function flatten(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

describe('WI-0225 work-item list help and response schemas name the withdrawn status', { timeout: 120_000 }, () => {
  let root: string;

  beforeAll(async () => {
    root = await createWorkItemFixtureRepository({ prefix: 'sdlc-work-item-list-withdrawn-help-', files: WITHDRAWN_FIXTURE_FILES });
    await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  }, 120_000);

  afterAll(async () => {
    await removeFixtureRepository(root);
  }, 120_000);

  // SDLC-TEST-CASE: WI-0225-10000000_TC-LIST-HELP-WITHDRAWN
  it('WI-0225-10000000_TC-LIST-HELP-WITHDRAWN names written and withdrawn for request-only entries in the work-item list help', async () => {
    const result = await run(root, ['--help']);
    expect(result.code).toBe(0);
    const help = flatten(result.stdout.join('\n'));
    expect(help).toContain('a request-only entry has the status written, or withdrawn when its front matter has status: withdrawn');
    expect(help).not.toContain('a request-only entry has the status written.');
  });

  // SDLC-TEST-CASE: WI-0225-10000000_TC-SCHEMA-STATUS-WITHDRAWN
  it('WI-0225-10000000_TC-SCHEMA-STATUS-WITHDRAWN names written and withdrawn in the status descriptions of the list v1 and next v3 response schemas', async () => {
    for (const schemaPath of [LIST_RESPONSE_SCHEMA, NEXT_RESPONSE_SCHEMA]) {
      const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas', schemaPath), 'utf8')) as {
        $defs: { WorkItem: { properties: { status: { description: string } } } };
      };
      const description = flatten(schema.$defs.WorkItem.properties.status.description);
      expect(description, schemaPath).toContain('The work-item lifecycle status');
      expect(description, schemaPath).toContain('a request-only entry has the status written, or withdrawn when its front matter has status: withdrawn');
    }
  });
});

/**
 * WI-0255: directories under .docs/work-items/ that hold no sdlc record. FIX-READ-REPOSITORY: a committed
 * request-only WI-0002, a committed WI-0001 holding README.md and steps/01.md, an untracked WI-0003 holding only
 * notes.txt, and an untracked archive/ holding only README.md. The commands run through main() inside it with an
 * empty HOME and no SDLC_CONFIG.
 */
async function createReadRepository(): Promise<string> {
  const root = await createWorkItemFixtureRepository({
    prefix: 'sdlc-work-item-foreign-directories-',
    files: {
      '.docs/work-items/WI-0002/work-item-request.md': '# Fixture request WI-0002\n\nRequest body.\n',
      '.docs/work-items/WI-0001/README.md': 'earlier format\n',
      '.docs/work-items/WI-0001/steps/01.md': 'step\n',
    },
  });
  await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'fixture']);
  await mkdir(join(root, '.docs/work-items/WI-0003'), { recursive: true });
  await writeFile(join(root, '.docs/work-items/WI-0003/notes.txt'), 'notes\n');
  await mkdir(join(root, '.docs/work-items/archive'), { recursive: true });
  await writeFile(join(root, '.docs/work-items/archive/README.md'), 'archive\n');
  return root;
}

async function runCommand(root: string, command: readonly string[], args: readonly string[]): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const home = await mkdtemp(join(tmpdir(), 'sdlc-work-item-foreign-home-'));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.SDLC_CONFIG;
    process.chdir(root);
    const code = await main([...command, ...args]);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
}

interface NextReport {
  readonly workItem: { readonly workItemId: string } | null;
  readonly skipped: ReadonlyArray<{ readonly workItemId: string }>;
  readonly findings: string[];
}

describe('WI-0255 work-item list, next and summary and directories without an sdlc record', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0255-10000000_TC-READ-COMMANDS-FOREIGN-SILENT
  it('WI-0255-10000000_TC-READ-COMMANDS-FOREIGN-SILENT reports no finding for directories without an sdlc record in list, next and summary', async () => {
    const root = await createReadRepository();
    try {
      const listed = await runCommand(root, ['work-item', 'list'], ['--json']);
      expect(listed.code, listed.stderr.join('\n')).toBe(0);
      const listReport = JSON.parse(listed.stdout.join('\n')) as ListReport;
      expect(listReport.items.map((item) => item.workItemId)).toEqual(['WI-0002']);
      expect(listReport.findings).toEqual([]);

      const plain = await runCommand(root, ['work-item', 'list'], []);
      expect(plain.code).toBe(0);
      expect(plain.stderr).toEqual([]);

      const next = await runCommand(root, ['work-item', 'next'], ['--json']);
      expect(next.code, next.stderr.join('\n')).toBe(0);
      const nextReport = JSON.parse(next.stdout.join('\n')) as NextReport;
      expect(nextReport.workItem?.workItemId).toBe('WI-0002');
      expect(nextReport.findings).toEqual([]);
      expect(nextReport.skipped).toEqual([]);

      const summary = await runCommand(root, ['work-item', 'summary'], ['--work-item', 'WI-0002']);
      expect(summary.code, summary.stderr.join('\n')).toBe(0);
      expect(summary.stdout.join('\n')).toContain('WI-0002: Fixture request WI-0002');

      const unknown = await runCommand(root, ['work-item', 'summary'], ['--work-item', 'WI-0001']);
      expect(unknown.code).toBe(1);
      expect(unknown.stdout).toEqual([]);
      expect(unknown.stderr).toEqual(['Work item not found: WI-0001']);
    } finally {
      await removeFixtureRepository(root);
    }
  });

  // SDLC-TEST-CASE: WI-0255-10000000_TC-READ-COMMANDS-LOST-RECORDS
  it('WI-0255-10000000_TC-READ-COMMANDS-LOST-RECORDS still reports a lost work-item.json beside directories without an sdlc record in list and next', async () => {
    const root = await createReadRepository();
    try {
      await mkdir(join(root, '.docs/work-items/WI-0004'), { recursive: true });
      await writeFile(join(root, '.docs/work-items/WI-0004/work-item.json'), record('WI-0004', 'planned'));
      await execFileAsync('git', ['-C', root, 'add', '--', '.docs/work-items/WI-0004']);
      await execFileAsync('git', ['-C', root, 'commit', '--quiet', '-m', 'WI-0004']);
      await rm(join(root, '.docs/work-items/WI-0004/work-item.json'));
      await mkdir(join(root, '.docs/work-items/WI-0005/steps'), { recursive: true });
      await writeFile(join(root, '.docs/work-items/WI-0005/steps/WI-0005-10000000-task.yaml'), 'taskUid: WI-0005-10000000\n');
      const expectedFindings = ['WI-0004', 'WI-0005'].map((id) => `Work item record not found: ${root}/.docs/work-items/${id}/work-item.json`);

      const listed = await runCommand(root, ['work-item', 'list'], ['--json']);
      expect(listed.code).toBe(1);
      const listReport = JSON.parse(listed.stdout.join('\n')) as ListReport;
      expect(listReport.findings).toEqual(expectedFindings);
      expect(listReport.items.map((item) => item.workItemId)).toEqual(['WI-0002']);

      const next = await runCommand(root, ['work-item', 'next'], ['--json']);
      expect(next.code).toBe(1);
      expect((JSON.parse(next.stdout.join('\n')) as NextReport).findings).toEqual(expectedFindings);
    } finally {
      await removeFixtureRepository(root);
    }
  });
});
