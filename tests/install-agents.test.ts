import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly agents: string;
  readonly installer: string;
}

/** A temporary sdlc-shaped repository (scripts/ and optionally .claude/agents/) with its own HOME. */
async function createFixture(options: { readonly withAgents: boolean } = { withAgents: true }): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-install-agents-'));
  temporaryDirectories.push(root);
  const home = join(root, 'home');
  const agents = join(root, '.claude', 'agents');
  const installer = join(root, 'scripts/install.mjs');
  await mkdir(join(root, 'scripts'), { recursive: true });
  for (const name of ['install.mjs', 'git_hooks.mjs']) await writeFile(join(root, 'scripts', name), await readFile(join(process.cwd(), 'scripts', name)));
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout and a runnable CLI.
  await mkdir(join(root, 'dist'));
  await mkdir(join(root, 'bin'));
  await writeFile(join(root, 'bin/cli.js'), 'process.exitCode = 0;\n');
  if (options.withAgents) {
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, 'fixture-agent.md'), '---\nname: fixture-agent\ndescription: fixture\n---\nfixture\n');
  }
  await execFileAsync('git', ['init', '--quiet'], { cwd: root });
  return { root, home, agents, installer };
}

async function install(fixture: Fixture, args: readonly string[] = [], cwd = fixture.root) {
  const { stdout } = await execFileAsync(process.execPath, [fixture.installer, '--link-source', ...args], { cwd, env: { ...process.env, HOME: fixture.home } });
  return JSON.parse(stdout) as { agents: { status: string; path?: string; target?: string; reason?: string } };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('install.mjs agent definitions link', () => {
  it('links ~/.claude/agents to the installer repository by default and is idempotent', async () => {
    const fixture = await createFixture();
    const link = join(fixture.home, '.claude', 'agents');

    const first = await install(fixture);
    expect(first.agents).toEqual({ path: link, target: fixture.agents, status: 'created' });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(fixture.agents);
    expect(await readFile(join(link, 'fixture-agent.md'), 'utf8')).toContain('fixture-agent');

    const second = await install(fixture, ['--hooks']);
    expect(second.agents.status).toBe('unchanged');
  });

  it('links to the installer repository when run from another repository', async () => {
    const fixture = await createFixture();
    const other = await mkdtemp(join(tmpdir(), 'sdlc-install-agents-consumer-'));
    temporaryDirectories.push(other);
    await execFileAsync('git', ['init', '--quiet'], { cwd: other });

    const result = await install(fixture, [], other);
    expect(result.agents).toEqual({ path: join(fixture.home, '.claude', 'agents'), target: fixture.agents, status: 'created' });
  });

  it('does not create the link with --no-agents', async () => {
    const fixture = await createFixture();
    const result = await install(fixture, ['--no-agents']);
    expect(result.agents).toEqual({ status: 'disabled' });
    await expect(lstat(join(fixture.home, '.claude', 'agents'))).rejects.toThrow();
  });

  it('replaces a symlink that points elsewhere', async () => {
    const fixture = await createFixture();
    const elsewhere = join(fixture.root, 'elsewhere');
    await mkdir(elsewhere);
    await mkdir(join(fixture.home, '.claude'), { recursive: true });
    await symlink(elsewhere, join(fixture.home, '.claude', 'agents'), 'dir');

    const result = await install(fixture);
    expect(result.agents.status).toBe('replaced');
    expect(await readlink(join(fixture.home, '.claude', 'agents'))).toBe(fixture.agents);
  });

  it('skips, without failing or changing anything, when ~/.claude/agents is a real directory', async () => {
    const fixture = await createFixture();
    const existing = join(fixture.home, '.claude', 'agents');
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, 'mine.md'), 'user agent\n');

    const result = await install(fixture);
    expect(result.agents.status).toBe('skipped');
    expect(result.agents.reason).toContain('Refusing to replace non-symlink');
    expect((await lstat(existing)).isDirectory()).toBe(true);
    expect(await readFile(join(existing, 'mine.md'), 'utf8')).toBe('user agent\n');
  });

  it('skips when the installer repository has no agent definitions', async () => {
    const fixture = await createFixture({ withAgents: false });
    const result = await install(fixture);
    expect(result.agents.status).toBe('skipped');
    await expect(lstat(join(fixture.home, '.claude', 'agents'))).rejects.toThrow();
  });
});
