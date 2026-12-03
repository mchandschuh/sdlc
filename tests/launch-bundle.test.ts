import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, readlink, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bundleScript, cleanup, createCheckoutCopy, createLaunchRepository, createStubClaude, installBundle, launch, listTree, packageRoot, readStubRecord, temporaryDirectory,
  temporarySdlcHome, type InstalledBundle, type StubClaude,
} from './support/launch-bundle.js';

// WI-0284: scripts/launch.mjs run from an installed bundle loads that bundle's agent definitions. The spike recorded in the
// implementation result of WI-0284 (TC-SPIKE) selected version-suffixed agent files: `claude --add-dir` loses to a
// same-named definition in the repository's own `.claude/agents`. Every test passes its own HOME and SDLC_HOME, runs the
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

/** The suffix the launch derives from a bundle id, written here from the rule: lowercase, runs of other characters as one hyphen. */
function suffixOf(bundle: InstalledBundle): string {
  return `-${bundle.id.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`;
}

async function freshHome(): Promise<string> {
  const home = join(await temporaryDirectory('sdlc-lb-run-'), 'home');
  await mkdir(home);
  return home;
}

async function definitions(directory: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const file of (await readdir(directory)).filter((entry) => entry.endsWith('.md')).sort()) result.set(file.slice(0, -3), await readFile(join(directory, file), 'utf8'));
  return result;
}

async function contents(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const path of await listTree(directory)) {
    const stat = await lstat(join(directory, path));
    result[path] = stat.isFile() ? await readFile(join(directory, path), 'utf8') : stat.isSymbolicLink() ? `link ${await readlink(join(directory, path))}` : 'directory';
  }
  return result;
}

function hookCommand(text: string): string {
  const match = /^ {10}command: '(.*)'$/mu.exec(text);
  if (!match) throw new Error('no hook command');
  return match[1]!;
}

function runShell(command: string, input: unknown, cwd: string, home: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
    const child = spawn('sh', ['-c', command], { cwd, env: environment, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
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
    expect(words.slice(words.indexOf('--agent'), words.indexOf('--agent') + 2)).toEqual(['--agent', `${ENTRY}${suffixOf(bundleA)}`]);
    expect(words.filter((word) => word === '--agents')).toEqual([]);
    expect(words.filter((word) => word.startsWith('--agents'))).toEqual([]);
    // A dry run writes nothing into HOME.
    expect(await listTree(home)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0284-10000000_TC-MECHANISM
  it('WI-0284-10000000_TC-MECHANISM a launch from a bundle writes version-suffixed agent copies, the mechanism the spike selected', async () => {
    const home = await freshHome();
    const parent = await temporaryDirectory('sdlc-lb-repo-');
    const first = await createLaunchRepository(parent, 'first', bundleA.directory);
    const second = await createLaunchRepository(parent, 'second', bundleB.directory);
    const suffix = suffixOf(bundleA);
    const agentDirectory = join(home, '.claude', 'agents');
    const originals = await definitions(join(bundleA.directory, '.claude', 'agents'));
    expect([...originals.keys()]).toContain(ENTRY);

    const launched = await launch({ script: bundleScript(bundleA), home, sdlcHome, stub, repository: first });
    expect(launched.code, launched.stderr).toBe(0);
    const copies = await definitions(agentDirectory);
    expect([...copies.keys()]).toEqual([...originals.keys()].map((name) => `${name}${suffix}`));
    for (const file of await readdir(agentDirectory)) expect((await lstat(join(agentDirectory, file))).isFile(), file).toBe(true);
    expect((await readStubRecord(first.record)).args.slice(0, 2)).toEqual(['--agent', `${ENTRY}${suffix}`]);

    for (const [name, original] of originals) {
      const copy = copies.get(`${name}${suffix}`)!;
      const originalLines = original.split('\n');
      let copyLines = copy.split('\n');
      if (name === ENTRY) {
        const added = copyLines.findIndex((line) => line.includes('carry the suffix'));
        expect(added, name).toBeGreaterThan(0);
        expect(copyLines[added - 1], name).toBe('');
        expect(copyLines[added + 1], name).toBe('');
        expect(copyLines[added], name).toContain(suffix);
        copyLines = [...copyLines.slice(0, added), ...copyLines.slice(added + 2)];
      }
      expect(copyLines.length, name).toBe(originalLines.length);
      const changed = copyLines.map((line, index) => (line === originalLines[index] ? -1 : index)).filter((index) => index >= 0);
      const kinds = changed.map((index) => {
        // Taking the suffix out of a changed line gives the original line, and the line is one of the three that may change.
        expect(copyLines[index]!.split(suffix).join(''), `${name}: line ${index + 1}`).toBe(originalLines[index]);
        const line = copyLines[index]!;
        return line.startsWith('name: ') ? 'name' : line.startsWith('tools: ') ? 'tools' : line.includes('sdlc-agent-guard.mjs') ? 'guard' : `other: ${line}`;
      });
      expect(kinds.sort(), name).toEqual(name === ENTRY ? ['guard', 'name', 'tools'] : ['guard', 'name']);
      expect(copyLines.find((line) => line.startsWith('name: ')), name).toBe(`name: ${name}${suffix}`);
      expect(hookCommand(copy), name).toMatch(new RegExp(`--agent ${name}${suffix}$`, 'u'));
      if (name === ENTRY) {
        const tools = copyLines.find((line) => line.startsWith('tools: '))!;
        const names = /Agent\(([^)]*)\)/u.exec(tools)![1]!.split(', ');
        const originalNames = /Agent\(([^)]*)\)/u.exec(originalLines.find((line) => line.startsWith('tools: '))!)![1]!.split(', ');
        expect(names).toEqual(originalNames.map((entry) => `${entry}${suffix}`));
      }
    }
    // Values stored as data keep their plain agent names: the implementer's own definition still passes `--agent sdlc-implementer` to gate-run.
    expect(copies.get(`sdlc-implementer${suffix}`)).toContain('--agent sdlc-implementer --command');
    expect(copies.get(`sdlc-implementer${suffix}`)).not.toContain(`--agent sdlc-implementer${suffix} --command`);

    // The guard of a copy applies the role's rules to the suffixed agent only: `git commit` is refused to the planner and allowed to others.
    const plannerCommand = hookCommand(copies.get(`sdlc-planner${suffix}`)!);
    const commit = { tool_name: 'Bash', cwd: home, tool_input: { command: 'git commit -m change' } };
    expect((await runShell(plannerCommand, { ...commit, agent_type: `sdlc-planner${suffix}` }, home, home)).code).toBe(2);
    expect((await runShell(plannerCommand, { ...commit, agent_type: 'sdlc-planner' }, home, home)).code).toBe(0);

    // A second bundle gets other copies, and both sets remain.
    const secondLaunch = await launch({ script: bundleScript(bundleB), home, sdlcHome, stub, repository: second });
    expect(secondLaunch.code, secondLaunch.stderr).toBe(0);
    expect(suffixOf(bundleB)).not.toBe(suffix);
    const both = [...(await definitions(agentDirectory)).keys()];
    expect(both).toHaveLength(originals.size * 2);
    for (const name of originals.keys()) {
      expect(both).toContain(`${name}${suffix}`);
      expect(both).toContain(`${name}${suffixOf(bundleB)}`);
    }

    // A link from the agent directory into a source checkout makes the launch refuse and write nothing.
    const linked = await freshHome();
    const checkout = await createCheckoutCopy(await temporaryDirectory('sdlc-lb-checkout-'));
    await mkdir(join(linked, '.claude'), { recursive: true });
    await symlink(join(checkout, '.claude', 'agents'), join(linked, '.claude', 'agents'));
    const before = await contents(checkout);
    const homeBefore = await contents(linked);
    const refused = await launch({ script: bundleScript(bundleA), home: linked, sdlcHome, stub, repository: first });
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.stderr).toContain(join(linked, '.claude', 'agents'));
    expect(refused.stderr).toContain('link');
    expect(await contents(checkout)).toEqual(before);
    expect(await contents(linked)).toEqual(homeBefore);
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
      const suffix = suffixOf(bundle);
      // The entry definition Claude Code resolves for the entry agent is the copy of this bundle's own definition...
      expect(record.entry).toBe(`${ENTRY}${suffix}`);
      expect(record.definition).toBe(join(home, '.claude', 'agents', `${ENTRY}${suffix}.md`));
      const definition = await readFile(record.definition!, 'utf8');
      expect(definition).toContain(`name: ${ENTRY}${suffix}`);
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
    const withoutLink = await freshHome();
    const missing = await launch({ script: checkoutScript, home: withoutLink, stub, repository, dryRun: true });
    expect(missing.code, missing.stderr).toBe(1);
    expect(missing.errorLines.some((line) => line.includes(`~/.claude/agents is not linked to ${join(packageRoot, '.claude', 'agents')}`)), missing.stderr).toBe(true);

    const linkedHome = await freshHome();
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
