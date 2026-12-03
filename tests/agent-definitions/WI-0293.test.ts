/**
 * Tests of WI-0293: the dispatcher and integrator definitions and SKILL.md say that the merge train also lands accepted
 * plans (`plan-integrate`) and that, while it runs, the integrator gets only the work items the train left, plans
 * included. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flat, repositoryRoot } from '../support/agent-definitions.js';

describe('the definitions and the guide on the merge train and plans (WI-0293)', () => {
  // SDLC-TEST-CASE: WI-0293-10000000_TC-DEFINITIONS
  it('WI-0293-10000000_TC-DEFINITIONS the dispatcher and integrator definitions and SKILL.md say the train also lands plans and the integrator gets only what it left', async () => {
    const dispatcher = await readFile(join(repositoryRoot, '.claude', 'agents', 'sdlc-claude-entry.md'), 'utf8');
    const start = dispatcher.indexOf('\n## Start\n');
    const startSection = dispatcher.slice(start, dispatcher.indexOf('\n## ', start + 1));
    const step = startSection.split(/\n(?=\d+\. )/u).slice(1).map(flat).find((text) => text.includes('Monitor on `node SCRIPTS/sdlc-merge-train.mjs`'));
    expect(step, 'a Start step starts a Monitor on the merge train').toBeDefined();
    expect(step, 'the step says the train also lands accepted plans').toMatch(/\balso lands accepted plans \(`plan-integrate`\)/u);
    expect(step, 'the step says the integrator gets only the items the train left, plans included').toMatch(/gives the integrator only the work items the train left, plans included/u);

    const integrator = await readFile(join(repositoryRoot, '.claude', 'agents', 'sdlc-integrator.md'), 'utf8');
    const opening = flat(integrator.slice(0, integrator.indexOf('\n## ')));
    expect(opening, 'the opening says the train also lands accepted plans').toMatch(/\balso lands accepted plans \(`plan-integrate`\)/u);
    expect(opening, 'the integrator handles every plan-integrate work item the train does not take').toMatch(/\bhandle[^.]*every `plan-integrate` work item it does not take\b/u);

    const guide = flat(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'));
    expect(guide, 'the sentence that lists who changes branch history says the train also lands accepted plans').toMatch(
      /Only implementers \(rebasing their context branch\)[^]{0,500}?\bmerge train\b[^]{0,200}?\balso lands accepted plans \(`plan-integrate`\)[^]{0,500}?\bchange branch history\b/u,
    );
    expect(guide, 'the start-list passage says the train also lands accepted plans').toMatch(/The train also lands accepted plans \(`plan-integrate`\) whose step-1 preconditions hold/u);
    expect(guide, 'while the train runs the start list gives the integrator only the work items it left, plans included').toMatch(
      /while the merge train runs, the dispatch start list gives the integrator only the `integrate` work items the train left[^.]*?only the work items the train left, plans included/iu,
    );
  });
});
