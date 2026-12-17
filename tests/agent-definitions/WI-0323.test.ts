/**
 * Test of WI-0323 about the implementer and reviewer definitions: both name `sdlc work-item proof-check` as the way to
 * produce and to check the fail-without-change proof and keep their existing proof wording. The shared helpers come
 * from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, markdownSection } from '../support/agent-definitions.js';

describe('the implementer and reviewer definitions and the fail-without-change proof (WI-0323)', () => {
  // SDLC-TEST-CASE: WI-0323-10000000_TC-AGENT-DEFINITIONS
  it('WI-0323-10000000_TC-AGENT-DEFINITIONS names proof-check as the way to produce and to check the proof and keeps the existing wording', async () => {
    const implement = definitionSection(await agentBody('sdlc-implementer.md'), 'Implement');
    expect(implement, 'the Implement section exists').not.toBe('');
    const produce = /- Write each test before or with its code\.[^\n]*/u.exec(implement)?.[0] ?? '';
    expect(produce, 'the bullet about the proof names the command').toContain('sdlc work-item proof-check --work-item <ID>');
    expect(produce, 'the bullet keeps the instruction to show the proof').toContain('Show that the new tests fail without the production change');
    expect(produce, 'the bullet keeps what is recorded').toContain('record that proof: which tests fail, and which pass either way and why');

    const criteria = markdownSection(await agentBody('sdlc-reviewer.md'), '## Review criteria');
    expect(criteria, 'the review criteria exist').not.toBe('');
    const check = /- Each test would fail if its behavior broke\..*?(?= - [A-Z])/u.exec(criteria)?.[0] ?? '';
    expect(check, 'the criterion keeps the recorded-proof and spot-check wording').toContain('Check the recorded fail-without-change proof, and spot-check it by reasoning or by mutating a temporary copy outside the worktree.');
    expect(check, 'the criterion names the command as the way to check the proof').toContain('Run `sdlc work-item proof-check --work-item <ID>` to check the proof');
  });
});
