/**
 * Tests of WI-0321 about the sdlc-reviewer and sdlc-integrator definitions: both name `sdlc work-item paths-check --work-item <ID>`
 * for the ownership step as a report only, whose exit status is not a merge gate. The shared helpers come from
 * tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, markdownSection, sectionBullets } from '../support/agent-definitions.js';

const COMMAND = 'sdlc work-item paths-check --work-item <ID>';

describe('the reviewer and integrator definitions name work-item paths-check (WI-0321)', () => {
  // SDLC-TEST-CASE: WI-0321-10000000_TC-DEFINITIONS
  it('WI-0321-10000000_TC-DEFINITIONS has the reviewer and the integrator name paths-check for the ownership step as a report only', async () => {
    const reviewer = await agentBody('sdlc-reviewer.md');
    const criteria = sectionBullets(definitionSection(reviewer, 'Review criteria (each criterion in the review task, plus)'));
    const ownership = criteria.find((bullet) => bullet.startsWith('Non-goals and forbiddenFileWrites are respected, and every changed path is inside ownedPaths'));
    expect(ownership, 'the reviewer bullet that requires every changed path to be inside ownedPaths').toBeDefined();
    expect(ownership, 'the reviewer runs the command').toContain(`Run \`${COMMAND}\``);
    expect(ownership, 'the reviewer weighs each path it reports').toMatch(/\bweigh each path it reports\b/u);
    expect(ownership, 'a report that is not a merge gate').toMatch(/\bread-only report, and its exit status is not a merge gate\b/u);
    // The sentences about scope grants stay.
    expect(ownership).toContain('A path granted by a scope request is the exception');
    expect(ownership).toContain('only that task may write exactly that path although it overlaps a forbiddenFileWrites entry');
    expect(ownership).toContain('the rest of the entry stays forbidden');
    expect(ownership).toContain('an acceptance criterion that only restates the forbiddenFileWrites entries is read with the grant');

    const integrator = await agentBody('sdlc-integrator.md');
    const escalation = markdownSection(integrator, '### Escalation areas (after the preconditions, before the gate)');
    expect(escalation, 'the integrator still reads the branch diff').toContain('(`git diff <primary>...<branch>`) touches one.');
    expect(escalation, 'the integrator names the command where it reads the diff').toContain(`\`${COMMAND}\` reports, for the same diff, each changed path`);
    expect(escalation, 'read it with the diff').toContain('read it where you read the diff');
    expect(escalation, 'a report only, not a condition of the merge').toContain('It is a report only, and its exit status is not a condition of the merge.');
    // The definitions name no other way of using it as a gate.
    for (const text of [flat(reviewer), flat(integrator)]) expect(text).not.toMatch(/paths-check[^.]*\b(must exit 0|blocks the merge)\b/u);
  });
});
