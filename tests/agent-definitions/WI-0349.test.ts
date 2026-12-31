/**
 * Tests of WI-0349: the steward definition runs the `progress` report for each repository a process review reads and
 * records its findings in the process review, or in its report in mode `proposal-only`.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, sectionBullets } from '../support/agent-definitions.js';

/** The one bullet of the section `heading` of the steward definition that names the command; '' when there is not exactly one. */
async function progressBullet(heading: string): Promise<string> {
  const found = sectionBullets(definitionSection(await agentBody('sdlc-steward.md'), heading)).map(flat).filter((bullet) => bullet.includes('`STATE progress --repository <path>`'));
  return found.length === 1 ? found[0] : '';
}

describe('WI-0349 steward progress report', () => {
  // SDLC-TEST-CASE: WI-0349-10000000_TC-STEWARD-DEFINITION
  it('WI-0349-10000000_TC-STEWARD-DEFINITION the steward runs the report for each repository of a process review and records its findings', async () => {
    const run = await progressBullet('Evidence (read it; never assume)');
    expect(run, 'the evidence names the command once').not.toBe('');
    expect(run, 'for each repository the review reads').toMatch(/\bfor each repository you read, run `STATE progress --repository <path>`/u);
    expect(run, 'exit status 1 is findings, not a failure').toMatch(/\bExit status 1 with a report means that there are findings, not that the command failed\b/u);

    const record = await progressBullet('Record');
    expect(record, 'the record names the command once').not.toBe('');
    expect(record, 'the findings are recorded for each repository').toMatch(/^Record in the section of each repository read the findings of `STATE progress --repository <path>`/u);
    expect(record, 'in the report without an sdlc source repository').toMatch(/\bIn mode `proposal-only` they go into the process review in your report\b/u);
  });
});
