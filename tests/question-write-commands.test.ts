import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { Git } from '../src/git/index.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const HUMAN_QUESTION_PATH = 'human-question/v1/human-question.schema.json';
const HQ_SCHEMA = 'https://schemas.handschuh.dev/sdlc/human-question/v1';
const temporaryDirectories: string[] = [];
const orchestratorLibrary = createRequire(import.meta.url)('../.claude/scripts/sdlc-orchestrator-lib.mjs') as {
  acquireLock(root: string, name: string, owner: Record<string, unknown>): { acquired: boolean };
};

// Each test starts the CLI several times in temporary repositories and validates every entry against the schema.
vi.setConfig({ testTimeout: 240_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

type Entry = Record<string, any>;
type Command = 'ask' | 'answer' | 'resolve' | 'withdraw';

function responseSchema(command: Command): { readonly uri: string; readonly path: string } {
  return {
    uri: `https://schemas.handschuh.dev/sdlc/cli-question-${command}/v1`,
    path: `sdlc-cli-question-${command}/v1/sdlc-cli-question-${command}.schema.json`,
  };
}

async function git(root: string, args: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return result.stdout;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-question-write-'));
  temporaryDirectories.push(directory);
  return directory;
}

function entryPath(id: string): string {
  return `.docs/human-questions/${id}.json`;
}

async function writeRepositoryFile(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

interface RepositoryOptions {
  /** Entries committed on master: an object is serialized, a string is written as it is. */
  readonly entries?: Readonly<Record<string, Entry | string>>;
  /** Other files committed on master. */
  readonly files?: Readonly<Record<string, string>>;
}

/** FIX-INBOX-REPOSITORY: a temporary repository whose main checkout is on master, with the given entries committed. */
async function createRepository(options: RepositoryOptions = {}): Promise<string> {
  const parent = await temporaryDirectory();
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'question-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'question tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeRepositoryFile(root, 'README.md', 'fixture\n');
  const paths = ['README.md'];
  for (const [id, content] of Object.entries(options.entries ?? {})) {
    await writeRepositoryFile(root, entryPath(id), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
    paths.push(entryPath(id));
  }
  for (const [path, content] of Object.entries(options.files ?? {})) {
    await writeRepositoryFile(root, path, content);
    paths.push(path);
  }
  await git(root, ['add', '--', ...paths]);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

const ANSWER = { optionId: 'A', text: null, action: { kind: 'merge-as-is', openFindings: ['FIND-009'] }, by: 'user', via: 'cli', answeredAt: '2026-11-29T03:00:00Z' };
const RESOLUTION = { by: 'sdlc-claude-entry', at: '2026-11-29T04:00:00Z', outcome: 'Carried out.' };
const WITHDRAWAL = { by: 'sdlc-steward', at: '2026-11-29T05:00:00Z', reason: 'The condition went away.' };

interface EntryFields {
  readonly allowOther?: boolean;
  readonly key?: string;
}

/** A valid `open` entry with option A (merge-as-is with openFindings) and option B (user), by default with free text allowed. */
function openEntry(id: string, fields: EntryFields = {}): Entry {
  const allowOther = fields.allowOther ?? true;
  return {
    schema: HQ_SCHEMA,
    questionId: id,
    state: 'open',
    title: `Title of ${id}`,
    text: `Text of ${id}.`,
    options: [
      { id: 'A', label: `Label A of ${id}`, action: { kind: 'merge-as-is', openFindings: ['FIND-009'] } },
      { id: 'B', label: `Label B of ${id}`, action: { kind: 'user' } },
    ],
    allowOther,
    ...(allowOther ? { otherAction: { kind: 'user' } } : {}),
    origin: { agent: 'sdlc-steward', stage: 'steward', round: null, workItemId: null, priority: 'medium', askedAt: '2026-11-29T02:00:00Z' },
    blocks: [],
    ...(fields.key === undefined ? {} : { key: fields.key }),
    answer: null,
    resolution: null,
    withdrawal: null,
  };
}

function answeredEntry(id: string, fields: EntryFields = {}): Entry {
  return { ...openEntry(id, fields), state: 'answered', answer: ANSWER };
}

function resolvedEntry(id: string, fields: EntryFields = {}): Entry {
  return { ...answeredEntry(id, fields), state: 'resolved', resolution: RESOLUTION };
}

function withdrawnEntry(id: string, fields: EntryFields = {}): Entry {
  return { ...openEntry(id, fields), state: 'withdrawn', withdrawal: WITHDRAWAL };
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

function lines(captured: string[]): string[] {
  return captured.join('\n').split('\n').filter((line, index, all) => !(all.length === 1 && line === ''));
}

/** Run the CLI in-process from `cwd` with captured console output. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  // Only the console spies are restored here: a test may hold another spy (on Git.prototype) across several runs.
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: lines(stdout), stderr: lines(stderr) };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

function parseJson(result: RunResult): any {
  return JSON.parse(result.stdout.join('\n'));
}

function expectRefused(result: RunResult, code = 1): string {
  expect(result.code, result.stderr.join('\n')).toBe(code);
  expect(result.stderr).toHaveLength(1);
  expect(result.stdout).toEqual([]);
  return result.stderr[0]!;
}

async function masterSha(root: string): Promise<string> {
  return (await git(root, ['rev-parse', 'refs/heads/master'])).trim();
}

/** The state a refused or failed run must leave as it was: master's tip, the index, and every changed or untracked file. */
async function snapshot(root: string): Promise<string[]> {
  return Promise.all([
    masterSha(root),
    git(root, ['ls-files', '--stage']),
    git(root, ['status', '--porcelain', '--untracked-files=all']),
  ]);
}

async function committedEntry(root: string, id: string, ref = 'master'): Promise<Entry> {
  return JSON.parse(await git(root, ['show', `${ref}:${entryPath(id)}`])) as Entry;
}

async function expectValid(entry: Entry): Promise<void> {
  await expect(validateAgainstSchema(HUMAN_QUESTION_PATH, entry), String(entry.questionId)).resolves.toEqual([]);
}

/** Valid, exactly one new commit on `before` that changes only `path`, with `subject`; returns master's new tip. */
async function expectSingleCommit(root: string, before: string, subject: string, path: string, status: 'A' | 'M'): Promise<string> {
  const tip = await masterSha(root);
  expect((await git(root, ['rev-list', '--count', `${before}..master`])).trim()).toBe('1');
  expect((await git(root, ['rev-parse', `${tip}^`])).trim()).toBe(before);
  expect((await git(root, ['log', '-1', '--format=%s', tip])).trim()).toBe(subject);
  expect((await git(root, ['diff', '--name-status', before, tip])).trim()).toBe(`${status}\t${path}`);
  return tip;
}

/** A time `value` within the run: an ISO 8601 UTC time not before the second the run started and not after it ended. */
function expectWithin(value: unknown, startedAt: number, endedAt: number): void {
  expect(value).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/u);
  const time = Date.parse(String(value));
  expect(time).toBeGreaterThanOrEqual(Math.floor(startedAt / 1000) * 1000);
  expect(time).toBeLessThanOrEqual(endedAt);
}

const OPTION_CONTINUE = 'Go on={"kind":"continue"}';
const OPTION_MERGE = 'Merge it as it is={"kind":"merge-as-is","openFindings":["FIND-009"]}';

/** The options of a valid `question ask`, with the given ones replaced or removed (`undefined`). */
function askArgs(overrides: Readonly<Record<string, string | readonly string[] | boolean | undefined>> = {}): string[] {
  const base: Record<string, string | readonly string[] | boolean | undefined> = {
    agent: 'sdlc-planner',
    stage: 'plan',
    title: 'Which reading is meant?',
    text: 'Two readings of the request are possible.',
    option: [OPTION_CONTINUE, 'Do it by hand={"kind":"user"}'],
    ...overrides,
  };
  const args = ['question', 'ask'];
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || value === false) continue;
    if (value === true) args.push(`--${name}`);
    else for (const each of Array.isArray(value) ? value : [value]) args.push(`--${name}`, String(each));
  }
  return args;
}

describe('question write commands', () => {
  // SDLC-TEST-CASE: WI-0206-10000000_TC-ASK-ENTRY
  it('WI-0206-10000000_TC-ASK-ENTRY question ask writes the next entry with every given field, commits only it, and reports it', async () => {
    const root = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001'), 'HQ-0007': openEntry('HQ-0007') } });
    const before = await masterSha(root);
    const startedAt = Date.now();
    const result = await run(askArgs({
      agent: 'sdlc-reviewer',
      stage: 'review',
      round: '2',
      'work-item': 'WI-0001',
      priority: 'high',
      title: 'WI-0001: merge it as it is?',
      text: 'Round 2 requests changes.',
      option: [OPTION_CONTINUE, OPTION_MERGE],
      'allow-other': true,
      'other-action': '{"kind":"user"}',
      recommend: 'A',
      because: 'It is the smallest step.',
      blocks: ['WI-0001', 'WI-0002'],
      key: 'review-round-limit:WI-0001:2',
      json: true,
    }), root);
    const endedAt = Date.now();
    expect(result.code, result.stderr.join('\n')).toBe(0);
    expect(result.stderr).toEqual([]);

    const tip = await expectSingleCommit(root, before, 'HQ-0008: question: WI-0001: merge it as it is?', entryPath('HQ-0008'), 'A');
    const entry = await committedEntry(root, 'HQ-0008');
    await expectValid(entry);
    expectWithin(entry.origin.askedAt, startedAt, endedAt);
    expect(entry).toEqual({
      schema: HQ_SCHEMA,
      questionId: 'HQ-0008',
      state: 'open',
      title: 'WI-0001: merge it as it is?',
      text: 'Round 2 requests changes.',
      options: [
        { id: 'A', label: 'Go on', action: { kind: 'continue' } },
        { id: 'B', label: 'Merge it as it is', action: { kind: 'merge-as-is', openFindings: ['FIND-009'] } },
      ],
      allowOther: true,
      otherAction: { kind: 'user' },
      recommendation: { optionId: 'A', reason: 'It is the smallest step.' },
      origin: { agent: 'sdlc-reviewer', stage: 'review', round: 2, workItemId: 'WI-0001', priority: 'high', askedAt: entry.origin.askedAt },
      blocks: ['WI-0001', 'WI-0002'],
      key: 'review-round-limit:WI-0001:2',
      answer: null,
      resolution: null,
      withdrawal: null,
    });
    const report = parseJson(result);
    const schema = responseSchema('ask');
    await expect(validateAgainstSchema(schema.path, report)).resolves.toEqual([]);
    expect(report.schema).toBe(schema.uri);
    expect(report.question).toEqual(entry);
    expect(report.commit).toBe(tip);

    // Without --json the output names the id, each blocked work item, and the commit.
    const human = await run(askArgs({ 'work-item': 'WI-0001', blocks: ['WI-0001', 'WI-0002'], title: 'A second question' }), root);
    expect(human.code, human.stderr.join('\n')).toBe(0);
    expect(human.stderr).toEqual([]);
    const output = human.stdout.join('\n');
    expect(output).toContain('HQ-0009');
    expect(output).toContain('WI-0001');
    expect(output).toContain('WI-0002');
    expect(output).toContain(await masterSha(root));

    // An inbox that does not exist yet starts at HQ-0001.
    const empty = await createRepository();
    const first = await run(askArgs(), empty);
    expect(first.code, first.stderr.join('\n')).toBe(0);
    expect((await git(empty, ['diff', '--name-status', 'HEAD~1', 'master'])).trim()).toBe(`A\t${entryPath('HQ-0001')}`);
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-ASK-DEFAULTS
  it('WI-0206-10000000_TC-ASK-DEFAULTS question ask fills priority, blocks, round, work item and text by the design\'s defaults', async () => {
    const root = await createRepository({
      files: {
        '.docs/work-items/WI-0101/work-item.json': `${JSON.stringify({ workItemId: 'WI-0101', status: 'planned', priority: 'low', title: 'Qualified' }, null, 2)}\n`,
        '.docs/work-items/WI-0102/work-item-request.md': '---\ntitle: Request only\npriority: urgent\n---\n\nBody\n',
      },
    });
    const textFile = join(dirname(root), 'question-text.md');
    await writeFile(textFile, '# From a file\n\nThe text of the question.\n');
    const asked: Array<[string, string[]]> = [
      ['qualified', ['--work-item', 'WI-0101']],
      ['request-only', ['--work-item', 'WI-0102']],
      ['no-blocks', ['--work-item', 'WI-0101', '--no-blocks']],
      ['no work item', []],
      ['text file', ['--text', textFile]],
    ];
    const entries: Record<string, Entry> = {};
    for (const [index, [name, extra]] of asked.entries()) {
      const result = await run([...askArgs({ text: name === 'text file' ? undefined : 'Inline text.' }), ...extra], root);
      expect(result.code, `${name}: ${result.stderr.join('\n')}`).toBe(0);
      entries[name] = await committedEntry(root, `HQ-000${index + 1}`);
      await expectValid(entries[name]!);
    }
    expect(entries.qualified!.origin.priority).toBe('low');
    expect(entries.qualified!.blocks).toEqual(['WI-0101']);
    expect(entries['request-only']!.origin.priority).toBe('urgent');
    expect(entries['request-only']!.blocks).toEqual(['WI-0102']);
    expect(entries['no-blocks']!.blocks).toEqual([]);
    expect(entries['no work item']!.origin).toMatchObject({ priority: 'medium', round: null, workItemId: null });
    expect(entries['no work item']!.blocks).toEqual([]);
    for (const [name, entry] of Object.entries(entries)) {
      expect(entry.allowOther, name).toBe(false);
      for (const property of ['otherAction', 'recommendation', 'key']) expect(Object.keys(entry), `${name} has no ${property}`).not.toContain(property);
    }
    expect(entries['text file']!.text).toBe('# From a file\n\nThe text of the question.\n');
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-ASK-KEY
  it('WI-0206-10000000_TC-ASK-KEY question ask with the key of an open or answered entry writes nothing and names that entry', async () => {
    const root = await createRepository({
      entries: {
        'HQ-0001': openEntry('HQ-0001', { key: 'K1' }),
        'HQ-0002': answeredEntry('HQ-0002', { key: 'K2' }),
        'HQ-0003': withdrawnEntry('HQ-0003', { key: 'K3' }),
      },
    });
    const before = await snapshot(root);
    const open = await run(askArgs({ key: 'K1' }), root);
    expect(open.code, open.stderr.join('\n')).toBe(0);
    expect(open.stdout.join('\n')).toContain('HQ-0001');
    expect(await snapshot(root)).toEqual(before);

    const answered = await run(askArgs({ key: 'K2', json: true }), root);
    expect(answered.code, answered.stderr.join('\n')).toBe(0);
    const report = parseJson(answered);
    await expect(validateAgainstSchema(responseSchema('ask').path, report)).resolves.toEqual([]);
    expect(report.schema).toBe(responseSchema('ask').uri);
    expect(report.question).toEqual(await committedEntry(root, 'HQ-0002'));
    expect(report.commit).toBeNull();
    expect(await snapshot(root)).toEqual(before);

    // A withdrawn entry does not hold its key.
    const withdrawn = await run(askArgs({ key: 'K3' }), root);
    expect(withdrawn.code, withdrawn.stderr.join('\n')).toBe(0);
    await expectSingleCommit(root, before[0]!, 'HQ-0004: question: Which reading is meant?', entryPath('HQ-0004'), 'A');
    const created = await committedEntry(root, 'HQ-0004');
    expect(created).toMatchObject({ state: 'open', key: 'K3' });
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-ASK-REFUSALS
  it('WI-0206-10000000_TC-ASK-REFUSALS question ask refuses actions outside the closed list and invalid options without writing', async () => {
    const root = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001') } });
    const faults: ReadonlyArray<readonly [string, string[]]> = [
      ['an action kind outside the closed list', askArgs({ option: ['Merge={"kind":"merge"}'] })],
      ['an unlock action without lock', askArgs({ option: ['Unlock={"kind":"unlock"}'] })],
      ['an option without =', askArgs({ option: ['no equals sign here'] })],
      ['an action that is not JSON', askArgs({ option: ['Go on=not json'] })],
      ['--allow-other without --other-action', askArgs({ 'allow-other': true })],
      ['--recommend naming a missing option', askArgs({ recommend: 'Z', because: 'Because.' })],
      ['an agent human-question/v1 does not allow', askArgs({ agent: 'sdlc-unknown' })],
      ['no --option', askArgs({ option: undefined })],
      ['--blocks together with --no-blocks', askArgs({ 'work-item': 'WI-0001', blocks: ['WI-0001'], 'no-blocks': true })],
    ];
    expect(faults).toHaveLength(9);
    for (const [name, args] of faults) {
      const before = await snapshot(root);
      const result = await run(args, root);
      expectRefused(result);
      expect(await snapshot(root), name).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-ANSWER
  it('WI-0206-10000000_TC-ANSWER question answer records an option answer, an option answer without text and a free-text answer', async () => {
    const root = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001'), 'HQ-0002': openEntry('HQ-0002'), 'HQ-0003': openEntry('HQ-0003') } });

    let before = await masterSha(root);
    const originalFirst = await committedEntry(root, 'HQ-0001');
    let startedAt = Date.now();
    const first = await run(['question', 'answer', '--question', 'HQ-0001', '--option', 'A', '--text', 'Merge as is, track it separately.'], root);
    let endedAt = Date.now();
    expect(first.code, first.stderr.join('\n')).toBe(0);
    let tip = await expectSingleCommit(root, before, 'HQ-0001: answer: Title of HQ-0001', entryPath('HQ-0001'), 'M');
    const answeredFirst = await committedEntry(root, 'HQ-0001');
    await expectValid(answeredFirst);
    expectWithin(answeredFirst.answer.answeredAt, startedAt, endedAt);
    expect(answeredFirst).toEqual({
      ...originalFirst,
      state: 'answered',
      answer: {
        optionId: 'A',
        text: 'Merge as is, track it separately.',
        action: { kind: 'merge-as-is', openFindings: ['FIND-009'] },
        by: 'user',
        via: 'cli',
        answeredAt: answeredFirst.answer.answeredAt,
      },
    });
    expect(first.stdout[0]).toBe('Answered HQ-0001 with A (merge-as-is). Carried out by: the dispatcher.');
    expect(first.stdout.join('\n')).toContain(tip);

    before = await masterSha(root);
    const originalSecond = await committedEntry(root, 'HQ-0002');
    startedAt = Date.now();
    const second = await run(['question', 'answer', '--question', 'HQ-0002', '--option', 'B', '--json'], root);
    endedAt = Date.now();
    expect(second.code, second.stderr.join('\n')).toBe(0);
    tip = await expectSingleCommit(root, before, 'HQ-0002: answer: Title of HQ-0002', entryPath('HQ-0002'), 'M');
    const answeredSecond = await committedEntry(root, 'HQ-0002');
    await expectValid(answeredSecond);
    expectWithin(answeredSecond.answer.answeredAt, startedAt, endedAt);
    expect(answeredSecond).toEqual({ ...originalSecond, state: 'answered', answer: { optionId: 'B', text: null, action: { kind: 'user' }, by: 'user', via: 'cli', answeredAt: answeredSecond.answer.answeredAt } });
    const report = parseJson(second);
    await expect(validateAgainstSchema(responseSchema('answer').path, report)).resolves.toEqual([]);
    expect(report.schema).toBe(responseSchema('answer').uri);
    expect(report.question).toEqual(answeredSecond);
    expect(report.commit).toBe(tip);

    before = await masterSha(root);
    const originalThird = await committedEntry(root, 'HQ-0003');
    const third = await run(['question', 'answer', '--question', 'HQ-0003', '--text', 'Something else.', '--via', 'dispatcher'], root);
    expect(third.code, third.stderr.join('\n')).toBe(0);
    await expectSingleCommit(root, before, 'HQ-0003: answer: Title of HQ-0003', entryPath('HQ-0003'), 'M');
    const answeredThird = await committedEntry(root, 'HQ-0003');
    await expectValid(answeredThird);
    expect(answeredThird).toEqual({ ...originalThird, state: 'answered', answer: { optionId: null, text: 'Something else.', action: { kind: 'user' }, by: 'user', via: 'dispatcher', answeredAt: answeredThird.answer.answeredAt } });
    expect(third.stdout[0]).toBe('Answered HQ-0003 with free text (user). Carried out by: the user.');
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-ANSWER-REFUSALS
  it('WI-0206-10000000_TC-ANSWER-REFUSALS question answer refuses entries that are not open and answers the entry does not allow, without writing', async () => {
    const root = await createRepository({
      entries: {
        'HQ-0001': answeredEntry('HQ-0001'),
        'HQ-0002': resolvedEntry('HQ-0002'),
        'HQ-0003': withdrawnEntry('HQ-0003'),
        'HQ-0004': openEntry('HQ-0004', { allowOther: true }),
        'HQ-0005': openEntry('HQ-0005', { allowOther: false }),
      },
    });
    const answer = (...args: string[]): string[] => ['question', 'answer', ...args];
    const refusals: ReadonlyArray<readonly [string, string[]]> = [
      ['an answered entry', answer('--question', 'HQ-0001', '--option', 'A')],
      ['a resolved entry', answer('--question', 'HQ-0002', '--option', 'A')],
      ['a withdrawn entry', answer('--question', 'HQ-0003', '--option', 'A')],
      ['an option the entry does not have', answer('--question', 'HQ-0004', '--option', 'Z')],
      ['free text for an entry without allowOther', answer('--question', 'HQ-0005', '--text', 'Words.')],
      ['neither --option nor --text', answer('--question', 'HQ-0004')],
      ['a --text of only spaces without --option', answer('--question', 'HQ-0004', '--text', '   ')],
      ['a --via value that is not allowed', answer('--question', 'HQ-0004', '--option', 'A', '--via', 'mail')],
      ['a question that is not in the inbox', answer('--question', 'HQ-9999', '--option', 'A')],
    ];
    for (const [name, args] of refusals) {
      const before = await snapshot(root);
      const result = await run(args, root);
      expectRefused(result);
      expect(await snapshot(root), name).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-RESOLVE-WITHDRAW
  it('WI-0206-10000000_TC-RESOLVE-WITHDRAW question resolve and question withdraw record their transitions and report them', async () => {
    const root = await createRepository({
      entries: {
        'HQ-0001': answeredEntry('HQ-0001'),
        'HQ-0002': answeredEntry('HQ-0002'),
        'HQ-0003': openEntry('HQ-0003'),
        'HQ-0004': answeredEntry('HQ-0004'),
      },
    });

    const resolveOne = async (id: string, json: boolean): Promise<void> => {
      const before = await masterSha(root);
      const original = await committedEntry(root, id);
      const startedAt = Date.now();
      const result = await run(['question', 'resolve', '--question', id, '--by', 'sdlc-claude-entry', '--outcome', 'Carried out in commit 0123abc.', ...(json ? ['--json'] : [])], root);
      const endedAt = Date.now();
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const tip = await expectSingleCommit(root, before, `${id}: resolve: Title of ${id}`, entryPath(id), 'M');
      const entry = await committedEntry(root, id);
      await expectValid(entry);
      expectWithin(entry.resolution.at, startedAt, endedAt);
      expect(entry).toEqual({ ...original, state: 'resolved', resolution: { by: 'sdlc-claude-entry', at: entry.resolution.at, outcome: 'Carried out in commit 0123abc.' } });
      expect(entry.answer).toEqual(original.answer);
      if (json) {
        const report = parseJson(result);
        await expect(validateAgainstSchema(responseSchema('resolve').path, report)).resolves.toEqual([]);
        expect(report.schema).toBe(responseSchema('resolve').uri);
        expect(report.question).toEqual(entry);
        expect(report.commit).toBe(tip);
      } else {
        const output = result.stdout.join('\n');
        expect(output).toContain(id);
        expect(output).toContain('resolved');
        expect(output).toContain(tip);
      }
    };
    const withdrawOne = async (id: string, json: boolean): Promise<void> => {
      const before = await masterSha(root);
      const original = await committedEntry(root, id);
      const startedAt = Date.now();
      const result = await run(['question', 'withdraw', '--question', id, '--by', 'user', '--reason', 'The condition went away.', ...(json ? ['--json'] : [])], root);
      const endedAt = Date.now();
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const tip = await expectSingleCommit(root, before, `${id}: withdraw: Title of ${id}`, entryPath(id), 'M');
      const entry = await committedEntry(root, id);
      await expectValid(entry);
      expectWithin(entry.withdrawal.at, startedAt, endedAt);
      expect(entry).toEqual({ ...original, state: 'withdrawn', withdrawal: { by: 'user', at: entry.withdrawal.at, reason: 'The condition went away.' } });
      expect(entry.answer).toEqual(original.answer);
      if (json) {
        const report = parseJson(result);
        await expect(validateAgainstSchema(responseSchema('withdraw').path, report)).resolves.toEqual([]);
        expect(report.schema).toBe(responseSchema('withdraw').uri);
        expect(report.question).toEqual(entry);
        expect(report.commit).toBe(tip);
      } else {
        const output = result.stdout.join('\n');
        expect(output).toContain(id);
        expect(output).toContain('withdrawn');
        expect(output).toContain(tip);
      }
    };
    await resolveOne('HQ-0001', false);
    await resolveOne('HQ-0002', true);
    await withdrawOne('HQ-0003', false);
    await withdrawOne('HQ-0004', true);
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-STATE-REFUSALS
  it('WI-0206-10000000_TC-STATE-REFUSALS question resolve and question withdraw refuse entries in other states and empty records, without writing', async () => {
    const root = await createRepository({
      entries: {
        'HQ-0001': openEntry('HQ-0001'),
        'HQ-0002': answeredEntry('HQ-0002'),
        'HQ-0003': resolvedEntry('HQ-0003'),
        'HQ-0004': withdrawnEntry('HQ-0004'),
      },
    });
    const resolve = (id: string, ...rest: string[]): string[] => ['question', 'resolve', '--question', id, '--by', 'user', ...rest];
    const withdraw = (id: string, ...rest: string[]): string[] => ['question', 'withdraw', '--question', id, '--by', 'user', ...rest];
    const refusals: ReadonlyArray<readonly [string, string[]]> = [
      ['resolve of an open entry', resolve('HQ-0001', '--outcome', 'Done.')],
      ['resolve of a resolved entry', resolve('HQ-0003', '--outcome', 'Done.')],
      ['resolve of a withdrawn entry', resolve('HQ-0004', '--outcome', 'Done.')],
      ['withdraw of a resolved entry', withdraw('HQ-0003', '--reason', 'Gone.')],
      ['withdraw of a withdrawn entry', withdraw('HQ-0004', '--reason', 'Gone.')],
      ['resolve without --outcome', resolve('HQ-0002')],
      ['resolve with an --outcome of spaces', resolve('HQ-0002', '--outcome', '   ')],
      ['withdraw without --reason', withdraw('HQ-0001')],
    ];
    for (const [name, args] of refusals) {
      const before = await snapshot(root);
      const result = await run(args, root);
      expectRefused(result);
      expect(await snapshot(root), name).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-MAIN-CHECKOUT
  it('WI-0206-10000000_TC-MAIN-CHECKOUT Run from a linked worktree, the commands commit from the main checkout and change only the entry there', async () => {
    const root = await createRepository({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
    await writeFile(join(root, 'a.txt'), 'a staged change\n');
    await git(root, ['add', '--', 'a.txt']);
    await writeFile(join(root, 'b.txt'), 'b unstaged change\n');
    await writeFile(join(root, 'u.txt'), 'untracked\n');
    const linked = join(dirname(root), 'linked');
    await git(root, ['worktree', 'add', '--quiet', '-b', 'other', linked]);
    const subdirectory = join(linked, 'sub', 'directory');
    await mkdir(subdirectory, { recursive: true });

    const lockDirectory = join(root, '.git', 'sdlc-main-checkout.lock');
    const mainBefore = await Promise.all([git(root, ['ls-files', '--stage']), git(root, ['status', '--porcelain', '--untracked-files=all'])]);
    const linkedBefore = await Promise.all([git(linked, ['rev-parse', 'HEAD']), git(linked, ['branch', '--show-current']), git(linked, ['ls-files', '--stage']), git(linked, ['status', '--porcelain', '--untracked-files=all'])]);
    const refsBefore = (await git(root, ['for-each-ref', '--format=%(refname) %(objectname)'])).split('\n').filter((line) => !line.includes('refs/heads/master'));
    const master = await masterSha(root);

    const asked = await run(askArgs({ option: [OPTION_CONTINUE, 'Do it by hand={"kind":"user"}'] }), subdirectory);
    expect(asked.code, asked.stderr.join('\n')).toBe(0);
    expect(existsSync(lockDirectory)).toBe(false);
    const answered = await run(['question', 'answer', '--question', 'HQ-0001', '--option', 'A'], subdirectory);
    expect(answered.code, answered.stderr.join('\n')).toBe(0);
    expect(existsSync(lockDirectory)).toBe(false);

    expect((await git(root, ['rev-list', '--count', `${master}..master`])).trim()).toBe('2');
    expect((await git(root, ['log', '--format=%s', `${master}..master`])).trim().split('\n')).toEqual(['HQ-0001: answer: Which reading is meant?', 'HQ-0001: question: Which reading is meant?']);
    // The main checkout holds the entry as master's tip has it, staged, and nothing else changed there.
    expect(await readFile(join(root, entryPath('HQ-0001')), 'utf8')).toBe(await git(root, ['show', `master:${entryPath('HQ-0001')}`]));
    expect((await git(root, ['ls-files', '--stage', '--', entryPath('HQ-0001')])).split(/\s+/u)[1]).toBe((await git(root, ['rev-parse', `master:${entryPath('HQ-0001')}`])).trim());
    const withoutEntry = (text: string): string => text.split('\n').filter((line) => !line.includes('human-questions')).join('\n');
    expect(withoutEntry(await git(root, ['ls-files', '--stage']))).toBe(mainBefore[0]);
    expect(await git(root, ['status', '--porcelain', '--untracked-files=all'])).toBe(mainBefore[1]);
    const linkedAfter = await Promise.all([git(linked, ['rev-parse', 'HEAD']), git(linked, ['branch', '--show-current']), git(linked, ['ls-files', '--stage']), git(linked, ['status', '--porcelain', '--untracked-files=all'])]);
    expect(linkedAfter).toEqual(linkedBefore);
    const refsAfter = (await git(root, ['for-each-ref', '--format=%(refname) %(objectname)'])).split('\n').filter((line) => !line.includes('refs/heads/master'));
    expect(refsAfter).toEqual(refsBefore);
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-MOVED-TIP
  it('WI-0206-10000000_TC-MOVED-TIP A moved tip is re-read and retried up to three times, under the lock, and the lock is released after the final failure', async () => {
    /** Another writer's commit to master, made with plumbing so that it leaves the main checkout's index alone. */
    async function writerCommit(root: string, path: string, content: string): Promise<string> {
      const scratch = join(dirname(root), 'writer');
      await mkdir(scratch, { recursive: true });
      await writeFile(join(scratch, 'content'), content);
      const index = join(scratch, 'index');
      await rm(index, { force: true });
      const tip = await masterSha(root);
      const blob = (await git(root, ['hash-object', '-w', join(scratch, 'content')])).trim();
      await git(root, ['read-tree', tip], { GIT_INDEX_FILE: index });
      await git(root, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { GIT_INDEX_FILE: index });
      const tree = (await git(root, ['write-tree'], { GIT_INDEX_FILE: index })).trim();
      const commit = (await git(root, ['commit-tree', tree, '-p', tip, '-m', `other writer: ${path}`])).trim();
      await git(root, ['update-ref', 'refs/heads/master', commit, tip]);
      return commit;
    }

    /** Make `writes` other-writer commits, one before each of the first `writes` compare-and-swaps, and record the lock owner at each. */
    function interleave(root: string, writes: number): { readonly owners: string[]; readonly commits: string[]; readonly restore: () => void } {
      const owners: string[] = [];
      const commits: string[] = [];
      const commitToBranch = Git.prototype.commitToBranch;
      const spy = vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
        const owner = JSON.parse(await readFile(join(root, '.git', 'sdlc-main-checkout.lock', 'owner.json'), 'utf8')) as { owner: string };
        owners.push(owner.owner);
        if (commits.length < writes) {
          const id = `HQ-${String(2 + commits.length).padStart(4, '0')}`;
          commits.push(await writerCommit(root, entryPath(id), `${JSON.stringify(openEntry(id), null, 2)}\n`));
        }
        return commitToBranch.call(this, options);
      });
      return { owners, commits, restore: () => spy.mockRestore() };
    }

    const lockDirectory = (root: string): string => join(root, '.git', 'sdlc-main-checkout.lock');

    // One move: ask allocates again and succeeds on the moved tip.
    const askRoot = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001') } });
    const once = interleave(askRoot, 1);
    const asked = await run(askArgs(), askRoot);
    once.restore();
    expect(asked.code, asked.stderr.join('\n')).toBe(0);
    expect(once.commits).toHaveLength(1);
    const askedEntry = await committedEntry(askRoot, 'HQ-0003');
    expect(askedEntry.state).toBe('open');
    expect((await git(askRoot, ['rev-parse', 'master^'])).trim()).toBe(once.commits[0]);
    expect(await committedEntry(askRoot, 'HQ-0002')).toEqual(openEntry('HQ-0002'));
    expect(once.owners).toEqual(['sdlc-question-ask', 'sdlc-question-ask']);
    expect(existsSync(lockDirectory(askRoot))).toBe(false);

    // One move: answer commits on the moved tip.
    const answerRoot = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001') } });
    const onceAnswer = interleave(answerRoot, 1);
    const answered = await run(['question', 'answer', '--question', 'HQ-0001', '--option', 'A'], answerRoot);
    onceAnswer.restore();
    expect(answered.code, answered.stderr.join('\n')).toBe(0);
    expect((await git(answerRoot, ['rev-parse', 'master^'])).trim()).toBe(onceAnswer.commits[0]);
    expect((await committedEntry(answerRoot, 'HQ-0001')).state).toBe('answered');
    expect(onceAnswer.owners).toEqual(['sdlc-question-answer', 'sdlc-question-answer']);
    expect(existsSync(lockDirectory(answerRoot))).toBe(false);

    // A move before every compare-and-swap: four attempts, then one line, and nothing of the ask is left.
    const failRoot = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001') } });
    const stagedBefore = await git(failRoot, ['ls-files', '--stage']);
    const always = interleave(failRoot, 100);
    const failed = await run(askArgs(), failRoot);
    always.restore();
    expectRefused(failed);
    expect(always.commits).toHaveLength(4);
    expect(always.owners).toEqual(Array.from({ length: 4 }, () => 'sdlc-question-ask'));
    expect(await masterSha(failRoot)).toBe(always.commits[3]);
    expect(await git(failRoot, ['log', '--format=%s', 'master'])).not.toContain('question:');
    expect(await git(failRoot, ['ls-files', '--stage'])).toBe(stagedBefore);
    expect(await git(failRoot, ['status', '--porcelain', '--untracked-files=all'])).not.toMatch(/\?\? \.docs\/human-questions\//u);
    expect(existsSync(join(failRoot, '.docs', 'human-questions', 'HQ-0006.json'))).toBe(false);
    expect(existsSync(lockDirectory(failRoot))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-ROLLBACK
  it('WI-0206-10000000_TC-ROLLBACK A commit that cannot be staged in the main checkout is rolled back and nothing changes', async () => {
    const root = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001') } });
    const before = await snapshot(root);
    const lock = join(root, '.git', 'index.lock');
    await writeFile(lock, '');
    let result: RunResult;
    try {
      result = await run(askArgs(), root);
    } finally {
      await rm(lock, { force: true });
    }
    const line = expectRefused(result);
    expect(line).toContain('index.lock');
    expect(await masterSha(root)).toBe(before[0]);
    expect(existsSync(join(root, entryPath('HQ-0002')))).toBe(false);
    expect(await snapshot(root)).toEqual(before);
    expect(existsSync(join(root, '.git', 'sdlc-main-checkout.lock'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0206-10000000_TC-LOCK-HELD
  it('WI-0206-10000000_TC-LOCK-HELD Every write command exits 2 naming the holder and writes nothing while another holder has the main-checkout lock', async () => {
    const root = await createRepository({ entries: { 'HQ-0001': openEntry('HQ-0001'), 'HQ-0002': answeredEntry('HQ-0002') } });
    expect(orchestratorLibrary.acquireLock(root, 'main-checkout', { owner: 'sdlc-implementer', workItemId: 'WI-0001' }).acquired).toBe(true);
    const ownerPath = join(root, '.git', 'sdlc-main-checkout.lock', 'owner.json');
    const owner = await readFile(ownerPath, 'utf8');
    const commands: ReadonlyArray<readonly [Command, string[]]> = [
      ['ask', askArgs()],
      ['answer', ['question', 'answer', '--question', 'HQ-0001', '--option', 'A']],
      ['resolve', ['question', 'resolve', '--question', 'HQ-0002', '--by', 'user', '--outcome', 'Done.']],
      ['withdraw', ['question', 'withdraw', '--question', 'HQ-0001', '--by', 'user', '--reason', 'Gone.']],
    ];
    for (const [name, args] of commands) {
      const before = await snapshot(root);
      const result = await run(args, root);
      const line = expectRefused(result, 2);
      expect(line, name).toContain('sdlc-implementer');
      expect(await snapshot(root), name).toEqual(before);
      expect(await readFile(ownerPath, 'utf8'), name).toBe(owner);
    }
  });
});
