import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, readlink, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { snapshotTree } from '../support/installer.js';
import {
  bundleScript, claudeRecordPath, cleanup, createCheckoutCopy, createLaunchRepository, createStubClaude, git, installBundle, launch, listTree, packageRoot, readStubRecord, run, temporaryDirectory,
  temporarySdlcHome, trustDirectories, writeClaudeRecord, type InstalledBundle, type LaunchRepository, type StubClaude,
} from '../support/launch-bundle.js';

// WI-0300: scripts/launch.mjs run from an installed bundle loads that bundle's agent definitions with `claude --add-dir <bundle
// root>` and the plain entry agent, writes nothing to ~/.claude/agents or the repository, and refuses a repository definition that
// would be used in place of a bundle's. Every test passes its own HOME and SDLC_HOME, runs the installed bundles' launch.mjs (or this
// checkout's, for the source launch) with a stub `claude`, and never touches a real ~/.sdlc or ~/.claude, runs the real claude, or
// uses the network. The stub resolves the entry agent as Claude Code does (tests/support/launch-bundle.ts).

const TIME_LIMIT_MS = 180_000;
const ENTRY = 'sdlc-claude-entry';

afterAll(cleanup);

let sdlcHome: string;
let bundleA: InstalledBundle;
let bundleB: InstalledBundle;
let stub: StubClaude;

beforeAll(async () => {
  const stubParent = await temporaryDirectory('sdlc-wi0300-stub-');
  const installerHome = await temporaryDirectory('sdlc-wi0300-installer-');
  sdlcHome = await temporarySdlcHome();
  bundleA = await installBundle({ version: '98.1.0', sdlcHome, home: installerHome });
  bundleB = await installBundle({ version: '98.2.0', sdlcHome, home: installerHome });
  stub = await createStubClaude(stubParent);
}, TIME_LIMIT_MS);

async function freshHome(trusted = true): Promise<string> {
  const home = join(await temporaryDirectory('sdlc-wi0300-run-'), 'home');
  await mkdir(home);
  // A launch from a bundle needs its directory trusted in Claude Code's record (WI-0300_REQ_010); the temporary SDLC_HOME is.
  if (trusted) await trustDirectories(home, [sdlcHome]);
  return home;
}

async function repositoryFor(bundle: InstalledBundle, name = 'repository'): Promise<LaunchRepository> {
  return createLaunchRepository(await temporaryDirectory('sdlc-wi0300-repo-'), name, bundle.directory);
}

/** The words of a printed `command:` line (no argument of a launch holds a space in these tests). */
function words(command: string | undefined): string[] {
  expect(command).toBeDefined();
  return command!.split(' ');
}

/** The value after `flag` in `values`, and how often the flag occurs. */
function flagValue(values: readonly string[], flag: string): { count: number; value: string | undefined } {
  return { count: values.filter((word) => word === flag).length, value: values[values.indexOf(flag) + 1] };
}

/** Every path below `directory` with its kind, mode and bytes or link text. */
function snapshot(directory: string, skip: readonly string[] = []): Promise<Record<string, string>> {
  return snapshotTree(directory, skip);
}

async function writeDefinition(repository: LaunchRepository, file: string, name: string): Promise<string> {
  const directory = join(repository.directory, '.claude', 'agents');
  await mkdir(directory, { recursive: true });
  const path = join(directory, file);
  await writeFile(path, `---\nname: ${name}\ndescription: A definition of the repository.\n---\nYou are a definition of the repository.\n`);
  return path;
}

describe('WI-0300 launch from an installed bundle loads its agents with --add-dir', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-ADD-DIR
  it('WI-0300-10000000_TC-LAUNCH-ADD-DIR a launch from a bundle starts claude with --add-dir naming the bundle root and the plain entry agent, and writes nothing to HOME', async () => {
    const definitions = (await readdir(join(bundleA.directory, '.claude', 'agents'))).filter((file) => file.endsWith('.md'));
    expect(definitions).toContain(`${ENTRY}.md`);
    // The directory the launch names holds the bundle's agent definitions and no skills and no commands (WI-0300_REQ_004_AC_001).
    expect(existsSync(join(bundleA.directory, '.claude', 'skills'))).toBe(false);
    expect(existsSync(join(bundleA.directory, '.claude', 'commands'))).toBe(false);

    for (const dryRun of [true, false]) {
      const home = await freshHome();
      const repository = await repositoryFor(bundleA);
      const recordBefore = await readFile(claudeRecordPath(home), 'utf8');
      const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun });
      expect(result.code, result.stderr).toBe(0);
      const printed = dryRun ? words(result.command) : (await readStubRecord(repository.record)).args;
      const label = dryRun ? 'dry run' : 'launch';
      expect(flagValue(printed, '--add-dir'), label).toEqual({ count: 1, value: bundleA.directory });
      expect(bundleA.directory, label).toBe(join(sdlcHome, bundleA.id));
      expect(flagValue(printed, '--agent'), label).toEqual({ count: 1, value: ENTRY });
      expect(printed.filter((word) => word.startsWith('--agents')), label).toEqual([]);
      const suffix = `-${bundleA.id.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`;
      expect(printed.filter((word) => word.includes(suffix) || word.includes(bundleA.id.toLowerCase())).filter((word) => word !== bundleA.directory), label).toEqual([]);
      expect(existsSync(join(printed[printed.indexOf('--add-dir') + 1]!, '.claude', 'agents', `${ENTRY}.md`)), label).toBe(true);
      // Nothing is written below HOME: it holds only Claude Code's trust record, unchanged, and no .claude.
      expect(await listTree(home), label).toEqual(['.claude.json']);
      expect(await readFile(claudeRecordPath(home), 'utf8'), label).toBe(recordBefore);
      for (const line of result.errorLines) expect(line, label).not.toContain('.claude/agents');
    }
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-WITH-LEGACY-LINK
  it('WI-0300-10000000_TC-LAUNCH-WITH-LEGACY-LINK a launch from a bundle neither reads nor checks a ~/.claude/agents link into a source checkout and writes nothing through it', async () => {
    const checkout = await createCheckoutCopy(await temporaryDirectory('sdlc-wi0300-checkout-'));
    for (const dryRun of [true, false]) {
      const home = await freshHome();
      await mkdir(join(home, '.claude'), { recursive: true });
      await symlink(join(checkout, '.claude', 'agents'), join(home, '.claude', 'agents'));
      const checkoutBefore = await snapshot(checkout);
      const homeBefore = await snapshot(home);
      const repository = await repositoryFor(bundleA);
      const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun });
      const label = dryRun ? 'dry run' : 'launch';
      expect(result.code, `${label}: ${result.stderr}`).toBe(0);
      for (const line of result.errorLines) expect(line, label).not.toContain('.claude/agents');
      expect(await readlink(join(home, '.claude', 'agents')), label).toBe(join(checkout, '.claude', 'agents'));
      expect(await snapshot(checkout), label).toEqual(checkoutBefore);
      expect(await snapshot(home), label).toEqual(homeBefore);
      if (!dryRun) expect(flagValue((await readStubRecord(repository.record)).args, '--add-dir').value).toBe(bundleA.directory);
    }
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-WRITES-NOTHING
  it('WI-0300-10000000_TC-LAUNCH-WRITES-NOTHING a dry run and a launch from a bundle write no agent file, link or ignore entry into the repository, HOME or the bundle', async () => {
    const home = await freshHome();
    const repository = await repositoryFor(bundleA);
    const excludePath = join(repository.directory, '.git', 'info', 'exclude');
    const state = async (): Promise<{ tree: Record<string, string>; status: string; exclude: string; bundle: Record<string, string> }> => ({
      tree: await snapshot(repository.directory, ['.git']),
      status: await git(repository.directory, ['status', '--porcelain', '--ignored']),
      exclude: await readFile(excludePath, 'utf8').catch(() => ''),
      bundle: await snapshot(bundleA.directory),
    });
    const before = await state();
    expect(before.tree['.gitignore']).toBeUndefined();

    const dry = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun: true });
    expect(dry.code, dry.stderr).toBe(0);
    expect(await state()).toEqual(before);
    expect(await listTree(home)).toEqual(['.claude.json']);

    const launched = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository });
    expect(launched.code, launched.stderr).toBe(0);
    const after = await state();
    expect(after.tree).toEqual(before.tree);
    expect(after.status).toBe(before.status);
    expect(after.bundle).toEqual(before.bundle);
    expect(Object.keys(after.tree).filter((path) => path.startsWith('.claude'))).toEqual([]);
    // The one line a launch already adds, so that every worktree ignores agent scratch files; none for the agents.
    const added = after.exclude.split('\n').filter((line) => line !== '' && !before.exclude.split('\n').includes(line));
    expect(added.filter((line) => line !== '.claude/.scratch/')).toEqual([]);
    expect(await listTree(home)).toEqual(['.claude.json']);
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-SHADOWED
  it('WI-0300-10000000_TC-LAUNCH-SHADOWED a launch from a bundle, the dry run included, is refused with one line naming each repository definition that has the name of a bundle agent', async () => {
    const home = await freshHome();
    const repository = await repositoryFor(bundleA);
    const planner = await writeDefinition(repository, 'sdlc-planner.md', 'sdlc-planner');
    const reviewer = await writeDefinition(repository, 'my-reviewer.md', 'sdlc-reviewer');
    await writeDefinition(repository, 'helper.md', 'helper');

    for (const dryRun of [true, false]) {
      const label = dryRun ? 'dry run' : 'launch';
      const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun });
      expect(result.code, `${label}: ${result.stderr}`).toBe(1);
      const naming = result.errorLines.filter((line) => line.includes('sdlc-planner.md') || line.includes('my-reviewer.md'));
      expect(naming, `${label}: ${result.stderr}`).toHaveLength(1);
      expect(naming[0], label).toContain(planner);
      expect(naming[0], label).toContain(reviewer);
      expect(naming[0], label).toContain('rename or remove');
      expect(result.stderr, label).not.toContain('helper.md');
      // Claude was not started, and nothing is written below HOME.
      expect(existsSync(repository.record), label).toBe(false);
      expect(existsSync(`${repository.record}.started`), label).toBe(false);
      expect(await listTree(home), label).toEqual(['.claude.json']);
    }

    // With only the unrelated definition left, the launch starts.
    await Promise.all([planner, reviewer].map(async (path) => (await import('node:fs/promises')).rm(path)));
    const accepted = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(existsSync(`${repository.record}.started`)).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-TWO-BUNDLES
  it('WI-0300-10000000_TC-LAUNCH-TWO-BUNDLES two repositories launched at once from two bundles each run their own bundle\'s agents and guard', async () => {
    const home = await freshHome();
    const first = await repositoryFor(bundleA, 'first');
    const second = await repositoryFor(bundleB, 'second');
    expect(bundleA.id).not.toBe(bundleB.id);
    const [one, two] = await Promise.all([
      launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository: first, extraEnvironment: { STUB_RESOLVE: '1', STUB_PEER: second.record } }),
      launch({ script: bundleScript(bundleB), home, sdlcHome, stub, repository: second, extraEnvironment: { STUB_RESOLVE: '1', STUB_PEER: first.record } }),
    ]);
    expect(one.code, one.stderr).toBe(0);
    expect(two.code, two.stderr).toBe(0);
    const records = [await readStubRecord(first.record), await readStubRecord(second.record)];
    expect(records[0]!.peerStarted).toBe(true);
    expect(records[1]!.peerStarted).toBe(true);
    expect(records[0]!.startedAt).toBeLessThan(records[1]!.endedAt);
    expect(records[1]!.startedAt).toBeLessThan(records[0]!.endedAt);
    for (const { bundle, other, record } of [{ bundle: bundleA, other: bundleB, record: records[0]! }, { bundle: bundleB, other: bundleA, record: records[1]! }]) {
      expect(flagValue(record.args, '--add-dir')).toEqual({ count: 1, value: bundle.directory });
      // The entry definition Claude Code resolves is this bundle's own, and its guard hook runs this bundle's guard file.
      expect(record.entry).toBe(ENTRY);
      expect(record.definition).toBe(join(bundle.directory, '.claude', 'agents', `${ENTRY}.md`));
      expect(record.guardFile).toBeTruthy();
      expect(resolve(record.guardFile!).startsWith(`${bundle.directory}/`), record.guardFile!).toBe(true);
      expect(record.hookCommand).not.toContain(other.directory);
      expect(record.hookCommand).not.toContain(other.id);
      expect(record.guardStatus).toBe(2);
      const received = JSON.stringify([record.args, record.allEnvironment]);
      expect(received).not.toContain(other.id);
      expect(received).not.toContain(other.directory);
    }
    expect(await listTree(home)).toEqual(['.claude.json']);
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-SOURCE-LAUNCH-UNCHANGED
  it('WI-0300-10000000_TC-SOURCE-LAUNCH-UNCHANGED a launch from the source checkout still requires the ~/.claude/agents link, passes no --add-dir and does not refuse a repository definition', async () => {
    const checkoutScript = join(packageRoot, 'scripts', 'launch.mjs');
    const repository = await createLaunchRepository(await temporaryDirectory('sdlc-wi0300-repo-'), 'repository', packageRoot);
    const withoutLink = await freshHome(false);
    const missing = await launch({ script: checkoutScript, home: withoutLink, stub, repository, dryRun: true });
    expect(missing.code, missing.stderr).toBe(1);
    expect(missing.errorLines.some((line) => line.includes(`~/.claude/agents is not linked to ${join(packageRoot, '.claude', 'agents')}`)), missing.stderr).toBe(true);
    expect(await listTree(withoutLink)).toEqual([]);

    // A repository definition with the name of an agent of this checkout is not refused by the source launch (only a bundle launch refuses it).
    await writeDefinition(repository, 'sdlc-planner.md', 'sdlc-planner');
    const linkedHome = await freshHome(false);
    await mkdir(join(linkedHome, '.claude'));
    await symlink(join(packageRoot, '.claude', 'agents'), join(linkedHome, '.claude', 'agents'));
    const linked = await launch({ script: checkoutScript, home: linkedHome, stub, repository, dryRun: true });
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.stderr).not.toContain('would be used in place');
    expect(flagValue(words(linked.command), '--agent')).toEqual({ count: 1, value: ENTRY });
    expect(words(linked.command)).not.toContain('--add-dir');
    expect(await listTree(linkedHome)).toEqual(['.claude', '.claude/agents']);
    expect(await readlink(join(linkedHome, '.claude', 'agents'))).toBe(join(packageRoot, '.claude', 'agents'));
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-UNTRUSTED-DIR
  it('WI-0300-10000000_TC-LAUNCH-UNTRUSTED-DIR a launch from a bundle refuses an --add-dir directory that Claude Code does not trust, and says how to trust it', async () => {
    const states: Array<{ label: string; record: string | undefined }> = [
      { label: 'no record', record: undefined },
      { label: 'no entry for the bundle or a parent', record: JSON.stringify({ projects: { '/somewhere/else': { hasTrustDialogAccepted: true } } }) },
      { label: 'the bundle directory with hasTrustDialogAccepted false', record: JSON.stringify({ projects: { [bundleA.directory]: { hasTrustDialogAccepted: false } } }) },
      { label: 'only a sibling bundle directory trusted', record: JSON.stringify({ projects: { [bundleB.directory]: { hasTrustDialogAccepted: true } } }) },
    ];
    const bundleBefore = await snapshot(bundleA.directory);
    for (const state of states) {
      for (const dryRun of [true, false]) {
        const label = `${state.label}, ${dryRun ? 'dry run' : 'launch'}`;
        const home = await freshHome(false);
        if (state.record !== undefined) await writeFile(claudeRecordPath(home), state.record);
        const repository = await repositoryFor(bundleA);
        const homeBefore = await snapshot(home);
        const repositoryBefore = await snapshot(repository.directory, ['.git']);
        const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun });
        expect(result.code, `${label}: ${result.stderr}`).toBe(1);
        const trustErrors = result.errorLines.filter((line) => line.includes('is not a folder that Claude Code trusts'));
        expect(trustErrors, label).toHaveLength(1);
        expect(trustErrors[0], label).toContain(bundleA.directory);
        expect(trustErrors[0], label).toContain('--trust');
        expect(trustErrors[0], label).toContain(`run \`claude\` in ${bundleA.directory}`);
        expect(trustErrors[0], label).toContain('accept the trust prompt');
        expect(existsSync(repository.record), label).toBe(false);
        expect(existsSync(`${repository.record}.started`), label).toBe(false);
        expect(existsSync(join(repository.directory, '.git', 'sdlc-orchestrator')), label).toBe(false);
        expect(await snapshot(home), label).toEqual(homeBefore);
        expect(await snapshot(repository.directory, ['.git']), label).toEqual(repositoryBefore);
      }
    }
    expect(await snapshot(bundleA.directory)).toEqual(bundleBefore);
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-TRUSTED-DIR
  it('WI-0300-10000000_TC-LAUNCH-TRUSTED-DIR a launch from a bundle proceeds when the --add-dir directory, or a parent of it, is trusted', async () => {
    const records = [
      { label: 'the bundle directory', projects: { [bundleA.directory]: true } },
      { label: 'a parent of the bundle directory', projects: { [sdlcHome]: true, [bundleB.directory]: false, '/unrelated/untrusted': false } },
    ];
    for (const entry of records) {
      for (const extraArguments of [[], ['--trust']]) {
        for (const dryRun of [true, false]) {
          const label = `${entry.label}, ${dryRun ? 'dry run' : 'launch'}${extraArguments.length > 0 ? ' with --trust' : ''}`;
          const home = await freshHome(false);
          await writeClaudeRecord(home, entry.projects);
          const recordBefore = await readFile(claudeRecordPath(home), 'utf8');
          const repository = await repositoryFor(bundleA);
          const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun, extraArguments });
          expect(result.code, `${label}: ${result.stderr}`).toBe(0);
          const printed = dryRun ? words(result.command) : (await readStubRecord(repository.record)).args;
          expect(flagValue(printed, '--add-dir'), label).toEqual({ count: 1, value: bundleA.directory });
          expect(flagValue(printed, '--agent'), label).toEqual({ count: 1, value: ENTRY });
          expect(result.stdout, label).not.toContain('trust: would write');
          expect(await readFile(claudeRecordPath(home), 'utf8'), label).toBe(recordBefore);
          expect(await listTree(home), label).toEqual(['.claude.json']);
        }
      }
    }
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-TRUST-OPTION
  it('WI-0300-10000000_TC-LAUNCH-TRUST-OPTION The --trust option writes the bundle directory\'s trust into ~/.claude.json, and an unparseable file is never overwritten', async () => {
    const read = async (home: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(claudeRecordPath(home), 'utf8')) as Record<string, unknown>;
    const entryOf = (record: Record<string, unknown>): Record<string, unknown> => (record.projects as Record<string, Record<string, unknown>>)[bundleA.directory]!;

    // An absent record is created, a later launch without --trust passes, and the dry run writes nothing.
    {
      const home = await freshHome(false);
      const repository = await repositoryFor(bundleA);
      const dry = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun: true, extraArguments: ['--trust'] });
      expect(dry.code, dry.stderr).toBe(0);
      const line = dry.stdout.split('\n').find((candidate) => candidate.startsWith('trust: would write'));
      expect(line, dry.stdout).toContain(bundleA.directory);
      expect(line).toContain(claudeRecordPath(home));
      expect(await listTree(home)).toEqual([]);
      const created = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, extraArguments: ['--trust'] });
      expect(created.code, created.stderr).toBe(0);
      expect(flagValue((await readStubRecord(repository.record)).args, '--add-dir').value).toBe(bundleA.directory);
      expect(entryOf(await read(home)).hasTrustDialogAccepted).toBe(true);
      expect(await listTree(home)).toEqual(['.claude.json']);
      const again = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository });
      expect(again.code, again.stderr).toBe(0);
    }

    // A populated record keeps every other key and value, and its mode.
    {
      const home = await freshHome(false);
      const before = {
        numStartups: 7, theme: 'dark', nested: { list: [1, 2, { three: 3 }] },
        projects: { '/other/project': { hasTrustDialogAccepted: false, allowedTools: ['Bash'], custom: { a: 1 } } },
      };
      await writeFile(claudeRecordPath(home), `${JSON.stringify(before)}\n`, { mode: 0o640 });
      await chmod(claudeRecordPath(home), 0o640);
      const repository = await repositoryFor(bundleA);
      const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, extraArguments: ['--trust'] });
      expect(result.code, result.stderr).toBe(0);
      const after = await read(home);
      expect({ ...after, projects: undefined }).toEqual({ ...before, projects: undefined });
      const projects = after.projects as Record<string, unknown>;
      expect(projects['/other/project']).toEqual(before.projects['/other/project']);
      expect(Object.keys(projects).sort()).toEqual(['/other/project', bundleA.directory].sort());
      expect(entryOf(after).hasTrustDialogAccepted).toBe(true);
      expect((await stat(claudeRecordPath(home))).mode & 0o777).toBe(0o640);
      expect(await listTree(home)).toEqual(['.claude.json']);

      // An existing entry for the directory keeps its other keys.
      const home2 = await freshHome(false);
      await writeFile(claudeRecordPath(home2), JSON.stringify({ projects: { [bundleA.directory]: { hasTrustDialogAccepted: false, lastCost: 3 } } }));
      const repository2 = await repositoryFor(bundleA);
      const second = await launch({ script: bundleScript(bundleA), home: home2, sdlcHome, stub, repository: repository2, extraArguments: ['--trust'] });
      expect(second.code, second.stderr).toBe(0);
      expect(entryOf(await read(home2))).toEqual({ hasTrustDialogAccepted: true, lastCost: 3 });
    }

    // An unparseable record is refused with and without --trust, and never overwritten.
    for (const text of ['{ "projects": ', '[]', '']) {
      for (const dryRun of [true, false]) {
        for (const extraArguments of [[], ['--trust']]) {
          const label = `${JSON.stringify(text)}, ${dryRun ? 'dry run' : 'launch'}${extraArguments.length > 0 ? ' with --trust' : ''}`;
          const home = await freshHome(false);
          await writeFile(claudeRecordPath(home), text);
          const repository = await repositoryFor(bundleA);
          const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun, extraArguments });
          expect(result.code, label).toBe(1);
          expect(result.stderr, label).toContain(claudeRecordPath(home));
          expect(existsSync(repository.record), label).toBe(false);
          expect(existsSync(`${repository.record}.started`), label).toBe(false);
          expect(await readFile(claudeRecordPath(home), 'utf8'), label).toBe(text);
          expect(await listTree(home), label).toEqual(['.claude.json']);
        }
      }
    }
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-LAUNCH-HELP
  it('WI-0300-10000000_TC-LAUNCH-HELP launch.mjs --help states the purpose, every option including --trust, an example and the exit statuses', async () => {
    const script = join(packageRoot, 'scripts', 'launch.mjs');
    const source = await readFile(script, 'utf8');
    const names = (set: string): string[] => {
      const body = new RegExp(`const ${set} = new Set\\(\\[([^\\]]*)\\]\\)`, 'u').exec(source)?.[1];
      expect(body, `${set} in launch.mjs`).toBeDefined();
      return [...body!.matchAll(/'([a-z-]+)'/gu)].map((match) => match[1]!);
    };
    const valueOptions = names('VALUE_OPTIONS');
    const flagOptions = names('FLAG_OPTIONS');
    expect(flagOptions).toContain('trust');
    expect(valueOptions.length).toBeGreaterThan(5);

    const home = await freshHome(false);
    const run = await launchHelp(script, home);
    expect(run.code, run.stderr).toBe(0);
    expect(await listTree(home)).toEqual([]);
    const lines = run.stdout.split('\n');
    const first = lines.find((line) => line.trim() !== '')!;
    expect(first).toMatch(/^[A-Z][^.]*\.$/u);
    expect(first.split(/\s+/u).length).toBeGreaterThanOrEqual(5);

    for (const name of [...valueOptions, ...flagOptions]) {
      const index = lines.findIndex((line) => new RegExp(`^--${name}(?:[\\s,]|$)`, 'u').test(line.trim()));
      expect(index, `a help line for --${name}`).toBeGreaterThanOrEqual(0);
      const line = lines[index]!.trim();
      const description = line.replace(new RegExp(`^--${name}(?:, -h)?`, 'u'), '').replace(/<[^>]*>/gu, '').trim();
      expect(description.split(/\s+/u).length, `--${name} has a description of three words or more`).toBeGreaterThanOrEqual(3);
      if (valueOptions.includes(name)) expect(line, `--${name} shows a value placeholder`).toMatch(/<[^>]+>/u);
    }
    // The --trust entry (its line and the lines indented below it) names the file it writes and the directory it trusts.
    const trustStart = lines.findIndex((line) => line.trim().startsWith('--trust'));
    const trustBlock: string[] = [lines[trustStart]!];
    for (let index = trustStart + 1; index < lines.length && /^\s{6,}\S/u.test(lines[index]!); index += 1) trustBlock.push(lines[index]!);
    const trust = trustBlock.join(' ').replace(/\s+/gu, ' ');
    expect(trust).toContain('~/.claude.json');
    expect(trust).toContain('<sdlc home>/<id>');
    expect(lines.some((line) => /launch\.mjs/u.test(line) && line.includes('--trust'))).toBe(true);
    expect(lines.some((line) => /^\s*0\s+\S/u.test(line))).toBe(true);
    expect(lines.some((line) => /^\s*1\s+\S/u.test(line))).toBe(true);
  });
});

/** Run `node <script> --help` with a temporary HOME, without a repository. */
async function launchHelp(script: string, home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return run(process.execPath, [script, '--help'], home, { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), SDLC_HOME: undefined });
}
