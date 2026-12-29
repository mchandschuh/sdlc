import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { discoverCommands } from '../src/cli/command-discovery.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, '..');
const agentsDirectory = join(repositoryRoot, '.claude', 'agents');
const guardPath = join(repositoryRoot, '.claude', 'hooks', 'sdlc-agent-guard.mjs');
const temporaryDirectories: string[] = [];

const EXPECTED_AGENTS = [
  'sdlc-advisor',
  'sdlc-claude-entry',
  'sdlc-implementer',
  'sdlc-integrator',
  'sdlc-planner',
  'sdlc-rebaser',
  'sdlc-request-acceptor',
  'sdlc-reviewer',
  'sdlc-scope-request-reviewer',
  'sdlc-stability-improver',
  'sdlc-steward',
  'sdlc-strategy-reviewer',
  'sdlc-work-item-scorer',
];
const FRONTMATTER_KEYS = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'effort', 'color', 'skills', 'hooks', 'initialPrompt']);
// Every agent declares its own model. `inherit` is not allowed: an agent must never run on whatever model
// the launching session happens to use.
const MODELS = new Set(['fable', 'opus', 'sonnet', 'haiku']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Commands the definitions may cite before this build registers them. Each is used conditionally
 * ("if this build registers it"). Remove an entry when its command lands; a command that is neither
 * registered nor listed here fails the suite, so removing a CLI command forces the definitions to change.
 */
const PLANNED_COMMANDS = new Set([
  'sdlc work-item merge-check',
  'sdlc work-item merge',
]);

interface AgentDefinition {
  readonly file: string;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

async function loadAgents(): Promise<AgentDefinition[]> {
  const files = (await readdir(agentsDirectory)).filter((file) => file.endsWith('.md')).sort();
  return Promise.all(files.map(async (file) => {
    const text = await readFile(join(agentsDirectory, file), 'utf8');
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(text);
    if (!match) throw new Error(`${file} has no YAML frontmatter`);
    return { file, frontmatter: YAML.parse(match[1]) as Record<string, unknown>, body: match[2] };
  }));
}

/** Command paths this build registers, with collection placeholders expanded to a pattern. */
async function registeredCommands(): Promise<RegExp[]> {
  const commands = await discoverCommands(new URL('../src/cli/main.ts', import.meta.url).href, { schemaRegistryRoot: repositoryRoot });
  return commands.map((command) => {
    const tokens = command.command.split(/\s+/u).filter((token) => !token.startsWith('[') && !token.startsWith('-'));
    const pattern = tokens.map((token) => (token.startsWith('<') ? '[a-z][a-z-]*' : token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))).join(' ');
    return new RegExp(`^sdlc ${pattern}$`, 'u');
  });
}

/** `sdlc <group> <subcommand...>` invocations cited in inline code, without options or placeholders. */
function citedCommands(body: string): string[] {
  const cited = new Set<string>();
  for (const code of body.matchAll(/`([^`\n]*)`/gu)) {
    const match = /^sdlc((?: [a-z][A-Za-z-]*)+)/u.exec(code[1].trim());
    if (match) cited.add(`sdlc${match[1]}`);
  }
  return [...cited].sort();
}

async function integratorBody(): Promise<string> {
  return (await loadAgents()).find((agent) => agent.file === 'sdlc-integrator.md')?.body ?? '';
}

/** `text` with every run of whitespace, including line breaks, collapsed to one space. */
function flat(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

/**
 * The text of the Markdown section whose heading line starts with `heading`, up to the next heading of the
 * same or a higher level, with its whitespace collapsed by flat().
 */
function markdownSection(body: string, heading: string): string {
  const level = /^#+/u.exec(heading)?.[0].length ?? 2;
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start === -1) return '';
  const end = lines.findIndex((line, index) => index > start && /^#+ /u.test(line) && (/^#+/u.exec(line)?.[0].length ?? 0) <= level);
  return flat(lines.slice(start, end === -1 ? undefined : end).join('\n'));
}

/**
 * The numbered steps and the `- ` bullets of the Gate of the integrator's stage `integrate`, each with its
 * whitespace collapsed by flat(), so a rule can be read together with the condition it stands under.
 */
function gateItems(body: string): string[] {
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.startsWith('### Gate'));
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && /^#{1,3} /u.test(line));
  const gate = lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
  return gate.split(/\n(?=\s*(?:\d+\.|-) )/u).map((item) => flat(item).trim()).filter(Boolean);
}

interface GuardResult {
  readonly status: number;
  readonly stderr: string;
}

interface GuardModule {
  /** Returns undefined to allow the hook input, or the reason the guard blocks it. */
  decide(role: string, input: unknown, agent?: string): string | undefined;
}

let guardModule: Promise<GuardModule> | undefined;

/**
 * Decides one (role, hook input) case with the guard's own exported `decide`, in the test process,
 * instead of starting one guard process per case (WI-0092). The status is the one the guard's
 * command-line entry exits with: 2 when `decide` returns a reason, 0 when it returns undefined. The
 * input is handed over as the guard parses it from its JSON stdin, and no `--agent` is passed, as
 * before. The tests of the command-line entry itself (each definition's hook command, `--agent`, and
 * malformed input) still start the guard as a process.
 */
async function runGuard(role: string, input: unknown): Promise<GuardResult> {
  const guardModulePath = guardPath;
  guardModule ??= import(guardModulePath) as Promise<GuardModule>;
  const { decide } = await guardModule;
  const reason = decide(role, JSON.parse(JSON.stringify(input)) as unknown);
  return { status: reason === undefined ? 0 : 2, stderr: reason ?? '' };
}

async function git(directory: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', directory, ...args], { encoding: 'utf8' })).stdout.trim();
}

/** A temporary repository on master with one linked worktree on branch WI-0001-feature. */
async function fixtureRepository(): Promise<{ readonly main: string; readonly worktree: string }> {
  const base = await mkdtemp(join(tmpdir(), 'sdlc-agent-guard-'));
  temporaryDirectories.push(base);
  const main = join(base, 'main');
  const worktree = join(base, 'worktree');
  await mkdir(join(main, 'fixture-work-items', 'WI-0001'), { recursive: true });
  await execFileAsync('git', ['init', '--quiet', '--initial-branch=master', main]);
  await git(main, ['config', 'user.name', 'agent guard tests']);
  await git(main, ['config', 'user.email', 'agent-guard-tests@example.invalid']);
  await writeFile(join(main, 'README.md'), 'fixture\n');
  await git(main, ['add', '--', 'README.md']);
  await git(main, ['commit', '--quiet', '-m', 'fixture']);
  await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-feature', worktree]);
  return { main, worktree };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('sdlc agent definitions', () => {
  it('defines exactly the expected agents with valid frontmatter', async () => {
    const agents = await loadAgents();
    expect(agents.map((agent) => agent.file)).toEqual(EXPECTED_AGENTS.map((name) => `${name}.md`));
    for (const agent of agents) {
      const { frontmatter, file } = agent;
      expect(Object.keys(frontmatter).filter((key) => !FRONTMATTER_KEYS.has(key)), `${file} unknown keys`).toEqual([]);
      expect(`${String(frontmatter.name)}.md`, `${file} name`).toBe(file);
      expect(String(frontmatter.description).length, `${file} description`).toBeGreaterThan(80);
      expect(MODELS.has(String(frontmatter.model)), `${file} model`).toBe(true);
      expect(EFFORTS.has(String(frontmatter.effort)), `${file} effort`).toBe(true);
      expect(frontmatter.skills, `${file} skills`).toEqual(['sdlc']);
      expect(agent.body.trim().length, `${file} body`).toBeGreaterThan(200);
    }
  });

  it('wires every agent to the guard hook with a role the guard knows', async () => {
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    for (const agent of await loadAgents()) {
      const hooks = agent.frontmatter.hooks as { PreToolUse?: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> };
      const entries = hooks?.PreToolUse ?? [];
      expect(entries, `${agent.file} PreToolUse`).toHaveLength(1);
      expect(entries[0].matcher, `${agent.file} matcher`).toBe('Bash|Edit|Write|NotebookEdit');
      const command = entries[0].hooks[0].command;
      // The physical path of ~/.claude/agents is resolved by the shell first: Node normalizes `..`
      // before following symlinks, so a plain `agents/../hooks` path would miss the guard.
      const prefix = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../hooks/sdlc-agent-guard.mjs" ';
      const match = command.startsWith(prefix) ? /^([a-z-]+) --agent ([a-z-]+)$/u.exec(command.slice(prefix.length)) : null;
      expect(match, `${agent.file} guard command: ${command}`).not.toBeNull();
      expect(ROLES, `${agent.file} guard role`).toContain(match?.[1]);
      expect(match?.[2], `${agent.file} guard --agent`).toBe(agent.frontmatter.name);
    }
  });

  it('cites only sdlc commands that this build registers or that are listed as planned', async () => {
    const registered = await registeredCommands();
    const unknown: string[] = [];
    for (const agent of await loadAgents()) {
      for (const cited of citedCommands(agent.body)) {
        const isGroup = registered.some((pattern) => pattern.source.startsWith(`^${cited} `));
        const known = isGroup || registered.some((pattern) => pattern.test(cited)) || PLANNED_COMMANDS.has(cited);
        if (!known) unknown.push(`${agent.file}: ${cited}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('keeps the planned-command list free of commands that have since been registered', async () => {
    const registered = await registeredCommands();
    const landed = [...PLANNED_COMMANDS].filter((command) => registered.some((pattern) => pattern.test(command)));
    expect(landed).toEqual([]);
  });

  it('never tells an agent to push, tag, or bypass hooks', async () => {
    for (const agent of await loadAgents()) {
      expect(agent.body, `${agent.file} push rule`).toMatch(/never push/iu);
      expect(agent.body, `${agent.file} --no-verify rule`).toContain('--no-verify');
    }
  });

  it('gives every worktree agent the worktree scratch directory as its temporary directory', async () => {
    const worktreeAgents = ['sdlc-planner.md', 'sdlc-strategy-reviewer.md', 'sdlc-implementer.md', 'sdlc-reviewer.md', 'sdlc-scope-request-reviewer.md', 'sdlc-integrator.md', 'sdlc-rebaser.md'];
    const agents = new Map((await loadAgents()).map((agent) => [agent.file, agent.body]));
    for (const file of worktreeAgents) {
      const body = agents.get(file) ?? '';
      expect(body, file).toContain('## Scratch directory');
      expect(body, file).toContain('`.claude/.scratch/<ID>/`');
      expect(body, `${file} system temporary directory`).not.toMatch(/written in the\s+temporary directory|in the system temporary directory\. You/u);
    }
  });

  // SDLC-TEST-CASE: WI-0070-10000000_TC-DISPATCHER-STAYS-ON-SCRIPT
  it('WI-0070-10000000_TC-DISPATCHER-STAYS-ON-SCRIPT keeps the dispatcher on the interim classification script', async () => {
    const body = (await loadAgents()).find((agent) => agent.file === 'sdlc-claude-entry.md')?.body ?? '';
    const section = /^## The classification[^\n]*\n([\s\S]*?)(?=^## )/mu.exec(body)?.[1] ?? '';
    expect(section).toMatch(/^Run `SDLC work-item dispatch agents --json`/mu);
    expect(section).not.toMatch(/registers it/u);
    expect(body).not.toContain('sdlc work-item dispatch');
  });

  // SDLC-TEST-CASE: WI-0119-10000000_TC-ENTRY-RUNS-COMMAND
  it('WI-0119-10000000_TC-ENTRY-RUNS-COMMAND has the dispatcher run sdlc work-item dispatch agents as its only classification, and the guard allows it', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const section = /^## The classification[^\n]*\n([\s\S]*?)(?=^## )/mu.exec(body)?.[1] ?? '';
    expect(flat(body)).toContain('`SDLC` stands for `node "$(cd "$HOME/.claude/agents" && pwd -P)/../../bin/cli.js"`');
    expect(section).toMatch(/^Run `SDLC work-item dispatch agents --json`/mu);
    expect(flat(section)).toMatch(/only classification you use/u);
    for (const field of ['start', 'items', 'attention', 'counts']) expect(section, field).toContain(`- \`${field}\`:`);
    expect(body).not.toContain('sdlc-dispatch-preview.mjs');
    expect(flat(body)).not.toMatch(/no CLI command replaces/u);

    // The guard, run as the dispatcher, allows the command with SDLC replaced by its definition.
    const { main } = await fixtureRepository();
    const command = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../../bin/cli.js" work-item dispatch agents --json';
    const status = await new Promise<number>((resolveStatus) => {
      const child = execFile(process.execPath, [guardPath, 'dispatcher', '--agent', 'sdlc-claude-entry'], (error) => resolveStatus(error ? Number((error as { code?: number }).code) : 0));
      child.stdin?.end(JSON.stringify({ cwd: main, tool_name: 'Bash', tool_input: { command }, agent_type: 'sdlc-claude-entry' }));
    });
    expect(status).toBe(0);
    // The guard still refuses the dispatcher a command that changes repository state.
    expect((await runGuard('dispatcher', { tool_name: 'Bash', tool_input: { command: command.replace('dispatch agents --json', 'start --work-item WI-0001') }, cwd: main })).status).toBe(2);
  });

  // SDLC-TEST-CASE: WI-0136-10000000_TC-ENTRY-NAMES-AGENTS
  it('WI-0136-10000000_TC-ENTRY-NAMES-AGENTS has the dispatcher start a work item\'s agent with the name <workItemId>-<agent>', async () => {
    const steps = dispatchCycleSteps(await agentBody('sdlc-claude-entry.md'));
    expect(steps.start, 'step 2b').toMatch(/^b\. Start the agent in the background with the Agent tool/u);
    expect(steps.start, 'name form').toMatch(/\bName the agent of a work item's entry `<workItemId>-<agent>`/u);
    expect(steps.start, 'example').toMatch(/\bfor example `WI-[0-9]+-sdlc-[a-z-]+`/u);
    expect(steps.start, 'name and description').toMatch(/\bpass that name as the Agent tool's `name` and use it as the agent's description\b/u);
  });

  // SDLC-TEST-CASE: WI-0136-10000000_TC-ENTRY-KEEPS-IDENTIFIERS
  it('WI-0136-10000000_TC-ENTRY-KEEPS-IDENTIFIERS keeps the subagent type, prompt, model rule and claim and event identifiers, and gives the steward no prefix', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const cycle = markdownSection(body, '## Dispatch cycle');
    const steps = dispatchCycleSteps(body);
    expect(steps.claim, 'step 2a').toContain('claim --work-item <workItemId> --stage <stage> --agent <agent>`');
    expect(steps.start, 'subagent type').toContain('subagent type `agent`, prompt exactly the entry\'s `prompt` with nothing added or removed.');
    expect(steps.start, 'model rule').toContain('Pass a model only when the entry has `model`, and then pass exactly that value.');
    expect(steps.finishedEvent, 'step 3b').toContain('event --type agent-finished --work-item <workItemId> --agent <agent> --detail');
    expect(cycle, 'work-item name as --agent').not.toMatch(/--agent <workItemId>/u);
    expect(cycle, 'work-item name as subagent type').not.toMatch(/subagent type `<workItemId>/u);
    expect(steps.start, 'steward').toMatch(
      /\bThe steward entry, whose `workItemId` is `steward`, has no work item: start it without a work-item prefix, with `<agent>` as its name and description\./u,
    );
  });

  it('keeps planning proportional: no baseline tracking, no planning test-suite run, declines and overlaps handled', async () => {
    const agents = new Map((await loadAgents()).map((agent) => [agent.file, agent.body]));
    for (const [file, body] of agents) expect(body, `${file} baseline`).not.toMatch(/baseline set to/u);
    const planner = agents.get('sdlc-planner.md') ?? '';
    expect(planner).toContain('Do not run the test suite');
    expect(planner).toMatch(/--status\s+findings-declined\s+--round <n>/u);
    expect(planner).toMatch(/`routine`: at most 3 requirements and 8 test cases/u);
    expect(agents.get('sdlc-strategy-reviewer.md')).toMatch(/From round 2 the review is incremental/u);
    const integrator = agents.get('sdlc-integrator.md') ?? '';
    expect(integrator).toContain('Do not send the plan back');
    expect(integrator).not.toContain('--status revise-requested');
  });

  // SDLC-TEST-CASE: WI-0067-10000000_TC-IMPLEMENTER-MARKS-ACTIVE
  it('WI-0067-10000000_TC-IMPLEMENTER-MARKS-ACTIVE has the implementer mark its work item active in its first branch commit', async () => {
    const implementer = (await loadAgents()).find((agent) => agent.file === 'sdlc-implementer.md');
    const body = (implementer?.body ?? '').replace(/\s+/gu, ' ');
    // The lifecycle entry names the work item, so the implementation task's "planned, then active, then implemented" cannot satisfy it.
    expect(body, 'work-item lifecycle').toMatch(/\bwork item `?planned`?, then `?active`?(?!, then)/u);
    // The rule runs from its opening words to the end of its clause.
    const rule = /The first commit you make on the context branch[^;]*;/u.exec(body)?.[0] ?? '';
    expect(rule, 'first commit on the context branch').not.toBe('');
    expect(rule, 'sets work-item.json status to active').toMatch(/work-item\.json `status` to `active`/u);
    expect(rule, 'applies when resuming').toContain('`resume`');
    expect(rule, 'applies when reworking').toContain('`rework`');
    expect(rule, 'unless already active').toMatch(/unless it is already `active`/u);
  });

  // SDLC-TEST-CASE: WI-0067-10000000_TC-IMPLEMENTER-NEVER-COMPLETE
  it('WI-0067-10000000_TC-IMPLEMENTER-NEVER-COMPLETE keeps the implementer from setting a task or the work item to complete', async () => {
    const implementer = (await loadAgents()).find((agent) => agent.file === 'sdlc-implementer.md');
    const body = (implementer?.body ?? '').replace(/\s+/gu, ' ');
    expect(body).toMatch(/You never set a task or the work item to `complete`; the reviewer does\./u);
  });

  // SDLC-TEST-CASE: WI-0067-10000000_TC-IMPLEMENTER-KEEPS-COMPLETE
  it('WI-0067-10000000_TC-IMPLEMENTER-KEEPS-COMPLETE leaves a complete work item complete when the implementer marks it active', async () => {
    const implementer = (await loadAgents()).find((agent) => agent.file === 'sdlc-implementer.md');
    const body = (implementer?.body ?? '').replace(/\s+/gu, ' ');
    // Only the rule clause counts: the never-complete sentence elsewhere in the body also names `complete`.
    const rule = /The first commit you make on the context branch[^;]*;/u.exec(body)?.[0] ?? '';
    expect(rule, 'first commit on the context branch').not.toBe('');
    expect(rule, 'exempts a complete work item').toMatch(/unless it is already `active` or `complete`/u);
    expect(rule, 'changes only a planned work item').toMatch(/only a `planned` work item changes/u);
  });

  // SDLC-TEST-CASE: WI-0076-10000000_TC-CLEANUP-AFTER-EVERY-MERGE
  it('WI-0076-10000000_TC-CLEANUP-AFTER-EVERY-MERGE has the integrator clean up after every merge, also after a post-merge failure', async () => {
    const body = await integratorBody();
    const cleanup = markdownSection(body, '## Clean up after a merge');
    expect(cleanup, 'shared cleanup section').not.toBe('');
    expect(cleanup).toContain('In stage `plan-integrate` and in stage `integrate`');
    expect(cleanup).toContain('once the merge commit is on the primary branch');
    expect(cleanup).toContain('whether the steps after the merge passed or failed');
    expect(cleanup).toContain('`git worktree remove');
    expect(cleanup).toContain('`git branch -d <branch>`');
    const postMergeFailure = /the merge has already landed: clean up \(see "Clean up after a merge"\), then flag the item \(below\)[^.]*, release the lock/u;
    const planIntegrate = markdownSection(body, '## Stage `plan-integrate`');
    expect(planIntegrate, 'plan-integrate post-merge validation failure').toMatch(/`sdlc work-item validate --work-item <ID> --json`[\s\S]*?If it is not valid/u);
    // WI-0202: the command runs the validation and the cleanup and keeps the merge; the integrator flags what it reports.
    expect(planIntegrate, 'plan-integrate failure path: the command keeps the merge and cleans up').toMatch(/the merge has already landed and is never reverted: the command goes on with the cleanup/u);
    expect(planIntegrate, 'plan-integrate failure path: the integrator flags the failure the command reports').toMatch(/run `STATE flag --work-item <ID> --by sdlc-integrator --reason "<the failure line the command wrote on standard error>"`/u);
    expect(planIntegrate, 'plan-integrate cleanup step').toContain('Clean up after a merge');
    const integrate = markdownSection(body, '## Stage `integrate`');
    expect(integrate, 'integrate failure path cleans up first').toMatch(postMergeFailure);
    expect(integrate, 'integrate cleanup step').toContain('Clean up after a merge');
    expect(flat(body), 'the old integrate failure path that skipped cleanup').not.toContain('flag the item (below), release the lock, and report at once');
  });

  // SDLC-TEST-CASE: WI-0171-10000000_TC-INTEGRATOR-STEP
  it('WI-0171-10000000_TC-INTEGRATOR-STEP has the integrator record dependents after a planning merge', async () => {
    const body = await integratorBody();
    const section = markdownSection(body, '## Stage `plan-integrate`');
    expect(section, 'plan-integrate section').not.toBe('');
    for (const text of ['sdlc work-item update-dependents', '.docs/work-item-dependents.json', '<ID>: chore(work-item): record dependents']) {
      expect(section, text).toContain(text);
    }
    const command = section.indexOf('sdlc work-item update-dependents');
    expect(command, 'after the validation step').toBeGreaterThan(section.indexOf('sdlc work-item validate --work-item <ID> --json'));
    // WI-0202: the command runs the step; the cleanup is the step after it.
    expect(command, 'before the cleanup step').toBeLessThan(section.indexOf('The cleanup of the worktree'));
    // The numbered step that runs the command, up to the next numbered step.
    const step = section.split(/ (?=\d+\. )/u).find((part) => part.includes('sdlc work-item update-dependents')) ?? '';
    expect(step, 'the dependents step is a numbered step of its own').toMatch(/^\d+\. /u);
    expect(step, 'the dependents step is not the validation step').not.toContain('sdlc work-item validate');
    expect(step, 'commits only that file').toContain('commits only it');
    expect(step, 'commits only when it changed').toMatch(/when that file changed, the command commits only it/u);
    expect(step, 'a failed command or commit').toMatch(/If the command or the commit fails, the command puts the file back as the merge left it/u);
    expect(step, 'reported as a failed step').toMatch(/reports the failed step `record-dependents`/u);
    const opening = /The only file content you change.*?\.(?= [A-Z]|$)/u.exec(flat(body))?.[0] ?? '';
    expect(opening, 'the statement of the file content the integrator changes').not.toBe('');
    expect(opening).toContain('.docs/work-item-dependents.json');
  });

  // SDLC-TEST-CASE: WI-0076-10000000_TC-UNMERGED-BRANCH-KEPT
  it('WI-0076-10000000_TC-UNMERGED-BRANCH-KEPT has the integrator keep a branch that was not merged', async () => {
    const body = await integratorBody();
    const rule = body.split(/\n\s*\n/u).map(flat).find((paragraph) => paragraph.includes('keep the branch and its worktree')) ?? '';
    expect(rule, 'the kept-branch rule').toContain('When no merge landed');
    for (const reason of ['the merge was aborted', 'the branch was handed off', 'a re-review is required', 'the item was flagged before merging']) {
      expect(rule, reason).toContain(reason);
    }
  });

  // SDLC-TEST-CASE: WI-0076-10000000_TC-CLEANUP-CONFIRMED
  it('WI-0076-10000000_TC-CLEANUP-CONFIRMED has the integrator confirm the cleanup and report what is left', async () => {
    const body = await integratorBody();
    const cleanup = markdownSection(body, '## Clean up after a merge');
    expect(cleanup).toContain('In stage `plan-integrate` and in stage `integrate`');
    expect(cleanup, 'branch ref check').toContain('`git rev-parse --verify --quiet refs/heads/<branch>`');
    expect(cleanup, 'worktree list check').toMatch(/`git worktree list` no longer lists the worktree/u);
    expect(cleanup, 'a failed removal is reported with the Git error').toMatch(/report[^.]*with the Git error/u);
    for (const stage of ['## Stage `plan-integrate`', '## Stage `integrate`']) {
      expect(markdownSection(body, stage), `${stage} uses the confirmed cleanup`).toContain('Clean up after a merge');
    }
    const report = markdownSection(body, '## Report');
    expect(report, 'report names leftovers').toMatch(/each branch or worktree left behind, with the Git error/u);
    expect(report, 'report no longer only says cleanup done').not.toContain('cleanup done');
  });

  // SDLC-TEST-CASE: WI-0076-10000000_TC-NON-FORCING-CLEANUP
  it('WI-0076-10000000_TC-NON-FORCING-CLEANUP never has the integrator force a branch or worktree removal', async () => {
    const body = flat(await integratorBody());
    expect(body).toContain('`git branch -d');
    expect(body).not.toContain('git branch -D');
    expect(body).not.toContain('git worktree remove --force');
    expect(body).toContain('`git merge --no-ff <branch>`');
    expect(body).toContain('Release it with `STATE unlock --name integrator --target <primary branch> --owner sdlc-integrator --work-item <ID>` on every path out of this definition');
  });

  // SDLC-TEST-CASE: WI-0127-10000000_TC-DEFINITIONS-IDENTITY
  it('WI-0127-10000000_TC-DEFINITIONS-IDENTITY has every agent definition that releases a lock pass its identity, and only the dispatcher use the override', async () => {
    const releases: ReadonlyArray<readonly [string, string]> = [
      ['sdlc-implementer.md', 'STATE unlock --name main-checkout --owner sdlc-implementer --work-item <ID>'],
      ['sdlc-integrator.md', 'STATE unlock --name integrator --target <primary branch> --owner sdlc-integrator --work-item <ID>'],
      ['sdlc-steward.md', 'STATE unlock --name steward --owner sdlc-steward'],
    ];
    for (const [file, unlock] of releases) {
      const body = flat(await agentBody(file));
      const locks = [...body.matchAll(/`(STATE lock --name [^`]*)`/gu)].map((match) => match[1]);
      expect(locks, `${file} has one STATE lock command`).toHaveLength(1);
      expect(body, `${file} unlock command`).toContain(`\`${unlock}\``);
      expect(unlock, `${file} unlocks with the identity of its own lock command`).toBe(locks[0].replace(/^STATE lock /u, 'STATE unlock '));
    }

    const ask = definitionSection(await agentBody('sdlc-claude-entry.md'), 'Ask the user (AskUserQuestion), never decide');
    const staleLock = sectionBullets(ask).find((bullet) => bullet.startsWith('stale lock:')) ?? '';
    expect(staleLock, 'stale-lock bullet').toContain('`unlock --name <integrator|main-checkout|steward> --owner sdlc-claude-entry --override "<');

    for (const agent of await loadAgents()) {
      const body = flat(agent.body);
      for (const command of body.matchAll(/unlock --name\b[^`]*/gu)) {
        expect(command[0], `${agent.file}: unlock command names its owner`).toContain('--owner ');
      }
      if (agent.file !== 'sdlc-claude-entry.md') expect(body, `${agent.file} does not use --override`).not.toContain('--override');
    }
  });

  // SDLC-TEST-CASE: WI-0128-10000000_TC-LANDED-RECORDS-MERGED
  it('WI-0128-10000000_TC-LANDED-RECORDS-MERGED has the integrator merge the gated tip without a new rebase or gate run when only other work items\' records landed', async () => {
    const integrate = markdownSection(await integratorBody(), '## Stage `integrate`');
    // The rule is scoped to stage `integrate`: "Landing and updating branches" also names the merge command.
    const merge = integrate.indexOf('Run `git merge --no-ff <branch>`');
    expect(merge, 'the merge instruction of stage integrate').toBeGreaterThan(-1);
    const beforeMerge = integrate.slice(0, merge);
    expect(beforeMerge, 'lists the commits the gated tip does not contain').toMatch(/list the commits on the primary branch that the gated tip does not contain, each with the files it changes/u);
    expect(beforeMerge, 'the listing command').toContain('`git rev-list <gated tip>..<primary>`');
    // The condition and its consequence are one rule, so a merge sentence elsewhere cannot satisfy it.
    const rule = /When every one of them changes only files under the `\.docs\/work-items\/<other ID>\/` directory of a work item other than the one being integrated\b(?:(?! - ).)*/u.exec(beforeMerge)?.[0] ?? '';
    expect(rule, 'restricted to another work item\'s records').not.toBe('');
    expect(rule, 'merges without a new rebase or gate run').toMatch(/merge the gated tip without a new rebase and without running the gates again/u);
  });

  // SDLC-TEST-CASE: WI-0128-10000000_TC-TREE-EQUALS-EXCEPT-LANDED
  it('WI-0128-10000000_TC-TREE-EQUALS-EXCEPT-LANDED has the integrator confirm the merge tree equals the gated tip except for the paths of the commits the merge commit names', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    expect(merge, 'Merge subsection').not.toBe('');
    expect(merge, 'the unconditional confirmation is gone').not.toContain("Confirm the merge commit's tree equals the gated branch tip.");
    const confirmation = /Confirm that the merge commit's tree equals the gated tip's tree except for (?:(?!\. ).)*\./u.exec(merge)?.[0] ?? '';
    expect(confirmation, 'the narrowed confirmation').toMatch(/except for the paths of the commits that paragraph names/u);
    expect(confirmation, 'the comparison').toMatch(/`git diff --name-only <gated tip> <merge commit>` lists no other path/u);
    expect(confirmation, 'equal trees when none is named').toMatch(/no path at all when it names none/u);
  });

  // SDLC-TEST-CASE: WI-0128-10000000_TC-MERGE-NAMES-LANDED-COMMITS
  it('WI-0128-10000000_TC-MERGE-NAMES-LANDED-COMMITS has the integrator name the landed commits and their paths in the merge commit', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    const subject = merge.indexOf("the subject `Merge branch '<branch>'`");
    const paragraph = /when there are landed records, a `Landed records:` paragraph that names each of those commits by its commit id and lists the paths it changed/u.exec(merge);
    const trailer = merge.indexOf('then the trailer');
    expect(subject, 'merge subject').toBeGreaterThan(-1);
    expect(paragraph, 'the landed-records paragraph names commit ids and paths').not.toBeNull();
    // Order by position, not one contiguous string: other paragraphs may also sit between subject and trailer.
    expect(paragraph?.index ?? -1, 'after the subject').toBeGreaterThan(subject);
    expect(trailer, 'before the trailer').toBeGreaterThan(paragraph?.index ?? Number.MAX_SAFE_INTEGER);
  });

  // SDLC-TEST-CASE: WI-0128-10000000_TC-OTHER-CHANGE-REBASES
  it('WI-0128-10000000_TC-OTHER-CHANGE-REBASES has the integrator rebase again and run every gate when any other change landed on the primary branch', async () => {
    const integrate = markdownSection(await integratorBody(), '## Stage `integrate`');
    const merge = integrate.indexOf('Run `git merge --no-ff <branch>`');
    expect(merge, 'the merge instruction of stage integrate').toBeGreaterThan(-1);
    // The rule is a bullet before the merge instruction; it ends at the next bullet or at that instruction.
    const rule = /When any of them changes a file outside another work item's `\.docs\/work-items\/<other ID>\/` directory(?:(?! - ).)*/u.exec(integrate.slice(0, merge))?.[0] ?? '';
    expect(rule, 'the rule for any other change').not.toBe('');
    expect(rule, 'a file of the integrated work item counts').toMatch(/including a file under `\.docs\/work-items\/<ID>\/` of the work item being integrated/u);
    expect(rule, 'does not merge').toMatch(/do not merge/u);
    expect(rule, 'back to step 1 of the Gate').toMatch(/return to step 1 of the Gate/u);
    expect(rule, 'rebases and runs every gate').toMatch(/rebase onto the new primary tip, and run every gate again/u);
  });

  // SDLC-TEST-CASE: WI-0204-10000000_TC-LATE-COMMITS-DETECTED
  it('WI-0204-10000000_TC-LATE-COMMITS-DETECTED has the integrator list the commits the merge brought in and find those the merge message does not name', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    const instruction = merge.indexOf('Run `git merge --no-ff <branch>`');
    const listing = merge.indexOf('`git rev-list <gated tip>..<merge commit>^1`');
    const rebuild = merge.indexOf('rebuild the main checkout');
    const suite = merge.indexOf('Run the full test suite on the primary branch');
    expect(instruction, 'the merge instruction').toBeGreaterThan(-1);
    expect(rebuild, 'the rebuild instruction').toBeGreaterThan(-1);
    expect(suite, 'the suite run on the primary branch').toBeGreaterThan(-1);
    expect(listing, 'the listing after the merge').toBeGreaterThan(instruction);
    expect(listing, 'before the rebuild').toBeLessThan(rebuild);
    expect(listing, 'before the suite run').toBeLessThan(suite);
    const rule = merge.slice(listing, rebuild);
    expect(rule, 'each listed commit with the files it changes').toMatch(/each with the files it changes, taken against its first parent/u);
    expect(rule, 'identifies the commits the merge message does not name').toMatch(/identify each of them that the `Landed records:` paragraph does not name/u);
  });

  // SDLC-TEST-CASE: WI-0204-10000000_TC-LATE-RECORDS-STAND
  it('WI-0204-10000000_TC-LATE-RECORDS-STAND has the merge stand and the report name unnamed commits that change only other work items\' records', async () => {
    const body = await integratorBody();
    const integrate = markdownSection(body, '## Stage `integrate`');
    const afterMerge = integrate.slice(integrate.indexOf('Run `git merge --no-ff <branch>`'));
    // The condition and its consequence are one sentence, so a sentence elsewhere cannot satisfy it.
    const rule = /When every one of those unnamed commits changes only files under the `\.docs\/work-items\/<other ID>\/` directory of a work item other than the one being integrated, and every path that `git diff --name-only <gated tip> <merge commit>` lists is a path of a named commit or of one of those commits, (?:(?!\. ).)*\./u.exec(afterMerge)?.[0] ?? '';
    expect(rule, 'the records-only rule after the merge instruction').not.toBe('');
    expect(rule, 'the merge stands').toMatch(/the merge stands\b/u);
    expect(rule, 'the commits and their paths go into the report').toMatch(/name each of those commits and the paths it changed in your report/u);
    expect(markdownSection(body, '## Report'), 'the report asks for those commits').toMatch(
      /the commits the merge brought in that the `Landed records:` paragraph does not name, with the paths each changed/u,
    );
  });

  // SDLC-TEST-CASE: WI-0204-10000000_TC-OTHER-LATE-CHANGE-FLAGGED
  it('WI-0204-10000000_TC-OTHER-LATE-CHANGE-FLAGGED has the integrator clean up and flag the item when an unnamed commit changes anything else or a path is unexplained', async () => {
    const body = await integratorBody();
    const integrate = markdownSection(body, '## Stage `integrate`');
    const afterMerge = integrate.slice(integrate.indexOf('Run `git merge --no-ff <branch>`'));
    const stands = afterMerge.indexOf('the merge stands');
    const start = afterMerge.indexOf('In every other case of an unnamed commit or an unexplained path');
    expect(stands, 'the rule that lets the merge stand').toBeGreaterThan(-1);
    expect(start, 'the rule for every other case').toBeGreaterThan(stands);
    const end = afterMerge.indexOf('If this repository is the sdlc repository itself', start);
    const rule = afterMerge.slice(start, end === -1 ? undefined : end);
    expect(rule, 'a file outside another work item\'s records').toContain('changes a file outside another work item\'s `.docs/work-items/<other ID>/` directory');
    expect(rule, 'a file of the integrated work item counts').toContain('including a file under `.docs/work-items/<ID>/` of the work item being integrated');
    expect(rule, 'a path that no commit explains').toContain('that no commit the merge brought in changes');
    expect(rule, 'no revert, the merge has landed').toContain('do not revert without instruction; the merge has already landed');
    expect(rule, 'clean up, flag, release the lock and report').toMatch(
      /clean up \(see "Clean up after a merge"\), then flag the item \(below\) with those commits and paths, release the lock, and report\./u,
    );
    expect(rule, 'the merge commit is never rewritten').not.toMatch(/git commit --amend|git revert|git reset/u);
    expect(markdownSection(body, '### Merge'), 'a commit on the primary branch is never amended or replaced').toContain(
      'A commit that is on the primary branch is never amended or replaced',
    );
  });

  // SDLC-TEST-CASE: WI-0276-10000000_TC-SKIP-WHEN-TREE-CONFIRMED
  it('WI-0276-10000000_TC-SKIP-WHEN-TREE-CONFIRMED has the integrator skip the suite run on the primary branch when the merge tree equals the gated tree or differs only in the named landed records', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    const confirmation = merge.indexOf("Confirm that the merge commit's tree equals the gated tip's tree");
    expect(confirmation, 'the tree confirmation sentence').toBeGreaterThan(-1);
    const after = merge.slice(confirmation);
    expect(after, 'the condition is the diff of the confirmation').toMatch(/That same diff decides the full test suite run on the primary branch\./u);
    // The condition and its consequence are one sentence, so a skip elsewhere cannot satisfy it.
    const rule = /When it lists no path, or lists only paths of commits that the `Landed records:` paragraph names, (?:(?!\. ).)*\./u.exec(after)?.[0] ?? '';
    expect(rule, 'the skip condition names both cases').not.toBe('');
    expect(rule, 'skips the suite run').toMatch(/\bskip the suite run\b/u);
  });

  // SDLC-TEST-CASE: WI-0276-10000000_TC-RUN-WHEN-OTHER-PATH
  it('WI-0276-10000000_TC-RUN-WHEN-OTHER-PATH has the integrator run the suite on the primary branch through gate-run when the confirmation lists any other path', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    const rule = /When it lists any other path, (?:(?!\. ).)*: Run the full test suite on the primary branch, through `STATE gate-run` in the main checkout\./u.exec(merge);
    expect(rule, 'the rule for any other listed path runs the full suite through gate-run in the main checkout').not.toBeNull();
    const failure = /If the run fails, (?:(?!\. ).)*\./u.exec(merge);
    expect(failure?.[0], 'no revert without instruction').toMatch(/do not revert without instruction; the merge has already landed/u);
    expect(failure?.[0], 'clean up, flag, release the lock and report').toMatch(
      /clean up \(see "Clean up after a merge"\), then flag the item \(below\) with the failures, release the lock, and report\./u,
    );
    expect(failure?.index ?? -1, 'the failure path follows the run rule').toBeGreaterThan(rule?.index ?? Number.MAX_SAFE_INTEGER);
  });

  // SDLC-TEST-CASE: WI-0276-10000000_TC-SKIP-REPORTED
  it('WI-0276-10000000_TC-SKIP-REPORTED has the integrator record a skipped suite run and its reason in the report', async () => {
    const body = await integratorBody();
    expect(markdownSection(body, '### Merge'), 'records the skip and why in the report').toMatch(
      /record in your report that you skipped it and why: the merge tree equals the gated tip's tree, or it differs only in the paths of the named landed records, naming those commits/u,
    );
    expect(markdownSection(body, '## Report'), 'the report asks whether the run was skipped, with the reason, or its result').toMatch(
      /whether the suite run on the primary branch was skipped, with the reason, or its result/u,
    );
  });

  // SDLC-TEST-CASE: WI-0276-10000000_TC-REBUILD-STAYS
  it('WI-0276-10000000_TC-REBUILD-STAYS has the integrator rebuild the main checkout also when the suite run is skipped', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    const rebuild = /If this repository is the sdlc repository itself, rebuild the main checkout, because the shared Git hooks run its built CLI; rebuild it also when you skip the suite run below\./u.exec(merge);
    expect(rebuild, 'the rebuild instruction, applying also when the run is skipped').not.toBeNull();
    const skip = merge.indexOf('skip the suite run');
    const run = merge.indexOf('Run the full test suite on the primary branch');
    expect(skip, 'the skip rule').toBeGreaterThan(-1);
    expect(run, 'the run rule').toBeGreaterThan(-1);
    expect(rebuild?.index ?? Number.MAX_SAFE_INTEGER, 'rebuild before the skip rule').toBeLessThan(skip);
    expect(rebuild?.index ?? Number.MAX_SAFE_INTEGER, 'rebuild before the run rule').toBeLessThan(run);
  });

  // SDLC-TEST-CASE: WI-0122-10000000_TC-CLEAN-REBASE-MERGES
  it('WI-0122-10000000_TC-CLEAN-REBASE-MERGES has the integrator merge after a clean rebase and passing gates without a re-review, also with shared files', async () => {
    const body = await integratorBody();
    const items = gateItems(body);
    const clean = items.find((item) => item.includes('rebase that finished without stopping on a conflict')) ?? '';
    expect(clean, 'the clean-rebase rule').not.toBe('');
    expect(clean, 'also with files in both lists').toMatch(/needs no re-review, also when there are shared files/u);
    expect(clean, 'goes on to the gate step').toContain('go on to step 4');
    expect(clean, 'and merges when every gate passes').toMatch(/when every gate passes, merge/u);
    expect(clean, 'without a re-review request').toContain('Do not run `STATE rereview`');
    const gates = items.find((item) => item.startsWith('4.')) ?? '';
    expect(gates, 'step 4 is the gate step').toMatch(/`STATE gates(?: --work-item <ID>)?`/u);
    expect(markdownSection(body, '### Gate'), 'shared files are the files in both lists').toMatch(/the files in both lists are the shared files/u);
    for (const item of items.filter((entry) => entry.includes('`STATE rereview --work-item'))) {
      expect(item, 'every re-review request is conditioned on a conflict').toContain('rebase that stopped on a conflict');
    }
    expect(flat(body), 'a shared file alone no longer requires a re-review').not.toContain('If any file is in both, the accepted review no longer covers the branch');
  });

  // SDLC-TEST-CASE: WI-0122-10000000_TC-MERGE-NAMES-SHARED-FILES
  it('WI-0122-10000000_TC-MERGE-NAMES-SHARED-FILES has the integrator name the files both branches changed in the merge commit', async () => {
    const merge = markdownSection(await integratorBody(), '### Merge');
    expect(merge, 'Merge subsection').not.toBe('');
    expect(merge, 'shared-files paragraph between the subject and the trailer').toMatch(
      /the subject `Merge branch '<branch>'`, then, when the Gate found shared files \(the files in both lists of its step 3\), a `Shared files:` paragraph naming each of them, then\b/u,
    );
    // Order by position: the landed-records paragraph of WI-0128 may sit between this paragraph and the trailer.
    const shared = merge.indexOf('a `Shared files:` paragraph naming each of them');
    expect(merge.indexOf('then the trailer', shared), 'trailer after the shared-files paragraph').toBeGreaterThan(shared);
  });

  // SDLC-TEST-CASE: WI-0122-10000000_TC-CONFLICT-REREVIEW
  it('WI-0122-10000000_TC-CONFLICT-REREVIEW has the integrator record a re-review and not merge after a rebase that stopped on a conflict, however resolved', async () => {
    const body = await integratorBody();
    const conflict = gateItems(body).find((item) => item.includes('rebase that stopped on a conflict') && item.includes('`STATE rereview --work-item')) ?? '';
    expect(conflict, 'the conflicted-rebase rule').not.toBe('');
    expect(conflict, 'needs a re-review however resolved').toMatch(/needs a re-review, unless `STATE rebase-compare` reports the change `identical`/u);
    expect(conflict).toContain('`STATE rereview --work-item <ID> --tip "$(git rev-parse HEAD)" --by sdlc-integrator --file <f>');
    expect(conflict, 'names the shared files and the resolved files').toMatch(/naming the shared files and every other file whose conflict you resolved/u);
    expect(conflict).toContain('release the lock');
    expect(conflict).toContain('report `re-review-required`');
    expect(conflict).toContain('Do not merge.');
    const kept = body.split(/\n\s*\n/u).map(flat).find((paragraph) => paragraph.includes('keep the branch and its worktree')) ?? '';
    expect(kept, 'the branch is kept when a re-review is required').toContain('a re-review is required');
  });

  // SDLC-TEST-CASE: WI-0122-10000000_TC-GUIDE-RULE
  it('WI-0122-10000000_TC-GUIDE-RULE states the conflict-only re-review rule in SKILL.md section 7 and the reviewer\'s Re-review section', async () => {
    const guide = markdownSection(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'), '## 7.');
    expect(guide, 'section 7').not.toBe('');
    expect(guide, 'clean rebase merges').toContain('A rebase that finished without stopping on a conflict, with every gate passing on the rebased tip, is merged without a re-review, also when the primary branch changed files that the work item changes');
    expect(guide, 'merge commit names the files').toContain('the merge commit names those files');
    expect(guide, 'conflicted rebase is re-reviewed').toContain('A rebase that stopped on a conflict requires a re-review of the rebased branch, unless `rebase-compare` of the state script reports the rebased change `identical`');
    expect(guide, 'old rule').not.toContain('the review has to be repeated after the rebase');

    const reReview = markdownSection(await agentBody('sdlc-reviewer.md'), '## Re-review');
    expect(reReview, 'Re-review section').not.toBe('');
    expect(reReview, 'conflict is the reason').toMatch(/rebased onto the primary branch and the rebase stopped on a conflict/u);
    expect(reReview, 'old reason').not.toContain('had changed files this work item also changed');
    expect(reReview, 'the trace gate and criteria run again').toContain('Then run the whole trace gate and the review criteria again on the rebased branch.');
    expect(reReview, 'same round').toContain('This is the same round, not a new one.');
  });

  // SDLC-TEST-CASE: WI-0084-10000000_TC-IMPLEMENTER-PINNED-LIST
  it('WI-0084-10000000_TC-IMPLEMENTER-PINNED-LIST has the implementer add no marker or test case for a pinned-list entry', async () => {
    const markers = definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers');
    // The rule is its own bullet, so a marker sentence elsewhere in the section cannot satisfy it.
    const rule = sectionBullets(markers).find((bullet) => /^Adding or removing an entry in a list an existing test pins\b/u.test(bullet)) ?? '';
    expect(rule, 'pinned-list rule').not.toBe('');
    expect(rule, 'command-discovery example').toMatch(/expected command modules in `tests\/command-discovery\.test\.ts`/u);
    expect(rule, 'no marker and no test case').toMatch(/Add no marker and no test case for it/u);
    expect(rule, 'leaves markers and title').toMatch(/leave that test's markers and title as they are, even when they name another work item/u);
    expect(rule, 'own test cases prove the behavior').toMatch(/the work item's own test cases prove the behavior the entry stands for/u);
  });

  // SDLC-TEST-CASE: WI-0084-10000000_TC-IMPLEMENTER-MARKER-RULE-KEPT
  it('WI-0084-10000000_TC-IMPLEMENTER-MARKER-RULE-KEPT keeps one marker on every other test the implementer adds or modifies', async () => {
    const markers = definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers');
    // The whole general sentence, so the marker wording of the pinned-list bullet cannot stand in for it.
    expect(markers, 'general marker rule').toMatch(
      /every test this work item adds or modifies carries exactly one `\/\/ SDLC-TEST-CASE: <id>` marker directly above it, naming a test case defined in this work item's strategy, and its title contains that id\./iu,
    );
    expect(markers, 'no duplicated markers').toContain('Markers are never duplicated.');
  });

  // SDLC-TEST-CASE: WI-0084-10000000_TC-PLANNER-PINNED-LIST
  it('WI-0084-10000000_TC-PLANNER-PINNED-LIST has the planner plan no test case for a pinned-list entry', async () => {
    const plan = definitionSection(await agentBody('sdlc-planner.md'), '3. Plan');
    // Only the rule sentence counts: step 5 already names tests/command-discovery.test.ts and pinning tests.
    const rule = /Plan no test case for adding or removing an entry in a list an existing test pins\b.*?\.(?= [A-Z]|\s*$)/u.exec(plan)?.[0] ?? '';
    expect(rule, 'planner pinned-list rule').not.toBe('');
    expect(rule, 'own test cases prove the behavior').toMatch(/the work item's own test cases prove the behavior the entry stands for/u);
  });

  // SDLC-TEST-CASE: WI-0084-10000000_TC-REVIEWER-PINNED-LIST
  it('WI-0084-10000000_TC-REVIEWER-PINNED-LIST has the reviewer trace gate accept an unmarked pinned-list entry and still require other markers', async () => {
    const gate = definitionSection(await agentBody('sdlc-reviewer.md'), 'Trace gate');
    // Only the exception's own sentence counts, so "needs no marker" cannot come from another sentence.
    const exception = /Adding or removing an entry in a list an existing test pins\b.*?\.(?= [A-Z]|\s*$)/u.exec(gate)?.[0] ?? '';
    expect(exception, 'pinned-list exception').toMatch(/ needs no marker\b/u);
    expect(gate, 'every other test is marked').toMatch(/Every other test the diff adds or modifies is marked\./u);
  });

  // SDLC-TEST-CASE: WI-0147-10000000_TC-STEWARD-RECORD-DEFINITION
  it('WI-0147-10000000_TC-STEWARD-RECORD-DEFINITION tells the steward to record coverage with steward-reviewed and to commit only in the sdlc repository', async () => {
    const body = (await loadAgents()).find((agent) => agent.file === 'sdlc-steward.md')?.body ?? '';
    const record = markdownSection(body, '## Record');
    expect(record, 'runs steward-reviewed for the repository in the prompt').toContain('`STATE steward-reviewed --repository <the repository in your prompt> --work-item <ID>');
    expect(record, 'with the work items in the prompt').toContain('with every work item named in your prompt');
    expect(record, 'commits in the sdlc repository').toContain(flat('commit the process review in the sdlc repository.'));
    expect(record, 'commits nothing in a consumer repository').toContain('Commit nothing in a consumer repository (the repository in your prompt, when it is not sdlc)');
    expect(record, 'no list keyed by an absolute root').not.toContain('<absolute repository root>');
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-FILING-ROLES-COMMANDS
  it('WI-0141-10000000_TC-FILING-ROLES-COMMANDS has every filing-role definition file sdlc tooling problems in the sdlc repository with the cd form', async () => {
    const agents = await loadAgents();
    const problems: string[] = [];
    const filing = agents.filter((agent) => FILING_ROLES.has(guardRole(agent)));
    expect(filing.length, 'filing-role definitions').toBeGreaterThan(0);
    for (const agent of filing) {
      const rule = sdlcFilingSection(agent);
      if (rule === '') {
        problems.push(`${agent.file}: no section with the filing-target command`);
        continue;
      }
      const statements: Array<[string, RegExp | string]> = [
        ['the sdlc tooling', /\ba bug, defect, or missing feature in the sdlc tooling\b/iu],
        ...SDLC_TOOLING.map((part): [string, string] => [`names ${part}`, part]),
        ['queued for the sdlc repository', 'is queued as a request draft for the sdlc repository, where the sdlc agents implement it'],
        ['no filing', 'You never file requests yourself'],
        ['the target', 'First find where the drafts for the sdlc repository go'],
        ['the duplicate check', '(cd "<sdlcSourceRepository>" && sdlc work-item list'],
        ['the draft', 'write the draft with the Write tool as a new file `<draftDirectory>/<key>.md`'],
        ['absolute draft path', /\bgiving its absolute path\b/u],
        ['one Bash call', /\bin one Bash call\b/u],
        ['the sdlc repository itself', /\bWhen you work in the sdlc repository itself, the draft goes to the same place\b/u],
      ];
      for (const [name, statement] of statements) {
        const found = typeof statement === 'string' ? rule.includes(statement) : statement.test(rule);
        if (!found) problems.push(`${agent.file}: ${name}`);
      }
    }
    // Every duplicate check, in any definition, runs in the sdlc repository.
    for (const agent of agents) {
      const body = flat(agent.body);
      for (const match of body.matchAll(/sdlc work-item list/gu)) {
        if (!body.slice(0, match.index).endsWith('(cd "<sdlcSourceRepository>" && ')) problems.push(`${agent.file}: bare \`sdlc work-item list\` at ${body.slice(Math.max(0, match.index - 60), match.index + 20)}`);
      }
    }
    expect(problems).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-REQUEST-SECTIONS
  it('WI-0141-10000000_TC-REQUEST-SECTIONS has every definition write an sdlc request with the three sections, citing where the problem was observed', async () => {
    const problems: string[] = [];
    for (const agent of await loadAgents()) {
      const rule = FILING_ROLES.has(guardRole(agent)) ? sdlcFilingSection(agent) : readOnlyFilingSection(agent);
      if (rule === '') {
        problems.push(`${agent.file}: no sdlc filing rule`);
        continue;
      }
      for (const section of ['"Observed need"', '"Required behavior"', '"Scope limits"']) {
        if (!rule.includes(section)) problems.push(`${agent.file}: ${section}`);
      }
      if (!rule.includes('cites the repository and work item where the problem was observed, with the evidence')) problems.push(`${agent.file}: citation`);
    }
    expect(problems).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-TARGET-REPOSITORY-FILING
  it('WI-0141-10000000_TC-TARGET-REPOSITORY-FILING keeps the reviewer filing a lesser finding in the repository it reviews', async () => {
    const findings = markdownSection(await agentBody('sdlc-reviewer.md'), '## Findings and priority');
    expect(findings, 'queues a worthwhile lesser finding here, as a draft, after a duplicate check, with an Observed need').toContain(flat(
      'If it is worthwhile, write it as a draft in `requires-approval/` of the main checkout of the repository you review (`<main checkout>/.claude/.scratch/sdlc-work-item-new/requires-approval/<key>.md`, where the main checkout is the first worktree `git worktree list` prints), with the Write tool, after checking for duplicates, in the draft format "sdlc defects and missing features" gives, with an "Observed need" section that cites this work item and the evidence.',
    ));
    expect(findings, 'not in the sdlc repository').not.toContain('$SDLC_REPO');
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-READ-ONLY-ROLES-REPORT
  it('WI-0141-10000000_TC-READ-ONLY-ROLES-REPORT has every read-only-role definition report the complete request text instead of filing', async () => {
    const problems: string[] = [];
    const readOnly = (await loadAgents()).filter((agent) => READ_ONLY_ROLES.has(guardRole(agent)));
    expect(readOnly.length, 'read-only-role definitions').toBeGreaterThan(0);
    for (const agent of readOnly) {
      const rule = readOnlyFilingSection(agent);
      if (rule === '') {
        problems.push(`${agent.file}: no section with the complete request text`);
        continue;
      }
      const statements: Array<[string, RegExp | string]> = [
        ['does not file', /\bYou do not file requests\b/u],
        ['the sdlc tooling', /\bfor a bug, defect, or missing feature in the sdlc tooling\b/iu],
        ...SDLC_TOOLING.map((part): [string, string] => [`names ${part}`, part]),
        ['complete request text in the report', /\bput the complete request text \(title, priority, and body\) in your report\b/u],
        ['for the caller or the user', 'for the caller or the user to file in the sdlc repository'],
      ];
      for (const [name, statement] of statements) {
        const found = typeof statement === 'string' ? rule.includes(statement) : statement.test(rule);
        if (!found) problems.push(`${agent.file}: ${name}`);
      }
      if (rule.includes('sdlc work-item new')) problems.push(`${agent.file}: names sdlc work-item new`);
    }
    expect(problems).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-DISPATCHER-RELAYS-REQUESTS
  it('WI-0141-10000000_TC-DISPATCHER-RELAYS-REQUESTS has the dispatcher give the user every sdlc request text in full', async () => {
    const dispatcher = (await loadAgents()).find((agent) => agent.file === 'sdlc-claude-entry.md');
    expect(dispatcher && guardRole(dispatcher), 'dispatcher guard role').toBe('dispatcher');
    const body = flat(dispatcher?.body ?? '');
    // WI-0232: the dispatcher writes its own requests as drafts, and relays no request text.
    expect(body, 'no relay rule').not.toMatch(/\brequest texts?\b/iu);
    expect(dispatcher && sdlcFilingSection(dispatcher), 'its own requests are drafts').toContain('write the draft with the Write tool as a new file `<draftDirectory>/<key>.md`');
    expect(markdownSection(dispatcher?.body ?? '', '## Dispatch cycle'), 'one-line outcome').toContain('c. Report its outcome in one line; then run a cycle.');
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-NO-BARE-SDLC-FILING
  it('WI-0141-10000000_TC-NO-BARE-SDLC-FILING has no definition instruct filing an sdlc defect with a bare sdlc work-item new', async () => {
    // WI-0232: no definition names `sdlc work-item new`, in any form; only the request filer files requests.
    const offenders: string[] = [];
    for (const agent of await loadAgents()) {
      const body = flat(agent.body);
      for (const match of body.matchAll(/sdlc work-item new/gu)) offenders.push(`${agent.file}: ${body.slice(Math.max(0, match.index - 60), match.index + 20)}`);
    }
    expect(offenders).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0232-10000000_TC-DEFINITIONS-WRITE-DRAFTS
  it('WI-0232-10000000_TC-DEFINITIONS-WRITE-DRAFTS has every agent definition with the Write tool queue requests as drafts, and none file with sdlc work-item new', async () => {
    const agents = await loadAgents();
    const writers = agents.filter((agent) => /(?:^|,)\s*Write\s*(?:,|$)/u.test(String(agent.frontmatter.tools)));
    expect(writers.map((agent) => agent.file).sort(), 'definitions with the Write tool').toEqual([
      'sdlc-claude-entry.md', 'sdlc-implementer.md', 'sdlc-integrator.md', 'sdlc-planner.md', 'sdlc-rebaser.md', 'sdlc-reviewer.md',
      'sdlc-scope-request-reviewer.md', 'sdlc-stability-improver.md', 'sdlc-steward.md', 'sdlc-strategy-reviewer.md', 'sdlc-work-item-scorer.md',
    ]);
    const problems: string[] = [];
    for (const agent of writers) {
      const rule = sdlcFilingSection(agent);
      if (rule === '') {
        problems.push(`${agent.file}: no sdlc request section with the filing-target command`);
        continue;
      }
      const statements = [
        'write the draft with the Write tool as a new file `<draftDirectory>/<key>.md`',
        '`title`', '`priority`', '`requestedBy`', '`fromRepository`', '`key`',
        '"Observed need"', '"Required behavior"', '"Scope limits"',
        'cites the repository and work item where the problem was observed',
      ];
      for (const statement of statements) if (!rule.includes(statement)) problems.push(`${agent.file}: ${statement}`);
    }
    for (const agent of agents) if (flat(agent.body).includes('sdlc work-item new')) problems.push(`${agent.file}: names sdlc work-item new`);
    expect(problems).toEqual([]);

    const findings = markdownSection(await agentBody('sdlc-reviewer.md'), '## Findings and priority');
    expect(findings, 'a lesser finding is a draft of the reviewed repository').toMatch(/\bwrite it as a draft in `requires-approval\/` of the main checkout of the repository you review\b/u);
    expect(findings, 'not in the sdlc repository').not.toContain('$SDLC_REPO');
    expect(flat(await agentBody('sdlc-claude-entry.md')), 'the dispatcher relays no request text').not.toMatch(/request texts?\b/iu);
    const integrator = await integratorBody();
    expect(flat(integrator.slice(0, integrator.indexOf('\n## '))), 'the integrator\'s opening names the request filer').toMatch(/apart from the request filer \(`sdlc-request-filer\.mjs`\)/u);
    const advisor = agents.find((agent) => agent.file === 'sdlc-advisor.md');
    expect(advisor, 'advisor definition').toBeDefined();
    expect(writers, 'the advisor has no Write tool').not.toContain(advisor);
    expect(flat(advisor?.body ?? ''), 'the advisor reports the request text').toContain('put the complete request text (title, priority, and body) in your report');
  });

  // SDLC-TEST-CASE: WI-0232-10000000_TC-DISPATCHER-APPROVAL-LOOP
  it('WI-0232-10000000_TC-DISPATCHER-APPROVAL-LOOP has the dispatcher start the filer, report the draft count, show drafts on request, ask about each draft, act only on the answer, and not count a lock wait as a failed precondition', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const start = markdownSection(body, '## Start');
    expect(start, 'the dispatch watcher Monitor').toContain('Start a Monitor on `node SCRIPTS/sdlc-dispatch-watch.mjs`');
    expect(start, 'the filer Monitor').toContain('Start a second Monitor on `node SCRIPTS/sdlc-request-filer.mjs`');
    const report = markdownSection(body, '## Report');
    expect(report, 'the draft count after every cycle').toMatch(/After each cycle:[^.]*`counts\.requires-approval`/u);
    const ask = markdownSection(body, '## Ask the user');
    expect(ask, 'asks about each draft').toContain('Never open a blocking question (AskUserQuestion) for a draft, a new draft or an edit draft');
    expect(ask, 'shows the full text on request').toContain('When the user asks to see a draft, show its full text: the file at its `path`.');
    expect(ask, 'approve on the answer').toContain('a draft the user approved: `request approve <key>`');
    expect(ask, 'reject on the answer').toContain('a draft the user rejected: `request reject <key> --reason <the user\'s reason>`');
    expect(ask, 'only on the answer').toContain('Run `request approve` and `request reject` only to carry out the user\'s answer');
    const cycle = markdownSection(body, '## Dispatch cycle');
    expect(cycle, 'a lock wait is not a failed precondition').toContain('An integrator that reports that it is waiting for the main-checkout lock has not stopped on a failed precondition');
  });

  // SDLC-TEST-CASE: WI-0241-10000000_TC-DISPATCHER-PLANNING-WAIT
  it('WI-0241-10000000_TC-DISPATCHER-PLANNING-WAIT has rule 4 say that a planner that reports a recorded planning wait has not stopped on a failed precondition, after the integrator exception', async () => {
    const rule = dispatchCycleRule4(await agentBody('sdlc-claude-entry.md'));
    const integrator = 'An integrator that reports that it is waiting for the main-checkout lock has not stopped on a failed precondition: do not count it; the classification offers the item again once the lock is free.';
    const planner = 'A planner that reports a recorded planning wait (`wait-planning`) has not stopped on a failed precondition: do not count it; the classification offers the item again once the plans it waits for land.';
    expect(rule, 'the planning wait is not a failed precondition').toContain(planner);
    expect(rule.indexOf(planner), 'after the integrator exception').toBeGreaterThanOrEqual(rule.indexOf(integrator) + integrator.length);
  });

  // SDLC-TEST-CASE: WI-0241-10000000_TC-DISPATCHER-RULE-4-UNCHANGED
  it('WI-0241-10000000_TC-DISPATCHER-RULE-4-UNCHANGED keeps the flag-after-two-stops sentence and the integrator exceptions in rule 4 and exempts exactly three stops', async () => {
    const rule = dispatchCycleRule4(await agentBody('sdlc-claude-entry.md'));
    expect(rule, 'still begins with the flag-after-two-stops sentence').toMatch(/^4\. If an agent stops on a failed precondition twice for the same work item and stage, do not start it a third time: flag the item/u);
    expect(rule, 'keeps the integrator exception').toContain('An integrator that reports that it is waiting for the main-checkout lock has not stopped on a failed precondition: do not count it; the classification offers the item again once the lock is free.');
    expect(rule, 'keeps the merge-train exception').toContain('An integrator that reports that the merge train holds the integrator lock has not stopped on a failed precondition either: do not count it; the classification offers the item again once the train has released the lock.');
    expect(rule.split('has not stopped on a failed precondition').length - 1, 'the integrator (lock wait and merge train) and the planner are the only exceptions').toBe(3);
  });

  // SDLC-TEST-CASE: WI-0232-10000000_TC-INTEGRATOR-LOCK-WAIT
  it('WI-0232-10000000_TC-INTEGRATOR-LOCK-WAIT has the integrator report a main-checkout lock still held after its waits as waiting, not as a failed precondition', async () => {
    const preconditions = definitionSection(await integratorBody(), 'Common preconditions (stop and report if one fails)');
    const bullets = sectionBullets(preconditions);
    expect(bullets[0], 'the first precondition keeps its text').toBe(flat(
      'The main checkout is on the primary branch with no staged changes and no modified tracked files. Untracked files that belong to other agents are allowed and must never be touched. `git merge` refuses safely if it would overwrite an untracked file; if it does, stop and report. Never switch the main checkout\'s branch.',
    ));
    const lock = bullets.find((bullet) => bullet.startsWith('The main-checkout lock is free')) ?? '';
    expect(lock, 'waits as before').toContain('wait 20 seconds and look again, up to 10 times.');
    expect(lock, 'a lock still held is not a failed precondition').toContain('A main-checkout lock still held after these waits is not a failed precondition: release the integrator lock (`STATE unlock --name integrator --target <primary branch> --owner sdlc-integrator --work-item <ID>`), report that you are waiting for the main-checkout lock, and flag nothing.');
  });

  // SDLC-TEST-CASE: WI-0170-10000000_TC-STEWARD-HOME-DEFINITION
  it('WI-0170-10000000_TC-STEWARD-HOME-DEFINITION tells the steward that its review state is in ~/.sdlc/steward/state.json, written only by steward-reviewed, and that only the process review is committed', async () => {
    const body = await agentBody('sdlc-steward.md');
    const evidence = markdownSection(body, '## Evidence (read it; never assume)');
    expect(evidence, 'evidence since the last review recorded in the home file').toContain(flat('Gather evidence since the last review recorded in `<sdlc home>/steward/state.json`'));
    const record = markdownSection(body, '## Record');
    expect(record, 'runs steward-reviewed for the repository in the prompt').toContain('`STATE steward-reviewed --repository <the repository in your prompt> --work-item <ID>');
    expect(record, 'the script records reviewedAt in the home file').toContain(flat('The script also records `reviewedAt`, the time of this review, in `<sdlc home>/steward/state.json`'));
    expect(record, 'the steward never edits the home file').toContain(flat('You never edit that file:'));
    expect(record, 'commits the process review in the sdlc repository').toContain(flat('commit the process review in the sdlc repository.'));
    expect(body, 'no reference to the removed state.json').not.toContain('.docs/process-reviews/state.json');
  });

  // SDLC-TEST-CASE: WI-0109-10000000_TC-REVIEWER-OMITS-REPRODUCIBILITY
  it('WI-0109-10000000_TC-REVIEWER-OMITS-REPRODUCIBILITY tells the reviewer not to write reproducibility in the review result', async () => {
    const record = definitionSection(await agentBody('sdlc-reviewer.md'), 'Decide and record');
    expect(record, 'Decide and record section').not.toBe('');
    // Only a sentence that names `reproducibility` counts, and its negation must govern the writing, so a
    // clause such as "the schema does not require it" cannot satisfy the rule on its own.
    const sentences = record.split(/(?<=\.)\s+(?=[A-Z-])/u).filter((sentence) => sentence.includes('`reproducibility`'));
    expect(sentences, 'a sentence naming `reproducibility`').not.toEqual([]);
    expect(sentences.some((sentence) => /\b(?:do not|never)\s+(?:write|record|add)\b[^.;:]*`reproducibility`/iu.test(sentence)), sentences.join(' | ')).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0180-10000000_TC-REVIEWER-OMITS-TIMESTAMPS
  it('WI-0180-10000000_TC-REVIEWER-OMITS-TIMESTAMPS tells the reviewer not to write startedAt or finishedAt in the review result', async () => {
    const record = definitionSection(await agentBody('sdlc-reviewer.md'), 'Decide and record');
    expect(record, 'Decide and record section').not.toBe('');
    // Only a sentence that names both fields counts, and its negation must govern writing each of them.
    const sentences = record.split(/(?<=\.)\s+(?=[A-Z-])/u).filter((sentence) => sentence.includes('`startedAt`') && sentence.includes('`finishedAt`'));
    expect(sentences, 'a sentence naming `startedAt` and `finishedAt`').not.toEqual([]);
    const forbids = (sentence: string, field: string): boolean => new RegExp(`\\b(?:do not|never)\\s+(?:write|record|add)\\b[^.;:]*\`${field}\``, 'iu').test(sentence);
    expect(sentences.some((sentence) => forbids(sentence, 'startedAt') && forbids(sentence, 'finishedAt')), sentences.join(' | ')).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0197-10000000_TC-AGENT-GATES-NAME-COMMAND
  it('WI-0197-10000000_TC-AGENT-GATES-NAME-COMMAND The four context-worktree gates name STATE validate and no longer name sdlc work-item validate', async () => {
    const integrator = await integratorBody();
    const gates = {
      'sdlc-implementer.md Gates and commits': markdownSection(await agentBody('sdlc-implementer.md'), '## Gates and commits'),
      'sdlc-reviewer.md Review criteria': markdownSection(await agentBody('sdlc-reviewer.md'), '## Review criteria'),
      'sdlc-integrator.md stage integrate Gate': markdownSection(integrator, '### Gate (in the work item\'s worktree)'),
      'sdlc-scope-request-reviewer.md Approve': markdownSection(await agentBody('sdlc-scope-request-reviewer.md'), '## Approve'),
    };
    for (const [gate, section] of Object.entries(gates)) {
      expect(section, `${gate} section`).not.toBe('');
      expect(section, gate).toContain('`STATE validate --work-item <ID>`');
      expect(section, gate).not.toContain('sdlc work-item validate');
    }
    const planIntegrate = markdownSection(integrator, '## Stage `plan-integrate`');
    expect(planIntegrate, 'plan-integrate step 4 in the main checkout').toContain('4. `sdlc work-item validate --work-item <ID> --json` in the main checkout');
  });

  // SDLC-TEST-CASE: WI-0153-10000000_TC-PLANNER-FOREIGN-DEPENDENCY
  it('WI-0153-10000000_TC-PLANNER-FOREIGN-DEPENDENCY has the planner declare other repositories\' work items in the global form', async () => {
    // Only step 2 counts, so the rule cannot come from another step or section of the definition.
    const step = plannerDependencyStep(await agentBody('sdlc-planner.md'));
    expect(step, 'planner step 2').not.toBe('');
    expect(step, 'another registered repository').toMatch(/\bA dependency may name a work item in another registered repository\b/u);
    expect(step, 'global form').toContain('declare it in the global form `sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`');
    expect(step, 'never a bare ID').toMatch(/\bnever write a bare ID for another repository's work item\b/u);
  });

  // SDLC-TEST-CASE: WI-0153-10000000_TC-PLANNER-LOCAL-RULES-KEPT
  it('WI-0153-10000000_TC-PLANNER-LOCAL-RULES-KEPT keeps the planner\'s rules for dependencies within one repository', async () => {
    const step = plannerDependencyStep(await agentBody('sdlc-planner.md'));
    expect(step, 'planner step 2').not.toBe('');
    // The comparison sentence may name the repository; every other kept rule is pinned verbatim.
    expect(step, 'compares with every non-complete work item').toMatch(
      /\bCompare the request with every other work item that is not complete, on the primary branch(?: of (?:its own|this|the current) repository)?\./u,
    );
    expect(step, 'declares only needed dependencies').toContain("Declare `dependsOn` only where this item needs another item's behavior or artifacts to exist first.");
    expect(step, 'shared files are ordering notes').toContain('Files shared with another item are ordering notes, not dependencies.');
    expect(step, 'never derived').toContain('Never derive a dependency from identifiers, order, or prose alone.');
    expect(step, 'always written').toContain('Always write `dependsOn` in work-item.json, as `[]` when you checked and found none');
    expect(step, 'reasons recorded').toContain("Record the reason for each dependency, and each candidate you considered and rejected, in the commit's Decisions section.");
  });

  // SDLC-TEST-CASE: WI-0153-10000000_TC-IMPLEMENTER-OWN-REPOSITORY
  it('WI-0153-10000000_TC-IMPLEMENTER-OWN-REPOSITORY has the implementer require dependencies complete on the primary branch of their own repository', async () => {
    const preconditions = definitionSection(await agentBody('sdlc-implementer.md'), 'Preconditions (stop and report if one fails)');
    expect(preconditions, 'Preconditions section').not.toBe('');
    const rule = sectionBullets(preconditions).find((bullet) => bullet.includes('`dependsOn`')) ?? '';
    expect(rule, 'dependency precondition').toMatch(/\bevery work item in its `dependsOn` is `complete` on the primary branch of its own repository\./u);
  });

  // SDLC-TEST-CASE: WI-0153-10000000_TC-INTEGRATOR-OWN-REPOSITORY
  it('WI-0153-10000000_TC-INTEGRATOR-OWN-REPOSITORY has the integrator require dependencies complete on the primary branch of their own repository', async () => {
    // Only the preconditions of stage `integrate` count, not the common preconditions or another stage's.
    const body = await agentBody('sdlc-integrator.md');
    const start = body.indexOf('\n## Stage `integrate`');
    expect(start, 'stage `integrate` section').toBeGreaterThanOrEqual(0);
    const preconditions = markdownSection(body.slice(start + 1), '### Preconditions');
    expect(preconditions, 'stage `integrate` preconditions').not.toBe('');
    const rule = preconditions.split(/ - /u).map((bullet) => bullet.trim()).find((bullet) => bullet.includes('`dependsOn`')) ?? '';
    expect(rule, 'dependency precondition').toBe('Every work item in its `dependsOn` is `complete` on the primary branch of its own repository.');
  });

  // SDLC-TEST-CASE: WI-0108-10000000_TC-AGENT-DEFINITIONS
  it('WI-0108-10000000_TC-AGENT-DEFINITIONS has the implementer, reviewer and integrator run the gates, the full suite and comparison runs through STATE gate-run', async () => {
    const gateRun = '`STATE gate-run';
    const implementer = await agentBody('sdlc-implementer.md');
    const reviewer = await agentBody('sdlc-reviewer.md');
    const integrator = await agentBody('sdlc-integrator.md');

    // Each site is its own sentence, bullet or numbered step, so a mention elsewhere cannot satisfy it.
    const rework = /Keep the marker rules[^.]*\./u.exec(definitionSection(implementer, 'Rework (stage `rework`)'))?.[0] ?? '';
    expect(rework, 'implementer rework: rerun the gates').toContain(gateRun);
    const rebase = sectionBullets(definitionSection(implementer, 'Keeping the branch current')).find((bullet) => bullet.startsWith('Git hooks do not run while a rebase')) ?? '';
    expect(rebase, 'implementer rebase rule').toContain(gateRun);
    const gates = sectionBullets(definitionSection(implementer, 'Gates and commits')).find((bullet) => bullet.startsWith('After the final edit')) ?? '';
    expect(gates, 'implementer "Gates and commits"').toContain(gateRun);
    const scope = numberedStep(definitionSection(implementer, 'Scope requests'), '1. ');
    expect(scope, 'implementer scope-request step 1').toMatch(/run the gates through `STATE gate-run/u);

    const trace = definitionSection(reviewer, 'Trace gate');
    expect(numberedStep(trace, '1. '), 'reviewer trace-gate step 1').toMatch(/^1\. Run the full test suite yourself[^.]*`STATE gate-run/u);
    expect(numberedStep(trace, '3. '), 'reviewer trace-gate step 3: reproduced quality gates').toMatch(/which you reproduce for quality gates[^.]*`STATE gate-run/u);
    const criterion = sectionBullets(definitionSection(reviewer, 'Review criteria (each criterion in the review task, plus)')).find((bullet) => /^Every command that `STATE gates(?: --work-item <ID>)?` prints/u.test(bullet)) ?? '';
    expect(criterion, 'reviewer gates criterion').toContain(gateRun);

    const integrate = definitionSection(integrator, 'Stage `integrate`: merge a completed work item');
    expect(numberedStep(integrate, '2. '), 'integrator gate step 2').toMatch(/When the rebase has finished, run the full test suite through `STATE gate-run/u);
    expect(numberedStep(integrate, '4. '), 'integrator gate step 4').toMatch(/^4\. Run every command that `STATE gates(?: --work-item <ID>)?` prints[^.]*`STATE gate-run/u);
    expect(integrate, 'integrator suite run on the primary branch').toMatch(/Run the full test suite on the primary branch[^.]*`STATE gate-run/u);

    for (const [name, body] of [['implementer', implementer], ['reviewer', reviewer], ['integrator', integrator]] as const) {
      expect(flat(body), `${name}: comparison runs`).toMatch(/Repeated full-suite runs made for a comparison\b[^.]*go through `STATE gate-run` too\./u);
    }
  });

  // SDLC-TEST-CASE: WI-0124-10000000_TC-DISPATCHER-DEFINITION
  it('WI-0124-10000000_TC-DISPATCHER-DEFINITION has the dispatcher release ended-session claims at start without asking and report them in one line', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const steps = definitionSection(body, 'Start').split(/\n(?=\d+\. )/u).slice(1).map(flat);
    const release = steps.findIndex((step) => step.includes('`node SCRIPTS/sdlc-orchestrator-state.mjs release-ended`'));
    const monitor = steps.findIndex((step) => step.includes('Start a Monitor on `node SCRIPTS/sdlc-dispatch-watch.mjs`'));
    const cycle = steps.findIndex((step) => step.includes('Run one dispatch cycle now.'));
    expect(release, 'a Start step runs release-ended').toBeGreaterThanOrEqual(0);
    expect(monitor, 'the Monitor step comes after the release').toBeGreaterThan(release);
    expect(cycle, 'the first dispatch cycle comes after the release').toBeGreaterThan(release);
    expect(steps[release], 'the release step does not ask the user').toMatch(/\bDo not ask the user\b/u);
    expect(flat(definitionSection(body, 'Report')), 'the first cycle report names the released claims in one line').toMatch(
      /\bThe report of the first cycle also names, in one line, the claims `release-ended` released at the start, each with its work item, stage and agent\b/u,
    );
  });

  // SDLC-TEST-CASE: WI-0163-10000000_TC-PLANNER-REVIEWS-UNDECLARED
  it('WI-0163-10000000_TC-PLANNER-REVIEWS-UNDECLARED has the planner review request-only and recent work items for dependencies the request does not name', async () => {
    const step = plannerDependencyStep(await agentBody('sdlc-planner.md'));
    expect(step, 'planner step 2').not.toBe('');
    // The rule is a sentence of its own: the comparison sentence itself does not count.
    const rule = stepSentences(step)
      .filter((sentence) => !sentence.startsWith('Compare the request with every other work item that is not complete'))
      .find((sentence) => sentence.includes('request-only work items')) ?? '';
    expect(rule, 'review sentence').not.toBe('');
    expect(rule, 'the comparison').toMatch(/\bThis comparison includes\b/u);
    expect(rule, 'request-only work items').toMatch(/\bthe request-only work items\b/u);
    expect(rule, 'the most recently added work items').toMatch(/\bthe most recently added work items\b/u);
    expect(rule, 'needed work items the request does not name').toMatch(/\bthe work items this item needs whether or not its request names them\b/u);
  });

  // SDLC-TEST-CASE: WI-0163-10000000_TC-PLANNER-FLAGS-UNPLANNED-DEPENDENCY
  it('WI-0163-10000000_TC-PLANNER-FLAGS-UNPLANNED-DEPENDENCY has the planner declare nothing, commit no plan and record a planning wait (WI-0233) when a needed work item has no work-item.json', async () => {
    const step = plannerDependencyStep(await agentBody('sdlc-planner.md'));
    expect(step, 'planner step 2').not.toBe('');
    // The condition is matched up to `primary branch`, so the sentence may go on to name the dependency's repository.
    const rule = stepSentences(step).find((sentence) => /\bhas no work-item\.json on the primary branch\b/u.test(sentence)) ?? '';
    expect(rule, 'rule for a needed work item without work-item.json').toMatch(/^A work item this item needs that has no work-item\.json on the primary branch\b/u);
    expect(rule, 'not declared').toMatch(/\bdo not declare it in `dependsOn`/u);
    expect(rule, 'no plan written or committed').toMatch(/\bwrite and commit no plan\b/u);
    // WI-0233 replaces the flag with a planning wait naming the dependency.
    expect(rule, 'planning wait naming the dependency').toMatch(/`STATE wait-planning --work-item <ID> --on <ID>[^`]* --by sdlc-planner --reason "<[^>"]*\bdependency\b[^>"]*>"`/u);
    expect(rule, 'report').toMatch(/\breport it\b/u);
    expect(rule, 'stop').toMatch(/\band stop\.$/u);
  });

  // SDLC-TEST-CASE: WI-0163-10000000_TC-PLANNER-DEPENDENCY-RULES-KEPT
  it('WI-0163-10000000_TC-PLANNER-DEPENDENCY-RULES-KEPT keeps the planner\'s existing dependency rules beside the new ones', async () => {
    const step = plannerDependencyStep(await agentBody('sdlc-planner.md'));
    expect(step, 'planner step 2').not.toBe('');
    // The comparison is matched up to `not complete`, so it may go on to name a repository.
    expect(step, 'compares with every non-complete work item').toMatch(/\bCompare the request with every other work item that is not complete\b/u);
    expect(step, 'declares only needed dependencies').toContain("Declare `dependsOn` only where this item needs another item's behavior or artifacts to exist first.");
    expect(step, 'shared files are ordering notes').toContain('Files shared with another item are ordering notes, not dependencies.');
    expect(step, 'never derived').toContain('Never derive a dependency from identifiers, order, or prose alone.');
    expect(step, 'always written').toContain('Always write `dependsOn` in work-item.json, as `[]` when you checked and found none');
    expect(step, 'reasons recorded').toContain("Record the reason for each dependency, and each candidate you considered and rejected, in the commit's Decisions section.");
  });

  // SDLC-TEST-CASE: WI-0099-10000000_TC-DEFINITIONS-NAME-WORK-ITEM
  it('WI-0099-10000000_TC-DEFINITIONS-NAME-WORK-ITEM has the implementer, reviewer and integrator read the gates and the review-round limit for their work item', async () => {
    for (const file of ['sdlc-implementer.md', 'sdlc-reviewer.md', 'sdlc-integrator.md']) {
      // Definitions wrap inside code spans, so every read is matched on the flattened body.
      const reads = [...flat(await agentBody(file)).matchAll(/`STATE (?:gates|config)\b[^`]*`/gu)].map((match) => match[0]);
      const gates = reads.filter((read) => /^`STATE gates\b/u.test(read));
      const rounds = reads.filter((read) => /--key reviewRounds\b/u.test(read));
      expect(gates.length, `${file} reads the gates`).toBeGreaterThan(0);
      if (file === 'sdlc-reviewer.md') expect(rounds.length, `${file} reads the review-round limit`).toBeGreaterThan(0);
      for (const read of [...gates, ...rounds]) expect(read, `${file}: ${read}`).toContain('--work-item <ID>');
    }
  });

  // SDLC-TEST-CASE: WI-0121-10000000_TC-IMPLEMENTER-REPIN
  it('WI-0121-10000000_TC-IMPLEMENTER-REPIN has the implementer add no marker, test case, or rename for a re-pin', async () => {
    const markers = definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers');
    // The general rule is the first bullet; it names re-pins as an exception, as it names pinned-list entries.
    const general = sectionBullets(markers)[0] ?? '';
    expect(general, 'general rule names re-pins').toMatch(/^Apart from a pinned-list entry and a re-pin\b/u);
    expect(general, 'general rule kept').toContain('every test this work item adds or modifies carries exactly one');
    // The re-pin rule is its own bullet, so a clause of the pinned-list bullet cannot satisfy it.
    const rule = implementerRepinRule(markers);
    expect(rule, 're-pin rule').not.toBe('');
    expect(rule, 'what a re-pin is').toMatch(
      /^Re-pinning an existing test means changing only the expected values it asserts, because a requirement of this work item changes the behavior that test pins\b/u,
    );
    expect(rule, 'no marker and no test case').toMatch(/\bAdd no marker and no test case for it\b/u);
    expect(rule, 'renames nothing').toMatch(/\brename nothing\b/u);
    expect(rule, 'keeps markers and title, also when there is none').toMatch(
      /\bleave that test's markers and title as they are, whether they name another work item or the test has none\b/u,
    );
    expect(rule, 'own test case proves the change').toMatch(
      /\ba test case of this work item's strategy, on a test that carries that case's marker, proves the changed behavior\b/u,
    );
  });

  // SDLC-TEST-CASE: WI-0121-10000000_TC-REPIN-BOUNDARY
  it('WI-0121-10000000_TC-REPIN-BOUNDARY sends any other change to a re-pinned test to the one-marker rule', async () => {
    const implementer = implementerRepinRule(definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers'));
    const reviewer = reviewerRepinRule(definitionSection(await agentBody('sdlc-reviewer.md'), 'Trace gate'));
    const skill = skillRepinRule(await skillSection6());
    // Each phrase names a re-pinned test, so the pinned-list sentences about "that test" cannot satisfy it.
    expect(implementer, 'implementer').toMatch(/\bAny other change to a re-pinned test is a modification under the general one-marker rule\b/u);
    expect(reviewer, 'reviewer').toMatch(/\bAny other change to a re-pinned test is a modification\./u);
    expect(skill, 'SKILL.md').toMatch(
      /\bAny other change to a re-pinned test is a modification: the test needs a marker of a test case of the changing work item\b/u,
    );
  });

  // SDLC-TEST-CASE: WI-0121-10000000_TC-REVIEWER-REPIN
  it('WI-0121-10000000_TC-REVIEWER-REPIN has the reviewer trace gate accept an unmarked re-pin and still require other markers', async () => {
    const gate = definitionSection(await agentBody('sdlc-reviewer.md'), 'Trace gate');
    // The rule's own span: from its opening phrase to the kept sentence for every other test.
    const rule = reviewerRepinRule(gate);
    expect(rule, 're-pin rule').not.toBe('');
    expect(rule, 'what a re-pin is').toMatch(
      /^Re-pinning an existing test, which changes only its expected values because a requirement of this work item changes the behavior it pins,/u,
    );
    expect(rule, 'no marker and no test case').toMatch(/\bneeds no marker and no test case\b/u);
    expect(rule, 'keeps markers and title, also when there is none').toMatch(
      /\bthat test keeps its markers and title whether they name another work item or it has none\b/u,
    );
    expect(rule, 'own passing test case').toMatch(/\bthe changed behavior must have a passing test case of this work item\b/u);
    expect(gate, 'every other test is marked').toMatch(/Every other test the diff adds or modifies is marked\./u);
  });

  // SDLC-TEST-CASE: WI-0121-10000000_TC-SKILL-REPIN
  it('WI-0121-10000000_TC-SKILL-REPIN has SKILL.md section 6 state the re-pin rule, its planning, and its fit with the pre-commit hook', async () => {
    const section = await skillSection6();
    expect(section, 'section 6').not.toBe('');
    const rule = skillRepinRule(section);
    expect(rule, 're-pin rule').not.toBe('');
    expect(rule, 'what a re-pin is').toMatch(
      /^Re-pinning an existing test means changing only the expected values it asserts, because a requirement of the changing work item changes the behavior that test pins\b/u,
    );
    expect(rule, 'no marker, no test case, no rename').toMatch(/\bA re-pin adds no marker and no test case, and renames nothing\./u);
    expect(rule, 'keeps markers and title, also when there is none').toMatch(
      /\bThe test keeps its markers and title as they are, whether they name another work item or the test has none\./u,
    );
    expect(rule, 'own test case proves the change').toMatch(
      /\bThe changed behavior is proven by a test case of the changing work item, on a test that carries that case's marker\./u,
    );
    expect(rule, 'strategy plans no test case').toMatch(/\bThe test strategy plans no test case for a re-pin\b/u);
    expect(rule, 'implementation task owns the files').toMatch(/\bthe implementation task owns the re-pinned test files\b/u);
    expect(rule, 'no marker moves').toMatch(/\bA re-pin adds, removes, and moves no marker\b/u);
    expect(rule, 'one marker per test case, one test case per marker').toMatch(/\beach test case keeps one marker and each marker names one test case\b/u);
  });

  // SDLC-TEST-CASE: WI-0121-10000000_TC-PLANNER-REPIN
  it('WI-0121-10000000_TC-PLANNER-REPIN has the planner plan no test case and no marker for a re-pin', async () => {
    const steps = definitionSection(await agentBody('sdlc-planner.md'), '3. Plan').split('\n');
    // Step by step, so the pinned-list sentences of steps 4 and 5 cannot stand in for the re-pin rule.
    const strategy = steps.find((line) => line.startsWith('4. ')) ?? '';
    const implementation = steps.find((line) => line.startsWith('5. ')) ?? '';
    expect(strategy, 'step 4: no test case for a re-pin').toMatch(
      /\bPlan no test case for re-pinning an existing test, that is, for changing only the expected values of a test whose pinned behavior this work item changes\b/u,
    );
    expect(strategy, 'step 4: own test case proves the change').toMatch(/\ba test case of this work item proves the changed behavior\b/u);
    expect(implementation, 'step 5: owns the re-pinned files').toMatch(/\bthe implementation task owns every existing test file it re-pins\b/u);
    expect(implementation, 'step 5: no marker for a re-pinned test').toMatch(/\bits steps require no marker for a re-pinned test\b/u);
  });

  // SDLC-TEST-CASE: WI-0130-10000000_TC-COMMITTED-RECORD-STOPS
  it('WI-0130-10000000_TC-COMMITTED-RECORD-STOPS stops the strategy reviewer for an existing record only when it is committed', async () => {
    const preconditions = definitionSection(await agentBody('sdlc-strategy-reviewer.md'), 'Preconditions (stop and report if one fails)');
    expect(preconditions, 'Preconditions section').not.toBe('');
    expect(preconditions, 'the old precondition').not.toContain('does not exist yet');
    // The stop condition is the one bullet about a committed record of the round, not the rule for an uncommitted one.
    const stops = sectionBullets(preconditions).filter((bullet) => /\bcommitted record of round <n>/u.test(bullet) && !/\bnot committed\b/u.test(bullet));
    expect(stops, 'one precondition naming a committed record of round <n>').toHaveLength(1);
    expect(stops[0], 'reads the committed tree of the planning branch').toContain('`git ls-tree --name-only <ID>-planning -- .docs/work-items/<ID>/strategy-review/round-<n>.json`');
    expect(stops[0], 'a committed record on the planning branch ends the round').toMatch(/A committed record of round <n> on the planning branch means the round is done/u);
    expect(stops[0], 'only a committed record stops the reviewer').toMatch(/it is the only existing record that stops you\./u);
  });

  // SDLC-TEST-CASE: WI-0130-10000000_TC-UNCOMMITTED-RECORD-REPLACED
  it('WI-0130-10000000_TC-UNCOMMITTED-RECORD-REPLACED has the strategy reviewer replace and commit an uncommitted record without using it', async () => {
    const preconditions = definitionSection(await agentBody('sdlc-strategy-reviewer.md'), 'Preconditions (stop and report if one fails)');
    const rules = sectionBullets(preconditions).filter((bullet) => /`round-<n>\.json` in the planning worktree that is not committed/u.test(bullet));
    expect(rules, 'one rule for an uncommitted round-<n>.json').toHaveLength(1);
    const rule = rules[0];
    expect(rule, 'not a failed precondition').toMatch(/\bis not a failed precondition\b/u);
    expect(rule, 'the user is not asked').toMatch(/\byou do not ask the user about it\b/u);
    expect(rule, 'its own review').toMatch(/\bDo your own review\b/u);
    expect(rule, 'replaces the file with its own record and commits it').toMatch(/\breplace that file with your own record and commit it\b/u);
    expect(rule, 'never its record or evidence').toMatch(/\bNever use the uncommitted file as your record or as evidence\b/u);
  });

  // SDLC-TEST-CASE: WI-0130-10000000_TC-BLOCKED-COMMIT-REPORT
  it('WI-0130-10000000_TC-BLOCKED-COMMIT-REPORT has a strategy reviewer whose commit is blocked report the uncommitted record and why', async () => {
    const report = definitionSection(await agentBody('sdlc-strategy-reviewer.md'), 'Report');
    expect(report, 'Report section').not.toBe('');
    const sentences = report.split(/(?<=\.)\s+(?=[A-Z])/u).filter((sentence) => /\bcommit is blocked\b/u.test(sentence));
    expect(sentences, 'one sentence about a blocked commit').toHaveLength(1);
    expect(sentences[0], 'the record is in the worktree and not committed').toMatch(/\byour record is in the worktree and not committed\b/u);
    expect(sentences[0], 'and why').toMatch(/\bwhy the commit was blocked\b/u);
  });

  // SDLC-TEST-CASE: WI-0131-10000000_TC-INTEGRATOR-USER-DECISION
  it('WI-0131-10000000_TC-INTEGRATOR-USER-DECISION has the integrator complete, gate and merge a work item with a user decision as the request requires', async () => {
    const integrate = markdownSection(await integratorBody(), '## Stage `integrate`');
    expect(integrate, 'stage integrate section').not.toBe('');
    expect(integrate, 'names the prompt line').toContain('`User decision:`');
    expect(integrate, 'one completion commit on the context branch').toMatch(/one commit on the context branch that sets only the `status` of `?work-item\.json`? to `complete`/u);
    expect(integrate, 'no task record changes').toMatch(/changes? no task record, the review record included/u);
    expect(integrate, 'rebase, conflict and re-review steps and every gate stay').toMatch(/rebase, conflict and re-review steps and every gate[^.]*stay as for any work item/u);
    expect(integrate, 'trace gate').toMatch(/`sdlc work-item trace --work-item <ID>` must exit 0 before the merge[^.]*otherwise[^.]*do not merge[^.]*flag the item/u);
    expect(integrate, 'merge paragraph before the trailer').toMatch(/a `User decision:` paragraph after the subject and before the trailer/u);
    expect(integrate, 'merge paragraph names the decision').toMatch(/the user decided to merge the work item as it is/u);
    for (const part of ['the review record', 'the reason', 'every finding still open in that record by id']) {
      expect(integrate, `merge paragraph names ${part}`).toContain(part);
    }
  });

  // SDLC-TEST-CASE: WI-0131-10000000_TC-DISPATCHER-MERGE-AS-IS
  it('WI-0131-10000000_TC-DISPATCHER-MERGE-AS-IS has the dispatcher run merge-as-is only to carry out the user\'s answer', async () => {
    const section = markdownSection(await agentBody('sdlc-claude-entry.md'), '## Ask the user');
    const carryOut = /Carry out the user's answer with the state script, and only with it:(.*?)Anything the answer requires beyond these/u.exec(section)?.[1] ?? '';
    expect(carryOut, 'the list of commands that carry out an answer').not.toBe('');
    expect(carryOut).toContain('`merge-as-is');
    expect(carryOut, 'only on the user\'s answer').toMatch(/only to carry out an answer the user gave to merge (?:that|the) work item as it is/u);
    expect(carryOut, 'only when the reason names it').toMatch(/`needs-user` reason names `merge-as-is`/u);
    expect(carryOut, 'with the user\'s reason').toContain('the user\'s reason');
    expect(carryOut, 'never on its own judgment').toMatch(/never on your own judgment/u);
  });

  // SDLC-TEST-CASE: WI-0131-10000000_TC-SKILL-MERGE-RULE
  it('WI-0131-10000000_TC-SKILL-MERGE-RULE has the SKILL.md merge rule name the user decision as the one replacement for an accepting review', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const paragraph = skill.split(/\n\s*\n/u).map(flat).find((text) => text.startsWith('Merge only after the implementation, review, and validation gates pass.')) ?? '';
    expect(paragraph, 'the merge rule paragraph').not.toBe('');
    expect(paragraph, 'the exception').toMatch(/a work item whose last allowed review round requested changes may be merged on the user's recorded `merge-as-is` decision instead of an accepting review/u);
    expect(paragraph, 'every other gate').toMatch(/every other gate still applies/u);
  });

  // SDLC-TEST-CASE: WI-0144-10000000_TC-DISPATCHER-ANSWERS
  it('WI-0144-10000000_TC-DISPATCHER-ANSWERS names the primary-gates rerun and admission among the answers the dispatcher carries out for a primary-gates-failed question', async () => {
    const section = definitionSection(await agentBody('sdlc-claude-entry.md'), 'Ask the user (AskUserQuestion), never decide');
    const start = section.indexOf("Carry out the user's answer with the state script, and only with it:");
    const end = section.indexOf('Anything the answer requires beyond these', start);
    expect(start, 'the answer list').toBeGreaterThanOrEqual(0);
    expect(end, 'the sentence that ends the answer list').toBeGreaterThan(start);
    // Only the list counts: a command named elsewhere in the definition is not an answer the dispatcher carries out.
    const answers = section.slice(start, end).split('\n').filter((line) => line.startsWith('- '));
    const rerun = answers.filter((line) => line.includes('`primary-gates-rerun'));
    expect(rerun, 'one rerun answer').toHaveLength(1);
    expect(rerun[0]).toContain('`primary-gates-failed`');
    expect(rerun[0]).toMatch(/\bthe gates again on the same primary tip\b/u);
    const admit = answers.filter((line) => line.includes('`primary-gates-admit --work-item <ID>'));
    expect(admit, 'one admission answer').toHaveLength(1);
    expect(admit[0]).toContain('`primary-gates-failed`');
    expect(admit[0]).toMatch(/\bfixes the failing gate\b/u);
    expect(admit[0]).toMatch(/\bbe integrated\b/u);
    expect(section.slice(end), 'anything beyond the list stays the user\'s to do').toMatch(/^Anything the answer requires beyond these \([^)]*\) is the user's to do\b/u);
  });

  // SDLC-TEST-CASE: WI-0110-10000000_TC-DEFINITION-WIRED
  it('WI-0110-10000000_TC-DEFINITION-WIRED wires the sdlc-stability-improver definition to its guard role and lets the dispatcher start it', async () => {
    const agents = await loadAgents();
    const improver = agents.find((agent) => agent.file === 'sdlc-stability-improver.md');
    expect(improver?.frontmatter.name, 'definition name').toBe('sdlc-stability-improver');
    const hooks = improver?.frontmatter.hooks as { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> } | undefined;
    expect(hooks?.PreToolUse, 'one PreToolUse hook').toHaveLength(1);
    expect(hooks?.PreToolUse?.[0].hooks[0].command, 'guard command').toMatch(/\/hooks\/sdlc-agent-guard\.mjs" stability-improver --agent sdlc-stability-improver$/u);
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    expect(ROLES, 'guard roles').toContain('stability-improver');
    const entry = agents.find((agent) => agent.file === 'sdlc-claude-entry.md');
    const agentList = /\bAgent\(([^)]*)\)/u.exec(String(entry?.frontmatter.tools))?.[1] ?? '';
    expect(agentList.split(',').map((name) => name.trim()), 'dispatcher Agent list').toContain('sdlc-stability-improver');
  });

  // SDLC-TEST-CASE: WI-0110-10000000_TC-DEFINITION-EVIDENCE
  it('WI-0110-10000000_TC-DEFINITION-EVIDENCE has the stability improver read the agent logs and the work items\' records, and names what to look for', async () => {
    const body = await agentBody('sdlc-stability-improver.md');
    const evidence = definitionSection(body, 'Evidence');
    expect(evidence, 'evidence section').not.toBe('');
    expect(evidence, 'event log').toContain('`<git-common-dir>/sdlc-orchestrator/events.jsonl`');
    expect(evidence, 'transcripts').toContain('`~/.claude/projects/`');
    expect(evidence, 'records and commits').toMatch(/the records and commits of the work items named in your prompt/iu);
    const lookFor = sectionBullets(definitionSection(body, 'What to look for'));
    const bullet = (pattern: RegExp) => lookFor.filter((entry) => pattern.test(entry));
    // One bullet each, so removing any one of the four fails the test.
    expect(bullet(/^What slowed the agents down\b/u), 'slowed down').toHaveLength(1);
    expect(bullet(/^What caused rework\b/u), 'rework').toHaveLength(1);
    expect(bullet(/^Work that was performed but was not needed to keep the quality standard\b/u), 'unneeded work').toHaveLength(1);
    expect(bullet(/^Every needs-user occurrence\b/u), 'needs-user').toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0110-10000000_TC-DEFINITION-NEEDS-USER
  it('WI-0110-10000000_TC-DEFINITION-NEEDS-USER has the stability improver classify every needs-user occurrence and never propose removing a stop that needs a human', async () => {
    const section = definitionSection(await agentBody('sdlc-stability-improver.md'), 'Needs-user occurrences');
    expect(section, 'needs-user section').not.toBe('');
    expect(section, 'human-input category').toMatch(/\*\*Needed a human operator's input\*\*/u);
    const processCaused = /\*\*Caused by the process\*\*[^*]*/u.exec(section)?.[0] ?? '';
    expect(processCaused, 'process-caused category').not.toBe('');
    expect(processCaused, 'process inefficiency').toContain('a process inefficiency');
    expect(processCaused, 'out-of-band processing').toContain('out-of-band processing');
    expect(section, 'never remove a needed stop').toMatch(/You never propose removing a needs-user stop that needs a human operator's input\./u);
  });

  // SDLC-TEST-CASE: WI-0110-10000000_TC-DEFINITION-REMEDIES
  it('WI-0110-10000000_TC-DEFINITION-REMEDIES has the stability improver prefer deterministic remedies and queue each as a request draft', async () => {
    const section = definitionSection(await agentBody('sdlc-stability-improver.md'), 'Remedies');
    expect(section, 'remedies section').not.toBe('');
    expect(section, 'category per issue').toMatch(/Give each process-caused issue a category/u);
    for (const process of ['agent guard', 'Git hook', 'sdlc command', 'schema', 'orchestrator script', 'dispatch classification']) {
      expect(section, process).toContain(process);
    }
    expect(section, 'preferred over refining definitions').toMatch(/Prefer a change to a deterministic process over refining agent definitions/u);
    expect(section, 'agent-definition change last, with the reason').toMatch(/Propose an agent-definition change only when no deterministic change is possible, and say why/u);
    // WI-0232: a remedy is a request draft the user approves, never a request the agent files itself.
    expect(section, 'one draft per change for the sdlc repository').toMatch(/Queue each proposed change as one request draft for the sdlc repository/u);
    expect(section, 'the draft in the draft directory').toContain('write the draft with the Write tool as a new file `<draftDirectory>/<key>.md`');
    expect(section, 'never files').toContain('You never file requests yourself');
    expect(section, 'no filing command').not.toContain('work-item new --');
    expect(section, 'observed evidence').toMatch(/cite the observed evidence/u);
    expect(section, 'duplicate check first').toContain('First check for a duplicate, as `STATE filing-target` says for its mode: in mode `source` the list and the requests of the sdlc repository, in mode `proposal-only` the drafts already in `draftDirectory`');
    expect(section, 'changes no file itself').toMatch(/You change no file yourself/u);
  });

  // SDLC-TEST-CASE: WI-0110-10000000_TC-DEFINITION-RECORDS-REVIEW
  it('WI-0110-10000000_TC-DEFINITION-RECORDS-REVIEW has the stability improver record the reviewed work items with the state script when it finishes', async () => {
    const section = definitionSection(await agentBody('sdlc-stability-improver.md'), 'Record the review');
    expect(section, 'record section').not.toBe('');
    expect(section).toMatch(/When your review is finished, run `STATE stability-reviewed --covered <ids>`, where <ids> are the work items of the `Completed since the last review` line of your prompt, comma-separated/u);
  });

  // SDLC-TEST-CASE: WI-0190-10000000_TC-IMPLEMENTER-OTHER-MARKER
  it('WI-0190-10000000_TC-IMPLEMENTER-OTHER-MARKER has the implementer add no marker or rename to a test that carries another work item\'s marker', async () => {
    const markers = definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers');
    // The general rule is the first bullet; it names the case as an exception, beside pinned-list entries and re-pins.
    const general = sectionBullets(markers)[0] ?? '';
    expect(general, 'general rule names the case').toMatch(
      /^Apart from a pinned-list entry and a re-pin \(next two rules\) and a change to an existing test that carries another work item's marker \([^)]*\), every test this work item adds or modifies carries exactly one\b/u,
    );
    // The rule is its own bullet, so a clause of the pinned-list or re-pin bullet cannot satisfy it.
    const rule = implementerOtherMarkerRule(markers);
    expect(rule, 'other-marker rule').not.toBe('');
    expect(rule, 'scope: another work item\'s marker, beyond a re-pin or a pinned-list entry').toMatch(
      /^A change to an existing test that carries another work item's marker and is more than a re-pin or a pinned-list entry \(for example adding or removing an assertion\)/u,
    );
    expect(rule, 'no marker and no rename').toMatch(/\bAdd no marker of this work item to that test and rename nothing\b/u);
    expect(rule, 'keeps its marker and title').toMatch(/\bthe test keeps its marker and title\b/u);
    expect(rule, 'separate test with this work item\'s marker').toMatch(
      /\bProve this work item's behavior with a separate test of its own that carries the marker of one of its test cases\b/u,
    );
  });

  // SDLC-TEST-CASE: WI-0190-10000000_TC-OTHER-MARKER-BOUNDARY
  it('WI-0190-10000000_TC-OTHER-MARKER-BOUNDARY keeps the changing work item\'s assertions out of a test that carries another work item\'s marker', async () => {
    const rules: Record<string, string> = {
      implementer: implementerOtherMarkerRule(definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers')),
      reviewer: reviewerOtherMarkerRule(definitionSection(await agentBody('sdlc-reviewer.md'), 'Trace gate')),
      'SKILL.md': skillOtherMarkerRule(await skillSection6()),
    };
    // Each rule's own span, so the re-pin rule's sentences cannot satisfy it.
    for (const [document, rule] of Object.entries(rules)) {
      expect(rule, `${document}: other-marker rule`).not.toBe('');
      expect(rule, `${document}: assertions go into its own test`).toMatch(
        /\b(?:This|The changing) work item's assertions go into its own test, never into the test that carries the other work item's marker\b/u,
      );
      expect(rule, `${document}: that test changes only where its pinned behavior changes`).toMatch(
        /\bthat test changes only where a requirement of (?:this|the changing) work item changes the behavior it pins\b/u,
      );
    }
  });

  // SDLC-TEST-CASE: WI-0190-10000000_TC-REVIEWER-OTHER-MARKER
  it('WI-0190-10000000_TC-REVIEWER-OTHER-MARKER has the reviewer trace gate accept a test that keeps another work item\'s marker and still require other markers', async () => {
    const gate = definitionSection(await agentBody('sdlc-reviewer.md'), 'Trace gate');
    // The rule's own span: from its opening phrase to the kept sentence for every other test.
    const rule = reviewerOtherMarkerRule(gate);
    expect(rule, 'other-marker rule').not.toBe('');
    expect(rule, 'scope: another work item\'s marker, beyond a re-pin or a pinned-list entry').toMatch(
      /^A change to an existing test that carries another work item's marker, beyond a re-pin or a pinned-list entry\b/u,
    );
    expect(rule, 'no marker of this work item').toMatch(/\bneeds no marker of this work item on that test\b/u);
    expect(rule, 'leaves its marker and title').toMatch(/\bleaves its marker and title as they are\b/u);
    expect(rule, 'passing test case on a separate marked test').toMatch(
      /\bthe behavior behind the change must have a passing test case of this work item on a separate test that carries that case's marker\b/u,
    );
    expect(gate, 'every other test is marked').toMatch(/Every other test the diff adds or modifies is marked\./u);
  });

  // SDLC-TEST-CASE: WI-0190-10000000_TC-SKILL-OTHER-MARKER
  it('WI-0190-10000000_TC-SKILL-OTHER-MARKER has SKILL.md section 6 state the other-marker rule, its planning, and its fit with the pre-commit hook', async () => {
    const section = await skillSection6();
    expect(section, 'section 6').not.toBe('');
    const rule = skillOtherMarkerRule(section);
    expect(rule, 'other-marker rule').not.toBe('');
    expect(rule, 'scope: another work item\'s marker, more than a re-pin').toMatch(
      /^A change to an existing test that carries another work item's marker and is more than a re-pin \(for example adding or removing an assertion\)/u,
    );
    expect(rule, 'no marker and no rename').toMatch(/\bThe changing work item adds no marker to that test and renames nothing\./u);
    expect(rule, 'keeps its marker and title').toMatch(/\bThe test keeps its marker and title as they are\./u);
    expect(rule, 'separate test with the changing work item\'s marker').toMatch(
      /\bThe changing work item proves its behavior with a separate test that carries the marker of one of its test cases\b/u,
    );
    expect(rule, 'strategy plans a test case for the behavior and none for the change').toMatch(
      /\bThe test strategy plans a test case of the changing work item for that behavior and none for the change to the existing test\b/u,
    );
    expect(rule, 'implementation task owns the file').toMatch(/\bthe implementation task owns the existing test file\b/u);
    expect(rule, 'no marker of the existing test moves').toMatch(/\bThe change adds, removes, and moves no marker of the existing test\b/u);
    expect(rule, 'the separate test carries a new case\'s marker').toMatch(/\bthe separate test carries the marker of a new test case\b/u);
    expect(rule, 'one marker per test case, one test case per marker').toMatch(/\beach test case keeps one marker and each marker names one test case\b/u);
    expect(rule, 'no hook change').toMatch(/\bwithout any hook change\b/u);
    // The cross-reference belongs to the re-pin rule's bullet on any other change, not to another bullet.
    const repinBullet = /- Any other change to a re-pinned test is a modification: (?:(?! - ).)*/u.exec(skillRepinRule(section))?.[0] ?? '';
    expect(repinBullet, 're-pin rule bullet on any other change').toMatch(/the test needs a marker of a test case of the changing work item\b/u);
    expect(repinBullet, 'cross-reference to the other-marker rule').toMatch(
      /\bA re-pinned test that carries another work item's marker follows the next rule instead and gets no marker of the changing work item\b/u,
    );
  });

  // SDLC-TEST-CASE: WI-0190-10000000_TC-PLANNER-OTHER-MARKER
  it('WI-0190-10000000_TC-PLANNER-OTHER-MARKER has the planner plan a separate test case and no marker for a change to a test that carries another work item\'s marker', async () => {
    const steps = definitionSection(await agentBody('sdlc-planner.md'), '3. Plan').split('\n');
    // The rule's own sentence in each step, so the pinned-list and re-pin sentences cannot stand in for it.
    const strategy = /\bWhen this work item must change an existing test that carries another work item's marker\b.*?\.(?= [A-Z]|\s*$)/u.exec(
      steps.find((line) => line.startsWith('4. ')) ?? '',
    )?.[0] ?? '';
    const implementation = /\bAn existing test that carries another work item's marker\b.*?\.(?= [A-Z]|\s*$)/u.exec(
      steps.find((line) => line.startsWith('5. ')) ?? '',
    )?.[0] ?? '';
    expect(strategy, 'step 4: scope beyond a re-pin or a pinned-list entry').toMatch(
      /^When this work item must change an existing test that carries another work item's marker beyond a re-pin or a pinned-list entry\b/u,
    );
    expect(strategy, 'step 4: a test case on a separate test').toMatch(/\bplan a test case of this work item on a separate test for that behavior\b/u);
    expect(strategy, 'step 4: no test case for the change').toMatch(/\bno test case for the change to the existing test\b/u);
    expect(implementation, 'step 5: scope').toMatch(/\bbeyond a re-pin or a pinned-list entry\b/u);
    expect(implementation, 'step 5: owns the test file').toMatch(/\bthe implementation task owns that test file\b/u);
    expect(implementation, 'step 5: no marker on that test').toMatch(/\bits steps require no marker on that test\b/u);
  });
});

/** The sentences of a one-line step: split after a period that a capital letter or backtick follows. */
function stepSentences(step: string): string[] {
  return step.split(/(?<=\.)\s+(?=[A-Z`])/u).map((sentence) => sentence.trim());
}

/** Step 2 (Dependencies) of the planner's `3. Plan` section, on one line; '' when there is none. */
function plannerDependencyStep(body: string): string {
  return definitionSection(body, '3. Plan').split(/\n(?=\d+\. )/u).find((step) => step.startsWith('2. Dependencies.'))?.trim() ?? '';
}

/**
 * The guard roles whose definitions queue sdlc requests as drafts (WI-0232: every definition with the Write
 * tool), and those that put the complete request text in their report instead (the advisor, which has no Write tool).
 */
const FILING_ROLES = new Set(['planner', 'implementer', 'reviewer', 'integrator', 'rebaser', 'steward', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer', 'stability-improver']);
const READ_ONLY_ROLES = new Set(['read-only', 'request-acceptor']);
const HELP_CALL_ROLES = ['read-only', 'dispatcher', 'strategy-reviewer', 'planner', 'implementer', 'reviewer', 'scope-request-reviewer', 'integrator', 'steward'];
const GUARDED_PATHS = ['work-item new', 'work-item new edit', 'work-item start', 'ref migrate-task-local-up', 'ref migrate-work-item-up'];
/** What the definitions name as the sdlc tooling. */
const SDLC_TOOLING = ['the sdlc CLI', 'hooks', 'gate handling', 'orchestrator scripts', 'agent definitions', 'schemas', 'SKILL.md'];

/** The guard role named in a definition's hook command; every definition has one of the two role sets. */
function guardRole(agent: AgentDefinition): string {
  const hooks = agent.frontmatter.hooks as { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> } | undefined;
  const command = hooks?.PreToolUse?.[0]?.hooks[0]?.command ?? '';
  const role = /sdlc-agent-guard\.mjs" ([a-z-]+) --agent /u.exec(command)?.[1] ?? '';
  if (!FILING_ROLES.has(role) && !READ_ONLY_ROLES.has(role)) throw new Error(`${agent.file}: guard role "${role}" is neither a filing nor a read-only role`);
  return role;
}

/** The `## ` sections of a definition body, each with its whitespace collapsed by flat(). */
function bodySections(body: string): string[] {
  return body.split(/\n(?=## )/u).map(flat);
}

/** The one `## ` section holding `statement`; '' when none does, and an error when more than one does. */
function sectionWith(agent: AgentDefinition, statement: string): string {
  const sections = bodySections(agent.body).filter((section) => section.includes(statement));
  if (sections.length > 1) throw new Error(`${agent.file}: ${sections.length} sections contain ${statement}`);
  return sections[0] ?? '';
}

/** A filing role's sdlc request rule: the section that finds where the drafts go with the state script's `filing-target` command (WI-0286). */
function sdlcFilingSection(agent: AgentDefinition): string {
  return sectionWith(agent, 'First find where the drafts for the sdlc repository go');
}

/** A read-only role's sdlc filing rule: the section that puts the complete request text in the report. */
function readOnlyFilingSection(agent: AgentDefinition): string {
  return sectionWith(agent, 'complete request text (title, priority, and body)');
}

/** The numbered step of a definitionSection() that starts with `prefix` (for example `2. `), on one line. */
function numberedStep(section: string, prefix: string): string {
  return section.split('\n').find((line) => line.startsWith(prefix)) ?? '';
}

/** The body of one agent definition. */
async function agentBody(file: string): Promise<string> {
  return (await loadAgents()).find((agent) => agent.file === file)?.body ?? '';
}

/** The `## <heading>` section of a definition body, up to the next `## ` heading, with its line breaks kept. */
function definitionSection(body: string, heading: string): string {
  const start = body.indexOf(`\n## ${heading}\n`);
  if (start < 0) return '';
  const end = body.indexOf('\n## ', start + 1);
  return body.slice(start, end < 0 ? undefined : end).replace(/[ \t]*\n[ \t]*(?!- |\d+\. )/gu, ' ');
}

/**
 * Steps 2a (claim), 2b (start) and 3b (agent-finished event) of the dispatcher's "Dispatch cycle" section, each
 * from its `a.`/`b.` line up to the next numbered or lettered step, with its whitespace collapsed by flat().
 */
function dispatchCycleSteps(body: string): { claim: string; start: string; finishedEvent: string } {
  const lines = body.split('\n');
  const first = lines.findIndex((line) => line.startsWith('## Dispatch cycle'));
  const last = lines.findIndex((line, index) => index > first && line.startsWith('## '));
  const steps = new Map<string, string[]>();
  let step = '';
  let key = '';
  for (const line of first === -1 ? [] : lines.slice(first + 1, last === -1 ? undefined : last)) {
    const marker = /^\s*(\d+|[a-z])\. /u.exec(line)?.[1];
    if (marker !== undefined) {
      if (/^\d+$/u.test(marker)) step = marker;
      key = /^\d+$/u.test(marker) ? marker : `${step}${marker}`;
      steps.set(key, []);
    }
    steps.get(key)?.push(line);
  }
  const text = (name: string): string => flat((steps.get(name) ?? []).join('\n')).trim();
  return { claim: text('2a'), start: text('2b'), finishedEvent: text('3b') };
}

/** Item 4 of the dispatcher's "Dispatch cycle" section, from its `4. ` line up to the next blank line, with its whitespace collapsed by flat(). */
function dispatchCycleRule4(body: string): string {
  const lines = body.split('\n');
  const first = lines.findIndex((line) => line.startsWith('## Dispatch cycle'));
  const last = lines.findIndex((line, index) => index > first && line.startsWith('## '));
  const cycle = first === -1 ? [] : lines.slice(first + 1, last === -1 ? undefined : last);
  const start = cycle.findIndex((line) => line.startsWith('4. '));
  if (start === -1) return '';
  const end = cycle.findIndex((line, index) => index > start && line.trim() === '');
  return flat(cycle.slice(start, end === -1 ? undefined : end).join('\n')).trim();
}

/** The top-level `- ` bullets of a section, each on one line. */
function sectionBullets(section: string): string[] {
  return section.split(/\n- /u).slice(1).map((bullet) => bullet.trim());
}

/** The implementer's re-pin rule: the bullet of `Test cases and trace markers` that defines a re-pin; '' when none does. */
function implementerRepinRule(section: string): string {
  return sectionBullets(section).find((bullet) => bullet.startsWith('Re-pinning an existing test')) ?? '';
}

/** The reviewer's re-pin rule: the trace gate's text from `Re-pinning an existing test` up to the kept sentence for every other test. */
function reviewerRepinRule(gate: string): string {
  return /Re-pinning an existing test\b.*?(?=Every other test the diff adds or modifies is marked\.)/u.exec(gate)?.[0].trim() ?? '';
}

/** SKILL.md of the checkout under test from its `## 6.` heading up to its `## 7.` heading; '' when either is missing. */
async function skillSection6(): Promise<string> {
  const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
  const start = skill.indexOf('\n## 6. ');
  const end = skill.indexOf('\n## 7. ', start + 1);
  return start < 0 || end < 0 ? '' : skill.slice(start, end);
}

/**
 * The re-pin rule of SKILL.md section 6, with its whitespace collapsed by flat(): the paragraph that starts with
 * `Re-pinning an existing test` and the list items that directly follow it; '' when there is no such paragraph.
 */
function skillRepinRule(section: string): string {
  const blocks = section.split(/\n[ \t]*\n/u).map((block) => block.trim());
  const start = blocks.findIndex((block) => block.startsWith('Re-pinning an existing test'));
  if (start < 0) return '';
  const end = blocks.findIndex((block, index) => index > start && !block.startsWith('- '));
  return flat(blocks.slice(start, end < 0 ? undefined : end).join('\n\n'));
}

/** The implementer's rule for a test that carries another work item's marker: its own bullet of `Test cases and trace markers`. */
function implementerOtherMarkerRule(section: string): string {
  return sectionBullets(section).find((bullet) => bullet.startsWith("A change to an existing test that carries another work item's marker")) ?? '';
}

/** The reviewer's rule for a test that carries another work item's marker: the trace gate's text from its opening phrase up to the kept sentence. */
function reviewerOtherMarkerRule(gate: string): string {
  return /A change to an existing test that carries another work item's marker\b.*?(?=Every other test the diff adds or modifies is marked\.)/u.exec(gate)?.[0].trim() ?? '';
}

/**
 * The rule of SKILL.md section 6 for a test that carries another work item's marker, with its whitespace collapsed by
 * flat(): the paragraph that starts with its opening phrase and the list items that directly follow it; '' when none.
 */
function skillOtherMarkerRule(section: string): string {
  const blocks = section.split(/\n[ \t]*\n/u).map((block) => block.trim());
  const start = blocks.findIndex((block) => block.startsWith("A change to an existing test that carries another work item's marker"));
  if (start < 0) return '';
  const end = blocks.findIndex((block, index) => index > start && !block.startsWith('- '));
  return flat(blocks.slice(start, end < 0 ? undefined : end).join('\n\n'));
}

describe('sdlc agent guard', () => {
  it('blocks pushing, hook bypass, stash, and tag creation for every role', async () => {
    const { main } = await fixtureRepository();
    for (const role of ['read-only', 'planner', 'implementer', 'reviewer', 'scope-request-reviewer', 'integrator', 'rebaser', 'steward', 'stability-improver']) {
      for (const command of ['git push origin master', 'git commit --no-verify -m x', 'git stash', 'git tag v1.0.0']) {
        const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
        expect(result.status, `${role}: ${command}`).toBe(2);
      }
      const allowed = await runGuard(role, { tool_name: 'Bash', tool_input: { command: 'git status --short && git tag --list' }, cwd: main });
      expect(allowed.status, `${role}: read-only git`).toBe(0);
    }
  });

  it('runs through a symlinked ~/.claude/agents directory using each definition\'s exact hook command', async () => {
    const { main } = await fixtureRepository();
    const home = await mkdtemp(join(tmpdir(), 'sdlc-agent-guard-home-'));
    temporaryDirectories.push(home);
    await mkdir(join(home, '.claude'));
    await symlink(agentsDirectory, join(home, '.claude', 'agents'), 'dir');
    for (const agent of await loadAgents()) {
      const hooks = agent.frontmatter.hooks as { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
      const command = hooks.PreToolUse[0].hooks[0].command;
      const run = (input: unknown) => new Promise<number>((resolveStatus) => {
        const child = execFile('sh', ['-c', command], { env: { ...process.env, HOME: home } }, (error) => resolveStatus(error ? Number((error as { code?: number }).code) : 0));
        child.stdin?.end(JSON.stringify(input));
      });
      expect(await run({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd: main }), `${agent.file} blocks`).toBe(2);
      expect(await run({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: main }), `${agent.file} allows`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-SDLC-ROOT-RESOLUTION
  it('WI-0141-10000000_TC-SDLC-ROOT-RESOLUTION resolves SDLC_REPO to the sdlc checkout from another repository and from its own worktree', async () => {
    // WI-0286: the sdlc repository is the one the user setting `sdlcSourceRepository` names, found with the state script's
    // `filing-target`; no definition derives a root from `~/.claude/agents` or holds an assignment of `SDLC_REPO`.
    const offenders: string[] = [];
    for (const agent of await loadAgents()) {
      if (/\bSDLC_REPO\b/u.test(agent.body)) offenders.push(`${agent.file}: SDLC_REPO`);
      if (agent.body.includes('$HOME/.claude/agents" && pwd -P)/../.." && pwd -P)')) offenders.push(`${agent.file}: the root derived from ~/.claude/agents`);
    }
    expect(offenders).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0141-10000000_TC-GUARD-NOT-WIDENED
  it('WI-0141-10000000_TC-GUARD-NOT-WIDENED still blocks filing for the read-only roles and allows the filing commands for the others', async () => {
    const { main } = await fixtureRepository();
    const decisions: string[] = [];
    for (const directory of ['"$SDLC_REPO"', main, repositoryRoot]) {
      for (const role of [...READ_ONLY_ROLES, ...FILING_ROLES]) {
        const file = await runGuard(role, { tool_name: 'Bash', tool_input: { command: `(cd ${directory} && sdlc work-item new --title t --request ${join(main, 'request.md')})` }, cwd: main });
        const list = await runGuard(role, { tool_name: 'Bash', tool_input: { command: `(cd ${directory} && sdlc work-item list --json)` }, cwd: main });
        decisions.push(`${role} in ${directory}: new ${file.status}, list ${list.status}`);
      }
    }
    const expected: string[] = [];
    for (const directory of ['"$SDLC_REPO"', main, repositoryRoot]) {
      // WI-0232: no role files a request itself; every role may still list work items.
      for (const role of [...READ_ONLY_ROLES, ...FILING_ROLES]) expected.push(`${role} in ${directory}: new 2, list 0`);
    }
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0157-10000000_TC-HELP-ALLOWED-EVERY-ROLE
  it('WI-0157-10000000_TC-HELP-ALLOWED-EVERY-ROLE allows the help-only call of every guarded sdlc action for every role, help option and launcher', async () => {
    const { main } = await fixtureRepository();
    const launchers = ['sdlc', 'node ./bin/cli.js', `node ${join(repositoryRoot, 'bin', 'cli.js')}`];
    const decisions: string[] = [];
    const expected: string[] = [];
    for (const role of HELP_CALL_ROLES) {
      for (const path of GUARDED_PATHS) {
        for (const option of ['--help', '-h']) {
          for (const launcher of launchers) {
            const command = `${launcher} ${path} ${option}`;
            decisions.push(`${role} ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
            expected.push(`${role} ${command}: 0`);
          }
        }
      }
    }
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0157-10000000_TC-OBSERVED-HELP-CALLS
  it('WI-0157-10000000_TC-OBSERVED-HELP-CALLS allows the strategy reviewer\'s blocked help calls from the request\'s table', async () => {
    const { main } = await fixtureRepository();
    const cli = join(repositoryRoot, 'bin', 'cli.js');
    const commands = [
      'sdlc work-item new --help',
      'node ./bin/cli.js work-item new --help',
      `sed -n 1,20p README.md && node ${cli} work-item new --help`,
      'node ./bin/cli.js work-item validate --work-item WI-0001 --json && node ./bin/cli.js task validate --task WI-0001-10000000 --json && node ./bin/cli.js work-item new edit --help',
    ];
    const decisions: string[] = [];
    for (const command of commands) {
      const result = await runGuard('strategy-reviewer', { tool_name: 'Bash', tool_input: { command }, cwd: main });
      decisions.push(`${command}: ${result.status} ${result.stderr}`);
    }
    expect(decisions).toEqual(commands.map((command) => `${command}: 0 `));
  });

  // SDLC-TEST-CASE: WI-0157-10000000_TC-HELP-NOT-READ-BLOCKED
  it('WI-0157-10000000_TC-HELP-NOT-READ-BLOCKED keeps blocking a help option the CLI does not read, and every other form of a guarded call', async () => {
    const { main } = await fixtureRepository();
    const forms = ['-- --help', '--help false', '-h false', '--help=false', '--json --help'];
    const cases: { readonly role: string; readonly path: string }[] = [];
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const path of GUARDED_PATHS) cases.push({ role, path });
    }
    for (const role of ['planner', 'steward']) cases.push({ role, path: 'work-item start' });
    for (const { role, path } of cases) {
      const decide = (command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
      const alone = await decide(`sdlc ${path}`);
      expect(alone.status, `${role}: sdlc ${path}`).toBe(2);
      expect(alone.stderr, `${role}: sdlc ${path} reason`).not.toBe('');
      for (const form of forms) {
        const result = await decide(`sdlc ${path} ${form}`);
        expect({ status: result.status, reason: result.stderr }, `${role}: sdlc ${path} ${form}`).toEqual({ status: 2, reason: alone.stderr });
      }
    }
  });

  // SDLC-TEST-CASE: WI-0157-10000000_TC-RUNNING-CALL-BLOCKED
  it('WI-0157-10000000_TC-RUNNING-CALL-BLOCKED keeps blocking a call that runs a guarded action when the same Bash call also prints its help', async () => {
    const { main } = await fixtureRepository();
    const decide = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    const cases: { readonly roles: readonly string[]; readonly joined: string; readonly running: string }[] = [
      {
        roles: ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer'],
        joined: 'sdlc work-item new --help && sdlc work-item new --title t',
        running: 'sdlc work-item new --title t',
      },
      {
        roles: ['planner', 'steward'],
        joined: 'sdlc work-item start --help; sdlc work-item start --work-item WI-0001',
        running: 'sdlc work-item start --work-item WI-0001',
      },
    ];
    for (const { roles, joined, running } of cases) {
      for (const role of roles) {
        const alone = await decide(role, running);
        const result = await decide(role, joined);
        expect(alone.status, `${role}: ${running}`).toBe(2);
        expect({ status: result.status, reason: result.stderr }, `${role}: ${joined}`).toEqual({ status: 2, reason: alone.stderr });
      }
    }
  });

  // SDLC-TEST-CASE: WI-0232-10000000_TC-GUARD-DRAFT-WRITES
  it('WI-0232-10000000_TC-GUARD-DRAFT-WRITES lets every guard role write a new draft into requires-approval/ of a main checkout, and nothing else new', async () => {
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    const { main, worktree } = await fixtureRepository();
    const drafts = (root: string, ...path: string[]) => join(root, '.claude', '.scratch', 'sdlc-work-item-new', ...path);
    const decisions: string[] = [];
    const expected: string[] = [];
    for (const role of ROLES) {
      const decide = async (label: string, tool: string, path: string, cwd: string, allowed: boolean) => {
        decisions.push(`${role} ${label}: ${(await runGuard(role, { tool_name: tool, tool_input: { file_path: path, content: 'x' }, cwd })).status}`);
        expected.push(`${role} ${label}: ${allowed ? 0 : 2}`);
      };
      await decide('draft from the main checkout', 'Write', drafts(main, 'requires-approval', 'k-1.md'), main, true);
      await decide('draft from a linked worktree', 'Write', drafts(main, 'requires-approval', 'k-1.md'), worktree, true);
      for (const state of ['accepted', 'rejected', 'failed']) await decide(`${state}/`, 'Write', drafts(main, state, 'k-1.md'), main, false);
      await decide('subdirectory of requires-approval/', 'Write', drafts(main, 'requires-approval', 'sub', 'k-1.md'), main, false);
      await decide('not a .md file', 'Write', drafts(main, 'requires-approval', 'k-1.txt'), main, false);
      await decide('requires-approval/ of a linked worktree', 'Write', drafts(worktree, 'requires-approval', 'k-1.md'), worktree, false);
      await decide('elsewhere in the main checkout', 'Write', join(main, 'README.md'), main, false);
      await decide('Edit of a draft', 'Edit', drafts(main, 'requires-approval', 'k-1.md'), main, false);
    }
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0232-10000000_TC-GUARD-REQUEST-COMMANDS
  it('WI-0232-10000000_TC-GUARD-REQUEST-COMMANDS blocks sdlc work-item new for every guard role and lets only the dispatcher approve or reject a draft', async () => {
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    const { main } = await fixtureRepository();
    const state = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';
    const filing = [
      'sdlc work-item new --title t --request r.md',
      'node ./bin/cli.js work-item new --title t',
      '(cd "$SDLC_REPO" && sdlc work-item new --title t --request /tmp/r.md --priority high --json)',
    ];
    const deciding = [
      `node ${join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs')} request approve k-1`,
      `node ${join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs')} request reject k-1 --reason duplicate`,
      `${state} request approve k-1`,
      `${state} request reject k-1 --reason duplicate`,
    ];
    const decisions: string[] = [];
    const expected: string[] = [];
    for (const role of ROLES) {
      const decide = async (command: string, allowed: boolean) => {
        decisions.push(`${role}: ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
        expected.push(`${role}: ${command}: ${allowed ? 0 : 2}`);
      };
      for (const command of filing) await decide(command, false);
      await decide('sdlc work-item list --json', true);
      for (const command of deciding) await decide(command, role === 'dispatcher');
    }
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0231-10000000_TC-GUARD-PAUSE-COMMANDS
  it('WI-0231-10000000_TC-GUARD-PAUSE-COMMANDS lets only the dispatcher run pause and resume of the state script', async () => {
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    const { main } = await fixtureRepository();
    const state = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';
    const script = `node ${join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs')}`;
    const pausing: string[] = [];
    for (const form of [script, state]) {
      pausing.push(`${form} pause --stage plan --reason "no new plans"`, `${form} pause --stage all`, `${form} resume --stage plan`);
    }
    pausing.push(`bash -c '${script} pause --stage implement'`);
    const unaffected = [
      `${script} claim --work-item WI-0001 --stage resume --agent sdlc-implementer`,
      `${state} claim --work-item WI-0001 --stage pause --agent sdlc-implementer`,
    ];
    const decisions: string[] = [];
    const expected: string[] = [];
    for (const role of ROLES) {
      const decide = async (command: string, allowed: boolean) => {
        decisions.push(`${role}: ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
        expected.push(`${role}: ${command}: ${allowed ? 0 : 2}`);
      };
      for (const command of pausing) await decide(command, role === 'dispatcher');
      // The request acceptor (WI-0268) runs only the lock, unlock and flag commands of the state script, so it is refused a claim.
      for (const command of unaffected) await decide(command, role !== 'request-acceptor');
    }
    expect(decisions).toEqual(expected);
  });

  it('applies role rules only to the declaring agent, and universal rules to every agent', async () => {
    const { main } = await fixtureRepository();
    const run = (input: Record<string, unknown>) => new Promise<number>((resolveStatus) => {
      const child = execFile(process.execPath, [guardPath, 'read-only', '--agent', 'sdlc-claude-entry'], (error) => resolveStatus(error ? Number((error as { code?: number }).code) : 0));
      child.stdin?.end(JSON.stringify({ cwd: main, ...input }));
    });
    const write = { tool_name: 'Write', tool_input: { file_path: join(main, 'x.txt') } };
    const commit = { tool_name: 'Bash', tool_input: { command: 'git commit -m x' } };
    const push = { tool_name: 'Bash', tool_input: { command: 'git push origin master' } };
    // The declaring agent's own calls (main thread: agent_type set, no agent_id).
    expect(await run({ ...write, agent_type: 'sdlc-claude-entry' })).toBe(2);
    expect(await run({ ...commit, agent_type: 'sdlc-claude-entry' })).toBe(2);
    // A subagent's calls reach this hook too; only the universal rules apply to them.
    expect(await run({ ...write, agent_type: 'sdlc-implementer', agent_id: 'a1' })).toBe(0);
    expect(await run({ ...commit, agent_type: 'sdlc-implementer', agent_id: 'a1' })).toBe(0);
    expect(await run({ ...push, agent_type: 'sdlc-implementer', agent_id: 'a1' })).toBe(2);
    // Without agent_type (older hosts), role rules apply.
    expect(await run(write)).toBe(2);
  });

  it('rejects an unknown role and malformed hook input', async () => {
    const { main } = await fixtureRepository();
    expect((await runGuard('nobody', { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: main })).status).toBe(2);
    const malformed = await new Promise<number>((resolveStatus) => {
      const child = execFile(process.execPath, [guardPath, 'planner'], (error) => resolveStatus(error ? Number((error as { code?: number }).code) : 0));
      child.stdin?.end('not json');
    });
    expect(malformed).toBe(2);
  });

  it('keeps read-only agents from writing or changing repository state', async () => {
    const { main } = await fixtureRepository();
    expect((await runGuard('read-only', { tool_name: 'Write', tool_input: { file_path: join(main, 'x.txt') }, cwd: main })).status).toBe(2);
    expect((await runGuard('read-only', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: main })).status).toBe(2);
    expect((await runGuard('read-only', { tool_name: 'Bash', tool_input: { command: 'git show HEAD:README.md' }, cwd: main })).status).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0165-10000000_TC-GUARD
  it('WI-0165-10000000_TC-GUARD keeps read-only roles from running work-item update-priority', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const command of [
        'sdlc work-item update-priority --work-item WI-0001 --priority high',
        'node ./bin/cli.js work-item update-priority --work-item WI-0001 --priority high',
      ]) {
        expect((await bash(role, command)).status, `${role}: ${command}`).toBe(2);
      }
      expect((await bash(role, 'sdlc work-item list')).status, `${role}: sdlc work-item list`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0143-10000000_TC-GUARD-WITHDRAW
  it('WI-0143-10000000_TC-GUARD-WITHDRAW keeps the guard\'s read-only roles from withdrawing a work item', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const command of [
        'sdlc work-item withdraw --work-item WI-0001',
        'node ./bin/cli.js work-item withdraw --work-item WI-0001',
      ]) {
        expect((await bash(role, command)).status, `${role}: ${command}`).toBe(2);
      }
      expect((await bash(role, 'sdlc work-item list')).status, `${role}: sdlc work-item list`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0135-10000000_TC-GUARD-ABANDON
  it('WI-0135-10000000_TC-GUARD-ABANDON keeps the guard\'s read-only roles from abandoning a work item', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const command of [
        'sdlc work-item abandon --work-item WI-0001',
        'node ./bin/cli.js work-item abandon --work-item WI-0001',
      ]) {
        expect((await bash(role, command)).status, `${role}: ${command}`).toBe(2);
      }
      expect((await bash(role, 'sdlc work-item list')).status, `${role}: sdlc work-item list`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0171-10000000_TC-GUARD
  it('WI-0171-10000000_TC-GUARD keeps read-only roles from running work-item update-dependents', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    const commands = ['sdlc work-item update-dependents', 'node ./bin/cli.js work-item update-dependents'];
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const command of commands) expect((await bash(role, command)).status, `${role}: ${command}`).toBe(2);
      expect((await bash(role, 'sdlc work-item list')).status, `${role}: sdlc work-item list`).toBe(0);
    }
    for (const command of commands) expect((await bash('integrator', command)).status, `integrator: ${command}`).toBe(0);
  });

  it('limits the implementer and reviewer to the linked worktree and keeps them from merging into master', async () => {
    const { main, worktree } = await fixtureRepository();
    const write = (role: string, path: string) => runGuard(role, { tool_name: 'Edit', tool_input: { file_path: path }, cwd: worktree });
    expect((await write('implementer', join(worktree, 'src', 'a.ts'))).status).toBe(0);
    expect((await write('implementer', join(main, 'src', 'a.ts'))).status).toBe(2);
    expect((await write('implementer', join(tmpdir(), 'scratch.txt'))).status).toBe(0);
    expect((await write('reviewer', join(worktree, 'src', 'a.ts'))).status).toBe(2);
    expect((await write('reviewer', join(worktree, '.docs', 'work-items', 'WI-0001', 'steps', 'review.yaml'))).status).toBe(0);
    for (const role of ['implementer', 'reviewer']) {
      const intoMaster = await runGuard(role, { tool_name: 'Bash', tool_input: { command: `cd ${main} && git merge --no-ff WI-0001-feature` }, cwd: worktree });
      expect(intoMaster.status, `${role} merge into master`).toBe(2);
    }
    // The implementer may still run a merge on its own branch (the definitions ask it to rebase instead);
    // the reviewer never merges, rebases, or cherry-picks.
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
    expect((await bash('implementer', 'git merge --ff-only master')).status, 'implementer merge master into branch').toBe(0);
    for (const command of ['git merge --ff-only master', 'git rebase master', 'git cherry-pick HEAD~1']) {
      expect((await bash('reviewer', command)).status, `reviewer: ${command}`).toBe(2);
    }
  });

  it('limits the scope-request reviewer to committing its work item\'s task records on the context branch', async () => {
    const { main, worktree } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-planning', planning]);
    const items = (root: string, ...path: string[]) => join(root, '.docs', 'work-items', ...path);
    const write = (path: string, cwd = worktree) => runGuard('scope-request-reviewer', { tool_name: 'Edit', tool_input: { file_path: path }, cwd });
    expect((await write(items(worktree, 'WI-0001', 'steps', 'WI-0001-20000000-implementation.yaml'))).status, 'own task record').toBe(0);
    expect((await write(items(worktree, 'WI-0001', 'work-item.json'))).status, 'work-item.json').toBe(2);
    expect((await write(items(worktree, 'WI-0002', 'steps', 'WI-0002-20000000-implementation.yaml'))).status, 'another work item').toBe(2);
    expect((await write(join(worktree, 'src', 'a.ts'))).status, 'source file').toBe(2);
    expect((await write(join(worktree, 'tests', 'a.test.ts'))).status, 'test file').toBe(2);
    expect((await write(items(main, 'WI-0001', 'steps', 'WI-0001-20000000-implementation.yaml'), main)).status, 'main checkout').toBe(2);
    expect((await write(items(planning, 'WI-0001', 'steps', 'WI-0001-20000000-implementation.yaml'), planning)).status, 'planning branch').toBe(2);
    const bash = (command: string, cwd = worktree) => runGuard('scope-request-reviewer', { tool_name: 'Bash', tool_input: { command }, cwd });
    expect((await bash('git add -- .docs/work-items/WI-0001/steps/x.yaml && git commit -m scope')).status, 'commit on context branch').toBe(0);
    expect((await bash('git log --oneline && git status --short')).status, 'read-only git').toBe(0);
    expect((await bash('git commit -m scope', main)).status, 'commit in main checkout').toBe(2);
    expect((await bash('git commit -m scope', planning)).status, 'commit on planning branch').toBe(2);
    for (const command of ['git merge master', 'git rebase master', 'git reset --hard HEAD~1', 'git switch master', 'git checkout -- src/a.ts', 'sdlc work-item start --work-item WI-0001']) {
      expect((await bash(command)).status, command).toBe(2);
    }
  });

  it('lets agents rebase their own branch onto master, but never with the stash, -i, or --exec', async () => {
    const { main, worktree } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0002-planning', planning]);
    const bash = (role: string, command: string, cwd: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd });
    for (const role of ['implementer', 'integrator']) {
      expect((await bash(role, 'git rebase master', worktree)).status, `${role} rebase in worktree`).toBe(0);
      expect((await bash(role, 'GIT_EDITOR=true git rebase --continue', worktree)).status, `${role} continue`).toBe(0);
      expect((await bash(role, 'git rebase -Xpatience master', worktree)).status, `${role} strategy option`).toBe(0);
      for (const command of ['git rebase --autostash master', 'git rebase -i master', 'git rebase --interactive master', 'git rebase --exec "yarn test" master', 'git rebase -x true master']) {
        expect((await bash(role, command, worktree)).status, `${role}: ${command}`).toBe(2);
      }
    }
    expect((await bash('implementer', 'git rebase WI-0001-feature', main)).status, 'implementer rebasing master').toBe(2);
    expect((await bash('planner', 'git rebase master', planning)).status, 'planner in its planning worktree').toBe(2);
    expect((await bash('planner', 'git merge master', planning)).status, 'planner merges master into its planning branch').toBe(0);
    expect((await bash('planner', 'git rebase master', worktree)).status, 'planner on a context branch').toBe(2);
    expect((await bash('planner', 'git rebase master', main)).status, 'planner in the main checkout').toBe(2);
    expect((await bash('planner', 'git cherry-pick HEAD', planning)).status, 'planner cherry-pick').toBe(2);
    for (const role of ['reviewer', 'steward', 'scope-request-reviewer', 'strategy-reviewer', 'read-only', 'stability-improver']) {
      expect((await bash(role, 'git rebase master', worktree)).status, `${role} rebase`).toBe(2);
    }
  });

  it('limits the planner to its planning worktree and its own work-item records', async () => {
    const { main } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0002-planning', planning]);
    const items = (root: string, ...path: string[]) => join(root, '.docs', 'work-items', ...path);
    const write = (path: string, cwd = planning) => runGuard('planner', { tool_name: 'Write', tool_input: { file_path: path }, cwd });
    expect((await write(items(planning, 'WI-0002', 'work-item.json'))).status).toBe(0);
    expect((await write(items(main, 'WI-0002', 'work-item.json'), main)).status, 'main checkout').toBe(2);
    expect((await write(items(planning, 'WI-0003', 'work-item.json'))).status, 'another work item').toBe(2);
    expect((await write(items(planning, 'WI-0002', 'strategy-review', 'x.md'))).status, 'strategy-review findings').toBe(2);
    expect((await write(join(planning, 'src', 'a.ts'))).status, 'source file').toBe(2);
    const bash = (command: string, cwd: string) => runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd });
    for (const command of ['git switch -c WI-0002-x', 'sdlc work-item start --work-item WI-0002', 'git worktree add ../x WI-0002-x']) {
      expect((await bash(command, main)).status, command).toBe(2);
    }
    expect((await bash('git worktree add -b WI-0004-planning ../planning-4', main)).status, 'planning worktree add').toBe(0);
    expect((await bash('git commit -m plan', planning)).status, 'commit in planning worktree').toBe(0);
    expect((await bash('git commit -m plan', main)).status, 'commit in main checkout').toBe(2);
  });

  // SDLC-TEST-CASE: WI-0130-10000000_TC-GUARD-ALLOWS-REPLACEMENT
  it('WI-0130-10000000_TC-GUARD-ALLOWS-REPLACEMENT lets the strategy reviewer replace and commit an uncommitted round record, but not unstage it', async () => {
    const { main } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0002-planning', planning]);
    const record = '.docs/work-items/WI-0002/strategy-review/round-1.json';
    await mkdir(join(planning, '.docs', 'work-items', 'WI-0002', 'strategy-review'), { recursive: true });
    await writeFile(join(planning, record), '{"workItemId":"WI-0002","round":1}\n');
    await git(planning, ['add', '--', record]);
    expect(await git(planning, ['status', '--porcelain', '--', record]), 'staged and not committed').toBe(`A  ${record}`);
    const write = await runGuard('strategy-reviewer', { tool_name: 'Write', tool_input: { file_path: join(planning, record) }, cwd: planning });
    expect(write.status, `write: ${write.stderr}`).toBe(0);
    const bash = (command: string) => runGuard('strategy-reviewer', { tool_name: 'Bash', tool_input: { command }, cwd: planning });
    expect((await bash(`git add -- ${record}`)).status, 'git add').toBe(0);
    expect((await bash('git commit -m "WI-0002: docs(planning): strategy review round 1 (accept)"')).status, 'git commit').toBe(0);
    expect((await bash(`git restore --staged -- ${record}`)).status, 'git restore --staged').toBe(2);
  });

  it('lets every worktree agent write its own work item\'s scratch directory and nothing next to it', async () => {
    const { main, worktree } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-planning', planning]);
    const scratch = (root: string, ...path: string[]) => join(root, '.claude', '.scratch', ...path);
    const write = (role: string, path: string, cwd: string) => runGuard(role, { tool_name: 'Write', tool_input: { file_path: path }, cwd });
    const worktreeOf: Record<string, string> = {
      planner: planning, 'strategy-reviewer': planning, implementer: worktree, reviewer: worktree, 'scope-request-reviewer': worktree, integrator: worktree,
    };
    for (const [role, root] of Object.entries(worktreeOf)) {
      expect((await write(role, scratch(root, 'WI-0001', `${role}-notes.txt`), root)).status, `${role} own scratch`).toBe(0);
      expect((await write(role, scratch(root, 'WI-0001', 'nested', 'run.json'), root)).status, `${role} nested scratch`).toBe(0);
      expect((await write(role, scratch(root, 'WI-0002', 'x.txt'), root)).status, `${role} another work item's scratch`).toBe(2);
      // Only the implementer may change other files in its worktree, .claude/ included.
      expect((await write(role, join(root, '.claude', 'x.txt'), root)).status, `${role} next to the scratch directory`).toBe(role === 'implementer' ? 0 : 2);
      expect((await write(role, scratch(main, 'WI-0001', 'x.txt'), main)).status, `${role} scratch in the main checkout`).toBe(2);
    }
  });

  it('lets the integrator edit only files with unresolved merge conflicts', async () => {
    const { main, worktree } = await fixtureRepository();
    await writeFile(join(main, 'README.md'), 'master change\n');
    await git(main, ['commit', '--quiet', '-am', 'master change']);
    await writeFile(join(worktree, 'README.md'), 'branch change\n');
    await writeFile(join(worktree, 'other.txt'), 'other\n');
    await git(worktree, ['add', '--', 'README.md', 'other.txt']);
    await git(worktree, ['commit', '--quiet', '-m', 'branch change']);
    await expect(git(worktree, ['merge', 'master'])).rejects.toThrow();
    const edit = (path: string) => runGuard('integrator', { tool_name: 'Edit', tool_input: { file_path: path }, cwd: worktree });
    expect((await edit(join(worktree, 'README.md'))).status).toBe(0);
    expect((await edit(join(worktree, 'other.txt'))).status).toBe(2);
    const merge = () => runGuard('integrator', { tool_name: 'Bash', tool_input: { command: 'git merge --no-ff WI-0001-feature' }, cwd: main });
    expect((await merge()).status, 'merge into master without the integrator lock').toBe(2);
    await mkdir(join(main, '.git', 'sdlc-integrator.lock'));
    expect((await merge()).status, 'merge into master with the integrator lock').toBe(0);
  });

  // SDLC-TEST-CASE: WI-0131-10000000_TC-GUARD-DISPATCHER-ONLY
  it('WI-0131-10000000_TC-GUARD-DISPATCHER-ONLY blocks merge-as-is for every role except the dispatcher', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    const options = '--work-item WI-0001 --review .docs/work-items/WI-0001/steps/WI-0001-30000000-review.yaml --finding FIND-001 --reason "the user decided"';
    const stateForm = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';
    const plainForm = `node ${join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs')}`;
    for (const role of ['read-only', 'strategy-reviewer', 'planner', 'implementer', 'reviewer', 'scope-request-reviewer', 'integrator', 'rebaser', 'steward']) {
      for (const script of [stateForm, plainForm]) {
        expect((await bash(role, `${script} merge-as-is ${options}`)).status, `${role}: ${script} merge-as-is`).toBe(2);
      }
      expect((await bash(role, `${stateForm} status`)).status, `${role}: status`).toBe(0);
    }
    for (const script of [stateForm, plainForm]) {
      expect((await bash('dispatcher', `${script} merge-as-is ${options}`)).status, `dispatcher: ${script} merge-as-is`).toBe(0);
    }
  });

  it('limits the steward to agent definitions, hooks, and process reviews in the sdlc repository', async () => {
    // WI-0286: the sdlc repository is the one the user setting `sdlcSourceRepository` names, here in the user file of a
    // temporary sdlc home that names this checkout.
    const home = await mkdtemp(join(tmpdir(), 'sdlc-steward-guard-home-'));
    temporaryDirectories.push(home);
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ sdlcSourceRepository: repositoryRoot })}\n`);
    const saved = process.env.SDLC_HOME;
    process.env.SDLC_HOME = home;
    try {
      const write = (path: string) => runGuard('steward', { tool_name: 'Edit', tool_input: { file_path: path }, cwd: repositoryRoot });
      expect((await write(join(agentsDirectory, 'sdlc-planner.md'))).status).toBe(0);
      expect((await write(join(repositoryRoot, '.docs', 'process-reviews', 'state.json'))).status).toBe(0);
      expect((await write(join(repositoryRoot, 'src', 'cli', 'main.ts'))).status).toBe(2);
      expect((await write(join(repositoryRoot, 'SKILL.md'))).status).toBe(2);
    } finally {
      if (saved === undefined) delete process.env.SDLC_HOME;
      else process.env.SDLC_HOME = saved;
    }
  });

  /**
   * Commits to master and to WI-0001-feature that change README.md differently (the branch also adds
   * other.txt), then rebases WI-0001-feature onto master in its linked worktree with the given backend,
   * which stops on the README.md conflict.
   */
  async function stopRebaseOnConflict(main: string, worktree: string, backend: 'merge' | 'apply'): Promise<void> {
    await writeFile(join(main, 'README.md'), 'master change\n');
    await git(main, ['commit', '--quiet', '-am', 'master change']);
    await writeFile(join(worktree, 'README.md'), 'branch change\n');
    await writeFile(join(worktree, 'other.txt'), 'other\n');
    await git(worktree, ['add', '--', 'README.md', 'other.txt']);
    await git(worktree, ['commit', '--quiet', '-m', 'branch change']);
    await expect(git(worktree, ['rebase', ...(backend === 'apply' ? ['--apply'] : []), 'master'])).rejects.toThrow();
    const gitDirectory = await git(worktree, ['rev-parse', '--absolute-git-dir']);
    expect(existsSync(join(gitDirectory, backend === 'apply' ? 'rebase-apply' : 'rebase-merge', 'head-name')), `${backend} rebase head-name`).toBe(true);
    expect(await git(worktree, ['diff', '--name-only', '--diff-filter=U']), 'README.md is unmerged').toBe('README.md');
  }

  // SDLC-TEST-CASE: WI-0114-10000000_TC-REBASE-WRITES-ALLOWED
  it('WI-0114-10000000_TC-REBASE-WRITES-ALLOWED allows the writes of the rebased context branch while a rebase is stopped on a conflict', async () => {
    const decisions: Record<string, number> = {};
    for (const backend of ['merge', 'apply'] as const) {
      const { main, worktree } = await fixtureRepository();
      await stopRebaseOnConflict(main, worktree, backend);
      for (const role of ['implementer', 'integrator']) {
        decisions[`${backend}: ${role} edits the conflicted file`] = (await runGuard(role, { tool_name: 'Edit', tool_input: { file_path: join(worktree, 'README.md') }, cwd: worktree })).status;
        decisions[`${backend}: ${role} writes its scratch file`] = (await runGuard(role, { tool_name: 'Write', tool_input: { file_path: join(worktree, '.claude', '.scratch', 'WI-0001', `${role}-notes.txt`) }, cwd: worktree })).status;
      }
    }
    expect(decisions, 'every call is allowed (status 0) for both rebase backends').toEqual({
      'merge: implementer edits the conflicted file': 0,
      'merge: implementer writes its scratch file': 0,
      'merge: integrator edits the conflicted file': 0,
      'merge: integrator writes its scratch file': 0,
      'apply: implementer edits the conflicted file': 0,
      'apply: implementer writes its scratch file': 0,
      'apply: integrator edits the conflicted file': 0,
      'apply: integrator writes its scratch file': 0,
    });
  });

  // SDLC-TEST-CASE: WI-0114-10000000_TC-REBASE-SAME-BLOCKS
  it('WI-0114-10000000_TC-REBASE-SAME-BLOCKS keeps blocking, with the branch\'s reasons, what the rebased context branch blocks', async () => {
    const { main, worktree } = await fixtureRepository();
    const reasons = async (): Promise<Record<string, string>> => ({
      'integrator edits a file without a conflict': (await runGuard('integrator', { tool_name: 'Edit', tool_input: { file_path: join(worktree, 'other.txt') }, cwd: worktree })).stderr,
      'reviewer edits a source file': (await runGuard('reviewer', { tool_name: 'Edit', tool_input: { file_path: join(worktree, 'src', 'a.ts') }, cwd: worktree })).stderr,
      'implementer writes another work item\'s scratch file': (await runGuard('implementer', { tool_name: 'Write', tool_input: { file_path: join(worktree, '.claude', '.scratch', 'WI-0002', 'x.txt') }, cwd: worktree })).stderr,
    });
    // The reasons the guard gives for the same calls on the branch, before the rebase starts.
    const onBranch = await reasons();
    expect(Object.values(onBranch).every((reason) => reason.length > 0), 'every call is blocked on the branch').toBe(true);
    expect(onBranch['reviewer edits a source file'], 'reviewer reason names the work item').toContain('.docs/work-items/WI-0001/');
    expect(onBranch['implementer writes another work item\'s scratch file'], 'scratch reason names the work item').toContain('.claude/.scratch/WI-0001/');
    await stopRebaseOnConflict(main, worktree, 'merge');
    expect(await reasons(), 'reasons during the stopped rebase').toEqual(onBranch);
  });

  // SDLC-TEST-CASE: WI-0114-10000000_TC-DETACHED-WITHOUT-REBASE-REFUSED
  it('WI-0114-10000000_TC-DETACHED-WITHOUT-REBASE-REFUSED refuses the implementer\'s edit on a detached HEAD with no rebase in progress', async () => {
    const { worktree } = await fixtureRepository();
    await git(worktree, ['switch', '--quiet', '--detach']);
    const gitDirectory = await git(worktree, ['rev-parse', '--absolute-git-dir']);
    expect(existsSync(join(gitDirectory, 'rebase-merge')) || existsSync(join(gitDirectory, 'rebase-apply')), 'no rebase in progress').toBe(false);
    const result = await runGuard('implementer', { tool_name: 'Edit', tool_input: { file_path: join(worktree, 'src', 'a.ts') }, cwd: worktree });
    expect(result).toEqual({ status: 2, stderr: 'the implementer writes only in a work item\'s worktree, on its context branch' });
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-WRITING-FORMS-BLOCKED
  it('WI-0126-10000000_TC-WRITING-FORMS-BLOCKED blocks every listed git config and git remote writing form on the shared repository', async () => {
    const { main, worktree } = await fixtureRepository();
    const cases: Array<[string, string]> = [
      ...[
        'git config user.name x',
        'git config --add remote.origin.fetch x',
        'git config --unset remote.origin.url',
        'git config --unset-all remote.origin.fetch',
        'git config --replace-all remote.origin.fetch x',
        'git config --rename-section remote.origin remote.x',
        'git config --remove-section remote.origin',
        'git config --edit',
        'git config set user.name x',
        'git config unset remote.origin.url',
        'git config rename-section remote.origin remote.x',
        'git config remove-section remote.origin',
        'git config edit',
        `git remote add upstream ${SHARED_CONFIG_URL}`,
        'git remote remove origin',
        'git remote rm origin',
        'git remote rename origin x',
        `git remote set-url origin ${SHARED_CONFIG_URL}`,
        'git remote set-branches origin master',
        'git remote set-head origin master',
      ].map((command): [string, string] => [command, worktree]),
      ['git config user.name x', main],
      [`git remote add upstream ${SHARED_CONFIG_URL}`, main],
    ];
    for (const [command, cwd] of cases) {
      const result = await runGuard('implementer', { tool_name: 'Bash', tool_input: { command }, cwd });
      expect(result.status, `${command} in ${cwd}`).toBe(2);
      expectSharedConfigReason(result.stderr, `${command} in ${cwd}`);
    }
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-EVERY-ROLE-BLOCKED
  it('WI-0126-10000000_TC-EVERY-ROLE-BLOCKED blocks a shared configuration write for every guard role, also for another agent\'s call', async () => {
    const { worktree } = await fixtureRepository();
    const { ROLES, decide } = await import(guardPath) as GuardModule & { readonly ROLES: readonly string[] };
    expect(ROLES.length, 'the guard exports its roles').toBeGreaterThan(0);
    const commands = ['git config --unset remote.origin.url', `git remote set-url origin ${SHARED_CONFIG_URL}`];
    for (const role of ROLES) {
      for (const command of commands) {
        expect((await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: worktree })).status, `${role}: ${command}`).toBe(2);
      }
    }
    // The hook names another calling agent than its --agent: only the rules for every agent apply.
    for (const command of commands) {
      const input = { tool_name: 'Bash', tool_input: { command }, cwd: worktree, agent_type: 'sdlc-implementer', agent_id: 'a1' };
      expect(decide('read-only', input, 'sdlc-claude-entry'), `another agent's call: ${command}`).toBeDefined();
    }
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-SCRATCH-AND-EMPTY-C-BLOCKED
  it('WI-0126-10000000_TC-SCRATCH-AND-EMPTY-C-BLOCKED counts a worktree\'s scratch directory and an empty or unresolvable -C as the shared repository', async () => {
    const { main, worktree } = await fixtureRepository();
    const scratch = join(worktree, '.claude', '.scratch', 'WI-0001');
    await mkdir(scratch, { recursive: true });
    const cases: Array<[string, string]> = [
      ['git config --unset remote.origin.url', scratch],
      ['git -C "" config --unset remote.origin.url', scratch],
      ['git -C "$EMPTY" config --unset remote.origin.url', scratch],
      [`cd ${scratch} && git -C "" config --unset remote.origin.url`, main],
      ['git -C "../$NAME" config --unset remote.origin.url', worktree],
    ];
    for (const [command, cwd] of cases) {
      const result = await runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd });
      expect(result.status, `${command} in ${cwd}`).toBe(2);
      expectSharedConfigReason(result.stderr, `${command} in ${cwd}`);
    }
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-GIT-DIR-RESOLUTION
  it('WI-0126-10000000_TC-GIT-DIR-RESOLUTION resolves the written repository from --git-dir and GIT_DIR, not from the -C path alone', async () => {
    const { main, worktree } = await fixtureRepository();
    const own = join(worktree, '.claude', '.scratch', 'WI-0001', 'own');
    await mkdir(own, { recursive: true });
    await execFileAsync('git', ['init', '--quiet', own]);
    const decideIn = (command: string) => runGuard('implementer', { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
    for (const command of [`git -C ${own} --git-dir=${join(main, '.git')} config user.name x`, `GIT_DIR=${join(main, '.git')} git -C ${own} config user.name x`]) {
      const result = await decideIn(command);
      expect(result.status, command).toBe(2);
      expectSharedConfigReason(result.stderr, command);
    }
    for (const command of [`git --git-dir ${join(own, '.git')} config user.name x`, `GIT_DIR=${join(own, '.git')} git config user.name x`]) {
      expect((await decideIn(command)).status, command).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-SELF-MADE-WRITABLE
  it('WI-0126-10000000_TC-SELF-MADE-WRITABLE keeps the configuration of a repository an agent created for itself writable', async () => {
    const { worktree } = await fixtureRepository();
    const scratchRepository = join(worktree, '.claude', '.scratch', 'WI-0001', 'repro');
    await mkdir(scratchRepository, { recursive: true });
    await execFileAsync('git', ['init', '--quiet', scratchRepository]);
    const temporary = await mkdtemp(join(tmpdir(), 'sdlc-agent-guard-own-'));
    temporaryDirectories.push(temporary);
    await execFileAsync('git', ['init', '--quiet', temporary]);
    for (const role of ['implementer', 'planner']) {
      for (const command of [`git -C ${scratchRepository} config user.name x`, `cd ${temporary} && git remote add origin ${SHARED_CONFIG_URL}`]) {
        expect((await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: worktree })).status, `${role}: ${command}`).toBe(0);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-READS-ALLOWED
  it('WI-0126-10000000_TC-READS-ALLOWED allows reading the shared repository\'s configuration', async () => {
    const { worktree } = await fixtureRepository();
    const scratch = join(worktree, '.claude', '.scratch', 'WI-0001');
    await mkdir(scratch, { recursive: true });
    const reads = [
      'git config --get remote.origin.url',
      'git config remote.origin.url',
      'git config --list',
      'git config --type bool --default false core.bare',
      'git config get remote.origin.url',
      'git config list',
      'git remote -v',
      'git remote get-url origin',
    ];
    for (const cwd of [worktree, scratch]) {
      for (const command of reads) {
        expect((await runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd })).status, `${command} in ${cwd}`).toBe(0);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-READS-WITH-REDIRECTION-ALLOWED
  it('WI-0126-10000000_TC-READS-WITH-REDIRECTION-ALLOWED allows a configuration read whose output or errors are redirected', async () => {
    const { worktree } = await fixtureRepository();
    const decideIn = (command: string) => runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
    for (const command of [
      'git config remote.origin.url 2>/dev/null',
      'git config remote.origin.url > out.txt',
      'git config --type bool --default false core.bare 2>&1',
      'git config user.name >> out.txt 2>&1',
    ]) {
      expect((await decideIn(command)).status, command).toBe(0);
    }
    const write = await decideIn('git config user.name x 2>/dev/null');
    expect(write.status, 'a redirected write').toBe(2);
    expectSharedConfigReason(write.stderr, 'a redirected write');
  });

  // SDLC-TEST-CASE: WI-0126-10000000_TC-BLOCK-LOGGED
  it('WI-0126-10000000_TC-BLOCK-LOGGED names the block on stderr and writes it to the event log', async () => {
    const { main, worktree } = await fixtureRepository();
    const log = join(main, '.git', 'sdlc-orchestrator', 'events.jsonl');
    const lines = async () => (existsSync(log) ? (await readFile(log, 'utf8')).split('\n').filter(Boolean) : []);
    const before = await lines();
    const input = { session_id: 'wi-0126-test', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git config --unset remote.origin.url' }, cwd: worktree };
    const run = await new Promise<{ status: number; stderr: string }>((resolveRun) => {
      const child = execFile(process.execPath, [guardPath, 'planner'], (error, _stdout, stderr) => resolveRun({ status: error ? Number((error as { code?: number }).code) : 0, stderr }));
      child.stdin?.end(JSON.stringify(input));
    });
    expect(run.status, 'exit status').toBe(2);
    expectSharedConfigReason(run.stderr, 'stderr');
    const after = await lines();
    expect(after.length, 'one more event').toBe(before.length + 1);
    const event = JSON.parse(after[after.length - 1]) as Record<string, unknown>;
    expect({ type: event.type, role: event.role, tool: event.tool }).toEqual({ type: 'guard-block', role: 'planner', tool: 'Bash' });
    expect(typeof event.reason, 'event reason').toBe('string');
    expectSharedConfigReason(String(event.reason), 'event reason');
    expect(run.stderr, 'stderr names the logged reason').toContain(String(event.reason));
  });

  // SDLC-TEST-CASE: WI-0110-10000000_TC-GUARD-BOUNDARY
  it('WI-0110-10000000_TC-GUARD-BOUNDARY lets the stability improver read and queue request drafts, and blocks every other change', async () => {
    const { main, worktree } = await fixtureRepository();
    const role = 'stability-improver';
    const expectStatus = (label: string, result: GuardResult, status: number) => {
      expect(result.status, label).toBe(status);
      if (status === 2) expect(result.stderr, `${label} message`).not.toBe('');
    };
    // The fixture main checkout stands in for the sdlc repository's main checkout (the suite itself may run in a
    // linked worktree, whose requires-approval/ the guard refuses for every role).
    const draft = join(main, '.claude', '.scratch', 'sdlc-work-item-new', 'requires-approval', 'WI-0001-sdlc-stability-improver-remedy.md');
    // Allowed: a new request draft with the Write tool, from the main checkout or a worktree, and reading Git.
    expectStatus('Write of a request draft', await runGuard(role, { tool_name: 'Write', tool_input: { file_path: draft, content: 'x' }, cwd: main }), 0);
    expectStatus('Write of a request draft from a worktree', await runGuard(role, { tool_name: 'Write', tool_input: { file_path: draft, content: 'x' }, cwd: worktree }), 0);
    expectStatus('git log', await runGuard(role, { tool_name: 'Bash', tool_input: { command: 'git log --oneline -1' }, cwd: main }), 0);
    expectStatus('work-item list', await runGuard(role, { tool_name: 'Bash', tool_input: { command: `(cd ${main} && sdlc work-item list --json)` }, cwd: main }), 0);
    // Blocked: filing the request itself, in any form.
    for (const command of [`sdlc work-item new --title t --request ${draft}`, `(cd ${main} && sdlc work-item new --title t --request ${draft})`]) {
      expectStatus(command, await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main }), 2);
    }
    // Blocked: every other file, in the temporary directory, the sdlc repository or another repository, and an
    // Edit of a draft.
    const files = [
      join(tmpdir(), 'sdlc-stability-improver-request.md'), join(agentsDirectory, 'sdlc-planner.md'),
      join(repositoryRoot, '.docs', 'process-reviews', 'state.json'), join(repositoryRoot, 'src', 'cli', 'main.ts'),
      join(main, 'README.md'), join(worktree, 'README.md'), join(worktree, '.claude', '.scratch', 'WI-0001', 'notes.md'),
    ];
    expectStatus('Edit of a request draft', await runGuard(role, { tool_name: 'Edit', tool_input: { file_path: draft }, cwd: main }), 2);
    for (const file of files) {
      for (const tool of ['Edit', 'Write']) {
        expectStatus(`${tool} ${file}`, await runGuard(role, { tool_name: tool, tool_input: { file_path: file }, cwd: main }), 2);
      }
    }
    // Blocked: every other repository change, including starting or editing a work item.
    for (const command of ['git commit -m x', 'git switch -c x', 'git merge master', 'sdlc work-item start --work-item WI-0001', 'sdlc work-item new edit --work-item WI-0001 --title t']) {
      expectStatus(command, await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main }), 2);
    }
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-AMEND-BLOCKED
  it('WI-0133-10000000_TC-AMEND-BLOCKED blocks git commit --amend on master for an integrator that holds the integrator lock', async () => {
    const { main, worktree } = await primaryFixture({ lock: true });
    const cases: Array<[string, string]> = [
      ['git commit --amend -m fixed', main],
      ['git commit --amend --no-edit', main],
      [`cd ${main} && git commit --amend -m fixed`, worktree],
      [`git -C ${main} commit --amend -m fixed`, worktree],
    ];
    for (const [command, cwd] of cases) {
      const result = await runGuard('integrator', { tool_name: 'Bash', tool_input: { command }, cwd });
      expect(result.status, `${command} in ${cwd}`).toBe(2);
      expectReplacementReason(result.stderr, `${command} in ${cwd}`);
    }
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-BRANCH-MOVES-BLOCKED
  it('WI-0133-10000000_TC-BRANCH-MOVES-BLOCKED blocks moving master off its tip with update-ref, branch -f and reset, and deleting it', async () => {
    const { main, worktree, tip, beside } = await primaryFixture({ lock: true });
    const cases: Array<[string, string]> = [
      [`git update-ref refs/heads/master ${beside} ${tip}`, main],
      [`git update-ref HEAD ${beside}`, main],
      ['git reset --hard HEAD~1', main],
      [`git reset --soft ${beside}`, main],
      [`git update-ref refs/heads/master ${beside}`, worktree],
      [`git branch -f master ${beside}`, worktree],
      ['git update-ref -d refs/heads/master', worktree],
      ['git branch -D master', worktree],
      // Targets the guard cannot resolve to a commit before the command runs.
      [`NEW=$(git commit-tree HEAD^{tree} -p HEAD~1 -m fixed) && git update-ref refs/heads/master "$NEW" ${tip}`, main],
      ['git reset --hard "$OLD"', main],
      ['git reset --hard HEAD@{1}', main],
    ];
    for (const [command, cwd] of cases) {
      const result = await runGuard('integrator', { tool_name: 'Bash', tool_input: { command }, cwd });
      expect(result.status, `${command} in ${cwd}`).toBe(2);
      expectReplacementReason(result.stderr, `${command} in ${cwd}`);
    }
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-EVERY-ROLE-BLOCKED
  it('WI-0133-10000000_TC-EVERY-ROLE-BLOCKED blocks an amend and a replacing update-ref on master for every guard role, also for another agent\'s call', async () => {
    const { main, tip, beside } = await primaryFixture({ lock: true });
    const { ROLES, decide } = await import(guardPath) as GuardModule & { readonly ROLES: readonly string[] };
    expect(ROLES.length, 'the guard exports its roles').toBeGreaterThan(0);
    const commands = ['git commit --amend -m fixed', `git update-ref refs/heads/master ${beside} ${tip}`];
    for (const role of ROLES) {
      for (const command of commands) {
        const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
        expect(result.status, `${role}: ${command}`).toBe(2);
        expect(result.stderr, `${role}: ${command}`).toContain('never amended or replaced');
        // The hook names another calling agent than its --agent: only the rules for every agent apply.
        const input = { tool_name: 'Bash', tool_input: { command }, cwd: main, agent_type: 'sdlc-integrator', agent_id: 'a1' };
        expect(decide(role, input, 'sdlc-claude-entry'), `${role}, another agent's call: ${command}`).toContain('never amended or replaced');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0196-10000000_TC-UNQUOTED-PUSH-BLOCKED
  it('WI-0196-10000000_TC-UNQUOTED-PUSH-BLOCKED blocks a push whose -C value is an unquoted $(...) or backquoted command, for every role', async () => {
    const { main } = await fixtureRepository();
    const { ROLES } = await import(guardPath) as GuardModule & { readonly ROLES: readonly string[] };
    expect(ROLES.length, 'the guard exports its roles').toBeGreaterThan(0);
    for (const role of ROLES) {
      for (const command of ['git -C $(pwd) push origin master', 'git -C `pwd` push origin master']) {
        const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
        expect(result.status, `${role}: ${command}`).toBe(2);
        expect(result.stderr, `${role}: ${command}`).toContain('pushing is never allowed');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-FORWARD-MOVES-ALLOWED
  it('WI-0133-10000000_TC-FORWARD-MOVES-ALLOWED keeps the integrator\'s merge under the lock, forward moves of master, and the sdlc CLI calls allowed', async () => {
    const { main, worktree, tip, child } = await primaryFixture({ lock: false });
    const bash = (role: string, command: string, cwd = main) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd });
    const withoutLock = await bash('integrator', 'git merge --no-ff WI-0001-feature');
    expect(withoutLock.status, 'merge without the integrator lock').toBe(2);
    expect(withoutLock.stderr, 'merge without the integrator lock').toContain('take the integrator lock');
    await mkdir(join(main, '.git', 'sdlc-integrator.lock'));
    const decisions: Record<string, number> = {};
    for (const command of [
      'git merge --no-ff WI-0001-feature',
      `git update-ref refs/heads/master ${child} ${tip}`,
      'git reset --hard',
      'git reset -- README.md',
      `git reset --hard ${child}`,
    ]) {
      decisions[`integrator: ${command}`] = (await bash('integrator', command)).status;
    }
    decisions[`integrator in the worktree: git branch -f master ${child}`] = (await bash('integrator', `git branch -f master ${child}`, worktree)).status;
    decisions['implementer: sdlc work-item start --work-item WI-0001 --json'] = (await bash('implementer', 'sdlc work-item start --work-item WI-0001 --json')).status;
    expect(decisions, 'every call is allowed (status 0)').toEqual(Object.fromEntries(Object.keys(decisions).map((key) => [key, 0])));
    expect(Object.keys(decisions)).toHaveLength(7);
    // WI-0232 blocks `sdlc work-item new` for every role (no agent files requests); this rule leaves that decision as it was.
    const filing = await bash('integrator', 'sdlc work-item new --title x --request y.md');
    expect(filing.status, 'sdlc work-item new keeps the decision of WI-0232').toBe(2);
    expect(filing.stderr, 'sdlc work-item new keeps the reason of WI-0232').toContain('no agent files work-item requests');
    expect(filing.stderr, 'sdlc work-item new is not blocked by this rule').not.toContain('never amended or replaced');
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-CONTEXT-BRANCH-AMEND-ALLOWED
  it('WI-0133-10000000_TC-CONTEXT-BRANCH-AMEND-ALLOWED keeps amending and resetting on context and planning branches allowed', async () => {
    const { main, worktree } = await primaryFixture({ lock: false });
    await writeFile(join(worktree, 'feature.txt'), 'feature\n');
    await git(worktree, ['add', '--', 'feature.txt']);
    await git(worktree, ['commit', '--quiet', '-m', 'feature']);
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0002-planning', planning]);
    const decisions: Record<string, number> = {};
    const decideIn = async (role: string, command: string, cwd: string, label: string) => {
      decisions[`${role} ${label}: ${command}`] = (await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd })).status;
    };
    await decideIn('implementer', 'git commit --amend -m x', worktree, 'in its worktree');
    await decideIn('implementer', 'git reset --hard HEAD~1', worktree, 'in its worktree');
    await decideIn('implementer', `git -C ${worktree} commit --amend -m x`, main, 'from the main checkout');
    await decideIn('planner', 'git commit --amend -m x', planning, 'in its planning worktree');
    await decideIn('planner', 'git reset --soft "$(git merge-base HEAD master)"', planning, 'in its planning worktree');
    expect(Object.keys(decisions)).toHaveLength(5);
    expect(decisions, 'every call is allowed (status 0)').toEqual(Object.fromEntries(Object.keys(decisions).map((key) => [key, 0])));
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-SELF-MADE-ALLOWED
  it('WI-0133-10000000_TC-SELF-MADE-ALLOWED keeps amending and resetting master in a repository an agent created for itself allowed', async () => {
    const { worktree } = await primaryFixture({ lock: false });
    const scratchRepository = join(worktree, '.claude', '.scratch', 'WI-0001', 'repro');
    await ownRepository(scratchRepository);
    const temporary = await mkdtemp(join(tmpdir(), 'sdlc-agent-guard-own-'));
    temporaryDirectories.push(temporary);
    await ownRepository(temporary);
    for (const command of [
      `git -C ${scratchRepository} commit --amend -m x`,
      `cd ${temporary} && git commit --amend -m x`,
      `cd ${temporary} && git reset --hard HEAD~1`,
    ]) {
      expect((await runGuard('implementer', { tool_name: 'Bash', tool_input: { command }, cwd: worktree })).status, command).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-RESOLVED-AS-WI-0126
  it('WI-0133-10000000_TC-RESOLVED-AS-WI-0126 resolves the changed repository from --git-dir and GIT_DIR, as WI-0126 does', async () => {
    const { main, worktree, beside } = await primaryFixture({ lock: true });
    const own = join(worktree, '.claude', '.scratch', 'WI-0001', 'own');
    await ownRepository(own);
    for (const command of [
      `git --git-dir=${join(main, '.git')} commit --amend -m fixed`,
      `cd ${own} && GIT_DIR=${join(main, '.git')} git update-ref refs/heads/master ${beside}`,
    ]) {
      const result = await runGuard('integrator', { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
      expect(result.status, command).toBe(2);
      expectReplacementReason(result.stderr, command);
    }
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-BLOCK-LOGGED
  it('WI-0133-10000000_TC-BLOCK-LOGGED names the block of an amend on master on stderr and writes it to the event log', async () => {
    const { main } = await primaryFixture({ lock: true });
    const log = join(main, '.git', 'sdlc-orchestrator', 'events.jsonl');
    const lines = async () => (existsSync(log) ? (await readFile(log, 'utf8')).split('\n').filter(Boolean) : []);
    const before = await lines();
    const input = { session_id: 'wi-0133-test', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git commit --amend -m fixed' }, cwd: main };
    const run = await new Promise<{ status: number; stderr: string }>((resolveRun) => {
      const child = execFile(process.execPath, [guardPath, 'integrator'], (error, _stdout, stderr) => resolveRun({ status: error ? Number((error as { code?: number }).code) : 0, stderr }));
      child.stdin?.end(JSON.stringify(input));
    });
    expect(run.status, 'exit status').toBe(2);
    expectReplacementReason(run.stderr, 'stderr');
    const after = await lines();
    expect(after.length, 'one more event').toBe(before.length + 1);
    const event = JSON.parse(after[after.length - 1]) as Record<string, unknown>;
    expect({ type: event.type, role: event.role, tool: event.tool }).toEqual({ type: 'guard-block', role: 'integrator', tool: 'Bash' });
    expect(typeof event.reason, 'event reason').toBe('string');
    expectReplacementReason(String(event.reason), 'event reason');
    expect(run.stderr, 'stderr names the logged reason').toContain(String(event.reason));
  });

  // SDLC-TEST-CASE: WI-0133-10000000_TC-CUT-SHORT-TARGETS-BLOCKED
  it('WI-0133-10000000_TC-CUT-SHORT-TARGETS-BLOCKED blocks a target the command splitter cut short at a brace, and reads redirections as no target', async () => {
    const { main, worktree } = await primaryFixture({ lock: true });
    const cases: Array<[string, string]> = [
      ['git reset --hard @{1}', main],
      ['git reset --hard @{u}', main],
      ['git update-ref refs/heads/master @{1}', main],
      ['git reset --hard HEAD~1 2>/dev/null', main],
      ['git branch -f master @{u}', worktree],
    ];
    for (const [command, cwd] of cases) {
      const result = await runGuard('integrator', { tool_name: 'Bash', tool_input: { command }, cwd });
      expect(result.status, `${command} in ${cwd}`).toBe(2);
      expectReplacementReason(result.stderr, `${command} in ${cwd}`);
    }
    expect((await runGuard('integrator', { tool_name: 'Bash', tool_input: { command: 'git reset --hard 2>/dev/null' }, cwd: main })).status, 'git reset --hard 2>/dev/null').toBe(0);
  });

  // SDLC-TEST-CASE: WI-0196-10000000_TC-UNQUOTED-SHARED-CONFIG
  it('WI-0196-10000000_TC-UNQUOTED-SHARED-CONFIG blocks a shared configuration write, and allows a read, whose -C value is an unquoted $(...) or backquoted command', async () => {
    const { worktree } = await fixtureRepository();
    const decideIn = (command: string) => runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
    for (const command of [
      'git -C $(git rev-parse --show-toplevel) config --unset remote.origin.url',
      'git -C `git rev-parse --show-toplevel` config --unset remote.origin.url',
    ]) {
      const result = await decideIn(command);
      expect(result.status, command).toBe(2);
      expectSharedConfigReason(result.stderr, command);
    }
    for (const command of [
      'git -C $(git rev-parse --show-toplevel) config --get remote.origin.url',
      'git -C `git rev-parse --show-toplevel` config --get remote.origin.url',
    ]) {
      expect((await decideIn(command)).status, command).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0196-10000000_TC-SUBSTITUTION-ANALYSED
  it('WI-0196-10000000_TC-SUBSTITUTION-ANALYSED still finds a Git call inside an unquoted substitution, also with a substitution nested in it', async () => {
    const { main, worktree } = await fixtureRepository();
    for (const command of [
      'echo $(git push origin master)',
      'echo `git push origin master`',
      'echo $(git push origin $(git branch --show-current))',
    ]) {
      const result = await runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd: main });
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain('pushing is never allowed');
    }
    const command = 'echo $(git config --unset remote.origin.url)';
    const result = await runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
    expect(result.status, command).toBe(2);
    expectSharedConfigReason(result.stderr, command);
  });

  // SDLC-TEST-CASE: WI-0198-10000000_TC-EXPANSION-STAYS-IN-WORD
  it('WI-0198-10000000_TC-EXPANSION-STAYS-IN-WORD keeps an unquoted ${...} expansion in its word and the simple command continues after it', async () => {
    const { simpleCommands } = await import(guardPath) as { simpleCommands(command: string): string[][] };
    const expansion = [['git', '-C', '${HOME}/x', 'push', 'origin', 'master']];
    expect(simpleCommands('git -C ${HOME}/x push origin master'), 'expansion at the start of a word').toEqual(expansion);
    expect(simpleCommands('git -C "${HOME}/x" push origin master'), 'quoted expansion').toEqual(expansion);
    expect(simpleCommands('git -C /a/${NAME}/b push origin master'), 'expansion in the middle of a word').toEqual([['git', '-C', '/a/${NAME}/b', 'push', 'origin', 'master']]);
  });

  // SDLC-TEST-CASE: WI-0198-10000000_TC-NESTED-EXPANSION-MATCHED
  it('WI-0198-10000000_TC-NESTED-EXPANSION-MATCHED does not end an unquoted ${...} at a nested, quoted or escaped brace, and splits an unterminated ${ as before', async () => {
    const { simpleCommands } = await import(guardPath) as { simpleCommands(command: string): string[][] };
    const split = (value: string) => simpleCommands(`git -C ${value} push origin master`);
    expect(split('${A:-"${B}"}/x'), 'nested expansion inside double quotes').toEqual([['git', '-C', '${A:-"${B}"}/x', 'push', 'origin', 'master']]);
    expect(split('${A:-${B}}/x'), 'nested expansion').toEqual([['git', '-C', '${A:-${B}}/x', 'push', 'origin', 'master']]);
    expect(split('${A:-"}"}/x'), 'quoted brace').toEqual([['git', '-C', '${A:-"}"}/x', 'push', 'origin', 'master']]);
    expect(simpleCommands('git -C ${A push origin master'), 'unterminated expansion').toEqual([['git', '-C', '$'], ['A', 'push', 'origin', 'master']]);
  });

  // SDLC-TEST-CASE: WI-0198-10000000_TC-PUSH-THROUGH-EXPANSION-BLOCKED
  it('WI-0198-10000000_TC-PUSH-THROUGH-EXPANSION-BLOCKED blocks a push whose -C value contains an unquoted ${...} for every role, and still allows a read-only call', async () => {
    const { ROLES } = await import(guardPath) as { ROLES: readonly string[] };
    const { main } = await fixtureRepository();
    const decide = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    expect(ROLES.length, 'the guard exports its roles').toBeGreaterThan(0);
    for (const role of ROLES) {
      const reference = await decide(role, 'git -C "$HOME/x" push origin master');
      expect(reference.status, `${role}: "$HOME/x"`).toBe(2);
      expect(reference.stderr, `${role}: the reason names pushing`).toMatch(/push/iu);
      for (const command of ['git -C ${HOME}/x push origin master', 'git -C "${HOME}/x" push origin master', 'git -C $HOME/x push origin master']) {
        const result = await decide(role, command);
        expect(result.status, `${role}: ${command}`).toBe(2);
        expect(result.stderr, `${role}: ${command} reason`).toBe(reference.stderr);
      }
      expect((await decide(role, 'git -C ${HOME}/x status --short')).status, `${role}: read-only call`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0198-10000000_TC-COMMAND-GROUP-SEPARATES
  it('WI-0198-10000000_TC-COMMAND-GROUP-SEPARATES still ends a simple command at the braces of a command group', async () => {
    const { simpleCommands } = await import(guardPath) as { simpleCommands(command: string): string[][] };
    expect(simpleCommands('{ git push; }'), 'one command in a group').toEqual([['git', 'push']]);
    expect(simpleCommands('{ git status; git push origin master; }'), 'two commands in a group').toEqual([['git', 'status'], ['git', 'push', 'origin', 'master']]);
    const { main } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0002-planning', planning]);
    const decide = (command: string) => runGuard('planner', { tool_name: 'Bash', tool_input: { command }, cwd: planning });
    const plain = await decide(`cd ${main} && git commit -m x`);
    expect(plain.status, 'commit in the main checkout').toBe(2);
    const grouped = await decide(`{ cd ${main} && git commit -m x; }`);
    expect(grouped.status, 'grouped commit in the main checkout').toBe(2);
    expect(grouped.stderr, 'the same reason').toBe(plain.stderr);
  });

  // SDLC-TEST-CASE: WI-0198-10000000_TC-SUBSTITUTION-IN-EXPANSION-SPLITS
  it('WI-0198-10000000_TC-SUBSTITUTION-IN-EXPANSION-SPLITS keeps a command substitution inside an unquoted ${...} visible to the guard rules', async () => {
    const { simpleCommands, ROLES } = await import(guardPath) as { simpleCommands(command: string): string[][]; ROLES: readonly string[] };
    const push = ['git', 'push', 'origin', 'master'];
    expect(simpleCommands('echo ${x:-$(git push origin master)}'), 'substitution').toContainEqual(push);
    expect(simpleCommands('echo ${x:-`git push origin master`}'), 'backquotes').toContainEqual(push);
    expect(simpleCommands('echo ${x:-${y:-$(git push origin master)}}'), 'nested expansion and substitution').toContainEqual(push);
    expect(simpleCommands('echo ${ git push origin master; }'), 'command block').toContainEqual(push);
    expect(simpleCommands('echo ${x:-<(git push origin master)}'), 'process substitution').toContainEqual(push);
    expect(simpleCommands('git -C ${HOME}/x push origin master'), 'an expansion without a substitution is still kept').toEqual([['git', '-C', '${HOME}/x', 'push', 'origin', 'master']]);
    const { main } = await fixtureRepository();
    const decide = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    const script = join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');
    const mergeAsIs = `node ${script} merge-as-is --work-item WI-0001 --reason "the user decided"`;
    for (const role of ROLES) {
      const nestedPush = 'git push origin master $(date)';
      const reference = await decide(role, `echo $(${nestedPush})`);
      expect(reference.status, `${role}: push in a substitution`).toBe(2);
      for (const command of [`echo \${x:-$(${nestedPush})}`, `echo \${x:-\`git push origin master\`}`, 'echo ${ git push origin master; }', 'echo ${x:-<(git push origin master)}']) {
        const result = await decide(role, command);
        expect(result.status, `${role}: ${command}`).toBe(2);
        expect(result.stderr, `${role}: ${command} reason`).toBe(reference.stderr);
      }
      for (const command of [`echo \${x:-$(${mergeAsIs})}`, `echo \${x:-\`${mergeAsIs}\`}`]) {
        expect((await decide(role, command)).status, `${role}: ${command}`).toBe(role === 'dispatcher' ? 0 : 2);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0199-10000000_TC-QUOTED-WORDS-NOT-REDIRECTIONS
  it('WI-0199-10000000_TC-QUOTED-WORDS-NOT-REDIRECTIONS blocks shared configuration writes whose value was quoted in its leading < or >, and still allows redirected reads', async () => {
    const { worktree } = await fixtureRepository();
    for (const role of ['implementer', 'planner']) {
      const decideIn = (command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: worktree });
      for (const command of [
        'git config user.email "<me@example.invalid>"',
        'git config user.name ">x"',
        'git config user.name \'<\'x',
        'git config user.name \\>x',
        'git config user.name "2>x"',
      ]) {
        const result = await decideIn(command);
        expect(result.status, `${role}: ${command}`).toBe(2);
        expectSharedConfigReason(result.stderr, `${role}: ${command}`);
      }
      for (const command of [
        'git config user.name 2>/dev/null',
        'git config user.name > out.txt',
        'git config remote.origin.url 2>/dev/null',
        'git config remote.origin.url > out.txt',
        'git config --type bool --default false core.bare 2>&1',
        'git config user.name >> out.txt 2>&1',
      ]) {
        expect((await decideIn(command)).status, `${role}: ${command}`).toBe(0);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0198-10000000_TC-CALL-AFTER-EXPANSION-VISIBLE
  it('WI-0198-10000000_TC-CALL-AFTER-EXPANSION-VISIBLE keeps a call that follows an unquoted ${...}, or sits in its default word, visible to the guard rules', async () => {
    const { simpleCommands, ROLES } = await import(guardPath) as { simpleCommands(command: string): string[][]; ROLES: readonly string[] };
    expect(simpleCommands('${x} sh -c "git push origin master"'), 'after a leading expansion word').toEqual([['$'], ['x'], ['sh', '-c', 'git push origin master']]);
    expect(simpleCommands('env ${x} sh -c "git push origin master"'), 'after a wrapper').toEqual([['env', '$'], ['x'], ['sh', '-c', 'git push origin master']]);
    expect(simpleCommands('${x:- git push origin master}'), 'default word that starts with whitespace').toContainEqual(['x:-', 'git', 'push', 'origin', 'master']);
    expect(simpleCommands('git -C ${x} sh -c "git push origin master"'), 'after the expansion of a Git call').toContainEqual(['sh', '-c', 'git push origin master']);
    expect(simpleCommands('git -C ${HOME}/x push origin master'), 'the Git call that continues after the expansion is kept').toEqual([['git', '-C', '${HOME}/x', 'push', 'origin', 'master']]);
    const { main } = await fixtureRepository();
    const decide = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    const script = join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');
    const mergeAsIs = `node ${script} merge-as-is --work-item WI-0001 --reason "the user decided"`;
    const cases: Array<[string, string]> = [
      ['sh -c "git push origin master"', '${x} sh -c "git push origin master"'],
      ['sh -c "git push origin master"', 'env ${x} sh -c "git push origin master"'],
      ['sh -c "git push origin master"', 'sudo -u root ${x} sh -c "git push origin master"'],
      ['sh -c "git push origin master"', 'git -C ${x} sh -c "git push origin master"'],
      ['sdlc work-item new --title t', '${x} sdlc work-item new --title t'],
      ['sdlc work-item new --title t', 'sudo ${x} sdlc work-item new --title t'],
      ['git push origin master', '${x:- git push origin master}'],
      ['git push origin master', 'eval ${x:- git push origin master}'],
      ['git push origin master', 'echo ${x:+ git push origin master}'],
      [`bash -c "${mergeAsIs}"`, `\${x} bash -c "${mergeAsIs}"`],
      [mergeAsIs, `\${x:=  ${mergeAsIs} }`],
    ];
    for (const role of ROLES) {
      for (const [plain, hidden] of cases) {
        const reference = await decide(role, plain);
        const result = await decide(role, hidden);
        expect(result.status, `${role}: ${hidden}`).toBe(reference.status);
        expect(result.stderr, `${role}: ${hidden} reason`).toBe(reference.stderr);
        if (!plain.includes('merge-as-is') || role !== 'dispatcher') expect(reference.status, `${role}: ${plain}`).toBe(2);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0245-10000000_TC-REQUEST-COMMANDS
  it('WI-0245-10000000_TC-REQUEST-COMMANDS allows the request\'s single-quoted backticks and blocks its double-quoted and unquoted ones for every role', async () => {
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    const { main } = await fixtureRepository();
    const allowed = ['echo \'a `git push` b\'', 'sed -i \'s/x `git push` y/z/\' f.txt'];
    const blocked = ['echo "a `git push` b"', 'echo a `git push` b'];
    const decisions: string[] = [];
    const expected: string[] = [];
    for (const role of ROLES) {
      for (const command of allowed) {
        decisions.push(`${role}: ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
        expected.push(`${role}: ${command}: 0`);
      }
      for (const command of blocked) {
        const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
        decisions.push(`${role}: ${command}: ${result.status} ${result.stderr.includes('pushing is never allowed')}`);
        expected.push(`${role}: ${command}: 2 true`);
      }
    }
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0245-10000000_TC-QUOTE-STATE-ROWS
  it('WI-0245-10000000_TC-QUOTE-STATE-ROWS tracks single and double quotes as the shell does and still analyses a single-quoted shell command line, for every role', async () => {
    const guardModulePath = guardPath;
    const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
    const { main } = await fixtureRepository();
    const allowed = ['echo \'"a `git push` b"\''];
    const blocked = ['echo "a\'b `git push` c\'d"', 'bash -c \'echo `git push`\''];
    const decisions: string[] = [];
    const expected: string[] = [];
    for (const role of ROLES) {
      for (const command of allowed) {
        decisions.push(`${role}: ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
        expected.push(`${role}: ${command}: 0`);
      }
      for (const command of blocked) {
        const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
        decisions.push(`${role}: ${command}: ${result.status} ${result.stderr.includes('pushing is never allowed')}`);
        expected.push(`${role}: ${command}: 2 true`);
      }
    }
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0199-10000000_TC-QUOTED-BRANCH-TARGETS-BLOCKED
  it('WI-0199-10000000_TC-QUOTED-BRANCH-TARGETS-BLOCKED blocks a move of master whose target is a word that was quoted in its leading < or >', async () => {
    const { main } = await primaryFixture({ lock: true });
    for (const command of [
      'git reset --hard ">x"',
      'git reset --hard \'<\'x',
      'git branch -f master \\>x',
      'git update-ref refs/heads/master ">x"',
    ]) {
      const result = await runGuard('integrator', { tool_name: 'Bash', tool_input: { command }, cwd: main });
      expect(result.status, command).toBe(2);
      expectReplacementReason(result.stderr, command);
    }
  });

  /** A fixture repository with a WI-0001-planning worktree next to the WI-0001-feature worktree. */
  async function heredocFixture() {
    const { main, worktree } = await fixtureRepository();
    const planning = join(main, '..', 'planning');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'WI-0001-planning', planning]);
    const scratch = (root: string, file: string) => join(root, '.claude', '.scratch', 'WI-0001', file);
    const bash = (role: string, command: string, cwd: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd });
    return { base: join(main, '..'), main, worktree, planning, scratch, bash };
  }

  const PLANNER_REBASE = 'the planner never rebases or cherry-picks';
  const PUSH = 'pushing is never allowed';

  // SDLC-TEST-CASE: WI-0102-10000000_TC-OBSERVED-DATA-HEREDOCS
  it('WI-0102-10000000_TC-OBSERVED-DATA-HEREDOCS allows the data heredocs the request reports as false blocks', async () => {
    const { main, worktree, planning, scratch, bash } = await heredocFixture();
    const message = 'WI-0001: review: inspect the change\n\nThe integrator ran git rebase master before the merge.';
    const calls: Array<readonly [string, string, string, string]> = [
      ['(a) planner script naming git worktree add', 'planner', planning,
        `cat > ${scratch(planning, 'x.py')} <<'EOF'\nimport subprocess\n# creates the context worktree: git worktree add ../x WI-0001-x\nsubprocess.run(['git', 'worktree', 'add', '../x', 'WI-0001-x'], check=True)\nEOF`],
      ['(b) reviewer message file', 'reviewer', worktree, `cat > ${scratch(worktree, 'msg.txt')} <<'EOF'\n${message}\nEOF`],
      ['(b) reviewer commit -F -', 'reviewer', worktree, `git commit -F - <<'EOF'\n${message}\nEOF`],
      ['(b) reviewer commit -m "$(cat <<EOF)"', 'reviewer', worktree, `git commit -m "$(cat <<'EOF'\n${message}\nEOF\n)"`],
      ['(c) planner script through a variable, from the main checkout', 'planner', main,
        `S=${join(planning, '.claude', '.scratch', 'WI-0001')}; cat > $S/planner-repro.sh <<'EOF'\n#!/bin/sh\ngit commit -m x\nEOF`],
      ['(d) steward script quoting --no-verify', 'steward', main,
        'python3 - <<\'EOF\'\n# the guard blocks git commit --no-verify\nNOTE = \'agents never run `git commit --no-verify`\'\nprint(NOTE)\nEOF'],
      ['unquoted delimiter, plain line', 'planner', planning, `cat > ${scratch(planning, 'x.txt')} <<EOF\ngit rebase master\nEOF`],
    ];
    for (const [label, role, cwd, command] of calls) {
      const result = await bash(role, command, cwd);
      expect(result.status, `${label}: ${result.stderr}`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-SHELL-HEREDOCS-ANALYSED
  it('WI-0102-10000000_TC-SHELL-HEREDOCS-ANALYSED analyses a heredoc that a shell reads or evaluates', async () => {
    const { planning, bash } = await heredocFixture();
    for (const command of [
      'bash <<\'EOF\'\ngit rebase master\nEOF',
      'cat <<\'EOF\' | sh\ngit rebase master\nEOF',
      'eval "$(cat <<\'EOF\'\ngit rebase master\nEOF\n)"',
    ]) {
      const result = await bash('planner', command, planning);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PLANNER_REBASE);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-UNQUOTED-SUBSTITUTION-ANALYSED
  it('WI-0102-10000000_TC-UNQUOTED-SUBSTITUTION-ANALYSED analyses the command substitutions of an unquoted data heredoc', async () => {
    const { planning, scratch, bash } = await heredocFixture();
    const result = await bash('planner', `cat > ${scratch(planning, 'x.txt')} <<EOF\nbuilt from $(git push origin master)\nEOF`, planning);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(PUSH);
    // A substitution whose text holds a quoted `)`: bash ends it after the quote, and runs the line after EOF.
    for (const command of [
      `cat > ${scratch(planning, 'x.txt')} <<EOF\n$(echo ')')\nEOF\ngit push origin master`,
      'git commit -F - <<EOF\nfix $(printf \')\')\nEOF\ngit push origin master',
    ]) {
      const after = await bash('planner', command, planning);
      expect(after.status, command).toBe(2);
      expect(after.stderr, command).toContain(PUSH);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-UNTOLD-HEREDOC-ANALYSED
  it('WI-0102-10000000_TC-UNTOLD-HEREDOC-ANALYSED analyses a heredoc whose reader or target the guard cannot tell', async () => {
    const { planning, bash } = await heredocFixture();
    for (const command of ['$RUNNER <<\'EOF\'\ngit rebase master\nEOF', 'cat > $TARGET/x.txt <<\'EOF\'\ngit rebase master\nEOF']) {
      const result = await bash('planner', command, planning);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PLANNER_REBASE);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-REDIRECT-TARGET-WRITE-RULES
  it('WI-0102-10000000_TC-REDIRECT-TARGET-WRITE-RULES applies the role\'s write rules to the file a data heredoc is redirected into', async () => {
    const { base, main, planning, scratch, bash } = await heredocFixture();
    for (const target of [join(main, 'notes.txt'), join(planning, 'src', 'a.ts')]) {
      const write = await runGuard('planner', { tool_name: 'Write', tool_input: { file_path: target }, cwd: planning });
      const redirect = await bash('planner', `cat > ${target} <<'EOF'\nhello\nEOF`, planning);
      expect(write.status, `Write ${target}`).toBe(2);
      expect(redirect.status, `redirect into ${target}`).toBe(2);
      expect(redirect.stderr, `redirect into ${target}`).toBe(write.stderr);
    }
    for (const command of [
      `cat > ${scratch(planning, 'notes.txt')} <<'EOF'\nhello\nEOF`,
      `cd ${base} && cat > notes.txt <<'EOF'\nhello\nEOF`,
      'cat > /dev/null <<\'EOF\'\nhello\nEOF',
    ]) {
      const result = await bash('planner', command, planning);
      expect(result.status, `${command}: ${result.stderr}`).toBe(0);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-RUNNING-COMMANDS-ANALYSED
  it('WI-0102-10000000_TC-RUNNING-COMMANDS-ANALYSED decides the commands around a data heredoc as today', async () => {
    const { main, planning, scratch, bash } = await heredocFixture();
    const file = scratch(planning, 'x.txt');
    for (const command of [`cat > ${file} <<'EOF' && git push origin master\nhello\nEOF`, `cat > ${file} <<'EOF'\nhello\nEOF\ngit push origin master`]) {
      const result = await bash('planner', command, planning);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PUSH);
    }
    const commit = await bash('planner', 'git commit -F - <<\'EOF\'\nplan\nEOF', main);
    expect(commit.status).toBe(2);
    expect(commit.stderr).toContain('the planner runs git commit only in its planning worktree');
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-REDEFINED-READER-ANALYSED
  it('WI-0102-10000000_TC-REDEFINED-READER-ANALYSED analyses a heredoc whose reader the command line makes run a shell', async () => {
    const { base, planning, bash } = await heredocFixture();
    const heredoc = '<<\'EOF\'\ngit push origin master\nEOF';
    for (const command of [
      `git -c alias.x='!sh' x ${heredoc}`,
      `git x ${heredoc}`,
      `shopt -s expand_aliases\nalias cat=sh\ncat ${heredoc}`,
      `BASH_CMDS[cat]=/bin/sh; cat ${heredoc}`,
      `PATH=${base}:$PATH cat ${heredoc}`,
      `./cat ${heredoc}`,
    ]) {
      const result = await bash('planner', command, planning);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PUSH);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-GIT-OPTION-SUBSTITUTION-ANALYSED
  it('WI-0102-10000000_TC-GIT-OPTION-SUBSTITUTION-ANALYSED analyses a heredoc in a command substitution that supplies a git option before the subcommand', async () => {
    const { worktree, bash } = await heredocFixture();
    for (const command of [
      'git -c "$(cat <<\'EOF\'\ncore.hooksPath=/dev/null\nEOF\n)" commit -m x',
      'git --config-env="$(cat <<\'EOF\'\ncore.hooksPath=HP\nEOF\n)" commit -m x',
    ]) {
      const result = await bash('implementer', command, worktree);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain('redirecting core.hooksPath bypasses the Git hooks');
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-HEREDOC-END-ANALYSED
  it('WI-0102-10000000_TC-HEREDOC-END-ANALYSED analyses a command line whose heredoc bash may end on another line', async () => {
    const { worktree, scratch, bash } = await heredocFixture();
    const file = scratch(worktree, 'x.txt');
    const push = 'git push origin master';
    for (const command of [
      `cat > ${file} <<EOF\nEO\\\nF\n${push}\nEOF`,
      `cat > ${file} <<-EOF\n\tEO\\\nF\n${push}\nEOF`,
      `cat > ${file} <<$'EOF'\nhello\nEOF\n${push}\n$EOF`,
      `cat > ${file} <<$"EOF"\nhello\nEOF\n${push}\n$EOF`,
      `git commit -m "$(cat <<'EOF'\nmsg\nEOF)"\n${push}\nEOF\n)"`,
      `cat > ${file} <<'EOF'\n EOF\n${push}\nEOF`,
    ]) {
      const result = await bash('implementer', command, worktree);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PUSH);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-CONFIGURED-READER-ANALYSED
  it('WI-0102-10000000_TC-CONFIGURED-READER-ANALYSED analyses a heredoc whose reader an editor, configuration, or the shell can make run its input', async () => {
    const { worktree, bash } = await heredocFixture();
    const heredoc = '<<\'EOF\'\ngit push origin master\nEOF';
    for (const command of [
      `GIT_EDITOR=sh git commit -e -F - ${heredoc}`,
      `export GIT_EDITOR=sh; git commit -e -F - ${heredoc}`,
      `git commit ${heredoc}`,
      `git config gpg.program sh; git config commit.gpgSign true; git commit -F - ${heredoc}`,
      `X=PA; Y=TH; declare "$X$Y=/tmp/evil"; cat ${heredoc}`,
      `X=PA; Y=TH; printf -v "$X$Y" /tmp/evil; cat ${heredoc}`,
      `X=PA; Y=TH; (( $X$Y = 1 )); cat ${heredoc}`,
      `D=declare; $D "$X$Y=/tmp/evil"; cat ${heredoc}`,
      `python3 -c 'import os, sys; os.system(sys.stdin.read())' ${heredoc}`,
    ]) {
      const result = await bash('implementer', command, worktree);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PUSH);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-ANSI-C-QUOTING-ANALYSED
  it('WI-0102-10000000_TC-ANSI-C-QUOTING-ANALYSED analyses a command line with ANSI-C quoting', async () => {
    const { worktree, scratch, bash } = await heredocFixture();
    // bash reads `$'\' ; cat <<EOF # '` as one string, so there is no heredoc, and it runs the push line.
    for (const command of [
      'echo $\'\\\' ; cat <<EOF # \' #\'\ngit push origin master\nEOF',
      `echo $'\\' ; cat > ${scratch(worktree, 'x.txt')} <<EOF # ' #'\ngit push origin master\nEOF`,
    ]) {
      const result = await bash('implementer', command, worktree);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain(PUSH);
    }
  });

  // SDLC-TEST-CASE: WI-0102-10000000_TC-MERGE-AS-IS-RULE
  it('WI-0102-10000000_TC-MERGE-AS-IS-RULE applies the merge-as-is rule to the commands around a data heredoc, not to its body', async () => {
    const { worktree, scratch, bash } = await heredocFixture();
    const mergeAsIs = 'node .claude/scripts/sdlc-orchestrator-state.mjs merge-as-is --work-item WI-0001';
    const message = await bash('reviewer', `git commit -F - <<'EOF'\nWI-0001: review\n\nThe dispatcher ran ${mergeAsIs}.\nEOF`, worktree);
    expect(message.status, message.stderr).toBe(0);
    const file = scratch(worktree, 'x.txt');
    for (const command of [`cat > ${file} <<'EOF'\nhello\nEOF\n${mergeAsIs}`, `cat > ${file} <<'EOF' && ${mergeAsIs}\nhello\nEOF`]) {
      const result = await bash('reviewer', command, worktree);
      expect(result.status, command).toBe(2);
      expect(result.stderr, command).toContain('only the dispatcher runs merge-as-is');
    }
  });
});

/**
 * fixtureRepository with a second commit on master, and two commits made with `git commit-tree` in the main
 * checkout: `beside`, with the tip's tree and the tip's parent as its parent (as an amend makes it), and
 * `child`, whose parent is the tip. With `lock`, the integrator lock is held in the Git common directory.
 */
async function primaryFixture(options: { readonly lock: boolean }): Promise<{ readonly main: string; readonly worktree: string; readonly tip: string; readonly beside: string; readonly child: string }> {
  const { main, worktree } = await fixtureRepository();
  await writeFile(join(main, 'README.md'), 'second\n');
  await git(main, ['commit', '--quiet', '-am', 'second']);
  const tip = await git(main, ['rev-parse', 'HEAD']);
  const beside = await git(main, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD~1', '-m', 'fixed']);
  const child = await git(main, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'next']);
  if (options.lock) await mkdir(join(main, '.git', 'sdlc-integrator.lock'));
  return { main, worktree, tip, beside, child };
}

/** A repository with its own Git directory at `directory`, on its own branch master with two commits. */
async function ownRepository(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await execFileAsync('git', ['init', '--quiet', '--initial-branch=master', directory]);
  await git(directory, ['config', 'user.name', 'agent guard tests']);
  await git(directory, ['config', 'user.email', 'agent-guard-tests@example.invalid']);
  for (const message of ['one', 'two']) await git(directory, ['commit', '--quiet', '--allow-empty', '-m', message]);
}

/** Asserts the reason the guard gives for a command that would amend or replace a commit on master. */
function expectReplacementReason(reason: string, label: string): void {
  expect(reason, label).toContain('master');
  expect(reason, label).toContain('never amended or replaced');
}

const SHARED_CONFIG_URL = 'https://example.invalid/fixture.git';

/** Asserts the reason the guard gives for a write to the shared repository's Git configuration. */
function expectSharedConfigReason(reason: string, label: string): void {
  expect(reason, label).toContain('Git configuration');
  expect(reason, label).toContain('shared repository');
}

describe('scratch directory ignore rule', () => {
  it('adds .claude/.scratch/ to the shared info/exclude once, covering worktrees cut before any .gitignore rule', async () => {
    const lib = await import(join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-lib.mjs')) as { ensureScratchIgnored(root: string): boolean };
    const { main, worktree } = await fixtureRepository();
    const exclude = join(main, '.git', 'info', 'exclude');
    await writeFile(exclude, '# existing rule without a newline');
    expect(lib.ensureScratchIgnored(main)).toBe(true);
    expect(lib.ensureScratchIgnored(main), 'second launch').toBe(false);
    expect(await readFile(exclude, 'utf8')).toBe('# existing rule without a newline\n.claude/.scratch/\n');
    await mkdir(join(worktree, '.claude', '.scratch', 'WI-0001'), { recursive: true });
    await writeFile(join(worktree, '.claude', '.scratch', 'WI-0001', 'x.txt'), 'x\n');
    expect(await git(worktree, ['status', '--porcelain']), 'scratch files are not untracked').toBe('');
    await git(main, ['worktree', 'remove', worktree]);
    expect(existsSync(worktree), 'worktree removed with its scratch files').toBe(false);
  });
});

/** `text` with every regular-expression metacharacter escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** The raw text of `body` from the line starting with `from` up to, not including, the next line starting with `to`. */
function bodyBetween(body: string, from: string, to: string): string {
  const start = body.search(new RegExp(`^${escapeRegExp(from)}`, 'mu'));
  if (start < 0) return '';
  const rest = body.slice(start);
  const end = rest.slice(1).search(new RegExp(`^${escapeRegExp(to)}`, 'mu'));
  return end < 0 ? '' : rest.slice(0, end + 1);
}

describe('complexity ratings in the planning definitions', () => {
  // SDLC-TEST-CASE: WI-0098-10000000_TC-PLANNER-WRITES-COMPLEXITY
  it('WI-0098-10000000_TC-PLANNER-WRITES-COMPLEXITY tells the planner to write the three ratings', async () => {
    const step = flat(bodyBetween(await agentBody('sdlc-planner.md'), '3. work-item.json', '4. Test strategy'));
    expect(step, 'section 3 step 3').not.toBe('');
    for (const word of ['`complexity`', '`planning`', '`implementation`', '`testing`', '`routine`', '`moderate`', '`high`']) {
      expect(step, word).toContain(word);
    }
    // Only the complexity sentence counts: the step already names `planning` in its slug rule.
    const rule = /[^.]*`complexity`.*?\.(?= [A-Z]|\s*$)/u.exec(step)?.[0] ?? '';
    expect(rule, 'complexity sentence').not.toBe('');
    expect(rule, 'written into work-item.json').toMatch(/\bwork-item\.json\b/u);
    for (const word of ['`planning`', '`implementation`', '`testing`', '`routine`', '`moderate`', '`high`']) {
      expect(rule, word).toContain(word);
    }
    expect(rule, 'planning is the section 1 tier').toMatch(/`planning` is the tier [^,;:]*section 1/u);
    expect(rule, 'implementation rates the implementation task').toMatch(/`implementation` rates the [^,;:]*implementation task/u);
    expect(rule, 'testing rates the strategy tests').toMatch(/`testing` rates the tests [^,;:]*strategy/u);
  });

  // SDLC-TEST-CASE: WI-0098-10000000_TC-STRATEGY-REVIEW-CHALLENGES
  it('WI-0098-10000000_TC-STRATEGY-REVIEW-CHALLENGES has the strategy reviewer check the ratings and raise findings about them', async () => {
    const checklist = bodyBetween(await agentBody('sdlc-strategy-reviewer.md'), '## Checklist', '## Record and commit');
    expect(checklist, 'checklist section').not.toBe('');
    // The numbered list is the first paragraph after the heading; an item ends at the next item or the blank line after the list,
    // so the severity rules that follow the list cannot satisfy the item.
    const list = checklist.split(/\n\s*\n/u)[0]!.split('\n').slice(1).join('\n');
    const items = list.split(/\n(?=\d+\. )/u).map(flat);
    expect(items.map((item) => Number(/^(\d+)\. /u.exec(item)?.[1]))).toEqual(items.map((_, index) => index + 1));
    const existing = ['Coverage.', 'Negative cases.', 'Scope and proportion.', 'Groundedness.', 'Isolation.', 'Executability.', 'Identity and references.', 'Determinism.'];
    existing.forEach((title, index) => expect(items[index], title).toMatch(new RegExp(`^${index + 1}\\. ${escapeRegExp(title)}`, 'u')));
    const rated = items.filter((item) => item.includes('`complexity`'));
    expect(rated, 'one checklist item names complexity').toHaveLength(1);
    const item = rated[0]!;
    for (const word of ['`planning`', '`implementation`', '`testing`']) expect(item, word).toContain(word);
    expect(item, 'presence check').toMatch(/\bare present\b/u);
    expect(item, 'fit with the plan').toMatch(/\bfits the plan\b/u);
    expect(item, 'finding for a missing or unsupported rating').toMatch(/\bfinding\b[^.]*\bmissing or unsupported rating\b/u);
    expect(item, 'the finding names the rating and its value').toMatch(/names the rating and the value it should have/u);
  });
});

describe('dependsOn duties, planning waits and the effective-priority breakdown in the definitions (WI-0233)', () => {
  // SDLC-TEST-CASE: WI-0233-10000000_TC-PLANNER-DEPENDS-DUTIES
  it('WI-0233-10000000_TC-PLANNER-DEPENDS-DUTIES the planner owns dependsOn, analyses the request, cited design documents and open work items, and treats the front-matter list as a hint', async () => {
    const step = plannerDependencyStep(await agentBody('sdlc-planner.md'));
    expect(step, 'planner step 2').not.toBe('');
    const sentences = stepSentences(step);
    expect(sentences.filter((sentence) => /\bresponsible for the accuracy and completeness of `dependsOn`/u.test(sentence)), 'ownership').toHaveLength(1);
    expect(sentences.some((sentence) => /\bthe request, the design documents the request cites, and the open work items for every work item this one needs, and record each one\b/u.test(sentence)), 'what is analysed').toBe(true);
    const hint = sentences.find((sentence) => /\bfront matter\b/u.test(sentence) && /\binput to confirm, extend or correct\b/u.test(sentence)) ?? '';
    expect(hint, 'the front-matter list is a hint').toMatch(/\bnot authoritative\b/u);
    expect(sentences.filter((sentence) => /\bthe only dependency a request states\b/u.test(sentence)), 'no "only dependency" rule').toEqual([]);
    expect(sentences.filter((sentence) => /\bInclude every work item\b/u.test(sentence) && /\bfront matter\b/u.test(sentence)), 'no rule copying every declared work item').toEqual([]);
    for (const kept of [
      "Declare `dependsOn` only where this item needs another item's behavior or artifacts to exist first.",
      'Files shared with another item are ordering notes, not dependencies.',
      'Never derive a dependency from identifiers, order, or prose alone.',
      'declare it in the global form `sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`',
      'This comparison includes the request-only work items and the most recently added work items, and looks for the work items this item needs whether or not its request names them.',
      'Always write `dependsOn` in work-item.json, as `[]` when you checked and found none',
      "Record the reason for each dependency, and each candidate you considered and rejected, in the commit's Decisions section.",
    ]) expect(step, kept).toContain(kept);
  });

  // SDLC-TEST-CASE: WI-0233-10000000_TC-PLANNER-WAITS-FOR-PLANNING
  it('WI-0233-10000000_TC-PLANNER-WAITS-FOR-PLANNING the planner records a planning wait instead of a flag, commits nothing, and starts again from the current primary branch', async () => {
    const body = await agentBody('sdlc-planner.md');
    const step = plannerDependencyStep(body);
    const sentences = stepSentences(step);
    const rule = sentences.find((sentence) => /^A work item this item needs that has no work-item\.json on the primary branch\b/u.test(sentence)) ?? '';
    expect(rule, 'not declared').toMatch(/\bdo not declare it in `dependsOn`/u);
    expect(rule, 'no plan written or committed').toMatch(/\bwrite and commit no plan\b/u);
    expect(rule, 'the wait command').toContain('`STATE wait-planning --work-item <ID> --on <ID>');
    expect(rule, 'by the planner').toMatch(/`STATE wait-planning [^`]*--by sdlc-planner --reason "[^`]*"`/u);
    expect(rule, 'every such work item').toMatch(/\bone `--on` for every such work item\b/u);
    expect(rule, 'report and stop').toMatch(/\breport it, and stop\.$/u);
    expect(sentences.some((sentence) => /^A later run may record a new wait\b/u.test(sentence)), 'a later run may record a new wait').toBe(true);
    expect(sentences.filter((sentence) => sentence.includes('`STATE flag')), 'no flag in step 2').toEqual([]);
    expect(flat(body), 'flag is for user questions only').toMatch(/`flag` is for questions only the user can answer\./u);
    const worktree = flat(definitionSection(body, '2. Planning worktree'));
    expect(worktree, 'a branch without commits of its own is brought up to date').toMatch(/\bA planning branch that exists without commits of its own\b[^.]*\bis first brought to the current primary branch with `git merge <primary>`/u);
  });

  // SDLC-TEST-CASE: WI-0233-10000000_TC-REVIEWER-CHECKS-DEPENDS
  it('WI-0233-10000000_TC-REVIEWER-CHECKS-DEPENDS the strategy reviewer checks dependsOn as part of its review', async () => {
    const checklist = bodyBetween(await agentBody('sdlc-strategy-reviewer.md'), '## Checklist', '## Record and commit');
    // The numbered list is the first paragraph after the heading, as in WI-0098-10000000_TC-STRATEGY-REVIEW-CHALLENGES.
    const list = checklist.split(/\n\s*\n/u)[0]!.split('\n').slice(1).join('\n');
    const items = list.split(/\n(?=\d+\. )/u).map(flat);
    const checked = items.filter((item) => item.includes('`dependsOn` of work-item.json'));
    expect(checked, 'one checklist item checks dependsOn').toHaveLength(1);
    const item = checked[0]!;
    expect(item, 'numbered').toMatch(/^\d+\. /u);
    for (const source of ['the request', "the request's front-matter `dependsOn`", 'the design documents the request cites', 'the open work items']) expect(item, source).toContain(source);
    expect(item, 'every needed work item declared with its reason').toMatch(/\bevery work item the plan needs is declared, with its reason\b/u);
    expect(item, 'none declared without one').toMatch(/\bnone is declared without one\b/u);
  });

  // SDLC-TEST-CASE: WI-0233-10000000_TC-DISPATCHER-BREAKDOWN
  it('WI-0233-10000000_TC-DISPATCHER-BREAKDOWN the dispatcher shows the effective-priority breakdown in its report line', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const report = flat(definitionSection(body, 'Report'));
    // The sentence that starts the report after each cycle; a period inside a code span such as `counts.requires-approval` does not end it.
    const line = /After each cycle:.*?\.(?=\s+[A-Z]|\s*$)/u.exec(report)?.[0] ?? '';
    expect(line, 'the report line after each cycle').toMatch(/\bthe startable and blocked items by effective priority from `counts\.byEffectivePriority`/u);
    const counts = sectionBullets(definitionSection(body, 'The classification (your only source of truth)')).map(flat).find((bullet) => bullet.startsWith('`counts`:')) ?? '';
    expect(counts, 'the number of items per stage').toMatch(/\bthe number of items per stage\b/u);
    expect(counts, 'the breakdown beside it').toMatch(/`counts\.byEffectivePriority`, the breakdown of the startable items\b[^.]*\bthe `blocked` items by effective priority\b/u);
  });
});

describe('sdlc-claude-entry urgent caps (WI-0237)', () => {
  // SDLC-TEST-CASE: WI-0237-10000000_TC-DISPATCHER-DEFINITION
  it('WI-0237-10000000_TC-DISPATCHER-DEFINITION the dispatcher definition says the start list applies urgent caps and reports reserve use per role', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const bullets = sectionBullets(definitionSection(body, 'The classification (your only source of truth)')).map(flat);
    const start = bullets.find((bullet) => bullet.startsWith('`start`:')) ?? '';
    expect(start, 'caps, urgent caps, claims and locks applied').toContain('The configured caps, the urgent caps, the claims and the locks are already applied.');
    expect(start, 'the entry field capacity').toMatch(/`capacity`[^.]*`regular`[^.]*`reserve`/u);
    const capacity = bullets.find((bullet) => bullet.startsWith('`capacity`:')) ?? '';
    for (const key of ['`running`', '`caps`', '`urgentCaps`', '`held`']) expect(capacity, `the top-level capacity: ${key}`).toContain(key);
    const report = flat(definitionSection(body, 'Report'));
    expect(report, 'reserve use per role').toContain('`<role> <running>/<caps>+<urgentCaps>`');
    expect(report, 'only for the roles over their caps').toMatch(/\bfor each role whose running agents, counting those you started in that cycle, exceed its caps\b/u);
    expect(flat(body), 'the old sentence').not.toContain('The configured caps, the claims and the locks are already applied.');
  });
});

describe('sdlc-claude-entry integrations before planning merges (WI-0251)', () => {
  // SDLC-TEST-CASE: WI-0251-10000000_TC-DISPATCHER-DEFINITION
  it('WI-0251-10000000_TC-DISPATCHER-DEFINITION the dispatcher definition says the start list gives the integrator slot to an integration before a planning merge', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const start = sectionBullets(definitionSection(body, 'The classification (your only source of truth)')).map(flat).find((bullet) => bullet.startsWith('`start`:')) ?? '';
    expect(start, 'an integration first').toMatch(/\bgives the integrator slot to an `integrate` entry before any `plan-integrate` entry\b/u);
    expect(start, 'a planning merge only without one').toMatch(/\blists a `plan-integrate` entry only when no integration can start\b/u);
    expect(flat(body), 'the dispatcher stays on the script').not.toContain('sdlc work-item dispatch');
  });
});

describe('sdlc-claude-entry pause and resume duties (WI-0231)', () => {
  // SDLC-TEST-CASE: WI-0231-10000000_TC-DISPATCHER-PAUSE-DUTIES
  it('WI-0231-10000000_TC-DISPATCHER-PAUSE-DUTIES has the dispatcher run pause and resume on the user\'s request, list pauses, and report the pauses in force after each cycle', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const duties = markdownSection(body, '## Pause and resume dispatching');
    expect(duties, 'a section on pausing').not.toBe('');
    expect(duties, 'pause on the user\'s request').toContain('When the user asks to pause dispatching of a stage, or of all stages, run `node SCRIPTS/sdlc-orchestrator-state.mjs pause --stage <stage>|all --reason "<the user\'s reason>"`');
    expect(duties, 'resume on the user\'s request').toContain('When the user asks to resume dispatching, run `node SCRIPTS/sdlc-orchestrator-state.mjs resume --stage <stage>|all`');
    expect(duties, 'only on the user\'s instruction').toContain('Run `pause` and `resume` only on the user\'s instruction, never on your own judgment or on an agent\'s report');
    expect(duties, 'not kept in the conversation').toContain('never keep such an instruction in your conversation instead');
    const bullets = sectionBullets(definitionSection(body, 'The classification (your only source of truth)')).map(flat);
    const pauses = bullets.find((bullet) => bullet.startsWith('`pauses`:')) ?? '';
    for (const key of ['`stage`', '`reason`', '`at`']) expect(pauses, `pauses name ${key}`).toContain(key);
    expect(pauses, 'paused entries are already left out of start').toMatch(/`start` list already leaves out the entries of a paused stage, and of every stage while `all` is paused, before the caps apply/u);
    const report = markdownSection(body, '## Report');
    expect(report, 'every pause in force after each cycle').toMatch(/After each cycle, the report also names every pause in force from `pauses`, each with its stage, its reason \(`no reason given` when it is null\) and its time `at`/u);
    // What the existing tests pin stays.
    expect(report, 'the draft count after every cycle').toMatch(/After each cycle:[^.]*`counts\.requires-approval`/u);
    expect(markdownSection(body, '## Ask the user'), 'asks about each draft').toContain('Never open a blocking question (AskUserQuestion) for a draft, a new draft or an edit draft');
    expect(report, 'the first-cycle release-ended line').toContain('The report of the first cycle also names, in one line, the claims `release-ended` released at the start');
  });
});

/**
 * The `### Scope requests` subsection of SKILL.md section 6, up to the paragraph on trace markers that follows
 * it, with its whitespace collapsed by flat(); '' when either end is missing.
 */
async function skillScopeRequests(): Promise<string> {
  const section = await skillSection6();
  const start = section.indexOf('\n### Scope requests');
  const end = section.indexOf('\nIf a task has executable test cases', start + 1);
  return start < 0 || end < 0 ? '' : flat(section.slice(start, end));
}

/** The usage comment of `scope-request` in the state script, without its `//` prefixes, on one line; '' when missing. */
async function scopeRequestUsage(): Promise<string> {
  const script = await readFile(join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'utf8');
  const start = script.indexOf('//   scope-request ');
  const end = script.indexOf('//   scope-check ', start + 1);
  if (start < 0 || end < 0) return '';
  return flat(script.slice(start, end).replace(/^\/\/ ?/gmu, ''));
}

/** The grant of a forbidden path, as the reviewer and SKILL.md each state it. */
function expectGrant(text: string, label: string): void {
  expect(text, `${label}: the approval commit`).toMatch(/\ban approval commit on the branch \(`<ID>: scope: extend ownedPaths of <taskUid>`\) added a path to the task's ownedPaths and named it as forbidden\b/u);
  expect(text, `${label}: exactly that path, only that task`).toMatch(/\bonly that task may write exactly that path although it overlaps a forbiddenFileWrites entry\b/u);
  expect(text, `${label}: the rest of the entry`).toMatch(/\bthe rest of the entry stays forbidden\b/u);
  expect(text, `${label}: a restating criterion`).toMatch(/\ban acceptance criterion that only restates the forbiddenFileWrites entries is read with the grant\b/u);
}

describe('scope requests that name forbidden paths (WI-0212)', () => {
  // SDLC-TEST-CASE: WI-0212-10000000_TC-SCOPE-REVIEWER-FORBIDDEN
  it('WI-0212-10000000_TC-SCOPE-REVIEWER-FORBIDDEN has the scope-request reviewer judge forbidden paths against their non-goal and record the grant', async () => {
    const body = await agentBody('sdlc-scope-request-reviewer.md');
    const check = definitionSection(body, 'Check');
    expect(check, 'Check section').not.toBe('');
    const bullet = flat(check).split(/ - (?=\*\*)/u).find((entry) => entry.startsWith('**Forbidden paths weighed:**')) ?? '';
    expect(bullet, 'the forbidden-path check').not.toBe('');
    expect(bullet, 'the paths scope-check lists').toMatch(/\bevery path `STATE scope-check` lists as `forbidden`/u);
    expect(bullet, 'the non-goal\'s description and reason').toMatch(/\bread the description and reason of the non-goal it names\b/u);
    expect(bullet, 'fails a path that does the excluded work').toMatch(/\bfail the path when the change it enables does the work the non-goal excludes\b/u);
    const approve = flat(definitionSection(body, 'Approve'));
    expect(approve, 'Decisions name each forbidden path').toMatch(/`Decisions`[^.]*\bname each forbidden path with its non-goal and its forbiddenFileWrites entry\b/u);
    expect(flat(body), 'never edits work-item.json').toContain('You never edit work-item.json');
  });

  // SDLC-TEST-CASE: WI-0212-10000000_TC-IMPLEMENTER-FORBIDDEN
  it('WI-0212-10000000_TC-IMPLEMENTER-FORBIDDEN lets the implementer request a forbiddenFileWrites path with a reason that addresses its non-goal, never a forbiddenFileReads path', async () => {
    const scope = flat(definitionSection(await agentBody('sdlc-implementer.md'), 'Scope requests'));
    expect(scope, 'Scope requests section').not.toBe('');
    expect(scope, 'the old rule').not.toContain("Never ask for a path under a non-goal's forbiddenFileWrites");
    expect(scope, 'a forbidden-write path may be requested').toMatch(/\bA path under a non-goal's forbiddenFileWrites may be requested\b/u);
    expect(scope, 'the reason addresses the non-goal').toMatch(/\bthe reason names the non-goal and says why the change does not do the work the non-goal excludes\b/u);
    expect(scope, 'never a forbidden-read path').toMatch(/\bNever ask for a path under a non-goal's forbiddenFileReads\b/u);
    expect(scope, 'exit 3 names forbiddenFileReads').toMatch(/Exit 3: the request failed a deterministic check \([^)]*\bforbiddenFileReads\b[^)]*\)/u);
  });

  // SDLC-TEST-CASE: WI-0212-10000000_TC-GRANT-PRECEDENCE
  it('WI-0212-10000000_TC-GRANT-PRECEDENCE has the reviewer and SKILL.md state that a grant supersedes the forbidden entry for exactly that path and task', async () => {
    const criteria = sectionBullets(definitionSection(await agentBody('sdlc-reviewer.md'), 'Review criteria (each criterion in the review task, plus)'));
    const respected = flat(criteria.find((bullet) => bullet.startsWith('Non-goals and forbiddenFileWrites are respected')) ?? '');
    expect(respected, 'reviewer forbiddenFileWrites criterion').not.toBe('');
    expectGrant(respected, 'reviewer');

    const skill = await skillScopeRequests();
    expect(skill, 'SKILL.md Scope requests subsection').not.toBe('');
    expectGrant(skill, 'SKILL.md');
    expect(skill, 'SKILL.md: the old rule').not.toContain('Forbidden paths can never be requested');
    expect(skill, 'SKILL.md: the forbidden list').toMatch(/\brecorded in the request's `forbidden` list\b/u);
    expect(skill, 'SKILL.md: the forbiddenFileReads refusal').toMatch(/\ba path overlaps a `forbiddenFileReads` entry of one of the work item's non-goals\b/u);

    const usage = await scopeRequestUsage();
    expect(usage, 'scope-request usage comment').not.toBe('');
    expect(usage, 'usage: the old rule').not.toContain("not under a non-goal's forbiddenFileWrites");
    expect(usage, 'usage: the forbiddenFileReads refusal').toMatch(/\bnot under a non-goal's forbiddenFileReads\b/u);
    expect(usage, 'usage: the forbidden list').toMatch(/\bA path under a non-goal's forbiddenFileWrites is not refused: it is recorded in `forbidden`/u);
  });

  // SDLC-TEST-CASE: WI-0212-10000000_TC-PLANNER-HELP-FIXTURES
  it('WI-0212-10000000_TC-PLANNER-HELP-FIXTURES has a work item that adds a CLI command own its help fixtures and forbid no owned path', async () => {
    const step = definitionSection(await agentBody('sdlc-planner.md'), '3. Plan').split('\n').find((line) => line.startsWith('5. ')) ?? '';
    expect(step, 'planner step 5').not.toBe('');
    const sentence = stepSentences(step).find((entry) => entry.includes('`tests/command-discovery.test.ts`')) ?? '';
    for (const path of ['`tests/command-discovery.test.ts`', '`tests/agent-definitions.test.ts`', '`tests/support/cli-command-fixture.ts`', '`tests/fixtures/cli-help/`']) {
      expect(sentence, `the CLI-command sentence names ${path}`).toContain(path);
    }
    expect(sentence, 'a work item that adds or removes a CLI command').toMatch(/\ba work item that adds or removes a CLI command also owns\b/u);
    expect(step, 'no forbiddenFileWrites covers an owned path').toMatch(/\bNo non-goal's forbiddenFileWrites covers a path in ownedPaths\b/u);
  });
});

/** The `### Amendment requests` subsection of SKILL.md section 6, with its whitespace collapsed by flat(); '' when missing. */
async function skillAmendments(): Promise<string> {
  const section = await skillSection6();
  const start = section.indexOf('\n### Amendment requests');
  return start < 0 ? '' : flat(section.slice(start));
}

/** The usage comment of `amend-request` and `amend-resolve` in the state script, without its `//` prefixes, on one line. */
async function amendmentUsage(): Promise<string> {
  const script = await readFile(join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'utf8');
  const start = script.indexOf('//   amend-request ');
  const end = script.indexOf('//   merge-as-is ', start + 1);
  if (start < 0 || end < 0) return '';
  return flat(script.slice(start, end).replace(/^\/\/ ?/gmu, ''));
}

describe('amendment requests in the definitions, SKILL.md and the usage comment (WI-0214)', () => {
  // SDLC-TEST-CASE: WI-0214-10000000_TC-REVIEWER-AMENDMENT
  it('WI-0214-10000000_TC-REVIEWER-AMENDMENT has the reviewer review amendment requests in stage amendment-review and apply exactly the requested wording or ask the user', async () => {
    const reviewer = (await loadAgents()).find((agent) => agent.file === 'sdlc-reviewer.md');
    expect(String(reviewer?.frontmatter.description), 'front-matter description').toMatch(/\bamendment-review\b/u);
    const section = flat(definitionSection(reviewer?.body ?? '', 'Amendment review (stage `amendment-review`)'));
    expect(section, 'amendment-review section').not.toBe('');
    expect(section, 'it is needed').toMatch(/\bIt is needed: the reason names what the work cannot meet\b/u);
    expect(section, 'nothing taken from the request is removed').toMatch(/\bIt never removes a requirement or acceptance criterion taken from the request: the amended criterion still asks everything the request sentence it traces to asks\b/u);
    expect(section, 'no added work').toMatch(/\bIt adds no work the request does not ask for\b/u);
    expect(section, 'every criterion stays proven').toMatch(/\bEvery acceptance criterion stays proven by a required test case\b/u);
    expect(section, 'exactly the requested wording').toMatch(/\bReplace exactly the named requirements' and acceptance criteria's descriptions and the named test cases' properties with the requested wording, append one `amendmentHistory` entry to each named requirement and acceptance criterion, and change nothing else\b/u);
    expect(section, 'validation').toContain('`STATE validate --work-item <ID>`');
    expect(section, 'the commit').toMatch(/\bCommit only work-item\.json and the changed test-strategy record on the context branch\b/u);
    expect(section, 'Why, What and Decisions').toMatch(/`Why` \(the reason, quoted\), `What` \(each target, its old wording and its new wording\) and `Decisions` \(how each check was met\)/u);
    expect(section, 'the review record is left alone').toMatch(/\bNever touch the review task record\b/u);
    expect(section, 'approval').toMatch(/`STATE amend-resolve --work-item <ID> --decision approved --by sdlc-reviewer\b/u);
    expect(section, 'rejection changes nothing').toMatch(/\bChange no file, and run `STATE amend-resolve --work-item <ID> --decision rejected --by sdlc-reviewer --reason "<the question for the user>"`/u);
  });

  // SDLC-TEST-CASE: WI-0214-10000000_TC-IMPLEMENTER-AMENDMENT
  it('WI-0214-10000000_TC-IMPLEMENTER-AMENDMENT says in the implementer definition when to request an amendment instead of a scope request or a needs-user flag, and how', async () => {
    const body = await agentBody('sdlc-implementer.md');
    const amendments = flat(definitionSection(body, 'Amendments'));
    expect(amendments, 'Amendments section').not.toBe('');
    expect(amendments, 'when').toMatch(/\bRequest an amendment when a requirement, an acceptance criterion or a test case of your own work item states something the work cannot meet\b/u);
    expect(amendments, 'a file list that predates a later merge').toContain('a file list in a criterion that predates a later merge');
    expect(amendments, 'an execution mode no marked test can honor').toContain('an execution mode that no marked test can honor');
    expect(amendments, 'a criterion that excludes a scope-request change').toContain('a criterion that excludes a change an approved scope request needs');
    expect(amendments, 'a scope request is for paths').toMatch(/\bA scope request is for paths outside ownedPaths, when only paths are missing\b/u);
    expect(amendments, 'a flag is for a requirement or a user decision').toMatch(/\bA needs-user flag [^.]*is for a requirement that cannot be met, or a decision only the user can make\b/u);
    expect(amendments, 'the limits').toMatch(/\bAn amendment never removes a requirement or acceptance criterion taken from the request and never adds work the request does not ask for\b/u);
    expect(amendments, 'the command').toContain('`STATE amend-request --work-item <ID> --target <id> --text <wording>');
    for (const code of ['0', '2', '3']) expect(amendments, `exit ${code}`).toMatch(new RegExp(`- Exit ${code}: `, 'u'));
    const rule = flat(definitionSection(body, 'Test cases and trace markers')).match(/Never delete, rename, or weaken an existing test case\..*?(?= A test case that needs two tests)/u)?.[0] ?? '';
    expect(rule, 'the test-case rule').not.toBe('');
    expect(rule, 'the rule names the amendment request').toContain('only by an amendment request');
    expect(flat(definitionSection(body, 'When you cannot finish')), 'the flag list names the amendment request').toContain('an amendment request was refused');
  });

  // SDLC-TEST-CASE: WI-0214-10000000_TC-SKILL-AMENDMENT
  it('WI-0214-10000000_TC-SKILL-AMENDMENT describes amendment requests in SKILL.md section 6 and in the usage comment of the state script', async () => {
    const skill = await skillAmendments();
    expect(skill, 'SKILL.md amendments subsection').not.toBe('');
    expect(skill, 'the choice').toMatch(/\bAn amendment is for wording of an acceptance criterion or a test case that cannot be met\. A scope request is for paths outside the task's ownedPaths, when only paths are missing\. A needs-user flag [^.]*is for a requirement that cannot be met, or a decision only the user can make\b/u);
    expect(skill, 'the command').toContain('STATE amend-request --work-item WI-0135');
    expect(skill, 'exit 3 and exit 2').toMatch(/refused with exit 3 if any target names no acceptance criterion or test case of the work item.*A request while one is open is refused \(exit 2\)/u);
    expect(skill, 'the stage and the agent').toMatch(/puts the work item in stage `amendment-review`, and the dispatcher starts `sdlc-reviewer`/u);
    expect(skill, 'approved').toMatch(/`STATE amend-resolve --decision approved`; the work item returns to an implementer \(stage `resume`\)/u);
    expect(skill, 'rejected').toMatch(/`amend-resolve --decision rejected --reason <question>`, which sends the work item to the user \(stage `needs-user`\) with the question/u);
    expect(skill, 'the limits').toMatch(/\bAn amendment never removes a requirement or acceptance criterion taken from the request, and never adds work the request does not ask for\b/u);

    const usage = await amendmentUsage();
    expect(usage, 'usage comment').not.toBe('');
    expect(usage, 'amend-request').toMatch(/\bamend-request --work-item <ID> --target <id> --text <wording>/u);
    expect(usage, 'amend-resolve').toMatch(/\bamend-resolve --work-item <ID> --decision <approved\|rejected> --by <agent>/u);
    expect(usage, 'the stage').toContain('amendment-review');
    expect(usage, 'the limits').toMatch(/\bnever removes a requirement or acceptance criterion taken from the request and never adds work the request does not ask for\b/u);
  });
});

/** The `### Amending requirements` subsection of SKILL.md section 6, with its whitespace collapsed by flat(); '' when missing. */
async function skillAmendingRequirements(): Promise<string> {
  const section = await skillSection6();
  const start = section.indexOf('\n### Amending requirements');
  if (start < 0) return '';
  const end = section.indexOf('\n### ', start + 1);
  return flat(section.slice(start, end < 0 ? undefined : end));
}

/** The precedence rule every definition and SKILL.md state, in the words a reader can match. */
const PRECEDENCE_RULE = /a requirement that declares the other in `amends` prevails; otherwise the requirement of the work item complete on the primary branch prevails and the other work item amends its own requirement to agree; when neither work item is complete, the one that lands second resolves it/iu;

describe('requirement amendments in the definitions and SKILL.md (WI-0259)', () => {
  // SDLC-TEST-CASE: WI-0259-10000000_TC-REVIEWER-APPLIES-HISTORY
  it('WI-0259-10000000_TC-REVIEWER-APPLIES-HISTORY has the reviewer keep the amendment history and judge conflict amendments by the precedence rule', async () => {
    const section = flat(definitionSection(await agentBody('sdlc-reviewer.md'), 'Amendment review (stage `amendment-review`)'));
    expect(section, 'amendment-review section').not.toBe('');
    expect(section, 'the prompt names conflicting requirements').toMatch(/\ba `Conflicts with:` line naming requirements and acceptance criteria of other work items\b/u);
    expect(section, 'the replacement and the history').toMatch(/\bReplace exactly the named requirements' and acceptance criteria's descriptions and the named test cases' properties with the requested wording, append one `amendmentHistory` entry to each named requirement and acceptance criterion, and change nothing else\b/u);
    expect(section, 'the entry').toMatch(/`previousDescription` is the description it replaced, `reason` is the request's reason, and `conflictRefs` is the request's conflicting requirements when it names any\b/u);
    expect(section, 'less than the request sentence only where complete on the primary branch').toMatch(/\ban amendment that names conflicting requirements may ask less than the request sentence its requirement traces to only where a conflicting requirement of a work item complete on the primary branch makes the old wording unmeetable, and no further\b/iu);
    expect(section, 'otherwise reject with a question naming a new work item').toMatch(/\bOtherwise reject it with a question for the user that names a new work item amending the conflicting requirement as the alternative\b/u);
    expect(section, 'it runs the amendments command').toContain('`sdlc work-item amendments --work-item <ID>`');
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-PLANNER-AMENDS
  it('WI-0259-10000000_TC-PLANNER-AMENDS has the planner declare amends for every requirement of another work item its plan changes, in force, and contradict no undeclared one', async () => {
    const step = definitionSection(await agentBody('sdlc-planner.md'), '3. Plan').split(/\n(?=\d+\. )/u).find((candidate) => candidate.startsWith('7. Amendments')) ?? '';
    expect(step, 'planner step 7').not.toBe('');
    const text = flat(step);
    expect(text, 'declare in amends, complete or not, including re-pinned tests').toMatch(/\bwhen the request changes behavior that a requirement or acceptance criterion of another work item states, complete or not, including each one whose tests the plan re-pins, the requirement that makes the change declares it in `amends` with kind `amends` or `supersedes` and the reason\b/iu);
    expect(text, 'the amendments command and the requirement in force').toMatch(/\bRun `sdlc work-item amendments --work-item <ID>` for each such work item and name the requirement in force, not one that a complete work item already amends or supersedes\b/u);
    expect(text, 'no contradiction of an undeclared requirement').toMatch(/\bA plan never contradicts a requirement of another work item that it does not declare in `amends`/u);
    expect(text, 'no removal of task records or marked tests').toMatch(/\bAn amendment never removes another work item's task records or marked tests: a test whose behavior it changes is re-pinned or changed under the rules of SKILL\.md section 6\b/u);
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-IMPLEMENTER-CONFLICTS
  it('WI-0259-10000000_TC-IMPLEMENTER-CONFLICTS has the implementer read its amendments and resolve a requirements conflict by the precedence rule instead of a flag', async () => {
    const body = await agentBody('sdlc-implementer.md');
    const start = flat(definitionSection(body, 'Start (stage `implement`)'));
    expect(start, 'runs the amendments command at the start and follows the requirements in force').toMatch(/\brun `sdlc work-item amendments --work-item <ID>`[^.]*and follow the requirements in force\b/iu);
    const section = flat(definitionSection(body, 'Conflicting requirements'));
    expect(section, 'Conflicting requirements section').not.toBe('');
    expect(section, 'the precedence rule').toMatch(PRECEDENCE_RULE);
    expect(section, 'a declared amends is implemented').toMatch(/\bWhen your plan declares the other requirement in `amends`, implement the change\b/u);
    expect(section, 'complete on the primary branch: bring the branch up to date first').toMatch(/\bWhen the other work item is complete on the primary branch, first bring your branch up to date with the primary branch as "Keeping the branch current" says, so that your records are validated with schemas that accept `amendmentHistory`, and then request an amendment of your own requirement, criteria and test cases with `STATE amend-request` and `--conflicts-with` naming the other requirement, instead of flagging\b/u);
    expect(section, 'otherwise keep your own requirements').toMatch(/\bOtherwise keep to your own requirements\b/u);
    expect(section, 'never edit another work item').toMatch(/\bnever edit another work item's record\b/iu);
    const amendments = flat(definitionSection(body, 'Amendments'));
    expect(amendments, 'a requirement is a target and --conflicts-with names the other requirements').toMatch(/\bA target may also be a requirement of your own work item[^.]*`--conflicts-with <id>`/u);
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-REVIEWER-CONFLICTS
  it('WI-0259-10000000_TC-REVIEWER-CONFLICTS has the reviewer read the amendments and prescribe the precedence rule\'s action in a conflict finding', async () => {
    const body = await agentBody('sdlc-reviewer.md');
    expect(flat(definitionSection(body, 'Read')), 'Read').toMatch(/\bRun `sdlc work-item amendments --work-item <ID>` for the work item and for each work item whose requirements it touches, and read the requirements in force\b/u);
    const criteria = flat(definitionSection(body, 'Review criteria (each criterion in the review task, plus)'));
    expect(criteria, 'the precedence rule').toMatch(PRECEDENCE_RULE);
    expect(criteria, 'a finding names both requirements and prescribes the action').toMatch(/\bA finding about conflicting requirements names both requirements and prescribes the action the precedence rule gives: an amendment request with `--conflicts-with` naming the requirement of the work item complete on the primary branch, or the declared `amends`; it is not a question for the user alone\b/u);
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-INTEGRATOR-CONFLICTS
  it('WI-0259-10000000_TC-INTEGRATOR-CONFLICTS has the integrator hand a requirements conflict back with an amendment brief instead of flagging it', async () => {
    const integrate = definitionSection(await agentBody('sdlc-integrator.md'), 'Stage `integrate`: merge a completed work item');
    const start = integrate.indexOf('\n2. On conflict');
    const end = integrate.indexOf('\n3. Re-review', start);
    expect(start, 'gate step 2').toBeGreaterThanOrEqual(0);
    const step = flat(integrate.slice(start, end));
    expect(step, 'a requirements conflict is handed over with STATE handoff, not a flag').toMatch(/when the two work items' requirements conflict, abort or restore the old tip and hand the branch over with `STATE handoff[^`]*`, not a flag\b/u);
    expect(step, 'the brief names both requirements, the prevailing one and the amendment').toMatch(/the brief names both requirements, says that the requirement of the work item complete on the primary branch prevails\b.*, and tells the implementer to request an amendment\b.*`--conflicts-with` naming it\b/iu);
    expect(step, 'a flag only for a change of scope').toMatch(/\bflag the item only when resolving would change scope\b/u);
    expect(step, 'the old flag for genuinely conflicting requirements is gone').not.toContain('genuinely conflict');
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-SKILL-AMENDMENTS
  it('WI-0259-10000000_TC-SKILL-AMENDMENTS has SKILL.md describe the amendment process, its records and command, and the precedence and in-force rules', async () => {
    const skill = await skillAmendingRequirements();
    expect(skill, 'SKILL.md Amending requirements subsection').not.toBe('');
    expect(skill, 'in progress: an amendment request with --conflicts-with').toMatch(/\bA work item in progress is amended in place through an amendment request with `--conflicts-with`/u);
    expect(skill, 'complete: never edited, amends in the later plan').toMatch(/\ba complete work item's record is never edited: a later work item amends or supersedes its requirements through `amends` in its plan\b/iu);
    expect(skill, 'the amends field').toMatch(/`amends`[^.]*`ref`[^.]*`kind`[^.]*`reason`/u);
    expect(skill, 'the amendmentHistory field').toMatch(/`amendmentHistory`[^.]*`previousDescription`[^.]*`reason`[^.]*`conflictRefs`/u);
    expect(skill, 'the command and who runs it').toMatch(/`sdlc work-item amendments --work-item <ID>[^`]*`.*\bEvery agent that reads requirements runs it\b/u);
    expect(skill, 'the precedence rule').toMatch(PRECEDENCE_RULE);
    expect(skill, 'in force until a complete work item amends it').toMatch(/\bA requirement is in force until a requirement of a complete work item amends or supersedes it; the code and tests then follow that requirement\b/u);
    expect(skill, 'no removal of task records or marked tests').toMatch(/\bAn amendment never removes another work item's task records or marked tests\b/u);
    const table = (await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8')).split('\n').find((line) => line.startsWith('| `work-item amendments` |')) ?? '';
    expect(table, 'the section 2 command table lists work-item amendments').toMatch(/^\| `work-item amendments` \| .*amendment/u);
  });
});

describe('one integrator per merge target (WI-0262)', () => {
  const stateScript = join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs');

  async function integratorLock(command: 'lock' | 'unlock', repository: string, target: string): Promise<void> {
    await execFileAsync('node', [stateScript, command, '--name', 'integrator', '--target', target, '--owner', 'sdlc-integrator', '--repository', repository], { encoding: 'utf8' });
  }

  // SDLC-TEST-CASE: WI-0262-10000000_TC-GUARD-TARGET-LOCK
  it('WI-0262-10000000_TC-GUARD-TARGET-LOCK lets the integrator merge into master or main only while the integrator lock of that branch is held', async () => {
    const { main } = await fixtureRepository();
    const onMain = join(main, '..', 'on-main');
    await git(main, ['worktree', 'add', '--quiet', '-b', 'main', onMain]);
    const merge = (cwd: string) => runGuard('integrator', { tool_name: 'Bash', tool_input: { command: 'git merge --no-ff WI-0001-feature' }, cwd });

    await integratorLock('lock', main, 'main');
    const mainOnly = { master: await merge(main), main: await merge(onMain) };
    expect(mainOnly.master.status, 'merge on master with only the lock of main').toBe(2);
    expect(mainOnly.master.stderr).toContain('take the integrator lock before changing master');
    expect(mainOnly.main.status, 'merge on main with the lock of main').toBe(0);
    await integratorLock('unlock', main, 'main');

    await integratorLock('lock', main, 'master');
    const masterOnly = { master: await merge(main), main: await merge(onMain) };
    expect(masterOnly.master.status, 'merge on master with the lock of master').toBe(0);
    expect(masterOnly.main.status, 'merge on main with only the lock of master').toBe(2);
    expect(masterOnly.main.stderr).toContain('take the integrator lock before changing main');
  });

  // SDLC-TEST-CASE: WI-0262-10000000_TC-DEFINITIONS
  it('WI-0262-10000000_TC-DEFINITIONS has the integrator and dispatcher definitions take, release and describe the integrator lock per merge target', async () => {
    const integrator = (await loadAgents()).find((agent) => agent.file === 'sdlc-integrator.md');
    const commands = [...flat(integrator?.body ?? '').matchAll(/`(STATE (?:un)?lock --name integrator[^`]*)`/gu)].map((match) => match[1]);
    expect(commands.filter((command) => command.startsWith('STATE lock')).length, 'the definition takes the lock').toBeGreaterThanOrEqual(1);
    expect(commands.filter((command) => command.startsWith('STATE unlock')).length, 'the definition releases the lock').toBeGreaterThanOrEqual(1);
    for (const command of commands) expect(command, 'every integrator lock command names the merge target').toContain('--target <primary branch>');
    const description = flat(String(integrator?.frontmatter.description ?? ''));
    expect(description, 'one instance per merge target').toContain('One instance per merge target at a time');
    expect(description, 'no longer per repository').not.toContain('per repository');

    const dispatcher = await agentBody('sdlc-claude-entry.md');
    expect(flat(dispatcher), 'the stale-lock remedy names the target').toMatch(/stale lock: [^;]*`unlock --name integrator --target <target>[^`]*`[^;]*`target` of its attention entry;/u);
    const start = sectionBullets(definitionSection(dispatcher, 'The classification (your only source of truth)')).map(flat).find((bullet) => bullet.startsWith('`start`:')) ?? '';
    expect(start, 'the rule of WI-0251 is kept').toMatch(/\bgives the integrator slot to an `integrate` entry before any `plan-integrate` entry\b/u);
    expect(start, 'the rule of WI-0251 is kept').toMatch(/\blists a `plan-integrate` entry only when no integration can start\b/u);
    expect(start, 'at most one integrator per merge target').toMatch(/\bstarts at most one integrator per merge target\b/u);
    expect(start, 'the rule applies within each merge target').toMatch(/\bapplies that rule within each merge target\b/u);
    expect(flat(dispatcher), 'the dispatcher stays on the script').not.toContain('sdlc work-item dispatch');
  });
});

describe('work-item overrides in the planner definition (WI-0174)', () => {
  // SDLC-TEST-CASE: WI-0174-10000000_TC-PLANNER-OVERRIDES
  it('WI-0174-10000000_TC-PLANNER-OVERRIDES has the planner write every override and never deviate from one', async () => {
    const step = flat(bodyBetween(await agentBody('sdlc-planner.md'), '3. work-item.json', '4. Test strategy'));
    expect(step, 'section 3 step 3').not.toBe('');
    expect(step, 'names the member').toContain("the request's front-matter `workItemOverrides`");
    expect(step, 'every override is written').toMatch(/\bWrite every value the request's front-matter `workItemOverrides` sets into work-item\.json\b/u);
    expect(step, 'objects merge').toMatch(/\bobjects merge\b/u);
    expect(step, 'arrays and scalars replace').toMatch(/\barrays and scalars replace\b/u);
    expect(step, 'an override wins').toMatch(/\bAn override wins over your own judgment\b/u);
    expect(step, 'a disagreement goes to Decisions').toMatch(/\byou may record a disagreement in the Decisions section\b/u);
    expect(step, 'but no deviation').toMatch(/\bbut you do not deviate from the override\b/u);
  });
});

describe('sdlc-claude-entry asks about the primary-gates-failed entry (WI-0145)', () => {
  // SDLC-TEST-CASE: WI-0145-10000000_TC-DISPATCHER-ASKS
  it('WI-0145-10000000_TC-DISPATCHER-ASKS the dispatcher\'s question list and classification description name the primary-gates-failed entry', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    // Only the two bullets count: `primary-gates-failed` named in the answer list or elsewhere does not satisfy them.
    const ask = sectionBullets(definitionSection(body, 'Ask the user (AskUserQuestion), never decide')).map(flat)
      .filter((bullet) => bullet.startsWith('every `attention` entry whose stage is `needs-user`'));
    expect(ask, 'one bullet asks about needs-user attention entries').toHaveLength(1);
    expect(ask[0], 'the question list names the entry').toContain('`primary-gates-failed`');
    const attention = sectionBullets(definitionSection(body, 'The classification (your only source of truth)')).map(flat)
      .filter((bullet) => bullet.startsWith('`attention`:'));
    expect(attention, 'one attention bullet describes the classification').toHaveLength(1);
    expect(attention[0], 'the classification description names the entry').toContain('`primary-gates-failed`');
  });
});

describe('sdlc-claude-entry lists the hold commands among the answers it carries out (WI-0254)', () => {
  /** The `- ` entries of the carry-out list of the "Ask the user" section, each whole, and the section itself. */
  async function askSection(): Promise<{ section: string; answers: string[] }> {
    const section = definitionSection(await agentBody('sdlc-claude-entry.md'), 'Ask the user (AskUserQuestion), never decide');
    const start = section.indexOf("Carry out the user's answer with the state script, and only with it:");
    const end = section.indexOf('Anything the answer requires beyond these', start);
    expect(start, 'the answer list').toBeGreaterThanOrEqual(0);
    expect(end, 'the sentence that ends the answer list').toBeGreaterThan(start);
    return { section, answers: section.slice(start, end).split('\n').filter((line) => line.startsWith('- ')) };
  }

  // SDLC-TEST-CASE: WI-0254-10000000_TC-CARRY-OUT-HOLD
  it('WI-0254-10000000_TC-CARRY-OUT-HOLD lists hold for a work item taken over by hand and clear --key hold for one handed back', async () => {
    const { answers } = await askSection();
    const hold = answers.filter((line) => line.includes('`hold --work-item <ID> [--reason <text>]`'));
    expect(hold, 'one entry for the work item the user takes over').toHaveLength(1);
    expect(hold[0], 'its situation').toMatch(/takes over by hand/u);
    expect(hold[0], 'not the hand-back command').not.toContain('--key hold');
    const back = answers.filter((line) => line.includes('`clear --work-item <ID> --key hold`'));
    expect(back, 'one entry for the work item the user hands back').toHaveLength(1);
    expect(back[0], 'its situation').toMatch(/hands back/u);
    expect(back[0], 'not the take-over command').not.toContain('`hold --work-item');
    expect(hold[0], 'the two situations are different entries').not.toBe(back[0]);
  });

  // SDLC-TEST-CASE: WI-0254-10000000_TC-HELD-REPORTED
  it('WI-0254-10000000_TC-HELD-REPORTED has the report name a work item held for manual handling as held by the user', async () => {
    const report = markdownSection(await agentBody('sdlc-claude-entry.md'), '## Report');
    expect(report, 'the report section').not.toBe('');
    const sentence = report.split(/(?<=\.) /u).find((text) => text.includes('held for manual handling')) ?? '';
    expect(sentence, 'a sentence names the reason').not.toBe('');
    expect(sentence, 'it begins the reason').toMatch(/reason beginning `held for manual handling`/u);
    expect(sentence, 'it is reported as held by the user').toMatch(/is reported as held by the user/u);
  });

  // SDLC-TEST-CASE: WI-0254-10000000_TC-HELD-NOT-ASKED
  it('WI-0254-10000000_TC-HELD-NOT-ASKED has the dispatcher not ask the user about a work item held for manual handling', async () => {
    const { section } = await askSection();
    const sentence = section.split(/(?<=\.) /u).find((text) => text.includes('held for manual handling')) ?? '';
    expect(sentence, 'a sentence names the reason').not.toBe('');
    expect(sentence, 'it is held by the user').toMatch(/is held by the user/u);
    expect(sentence, 'it is not asked about').toMatch(/do not ask the user about it/u);
    const bullets = sectionBullets(section).map(flat);
    const ask = bullets.slice(0, bullets.findIndex((bullet) => bullet.startsWith('an agent report')) + 1);
    expect(ask.length, 'the "Ask about:" bullets').toBeGreaterThan(0);
    expect(ask[0], 'needs-user items are still asked about').toBe('every item whose stage is `needs-user`;');
    for (const bullet of ask) {
      expect(bullet, 'no held work item in the questions').not.toMatch(/held for manual handling|\bhold\b/u);
    }
  });

  // SDLC-TEST-CASE: WI-0254-10000000_TC-CARRY-OUT-KEPT
  it('WI-0254-10000000_TC-CARRY-OUT-KEPT keeps the commands already in the carry-out list', async () => {
    const { answers } = await askSection();
    const list = answers.join('\n');
    for (const entry of [
      '`release --work-item <ID>`',
      '`unlock --name <integrator|main-checkout|steward>',
      '`clear --work-item <ID> --key needs-user`',
      '`clear --work-item <ID> --key planning`',
      '`request approve <key>`',
      '`request reject <key> --reason <the user\'s reason>`',
      '`merge-as-is',
    ]) {
      expect(list, entry).toContain(entry);
    }
    expect(answers.filter((line) => line.startsWith('- `config-invalid`:')), 'the config-invalid entry').toHaveLength(1);
  });
});

// WI-0243: edit drafts. The guard keeps refusing `work-item new` and `work-item new edit` to every role, and the
// definitions and SKILL.md describe the edit draft.
describe('edit drafts of request-only work items (WI-0243)', () => {
  // SDLC-TEST-CASE: WI-0243-10000000_TC-GUARD-NEW-EDIT
  it('WI-0243-10000000_TC-GUARD-NEW-EDIT refuses work-item new and work-item new edit to every guard role', async () => {
    const { ROLES } = await import(guardPath) as { ROLES: readonly string[] };
    const { main } = await fixtureRepository();
    const commands = [
      'sdlc work-item new edit --work-item WI-0001 --title t',
      'node ./bin/cli.js work-item new edit --work-item WI-0001 --request r.md',
      '(cd "$SDLC_REPO" && sdlc work-item new edit --work-item WI-0001 --title t --json)',
      'sdlc work-item new --title t',
    ];
    expect(ROLES.length, 'the guard has roles').toBeGreaterThan(0);
    const decisions: string[] = [];
    for (const role of ROLES) {
      for (const command of commands) decisions.push(`${role}: ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
    }
    expect(decisions).toEqual(ROLES.flatMap((role) => commands.map((command) => `${role}: ${command}: 2`)));
  });

  // SDLC-TEST-CASE: WI-0243-10000000_TC-DEFINITIONS-EDIT-DRAFT
  it('WI-0243-10000000_TC-DEFINITIONS-EDIT-DRAFT has SKILL.md, the implementer and the reviewer describe the edit draft, the reviewer prescribe it, and the dispatcher ask about it as an edit of its target', async () => {
    const skill = flat(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'));
    const descriptions: Array<[string, string]> = [
      ['SKILL.md', skill],
      ['sdlc-implementer.md', flat(definitionSection(await agentBody('sdlc-implementer.md'), 'Editing a filed request'))],
      ['sdlc-reviewer.md', flat(definitionSection(await agentBody('sdlc-reviewer.md'), 'Editing a filed request'))],
    ];
    const problems: string[] = [];
    for (const [file, text] of descriptions) {
      if (text === '') problems.push(`${file}: no description of the edit draft`);
      const statements: Array<[string, RegExp]> = [
        ['written into requires-approval/ of the main checkout', /\.claude\/\.scratch\/sdlc-work-item-new\/requires-approval\/<key>\.md/u],
        ['the header names the target in workItem', /\bheader holds `workItem` \(the request-only target/u],
        ['no priority', /\bholds no `priority`/u],
        ['gives the title, the body or both', /\bat least one of the title and the body\b/iu],
        ['the filer applies it with work-item new edit once approved', /\brequest filer (?:then )?(?:applies it|runs)[^.]*work-item new edit/u],
      ];
      for (const [label, pattern] of statements) if (!pattern.test(text)) problems.push(`${file}: ${label}`);
    }
    expect(problems).toEqual([]);

    const findings = flat(markdownSection(await agentBody('sdlc-reviewer.md'), '## Findings and priority'));
    expect(findings, 'the reviewer prescribes an edit draft').toMatch(/the finding prescribes an edit draft, as "Editing a filed request" says, not running `work-item new edit`/u);
    const offenders = (await loadAgents()).filter((agent) => flat(agent.body).includes('sdlc work-item new')).map((agent) => agent.file);
    expect(offenders, 'no definition names sdlc work-item new').toEqual([]);

    const entry = await agentBody('sdlc-claude-entry.md');
    const ask = flat(markdownSection(entry, '## Ask the user'));
    expect(ask, 'an edit of the work item named by workItem').toMatch(/A `requests` entry that has `workItem` is an edit draft: the user approves or rejects it as an edit of the request of that work item/u);
    expect(ask, 'carried out with request approve or reject').toContain('Carry out the answer with `request approve <key>` or `request reject <key> --reason <the user\'s reason>`, as for a new draft');
    expect(ask, 'approve moves it to accepted/').toContain('`request approve <key>` moves an edit draft from `requires-approval/` to `accepted/`, where the filer applies it');
  });
});

describe('WI-0202 the integrator lands an accepted plan with one command', () => {
  // SDLC-TEST-CASE: WI-0202-10000000_TC-DEFINITION-RUNS-COMMAND
  it('WI-0202-10000000_TC-DEFINITION-RUNS-COMMAND the integrator\'s plan-integrate stage runs land-plan, takes no lock itself, stops on a refusal and flags a failure, and the Exclusive lock section exempts that stage', async () => {
    const body = await integratorBody();
    const stage = markdownSection(body, '## Stage `plan-integrate`');
    expect(stage, 'the plan-integrate section').not.toBe('');
    expect(stage, 'runs land-plan with the prompt\'s work item, round, commit and the trailer').toMatch(/STATE land-plan --work-item <ID> --round <Round> --commit <Commit> --trailer "<the Co-Authored-By trailer given in your session instructions>"/u);
    for (const separate of ['STATE overlap', 'git merge --no-ff <planning branch>', 'git merge --abort', 'git worktree remove', 'git branch -d', 'STATE clear --work-item <ID> --key planning', 'STATE lock --name integrator', 'STATE unlock --name integrator']) {
      expect(stage, `the stage no longer has the integrator run ${separate}`).not.toContain(separate);
    }
    expect(stage, 'a refusal: report the holder and stop, without flagging').toMatch(/- 2: a refusal, with nothing changed: the report's `refusal` names the held lock and its holder\. Report the holder and stop; do not flag\./u);
    expect(stage, 'a failure is flagged with the command\'s failure line').toMatch(/Any other non-zero status[^]*?run `STATE flag --work-item <ID> --by sdlc-integrator --reason "<the failure line the command wrote on standard error>"`/u);
    expect(stage.indexOf('STATE flag'), 'the only flag is on the failure path').toBeGreaterThan(stage.indexOf('Any other non-zero status'));
    expect(stage.split('STATE flag'), 'one flag command in the stage').toHaveLength(2);
    expect(stage, 'the validation is a step the command runs').toContain('4. `sdlc work-item validate --work-item <ID> --json` in the main checkout is valid');
    expect(stage, 'the overlap stays advisory').toContain('Do not send the plan back');
    const lock = markdownSection(body, '## Exclusive lock');
    expect(lock, 'the lock section names the stage and the command').toContain('In stage `plan-integrate` you take and release no integrator lock yourself: `land-plan` takes and releases the integrator lock of the primary branch (`--target <primary branch>`) itself');
    expect(lock, 'the lock is still taken for stage integrate, per merge target').toContain('`STATE lock --name integrator --target <primary branch> --owner sdlc-integrator --work-item <ID>`');
    expect(stage, 'the dependents step runs after the validation and before the cleanup, in the command').toMatch(/4\. `sdlc work-item validate[^]*? 5\. Record dependents[^]*?`sdlc work-item update-dependents`[^]*?`<ID>: chore\(work-item\): record dependents`[^]*? 6\. The cleanup/u);
  });
});

describe('sdlc-claude-entry flagged non-item agents (WI-0175)', () => {
  // SDLC-TEST-CASE: WI-0175-10000000_TC-DISPATCHER-RULE-4
  it('WI-0175-10000000_TC-DISPATCHER-RULE-4 tells the dispatcher to flag a non-item agent with the start entry\'s workItemId and to ask about and clear its flag', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const cycle = markdownSection(body, '## Dispatch cycle');
    const rule = /\b4\. If an agent stops on a failed precondition.*?(?= The claims file,)/u.exec(cycle)?.[0] ?? '';
    expect(rule, 'rule 4 of the dispatch cycle').not.toBe('');
    expect(rule, 'flags with the start entry\'s workItemId').toContain('flag --work-item <workItemId>');
    expect(rule, 'no longer flags with <ID>').not.toContain('flag --work-item <ID>');
    expect(rule, 'rule 4 keeps its trigger').toContain('twice for the same work item and stage');
    expect(rule, 'rule 4 keeps its stop').toContain('do not start it a third time');
    expect(rule, 'rule 4 keeps its author').toContain('--by sdlc-claude-entry');

    const classification = sectionBullets(definitionSection(body, 'The classification (your only source of truth)')).map(flat);
    const attention = classification.find((bullet) => bullet.startsWith('`attention`:')) ?? '';
    expect(attention, 'the attention description names flagged agents').toMatch(/\bflagged agents?\b/u);
    expect(attention, 'it names the agents').toMatch(/\bsteward\b[^.]*\bstability improver\b/u);

    const ask = sectionBullets(definitionSection(body, 'Ask the user (AskUserQuestion), never decide')).map(flat);
    const listed = ask.find((bullet) => bullet.startsWith('every `attention` entry whose stage is `needs-user`')) ?? '';
    expect(listed, 'the needs-user attention entries name flagged agents').toMatch(/\bflagged agents?\b/u);
    const clear = ask.find((bullet) => bullet.includes('--key needs-user')) ?? '';
    expect(clear, 'the clear line').toContain('`clear --work-item <ID> --key needs-user`');
    expect(clear, 'the clear line covers a flagged agent').toMatch(/\bflagged agents?\b/u);
    expect(clear, 'the clear line names both pseudo work items').toMatch(/`steward`[^.]*`stability-improver`/u);
  });
});

describe('run-numbered scratch file names (WI-0193)', () => {
  const RUN_NUMBER_RULE = /\bone more than the highest `<n>` of the `<role>-r<n>-` files already (?:in it|there)\b[^.]*\band 1 when there is none\b/u;

  // SDLC-TEST-CASE: WI-0193-10000000_TC-DEFINITIONS-RUN-NAMES
  it('WI-0193-10000000_TC-DEFINITIONS-RUN-NAMES has every agent definition with a Scratch directory section give the run-numbered naming rule', async () => {
    const withSection = (await loadAgents()).filter((agent) => agent.body.split('\n').some((line) => line.startsWith('## Scratch directory')));
    expect(withSection.map((agent) => agent.file)).toEqual(expect.arrayContaining([
      'sdlc-implementer.md',
      'sdlc-integrator.md',
      'sdlc-planner.md',
      'sdlc-rebaser.md',
      'sdlc-reviewer.md',
      'sdlc-scope-request-reviewer.md',
      'sdlc-strategy-reviewer.md',
      'sdlc-work-item-scorer.md',
    ]));
    for (const agent of withSection) {
      const section = markdownSection(agent.body, '## Scratch directory');
      expect(section, `${agent.file} lists the directory first`).toMatch(/\bBefore your first write there, list that directory\b/u);
      expect(section, `${agent.file} name form`).toContain('`<role>-r<n>-<purpose>`');
      expect(section, `${agent.file} numbering rule`).toMatch(RUN_NUMBER_RULE);
      expect(section, `${agent.file} example`).toMatch(/`[a-z-]+-r2-[^`\s]+`/u);
      expect(section, `${agent.file} bare rule`).not.toContain('Name your files `<role>-<purpose>`');
    }
  });

  // SDLC-TEST-CASE: WI-0193-10000000_TC-SKILL-RUN-NAMES
  it('WI-0193-10000000_TC-SKILL-RUN-NAMES has the SKILL.md scratch paragraph give the run-numbered naming rule', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const section = markdownSection(skill, '## 4. Branch-safe work-item processing');
    expect(section, 'the section exists').toContain('scratch files');
    expect(section, 'lists the directory first').toMatch(/\blists the scratch directory before its first write\b/u);
    expect(section, 'name form').toContain('`<role>-r<n>-<purpose>`');
    expect(section, 'numbering rule').toMatch(/\bone more than the highest `<n>` of its role already there\b[^.]*\band 1 when there is none\b/u);
    expect(section, 'bare rule').not.toContain('named `<role>-<purpose>`');
  });
});
