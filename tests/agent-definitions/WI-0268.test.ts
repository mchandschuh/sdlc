/**
 * Tests of WI-0268: the sdlc-request-acceptor agent definition, the `request-acceptor` role of the agent guard, the
 * refusal of `work-item accept` and `work-item reject` to every other role, and the dispatcher definition that may
 * start the agent. The shared helpers come from tests/support/agent-definitions.ts. Guard cases run in temporary
 * repositories (FIX-GUARD-REPO); none reads this repository's own `.docs` data.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentBody, cleanupTemporaryDirectories, fixtureRepository, flat, guardPath, loadAgents, markdownSection, runGuard, trackTemporaryDirectory,
} from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

const ACCEPTOR_FILE = 'sdlc-request-acceptor.md';
const ROLE = 'request-acceptor';
const STATE = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';

async function acceptor(): Promise<{ readonly frontmatter: Record<string, unknown>; readonly body: string }> {
  const found = (await loadAgents()).find((agent) => agent.file === ACCEPTOR_FILE);
  expect(found, `${ACCEPTOR_FILE} exists`).toBeDefined();
  return { frontmatter: found?.frontmatter ?? {}, body: found?.body ?? '' };
}

/** The names of a comma-separated `tools` value, each trimmed; `Agent(a, b)` yields the names inside the parentheses. */
function toolNames(tools: unknown): string[] {
  return String(tools).replace(/Agent\(([^)]*)\)/gu, (_match, names: string) => names).split(',').map((name) => name.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------------------------------------------
// The definition

describe('the sdlc-request-acceptor definition (WI-0268)', () => {
  // SDLC-TEST-CASE: WI-0268-10000000_TC-DEFINITION-WIRED
  it('WI-0268-10000000_TC-DEFINITION-WIRED wires the sdlc-request-acceptor definition to the request-acceptor guard role and has it read the request and the guidelines with the named commands', async () => {
    const { frontmatter, body } = await acceptor();
    expect(frontmatter.name).toBe('sdlc-request-acceptor');
    const hooks = frontmatter.hooks as { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> };
    expect(hooks.PreToolUse, 'one PreToolUse entry').toHaveLength(1);
    expect(hooks.PreToolUse?.[0]?.hooks, 'one hook').toHaveLength(1);
    expect(hooks.PreToolUse?.[0]?.hooks[0]?.command.endsWith('sdlc-agent-guard.mjs" request-acceptor --agent sdlc-request-acceptor'), 'the hook runs the guard as the request-acceptor role').toBe(true);
    const { ROLES } = await import(guardPath) as { ROLES: readonly string[] };
    expect(ROLES, 'the guard knows the role').toContain(ROLE);

    const tools = toolNames(frontmatter.tools);
    expect(tools).toContain('Bash');
    for (const tool of ['Write', 'Edit', 'NotebookEdit', 'Agent']) expect(tools, `no ${tool} tool`).not.toContain(tool);

    const text = flat(body);
    expect(text, 'reads the request').toContain('sdlc work-item summary --work-item <ID>');
    expect(text, 'reads the guidelines').toContain('sdlc guidelines show --all --json');
  });

  // SDLC-TEST-CASE: WI-0268-10000000_TC-DEFINITION-CHECK
  it('WI-0268-10000000_TC-DEFINITION-CHECK states the four rules of the check in the order of stage.md, the whole-request rule, and that the agent never edits a request', async () => {
    const section = markdownSection((await acceptor()).body, '## The check');
    expect(section, 'the section exists').not.toBe('');

    const rules: ReadonlyArray<readonly [string, RegExp]> = [
      ['a bound clause or a Not planned entry rejects, citing the clause', /A bound clause \(`BOUND-n`\) or a `Not planned` roadmap entry covers the request: rejected, citing that clause/u],
      ['a broken constraint rejects, citing the constraint', /The request cannot be done without breaking a constraint \(`CONSTRAINT-n`\): rejected, citing the constraint/u],
      ['a scope clause accepts, citing it and the matching roadmap entry', /A scope clause \(`SCOPE-n`\) covers the request: accepted, citing that clause and the roadmap entry it matches, if any/u],
      ['otherwise undecided', /Otherwise undecided: no clause covers the request, or two clauses contradict each other for it/u],
    ];
    const statements: ReadonlyArray<readonly [string, RegExp]> = [
      ['the first rule that applies decides', /The first rule that applies decides/u],
      ['a request for several things is decided as a whole', /A request that asks for several things is decided as a whole/u],
      ['it is rejected with a reason that names the part outside', /one part is outside the guidelines and another inside, reject the request with a reason that names the part outside/u],
      ['the agent never edits a request', /You never edit a request/u],
    ];
    /** The problems of a section text: every rule and statement present, and the four rules in increasing text order. */
    const problems = (text: string): string[] => {
      const found: string[] = [];
      for (const [name, pattern] of [...rules, ...statements]) if (!pattern.test(text)) found.push(`missing: ${name}`);
      const positions = rules.map(([, pattern]) => text.search(pattern));
      if (positions.every((position) => position >= 0) && positions.some((position, index) => index > 0 && position < (positions[index - 1] ?? -1))) found.push('the four rules are not in order');
      return found;
    };

    expect(problems(section)).toEqual([]);
    // The check reports a rule that is missing and a rule that is out of order.
    expect(problems(section.replace(rules[2]?.[1] as RegExp, ''))).toEqual(['missing: a scope clause accepts, citing it and the matching roadmap entry']);
    const swapped = section.replace(/(1\. )(A bound clause.*?that clause\.)( 2\. )(The request cannot.*?the constraint\.)/u, '$1$4$3$2');
    expect(swapped, 'the swap changed the text').not.toBe(section);
    expect(problems(swapped)).toEqual(['the four rules are not in order']);
    expect(problems(section.replace('The first rule that applies decides', ''))).toEqual(['missing: the first rule that applies decides']);
  });

  // SDLC-TEST-CASE: WI-0268-10000000_TC-DEFINITION-RECORD
  it('WI-0268-10000000_TC-DEFINITION-RECORD records a decision with accept or reject --by sdlc-request-acceptor between taking and releasing the main-checkout lock', async () => {
    const section = markdownSection((await acceptor()).body, '## Record an accepted or rejected decision');
    expect(section, 'the section exists').not.toBe('');

    const lock = 'STATE lock --name main-checkout --owner sdlc-request-acceptor --work-item <ID>';
    const unlock = 'STATE unlock --name main-checkout --owner sdlc-request-acceptor --work-item <ID>';
    const decisionCommands = (text: string): string[] => [...text.matchAll(/`(sdlc work-item (?:accept|reject)[^`]*)`/gu)].map((match) => match[1] ?? '');
    /** The problems of a section text. */
    const problems = (text: string): string[] => {
      const found: string[] = [];
      const commands = decisionCommands(text);
      for (const verb of ['accept', 'reject']) {
        const command = commands.find((candidate) => candidate.startsWith(`sdlc work-item ${verb} `));
        if (command === undefined) found.push(`no ${verb} command`);
        else for (const option of ['--work-item <ID>', '--reason', '--clause', '--by sdlc-request-acceptor']) if (!command.includes(option)) found.push(`${verb} lacks ${option}`);
      }
      const first = text.indexOf('`sdlc work-item ');
      const last = text.lastIndexOf('`sdlc work-item ');
      if (!text.includes(`\`${lock}\``)) found.push('no lock command');
      else if (first >= 0 && text.indexOf(`\`${lock}\``) > first) found.push('the lock is taken after a decision command');
      if (!text.includes(`\`${unlock}\``)) found.push('no unlock command');
      else if (last >= 0 && text.indexOf(`\`${unlock}\``) < last) found.push('the lock is released before the last decision command');
      if (!/Release the lock on every path, also after a failed decision command/u.test(text)) found.push('no release on every path');
      return found;
    };

    expect(problems(section)).toEqual([]);
    // The check reports each defect it is meant to catch.
    expect(problems(section.replaceAll('--by sdlc-request-acceptor', '')), 'without --by').toEqual(expect.arrayContaining(['accept lacks --by sdlc-request-acceptor', 'reject lacks --by sdlc-request-acceptor']));
    expect(problems(section.replace(`\`${lock}\``, '')), 'without the lock').toContain('no lock command');
    expect(problems(section.replace(`\`${unlock}\``, '')), 'without the release').toContain('no unlock command');
    expect(problems(section.replace('also after a failed decision command', '')), 'without every path').toContain('no release on every path');
    const reordered = `\`${lock}\` ${section.replace(`\`${lock}\``, '')}`.replace(`\`${unlock}\``, '').replace(/`sdlc work-item accept/u, `\`${unlock}\` \`sdlc work-item accept`);
    expect(problems(reordered), 'a release before the last decision command').toContain('the lock is released before the last decision command');
    const lateLock = section.replace(`\`${lock}\``, '').replace(/`sdlc work-item reject/u, `\`${lock}\` \`sdlc work-item reject`);
    expect(problems(lateLock), 'a lock after the first command').toContain('the lock is taken after a decision command');
  });

  // SDLC-TEST-CASE: WI-0268-10000000_TC-DEFINITION-UNDECIDED
  it('WI-0268-10000000_TC-DEFINITION-UNDECIDED flags an undecided request with one question and records no decision for it', async () => {
    const section = markdownSection((await acceptor()).body, '## Undecided requests');
    expect(section, 'the section exists').not.toBe('');

    const statements: ReadonlyArray<readonly [string, RegExp]> = [
      ['the flag command with --by', /`STATE flag --work-item <ID> --by sdlc-request-acceptor --reason "<question>"`/u],
      ['one question that names the request and the clauses weighed', /The reason is one question for the owner that names the request \([^)]*\) and the clauses you weighed/u],
      ['no decision command', /run neither `sdlc work-item accept` nor `sdlc work-item reject`/u],
    ];
    const problems = (text: string): string[] => statements.filter(([, pattern]) => !pattern.test(text)).map(([name]) => `missing: ${name}`);
    expect(problems(section)).toEqual([]);
    expect(problems(section.replace('--by sdlc-request-acceptor', ''))).toEqual(['missing: the flag command with --by']);
    expect(problems(section.replace('the clauses you weighed', ''))).toEqual(['missing: one question that names the request and the clauses weighed']);
    expect(problems(section.replace('run neither', 'run either'))).toEqual(['missing: no decision command']);
    // It allows no decision command: the only mention of the two commands is the refusal.
    expect([...section.matchAll(/sdlc work-item (?:accept|reject)/gu)], 'the two commands are named only to refuse them').toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The guard

function bash(directory: string, role: string, command: string): Promise<{ readonly status: number; readonly stderr: string }> {
  return runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: directory });
}

describe('the request-acceptor role of the agent guard (WI-0268)', () => {
  // SDLC-TEST-CASE: WI-0268-10000000_TC-GUARD-ALLOWS
  it('WI-0268-10000000_TC-GUARD-ALLOWS the request-acceptor guard role allows the two decision commands, the main-checkout lock, the flag and reading commands', async () => {
    const { main } = await fixtureRepository();
    const commands = [
      'sdlc work-item accept --work-item WI-0001 --reason r --by sdlc-request-acceptor',
      'node ./bin/cli.js work-item reject --work-item WI-0001 --reason r --clause BOUND-1 --by sdlc-request-acceptor',
      `${STATE} lock --name main-checkout --owner sdlc-request-acceptor --work-item WI-0001`,
      `${STATE} unlock --name main-checkout --owner sdlc-request-acceptor --work-item WI-0001`,
      `${STATE} flag --work-item WI-0001 --by sdlc-request-acceptor --reason q`,
      'sdlc work-item summary --work-item WI-0001',
      'sdlc guidelines show --all --json',
      'git status',
    ];
    for (const command of commands) {
      const result = await bash(main, ROLE, command);
      expect(result.status, `${command}: ${result.stderr}`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0268-10000000_TC-GUARD-BLOCKS
  it('WI-0268-10000000_TC-GUARD-BLOCKS the request-acceptor guard role blocks every other change of state and every file write except a request draft', async () => {
    const { main, worktree } = await fixtureRepository();
    const temporary = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0268-scratch-')));
    const commands = [
      'git add file', 'git commit -m m', 'git switch -c other', 'git merge other', 'git worktree add ../w',
      'sdlc work-item start --work-item WI-0001', 'sdlc work-item withdraw --work-item WI-0001',
      `${STATE} claim --work-item WI-0001 --stage accept --agent sdlc-request-acceptor`,
      `${STATE} release --work-item WI-0001`,
      `${STATE} lock --name integrator --owner sdlc-request-acceptor --work-item WI-0001`,
      `${STATE} unlock --name steward --owner sdlc-request-acceptor`,
      `${STATE} lock --owner sdlc-request-acceptor --work-item WI-0001`,
      `${STATE} clear --work-item WI-0001 --key needs-user`,
      `${STATE} planning --work-item WI-0001 --status drafting`,
    ];
    for (const command of commands) {
      const result = await bash(main, ROLE, command);
      expect(result.status, `${command}`).toBe(2);
      expect(result.stderr, `${command}: a reason`).not.toBe('');
    }
    for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
      for (const directory of [main, worktree, temporary]) {
        const path = join(directory, 'file.txt');
        const result = await runGuard(ROLE, { tool_name: tool, tool_input: tool === 'NotebookEdit' ? { notebook_path: path } : { file_path: path }, cwd: main });
        expect(result.status, `${tool} ${path}`).toBe(2);
        expect(result.stderr, `${tool} ${path}: a reason`).not.toBe('');
      }
    }
    const draft = join(main, '.claude', '.scratch', 'sdlc-work-item-new', 'requires-approval', 'key.md');
    expect((await runGuard(ROLE, { tool_name: 'Write', tool_input: { file_path: draft }, cwd: main })).status, 'a new request draft').toBe(0);
  });

  // SDLC-TEST-CASE: WI-0268-10000000_TC-GUARD-OTHER-ROLES
  it('WI-0268-10000000_TC-GUARD-OTHER-ROLES every other guard role is refused work-item accept and work-item reject and still lists work items', async () => {
    const { main, worktree } = await fixtureRepository();
    const { ROLES } = await import(guardPath) as { ROLES: readonly string[] };
    const others = ROLES.filter((role) => role !== ROLE);
    expect(others.length, 'roles other than the request acceptor').toBeGreaterThanOrEqual(10);
    for (const role of others) {
      for (const directory of [main, worktree]) {
        for (const command of ['sdlc work-item accept --work-item WI-0001 --reason r', 'node ./bin/cli.js work-item reject --work-item WI-0001 --reason r']) {
          const result = await bash(directory, role, command);
          expect(result.status, `${role} in ${directory}: ${command}`).toBe(2);
          expect(result.stderr, `${role}: ${command}: a reason`).not.toBe('');
        }
        expect((await bash(directory, role, 'sdlc work-item list')).status, `${role} in ${directory}: sdlc work-item list`).toBe(0);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The dispatcher definition

describe('the dispatcher definition and the request acceptor (WI-0268)', () => {
  // SDLC-TEST-CASE: WI-0268-10000000_TC-DISPATCHER-DEFINITION
  it('WI-0268-10000000_TC-DISPATCHER-DEFINITION the dispatcher definition may start sdlc-request-acceptor and names it among its agents', async () => {
    const dispatcher = (await loadAgents()).find((agent) => agent.file === 'sdlc-claude-entry.md');
    expect(dispatcher, 'dispatcher definition').toBeDefined();
    const agentList = /Agent\(([^)]*)\)/u.exec(String(dispatcher?.frontmatter.tools))?.[1] ?? '';
    const names = agentList.split(',').map((name) => name.trim());
    expect(names, 'the Agent list names the acceptor').toContain('sdlc-request-acceptor');
    for (const earlier of [
      'sdlc-planner', 'sdlc-strategy-reviewer', 'sdlc-implementer', 'sdlc-reviewer', 'sdlc-scope-request-reviewer', 'sdlc-integrator', 'sdlc-steward', 'sdlc-stability-improver',
    ]) expect(names, `the Agent list keeps ${earlier}`).toContain(earlier);
    expect(flat(String(dispatcher?.frontmatter.description)), 'the description names the request acceptor').toContain('request acceptor');
    expect(flat(await agentBody('sdlc-claude-entry.md')), 'the body is read').not.toBe('');
  });
});
