/**
 * Tests of WI-0322 about the sdlc-implementer and sdlc-reviewer definitions: the implementer runs
 * `sdlc work-item plan-currency --work-item <ID>` before its first change and the reviewer before each review round,
 * and both read the findings as input, a place to look and not a defect. The shared helpers come from
 * tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { definitionSection, flat, loadAgents } from '../support/agent-definitions.js';

const COMMAND = 'sdlc work-item plan-currency --work-item <ID>';

describe('the implementer and reviewer definitions and work-item plan-currency (WI-0322)', () => {
  // SDLC-TEST-CASE: WI-0322-10000000_TC-AGENT-DEFINITIONS
  it('WI-0322-10000000_TC-AGENT-DEFINITIONS has the implementer run the command before its first change and the reviewer before each review round, and both read findings as input', async () => {
    const agents = await loadAgents();
    const implementer = agents.find((agent) => agent.file === 'sdlc-implementer.md');
    const reviewer = agents.find((agent) => agent.file === 'sdlc-reviewer.md');
    expect(implementer, 'sdlc-implementer.md exists').toBeDefined();
    expect(reviewer, 'sdlc-reviewer.md exists').toBeDefined();

    // The implementer: its own section, before the first change.
    const plan = definitionSection(implementer!.body, 'Plan currency (every stage, before your first change)');
    expect(plan, 'the implementer has a plan-currency section').not.toBe('');
    expect(plan).toContain(COMMAND);
    expect(plan.indexOf('before your first change'), 'before the first change').toBeGreaterThanOrEqual(0);
    expect(plan.indexOf('before your first change')).toBeLessThan(plan.indexOf(COMMAND));
    expect(plan).toMatch(/a finding is a place to look and not a defect/u);
    expect(plan).toMatch(/the command reports only/u);
    // It stays after the stages' start sections and before the work itself.
    const body = implementer!.body;
    expect(body.indexOf('\n## Plan currency'), 'after Rework').toBeGreaterThan(body.indexOf('\n## Rework (stage `rework`)'));
    expect(body.indexOf('\n## Plan currency'), 'before Implement').toBeLessThan(body.indexOf('\n## Implement\n'));

    // The reviewer: in its Read section, before each review round, a re-review included.
    const read = definitionSection(reviewer!.body, 'Read');
    const at = read.indexOf(COMMAND);
    expect(at, 'the Read section runs the command').toBeGreaterThanOrEqual(0);
    expect(read.slice(0, at)).toMatch(/Before each review round \(a re-review included\)/u);
    expect(read).toMatch(/a finding is a place to look and not a defect/u);
    expect(read).toMatch(/the command reports only/u);

    // Only these two definitions run it, and the guard roles are as they were.
    for (const agent of agents) {
      const runs = flat(agent.body).includes('plan-currency');
      expect(runs, agent.file).toBe(agent.file === 'sdlc-implementer.md' || agent.file === 'sdlc-reviewer.md');
    }
    const hook = (agent: { frontmatter: Record<string, unknown> }): string => JSON.stringify(agent.frontmatter.hooks);
    expect(hook(implementer!)).toMatch(/sdlc-agent-guard\.mjs\\" implementer --agent sdlc-implementer/u);
    expect(hook(reviewer!)).toMatch(/sdlc-agent-guard\.mjs\\" reviewer --agent sdlc-reviewer/u);
  });
});
