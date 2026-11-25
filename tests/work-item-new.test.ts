import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { Git } from '../src/git/index.js';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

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
  it('creates a titled inline request from the master allocation while preserving the active worktree', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001', 'WI-0003'], ['WI-0099']);
    const activeChange = join(repositoryRoot, 'active-change.txt');
    const trackedChange = join(repositoryRoot, 'README.md');
    await writeFile(activeChange, 'leave this change alone\n');
    await writeFile(trackedChange, 'leave this tracked change alone\n');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    const title = 'Inline request title';
    const request = 'Inline request content';
    await expect(inRepository(repositoryRoot, () => main([
      'work-item', 'new', '--title', title, '--request', request, '--repository-root', repositoryRoot, '--json',
    ]))).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { schema: string; workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-new/v1');
    expect(report.workItemId).toBe('WI-0004');
    expect(report.requestPath).toBe('.docs/work-items/WI-0004/work-item-request.md');
    expect(report.message).toBe('WI-0004: request: Inline request title');
    expect(await git(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`# ${title}\n\n${request}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await git(repositoryRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', report.commit])).toBe(report.requestPath);
    expect(await git(repositoryRoot, ['ls-tree', '-r', '--name-only', 'master', '--', '.docs/work-items/WI-0004'])).toBe(report.requestPath);
    expect(await readFile(activeChange, 'utf8')).toBe('leave this change alone\n');
    expect(await readFile(trackedChange, 'utf8')).toBe('leave this tracked change alone\n');
    expect(await readFile(join(repositoryRoot, report.requestPath), 'utf8')).toBe(`# ${title}\n\n${request}`);
  });

  it('formats file input below the title without changing request content', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const source = join(repositoryRoot, 'request.md');
    const content = '12345678901234567890123456789012345678901234567890extra content\n';
    await writeFile(source, content);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    const title = 'File-backed request';
    await expect(main([
      'work-item', 'new', '--title', title, '--request', source, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.workItemId).toBe('WI-0002');
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`# ${title}\n\n${content}`);
    expect(report.message).toBe(`WI-0002: request: ${title}`);
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await readFile(source, 'utf8')).toBe(content);
  });

  it('accepts long multiline inline request content instead of treating it as a path', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const title = 'Long inline request';
    const request = `## Details\n\n${'Detail content. '.repeat(400)}`;
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', title, '--request', request, '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { requestPath: string; message: string };
    expect(report.message).toBe('WI-0002: request: Long inline request');
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe(`# ${title}\n\n${request}`);
  });

  it('creates a request directly from the master worktree while preserving unrelated changes', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001']);
    const activeChange = join(repositoryRoot, 'active-change.txt');
    const trackedChange = join(repositoryRoot, 'README.md');
    await writeFile(activeChange, 'leave this change alone\n');
    await writeFile(trackedChange, 'leave this tracked change alone\n');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Master request', '--request', 'Created from master', '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { workItemId: string; requestPath: string; commit: string; message: string };
    expect(report.workItemId).toBe('WI-0002');
    expect(report.message).toBe('WI-0002: request: Master request');
    expect(await git(repositoryRoot, ['symbolic-ref', '--short', 'HEAD'])).toBe('master');
    expect(await git(repositoryRoot, ['show', `HEAD:${report.requestPath}`])).toBe('# Master request\n\nCreated from master');
    expect(await git(repositoryRoot, ['show', '--format=%s', '--no-patch', report.commit])).toBe(report.message);
    expect(await git(repositoryRoot, ['status', '--short'])).toBe('M README.md\n?? active-change.txt');
    await expect(lstat(join(repositoryRoot, report.requestPath))).resolves.toBeDefined();
  });

  it('refuses to overwrite an allocated identifier that exists only in the active worktree', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0002']);
    const parent = await git(repositoryRoot, ['rev-parse', 'master']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Do not overwrite', '--repository-root', repositoryRoot,
    ])).resolves.toBe(1);

    expect(errors.at(-1)).toContain('Work-item directory already exists: WI-0002');
    expect(await git(repositoryRoot, ['rev-parse', 'master'])).toBe(parent);
    expect(await readFile(join(repositoryRoot, '.docs', 'work-items', 'WI-0002', 'work-item.json'), 'utf8')).toContain('WI-0002');
  });

  it('creates a request with an optional request body', async () => {
    const repositoryRoot = await createWorkItemFixture(['WI-0001'], ['WI-0099']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([
      'work-item', 'new', '--title', 'Title only', '--repository-root', repositoryRoot, '--json',
    ])).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { requestPath: string; message: string };
    expect(report.message).toBe('WI-0002: request: Title only');
    expect(await gitOutput(repositoryRoot, ['show', `master:${report.requestPath}`])).toBe('# Title only\n\n');
  });

  it('exposes the updated command-specific usage', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'new', '--help'])).resolves.toBe(0);

    expect(output.join('\n')).toContain('Usage: sdlc work-item new --title <title> [--request <request | file path>]');
  });

  it.each([
    ['missing title', ['work-item', 'new']],
    ['empty title', ['work-item', 'new', '--title', '   ']],
    ['empty request', ['work-item', 'new', '--title', 'Title', '--request', '   ']],
    ['duplicate title option', ['work-item', 'new', '--title', 'one', '--title', 'two']],
    ['duplicate request option', ['work-item', 'new', '--title', 'Title', '--request', 'one', '--request', 'two']],
  ] as const)('rejects %s before repository mutation', async (_name, args) => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(args)).resolves.toBe(1);

    expect(errors.at(-1)).toMatch(/title|request|Usage/u);
  });
});