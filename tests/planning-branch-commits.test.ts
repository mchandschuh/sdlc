import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { validateBranchContext } from '../src/core/branch-validation.js';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment })).stdout.trim();
}

async function put(root: string, path: string, content = 'fixture\n'): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), content);
}

async function tryCommit(root: string): Promise<{ ok: boolean; output: string }> {
  try {
    await git(root, ['commit', '--quiet', '-m', 'test commit']);
    return { ok: true, output: '' };
  } catch (error) {
    return { ok: false, output: String((error as { stderr?: string }).stderr ?? error) };
  }
}

const WORK_ITEM = (id: string, branch: string) => `${JSON.stringify({ workItemId: id, context: { mergeTarget: { branch: 'master' }, branch: { name: branch } } })}\n`;

/**
 * A repository with the managed hooks installed and a stub CLI whose work-item validation always passes,
 * so only the hook's own branch rules decide. WI-0002 and WI-0003 are committed on master, each with a
 * task record; the checkout is left on WI-0002-planning.
 */
async function planningRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-planning-branch-'));
  temporaryDirectories.push(root);
  await put(root, 'package.json', JSON.stringify({ name: 'sdlc-planning-fixture', version: '0.0.0', type: 'module' }));
  await put(root, 'scripts/install.mjs', await readFile(join(process.cwd(), 'scripts/install.mjs'), 'utf8'));
  await put(root, 'scripts/git_hooks.mjs', await readFile(join(process.cwd(), 'scripts/git_hooks.mjs'), 'utf8'));
  await put(root, 'bin/cli.js', '#!/usr/bin/env node\nprocess.stdout.write("{}\\n");\n');
  await chmod(join(root, 'bin/cli.js'), 0o755);
  // WI-0148: `install.mjs --hooks` requires a built sdlc checkout; an empty dist/ stands in for the build.
  await mkdir(join(root, 'dist'));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...gitEnvironment, HOME: join(root, 'home') } });
  for (const id of ['WI-0002', 'WI-0003']) {
    await put(root, `.docs/work-items/${id}/work-item.json`, WORK_ITEM(id, `${id}-feature`));
    await put(root, `.docs/work-items/${id}/steps/${id}-20000000-implementation.yaml`, 'taskType: implementation\n');
  }
  await put(root, 'README.md');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
  await git(root, ['switch', '--quiet', '-c', 'WI-0002-planning']);
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('commits on <ID>-planning branches', () => {
  it('allows new and revised records inside the work item\'s own directory', async () => {
    const root = await planningRepository();
    await put(root, '.docs/work-items/WI-0002/steps/WI-0002-10000000-test-strategy.yaml', 'taskType: test-strategy\n');
    await put(root, '.docs/work-items/WI-0002/steps/WI-0002-20000000-implementation.yaml', 'taskType: implementation\n# revised\n');
    await put(root, '.docs/work-items/WI-0002/work-item.json', WORK_ITEM('WI-0002', 'WI-0002-feature').replace('}}}', '}}, "status": "planned"}'));
    await git(root, ['add', '-A']);
    const result = await tryCommit(root);
    expect(result.output).toBe('');
    expect(result.ok).toBe(true);
  });

  it('blocks any staged path outside the work item\'s own directory, and names it', async () => {
    const outside = [
      ['README.md', 'changed\n'],
      ['src/new.ts', 'export {};\n'],
      ['.docs/work-items/WI-0003/work-item.json', WORK_ITEM('WI-0003', 'WI-0003-other')],
      ['.docs/work-items/WI-0002-extra/note.md', 'x\n'],
    ] as const;
    for (const [path, content] of outside) {
      const root = await planningRepository();
      await put(root, '.docs/work-items/WI-0002/steps/WI-0002-10000000-test-strategy.yaml', 'taskType: test-strategy\n');
      await put(root, path, content);
      await git(root, ['add', '-A']);
      const result = await tryCommit(root);
      expect(result.ok, path).toBe(false);
      expect(result.output, path).toContain('may only change files under .docs/work-items/WI-0002/');
      expect(result.output, path).toContain(`but ${path} is staged. Commit blocked. Remediation: unstage it with git restore --staged -- ${path}`);
    }
  }, 15000);

  it('checks both sides of a rename', async () => {
    const root = await planningRepository();
    await git(root, ['mv', 'README.md', '.docs/work-items/WI-0002/README.md']);
    const result = await tryCommit(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('but README.md is staged. Commit blocked. Remediation: unstage it with git restore --staged -- README.md');
  });

  it('still keeps task-record revisions off other branches', async () => {
    const root = await planningRepository();
    await git(root, ['switch', '--quiet', '-c', 'WI-0003-planning']);
    await put(root, '.docs/work-items/WI-0002/steps/WI-0002-20000000-implementation.yaml', 'taskType: implementation\n# revised\n');
    await git(root, ['add', '-A']);
    expect((await tryCommit(root)).ok, 'another item\'s planning branch').toBe(false);
    await git(root, ['reset', '--quiet', '--hard']);
    await git(root, ['switch', '--quiet', 'master']);
    await put(root, '.docs/work-items/WI-0002/steps/WI-0002-20000000-implementation.yaml', 'taskType: implementation\n# revised\n');
    await git(root, ['add', '-A']);
    const onMaster = await tryCommit(root);
    expect(onMaster.ok, 'master').toBe(false);
    expect(onMaster.output).toContain('must be committed on WI-0002-feature');
  });
});

describe('branch policy for <ID>-planning', () => {
  const context = (branch: string) => ({ workItemId: 'WI-0002', context: { mergeTarget: { branch: 'master' }, branch: { name: branch } } });

  it('accepts the work item\'s planning branch as a planning context and no other work item\'s', async () => {
    const root = await planningRepository();
    expect((await validateBranchContext(root, context('WI-0002-feature'))).findings).toEqual([]);
    await git(root, ['switch', '--quiet', '-c', 'WI-0003-planning']);
    const other = await validateBranchContext(root, context('WI-0002-feature'));
    expect(other.findings.join('\n')).toContain('Current branch WI-0003-planning is not allowed');
  });

  it('reserves <ID>-planning so it cannot be declared as the context branch', async () => {
    const root = await planningRepository();
    const report = await validateBranchContext(root, context('WI-0002-planning'));
    expect(report.findings.join('\n')).toContain('must not be WI-0002-planning');
  });
});
