/**
 * Tests of WI-0247: the steward runs the sdlc test suite after a definition edit through `STATE gate-run`, in the
 * main checkout of the sdlc repository, so the run counts against `gateConcurrency` like every other gate run.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, sectionBullets } from '../support/agent-definitions.js';

describe('WI-0247 steward definition', () => {
  // SDLC-TEST-CASE: WI-0247-10000000_TC-STEWARD-DEFINITION
  it('WI-0247-10000000_TC-STEWARD-DEFINITION the steward definition runs the suite after a definition edit through STATE gate-run in the main checkout', async () => {
    const body = await agentBody('sdlc-steward.md');
    const bullets = sectionBullets(definitionSection(body, 'Improve agent definitions'));
    const editing = bullets.filter((bullet) => bullet.startsWith('After editing'));
    expect(editing, 'one "After editing" bullet in Improve agent definitions').toHaveLength(1);
    const bullet = flat(editing[0]);
    expect(bullet, 'runs the suite through STATE gate-run as the steward').toContain('`STATE gate-run --work-item steward --agent sdlc-steward');
    expect(bullet, 'names the sdlc repository\'s main checkout').toMatch(/\bmain checkout of the sdlc repository\b/u);
    expect(bullet, 'says the suite must pass').toMatch(/\bmust pass\b/u);
    expect(bullet, 'keeps the mention of the definition test').toContain('tests/agent-definitions.test.ts');
  });
});
