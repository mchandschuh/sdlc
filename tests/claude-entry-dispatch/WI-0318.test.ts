/**
 * Tests of WI-0318: the team policy key `worktreePreparation`, the state-script command `prepare-worktree` and the `gate-run`
 * refusal while the latest preparation of a worktree failed. Every test builds a temporary repository with a context
 * worktree (and, where needed, a planning worktree) and runs the state script as a child process with a temporary HOME and
 * sdlc home, so no test reads this repository's own `.docs` data or orchestrator state, the user's configuration or the sdlc
 * home, and no preparation command installs a package: they only write files. The shared helpers come from
 * tests/support/claude-entry-dispatch.ts and tests/support/configuration-layers.ts.
 */
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  childEnvironment, cleanupTemporaryDirectories, git, ITEMS, ROUND_LIMITS, runNode, runStateScript, scripts, trackTemporaryDirectory,
  workItem, write,
} from '../support/claude-entry-dispatch.js';
import {
  COMMITTED_FILE, commitFile, CONFIG_V2, committedFileProblems, configProblems, createLayerFixture, printedDocument, removeLayerFixtures, runLaunch, writeUserRepositoryFile,
} from '../support/configuration-layers.js';

const TIMEOUT = 180_000;
const ID = 'WI-0318';
const CONTEXT_BRANCH = 'WI-0318-prepare-worktree';
const PLANNING_BRANCH = 'WI-0318-planning';
const STATE_SCRIPT = join(scripts, 'sdlc-orchestrator-state.mjs');
const ORCHESTRATOR = '.git/sdlc-orchestrator';
const PREPARATION = ['echo first >> log.txt', 'echo second >> log.txt'];

afterEach(async () => {
  await Promise.all([cleanupTemporaryDirectories(), removeLayerFixtures()]);
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-CONFIGURATION-LAYERS

describe('the worktreePreparation setting of the orchestrator configuration (WI-0318)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0318-10000000_TC-SETTING
  it('WI-0318-10000000_TC-SETTING defaults worktreePreparation to [], resolves it from the committed file and the per-user repository file, and has the schema accept it', async () => {
    const commands = ['echo one', 'echo two'];
    const withoutLayer = await createLayerFixture();
    const base = await printedDocument(withoutLayer, [], { environment: { SDLC_HOME: withoutLayer.sdlcHome } });
    expect(base.config.worktreePreparation, 'empty without a layer that sets it').toEqual([]);

    const committed = await createLayerFixture();
    await commitFile(committed, committed.root, COMMITTED_FILE, { schema: CONFIG_V2, worktreePreparation: commands });
    const fromCommitted = await printedDocument(committed, [], { environment: { SDLC_HOME: committed.sdlcHome } });
    expect(fromCommitted.config.worktreePreparation, 'set in the committed file').toEqual(commands);
    expect(fromCommitted.config, 'every other key as without the setting').toEqual({ ...base.config, worktreePreparation: commands });

    const perUser = await createLayerFixture();
    await writeUserRepositoryFile(perUser, perUser.sdlcHome, { worktreePreparation: commands });
    const fromUserFile = await printedDocument(perUser, [], { environment: { SDLC_HOME: perUser.sdlcHome } });
    expect(fromUserFile.config.worktreePreparation, 'set only in the per-user repository file').toEqual(commands);
    expect(fromUserFile.config, 'every other key as without the setting').toEqual({ ...base.config, worktreePreparation: commands });

    expect(await configProblems({ schema: CONFIG_V2, worktreePreparation: commands }), 'a layer document that sets it').toEqual([]);
    expect(await committedFileProblems({ schema: CONFIG_V2, worktreePreparation: commands }), 'a committed-file document that sets it').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0318-10000000_TC-SETTING-REFUSED
  it('WI-0318-10000000_TC-SETTING-REFUSED refuses a worktreePreparation that is not an array of non-empty strings, naming the file and the key, and has the schema reject it', async () => {
    const layered = await createLayerFixture();
    const file = await writeUserRepositoryFile(layered, layered.sdlcHome, { worktreePreparation: 'yarn install' });
    for (const value of ['yarn install', [1], ['']]) {
      await writeFile(file, `${JSON.stringify({ worktreePreparation: value })}\n`);
      const label = JSON.stringify(value);
      const run = await runLaunch(layered, ['--print-config'], { environment: { SDLC_HOME: layered.sdlcHome } });
      expect(run.code, `${label}: exit 1`).toBe(1);
      expect(run.stdout, `${label}: nothing on stdout`).toBe('');
      expect(run.stderr, `${label}: names the layer file`).toContain(file);
      expect(run.stderr, `${label}: names the key`).toContain('worktreePreparation');
    }
    // The same file with an array of non-empty strings resolves: the refusals above are about the value, not about the key.
    await writeFile(file, `${JSON.stringify({ worktreePreparation: ['echo one'] })}\n`);
    const accepted = await runLaunch(layered, ['--print-config'], { environment: { SDLC_HOME: layered.sdlcHome } });
    expect(accepted.code, accepted.stderr).toBe(0);
    for (const value of ['yarn install', ['']]) {
      expect((await configProblems({ schema: CONFIG_V2, worktreePreparation: value })).length, `the schema rejects ${JSON.stringify(value)}`).toBeGreaterThan(0);
      expect((await committedFileProblems({ schema: CONFIG_V2, worktreePreparation: value })).length, `the committed-file definition rejects ${JSON.stringify(value)}`).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// FIX-WORKTREE-PREPARATION

interface Context {
  /** The main checkout, on master. */
  readonly main: string;
  /** The context worktree of WI-0318 (branch WI-0318-prepare-worktree). */
  readonly context: string;
  /** The planning worktree of WI-0318 (branch WI-0318-planning). */
  readonly planning: string;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * A repository (master, with the work-item.json of WI-0318 naming its context branch, and a `.gitignore` for `node_modules/`),
 * its context worktree and its planning worktree, with a temporary HOME and sdlc home and the preparation `commands`.
 * `files.master` are committed on master, and `files.branch` on the context branch before its worktree is added.
 */
async function repository(
  commands: readonly string[],
  files: { readonly master?: Readonly<Record<string, string>>; readonly branch?: Readonly<Record<string, string>> } = {},
): Promise<Context> {
  const base = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0318-'))));
  const main = join(base, 'main');
  await mkdir(main);
  await mkdir(join(base, 'home'));
  await mkdir(join(base, 'sdlc-home'));
  await git(main, ['init', '--quiet', '--initial-branch=master']);
  await write(main, '.gitignore', 'node_modules/\n');
  await write(main, 'README.md', 'preparation fixture\n');
  await write(main, `${ITEMS}/${ID}/work-item.json`, workItem(ID, 'active', { context: { mergeTarget: { branch: 'master' }, branch: { name: CONTEXT_BRANCH, created: true } } }));
  for (const [path, content] of Object.entries(files.master ?? {})) await write(main, path, content);
  await git(main, ['add', '-A']);
  await git(main, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
  await git(main, ['switch', '--quiet', '-c', CONTEXT_BRANCH]);
  for (const [path, content] of Object.entries(files.branch ?? {})) await write(main, path, content);
  await git(main, ['add', '-A']);
  await git(main, ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'context branch change']);
  await git(main, ['switch', '--quiet', 'master']);
  const context = join(base, 'context');
  const planning = join(base, 'planning');
  await git(main, ['worktree', 'add', '--quiet', context, CONTEXT_BRANCH]);
  await git(main, ['worktree', 'add', '--quiet', '-b', PLANNING_BRANCH, planning, 'master']);
  const result: Context = { main, context, planning, env: childEnvironment(join(base, 'home'), join(base, 'sdlc-home')) };
  await setPreparation(result, commands);
  return result;
}

/** Records the orchestrator configuration of the state script: the round limits and `worktreePreparation`. */
async function setPreparation(context: Context, commands: readonly string[]): Promise<void> {
  await write(context.main, `${ORCHESTRATOR}/config.json`, `${JSON.stringify({ ...ROUND_LIMITS, worktreePreparation: commands }, null, 2)}\n`);
}

/** Runs `prepare-worktree --work-item WI-0318` as a child process of the state script with `directory` as its working directory. */
function prepare(context: Context, directory: string): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  return runNode([STATE_SCRIPT, 'prepare-worktree', '--work-item', ID], directory, context.env);
}

interface Event {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** The events of the repository's orchestrator event log of type `type`, oldest first. */
async function events(context: Context, type: string): Promise<Event[]> {
  const text = await readFile(join(context.main, ORCHESTRATOR, 'events.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Event).filter((event) => event.type === type);
}

async function lines(path: string): Promise<string[]> {
  return (await readFile(path, 'utf8')).split('\n').filter(Boolean);
}

async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

/** `git status --porcelain --ignored` of `directory`, as lines. */
async function status(directory: string): Promise<string[]> {
  return (await git(directory, ['status', '--porcelain', '--ignored'])).split('\n').filter(Boolean);
}

describe('prepare-worktree, once per context worktree (WI-0318)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0318-10000000_TC-PREPARE
  it('WI-0318-10000000_TC-PREPARE runs the claimed configuration commands in order in the root of the context worktree and logs one event with each command, its exit code and its duration', async () => {
    const context = await repository(PREPARATION);
    // The claim records the configuration in force; the effective configuration changes afterwards.
    expect((await runStateScript(scripts, context.main, ['claim', '--work-item', ID, '--stage', 'implement', '--agent', 'sdlc-implementer'], context.env)).status).toBe(0);
    await setPreparation(context, ['touch other.txt']);
    const subdirectory = join(context.context, 'sub');
    await mkdir(subdirectory);

    const run = await prepare(context, subdirectory);

    expect(run.status, run.stderr).toBe(0);
    expect(await lines(join(context.context, 'log.txt')), 'the two commands ran in the worktree root, in order').toEqual(['first', 'second']);
    expect(await present(join(subdirectory, 'log.txt')), 'nothing was written in the subdirectory').toBe(false);
    expect(await present(join(context.context, 'other.txt')), 'the effective configuration was not used').toBe(false);
    expect(await present(join(subdirectory, 'other.txt')), 'the other command created no file in the subdirectory either').toBe(false);
    const logged = await events(context, 'worktree-prepare');
    expect(logged, 'exactly one event').toHaveLength(1);
    expect(logged[0]).toMatchObject({ workItemId: ID, worktree: context.context });
    const commands = logged[0]?.commands as Array<{ command: string; exitCode: number; durationMs: number }>;
    expect(commands.map((entry) => [entry.command, entry.exitCode]), 'one entry per command, in order').toEqual(PREPARATION.map((command) => [command, 0]));
    for (const entry of commands) expect(Number.isInteger(entry.durationMs) && entry.durationMs >= 0, `${entry.command}: durationMs`).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0318-10000000_TC-ONCE-PER-WORKTREE
  it('WI-0318-10000000_TC-ONCE-PER-WORKTREE starts nothing in a prepared worktree and prepares a worktree again that was removed and added at the same path', async () => {
    const context = await repository(PREPARATION);
    expect((await prepare(context, context.context)).status).toBe(0);
    expect(await lines(join(context.context, 'log.txt'))).toEqual(['first', 'second']);

    const again = await prepare(context, context.context);
    expect(again.status, again.stderr).toBe(0);
    expect(await lines(join(context.context, 'log.txt')), 'the file is unchanged').toEqual(['first', 'second']);
    expect(await events(context, 'worktree-prepare'), 'no further event').toHaveLength(1);

    await git(context.main, ['worktree', 'remove', '--force', context.context]);
    await git(context.main, ['worktree', 'add', '--quiet', context.context, CONTEXT_BRANCH]);
    const added = await prepare(context, context.context);
    expect(added.status, added.stderr).toBe(0);
    expect(await lines(join(context.context, 'log.txt')), 'both commands started again in the new worktree').toEqual(['first', 'second']);
    expect(await events(context, 'worktree-prepare'), 'one more event').toHaveLength(2);
  });

  // SDLC-TEST-CASE: WI-0318-10000000_TC-NOT-CONFIGURED
  it('WI-0318-10000000_TC-NOT-CONFIGURED starts nothing, logs nothing and leaves the worktree as it was with worktreePreparation []', async () => {
    const context = await repository([]);
    const before = await status(context.context);

    const run = await prepare(context, context.context);

    expect(run.status, run.stderr).toBe(0);
    expect(await events(context, 'worktree-prepare'), 'no event').toEqual([]);
    expect(await status(context.context), 'git status --porcelain --ignored is unchanged').toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0318-10000000_TC-NOT-CONTEXT-WORKTREE
  it('WI-0318-10000000_TC-NOT-CONTEXT-WORKTREE refuses the planning worktree and the main checkout without starting a command', async () => {
    const context = await repository(PREPARATION);
    for (const [directory, branch] of [[context.planning, PLANNING_BRANCH], [context.main, 'master']] as const) {
      const run = await prepare(context, directory);
      expect(run.status, `${branch}: exit 1`).toBe(1);
      expect(run.stderr.trim().split('\n'), `${branch}: one stderr line`).toHaveLength(1);
      expect(run.stderr, `${branch}: names the branch checked out there`).toContain(branch);
      expect(await present(join(directory, 'log.txt')), `${branch}: no file created`).toBe(false);
    }
    expect(await events(context, 'worktree-prepare'), 'no event').toEqual([]);
    expect(await present(join(context.context, 'log.txt')), 'the context worktree was not prepared either').toBe(false);
  });
});

describe('a failed preparation and gate-run (WI-0318)', { timeout: TIMEOUT }, () => {
  const FAILING = ['echo one >> a.txt', 'exit 7', 'touch c.txt'];

  // SDLC-TEST-CASE: WI-0318-10000000_TC-PREPARATION-FAILS
  it('WI-0318-10000000_TC-PREPARATION-FAILS stops at the failing command with exit 3 and a line that names it and its exit status, and starts again on the next run', async () => {
    const context = await repository(FAILING);
    const first = await prepare(context, context.context);

    expect(first.status, 'exit 3').toBe(3);
    expect(first.stderr, 'names the failing command').toContain('"exit 7"');
    expect(first.stderr, 'and its exit status').toContain('status 7');
    expect(await present(join(context.context, 'c.txt')), 'the third command did not start').toBe(false);
    const logged = await events(context, 'worktree-prepare');
    expect(logged).toHaveLength(1);
    const commands = logged[0]?.commands as Array<{ command: string; exitCode: number }>;
    expect(commands.map((entry) => [entry.command, entry.exitCode]), 'exactly the two commands it started').toEqual([[FAILING[0], 0], [FAILING[1], 7]]);

    const second = await prepare(context, context.context);
    expect(second.status, 'the next run fails again').toBe(3);
    expect(await lines(join(context.context, 'a.txt')), 'the first command ran again').toEqual(['one', 'one']);
    expect(await events(context, 'worktree-prepare'), 'one event per run').toHaveLength(2);
  });

  // SDLC-TEST-CASE: WI-0318-10000000_TC-GATE-RUN-REFUSED
  it('WI-0318-10000000_TC-GATE-RUN-REFUSED runs no gate in a worktree whose latest preparation failed, and runs it once the worktree is prepared', async () => {
    const context = await repository(FAILING);
    expect((await prepare(context, context.context)).status).toBe(3);
    const gate = ['gate-run', '--work-item', ID, '--agent', 'sdlc-implementer', '--command', 'touch marker.txt'];

    const refused = await runStateScript(scripts, context.context, gate, context.env, context.context);

    expect(refused.status, 'exit 1').toBe(1);
    expect(await present(join(context.context, 'marker.txt')), 'the gate command did not run').toBe(false);
    expect([...await events(context, 'gate-start'), ...await events(context, 'gate-end')], 'no gate event').toEqual([]);
    expect(refused.stderr, 'names the failed command').toContain('"exit 7"');
    expect(refused.stderr, 'and its exit status').toContain('status 7');

    await setPreparation(context, ['true']);
    expect((await prepare(context, context.context)).status, 'a later run prepares the worktree').toBe(0);
    const allowed = await runStateScript(scripts, context.context, gate, context.env, context.context);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(await present(join(context.context, 'marker.txt')), 'the gate command ran').toBe(true);
    expect(await events(context, 'gate-start'), 'one gate-start').toHaveLength(1);
    expect(await events(context, 'gate-end'), 'one gate-end').toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0318-10000000_TC-UNPREPARED-WORKTREE
  it('WI-0318-10000000_TC-UNPREPARED-WORKTREE runs the gate of a worktree in which prepare-worktree never ran as before and prepares nothing', async () => {
    const context = await repository(['touch prepared.txt']);

    const run = await runStateScript(scripts, context.context, ['gate-run', '--work-item', ID, '--agent', 'sdlc-implementer', '--command', 'exit 5'], context.env, context.context);

    expect(run.status, run.stderr).toBe(5);
    expect(await present(join(context.context, 'prepared.txt')), 'no preparation command ran').toBe(false);
    expect(await events(context, 'worktree-prepare'), 'no worktree-prepare event').toEqual([]);
    expect(await events(context, 'gate-start'), 'one gate-start').toHaveLength(1);
    const ended = await events(context, 'gate-end');
    expect(ended, 'one gate-end').toHaveLength(1);
    expect(ended[0]?.exitCode, 'with the exit code of the gate').toBe(5);
  });
});

describe('a worktree is prepared from its own branch (WI-0318)', { timeout: TIMEOUT }, () => {
  /** The entries of `directory` below it, each with its content (a directory as `dir`), sorted. */
  async function snapshot(directory: string, prefix = ''): Promise<string[]> {
    const found: string[] = [];
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) found.push(`${path}/`, ...await snapshot(join(directory, entry.name), `${path}/`));
      else found.push(`${path}=${await readFile(join(directory, entry.name), 'utf8')}`);
    }
    return found;
  }

  // SDLC-TEST-CASE: WI-0318-10000000_TC-OWN-BRANCH
  it('WI-0318-10000000_TC-OWN-BRANCH prepares a context branch with its own package.json and lockfile from its own files and links nothing from the main checkout', async () => {
    const manifest = '{"name":"fixture","version":"1.0.0"}\n';
    const context = await repository(['mkdir -p node_modules && cp yarn.lock node_modules/yarn.lock.copy'], {
      master: { 'package.json': manifest, 'yarn.lock': '# master lockfile\n' },
      branch: { 'yarn.lock': '# branch lockfile\n' },
    });
    // The main checkout has installed packages of its own, which the worktree must neither use nor change.
    await write(context.main, 'node_modules/pkg/index.js', 'module.exports = "main";\n');
    const mainBefore = await snapshot(join(context.main, 'node_modules'));
    const statusBefore = await status(context.context);
    expect(await readFile(join(context.main, 'yarn.lock'), 'utf8'), 'the primary branch has its own lockfile').toBe('# master lockfile\n');
    expect(await readFile(join(context.context, 'yarn.lock'), 'utf8'), 'the context branch has another lockfile').toBe('# branch lockfile\n');

    const run = await prepare(context, context.context);

    expect(run.status, run.stderr).toBe(0);
    const modules = join(context.context, 'node_modules');
    expect((await lstat(modules)).isDirectory(), 'node_modules is a directory').toBe(true);
    expect((await lstat(modules)).isSymbolicLink(), 'not a symbolic link').toBe(false);
    expect(await readFile(join(modules, 'yarn.lock.copy'), 'utf8'), 'the lockfile of the context branch').toBe('# branch lockfile\n');
    expect(await snapshot(join(context.main, 'node_modules')), 'the main checkout node_modules is unchanged').toEqual(mainBefore);
    const statusAfter = await status(context.context);
    expect(statusAfter.filter((line) => !statusBefore.includes(line)), 'only node_modules/ is new in git status --porcelain --ignored').toEqual(['!! node_modules/']);
    expect(statusBefore.filter((line) => !statusAfter.includes(line)), 'nothing disappeared').toEqual([]);
  });
});
