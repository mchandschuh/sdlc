import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readTarGz, type TarMember } from '../support/bundle-archive.js';
import { symbolicLinks } from '../support/build-bundle.js';
import {
  ORIGIN_URL, bundleCli, cleanupWorlds, createCheckout, createConsumer, createWorld, environment, filesContaining, git, initLine, install, parseReport, run, terminal, type World,
} from '../support/installer.js';
import { createStubClaude, trustDirectories } from '../support/launch-bundle.js';
import { agentCommands } from '../support/legacy-migration.js';

// WI-0355: the run the request asks for. World A binds a repository and packs the bundle; world B, whose HOME and sdlc home are at
// other paths, installs the archive with the CLI that the archive itself holds, without yarn and without the sdlc checkout, and runs
// the CLI, a hook, `launch --dry-run` and `doctor` from the result. Nothing reads the user's HOME, ~/.sdlc, ~/.claude, the real yarn
// or the network.

afterAll(cleanupWorlds, 180_000);

const sdlcHome = (world: World): string => join(world.home, '.sdlc');

/** Write the members of an archive into a directory, with their modes. */
async function extractMembers(members: readonly TarMember[], directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const member of members) {
    const target = join(directory, member.name);
    if (member.type === 'directory') await mkdir(target, { recursive: true });
    else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, member.content!);
      await chmod(target, member.mode ?? 0o644);
    }
  }
}

/** The lines the terminal scripts print, as `name=value` records. */
function fields(stdout: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) result[line.slice(0, at)] = line.slice(at + 1);
  }
  return result;
}

describe('WI-0355 a bundle archive under a second home', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0355-10000000_TC-SECOND-HOME-END-TO-END
  it('WI-0355-10000000_TC-SECOND-HOME-END-TO-END installs an archive packed under one home into another without yarn or a checkout and runs the CLI, a hook, launch and doctor', async () => {
    const a = await createWorld();
    const checkout = await createCheckout(a, '1.0.0', { origin: ORIGIN_URL });
    const origin = await createConsumer(a, 'origin', { workItem: 'WI-0001', branch: 'master' });
    const bound = join(a.parent, 'bound');
    await git(a, a.parent, ['clone', '--quiet', origin, bound]);
    const binding = await install(a, checkout, { cwd: bound, args: ['--bind'] });
    expect(binding.code, binding.stderr).toBe(0);
    const id = parseReport(binding).bundle!.id;
    const archive = join(a.parent, 'bundle.tar.gz');
    const packed = await bundleCli(a, id, ['bundle', 'pack', '--id', id, '--out', archive], bound);
    expect(packed.code, packed.stderr).toBe(0);
    const moved = join(a.parent, 'moved-checkout');
    await rename(checkout.source, moved);

    const b = await createWorld();
    const yarnCalls = join(b.parent, 'yarn-calls');
    await writeFile(join(b.yarn.directory, 'yarn'), `#!/bin/sh\necho "$@" >> '${yarnCalls}'\nexit 1\n`);
    const bytes = await readFile(archive);
    const extracted = join(b.parent, 'extracted');
    await extractMembers(readTarGz(bytes), extracted);
    const installed = await run(process.execPath, [join(extracted, 'bin', 'cli.js'), 'bundle', 'install', '--archive', archive, '--expect-hash', createHash('sha256').update(bytes).digest('hex'), '--json'], b.parent, environment(b));
    expect(installed.code, installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({ status: 'created', id, path: join(sdlcHome(b), id) });
    const bundle = join(sdlcHome(b), id);
    expect(await symbolicLinks(bundle)).toEqual([]);

    const clone = join(b.parent, 'clone');
    await git(b, b.parent, ['clone', '--quiet', bound, clone]);
    const setUp = await run(process.execPath, [join(bundle, 'scripts', 'install.mjs'), '--from-bundle'], clone, environment(b));
    expect(setUp.code, setUp.stderr).toBe(0);
    await trustDirectories(b.home, [sdlcHome(b)]);
    const stub = await createStubClaude(b.parent);

    const workItem = join(clone, '.docs', 'work-items', 'WI-0001', 'work-item.json');
    const document = JSON.parse(await readFile(workItem, 'utf8')) as Record<string, unknown>;
    const conforming = join(b.parent, 'conforming.json');
    const violating = join(b.parent, 'violating.json');
    const { title: _title, ...untitled } = document;
    await writeFile(conforming, `${JSON.stringify({ ...document, objective: 'A changed fixture objective.' }, null, 2)}\n`);
    await writeFile(violating, `${JSON.stringify(untitled, null, 2)}\n`);
    const commit = (from: string | null, label: string): string => [
      from === null ? `printf '{ broken' > '${workItem}'` : `cat '${from}' > '${workItem}'`,
      `git add -- '${workItem}'`,
      `git commit -q -m "${label}" >/dev/null 2>&1 && echo ${label}=0 || echo ${label}=1`,
      `git checkout -q HEAD -- '${workItem}'`,
    ].join('\n');
    const script = [
      initLine(b.home),
      'sdlc version --json >"$TMPDIR/version.json"; echo "VERSION_EXIT=$?"',
      'sdlc work-item list >"$TMPDIR/list.txt"; echo "LIST_EXIT=$?"',
      commit(conforming, 'CONFORMING'),
      commit(violating, 'VIOLATING'),
      commit(null, 'UNPARSEABLE'),
      'sdlc launch --dry-run >/dev/null 2>&1 && echo LAUNCH=0 || echo LAUNCH=1',
      'sdlc doctor >"$TMPDIR/doctor.txt" 2>&1 && echo DOCTOR=0 || echo DOCTOR=1',
    ].join('\n');
    const before = Number(await git(b, clone, ['rev-list', '--count', 'HEAD']));
    const result = await terminal(b, clone, script, { path: [stub.directory, b.path].join(delimiter) });
    expect(result.code, result.stderr).toBe(0);
    const printed = fields(result.stdout);
    expect([printed.VERSION_EXIT, printed.LIST_EXIT]).toEqual(['0', '0']);
    expect(JSON.parse(await readFile(join(b.tmp, 'version.json'), 'utf8'))).toMatchObject({ id, version: '1.0.0', source: 'pin' });
    expect(await readFile(join(b.tmp, 'list.txt'), 'utf8')).toContain('WI-0001');
    expect([printed.CONFORMING, printed.VIOLATING, printed.UNPARSEABLE]).toEqual(['0', '1', '1']);
    expect(Number(await git(b, clone, ['rev-list', '--count', 'HEAD']))).toBe(before + 1);
    expect(printed.LAUNCH).toBe('0');
    expect(printed.DOCTOR, await readFile(join(b.tmp, 'doctor.txt'), 'utf8')).toBe('0');

    const commands = await agentCommands(join(bundle, '.claude', 'agents', 'sdlc-implementer.md'));
    expect(commands.guard).toContain(bundle);
    expect(commands.state).toContain(bundle);
    expect(commands.guard).not.toContain(a.parent);
    expect(commands.state).not.toContain(a.parent);
    expect(await filesContaining(bundle, a.parent)).toEqual([]);
    expect(existsSync(checkout.source)).toBe(false);
    expect(existsSync(yarnCalls)).toBe(false);
  });
});
