/**
 * Tests of WI-0324 about the dispatcher definition and SKILL.md: the dispatcher runs `release-stale-integrator-locks` first in
 * every dispatch cycle without asking the user and reports each release, and SKILL.md describes the two values of `staleLock`.
 * The shared helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, repositoryRoot, sectionBullets } from '../support/agent-definitions.js';

const COMMAND = 'node SCRIPTS/sdlc-orchestrator-state.mjs release-stale-integrator-locks';

/** The numbered steps of a definition section, each as one flattened line; a step runs from its `N. ` line to the next one. */
function numberedSteps(section: string): Map<number, string> {
  const steps = new Map<number, string>();
  for (const part of section.split(/\n(?=\d+\. )/u).slice(1)) {
    const number = Number(/^(\d+)\. /u.exec(part)?.[1]);
    steps.set(number, flat(part));
  }
  return steps;
}

/** The body of SKILL.md's "Orchestrator configuration" subsection, up to the next heading. */
function orchestratorConfiguration(skill: string): string {
  const start = skill.indexOf('\n### Orchestrator configuration\n');
  if (start < 0) return '';
  const end = skill.indexOf('\n## ', start + 1);
  const next = skill.indexOf('\n### ', start + 1);
  const stop = [end, next].filter((index) => index > 0);
  return skill.slice(start, stop.length === 0 ? undefined : Math.min(...stop));
}

describe('the dispatcher definition and the guide for release-stale-integrator-locks (WI-0324)', () => {
  // SDLC-TEST-CASE: WI-0324-10000000_TC-DEFINITIONS
  it('WI-0324-10000000_TC-DEFINITIONS has the dispatcher run release-stale-integrator-locks first in every cycle and report each release, and SKILL.md describe staleLock', async () => {
    const body = await agentBody('sdlc-claude-entry.md');

    const cycle = numberedSteps(definitionSection(body, 'Dispatch cycle'));
    expect([...cycle.keys()].slice(0, 3), 'the first steps of the dispatch cycle keep their numbers').toEqual([1, 2, 3]);
    const first = cycle.get(1) ?? '';
    const command = first.indexOf(COMMAND);
    expect(command, 'step 1 runs the command').toBeGreaterThanOrEqual(0);
    expect(first.indexOf('classification', command), 'the command comes before the classification').toBeGreaterThan(command);
    expect(first.slice(0, command), 'step 1 does not mention the classification before the command').not.toContain('classification');
    expect(first.slice(command), 'step 1 then runs the classification').toMatch(/\bThen run the classification\b/u);
    expect(first, 'step 1 does not ask the user').toMatch(/\bdo not ask the user\b/iu);
    expect(first, 'a failure is reported and the cycle goes on').toMatch(/\bIf it fails, say so in the report and go on\b/u);
    expect(first, 'the lock is then a stale lock').toMatch(/\bthe classification then lists the lock as a stale lock\b/u);
    expect(cycle.get(2), 'step 2 keeps its sub-steps').toMatch(/^2\. For each `start` entry, in the order given: a\. Claim it:.* b\. Start the agent/u);
    expect(cycle.get(3), 'step 3 keeps its sub-step b').toMatch(/^3\. .* b\. /u);

    const start = numberedSteps(definitionSection(body, 'Start'));
    const numbers = [...start.keys()];
    const release = numbers.find((number) => start.get(number)?.includes('`node SCRIPTS/sdlc-orchestrator-state.mjs release-ended`'));
    expect(release, 'a Start step runs release-ended').toBeDefined();
    const last = numbers[numbers.length - 1] ?? 0;
    expect(start.get(last), 'the last Start step runs one dispatch cycle').toContain('Run one dispatch cycle now.');
    expect(last, 'after the step that runs release-ended').toBeGreaterThan(release ?? Number.POSITIVE_INFINITY);

    const report = flat(definitionSection(body, 'Report'));
    expect(report, 'the report names each released lock in one line').toMatch(
      /\bThe report of a cycle names, in one line, each lock `release-stale-integrator-locks` released in that cycle, with its merge target, its former holder \(owner, work item and entry session\) and its condition\b/u,
    );

    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const bullet = flat(sectionBullets(orchestratorConfiguration(skill)).find((candidate) => candidate.startsWith('`staleLock`')) ?? '');
    expect(bullet, 'SKILL.md has a staleLock bullet in the orchestrator configuration').not.toBe('');
    expect(bullet, 'needs-user is the default that asks about every stale lock').toMatch(/`"needs-user"` by default.*asks the user about every stale lock/u);
    expect(bullet, 'the other value').toContain('`"release-integrator-when-clean"`');
    expect(bullet, 'the command, run by the dispatcher in every cycle').toMatch(/`release-stale-integrator-locks`, which the dispatcher runs first in every dispatch cycle/u);
    expect(bullet, 'the integrator lock whose holder is gone').toMatch(/releases without a question each integrator lock .* whose holder is gone/u);
    expect(bullet, 'the three checks').toMatch(/main checkout has the lock's merge target checked out, has no merge, rebase or cherry-pick in progress and has no tracked file with an uncommitted change/u);
  });
});
