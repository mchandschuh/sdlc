import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { runDiscoveredCommands } from '../src/cli/command-runner.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryDirectories: string[] = [];
// WI-0209: time limit of the mutating commands, sized from the slowest duration of its listed test in full-suite runs that other
// full-suite runs overlap (at least 10 times that duration), the approach WI-0104 and WI-0106 use. The tests start many
// git and node processes, and a shared CPU stretches them several times over their unloaded duration.
const MUTATING_TEST_TIME_LIMIT_MS = 120_000;
/** A planned work-item v3 record that `work-item start` can start; below WI-0099 so `work-item new` still allocates WI-0100. */
const STARTABLE_WORK_ITEM = 'WI-0098';

interface SyntheticCall {
  readonly command: string;
  readonly name: unknown;
}

declare global {
  // Handlers of the synthetic command modules record their invocations here.
  var __wi0058SyntheticCalls: SyntheticCall[] | undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.__wi0058SyntheticCalls = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run the CLI with captured console output, optionally from a working directory. */
async function run(args: readonly string[], cwd?: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    if (cwd) process.chdir(cwd);
    const code = await main(args);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

/** FIX-MUTATION-REPO: a repository in which every mutating command really mutates. */
async function mutationRepository(): Promise<string> {
  const root = await temporaryDirectory('sdlc-parse-failure-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.name', 'parse failure tests']);
  await git(root, ['config', 'user.email', 'parse-failure-tests@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await writeFile(join(root, '.gitignore'), 'ignored.log\n');
  await writeFile(join(root, 'ignored.log'), 'ignored\n');
  const workItem = join(root, '.docs', 'work-items', 'WI-0099');
  await mkdir(join(workItem, 'steps'), { recursive: true });
  await writeFile(join(workItem, 'work-item.json'), `${JSON.stringify({
    workItemId: 'WI-0099',
    ref: 'WI-0099|10000000#work-item/WI-0099',
    stepsPath: '.docs/work-items/WI-0099/steps/',
    context: { mergeTarget: { branch: 'master' }, branch: { name: 'WI-0099-fixture', created: false } },
  }, null, 2)}\n`);
  await writeFile(join(workItem, 'steps', 'WI-0099-10000000-task.yaml'), [
    'taskUid: WI-0099-10000000',
    'references:',
    '  - "WI-0099|10000000#result/R-001"',
    '  - "#objective/OBJ-001"',
    '',
  ].join('\n'));
  const startable = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete startable.dependsOn;
  startable.workItemId = STARTABLE_WORK_ITEM;
  startable.status = 'planned';
  startable.repository = { root, authority: 'local' };
  startable.context.mergeTarget = { branch: 'master' };
  startable.context.branch = { name: `${STARTABLE_WORK_ITEM}-fixture`, created: false, rationale: 'Fixture context branch.' };
  startable.stepsPath = `.docs/work-items/${STARTABLE_WORK_ITEM}/steps/`;
  await mkdir(join(root, '.docs', 'work-items', STARTABLE_WORK_ITEM), { recursive: true });
  await writeFile(join(root, '.docs', 'work-items', STARTABLE_WORK_ITEM, 'work-item.json'), `${JSON.stringify(startable, null, 2)}\n`);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

async function fileHashes(root: string, directory = root): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git' && directory === root) continue;
      Object.assign(hashes, await fileHashes(root, path));
    } else if (entry.isFile()) {
      hashes[relative(root, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  }
  return Object.fromEntries(Object.entries(hashes).sort(([left], [right]) => left.localeCompare(right)));
}

/** FIX-STATE-SNAPSHOT: master, HEAD, every ref, status including ignored files, and every file's bytes. */
async function snapshot(root: string): Promise<unknown> {
  return {
    master: (await git(root, ['rev-parse', 'refs/heads/master'])).trim(),
    head: (await git(root, ['symbolic-ref', 'HEAD'])).trim(),
    refs: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    status: await git(root, ['status', '--porcelain', '--ignored']),
    files: await fileHashes(root),
  };
}

const SYNTHETIC_COMMANDS = {
  'solo.command.js': 'solo',
  'alpha/run.command.js': 'alpha run',
  'beta/one-two.command.js': 'beta one two',
} as const;

/** FIX-SYNTHETIC-COMMANDS: one command per runner registration path, each recording its invocations. */
async function syntheticCommands(returnCodes: Readonly<Record<string, number>> = {}): Promise<{ readonly entry: string; readonly root: string }> {
  const root = await temporaryDirectory('sdlc-synthetic-commands-');
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  for (const [file, command] of Object.entries(SYNTHETIC_COMMANDS)) {
    const path = join(root, 'commands', file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, [
      'export default () => ({',
      `  command: ${JSON.stringify(command)},`,
      "  describe: 'synthetic command',",
      "  builder: (argv) => argv.option('name', { type: 'string', demandOption: true }).option('mode', { type: 'string', choices: ['a', 'b'] }),",
      '  handler: (argv) => {',
      `    (globalThis.__wi0058SyntheticCalls ??= []).push({ command: ${JSON.stringify(command)}, name: argv.name });`,
      `    return ${returnCodes[command] ?? 0};`,
      '  },',
      '});',
      '',
    ].join('\n'));
  }
  return { entry: pathToFileURL(join(root, 'entry.js')).href, root };
}

async function runSynthetic(fixture: { readonly entry: string; readonly root: string }, args: readonly string[]): Promise<RunResult & { readonly calls: readonly SyntheticCall[] }> {
  globalThis.__wi0058SyntheticCalls = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    const code = await runDiscoveredCommands(args, fixture.entry, fixture.root, '0.0.0-test') ?? 0;
    return { code, stdout, stderr, calls: [...globalThis.__wi0058SyntheticCalls] };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const SHAPES: ReadonlyArray<readonly [string, readonly string[], number]> = [
  ['root command', ['solo'], 1],
  ['flat group child', ['alpha', 'run'], 1],
  ['nested group node', ['beta', 'one', 'two'], 1],
];

describe('runner handler registration paths', () => {
  // SDLC-TEST-CASE: WI-0058-10000000_TC-RUNNER-SHAPES-REJECT
  it.each(SHAPES)('WI-0058-10000000_TC-RUNNER-SHAPES-REJECT skips the %s handler after every parse failure', async (_shape, command, failureCode) => {
    const fixture = await syntheticCommands();
    const failures: ReadonlyArray<readonly [readonly string[], RegExp]> = [
      [['--name', 'n', '--bogus'], /^Unknown (?:option: --bogus|argument: bogus)$/u],
      [['--name', 'n', 'extra'], /^Unknown (?:option|argument): extra$/u],
      [[], /^Missing required argument: name$/u],
      [['--name', 'n', '--mode', 'z'], /^Invalid values:\n {2}Argument: mode, Given: "z", Choices: "a", "b"$/u],
    ];
    for (const [suffix, message] of failures) {
      const result = await runSynthetic(fixture, [...command, ...suffix]);
      expect(result.calls).toEqual([]);
      expect(result.code).toBe(failureCode);
      expect(result.stderr).toHaveLength(1);
      expect(result.stderr[0]).toMatch(message);
      expect(result.stdout).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-RUNNER-SHAPES-VALID
  it.each(SHAPES)('WI-0058-10000000_TC-RUNNER-SHAPES-VALID runs the %s handler exactly once for valid input', async (_shape, command) => {
    const commandPath = Object.values(SYNTHETIC_COMMANDS).find((path) => path.split(' ')[0] === command[0])!;
    const fixture = await syntheticCommands({ [commandPath]: 3 });
    for (const suffix of [['--name', 'n'], ['--name', 'n', '--mode', 'a']]) {
      const result = await runSynthetic(fixture, [...command, ...suffix]);
      expect(result.calls).toEqual([{ command: commandPath, name: 'n' }]);
      expect(result.code).toBe(3);
      expect(result.stderr).toEqual([]);
    }
    const zeroFixture = await syntheticCommands();
    const zero = await runSynthetic(zeroFixture, [...command, '--name', 'n']);
    expect(zero.calls).toHaveLength(1);
    expect(zero.code).toBe(0);
  });
});

const MUTATING_UNKNOWN_OPTION: ReadonlyArray<readonly string[]> = [
  ['work-item', 'new', '--title', 't', '--bogus'],
  ['work-item', 'start', '--work-item', STARTABLE_WORK_ITEM, '--bogus'],
  ['ref', 'migrate-task-local-up', '--work-item', 'WI-0099', '--bogus'],
  ['ref', 'migrate-task-local-up', '--path', '.docs', '--bogus'],
  ['ref', 'migrate-work-item-up', '--work-item', 'WI-0099', '--bogus'],
];

const MUTATING_EXTRA_POSITIONAL: ReadonlyArray<readonly string[]> = [
  ['work-item', 'new', '--title', 't', 'extra'],
  ['work-item', 'start', '--work-item', STARTABLE_WORK_ITEM, 'extra'],
  ['ref', 'migrate-task-local-up', '--path', '.docs', 'extra'],
  ['ref', 'migrate-work-item-up', '--work-item', 'WI-0099', 'extra'],
];

describe('mutating commands', { timeout: MUTATING_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0058-10000000_TC-NEW-REPORTED-REPRO
  it('WI-0058-10000000_TC-NEW-REPORTED-REPRO rejects work-item new --title x --bogus without committing', async () => {
    const root = await mutationRepository();
    const before = await snapshot(root);

    const result = await run(['work-item', 'new', '--title', 'x', '--bogus'], root);

    expect(result).toEqual({ code: 1, stdout: [], stderr: ['Unknown option: --bogus'] });
    expect(await snapshot(root)).toEqual(before);
    expect((await readdir(join(root, '.docs', 'work-items'))).sort()).toEqual([STARTABLE_WORK_ITEM, 'WI-0099']);
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-MUTATING-UNKNOWN-OPTION
  it.each(MUTATING_UNKNOWN_OPTION.map((args) => [args.join(' '), args] as const))(
    'WI-0058-10000000_TC-MUTATING-UNKNOWN-OPTION rejects %s without mutation',
    async (_name, args) => {
      const root = await mutationRepository();
      const before = await snapshot(root);

      const result = await run(args, root);

      expect(result).toEqual({ code: 1, stdout: [], stderr: ['Unknown option: --bogus'] });
      expect(await snapshot(root)).toEqual(before);
    },
  );

  // SDLC-TEST-CASE: WI-0058-10000000_TC-MUTATING-EXTRA-POSITIONAL
  it.each(MUTATING_EXTRA_POSITIONAL.map((args) => [args.join(' '), args] as const))(
    'WI-0058-10000000_TC-MUTATING-EXTRA-POSITIONAL rejects %s without mutation',
    async (_name, args) => {
      const root = await mutationRepository();
      const before = await snapshot(root);

      const result = await run(args, root);

      expect(result).toEqual({ code: 1, stdout: [], stderr: ['Unknown option: extra'] });
      expect(await snapshot(root)).toEqual(before);
    },
  );

  // SDLC-TEST-CASE: WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL
  it('WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token', async () => {
    const created = await mutationRepository();
    const masterBefore = (await git(created, ['rev-parse', 'master'])).trim();
    expect((await run(['work-item', 'new', '--title', 't', '--authored-by', 'cli-parse-failure-tests', '--from-repository', 'fixture-repository'], created)).code).toBe(0);
    expect((await git(created, ['rev-parse', 'master'])).trim()).not.toBe(masterBefore);
    expect((await git(created, ['log', '-1', '--format=%s', 'master'])).trim()).toBe('WI-0100: request: t');

    const started = await mutationRepository();
    const worktree = `${started}-${STARTABLE_WORK_ITEM}-fixture`;
    temporaryDirectories.push(worktree);
    const startedBefore = (await git(started, ['rev-parse', 'master'])).trim();
    expect((await run(['work-item', 'start', '--work-item', STARTABLE_WORK_ITEM], started)).code).toBe(0);
    expect((await git(started, ['symbolic-ref', '--short', 'HEAD'])).trim()).toBe('master');
    const startCommit = (await git(started, ['rev-parse', 'master'])).trim();
    expect((await git(started, ['rev-parse', 'master^'])).trim()).toBe(startedBefore);
    expect((await git(started, ['log', '-1', '--format=%s', 'master'])).trim()).toBe(`${STARTABLE_WORK_ITEM}: chore(work-item): start processing branch`);
    expect((await git(started, ['rev-parse', `refs/heads/${STARTABLE_WORK_ITEM}-fixture`])).trim()).toBe(startCommit);
    expect(await git(started, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${worktree}\nHEAD ${startCommit}\nbranch refs/heads/${STARTABLE_WORK_ITEM}-fixture`);

    for (const args of [
      ['ref', 'migrate-task-local-up', '--work-item', 'WI-0099'],
      ['ref', 'migrate-task-local-up', '--path', '.docs'],
      ['ref', 'migrate-work-item-up', '--work-item', 'WI-0099'],
    ]) {
      const migrated = await mutationRepository();
      const before = await snapshot(migrated) as { files: Record<string, string>; master: string };
      expect((await run(args, migrated)).code).toBe(0);
      const after = await snapshot(migrated) as { files: Record<string, string>; master: string };
      expect(after.master).toBe(before.master);
      expect(after.files).not.toEqual(before.files);
      expect(await git(migrated, ['status', '--porcelain'])).not.toBe('');
    }
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-NEW-MISSING-AND-EMPTY-TITLE
  it('WI-0058-10000000_TC-NEW-MISSING-AND-EMPTY-TITLE rejects a missing or empty title without mutation', async () => {
    const root = await mutationRepository();
    const before = await snapshot(root);
    const usage = 'Usage: sdlc work-item new (--title <title> --authored-by <author> --from-repository <repository> | --file <file-path>)\n       [--request <request | file path>] [--priority <priority>] [--depends-on <work-item-id>]...\n       [--message-line <text>]... [--override <pointer>=<json>]... [--repository-root <path>] [--json]';

    expect(await run(['work-item', 'new'], root)).toEqual({ code: 1, stdout: [], stderr: ['Missing required argument: title'] });
    expect(await run(['work-item', 'new', '--title'], root)).toEqual({ code: 1, stdout: [], stderr: [usage] });
    expect(await run(['work-item', 'new', '--title', '   '], root)).toEqual({ code: 1, stdout: [], stderr: [usage] });
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-DUPLICATE-OPTIONS
  it('WI-0058-10000000_TC-DUPLICATE-OPTIONS rejects duplicated single-valued options without mutation', async () => {
    const root = await mutationRepository();
    const before = await snapshot(root);
    const cases: ReadonlyArray<readonly [readonly string[], string]> = [
      [['work-item', 'new', '--title', 'a', '--title', 'b'], 'Duplicate --title option.'],
      [['work-item', 'new', '--title', 'a', '--request', 'r', '--request', 's'], 'Duplicate --request option.'],
      [['work-item', 'start', '--work-item', STARTABLE_WORK_ITEM, '--work-item', STARTABLE_WORK_ITEM], 'Duplicate --work-item option.'],
      [['ref', 'migrate-task-local-up', '--path', '.docs', '--path', '.docs'], 'Duplicate --path option.'],
      [['ref', 'migrate-work-item-up', '--work-item', 'WI-0099', '--work-item', 'WI-0099'], 'Duplicate --work-item option.'],
    ];
    for (const [args, message] of cases) {
      expect(await run(args, root)).toEqual({ code: 1, stdout: [], stderr: [message] });
    }
    expect(await snapshot(root)).toEqual(before);
  });
});

describe('read-only commands', () => {
  // SDLC-TEST-CASE: WI-0058-10000000_TC-READ-ONLY-PARSE-FAILURES
  it('WI-0058-10000000_TC-READ-ONLY-PARSE-FAILURES prints only the parse error', async () => {
    const root = await mutationRepository();
    const before = await snapshot(root);
    const cases: ReadonlyArray<readonly [readonly string[], string]> = [
      [['work-item', 'list', '--bogus'], '--bogus'],
      [['work-item', 'next', 'extra'], 'extra'],
      [['work-item', 'validate', '--work-item', 'WI-0099', '--bogus'], '--bogus'],
      [['task', 'list', '--work-item', 'WI-0099', 'extra'], 'extra'],
      [['ref', 'validate', '--ref', 'WI-0099', '--bogus'], '--bogus'],
      [['stat', '--path', 'README.md', '--bogus'], '--bogus'],
      [['repository', 'info', '--path', 'README.md', '--bogus'], '--bogus'],
    ];
    for (const [args, token] of cases) {
      expect(await run(args, root)).toEqual({ code: 1, stdout: [], stderr: [`Unknown option: ${token}`] });
    }
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-READ-ONLY-VALID
  it('WI-0058-10000000_TC-READ-ONLY-VALID keeps valid read-only output and baseline exit codes', async () => {
    const root = await mutationRepository();
    const cases: ReadonlyArray<readonly [readonly string[], number, string]> = [
      [['work-item', 'list', '--json'], 1, 'https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1'],
      [['work-item', 'next', '--json'], 1, 'https://schemas.handschuh.dev/sdlc/'],
      [['work-item', 'validate', '--work-item', 'WI-0099', '--json'], 1, 'https://schemas.handschuh.dev/sdlc/work-item-validation/'],
      [['task', 'list', '--work-item', 'WI-0099', '--json'], 1, 'sdlc-task-list/v1'],
      [['ref', 'validate', '--ref', 'WI-0099'], 0, 'https://schemas.handschuh.dev/sdlc/ref/validation/v1'],
      [['stat', '--path', 'README.md', '--json'], 0, 'sdlc/stat/v1'],
      [['repository', 'info', '--path', 'README.md', '--json'], 0, 'https://schemas.handschuh.dev/sdlc/'],
    ];
    for (const [args, code, schema] of cases) {
      const result = await run(args, root);
      expect(result.code).toBe(code);
      const report = JSON.parse(result.stdout.join('\n')) as Record<string, unknown>;
      expect(String(report.schema)).toContain(schema);
      if (args[0] === 'ref') expect(report.valid).toBe(true);
      if (args[0] === 'stat') expect(report.repositoryPath).toBe('README.md');
      if (args[0] === 'repository') expect(JSON.stringify(report)).toContain(root);
    }
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-HANDLER-VALUE-REJECTIONS
  it('WI-0058-10000000_TC-HANDLER-VALUE-REJECTIONS keeps handler-level value rejections', async () => {
    const root = await mutationRepository();
    for (const depth of ['abc', '0']) {
      expect(await run(['ref', 'resolve', '--ref', 'WI-0099', '--depth', depth], root))
        .toEqual({ code: 1, stdout: [], stderr: ['--depth requires a positive integer.'] });
    }
  });
});

describe('exit codes, unknown subcommands, help, and version', () => {
  // SDLC-TEST-CASE: WI-0058-10000000_TC-UNKNOWN-SUBCOMMANDS
  it('WI-0058-10000000_TC-UNKNOWN-SUBCOMMANDS rejects unknown subcommands without running a handler', async () => {
    const root = await mutationRepository();
    const before = await snapshot(root);
    for (const args of [['work-item', 'bogus-sub', '--title', 'q'], ['task', 'bogus'], ['ref', 'bogus']]) {
      const result = await run(args, root);
      expect(result.code).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.at(-1)).toBe('Run "sdlc --help" to see available options.');
    }
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-EXIT-CODES-UNCHANGED
  it('WI-0058-10000000_TC-EXIT-CODES-UNCHANGED preserves every baseline exit code and first error line', async () => {
    const root = await mutationRepository();
    // Baseline recorded on 909e504 before the runner change.
    const baseline: ReadonlyArray<readonly [readonly string[], number, string]> = [
      [['work-item', 'new', '--title', 'x', '--bogus'], 1, 'Unknown option: --bogus'],
      [['stat', 'extra'], 1, 'Unknown option: extra'],
      [['task', 'list', 'WI-0001'], 1, 'Unknown option: WI-0001'],
      [['--bogus'], 2, 'Unknown option: --bogus'],
      [['work-item', '--bogus'], 2, 'Unknown option: --bogus'],
      [['work-item', 'bogus-sub'], 2, 'Unknown option: bogus-sub'],
      [['task', 'bogus'], 2, 'Unknown option: bogus'],
      [['hook', 'bogus'], 2, 'Unknown option: bogus'],
      [['hook', 'precommit', '--bogus'], 2, 'Unknown option: --bogus'],
      [['hook', 'precommit', 'testCase', '--bogus'], 2, 'Unknown option: --bogus'],
    ];
    for (const [args, code, firstLine] of baseline) {
      const result = await run(args, root);
      expect([args.join(' '), result.code, result.stderr[0]]).toEqual([args.join(' '), code, firstLine]);
    }
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-HELP-AND-VERSION
  it('WI-0058-10000000_TC-HELP-AND-VERSION keeps help and version working without running a handler', async () => {
    const root = await mutationRepository();
    const before = await snapshot(root);
    const { version } = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as { version: string };

    for (const args of [[], ['--help'], ['-h']]) {
      const result = await run(args, root);
      expect(result.code).toBe(0);
      expect(result.stdout[0]).toBe('Usage: sdlc <command> [options]');
    }
    for (const args of [['work-item', 'new', '--help'], ['work-item', 'new', '--title', 'x', '--help']]) {
      const result = await run(args, root);
      expect(result.code).toBe(0);
      expect(result.stdout.join('\n')).toContain('Usage: sdlc work-item new (--title <title> --authored-by <author> --from-repository <repository>');
    }
    const listHelp = await run(['work-item', 'list', '--help', '--bogus'], root);
    expect(listHelp.code).toBe(0);
    expect(listHelp.stdout.join('\n')).toContain('Usage: sdlc work-item list');
    for (const args of [['--version'], ['-v'], ['work-item', 'new', '--title', 'x', '--version']]) {
      expect(await run(args, root)).toEqual({ code: 0, stdout: [version], stderr: [] });
    }
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0058-10000000_TC-QUALITY-GATES
  it('WI-0058-10000000_TC-QUALITY-GATES leaves the existing regression test files untouched by WI-0058 commits', async () => {
    const protectedFiles = ['tests/cli.test.ts', 'tests/work-item-new.test.ts', 'tests/hook-precommit-test-case.test.ts'];
    const subjects = await git(repositoryRoot, ['log', '--no-merges', '--format=%s', 'HEAD', '--', ...protectedFiles]);
    expect(subjects.split('\n').filter((subject) => subject.startsWith('WI-0058:'))).toEqual([]);
  });
});
