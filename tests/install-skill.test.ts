import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const installerSource = join(process.cwd(), 'scripts/install.mjs');
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function createFixture(): Promise<{ root: string; home: string; source: string; installer: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-install-skill-'));
  temporaryDirectories.push(root);
  const home = join(root, 'home');
  const installer = join(root, 'scripts/install.mjs');
  const source = join(root, 'SKILL.md');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(installer, await readFile(installerSource));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(join(process.cwd(), 'scripts/git_hooks.mjs')));
  await writeFile(source, '# fixture skill\n');
  await execFileAsync('git', ['init', '--quiet'], { cwd: root });
  return { root, home, source, installer };
}

async function install(fixture: { root: string; home: string; installer: string }, args: string[]) {
  const { stdout } = await execFileAsync(process.execPath, [fixture.installer, '--link-source', ...args], { cwd: fixture.root, env: { ...process.env, HOME: fixture.home } });
  return JSON.parse(stdout);
}

describe('install.mjs --skill', () => {
  it('creates a symlink to SKILL.md and is idempotent', async () => {
    const fixture = await createFixture();
    const directory = join(fixture.root, 'skills/sdlc');
    const first = await install(fixture, ['--skill', directory]);
    const link = join(directory, 'SKILL.md');
    expect(first.skill).toEqual({ path: link, target: fixture.source, status: 'created' });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(fixture.source);
    const second = await install(fixture, [`--skill=${directory}`]);
    expect(second.skill.status).toBe('unchanged');
  });

  it('resolves SKILL.md from the script directory when run from another repository', async () => {
    const fixture = await createFixture();
    const other = await mkdtemp(join(tmpdir(), 'sdlc-install-other-'));
    temporaryDirectories.push(other);
    await execFileAsync('git', ['init', '--quiet'], { cwd: other });
    await writeFile(join(other, 'SKILL.md'), '# decoy\n');
    const { stdout } = await execFileAsync(process.execPath, [fixture.installer, '--link-source', '--skill', 'skills'], { cwd: other, env: { ...process.env, HOME: fixture.home } });
    const result = JSON.parse(stdout);
    expect(result.repositoryRoot).toBe(other);
    expect(result.skill.path).toBe(join(other, 'skills/SKILL.md'));
    expect(await readlink(join(other, 'skills/SKILL.md'))).toBe(fixture.source);
  });

  it('expands ~ against HOME and resolves relative paths', async () => {
    const fixture = await createFixture();
    const result = await install(fixture, ['--skill', '~/.claude/skills/sdlc']);
    expect(result.skill.path).toBe(join(fixture.home, '.claude/skills/sdlc/SKILL.md'));
    const relative = await install(fixture, ['--skill', 'local-skills']);
    expect(relative.skill.path).toBe(join(fixture.root, 'local-skills/SKILL.md'));
  });

  it('replaces a symlink pointing elsewhere', async () => {
    const fixture = await createFixture();
    const directory = join(fixture.root, 'skills');
    await mkdir(directory, { recursive: true });
    await writeFile(join(fixture.root, 'other.md'), 'other\n');
    await symlink(join(fixture.root, 'other.md'), join(directory, 'SKILL.md'));
    const result = await install(fixture, ['--skill', directory]);
    expect(result.skill.status).toBe('replaced');
    expect(await readlink(join(directory, 'SKILL.md'))).toBe(fixture.source);
  });

  it('refuses to overwrite a regular file', async () => {
    const fixture = await createFixture();
    const directory = join(fixture.root, 'skills');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), 'unmanaged\n');
    await expect(install(fixture, ['--skill', directory])).rejects.toMatchObject({ stderr: expect.stringContaining('Refusing to overwrite non-symlink') });
    expect(await readFile(join(directory, 'SKILL.md'), 'utf8')).toBe('unmanaged\n');
  });

  it('requires a directory value', async () => {
    const fixture = await createFixture();
    await expect(install(fixture, ['--skill'])).rejects.toMatchObject({ stderr: expect.stringContaining('--skill requires a directory argument.') });
    await expect(install(fixture, ['--skill', '--hooks'])).rejects.toMatchObject({ stderr: expect.stringContaining('--skill requires a directory argument.') });
  });

  it('omits the skill when the flag is absent', async () => {
    const fixture = await createFixture();
    const result = await install(fixture, []);
    expect(result.skill).toBeNull();
  });
});
