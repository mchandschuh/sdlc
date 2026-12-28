/**
 * Tests of WI-0352: the implementer's, reviewer's and integrator's definitions say, where they name the validation step
 * beside `STATE gate-run`, that a record validation run through it takes no turn. The helpers come from
 * tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, markdownSection, sectionBullets } from '../support/agent-definitions.js';

const SENTENCE = 'A record validation (`STATE validate`, or `work-item validate`, `task validate` or `work-item trace` of the sdlc CLI) that is the whole `--command` of a `STATE gate-run` call, written in plain words (no quote, `$`, redirection or further command), takes no turn and starts at once.';

/** The one bullet of the `## <heading>` section of `body` that starts with `start`. */
function bullet(body: string, heading: string, start: string): string {
  const found = sectionBullets(definitionSection(body, heading)).map(flat).filter((entry) => entry.startsWith(start));
  expect(found, `one bullet of "${heading}" starts "${start}"`).toHaveLength(1);
  return found[0];
}

describe('WI-0352 definitions', () => {
  // SDLC-TEST-CASE: WI-0352-10000000_TC-DEFINITIONS
  it('WI-0352-10000000_TC-DEFINITIONS the implementer, reviewer and integrator definitions say that a record validation run through STATE gate-run takes no turn', async () => {
    const implementer = bullet(await agentBody('sdlc-implementer.md'), 'Gates and commits', 'After the final edit');
    const reviewer = bullet(await agentBody('sdlc-reviewer.md'), 'Review criteria (each criterion in the review task, plus)', 'Every command that `STATE gates --work-item <ID>` prints');
    const gate = markdownSection(await agentBody('sdlc-integrator.md'), '### Gate (in the work item\'s worktree)');
    const integrator = gate.slice(gate.indexOf(' 4. Run every command'), gate.indexOf(' 5. Run `sdlc work-item merge-check'));

    for (const [agent, item] of [['implementer', implementer], ['reviewer', reviewer], ['integrator', integrator]]) {
      expect(item, `${agent}: the sentence`).toContain(SENTENCE);
    }
    for (const statement of ['`STATE gate-run --work-item <ID> --agent sdlc-implementer --command "<gate>"`', '`STATE validate --work-item <ID>`', '`sdlc hook precommit testCase`']) {
      expect(implementer, 'the implementer keeps its validation step').toContain(statement);
    }
    expect(reviewer, 'the reviewer keeps its validation step').toContain('passes when you run it through `STATE gate-run`, and so does `STATE validate --work-item <ID>`');
    for (const statement of ['`STATE gate-run --work-item <ID> --agent sdlc-integrator --command "<gate>"`', '`STATE validate --work-item <ID>`', '`sdlc hook precommit testCase`']) {
      expect(integrator, 'the integrator keeps its validation step').toContain(statement);
    }
  });
});
