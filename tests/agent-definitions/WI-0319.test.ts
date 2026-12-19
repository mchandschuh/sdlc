/**
 * Tests of WI-0319: SKILL.md lists `work-item evidence-check` in its section 2 command table, and the sdlc-reviewer and
 * sdlc-implementer definitions name it. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBody, markdownSection, repositoryRoot } from '../support/agent-definitions.js';

const COMMAND = 'sdlc work-item evidence-check --work-item <ID>';
const CODES = ['open-finding-on-accepted-review', 'criterion-not-evaluated', 'evidence-stale', 'trace-gap'];

describe('WI-0319 evidence-check guidance', () => {
  // SDLC-TEST-CASE: WI-0319-10000000_TC-DEFINITIONS
  it('WI-0319-10000000_TC-DEFINITIONS names the command in SKILL.md, the reviewer Trace gate and the implementer Gates and commits, as a report only', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const sectionTwo = skill.slice(skill.indexOf('\n## 2. '), skill.indexOf('\n## 3. '));
    const rows = sectionTwo.split('\n').filter((line) => line.startsWith('| `work-item evidence-check` |'));
    expect(rows).toHaveLength(1);
    for (const code of CODES) expect(rows[0], code).toContain(`\`${code}\``);
    expect(rows[0]).toContain('exits 0 without and 1 with a finding');
    expect(rows[0]).toContain('only reports');

    const reviewer = markdownSection(await agentBody('sdlc-reviewer.md'), '## Trace gate');
    const implementer = markdownSection(await agentBody('sdlc-implementer.md'), '## Gates and commits');
    expect(reviewer).toContain(`\`${COMMAND}\``);
    expect(reviewer).toContain('evidence step');
    expect(reviewer).toMatch(/only reports: its exit status is no condition for accepting a review/u);
    expect(implementer).toContain(`\`${COMMAND}\``);
    expect(implementer).toMatch(/Before you leave the implementation task `implemented`, run/u);
    expect(implementer).toMatch(/only reports: its exit status is no condition for finishing a task/u);
  });
});
