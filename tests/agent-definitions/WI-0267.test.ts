/**
 * Tests of WI-0267: the precondition of the sdlc-planner definition refuses a rejected request and, with the acceptance
 * setting on, a request without a decision. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat } from '../support/agent-definitions.js';

describe('the sdlc-planner precondition and the acceptance stage (WI-0267)', () => {
  // SDLC-TEST-CASE: WI-0267-10000000_TC-PLANNER-PRECONDITION
  it('WI-0267-10000000_TC-PLANNER-PRECONDITION refuses a rejected request and, with the setting on, a request without a decision', async () => {
    const paragraph = flat(definitionSection(await agentBody('sdlc-planner.md'), 'Your prompt'));
    expect(paragraph, 'the section is read').toContain('The work item must be `written`');

    const clauses: Record<string, RegExp> = {
      'a rejected decision is not planned': /`acceptance` with `decision: rejected` is not `written`[^.]*report it instead of planning it/u,
      'the setting is read with STATE config': /`STATE config --key acceptance` prints `on`, a request whose front matter records no `acceptance` decision[^.]*report it instead of planning it/u,
      'the planning-branch exception': /unless its planning branch already has planning commits/u,
      'the withdrawn clause is kept': /has no `status: withdrawn`/u,
      'report that and stop is kept': /report that and stop/u,
    };
    const missing = Object.entries(clauses).filter(([, pattern]) => !pattern.test(paragraph)).map(([name]) => name);
    expect(missing, 'clauses missing from the precondition paragraph').toEqual([]);
  });
});
