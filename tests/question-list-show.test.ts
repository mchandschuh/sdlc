import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const HUMAN_QUESTION_PATH = 'human-question/v1/human-question.schema.json';
const LIST_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-list/v1';
const LIST_SCHEMA_PATH = 'sdlc-cli-question-list/v1/sdlc-cli-question-list.schema.json';
const SHOW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-show/v1';
const SHOW_SCHEMA_PATH = 'sdlc-cli-question-show/v1/sdlc-cli-question-show.schema.json';
const temporaryDirectories: string[] = [];

// Each test starts the CLI several times in temporary repositories and validates every entry against the schema.
vi.setConfig({ testTimeout: 60_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

type Entry = Record<string, any>;

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout;
}

/** FIX-INBOX-REPOSITORY: a temporary repository on master with a local identity and one commit. */
async function createRepository(): Promise<{ readonly parent: string; readonly root: string }> {
  const parent = await mkdtemp(join(tmpdir(), 'sdlc-question-list-show-'));
  temporaryDirectories.push(parent);
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'question-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'question tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await git(root, ['add', '--', 'README.md']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return { parent, root };
}

function entryPath(id: string): string {
  return `.docs/human-questions/${id}.json`;
}

async function writeEntryFile(root: string, id: string, content: Entry | string): Promise<void> {
  const path = join(root, entryPath(id));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

/** Write the entries (an object is serialized, a string is written as it is) and commit them in `root`. */
async function commitEntries(root: string, entries: Readonly<Record<string, Entry | string>>, message = 'entries'): Promise<void> {
  for (const [id, content] of Object.entries(entries)) await writeEntryFile(root, id, content);
  await git(root, ['add', '--', ...Object.keys(entries).map(entryPath)]);
  await git(root, ['commit', '--quiet', '-m', message]);
}

const HQ_SCHEMA = 'https://schemas.handschuh.dev/sdlc/human-question/v1';

/** The example of the design's "One entry" section, HQ-0003, as the design prints it. */
function designExample(): Entry {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/human-question/v1',
    questionId: 'HQ-0003',
    state: 'answered',
    title: 'WI-0051: review round 2 still requests changes. Merge it as it is?',
    text: 'Review round 2 (the configured limit) of WI-0051 ended with `changes_requested`; FIND-009 is open. ...',
    options: [
      { id: 'A', label: 'Merge as it is and keep FIND-009 open', action: { kind: 'merge-as-is', openFindings: ['FIND-009'] } },
      { id: 'B', label: 'Close WI-0051 without merging', action: { kind: 'close', reason: 'user decision' } },
      { id: 'C', label: 'Something else', action: { kind: 'user' } },
    ],
    allowOther: true,
    otherAction: { kind: 'user' },
    recommendation: { optionId: 'A', reason: "FIND-009 is outside the work item's requirements." },
    origin: { agent: 'sdlc-claude-entry', stage: 'needs-user', round: 2, workItemId: 'WI-0051', priority: 'high', askedAt: '2026-11-29T01:11:47Z' },
    blocks: ['WI-0051'],
    key: 'needs-user:WI-0051:review-round-limit:2',
    answer: { optionId: 'A', text: 'Merge as is, track FIND-009 separately.', action: { kind: 'merge-as-is', openFindings: ['FIND-009'] }, by: 'user', via: 'cli', answeredAt: '2026-11-29T01:14:25Z' },
    resolution: null,
    withdrawal: null,
  };
}

interface EntryFields {
  readonly priority?: string;
  readonly askedAt?: string;
  readonly workItemId?: string | null;
  readonly blocks?: readonly string[];
  readonly agent?: string;
  readonly stage?: string;
  readonly round?: number | null;
  readonly title?: string;
}

/** A valid `open` entry that asks about no work item unless `fields` say otherwise. */
function openEntry(id: string, fields: EntryFields = {}): Entry {
  return {
    schema: HQ_SCHEMA,
    questionId: id,
    state: 'open',
    title: fields.title ?? `Title of ${id}`,
    text: `Text of ${id}.`,
    options: [
      { id: 'A', label: `Label A of ${id}`, action: { kind: 'continue' } },
      { id: 'B', label: `Label B of ${id}`, action: { kind: 'user' } },
    ],
    allowOther: false,
    origin: {
      agent: fields.agent ?? 'sdlc-steward',
      stage: fields.stage ?? 'steward',
      round: fields.round ?? null,
      workItemId: fields.workItemId ?? null,
      priority: fields.priority ?? 'medium',
      askedAt: fields.askedAt ?? '2026-11-29T02:00:00Z',
    },
    blocks: [...(fields.blocks ?? [])],
    answer: null,
    resolution: null,
    withdrawal: null,
  };
}

const ANSWER = { optionId: 'A', text: null, action: { kind: 'continue' }, by: 'user', via: 'cli', answeredAt: '2026-11-29T03:00:00Z' };
const RESOLUTION = { by: 'sdlc-claude-entry', at: '2026-11-29T04:00:00Z', outcome: 'Carried out in commit 0123abc.' };
const WITHDRAWAL = { by: 'sdlc-steward', at: '2026-11-29T05:00:00Z', reason: 'The condition went away.' };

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

/** Run the CLI in-process from `cwd` with captured console output. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.join('\n').split('\n').filter((line, index, all) => !(all.length === 1 && line === '')), stderr: stderr.join('\n').split('\n').filter((line, index, all) => !(all.length === 1 && line === '')) };
  } finally {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  }
}

function parseJson(result: RunResult): any {
  return JSON.parse(result.stdout.join('\n'));
}

async function snapshot(root: string): Promise<string[]> {
  return Promise.all([
    git(root, ['for-each-ref']),
    git(root, ['ls-files', '--stage']),
    git(root, ['status', '--porcelain']),
  ]);
}

function ids(report: { readonly questions: readonly { readonly questionId: string }[] }): string[] {
  return report.questions.map((question) => question.questionId);
}

describe('human-question schema', () => {
  // SDLC-TEST-CASE: WI-0205-10000000_TC-SCHEMA-ACCEPTS
  it('WI-0205-10000000_TC-SCHEMA-ACCEPTS accepts the design example and an entry in every state', async () => {
    const open: Entry = {
      ...openEntry('HQ-0001'),
      options: [
        { id: 'A', label: 'Go on', action: { kind: 'continue' } },
        { id: 'B', label: 'Clear the flag', action: { kind: 'clear-flag' } },
        { id: 'C', label: 'Plan again', action: { kind: 'restart-planning' } },
      ],
    };
    const resolved: Entry = {
      ...resolvedEntry('HQ-0002'),
      options: [
        { id: 'A', label: 'Release the claim', description: 'Release it.', action: { kind: 'release-claim' } },
        { id: 'B', label: 'Unlock', action: { kind: 'unlock', lock: 'main-checkout' } },
        { id: 'C', label: 'File it', action: { kind: 'steward', proposal: 'File a request to show the age of each open question.' } },
      ],
      answer: { optionId: 'A', text: null, action: { kind: 'release-claim' }, by: 'user', via: 'dispatcher', answeredAt: '2026-11-29T03:00:00Z' },
    };
    const withdrawn: Entry = { ...withdrawnEntry('HQ-0004'), answer: null };
    const entries = [designExample(), open, resolved, withdrawn];
    for (const entry of entries) await expect(validateAgainstSchema(HUMAN_QUESTION_PATH, entry), String(entry.questionId)).resolves.toEqual([]);
    const kinds = new Set(entries.flatMap((entry) => (entry.options as Entry[]).map((option) => option.action.kind as string)));
    expect([...kinds].sort()).toEqual(['clear-flag', 'close', 'continue', 'merge-as-is', 'release-claim', 'restart-planning', 'steward', 'unlock', 'user']);
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-SCHEMA-REJECTS
  it('WI-0205-10000000_TC-SCHEMA-REJECTS rejects entries that break the field, action, origin and state rules', async () => {
    const mutations: ReadonlyArray<readonly [string, () => Entry, (entry: Entry) => void]> = [
      ['an extra top-level property', () => openEntry('HQ-0001'), (entry) => { entry.extra = true; }],
      ['an open entry with an answer', () => openEntry('HQ-0001'), (entry) => { entry.answer = ANSWER; }],
      ['an answered entry without an answer', () => designExample(), (entry) => { entry.answer = null; }],
      ['allowOther without otherAction', () => designExample(), (entry) => { delete entry.otherAction; }],
      ['an unknown action kind', () => openEntry('HQ-0001'), (entry) => { entry.options[0].action = { kind: 'explode' }; }],
      ['an unlock action without a lock', () => openEntry('HQ-0001'), (entry) => { entry.options[0].action = { kind: 'unlock' }; }],
      ['an origin without round', () => openEntry('HQ-0001'), (entry) => { delete entry.origin.round; }],
      ['a question id of HQ-12', () => openEntry('HQ-0001'), (entry) => { entry.questionId = 'HQ-12'; }],
      ['an answer with neither option nor text', () => designExample(), (entry) => { entry.answer.optionId = null; entry.answer.text = null; }],
    ];
    expect(mutations).toHaveLength(9);
    for (const [name, make, mutate] of mutations) {
      await expect(validateAgainstSchema(HUMAN_QUESTION_PATH, make()), `${name}: the entry it is made from`).resolves.toEqual([]);
      const broken = make();
      mutate(broken);
      expect((await validateAgainstSchema(HUMAN_QUESTION_PATH, broken)).length, name).toBeGreaterThan(0);
    }
  });
});

describe('question inbox reader', () => {
  // SDLC-TEST-CASE: WI-0205-10000000_TC-COMMITTED-TREE
  it('WI-0205-10000000_TC-COMMITTED-TREE reads the committed inbox of master in the main checkout and a linked worktree', async () => {
    const { parent, root } = await createRepository();
    await commitEntries(root, { 'HQ-0001': openEntry('HQ-0001', { title: 'Committed title' }), 'HQ-0002': openEntry('HQ-0002') });
    const linked = join(parent, 'linked');
    await git(root, ['worktree', 'add', '--quiet', '-b', 'side', linked]);
    await commitEntries(root, { 'HQ-0003': openEntry('HQ-0003') }, 'newest master entry');
    await commitEntries(linked, { 'HQ-0009': openEntry('HQ-0009') }, 'branch-only entry');
    await writeEntryFile(root, 'HQ-0005', openEntry('HQ-0005'));
    await writeEntryFile(root, 'HQ-0001', openEntry('HQ-0001', { title: 'Edited in the working tree' }));

    const before = [await snapshot(root), await snapshot(linked)];
    const fromMain = await run(['question', 'list', '--state', 'all', '--json'], root);
    const fromLinked = await run(['question', 'list', '--state', 'all', '--json'], linked);
    const showNewest = await run(['question', 'show', '--question', 'HQ-0003'], linked);
    const showBranchOnlyFromLinked = await run(['question', 'show', '--question', 'HQ-0009'], linked);
    const showBranchOnlyFromMain = await run(['question', 'show', '--question', 'HQ-0009'], root);

    expect(fromMain.code).toBe(0);
    expect(fromLinked.code).toBe(0);
    expect(parseJson(fromMain).questions).toEqual(parseJson(fromLinked).questions);
    expect(ids(parseJson(fromMain)).sort()).toEqual(['HQ-0001', 'HQ-0002', 'HQ-0003']);
    expect(parseJson(fromMain).questions.find((question: Entry) => question.questionId === 'HQ-0001').title).toBe('Committed title');
    expect(showNewest.code).toBe(0);
    expect(showBranchOnlyFromLinked.code).toBe(1);
    expect(showBranchOnlyFromMain.code).toBe(1);
    expect([await snapshot(root), await snapshot(linked)]).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-INVALID-ENTRIES
  it('WI-0205-10000000_TC-INVALID-ENTRIES reports each invalid entry as a finding and lists the valid entries', async () => {
    const { root } = await createRepository();
    const brokenSchema = { ...openEntry('HQ-0004'), surprise: true };
    await commitEntries(root, {
      'HQ-0001': openEntry('HQ-0001'),
      'HQ-0002': openEntry('HQ-0002'),
      'HQ-0003': '{ not json',
      'HQ-0004': brokenSchema,
      'HQ-0005': openEntry('HQ-0006'),
    });

    const json = await run(['question', 'list', '--state', 'all', '--json'], root);
    const report = parseJson(json);
    expect(json.code).toBe(1);
    expect(ids(report)).toEqual(['HQ-0001', 'HQ-0002']);
    expect(report.findings).toHaveLength(3);
    for (const id of ['HQ-0003', 'HQ-0004', 'HQ-0005']) {
      expect(report.findings.filter((finding: string) => finding.includes(entryPath(id))), id).toHaveLength(1);
    }

    const human = await run(['question', 'list', '--state', 'all'], root);
    expect(human.code).toBe(1);
    expect(human.stdout.join('\n')).toContain('HQ-0001');
    expect(human.stdout.join('\n')).toContain('HQ-0002');
    expect(human.stderr).toHaveLength(3);
    for (const id of ['HQ-0003', 'HQ-0004', 'HQ-0005']) {
      const lines = human.stderr.filter((line) => line.includes(entryPath(id)));
      expect(lines, id).toHaveLength(1);
      expect(lines[0]!.startsWith('Finding: ')).toBe(true);
    }

    for (const id of ['HQ-0003', 'HQ-0004', 'HQ-0005']) {
      const shown = await run(['question', 'show', '--question', id], root);
      expect(shown.code, id).toBe(1);
      expect(shown.stdout, id).toEqual([]);
      expect(shown.stderr, id).toHaveLength(1);
      expect(shown.stderr[0], id).toContain(entryPath(id));
    }
  });
});

describe('question list', () => {
  // SDLC-TEST-CASE: WI-0205-10000000_TC-LIST-STATE
  it('WI-0205-10000000_TC-LIST-STATE selects the entries of the --state value, open by default', async () => {
    const { root } = await createRepository();
    await commitEntries(root, {
      'HQ-0001': openEntry('HQ-0001'),
      'HQ-0002': openEntry('HQ-0002'),
      'HQ-0003': answeredEntry('HQ-0003'),
      'HQ-0004': resolvedEntry('HQ-0004'),
      'HQ-0005': withdrawnEntry('HQ-0005'),
    });

    const defaulted = await run(['question', 'list', '--json'], root);
    expect(defaulted.code).toBe(0);
    expect(ids(parseJson(defaulted))).toEqual(['HQ-0001', 'HQ-0002']);
    expect(parseJson(defaulted).state).toBe('open');
    for (const [state, id] of [['answered', 'HQ-0003'], ['resolved', 'HQ-0004'], ['withdrawn', 'HQ-0005']] as const) {
      const result = await run(['question', 'list', '--json', '--state', state], root);
      expect(result.code, state).toBe(0);
      expect(ids(parseJson(result)), state).toEqual([id]);
      expect(parseJson(result).state, state).toBe(state);
    }
    const all = await run(['question', 'list', '--json', '--state', 'all'], root);
    expect(all.code).toBe(0);
    expect(ids(parseJson(all))).toEqual(['HQ-0001', 'HQ-0002', 'HQ-0003', 'HQ-0004', 'HQ-0005']);
    expect(parseJson(all).state).toBe('all');
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-LIST-WORK-ITEM
  it('WI-0205-10000000_TC-LIST-WORK-ITEM selects by origin work item or blocks', async () => {
    const { root } = await createRepository();
    await commitEntries(root, {
      'HQ-0001': openEntry('HQ-0001', { workItemId: 'WI-0001' }),
      'HQ-0002': openEntry('HQ-0002', { workItemId: 'WI-0002', blocks: ['WI-0001'] }),
      'HQ-0003': openEntry('HQ-0003', { workItemId: 'WI-0002', blocks: ['WI-0002'] }),
      'HQ-0004': openEntry('HQ-0004'),
      'HQ-0005': answeredEntry('HQ-0005', { workItemId: 'WI-0001' }),
    });

    const open = await run(['question', 'list', '--work-item', 'WI-0001', '--json'], root);
    expect(open.code).toBe(0);
    expect(ids(parseJson(open))).toEqual(['HQ-0001', 'HQ-0002']);
    expect(parseJson(open).workItemId).toBe('WI-0001');
    const all = await run(['question', 'list', '--work-item', 'WI-0001', '--state', 'all', '--json'], root);
    expect(all.code).toBe(0);
    expect(ids(parseJson(all))).toEqual(['HQ-0001', 'HQ-0002', 'HQ-0005']);
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-LIST-ORDER
  it('WI-0205-10000000_TC-LIST-ORDER orders by priority, then asked-at time, then question id', async () => {
    const { root } = await createRepository();
    await commitEntries(root, {
      'HQ-0001': openEntry('HQ-0001', { priority: 'low', askedAt: '2026-01-01T00:00:00Z' }),
      'HQ-0002': openEntry('HQ-0002', { priority: 'urgent', askedAt: '2026-01-09T00:00:00Z' }),
      'HQ-0003': openEntry('HQ-0003', { priority: 'high', askedAt: '2026-01-03T00:00:00Z' }),
      'HQ-0004': openEntry('HQ-0004', { priority: 'high', askedAt: '2026-01-02T00:00:00Z' }),
      'HQ-0005': openEntry('HQ-0005', { priority: 'high', askedAt: '2026-01-02T00:00:00Z' }),
    });

    const result = await run(['question', 'list', '--json'], root);
    expect(result.code).toBe(0);
    expect(ids(parseJson(result))).toEqual(['HQ-0002', 'HQ-0004', 'HQ-0005', 'HQ-0003', 'HQ-0001']);
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-LIST-HUMAN
  it('WI-0205-10000000_TC-LIST-HUMAN prints the line layout, the count line and the no-match line', async () => {
    const { root } = await createRepository();
    await commitEntries(root, {
      'HQ-0003': openEntry('HQ-0003', { priority: 'high', workItemId: 'WI-0051', agent: 'sdlc-claude-entry', stage: 'needs-user', round: 2, blocks: ['WI-0051', 'WI-0052'], askedAt: '2026-11-29T01:11:47Z', title: 'WI-0051: review round 2 still requests changes.' }),
      'HQ-0004': openEntry('HQ-0004', { priority: 'medium', askedAt: '2026-11-29T02:30:00Z', title: 'Idea: show the age of each open question?' }),
    });

    const listed = await run(['question', 'list'], root);
    expect(listed.code).toBe(0);
    expect(listed.stderr).toEqual([]);
    expect(listed.stdout).toHaveLength(5);
    const fields = [
      ['HQ-0003', 'high', 'WI-0051', 'sdlc-claude-entry needs-user r2', '2026-11-29T01:11:47Z', 'open', 'blocks WI-0051, WI-0052'],
      ['HQ-0004', 'medium', '-', 'sdlc-steward steward', '2026-11-29T02:30:00Z', 'open', 'blocks nothing'],
    ];
    const columns = fields.map((row, index) => {
      const line = listed.stdout[index * 2]!;
      let from = 0;
      return row.map((field) => {
        const column = line.indexOf(field, from);
        expect(column, `${field} in ${line}`).toBeGreaterThanOrEqual(from);
        if (from > 0) expect(column - from, `two spaces before ${field}`).toBeGreaterThanOrEqual(2);
        from = column + field.length;
        return column;
      });
    });
    expect(columns[0]).toEqual(columns[1]);
    expect(listed.stdout[1]).toBe(`${' '.repeat(columns[0]![1]!)}WI-0051: review round 2 still requests changes.`);
    expect(listed.stdout[3]).toBe(`${' '.repeat(columns[0]![1]!)}Idea: show the age of each open question?`);
    expect(listed.stdout[4]).toBe('2 open questions. Show one with: sdlc question show --question <id>');

    const none = await run(['question', 'list', '--state', 'withdrawn'], root);
    expect(none).toEqual({ code: 0, stdout: ['No withdrawn questions.'], stderr: [] });

    const { root: empty } = await createRepository();
    expect(await run(['question', 'list'], empty)).toEqual({ code: 0, stdout: ['No open questions.'], stderr: [] });
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-LIST-JSON
  it('WI-0205-10000000_TC-LIST-JSON prints a valid cli-question-list/v1 document', async () => {
    const { root } = await createRepository();
    const open = openEntry('HQ-0001', { workItemId: 'WI-0051', blocks: ['WI-0051'] });
    const answered = answeredEntry('HQ-0002', { priority: 'low' });
    await commitEntries(root, { 'HQ-0001': open, 'HQ-0002': answered });

    const result = await run(['question', 'list', '--state', 'all', '--json'], root);
    expect(result.code).toBe(0);
    const report = parseJson(result);
    await expect(validateAgainstSchema(LIST_SCHEMA_PATH, report)).resolves.toEqual([]);
    expect(report.schema).toBe(LIST_SCHEMA);
    expect(report.state).toBe('all');
    expect(report.workItemId).toBeNull();
    expect(report.findings).toEqual([]);
    expect(report.questions).toHaveLength(2);
    for (const [index, entry] of [open, answered].entries()) {
      const item = report.questions[index];
      expect(Object.keys(item)).toEqual(['questionId', 'state', 'title', 'origin', 'blocks', 'answeredAt']);
      expect({ questionId: item.questionId, state: item.state, title: item.title, origin: item.origin, blocks: item.blocks })
        .toEqual({ questionId: entry.questionId, state: entry.state, title: entry.title, origin: entry.origin, blocks: entry.blocks });
    }
    expect(report.questions[0].answeredAt).toBeNull();
    expect(report.questions[1].answeredAt).toBe(ANSWER.answeredAt);
  });
});

describe('question list and show arguments', () => {
  // SDLC-TEST-CASE: WI-0205-10000000_TC-INVALID-ARGUMENTS
  it('WI-0205-10000000_TC-INVALID-ARGUMENTS refuses invalid option values and unknown or malformed ids with one line', async () => {
    const { root } = await createRepository();
    await commitEntries(root, { 'HQ-0001': openEntry('HQ-0001') });
    const before = await snapshot(root);
    const invocations: ReadonlyArray<readonly string[]> = [
      ['question', 'list', '--state', 'closed'],
      ['question', 'list', '--work-item', 'wi-1'],
      ['question', 'show', '--question', 'HQ-9999'],
      ['question', 'show', '--question', 'HQ-12'],
      ['question', 'show', '--question', 'hq-0001'],
    ];
    for (const args of invocations) {
      const result = await run(args, root);
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.stdout, args.join(' ')).toEqual([]);
      expect(result.stderr, args.join(' ')).toHaveLength(1);
    }
    expect((await run(invocations[2]!, root)).stderr[0]).toContain('HQ-9999');
    expect(await snapshot(root)).toEqual(before);
  });
});

describe('question show', () => {
  // SDLC-TEST-CASE: WI-0205-10000000_TC-SHOW-HUMAN
  it('WI-0205-10000000_TC-SHOW-HUMAN prints the whole entry, the executors and the answer command', async () => {
    const { root } = await createRepository();
    const open: Entry = {
      ...openEntry('HQ-0007', { priority: 'high', workItemId: 'WI-0051', agent: 'sdlc-claude-entry', stage: 'needs-user', round: 2, blocks: ['WI-0051', 'WI-0052'], askedAt: '2026-11-29T01:11:47Z', title: 'Merge WI-0051 as it is?' }),
      text: 'Review round 2 ended with changes requested.',
      options: [
        { id: 'A', label: 'Merge as it is', description: 'Keep FIND-009 open.', action: { kind: 'merge-as-is', openFindings: ['FIND-009'] } },
        { id: 'B', label: 'Do it by hand', action: { kind: 'user' } },
      ],
      allowOther: true,
      otherAction: { kind: 'user' },
      recommendation: { optionId: 'A', reason: 'FIND-009 is outside the requirements.' },
    };
    const resolved: Entry = {
      ...resolvedEntry('HQ-0008'),
      answer: { optionId: 'B', text: 'Done by hand.', action: { kind: 'user' }, by: 'user', via: 'dispatcher', answeredAt: '2026-11-29T03:30:00Z' },
    };
    await commitEntries(root, { 'HQ-0007': open, 'HQ-0008': resolved, 'HQ-0009': withdrawnEntry('HQ-0009') });

    const shown = await run(['question', 'show', '--question', 'HQ-0007'], root);
    expect(shown.code).toBe(0);
    expect(shown.stderr).toEqual([]);
    const output = shown.stdout.join('\n');
    const lines = output.split('\n');
    // Every part occurs after the previous one: each search starts where the last match ended.
    let position = 0;
    const next = (part: string): number => {
      const index = output.indexOf(part, position);
      expect(index, `${part} after offset ${position}`).toBeGreaterThanOrEqual(position);
      position = index + part.length;
      return index;
    };
    const lineAt = (offset: number): string => output.slice(output.lastIndexOf('\n', offset - 1) + 1, output.indexOf('\n', offset) === -1 ? undefined : output.indexOf('\n', offset));
    for (const part of ['HQ-0007', 'open', 'Merge WI-0051 as it is?', 'sdlc-claude-entry', 'needs-user', '2', 'WI-0051', 'high', '2026-11-29T01:11:47Z', 'WI-0051', 'WI-0052', 'Review round 2 ended with changes requested.', 'A. Merge as it is', 'Keep FIND-009 open.']) next(part);
    const actionA = next('-> merge-as-is');
    expect(lineAt(actionA)).toContain('the dispatcher');
    next('B. Do it by hand');
    const actionB = next('-> user');
    expect(lineAt(actionB)).toContain('the user');
    next('Free text: allowed');
    const freeAction = next('-> user');
    expect(lineAt(freeAction)).toContain('user');
    next('Recommendation: A');
    next('FIND-009 is outside the requirements.');
    expect(lines.at(-1)).toBe('Answer with: sdlc question answer --question HQ-0007 --option <id>');

    const resolvedLines = (await run(['question', 'show', '--question', 'HQ-0008'], root)).stdout.join('\n').split('\n');
    for (const line of ['  option: B', '  text: Done by hand.', '  action: user', '  by: user', '  via: dispatcher', '  answered at: 2026-11-29T03:30:00Z', `  by: ${RESOLUTION.by}`, `  at: ${RESOLUTION.at}`, `  outcome: ${RESOLUTION.outcome}`]) expect(resolvedLines, line).toContain(line);
    expect(resolvedLines.some((line) => line.includes('Answer with:'))).toBe(false);

    const withdrawnLines = (await run(['question', 'show', '--question', 'HQ-0009'], root)).stdout.join('\n').split('\n');
    for (const line of [`  by: ${WITHDRAWAL.by}`, `  at: ${WITHDRAWAL.at}`, `  reason: ${WITHDRAWAL.reason}`]) expect(withdrawnLines, line).toContain(line);
    expect(withdrawnLines.some((line) => line.includes('Answer with:'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0205-10000000_TC-SHOW-JSON
  it('WI-0205-10000000_TC-SHOW-JSON prints a valid cli-question-show/v1 document with the entry', async () => {
    const { root } = await createRepository();
    const entry = designExample();
    await commitEntries(root, { 'HQ-0003': entry });

    const result = await run(['question', 'show', '--question', 'HQ-0003', '--json'], root);
    expect(result.code).toBe(0);
    const report = parseJson(result);
    await expect(validateAgainstSchema(SHOW_SCHEMA_PATH, report)).resolves.toEqual([]);
    expect(report.schema).toBe(SHOW_SCHEMA);
    expect(report.question).toEqual(entry);
  });
});
