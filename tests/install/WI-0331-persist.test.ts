import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import {
  atPrompts, cleanupWorlds, createInstallation, findExecutable, initScript, installationEnvironment, run, snapshotHome, snapshotTree, terminal, underTerminal, withoutTerminal, type Installation, type RunResult,
} from '../support/installer.js';

// Tests of WI-0331 `node scripts/init.mjs --persist`: the one marked PATH block in a shell startup file, the questions asked at the
// terminal only, and the five steps of the rc-file safety procedure. Every run uses the temporary HOME, SDLC_HOME and PATH of a
// world and the init script that a bind committed into a fixture consumer repository; no real startup file is read or written.

const START = '# >>> sdlc >>>';
const END = '# <<< sdlc <<<';
const QUESTION = '[y/N]';

let inst: Installation;

beforeAll(async () => {
  inst = await createInstallation('1.0.0');
}, 600_000);

afterAll(cleanupWorlds, 120_000);

beforeEach(async () => {
  const { home } = inst.world;
  await chmod(join(home, 'locked'), 0o755).catch(() => undefined);
  await chmod(join(home, 'locked', 'rc'), 0o644).catch(() => undefined);
  for (const name of ['.bashrc', '.zshrc', '.profile', '.claude', 'dotfiles', 'locked', 'custom-rc', 'middle', 'linkdir', '.bashrc.sdlc.bak', '.sdlc-persist.lock']) await rm(join(home, name), { recursive: true, force: true });
}, 120_000);

const file = (name: string): string => join(inst.world.home, name);
const blockCount = (text: string): { starts: number; ends: number } => ({ starts: text.split('\n').filter((line) => line === START).length, ends: text.split('\n').filter((line) => line === END).length });
/** Run `init.mjs --persist <args>` under the given umask, which removes bits from a mode that a run asks open(2) for. */
const persistUnderUmask = (umask: string, args: readonly string[]): Promise<RunResult> =>
  run('sh', ['-c', `umask ${umask}; exec "$0" "$@"`, process.execPath, join(inst.consumer, 'scripts', 'init.mjs'), '--persist', ...args], inst.consumer, installationEnvironment(inst));
const persist = (args: readonly string[], extra: Record<string, string | undefined> = {}): Promise<RunResult> => initScript(inst, ['--persist', ...args], { extra });

describe('WI-0331 init.mjs --persist', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-BLOCK
  it('WI-0331-10000000_TC-PERSIST-BLOCK --persist --yes writes one marked block, a second run changes nothing, and stdout stays empty', async () => {
    await writeFile(file('.bashrc'), '');
    const first = await persist(['--yes', '--shell', 'bash']);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toBe('');
    const written = await readFile(file('.bashrc'), 'utf8');
    expect(blockCount(written)).toEqual({ starts: 1, ends: 1 });
    expect(written.indexOf(START)).toBeLessThan(written.indexOf(END));
    expect(written.slice(written.indexOf(START), written.indexOf(END))).toContain('${SDLC_HOME:-$HOME/.sdlc}');
    expect(await readlink(file('.claude/skills/sdlc/SKILL.md'))).toBe(join(inst.sdlcHome, inst.id, 'SKILL.md'));
    // Every line of the run is a whole line: the prefix of the skill lines is not added after the last newline.
    expect(first.stderr.endsWith('\n')).toBe(true);
    expect(first.stderr.split('\n').filter((line) => line !== '').every((line) => /^sdlc: \S/u.test(line))).toBe(true);

    const second = await persist(['--yes', '--shell', 'bash']);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toBe('');
    expect(await readFile(file('.bashrc'), 'utf8')).toBe(written);

    const printed = await initScript(inst, ['--print-id']);
    expect(printed.stdout).toBe(`${inst.id}\n`);
    const help = await initScript(inst, ['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Usage:');
    const plain = await initScript(inst, []);
    expect(plain.code, plain.stderr).toBe(0);
    expect((await run('sh', ['-n'], inst.consumer, installationEnvironment(inst), plain.stdout)).code).toBe(0);
    const evaluated = await terminal(inst.world, inst.consumer, `eval "$(node scripts/init.mjs)"; printf '%s' "$PATH"`, { path: inst.world.path });
    expect(evaluated.stdout.split(delimiter)[0]).toBe(join(inst.sdlcHome, 'bin'));
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-NEW-SHELL
  it('WI-0331-10000000_TC-PERSIST-NEW-SHELL a new interactive bash finds sdlc through the block, also with another SDLC_HOME', async () => {
    await writeFile(file('.bashrc'), '');
    expect((await persist(['--yes', '--shell', 'bash'])).code).toBe(0);
    const other = join(inst.world.parent, 'other-sdlc-home');
    await mkdir(join(other, 'bin'), { recursive: true });
    await writeFile(join(other, 'bin', 'sdlc'), '#!/bin/sh\n');
    await chmod(join(other, 'bin', 'sdlc'), 0o755);
    const bare = installationEnvironment(inst, { PATH: inst.world.path });
    const bash = findExecutable('bash');
    const first = await run(bash, ['-ic', 'command -v sdlc'], inst.consumer, bare);
    expect(first.stdout.trim()).toBe(join(inst.world.home, '.sdlc', 'bin', 'sdlc'));
    const second = await run(bash, ['-ic', 'command -v sdlc'], inst.consumer, { ...bare, SDLC_HOME: other });
    expect(second.stdout.trim()).toBe(join(other, 'bin', 'sdlc'));
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-REMOVE
  it('WI-0331-10000000_TC-PERSIST-REMOVE --remove deletes only the block and changes nothing without one', async () => {
    const before = 'export FIRST=1\nalias ll="ls -l"\n';
    const after = 'export LAST=2\n';
    await writeFile(file('.bashrc'), `${before}${await blockText()}${after}`);
    const removed = await persist(['--remove', '--yes', '--shell', 'bash']);
    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.stdout).toBe('');
    const text = await readFile(file('.bashrc'), 'utf8');
    expect(text).toBe(`${before}${after}`);
    expect(blockCount(text)).toEqual({ starts: 0, ends: 0 });

    const old = new Date('2020-01-01T00:00:00Z');
    await utimes(file('.bashrc'), old, old);
    const again = await persist(['--remove', '--yes', '--shell', 'bash']);
    expect(again.code, again.stderr).toBe(0);
    expect(await readFile(file('.bashrc'), 'utf8')).toBe(`${before}${after}`);
    expect((await stat(file('.bashrc'))).mtimeMs).toBe(old.getTime());

    // Nothing to remove is nothing to ask: without --yes and without a terminal the run says so and exits 0, asking no question.
    const bare = (args: readonly string[]): Promise<RunResult> => withoutTerminal(process.execPath, [join(inst.consumer, 'scripts', 'init.mjs'), '--persist', ...args], inst.consumer, installationEnvironment(inst), 'y\n');
    const nothing = await bare(['--remove', '--shell', 'bash']);
    expect(nothing.code, nothing.stderr).toBe(0);
    expect(nothing.stderr).not.toContain(QUESTION);
    expect(await readFile(file('.bashrc'), 'utf8')).toBe(`${before}${after}`);
    expect((await stat(file('.bashrc'))).mtimeMs).toBe(old.getTime());
    // An unpaired marker is still refused, with or without --yes.
    await writeFile(file('.zshrc'), `${START}\nexport A=1\n`);
    const unpaired = await bare(['--remove', '--shell', 'zsh']);
    expect(unpaired.code).toBe(1);
    expect(unpaired.stderr).toContain('has an unpaired sdlc marker');
    // A removal that is pending and not confirmed still exits 4, and its fix command removes: it does not add the block.
    await writeFile(file('.bashrc'), `${before}${await blockText()}${after}`);
    const pending = await bare(['--remove', '--shell', 'bash']);
    expect(pending.code, pending.stderr).toBe(4);
    expect(pending.stderr).toContain('fix: node scripts/init.mjs --persist --remove --yes');
    expect(blockCount(await readFile(file('.bashrc'), 'utf8'))).toEqual({ starts: 1, ends: 1 });

    // The bytes outside the block stay as they were also when they are not UTF-8 (a Latin-1 e acute).
    const latin = (tail: string): Buffer => Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(`\n${tail}`)]);
    await writeFile(file('.bashrc'), Buffer.concat([latin('export A=1\n'), Buffer.from(await blockText()), Buffer.from('export Z=2\n')]));
    expect((await persist(['--remove', '--yes', '--shell', 'bash'])).code).toBe(0);
    expect((await readFile(file('.bashrc'))).equals(latin('export A=1\nexport Z=2\n'))).toBe(true);
    expect((await persist(['--yes', '--shell', 'bash'])).code).toBe(0);
    expect((await readFile(file('.bashrc'))).subarray(0, latin('export A=1\nexport Z=2\n').length).equals(latin('export A=1\nexport Z=2\n'))).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-SHELL-CHOICE
  it('WI-0331-10000000_TC-PERSIST-SHELL-CHOICE the shell comes from --shell or the basename of $SHELL, and the chosen file is printed', async () => {
    const before = await snapshotHome(inst.world, ['.sdlc']);
    const home = inst.world.home;
    const variants: Array<[string[], Record<string, string>, string, string]> = [
      [['--dry-run'], { SHELL: '/usr/bin/zsh' }, 'zsh', join(home, '.zshrc')],
      [['--dry-run'], { SHELL: '/bin/fish' }, 'fish', join(home, '.profile')],
      [['--dry-run', '--shell', 'bash'], { SHELL: '/usr/bin/zsh' }, 'bash', join(home, '.bashrc')],
      [['--dry-run', '--profile', join(home, 'custom-rc')], { SHELL: '/bin/bash' }, 'bash', join(home, 'custom-rc')],
    ];
    for (const [args, extra, shell, target] of variants) {
      const result = await persist(args, extra);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(shell);
      expect(result.stderr).toContain(target);
    }
    expect(await snapshotHome(inst.world, ['.sdlc'])).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-NO-TTY
  it('WI-0331-10000000_TC-PERSIST-NO-TTY without a terminal the question is printed, nothing is written and the exit status is 4; stdin is ignored', async () => {
    await writeFile(file('.bashrc'), 'export KEEP=1\n');
    const before = await snapshotHome(inst.world, ['.sdlc']);
    const result = await withoutTerminal(process.execPath, [join(inst.consumer, 'scripts', 'init.mjs'), '--persist', '--shell', 'bash'], inst.consumer, installationEnvironment(inst), 'y\n');
    expect(result.code, result.stderr).toBe(4);
    expect(result.stderr).toContain(QUESTION);
    expect(result.stdout).toBe('');
    expect(await snapshotHome(inst.world, ['.sdlc'])).toEqual(before);
    expect(existsSync(file('.claude/skills'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-PROMPT-ANSWERS
  it.each([
    ['n', ['n\n'], 4, false, false],
    ['an empty answer', ['\n'], 4, false, false],
    ['end of input', ['\u0004'], 4, false, false],
    ['y then n', ['y\n', 'n\n'], 0, true, false],
    ['y then y', ['y\n', 'y\n'], 0, true, true],
  ] as const)('WI-0331-10000000_TC-PERSIST-PROMPT-ANSWERS at the terminal, %s', async (_name, answers, status, wrote, linked) => {
    await writeFile(file('.bashrc'), 'export KEEP=1\n');
    const result = await underTerminal(`node ${join(inst.consumer, 'scripts', 'init.mjs')} --persist --shell bash`, inst.consumer, installationEnvironment(inst), answers);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(status);
    const text = await readFile(file('.bashrc'), 'utf8');
    expect(blockCount(text)).toEqual(wrote ? { starts: 1, ends: 1 } : { starts: 0, ends: 0 });
    if (!wrote) expect(text).toBe('export KEEP=1\n');
    const link = file('.claude/skills/sdlc/SKILL.md');
    if (linked) expect(await readlink(link)).toBe(join(inst.sdlcHome, inst.id, 'SKILL.md'));
    else expect(existsSync(link)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-PROMPT-INTERRUPT
  it.each([
    ['at the PATH question', [['[y/N]', '\u0003']], false],
    ['at the skill question', [['[y/N]', 'y\n'], ['[y/N]', '\u0003']], true],
  ] as const)('WI-0331-10000000_TC-PERSIST-PROMPT-INTERRUPT Ctrl-C %s ends the run at once', async (_name, steps, wrote) => {
    await writeFile(file('.bashrc'), 'export KEEP=1\n');
    const result = await atPrompts(`exec node ${join(inst.consumer, 'scripts', 'init.mjs')} --persist --shell bash`, inst.consumer, installationEnvironment(inst), steps);
    expect(result.waited, result.stdout).toBe(false);
    expect(result.code, result.stdout).toBe(130);
    const text = await readFile(file('.bashrc'), 'utf8');
    expect(blockCount(text)).toEqual(wrote ? { starts: 1, ends: 1 } : { starts: 0, ends: 0 });
    if (!wrote) expect(text).toBe('export KEEP=1\n');
    expect(existsSync(file('.claude/skills/sdlc/SKILL.md'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-CI-AND-USAGE
  it('WI-0331-10000000_TC-PERSIST-CI-AND-USAGE --persist --ci skips with the fixed line; --yes --ci and an unknown option are usage errors', async () => {
    const before = await snapshotHome(inst.world, ['.sdlc']);
    const ci = await persist(['--ci', '--shell', 'bash']);
    expect(ci.code, ci.stderr).toBe(0);
    expect(ci.stdout).toBe('');
    expect(ci.stderr).toBe('sdlc: --persist skipped in --ci mode; fix: node scripts/init.mjs --persist --yes\n');
    const both = await persist(['--yes', '--ci']);
    const unknown = await initScript(inst, ['--bogus']);
    for (const result of [both, unknown]) {
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Usage: eval "$(node scripts/init.mjs [options])"');
    }
    expect(await snapshotHome(inst.world, ['.sdlc'])).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-DRY-RUN
  it('WI-0331-10000000_TC-PERSIST-DRY-RUN --persist --dry-run shows the block and the file on stderr and writes nothing', async () => {
    const before = await snapshotTree(inst.world.home);
    const result = await persist(['--dry-run', '--shell', 'bash']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(START);
    expect(result.stderr).toContain(END);
    expect(result.stderr).toContain(file('.bashrc'));
    expect(await snapshotTree(inst.world.home)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-SYMLINK
  it('WI-0331-10000000_TC-PERSIST-SYMLINK a startup file that is a symbolic link is written through and the link stays', async () => {
    await mkdir(file('dotfiles'));
    await writeFile(join(file('dotfiles'), 'bashrc'), 'export LINKED=1\n');
    await symlink(join('dotfiles', 'bashrc'), file('.bashrc'));
    const result = await persist(['--yes', '--shell', 'bash']);
    expect(result.code, result.stderr).toBe(0);
    expect((await lstat(file('.bashrc'))).isSymbolicLink()).toBe(true);
    expect(await readlink(file('.bashrc'))).toBe(join('dotfiles', 'bashrc'));
    const text = await readFile(join(file('dotfiles'), 'bashrc'), 'utf8');
    expect(blockCount(text)).toEqual({ starts: 1, ends: 1 });
    expect(text.startsWith('export LINKED=1\n')).toBe(true);
    expect(existsSync(join(file('dotfiles'), 'bashrc.sdlc.bak'))).toBe(true);
    expect(existsSync(file('.bashrc.sdlc.bak'))).toBe(false);
    expect(existsSync(join(file('dotfiles'), '.sdlc-persist.lock'))).toBe(false);

    // A link whose target does not exist yet, also through a chain of links: the target is created and every link stays.
    await rm(file('.bashrc'));
    await rm(join(file('dotfiles'), 'bashrc'));
    await symlink('middle', file('.bashrc'));
    await symlink(join('dotfiles', 'chained'), file('middle'));
    const dangling = await persist(['--yes', '--shell', 'bash']);
    expect(dangling.code, dangling.stderr).toBe(0);
    expect((await lstat(file('.bashrc'))).isSymbolicLink()).toBe(true);
    expect(await readlink(file('.bashrc'))).toBe('middle');
    expect((await lstat(file('middle'))).isSymbolicLink()).toBe(true);
    expect(await readlink(file('middle'))).toBe(join('dotfiles', 'chained'));
    expect((await lstat(join(file('dotfiles'), 'chained'))).isFile()).toBe(true);
    expect(blockCount(await readFile(join(file('dotfiles'), 'chained'), 'utf8'))).toEqual({ starts: 1, ends: 1 });
    expect(existsSync(join(file('dotfiles'), '.sdlc-persist.lock'))).toBe(false);

    // A relative link target is taken from the real directory of the link, also when the link is reached through a linked directory.
    await mkdir(join(file('dotfiles'), 'sub'));
    await writeFile(join(file('dotfiles'), 'shared-rc'), 'export SHARED=1\n');
    await symlink(join('dotfiles', 'sub'), file('linkdir'));
    await symlink(join('..', 'shared-rc'), join(file('dotfiles'), 'sub', 'rc'));
    const through = await persist(['--yes', '--profile', join(file('linkdir'), 'rc')]);
    expect(through.code, through.stderr).toBe(0);
    expect(blockCount(await readFile(join(file('dotfiles'), 'shared-rc'), 'utf8'))).toEqual({ starts: 1, ends: 1 });
    expect(existsSync(file('shared-rc'))).toBe(false);
    expect(await readlink(join(file('dotfiles'), 'sub', 'rc'))).toBe(join('..', 'shared-rc'));
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-UNWRITABLE
  it('WI-0331-10000000_TC-PERSIST-UNWRITABLE a startup file that cannot be written fails with one line and leaves no trace', async () => {
    const directory = file('locked');
    await mkdir(directory);
    await writeFile(join(directory, 'rc'), 'export LOCKED=1\n');
    await chmod(join(directory, 'rc'), 0o444);
    await chmod(directory, 0o555);
    const before = { entries: await readdir(directory), bytes: await readFile(join(directory, 'rc'), 'utf8'), mode: (await stat(join(directory, 'rc'))).mode & 0o777 };
    const result = await persist(['--yes', '--profile', join(directory, 'rc')]);
    expect(result.code).toBe(1);
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr.trim()).toMatch(/^sdlc: .+; fix: .+$/u);
    expect({ entries: await readdir(directory), bytes: await readFile(join(directory, 'rc'), 'utf8'), mode: (await stat(join(directory, 'rc'))).mode & 0o777 }).toEqual(before);
    await chmod(directory, 0o755);

    // A repository without a binding: the skill cannot be linked, so the run fails in the same form before it writes anything, with status 1.
    const bare = join(inst.world.parent, 'persist-no-binding');
    await mkdir(join(bare, 'scripts'), { recursive: true });
    await run('git', ['init', '--quiet', bare], inst.world.parent, installationEnvironment(inst));
    await writeFile(join(bare, 'scripts', 'init.mjs'), await readFile(join(inst.consumer, 'scripts', 'init.mjs')));
    const rc = file('custom-rc');
    const noBinding = await initScript(inst, ['--persist', '--yes', '--profile', rc], { cwd: bare });
    expect(noBinding.code).toBe(1);
    expect(noBinding.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(noBinding.stderr.trim()).toMatch(/^sdlc: .+; fix: .+$/u);
    expect(existsSync(rc)).toBe(false);
    // A damaged binding is the same failure.
    await mkdir(join(bare, '.sdlc'), { recursive: true });
    await writeFile(join(bare, '.sdlc', 'binding.json'), '{');
    const damaged = await initScript(inst, ['--persist', '--yes', '--profile', rc], { cwd: bare });
    expect(damaged.code).toBe(1);
    expect(damaged.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(damaged.stderr.trim()).toMatch(/^sdlc: .+; fix: .+$/u);
    expect(existsSync(rc)).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-UNPAIRED-MARKER
  it.each([
    ['only the start marker', `export A=1\n${START}\nexport B=2\n`],
    ['only the end marker', `export A=1\n${END}\nexport B=2\n`],
    ['the end marker before the start marker', `${END}\nexport A=1\n${START}\n`],
  ] as const)('WI-0331-10000000_TC-PERSIST-UNPAIRED-MARKER %s refuses with the fixed line and changes nothing', async (_name, content) => {
    await writeFile(file('.bashrc'), content);
    const result = await persist(['--yes', '--shell', 'bash']);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`sdlc: ${file('.bashrc')} has an unpaired sdlc marker; fix: remove the lines between the markers by hand, then re-run\n`);
    expect(await readFile(file('.bashrc'), 'utf8')).toBe(content);
    expect(existsSync(file('.bashrc.sdlc.bak'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-BACKUP-AND-MODE
  it('WI-0331-10000000_TC-PERSIST-BACKUP-AND-MODE the first change makes the one backup, later changes keep it, and the file mode survives', async () => {
    const original = 'export SECRET=1\nexport MORE=2\n';
    await writeFile(file('.bashrc'), original);
    await chmod(file('.bashrc'), 0o600);
    const backup = file('.bashrc.sdlc.bak');
    const modeOf = async (): Promise<number> => (await stat(file('.bashrc'))).mode & 0o777;
    expect((await persist(['--yes', '--shell', 'bash'])).code).toBe(0);
    expect(await readFile(backup, 'utf8')).toBe(original);
    expect(await modeOf()).toBe(0o600);
    expect((await persist(['--remove', '--yes', '--shell', 'bash'])).code).toBe(0);
    expect(await readFile(backup, 'utf8')).toBe(original);
    expect(await modeOf()).toBe(0o600);
    await writeFile(file('.bashrc'), `${original}export LATER=3\n`);
    await chmod(file('.bashrc'), 0o600);
    expect((await persist(['--yes', '--shell', 'bash'])).code).toBe(0);
    expect(await readFile(backup, 'utf8')).toBe(original);
    expect(await modeOf()).toBe(0o600);

    // A mode that the umask of the run would reduce (0664 under umask 022) is kept, for an addition and for a removal.
    await writeFile(file('.bashrc'), original);
    await chmod(file('.bashrc'), 0o664);
    expect((await persistUnderUmask('022', ['--yes', '--shell', 'bash'])).code).toBe(0);
    expect(await modeOf()).toBe(0o664);
    expect((await persistUnderUmask('022', ['--remove', '--yes', '--shell', 'bash'])).code).toBe(0);
    expect(await modeOf()).toBe(0o664);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-PERSIST-CONCURRENT-AND-LOCK
  it('WI-0331-10000000_TC-PERSIST-CONCURRENT-AND-LOCK eight concurrent runs leave one block; a held lock refuses with the fixed line', async () => {
    const directory = file('locked');
    await mkdir(directory);
    const rc = join(directory, 'rc');
    await writeFile(rc, 'export CONCURRENT=1\n');
    const results = await Promise.all(Array.from({ length: 8 }, () => initScript(inst, ['--persist', '--yes', '--profile', rc])));
    for (const result of results) {
      expect([0, 1], result.stderr).toContain(result.code);
      if (result.code === 1) expect(result.stderr).toContain('another --persist is running');
    }
    expect(blockCount(await readFile(rc, 'utf8'))).toEqual({ starts: 1, ends: 1 });
    expect((await readdir(directory)).sort()).toEqual(['rc', 'rc.sdlc.bak']);

    // The lock is held by another run: the file still needs the block, so the run reaches the lock and refuses.
    await writeFile(rc, 'export HELD=1\n');
    await mkdir(join(directory, '.sdlc-persist.lock'));
    const held = await initScript(inst, ['--persist', '--yes', '--profile', rc]);
    expect(held.code).toBe(1);
    expect(held.stderr).toBe(`sdlc: another --persist is running; fix: wait, or remove ${join(directory, '.sdlc-persist.lock')} if no run is active\n`);
    expect(await readFile(rc, 'utf8')).toBe('export HELD=1\n');
    expect(dirname(rc)).toBe(directory);
  });
});

/** The block as `--persist` writes it, taken from a dry run so that the test follows the template. */
async function blockText(): Promise<string> {
  const result = await persist(['--dry-run', '--shell', 'bash']);
  const lines = result.stderr.split('\n');
  const start = lines.indexOf(START);
  return `${lines.slice(start, lines.indexOf(END) + 1).join('\n')}\n`;
}
