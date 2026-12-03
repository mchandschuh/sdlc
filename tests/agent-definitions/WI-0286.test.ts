/**
 * Tests of WI-0286 about the agent definitions and the agent guard: the filing roles find the draft directory with the
 * state script's `filing-target` command, the steward and stability improver describe proposal-only mode and the state in
 * the sdlc home, every guard role may write a new draft into a local draft directory, the steward's write boundary is the
 * configured sdlc repository, and nothing needs an sdlc checkout.
 *
 * Every test that runs a command or the guard builds its own temporary HOME and SDLC_HOME (FIX-SDLC-HOME); the guard
 * decisions read process.env, so a test sets SDLC_HOME for the call and restores it. Nothing touches a real `~/.sdlc`.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  childEnvironment, cleanupTemporaryDirectories, consumerRepositoryWithWorktree, detachedSdlcRoot, disposableSdlcCheckout, listing,
  repositorySnapshot, runStateScript, scripts, trackTemporaryDirectory, writeUserConfiguration,
} from '../support/claude-entry-dispatch.js';
import { agentsDirectory, flat, loadAgents, markdownSection, repositoryRoot, type AgentDefinition } from '../support/agent-definitions.js';
import { repositoryIdentity } from '../../src/core/repository-identity.js';

const TIMEOUT = 120_000;
const FILERS = [
  'sdlc-claude-entry.md', 'sdlc-planner.md', 'sdlc-strategy-reviewer.md', 'sdlc-implementer.md', 'sdlc-reviewer.md',
  'sdlc-scope-request-reviewer.md', 'sdlc-integrator.md', 'sdlc-steward.md', 'sdlc-stability-improver.md',
];
const FULL_STATE_FORM = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';
const TARGET_HEADING = 'First find where the drafts for the sdlc repository go';
const savedSdlcHome = process.env.SDLC_HOME;

interface GuardModule {
  ROLES: string[];
  decide(role: string, input: unknown, agent?: string): string | undefined;
}

afterEach(async () => {
  if (savedSdlcHome === undefined) delete process.env.SDLC_HOME;
  else process.env.SDLC_HOME = savedSdlcHome;
  await cleanupTemporaryDirectories();
});

async function homes(): Promise<{ readonly home: string; readonly sdlcHome: string }> {
  const parent = trackTemporaryDirectory(await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0286-agents-'))));
  const home = join(parent, 'home');
  await mkdir(home);
  return { home, sdlcHome: join(parent, 'sdlc-home') };
}

/** The guard role of a definition, from the command of its PreToolUse hook. */
function roleOf(agent: AgentDefinition): string {
  const role = /sdlc-agent-guard\.mjs\\?" (\S+) --agent/u.exec(JSON.stringify(agent.frontmatter))?.[1];
  if (role === undefined) throw new Error(`${agent.file} has no guard hook`);
  return role;
}

/** The whole definition body with whitespace collapsed, from the filing-target heading to the end of the draft format. */
function filingSection(agent: AgentDefinition): string {
  const body = flat(agent.body);
  const start = body.indexOf(TARGET_HEADING);
  if (start < 0) return '';
  const end = body.indexOf('"Scope limits" sections', start);
  return end < 0 ? '' : body.slice(start, end + '"Scope limits" sections'.length);
}

/** The `filing-target` command as the definition itself spells it. */
function ownForm(agent: AgentDefinition): string {
  if (agent.body.includes('`STATE` stands for')) return 'STATE filing-target';
  if (agent.body.includes('`SCRIPTS` stands for')) return 'node SCRIPTS/sdlc-orchestrator-state.mjs filing-target';
  return `${FULL_STATE_FORM} filing-target`;
}

/** The bash command a definition gives for `filing-target`: the code block that follows the filing heading, as written. */
function givenCommand(agent: AgentDefinition): string | undefined {
  return /```bash\s+([\s\S]*?)\s*```/u.exec(agent.body.slice(agent.body.indexOf(TARGET_HEADING)))?.[1]?.trim();
}

/** The shell text that runs the command a definition gives, with its own `STATE` or `SCRIPTS` definition expanded (a written-out form is used as it is). */
function expandedCommand(agent: AgentDefinition): string {
  const given = givenCommand(agent);
  if (given === undefined) throw new Error(`${agent.file} gives no filing-target command`);
  if (given.startsWith('STATE ')) {
    const definition = /`STATE` stands for\s+`([^`]+)`/u.exec(agent.body)?.[1];
    if (definition === undefined) throw new Error(`${agent.file} defines no STATE`);
    return given.replace('STATE', definition);
  }
  if (given.startsWith('node SCRIPTS/')) {
    const definition = /`SCRIPTS` stands for `("[^`]+")`/u.exec(agent.body)?.[1];
    if (definition === undefined) throw new Error(`${agent.file} defines no SCRIPTS`);
    return given.replace('SCRIPTS', definition);
  }
  return given;
}

async function guardOf(path: string): Promise<GuardModule> {
  return (await import(path)) as GuardModule;
}

function bash(command: string, cwd: string, environment: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile('bash', ['-c', command], { cwd, env: environment, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolvePromise({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr });
    });
  });
}

describe('WI-0286 dev-only roles: definitions and guard', () => {
  // SDLC-TEST-CASE: WI-0286-10000000_TC-DEFINITIONS-FILING
  it('WI-0286-10000000_TC-DEFINITIONS-FILING every definition that queues sdlc drafts finds the target with the state script\'s filing-target command', async () => {
    const agents = await loadAgents();
    const selected = FILERS.map((file) => agents.find((agent) => agent.file === file));
    expect(selected.every((agent) => agent !== undefined), 'the nine named definitions exist').toBe(true);
    const problems: string[] = [];
    for (const agent of agents) {
      if (/\bSDLC_REPO\b/u.test(agent.body)) problems.push(`${agent.file}: SDLC_REPO`);
      // The root derived from ~/.claude/agents ends in `/../.." && pwd -P)`; the dispatcher's `SDLC` (`.../../../bin/cli.js`) is the CLI, not a root.
      if (agent.body.includes('$HOME/.claude/agents" && pwd -P)/../.." && pwd -P)')) problems.push(`${agent.file}: the root derived from ~/.claude/agents`);
    }
    for (const agent of selected as AgentDefinition[]) {
      const section = filingSection(agent);
      if (section === '') {
        problems.push(`${agent.file}: no filing section`);
        continue;
      }
      const code = givenCommand(agent);
      if (code !== ownForm(agent)) problems.push(`${agent.file}: the command is ${JSON.stringify(code)}, not ${JSON.stringify(ownForm(agent))}`);
      const statements: Array<[string, string]> = [
        ['source mode', '`source`'],
        ['the duplicate check', '(cd "<sdlcSourceRepository>" && sdlc work-item list --json)'],
        ['proposal-only mode', '`proposal-only`'],
        ['the drafts already there', 'the drafts already in `draftDirectory`'],
        ['the draft', 'write the draft with the Write tool as a new file `<draftDirectory>/<key>.md`'],
        ['not filed', 'A proposal-only draft is not filed'],
        ['title', '`title`'], ['priority', '`priority`'], ['requestedBy', '`requestedBy`'], ['fromRepository', '`fromRepository`'], ['key', '`key`'],
        ['Observed need', '"Observed need"'], ['Required behavior', '"Required behavior"'], ['Scope limits', '"Scope limits"'],
      ];
      for (const [label, text] of statements) if (!section.includes(flat(text))) problems.push(`${agent.file}: no ${label}`);
    }
    expect(problems).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0286-10000000_TC-DEFINITIONS-STEWARD
  it('WI-0286-10000000_TC-DEFINITIONS-STEWARD the steward and stability improver definitions describe proposal-only mode and the sdlc home state', async () => {
    const agents = await loadAgents();
    const steward = agents.find((agent) => agent.file === 'sdlc-steward.md')!;
    const improver = agents.find((agent) => agent.file === 'sdlc-stability-improver.md')!;
    const body = flat(steward.body);
    const target = body.indexOf('STATE filing-target');
    const improve = body.indexOf('## Improve agent definitions');
    expect(target, 'the steward runs filing-target').toBeGreaterThanOrEqual(0);
    expect(target, 'before its Improve agent definitions section').toBeLessThan(improve);
    for (const text of [
      '`proposal-only`: no sdlc source repository is configured. You edit no agent definition, hook or script and commit nothing',
      'every change you would make, agent-definition edits included, is queued as a request draft in `draftDirectory`',
      'your process review is in your report',
      '`STATE lock --name steward --owner sdlc-steward`',
      '`STATE unlock --name steward --owner sdlc-steward`',
      '`STATE steward-reviewed`',
    ]) expect(body, text).toContain(flat(text));
    expect(markdownSection(steward.body, '## Evidence'), 'Evidence names the state in the sdlc home').toContain('`<sdlc home>/steward/state.json`');
    expect(markdownSection(steward.body, '## Record'), 'Record names the state in the sdlc home').toContain('`<sdlc home>/steward/state.json`');
    const improverBody = flat(improver.body);
    expect(improverBody, 'the stability improver queues in the draft directory').toContain('write the draft with the Write tool as a new file `<draftDirectory>/<key>.md`');
    expect(improverBody).toContain('`STATE filing-target`');
    for (const agent of [steward, improver]) expect(agent.body, `${agent.file} names no .claude/sdlc-orchestrator.json`).not.toContain('.claude/sdlc-orchestrator.json');
  });

  // SDLC-TEST-CASE: WI-0286-10000000_TC-GUARD-LOCAL-DRAFTS
  it('WI-0286-10000000_TC-GUARD-LOCAL-DRAFTS every guard role may write a new draft into a local draft directory, and nothing else in the sdlc home', async () => {
    const { ROLES, decide } = await guardOf(join(repositoryRoot, '.claude', 'hooks', 'sdlc-agent-guard.mjs'));
    const { root, worktree } = await consumerRepositoryWithWorktree({ worktree: true });
    const { sdlcHome } = await homes();
    process.env.SDLC_HOME = sdlcHome;
    const name = 'consumer-1a2b3c4d';
    const draft = join(sdlcHome, 'repositories', name, 'drafts', 'k-1.md');
    const blocked: Array<[string, string, string]> = [
      ['an Edit of the draft', 'Edit', draft],
      ['a subdirectory', 'Write', join(sdlcHome, 'repositories', name, 'drafts', 'sub', 'k-1.md')],
      ['a non-Markdown file', 'Write', join(sdlcHome, 'repositories', name, 'drafts', 'k-1.txt')],
      ['the user file', 'Write', join(sdlcHome, 'config.json')],
      ['the per-user repository file', 'Write', join(sdlcHome, 'repositories', name, 'config.json')],
      ['the steward state', 'Write', join(sdlcHome, 'steward', 'state.json')],
    ];
    const problems: string[] = [];
    for (const role of ROLES) {
      for (const cwd of [root, worktree!]) {
        const call = (tool: string, path: string) => decide(role, { tool_name: tool, tool_input: { file_path: path, content: 'x' }, cwd });
        if (call('Write', draft) !== undefined) problems.push(`${role} in ${cwd}: the draft is blocked: ${call('Write', draft)}`);
        for (const [label, tool, path] of blocked) if (call(tool, path) === undefined) problems.push(`${role} in ${cwd}: ${label} is allowed`);
      }
    }
    expect(problems).toEqual([]);
    expect(ROLES.length, 'every role was decided').toBeGreaterThanOrEqual(10);
  });

  // SDLC-TEST-CASE: WI-0286-10000000_TC-GUARD-STEWARD
  it('WI-0286-10000000_TC-GUARD-STEWARD the steward\'s write boundary is the configured sdlc repository, and only drafts without it', async () => {
    const { decide } = await guardOf(join(repositoryRoot, '.claude', 'hooks', 'sdlc-agent-guard.mjs'));
    const { sdlc } = await disposableSdlcCheckout();
    const { root } = await consumerRepositoryWithWorktree();
    const { home, sdlcHome } = await homes();
    process.env.SDLC_HOME = sdlcHome;
    const steward = (tool: string, path: string) => decide('steward', { tool_name: tool, tool_input: { file_path: path, content: 'x' }, cwd: root });
    const thisCheckout = join(agentsDirectory, 'sdlc-planner.md');

    await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: sdlc });
    expect(steward('Edit', join(sdlc, '.claude', 'agents', 'sdlc-planner.md')), 'a definition of the configured repository').toBeUndefined();
    expect(steward('Edit', join(sdlc, '.docs', 'process-reviews', '2026-01-01.md')), 'a process review of the configured repository').toBeUndefined();
    expect(steward('Edit', join(sdlc, 'src', 'main.ts')), 'its source').not.toBeUndefined();
    expect(steward('Edit', thisCheckout), 'a definition of the checkout the guard runs from').not.toBeUndefined();

    await writeUserConfiguration(sdlcHome, { sdlcSourceRepository: null });
    const target = await runStateScript(scripts, root, ['filing-target'], childEnvironment(home, sdlcHome));
    expect(target.status, target.stderr).toBe(0);
    const { draftDirectory } = JSON.parse(target.stdout) as { draftDirectory: string };
    for (const path of [join(sdlc, '.claude', 'agents', 'sdlc-planner.md'), thisCheckout]) {
      const reason = steward('Edit', path);
      expect(reason, `without the setting: ${path}`).not.toBeUndefined();
      expect(reason).toContain('proposal-only');
      expect(reason).toContain('sdlcSourceRepository');
    }
    expect(steward('Write', join(draftDirectory, 'k-1.md')), 'the draft in the draft directory filing-target prints').toBeUndefined();
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0286-10000000_TC-NO-CHECKOUT
  it('WI-0286-10000000_TC-NO-CHECKOUT without the checkout and the setting, every filing and steward step works and drafts are local', async () => {
    const detached = await detachedSdlcRoot();
    const { root: consumer } = await consumerRepositoryWithWorktree();
    const { sdlcHome } = await homes();
    const environment = childEnvironment(detached.home, sdlcHome);
    const identity = await repositoryIdentity(consumer);
    const local = join(sdlcHome, 'repositories', `${identity.slug}-${identity.id.slice(0, 8)}`);
    const guard = await guardOf(join(detached.root, '.claude', 'hooks', 'sdlc-agent-guard.mjs'));
    process.env.SDLC_HOME = sdlcHome;

    const before = { repository: await repositorySnapshot(consumer), root: await listing(detached.root) };
    const agents = await loadAgents();
    let expressions = 0;
    for (const file of FILERS) {
      const agent = agents.find((candidate) => candidate.file === file)!;
      const run = await bash(expandedCommand(agent), consumer, environment);
      expect(run.status, `${file}: ${run.stderr}`).toBe(0);
      const output = JSON.parse(run.stdout) as { mode: string; draftDirectory: string };
      expect(output.mode, file).toBe('proposal-only');
      expect(output.draftDirectory, file).toBe(join(local, 'drafts'));
      expect(guard.decide(roleOf(agent), { tool_name: 'Write', tool_input: { file_path: join(output.draftDirectory, 'k-1.md'), content: 'x' }, cwd: consumer }), `${file}: the draft Write`).toBeUndefined();
      expressions += 1;
    }
    expect(expressions).toBe(FILERS.length);

    const scriptsOfRoot = join(detached.root, '.claude', 'scripts');
    const steps: ReadonlyArray<readonly string[]> = [
      ['lock', '--name', 'steward', '--owner', 'sdlc-steward'],
      ['steward-baseline'],
      ['steward-reviewed', '--work-item', 'WI-0004'],
      ['unlock', '--name', 'steward', '--owner', 'sdlc-steward'],
    ];
    for (const step of steps) {
      const result = await runStateScript(scriptsOfRoot, consumer, step, environment);
      expect(result.status, `${step[0]}: ${result.stderr}`).toBe(0);
    }
    expect(await repositorySnapshot(consumer), 'the consumer repository is unchanged').toEqual(before.repository);
    expect(await listing(detached.root), 'the sdlc root is unchanged').toEqual(before.root);
    expect(existsSync(join(local, 'drafts')), 'no draft directory was made by a command').toBe(false);
  }, TIMEOUT);
});
