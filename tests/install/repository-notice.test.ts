import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import {
  bundleCli, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createWorld, git, install, packageRoot, parseReport, refusalLine,
  snapshotHome, snapshotRepository, type Checkout, type World,
} from '../support/installer.js';

// Tests of the sdlc notice: `.sdlc/NOTICE.md`, which every bind to a bundle commits, the doctor line about it, the license lines
// of the files sdlc writes into a repository, and the text the notice shares with LICENSE.

const NOTICE = '.sdlc/NOTICE.md';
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
      expect(await commitChanges(world, root)).toEqual([`A ${NOTICE}`, 'A .sdlc/binding.json', 'A scripts/init.mjs', 'A scripts/init.sh']);
      expect(await committed(world, root, NOTICE)).toBe(template);
    }

    const count = await commitCount(world, viaInstaller);
    expect((await bind(world, one, viaInstaller)).binding.status).toBe('unchanged');
    expect(await commitCount(world, viaInstaller)).toBe(count);

    await bind(world, two, viaInstaller);
    expect(await commitCount(world, viaInstaller)).toBe(count + 1);
    expect(await commitChanges(world, viaInstaller)).toEqual([`M ${NOTICE}`, 'M .sdlc/binding.json']);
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

  it('doctor warns about a missing or outdated notice without failing, and unbind leaves the notice', async () => {
    const world = await createWorld();
    const root = await createConsumer(world, 'consumer');
    const id = (await bind(world, one, root)).bundle!.id;
    const PATH = `${join(world.home, '.sdlc', 'bin')}${delimiter}${world.path}`;
    const noticeLine = async (): Promise<string> => {
      const result = await bundleCli(world, id, ['doctor'], root, { PATH });
      const lines = result.stdout.trim().split('\n');
      expect(lines.filter((line) => !/^[^ ]+: (ok \(|warn: )/u.test(line) && !line.startsWith('source: '))).toEqual([]);
      return lines.find((line) => line.startsWith('notice: '))!;
    };
    expect(await noticeLine()).toMatch(/^notice: ok \(/u);
    await writeFile(join(root, NOTICE), `${MARKER}\nan older notice\n`);
    await git(world, root, ['add', '--', NOTICE]);
    await git(world, root, ['commit', '--quiet', '--no-verify', '-m', 'an older notice']);
    expect(await noticeLine()).toBe(`notice: warn: ${NOTICE} is not the notice of the bound bundle ${id}; fix: sdlc bind ${id}`);
    await dropNotice(world, root);
    expect(await noticeLine()).toMatch(new RegExp(`^notice: warn: .* is not tracked, .*; fix: sdlc bind ${id}$`, 'u'));

    const fixed = await bundleCli(world, id, ['bind', id], root);
    expect(fixed.code, fixed.stderr).toBe(0);
    expect(await noticeLine()).toMatch(/^notice: ok \(/u);
    const unbound = await bundleCli(world, id, ['unbind'], root);
    expect(unbound.code, unbound.stderr).toBe(0);
    expect(await commitChanges(world, root)).toEqual(['D .sdlc/binding.json']);
    expect(await committed(world, root, NOTICE)).toContain(MARKER);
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
