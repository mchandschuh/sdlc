/**
 * Tests of WI-0294: the definition of sdlc-work-item-scorer, its entry in the dispatcher's Agent list, and the planner
 * definition's account of the scorer's commit. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, loadAgents, markdownSection } from '../support/agent-definitions.js';

const SCORER = 'sdlc-work-item-scorer.md';

function toolList(value: unknown): string[] {
  return String(value).split(',').map((tool) => tool.trim());
}

describe('the sdlc-work-item-scorer definition (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-SCORER-DEFINITION
  it('WI-0294-10000000_TC-SCORER-DEFINITION defines the scorer under the planner guard role, the model sonnet and the dispatcher Agent list, and bounds what it writes', async () => {
    const agents = await loadAgents();
    const scorer = agents.find((agent) => agent.file === SCORER);
    expect(scorer, `${SCORER} exists`).toBeDefined();
    const { frontmatter, body } = scorer as NonNullable<typeof scorer>;

    expect(frontmatter.name).toBe('sdlc-work-item-scorer');
    expect(frontmatter.model).toBe('sonnet');
    const tools = toolList(frontmatter.tools);
    for (const tool of ['Read', 'Grep', 'Glob', 'Bash', 'Write']) expect(tools, `tool ${tool}`).toContain(tool);
    for (const tool of ['Edit', 'NotebookEdit', 'Agent']) expect(tools.filter((entry) => entry.startsWith(tool)), `no ${tool}`).toEqual([]);
    const hooks = (frontmatter.hooks as { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }).PreToolUse;
    const commands = hooks.flatMap((entry) => entry.hooks.map((hook) => hook.command));
    expect(commands, 'one PreToolUse hook').toHaveLength(1);
    expect(commands[0]).toMatch(/sdlc-agent-guard\.mjs" planner --agent sdlc-work-item-scorer'?$/u);

    const flatBody = body.replace(/\s+/gu, ' ');
    const clauses: Record<string, RegExp> = {
      'stage score is required': /prompt names stage `score`/u,
      'stops unless there is no score record': /neither `\.docs\/work-items\/<ID>\/work-item-score\.json` nor a `work-item\.json`/u,
      'creates the planning worktree': /git worktree add -b <ID>-planning \.\.\/<repo>-<ID>-planning <primary>/u,
      'reuses the branch and worktree that exist': /already exists, add\s+the worktree for it instead, or reuse the worktree that exists/u,
      'reads the request and the code': /read the request, `\.docs\/work-items\/<ID>\/work-item-request\.md`, and the code it touches/u,
      'the three keys': /`complexity`, `risk` and `levelOfEffort` a `level`, `routine`, `moderate` or `high`, and a\s+`rationale`/u,
      'the criteria document': /\.docs\/work-item-scoring\.md/u,
      'the record form': /work-item-score\/v1/u,
      'stages only the record': /Stage only `\.docs\/work-items\/<ID>\/work-item-score\.json`/u,
      'the commit subject': /<ID>: docs\(scoring\): score the work item/u,
      'the commit trailer': /commitTrailer/u,
      'writes no other file': /You write no other repository file: no `work-item\.json`, no task record/u,
      'does not plan': /you do not plan/u,
      'runs no STATE planning': /Run no `STATE planning` command/u,
      'never pushes, tags or skips hooks': /never push, tag, or use `--no-verify`/u,
      'the defects section': /## sdlc defects and missing features/u,
    };
    const missing = Object.entries(clauses).filter(([, pattern]) => !pattern.test(flatBody)).map(([name]) => name);
    expect(missing, 'clauses missing from the scorer definition').toEqual([]);

    const entry = agents.find((agent) => agent.file === 'sdlc-claude-entry.md');
    expect(toolList(entry?.frontmatter.tools).join(','), 'the dispatcher may start the scorer').toMatch(/Agent\(sdlc-work-item-scorer(,|\))/u);
  });
});

describe('the sdlc-planner definition and the scorer commit (WI-0294)', () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-PLANNER-DEFINITION
  it('WI-0294-10000000_TC-PLANNER-DEFINITION accounts for the scorer commit in the planning worktree, the one-commit rule and the revise section, and keeps the existing clauses', async () => {
    const body = await agentBody('sdlc-planner.md');
    const worktree = markdownSection(body, '## 2. Planning worktree');
    const gate = markdownSection(body, '## 4. Gate, then one commit');
    const revise = markdownSection(body, '## Revise (stage `plan-revise`)');
    for (const [name, section] of Object.entries({ worktree, gate, revise })) expect(section.length, `${name} section is read`).toBeGreaterThan(0);

    expect(worktree, 'the scorer commit and its record').toMatch(/may already hold the scorer's commit[^.]*`\.docs\/work-items\/<ID>\/work-item-score\.json`/u);
    expect(worktree, 'a branch of only the scorer commit counts as without commits of the planner').toMatch(/whose only commits are the scorer's counts as one without commits of your own/u);
    expect(worktree, 'the record is never changed or deleted').toMatch(/never change or delete that record/u);
    expect(worktree, 'the existing merge clause is kept').toContain('is first brought to the current primary branch with `git merge <primary>`');
    expect(worktree, 'the existing worktree clause is kept').toContain('git worktree add -b <ID>-planning ../<repo>-<ID>-planning <primary>');

    expect(gate, 'planning is the scorer commit plus one planner commit and the findings commits').toMatch(
      /Planning is always the scorer's commit, when there is one, plus exactly one planner commit and the strategy reviewer's findings commits/u,
    );
    expect(gate, 'the existing gate clause is kept').toContain('Do not run the test suite, typecheck or build');

    expect(revise, 'replacing the planning commit folds the scorer commit in and keeps the record').toMatch(/Replacing the planning commit folds the scorer's commit into it.*keeps that record unchanged in the tree/u);
    expect(revise, 'the existing reset clause is kept').toContain('git reset --soft "$(git merge-base HEAD <primary>)"');
    expect(revise, 'the existing strategy-review clause is kept').toContain('Never edit or delete anything under `.docs/work-items/<ID>/strategy-review/`');
  });
});
