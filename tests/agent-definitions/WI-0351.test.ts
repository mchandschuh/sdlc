/**
 * Tests of WI-0351: the implementer's, integrator's and reviewer's definitions name the sequence form of `STATE gate-run`
 * where they tell the agent to run every gate. The helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, markdownSection, sectionBullets } from '../support/agent-definitions.js';

const AGENTS = ['sdlc-implementer', 'sdlc-integrator', 'sdlc-reviewer'] as const;

/** The statements each of the three texts holds, `agent` being the agent of its own definition. */
function statements(agent: string): string[] {
  return [
    'in one call',
    `\`STATE gate-run --work-item <ID> --agent ${agent}\``,
    'one `--command` for each gate, in the printed order',
    'holds one gate turn from the first gate to the last',
    'stops at the first gate that fails',
    'exits with that gate\'s status',
  ];
}

/** The one bullet of the `## <heading>` section of `body` that starts with `start`. */
function bullet(body: string, heading: string, start: string): string {
  const found = sectionBullets(definitionSection(body, heading)).map(flat).filter((entry) => entry.startsWith(start));
  expect(found, `one bullet of "${heading}" starts "${start}"`).toHaveLength(1);
  return found[0];
}

describe('WI-0351 definitions', () => {
  // SDLC-TEST-CASE: WI-0351-10000000_TC-DEFINITIONS
  it('WI-0351-10000000_TC-DEFINITIONS the implementer, integrator and reviewer definitions name the sequence form where they tell the agent to run every gate', async () => {
    const implementer = bullet(await agentBody('sdlc-implementer.md'), 'Gates and commits', 'After the final edit');
    const gate = flat(markdownSection(await agentBody('sdlc-integrator.md'), '### Gate (in the work item\'s worktree)'));
    const stepStart = gate.indexOf('4. Run every command that `STATE gates --work-item <ID>` prints');
    expect(stepStart, 'the integrator has gate step 4').toBeGreaterThanOrEqual(0);
    const integrator = gate.slice(stepStart, gate.indexOf('5. Run `sdlc work-item merge-check'));
    const reviewer = bullet(await agentBody('sdlc-reviewer.md'), 'Review criteria (each criterion in the review task, plus)', 'Every command that `STATE gates --work-item <ID>` prints');

    const texts = { 'sdlc-implementer': implementer, 'sdlc-integrator': integrator, 'sdlc-reviewer': reviewer };
    for (const agent of AGENTS) {
      for (const statement of statements(agent)) expect(texts[agent], `${agent}: ${statement}`).toContain(statement);
      for (const other of AGENTS) {
        if (other !== agent) expect(texts[agent], `${agent} does not name ${other}`).not.toContain(`--agent ${other}`);
      }
      expect(texts[agent], `${agent}: the validation stays`).toContain('`STATE validate --work-item <ID>`');
    }
    for (const agent of ['sdlc-implementer', 'sdlc-integrator'] as const) {
      expect(texts[agent], `${agent}: no call for each gate`).not.toContain('each through');
      expect(texts[agent], `${agent}: the trace hook stays`).toContain('`sdlc hook precommit testCase`');
    }
  });
});
