import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema, validateWorkItem } from '../src/core/work-item-validation.js';
import { CommittedButNotStagedError } from '../src/git/git.js';
import { Git } from '../src/git/index.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryDirectories: string[] = [];
/** The origin options every `work-item new` invocation without `--file` must pass (WI-0150). */
const ORIGIN = ['--authored-by', 'work-item-new-tests', '--from-repository', 'fixture-repository'] as const;

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  return result.stdout.trim();
}

async function gitOutput(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function createWorkItemFixture(workItems: readonly string[] = [], activeWorkItems: readonly string[] = []): Promise<string> {
  const repositoryRoot = await mkdtemp(join(tmpdir(), 'sdlc-work-item-new-'));
  temporaryDirectories.push(repositoryRoot);
  await Git.createRepository({ path: repositoryRoot, initialBranch: 'master' });
  await git(repositoryRoot, ['config', 'user.email', 'work-item-new-tests@example.invalid']);
  await git(repositoryRoot, ['config', 'user.name', 'work-item new tests']);
  await writeFile(join(repositoryRoot, 'README.md'), 'fixture\n');
  for (const workItem of workItems) {
    const path = join(repositoryRoot, '.docs', 'work-items', workItem, 'work-item.json');
    await mkdir(join(repositoryRoot, '.docs', 'work-items', workItem), { recursive: true });
    await writeFile(path, JSON.stringify({ workItemId: workItem, status: 'planned', title: workItem }));
  }
  await git(repositoryRoot, ['add', '--', '.']);
  await git(repositoryRoot, ['commit', '--quiet', '-m', 'fixture']);
  if (activeWorkItems.length > 0) {
    await git(repositoryRoot, ['switch', '--quiet', '-c', 'work']);
    for (const workItem of activeWorkItems) {
      const path = join(repositoryRoot, '.docs', 'work-items', workItem, 'work-item.json');
      await mkdir(join(repositoryRoot, '.docs', 'work-items', workItem), { recursive: true });
      await writeFile(path, JSON.stringify({ workItemId: workItem, status: 'active', title: workItem }));
    }
    await git(repositoryRoot, ['add', '--', '.']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'active fixture']);
  }
  return repositoryRoot;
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

/**
 * FIX-NO-LOCAL-IDENTITY-REPO and FIX-TEMP-HOME: drop the repository-local identity, disable
 * Git identity auto-detection, and return environment overrides for an empty temporary
 * HOME without identity variables, so no Git identity can be resolved.
 */
async function withoutResolvableIdentity(repositoryRoot: string): Promise<Record<string, string | undefined>> {
  await git(repositoryRoot, ['config', '--unset', 'user.name']);
  await git(repositoryRoot, ['config', '--unset', 'user.email']);
  await git(repositoryRoot, ['config', 'user.useConfigOnly', 'true']);
  const home = await mkdtemp(join(tmpdir(), 'sdlc-work-item-new-home-'));
  temporaryDirectories.push(home);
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

async function inRepository<T>(repositoryRoot: string, callback: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  try {
    process.chdir(repositoryRoot);
    return await callback();
  } finally {
    process.chdir(originalCwd);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('work-item new', () => {
  // SDLC-TEST-CASE: WI-0054-10000000_TC-NO-RESIDUE
  it('creates a titled inline request from the master allocation while preserving the active worktree', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001', 'WI-0003'], ['WI-0099']);
    const activeChange = join(repositoryRoot, 'active-change.txt');
    const trackedChange = join(repositoryRoot, 'README.md');
    await writeFile(activeChange, 'leave this change alone\n');
    await writeFile(trackedChange, 'leave this tracked change alone\n');
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    const title = 'Inline request title';
    const request = 'Inline request content';
    await expect(inRepository(repositoryRoot, () => main([
      'work-item', 'new', '--title', title, ...ORIGIN, '--request', request, '--repository-root', repositoryRoot, '--json',
    ]))).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { schema: string; workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-new/v1');
    expect(report.workItemId).toBe('WI-0004');
    expect(report.requestPath).toBe('.docs/work-items/WI-0004/work-item-request.md');
    expect(report.message).toBe('WI-0004: request: Inline request title');
    expect(await git(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`---\ntitle: ${title}\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n${request}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', report.commit])).toBe(report.requestPath);
    expect(await git(repositoryRoot, ['ls-tree', '-r', '--name-only', 'master', '--', '.docs/work-items/WI-0004'])).toBe(report.requestPath);
    expect(await readFile(activeChange, 'utf8')).toBe('leave this change alone\n');
    expect(await readFile(trackedChange, 'utf8')).toBe('leave this tracked change alone\n');
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    await expect(access(join(repositoryRoot, '.docs', 'work-items', 'WI-0004'))).rejects.toThrow();
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-NEW-FILE-REQUEST
  it('WI-0072-10000000_TC-NEW-FILE-REQUEST formats file input below the title without changing request content', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const source = join(repositoryRoot, 'request.md');
    const content = '12345678901234567890123456789012345678901234567890extra content\n';
    await writeFile(source, content);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    const title = 'File-backed request';
    await expect(main([
      'work-item', 'new', '--title', title, ...ORIGIN, '--request', source, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.workItemId).toBe('WI-0002');
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`---\ntitle: ${title}\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n${content}`);
    expect(report.message).toBe(`WI-0002: request: ${title}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await readFile(source, 'utf8')).toBe(content);
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-NEW-LONG-INLINE-REQUEST
  it('WI-0072-10000000_TC-NEW-LONG-INLINE-REQUEST accepts long multiline inline request content instead of treating it as a path', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const title = 'Long inline request';
    const request = `## Details\n\n${'Detail content. '.repeat(400)}`;
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', title, ...ORIGIN, '--request', request, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { requestPath: string; message: string };
    expect(report.message).toBe('WI-0002: request: Long inline request');
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`---\ntitle: ${title}\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n${request}`);
  });

  // SDLC-TEST-CASE: WI-0054-10000000_TC-NO-RESIDUE
  it('creates a request directly from the master worktree while preserving unrelated changes', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const activeChange = join(repositoryRoot, 'active-change.txt');
    const trackedChange = join(repositoryRoot, 'README.md');
    await writeFile(activeChange, 'leave this change alone\n');
    await writeFile(trackedChange, 'leave this tracked change alone\n');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Master request', ...ORIGIN, '--request', 'Created from master', '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.workItemId).toBe('WI-0002');
    expect(report.message).toBe('WI-0002: request: Master request');
    expect(await git(repositoryRoot, ['symbolic-ref', '--short', 'HEAD'])).toBe('master');
    expect(await git(repositoryRoot, ['show', `HEAD:${report.requestPath}`])).toBe('---\ntitle: Master request\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nCreated from master');
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await git(repositoryRoot, ['status', '--short'])).toBe('M README.md\n?? active-change.txt');
    await expect(lstat(join(repositoryRoot, report.requestPath))).resolves.toBeDefined();
    expect(await git(repositoryRoot, ['diff', '--cached', '--name-only', '--', report.requestPath])).toBe('');
    expect(await git(repositoryRoot, ['diff', '--name-only', '--', report.requestPath])).toBe('');
  });

  // SDLC-TEST-CASE: WI-0054-10000000_TC-GENERATED-DIRECTORY-CLEANUP
  it('removes only the directories it generated when the active branch has no work-item directory', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    await git(repositoryRoot, ['switch', '--quiet', '-c', 'work']);
    await git(repositoryRoot, ['rm', '--quiet', '-r', '--', '.docs']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'remove work items']);
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain', '--ignored']);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(main([
      'work-item', 'new', '--title', 'No docs branch', ...ORIGIN, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    expect(await gitOutput(repositoryRoot, ['show', 'master:.docs/work-items/WI-0002/work-item-request.md'])).toBe('---\ntitle: No docs branch\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n');
    await expect(access(join(repositoryRoot, '.docs'))).rejects.toThrow();
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
  });

  // SDLC-TEST-CASE: WI-0054-10000000_TC-ACTIONABLE-FAILURE
  it.each([
    ['a non-master branch', ['WI-0099']],
    ['master', []],
  ] as const)('fails atomically with an actionable message when no Git identity resolves on %s', async (_name, activeWorkItems) => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], activeWorkItems);
    const environment = await withoutResolvableIdentity(repositoryRoot);
    const parent = await git(repositoryRoot, ['rev-parse', 'master']);
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(withEnvironment(environment, () => main([
      'work-item', 'new', '--title', 'Limit', ...ORIGIN, '--repository-root', repositoryRoot,
    ]))).resolves.toBe(1);

    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain('\n');
    expect(errors[0]).toContain('Unable to commit the WI-0002 request to master');
    expect(errors[0]).toContain('git config user.name');
    expect(errors[0]).toContain('git config user.email');
    expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(parent);
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    await expect(access(join(repositoryRoot, '.docs', 'work-items', 'WI-0002'))).rejects.toThrow();
  });

  // SDLC-TEST-CASE: WI-0054-10000000_TC-COMMIT-FAILURE-DETAIL
  it('reports other master commit failures as a single line that names the failed step', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const worktreeParent = await mkdtemp(join(tmpdir(), 'sdlc-work-item-new-worktree-'));
    temporaryDirectories.push(worktreeParent);
    await git(repositoryRoot, ['worktree', 'add', '--quiet', join(worktreeParent, 'master'), 'master']);
    const parent = await git(repositoryRoot, ['rev-parse', 'master']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Blocked', ...ORIGIN, '--repository-root', repositoryRoot,
    ])).resolves.toBe(1);

    expect(errors).toEqual(['Unable to commit the WI-0002 request to master: Branch master is checked out in another worktree']);
    expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(parent);
    await expect(access(join(repositoryRoot, '.docs', 'work-items', 'WI-0002'))).rejects.toThrow();
  });

  // SDLC-TEST-CASE: WI-0103-10000000_TC-INDEX-LOCK-ROLLBACK
  it('WI-0103-10000000_TC-INDEX-LOCK-ROLLBACK rolls its request commit back when the index lock blocks staging', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const lock = join(repositoryRoot, '.git', 'index.lock');
    const masterBefore = await git(repositoryRoot, ['rev-parse', 'master']);
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const args = ['work-item', 'new', '--title', 'Locked index', ...ORIGIN, '--request', 'Staging fails', '--repository-root', repositoryRoot];

    await writeFile(lock, '');
    try {
      await expect(main(args)).resolves.toBe(1);
    } finally {
      await rm(lock, { force: true });
    }

    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain('\n');
    expect(errors[0]?.startsWith('Unable to commit the WI-0002 request to master')).toBe(true);
    expect(errors[0]).toContain('rolled back');
    expect(errors[0]).toContain('nothing was changed');
    expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    await expect(access(join(repositoryRoot, '.docs', 'work-items', 'WI-0002'))).rejects.toThrow();

    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main([...args, '--json'])).resolves.toBe(0);
    expect((JSON.parse(output.join('\n')) as { workItemId: string }).workItemId).toBe('WI-0002');
  });

  // SDLC-TEST-CASE: WI-0103-10000000_TC-INDEX-LOCK-MASTER-MOVED
  it('WI-0103-10000000_TC-INDEX-LOCK-MASTER-MOVED keeps a request commit it cannot roll back and names the index entry to fix', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const lock = join(repositoryRoot, '.git', 'index.lock');
    const requestPath = '.docs/work-items/WI-0002/work-item-request.md';
    const title = 'Master moved';
    const original = Git.prototype.commitToBranch;
    // Advance master on top of the request commit after the ref update and before the rollback,
    // without the checkout index: the later commit reuses the request commit's tree.
    vi.spyOn(Git.prototype, 'commitToBranch').mockImplementation(async function (this: Git, ...parameters: Parameters<Git['commitToBranch']>) {
      try {
        return await original.call(this, ...parameters);
      } catch (error) {
        if (error instanceof CommittedButNotStagedError) {
          const later = await git(repositoryRoot, ['commit-tree', `${error.commit}^{tree}`, '-p', error.commit, '-m', 'later commit']);
          await git(repositoryRoot, ['update-ref', 'refs/heads/master', later, error.commit]);
        }
        throw error;
      }
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await writeFile(lock, '');
    try {
      await expect(main([
        'work-item', 'new', '--title', title, ...ORIGIN, '--repository-root', repositoryRoot,
      ])).resolves.toBe(1);
    } finally {
      await rm(lock, { force: true });
    }

    const requestCommit = await git(repositoryRoot, ['rev-parse', 'master~1']);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', requestCommit])).toBe(`WI-0002: request: ${title}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', 'master'])).toBe('later commit');
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain('\n');
    expect(errors[0]).toContain('WI-0002');
    expect(errors[0]).toContain(requestCommit);
    expect(errors[0]).toContain(`git reset -- ${requestPath}`);
    expect(errors[0]).toContain('committed on master');
    expect(errors[0]).not.toContain('Unable to commit');
    expect(await readFile(join(repositoryRoot, requestPath), 'utf8')).toBe(await gitOutput(repositoryRoot, ['show', `master:${requestPath}`]));

    await git(repositoryRoot, ['reset', '--quiet', '--', requestPath]);
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).not.toContain(requestPath);
  });

  it('refuses to overwrite an allocated identifier that exists only in the active worktree', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0002']);
    const parent = await git(repositoryRoot, ['rev-parse', 'master']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Do not overwrite', ...ORIGIN, '--repository-root', repositoryRoot,
    ])).resolves.toBe(1);

    expect(errors.at(-1)).toContain('Work-item directory already exists: WI-0002');
    expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(parent);
    expect(await readFile(join(repositoryRoot, '.docs', 'work-items', 'WI-0002', 'work-item.json'), 'utf8')).toContain('WI-0002');
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-NEW-TITLE-ONLY-REQUEST
  it('WI-0072-10000000_TC-NEW-TITLE-ONLY-REQUEST creates a request with an optional request body', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Title only', ...ORIGIN, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { requestPath: string; message: string };
    expect(report.message).toBe('WI-0002: request: Title only');
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe('---\ntitle: Title only\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n');
  });

  it('exposes the updated command-specific usage', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);

    expect(output.join('\n')).toContain('Usage: sdlc work-item new (--title <title> --authored-by <author> --from-repository <repository> | --file <file-path>)');
  });

  it.each([
    ['missing title', ['work-item', 'new']],
    ['empty title', ['work-item', 'new', '--title', '   ']],
    ['empty request', ['work-item', 'new', '--title', 'Title', ...ORIGIN, '--request', '   ']],
    ['duplicate title option', ['work-item', 'new', '--title', 'one', '--title', 'two']],
    ['duplicate request option', ['work-item', 'new', '--title', 'Title', '--request', 'one', '--request', 'two']],
  ] as const)('rejects %s before repository mutation', async (_name, args) => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(args)).resolves.toBe(1);

    expect(errors.at(-1)).toMatch(/title|request|Usage/u);
  });
});

const REQUEST_SCHEMA_PATH = 'work-item-request/v1/work-item-request.schema.json';
const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'] as const;

/** Split a committed front-matter request into its parsed YAML block and the text after the closing `---` line. */
function splitFrontMatter(document: string): { lines: string[]; frontMatter: unknown; rest: string } {
  expect(document.startsWith('---\n')).toBe(true);
  const close = document.indexOf('\n---\n', 3);
  expect(close).toBeGreaterThan(0);
  const block = document.slice(4, close + 1);
  return { lines: block.split('\n').filter(Boolean), frontMatter: YAML.parse(block), rest: document.slice(close + 5) };
}

describe('work-item new request priority', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0072-10000000_TC-NEW-FRONT-MATTER
  it('WI-0072-10000000_TC-NEW-FRONT-MATTER writes front matter with the exact title and the default or chosen priority', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const title = 'BUG: a # b: c';
    const request = '## Details\n\nFirst line: with # characters.\n---\nNot front matter.\n';

    await expect(main([
      'work-item', 'new', '--title', title, ...ORIGIN, '--request', request, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.workItemId).toBe('WI-0002');
    const committed = await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`]);
    const { frontMatter, rest } = splitFrontMatter(committed);
    expect(frontMatter).toEqual({ title, priority: 'medium', authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository' });
    expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, frontMatter)).toEqual([]);
    expect(rest).toBe(`\n${request}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(`WI-0002: request: ${title}`);

    output.length = 0;
    await expect(inRepository(repositoryRoot, () => main(['work-item', 'list', '--work-item', 'WI-0002', '--json']))).resolves.toBe(0);
    const listed = JSON.parse(output.join('\n')) as { items: Array<{ workItemId: string; title: string; status: string }>; findings: string[] };
    expect(listed.findings).toEqual([]);
    expect(listed.items).toEqual([expect.objectContaining({ workItemId: 'WI-0002', status: 'written', title })]);

    // A title longer than the default 80-column YAML line width stays on its one `title:` line.
    const longTitle = `BUG: ${'long words '.repeat(9)}# with: a colon and a hash`;
    expect(longTitle.length).toBeGreaterThan(80);
    for (const priority of PRIORITIES) {
      output.length = 0;
      await expect(main([
        'work-item', 'new', '--title', longTitle, ...ORIGIN, '--priority', priority, '--repository-root', repositoryRoot, '--json',
      ])).resolves.toBe(0);
      const created = JSON.parse(output.join('\n')) as { requestPath: string };
      const document = splitFrontMatter(await gitOutput(repositoryRoot, ['show', `master:${created.requestPath}`]));
      expect(document.frontMatter, priority).toEqual({ title: longTitle, priority, authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository' });
      expect(document.lines, priority).toHaveLength(4);
      expect(document.rest, priority).toBe('\n');
      expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, document.frontMatter), priority).toEqual([]);
    }

    output.length = 0;
    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);
    expect(output.join('\n')).toContain('[--priority <priority>]');
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-NEW-INVALID-PRIORITY
  it('WI-0072-10000000_TC-NEW-INVALID-PRIORITY rejects an unknown or repeated priority without mutation', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const master = await git(repositoryRoot, ['rev-parse', 'master']);
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const cases: ReadonlyArray<readonly [readonly string[], (line: string) => void]> = [
      ...['critical', 'Medium', ''].map((value) => [['--priority', value], (line: string) => {
        for (const priority of PRIORITIES) expect(line, JSON.stringify(value)).toContain(priority);
        expect(line, JSON.stringify(value)).not.toContain('\n');
      }] as const),
      [['--priority', 'high', '--priority', 'low'], (line: string) => expect(line).toBe('Duplicate --priority option.')],
    ];

    for (const [options, check] of cases) {
      errors.length = 0;
      await expect(main([
        'work-item', 'new', '--title', 'T', ...ORIGIN, ...options, '--repository-root', repositoryRoot,
      ]), options.join(' ')).resolves.toBe(1);
      expect(errors, options.join(' ')).toHaveLength(1);
      check(errors[0] ?? '');
      expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(master);
      expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
      expect((await readdir(join(repositoryRoot, '.docs', 'work-items'))).sort()).toEqual(['WI-0001']);
    }
  });

  // SDLC-TEST-CASE: WI-0072-10000000_TC-REQUEST-SCHEMA-CONTRACT
  it('WI-0072-10000000_TC-REQUEST-SCHEMA-CONTRACT documents the request front matter and agrees with work-item v3', async () => {
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', REQUEST_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    expect(schema.$id).toBe('https://schemas.handschuh.dev/sdlc/work-item-request/v1');
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(['priority', 'title']);
    expect([...schema.properties.priority.enum].sort()).toEqual(['high', 'low', 'medium', 'nit', 'urgent']);
    expect(schema.properties.priority.enum).toEqual([...PRIORITIES]);
    expect(Array.isArray(schema.examples) && schema.examples.length > 0).toBe(true);
    for (const example of schema.examples) expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, example), JSON.stringify(example)).toEqual([]);

    const example = schema.examples[0] as Record<string, unknown>;
    const withoutTitle = { ...example };
    delete withoutTitle.title;
    for (const malformed of [{ ...example, status: 'planned' }, withoutTitle, { ...example, priority: 'critical' }]) {
      expect((await validateAgainstSchema(REQUEST_SCHEMA_PATH, malformed)).length, JSON.stringify(malformed)).toBeGreaterThan(0);
    }

    const workItem = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v3', 'work-item.schema.json'), 'utf8')) as Record<string, any>;
    expect(new Set(workItem.properties.priority?.enum)).toEqual(new Set(schema.properties.priority.enum));
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-REQUEST-STATUS-SCHEMA
  it('WI-0143-10000000_TC-REQUEST-STATUS-SCHEMA accepts an optional status: withdrawn in the request front matter and rejects any other status', async () => {
    const base = { title: 'Withdrawn request', priority: 'medium' };
    for (const valid of [{ ...base, status: 'withdrawn' }, base]) {
      expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, valid), JSON.stringify(valid)).toEqual([]);
    }
    const invalid: readonly Record<string, unknown>[] = [
      { ...base, status: 'written' },
      { ...base, status: 'deferred' },
      { ...base, status: '' },
      { priority: 'medium', status: 'withdrawn' },
      { title: 'Withdrawn request', status: 'withdrawn' },
      { ...base, status: 'withdrawn', owner: 'someone' },
    ];
    for (const malformed of invalid) {
      expect((await validateAgainstSchema(REQUEST_SCHEMA_PATH, malformed)).length, JSON.stringify(malformed)).toBeGreaterThan(0);
    }
  });
});

const RESPONSE_SCHEMA_PATH = 'sdlc-cli-work-item-new/v1/sdlc-cli-work-item-new.schema.json';

/** FIX-NEW-FILE-REPO: master holds WI-0001 and WI-0003, and the checkout is on the non-master branch `work`. */
async function createFileFixture(): Promise<{ repositoryRoot: string; requests: string }> {
  const repositoryRoot = await createWorkItemFixture(['WI-0001', 'WI-0003'], ['WI-0099']);
  const requests = await mkdtemp(join(tmpdir(), 'sdlc-work-item-new-file-'));
  temporaryDirectories.push(requests);
  return { repositoryRoot, requests };
}

async function writeRequestFile(directory: string, name: string, content: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

/** The master tip, the work-item directories on master and in the checkout, and the checkout status. */
async function fileFixtureState(repositoryRoot: string): Promise<Record<string, string | string[]>> {
  return {
    master: await git(repositoryRoot, ['rev-parse', 'master']),
    masterDirectories: await git(repositoryRoot, ['ls-tree', '--name-only', 'master', '--', '.docs/work-items/']),
    checkoutDirectories: (await readdir(join(repositoryRoot, '.docs', 'work-items'))).sort(),
    status: await gitOutput(repositoryRoot, ['status', '--porcelain']),
  };
}

const CONFORMING_REQUEST = '---\ntitle: Conforming request\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nBody.\n';

describe('work-item new --file', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0183-10000000_TC-FILE-CREATE
  it('WI-0183-10000000_TC-FILE-CREATE commits a conforming request file unchanged as the next work item request', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    const title = 'BUG: file-backed request # with: a colon';
    const document = `---\ntitle: "${title}"\npriority: high\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n## Details\n\nFirst line.\nSecond line with # characters.\n\n- a list item\n`;
    const path = await writeRequestFile(requests, 'request.md', document);
    await expect(main(['work-item', 'new', '--file', path, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(await validateAgainstSchema(RESPONSE_SCHEMA_PATH, report)).toEqual([]);
    expect(report.workItemId).toBe('WI-0004');
    expect(report.requestPath).toBe('.docs/work-items/WI-0004/work-item-request.md');
    expect(report.message).toBe(`WI-0004: request: ${title}`);
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(document);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', report.commit])).toBe(report.requestPath);
    expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(report.commit);
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
    expect(await readFile(path, 'utf8')).toBe(document);

    output.length = 0;
    const empty = '---\ntitle: Empty body request\npriority: low\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n';
    const emptyPath = await writeRequestFile(requests, 'empty.md', empty);
    await expect(main(['work-item', 'new', '--file', emptyPath, '--repository-root', repositoryRoot])).resolves.toBe(0);

    const commit = await git(repositoryRoot, ['rev-parse', 'master']);
    const requestPath = '.docs/work-items/WI-0005/work-item-request.md';
    expect(output).toEqual([`Created WI-0005 in ${requestPath} (${commit}).`]);
    expect(await gitOutput(repositoryRoot, ['show', `master:${requestPath}`])).toBe(empty);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', commit])).toBe('WI-0005: request: Empty body request');
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])).toBe(requestPath);
    expect(await gitOutput(repositoryRoot, ['status', '--porcelain'])).toBe(statusBefore);
  });

  // SDLC-TEST-CASE: WI-0195-10000000_TC-FILE-TITLE-TRIMMED
  it('WI-0195-10000000_TC-FILE-TITLE-TRIMMED reports and records the trimmed front-matter title and commits the file unchanged', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    const document = '---\ntitle: "  spaced: title  "\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nBody.\n';
    const path = await writeRequestFile(requests, 'spaced.md', document);
    await expect(main(['work-item', 'new', '--file', path, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.message).toBe(`${report.workItemId}: request: spaced: title`);
    expect(await gitOutput(repositoryRoot, ['show', '--no-patch', '--format=%s', report.commit])).toBe(`${report.message}\n`);
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(document);
  });

  // SDLC-TEST-CASE: WI-0183-10000000_TC-FILE-HELP
  it('WI-0183-10000000_TC-FILE-HELP names --file in the help and marks --title as required only without --file', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);

    const help = output.join('\n');
    expect(help).toMatch(/^\s+--file <file-path>\s+\S/mu);
    expect(help).toMatch(/^\s+--title <title>\s+Work-item title\. Required when --file is not given\.$/mu);
    expect(help).not.toMatch(/^\s+--title <title>\s+Work-item title\. Required\.$/mu);
  });

  // SDLC-TEST-CASE: WI-0183-10000000_TC-FILE-NONCONFORMING
  it('WI-0183-10000000_TC-FILE-NONCONFORMING refuses a file that is not a conforming front-matter request without writing anything', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const before = await fileFixtureState(repositoryRoot);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const documents: ReadonlyArray<readonly [string, string]> = [
      ['legacy-heading.md', '# Legacy title\n\nA legacy request body.\n'],
      ['no-front-matter.md', 'A request without front matter.\n\nMore text.\n'],
      ['unclosed.md', '---\ntitle: Unclosed\npriority: high\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n\nA body after an unclosed block.\n'],
      ['extra-key.md', '---\ntitle: Extra key\npriority: high\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\nstatus: planned\n---\n\nBody.\n'],
      ['no-priority.md', '---\ntitle: No priority\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nBody.\n'],
      ['unknown-priority.md', '---\ntitle: Unknown priority\npriority: critical\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nBody.\n'],
      ['empty-title.md', '---\ntitle: ""\npriority: high\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nBody.\n'],
    ];

    for (const [name, content] of documents) {
      output.length = 0;
      errors.length = 0;
      const path = await writeRequestFile(requests, name, content);
      await expect(main(['work-item', 'new', '--file', path, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
      expect(output, name).toEqual([]);
      expect(errors, name).toHaveLength(1);
      expect(errors[0], name).toContain(path);
      expect(await fileFixtureState(repositoryRoot), name).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0183-10000000_TC-FILE-OPTION-ERRORS
  it('WI-0183-10000000_TC-FILE-OPTION-ERRORS refuses invalid uses of --file without writing anything', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const conforming = await writeRequestFile(requests, 'conforming.md', CONFORMING_REQUEST);
    const other = await writeRequestFile(requests, 'other.md', CONFORMING_REQUEST.replace('Conforming request', 'Other request'));
    const directory = join(requests, 'directory.md');
    await mkdir(directory);
    const before = await fileFixtureState(repositoryRoot);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    for (const options of [
      ['--file', conforming, '--file', other],
      ['--file', ''],
      ['--file', join(requests, 'missing.md')],
      ['--file', directory],
      ['--file', conforming, '--title', 'Title'],
      ['--file', conforming, '--request', 'Request text'],
      ['--file', conforming, '--priority', 'low'],
    ]) {
      output.length = 0;
      errors.length = 0;
      const name = options.join(' ');
      await expect(main(['work-item', 'new', ...options, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
      expect(output, name).toEqual([]);
      expect(errors.join('\n').trim().length, name).toBeGreaterThan(0);
      expect(await fileFixtureState(repositoryRoot), name).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0183-10000000_TC-NO-FILE-UNCHANGED
  it('WI-0183-10000000_TC-NO-FILE-UNCHANGED keeps the missing-title refusal and keeps --file out of work-item new edit', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const conforming = await writeRequestFile(requests, 'conforming.md', CONFORMING_REQUEST);
    const before = await fileFixtureState(repositoryRoot);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const runs: ReadonlyArray<readonly [readonly string[], string]> = [
      [['work-item', 'new'], 'Missing required argument: title'],
      [['work-item', 'new', '--request', 'Request text'], 'Missing required argument: title'],
      [['work-item', 'new', 'edit', '--work-item', 'WI-0001', '--title', 'Edited title', '--file', conforming], 'Unknown option: --file'],
    ];

    for (const [args, line] of runs) {
      output.length = 0;
      errors.length = 0;
      const name = args.join(' ');
      await expect(inRepository(repositoryRoot, () => main([...args])), name).resolves.toBe(1);
      expect(output, name).toEqual([]);
      expect(errors, name).toEqual([line]);
      expect(await fileFixtureState(repositoryRoot), name).toEqual(before);
    }
  });
});

describe('work-item new --depends-on (WI-0156)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0156-10000000_TC-NEW-DEPENDS-ON
  it('WI-0156-10000000_TC-NEW-DEPENDS-ON writes the --depends-on identifiers as the front-matter dependsOn', async () => {
    // WI-0233: every --depends-on identifier must name a work item on master, so the fixture holds WI-0003 too.
    const repositoryRoot = await createWorkItemFixture(['WI-0001', 'WI-0003']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const title = 'Plan after its dependencies';
    const request = '## Details\n\nWaits on two work items.\n';

    await expect(main([
      'work-item', 'new', '--title', title, ...ORIGIN, '--request', request, '--depends-on', 'WI-0001', '--depends-on', 'WI-0003',
      '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);
    const declaring = JSON.parse(output.join('\n')) as { requestPath: string };
    const document = splitFrontMatter(await gitOutput(repositoryRoot, ['show', `master:${declaring.requestPath}`]));
    expect(document.frontMatter).toEqual({ title, priority: 'medium', authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository', dependsOn: ['WI-0001', 'WI-0003'] });
    expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, document.frontMatter)).toEqual([]);
    expect(document.rest).toBe(`\n${request}`);

    output.length = 0;
    await expect(main(['work-item', 'new', '--title', 'No dependencies', ...ORIGIN, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);
    const plain = JSON.parse(output.join('\n')) as { requestPath: string };
    const plainDocument = splitFrontMatter(await gitOutput(repositoryRoot, ['show', `master:${plain.requestPath}`]));
    expect(plainDocument.frontMatter).toEqual({ title: 'No dependencies', priority: 'medium', authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository' });
    expect(plainDocument.lines).toHaveLength(4);

    output.length = 0;
    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);
    const usage = output.join('\n').split('\n\n')[0] ?? '';
    expect(usage.startsWith('Usage: sdlc work-item new ')).toBe(true);
    expect(usage).toContain('--depends-on');
  });

  // SDLC-TEST-CASE: WI-0156-10000000_TC-NEW-INVALID-DEPENDS-ON
  it('WI-0156-10000000_TC-NEW-INVALID-DEPENDS-ON rejects an invalid or repeated --depends-on without mutation', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const master = await git(repositoryRoot, ['rev-parse', 'master']);
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    for (const options of [
      ['--depends-on', 'wi-1'],
      ['--depends-on', 'WI-0001,WI-0002'],
      ['--depends-on', ''],
      ['--depends-on', 'WI-0001', '--depends-on', 'WI-0001'],
    ]) {
      const name = options.join(' ');
      errors.length = 0;
      await expect(main(['work-item', 'new', '--title', 'T', ...ORIGIN, ...options, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
      expect(errors, name).toHaveLength(1);
      expect(errors[0], name).toContain('--depends-on');
      expect(errors[0], name).not.toContain('\n');
      expect(await git(repositoryRoot, ['rev-parse', 'master']), name).toBe(master);
      expect(await gitOutput(repositoryRoot, ['status', '--porcelain']), name).toBe(statusBefore);
      expect((await readdir(join(repositoryRoot, '.docs', 'work-items'))).sort(), name).toEqual(['WI-0001']);
    }
  });

  // SDLC-TEST-CASE: WI-0156-10000000_TC-REQUEST-SCHEMA-DEPENDS-ON
  it('WI-0156-10000000_TC-REQUEST-SCHEMA-DEPENDS-ON documents the optional dependsOn in the work-item-request/v1 schema', async () => {
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', REQUEST_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    expect([...schema.required].sort()).toEqual(['priority', 'title']);
    expect(schema.required).not.toContain('dependsOn');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.dependsOn.type).toBe('array');
    expect(schema.properties.dependsOn.items.pattern).toBe('^[A-Z]{1,10}-[0-9]+$');
    expect(schema.properties.dependsOn.uniqueItems).toBe(true);

    const base = { title: 'Request', priority: 'medium' };
    expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, { ...base, dependsOn: ['WI-0001', 'WI-0002'] })).toEqual([]);
    for (const dependsOn of ['WI-0001', ['wi-0001'], ['WI-0001', 'WI-0001']]) {
      expect((await validateAgainstSchema(REQUEST_SCHEMA_PATH, { ...base, dependsOn })).length, JSON.stringify(dependsOn)).toBeGreaterThan(0);
    }
  });
});

describe('work-item new checks the dependsOn identifiers against master (WI-0233)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0233-10000000_TC-NEW-UNKNOWN-DEPENDS
  it('WI-0233-10000000_TC-NEW-UNKNOWN-DEPENDS refuses a dependsOn naming no work item on master and writes nothing, and accepts existing ones', async () => {
    // Master holds a request-only WI-0001, a planned WI-0002 and a complete WI-0003; WI-0098 exists only as an
    // uncommitted directory of the checkout, and WI-0099 nowhere.
    const repositoryRoot = await createWorkItemFixture(['WI-0002']);
    const items = join(repositoryRoot, '.docs', 'work-items');
    await mkdir(join(items, 'WI-0001'), { recursive: true });
    await writeFile(join(items, 'WI-0001', 'work-item-request.md'), '---\ntitle: Request only\npriority: medium\n---\n\nA request.\n');
    await mkdir(join(items, 'WI-0003'), { recursive: true });
    await writeFile(join(items, 'WI-0003', 'work-item.json'), JSON.stringify({ workItemId: 'WI-0003', status: 'complete', title: 'WI-0003' }));
    await git(repositoryRoot, ['add', '--', '.docs/work-items/WI-0001', '.docs/work-items/WI-0003']);
    await git(repositoryRoot, ['commit', '--quiet', '-m', 'request-only and complete work items']);
    await mkdir(join(items, 'WI-0098'), { recursive: true });
    await writeFile(join(items, 'WI-0098', 'work-item-request.md'), '---\ntitle: Uncommitted\npriority: medium\n---\n\nNot on master.\n');
    const outside = await mkdtemp(join(tmpdir(), 'sdlc-work-item-new-depends-'));
    temporaryDirectories.push(outside);
    const document = join(outside, 'request.md');
    await writeFile(document, '---\ntitle: File request\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\ndependsOn:\n  - WI-0002\n  - WI-0099\n---\n\nA request.\n');

    const snapshot = async (): Promise<Record<string, unknown>> => ({
      ...(await fileFixtureState(repositoryRoot)),
      index: await gitOutput(repositoryRoot, ['ls-files', '--stage']),
    });
    const before = await snapshot();
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    for (const [label, args, named] of [
      ['--depends-on', ['--title', 't', ...ORIGIN, '--request', 'r', '--depends-on', 'WI-0002', '--depends-on', 'WI-0099', '--depends-on', 'WI-0098'], ['WI-0099', 'WI-0098']],
      ['--file', ['--file', document], ['WI-0099']],
    ] as const) {
      errors.length = 0;
      await expect(main(['work-item', 'new', ...args, '--repository-root', repositoryRoot]), label).resolves.toBe(1);
      expect(errors, `${label}: one line`).toHaveLength(1);
      expect(errors[0], `${label}: one line`).not.toContain('\n');
      for (const id of named) expect(errors[0], `${label}: names ${id}`).toContain(id);
      expect(errors[0], `${label}: an existing work item is not named`).not.toContain('WI-0002');
      expect(await snapshot(), `${label}: nothing written, committed or staged`).toEqual(before);
    }
    expect(output, 'nothing reported as created').toEqual([]);

    await expect(main([
      'work-item', 'new', '--title', 't', ...ORIGIN, '--depends-on', 'WI-0001', '--depends-on', 'WI-0002', '--depends-on', 'WI-0003', '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);
    const created = JSON.parse(output.join('\n')) as { requestPath: string };
    const committed = splitFrontMatter(await gitOutput(repositoryRoot, ['show', `master:${created.requestPath}`]));
    expect(committed.frontMatter).toEqual({ title: 't', priority: 'medium', authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository', dependsOn: ['WI-0001', 'WI-0002', 'WI-0003'] });
  });
});

const ORIGIN_KEYS = ['title', 'priority', 'authoredBy', 'fromRepository'];

/** The usage block of `work-item new --help`: the lines up to the first blank line, joined. */
function usageOf(help: string): string {
  return help.slice(0, help.indexOf('\n\n')).replace(/\s*\n\s*/gu, ' ');
}

/** The square-bracket depth at `index` of `text`. */
function bracketDepth(text: string, index: number): number {
  let depth = 0;
  for (const character of text.slice(0, index)) {
    if (character === '[') depth += 1;
    if (character === ']') depth -= 1;
  }
  return depth;
}

describe('work-item new request origin', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0150-10000000_TC-NEW-ORIGIN
  it('WI-0150-10000000_TC-NEW-ORIGIN records both values in the front matter and shows the options as required', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const title = 'Record the request origin';
    const authoredBy = 'sdlc-reviewer: round 2 # findings';
    const fromRepository = 'other-repository: fork # mirror';
    const request = '## Details\n\nFirst line: with # characters.\n---\nNot front matter.\n';

    await expect(main([
      'work-item', 'new', '--title', title, '--authored-by', `  ${authoredBy}  `, '--from-repository', `\t${fromRepository} `,
      '--request', request, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as Record<string, unknown> & { workItemId: string; requestPath: string; commit: string; message: string };
    expect(await validateAgainstSchema(RESPONSE_SCHEMA_PATH, report)).toEqual([]);
    expect(Object.keys(report).sort()).toEqual(['commit', 'message', 'requestPath', 'schema', 'workItemId']);
    expect(report.workItemId).toBe('WI-0002');
    expect(report.message).toBe(`WI-0002: request: ${title}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    const committed = await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`]);
    const { lines, frontMatter, rest } = splitFrontMatter(committed);
    expect(frontMatter).toEqual({ title, priority: 'medium', authoredBy, fromRepository });
    expect(Object.keys(frontMatter as object)).toEqual(ORIGIN_KEYS);
    expect(lines).toHaveLength(4);
    expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, frontMatter)).toEqual([]);
    expect(rest).toBe(`\n${request}`);

    output.length = 0;
    await expect(inRepository(repositoryRoot, () => main(['work-item', 'list', '--work-item', 'WI-0002', '--json']))).resolves.toBe(0);
    const listed = JSON.parse(output.join('\n')) as { items: Array<{ workItemId: string; title: string; status: string }>; findings: string[] };
    expect(listed.findings).toEqual([]);
    expect(listed.items).toEqual([expect.objectContaining({ workItemId: 'WI-0002', status: 'written', title })]);

    output.length = 0;
    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);
    const usage = usageOf(output.join('\n'));
    expect(usage.startsWith('Usage: sdlc work-item new ')).toBe(true);
    for (const token of ['--authored-by <author>', '--from-repository <repository>']) {
      const index = usage.indexOf(token);
      expect(index, token).toBeGreaterThan(0);
      expect(bracketDepth(usage, index), token).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0150-10000000_TC-NEW-ORIGIN-REJECTED
  it('WI-0150-10000000_TC-NEW-ORIGIN-REJECTED rejects a missing, empty, multi-line, or repeated origin option without mutation', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const master = await git(repositoryRoot, ['rev-parse', 'master']);
    const statusBefore = await gitOutput(repositoryRoot, ['status', '--porcelain']);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const author = ['--authored-by', 'author'] as const;
    const origin = ['--from-repository', 'origin'] as const;
    const names = (...expected: string[]) => (line: string) => {
      for (const name of ['authored-by', 'from-repository']) {
        if (expected.includes(name)) expect(line).toContain(name);
        else expect(line).not.toContain(name);
      }
    };
    const cases: ReadonlyArray<readonly [readonly string[], (line: string) => void]> = [
      [[...origin], names('authored-by')],
      [[...author], names('from-repository')],
      [[], names('authored-by', 'from-repository')],
      ...['', '   ', 'two\nlines', 'two\r\nlines'].flatMap((value) => [
        [['--authored-by', value, ...origin], names('authored-by')] as const,
        [[...author, '--from-repository', value], names('from-repository')] as const,
      ]),
      [['--authored-by', 'one', '--authored-by', 'two', ...origin], (line: string) => expect(line).toBe('Duplicate --authored-by option.')],
      [[...author, '--from-repository', 'one', '--from-repository', 'two'], (line: string) => expect(line).toBe('Duplicate --from-repository option.')],
    ];

    for (const [options, check] of cases) {
      output.length = 0;
      errors.length = 0;
      const name = JSON.stringify(options);
      await expect(main(['work-item', 'new', '--title', 'T', ...options, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
      expect(output, name).toEqual([]);
      expect(errors, name).toHaveLength(1);
      expect(errors[0], name).not.toMatch(/\r|\n/u);
      check(errors[0] ?? '');
      expect(await git(repositoryRoot, ['rev-parse', 'master']), name).toBe(master);
      expect(await gitOutput(repositoryRoot, ['status', '--porcelain']), name).toBe(statusBefore);
      expect((await readdir(join(repositoryRoot, '.docs', 'work-items'))).sort(), name).toEqual(['WI-0001']);
    }
  });

  // SDLC-TEST-CASE: WI-0150-10000000_TC-REQUEST-SCHEMA-ORIGIN
  it('WI-0150-10000000_TC-REQUEST-SCHEMA-ORIGIN defines the two optional keys and agrees with work-item v4', async () => {
    const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', REQUEST_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(['priority', 'title']);
    for (const key of ['authoredBy', 'fromRepository']) {
      expect(schema.properties[key]?.type, key).toBe('string');
      expect(schema.properties[key]?.minLength, key).toBe(1);
      expect(schema.properties[key]?.pattern, key).toBe(schema.properties.title.pattern);
    }
    expect(schema.examples.some((example: Record<string, unknown>) => 'authoredBy' in example && 'fromRepository' in example)).toBe(true);
    for (const example of schema.examples) expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, example), JSON.stringify(example)).toEqual([]);

    const twoKeys = { title: 'Two keys', priority: 'high' };
    const fourKeys = { ...twoKeys, authoredBy: 'sdlc-steward', fromRepository: 'sdlc' };
    for (const valid of [twoKeys, fourKeys]) expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, valid), JSON.stringify(valid)).toEqual([]);
    for (const key of ['authoredBy', 'fromRepository']) {
      for (const value of ['', '   ', 'two\nlines', 7]) {
        const invalid = { ...fourKeys, [key]: value };
        expect((await validateAgainstSchema(REQUEST_SCHEMA_PATH, invalid)).length, JSON.stringify(invalid)).toBeGreaterThan(0);
      }
    }

    const workItem = JSON.parse(await readFile(join(packageRoot, 'schemas', 'work-item', 'v4', 'work-item.schema.json'), 'utf8')) as Record<string, any>;
    for (const key of ['authoredBy', 'fromRepository']) {
      expect(workItem.required, key).not.toContain(key);
      expect(workItem.properties[key]?.type, key).toBe(schema.properties[key].type);
      expect(workItem.properties[key]?.minLength, key).toBe(schema.properties[key].minLength);
      expect(workItem.properties[key]?.pattern, key).toBe(schema.properties[key].pattern);
    }
  });

  // SDLC-TEST-CASE: WI-0150-10000000_TC-NEW-FILE-ORIGIN
  it('WI-0150-10000000_TC-NEW-FILE-ORIGIN commits a --file request that states its origin unchanged', async () => {
    // A master checkout, so `work-item list` reads the committed request from the working tree.
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const requests = await mkdtemp(join(tmpdir(), 'sdlc-work-item-new-file-'));
    temporaryDirectories.push(requests);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const document = '---\ntitle: File request with origin\npriority: low\nauthoredBy: "sdlc-integrator: # merge"\nfromRepository: "other: repo #2"\n---\n\nBody.\n';
    const path = await writeRequestFile(requests, 'origin.md', document);

    await expect(main(['work-item', 'new', '--file', path, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.message).toBe(`${report.workItemId}: request: File request with origin`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    const committed = await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`]);
    expect(committed).toBe(document);
    const { frontMatter } = splitFrontMatter(committed);
    expect(frontMatter).toEqual({ title: 'File request with origin', priority: 'low', authoredBy: 'sdlc-integrator: # merge', fromRepository: 'other: repo #2' });
    expect(await validateAgainstSchema(REQUEST_SCHEMA_PATH, frontMatter)).toEqual([]);

    output.length = 0;
    await expect(inRepository(repositoryRoot, () => main(['work-item', 'list', '--work-item', report.workItemId, '--json']))).resolves.toBe(0);
    const listed = JSON.parse(output.join('\n')) as { items: Array<{ workItemId: string; status: string }>; findings: string[] };
    expect(listed.findings).toEqual([]);
    expect(listed.items).toEqual([expect.objectContaining({ workItemId: report.workItemId, status: 'written' })]);
  });

  // SDLC-TEST-CASE: WI-0150-10000000_TC-NEW-FILE-ORIGIN-REJECTED
  it('WI-0150-10000000_TC-NEW-FILE-ORIGIN-REJECTED refuses a --file request without its origin and origin options next to --file', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const conforming = await writeRequestFile(requests, 'conforming.md', '---\ntitle: T\npriority: high\nauthoredBy: a\nfromRepository: r\n---\n\nBody.\n');
    const before = await fileFixtureState(repositoryRoot);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const documents: ReadonlyArray<readonly [string, string]> = [
      ['two-keys.md', '---\ntitle: T\npriority: high\n---\n\nBody.\n'],
      ['no-author.md', '---\ntitle: T\npriority: high\nfromRepository: r\n---\n\nBody.\n'],
      ['no-repository.md', '---\ntitle: T\npriority: high\nauthoredBy: a\n---\n\nBody.\n'],
      ['empty-author.md', '---\ntitle: T\npriority: high\nauthoredBy: ""\nfromRepository: r\n---\n\nBody.\n'],
    ];
    const runs: Array<readonly [readonly string[], (line: string) => void]> = [];
    for (const [name, content] of documents) {
      const path = await writeRequestFile(requests, name, content);
      runs.push([['--file', path], (line) => {
        for (const part of [path, 'authoredBy', 'fromRepository']) expect(line, name).toContain(part);
      }]);
    }
    runs.push(
      [['--file', conforming, '--authored-by', 'a'], (line) => expect(line).toBe('--file cannot be combined with --authored-by.')],
      [['--file', conforming, '--from-repository', 'r'], (line) => expect(line).toBe('--file cannot be combined with --from-repository.')],
      [['--file', conforming, '--authored-by', 'a', '--from-repository', 'r'], (line) => expect(line).toBe('--file cannot be combined with --authored-by, --from-repository.')],
    );

    for (const [options, check] of runs) {
      output.length = 0;
      errors.length = 0;
      const name = options.join(' ');
      await expect(main(['work-item', 'new', ...options, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
      expect(output, name).toEqual([]);
      expect(errors, name).toHaveLength(1);
      check(errors[0] ?? '');
      expect(await fileFixtureState(repositoryRoot), name).toEqual(before);
    }
  });
});

describe('work-item-request schema acceptance mapping (WI-0265)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0265-10000000_TC-REQUEST-SCHEMA
  it('WI-0265-10000000_TC-REQUEST-SCHEMA accepts a valid acceptance mapping and rejects a malformed one in every request schema version', async () => {
    const versions = (await readdir(join(packageRoot, 'schemas', 'work-item-request'))).filter((name) => /^v[0-9]+$/u.test(name)).sort();
    expect(versions).toContain('v1');
    const base = { title: 'Decided request', priority: 'medium' };
    const full = {
      decision: 'accepted',
      reason: 'The request is a local read-only report command, inside SCOPE-1.',
      clauses: ['SCOPE-1', 'ROADMAP-2'],
      guidelinesVersion: 4,
      decidedBy: 'sdlc-request-acceptor',
      decidedAt: '2026-12-01T18:00:00Z',
    };
    const { clauses: _clauses, ...withoutClauses } = full;
    const valid: readonly Record<string, unknown>[] = [
      { ...base, acceptance: full },
      { ...base, acceptance: { ...withoutClauses, decision: 'rejected', guidelinesVersion: null } },
      { ...base, acceptance: { ...full, decidedAt: '2026-12-01T18:00:00.250Z' } },
      base,
    ];
    const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(full).filter(([name]) => name !== key));
    const invalid: readonly Record<string, unknown>[] = [
      { ...base, acceptance: { ...full, decision: 'deferred' } },
      { ...base, acceptance: without('reason') },
      { ...base, acceptance: { ...full, reason: '' } },
      { ...base, acceptance: without('guidelinesVersion') },
      { ...base, acceptance: without('decidedBy') },
      { ...base, acceptance: without('decidedAt') },
      { ...base, acceptance: { ...full, owner: 'someone' } },
      { ...base, acceptance: { ...full, guidelinesVersion: 0 } },
      { ...base, acceptance: { ...full, guidelinesVersion: '4' } },
      { ...base, acceptance: { ...full, decidedAt: 'yesterday' } },
      { ...base, acceptance: { ...full, clauses: [] } },
      { ...base, acceptance: { ...full, clauses: ['BOUND-2', 'BOUND-2'] } },
      { ...base, acceptance: 'accepted' },
    ];
    const definitions: unknown[] = [];
    for (const version of versions) {
      const path = `work-item-request/${version}/work-item-request.schema.json`;
      for (const document of valid) expect(await validateAgainstSchema(path, document), `${version} ${JSON.stringify(document)}`).toEqual([]);
      for (const document of invalid) expect((await validateAgainstSchema(path, document)).length, `${version} ${JSON.stringify(document)}`).toBeGreaterThan(0);
      const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', path), 'utf8')) as { properties: Record<string, unknown> };
      definitions.push(schema.properties.acceptance);
    }
    for (const definition of definitions) expect(definition).toEqual(definitions[0]);
    expect(definitions[0]).toBeDefined();
  });
});

const REQUEST_V2_SCHEMA_PATH = 'work-item-request/v2/work-item-request.schema.json';

/** Collapse runs of whitespace, so assertions on help text do not depend on line wrapping. */
function flat(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

/** FIX-NEW-REPOSITORY: the master tip, the checkout status, and the work-item directories of the checkout. */
async function overrideFixtureState(repositoryRoot: string): Promise<Record<string, unknown>> {
  return {
    master: await git(repositoryRoot, ['rev-parse', 'master']),
    status: await gitOutput(repositoryRoot, ['status', '--porcelain']),
    directories: (await readdir(join(repositoryRoot, '.docs', 'work-items'))).sort(),
  };
}

/**
 * Run `work-item new --title <title>` with each option list, and require one refusal line per run that contains
 * every expected text, with master, the checkout status and the work-item directories unchanged.
 */
async function expectOverrideRefusals(
  repositoryRoot: string,
  runs: ReadonlyArray<readonly [readonly string[], readonly string[]]>,
): Promise<void> {
  const before = await overrideFixtureState(repositoryRoot);
  const output: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
  for (const [options, expected] of runs) {
    const name = options.join(' ');
    output.length = 0;
    errors.length = 0;
    await expect(main(['work-item', 'new', '--title', 'Refused override', ...ORIGIN, ...options, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
    expect(output, name).toEqual([]);
    expect(errors, name).toHaveLength(1);
    expect(errors[0], name).not.toContain('\n');
    for (const text of expected) expect(errors[0], `${name}: names ${text}`).toContain(text);
    expect(await overrideFixtureState(repositoryRoot), name).toEqual(before);
  }
  vi.restoreAllMocks();
}

/** Run `work-item new` with captured output and return the committed front matter and body of the created request. */
async function createdRequest(repositoryRoot: string, options: readonly string[]): Promise<{ frontMatter: Record<string, unknown>; rest: string }> {
  const output: string[] = [];
  const errors: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
  try {
    await expect(main(['work-item', 'new', ...ORIGIN, ...options, '--repository-root', repositoryRoot, '--json']), errors.join('\n')).resolves.toBe(0);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const report = JSON.parse(output.join('\n')) as { requestPath: string };
  const document = splitFrontMatter(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`]));
  return { frontMatter: document.frontMatter as Record<string, unknown>, rest: document.rest };
}

describe('work-item new --override (WI-0174)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0174-10000000_TC-NEW-OVERRIDES
  it('WI-0174-10000000_TC-NEW-OVERRIDES writes typed overrides into workItemOverrides', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const options = ['--title', 'Milestone request', '--request', 'The request body.\n'];

    const overridden = await createdRequest(repositoryRoot, [
      ...options,
      '--override', '/context/mergeTarget/branch="master"',
      '--override', '/versionSuggestion={"impact":"minor"}',
      '--override', '/dependsOn=["WI-0001"]',
      '--override', '/objective="1"',
    ]);
    const overrides = overridden.frontMatter.workItemOverrides as Record<string, unknown>;
    expect(overrides).toEqual({ context: { mergeTarget: { branch: 'master' } }, versionSuggestion: { impact: 'minor' }, dependsOn: ['WI-0001'], objective: '1' });
    expect(typeof overrides.objective).toBe('string');
    expect(await validateAgainstSchema(REQUEST_V2_SCHEMA_PATH, overridden.frontMatter)).toEqual([]);

    const plain = await createdRequest(repositoryRoot, options);
    expect(Object.hasOwn(plain.frontMatter, 'workItemOverrides')).toBe(false);
    const { workItemOverrides: _overrides, ...others } = overridden.frontMatter;
    expect(others).toEqual(plain.frontMatter);
    expect(plain.frontMatter).toEqual({ title: 'Milestone request', priority: 'medium', authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository' });
    expect(overridden.rest).toBe(plain.rest);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-NEW-OVERRIDE-HELP
  it('WI-0174-10000000_TC-NEW-OVERRIDE-HELP documents --override and its JSON value in work-item new --help only', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);
    const help = output.join('\n');
    const usage = flat(help.split('\n\n')[0] ?? '');
    expect(usage).toContain('[--override <pointer>=<json>]...');
    const lines = help.split('\n');
    const start = lines.findIndex((line) => /^\s+--override <pointer>=<json>\s+\S/u.test(line));
    expect(start, help).toBeGreaterThanOrEqual(0);
    const end = lines.findIndex((line, index) => index > start && /^\s+-/u.test(line));
    const option = flat(lines.slice(start, end).join(' '));
    expect(option).toContain('Repeatable.');
    expect(option).toMatch(/\bthe value is JSON\b/u);
    expect(option).toMatch(/\ba string value is written as a quoted JSON string\b/u);
    expect(flat(help)).toContain(`--override '/context/mergeTarget/branch="master"'`);

    output.length = 0;
    await expect(main(['work-item', 'new', 'edit', '--help'])).resolves.toBe(0);
    expect(output.join('\n')).not.toContain('--override');
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-NEW-OVERRIDE-SYNTAX
  it('WI-0174-10000000_TC-NEW-OVERRIDE-SYNTAX refuses malformed overrides without mutation', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    await expectOverrideRefusals(repositoryRoot, [
      [['--override', '/type'], ['--override', '/type']],
      [['--override', 'context/mergeTarget/branch="master"'], ['--override', 'context/mergeTarget/branch']],
      [['--override', '/context/mergeTarget/branch=master'], ['--override', '/context/mergeTarget/branch']],
      [['--override', '/type="a"', '--override', '/type="b"'], ['--override', '/type']],
      [
        ['--override', '/context={"mergeTarget":{"branch":"master"}}', '--override', '/context/mergeTarget/branch="master"'],
        ['--override', '/context ', '/context/mergeTarget/branch'],
      ],
    ]);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-REQUEST-SCHEMA-V2
  it('WI-0174-10000000_TC-REQUEST-SCHEMA-V2 adds workItemOverrides to every v1 property in the work-item-request/v2 schema', async () => {
    const v1 = JSON.parse(await readFile(join(packageRoot, 'schemas', REQUEST_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    const v2 = JSON.parse(await readFile(join(packageRoot, 'schemas', REQUEST_V2_SCHEMA_PATH), 'utf8')) as Record<string, any>;
    expect(v1.$id).toBe('https://schemas.handschuh.dev/sdlc/work-item-request/v1');
    expect(v2.$id).toBe('https://schemas.handschuh.dev/sdlc/work-item-request/v2');
    expect(v2.type).toBe('object');
    expect(v2.additionalProperties).toBe(false);
    expect(v2.required).toEqual(v1.required);
    expect(Object.keys(v2.properties).sort()).toEqual([...Object.keys(v1.properties), 'workItemOverrides'].sort());
    for (const [name, definition] of Object.entries(v1.properties)) expect(v2.properties[name], name).toEqual(definition);
    expect(v2.properties.workItemOverrides.type).toBe('object');
    expect(v1.properties.workItemOverrides).toBeUndefined();
    for (const example of v2.examples ?? []) expect(await validateAgainstSchema(REQUEST_V2_SCHEMA_PATH, example), JSON.stringify(example)).toEqual([]);

    const document = { title: 'Request', priority: 'medium', workItemOverrides: { context: { mergeTarget: { branch: 'master' } } } };
    expect(await validateAgainstSchema(REQUEST_V2_SCHEMA_PATH, document)).toEqual([]);
    expect((await validateAgainstSchema(REQUEST_SCHEMA_PATH, document)).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(REQUEST_V2_SCHEMA_PATH, { ...document, workItemOverrides: 'x' })).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-NEW-OVERRIDE-REFUSED
  it('WI-0174-10000000_TC-NEW-OVERRIDE-REFUSED refuses overrides of identity and lifecycle members', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    await expectOverrideRefusals(repositoryRoot, [
      [['--override', '/workItemId="WI-9999"'], ['/workItemId']],
      [['--override', '/status="complete"'], ['/status']],
      [['--override', '/request={"source":"x"}'], ['/request']],
      [['--override', '/request/text="x"'], ['/request/text']],
      [['--override', '/request/sha256="x"'], ['/request/sha256']],
      [['--override', '/context/branch/created=true'], ['/context/branch/created']],
      [['--override', '/title="x"'], ['/title']],
      [['--override', '/priority="high"'], ['/priority']],
      [['--override', '/context={"branch":{"created":false}}'], ['/context/branch/created']],
    ]);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-NEW-OVERRIDE-SCHEMA
  it('WI-0174-10000000_TC-NEW-OVERRIDE-SCHEMA refuses overrides the work-item schema rejects at their place', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    await expectOverrideRefusals(repositoryRoot, [
      [['--override', '/nonsense=1'], ['/nonsense']],
      [['--override', '/context/mergeTarget/remote="origin"'], ['/context/mergeTarget/remote']],
      [['--override', '/versionSuggestion/impact="huge"'], ['/versionSuggestion/impact']],
      [['--override', '/dependsOn="WI-0001"'], ['/dependsOn']],
    ]);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-UNCHECKABLE-OVERRIDE
  it('WI-0174-10000000_TC-UNCHECKABLE-OVERRIDE writes a schema-valid merge target and leaves the branch policy to validation', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main([
      'work-item', 'new', '--title', 'Milestone work', ...ORIGIN, '--override', '/context/mergeTarget/branch="milestone-1"', '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);
    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string };
    const { frontMatter } = splitFrontMatter(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`]));
    expect((frontMatter as Record<string, any>).workItemOverrides).toEqual({ context: { mergeTarget: { branch: 'milestone-1' } } });

    // The planner writes the override into a work-item.json that the work-item/v4 schema accepts.
    const record = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
    delete record.baseline;
    delete record.dependsOn;
    record.schema = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
    record.workItemId = report.workItemId;
    record.status = 'planned';
    record.title = 'Milestone work';
    record.repository = { root: repositoryRoot, authority: 'local' };
    record.context = { mergeTarget: { branch: 'milestone-1' }, branch: { name: `${report.workItemId}-milestone-work`, created: false, rationale: 'Fixture context branch.' } };
    record.stepsPath = `.docs/work-items/${report.workItemId}/steps/`;
    const directory = join(repositoryRoot, '.docs', 'work-items', report.workItemId);
    await mkdir(join(directory, 'steps'), { recursive: true });
    await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(record, null, 2)}\n`);
    expect(await validateAgainstSchema('work-item/v4/work-item.schema.json', record, packageRoot)).toEqual([]);
    expect(await readFile(join(directory, 'work-item-request.md'), 'utf8')).toContain('milestone-1');

    const validation = await validateWorkItem(repositoryRoot, report.workItemId, undefined, packageRoot);
    const object = validation.objects.find((candidate) => candidate.objectType === 'work-item')!;
    expect(object.findings).toContain('Branch policy: mergeTarget.branch must be exactly main or master; received milestone-1.');
    expect(object.findings.filter((finding) => finding.startsWith('Override policy:'))).toEqual([]);
    expect(validation.valid).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-DEPENDS-ON-CONFLICT
  it('WI-0174-10000000_TC-DEPENDS-ON-CONFLICT refuses --depends-on with an override of /dependsOn', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    await expectOverrideRefusals(repositoryRoot, [
      [['--depends-on', 'WI-0001', '--override', '/dependsOn=["WI-0002"]'], ['--depends-on', '/dependsOn']],
      [['--depends-on', 'WI-0001', '--override', '/dependsOn=[]'], ['--depends-on', '/dependsOn']],
    ]);

    const created = await createdRequest(repositoryRoot, ['--title', 'Typed dependency', '--depends-on', 'WI-0001', '--override', '/type="x"']);
    expect(created.frontMatter).toEqual({ title: 'Typed dependency', priority: 'medium', authoredBy: 'work-item-new-tests', fromRepository: 'fixture-repository', dependsOn: ['WI-0001'], workItemOverrides: { type: 'x' } });
  });

  // SDLC-TEST-CASE: WI-0174-10000000_TC-FILE-OVERRIDES
  it('WI-0174-10000000_TC-FILE-OVERRIDES applies the override refusals to a --file request and refuses --file with --override', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const conforming = await writeRequestFile(requests, 'conforming.md', CONFORMING_REQUEST);
    const documents: ReadonlyArray<readonly [string, string, readonly string[]]> = [
      ['lifecycle.md', '---\ntitle: Status override\npriority: medium\nauthoredBy: a\nfromRepository: r\nworkItemOverrides:\n  status: complete\n---\n\nBody.\n', ['/status']],
      ['created.md', '---\ntitle: Created override\npriority: medium\nauthoredBy: a\nfromRepository: r\nworkItemOverrides:\n  context:\n    branch:\n      created: true\n---\n\nBody.\n', ['/context/branch/created']],
      ['impact.md', '---\ntitle: Impact override\npriority: medium\nauthoredBy: a\nfromRepository: r\nworkItemOverrides:\n  versionSuggestion:\n    impact: huge\n---\n\nBody.\n', ['/versionSuggestion/impact']],
      ['undefined.md', '---\ntitle: Undefined override\npriority: medium\nauthoredBy: a\nfromRepository: r\nworkItemOverrides:\n  nonsense: 1\n---\n\nBody.\n', ['/nonsense']],
      ['depends.md', '---\ntitle: Depends override\npriority: medium\nauthoredBy: a\nfromRepository: r\ndependsOn:\n  - WI-0001\nworkItemOverrides:\n  dependsOn: [WI-0003]\n---\n\nBody.\n', ['dependsOn', '/dependsOn']],
    ];
    const before = await fileFixtureState(repositoryRoot);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const runs: Array<readonly [readonly string[], readonly string[]]> = [[['--file', conforming, '--override', '/type="x"'], ['--file', '--override']]];
    for (const [name, content, expected] of documents) runs.push([['--file', await writeRequestFile(requests, name, content)], [name, ...expected]]);

    for (const [options, expected] of runs) {
      const name = options.join(' ');
      output.length = 0;
      errors.length = 0;
      await expect(main(['work-item', 'new', ...options, '--repository-root', repositoryRoot]), name).resolves.toBe(1);
      expect(output, name).toEqual([]);
      expect(errors, name).toHaveLength(1);
      expect(errors[0], name).not.toContain('\n');
      for (const text of expected) expect(errors[0], `${name}: names ${text}`).toContain(text);
      expect(await fileFixtureState(repositoryRoot), name).toEqual(before);
    }

    const accepted = '---\ntitle: Accepted override\npriority: low\nauthoredBy: a\nfromRepository: r\nworkItemOverrides:\n  type: feature\n  context:\n    mergeTarget:\n      branch: master\n---\n\nBody.\n';
    output.length = 0;
    await expect(main(['work-item', 'new', '--file', await writeRequestFile(requests, 'accepted.md', accepted), '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);
    const report = JSON.parse(output.join('\n')) as { requestPath: string };
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(accepted);
  });
});

describe('work-item new allocates identifiers of any digit count (WI-0162)', { timeout: 60_000 }, () => {
  interface NewReport { schema: string; workItemId: string; requestPath: string; commit: string; message: string }

  async function createReport(repositoryRoot: string, title: string): Promise<NewReport> {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main(['work-item', 'new', '--title', title, ...ORIGIN, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);
    vi.restoreAllMocks();
    return JSON.parse(output.join('\n')) as NewReport;
  }

  // SDLC-TEST-CASE: WI-0162-10000000_TC-ALLOC-GROWTH
  it('WI-0162-10000000_TC-ALLOC-GROWTH allocates WI-10000 after WI-9999 and WI-10001 after WI-10000, with reports valid against cli-work-item-new/v1', async () => {
    const title = 'Past four digits';
    const first = await createWorkItemFixture(['WI-0001', 'WI-9999']);
    const report = await createReport(first, title);
    expect(report.workItemId).toBe('WI-10000');
    expect(report.requestPath).toBe('.docs/work-items/WI-10000/work-item-request.md');
    expect(report.message).toBe(`WI-10000: request: ${title}`);
    expect(await git(first, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await git(first, ['rev-parse', 'master'])).toBe(report.commit);
    expect(await git(first, ['diff-tree', '--no-commit-id', '--name-only', '-r', report.commit])).toBe(report.requestPath);
    expect(await git(first, ['show', `master:${report.requestPath}`])).toContain(`title: ${title}`);
    expect(await validateAgainstSchema(RESPONSE_SCHEMA_PATH, report)).toEqual([]);

    const second = await createWorkItemFixture(['WI-9999', 'WI-10000']);
    const next = await createReport(second, title);
    expect(next.workItemId).toBe('WI-10001');
    expect(next.requestPath).toBe('.docs/work-items/WI-10001/work-item-request.md');
    expect(await validateAgainstSchema(RESPONSE_SCHEMA_PATH, next)).toEqual([]);

    for (const workItemId of ['WI-12', 'WI-00012']) {
      const copy = { ...report, workItemId, requestPath: `.docs/work-items/${workItemId}/work-item-request.md`, message: `${workItemId}: request: ${title}` };
      expect(await validateAgainstSchema(RESPONSE_SCHEMA_PATH, copy), workItemId).toEqual([]);
    }
    expect((await validateAgainstSchema(RESPONSE_SCHEMA_PATH, { ...report, workItemId: 'WI-12a' })).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(RESPONSE_SCHEMA_PATH, { ...report, requestPath: '.docs/work-items/WI-/work-item-request.md' })).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0162-10000000_TC-ALLOC-ANY-WIDTH
  it('WI-0162-10000000_TC-ALLOC-ANY-WIDTH keeps four-digit padding at WI-1000 and counts directories of any digit count by value', async () => {
    const padded = await createReport(await createWorkItemFixture(['WI-0001', 'WI-0999']), 'Four digits');
    expect(padded.workItemId).toBe('WI-1000');
    expect(padded.requestPath).toBe('.docs/work-items/WI-1000/work-item-request.md');

    const mixed = await createReport(await createWorkItemFixture(['WI-0003', 'WI-12', 'WI-00007']), 'Mixed widths');
    expect(mixed.workItemId).toBe('WI-0013');
    expect(mixed.requestPath).toBe('.docs/work-items/WI-0013/work-item-request.md');
  });
});

const FRONT_MATTER_REFUSAL = '--request content begins with a front-matter block (a --- line, a YAML mapping, and a closing --- line); pass the request body alone, without the front matter.';

describe('work-item new refuses --request content that begins with front matter (WI-0224)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0224-10000000_TC-NEW-FRONT-MATTER-REFUSED
  it('WI-0224-10000000_TC-NEW-FRONT-MATTER-REFUSED work-item new refuses --request content that begins with a front-matter block', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const complete = await writeRequestFile(requests, 'complete.md', '---\ntitle: Conforming request\npriority: medium\n---\n\n# Details\n\nBody.\n');
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    for (const request of [['--request', complete], ['--request=---\nowner: someone\n---\n\nBody.\n']]) {
      const before = await fileFixtureState(repositoryRoot);
      output.length = 0;
      errors.length = 0;
      await expect(main(['work-item', 'new', '--title', 'Refused', ...ORIGIN, ...request, '--repository-root', repositoryRoot]), request.join(' ')).resolves.toBe(1);
      expect(output).toEqual([]);
      expect(errors).toEqual([FRONT_MATTER_REFUSAL]);
      expect(await fileFixtureState(repositoryRoot)).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0224-10000000_TC-NEW-DASH-LINES-ACCEPTED
  it('WI-0224-10000000_TC-NEW-DASH-LINES-ACCEPTED work-item new accepts --request content with --- lines after its first line unchanged', async () => {
    const { repositoryRoot } = await createFileFixture();
    const content = 'First paragraph.\n\n---\n\nSecond paragraph.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'new', '--title', 'Kept', ...ORIGIN, '--request', content, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);
    const report = JSON.parse(output.join('\n')) as { requestPath: string };
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`---\ntitle: Kept\npriority: medium\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\n${content}`);
  });
});

describe('work-item new --message-line (WI-0235)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0235-10000000_TC-MESSAGE-LINES
  it('WI-0235-10000000_TC-MESSAGE-LINES writes the message lines after the subject and a blank line in the one request commit, with --title and with --file, and leaves the commit without the option as the subject alone', async () => {
    const { repositoryRoot, requests } = await createFileFixture();
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const message = (commit: string): Promise<string> => gitOutput(repositoryRoot, ['log', '-1', '--format=%B', commit]);
    const title = 'Request with message lines';
    const text = 'The request text.';

    const parent = await git(repositoryRoot, ['rev-parse', 'master']);
    await expect(main([
      'work-item', 'new', '--title', title, ...ORIGIN, '--request', text, '--message-line', 'Request-Draft: first', '--message-line', 'Second: line', '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);
    const titled = JSON.parse(output.join('\n')) as { requestPath: string; commit: string; message: string };
    expect(titled.message, 'the report keeps the subject').toBe(`WI-0004: request: ${title}`);
    expect(await git(repositoryRoot, ['rev-parse', 'master']), 'master is at the reported commit').toBe(titled.commit);
    expect(await git(repositoryRoot, ['rev-list', '--count', `${parent}..master`]), 'exactly one commit').toBe('1');
    expect(await git(repositoryRoot, ['rev-parse', `${titled.commit}^`]), 'its parent is the previous tip').toBe(parent);
    expect((await message(titled.commit)).trimEnd()).toBe(`WI-0004: request: ${title}\n\nRequest-Draft: first\nSecond: line`);
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', titled.commit])).toBe(titled.requestPath);
    const withLines = await gitOutput(repositoryRoot, ['show', `master:${titled.requestPath}`]);

    output.length = 0;
    await expect(main(['work-item', 'new', '--title', title, ...ORIGIN, '--request', text, '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);
    const plain = JSON.parse(output.join('\n')) as { requestPath: string; commit: string; message: string };
    expect(plain.message).toBe(`WI-0005: request: ${title}`);
    expect((await message(plain.commit)).trimEnd(), 'without the option the message is the subject').toBe(plain.message);
    expect(await gitOutput(repositoryRoot, ['show', `master:${plain.requestPath}`]), 'the request document is the same as without the option').toBe(withLines);

    const document = '---\ntitle: File request with a line\npriority: low\nauthoredBy: work-item-new-tests\nfromRepository: fixture-repository\n---\n\nFile body.\n';
    const path = await writeRequestFile(requests, 'request.md', document);
    const beforeFile = await git(repositoryRoot, ['rev-parse', 'master']);
    output.length = 0;
    await expect(main(['work-item', 'new', '--file', path, '--message-line', 'Only: line', '--repository-root', repositoryRoot, '--json'])).resolves.toBe(0);
    const filed = JSON.parse(output.join('\n')) as { requestPath: string; commit: string; message: string };
    expect(filed.message).toBe('WI-0006: request: File request with a line');
    expect(await git(repositoryRoot, ['rev-list', '--count', `${beforeFile}..master`]), 'exactly one commit').toBe('1');
    expect((await message(filed.commit)).trimEnd()).toBe('WI-0006: request: File request with a line\n\nOnly: line');
    expect(await gitOutput(repositoryRoot, ['show', `master:${filed.requestPath}`]), 'the file is committed unchanged').toBe(document);
  });

  // SDLC-TEST-CASE: WI-0235-10000000_TC-MESSAGE-LINE-REFUSED
  it('WI-0235-10000000_TC-MESSAGE-LINE-REFUSED does not let --message-line bypass the missing title and work-item new edit rejects it as unknown', async () => {
    const { repositoryRoot } = await createFileFixture();
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    await expect(main(['work-item', 'new', '--title', 'Editable request', ...ORIGIN, '--request', 'Body.', '--repository-root', repositoryRoot])).resolves.toBe(0);
    output.length = 0;
    const before = await fileFixtureState(repositoryRoot);

    await expect(main(['work-item', 'new', '--message-line', 'Request-Draft: k', '--repository-root', repositoryRoot])).resolves.toBe(1);
    expect(errors).toEqual(['Missing required argument: title']);
    expect(await fileFixtureState(repositoryRoot)).toEqual(before);

    errors.length = 0;
    await expect(main(['work-item', 'new', 'edit', '--work-item', 'WI-0004', '--title', 'Edited', '--message-line', 'Request-Draft: k', '--repository-root', repositoryRoot])).resolves.toBe(1);
    expect(errors, 'yargs names a hyphenated unknown option with its camel-case alias').toEqual(['Unknown arguments: message-line, messageLine']);
    expect(output).toEqual([]);
    expect(await fileFixtureState(repositoryRoot)).toEqual(before);
  });
});
