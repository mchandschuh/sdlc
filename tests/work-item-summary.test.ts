import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { SUMMARY_LINE_WIDTH, wrapSummaryLine, wrapSummaryText } from '../src/core/work-item-summary.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUMMARY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-summary/v1';
const SUMMARY_SCHEMA_PATH = 'sdlc-cli-work-item-summary/v1/sdlc-cli-work-item-summary.schema.json';
const SUMMARY_V2_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-summary/v2';
const SUMMARY_V2_SCHEMA_PATH = 'sdlc-cli-work-item-summary/v2/sdlc-cli-work-item-summary.schema.json';
const USAGE = 'Usage: sdlc work-item summary --work-item <work-item> [--json]';
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout;
}

/**
 * FIX-SUMMARY-REPO: a temporary repository on master with a local identity and one commit. Each test writes
 * the .docs/work-items/WI-#### directories it needs.
 */
async function createRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-summary-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'work-item-summary-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'work-item summary tests']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await git(root, ['add', '--', 'README.md']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

async function writeFixture(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

function requestPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function recordPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item.json`;
}

async function writeRecord(root: string, workItemId: string, record: unknown): Promise<void> {
  await writeFixture(root, recordPath(workItemId), `${JSON.stringify(record, null, 2)}\n`);
}

/** The fields work-item summary reads from work-item.json besides workItemId, title, and request. */
function recordFields(workItemId: string, objective = 'Fixture objective.'): { status: string; objective: string; stepsPath: string } {
  return { status: 'active', objective, stepsPath: `.docs/work-items/${workItemId}/steps/` };
}

interface RunResult {
  readonly code: number;
  /** Captured stdout, split into lines; empty when nothing was written. */
  readonly stdout: string[];
  readonly stderr: string;
}

/** Run the CLI from `cwd` with captured console output. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.length === 0 ? [] : stdout.join('\n').split('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

async function summary(root: string, workItemId: string, json = false): Promise<RunResult> {
  return run(['work-item', 'summary', '--work-item', workItemId, ...(json ? ['--json'] : [])], root);
}

function expectFailure(result: RunResult, message: string): void {
  expect(result.code).toBe(1);
  expect(result.stdout).toEqual([]);
  expect(result.stderr).toContain(message);
}

function codePoints(value: string): number {
  return Array.from(value).length;
}

/** `count` distinct words of `length` letters each, made of lowercase letters only. */
function words(count: number, length = 9, prefix = 'w'): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index.toString(26).replace(/./gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 26)))}`.padEnd(length, 'x').slice(0, length));
}

function wordsOf(lines: readonly string[]): string[] {
  return lines.join(' ').split(/[ \t]+/u).filter((word) => word.length > 0);
}

describe('work-item summary command', () => {
  // SDLC-TEST-CASE: WI-0044-10000000_TC-COMMAND-HELP
  it('WI-0044-10000000_TC-COMMAND-HELP lists the summary command in help and prints its usage', async () => {
    const root = await createRepository();
    const group = await run(['work-item', '--help'], root);
    expect(group.code).toBe(0);
    expect(group.stdout.join('\n')).toContain('work-item summary');

    const command = await run(['work-item', 'summary', '--help'], root);
    expect(command.code).toBe(0);
    const help = command.stdout.join('\n');
    expect(help).toContain(USAGE);
    expect(help).toContain('--work-item');
    expect(help).toContain('--json');
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-REQUEST-ONLY-OUTPUT
  it('WI-0044-10000000_TC-REQUEST-ONLY-OUTPUT summarizes a request-only work item from its heading and body', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0001'), '# Fixture title\n\nLine one.\n\n  Indented line.   \nLine four.\n\n\n');
    await writeFixture(root, requestPath('WI-0002'), '# Fixture title\r\n\r\n\r\n\r\nLine one.\r\n\r\n  Indented line.   \r\nLine four.\r\n\r\n\r\n');
    for (const workItemId of ['WI-0001', 'WI-0002']) {
      const result = await summary(root, workItemId);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toEqual([`${workItemId}: Fixture title`, 'Status: written', '', 'Tasks: none', '', 'Line one.', '', '  Indented line.', 'Line four.']);
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-EMPTY-REQUEST-BODY
  it('WI-0044-10000000_TC-EMPTY-REQUEST-BODY prints only the title line for an empty request body', async () => {
    const root = await createRepository();
    for (const content of ['# Empty body\n\n', '# Empty body', '# Empty body\n\n   \n\t\n']) {
      await writeFixture(root, requestPath('WI-0003'), content);
      const plain = await summary(root, 'WI-0003');
      expect(plain.code).toBe(0);
      expect(plain.stderr).toBe('');
      expect(plain.stdout).toEqual(['WI-0003: Empty body', 'Status: written', '', 'Tasks: none']);

      const json = await summary(root, 'WI-0003', true);
      expect(json.code).toBe(0);
      expect(json.stderr).toBe('');
      expect(JSON.parse(json.stdout.join('\n')).request).toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-REQUEST-WITHOUT-HEADING
  it('WI-0044-10000000_TC-REQUEST-WITHOUT-HEADING rejects a request-only document without a level-one heading', async () => {
    const root = await createRepository();
    for (const content of ['', 'Title without marker\n\nBody.\n', '## Second-level title\n\nBody.\n', '#\n\nBody.\n']) {
      await writeFixture(root, requestPath('WI-0004'), content);
      for (const json of [false, true]) {
        expectFailure(await summary(root, 'WI-0004', json), 'Invalid work-item request document: .docs/work-items/WI-0004/work-item-request.md');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-QUALIFIED-OUTPUT
  it('WI-0044-10000000_TC-QUALIFIED-OUTPUT summarizes a qualified work item from work-item.json', async () => {
    const root = await createRepository();
    await writeRecord(root, 'WI-0005', { workItemId: 'WI-0005', title: 'Qualified title', ...recordFields('WI-0005'), request: { text: 'First paragraph.\n\n# Heading kept\nLast line.' } });
    const result = await summary(root, 'WI-0005');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toEqual(['WI-0005: Qualified title', 'Status: active', 'Objective: Fixture objective.', '', 'Tasks: none', '', 'First paragraph.', '', '# Heading kept', 'Last line.']);
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-BOTH-FILES-PRECEDENCE
  it('WI-0044-10000000_TC-BOTH-FILES-PRECEDENCE prefers work-item.json when both files exist', async () => {
    const root = await createRepository();
    await writeRecord(root, 'WI-0006', { workItemId: 'WI-0006', title: 'Record title', ...recordFields('WI-0006'), request: { text: 'Record request.' } });
    await writeFixture(root, requestPath('WI-0006'), '# Request title\n\nRequest body.\n');
    const expected = ['WI-0006: Record title', 'Status: active', 'Objective: Fixture objective.', '', 'Tasks: none', '', 'Record request.'];

    const plain = await summary(root, 'WI-0006');
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toEqual(expected);

    const json = await summary(root, 'WI-0006', true);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe('');
    const response = JSON.parse(json.stdout.join('\n'));
    expect(response.source).toBe('work-item.json');
    expect(response.path).toBe('.docs/work-items/WI-0006/work-item.json');
    expect(response.title).toBe('Record title');
    expect(response.request).toBe('Record request.');

    await writeFixture(root, requestPath('WI-0006'), 'no heading\n');
    const malformedRequest = await summary(root, 'WI-0006');
    expect(malformedRequest.code).toBe(0);
    expect(malformedRequest.stderr).toBe('');
    expect(malformedRequest.stdout).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-INVALID-WORK-ITEM-JSON
  it('WI-0044-10000000_TC-INVALID-WORK-ITEM-JSON rejects an unreadable or invalid work-item.json without falling back', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0007'), '# Request title\n\nRequest body must not appear.\n');
    const valid = { workItemId: 'WI-0007', title: 'Record title', ...recordFields('WI-0007'), request: { text: 'Record request.' } };
    const { title: _title, ...withoutTitle } = valid;
    const { request: _request, ...withoutRequest } = valid;
    const variants: readonly (string | { readonly directory: true })[] = [
      '{not json',
      '[]',
      '"text"',
      JSON.stringify({ ...valid, workItemId: 'WI-0008' }),
      JSON.stringify(withoutTitle),
      JSON.stringify({ ...valid, title: '' }),
      JSON.stringify(withoutRequest),
      JSON.stringify({ ...valid, request: { text: 42 } }),
      { directory: true },
    ];
    for (const variant of variants) {
      await rm(join(root, recordPath('WI-0007')), { recursive: true, force: true });
      if (typeof variant === 'string') await writeFixture(root, recordPath('WI-0007'), variant);
      else await mkdir(join(root, recordPath('WI-0007')));
      for (const json of [false, true]) {
        const result = await summary(root, 'WI-0007', json);
        expectFailure(result, 'Invalid work-item record: .docs/work-items/WI-0007/work-item.json');
        expect(result.stderr).not.toContain('Request body must not appear.');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-WRAP-TITLE-LINE
  it('WI-0044-10000000_TC-WRAP-TITLE-LINE wraps a long title line', async () => {
    const root = await createRepository();
    const title = [...words(19, 9, 't'), 'titleword0'].join(' ');
    const request = [...words(29, 9, 'r'), 'requestwrd'].join(' ');
    expect(codePoints(title)).toBe(200);
    expect(codePoints(request)).toBe(300);
    await writeFixture(root, requestPath('WI-0009'), `# ${title}\n\n${request}\n`);

    const result = await summary(root, 'WI-0009');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout[0]?.startsWith('WI-0009: ')).toBe(true);
    for (const line of result.stdout) expect(codePoints(line)).toBeLessThanOrEqual(SUMMARY_LINE_WIDTH);
    const status = result.stdout.indexOf('Status: written');
    expect(status).toBeGreaterThan(1);
    expect(wordsOf(result.stdout.slice(0, status))).toEqual(wordsOf([`WI-0009: ${title}`]));
    expect(result.stdout.slice(status, status + 4)).toEqual(['Status: written', '', 'Tasks: none', '']);
    expect(wordsOf(result.stdout.slice(status + 4))).toEqual(wordsOf([request]));
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-JSON-OUTPUT
  it('WI-0044-10000000_TC-JSON-OUTPUT emits the JSON summary and conforms to its schema', async () => {
    const root = await createRepository();
    const longLine = [...words(29, 9, 'j'), 'jsonwordxx'].join(' ');
    expect(codePoints(longLine)).toBe(300);
    await writeFixture(root, requestPath('WI-0001'), `# Fixture title\n\nLine one.\n\n  Indented line.   \nLine four.\n${longLine}\n\n`);
    await writeRecord(root, 'WI-0005', { workItemId: 'WI-0005', title: 'Qualified title', ...recordFields('WI-0005'), request: { text: 'First paragraph.\n\n# Heading kept\nLast line.' } });

    const expected = [
      {
        workItemId: 'WI-0001',
        response: {
          schema: SUMMARY_V2_SCHEMA,
          workItemId: 'WI-0001',
          title: 'Fixture title',
          status: 'written',
          objective: null,
          tasks: [],
          source: 'work-item-request.md',
          path: '.docs/work-items/WI-0001/work-item-request.md',
          request: `Line one.\n\n  Indented line.\nLine four.\n${longLine}`,
        },
      },
      {
        workItemId: 'WI-0005',
        response: {
          schema: SUMMARY_V2_SCHEMA,
          workItemId: 'WI-0005',
          title: 'Qualified title',
          status: 'active',
          objective: 'Fixture objective.',
          tasks: [],
          source: 'work-item.json',
          path: '.docs/work-items/WI-0005/work-item.json',
          request: 'First paragraph.\n\n# Heading kept\nLast line.',
        },
      },
    ];
    for (const { workItemId, response } of expected) {
      const result = await summary(root, workItemId, true);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      const parsed = JSON.parse(result.stdout.join('\n'));
      expect(parsed).toEqual(response);
      expect(await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, parsed)).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-JSON-SCHEMA-CONTRACT
  it('WI-0044-10000000_TC-JSON-SCHEMA-CONTRACT defines a closed cli-work-item-summary/v1 response schema', async () => {
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', SUMMARY_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    expect(schema.$id).toBe(SUMMARY_SCHEMA);
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(['path', 'request', 'schema', 'source', 'title', 'workItemId']);
    expect([...schema.properties.source.enum].sort()).toEqual(['work-item-request.md', 'work-item.json']);
    expect(Array.isArray(schema.examples) && schema.examples.length > 0).toBe(true);
    for (const example of schema.examples) expect(await validateAgainstSchema(SUMMARY_SCHEMA_PATH, example)).toEqual([]);

    const example = schema.examples[0] as Record<string, unknown>;
    const withoutRequest = { ...example };
    delete withoutRequest.request;
    for (const malformed of [{ ...example, extra: true }, withoutRequest, { ...example, source: 'request.md' }]) {
      expect((await validateAgainstSchema(SUMMARY_SCHEMA_PATH, malformed)).length).toBeGreaterThan(0);
    }
  });

  // SDLC-TEST-CASE: WI-0120-10000000_TC-TITLE-DESCRIPTION-SOURCES
  it('WI-0120-10000000_TC-TITLE-DESCRIPTION-SOURCES names the front-matter title and the level-one heading in the title description', async () => {
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', SUMMARY_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    const description = schema.properties.title.description as string;
    expect(description).toContain('the work-item.json title');
    expect(description).toContain('work-item-request.md');
    expect(description).toMatch(/the `title` of its front matter/);
    expect(description).toMatch(/level-one heading without the marker/);
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-MISSING-OR-DUPLICATE-OPTION
  it('WI-0044-10000000_TC-MISSING-OR-DUPLICATE-OPTION rejects a missing, empty, or repeated --work-item', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0001'), '# Fixture title\n\nBody.\n');
    await writeFixture(root, requestPath('WI-0002'), '# Fixture title\n\nBody.\n');
    for (const args of [['work-item', 'summary'], ['work-item', 'summary', '--json'], ['work-item', 'summary', '--work-item', '']]) {
      expectFailure(await run(args, root), USAGE);
    }
    expectFailure(await run(['work-item', 'summary', '--work-item', 'WI-0001', '--work-item', 'WI-0002'], root), 'Duplicate --work-item option.');
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-MALFORMED-ID
  it('WI-0044-10000000_TC-MALFORMED-ID rejects malformed work-item identifiers', async () => {
    const root = await createRepository();
    await writeFixture(root, '.docs/WI-0001/work-item-request.md', '# Escaped title\n\nEscaped body.\n');
    for (const value of ['wi-0001', 'WI-', 'WI-0001-10000000', '../WI-0001']) {
      for (const json of [false, true]) {
        const result = await summary(root, value, json);
        expectFailure(result, `Invalid work-item ID: ${value}`);
        expect(result.stderr).not.toContain('Escaped');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-UNKNOWN-ID
  it('WI-0044-10000000_TC-UNKNOWN-ID rejects a well-formed identifier with no work item', async () => {
    const root = await createRepository();
    await writeFixture(root, '.docs/work-items/WI-0098/notes.txt', 'unrelated\n');
    for (const workItemId of ['WI-0099', 'WI-0098']) {
      for (const json of [false, true]) expectFailure(await summary(root, workItemId, json), `Work item not found: ${workItemId}`);
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-READ-ONLY
  it('WI-0044-10000000_TC-READ-ONLY leaves the repository unchanged after successful and failing runs', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0001'), '# Fixture title\n\nLine one.\n');
    await writeRecord(root, 'WI-0005', { workItemId: 'WI-0005', title: 'Qualified title', ...recordFields('WI-0005'), request: { text: 'Record request.' } });
    await writeFixture(root, recordPath('WI-0007'), '{not json');
    await writeFixture(root, requestPath('WI-0004'), 'Title without marker\n');
    await git(root, ['add', '--', '.docs']);
    await git(root, ['commit', '--quiet', '-m', 'summary fixtures']);

    const snapshot = async (): Promise<{ files: Record<string, string>; status: string; head: string }> => {
      const files: Record<string, string> = {};
      const walk = async (directory: string): Promise<void> => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) {
            if (entry.name !== '.git' || directory !== root) await walk(path);
          } else {
            files[relative(root, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
          }
        }
      };
      await walk(root);
      return { files, status: await git(root, ['status', '--porcelain', '--untracked-files=all']), head: (await git(root, ['rev-parse', 'HEAD'])).trim() };
    };

    const before = await snapshot();
    expect(Object.keys(before.files).length).toBe(5);
    expect((await summary(root, 'WI-0001')).code).toBe(0);
    expect((await summary(root, 'WI-0005', true)).code).toBe(0);
    expect((await run(['work-item', 'summary'], root)).code).toBe(1);
    expect((await summary(root, 'wi-0001')).code).toBe(1);
    expect((await summary(root, 'WI-0099')).code).toBe(1);
    expect((await summary(root, 'WI-0007')).code).toBe(1);
    expect((await summary(root, 'WI-0004', true)).code).toBe(1);
    expect(await snapshot()).toEqual(before);
  });
});

describe('work-item summary wrapping', () => {
  // SDLC-TEST-CASE: WI-0044-10000000_TC-WRAP-SHORT-LINES
  it('WI-0044-10000000_TC-WRAP-SHORT-LINES keeps lines within the limit unchanged', () => {
    const exactly120 = `${'x'.repeat(59)} ${'y'.repeat(60)}`;
    const exactly119 = `${'z'.repeat(50)} ${'w'.repeat(68)}`;
    expect(codePoints(exactly120)).toBe(120);
    expect(codePoints(exactly119)).toBe(119);
    const input = [exactly120, exactly119, '    indented line', '', 'second paragraph', 'trailing spaces   ', `${exactly120}  \t`].join('\n');
    expect(wrapSummaryText(input)).toEqual([exactly120, exactly119, '    indented line', '', 'second paragraph', 'trailing spaces', exactly120]);
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-WRAP-WORD-BOUNDARIES
  it('WI-0044-10000000_TC-WRAP-WORD-BOUNDARIES wraps long lines greedily at space and tab runs', () => {
    const lastSpaceAt116 = `${'a'.repeat(50)} ${'c'.repeat(64)} ${'b'.repeat(5)}`;
    expect(codePoints(lastSpaceAt116)).toBe(121);
    expect(lastSpaceAt116.lastIndexOf(' ') + 1).toBe(116);
    expect(wrapSummaryLine(lastSpaceAt116)).toEqual([`${'a'.repeat(50)} ${'c'.repeat(64)}`, 'b'.repeat(5)]);

    const paragraphWords = words(30);
    const paragraph = paragraphWords.join(' ');
    expect(codePoints(paragraph)).toBe(299);
    const paragraphLines = wrapSummaryLine(paragraph);
    expect(paragraphLines).toEqual([paragraphWords.slice(0, 12).join(' '), paragraphWords.slice(12, 24).join(' '), paragraphWords.slice(24).join(' ')]);

    const w = words(26, 9, 'i');
    const first = `  ${w[0]}   ${w[1]}\t${w.slice(2, 11).join(' ')}`;
    const second = `${w[11]}\t${w.slice(12, 23).join(' ')}`;
    const third = w.slice(23).join(' ');
    expect(codePoints(first)).toBe(113);
    expect(codePoints(second)).toBe(119);
    const indented = `${first}   ${second} ${third}`;
    const indentedLines = wrapSummaryLine(indented);
    expect(indentedLines).toEqual([first, second, third]);

    for (const [input, lines] of [[paragraph, paragraphLines], [indented, indentedLines]] as const) {
      for (const [index, line] of lines.entries()) {
        expect(codePoints(line)).toBeLessThanOrEqual(SUMMARY_LINE_WIDTH);
        expect(line).not.toMatch(/[ \t]$/u);
        if (index > 0 || input === paragraph) expect(line).not.toMatch(/^[ \t]/u);
      }
      expect(wordsOf(lines)).toEqual(wordsOf([input]));
    }
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-WRAP-LONG-TOKENS
  it('WI-0044-10000000_TC-WRAP-LONG-TOKENS splits unbreakable tokens deterministically', () => {
    const alphabet = (length: number): string => Array.from({ length }, (_, index) => String.fromCharCode(97 + (index % 26))).join('');
    const token250 = alphabet(250);
    const token130 = alphabet(130).toUpperCase();
    const astral130 = '\u{1F600}'.repeat(130);
    const inputs = [token250, `short words ${token130} tail words`, astral130, `  ${'b'.repeat(130)}`];
    const expected = [
      [token250.slice(0, 120), token250.slice(120, 240), token250.slice(240)],
      ['short words', token130.slice(0, 120), `${token130.slice(120)} tail words`],
      ['\u{1F600}'.repeat(120), '\u{1F600}'.repeat(10)],
      [`  ${'b'.repeat(118)}`, 'b'.repeat(12)],
    ];
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
    for (const [index, input] of inputs.entries()) {
      const once = wrapSummaryLine(input);
      expect(once).toEqual(expected[index]);
      for (const line of once) {
        expect(Array.from(line).length).toBeLessThanOrEqual(SUMMARY_LINE_WIDTH);
        expect(loneSurrogate.test(line)).toBe(false);
      }
      expect(wrapSummaryLine(input)).toEqual(once);
    }
  });
});

interface ListReport {
  readonly items: Array<{ workItemId: string; status: string; title: string; path: string }>;
  readonly findings: string[];
}

function listReport(result: RunResult): ListReport {
  return JSON.parse(result.stdout.join('\n')) as ListReport;
}

describe('work-item list and summary front-matter requests', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0072-10000000_TC-FRONT-MATTER-READERS
  it('WI-0072-10000000_TC-FRONT-MATTER-READERS reads the title and request of a front-matter document', async () => {
    const root = await createRepository();
    const title = 'doc: "quoted" # title';
    const body = '## Details\n\nLine one: with # hash.   \n\n  Indented line.\n\n\n';
    await writeFixture(root, requestPath('WI-0001'), `---\ntitle: 'doc: "quoted" # title'\npriority: low\n---\n\n${body}`);
    const normalized = '## Details\n\nLine one: with # hash.\n\n  Indented line.';

    const list = await run(['work-item', 'list', '--work-item', 'WI-0001', '--json'], root);
    expect(list.code).toBe(0);
    expect(list.stderr).toBe('');
    expect(listReport(list).items).toEqual([{ workItemId: 'WI-0001', status: 'written', title, path: requestPath('WI-0001') }]);
    expect(listReport(list).findings).toEqual([]);

    const plain = await summary(root, 'WI-0001');
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toEqual([`WI-0001: ${title}`, 'Status: written', '', 'Tasks: none', '', ...normalized.split('\n')]);

    const json = await summary(root, 'WI-0001', true);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe('');
    const parsed = JSON.parse(json.stdout.join('\n')) as { title: string; request: string; source: string; path: string };
    expect(parsed).toEqual(expect.objectContaining({ title, request: normalized, source: 'work-item-request.md', path: requestPath('WI-0001') }));
    for (const output of [plain.stdout.join('\n'), parsed.request]) {
      expect(output).not.toContain('---');
      expect(output).not.toContain('title:');
      expect(output).not.toContain('priority:');
    }
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-FRONT-MATTER-REJECTIONS
  it('WI-0072-10000000_TC-FRONT-MATTER-REJECTIONS rejects front matter that breaks the rule in list and summary', async () => {
    const documents: ReadonlyArray<readonly [string, string]> = [
      ['unclosed block', '---\ntitle: Unclosed\npriority: high\n\nBody.\n'],
      ['missing title', '---\npriority: high\n---\n\nBody.\n'],
      ['unknown priority', '---\ntitle: Critical\npriority: critical\n---\n\nBody.\n'],
      ['missing priority', '---\ntitle: No priority\n---\n\nBody.\n'],
      ['extra key', '---\ntitle: Extra\npriority: high\nstatus: x\n---\n\nBody.\n'],
    ];
    for (const [label, content] of documents) {
      const root = await createRepository();
      await writeFixture(root, requestPath('WI-0001'), content);

      const list = await run(['work-item', 'list', '--json'], root);
      expect(list.code, label).toBe(1);
      const report = listReport(list);
      expect(report.items.map((item) => item.workItemId), label).not.toContain('WI-0001');
      expect(report.findings.some((finding) => finding.startsWith('Invalid work-item request document: ') && finding.endsWith(`/${requestPath('WI-0001')}`)), `${label}\n${report.findings.join('\n')}`).toBe(true);

      for (const json of [false, true]) {
        const result = await summary(root, 'WI-0001', json);
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toBe('Invalid work-item request document: .docs/work-items/WI-0001/work-item-request.md');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-REQUEST-STATUS-READERS
  it('WI-0143-10000000_TC-REQUEST-STATUS-READERS summarizes a withdrawn request and rejects any other front-matter status in summary and list', async () => {
    const body = 'Withdrawn body line.\n';
    const withdrawn = await createRepository();
    await writeFixture(withdrawn, requestPath('WI-0001'), `---\ntitle: Withdrawn request\npriority: high\nstatus: withdrawn\n---\n\n${body}`);
    const written = await createRepository();
    await writeFixture(written, requestPath('WI-0001'), `---\ntitle: Withdrawn request\npriority: high\n---\n\n${body}`);

    const plain = await summary(withdrawn, 'WI-0001');
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toEqual(['WI-0001: Withdrawn request', 'Status: withdrawn', '', 'Tasks: none', '', 'Withdrawn body line.']);
    const json = await summary(withdrawn, 'WI-0001', true);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe('');
    const reference = await summary(written, 'WI-0001', true);
    expect(reference.code).toBe(0);
    // WI-0307: the status of a withdrawn request is withdrawn; every other member equals the one without the key.
    const { status: withdrawnStatus, ...withdrawnRest } = JSON.parse(json.stdout.join('\n')) as Record<string, unknown>;
    const { status: writtenStatus, ...writtenRest } = JSON.parse(reference.stdout.join('\n')) as Record<string, unknown>;
    expect(withdrawnStatus).toBe('withdrawn');
    expect(writtenStatus).toBe('written');
    expect(withdrawnRest).toEqual(writtenRest);

    for (const status of ['written', 'deferred']) {
      const root = await createRepository();
      await writeFixture(root, requestPath('WI-0001'), `---\ntitle: Other status\npriority: high\nstatus: ${status}\n---\n\n${body}`);
      for (const asJson of [false, true]) {
        const result = await summary(root, 'WI-0001', asJson);
        expect(result.code, status).toBe(1);
        expect(result.stdout, status).toEqual([]);
        expect(result.stderr, status).toBe('Invalid work-item request document: .docs/work-items/WI-0001/work-item-request.md');
      }
      const list = await run(['work-item', 'list', '--json'], root);
      expect(list.code, status).toBe(1);
      const report = listReport(list);
      expect(report.items.map((item) => item.workItemId), status).not.toContain('WI-0001');
      expect(report.findings.some((finding) => finding.startsWith('Invalid work-item request document: ') && finding.endsWith(`/${requestPath('WI-0001')}`)), `${status}\n${report.findings.join('\n')}`).toBe(true);
    }
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-REQUEST-RULE-OVERRIDES
  it('WI-0174-10000000_TC-REQUEST-RULE-OVERRIDES reads the title and request of a front matter with workItemOverrides', async () => {
    const root = await createRepository();
    const title = 'Milestone request';
    const body = 'The request below the front matter.\n\nSecond paragraph.';
    const frontMatter = `---\ntitle: ${title}\npriority: high\nworkItemOverrides:\n  context:\n    mergeTarget:\n      branch: master\n  dependsOn:\n    - WI-0002\n  objective: "1"\n---\n`;
    await writeFixture(root, requestPath('WI-0001'), `${frontMatter}\n${body}\n`);

    const list = await run(['work-item', 'list', '--work-item', 'WI-0001', '--json'], root);
    expect(list.code, list.stderr).toBe(0);
    expect(listReport(list).findings).toEqual([]);
    expect(listReport(list).items).toEqual([{ workItemId: 'WI-0001', status: 'written', title, path: requestPath('WI-0001') }]);

    const json = await summary(root, 'WI-0001', true);
    expect(json.code, json.stderr).toBe(0);
    expect(json.stderr).toBe('');
    const parsed = JSON.parse(json.stdout.join('\n')) as { title: string; request: string };
    expect(parsed.title).toBe(title);
    expect(parsed.request).toBe(body);
    expect(parsed.request).not.toContain('workItemOverrides');
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-REQUEST-RULE-MALFORMED
  it('WI-0174-10000000_TC-REQUEST-RULE-MALFORMED rejects a workItemOverrides that is not a mapping in list and summary', async () => {
    const documents: ReadonlyArray<readonly [string, string]> = [
      ['string', '---\ntitle: String overrides\npriority: high\nworkItemOverrides: text\n---\n\nBody.\n'],
      ['sequence', '---\ntitle: Sequence overrides\npriority: high\nworkItemOverrides:\n  - type\n  - feature\n---\n\nBody.\n'],
      ['null', '---\ntitle: Null overrides\npriority: high\nworkItemOverrides: null\n---\n\nBody.\n'],
    ];
    for (const [label, content] of documents) {
      const root = await createRepository();
      await writeFixture(root, requestPath('WI-0001'), content);

      const list = await run(['work-item', 'list', '--json'], root);
      expect(list.code, label).toBe(1);
      const report = listReport(list);
      expect(report.items.map((item) => item.workItemId), label).not.toContain('WI-0001');
      expect(report.findings.some((finding) => finding.startsWith('Invalid work-item request document: ') && finding.endsWith(`/${requestPath('WI-0001')}`)), `${label}\n${report.findings.join('\n')}`).toBe(true);

      for (const json of [false, true]) {
        const result = await summary(root, 'WI-0001', json);
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toBe('Invalid work-item request document: .docs/work-items/WI-0001/work-item-request.md');
      }
    }
  });
});

interface TaskFixture {
  readonly file: string;
  readonly taskUid: string;
  readonly taskType: string;
  readonly processingStatus: string;
  readonly title: string;
  readonly status: string;
}

function taskPath(workItemId: string, file: string): string {
  return `.docs/work-items/${workItemId}/steps/${file}`;
}

function taskEnvelope(workItemId: string, task: TaskFixture): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId,
    taskUid: task.taskUid,
    orderKey: task.taskUid.slice(-8),
    parentTaskUid: null,
    taskType: task.taskType,
    processingStatus: task.processingStatus,
    title: task.title,
    task: { status: task.status, intent: {}, result: null },
  };
}

async function writeTask(root: string, workItemId: string, task: TaskFixture): Promise<void> {
  await writeFixture(root, taskPath(workItemId, task.file), YAML.stringify(taskEnvelope(workItemId, task)));
}

/**
 * FIX-SUMMARY-TASKS: three task records whose path order differs from their type and title order, written
 * out of path order, each with a processingStatus that differs from its task.status.
 */
const QUALIFIED_TASKS: readonly TaskFixture[] = [
  { file: 'WI-0010-30000000-review.yaml', taskUid: 'WI-0010-30000000', taskType: 'review', processingStatus: 'unprocessed', title: 'Check the change', status: 'planned' },
  { file: 'WI-0010-10000000-test-strategy.yaml', taskUid: 'WI-0010-10000000', taskType: 'test-strategy', processingStatus: 'processing_completed', title: 'Define the strategy', status: 'defined' },
  { file: 'WI-0010-20000000-implementation.yaml', taskUid: 'WI-0010-20000000', taskType: 'implementation', processingStatus: 'processing_started', title: 'Add the change', status: 'active' },
];

const QUALIFIED_TABLE = [
  'Type            Status   Title',
  'test-strategy   defined  Define the strategy',
  'implementation  active   Add the change',
  'review          planned  Check the change',
];

async function writeQualifiedWithTasks(root: string): Promise<void> {
  await writeRecord(root, 'WI-0010', {
    workItemId: 'WI-0010',
    title: 'Qualified title',
    ...recordFields('WI-0010', 'Show what the work item is for.'),
    request: { text: 'First paragraph.\n\nLast line.' },
  });
  for (const task of QUALIFIED_TASKS) await writeTask(root, 'WI-0010', task);
}

describe('work-item summary status, objective, and tasks', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0101-10000000_TC-QUALIFIED-SUMMARY
  it('WI-0101-10000000_TC-QUALIFIED-SUMMARY shows the status, objective, task table, and request of a qualified work item', async () => {
    const root = await createRepository();
    await writeQualifiedWithTasks(root);

    const result = await summary(root, 'WI-0010');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toEqual([
      'WI-0010: Qualified title',
      'Status: active',
      'Objective: Show what the work item is for.',
      '',
      ...QUALIFIED_TABLE,
      '',
      'First paragraph.',
      '',
      'Last line.',
    ]);
    for (const line of result.stdout) expect(line).not.toMatch(/\s$/u);

    const list = await run(['task', 'list', '--work-item', 'WI-0010', '--json'], root);
    expect(list.code).toBe(0);
    const listed = (JSON.parse(list.stdout.join('\n')) as { items: Array<{ taskType: string; taskStatus: string }> }).items;
    expect(listed.map((item) => `${item.taskType} ${item.taskStatus}`)).toEqual(QUALIFIED_TABLE.slice(1).map((row) => row.split(/ +/u).slice(0, 2).join(' ')));
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-REQUEST-ONLY-SUMMARY
  it('WI-0101-10000000_TC-REQUEST-ONLY-SUMMARY shows status written and no tasks for a request-only work item', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0011'), '# Request title\n\nObjective: not a header line.\nSecond line.\n');
    await writeFixture(root, requestPath('WI-0012'), '# Empty request\n\n');

    const withBody = await summary(root, 'WI-0011');
    expect(withBody.code).toBe(0);
    expect(withBody.stderr).toBe('');
    expect(withBody.stdout).toEqual(['WI-0011: Request title', 'Status: written', '', 'Tasks: none', '', 'Objective: not a header line.', 'Second line.']);
    expect(withBody.stdout.slice(0, withBody.stdout.indexOf('')).some((line) => line.startsWith('Objective:'))).toBe(false);

    const empty = await summary(root, 'WI-0012');
    expect(empty.code).toBe(0);
    expect(empty.stderr).toBe('');
    expect(empty.stdout).toEqual(['WI-0012: Empty request', 'Status: written', '', 'Tasks: none']);
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-NO-TASK-RECORDS
  it('WI-0101-10000000_TC-NO-TASK-RECORDS prints Tasks none without task records and ends at the table for an empty request', async () => {
    const root = await createRepository();
    for (const workItemId of ['WI-0013', 'WI-0014']) {
      await writeRecord(root, workItemId, { workItemId, title: 'No tasks', ...recordFields(workItemId), request: { text: 'Request line.' } });
    }
    await mkdir(join(root, '.docs/work-items/WI-0014/steps'), { recursive: true });

    for (const workItemId of ['WI-0013', 'WI-0014']) {
      const plain = await summary(root, workItemId);
      expect(plain.code, workItemId).toBe(0);
      expect(plain.stderr, workItemId).toBe('');
      expect(plain.stdout, workItemId).toEqual([`${workItemId}: No tasks`, 'Status: active', 'Objective: Fixture objective.', '', 'Tasks: none', '', 'Request line.']);

      const json = await summary(root, workItemId, true);
      expect(json.code, workItemId).toBe(0);
      expect(json.stderr, workItemId).toBe('');
      expect(JSON.parse(json.stdout.join('\n')).tasks, workItemId).toEqual([]);
    }

    await writeRecord(root, 'WI-0015', { workItemId: 'WI-0015', title: 'Empty request', ...recordFields('WI-0015'), request: { text: '  \n\n' } });
    await writeTask(root, 'WI-0015', { file: 'WI-0015-10000000-implementation.yaml', taskUid: 'WI-0015-10000000', taskType: 'implementation', processingStatus: 'unprocessed', title: 'Only task', status: 'planned' });
    const emptyRequest = await summary(root, 'WI-0015');
    expect(emptyRequest.code).toBe(0);
    expect(emptyRequest.stderr).toBe('');
    expect(emptyRequest.stdout).toEqual([
      'WI-0015: Empty request',
      'Status: active',
      'Objective: Fixture objective.',
      '',
      'Type            Status   Title',
      'implementation  planned  Only task',
    ]);
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-INVALID-RECORD-FIELDS
  it('WI-0101-10000000_TC-INVALID-RECORD-FIELDS rejects a work-item.json without status, objective, or stepsPath', async () => {
    const root = await createRepository();
    const valid = { workItemId: 'WI-0016', title: 'Record title', ...recordFields('WI-0016'), request: { text: 'Record request.' } };
    await writeTask(root, 'WI-0016', { file: 'WI-0016-10000000-implementation.yaml', taskUid: 'WI-0016-10000000', taskType: 'implementation', processingStatus: 'unprocessed', title: 'Valid task', status: 'planned' });
    const { status: _status, ...withoutStatus } = valid;
    const { objective: _objective, ...withoutObjective } = valid;
    const { stepsPath: _stepsPath, ...withoutStepsPath } = valid;
    const variants: ReadonlyArray<readonly [string, unknown]> = [
      ['status absent', withoutStatus],
      ['status empty', { ...valid, status: '' }],
      ['objective absent', withoutObjective],
      ['objective not a string', { ...valid, objective: 42 }],
      ['stepsPath absent', withoutStepsPath],
    ];
    for (const [label, record] of variants) {
      await writeRecord(root, 'WI-0016', record);
      for (const json of [false, true]) {
        const result = await summary(root, 'WI-0016', json);
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toBe('Invalid work-item record: .docs/work-items/WI-0016/work-item.json');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-INVALID-TASK-RECORD
  it('WI-0101-10000000_TC-INVALID-TASK-RECORD rejects an unparsable or incomplete task record', async () => {
    const root = await createRepository();
    await writeRecord(root, 'WI-0017', { workItemId: 'WI-0017', title: 'Record title', ...recordFields('WI-0017'), request: { text: 'Record request.' } });
    await writeTask(root, 'WI-0017', { file: 'WI-0017-10000000-test-strategy.yaml', taskUid: 'WI-0017-10000000', taskType: 'test-strategy', processingStatus: 'processing_completed', title: 'Valid task', status: 'defined' });
    const defective: TaskFixture = { file: 'WI-0017-20000000-implementation.yaml', taskUid: 'WI-0017-20000000', taskType: 'implementation', processingStatus: 'unprocessed', title: 'Defective task', status: 'planned' };
    const envelope = taskEnvelope('WI-0017', defective);
    const { title: _title, ...withoutTitle } = envelope;
    const variants: ReadonlyArray<readonly [string, string]> = [
      ['not YAML', 'taskType: [unclosed\ntitle: "x\n'],
      ['title absent', YAML.stringify(withoutTitle)],
      ['taskType empty', YAML.stringify({ ...envelope, taskType: '' })],
      ['task.status absent', YAML.stringify({ ...envelope, task: { intent: {}, result: null } })],
    ];
    for (const [label, content] of variants) {
      await writeFixture(root, taskPath('WI-0017', defective.file), content);
      for (const json of [false, true]) {
        const result = await summary(root, 'WI-0017', json);
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toBe(`Invalid task record: ${taskPath('WI-0017', defective.file)}`);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-JSON-V2-OUTPUT
  it('WI-0101-10000000_TC-JSON-V2-OUTPUT reports status, objective, and tasks under cli-work-item-summary/v2', async () => {
    const root = await createRepository();
    await writeQualifiedWithTasks(root);
    await writeFixture(root, requestPath('WI-0011'), '# Request title\n\nObjective: not a header line.\nSecond line.\n');

    const expected = [
      {
        workItemId: 'WI-0010',
        response: {
          schema: SUMMARY_V2_SCHEMA,
          workItemId: 'WI-0010',
          title: 'Qualified title',
          status: 'active',
          objective: 'Show what the work item is for.',
          tasks: [
            { taskType: 'test-strategy', title: 'Define the strategy', status: 'defined' },
            { taskType: 'implementation', title: 'Add the change', status: 'active' },
            { taskType: 'review', title: 'Check the change', status: 'planned' },
          ],
          source: 'work-item.json',
          path: '.docs/work-items/WI-0010/work-item.json',
          request: 'First paragraph.\n\nLast line.',
        },
      },
      {
        workItemId: 'WI-0011',
        response: {
          schema: SUMMARY_V2_SCHEMA,
          workItemId: 'WI-0011',
          title: 'Request title',
          status: 'written',
          objective: null,
          tasks: [],
          source: 'work-item-request.md',
          path: '.docs/work-items/WI-0011/work-item-request.md',
          request: 'Objective: not a header line.\nSecond line.',
        },
      },
    ];
    for (const { workItemId, response } of expected) {
      const result = await summary(root, workItemId, true);
      expect(result.code, workItemId).toBe(0);
      expect(result.stderr, workItemId).toBe('');
      const parsed = JSON.parse(result.stdout.join('\n'));
      expect(parsed, workItemId).toEqual(response);
      expect(await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, parsed), workItemId).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-JSON-V2-SCHEMA
  it('WI-0101-10000000_TC-JSON-V2-SCHEMA defines a closed cli-work-item-summary/v2 schema that requires every field', async () => {
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', SUMMARY_V2_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    expect(schema.$id).toBe(SUMMARY_V2_SCHEMA);
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(['objective', 'path', 'request', 'schema', 'source', 'status', 'tasks', 'title', 'workItemId']);
    const taskEntry = schema.$defs.Task as Record<string, any>;
    expect(schema.properties.tasks.items.$ref).toBe('#/$defs/Task');
    expect(taskEntry.type).toBe('object');
    expect(taskEntry.additionalProperties).toBe(false);
    expect([...taskEntry.required].sort()).toEqual(['status', 'taskType', 'title']);
    expect(Array.isArray(schema.examples) && schema.examples.length > 0).toBe(true);
    for (const example of schema.examples) expect(await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, example)).toEqual([]);

    const example = schema.examples[0] as Record<string, any>;
    expect(Array.isArray(example.tasks) && example.tasks.length > 0).toBe(true);
    const withoutTasks = { ...example };
    delete withoutTasks.tasks;
    const extendedTask = { ...example, tasks: [{ ...example.tasks[0], taskUid: 'WI-0101-20000000' }] };
    for (const malformed of [{ ...example, extra: true }, withoutTasks, extendedTask]) {
      expect((await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, malformed)).length).toBeGreaterThan(0);
    }
  });

  // SDLC-TEST-CASE: WI-0101-10000000_TC-LINE-WIDTH
  it('WI-0101-10000000_TC-LINE-WIDTH wraps a long objective and a long table row within 120 code points', async () => {
    const root = await createRepository();
    const objective = [...words(19, 9, 'o'), 'objectivew'].join(' ');
    const longTitle = [...words(14, 9, 'l'), 'longtitlew'].join(' ');
    expect(codePoints(objective)).toBe(200);
    await writeRecord(root, 'WI-0018', { workItemId: 'WI-0018', title: 'Wide title', ...recordFields('WI-0018', objective), request: { text: '' } });
    await writeTask(root, 'WI-0018', { file: 'WI-0018-10000000-implementation.yaml', taskUid: 'WI-0018-10000000', taskType: 'implementation', processingStatus: 'unprocessed', title: longTitle, status: 'planned' });
    await writeTask(root, 'WI-0018', { file: 'WI-0018-20000000-review.yaml', taskUid: 'WI-0018-20000000', taskType: 'review', processingStatus: 'unprocessed', title: 'Short title', status: 'active' });
    const longRow = `implementation  planned  ${longTitle}`;
    const shortRow = 'review          active   Short title';
    expect(codePoints(longRow)).toBeGreaterThan(SUMMARY_LINE_WIDTH);

    const result = await summary(root, 'WI-0018');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const objectiveLines = wrapSummaryText(`Objective: ${objective}`);
    const longRowLines = wrapSummaryLine(longRow);
    expect(objectiveLines.length).toBeGreaterThan(1);
    expect(longRowLines.length).toBeGreaterThan(1);
    expect(result.stdout).toEqual([
      'WI-0018: Wide title',
      'Status: active',
      ...objectiveLines,
      '',
      'Type            Status   Title',
      ...longRowLines,
      shortRow,
    ]);
    for (const line of result.stdout) expect(codePoints(line)).toBeLessThanOrEqual(SUMMARY_LINE_WIDTH);
    expect(wordsOf(objectiveLines)).toEqual(wordsOf([`Objective: ${objective}`]));
    expect(wordsOf(longRowLines)).toEqual(wordsOf([longRow]));
  });
});

/** WI-0156: run `callback` with an empty temporary HOME and no SDLC_CONFIG, so no user configuration is read. */
async function withEmptyHome<T>(callback: () => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-work-item-summary-home-'));
  temporaryDirectories.push(home);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  delete process.env.SDLC_CONFIG;
  try {
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('work-item list, summary and next with a request dependency declaration (WI-0156)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0156-10000000_TC-DECLARATION-READERS
  it('WI-0156-10000000_TC-DECLARATION-READERS reads a request that declares dependencies in list and summary', async () => {
    await withEmptyHome(async () => {
      const root = await createRepository();
      const title = 'Waits on two work items';
      await writeFixture(root, requestPath('WI-0003'), `---\ntitle: ${title}\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n---\n\nThe request body.\n`);

      const list = await run(['work-item', 'list', '--work-item', 'WI-0003', '--json'], root);
      expect(list.code).toBe(0);
      expect(listReport(list).items).toEqual([{ workItemId: 'WI-0003', status: 'written', title, path: requestPath('WI-0003') }]);
      expect(listReport(list).findings).toEqual([]);

      const json = await summary(root, 'WI-0003', true);
      expect(json.code).toBe(0);
      expect(json.stderr).toBe('');
      const parsed = JSON.parse(json.stdout.join('\n')) as { title: string; request: string };
      expect(parsed.title).toBe(title);
      expect(parsed.request).toBe('The request body.');
      expect(parsed.request).not.toContain('dependsOn');
      expect(parsed.request).not.toContain('---');
    });
  });

  // SDLC-TEST-CASE: WI-0156-10000000_TC-DECLARATION-MALFORMED
  it('WI-0156-10000000_TC-DECLARATION-MALFORMED reports a malformed dependsOn as an invalid request document in list, summary and next', async () => {
    const globalReference = 'sdlc://repo/example.invalid%2Fother/WI-0002#work-item.json%23work-item/WI-0002';
    const declarations: ReadonlyArray<readonly [string, string]> = [
      ['a string', 'dependsOn: WI-0002'],
      ['a lowercase identifier', 'dependsOn:\n  - wi-0002'],
      ['a global reference', `dependsOn:\n  - "${globalReference}"`],
      ['a repeated entry', 'dependsOn:\n  - WI-0002\n  - WI-0002'],
    ];
    await withEmptyHome(async () => {
      for (const [label, declaration] of declarations) {
        const root = await createRepository();
        await writeFixture(root, requestPath('WI-0001'), `---\ntitle: Malformed\npriority: high\n${declaration}\n---\n\nBody.\n`);
        await writeFixture(root, requestPath('WI-0002'), '---\ntitle: Other\npriority: low\n---\n\nBody.\n');

        const list = await run(['work-item', 'list', '--json'], root);
        expect(list.code, label).toBe(1);
        const report = listReport(list);
        expect(report.items.map((item) => item.workItemId), label).not.toContain('WI-0001');
        const finding = report.findings.find((entry) => entry.startsWith('Invalid work-item request document: ') && entry.endsWith(`/${requestPath('WI-0001')}`));
        expect(finding, `${label}\n${report.findings.join('\n')}`).toBeDefined();

        for (const json of [false, true]) {
          const result = await summary(root, 'WI-0001', json);
          expect(result.code, label).toBe(1);
          expect(result.stdout, label).toEqual([]);
          expect(result.stderr, label).toBe(`Invalid work-item request document: ${requestPath('WI-0001')}`);
        }

        const next = await run(['work-item', 'next', '--json'], root);
        expect(next.code, label).toBe(1);
        const response = JSON.parse(next.stdout.join('\n')) as { workItem: { workItemId: string } | null; skipped: Array<{ workItemId: string }>; findings: string[] };
        expect(response.findings, label).toContain(finding);
        expect(response.workItem?.workItemId, label).not.toBe('WI-0001');
        expect(response.skipped.map((item) => item.workItemId), label).not.toContain('WI-0001');
      }
    });
  });
});

describe('work-item list and summary request origin', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0150-10000000_TC-READERS-ORIGIN
  it('WI-0150-10000000_TC-READERS-ORIGIN accepts the origin keys and rejects invalid origin values in list and summary', async () => {
    const body = '## Details\n\nThe request.';
    const valid: ReadonlyArray<readonly [string, string, string]> = [
      ['four keys', 'Four keys', `---\ntitle: Four keys\npriority: high\nauthoredBy: "sdlc-steward: a # b"\nfromRepository: other-repository\n---\n\n${body}\n`],
      ['two keys', 'Two keys', `---\ntitle: Two keys\npriority: high\n---\n\n${body}\n`],
      ['heading', 'Heading title', `# Heading title\n\n${body}\n`],
    ];
    for (const [label, title, content] of valid) {
      const root = await createRepository();
      await writeFixture(root, requestPath('WI-0001'), content);

      const list = await run(['work-item', 'list', '--json'], root);
      expect(list.code, label).toBe(0);
      expect(listReport(list).findings, label).toEqual([]);
      expect(listReport(list).items, label).toEqual([{ workItemId: 'WI-0001', status: 'written', title, path: requestPath('WI-0001') }]);

      const plain = await summary(root, 'WI-0001');
      expect(plain.code, label).toBe(0);
      expect(plain.stderr, label).toBe('');
      expect(plain.stdout, label).toEqual([`WI-0001: ${title}`, 'Status: written', '', 'Tasks: none', '', ...body.split('\n')]);
      const json = await summary(root, 'WI-0001', true);
      expect(json.code, label).toBe(0);
      const parsed = JSON.parse(json.stdout.join('\n')) as { title: string; request: string };
      expect(parsed, label).toEqual(expect.objectContaining({ title, request: body }));
      for (const output of [plain.stdout.join('\n'), parsed.request]) {
        for (const line of ['---', 'title:', 'priority:', 'authoredBy:', 'fromRepository:']) expect(output, label).not.toContain(line);
      }
    }

    const invalid: ReadonlyArray<readonly [string, string]> = [
      ['empty authoredBy', '---\ntitle: T\npriority: high\nauthoredBy: ""\nfromRepository: r\n---\n\nBody.\n'],
      ['blank authoredBy', '---\ntitle: T\npriority: high\nauthoredBy: "   "\nfromRepository: r\n---\n\nBody.\n'],
      ['numeric fromRepository', '---\ntitle: T\npriority: high\nauthoredBy: a\nfromRepository: 7\n---\n\nBody.\n'],
      ['list fromRepository', '---\ntitle: T\npriority: high\nfromRepository: [a, b]\n---\n\nBody.\n'],
    ];
    for (const [label, content] of invalid) {
      const root = await createRepository();
      await writeFixture(root, requestPath('WI-0001'), content);

      const list = await run(['work-item', 'list', '--json'], root);
      expect(list.code, label).toBe(1);
      const report = listReport(list);
      expect(report.items.map((item) => item.workItemId), label).not.toContain('WI-0001');
      expect(report.findings.some((finding) => finding.startsWith('Invalid work-item request document: ') && finding.endsWith(`/${requestPath('WI-0001')}`)), `${label}\n${report.findings.join('\n')}`).toBe(true);
      for (const json of [false, true]) {
        const result = await summary(root, 'WI-0001', json);
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toBe('Invalid work-item request document: .docs/work-items/WI-0001/work-item-request.md');
      }
    }
  });
});

/** The `acceptance` block of a front-matter request: the six keys, each line replaceable or removable by a test. */
function acceptanceBlock(overrides: Readonly<Record<string, string | null>> = {}): string {
  const lines: Record<string, string> = {
    decision: 'accepted',
    reason: '"A local read-only report command is inside SCOPE-1."',
    clauses: '\n    - SCOPE-1\n    - ROADMAP-2',
    guidelinesVersion: '4',
    decidedBy: 'sdlc-request-acceptor',
    decidedAt: '2026-12-01T18:00:00Z',
  };
  const body = Object.entries({ ...lines, ...overrides })
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([key, value]) => `  ${key}: ${value}`)
    .join('\n');
  return `acceptance:\n${body}\n`;
}

function decidedRequest(acceptance: string, title = 'Decided request'): string {
  return `---\ntitle: ${title}\npriority: high\n${acceptance}---\n\nDecided body line.\n`;
}

describe('work-item request acceptance mapping in summary and list (WI-0265)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0265-10000000_TC-REQUEST-RULE-REFUSED
  it('WI-0265-10000000_TC-REQUEST-RULE-REFUSED fails summary and list with the invalid-document finding for each malformed acceptance mapping', async () => {
    const malformed: ReadonlyArray<readonly [string, string]> = [
      ['unknown decision', acceptanceBlock({ decision: 'deferred' })],
      ['no decidedBy', acceptanceBlock({ decidedBy: null })],
      ['extra key', acceptanceBlock({ owner: 'someone' })],
      ['string guidelinesVersion', acceptanceBlock({ guidelinesVersion: '"4"' })],
      ['bad decidedAt', acceptanceBlock({ decidedAt: 'yesterday' })],
      ['scalar clauses', acceptanceBlock({ clauses: 'BOUND-2' })],
      ['scalar acceptance', 'acceptance: accepted\n'],
    ];
    for (const [label, block] of malformed) {
      const root = await createRepository();
      await writeFixture(root, requestPath('WI-0001'), decidedRequest(block));
      for (const asJson of [false, true]) {
        const result = await summary(root, 'WI-0001', asJson);
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toBe('Invalid work-item request document: .docs/work-items/WI-0001/work-item-request.md');
      }
      const list = await run(['work-item', 'list', '--json'], root);
      expect(list.code, label).toBe(1);
      const report = listReport(list);
      expect(report.items.map((item) => item.workItemId), label).not.toContain('WI-0001');
      expect(report.findings.some((finding) => finding.startsWith('Invalid work-item request document: ') && finding.endsWith(`/${requestPath('WI-0001')}`)), `${label}\n${report.findings.join('\n')}`).toBe(true);
    }
  });

  // SDLC-TEST-CASE: WI-0265-10000000_TC-SUMMARY-DECISION
  it('WI-0265-10000000_TC-SUMMARY-DECISION shows the decision of a request in plain and JSON output and validates the report', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0001'), decidedRequest(acceptanceBlock(), 'Accepted request'));
    await writeFixture(root, requestPath('WI-0002'), decidedRequest(acceptanceBlock({ decision: 'rejected', clauses: null, guidelinesVersion: 'null' }), 'Rejected request'));

    const accepted = await summary(root, 'WI-0001');
    expect(accepted.code).toBe(0);
    expect(accepted.stderr).toBe('');
    expect(accepted.stdout).toEqual([
      'WI-0001: Accepted request',
      'Status: written',
      'Decision: accepted',
      'Reason: A local read-only report command is inside SCOPE-1.',
      'Clauses: SCOPE-1, ROADMAP-2',
      'Guidelines version: 4',
      'Decided by: sdlc-request-acceptor',
      'Decided at: 2026-12-01T18:00:00Z',
      '',
      'Tasks: none',
      '',
      'Decided body line.',
    ]);
    const rejected = await summary(root, 'WI-0002');
    expect(rejected.code).toBe(0);
    expect(rejected.stderr).toBe('');
    expect(rejected.stdout).toEqual([
      'WI-0002: Rejected request',
      'Status: written',
      'Decision: rejected',
      'Reason: A local read-only report command is inside SCOPE-1.',
      'Guidelines version: none',
      'Decided by: sdlc-request-acceptor',
      'Decided at: 2026-12-01T18:00:00Z',
      '',
      'Tasks: none',
      '',
      'Decided body line.',
    ]);

    const acceptedJson = await summary(root, 'WI-0001', true);
    const rejectedJson = await summary(root, 'WI-0002', true);
    for (const result of [acceptedJson, rejectedJson]) {
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    }
    const acceptedReport = JSON.parse(acceptedJson.stdout.join('\n')) as Record<string, unknown>;
    const rejectedReport = JSON.parse(rejectedJson.stdout.join('\n')) as Record<string, unknown>;
    expect(acceptedReport).toEqual(expect.objectContaining({ status: 'written', acceptance: {
      decision: 'accepted',
      reason: 'A local read-only report command is inside SCOPE-1.',
      clauses: ['SCOPE-1', 'ROADMAP-2'],
      guidelinesVersion: 4,
      decidedBy: 'sdlc-request-acceptor',
      decidedAt: '2026-12-01T18:00:00Z',
    } }));
    expect(rejectedReport).toEqual(expect.objectContaining({ status: 'written', acceptance: {
      decision: 'rejected',
      reason: 'A local read-only report command is inside SCOPE-1.',
      guidelinesVersion: null,
      decidedBy: 'sdlc-request-acceptor',
      decidedAt: '2026-12-01T18:00:00Z',
    } }));
    expect(Object.keys(rejectedReport.acceptance as object)).not.toContain('clauses');
    for (const report of [acceptedReport, rejectedReport]) expect(await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, report)).toEqual([]);

    const { decision: _decision, ...withoutDecision } = acceptedReport.acceptance as Record<string, unknown>;
    expect((await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, { ...acceptedReport, acceptance: withoutDecision })).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(SUMMARY_V2_SCHEMA_PATH, { ...acceptedReport, acceptance: { ...(acceptedReport.acceptance as object), owner: 'someone' } })).length).toBeGreaterThan(0);
  });
});
