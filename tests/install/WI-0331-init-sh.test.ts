import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LEGACY_FILES, bundleCli, bundleCliOf, cleanupWorlds, commitChanges, commitCount, createCheckout, createConsumer, createInstallation, createWorld, findExecutable, git, install, installationEnvironment,
  parseReport, refusalLine, run, snapshotHome, snapshotRepository, type Installation, type RunResult, type World,
} from '../support/installer.js';

// Tests of WI-0331 `scripts/init.sh`: the sourceable init script that both bind paths commit beside scripts/init.mjs, its behavior
// sourced and executed in bash, zsh, dash and sh, and the checks around it (bind refusal, doctor). Every shell starts without the
// user's startup files, with the temporary HOME, SDLC_HOME and PATH of a world; `shellcheck` is not used.

const MARKER = '# SDLC-REPOSITORY-INIT-SH v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.';
const SHELLS = [['bash', ['--norc', '--noprofile']], ['zsh', ['-f']], ['dash', []], ['sh', []]] as const;
const ARGUMENT_SHELLS = new Set(['bash', 'zsh']);

let inst: Installation;

beforeAll(async () => {
  inst = await createInstallation('1.0.0');
}, 600_000);

afterAll(cleanupWorlds, 120_000);

function shell(name: string, flags: readonly string[], script: string, extra: Record<string, string | undefined> = {}, cwd = inst.consumer): Promise<RunResult> {
  return run(findExecutable(name), [...flags, '-c', script], cwd, installationEnvironment(inst, { PATH: inst.world.path, ...extra }));
}

describe('WI-0331 scripts/init.sh', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-INIT-SH-SOURCED
  it.each(SHELLS)('WI-0331-10000000_TC-INIT-SH-SOURCED sourced in %s it puts sdlc on PATH once and passes its options on', async (name, flags) => {
    const script = '. scripts/init.sh; . scripts/init.sh; command -v sdlc; printf "%s\\n" "$PATH"; set | grep -c "^__sdlc_" || true';
    const result = await shell(name, flags, script);
    expect(result.code, result.stderr).toBe(0);
    const [found, path, leaked] = result.stdout.trim().split('\n');
    const bin = join(inst.sdlcHome, 'bin');
    expect(found).toBe(join(bin, 'sdlc'));
    expect(path!.split(':').filter((entry) => entry === bin)).toHaveLength(1);
    expect(leaked).toBe('0');

    const empty = join(inst.world.parent, `empty-home-${name}`);
    await mkdir(empty, { recursive: true });
    const call = ARGUMENT_SHELLS.has(name) ? '. scripts/init.sh --offline --ci; echo "rc=$?"' : 'set -- --offline --ci; . scripts/init.sh; echo "rc=$?"';
    const offline = await shell(name, flags, call, { SDLC_HOME: empty });
    expect(offline.stdout).toContain('rc=10');
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-INIT-SH-EXECUTED
  it('WI-0331-10000000_TC-INIT-SH-EXECUTED executed, init.sh refuses with the fixed line, prints help on --help, and a sourced unknown option returns 2', async () => {
    const before = { home: await snapshotHome(inst.world), repository: await snapshotRepository(inst.world, inst.consumer) };
    const env = installationEnvironment(inst, { PATH: inst.world.path });
    const line = 'sdlc: init.sh must be sourced; fix: . scripts/init.sh\n';
    const forms: Array<[string, string[]]> = [
      [join(inst.consumer, 'scripts', 'init.sh'), []],
      [findExecutable('bash'), ['scripts/init.sh']],
      [findExecutable('zsh'), ['scripts/init.sh']],
    ];
    for (const [command, args] of forms) {
      const result = await run(command, args, inst.consumer, env);
      expect(result.code, `${command} ${args.join(' ')}`).toBe(1);
      expect(result.stderr).toBe(line);
      expect(result.stdout).toBe('');
    }
    const help = await run(join(inst.consumer, 'scripts', 'init.sh'), ['--help'], inst.consumer, env);
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toContain('Usage: . scripts/init.sh');
    for (const [name, flags] of [SHELLS[0], SHELLS[1]] as const) {
      const sourced = await shell(name, flags, '. scripts/init.sh --bogus; echo "after=$?"');
      expect(sourced.stdout, name).toContain('after=2');
      expect(sourced.stderr, name).toContain('Usage:');
    }
    expect({ home: await snapshotHome(inst.world), repository: await snapshotRepository(inst.world, inst.consumer) }).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-INIT-SH-CALLER-STATE
  it.each(SHELLS)('WI-0331-10000000_TC-INIT-SH-CALLER-STATE sourcing in %s leaves the caller options and positional parameters and keeps the shell running', async (name, flags) => {
    const [arguments_, source] = ARGUMENT_SHELLS.has(name) ? ['a b', '. scripts/init.sh --ci'] : ['--ci', '. scripts/init.sh'];
    const body = (line: string): string => `set -e; set -u; set -- ${arguments_}; ${line}; echo "$-|$*"`;
    const without = await shell(name, flags, body(':'));
    const withSource = await shell(name, flags, body(source));
    expect(without.code, without.stderr).toBe(0);
    expect(withSource.code, withSource.stderr).toBe(0);
    expect(withSource.stdout).toBe(without.stdout);
    expect(withSource.stdout.trim().endsWith(`|${arguments_}`)).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-INIT-SH-FAILURE
  it('WI-0331-10000000_TC-INIT-SH-FAILURE a failing init.mjs leaves PATH and the shell as they were', async () => {
    const empty = join(inst.world.parent, 'failure-home');
    await mkdir(empty, { recursive: true });
    const result = await shell('sh', [], '. scripts/init.sh; echo "after=$? $PATH"', { SDLC_HOME: empty });
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^sdlc: .+; fix: .+$/u);
    const after = result.stdout.trim();
    expect(after).toMatch(/^after=[1-9][0-9]* /u);
    expect(after.slice(after.indexOf(' ') + 1)).toBe(inst.world.path);

    // The line of a failure of init.mjs ends with its fix: --offline with nothing installed names the way out.
    const offline = await shell('bash', [], '. scripts/init.sh --offline; echo "after=$? $PATH"', { SDLC_HOME: empty });
    const offlineLines = offline.stderr.trimEnd().split('\n');
    expect(offlineLines).toHaveLength(1);
    expect(offlineLines[0]).toMatch(/^sdlc: .+; fix: .+$/u);
    expect(offlineLines[0]).toContain('fix: run the script without --offline, or with --sdlc <path of an sdlc checkout that contains ');
    expect(offline.stdout.trim()).toMatch(/^after=10 /u);
  });
});

describe('WI-0331 the bind commits scripts/init.sh', { timeout: 300_000 }, () => {
  async function committed(world: World, root: string, path: string): Promise<{ mode: string; bytes: string }> {
    const entry = await git(world, root, ['ls-tree', 'HEAD', '--', path]);
    return { mode: entry.split(/\s/u)[0]!, bytes: await run('git', ['-C', root, 'show', `HEAD:${path}`], root, installationEnvironment(inst)).then((result) => result.stdout) };
  }

  // SDLC-TEST-CASE: WI-0331-10000000_TC-BIND-INIT-SH
  it('WI-0331-10000000_TC-BIND-INIT-SH both bind paths commit, refresh and keep scripts/init.sh with the binding', async () => {
    const world = await createWorld();
    const first = await createCheckout(world, '1.0.0');
    const template = await readFile(join(first.source, 'scripts', 'init-sh-template.sh'), 'utf8');
    const second = await createCheckout(world, '1.1.0', { files: { 'scripts/init-sh-template.sh': `${template}# a second template\n` }, executableFiles: ['scripts/init-sh-template.sh'] });
    const viaInstaller = await createConsumer(world, 'via-installer', { legacy: true });
    const viaCommand = await createConsumer(world, 'via-command', { legacy: true });
    const counts = [await commitCount(world, viaInstaller), await commitCount(world, viaCommand)];
    const bound = await install(world, first, { cwd: viaInstaller, args: ['--bind'] });
    expect(bound.code, bound.stderr).toBe(0);
    const id = parseReport(bound).bundle!.id;
    const cli = await bundleCli(world, id, ['bind', id], viaCommand);
    expect(cli.code, cli.stderr).toBe(0);

    const expected = ['A .sdlc/NOTICE.md', 'A .sdlc/binding.json', 'A scripts/init.mjs', 'A scripts/init.sh', ...LEGACY_FILES.map((path) => `D ${path}`)].sort();
    const installed = await readFile(join(world.home, '.sdlc', id, 'scripts', 'init-sh-template.sh'), 'utf8');
    for (const [root, count] of [[viaInstaller, counts[0]!], [viaCommand, counts[1]!]] as const) {
      expect(await commitCount(world, root)).toBe(count + 1);
      expect(await commitChanges(world, root)).toEqual(expected);
      const script = await committed(world, root, 'scripts/init.sh');
      expect(script.mode).toBe('100755');
      expect(script.bytes).toBe(installed);
      expect(script.bytes.trimEnd().split('\n').length).toBeLessThanOrEqual(30);
      expect(script.bytes.split('\n')).toContain(MARKER);
      for (const secret of [world.home, first.source, world.parent]) expect(script.bytes).not.toContain(secret);
      for (const [name, flag] of [['sh', '-n'], ['dash', '-n'], ['bash', '-n'], ['zsh', '-n']] as const) {
        expect((await run(findExecutable(name), [flag, join(root, 'scripts', 'init.sh')], root, installationEnvironment(inst))).code, name).toBe(0);
      }
    }

    const rebound = await install(world, second, { cwd: viaInstaller, args: ['--bind'] });
    expect(rebound.code, rebound.stderr).toBe(0);
    expect(await commitCount(world, viaInstaller)).toBe(counts[0]! + 2);
    expect((await committed(world, viaInstaller, 'scripts/init.sh')).bytes).toBe(`${template}# a second template\n`);
    const again = await install(world, second, { cwd: viaInstaller, args: ['--bind'] });
    expect(again.code, again.stderr).toBe(0);
    expect(await commitCount(world, viaInstaller)).toBe(counts[0]! + 2);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-BIND-INIT-SH-REFUSAL
  it('WI-0331-10000000_TC-BIND-INIT-SH-REFUSAL a scripts/init.sh without the marker line is never replaced', async () => {
    const world = await createWorld();
    const checkout = await createCheckout(world, '1.0.0');
    const other = await createConsumer(world, 'other');
    const bound = await install(world, checkout, { cwd: other, args: ['--bind'] });
    expect(bound.code, bound.stderr).toBe(0);
    const id = parseReport(bound).bundle!.id;
    const foreign = await createConsumer(world, 'foreign');
    await mkdir(join(foreign, 'scripts'), { recursive: true });
    await writeFile(join(foreign, 'scripts', 'init.sh'), '#!/bin/sh\necho "the repository\'s own script"\n');
    await git(world, foreign, ['add', '--', 'scripts/init.sh']);
    await git(world, foreign, ['commit', '--quiet', '--no-verify', '-m', 'an init.sh of its own']);
    const snapshot = async (): Promise<unknown> => ({ home: await snapshotHome(world), repository: await snapshotRepository(world, foreign) });
    const before = await snapshot();
    for (const result of [await install(world, checkout, { cwd: foreign, args: ['--bind'] }), await bundleCli(world, id, ['bind', id], foreign)]) {
      const line = refusalLine(result);
      expect(line).toContain('scripts/init.sh');
      expect(line).toContain('fix');
      expect(await snapshot()).toEqual(before);
    }
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCTOR-INIT-SH
  it('WI-0331-10000000_TC-DOCTOR-INIT-SH doctor init line fails without a tracked scripts/init.sh', async () => {
    const world = await createWorld();
    const checkout = await createCheckout(world, '1.0.0');
    const consumer = await createConsumer(world, 'consumer');
    const bound = await install(world, checkout, { cwd: consumer, args: ['--bind'] });
    expect(bound.code, bound.stderr).toBe(0);
    const id = parseReport(bound).bundle!.id;
    const installation: Installation = { world, checkout, consumer, id, sdlcHome: join(world.home, '.sdlc') };
    const healthy = await bundleCliOf(installation, ['doctor']);
    expect(healthy.stdout.split('\n').find((line) => line.startsWith('init:'))).toMatch(/^init: ok \(/u);
    await git(world, consumer, ['rm', '--quiet', '--', 'scripts/init.sh']);
    await git(world, consumer, ['commit', '--quiet', '--no-verify', '-m', 'remove init.sh']);
    const broken = await bundleCliOf(installation, ['doctor']);
    expect(broken.code).toBe(1);
    const lines = broken.stdout.trim().split('\n');
    const init = lines.find((line) => line.startsWith('init:'))!;
    expect(init).toContain('scripts/init.sh');
    expect(init).toContain('fix:');
    expect(init).not.toMatch(/^init: ok/u);
    const statuses = (text: string): string[] => text.trim().split('\n').filter((line) => !line.startsWith('init:')).map((line) => line.replace(/\(.*$/u, ''));
    expect(statuses(broken.stdout)).toEqual(statuses(healthy.stdout));
  });
});
