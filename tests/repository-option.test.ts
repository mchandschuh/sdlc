import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { Git } from '../src/git/index.js';

// WI-0138: `sdlc --repository <name>` selects a repository registered in the `repositories` map of
// ~/.sdlc/config.json, which installers wrote before WI-0281 replaced it with ~/.sdlc/registry.json and which is read
// only while that registry does not exist. Every fixture is a temporary repository
// or a temporary HOME; the user's HOME, SDLC_CONFIG and the repository's own .docs data are never read.

const execFileAsync = promisify(execFile);
const CONFIG_SCHEMA = 'sdlc-config/v1/sdlc-config.schema.json';
const temporaryDirectories: string[] = [];

interface TwoRepositories {
  /** Repository A, registered in the HOME configuration under `name`. */
  readonly a: string;
  /** Repository B, the caller's repository; it is not registered. */
  readonly b: string;
  readonly name: string;
  readonly home: string;
  readonly configPath: string;
  readonly parent: string;
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  return result.stdout.trim();
}

async function gitOutput(repositoryRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function createRepository(parent: string, directory: string, workItemId: string): Promise<string> {
  const repositoryRoot = join(parent, directory);
  await mkdir(repositoryRoot, { recursive: true });
  await Git.createRepository({ path: repositoryRoot, initialBranch: 'master' });
  await git(repositoryRoot, ['config', 'user.email', 'repository-option-tests@example.invalid']);
  await git(repositoryRoot, ['config', 'user.name', 'repository option tests']);
  await writeFile(join(repositoryRoot, 'README.md'), `${directory}\n`);
  const workItemDirectory = join(repositoryRoot, '.docs', 'work-items', workItemId);
  await mkdir(workItemDirectory, { recursive: true });
  await writeFile(join(workItemDirectory, 'work-item-request.md'), `---\ntitle: ${directory} request\npriority: medium\n---\n\nA request of ${directory}.\n`);
  await git(repositoryRoot, ['add', '--', '.']);
  await git(repositoryRoot, ['commit', '--quiet', '-m', 'fixture']);
  return repositoryRoot;
}

/**
 * FIX-TWO-REPOSITORIES: repositories A (with WI-0001) and B (with WI-0007) on master, and a HOME whose
 * ~/.sdlc/config.json holds the `repositories` map naming A, as the installer wrote it before the registry existed.
 */
async function createTwoRepositories(): Promise<TwoRepositories> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-repository-option-')));
  temporaryDirectories.push(parent);
  const a = await createRepository(parent, 'repository-a', 'WI-0001');
  const b = await createRepository(parent, 'repository-b', 'WI-0007');
  const home = join(parent, 'home');
  await mkdir(home, { recursive: true });
  // The ~/.sdlc/config.json that installers wrote before the registry (WI-0281) existed: the `repositories` map.
  const configPath = join(home, '.sdlc', 'config.json');
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: { [basename(a)]: a } }, null, 2)}\n`);
  return { a, b, name: basename(a), home, configPath, parent };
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

async function inRepository<T>(repositoryRoot: string, callback: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  try {
    process.chdir(repositoryRoot);
    return await callback();
  } finally {
    process.chdir(originalCwd);
  }
}

/** Run `main(args)` in `cwd` with `home` as HOME and SDLC_CONFIG unset, capturing console output. */
async function run(args: readonly string[], cwd: string, home: string): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    const code = await withEnvironment({ HOME: home, SDLC_CONFIG: undefined }, () => inRepository(cwd, () => main(args)));
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

async function branches(repositoryRoot: string): Promise<string> {
  return gitOutput(repositoryRoot, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']);
}

function workItemIds(stdout: string): string[] {
  return (JSON.parse(stdout) as { items: { workItemId: string }[] }).items.map((item) => item.workItemId);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('WI-0138 repository registry configuration', () => {
  // SDLC-TEST-CASE: WI-0138-10000000_TC-CONFIG-SCHEMA
  it('WI-0138-10000000_TC-CONFIG-SCHEMA accepts the installer-written registry and rejects a relative registered path', async () => {
    const fixture = await createTwoRepositories();
    const config = JSON.parse(await readFile(fixture.configPath, 'utf8')) as Record<string, unknown>;
    expect(config).toEqual({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: { [fixture.name]: fixture.a } });
    await expect(validateAgainstSchema(CONFIG_SCHEMA, config)).resolves.toEqual([]);
    const relative = { ...config, repositories: { [fixture.name]: 'relative/repository-a' } };
    expect((await validateAgainstSchema(CONFIG_SCHEMA, relative)).length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0138-10000000_TC-CONFIG-PLAIN-COMMAND
  it('WI-0138-10000000_TC-CONFIG-PLAIN-COMMAND runs a command without --repository unchanged with an installer-written config', async () => {
    const fixture = await createTwoRepositories();
    // The configuration holds the registry, so the CLI must accept the `repositories` property.
    expect((JSON.parse(await readFile(fixture.configPath, 'utf8')) as { repositories?: unknown }).repositories).toEqual({ [fixture.name]: fixture.a });
    const emptyHome = join(fixture.parent, 'home-empty');
    await mkdir(emptyHome, { recursive: true });
    const configured = await run(['work-item', 'list', '--json'], fixture.a, fixture.home);
    const unconfigured = await run(['work-item', 'list', '--json'], fixture.a, emptyHome);
    expect(configured.code, configured.stderr).toBe(0);
    expect(unconfigured.code, unconfigured.stderr).toBe(0);
    expect(configured.stdout).toBe(unconfigured.stdout);
  });
});

describe('WI-0138 sdlc --repository <name>', () => {
  // SDLC-TEST-CASE: WI-0138-10000000_TC-REPOSITORY-LIST
  it('WI-0138-10000000_TC-REPOSITORY-LIST runs a read command on the registered repository', async () => {
    const fixture = await createTwoRepositories();
    const result = await run(['--repository', fixture.name, 'work-item', 'list', '--json'], fixture.b, fixture.home);
    expect(result.code, result.stderr).toBe(0);
    expect(workItemIds(result.stdout)).toEqual(['WI-0001']);
  });

  // SDLC-TEST-CASE: WI-0138-10000000_TC-REPOSITORY-NEW
  it('WI-0138-10000000_TC-REPOSITORY-NEW files a work-item request in the registered repository from a file relative to the caller', async () => {
    const fixture = await createTwoRepositories();
    const callerDirectory = join(fixture.b, 'notes');
    await mkdir(callerDirectory, { recursive: true });
    const requestContent = 'The request body read from the caller repository.\n';
    await writeFile(join(callerDirectory, 'bug.md'), requestContent);
    const masterBefore = await git(fixture.a, ['rev-parse', 'master']);
    const branchesBefore = await branches(fixture.b);
    const headBefore = await git(fixture.b, ['rev-parse', 'HEAD']);
    const statusBefore = await gitOutput(fixture.b, ['status', '--porcelain', '--untracked-files=all']);

    const title = 'Filed from repository B';
    const result = await run(
      ['--repository', fixture.name, 'work-item', 'new', '--title', title, '--authored-by', 'repository-option-tests', '--from-repository', 'repository-b', '--request', 'notes/bug.md', '--priority', 'high', '--json'],
      fixture.b,
      fixture.home,
    );

    expect(result.code, result.stderr).toBe(0);
    expect(await git(fixture.a, ['rev-parse', 'master^'])).toBe(masterBefore);
    const changed = await git(fixture.a, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'master']);
    expect(changed).toBe('.docs/work-items/WI-0002/work-item-request.md');
    expect(await git(fixture.a, ['show', `master:${changed}`])).toBe(`---\ntitle: ${title}\npriority: high\nauthoredBy: repository-option-tests\nfromRepository: repository-b\n---\n\n${requestContent.trimEnd()}`);
    expect(await branches(fixture.b)).toBe(branchesBefore);
    expect(await git(fixture.b, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(await gitOutput(fixture.b, ['status', '--porcelain', '--untracked-files=all'])).toBe(statusBefore);
  });

  // SDLC-TEST-CASE: WI-0138-10000000_TC-REPOSITORY-POSITION
  it('WI-0138-10000000_TC-REPOSITORY-POSITION treats --repository after the command as an unknown option', async () => {
    const fixture = await createTwoRepositories();
    const before = [await branches(fixture.a), await branches(fixture.b)];
    const result = await run(['work-item', 'new', '--repository', fixture.name, '--title', 'Misplaced option'], fixture.b, fixture.home);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Unknown option: --repository');
    expect([await branches(fixture.a), await branches(fixture.b)]).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0138-10000000_TC-REPOSITORY-UNRESOLVED
  it('WI-0138-10000000_TC-REPOSITORY-UNRESOLVED fails before any command runs for an unregistered name, a missing name, or a missing directory', async () => {
    const fixture = await createTwoRepositories();
    const missing = join(fixture.parent, 'removed-repository');
    const config = JSON.parse(await readFile(fixture.configPath, 'utf8')) as { repositories: Record<string, string> };
    const before = [await branches(fixture.a), await branches(fixture.b)];

    const unregistered = await run(['--repository', 'unregistered', 'work-item', 'new', '--title', 'Unregistered'], fixture.b, fixture.home);
    const noName = await run(['--repository'], fixture.b, fixture.home);
    await writeFile(fixture.configPath, `${JSON.stringify({ ...config, repositories: { ...config.repositories, removed: missing } }, null, 2)}\n`);
    const removed = await run(['--repository', 'removed', 'work-item', 'new', '--title', 'Removed'], fixture.b, fixture.home);

    for (const [result, text] of [[unregistered, 'unregistered'], [noName, '--repository'], [removed, missing]] as const) {
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr.split('\n'), result.stderr).toHaveLength(1);
      expect(result.stderr).toContain(text);
      expect(result.stdout).toBe('');
    }
    expect([await branches(fixture.a), await branches(fixture.b)]).toEqual(before);
  });
});
