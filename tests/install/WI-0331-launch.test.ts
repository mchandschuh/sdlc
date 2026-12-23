import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { createStubClaude, readStubRecord, trustDirectories } from '../support/launch-bundle.js';
import {
  STUB_LAUNCHER, bundleCliOf, cleanupWorlds, createCheckout, createInstallation, install, installationEnvironment, parseReport, run, sdlc, snapshotRepository, snapshotTree, underTerminal,
  type Installation, type RunResult,
} from '../support/installer.js';
import { spawn } from 'node:child_process';

// Tests of WI-0331 `sdlc launch`: the command runs the scripts/launch.mjs of the bundle the repository is bound to, with every
// argument, stream, signal and exit status passed through. Every run uses the temporary HOME, SDLC_HOME, TMPDIR and PATH of a
// world, a fixture sdlc checkout built into a bundle, a stub launcher or a stub `claude`; the real Claude Code never starts.

const stubFiles = { 'scripts/launch.mjs': STUB_LAUNCHER };
let stubbed: Installation;
let real: Installation;
let stubClaudeDirectory: string;

function readLines(text: string): Array<Record<string, unknown>> {
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function records(path: string): Promise<Array<Record<string, unknown>>> {
  return existsSync(path) ? readLines(await readFile(path, 'utf8')) : [];
}

beforeAll(async () => {
  stubbed = await createInstallation('1.0.0', { files: stubFiles, executableFiles: Object.keys(stubFiles) });
  real = await createInstallation('1.1.0');
  stubClaudeDirectory = (await createStubClaude(real.world.parent)).directory;
  await trustDirectories(real.world.home, [real.sdlcHome]);
}, 600_000);

afterAll(cleanupWorlds, 120_000);

function withStub(installation: Installation, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { PATH: [join(installation.sdlcHome, 'bin'), stubClaudeDirectory, installation.world.path].join(delimiter), ...extra };
}

describe('WI-0331 sdlc launch', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-DRY-RUN
  it('WI-0331-10000000_TC-LAUNCH-DRY-RUN sdlc launch --dry-run prints what the bound bundle launcher prints and writes nothing', async () => {
    const before = { repository: await snapshotRepository(real.world, real.consumer), claude: await snapshotTree(join(real.world.home, '.claude')) };
    const viaCommand = await sdlc(real, ['launch', '--dry-run'], { extra: withStub(real) });
    const direct = await run(process.execPath, [join(real.sdlcHome, real.id, 'scripts', 'launch.mjs'), '--dry-run'], real.consumer, installationEnvironment(real, withStub(real)));
    expect(viaCommand.code, viaCommand.stderr).toBe(0);
    expect(direct.code, direct.stderr).toBe(0);
    expect(viaCommand.stdout).toBe(direct.stdout);
    expect(viaCommand.stdout).not.toBe('');
    expect(await snapshotRepository(real.world, real.consumer)).toEqual(before.repository);
    expect(await snapshotTree(join(real.world.home, '.claude'))).toEqual(before.claude);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-BOUND-BUNDLE
  it('WI-0331-10000000_TC-LAUNCH-BOUND-BUNDLE sdlc launch runs the launcher of the bundle the repository is bound to, not of current.json', async () => {
    const newer = await createCheckout(real.world, '2.0.0');
    const installed = await install(real.world, newer, { cwd: real.consumer, args: ['--bind'] });
    expect(installed.code, installed.stderr).toBe(0);
    const newerId = parseReport(installed).bundle!.id;
    // The installer bound the consumer to the newer bundle; bind it back to the older one and let current.json name the newer.
    expect((await bundleCliOf(real, ['bind', real.id, '--allow-downgrade'], { cwd: real.consumer })).code).toBe(0);
    await writeFile(join(real.sdlcHome, 'current.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: newerId })}\n`);
    const record = join(real.world.parent, 'bound-bundle-record.json');
    const result = await sdlc(real, ['launch'], { extra: withStub(real, { STUB_RECORD: record }) });
    expect(result.code, result.stderr).toBe(0);
    const stub = await readStubRecord(record);
    const index = stub.args.indexOf('--add-dir');
    expect(stub.args[index + 1]).toBe(join(real.sdlcHome, real.id));
    expect(stub.args.some((argument) => argument.includes(newerId))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-ARGUMENTS
  it('WI-0331-10000000_TC-LAUNCH-ARGUMENTS launch options and the arguments after -- reach the launcher and claude unchanged', async () => {
    const record = join(stubbed.world.parent, 'arguments-record.jsonl');
    const result = await sdlc(stubbed, ['launch', '--implementers', '2', '--', '--model', 'x'], { extra: { STUB_RECORD: record } });
    expect(result.code, result.stderr).toBe(0);
    const started = (await records(record)).find((entry) => entry.started === true);
    expect(started?.args).toEqual(['--implementers', '2', '--', '--model', 'x']);
    expect(started?.cwd).toBe(stubbed.consumer);

    const claudeRecord = join(real.world.parent, 'arguments-claude.json');
    const viaReal = await sdlc(real, ['launch', '--', '--model', 'x'], { extra: withStub(real, { STUB_RECORD: claudeRecord }) });
    expect(viaReal.code, viaReal.stderr).toBe(0);
    const stub = await readStubRecord(claudeRecord);
    const at = stub.args.indexOf('--model');
    expect(at).toBeGreaterThan(stub.args.indexOf('--add-dir'));
    expect(stub.args[at + 1]).toBe('x');
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-REPOSITORY
  it('WI-0331-10000000_TC-LAUNCH-REPOSITORY --repository <path> chooses that repository binding and is forwarded once; given twice it exits 2', async () => {
    const record = join(stubbed.world.parent, 'repository-record.jsonl');
    await rm(record, { force: true });
    const outside = stubbed.world.tmp;
    const once = await sdlc(stubbed, ['launch', '--repository', stubbed.consumer, '--dry-run'], { cwd: outside, extra: { STUB_RECORD: record } });
    expect(once.code, once.stderr).toBe(0);
    const started = (await records(record)).filter((entry) => entry.started === true);
    expect(started).toHaveLength(1);
    const args = started[0]!.args as string[];
    expect(args.filter((argument) => argument === '--repository')).toHaveLength(1);
    expect(args[args.indexOf('--repository') + 1]).toBe(stubbed.consumer);

    await rm(record, { force: true });
    const twice = await sdlc(stubbed, ['launch', '--repository', stubbed.consumer, '--repository', stubbed.consumer, '--dry-run'], { cwd: outside, extra: { STUB_RECORD: record } });
    expect(twice.code).toBe(2);
    // Through the shim the warning of current.json (no binding at the working directory) may precede the line of the command.
    const lines = twice.stderr.trimEnd().split('\n').filter((line) => !line.startsWith('sdlc: warning: '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^sdlc: .+; fix: .+$/u);
    expect(await records(record)).toEqual([]);

    // A repository selected by name (the leading `sdlc --repository <name>`) is the one that is launched, in its own directory, from a
    // directory that has no binding; the launcher receives the arguments after the name unchanged.
    await rm(record, { force: true });
    const named = await sdlc(stubbed, ['--repository', 'consumer', 'launch', '--dry-run'], { cwd: outside, extra: { STUB_RECORD: record } });
    expect(named.code, named.stderr).toBe(0);
    const selected = (await records(record)).filter((entry) => entry.started === true);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.args).toEqual(['--dry-run']);
    expect(selected[0]!.cwd).toBe(await realpath(stubbed.consumer));
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-NOT-BOUND
  it('WI-0331-10000000_TC-LAUNCH-NOT-BOUND without a binding sdlc launch exits 3 with the fixed line; a bundle that is not installed exits 1; no launcher starts', async () => {
    const record = join(stubbed.world.parent, 'not-bound-record.jsonl');
    await rm(record, { force: true });
    const unbound = join(stubbed.world.parent, 'unbound');
    await run('mkdir', ['-p', unbound], stubbed.world.parent, installationEnvironment(stubbed));
    await writeFile(join(stubbed.sdlcHome, 'current.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/current/v1', id: stubbed.id })}\n`);
    const direct = await bundleCliOf(stubbed, ['launch'], { cwd: unbound, extra: { STUB_RECORD: record } });
    expect(direct.code).toBe(3);
    expect(direct.stderr).toBe(`sdlc: no sdlc binding for ${unbound}; fix: sdlc bind\n`);
    expect(direct.stdout).toBe('');
    const viaShim = await sdlc(stubbed, ['launch'], { cwd: unbound, extra: { STUB_RECORD: record } });
    expect(viaShim.code).toBe(3);
    expect(viaShim.stderr.trimEnd().split('\n').at(-1)).toBe(`sdlc: no sdlc binding for ${unbound}; fix: sdlc bind`);

    // A binding whose bundle is not installed.
    const binding = JSON.parse(await readFile(join(stubbed.consumer, '.sdlc', 'binding.json'), 'utf8')) as { sdlc: { id: string } };
    const missingId = '9.9.9-aaaaaaaaaaaa';
    const other = join(stubbed.world.parent, 'other-consumer');
    await run('git', ['clone', '--quiet', stubbed.consumer, other], stubbed.world.parent, installationEnvironment(stubbed));
    const text = (await readFile(join(other, '.sdlc', 'binding.json'), 'utf8')).replaceAll(binding.sdlc.id, missingId);
    await writeFile(join(other, '.sdlc', 'binding.json'), text);
    const missing = await bundleCliOf(stubbed, ['launch', '--repository', other], { cwd: unbound, extra: { STUB_RECORD: record } });
    expect(missing.code).toBe(1);
    expect(missing.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(missing.stderr.trim()).toMatch(/^sdlc: .+; fix: .+$/u);
    expect(missing.stderr).toContain(missingId);
    expect(await records(record)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-SIGNALS
  it.each([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131]] as const)('WI-0331-10000000_TC-LAUNCH-SIGNALS %s reaches the launcher and the shell sees status %i', async (signal, status) => {
    const record = join(stubbed.world.parent, `signal-${signal}.jsonl`);
    const ready = join(stubbed.world.parent, `signal-${signal}.ready`);
    await rm(record, { force: true });
    await rm(ready, { force: true });
    const env = installationEnvironment(stubbed, { STUB_RECORD: record, STUB_READY: ready, STUB_MODE: 'signal' });
    const child = spawn('sh', ['-c', 'sdlc launch; echo "status=$?"'], { cwd: stubbed.consumer, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
    const until = Date.now() + 30_000;
    while (!existsSync(ready) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(ready)).toBe(true);
    const started = (await records(record)).find((entry) => entry.started === true)!;
    // The stub's parent is the CLI of the bundle; the CLI's parent is the shim, the process a terminal signals.
    const cli = Number(started.ppid);
    const shim = Number((await readFile(`/proc/${cli}/stat`, 'utf8')).replace(/^.*\) \S+ /u, '').split(' ')[0]);
    process.kill(shim, signal);
    await closed;
    expect((await records(record)).some((entry) => entry.signal === signal)).toBe(true);
    expect(stdout).toContain(`status=${status}`);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-TTY
  it('WI-0331-10000000_TC-LAUNCH-TTY under a pseudo-terminal the launcher keeps the terminal and reads its input', async () => {
    const record = join(stubbed.world.parent, 'tty-record.jsonl');
    await rm(record, { force: true });
    const env = installationEnvironment(stubbed, { STUB_RECORD: record, STUB_MODE: 'tty' });
    const result = await underTerminal('sdlc launch', stubbed.consumer, env, ['typed line\n']);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
    const entries = await records(record);
    const started = entries.find((entry) => entry.started === true)!;
    expect(started.stdinTty).toBe(true);
    expect(started.stdoutTty).toBe(true);
    expect(entries.find((entry) => 'line' in entry)?.line).toBe('typed line');
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-EXIT-STATUS
  it('WI-0331-10000000_TC-LAUNCH-EXIT-STATUS the launcher exit status and its messages pass through sdlc launch unchanged', async () => {
    const stubStatus = await sdlc(stubbed, ['launch'], { extra: { STUB_MODE: 'exit7' } });
    expect(stubStatus.code).toBe(7);

    // The entry lock of the real launcher, held by a live process of another session (this test process).
    const common = (await run('git', ['rev-parse', '--git-common-dir'], real.consumer, installationEnvironment(real))).stdout.trim();
    const lock = join(real.consumer, common, 'sdlc-orchestrator', 'entry.lock');
    await run('mkdir', ['-p', lock], real.consumer, installationEnvironment(real));
    await writeFile(join(lock, 'holder.json'), `${JSON.stringify({ pid: process.pid, at: new Date().toISOString(), name: 'another session' })}\n`);
    const environmentOf = installationEnvironment(real, withStub(real, { STUB_RECORD: join(real.world.parent, 'lock-record.json') }));
    const directly = await run(process.execPath, [join(real.sdlcHome, real.id, 'scripts', 'launch.mjs')], real.consumer, environmentOf);
    const viaCommand = await sdlc(real, ['launch'], { extra: withStub(real, { STUB_RECORD: join(real.world.parent, 'lock-record.json') }) });
    await rm(lock, { recursive: true, force: true });
    expect(directly.code).not.toBe(0);
    expect(viaCommand.code).toBe(directly.code);
    expect(viaCommand.stderr).toBe(directly.stderr);
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-LAUNCH-HELP
  it('WI-0331-10000000_TC-LAUNCH-HELP sdlc launch --help lists every launch option and sdlc config show; sdlc --help lists launch and skill', async () => {
    const launcherHelp = await run(process.execPath, [join(real.sdlcHome, real.id, 'scripts', 'launch.mjs'), '--help'], real.consumer, installationEnvironment(real));
    const options = [...launcherHelp.stdout.matchAll(/^ {2}--([a-z-]+)/gmu)].map((match) => match[1]!);
    expect(options.length).toBeGreaterThan(10);
    const help: RunResult = await sdlc(real, ['launch', '--help']);
    expect(help.code, help.stderr).toBe(0);
    expect(help.stderr).toBe('');
    for (const option of options) expect(help.stdout, option).toContain(`--${option}`);
    expect(help.stdout).toContain('sdlc config show');
    const readme = await readFile(join(process.cwd(), 'README.md'), 'utf8');
    const headings = [...readme.matchAll(/^#{2,3} (.+)$/gmu)].map((match) => match[1]!);
    expect(headings.some((heading) => help.stdout.includes(heading))).toBe(true);
    const root = await sdlc(real, ['--help']);
    expect(root.code, root.stderr).toBe(0);
    expect(root.stdout).toMatch(/^\s+sdlc launch\b/mu);
    expect(root.stdout).toMatch(/^\s+sdlc skill\b/mu);
  });
});
