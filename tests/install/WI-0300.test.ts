import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { snapshotTree } from '../support/installer.js';
import {
  bundleScript, cleanup, createCheckoutCopy, createLaunchRepository, createStubClaude, git, installBundle, launch, listTree, packageRoot, readStubRecord, temporaryDirectory,
  temporarySdlcHome, type InstalledBundle, type LaunchRepository, type StubClaude,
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

async function freshHome(): Promise<string> {
  const home = join(await temporaryDirectory('sdlc-wi0300-run-'), 'home');
  await mkdir(home);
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
      // Nothing is written below HOME: it has no .claude afterwards.
      expect(await listTree(home), label).toEqual([]);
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
    expect(await listTree(home)).toEqual([]);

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
    expect(await listTree(home)).toEqual([]);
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
      expect(await listTree(home), label).toEqual([]);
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
    expect(await listTree(home)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0300-10000000_TC-SOURCE-LAUNCH-UNCHANGED
  it('WI-0300-10000000_TC-SOURCE-LAUNCH-UNCHANGED a launch from the source checkout still requires the ~/.claude/agents link, passes no --add-dir and does not refuse a repository definition', async () => {
    const checkoutScript = join(packageRoot, 'scripts', 'launch.mjs');
    const repository = await createLaunchRepository(await temporaryDirectory('sdlc-wi0300-repo-'), 'repository', packageRoot);
    const withoutLink = await freshHome();
    const missing = await launch({ script: checkoutScript, home: withoutLink, stub, repository, dryRun: true });
    expect(missing.code, missing.stderr).toBe(1);
    expect(missing.errorLines.some((line) => line.includes(`~/.claude/agents is not linked to ${join(packageRoot, '.claude', 'agents')}`)), missing.stderr).toBe(true);
    expect(await listTree(withoutLink)).toEqual([]);

    // A repository definition with the name of an agent of this checkout is not refused by the source launch (only a bundle launch refuses it).
    await writeDefinition(repository, 'sdlc-planner.md', 'sdlc-planner');
    const linkedHome = await freshHome();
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
});
