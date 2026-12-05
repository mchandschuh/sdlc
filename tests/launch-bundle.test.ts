import { mkdir, readFile, readlink, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bundleScript, cleanup, createLaunchRepository, createStubClaude, installBundle, launch, listTree, packageRoot, readStubRecord, temporaryDirectory, trustDirectories,
  temporarySdlcHome, type InstalledBundle, type StubClaude,
} from './support/launch-bundle.js';

// WI-0284: scripts/launch.mjs run from an installed bundle loads that bundle's agent definitions. The spike recorded in the
// implementation result of WI-0284 (TC-SPIKE) selected version-suffixed agent files; WI-0300 replaced them by `claude --add-dir
// <bundle root>` and the plain entry agent, and the tests below are pinned to that. Every test passes its own HOME and SDLC_HOME, runs the
// installed bundles' launch.mjs with a stub `claude`, and never touches this checkout's launch state, a real ~/.sdlc or
// ~/.claude, or the network.

const TIME_LIMIT_MS = 180_000;
const ENTRY = 'sdlc-claude-entry';

afterAll(cleanup);

let sdlcHome: string;
let bundleA: InstalledBundle;
let bundleB: InstalledBundle;
let stub: StubClaude;
let stubParent: string;

beforeAll(async () => {
  stubParent = await temporaryDirectory('sdlc-lb-stub-');
  const installerHome = await temporaryDirectory('sdlc-lb-installer-');
  sdlcHome = await temporarySdlcHome();
  bundleA = await installBundle({ version: '97.1.0', sdlcHome, home: installerHome });
  bundleB = await installBundle({ version: '97.2.0', sdlcHome, home: installerHome });
  stub = await createStubClaude(stubParent);
}, TIME_LIMIT_MS);

async function freshHome(trusted = true): Promise<string> {
  const home = join(await temporaryDirectory('sdlc-lb-run-'), 'home');
  await mkdir(home);
  // WI-0300: a launch from a bundle needs the bundle directory trusted in Claude Code's record; the temporary SDLC_HOME is.
  if (trusted) await trustDirectories(home, [sdlcHome]);
  return home;
}

function hookCommand(text: string): string {
  const match = /^ {10}command: '(.*)'$/mu.exec(text);
  if (!match) throw new Error('no hook command');
  return match[1]!;
}

describe('WI-0284 launch from an installed bundle', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0284-10000000_TC-NO-LINK
  it('WI-0284-10000000_TC-NO-LINK a launch from an installed bundle needs no ~/.claude/agents link and never passes --agents', async () => {
    const home = await freshHome();
    const repository = await createLaunchRepository(await temporaryDirectory('sdlc-lb-repo-'), 'repository', bundleA.directory);
    const result = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository, dryRun: true });
    expect(result.code, result.stderr).toBe(0);
    for (const line of result.errorLines) expect(line).not.toContain('.claude/agents');
    expect(result.command, result.stdout).toBeDefined();
    const words = result.command!.split(' ');
    expect(words.slice(words.indexOf('--agent'), words.indexOf('--agent') + 2)).toEqual(['--agent', ENTRY]);
    expect(words.filter((word) => word === '--agents')).toEqual([]);
    expect(words.filter((word) => word.startsWith('--agents'))).toEqual([]);
    // A dry run writes nothing into HOME: it holds Claude Code's trust record (WI-0300) and nothing else.
    expect(await listTree(home)).toEqual(['.claude.json']);
  });

  // SDLC-TEST-CASE: WI-0284-10000000_TC-MECHANISM
  it('WI-0284-10000000_TC-MECHANISM a launch from a bundle writes version-suffixed agent copies, the mechanism the spike selected', async () => {
    // WI-0300 removed the suffixed copies, their lines and guard, their coexistence and the refusal of a link into a source
    // checkout; what stays is that the launch starts the bundle's entry agent under its plain name.
    const home = await freshHome();
    const first = await createLaunchRepository(await temporaryDirectory('sdlc-lb-repo-'), 'first', bundleA.directory);
    const launched = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository: first });
    expect(launched.code, launched.stderr).toBe(0);
    expect((await readStubRecord(first.record)).args.slice(2, 4)).toEqual(['--agent', ENTRY]);
  });

  // SDLC-TEST-CASE: WI-0284-10000000_TC-CONCURRENT
  it('WI-0284-10000000_TC-CONCURRENT two repositories launched at once from two installed bundles each use their own agents and guard', async () => {
    const home = await freshHome();
    const parent = await temporaryDirectory('sdlc-lb-repo-');
    const first = await createLaunchRepository(parent, 'first', bundleA.directory);
    const second = await createLaunchRepository(parent, 'second', bundleB.directory);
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
    const sessions = [{ bundle: bundleA, other: bundleB, record: records[0]! }, { bundle: bundleB, other: bundleA, record: records[1]! }];
    for (const { bundle, other, record } of sessions) {
      // The entry definition Claude Code resolves for the entry agent is this bundle's own definition (WI-0300: through --add-dir)...
      expect(record.entry).toBe(ENTRY);
      expect(record.definition).toBe(join(bundle.directory, '.claude', 'agents', `${ENTRY}.md`));
      const definition = await readFile(record.definition!, 'utf8');
      expect(hookCommand(definition)).toContain(bundle.directory);
      // ...and its guard hook runs the guard file of this bundle, which refuses a push.
      expect(record.guardFile).toBeTruthy();
      expect(resolve(record.guardFile!).startsWith(`${bundle.directory}/`), record.guardFile!).toBe(true);
      expect(record.hookCommand).not.toContain(other.directory);
      expect(record.hookCommand).not.toContain(other.id);
      expect(record.guardStatus).toBe(2);
      const received = JSON.stringify([record.args, record.allEnvironment]);
      expect(received).not.toContain(other.id);
      expect(received).not.toContain(other.directory);
    }
  });

  // SDLC-TEST-CASE: WI-0284-10000000_TC-SESSION-HOME
  it('WI-0284-10000000_TC-SESSION-HOME a launch exports SDLC_HOME into the claude session', async () => {
    const home = await freshHome();
    const parent = await temporaryDirectory('sdlc-lb-repo-');
    const repository = await createLaunchRepository(parent, 'repository', bundleA.directory);
    const withHome = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository });
    expect(withHome.code, withHome.stderr).toBe(0);
    const set = await readStubRecord(repository.record);
    expect(set.environment.SDLC_HOME).toBe(sdlcHome);
    expect(set.environment.SDLC_ORCHESTRATOR_REPOSITORY).toBe(repository.directory);
    expect(set.environment.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('1');
    for (const unset of [undefined, '']) {
      const unsetRun = await launch({ script: bundleScript(bundleA), home, sdlcHome: unset, stub, repository });
      expect(unsetRun.code, unsetRun.stderr).toBe(0);
      const record = await readStubRecord(repository.record);
      expect(record.environment.SDLC_HOME, `SDLC_HOME ${JSON.stringify(unset)}`).toBe(join(home, '.sdlc'));
      expect(record.environment.SDLC_ORCHESTRATOR_REPOSITORY).toBe(repository.directory);
      expect(record.environment.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('1');
    }
  });

  // SDLC-TEST-CASE: WI-0284-10000000_TC-CHECKOUT-UNCHANGED
  it('WI-0284-10000000_TC-CHECKOUT-UNCHANGED a launch from the source checkout still requires the link and passes no agent-loading argument', async () => {
    const checkoutScript = join(packageRoot, 'scripts', 'launch.mjs');
    const parent = await temporaryDirectory('sdlc-lb-repo-');
    const repository = await createLaunchRepository(parent, 'repository', packageRoot);
    const withoutLink = await freshHome(false);
    const missing = await launch({ script: checkoutScript, home: withoutLink, stub, repository, dryRun: true });
    expect(missing.code, missing.stderr).toBe(1);
    expect(missing.errorLines.some((line) => line.includes(`~/.claude/agents is not linked to ${join(packageRoot, '.claude', 'agents')}`)), missing.stderr).toBe(true);

    const linkedHome = await freshHome(false);
    await mkdir(join(linkedHome, '.claude'));
    await symlink(join(packageRoot, '.claude', 'agents'), join(linkedHome, '.claude', 'agents'));
    const linked = await launch({ script: checkoutScript, home: linkedHome, stub, repository, dryRun: true });
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.errorLines.filter((line) => line.includes('is not linked to'))).toEqual([]);
    expect(linked.command, linked.stdout).toBeDefined();
    expect(linked.command).toContain(`--agent ${ENTRY} `);
    expect(linked.command).not.toContain('--add-dir');
    expect(linked.command).not.toContain('--agents');
    expect(await listTree(linkedHome)).toEqual(['.claude', '.claude/agents']);
    expect(await readlink(join(linkedHome, '.claude', 'agents'))).toBe(join(packageRoot, '.claude', 'agents'));
  });
});
