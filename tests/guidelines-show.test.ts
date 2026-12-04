import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

// WI-0264: `sdlc guidelines show` prints parts of .docs/repository-guidelines.md from the committed tree of the
// primary branch. Every fixture is a temporary repository or a temporary HOME; the guidelines documents are inline
// literals, and the repository's own .docs data and the user's HOME are never read.

const execFileAsync = promisify(execFile);
const SHOW_SCHEMA_PATH = 'sdlc-cli-guidelines-show/v1/sdlc-cli-guidelines-show.schema.json';
const SHOW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-guidelines-show/v1';
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const temporaryDirectories: string[] = [];

// Each test starts the CLI several times in temporary repositories.
vi.setConfig({ testTimeout: 60_000 });

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout;
}

/** The Example document of .docs/work-item-request-acceptance/guidelines-template.md with distinctive text per part. */
function guidelinesDocument(marker = 'A', version = 4, owner = 'Jane Example'): string {
  return [
    '---', `version: ${version}`, 'updated: 2026-12-01', `owner: ${owner}`, '---', '',
    `# ${marker}: guidelines`, '',
    '## Vision', '',
    '### Now', '', `VISION-NOW-${marker} keeps plain-text notes in a Git repository.`, '',
    '### Direction', '', `VISION-DIRECTION-${marker} shares notes between a few people.`, '',
    '## Scope', '',
    `- SCOPE-1: Scope text one ${marker}.`, `- SCOPE-2: Scope text two ${marker},`, '  which continues on a second line.', '',
    '## Bounds', '', `- BOUND-1: Bound text one ${marker}.`, '',
    '## Constraints', '', `- CONSTRAINT-1: Constraint text one ${marker}.`, '',
    '## Roadmap', '',
    '### Now', '', `- ROADMAP-1: Roadmap now text ${marker}.`, '',
    '### Next', '', `- ROADMAP-2: Roadmap next text ${marker}.`, '',
    '### Later', '', `- ROADMAP-3: Roadmap later text ${marker}.`, '',
    '### Not planned', '', `- ROADMAP-4: Roadmap not-planned text ${marker}.`, '',
    '## Change log', '', `- v${version} (2026-12-01): CHANGELOG-ENTRY-${marker}.`, '- v1 (2026-06-01): First version.', '',
  ].join('\n');
}

const NOW_PARTS = (marker: string): string[] => [
  `VISION-NOW-${marker}`, `SCOPE-1: Scope text one ${marker}.`, `SCOPE-2: Scope text two ${marker}, which continues on a second line.`,
  `BOUND-1: Bound text one ${marker}.`, `CONSTRAINT-1: Constraint text one ${marker}.`, `ROADMAP-1: Roadmap now text ${marker}.`,
];
const FUTURE_PARTS = (marker: string): string[] => [
  `VISION-DIRECTION-${marker}`, `ROADMAP-2: Roadmap next text ${marker}.`, `ROADMAP-3: Roadmap later text ${marker}.`, `ROADMAP-4: Roadmap not-planned text ${marker}.`,
];
const CHANGE_LOG_PART = (marker: string): string => `CHANGELOG-ENTRY-${marker}`;

/** A temporary repository on master with a local identity and one commit that does not touch the guidelines file. */
async function createRepository(prefix = 'sdlc-guidelines-show-'): Promise<{ readonly parent: string; readonly root: string }> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(parent);
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'guidelines-show-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'guidelines show tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await git(root, ['add', '--', 'README.md']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return { parent, root };
}

async function writeGuidelines(root: string, text: string): Promise<void> {
  await mkdir(join(root, '.docs'), { recursive: true });
  await writeFile(join(root, GUIDELINES_PATH), text);
}

/** Write `text` as the guidelines file and commit it with `subject`. */
async function commitGuidelines(root: string, text: string, subject: string): Promise<string> {
  await writeGuidelines(root, text);
  await git(root, ['add', '--', GUIDELINES_PATH]);
  await git(root, ['commit', '--quiet', '-m', subject]);
  return (await git(root, ['rev-parse', 'HEAD'])).trim();
}

/** FIX-GUIDELINES-SHOW-REPOSITORY: a repository whose master commit holds the valid guidelines document of `marker`. */
async function createGuidelinesRepository(marker = 'A'): Promise<{ readonly parent: string; readonly root: string }> {
  const repository = await createRepository();
  await commitGuidelines(repository.root, guidelinesDocument(marker), `guidelines: first version ${marker}`);
  return repository;
}

interface RunResult {
  readonly code: number;
  /** One entry per console.log call. */
  readonly stdout: string[];
  /** One entry per console.error call. */
  readonly stderr: string[];
}

/** Run the CLI in-process from `cwd`; `home` replaces HOME and SDLC_CONFIG is removed when it is given. */
async function run(args: readonly string[], cwd: string, home?: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  const saved = { HOME: process.env.HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  try {
    if (home !== undefined) {
      process.env.HOME = home;
      delete process.env.SDLC_CONFIG;
    }
    process.chdir(cwd);
    const code = await main([...args]);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    for (const [name, value] of Object.entries(saved)) {
      if (home === undefined) continue;
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.restoreAllMocks();
  }
}

const text = (lines: readonly string[]): string => lines.join('\n');

function parseJson(result: RunResult): any {
  expect(result.stdout, 'one JSON document').toHaveLength(1);
  return JSON.parse(result.stdout[0]!);
}

async function snapshot(root: string): Promise<string[]> {
  return Promise.all([git(root, ['for-each-ref']), git(root, ['ls-files', '--stage']), git(root, ['status', '--porcelain', '--ignored']), readFile(join(root, GUIDELINES_PATH), 'utf8').catch(() => 'no file')]);
}

describe('guidelines show', () => {
  // SDLC-TEST-CASE: WI-0264-10000000_TC-DEFAULT
  it('WI-0264-10000000_TC-DEFAULT prints the version, owner, date, Vision / Now, the clauses of Scope, Bounds and Constraints, and Roadmap / Now', async () => {
    const { root } = await createGuidelinesRepository('A');
    const result = await run(['guidelines', 'show'], root);
    expect(result.code, result.stderr.join('\n')).toBe(0);
    expect(result.stderr).toEqual([]);
    const output = text(result.stdout);
    for (const expected of ['Version: 4', 'Updated: 2026-12-01', 'Owner: Jane Example', ...NOW_PARTS('A')]) expect(output, expected).toContain(expected);
    // Each part sits under a label that names its heading, in the order of the file.
    const positions = ['Version: 4', 'Vision / Now', 'VISION-NOW-A', '\nScope\n', 'SCOPE-1:', '\nBounds\n', 'BOUND-1:', '\nConstraints\n', 'CONSTRAINT-1:', 'Roadmap / Now', 'ROADMAP-1:'].map((part) => output.indexOf(part));
    expect(positions.every((position) => position >= 0), String(positions)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
    for (const absent of [...FUTURE_PARTS('A'), CHANGE_LOG_PART('A')]) expect(output, absent).not.toContain(absent);
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-FUTURE
  it('WI-0264-10000000_TC-FUTURE prints Vision / Direction and Roadmap / Next, Later and Not planned only', async () => {
    const { root } = await createGuidelinesRepository('A');
    const result = await run(['guidelines', 'show', '--future'], root);
    expect(result.code, result.stderr.join('\n')).toBe(0);
    expect(result.stderr).toEqual([]);
    const output = text(result.stdout);
    for (const expected of [...FUTURE_PARTS('A'), 'Vision / Direction', 'Roadmap / Next', 'Roadmap / Later', 'Roadmap / Not planned']) expect(output, expected).toContain(expected);
    for (const absent of [...NOW_PARTS('A'), CHANGE_LOG_PART('A')]) expect(output, absent).not.toContain(absent);
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-ALL
  it('WI-0264-10000000_TC-ALL prints every part of the file, with the front-matter values and the change log', async () => {
    const { root } = await createGuidelinesRepository('A');
    const result = await run(['guidelines', 'show', '--all'], root);
    expect(result.code, result.stderr.join('\n')).toBe(0);
    expect(result.stderr).toEqual([]);
    const output = text(result.stdout);
    for (const expected of ['Version: 4', 'Updated: 2026-12-01', 'Owner: Jane Example', ...NOW_PARTS('A'), ...FUTURE_PARTS('A'), CHANGE_LOG_PART('A'), 'v1 (2026-06-01): First version.']) {
      expect(output, expected).toContain(expected);
    }
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-OPTION-CONFLICT
  it('WI-0264-10000000_TC-OPTION-CONFLICT refuses two of --future, --all and --history with one line on stderr and nothing on stdout', async () => {
    const { root } = await createGuidelinesRepository('A');
    const before = await snapshot(root);
    for (const options of [['--future', '--all'], ['--all', '--history'], ['--future', '--history']]) {
      for (const json of [[], ['--json']]) {
        const result = await run(['guidelines', 'show', ...options, ...json], root);
        const label = [...options, ...json].join(' ');
        expect(result.code, label).toBe(1);
        expect(result.stdout, label).toEqual([]);
        expect(result.stderr, label).toHaveLength(1);
        expect(result.stderr[0]!.split('\n'), label).toHaveLength(1);
        for (const option of options) expect(result.stderr[0], label).toContain(option);
      }
    }
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-COMMITTED-ONLY
  it('WI-0264-10000000_TC-COMMITTED-ONLY prints the master commit only, in the main checkout and a linked worktree, and nothing for an untracked file', async () => {
    const { parent, root } = await createGuidelinesRepository('A');
    const linked = join(parent, 'linked');
    await git(root, ['worktree', 'add', '--quiet', '-b', 'topic', linked]);
    await commitGuidelines(linked, guidelinesDocument('TOPIC', 7), 'guidelines: topic version');
    // The main checkout holds an uncommitted edit, in the working tree and, for the staged copy, in the index.
    await writeGuidelines(root, guidelinesDocument('INDEX', 9, 'Index Owner'));
    await git(root, ['add', '--', GUIDELINES_PATH]);
    await writeGuidelines(root, guidelinesDocument('WORKTREE', 8, 'Worktree Owner'));

    const before = [await snapshot(root), await snapshot(linked)];
    const fromMain = await run(['guidelines', 'show', '--all'], root);
    const fromLinked = await run(['guidelines', 'show', '--all'], linked);
    for (const [label, result] of [['main checkout', fromMain], ['linked worktree', fromLinked]] as const) {
      expect(result.code, `${label}: ${result.stderr.join('\n')}`).toBe(0);
      const output = text(result.stdout);
      expect(output, label).toContain('Version: 4');
      expect(output, label).toContain('Owner: Jane Example');
      expect(output, label).toContain('VISION-NOW-A');
      for (const other of ['TOPIC', 'INDEX', 'WORKTREE', 'Worktree Owner', 'Index Owner']) expect(output, `${label}: ${other}`).not.toContain(other);
    }
    expect(fromLinked.stdout).toEqual(fromMain.stdout);
    expect([await snapshot(root), await snapshot(linked)]).toEqual(before);

    // A repository whose only copy of the file is untracked in the working tree has no file.
    const untracked = await createRepository();
    await writeGuidelines(untracked.root, guidelinesDocument('UNTRACKED'));
    const result = await run(['guidelines', 'show'], untracked.root);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toContain(GUIDELINES_PATH);
    expect(result.stderr[0]).not.toContain('UNTRACKED');
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-MISSING-INVALID
  it('WI-0264-10000000_TC-MISSING-INVALID refuses a missing or invalid committed file with one line on stderr and changes nothing', async () => {
    const missing = await createRepository();
    const invalid = await createRepository();
    await commitGuidelines(invalid.root, guidelinesDocument('A').replace(/## Constraints[\s\S]*?(?=## Roadmap)/u, ''), 'guidelines: without constraints');
    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [['missing', missing.root, /does not exist/u], ['invalid', invalid.root, /does not validate/u]];
    for (const [label, root, reason] of cases) {
      const before = await snapshot(root);
      for (const options of [[], ['--json'], ['--all'], ['--future', '--json'], ['--history']]) {
        const result = await run(['guidelines', 'show', ...options], root);
        const name = `${label} ${options.join(' ')}`;
        expect(result.code, name).toBe(1);
        expect(result.stdout, name).toEqual([]);
        expect(result.stderr, name).toHaveLength(1);
        expect(result.stderr[0]!.split('\n'), name).toHaveLength(1);
        expect(result.stderr[0], name).toContain(GUIDELINES_PATH);
        expect(result.stderr[0], name).toMatch(reason);
      }
      expect(await snapshot(root), label).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-HISTORY
  it('WI-0264-10000000_TC-HISTORY prints the change log and exactly the commits of master that changed the file, newest first', async () => {
    const { root } = await createRepository();
    const first = await commitGuidelines(root, guidelinesDocument('A', 1), 'guidelines: first subject');
    const second = await commitGuidelines(root, guidelinesDocument('A', 2), 'guidelines: second subject');
    await writeFile(join(root, 'other.txt'), 'other\n');
    await git(root, ['add', '--', 'other.txt']);
    await git(root, ['commit', '--quiet', '-m', 'third subject without the file']);
    await git(root, ['checkout', '--quiet', '-b', 'topic']);
    await commitGuidelines(root, guidelinesDocument('TOPIC', 3), 'guidelines: fourth subject on topic');
    await git(root, ['checkout', '--quiet', 'master']);

    const result = await run(['guidelines', 'show', '--history'], root);
    expect(result.code, result.stderr.join('\n')).toBe(0);
    expect(result.stderr).toEqual([]);
    const output = text(result.stdout);
    expect(output).toContain(CHANGE_LOG_PART('A'));
    expect(output).toContain(`${second} guidelines: second subject`);
    expect(output).toContain(`${first} guidelines: first subject`);
    expect(output.indexOf(second)).toBeLessThan(output.indexOf(first));
    expect(output).not.toContain('third subject');
    expect(output).not.toContain('fourth subject');
    expect(output).not.toContain('TOPIC');
    for (const absent of [...NOW_PARTS('A'), ...FUTURE_PARTS('A')]) expect(output, absent).not.toContain(absent);
    expect(output.split('\n').filter((line) => /^[0-9a-f]{40} /u.test(line))).toHaveLength(2);

    const json = parseJson(await run(['guidelines', 'show', '--history', '--json'], root));
    expect(json.commits).toEqual([{ commit: second, subject: 'guidelines: second subject' }, { commit: first, subject: 'guidelines: first subject' }]);
  });
});

describe('guidelines show --json', () => {
  const PROPERTIES: Readonly<Record<string, readonly string[]>> = {
    current: ['schema', 'branch', 'path', 'view', 'frontMatter', 'vision', 'scope', 'bounds', 'constraints', 'roadmap'],
    future: ['schema', 'branch', 'path', 'view', 'vision', 'roadmap'],
    all: ['schema', 'branch', 'path', 'view', 'frontMatter', 'vision', 'scope', 'bounds', 'constraints', 'roadmap', 'escalationAreas', 'changeLog'],
    history: ['schema', 'branch', 'path', 'view', 'changeLog', 'commits'],
  };

  // SDLC-TEST-CASE: WI-0264-10000000_TC-JSON-FORMS
  it('WI-0264-10000000_TC-JSON-FORMS prints a response of each form that validates against the closed schema and holds the printed values', async () => {
    const { root } = await createRepository();
    const first = await commitGuidelines(root, guidelinesDocument('A', 1), 'guidelines: first subject');
    const second = await commitGuidelines(root, guidelinesDocument('A', 2), 'guidelines: second subject');
    const forms: ReadonlyArray<readonly [string, readonly string[]]> = [['current', []], ['future', ['--future']], ['all', ['--all']], ['history', ['--history']]];
    const scope = [{ id: 'SCOPE-1', text: 'Scope text one A.' }, { id: 'SCOPE-2', text: 'Scope text two A, which continues on a second line.' }];
    const responses: Record<string, any> = {};
    for (const [view, options] of forms) {
      const result = await run(['guidelines', 'show', ...options, '--json'], root);
      expect(result.code, `${view}: ${result.stderr.join('\n')}`).toBe(0);
      expect(result.stderr, view).toEqual([]);
      const response = parseJson(result);
      responses[view] = response;
      await expect(validateAgainstSchema(SHOW_SCHEMA_PATH, response), view).resolves.toEqual([]);
      expect(response.schema, view).toBe(SHOW_SCHEMA);
      expect(response.view, view).toBe(view);
      expect(response.branch, view).toBe('master');
      expect(response.path, view).toBe(GUIDELINES_PATH);
      expect(Object.keys(response).sort(), view).toEqual([...PROPERTIES[view]!].sort());
    }
    expect(responses.current.frontMatter).toEqual({ version: 2, updated: '2026-12-01', owner: 'Jane Example' });
    expect(responses.current.vision).toEqual({ now: 'VISION-NOW-A keeps plain-text notes in a Git repository.' });
    expect(responses.current.scope).toEqual(scope);
    expect(responses.current.bounds).toEqual([{ id: 'BOUND-1', text: 'Bound text one A.' }]);
    expect(responses.current.constraints).toEqual([{ id: 'CONSTRAINT-1', text: 'Constraint text one A.' }]);
    expect(responses.current.roadmap).toEqual({ now: [{ id: 'ROADMAP-1', text: 'Roadmap now text A.' }] });
    expect(responses.future.vision).toEqual({ direction: 'VISION-DIRECTION-A shares notes between a few people.' });
    expect(responses.future.roadmap).toEqual({
      next: [{ id: 'ROADMAP-2', text: 'Roadmap next text A.' }],
      later: [{ id: 'ROADMAP-3', text: 'Roadmap later text A.' }],
      notPlanned: [{ id: 'ROADMAP-4', text: 'Roadmap not-planned text A.' }],
    });
    expect(Object.keys(responses.all.roadmap)).toEqual(['now', 'next', 'later', 'notPlanned']);
    expect(Object.keys(responses.all.vision)).toEqual(['now', 'direction']);
    expect(responses.all.changeLog).toBe('- v2 (2026-12-01): CHANGELOG-ENTRY-A.\n- v1 (2026-06-01): First version.');
    expect(responses.history.changeLog).toBe(responses.all.changeLog);
    expect(responses.history.commits).toEqual([{ commit: second, subject: 'guidelines: second subject' }, { commit: first, subject: 'guidelines: first subject' }]);

    // The human output prints the same values.
    const human = text((await run(['guidelines', 'show', '--all'], root)).stdout);
    for (const { id, text: clauseText } of [...scope, ...responses.all.bounds, ...responses.all.constraints, ...responses.all.roadmap.now, ...responses.all.roadmap.next]) expect(human).toContain(`${id}: ${clauseText}`);
    expect(human).toContain(responses.all.vision.now);
    expect(human).toContain(responses.all.vision.direction);
    expect(human).toContain(responses.all.changeLog);
  });

  // SDLC-TEST-CASE: WI-0264-10000000_TC-JSON-SCHEMA-CLOSED
  it('WI-0264-10000000_TC-JSON-SCHEMA-CLOSED rejects an extra property, a missing schema, an unknown view and a commit without a subject', async () => {
    const { root } = await createRepository();
    await commitGuidelines(root, guidelinesDocument('A'), 'guidelines: first subject');
    const valid: Record<string, any> = {};
    for (const [view, options] of [['current', []], ['future', ['--future']], ['all', ['--all']], ['history', ['--history']]] as const) {
      valid[view] = parseJson(await run(['guidelines', 'show', ...options, '--json'], root));
      await expect(validateAgainstSchema(SHOW_SCHEMA_PATH, valid[view]), `${view} as it is`).resolves.toEqual([]);
    }
    const mutations: ReadonlyArray<readonly [string, string, (response: any) => void]> = [
      ['an extra top-level property', 'current', (response) => { response.extra = true; }],
      ['an extra property of a clause', 'all', (response) => { response.scope[0].line = 3; }],
      ['a part of another form', 'future', (response) => { response.scope = []; }],
      ['commits in the all form', 'all', (response) => { response.commits = []; }],
      ['a missing schema', 'current', (response) => { delete response.schema; }],
      ['a view outside the four values', 'history', (response) => { response.view = 'other'; }],
      ['a commit without a subject', 'history', (response) => { delete response.commits[0].subject; }],
    ];
    for (const [name, view, mutate] of mutations) {
      const broken = structuredClone(valid[view]);
      mutate(broken);
      expect((await validateAgainstSchema(SHOW_SCHEMA_PATH, broken)).length, name).toBeGreaterThan(0);
    }
  });
});

describe('sdlc --repository <name> guidelines show', () => {
  // SDLC-TEST-CASE: WI-0264-10000000_TC-REPOSITORY
  it('WI-0264-10000000_TC-REPOSITORY prints the guidelines of the registered repository and nothing of the caller repository', async () => {
    const a = await createGuidelinesRepository('REPOSITORY-A');
    const b = await createGuidelinesRepository('REPOSITORY-B');
    const home = join(a.parent, 'home');
    await mkdir(home, { recursive: true });
    const name = 'registered-a';
    await mkdir(join(home, '.sdlc'), { recursive: true });
    await writeFile(join(home, '.sdlc', 'config.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: { [name]: a.root } }, null, 2)}\n`);

    const plain = await run(['--repository', name, 'guidelines', 'show'], b.root, home);
    expect(plain.code, plain.stderr.join('\n')).toBe(0);
    const output = text(plain.stdout);
    expect(output).toContain('VISION-NOW-REPOSITORY-A');
    expect(output).not.toContain('REPOSITORY-B');
    const json = await run(['--repository', name, 'guidelines', 'show', '--json'], b.root, home);
    expect(json.code, json.stderr.join('\n')).toBe(0);
    expect(JSON.stringify(parseJson(json))).toContain('REPOSITORY-A');
    expect(JSON.stringify(parseJson(json))).not.toContain('REPOSITORY-B');
    await expect(validateAgainstSchema(SHOW_SCHEMA_PATH, parseJson(json))).resolves.toEqual([]);

    // Without the option the caller's own repository is read.
    const own = await run(['guidelines', 'show'], b.root, home);
    expect(text(own.stdout)).toContain('VISION-NOW-REPOSITORY-B');

    // A registered repository without a committed file is reported against that repository's file.
    const bare = await createRepository();
    await writeFile(join(home, '.sdlc', 'config.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: { [name]: bare.root } }, null, 2)}\n`);
    const missing = await run(['--repository', name, 'guidelines', 'show'], b.root, home);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toEqual([]);
    expect(missing.stderr).toHaveLength(1);
  });
});
