/**
 * Tests of WI-0200: the operator script `.claude/scripts/sdlc-questions.mjs`, which polls the human-questions inbox of
 * every registered repository, shows one prioritized list and records the operator's answers with `sdlc question
 * answer`. Every test runs the script of this checkout in a directory outside any Git repository against temporary
 * repositories, a temporary HOME holding the registry and a temporary sdlc home whose `bin/sdlc.mjs` is a stand-in shim
 * that records each call and runs this checkout's CLI (FIX-OPERATOR-WORLD), with a PATH that holds no `sdlc`. No test
 * reads this repository's own `.docs` data or orchestrator state, the user's HOME, registry or configuration, or the
 * network. Every inbox entry a test commits, the deliberately invalid one apart, is validated against human-question/v1.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  childEnvironment, cleanupTemporaryDirectories, commitAll, git, ITEMS, runNode, sdlcCheckoutRoot, trackTemporaryDirectory, write,
  type ProcessRun,
} from '../support/claude-entry-dispatch.js';

const TIMEOUT = 180_000;
const SCRIPT = join(sdlcCheckoutRoot, '.claude', 'scripts', 'sdlc-questions.mjs');
const CLI = join(sdlcCheckoutRoot, 'bin', 'cli.js');
const INBOX = '.docs/human-questions';

afterEach(cleanupTemporaryDirectories);

// ---------------------------------------------------------------------------------------------------------------
// FIX-OPERATOR-WORLD

interface World {
  readonly base: string;
  readonly home: string;
  readonly sdlcHome: string;
  /** A directory outside every Git repository: the script's working directory. */
  readonly outside: string;
  /** The stand-in shim's record: one JSON line per call. */
  readonly record: string;
  readonly environment: NodeJS.ProcessEnv;
}

async function operatorWorld(): Promise<World> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0200-'))));
  const home = join(base, 'home');
  const sdlcHome = join(base, 'sdlc-home');
  const outside = join(base, 'outside');
  const record = join(base, 'shim-calls.jsonl');
  await mkdir(home);
  await mkdir(outside);
  await write(sdlcHome, 'bin/sdlc.mjs', [
    "import { spawnSync } from 'node:child_process';",
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(record)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');`,
    `const run = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
    'process.exitCode = run.status ?? 1;',
    '',
  ].join('\n'));
  const path = (process.env.PATH ?? '').split(delimiter).filter((directory) => directory !== '' && !existsSync(join(directory, 'sdlc'))).join(delimiter);
  return { base, home, sdlcHome, outside, record, environment: childEnvironment(home, sdlcHome, { PATH: path }) };
}

/** A repository on master with a local identity and one commit; `bound` puts `.sdlc/binding.json` into its working tree. */
async function repository(world: World, name: string, options: { readonly bound?: boolean } = {}): Promise<string> {
  const root = join(world.base, name);
  await mkdir(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.name', 'question tests']);
  await git(root, ['config', 'user.email', 'question-tests@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await write(root, 'README.md', 'fixture\n');
  await commitAll(root, 'fixture');
  if (options.bound === true) await write(root, '.sdlc/binding.json', '{ "sdlc": { "kind": "checkout" } }\n');
  return root;
}

/** Writes `<HOME>/.sdlc/registry.json` registering `repositories`, one id with its roots each. */
async function register(world: World, repositories: ReadonlyArray<string | readonly string[]>): Promise<void> {
  const entries = repositories.map((entry) => {
    const roots = typeof entry === 'string' ? [entry] : [...entry];
    return [createHash('sha256').update(roots.join('\n')).digest('hex').slice(0, 32), { roots }] as const;
  });
  await write(world.home, '.sdlc/registry.json', `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/registry/v1', repositories: Object.fromEntries(entries) })}\n`);
}

interface EntrySpec {
  readonly id: string;
  readonly state?: 'open' | 'answered' | 'resolved' | 'withdrawn';
  readonly priority?: string;
  readonly askedAt?: string;
  readonly workItemId?: string;
  readonly blocks?: readonly string[];
  readonly allowOther?: boolean;
  /** Names the repository, so each entry's title and text differ. */
  readonly of?: string;
}

const title = (spec: EntrySpec): string => `Title ${spec.id} of ${spec.of ?? 'one'}`;
const text = (spec: EntrySpec): string => `Text ${spec.id} of ${spec.of ?? 'one'}.`;

function entry(spec: EntrySpec): Record<string, unknown> {
  const state = spec.state ?? 'open';
  const at = '2026-12-02T00:00:00Z';
  const answer = { optionId: 'A', text: null, action: { kind: 'continue' }, by: 'user', via: 'cli', answeredAt: at };
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/human-question/v1',
    questionId: spec.id,
    state,
    title: title(spec),
    text: text(spec),
    options: [
      { id: 'A', label: 'Go on', action: { kind: 'continue' } },
      { id: 'B', label: 'Leave it with me', action: { kind: 'user' } },
    ],
    allowOther: spec.allowOther ?? false,
    ...(spec.allowOther === true ? { otherAction: { kind: 'user' } } : {}),
    origin: {
      agent: 'sdlc-planner', stage: 'plan', round: null, workItemId: spec.workItemId ?? null,
      priority: spec.priority ?? 'medium', askedAt: spec.askedAt ?? '2026-12-01T00:00:00Z',
    },
    blocks: spec.blocks ?? [],
    answer: state === 'answered' || state === 'resolved' ? answer : null,
    resolution: state === 'resolved' ? { by: 'sdlc-integrator', at, outcome: 'done' } : null,
    withdrawal: state === 'withdrawn' ? { by: 'user', at, reason: 'no longer applies' } : null,
  };
}

/** Commits the entries on the checked-out primary branch of `root`, each valid against human-question/v1. */
async function ask(root: string, ...specs: readonly EntrySpec[]): Promise<void> {
  for (const spec of specs) {
    const content = entry(spec);
    expect(await validateAgainstSchema('human-question/v1/human-question.schema.json', content), `fixture entry ${spec.id}`).toEqual([]);
    await write(root, `${INBOX}/${spec.id}.json`, `${JSON.stringify(content, null, 2)}\n`);
  }
  await git(root, ['add', '--', INBOX]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', 'ask']);
}

const tip = (root: string): Promise<string> => git(root, ['rev-parse', 'refs/heads/master']);

async function committedEntry(root: string, id: string): Promise<{ state: string; answer: { optionId: string | null; text: string | null } | null }> {
  return JSON.parse(await git(root, ['show', `master:${INBOX}/${id}.json`])) as { state: string; answer: { optionId: string | null; text: string | null } | null };
}

/** The stand-in shim's calls, as `<cwd> <first two arguments>`. */
function shimCalls(world: World): ReadonlyArray<{ readonly cwd: string; readonly command: string }> {
  if (!existsSync(world.record)) return [];
  return readFileSync(world.record, 'utf8').trim().split('\n').map((line) => {
    const call = JSON.parse(line) as { cwd: string; args: string[] };
    return { cwd: call.cwd, command: call.args.slice(0, 2).join(' ') };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Running the script.

interface Session {
  write(input: string): void;
  end(): void;
  /** Resolves once `condition` holds for the standard output; rejects when the script ends or a generous time passes first. */
  waitFor(condition: (stdout: string) => boolean): Promise<void>;
  stdout(): string;
  readonly done: Promise<ProcessRun>;
}

function start(world: World, args: readonly string[] = []): Session {
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: world.outside, env: world.environment, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let exited = false;
  const waiters = new Set<() => void>();
  const notify = (): void => { for (const waiter of [...waiters]) waiter(); };
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; notify(); });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  // A script that refuses its options ends before it reads its input.
  child.stdin.on('error', () => undefined);
  const done = new Promise<ProcessRun>((resolve) => {
    child.on('close', (code) => { exited = true; notify(); resolve({ status: code ?? 1, stdout, stderr }); });
  });
  return {
    write: (input) => { child.stdin.write(input); },
    end: () => { child.stdin.end(); },
    stdout: () => stdout,
    done,
    waitFor: (condition) => new Promise<void>((resolve, reject) => {
      // The bound only ends a hung test.
      const timer = setTimeout(() => finish(new Error(`timed out; standard output:\n${stdout}\nstandard error:\n${stderr}`)), 60_000);
      const check = (): void => {
        if (condition(stdout)) finish();
        else if (exited) finish(new Error(`the script ended; standard output:\n${stdout}\nstandard error:\n${stderr}`));
      };
      const finish = (error?: Error): void => {
        clearTimeout(timer);
        waiters.delete(check);
        if (error === undefined) resolve();
        else { child.kill(); reject(error); }
      };
      waiters.add(check);
      check();
    }),
  };
}

/** Runs the script with `input` as its whole standard input. */
async function run(world: World, input = '', args: readonly string[] = []): Promise<ProcessRun> {
  const session = start(world, args);
  session.write(input);
  session.end();
  return session.done;
}

/** The numbered entries of the output: each entry line with the title line below it. */
function entries(stdout: string): string[] {
  const lines = stdout.split('\n');
  return lines.flatMap((line, index) => (/^\d+\. /u.test(line) ? [`${line}\n${lines[index + 1] ?? ''}`] : []));
}

const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

// ---------------------------------------------------------------------------------------------------------------

describe('sdlc-questions.mjs', () => {
  // SDLC-TEST-CASE: WI-0200-10000000_TC-ALL-REPOSITORIES
  it('WI-0200-10000000_TC-ALL-REPOSITORIES lists exactly the open questions of every registered repository, a bound one through the shim', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1', { bound: true });
    const r2 = await repository(world, 'r2');
    await ask(r1, { id: 'HQ-0001', of: 'r1' }, { id: 'HQ-0002', state: 'answered' }, { id: 'HQ-0003', state: 'resolved' });
    await ask(r2, { id: 'HQ-0004', of: 'r2' }, { id: 'HQ-0005', state: 'withdrawn' });
    await register(world, [r1, r2]);

    const result = await run(world);

    expect(result.status, result.stderr).toBe(0);
    const listed = entries(result.stdout);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toContain('r1  HQ-0001');
    expect(listed[0]).toContain('Title HQ-0001 of r1');
    expect(listed[1]).toContain('r2  HQ-0004');
    expect(listed[1]).toContain('Title HQ-0004 of r2');
    for (const id of ['HQ-0002', 'HQ-0003', 'HQ-0005']) expect(result.stdout).not.toContain(id);
    expect(shimCalls(world)).toContainEqual({ cwd: r1, command: 'question list' });
    expect(shimCalls(world).filter((call) => call.cwd !== r1)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-WORKTREE-ONCE
  it('WI-0200-10000000_TC-WORKTREE-ONCE counts a main checkout and its linked worktree as one repository named by the main checkout', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1');
    const r2 = await repository(world, 'r2');
    await ask(r1, { id: 'HQ-0001', of: 'r1' }, { id: 'HQ-0002', of: 'r1' });
    await ask(r2, { id: 'HQ-0003', of: 'r2' });
    // The directory name sorts before the main checkout's, so `repository list` reports the worktree first.
    const linked = join(world.base, 'a-linked');
    await git(r1, ['worktree', 'add', '--quiet', '-b', 'other', linked, 'master']);
    await register(world, [[linked, r1], r2]);

    const result = await run(world);

    expect(result.status, result.stderr).toBe(0);
    const listed = entries(result.stdout);
    expect(listed).toHaveLength(3);
    for (const id of ['HQ-0001', 'HQ-0002']) {
      const named = listed.filter((line) => line.includes(id));
      expect(named).toHaveLength(1);
      expect(named[0]).toContain(`r1  ${id}`);
    }
    expect(listed.filter((line) => line.includes('r2  HQ-0003'))).toHaveLength(1);
    expect(result.stdout).not.toContain('a-linked');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-UNREADABLE
  it('WI-0200-10000000_TC-UNREADABLE stops on an invalid registry, and names a repository it cannot read while listing the others', async () => {
    const world = await operatorWorld();
    await write(world.home, '.sdlc/registry.json', '{ not JSON');

    const invalid = await run(world);

    expect(invalid.status).toBe(1);
    expect(invalid.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(invalid.stderr).toContain('registry.json');
    expect(invalid.stdout).not.toContain('HQ-');

    const missing = join(world.base, 'gone');
    const r3 = await repository(world, 'r3', { bound: true });
    const r4 = await repository(world, 'r4');
    const r5 = await repository(world, 'r5');
    await ask(r3, { id: 'HQ-0003', of: 'r3' });
    await ask(r4, { id: 'HQ-0004', of: 'r4' });
    await write(r4, `${INBOX}/HQ-0009.json`, '{ not JSON');
    await commitAll(r4, 'an invalid entry');
    await ask(r5, { id: 'HQ-0005', of: 'r5' });
    await register(world, [missing, r3, r4, r5]);
    await rm(join(world.sdlcHome, 'bin', 'sdlc.mjs'));

    const result = await run(world);

    expect(result.status, result.stderr).toBe(0);
    const output = result.stdout.split('\n');
    expect(output.filter((line) => line.includes(missing) && line.includes('does not exist'))).toHaveLength(1);
    expect(output.filter((line) => line.startsWith('r3: ') && line.includes(join(world.sdlcHome, 'bin', 'sdlc.mjs')))).toHaveLength(1);
    expect(output.filter((line) => line.startsWith('r4: ') && line.includes(`${INBOX}/HQ-0009.json`))).toHaveLength(1);
    const listed = entries(result.stdout);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toContain('r4  HQ-0004');
    expect(listed[1]).toContain('r5  HQ-0005');
    expect(result.stdout).not.toContain('HQ-0003');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-GIT-ENVIRONMENT
  it('WI-0200-10000000_TC-GIT-ENVIRONMENT reads every repository when the environment names one Git repository', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1');
    const r2 = await repository(world, 'r2');
    await ask(r1, { id: 'HQ-0001', of: 'r1' });
    await ask(r2, { id: 'HQ-0002', of: 'r2' });
    await register(world, [r1, r2]);

    // What Git sets for a process it starts inside a repository, for example a hook of r1.
    const result = await run({ ...world, environment: { ...world.environment, GIT_DIR: join(r1, '.git') } });

    expect(result.status, result.stderr).toBe(0);
    const listed = entries(result.stdout);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toContain('r1  HQ-0001');
    expect(listed[1]).toContain('r2  HQ-0002');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-PRIORITY-ORDER
  it('WI-0200-10000000_TC-PRIORITY-ORDER shows one numbered list across repositories in priority, asked-at, repository and id order', async () => {
    const world = await operatorWorld();
    const alpha = await repository(world, 'alpha');
    const beta = await repository(world, 'beta');
    const time = '2026-12-01T12:00:00Z';
    await ask(
      alpha,
      { id: 'HQ-0001', priority: 'low', askedAt: '2026-11-01T00:00:00Z', of: 'alpha' },
      { id: 'HQ-0002', priority: 'urgent', askedAt: '2026-12-09T00:00:00Z', of: 'alpha' },
      { id: 'HQ-0003', priority: 'medium', askedAt: '2026-12-02T00:00:00Z', of: 'alpha' },
      { id: 'HQ-0009', priority: 'high', askedAt: time, workItemId: 'WI-0007', blocks: ['WI-0007', 'WI-0008'], of: 'alpha' },
    );
    await ask(beta, { id: 'HQ-0004', priority: 'medium', askedAt: '2026-12-03T00:00:00Z', of: 'beta' }, { id: 'HQ-0001', priority: 'high', askedAt: time, of: 'beta' });
    await register(world, [beta, alpha]);

    const result = await run(world);

    expect(result.status, result.stderr).toBe(0);
    const expected = (number: number, name: string, id: string, priority: string, workItem = '-', blocks = 'blocks nothing'): string =>
      `${number}. ${name}  ${id}  ${priority}  ${workItem}  ${blocks}\n   Title ${id} of ${name}`;
    expect(entries(result.stdout)).toEqual([
      expected(1, 'alpha', 'HQ-0002', 'urgent'),
      expected(2, 'alpha', 'HQ-0009', 'high', 'WI-0007', 'blocks WI-0007, WI-0008'),
      expected(3, 'beta', 'HQ-0001', 'high'),
      expected(4, 'alpha', 'HQ-0003', 'medium'),
      expected(5, 'beta', 'HQ-0004', 'medium'),
      expected(6, 'alpha', 'HQ-0001', 'low'),
    ]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-NO-OPEN-QUESTIONS
  it('WI-0200-10000000_TC-NO-OPEN-QUESTIONS prints No open questions. when no repository has an open question', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1');
    const r2 = await repository(world, 'r2');
    await ask(r2, { id: 'HQ-0001', state: 'answered' });
    await register(world, [r1, r2]);

    const result = await run(world);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n')).toContain('No open questions.');
    expect(entries(result.stdout)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-POLL-INTERVAL
  it('WI-0200-10000000_TC-POLL-INTERVAL polls again at the interval and on an empty line, numbers by the latest list, and quits on q', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1');
    await ask(r1, { id: 'HQ-0001', of: 'first' });
    await register(world, [r1]);
    const first = '1. r1  HQ-0001  medium  -  blocks nothing\n   Title HQ-0001 of first\n';

    const session = start(world, ['--interval', '1']);
    await session.waitFor((stdout) => stdout.includes(first));
    session.write('\n');
    await session.waitFor((stdout) => occurrences(stdout, first) === 2);
    await ask(r1, { id: 'HQ-0002', priority: 'urgent', of: 'second' });
    await session.waitFor((stdout) => stdout.includes('1. r1  HQ-0002  urgent  -  blocks nothing\n   Title HQ-0002 of second\n'));
    const before = session.stdout().length;
    session.write('1\n');
    await session.waitFor((stdout) => stdout.slice(before).includes('Text HQ-0002 of second.'));
    expect(session.stdout().slice(before)).not.toContain('Text HQ-0001 of first.');
    session.write('\nq\n');
    // Standard input stays open: only `q` can end the script.
    const result = await session.done;

    expect(result.status, result.stderr).toBe(0);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-INVALID-OPTIONS
  it('WI-0200-10000000_TC-INVALID-OPTIONS refuses an interval that is not a positive integer and an unknown option before reading any repository', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1', { bound: true });
    await ask(r1, { id: 'HQ-0001' });
    await register(world, [r1]);

    for (const args of [['--interval', '0'], ['--interval', 'abc'], ['--bogus']]) {
      const result = await run(world, '', args);

      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr.trimEnd().split('\n'), args.join(' ')).toHaveLength(1);
      expect(result.stderr.trim(), args.join(' ')).not.toBe('');
      expect(result.stdout, args.join(' ')).toBe('');
    }
    expect(shimCalls(world)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-ANSWER
  it('WI-0200-10000000_TC-ANSWER shows a selected question and records an option answer and a free-text answer in their own repositories', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1', { bound: true });
    const r2 = await repository(world, 'r2');
    await ask(r1, { id: 'HQ-0001', priority: 'urgent', of: 'r1' });
    await ask(r2, { id: 'HQ-0001', priority: 'low', allowOther: true, of: 'r2' });
    await register(world, [r1, r2]);
    const tips = [await tip(r1), await tip(r2)];
    // A line that begins with a hyphen is still the text of the answer, not an option of the command.
    const freeText = '- keep both, and merge later';

    const result = await run(world, `1\nB\n1\n${freeText}\ny\nq\n`);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Text HQ-0001 of r1.');
    expect(result.stdout).toContain('Text HQ-0001 of r2.');
    for (const [index, root] of [r1, r2].entries()) {
      expect(await git(root, ['rev-list', '--count', `${tips[index]}..master`])).toBe('1');
      expect(await git(root, ['diff', '--name-only', tips[index]!, 'master'])).toBe(`${INBOX}/HQ-0001.json`);
    }
    expect(await committedEntry(r1, 'HQ-0001')).toMatchObject({ state: 'answered', answer: { optionId: 'B' } });
    expect(await committedEntry(r2, 'HQ-0001')).toMatchObject({ state: 'answered', answer: { optionId: null, text: freeText } });
    expect(result.stdout).toContain('Answered HQ-0001 with B (');
    expect(result.stdout).toContain('Answered HQ-0001 with free text (');
    const afterSecond = result.stdout.slice(result.stdout.indexOf('Answered HQ-0001 with free text ('));
    expect(afterSecond.split('\n')).toContain('No open questions.');
    expect(entries(afterSecond)).toEqual([]);
    expect(shimCalls(world)).toContainEqual({ cwd: r1, command: 'question answer' });
    expect(shimCalls(world).filter((call) => call.cwd !== r1)).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-ANSWER-VERBATIM
  it('WI-0200-10000000_TC-ANSWER-VERBATIM records a free-text line that begins and ends with a quote as it was entered', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1');
    await ask(r1, { id: 'HQ-0001', allowOther: true, of: 'r1' });
    await register(world, [r1]);
    const freeText = '"yes" for the first, "no"';

    const result = await run(world, `1\n${freeText}\ny\nq\n`);

    expect(result.status, result.stderr).toBe(0);
    expect(await committedEntry(r1, 'HQ-0001')).toMatchObject({ state: 'answered', answer: { optionId: null, text: freeText } });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-ANSWER-REFUSED
  it('WI-0200-10000000_TC-ANSWER-REFUSED records nothing for a refused, unconfirmed or empty answer or an unknown number, and goes on', async () => {
    const world = await operatorWorld();
    const r1 = await repository(world, 'r1', { bound: true });
    const r2 = await repository(world, 'r2');
    await ask(r1, { id: 'HQ-0001', priority: 'urgent', of: 'r1' });
    await ask(r2, { id: 'HQ-0001', priority: 'low', allowOther: true, of: 'r2' });
    await register(world, [r1, r2]);
    const tips = [await tip(r1), await tip(r2)];

    const result = await run(world, '1\nrefused text\ny\n2\nunconfirmed text\nn\n2\n\n9\n\n1\nA\nq\n');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('allowOther is false');
    // The list printed after the refused free text still holds R1's question.
    const refused = result.stdout.slice(result.stdout.indexOf('Enter y to record'));
    expect(entries(refused)[0]).toContain('r1  HQ-0001');
    expect(result.stdout.split('\n').filter((line) => line.includes('no question 9'))).toHaveLength(1);
    expect(await git(r1, ['rev-list', '--count', `${tips[0]}..master`])).toBe('1');
    expect(await committedEntry(r1, 'HQ-0001')).toMatchObject({ state: 'answered', answer: { optionId: 'A', text: null } });
    expect(await tip(r2)).toBe(tips[1]);
    const last = result.stdout.slice(result.stdout.lastIndexOf('Open questions:'));
    expect(entries(last)).toHaveLength(1);
    expect(entries(last)[0]).toContain('r2  HQ-0001');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-DISPATCH-RELEASE
  it('WI-0200-10000000_TC-DISPATCH-RELEASE releases the work item a blocking question held once the script answers it with a continue option', async () => {
    const world = await operatorWorld();
    const root = await repository(world, 'held');
    await write(root, `${ITEMS}/WI-0001/work-item-request.md`, '---\ntitle: Held work\npriority: medium\n---\n\nDo the work.\n');
    await commitAll(root, 'a request');
    await register(world, [root]);
    const classified = async (): Promise<{ stage: string; reason?: string }> => {
      const report = await runNode([CLI, 'work-item', 'dispatch', 'agents', '--json'], root, world.environment);
      expect(report.status, report.stderr).toBe(0);
      const items = (JSON.parse(report.stdout) as { items: Array<{ workItemId: string; stage: string; reason?: string }> }).items;
      const item = items.find((candidate) => candidate.workItemId === 'WI-0001')!;
      return { stage: item.stage, reason: item.reason };
    };

    const before = await classified();
    await ask(root, { id: 'HQ-0001', workItemId: 'WI-0001', blocks: ['WI-0001'] });
    const held = await classified();
    expect(held.stage).toBe('blocked');
    expect(held.reason).toContain('waiting for the answer to HQ-0001');

    const result = await run(world, '1\nA\nq\n');

    expect(result.status, result.stderr).toBe(0);
    expect(await classified()).toEqual(before);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0200-10000000_TC-SKILL-DOCS
  it('WI-0200-10000000_TC-SKILL-DOCS documents the script in the human-questions inbox section of SKILL.md', async () => {
    const skill = readFileSync(join(sdlcCheckoutRoot, 'SKILL.md'), 'utf8');
    const from = skill.indexOf('\n### The human-questions inbox\n');
    expect(from).toBeGreaterThan(-1);
    const rest = skill.slice(from + 1);
    const end = rest.slice(1).search(/\n#{1,3} /u);
    const section = rest.slice(0, end === -1 ? rest.length : end + 1);

    for (const named of ['.claude/scripts/sdlc-questions.mjs', '--interval', 'bin/sdlc.mjs', 'sdlc question answer']) {
      expect(section).toContain(named);
    }
  });
});
