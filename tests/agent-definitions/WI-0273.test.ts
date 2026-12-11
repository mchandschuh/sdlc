/**
 * Tests of WI-0273: the integrator definition starts `STATE primary-gates-verify` after every merge and checks
 * `STATE primary-gates-check` in its stage `integrate` preconditions, and the implementer definition runs the same
 * check before it rebases onto the primary branch. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, flat, markdownSection } from '../support/agent-definitions.js';

const CHECK = 'STATE primary-gates-check --work-item <ID>';
const VERIFY = 'STATE primary-gates-verify --primary <primary>';

/** The bullets of the `### Preconditions` of stage `integrate`, each on one line. */
function integratePreconditions(body: string): string[] {
  const stage = body.indexOf('\n## Stage `integrate`');
  const start = body.indexOf('\n### Preconditions\n', stage);
  if (stage < 0 || start < 0) return [];
  const end = body.indexOf('\n### ', start + 1);
  return body.slice(start, end < 0 ? undefined : end).split(/\n- /u).slice(1).map((bullet) => flat(bullet).trim());
}

describe('integrator and implementer definitions for the background verification of the primary branch (WI-0273)', () => {
  // SDLC-TEST-CASE: WI-0273-10000000_TC-INTEGRATOR-PRECONDITION
  it('WI-0273-10000000_TC-INTEGRATOR-PRECONDITION the integrator\'s integrate preconditions run primary-gates-check and stop without a rebase or merge on exit 3', async () => {
    const bullets = integratePreconditions(await agentBody('sdlc-integrator.md')).filter((bullet) => bullet.includes(CHECK));
    expect(bullets, 'one precondition names the check').toHaveLength(1);
    const [bullet] = bullets;
    expect(bullet, 'it requires exit 0').toMatch(/exits 0\b/u);
    expect(bullet, 'it names exit 3').toMatch(/\bexit 3\b/iu);
    expect(bullet, 'it neither rebases nor merges').toMatch(/\bneither rebase the context branch nor merge it\b/u);
    expect(bullet, 'it releases the integrator lock').toContain('STATE unlock --name integrator');
    expect(bullet, 'it reports the broken primary branch').toMatch(/report that the primary branch is broken/u);
    expect(bullet, 'it flags nothing').toMatch(/flag nothing/u);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-IMPLEMENTER-REBASE-CHECK
  it('WI-0273-10000000_TC-IMPLEMENTER-REBASE-CHECK the implementer runs primary-gates-check before rebasing and does not rebase onto a broken primary branch', async () => {
    const section = markdownSection(await agentBody('sdlc-implementer.md'), '## Keeping the branch current');
    const check = section.indexOf(CHECK);
    const rebase = section.indexOf('`git rebase <primary>`');
    expect(check, 'the section runs the check').toBeGreaterThan(-1);
    expect(rebase, 'the section rebases').toBeGreaterThan(-1);
    expect(check, 'the check comes before the first `git rebase <primary>`').toBeLessThan(rebase);
    const rule = /When it exits 3 [^.]*\./u.exec(section.slice(check))?.[0] ?? '';
    expect(rule, 'the rule for exit 3').not.toBe('');
    expect(rule).toMatch(/do not rebase/u);
    expect(rule).toMatch(/keep working on the branch as it is/u);
    expect(rule).toMatch(/say in your report that the primary branch is broken/u);
  });

  // SDLC-TEST-CASE: WI-0273-10000000_TC-INTEGRATOR-OFFLOAD
  it('WI-0273-10000000_TC-INTEGRATOR-OFFLOAD the integrator starts primary-gates-verify after both kinds of merge without waiting, and the suite-run rules of WI-0276 and the rebuild stay', async () => {
    const body = await agentBody('sdlc-integrator.md');
    const planning = markdownSection(body, '## Stage `plan-integrate`');
    const integrate = markdownSection(body, '## Stage `integrate`');
    for (const [name, section] of [['plan-integrate', planning], ['integrate', integrate]] as const) {
      expect(section, `${name} starts the verification`).toContain(VERIFY);
      expect(section, `${name} does not wait for it`).toMatch(/\bdo not wait for its result\b/u);
    }
    const merge = markdownSection(body, '### Merge');
    expect(merge.indexOf(VERIFY), 'the integrate stage starts it after the merge instruction').toBeGreaterThan(merge.indexOf('git merge --no-ff'));
    expect(planning.indexOf(VERIFY), 'the plan-integrate stage starts it after the merge instruction').toBeGreaterThan(planning.indexOf('git merge'));
    expect(merge, 'the rebuild of the main checkout stays').toMatch(/If this repository is the sdlc repository itself, rebuild the main checkout/u);
    expect(merge, 'the skip rule of WI-0276 stays').toMatch(/\bskip the suite run\b/u);
    expect(merge, 'the run rule of WI-0276 stays').toMatch(/Run the full test suite on the primary branch, through `STATE gate-run` in the main checkout\./u);
    expect(merge, 'its failure path stays').toMatch(/If the run fails, [^.]*do not revert without instruction; the merge has already landed/u);
  });
});
