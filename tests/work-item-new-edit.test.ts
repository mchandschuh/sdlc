import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { formatRequestDocument } from '../src/core/work-item-request.js';
import { Git } from '../src/git/index.js';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];
// WI-0209: time limit of the work-item new edit tests, sized from the slowest duration of its listed test in full-suite runs that other
// full-suite runs overlap (at least 10 times that duration), the approach WI-0104 and WI-0106 use. The tests start many
// git and node processes, and a shared CPU stretches them several times over their unloaded duration.
const NEW_EDIT_TEST_TIME_LIMIT_MS = 120_000;
const EDIT_SCHEMA = 'sdlc-cli-work-item-new-edit/v1/sdlc-cli-work-item-new-edit.schema.json';
const EDIT_USAGE = 'Usage: sdlc work-item new edit --work-item <id> [--title <title>] [--request <request | file path>]\n       [--add-dependency <work-item-id>]... [--remove-dependency <work-item-id>]... [--repository-root <path>] [--json]';
const NEW_USAGE = 'Usage: sdlc work-item new (--title <title> --authored-by <author> --from-repository <repository> | --file <file-path>)';
/** The origin options `work-item new` requires (WI-0150). */
const ORIGIN = ['--authored-by', 'work-item-new-edit-tests', '--from-repository', 'fixture-repository'] as const;
const REQUEST_WI_0001 = '.docs/work-items/WI-0001/work-item-request.md';
const FRONT_MATTER_WI_0010 = '---\ntitle: Old title\npriority: high\n---\n\nBody line\n';
const FRONT_MATTER_WI_0011 = "---\npriority: urgent # set at intake\ntitle: 'Quoted: old'\n---\n\nKept body\n";
const BROKEN_REQUESTS: Readonly<Record<string, string>> = {
  'WI-0020': '---\ntitle: Unclosed\npriority: high\n\nBody\n',
  'WI-0021': '---\ntitle: Extra key\npriority: high\nowner: someone\n---\n\nBody\n',
  'WI-0022': '---\ntitle: Bad priority\npriority: critical\n---\n\nBody\n',
  'WI-0023': '---\ntitle: ""\npriority: high\n---\n\nBody\n',
};

interface EditReport {
  readonly schema: string;
  readonly workItemId: string;
  readonly requestPath: string;
  readonly changed: boolean;
  readonly fields: readonly string[];
  readonly commit: string | null;
  readonly message: string | null;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

interface RepositoryState {
  readonly master: string;
  readonly directories: string;
  readonly status: string;
  readonly index: string;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

/** Run Git and return its untrimmed standard output. */
async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function masterSha(repositoryRoot: string): Promise<string> {
  return (await git(repositoryRoot, ['rev-parse', 'master'])).trim();
}

async function masterRequest(repositoryRoot: string, workItemId = 'WI-0001'): Promise<string> {
  return git(repositoryRoot, ['show', `master:.docs/work-items/${workItemId}/work-item-request.md`]);
}

async function repositoryState(repositoryRoot: string): Promise<RepositoryState> {
  return {
    master: await masterSha(repositoryRoot),
    directories: await git(repositoryRoot, ['ls-tree', '-d', '--name-only', 'master', '.docs/work-items/']),
    status: await git(repositoryRoot, ['status', '--porcelain', '--ignored']),
    index: await git(repositoryRoot, ['ls-files', '-s']),
  };
}

/** The bytes of a working-tree path, or null when it is absent. */
async function pathBytes(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Run the CLI with captured console output from `cwd`. */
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

async function edit(repositoryRoot: string, options: readonly string[]): Promise<RunResult> {
  return run(['work-item', 'new', 'edit', ...options, '--repository-root', repositoryRoot], repositoryRoot);
}

async function writeRequest(repositoryRoot: string, workItemId: string, content: string): Promise<void> {
  await mkdir(join(repositoryRoot, '.docs', 'work-items', workItemId), { recursive: true });
  await writeFile(join(repositoryRoot, '.docs', 'work-items', workItemId, 'work-item-request.md'), content);
}

/**
 * FIX-EDIT-REPO: a master repository with request-only WI-0001 and WI-0004, qualified WI-0002,
 * and WI-0003 whose request has no heading title line.
 */
async function createEditFixture(): Promise<string> {
  const repositoryRoot = await temporaryDirectory('sdlc-work-item-new-edit-');
  await Git.createRepository({ path: repositoryRoot, initialBranch: 'master' });
  await git(repositoryRoot, ['config', 'user.email', 'work-item-new-edit-tests@example.invalid']);
  await git(repositoryRoot, ['config', 'user.name', 'work-item new edit tests']);
  await git(repositoryRoot, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(repositoryRoot, 'README.md'), 'fixture\n');
  await writeRequest(repositoryRoot, 'WI-0001', '# Old title\n\nBody line\n');
  await writeRequest(repositoryRoot, 'WI-0002', '# Qualified title\n\nQualified body\n');
  await writeFile(
    join(repositoryRoot, '.docs', 'work-items', 'WI-0002', 'work-item.json'),
    JSON.stringify({ workItemId: 'WI-0002', status: 'planned', title: 'Qualified title' }),
  );
  await writeRequest(repositoryRoot, 'WI-0003', 'Not a heading\n\nBody\n');
  await writeRequest(repositoryRoot, 'WI-0004', '# Kept title\n\nOld body\n');
  await git(repositoryRoot, ['add', '--', '.']);
  await git(repositoryRoot, ['commit', '--quiet', '-m', 'fixture']);
  return repositoryRoot;
}

/**
 * FIX-FRONT-MATTER-REPO: FIX-EDIT-REPO plus front-matter requests WI-0010 (title first, priority
 * high), WI-0011 (priority first with a comment, a quoted title), and WI-0012 (priority low), and
 * requests that break the request document rule: WI-0020 (unclosed front matter), WI-0021 (an
 * extra key), WI-0022 (a priority outside the list), and WI-0023 (an empty title).
 */
async function createFrontMatterFixture(): Promise<string> {
  const repositoryRoot = await createEditFixture();
  await writeRequest(repositoryRoot, 'WI-0010', FRONT_MATTER_WI_0010);
  await writeRequest(repositoryRoot, 'WI-0011', FRONT_MATTER_WI_0011);
  await writeRequest(repositoryRoot, 'WI-0012', '---\ntitle: Kept title\npriority: low\n---\n\nOld body\n');
  for (const [workItemId, content] of Object.entries(BROKEN_REQUESTS)) await writeRequest(repositoryRoot, workItemId, content);
  await git(repositoryRoot, ['add', '--', '.']);
  await git(repositoryRoot, ['commit', '--quiet', '-m', 'front-matter fixture']);
  return repositoryRoot;
}

/** FIX-BRANCH-CHECKOUT: FIX-EDIT-REPO switched to branch `work`, with an optional committed variant. */
async function createBranchFixture(variant?: (repositoryRoot: string) => Promise<void>): Promise<string> {
  const repositoryRoot = await createEditFixture();
  await git(repositoryRoot, ['switch', '--quiet', '-c', 'work']);
  if (variant) {
    await variant(repositoryRoot);
    await git(repositoryRoot, ['add', '-A', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'branch variant']);
  }
  return repositoryRoot;
}

/** FIX-REQUEST-FILES: a regular request file and a directory outside the repository. */
async function createRequestFiles(): Promise<{ readonly file: string; readonly directory: string }> {
  const root = await temporaryDirectory('sdlc-work-item-new-edit-requests-');
  const file = join(root, 'body.md');
  const directory = join(root, 'not-a-file');
  await writeFile(file, 'Line one\n\nLine two\n');
  await mkdir(directory);
  return { file, directory };
}

/** Run `callback` with environment overrides; `undefined` removes a variable. */
async function withEnvironment<T>(overrides: Readonly<Record<string, string | undefined>>, callback: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  const apply = (values: Readonly<Record<string, string | undefined>>): void => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  try {
    apply(overrides);
    return await callback();
  } finally {
    apply(previous);
  }
}

/** FIX-NO-IDENTITY: remove every source of a Git identity for the repository. */
async function withoutResolvableIdentity(repositoryRoot: string): Promise<Record<string, string | undefined>> {
  await git(repositoryRoot, ['config', '--unset', 'user.name']);
  await git(repositoryRoot, ['config', '--unset', 'user.email']);
  await git(repositoryRoot, ['config', 'user.useConfigOnly', 'true']);
  const home = await temporaryDirectory('sdlc-work-item-new-edit-home-');
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: undefined,
    GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_NAME: undefined,
    GIT_COMMITTER_EMAIL: undefined,
  };
}

function expectOneLine(result: RunResult, code = 1): string {
  expect(result.code).toBe(code);
  expect(result.stderr).toHaveLength(1);
  expect(result.stderr[0]).not.toMatch(/[\r\n]/u);
  return result.stderr[0]!;
}

describe('work-item new edit', { timeout: NEW_EDIT_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0051-10000000_TC-HELP-USAGE
  it('WI-0051-10000000_TC-HELP-USAGE exposes the nested edit usage and keeps the new usage', async () => {
    const repositoryRoot = await createEditFixture();

    const editHelp = await run(['work-item', 'new', 'edit', '--help'], repositoryRoot);
    expect(editHelp.code).toBe(0);
    expect(editHelp.stdout.join('\n')).toContain(EDIT_USAGE);

    const newHelp = await run(['work-item', 'new', '--help'], repositoryRoot);
    expect(newHelp.code).toBe(0);
    expect(newHelp.stdout.join('\n')).toMatch(/^\s+sdlc work-item new edit\s+\S/mu);
    expect(newHelp.stdout.join('\n')).toContain(NEW_USAGE);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-PARENT-TITLE-OPTIONAL
  it('WI-0051-10000000_TC-PARENT-TITLE-OPTIONAL edits without --title while work-item new still requires it', async () => {
    const repositoryRoot = await createEditFixture();

    const edited = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--request', 'Only body', '--json']);
    expect(edited.code).toBe(0);
    expect(await masterRequest(repositoryRoot)).toBe('# Old title\n\nOnly body');

    const before = await masterSha(repositoryRoot);
    const missingTitle = await run(['work-item', 'new', '--repository-root', repositoryRoot], repositoryRoot);
    expect(missingTitle.code).toBe(1);
    expect(missingTitle.stderr.join('\n')).toMatch(/title|Usage/u);
    expect(await masterSha(repositoryRoot)).toBe(before);

    const created = await run(['work-item', 'new', '--title', 'Created', ...ORIGIN, '--repository-root', repositoryRoot, '--json'], repositoryRoot);
    expect(created.code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0005')).toMatch(/^---\ntitle: Created\n/u);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-PARSE-FAILURE-NO-MUTATION
  it('WI-0051-10000000_TC-PARSE-FAILURE-NO-MUTATION does not run the edit after a parse failure', async () => {
    for (const repositoryRoot of [await createBranchFixture(), await createEditFixture()]) {
      const before = await repositoryState(repositoryRoot);
      for (const options of [
        ['--work-item', 'WI-0001', '--title', 'Bogus', '--bogus'],
        ['--title', 'Missing id'],
        // `--priority` belongs to `work-item new` only; the nested edit must not inherit it.
        ['--work-item', 'WI-0001', '--title', 'Inherited', '--priority', 'high'],
      ]) {
        const result = await edit(repositoryRoot, options);
        expect(result.code).not.toBe(0);
        expect(result.stderr.length).toBeGreaterThan(0);
        expect(await repositoryState(repositoryRoot)).toEqual(before);
      }
      expect(await masterRequest(repositoryRoot)).toBe('# Old title\n\nBody line\n');
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-MALFORMED-WORK-ITEM
  it('WI-0051-10000000_TC-MALFORMED-WORK-ITEM rejects malformed and repeated --work-item values', async () => {
    const repositoryRoot = await createEditFixture();
    const before = await repositoryState(repositoryRoot);
    for (const workItem of [
      ['--work-item', 'wi-0001'],
      ['--work-item', '../WI-0001'],
      ['--work-item', 'WI-0001/x'],
      ['--work-item', 'WI-0001', '--work-item', 'WI-0003'],
    ]) {
      const line = expectOneLine(await edit(repositoryRoot, [...workItem, '--title', 'T']));
      expect(line).toContain('--work-item');
      expect(await repositoryState(repositoryRoot)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-UNKNOWN-WORK-ITEM
  it('WI-0051-10000000_TC-UNKNOWN-WORK-ITEM rejects a work item without a request on master', async () => {
    const masterRoot = await createEditFixture();
    const masterBefore = await repositoryState(masterRoot);
    const missing = expectOneLine(await edit(masterRoot, ['--work-item', 'WI-0099', '--title', 'T']));
    expect(missing).toContain('WI-0099');
    expect(missing).toContain('master');
    expect(await repositoryState(masterRoot)).toEqual(masterBefore);

    const branchRoot = await createBranchFixture((root) => writeRequest(root, 'WI-0007', '# Branch only\n\nBranch body\n'));
    const branchBefore = await repositoryState(branchRoot);
    const branchOnly = expectOneLine(await edit(branchRoot, ['--work-item', 'WI-0007', '--title', 'T']));
    expect(branchOnly).toContain('WI-0007');
    expect(branchOnly).toContain('master');
    expect(await repositoryState(branchRoot)).toEqual(branchBefore);
    expect(await pathBytes(join(branchRoot, '.docs/work-items/WI-0007/work-item-request.md'))).toBe('# Branch only\n\nBranch body\n');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-QUALIFIED-REFUSED
  it('WI-0051-10000000_TC-QUALIFIED-REFUSED refuses a work item qualified on master and edits one qualified only on a branch', async () => {
    const masterRoot = await createEditFixture();
    const before = await repositoryState(masterRoot);
    const refused = expectOneLine(await edit(masterRoot, ['--work-item', 'WI-0002', '--title', 'New title']));
    expect(refused).toContain('WI-0002');
    expect(refused).toContain('qualified');
    expect(await repositoryState(masterRoot)).toEqual(before);
    expect(await masterRequest(masterRoot, 'WI-0002')).toBe('# Qualified title\n\nQualified body\n');

    const branchRoot = await createBranchFixture((root) => writeFile(
      join(root, '.docs', 'work-items', 'WI-0001', 'work-item.json'),
      JSON.stringify({ workItemId: 'WI-0001', status: 'planned', title: 'Old title' }),
    ));
    const edited = await edit(branchRoot, ['--work-item', 'WI-0001', '--title', 'Branch qualified']);
    expect(edited.code).toBe(0);
    expect(await masterRequest(branchRoot)).toMatch(/^# Branch qualified\n/u);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-NO-EDIT-OPTIONS
  it('WI-0051-10000000_TC-NO-EDIT-OPTIONS requires --title, --request, or both', async () => {
    const repositoryRoot = await createEditFixture();
    const before = await repositoryState(repositoryRoot);
    const line = expectOneLine(await edit(repositoryRoot, ['--work-item', 'WI-0001']));
    expect(line).toContain('--title');
    expect(line).toContain('--request');
    expect(await repositoryState(repositoryRoot)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-INVALID-TITLE
  it('WI-0051-10000000_TC-INVALID-TITLE rejects empty, multiline, and repeated titles', async () => {
    const repositoryRoot = await createEditFixture();
    const before = await repositoryState(repositoryRoot);
    for (const title of [
      ['--title', ''],
      ['--title', '   '],
      ['--title', 'Line one\nLine two'],
      ['--title', 'Line one\rLine two'],
      ['--title', 'one', '--title', 'two'],
    ]) {
      expect(expectOneLine(await edit(repositoryRoot, ['--work-item', 'WI-0001', ...title]))).toContain('--title');
      expect(await repositoryState(repositoryRoot)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-INVALID-REQUEST
  it('WI-0051-10000000_TC-INVALID-REQUEST rejects empty, directory, and repeated requests', async () => {
    const repositoryRoot = await createEditFixture();
    const { directory } = await createRequestFiles();
    const before = await repositoryState(repositoryRoot);
    for (const request of [
      ['--request', ''],
      ['--request', '   '],
      ['--request', directory],
      ['--request', 'one', '--request', 'two'],
    ]) {
      expect(expectOneLine(await edit(repositoryRoot, ['--work-item', 'WI-0001', ...request]))).toMatch(/--request|Request path is not a file/u);
      expect(await repositoryState(repositoryRoot)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-TITLE-REWRITE
  it('WI-0051-10000000_TC-TITLE-REWRITE rewrites only the title line from master bytes', async () => {
    const masterRoot = await createEditFixture();
    expect((await edit(masterRoot, ['--work-item', 'WI-0001', '--title', 'New title'])).code).toBe(0);
    expect(await masterRequest(masterRoot)).toBe('# New title\n\nBody line\n');

    const branchRoot = await createBranchFixture((root) => writeRequest(root, 'WI-0001', '# Old title\n\nBranch body\n'));
    expect((await edit(branchRoot, ['--work-item', 'WI-0001', '--title', 'New title'])).code).toBe(0);
    const branchEdited = await masterRequest(branchRoot);
    expect(branchEdited).toBe('# New title\n\nBody line\n');
    expect(branchEdited).not.toContain('Branch body');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-MALFORMED-REQUEST-DOCUMENT
  it('WI-0051-10000000_TC-MALFORMED-REQUEST-DOCUMENT refuses a master request without a heading title line', async () => {
    const repositoryRoot = await createEditFixture();
    const before = await repositoryState(repositoryRoot);
    for (const option of [['--title', 'Fixed'], ['--request', 'Body']]) {
      const line = expectOneLine(await edit(repositoryRoot, ['--work-item', 'WI-0003', ...option]));
      expect(line).toContain('.docs/work-items/WI-0003/work-item-request.md');
      expect(await repositoryState(repositoryRoot)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-REQUEST-REWRITE
  it('WI-0051-10000000_TC-REQUEST-REWRITE rewrites the body from inline content and from a file', async () => {
    const repositoryRoot = await createEditFixture();
    const { file } = await createRequestFiles();

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0004', '--request', 'New body'])).code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0004')).toBe('# Kept title\n\nNew body');

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0004', '--request', file])).code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0004')).toBe('# Kept title\n\nLine one\n\nLine two\n');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-TITLE-AND-REQUEST
  it('WI-0051-10000000_TC-TITLE-AND-REQUEST rewrites title and body in one commit', async () => {
    const repositoryRoot = await createEditFixture();
    const before = await masterSha(repositoryRoot);

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'Both', '--request', 'Both body'])).code).toBe(0);

    expect((await git(repositoryRoot, ['rev-list', '--count', `${before}..master`])).trim()).toBe('1');
    expect(await masterRequest(repositoryRoot)).toBe('# Both\n\nBoth body');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-COMMIT-CONTRACT
  it('WI-0051-10000000_TC-COMMIT-CONTRACT commits one path to master with the edit subject and reports it', async () => {
    const repositoryRoot = await createEditFixture();
    const parent = await masterSha(repositoryRoot);

    const result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'New title', '--json']);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout.join('\n')) as EditReport;

    const commit = await masterSha(repositoryRoot);
    expect(report).toEqual({
      schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-new-edit/v1',
      workItemId: 'WI-0001',
      requestPath: REQUEST_WI_0001,
      changed: true,
      fields: ['title'],
      commit,
      message: 'WI-0001: request(edit): New title',
    });
    expect((await git(repositoryRoot, ['rev-parse', `${commit}^`])).trim()).toBe(parent);
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])).toBe(`${REQUEST_WI_0001}\n`);
    expect((await git(repositoryRoot, ['show', '--format=%s', '--no-patch', commit])).trim()).toBe(report.message);
    await expect(validateAgainstSchema(EDIT_SCHEMA, report)).resolves.toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-NO-OP-EDIT
  it('WI-0051-10000000_TC-NO-OP-EDIT succeeds without a commit when the result is byte-identical', async () => {
    const repositoryRoot = await createEditFixture();
    const before = await repositoryState(repositoryRoot);

    for (const [options, fields] of [
      [['--title', 'Old title'], ['title']],
      [['--request', 'Body line\n'], ['request']],
      [['--title', 'Old title', '--request', 'Body line\n'], ['title', 'request']],
    ] as const) {
      const result = await edit(repositoryRoot, ['--work-item', 'WI-0001', ...options, '--json']);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout.join('\n')) as EditReport;
      expect(report).toEqual({
        schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-new-edit/v1',
        workItemId: 'WI-0001',
        requestPath: REQUEST_WI_0001,
        changed: false,
        fields,
        commit: null,
        message: null,
      });
      await expect(validateAgainstSchema(EDIT_SCHEMA, report)).resolves.toEqual([]);
      expect(await repositoryState(repositoryRoot)).toEqual(before);
    }

    const human = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'Old title']);
    expect(human.code).toBe(0);
    expect(human.stdout.join('\n')).toContain('nothing');
    expect(human.stdout.join('\n')).toContain('WI-0001');
    expect(await repositoryState(repositoryRoot)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-NON-MASTER-PRESERVATION
  it('WI-0051-10000000_TC-NON-MASTER-PRESERVATION leaves a non-master checkout byte-identical', async () => {
    const variants: readonly (readonly [string, () => Promise<string>])[] = [
      ['tracked unchanged', () => createBranchFixture()],
      ['tracked with different content', () => createBranchFixture((root) => writeRequest(root, 'WI-0001', '# Old title\n\nBranch body\n'))],
      ['tracked and locally modified', async () => {
        const root = await createBranchFixture();
        await writeFile(join(root, REQUEST_WI_0001), '# Old title\n\nUnstaged branch change\n');
        return root;
      }],
      ['absent', () => createBranchFixture((root) => rm(join(root, '.docs'), { recursive: true, force: true }))],
    ];
    for (const [name, create] of variants) {
      const repositoryRoot = await create();
      const requestPath = join(repositoryRoot, REQUEST_WI_0001);
      const bytesBefore = await pathBytes(requestPath);
      const statusBefore = await git(repositoryRoot, ['status', '--porcelain', '--ignored']);
      const indexBefore = await git(repositoryRoot, ['ls-files', '-s']);

      const result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'Edited from branch']);

      expect(result.code, name).toBe(0);
      expect(await masterRequest(repositoryRoot), name).toMatch(/^# Edited from branch\n/u);
      expect(await pathBytes(requestPath), name).toBe(bytesBefore);
      expect(await git(repositoryRoot, ['status', '--porcelain', '--ignored']), name).toBe(statusBefore);
      expect(await git(repositoryRoot, ['ls-files', '-s']), name).toBe(indexBefore);
      if (name === 'absent') await expect(access(join(repositoryRoot, '.docs'))).rejects.toThrow();
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-MASTER-CHECKOUT
  it('WI-0051-10000000_TC-MASTER-CHECKOUT updates a clean master checkout and keeps unrelated changes', async () => {
    const repositoryRoot = await createEditFixture();
    await writeFile(join(repositoryRoot, 'README.md'), 'unrelated change\n');
    await writeFile(join(repositoryRoot, 'untracked.txt'), 'untracked\n');
    const parent = await masterSha(repositoryRoot);

    const result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--request', 'Master body', '--json']);

    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout.join('\n')) as EditReport;
    expect((await git(repositoryRoot, ['rev-parse', 'HEAD'])).trim()).toBe(report.commit);
    expect((await git(repositoryRoot, ['rev-parse', 'HEAD^'])).trim()).toBe(parent);
    expect(await git(repositoryRoot, ['diff', '--name-only', '--', REQUEST_WI_0001])).toBe('');
    expect(await git(repositoryRoot, ['diff', '--cached', '--name-only', '--', REQUEST_WI_0001])).toBe('');
    expect(await readFile(join(repositoryRoot, REQUEST_WI_0001), 'utf8')).toBe('# Old title\n\nMaster body');
    expect(await git(repositoryRoot, ['status', '--short'])).toBe(' M README.md\n?? untracked.txt\n');
    expect(await readFile(join(repositoryRoot, 'README.md'), 'utf8')).toBe('unrelated change\n');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-DIRTY-MASTER-REQUEST
  it('WI-0051-10000000_TC-DIRTY-MASTER-REQUEST refuses to overwrite local request changes on master', async () => {
    const repositoryRoot = await createEditFixture();
    const requestPath = join(repositoryRoot, REQUEST_WI_0001);
    const local = '# Local\n\nLocal body\n';
    await writeFile(requestPath, local);
    const master = await masterSha(repositoryRoot);

    for (const stage of [false, true]) {
      if (stage) await git(repositoryRoot, ['add', '--', REQUEST_WI_0001]);
      const indexBefore = await git(repositoryRoot, ['ls-files', '-s', '--', REQUEST_WI_0001]);
      const line = expectOneLine(await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'New title']));
      expect(line).toContain('uncommitted');
      expect(await masterSha(repositoryRoot)).toBe(master);
      expect(await readFile(requestPath, 'utf8')).toBe(local);
      expect(await git(repositoryRoot, ['ls-files', '-s', '--', REQUEST_WI_0001])).toBe(indexBefore);
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-OTHER-WORKTREE
  it('WI-0051-10000000_TC-OTHER-WORKTREE fails with one line when master is checked out elsewhere', async () => {
    const repositoryRoot = await createBranchFixture();
    const worktreeParent = await temporaryDirectory('sdlc-work-item-new-edit-worktree-');
    const linked = join(worktreeParent, 'master');
    await git(repositoryRoot, ['worktree', 'add', '--quiet', linked, 'master']);
    const before = await repositoryState(repositoryRoot);
    const requestBefore = await pathBytes(join(repositoryRoot, REQUEST_WI_0001));
    const linkedBefore = await pathBytes(join(linked, REQUEST_WI_0001));

    const result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'Blocked']);

    expect(result.code).toBe(1);
    expect(result.stderr).toEqual(['Unable to commit the WI-0001 request edit to master: Branch master is checked out in another worktree']);
    expect(await repositoryState(repositoryRoot)).toEqual(before);
    expect(await pathBytes(join(repositoryRoot, REQUEST_WI_0001))).toBe(requestBefore);
    expect(await pathBytes(join(linked, REQUEST_WI_0001))).toBe(linkedBefore);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-MISSING-IDENTITY
  it('WI-0051-10000000_TC-MISSING-IDENTITY fails with an actionable identity message and no residue', async () => {
    for (const repositoryRoot of [await createBranchFixture(), await createEditFixture()]) {
      const environment = await withoutResolvableIdentity(repositoryRoot);
      const master = await masterSha(repositoryRoot);
      const requestBefore = await pathBytes(join(repositoryRoot, REQUEST_WI_0001));
      const statusBefore = await git(repositoryRoot, ['status', '--porcelain']);

      const result = await withEnvironment(environment, () => edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'Limit']));

      const line = expectOneLine(result);
      expect(line).toMatch(/^Unable to commit the WI-0001 request edit to master: /u);
      expect(line).toContain('git config user.name');
      expect(line).toContain('git config user.email');
      expect(await masterSha(repositoryRoot)).toBe(master);
      expect(await pathBytes(join(repositoryRoot, REQUEST_WI_0001))).toBe(requestBefore);
      expect(await git(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-STAGING-FAILURE-ROLLBACK
  it('WI-0051-10000000_TC-STAGING-FAILURE-ROLLBACK rolls master back when staging in a master checkout fails', async () => {
    const repositoryRoot = await createEditFixture();
    const requestPath = join(repositoryRoot, REQUEST_WI_0001);
    const master = await masterSha(repositoryRoot);
    const requestBefore = await pathBytes(requestPath);
    const indexBefore = await git(repositoryRoot, ['ls-files', '-s']);
    const statusBefore = await git(repositoryRoot, ['status', '--porcelain']);
    const lock = join(repositoryRoot, '.git', 'index.lock');

    await writeFile(lock, '');
    let result: RunResult;
    try {
      result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'New title']);
    } finally {
      await rm(lock, { force: true });
    }

    expect(await masterSha(repositoryRoot)).toBe(master);
    expect(await pathBytes(requestPath)).toBe(requestBefore);
    expect(await git(repositoryRoot, ['ls-files', '-s'])).toBe(indexBefore);
    expect(await git(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    const line = expectOneLine(result);
    expect(line).toMatch(/^Unable to commit the WI-0001 request edit to master: /u);
    expect(line).toContain('index.lock');
    expect(line).toContain('nothing was committed');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-STAGING-FAILURE-MASTER-MOVED
  it('WI-0051-10000000_TC-STAGING-FAILURE-MASTER-MOVED names the edit commit when master moved before the rollback', async () => {
    const repositoryRoot = await createEditFixture();
    const lock = join(repositoryRoot, '.git', 'index.lock');
    const commitToBranch = Git.prototype.commitToBranch;
    let newer = '';
    vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
      try {
        return await commitToBranch.call(this, options);
      } catch (error) {
        const edited = await masterSha(repositoryRoot);
        newer = (await git(repositoryRoot, ['commit-tree', `${edited}^{tree}`, '-p', edited, '-m', 'concurrent'])).trim();
        await git(repositoryRoot, ['update-ref', 'refs/heads/master', newer, edited]);
        throw error;
      }
    });

    await writeFile(lock, '');
    let result: RunResult;
    try {
      result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'New title']);
    } finally {
      await rm(lock, { force: true });
    }

    const line = expectOneLine(result);
    expect(newer).not.toBe('');
    expect(await masterSha(repositoryRoot)).toBe(newer);
    const editCommit = (await git(repositoryRoot, ['rev-parse', `${newer}^`])).trim();
    expect(await git(repositoryRoot, ['show', `${editCommit}:${REQUEST_WI_0001}`])).toMatch(/^# New title\n/u);
    expect(line).toMatch(/^Unable to commit the WI-0001 request edit to master: /u);
    expect(line).toContain(editCommit);
    expect(line).toContain('revert');
    expect(line).toContain(`git reset -- ${REQUEST_WI_0001}`);
  });

  // SDLC-TEST-CASE: WI-0192-10000000_TC-MOVED-MASTER-KEEPS-EDIT
  it('WI-0192-10000000_TC-MOVED-MASTER-KEEPS-EDIT leaves the edited request in the master checkout when master moved before the rollback', async () => {
    const repositoryRoot = await createEditFixture();
    const lock = join(repositoryRoot, '.git', 'index.lock');
    const requestPath = join(repositoryRoot, REQUEST_WI_0001);
    const preEditBlob = (await git(repositoryRoot, ['rev-parse', `master:${REQUEST_WI_0001}`])).trim();
    const commitToBranch = Git.prototype.commitToBranch;
    let newer = '';
    vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
      try {
        return await commitToBranch.call(this, options);
      } catch (error) {
        // The held lock made the staging fail. Release it before the rollback runs, so the rollback's own index
        // writes are not blocked and the index assertion below is not masked by the lock.
        await rm(lock, { force: true });
        const edited = await masterSha(repositoryRoot);
        newer = (await git(repositoryRoot, ['commit-tree', `${edited}^{tree}`, '-p', edited, '-m', 'concurrent'])).trim();
        await git(repositoryRoot, ['update-ref', 'refs/heads/master', newer, edited]);
        throw error;
      }
    });

    await writeFile(lock, '');
    let result: RunResult;
    try {
      result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'New title']);
    } finally {
      await rm(lock, { force: true });
    }

    expect(result.code).toBe(1);
    expect(newer).not.toBe('');
    expect(await masterSha(repositoryRoot)).toBe(newer);
    const editCommit = (await git(repositoryRoot, ['rev-parse', `${newer}^`])).trim();
    const editedBytes = await git(repositoryRoot, ['show', `${editCommit}:${REQUEST_WI_0001}`]);
    expect(editedBytes).toMatch(/^# New title\n/u);
    expect(await pathBytes(requestPath)).toBe(editedBytes);
    const entry = (await git(repositoryRoot, ['ls-files', '-s', '--', REQUEST_WI_0001])).trim().split(/\s+/u);
    expect(entry[1]).toMatch(/^[0-9a-f]{40,64}$/u);
    expect(entry[1]).not.toBe(preEditBlob);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-MASTER-MOVED-BEFORE-COMMIT
  it('WI-0051-10000000_TC-MASTER-MOVED-BEFORE-COMMIT fails without committing when master moves after the request was read', async () => {
    const repositoryRoot = await createEditFixture();
    const requestPath = join(repositoryRoot, REQUEST_WI_0001);
    const requestBefore = await pathBytes(requestPath);
    const indexBefore = await git(repositoryRoot, ['ls-files', '-s']);
    const statusBefore = await git(repositoryRoot, ['status', '--porcelain']);
    const commitToBranch = Git.prototype.commitToBranch;
    let concurrent = '';
    vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, options) {
      const tip = await masterSha(repositoryRoot);
      concurrent = (await git(repositoryRoot, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'concurrent'])).trim();
      await git(repositoryRoot, ['update-ref', 'refs/heads/master', concurrent, tip]);
      return commitToBranch.call(this, options);
    });

    const result = await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'New title']);

    expect(concurrent).not.toBe('');
    expect(await masterSha(repositoryRoot)).toBe(concurrent);
    expect(await pathBytes(requestPath)).toBe(requestBefore);
    expect(await git(repositoryRoot, ['ls-files', '-s'])).toBe(indexBefore);
    expect(await git(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    const line = expectOneLine(result);
    expect(line).toMatch(/^Unable to commit the WI-0001 request edit to master: Branch master moved/u);
    expect(line).toContain(concurrent);
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-FRONT-MATTER-TITLE-REWRITE
  it('WI-0051-10000000_TC-FRONT-MATTER-TITLE-REWRITE rewrites the front-matter title and keeps the priority, key order, and body', async () => {
    const repositoryRoot = await createFrontMatterFixture();
    const title = 'BUG: new # title';

    const quoted = await edit(repositoryRoot, ['--work-item', 'WI-0010', '--title', title, '--json']);
    expect(quoted.code).toBe(0);
    const edited = await masterRequest(repositoryRoot, 'WI-0010');
    expect(edited).toBe('---\ntitle: "BUG: new # title"\npriority: high\n---\n\nBody line\n');
    const writtenTitleLine = formatRequestDocument(title, 'high', '').split('\n')[1];
    expect(edited.split('\n')[1]).toBe(writtenTitleLine);
    expect((JSON.parse(quoted.stdout.join('\n')) as EditReport).message).toBe(`WI-0010: request(edit): ${title}`);

    const repeated = await edit(repositoryRoot, ['--work-item', 'WI-0010', '--title', title, '--json']);
    expect(repeated.code).toBe(0);
    expect((JSON.parse(repeated.stdout.join('\n')) as EditReport).changed).toBe(false);

    const ordered = await edit(repositoryRoot, ['--work-item', 'WI-0011', '--title', 'New title']);
    expect(ordered.code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0011')).toBe('---\npriority: urgent # set at intake\ntitle: New title\n---\n\nKept body\n');

    const created = await run(['work-item', 'new', '--title', 'Made', ...ORIGIN, '--priority', 'high', '--request', 'Made body', '--repository-root', repositoryRoot, '--json'], repositoryRoot);
    expect(created.code).toBe(0);
    const createdId = (JSON.parse(created.stdout.join('\n')) as { readonly workItemId: string }).workItemId;
    expect((await edit(repositoryRoot, ['--work-item', createdId, '--title', 'Made again'])).code).toBe(0);
    expect(await masterRequest(repositoryRoot, createdId)).toBe(formatRequestDocument('Made again', 'high', 'Made body', { authoredBy: 'work-item-new-edit-tests', fromRepository: 'fixture-repository' }));
    const summary = await run(['work-item', 'summary', '--work-item', createdId, '--json'], repositoryRoot);
    expect(summary.code).toBe(0);
    expect(summary.stdout.join('\n')).toContain('Made again');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-FRONT-MATTER-REQUEST-REWRITE
  it('WI-0051-10000000_TC-FRONT-MATTER-REQUEST-REWRITE replaces the body below the front matter and keeps the front matter', async () => {
    const repositoryRoot = await createFrontMatterFixture();

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0012', '--request', 'New body'])).code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0012')).toBe('---\ntitle: Kept title\npriority: low\n---\n\nNew body');

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0011', '--request', 'Other body\n'])).code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0011')).toBe(FRONT_MATTER_WI_0011.replace('Kept body\n', 'Other body\n'));

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0010', '--title', 'Both', '--request', 'Both body'])).code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0010')).toBe('---\ntitle: Both\npriority: high\n---\n\nBoth body');
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-INVALID-REQUEST-DOCUMENT-REFUSED
  it('WI-0051-10000000_TC-INVALID-REQUEST-DOCUMENT-REFUSED refuses a master request that breaks the request document rule', async () => {
    const repositoryRoot = await createFrontMatterFixture();
    const before = await repositoryState(repositoryRoot);
    for (const workItemId of Object.keys(BROKEN_REQUESTS)) {
      const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
      for (const option of [['--title', 'Fixed'], ['--request', 'Body']]) {
        const line = expectOneLine(await edit(repositoryRoot, ['--work-item', workItemId, ...option]));
        expect(line).toMatch(/^Invalid work-item request document on master: /u);
        expect(line).toContain(requestPath);
        expect(await repositoryState(repositoryRoot)).toEqual(before);
        expect(await pathBytes(join(repositoryRoot, requestPath))).toBe(BROKEN_REQUESTS[workItemId]);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0051-10000000_TC-EDITED-DOCUMENT-INVALID
  it('WI-0051-10000000_TC-EDITED-DOCUMENT-INVALID refuses an edit whose result would break the request document rule', async () => {
    for (const repositoryRoot of [await createEditFixture(), await createBranchFixture()]) {
      const requestPath = join(repositoryRoot, REQUEST_WI_0001);
      const before = await repositoryState(repositoryRoot);
      const requestBefore = await pathBytes(requestPath);

      const line = expectOneLine(await edit(repositoryRoot, ['--work-item', 'WI-0001', '--title', 'Split\u2028title']));

      expect(line).toContain(`The edited ${REQUEST_WI_0001} would not be a valid work-item request document`);
      expect(line).toContain('nothing was written or committed');
      expect(await repositoryState(repositoryRoot)).toEqual(before);
      expect(await pathBytes(requestPath)).toBe(requestBefore);
      expect(await masterRequest(repositoryRoot)).toBe('# Old title\n\nBody line\n');
    }
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-EDIT-KEEPS-OVERRIDES
  it('WI-0174-10000000_TC-EDIT-KEEPS-OVERRIDES keeps a hand-formatted workItemOverrides byte for byte', async () => {
    const repositoryRoot = await createFrontMatterFixture();
    const flow = '---\ntitle: Flow overrides\npriority: medium\nworkItemOverrides: { type: feature, context: { mergeTarget: { branch: master } } } # set at intake\n---\n\nFlow body\n';
    const block = '---\ntitle: Block overrides\npriority: high\nworkItemOverrides:\n    versionSuggestion:\n        impact: minor\n    dependsOn:\n        - WI-0001\n---\n\nBlock body\n';
    const requests: Readonly<Record<string, string>> = { 'WI-0030': flow, 'WI-0031': block, 'WI-0032': flow, 'WI-0033': block };
    for (const [workItemId, content] of Object.entries(requests)) await writeRequest(repositoryRoot, workItemId, content);
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'override fixture']);
    const overrideLines = (document: string): string[] => {
      const lines = document.split('\n');
      const start = lines.findIndex((line) => line.startsWith('workItemOverrides:'));
      return lines.slice(start, lines.indexOf('---', start));
    };

    for (const [workItemId, original] of [['WI-0030', flow], ['WI-0031', block]] as const) {
      const title = `New ${workItemId} title`;
      const result = await edit(repositoryRoot, ['--work-item', workItemId, '--title', title]);
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const edited = await masterRequest(repositoryRoot, workItemId);
      expect(YAML.parse(edited.slice(4, edited.indexOf('\n---\n', 3) + 1)).title, workItemId).toBe(title);
      expect(overrideLines(edited), workItemId).toEqual(overrideLines(original));
      expect(overrideLines(edited).length, workItemId).toBeGreaterThan(0);
      expect(edited, workItemId).toBe(original.replace(/^title: .*$/mu, `title: ${title}`));
    }

    for (const [workItemId, original] of [['WI-0032', flow], ['WI-0033', block]] as const) {
      const result = await edit(repositoryRoot, ['--work-item', workItemId, '--request', 'Replaced body']);
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const head = original.slice(0, original.indexOf('\n---\n') + 5);
      expect(await masterRequest(repositoryRoot, workItemId), workItemId).toBe(`${head}\nReplaced body`);
    }

    const before = await repositoryState(repositoryRoot);
    const refused = await edit(repositoryRoot, ['--work-item', 'WI-0030', '--title', 'Other title', '--override', '/type="x"']);
    expect(expectOneLine(refused)).toBe('Unknown option: --override');
    expect(await repositoryState(repositoryRoot)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-EDIT-BLOCK-SCALAR-TITLE
  it('WI-0174-10000000_TC-EDIT-BLOCK-SCALAR-TITLE retitles a request whose title is a block scalar', async () => {
    const repositoryRoot = await createFrontMatterFixture();
    const requests: Readonly<Record<string, readonly [original: string, blockTitle: string]>> = {
      'WI-0040': ['---\ntitle: >-\n  Folded title\npriority: medium\n---\n\nFolded body\n', 'title: >-\n  Folded title\n'],
      'WI-0041': ['---\ntitle: |-\n  Literal title\npriority: high\nworkItemOverrides:\n    type: feature\n---\n\nLiteral body\n', 'title: |-\n  Literal title\n'],
      'WI-0042': ['---\npriority: low # set at intake\ntitle: >-\n  Last folded title\n---\n\nLast body\n', 'title: >-\n  Last folded title\n'],
    };
    for (const [workItemId, [content]] of Object.entries(requests)) await writeRequest(repositoryRoot, workItemId, content);
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'block-scalar title fixture']);

    for (const [workItemId, [original, blockTitle]] of Object.entries(requests)) {
      const result = await edit(repositoryRoot, ['--work-item', workItemId, '--title', 'New: title #1']);
      expect(result.code, `${workItemId}: ${result.stderr.join('\n')}`).toBe(0);
      expect(await masterRequest(repositoryRoot, workItemId), workItemId).toBe(original.replace(blockTitle, 'title: "New: title #1"\n'));
    }
  });
});

/** The parsed front matter of a request document and the text after its closing `---` line. */
function frontMatterOf(document: string): { readonly frontMatter: Record<string, unknown>; readonly rest: string } {
  expect(document.startsWith('---\n')).toBe(true);
  const close = document.indexOf('\n---\n', 3);
  expect(close).toBeGreaterThan(0);
  return { frontMatter: YAML.parse(document.slice(4, close + 1)) as Record<string, unknown>, rest: document.slice(close + 5) };
}

describe('work-item new edit request origin', () => {
  // SDLC-TEST-CASE: WI-0150-10000000_TC-EDIT-KEEPS-ORIGIN
  it('WI-0150-10000000_TC-EDIT-KEEPS-ORIGIN edits without the origin options and keeps both values', async () => {
    const repositoryRoot = await createEditFixture();
    const authoredBy = 'sdlc-reviewer: # 3';
    const fromRepository = 'other-repository';
    const created = await run([
      'work-item', 'new', '--title', 'Made', '--authored-by', authoredBy, '--from-repository', fromRepository,
      '--request', 'Made body', '--repository-root', repositoryRoot, '--json',
    ], repositoryRoot);
    expect(created.code, created.stderr.join('\n')).toBe(0);
    const createdId = (JSON.parse(created.stdout.join('\n')) as { readonly workItemId: string }).workItemId;

    const retitled = await edit(repositoryRoot, ['--work-item', createdId, '--title', 'Made again: # retitled', '--json']);
    expect(retitled.code, retitled.stderr.join('\n')).toBe(0);
    expect((JSON.parse(retitled.stdout.join('\n')) as EditReport).changed).toBe(true);
    let document = frontMatterOf(await masterRequest(repositoryRoot, createdId));
    expect(Object.keys(document.frontMatter)).toEqual(['title', 'priority', 'authoredBy', 'fromRepository']);
    expect(document.frontMatter).toEqual({ title: 'Made again: # retitled', priority: 'medium', authoredBy, fromRepository });
    expect(document.rest).toBe('\nMade body');

    const rebodied = await edit(repositoryRoot, ['--work-item', createdId, '--request', 'New body', '--json']);
    expect(rebodied.code, rebodied.stderr.join('\n')).toBe(0);
    expect((JSON.parse(rebodied.stdout.join('\n')) as EditReport).changed).toBe(true);
    document = frontMatterOf(await masterRequest(repositoryRoot, createdId));
    expect(Object.keys(document.frontMatter)).toEqual(['title', 'priority', 'authoredBy', 'fromRepository']);
    expect(document.frontMatter).toEqual({ title: 'Made again: # retitled', priority: 'medium', authoredBy, fromRepository });
    expect(document.rest).toBe('\nNew body');
  });
});

describe('work-item new edit of a withdrawn request (WI-0143)', () => {
  /** The status `work-item list --json` reports for one work item of the fixture. */
  async function listedStatus(repositoryRoot: string, workItemId: string): Promise<string | undefined> {
    const result = await run(['work-item', 'list', '--json'], repositoryRoot);
    const report = JSON.parse(result.stdout.join('\n')) as { items: Array<{ workItemId: string; status: string }> };
    return report.items.find((item) => item.workItemId === workItemId)?.status;
  }

  // SDLC-TEST-CASE: WI-0143-10000000_TC-EDIT-KEEPS-STATUS
  it('WI-0143-10000000_TC-EDIT-KEEPS-STATUS keeps the status line byte for byte when work-item new edit edits a withdrawn request', async () => {
    const repositoryRoot = await createEditFixture();
    await writeRequest(repositoryRoot, 'WI-0010', FRONT_MATTER_WI_0010);
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'front-matter request']);

    const withdrawn = await run(['work-item', 'withdraw', '--work-item', 'WI-0010', '--repository-root', repositoryRoot], repositoryRoot);
    expect(withdrawn.code, withdrawn.stderr.join('\n')).toBe(0);
    const before = await masterRequest(repositoryRoot, 'WI-0010');
    expect(before).toBe('---\ntitle: Old title\npriority: high\nstatus: withdrawn\n---\n\nBody line\n');
    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('withdrawn');

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0010', '--title', 'New title'])).code).toBe(0);
    const retitled = await masterRequest(repositoryRoot, 'WI-0010');
    const beforeLines = before.split('\n');
    const retitledLines = retitled.split('\n');
    expect(retitledLines).toHaveLength(beforeLines.length);
    expect(retitledLines.flatMap((line, index) => line === beforeLines[index] ? [] : [index])).toEqual([1]);
    expect(retitledLines[1]).toBe('title: New title');
    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('withdrawn');

    expect((await edit(repositoryRoot, ['--work-item', 'WI-0010', '--request', 'Replaced body'])).code).toBe(0);
    const head = retitled.slice(0, retitled.indexOf('\n---\n') + '\n---\n'.length);
    const rewritten = await masterRequest(repositoryRoot, 'WI-0010');
    expect(rewritten.startsWith(head)).toBe(true);
    expect(rewritten).toBe(`${head}\nReplaced body`);
    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('withdrawn');
  });
});

describe('work-item new edit keeps the acceptance mapping (WI-0265)', () => {
  const ACCEPTANCE_LINES = [
    'acceptance:',
    '  decision: rejected',
    '  reason: "A hosted dashboard is a hosted service, which BOUND-2 excludes. A',
    '    local read-only report command would be inside SCOPE-1."',
    '  clauses:',
    '    - BOUND-2',
    '    - SCOPE-1',
    '  guidelinesVersion: 4',
    '  decidedBy: sdlc-request-acceptor',
    '  decidedAt: 2026-12-01T18:00:00Z',
  ];
  async function listedStatus(repositoryRoot: string, workItemId: string): Promise<string | undefined> {
    const result = await run(['work-item', 'list', '--json'], repositoryRoot);
    const report = JSON.parse(result.stdout.join('\n')) as { items: Array<{ workItemId: string; status: string }> };
    return report.items.find((item) => item.workItemId === workItemId)?.status;
  }
  const DECIDED_REQUEST = `---\ntitle: Old title\npriority: medium\nauthoredBy: sdlc-steward\nfromRepository: fixture-repository\n${ACCEPTANCE_LINES.join('\n')}\n---\n\nBody line\n`;

  // SDLC-TEST-CASE: WI-0265-10000000_TC-EDIT-KEEPS-ACCEPTANCE
  it('WI-0265-10000000_TC-EDIT-KEEPS-ACCEPTANCE keeps every line of the acceptance mapping when work-item new edit edits the title, the body, or both', async () => {
    const repositoryRoot = await createEditFixture();
    await writeRequest(repositoryRoot, 'WI-0010', DECIDED_REQUEST);
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'decided request']);
    const commitCount = async (): Promise<number> => Number((await git(repositoryRoot, ['rev-list', '--count', 'master'])).trim());
    const closingOf = (document: string): number => document.indexOf('\n---\n') + '\n---\n'.length;

    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('rejected');
    const original = await masterRequest(repositoryRoot, 'WI-0010');
    expect(original).toBe(DECIDED_REQUEST);

    let commits = await commitCount();
    const retitleResult = await edit(repositoryRoot, ['--work-item', 'WI-0010', '--title', 'New title']);
    expect(retitleResult.code, retitleResult.stderr.join('\n')).toBe(0);
    expect(await commitCount()).toBe(commits + 1);
    const retitled = await masterRequest(repositoryRoot, 'WI-0010');
    const originalLines = original.split('\n');
    const retitledLines = retitled.split('\n');
    expect(retitledLines).toHaveLength(originalLines.length);
    expect(retitledLines.flatMap((line, index) => line === originalLines[index] ? [] : [index])).toEqual([1]);
    expect(retitledLines[1]).toBe('title: New title');
    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('rejected');

    commits = await commitCount();
    const rebodyResult = await edit(repositoryRoot, ['--work-item', 'WI-0010', '--request', 'Replaced body']);
    expect(rebodyResult.code, rebodyResult.stderr.join('\n')).toBe(0);
    expect(await commitCount()).toBe(commits + 1);
    const rebodied = await masterRequest(repositoryRoot, 'WI-0010');
    expect(rebodied.slice(0, closingOf(rebodied))).toBe(retitled.slice(0, closingOf(retitled)));
    expect(rebodied).toBe(`${retitled.slice(0, closingOf(retitled))}\nReplaced body`);
    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('rejected');

    commits = await commitCount();
    const bothResult = await edit(repositoryRoot, ['--work-item', 'WI-0010', '--title', 'Newer title: with colon', '--request', 'Newer body']);
    expect(bothResult.code, bothResult.stderr.join('\n')).toBe(0);
    expect(await commitCount()).toBe(commits + 1);
    const both = (await masterRequest(repositoryRoot, 'WI-0010')).split('\n');
    const start = both.indexOf('acceptance:');
    expect(both.slice(start, start + ACCEPTANCE_LINES.length)).toEqual(ACCEPTANCE_LINES);
    expect((YAML.parse(both.slice(1, both.indexOf('---', 1)).join('\n')) as { title: string }).title).toBe('Newer title: with colon');
    expect(await listedStatus(repositoryRoot, 'WI-0010')).toBe('rejected');
  });
});

describe('work-item new edit of the request dependencies (WI-0261)', () => {
  const COMMENTED = "---\npriority: urgent # set at intake\ntitle: 'Quoted: old'\nauthoredBy: sdlc-steward\nfromRepository: sdlc\n---\n\nKept body\n";
  const BLOCK_ONE = '---\ntitle: Block one\npriority: high\ndependsOn:\n  - WI-0001\n---\n\nBlock body\n';
  const BLOCK_THREE = '---\ntitle: Block three\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n  - WI-0099\n---\n\nThree body\n';
  const FLOW_ONE = '---\ntitle: Flow one\npriority: high\ndependsOn: [WI-0001]\n---\n\nFlow body\n';
  const PLAIN = '---\ntitle: Plain\npriority: low\n---\n\nPlain body\n';
  const DECISION_LINES = [
    'acceptance:',
    '  decision: rejected',
    '  reason: "A hosted dashboard is a hosted service, which BOUND-2 excludes. A',
    '    local read-only report command would be inside SCOPE-1."',
    '  clauses:',
    '    - BOUND-2',
    '    - SCOPE-1',
    '  guidelinesVersion: 4',
    '  decidedBy: sdlc-request-acceptor',
    '  decidedAt: 2026-12-01T18:00:00Z',
  ].join('\n');
  const DECIDED_HEAD = '---\ntitle: Decided\npriority: medium  # keep me\nauthoredBy: sdlc-steward\nfromRepository: fixture-repository\n';
  /** A decided request (double-quoted multi-line reason, block clauses, a two-space comment) without a dependsOn. */
  const DECIDED = `${DECIDED_HEAD}${DECISION_LINES}\n---\n\nDecided body\n`;
  /** The same request with a block dependsOn between the origin and the acceptance mapping, one entry with a comment. */
  const DECIDED_BLOCK = `${DECIDED_HEAD}dependsOn:\n  - WI-0001\n  - WI-0002  # why\n  - WI-0099\n${DECISION_LINES}\n---\n\nDecided body\n`;
  const REQUEST_WI_0030 = '.docs/work-items/WI-0030/work-item-request.md';

  /**
   * FIX-DEPENDENCY-REPO: FIX-EDIT-REPO (request-only WI-0001 and WI-0004, qualified WI-0002) plus the front-matter
   * requests WI-0030 (comment, priority before title, quoted title, origin), WI-0031 (block `[WI-0001]`), WI-0032
   * (block `[WI-0001, WI-0002, WI-0099]`, WI-0099 having no directory on master), WI-0033 (flow `[WI-0001]`), and
   * WI-0034 (no dependsOn), and the decided requests WI-0035 (no dependsOn) and WI-0036 (block `[WI-0001, WI-0002, WI-0099]`).
   */
  async function createDependencyFixture(): Promise<string> {
    const repositoryRoot = await createEditFixture();
    for (const [workItemId, content] of Object.entries({ 'WI-0030': COMMENTED, 'WI-0031': BLOCK_ONE, 'WI-0032': BLOCK_THREE, 'WI-0033': FLOW_ONE, 'WI-0034': PLAIN, 'WI-0035': DECIDED, 'WI-0036': DECIDED_BLOCK })) {
      await writeRequest(repositoryRoot, workItemId, content);
    }
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'dependency fixture']);
    return repositoryRoot;
  }

  function reportOf(result: RunResult): EditReport {
    expect(result.code, result.stderr.join('\n')).toBe(0);
    return JSON.parse(result.stdout.join('\n')) as EditReport;
  }

  /** The `dependsOn` of a request document on master; undefined when the key is absent. */
  async function declared(repositoryRoot: string, workItemId: string): Promise<unknown> {
    return frontMatterOf(await masterRequest(repositoryRoot, workItemId)).frontMatter.dependsOn;
  }

  /** The master request with its `dependsOn` block removed. */
  function withoutDependsOn(document: string): string {
    return document.replace(/^dependsOn:(?:\n {2}- \S+)+\n|^dependsOn: \[[^\]]*\]\n/mu, '');
  }

  async function listedStatus(repositoryRoot: string, workItemId: string): Promise<string | undefined> {
    const result = await run(['work-item', 'list', '--json'], repositoryRoot);
    const report = JSON.parse(result.stdout.join('\n')) as { items: Array<{ workItemId: string; status: string }> };
    return report.items.find((item) => item.workItemId === workItemId)?.status;
  }

  /** Run one refused invocation and expect one stderr line and no change anywhere. */
  async function expectRefused(repositoryRoot: string, options: readonly string[]): Promise<string> {
    const before = await repositoryState(repositoryRoot);
    const line = expectOneLine(await edit(repositoryRoot, options));
    expect(await repositoryState(repositoryRoot)).toEqual(before);
    return line;
  }

  // SDLC-TEST-CASE: WI-0261-10000000_TC-ADD-DEPENDENCY
  it('WI-0261-10000000_TC-ADD-DEPENDENCY --add-dependency appends work items to the front-matter dependsOn and keeps every other line', async () => {
    const repositoryRoot = await createDependencyFixture();
    const parent = await masterSha(repositoryRoot);

    const added = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0030', '--add-dependency', 'WI-0001', '--add-dependency', 'WI-0002', '--json']));
    const commit = await masterSha(repositoryRoot);
    expect(added).toEqual({
      schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-new-edit/v1',
      workItemId: 'WI-0030',
      requestPath: REQUEST_WI_0030,
      changed: true,
      fields: ['dependsOn'],
      commit,
      message: 'WI-0030: request(edit): Quoted: old',
    });
    await expect(validateAgainstSchema(EDIT_SCHEMA, added)).resolves.toEqual([]);
    expect((await git(repositoryRoot, ['rev-parse', `${commit}^`])).trim()).toBe(parent);
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])).toBe(`${REQUEST_WI_0030}\n`);
    expect((await git(repositoryRoot, ['show', '--format=%s', '--no-patch', commit])).trim()).toBe(added.message);
    const document = await masterRequest(repositoryRoot, 'WI-0030');
    const parsed = frontMatterOf(document);
    expect(Object.keys(parsed.frontMatter)).toEqual(['priority', 'title', 'authoredBy', 'fromRepository', 'dependsOn']);
    expect(parsed.frontMatter.dependsOn).toEqual(['WI-0001', 'WI-0002']);
    expect(withoutDependsOn(document)).toBe(COMMENTED);
    const listed = await run(['work-item', 'list', '--json'], repositoryRoot);
    expect(listed.stderr.join('\n')).not.toContain(REQUEST_WI_0030);

    const existing = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0031', '--add-dependency', 'WI-0002', '--add-dependency', 'WI-0001', '--json']));
    expect(existing.fields).toEqual(['dependsOn']);
    expect(await declared(repositoryRoot, 'WI-0031')).toEqual(['WI-0001', 'WI-0002']);
    expect(withoutDependsOn(await masterRequest(repositoryRoot, 'WI-0031'))).toBe(withoutDependsOn(BLOCK_ONE));

    // A decided request keeps every byte outside the dependsOn block: the two-space comment and the multi-line reason.
    const decided = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0035', '--add-dependency', 'WI-0001', '--add-dependency', 'WI-0004', '--json']));
    expect(decided.fields).toEqual(['dependsOn']);
    expect(await masterRequest(repositoryRoot, 'WI-0035')).toBe(`${DECIDED_HEAD}${DECISION_LINES}\ndependsOn:\n  - WI-0001\n  - WI-0004\n---\n\nDecided body\n`);
    expect(await listedStatus(repositoryRoot, 'WI-0035')).toBe('rejected');
    reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0036', '--add-dependency', 'WI-0002', '--add-dependency', 'WI-0004', '--json']));
    expect(await masterRequest(repositoryRoot, 'WI-0036')).toBe(DECIDED_BLOCK.replace('  - WI-0099\n', '  - WI-0099\n  - WI-0004\n'));
    expect(await listedStatus(repositoryRoot, 'WI-0036')).toBe('rejected');

    // A flow sequence is rewritten in place and nothing else changes.
    reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0033', '--add-dependency', 'WI-0002', '--json']));
    expect(await masterRequest(repositoryRoot, 'WI-0033')).toBe(FLOW_ONE.replace('[WI-0001]', '[WI-0001, WI-0002]'));
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-ADD-DEPENDENCY-REFUSED
  it('WI-0261-10000000_TC-ADD-DEPENDENCY-REFUSED --add-dependency refuses malformed, repeated, self, and missing work items without mutation', async () => {
    const repositoryRoot = await createDependencyFixture();
    const base = ['--work-item', 'WI-0030'];
    for (const value of ['wi-0001', 'WI-0001/x', 'WI-1 ']) {
      expect(await expectRefused(repositoryRoot, [...base, '--add-dependency', value])).toContain('--add-dependency');
    }
    expect(await expectRefused(repositoryRoot, [...base, '--add-dependency', 'WI-0001', '--add-dependency', 'WI-0001'])).toContain('--add-dependency');
    expect(await expectRefused(repositoryRoot, [...base, '--add-dependency', 'WI-0030'])).toContain('--add-dependency');
    const missing = await expectRefused(repositoryRoot, [...base, '--add-dependency', 'WI-0001', '--add-dependency', 'WI-0098', '--add-dependency', 'WI-0099']);
    expect(missing).toContain('--add-dependency');
    expect(missing).toContain('WI-0098');
    expect(missing).toContain('WI-0099');
    expect(missing).not.toContain('WI-0001');

    // A request that exists only in the working tree of the master checkout, or only on the checked-out branch, is missing.
    await writeRequest(repositoryRoot, 'WI-0060', '# Working tree only\n');
    const untracked = await expectRefused(repositoryRoot, [...base, '--add-dependency', 'WI-0060']);
    expect(untracked).toContain('--add-dependency');
    expect(untracked).toContain('WI-0060');

    const branch = await createDependencyFixture();
    await git(branch, ['switch', '--quiet', '-c', 'work']);
    await writeRequest(branch, 'WI-0050', '# Branch only\n');
    await git(branch, ['add', '--', '.']);
    await git(branch, ['commit', '--quiet', '-m', 'branch variant']);
    const onBranch = await expectRefused(branch, [...base, '--add-dependency', 'WI-0050', '--add-dependency', 'WI-0097']);
    expect(onBranch).toContain('--add-dependency');
    expect(onBranch).toContain('WI-0050');
    expect(onBranch).toContain('WI-0097');
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-REMOVE-DEPENDENCY
  it('WI-0261-10000000_TC-REMOVE-DEPENDENCY --remove-dependency removes declared work items and drops the empty key', async () => {
    const repositoryRoot = await createDependencyFixture();

    const removedOne = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0032', '--remove-dependency', 'WI-0002', '--json']));
    expect(removedOne.changed).toBe(true);
    expect(removedOne.fields).toEqual(['dependsOn']);
    await expect(validateAgainstSchema(EDIT_SCHEMA, removedOne)).resolves.toEqual([]);
    expect(await declared(repositoryRoot, 'WI-0032')).toEqual(['WI-0001', 'WI-0099']);
    expect(withoutDependsOn(await masterRequest(repositoryRoot, 'WI-0032'))).toBe(withoutDependsOn(BLOCK_THREE));

    const removedRest = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0032', '--remove-dependency', 'WI-0001', '--remove-dependency', 'WI-0099', '--json']));
    expect(removedRest.changed).toBe(true);
    expect(removedRest.fields).toEqual(['dependsOn']);
    expect(await masterRequest(repositoryRoot, 'WI-0032')).toBe('---\ntitle: Block three\npriority: high\n---\n\nThree body\n');

    // A decided request keeps every byte outside the removed lines; the key goes with its lines and the comment on an entry.
    reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0036', '--remove-dependency', 'WI-0002', '--json']));
    expect(await masterRequest(repositoryRoot, 'WI-0036')).toBe(DECIDED_BLOCK.replace('  - WI-0002  # why\n', ''));
    expect(await listedStatus(repositoryRoot, 'WI-0036')).toBe('rejected');
    reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0036', '--remove-dependency', 'WI-0001', '--remove-dependency', 'WI-0099', '--json']));
    expect(await masterRequest(repositoryRoot, 'WI-0036')).toBe(DECIDED);
    expect(await listedStatus(repositoryRoot, 'WI-0036')).toBe('rejected');
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-REMOVE-DEPENDENCY-REFUSED
  it('WI-0261-10000000_TC-REMOVE-DEPENDENCY-REFUSED --remove-dependency refuses malformed and repeated values without mutation', async () => {
    const repositoryRoot = await createDependencyFixture();
    for (const options of [['wi-0001'], ['../WI-0001'], ['WI-0001', 'WI-0001']]) {
      const line = await expectRefused(repositoryRoot, ['--work-item', 'WI-0032', ...options.flatMap((value) => ['--remove-dependency', value])]);
      expect(line).toContain('--remove-dependency');
    }
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-COMBINED-EDIT
  it('WI-0261-10000000_TC-COMBINED-EDIT The dependency options combine with --title and --request in one commit', async () => {
    const repositoryRoot = await createDependencyFixture();
    const parent = await masterSha(repositoryRoot);

    const report = reportOf(await edit(repositoryRoot, [
      '--work-item', 'WI-0031', '--title', 'New title', '--request', 'New body', '--add-dependency', 'WI-0004', '--remove-dependency', 'WI-0001', '--json',
    ]));

    expect(report.fields).toEqual(['title', 'request', 'dependsOn']);
    expect(report.changed).toBe(true);
    await expect(validateAgainstSchema(EDIT_SCHEMA, report)).resolves.toEqual([]);
    expect(report.message).toBe('WI-0031: request(edit): New title');
    expect((await git(repositoryRoot, ['rev-list', '--count', `${parent}..master`])).trim()).toBe('1');
    expect(await masterRequest(repositoryRoot, 'WI-0031')).toBe('---\ntitle: New title\npriority: high\ndependsOn:\n  - WI-0004\n---\n\nNew body');

    const decided = reportOf(await edit(repositoryRoot, [
      '--work-item', 'WI-0036', '--title', 'Newer: title', '--request', 'Newer body', '--add-dependency', 'WI-0004', '--remove-dependency', 'WI-0001', '--json',
    ]));
    expect(decided.fields).toEqual(['title', 'request', 'dependsOn']);
    expect(await masterRequest(repositoryRoot, 'WI-0036')).toBe(
      DECIDED_BLOCK.replace('title: Decided', 'title: "Newer: title"').replace('  - WI-0001\n', '').replace('  - WI-0099\n', '  - WI-0099\n  - WI-0004\n').replace('Decided body\n', '\nNewer body').replace('---\n\n\nNewer', '---\n\nNewer'),
    );
    expect(await listedStatus(repositoryRoot, 'WI-0036')).toBe('rejected');
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-DEPENDENCY-NO-OP
  it('WI-0261-10000000_TC-DEPENDENCY-NO-OP A dependency edit that changes nothing commits nothing', async () => {
    const repositoryRoot = await createDependencyFixture();
    const runs: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['WI-0031', ['--add-dependency', 'WI-0001']],
      ['WI-0031', ['--remove-dependency', 'WI-0004']],
      ['WI-0031', ['--add-dependency', 'WI-0001', '--remove-dependency', 'WI-0004']],
      ['WI-0034', ['--remove-dependency', 'WI-0004']],
      ['WI-0033', ['--add-dependency', 'WI-0001']],
    ];
    for (const [workItemId, options] of runs) {
      const before = await repositoryState(repositoryRoot);
      const report = reportOf(await edit(repositoryRoot, ['--work-item', workItemId, ...options, '--json']));
      expect(report.changed).toBe(false);
      expect(report.fields).toEqual(['dependsOn']);
      expect(report.commit).toBeNull();
      expect(report.message).toBeNull();
      await expect(validateAgainstSchema(EDIT_SCHEMA, report)).resolves.toEqual([]);
      expect(await repositoryState(repositoryRoot)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-DEPENDENCY-EDIT-REFUSED
  it('WI-0261-10000000_TC-DEPENDENCY-EDIT-REFUSED Conflicting values, no edit option, and a legacy request are refused without mutation', async () => {
    const repositoryRoot = await createDependencyFixture();

    const both = await expectRefused(repositoryRoot, ['--work-item', 'WI-0031', '--add-dependency', 'WI-0004', '--remove-dependency', 'WI-0004']);
    expect(both).toContain('--add-dependency');
    expect(both).toContain('--remove-dependency');

    const none = await expectRefused(repositoryRoot, ['--work-item', 'WI-0031']);
    for (const option of ['--title', '--request', '--add-dependency', '--remove-dependency']) expect(none).toContain(option);

    for (const options of [['--add-dependency', 'WI-0004'], ['--remove-dependency', 'WI-0004'], ['--title', 'T', '--add-dependency', 'WI-0004']]) {
      const legacy = await expectRefused(repositoryRoot, ['--work-item', 'WI-0001', ...options]);
      expect(legacy).toContain(REQUEST_WI_0001);
      expect(await masterRequest(repositoryRoot)).toBe('# Old title\n\nBody line\n');
    }
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-HELP-DEPENDENCY-OPTIONS
  it('WI-0261-10000000_TC-HELP-DEPENDENCY-OPTIONS The edit help shows and describes both repeatable options', async () => {
    const repositoryRoot = await createEditFixture();

    const help = await run(['work-item', 'new', 'edit', '--help'], repositoryRoot);
    expect(help.code).toBe(0);
    const text = help.stdout.join('\n');
    expect(text).toContain('[--add-dependency <work-item-id>]...');
    expect(text).toContain('[--remove-dependency <work-item-id>]...');
    expect(text).toMatch(/^\s+--add-dependency <work-item-id>\s+\S/mu);
    expect(text).toMatch(/^\s+--remove-dependency <work-item-id>\s+\S/mu);
    expect(text).toContain('dependsOn');
    expect(text).toContain(EDIT_USAGE);
  });

  // SDLC-TEST-CASE: WI-0261-10000000_TC-EDIT-KEEPS-DEPENDSON
  it('WI-0261-10000000_TC-EDIT-KEEPS-DEPENDSON Title and body edits keep a declared dependsOn', async () => {
    const repositoryRoot = await createDependencyFixture();

    const retitled = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0032', '--title', 'New title', '--json']));
    expect(retitled.fields).toEqual(['title']);
    expect(await masterRequest(repositoryRoot, 'WI-0032')).toBe(BLOCK_THREE.replace('title: Block three', 'title: New title'));

    const rebodied = reportOf(await edit(repositoryRoot, ['--work-item', 'WI-0032', '--request', 'New body', '--json']));
    expect(rebodied.fields).toEqual(['request']);
    expect(await masterRequest(repositoryRoot, 'WI-0032')).toBe('---\ntitle: New title\npriority: high\ndependsOn:\n  - WI-0001\n  - WI-0002\n  - WI-0099\n---\n\nNew body');
  });
});

const FRONT_MATTER_REFUSAL = '--request content begins with a front-matter block (a --- line, a YAML mapping, and a closing --- line); pass the request body alone, without the front matter.';
const DASH_LINES_CONTENT = 'First paragraph.\n\n---\n\nSecond paragraph.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';

describe('work-item new edit refuses --request content that begins with front matter (WI-0224)', { timeout: NEW_EDIT_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0224-10000000_TC-EDIT-FRONT-MATTER-REFUSED
  it('WI-0224-10000000_TC-EDIT-FRONT-MATTER-REFUSED work-item new edit refuses --request content that begins with a front-matter block', async () => {
    const repositoryRoot = await createFrontMatterFixture();
    const { file } = await createRequestFiles();
    const complete = '---\ntitle: Old title\npriority: medium\n---\n\n# Details\n\nBody.\n';
    const completeFile = join(dirname(file), 'complete.md');
    const unknownKeyFile = join(dirname(file), 'owner.md');
    await writeFile(completeFile, complete);
    await writeFile(unknownKeyFile, '---\nowner: someone\n---\n\nBody.\n');

    for (const options of [['--request', completeFile], [`--request=${complete}`], ['--request', unknownKeyFile]]) {
      const before = await repositoryState(repositoryRoot);
      const request = await masterRequest(repositoryRoot, 'WI-0010');
      const result = await edit(repositoryRoot, ['--work-item', 'WI-0010', ...options]);
      expect(result.stdout).toEqual([]);
      expect(expectOneLine(result)).toBe(FRONT_MATTER_REFUSAL);
      expect(await repositoryState(repositoryRoot)).toEqual(before);
      expect(await masterRequest(repositoryRoot, 'WI-0010')).toBe(request);
    }
  });

  // SDLC-TEST-CASE: WI-0224-10000000_TC-EDIT-DASH-LINES-ACCEPTED
  it('WI-0224-10000000_TC-EDIT-DASH-LINES-ACCEPTED work-item new edit accepts --request content with --- lines after its first line unchanged', async () => {
    const repositoryRoot = await createFrontMatterFixture();

    const result = await edit(repositoryRoot, ['--work-item', 'WI-0010', '--request', DASH_LINES_CONTENT]);
    expect(result.code).toBe(0);
    expect(await masterRequest(repositoryRoot, 'WI-0010')).toBe(`---\ntitle: Old title\npriority: high\n---\n\n${DASH_LINES_CONTENT}`);
  });
});

describe('work-item new edit accepts identifiers of any digit count (WI-0162)', { timeout: NEW_EDIT_TEST_TIME_LIMIT_MS }, () => {
  interface WidthReport { schema: string; workItemId: string; requestPath: string; changed: boolean; fields: string[]; commit: string; message: string }

  /** FIX-EDIT-WIDTH-REPO: master holds request-only WI-12, WI-0012, WI-00012 and WI-10000. */
  async function createWidthFixture(): Promise<string> {
    const repositoryRoot = await temporaryDirectory('sdlc-work-item-new-edit-width-');
    await Git.createRepository({ path: repositoryRoot, initialBranch: 'master' });
    await git(repositoryRoot, ['config', 'user.email', 'work-item-new-edit-tests@example.invalid']);
    await git(repositoryRoot, ['config', 'user.name', 'work-item new edit tests']);
    await git(repositoryRoot, ['config', 'commit.gpgsign', 'false']);
    await writeFile(join(repositoryRoot, 'README.md'), 'fixture\n');
    for (const workItemId of ['WI-12', 'WI-0012', 'WI-00012', 'WI-10000']) {
      await writeRequest(repositoryRoot, workItemId, `---\ntitle: Old ${workItemId}\npriority: low\n---\n\nBody of ${workItemId}\n`);
    }
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'fixture']);
    return repositoryRoot;
  }

  // SDLC-TEST-CASE: WI-0162-10000000_TC-EDIT-ANY-WIDTH
  it('WI-0162-10000000_TC-EDIT-ANY-WIDTH edits request-only WI-12, WI-00012 and WI-10000 as written, with reports valid against cli-work-item-new-edit/v1', async () => {
    const repositoryRoot = await createWidthFixture();
    const untouched = await masterRequest(repositoryRoot, 'WI-0012');
    let sample: WidthReport | undefined;
    for (const workItemId of ['WI-12', 'WI-00012', 'WI-10000']) {
      const result = await edit(repositoryRoot, ['--work-item', workItemId, '--title', `New ${workItemId}`, '--json']);
      expect(result.code, result.stderr.join('\n')).toBe(0);
      const report = JSON.parse(result.stdout.join('\n')) as WidthReport;
      const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
      expect(report.workItemId).toBe(workItemId);
      expect(report.requestPath).toBe(requestPath);
      expect(report.changed).toBe(true);
      expect(report.message).toBe(`${workItemId}: request(edit): New ${workItemId}`);
      expect((await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).trim()).toBe(report.message);
      expect((await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', report.commit])).trim()).toBe(requestPath);
      expect(await masterRequest(repositoryRoot, workItemId)).toContain(`title: New ${workItemId}\n`);
      expect(await validateAgainstSchema(EDIT_SCHEMA, report), workItemId).toEqual([]);
      sample ??= report;
      expect(await masterRequest(repositoryRoot, 'WI-0012')).toBe(untouched);
    }
    expect((await validateAgainstSchema(EDIT_SCHEMA, { ...sample, workItemId: 'WI-12a' })).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(EDIT_SCHEMA, { ...sample, requestPath: '.docs/work-items/WI-/work-item-request.md' })).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0162-10000000_TC-EDIT-MALFORMED-ID
  it('WI-0162-10000000_TC-EDIT-MALFORMED-ID rejects malformed --work-item values without changing the repository', async () => {
    const repositoryRoot = await createWidthFixture();
    const before = await repositoryState(repositoryRoot);
    for (const value of ['WI-', 'WI-12a', 'wi-0012', '../WI-12', 'WI-12/x']) {
      const line = expectOneLine(await edit(repositoryRoot, ['--work-item', value, '--title', 'T']));
      expect(line, value).toContain('--work-item');
      expect(await repositoryState(repositoryRoot), value).toEqual(before);
    }
  });
});
