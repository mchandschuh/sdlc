import { cp, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join, relative } from 'node:path';
import {
  bundleCli, createConsumer, filesContaining, git, install, parseReport, readJson, snapshotHome, snapshotRepository, snapshotTree, terminal,
  type Checkout, type RunResult, type World,
} from './installer.js';
import { makeTreeWritable } from './bundle-install.js';

// Helpers shared by tests/install/WI-0290.test.ts (the migration) and tests/install/WI-0290-acceptance.test.ts (the acceptance
// suite). They build on the worlds, fixture checkouts, consumers and snapshots of tests/support/installer.ts (WI-0287): a world is a
// temporary HOME with its own PATH, and every command runs with that HOME and without SDLC_* variables. The legacy machine is a
// ~/.claude/agents link and an `sdlc` link in each of two PATH directories, all into a fixture checkout.

export const RECORD_SCHEMA = 'sdlc-migration-record/v1/sdlc-migration-record.schema.json';
/** The line `migrate` prints to put the shim on a terminal's PATH, written out. */
export const EVAL_LINE = 'eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"';

export interface LegacyLink {
  readonly path: string;
  readonly target: string;
}

export interface LegacyMachine {
  readonly checkout: Checkout;
  readonly agents: string;
  readonly pathA: string;
  readonly pathB: string;
  /** The links in the order `migrate` finds them: the agents link, then the entries of PATH. */
  readonly links: readonly LegacyLink[];
  /** The PATH of a run: the two directories, then the PATH of the world. */
  readonly path: string;
}

export interface MigrationRecord {
  schema: string;
  id: string;
  createdAt: string;
  links: { path: string; target: string }[];
  rolledBackAt: string | null;
}

/** `~/.claude/agents` and an `sdlc` entry in each of two PATH directories (one with a relative target), all links into the checkout. */
export async function createLegacyMachine(world: World, checkout: Checkout): Promise<LegacyMachine> {
  const agents = join(world.home, '.claude', 'agents');
  await mkdir(join(world.home, '.claude'), { recursive: true });
  await symlink(join(checkout.source, '.claude', 'agents'), agents, 'dir');
  const pathA = join(world.parent, 'path-a');
  const pathB = join(world.parent, 'path-b');
  await mkdir(pathA);
  await mkdir(pathB);
  const cli = join(checkout.source, 'bin', 'cli.js');
  const relativeTarget = relative(pathB, cli);
  await symlink(cli, join(pathA, 'sdlc'));
  await symlink(relativeTarget, join(pathB, 'sdlc'));
  return {
    checkout,
    agents,
    pathA,
    pathB,
    links: [
      { path: agents, target: join(checkout.source, '.claude', 'agents') },
      { path: join(pathA, 'sdlc'), target: cli },
      { path: join(pathB, 'sdlc'), target: relativeTarget },
    ],
    path: [pathA, pathB, world.path].join(delimiter),
  };
}

export interface InstalledWorld {
  readonly id: string;
  readonly consumer: string;
}

/** Install the bundle of `checkout` into the world from a new consumer repository; `bind` also binds it, `legacy` gives it the pin and the entry scripts. */
export async function installBundle(world: World, checkout: Checkout, options: { readonly bind?: boolean; readonly legacy?: boolean; readonly name?: string } = {}): Promise<InstalledWorld> {
  const consumer = await createConsumer(world, options.name ?? 'consumer', options.legacy === true ? { legacy: true } : {});
  const result = await install(world, checkout, { cwd: consumer, args: options.bind === true ? ['--bind'] : [] });
  if (result.code !== 0) throw new Error(`install failed: ${result.stderr}`);
  return { id: parseReport(result).bundle!.id, consumer };
}

/** `sdlc migrate <args>` of the installed bundle `id`, run in `cwd` with the legacy machine's PATH when given. */
export function migrate(world: World, id: string, args: readonly string[], cwd: string, machine?: LegacyMachine, extra: Readonly<Record<string, string | undefined>> = {}): Promise<RunResult> {
  return bundleCli(world, id, ['migrate', ...args], cwd, { ...(machine === undefined ? {} : { PATH: machine.path }), ...extra });
}

export const migrationsDirectory = (world: World): string => join(world.home, '.sdlc', 'migrations');

/** The records of the world, oldest first, as `{ file, record }`. */
export async function readRecords(world: World): Promise<{ file: string; record: MigrationRecord }[]> {
  let names: string[];
  try {
    names = (await readdir(migrationsDirectory(world))).sort();
  } catch {
    return [];
  }
  const records: { file: string; record: MigrationRecord }[] = [];
  for (const name of names) records.push({ file: join(migrationsDirectory(world), name), record: await readJson<MigrationRecord>(join(migrationsDirectory(world), name)) });
  return records;
}

export interface MachineState {
  readonly home: Record<string, string>;
  readonly pathA: Record<string, string>;
  readonly pathB: Record<string, string>;
  readonly checkout: Record<string, string>;
  readonly repository: Awaited<ReturnType<typeof snapshotRepository>>;
}

/** Everything a run that changes nothing must leave as it was: HOME, both PATH directories, the checkout and the consumer. */
export async function machineState(world: World, machine: LegacyMachine, consumer: string): Promise<MachineState> {
  return {
    home: await snapshotHome(world),
    pathA: await snapshotTree(machine.pathA),
    pathB: await snapshotTree(machine.pathB),
    checkout: await snapshotTree(machine.checkout.source, ['.git']),
    repository: await snapshotRepository(world, consumer),
  };
}

/** The text a link holds, or null when nothing is at the path. */
export async function linkText(path: string): Promise<string | null> {
  try {
    return (await lstat(path)).isSymbolicLink() ? await readlink(path) : '<not a link>';
  } catch {
    return null;
  }
}

export async function linkTexts(links: readonly LegacyLink[]): Promise<(string | null)[]> {
  return Promise.all(links.map((item) => linkText(item.path)));
}

/** Remove every entry of the legacy machine so that a case can build another one in the same world. */
export async function clearMachine(world: World, machine: LegacyMachine): Promise<void> {
  await rm(machine.agents, { recursive: true, force: true });
  for (const directory of [machine.pathA, machine.pathB]) for (const name of await readdir(directory)) await rm(join(directory, name), { recursive: true, force: true });
  await mkdir(join(world.home, '.claude'), { recursive: true });
}

/** The lines of a run's standard output without the trailing newline. */
export function outputLines(result: RunResult): string[] {
  return result.stdout.split('\n').filter((line) => line !== '');
}

/** The refusal of a run: exit 1, nothing on standard output and one line on standard error. */
export function oneErrorLine(result: RunResult): string {
  if (result.code !== 1) throw new Error(`expected exit 1, got ${String(result.code)}: ${result.stdout}${result.stderr}`);
  if (result.stdout !== '') throw new Error(`a refusal prints nothing on standard output: ${result.stdout}`);
  const lines = result.stderr.split('\n').filter((line) => line !== '');
  if (lines.length !== 1) throw new Error(`a refusal prints one line on standard error: ${result.stderr}`);
  return lines[0]!;
}

// ---------------------------------------------------------------------------------------------------------------
// The acceptance suite

export interface ScanResult {
  /** The paths and the kind of each hit: `name`, `content` or `link`. */
  readonly hits: string[];
  readonly files: number;
  readonly filesUnderNodeModules: number;
  readonly links: number;
}

/**
 * Scan every file path (relative to the root, so a name that spells the needle as a path component is found), every file content (binary files and node_modules included) and every symbolic link target text below
 * `root` for each needle. Links are never followed, and nothing is skipped. The result counts what it read, so a test can show that
 * the scan reached node_modules, files and links.
 */
export async function scanTree(root: string, needles: readonly string[]): Promise<ScanResult> {
  const hits: string[] = [];
  let files = 0;
  let filesUnderNodeModules = 0;
  let links = 0;
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const shown = relative(root, path);
      // A needle is an absolute path, which no single file name holds: match it against the path below the root, so a directory
      // tree that mirrors the checkout's path is a hit.
      for (const needle of needles) if (`/${shown}`.includes(needle)) hits.push(`name:${shown}`);
      if (entry.isSymbolicLink()) {
        links += 1;
        const target = await readlink(path);
        for (const needle of needles) if (target.includes(needle)) hits.push(`link:${shown}`);
      } else if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        files += 1;
        if (shown.split('/').includes('node_modules')) filesUnderNodeModules += 1;
        const bytes = await readFile(path);
        for (const needle of needles) if (bytes.includes(needle)) hits.push(`content:${shown}`);
      }
    }
  };
  await visit(root);
  return { hits, files, filesUnderNodeModules, links };
}

/**
 * A copy of the installed bundle directory with the needle planted three ways: inside a text file, inside a binary file under
 * node_modules, and as the target of a symbolic link. Returns the root of the copy and the paths the scan must report.
 */
export async function plantedCopy(world: World, bundleDirectory: string, needle: string): Promise<{ root: string; expected: string[] }> {
  const root = join(world.parent, 'planted-copy');
  await cp(bundleDirectory, root, { recursive: true, verbatimSymlinks: true });
  await makeTreeWritable(root);
  const modules = join(root, 'node_modules');
  await mkdir(join(modules, 'planted'), { recursive: true });
  await writeFile(join(root, 'scripts', 'planted-text.mjs'), `// built from ${needle}\n`);
  await writeFile(join(modules, 'planted', 'binary.node'), Buffer.concat([Buffer.from([0, 255, 1, 2, 0]), Buffer.from(needle), Buffer.from([0, 7, 255])]));
  await symlink(`${needle}/bin/cli.js`, join(root, 'bin', 'planted-link'));
  return { root, expected: ['content:scripts/planted-text.mjs', 'content:node_modules/planted/binary.node', 'link:bin/planted-link'].sort() };
}

/**
 * Add to a fixture checkout, before it is installed, a line in scripts/git_hooks.mjs that appends `<marker>:<arguments>` to the file
 * named by WI0290_HOOK_LOG, and commit it. A bundle built from the checkout then carries a hook handler that tells it apart from a
 * bundle of another checkout.
 */
export async function markHookHandler(world: World, checkout: Checkout, marker: string): Promise<void> {
  const path = join(checkout.source, 'scripts', 'git_hooks.mjs');
  const lines = (await readFile(path, 'utf8')).split('\n');
  const first = lines.findIndex((line) => line.startsWith('import '));
  const added = [
    "import { appendFileSync as appendHookLog } from 'node:fs';",
    `if (process.env.WI0290_HOOK_LOG) appendHookLog(process.env.WI0290_HOOK_LOG, ${JSON.stringify(`${marker}:`)} + process.argv.slice(2).join(' ') + '\\n');`,
  ];
  lines.splice(first, 0, ...added);
  await writeFile(path, lines.join('\n'));
  await git(world, checkout.source, ['add', '--', 'scripts/git_hooks.mjs']);
  await git(world, checkout.source, ['commit', '--quiet', '--no-verify', '-m', `mark the hook handler ${marker}`]);
}

export interface AgentCommands {
  /** The PreToolUse hook command of the definition, as Claude Code runs it in a shell. */
  readonly guard: string;
  /** The `node "<path>/sdlc-orchestrator-state.mjs"` command the definition names as STATE. */
  readonly state: string;
}

/** The guard hook command and the state-script command that an agent definition file of a bundle holds. */
export async function agentCommands(definition: string): Promise<AgentCommands> {
  const text = await readFile(definition, 'utf8');
  const guard = /^ {10}command: '(.*)'$/mu.exec(text)?.[1];
  const state = /`(node "[^"]*sdlc-orchestrator-state\.mjs")`/u.exec(text)?.[1];
  if (guard === undefined || state === undefined) throw new Error(`${definition} holds no guard command or no state-script command`);
  return { guard, state };
}

/** Run a shell command line the way an agent hook is run: `sh -c`, the given input on standard input. */
export function shell(world: World, cwd: string, line: string, input: string, extra: Readonly<Record<string, string | undefined>> = {}): Promise<RunResult> {
  return terminal(world, cwd, `${line} <<'SDLC_INPUT'\n${input}\nSDLC_INPUT`, { extraEnvironment: extra });
}

export { filesContaining, git, readJson, snapshotRepository, snapshotTree };
