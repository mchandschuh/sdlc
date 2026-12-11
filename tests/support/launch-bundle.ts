import { chmod, cp, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { createFakeYarn, createFixtureSource, git, packageRoot, readManifest, build, run, temporaryDirectory, removeTemporaryDirectories, type ProcessResult } from './build-bundle.js';
import { makeTreeWritable, runCli } from './bundle-install.js';

// Helpers of tests/launch-bundle.test.ts and tests/agent-definitions/WI-0284.test.ts (WI-0284). They build bundles from a
// fixture source repository (a temporary copy of the runtime files of this checkout, with a fake `yarn` in mode `real`, so
// the bundle holds this checkout's compiled dist and runtime closure), install them with `sdlc bundle install` into a
// temporary SDLC_HOME, and run the installed bundle's scripts/launch.mjs for a fixture repository with a stub `claude`.
// Every command runs with its own temporary HOME and SDLC_HOME and without SDLC_CONFIG and Git repository variables;
// the real ~/.sdlc and ~/.claude are never read or written, the real `claude` is never run, and nothing uses the network.

export { packageRoot, git, run, temporaryDirectory, type ProcessResult };

const sdlcHomes: string[] = [];

/** Make the read-only installed bundles writable, then remove every temporary directory. */
export async function cleanup(): Promise<void> {
  for (const directory of sdlcHomes.splice(0)) await makeTreeWritable(directory);
  await removeTemporaryDirectories();
}

export interface InstalledBundle {
  readonly id: string;
  readonly version: string;
  /** The installed directory, `<sdlcHome>/<id>`. */
  readonly directory: string;
  readonly sdlcHome: string;
  /** The fixture source repository the bundle was built from. */
  readonly source: string;
  readonly parent: string;
}

/** A temporary directory used as SDLC_HOME; its bundles are made writable again by cleanup(). */
export async function temporarySdlcHome(): Promise<string> {
  const directory = await temporaryDirectory('sdlc-lb-home-');
  sdlcHomes.push(directory);
  return directory;
}

/**
 * Build a bundle of `version` from a fixture source, with a final path equal to the directory `bundle install` puts it in
 * (`<sdlcHome>/<id>`, which the build and the id make a two-step: the id does not depend on the final path), and install it.
 */
export async function installBundle(options: { version: string; sdlcHome: string; home: string }): Promise<InstalledBundle> {
  const fixture = await createFixtureSource();
  const packagePath = join(fixture.source, 'package.json');
  const manifest = JSON.parse(await readFile(packagePath, 'utf8')) as Record<string, unknown>;
  manifest.version = options.version;
  await writeFile(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
  await git(fixture.source, ['add', '--', 'package.json']);
  await git(fixture.source, ['commit', '--quiet', '--no-verify', '-m', `version ${options.version}`]);
  const yarn = await createFakeYarn(fixture.parent);
  const probe = join(fixture.parent, 'bundle-probe');
  const probed = await build(fixture.source, probe, { yarn, mode: 'real' });
  if (probed.code !== 0) throw new Error(`the probe build failed: ${probed.stderr}`);
  const id = (await readManifest(probe)).id;
  const directory = join(options.sdlcHome, id);
  const out = join(fixture.parent, 'bundle');
  const built = await build(fixture.source, out, { yarn, mode: 'real', finalPath: directory });
  if (built.code !== 0) throw new Error(`the build failed: ${built.stderr}`);
  const installed = await runCli(['bundle', 'install', '--bundle', out, '--json'], { home: options.home, sdlcHome: options.sdlcHome });
  if (installed.code !== 0) throw new Error(`bundle install failed: ${installed.stderr.join('\n')}`);
  return { id, version: options.version, directory, sdlcHome: options.sdlcHome, source: fixture.source, parent: fixture.parent };
}

export interface StubClaude {
  readonly directory: string;
}

/**
 * A directory holding a stub `claude`. `--version` prints a version. Any other invocation records its arguments, working
 * directory and the environment variables below to `$STUB_RECORD` (as JSON, with its start and end times) and ends; with
 * `STUB_RESOLVE=1` it first resolves the entry agent (`--agent`) as Claude Code does (WI-0300): a `.md` file of the
 * repository's own `.claude/agents` (the working directory) whose front-matter `name` is the entry agent, then
 * `<dir>/.claude/agents/<name>.md` of each `--add-dir` directory in the order given, then `$HOME/.claude/agents/<name>.md`; it runs the PreToolUse hook command of that definition in a shell with a hook input
 * whose `agent_type` is the entry agent's name and a call every role is refused, and records the definition path, the
 * guard file the command names and the exit status; with `STUB_PEER` it stays running until that file exists (the other
 * session has started), within 20 seconds.
 */
export async function createStubClaude(parent: string): Promise<StubClaude> {
  const directory = join(parent, 'stub-bin');
  await mkdir(directory, { recursive: true });
  const script = [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    'const args = process.argv.slice(2);',
    "if (args[0] === '--version') { console.log('stub claude 0.0.0'); process.exit(0); }",
    'const startedAt = Date.now();',
    "if (process.env.STUB_RECORD) fs.writeFileSync(process.env.STUB_RECORD + '.started', String(startedAt));",
    'const record = { args, cwd: process.cwd(), startedAt, environment: {} };',
    "for (const name of ['HOME', 'SDLC_HOME', 'SDLC_ORCHESTRATOR_REPOSITORY', 'CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH']) record.environment[name] = process.env[name] ?? null;",
    "record.allEnvironment = Object.entries(process.env).map(([name, value]) => name + '=' + value);",
    "if (process.env.STUB_RESOLVE === '1') {",
    "  const entry = args[args.indexOf('--agent') + 1];",
    '  const candidates = [];',
    "  const own = process.cwd() + '/.claude/agents';",
    "  if (fs.existsSync(own)) for (const file of fs.readdirSync(own).filter((name) => name.endsWith('.md')).sort()) {",
    "    const front = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---/u.exec(fs.readFileSync(own + '/' + file, 'utf8'));",
    "    const named = front ? /^name:[ \\t]*(.*?)[ \\t]*$/mu.exec(front[1]) : null;",
    "    if (named && named[1] === entry) candidates.push(own + '/' + file);",
    '  }',
    "  args.forEach((argument, index) => { if (argument === '--add-dir') candidates.push(args[index + 1] + '/.claude/agents/' + entry + '.md'); });",
    "  candidates.push(process.env.HOME + '/.claude/agents/' + entry + '.md');",
    '  const definition = candidates.find((candidate) => fs.existsSync(candidate));',
    '  record.entry = entry;',
    '  record.definition = definition ? fs.realpathSync(definition) : null;',
    '  if (record.definition) {',
    "    const hook = /^ {10}command: '(.*)'$/mu.exec(fs.readFileSync(definition, 'utf8'));",
    '    record.hookCommand = hook ? hook[1] : null;',
    '    if (hook) {',
    '      record.guardFile = (/node "([^"]*sdlc-agent-guard\\.mjs)"/u.exec(hook[1]) ?? [])[1] ?? null;',
    "      const input = JSON.stringify({ agent_type: entry, tool_name: 'Bash', cwd: process.cwd(), tool_input: { command: 'git push origin master' } });",
    "      const result = spawnSync('sh', ['-c', hook[1]], { input, encoding: 'utf8', cwd: process.cwd() });",
    '      record.guardStatus = result.status;',
    '      record.guardStderr = result.stderr;',
    '    }',
    '  }',
    '}',
    "if (process.env.STUB_PEER) {",
    '  const until = Date.now() + 20000;',
    '  while (!fs.existsSync(process.env.STUB_PEER + \'.started\') && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);',
    '  record.peerStarted = fs.existsSync(process.env.STUB_PEER + \'.started\');',
    '}',
    'record.endedAt = Date.now();',
    "if (process.env.STUB_RECORD) fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify(record));",
    '',
  ].join('\n');
  await writeFile(join(directory, 'claude'), script);
  await chmod(join(directory, 'claude'), 0o755);
  return { directory };
}

export interface StubRecord {
  readonly args: string[];
  readonly cwd: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly environment: Record<string, string | null>;
  readonly allEnvironment: string[];
  readonly entry?: string;
  readonly definition?: string | null;
  readonly hookCommand?: string | null;
  readonly guardFile?: string | null;
  readonly guardStatus?: number | null;
  readonly guardStderr?: string;
  readonly peerStarted?: boolean;
}

export async function readStubRecord(path: string): Promise<StubRecord> {
  return JSON.parse(await readFile(path, 'utf8')) as StubRecord;
}

/** The path of Claude Code's record of trusted folders in a temporary HOME (WI-0300). */
export function claudeRecordPath(home: string): string {
  return join(home, '.claude.json');
}

/**
 * Write `<home>/.claude.json` in the shape the real Claude Code keeps (WI-0300): a `projects` object with one entry for each
 * directory, `hasTrustDialogAccepted` set as given. A launch from a bundle refuses a bundle directory that this record does not
 * trust (itself or a parent of it), so a test that launches from a bundle trusts the SDLC_HOME its bundles are installed in.
 */
export async function writeClaudeRecord(home: string, projects: Readonly<Record<string, boolean>>, extra: Record<string, unknown> = {}): Promise<void> {
  const entries = Object.fromEntries(Object.entries(projects).map(([directory, trusted]) => [directory, { allowedTools: [], mcpServers: {}, hasTrustDialogAccepted: trusted }]));
  await writeFile(claudeRecordPath(home), `${JSON.stringify({ ...extra, projects: entries }, null, 2)}\n`);
}

/** Trust each of `directories` (a bundle directory, or the SDLC_HOME that holds bundles) in the temporary HOME. */
export async function trustDirectories(home: string, directories: readonly string[]): Promise<void> {
  await writeClaudeRecord(home, Object.fromEntries(directories.map((directory) => [directory, true])));
}

const MANAGED_START = '# >>> sdlc managed hook >>>';
const MANAGED_END = '# <<< sdlc managed hook <<<';
const DISPATCHING_HOOKS = ['pre-commit', 'post-merge', 'pre-push'] as const;

export interface LaunchRepository {
  readonly directory: string;
  readonly record: string;
}

/** A committed repository on master whose dispatching hooks hold the managed block that calls the dispatcher of `sdlcRoot` (a bundle's directory or a checkout). */
export async function createLaunchRepository(parent: string, name: string, sdlcRoot: string): Promise<LaunchRepository> {
  const directory = join(parent, name);
  await mkdir(directory, { recursive: true });
  await git(directory, ['init', '--quiet', '--initial-branch=master']);
  await git(directory, ['config', 'user.email', 'launch-bundle-tests@example.invalid']);
  await git(directory, ['config', 'user.name', 'launch bundle tests']);
  await writeFile(join(directory, 'README.md'), 'launch fixture\n');
  await git(directory, ['add', '--', 'README.md']);
  await git(directory, ['commit', '--quiet', '--no-verify', '-m', 'launch fixture baseline']);
  const hooks = join(directory, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  for (const hook of DISPATCHING_HOOKS) {
    const text = ['#!/bin/sh', MANAGED_START, `node "${join(sdlcRoot, 'scripts', 'git_hooks.mjs')}" dispatch "${hook}" "$@"`, 'status=$?', 'if [ "$status" -ne 0 ]; then exit "$status"; fi', MANAGED_END, ''].join('\n');
    await writeFile(join(hooks, hook), text);
    await chmod(join(hooks, hook), 0o755);
  }
  return { directory, record: join(parent, `${name}-stub-record.json`) };
}

export interface LaunchOptions {
  /** The launch script: bundleScript(bundle), or this checkout's scripts/launch.mjs. */
  readonly script: string;
  readonly home: string;
  /** SDLC_HOME of the launch; undefined leaves it unset. */
  readonly sdlcHome?: string;
  readonly stub: StubClaude;
  readonly repository: LaunchRepository;
  readonly dryRun?: boolean;
  /** Further launch options, for example `--trust` (WI-0300). */
  readonly extraArguments?: readonly string[];
  readonly extraEnvironment?: NodeJS.ProcessEnv;
}

export interface LaunchResult extends ProcessResult {
  /** The `launch: error:`/`launch: warning:` lines and the other standard-error lines. */
  readonly errorLines: string[];
  /** The printed `command:` line, without its prefix. */
  readonly command: string | undefined;
}

export function bundleScript(bundle: InstalledBundle): string {
  return join(bundle.directory, 'scripts', 'launch.mjs');
}

/** Run `node <script> --repository <repository> [--dry-run] [<extra arguments>]` with the stub `claude` first on PATH. */
export async function launch(options: LaunchOptions): Promise<LaunchResult> {
  const args = [options.script, '--repository', options.repository.directory, ...(options.dryRun === true ? ['--dry-run'] : []), ...(options.extraArguments ?? [])];
  const result = await run(process.execPath, args, options.repository.directory, {
    HOME: options.home,
    XDG_CONFIG_HOME: join(options.home, '.config'),
    SDLC_HOME: options.sdlcHome,
    PATH: `${options.stub.directory}${delimiter}${process.env.PATH ?? ''}`,
    STUB_RECORD: options.repository.record,
    ...options.extraEnvironment,
  });
  return {
    ...result,
    errorLines: result.stderr.split('\n').filter(Boolean),
    command: result.stdout.split('\n').find((line) => line.startsWith('command: '))?.slice('command: '.length),
  };
}

/** Every regular file below `directory` as `<relative path>` -> content, links followed not at all. */
export async function listTree(directory: string, prefix = ''): Promise<string[]> {
  const paths: string[] = [];
  let entries;
  try {
    entries = await readdir(join(directory, prefix), { withFileTypes: true });
  } catch {
    return paths;
  }
  for (const entry of entries) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    paths.push(path);
    if (entry.isDirectory()) paths.push(...await listTree(directory, path));
  }
  return paths.sort();
}

/** A copy of the agent definitions and orchestrator library of this checkout, laid out as a source checkout's `.claude`. */
export async function createCheckoutCopy(parent: string): Promise<string> {
  const root = join(parent, 'checkout-copy');
  await mkdir(join(root, '.claude', 'scripts'), { recursive: true });
  await cp(join(packageRoot, '.claude', 'agents'), join(root, '.claude', 'agents'), { recursive: true });
  await writeFile(join(root, '.claude', 'scripts', 'sdlc-orchestrator-lib.mjs'), '// a checkout copy\n');
  return realpath(root);
}
