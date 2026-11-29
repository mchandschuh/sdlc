import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { SUMMARY_LINE_WIDTH, wrapSummaryLine, wrapSummaryText } from '../src/core/work-item-summary.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUMMARY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-summary/v1';
const SUMMARY_SCHEMA_PATH = 'sdlc-cli-work-item-summary/v1/sdlc-cli-work-item-summary.schema.json';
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
      expect(result.stdout).toEqual([`${workItemId}: Fixture title`, '', 'Line one.', '', '  Indented line.', 'Line four.']);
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
      expect(plain.stdout).toEqual(['WI-0003: Empty body']);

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
    await writeRecord(root, 'WI-0005', { workItemId: 'WI-0005', title: 'Qualified title', request: { text: 'First paragraph.\n\n# Heading kept\nLast line.' } });
    const result = await summary(root, 'WI-0005');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toEqual(['WI-0005: Qualified title', '', 'First paragraph.', '', '# Heading kept', 'Last line.']);
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-BOTH-FILES-PRECEDENCE
  it('WI-0044-10000000_TC-BOTH-FILES-PRECEDENCE prefers work-item.json when both files exist', async () => {
    const root = await createRepository();
    await writeRecord(root, 'WI-0006', { workItemId: 'WI-0006', title: 'Record title', request: { text: 'Record request.' } });
    await writeFixture(root, requestPath('WI-0006'), '# Request title\n\nRequest body.\n');
    const expected = ['WI-0006: Record title', '', 'Record request.'];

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
    const valid = { workItemId: 'WI-0007', title: 'Record title', request: { text: 'Record request.' } };
    const variants: readonly (string | { readonly directory: true })[] = [
      '{not json',
      '[]',
      '"text"',
      JSON.stringify({ ...valid, workItemId: 'WI-0008' }),
      JSON.stringify({ workItemId: 'WI-0007', request: valid.request }),
      JSON.stringify({ ...valid, title: '' }),
      JSON.stringify({ workItemId: 'WI-0007', title: 'Record title' }),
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
    const separator = result.stdout.indexOf('');
    expect(separator).toBeGreaterThan(1);
    expect(wordsOf(result.stdout.slice(0, separator))).toEqual(wordsOf([`WI-0009: ${title}`]));
    expect(wordsOf(result.stdout.slice(separator + 1))).toEqual(wordsOf([request]));
  });

  // SDLC-TEST-CASE: WI-0044-10000000_TC-JSON-OUTPUT
  it('WI-0044-10000000_TC-JSON-OUTPUT emits the JSON summary and conforms to its schema', async () => {
    const root = await createRepository();
    const longLine = [...words(29, 9, 'j'), 'jsonwordxx'].join(' ');
    expect(codePoints(longLine)).toBe(300);
    await writeFixture(root, requestPath('WI-0001'), `# Fixture title\n\nLine one.\n\n  Indented line.   \nLine four.\n${longLine}\n\n`);
    await writeRecord(root, 'WI-0005', { workItemId: 'WI-0005', title: 'Qualified title', request: { text: 'First paragraph.\n\n# Heading kept\nLast line.' } });

    const expected = [
      {
        workItemId: 'WI-0001',
        response: {
          schema: SUMMARY_SCHEMA,
          workItemId: 'WI-0001',
          title: 'Fixture title',
          source: 'work-item-request.md',
          path: '.docs/work-items/WI-0001/work-item-request.md',
          request: `Line one.\n\n  Indented line.\nLine four.\n${longLine}`,
        },
      },
      {
        workItemId: 'WI-0005',
        response: {
          schema: SUMMARY_SCHEMA,
          workItemId: 'WI-0005',
          title: 'Qualified title',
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
      expect(await validateAgainstSchema(SUMMARY_SCHEMA_PATH, parsed)).toEqual([]);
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
    await writeRecord(root, 'WI-0005', { workItemId: 'WI-0005', title: 'Qualified title', request: { text: 'Record request.' } });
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
    expect(plain.stdout).toEqual([`WI-0001: ${title}`, '', ...normalized.split('\n')]);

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
});
