/**
 * Tests of WI-0313: the implementer's and the reviewer's definitions send a run that loads the host on purpose
 * through `STATE load-run`, next to their `STATE gate-run` rule. The helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, sectionBullets } from '../support/agent-definitions.js';

/** The statements of the rule, as the text of the definition of `agent` must hold them (whitespace collapsed). */
function loadRunStatements(agent: string): string[] {
  return [
    'A run that loads the host on purpose',
    'test processes started side by side',
    'test runs started so that they overlap',
    `\`STATE load-run --work-item <ID> --agent ${agent} --command "<command>"\``,
    'never straight to the command',
    'it waits until no gate run of another work item executes',
    'holds those runs back while it runs',
  ];
}

/** The names of the statements `text` lacks. */
function missing(text: string, agent: string): string[] {
  return loadRunStatements(agent).filter((statement) => !text.includes(statement));
}

describe('WI-0313 definitions', () => {
  // SDLC-TEST-CASE: WI-0313-10000000_TC-DEFINITIONS
  it('WI-0313-10000000_TC-DEFINITIONS the implementer and reviewer definitions send runs that load the host on purpose through STATE load-run, next to their gate-run rule', async () => {
    const implementer = await agentBody('sdlc-implementer.md');
    const bullets = sectionBullets(definitionSection(implementer, 'Gates and commits'));
    const gateRunBullet = bullets.findIndex((bullet) => bullet.startsWith('Every run of a gate or of the full test suite goes through `STATE gate-run`'));
    expect(gateRunBullet, 'the implementer keeps its gate-run bullet').toBeGreaterThanOrEqual(0);
    expect(bullets[gateRunBullet], 'the gate-run bullet still sends every gate and full-suite run through STATE gate-run').toContain('never straight to the command');
    const next = bullets[gateRunBullet + 1] ?? '';
    expect(missing(next, 'sdlc-implementer'), 'the bullet directly after the gate-run bullet states the load-run rule').toEqual([]);
    expect(next, 'it is the rule of the implementer, not the reviewer').not.toContain('--agent sdlc-reviewer');

    const reviewer = await agentBody('sdlc-reviewer.md');
    const trace = definitionSection(reviewer, 'Trace gate');
    const stepOne = trace.slice(trace.indexOf('\n1. '), trace.indexOf('\n2. '));
    expect(stepOne.length, 'the reviewer has a step 1 of Trace gate').toBeGreaterThan(0);
    expect(stepOne, 'step 1 still runs the full suite through STATE gate-run').toContain('`STATE gate-run --work-item <ID> --agent sdlc-reviewer --command "<command>"`');
    expect(stepOne, 'step 1 keeps the comparison runs through STATE gate-run').toContain('go through `STATE gate-run` too');
    expect(missing(stepOne, 'sdlc-reviewer'), 'step 1 states the load-run rule').toEqual([]);
    expect(stepOne, 'it is the rule of the reviewer, not the implementer').not.toContain('--agent sdlc-implementer');
  });
});
