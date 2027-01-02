import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import {
  bundleCli, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createWorld, environment, git, install, packageRoot, parseReport, refusalLine,
  run, shimRun, snapshotHome, snapshotRepository, type Checkout, type World,
} from '../support/installer.js';

// Tests of the sdlc notice: `SDLC-NOTICE.md`, which every setup leaves in the repository root, the checks of it (each command,
// pre-commit and doctor), the license lines of the files sdlc writes into a repository, and the text the notice shares with LICENSE.

const NOTICE = 'SDLC-NOTICE.md';
const MARKER = '<!-- SDLC-REPOSITORY-NOTICE v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it. -->';
const OWN_FILES = { LICENSE: 'the license of the repository\n', NOTICE: 'the notice of the repository\n', 'README.md': '# the repository\n' };

let one: Checkout;
let two: Checkout;

beforeAll(async () => {
  const world = await createWorld();
  one = await createCheckout(world, '1.0.0');
  const template = await readFile(join(one.source, 'scripts', 'notice-template.md'), 'utf8');
  two = await createCheckout(world, '1.1.0', { files: { 'scripts/notice-template.md': `${template}\nA second template.\n` } });
}, 180_000);

afterAll(cleanupWorlds, 120_000);

async function commitFiles(world: World, root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await git(world, root, ['add', '--', ...Object.keys(files)]);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'files of the repository']);
}

async function bind(world: World, checkout: Checkout, root: string, args: readonly string[] = []): Promise<ReturnType<typeof parseReport>> {
  const result = await install(world, checkout, { cwd: root, args: ['--bind', ...args] });
  expect(result.code, result.stderr).toBe(0);
  return parseReport(result);
}

const committed = (world: World, root: string, path: string): Promise<string> => git(world, root, ['show', `HEAD:${path}`]);

async function dropNotice(world: World, root: string): Promise<void> {
  await git(world, root, ['rm', '--quiet', '--', NOTICE]);
  await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'remove the notice']);
}

describe('the sdlc notice of a bound repository', { timeout: 300_000 }, () => {
  it('both bind paths commit the notice, a rebind refreshes it, and a repeated bind commits nothing', async () => {
    const world = await createWorld();
    const viaInstaller = await createConsumer(world, 'via-installer');
    const viaCommand = await createConsumer(world, 'via-command');
    for (const root of [viaInstaller, viaCommand]) await commitFiles(world, root, OWN_FILES);
    const template = (await readFile(join(one.source, 'scripts', 'notice-template.md'), 'utf8')).trim();
    const id = (await bind(world, one, viaInstaller)).bundle!.id;
    const cli = await bundleCli(world, id, ['bind', id], viaCommand);
    expect(cli.code, cli.stderr).toBe(0);
    for (const root of [viaInstaller, viaCommand]) {
      expect(await commitChanges(world, root)).toEqual([`A ${NOTICE}`, 'A .sdlc/binding.json', 'A scripts/init.mjs', 'A scripts/init.sh'].sort());
      expect(await committed(world, root, NOTICE)).toBe(template);
    }

    const count = await commitCount(world, viaInstaller);
    expect((await bind(world, one, viaInstaller)).binding.status).toBe('unchanged');
    expect(await commitCount(world, viaInstaller)).toBe(count);

    await bind(world, two, viaInstaller);
    expect(await commitCount(world, viaInstaller)).toBe(count + 1);
    expect(await commitChanges(world, viaInstaller)).toEqual(['M .sdlc/binding.json', `M ${NOTICE}`]);
    expect(await committed(world, viaInstaller, NOTICE)).toContain('A second template.');
    for (const root of [viaInstaller, viaCommand]) {
      for (const [path, text] of Object.entries(OWN_FILES)) expect(await readFile(join(root, path), 'utf8'), path).toBe(text);
    }
  });

  it('a repository bound to the same bundle without the notice gets one commit with the notice only, which a dry run announces', async () => {
    const world = await createWorld();
    const root = await createConsumer(world, 'consumer');
    const id = (await bind(world, one, root)).bundle!.id;
    for (const how of ['installer', 'command']) {
      await dropNotice(world, root);
      const count = await commitCount(world, root);
      const before = await snapshotRepository(world, root);
      const dry = await bind(world, one, root, ['--dry-run']);
      expect(dry.binding.status).toBe('would-commit');
      expect(JSON.stringify(dry)).toContain(`commit the sdlc notice ${NOTICE} on`);
      expect(await snapshotRepository(world, root)).toEqual(before);
      if (how === 'installer') expect((await bind(world, one, root)).binding.status).toBe('committed');
      else expect((await bundleCli(world, id, ['bind', id], root)).code).toBe(0);
      expect(await commitCount(world, root)).toBe(count + 1);
      expect(await commitChanges(world, root)).toEqual([`A ${NOTICE}`]);
      expect(await git(world, root, ['log', '-1', '--format=%s'])).toBe('chore(sdlc): add the sdlc notice for sdlc 1.0.0');
    }
  });

  it('a file at the path without the marker line, or with uncommitted changes, is never replaced', async () => {
    const world = await createWorld();
    const other = await createConsumer(world, 'other');
    const id = (await bind(world, one, other)).bundle!.id;
    const foreign = await createConsumer(world, 'foreign');
    await commitFiles(world, foreign, { [NOTICE]: 'a notice of the repository itself\n' });
    const dirty = await createConsumer(world, 'dirty');
    await mkdir(join(dirty, '.sdlc'), { recursive: true });
    await writeFile(join(dirty, NOTICE), 'not committed\n');
    for (const root of [foreign, dirty]) {
      const state = async (): Promise<unknown> => ({ home: await snapshotHome(world), repository: await snapshotRepository(world, root) });
      const before = await state();
      for (const args of [['--bind'], ['--bind', '--dry-run']]) {
        expect(refusalLine(await install(world, one, { cwd: root, args }))).toContain(NOTICE);
        expect(await state()).toEqual(before);
      }
      expect(refusalLine(await bundleCli(world, id, ['bind', id], root))).toContain(NOTICE);
      expect(await state()).toEqual(before);
    }
  });

  it('doctor fails for a notice that is not tracked, outdated, hidden or changed, and unbind leaves the notice', async () => {
    const world = await createWorld();
    const root = await createConsumer(world, 'consumer');
    const id = (await bind(world, one, root)).bundle!.id;
    const PATH = `${join(world.home, '.sdlc', 'bin')}${delimiter}${world.path}`;
    const noticeLine = async (): Promise<string> => {
      const result = await bundleCli(world, id, ['doctor'], root, { PATH });
      const line = result.stdout.trim().split('\n').find((entry) => entry.startsWith('notice: '))!;
      if (!line.startsWith('notice: ok (')) expect(result.code).toBe(1);
      return line;
    };
    const ok = /^notice: ok \(/u;
    expect(await noticeLine()).toMatch(ok);

    const globalIgnore = join(world.parent, 'global-ignore');
    await writeFile(globalIgnore, 'SDLC-*\n');
    const write = (path: string, text: string) => (): Promise<void> => writeFile(join(root, path), text);
    const hidden: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ['.gitignore', write('.gitignore', '*.md\n'), () => rm(join(root, '.gitignore'))],
      ['.git/info/exclude', write('.git/info/exclude', '/SDLC-NOTICE.md\n'), write('.git/info/exclude', '')],
      ['global-ignore', () => git(world, root, ['config', 'core.excludesFile', globalIgnore]), () => git(world, root, ['config', '--unset', 'core.excludesFile'])],
      ['export-ignore', write('.gitattributes', '*.md export-ignore\n'), () => rm(join(root, '.gitattributes'))],
      ['skip-worktree', () => git(world, root, ['update-index', '--skip-worktree', NOTICE]), () => git(world, root, ['update-index', '--no-skip-worktree', NOTICE])],
      ['assume-unchanged', () => git(world, root, ['update-index', '--assume-unchanged', NOTICE]), () => git(world, root, ['update-index', '--no-assume-unchanged', NOTICE])],
      ['missing from the working tree', () => rm(join(root, NOTICE)), () => git(world, root, ['restore', '--', NOTICE])],
      ['changed in the working tree', write(NOTICE, `${MARKER}\nother terms\n`), () => git(world, root, ['restore', '--', NOTICE])],
    ];
    for (const [named, hide, show] of hidden) {
      await hide();
      expect(await noticeLine(), named).toContain(named);
      await show();
      expect(await noticeLine(), named).toMatch(ok);
    }

    await commitFiles(world, root, { [NOTICE]: `${MARKER}\nan older notice\n` });
    expect(await noticeLine()).toBe(`notice: ${NOTICE} is not the notice of the bound bundle ${id}; fix: sdlc bind ${id}`);
    await dropNotice(world, root);
    expect(await noticeLine()).toMatch(new RegExp(`^notice: .* is not tracked in the repository root, .*; fix: sdlc bind ${id}$`, 'u'));
    const fixed = await bundleCli(world, id, ['bind', id], root);
    expect(fixed.code, fixed.stderr).toBe(0);
    expect(await noticeLine()).toMatch(ok);
    const unbound = await bundleCli(world, id, ['unbind'], root);
    expect(unbound.code, unbound.stderr).toBe(0);
    expect(await commitChanges(world, root)).toEqual(['D .sdlc/binding.json']);
    expect(await committed(world, root, NOTICE)).toContain(MARKER);
  });

  it('every mode of the installer leaves the notice in the repository root and never replaces a foreign or writes a hidden one', async () => {
    const world = await createWorld();
    const template = await readFile(join(one.source, 'scripts', 'notice-template.md'), 'utf8');
    for (const [name, args] of [['plain', []], ['legacy', ['--link-source']]] as const) {
      const root = await createConsumer(world, name, { branch: 'feature' });
      await commitFiles(world, root, OWN_FILES);
      const count = await commitCount(world, root);
      const dry = await install(world, one, { cwd: root, args: [...args, '--dry-run'] });
      expect(JSON.parse(dry.stdout).notice).toEqual({ path: join(root, NOTICE), status: 'would-create' });
      const result = await install(world, one, { cwd: root, args });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toContain(`sdlc: commit ${NOTICE}`);
      const report = JSON.parse(result.stdout) as { notice: unknown };
      expect(report.notice).toEqual({ path: join(root, NOTICE), status: 'created' });
      expect(await validateAgainstSchema('sdlc-install-report/v1/sdlc-install-report.schema.json', report)).toEqual([]);
      expect(await readFile(join(root, NOTICE), 'utf8')).toBe(template);
      expect(await commitCount(world, root)).toBe(count);
      for (const [path, text] of Object.entries(OWN_FILES)) expect(await readFile(join(root, path), 'utf8'), path).toBe(text);
    }

    const later = await createConsumer(world, 'later');
    expect((await install(world, one, { cwd: later })).code).toBe(0);
    await bind(world, one, later);
    expect(await commitChanges(world, later)).toContain(`A ${NOTICE}`);

    const foreign = await createConsumer(world, 'foreign');
    await commitFiles(world, foreign, { [NOTICE]: 'our own text\n' });
    const ignored = await createConsumer(world, 'ignored');
    await commitFiles(world, ignored, { '.gitignore': '*.md\n' });
    for (const root of [foreign, ignored]) {
      const before = { home: await snapshotHome(world), repository: await snapshotRepository(world, root) };
      for (const args of [[], ['--bind']]) expect(refusalLine(await install(world, one, { cwd: root, args }))).toContain(NOTICE);
      expect({ home: await snapshotHome(world), repository: await snapshotRepository(world, root) }).toEqual(before);
    }
  });

  it('a command refuses to run without the unchanged notice, also after the binding is deleted, and the named command repairs it', async () => {
    const world = await createWorld();
    const root = await createConsumer(world, 'consumer');
    const id = (await bind(world, one, root)).bundle!.id;
    const list = (): ReturnType<typeof bundleCli> => bundleCli(world, id, ['work-item', 'list'], root);
    const expectRuns = async (): Promise<void> => expect((await list()).stderr).not.toContain(NOTICE);
    const expectStopped = async (problem: string): Promise<void> => {
      const result = await list();
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      const line = result.stderr.trim();
      expect(line).toContain(problem);
      expect(line.split('\n')).toHaveLength(1);
      await run('sh', ['-c', /; fix: (cat .*) and commit it$/u.exec(line)![1]!], root, environment(world));
      await expectRuns();
    };
    await expectRuns();
    for (const removeBinding of [false, true]) {
      if (removeBinding) {
        await git(world, root, ['rm', '--quiet', '--', '.sdlc/binding.json']);
        await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'remove the binding']);
        await rm(join(world.home, '.sdlc', 'registry.json'));
      }
      await writeFile(join(root, NOTICE), `${MARKER}\nother terms\n`);
      await expectStopped('was changed');
      await rm(join(root, NOTICE));
      await expectStopped('is missing from the repository root');
    }
    // Committing the removal does not end the requirement either; a repository sdlc never set up has none.
    await dropNotice(world, root);
    await expectStopped('is missing from the repository root');
    const unrelated = await bundleCli(world, id, ['work-item', 'list'], await createConsumer(world, 'unrelated'));
    expect(unrelated.stderr).not.toContain(NOTICE);
  });

  it('pre-commit refuses a commit that removes, moves, changes or hides the notice', async () => {
    const world = await createWorld();
    const root = await createConsumer(world, 'consumer');
    const id = (await bind(world, one, root)).bundle!.id;
    const changes: [string, () => Promise<unknown>][] = [
      ['lacks it', () => git(world, root, ['rm', '--quiet', '--', NOTICE])],
      ['lacks it', async () => { await mkdir(join(root, 'docs')); await git(world, root, ['mv', NOTICE, 'docs/NOTICE.md']); }],
      ['not the sdlc notice as sdlc wrote it', async () => { await writeFile(join(root, NOTICE), `${MARKER}\nother terms\n`); await git(world, root, ['add', NOTICE]); }],
      ['.gitignore:1:*.md', async () => { await writeFile(join(root, '.gitignore'), '*.md\n'); await git(world, root, ['add', '.gitignore']); }],
      ['export-ignore', async () => { await writeFile(join(root, '.gitattributes'), '*.md export-ignore\n'); await git(world, root, ['add', '.gitattributes']); }],
    ];
    for (const [problem, change] of changes) {
      await change();
      const result = await bundleCli(world, id, ['hook', 'pre-commit'], root);
      expect(result.code, problem).toBe(1);
      expect(result.stderr).toContain(problem);
      expect(result.stderr).toContain('Remediation:');
      await git(world, root, ['reset', '--quiet', '--hard']);
      await git(world, root, ['clean', '-fdq']);
    }
    await writeFile(join(root, 'README.md'), 'an ordinary change\n');
    await git(world, root, ['add', 'README.md']);
    const accepted = await bundleCli(world, id, ['hook', 'pre-commit'], root);
    expect(accepted).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('a bundle whose license, notice or notice template was changed refuses to run', async () => {
    const world = await createWorld();
    const root = await createConsumer(world, 'consumer');
    const id = (await bind(world, one, root)).bundle!.id;
    const bundle = join(world.home, '.sdlc', id);
    for (const path of ['LICENSE', 'NOTICE.md', 'scripts/notice-template.md']) {
      const file = join(bundle, path);
      const bytes = await readFile(file);
      await chmod(file, 0o644);
      await writeFile(file, `${bytes.toString('utf8')}changed\n`);
      const result = await shimRun(world, root, ['work-item', 'list']);
      expect(result.code, path).not.toBe(0);
      expect(result.stderr, path).toContain('is not intact');
      await writeFile(file, bytes);
    }
  });
});

describe('the terms of the files sdlc writes into a repository', () => {
  const flat = (text: string): string => text.replace(/\s+/gu, ' ').trim();

  it('the notice quotes the Repository Files permission of LICENSE word for word', async () => {
    const license = await readFile(join(packageRoot, 'LICENSE'), 'utf8');
    const permission = license.slice(license.indexOf('\nRepository Files permission\n') + '\nRepository Files permission\n'.length, license.indexOf('\nRequesting permission\n'));
    const notice = await readFile(join(packageRoot, 'scripts', 'notice-template.md'), 'utf8');
    const quoted = notice.split('\n').filter((line) => line.startsWith('>')).map((line) => line.replace(/^> ?/u, '')).join('\n');
    expect(flat(permission).length).toBeGreaterThan(100);
    expect(flat(quoted)).toBe(flat(permission));
    expect(notice.split('\n')[0]).toBe(MARKER);
  });

  it('each script template names the copyright holder and links to LICENSE near its top', async () => {
    for (const name of ['init-template.mjs', 'init-sh-template.sh', 'bootstrap-template.mjs']) {
      const top = (await readFile(join(packageRoot, 'scripts', name), 'utf8')).split('\n').slice(0, 3).join('\n');
      expect(top, name).toMatch(/Copyright [\d-]+ Michael Handschuh\. .*https:\/\/github\.com\/mchandschuh\/sdlc\/blob\/master\/LICENSE/u);
    }
  });
});
