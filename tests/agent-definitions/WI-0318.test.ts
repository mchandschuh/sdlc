/**
 * Test of WI-0318 about the implementer definition: it runs `STATE prepare-worktree --work-item <ID>` after the worktree is
 * created and the main-checkout lock is released (stage `implement`) and after it adds a missing worktree (stage `resume`),
 * says that while `worktreePreparation` is not empty an agent prepares a worktree in no other way, and says what it does
 * when the step fails or `gate-run` refuses a gate. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat } from '../support/agent-definitions.js';

const STEP = 'STATE prepare-worktree --work-item <ID>';

/** The numbered steps of a definition section, each as one flattened line; a step runs from its `N. ` line to the next one. */
function numberedSteps(section: string): Map<number, string> {
  const steps = new Map<number, string>();
  for (const part of section.split(/\n(?=\d+\. )/u).slice(1)) {
    const number = Number(/^(\d+)\. /u.exec(part)?.[1]);
    steps.set(number, flat(part));
  }
  return steps;
}

describe('the implementer definition and the preparation of a worktree (WI-0318)', () => {
  // SDLC-TEST-CASE: WI-0318-10000000_TC-IMPLEMENTER-DEFINITION
  it('WI-0318-10000000_TC-IMPLEMENTER-DEFINITION runs prepare-worktree after the lock is released and after a missing worktree is added, and prepares a worktree in no other way', async () => {
    const body = await agentBody('sdlc-implementer.md');

    const start = definitionSection(body, 'Start (stage `implement`)');
    const steps = numberedSteps(start);
    const second = steps.get(2) ?? '';
    expect(second, 'step 2 still takes and releases the main-checkout lock').toContain('STATE unlock --name main-checkout --owner sdlc-implementer --work-item <ID>');
    expect(second, 'step 2 keeps its last sentence').toContain('Do all further work in the worktree.');
    expect(second, 'step 2 does not hold the preparation, which runs outside the lock').not.toContain('prepare-worktree');
    const prepare = steps.get(3) ?? '';
    expect(prepare, 'step 3 runs the step').toContain(STEP);
    expect(prepare, 'it runs before any test or gate run in the worktree').toMatch(/before any test or gate run/u);
    expect(prepare, 'it names the setting and how to read it').toContain('STATE config --work-item <ID> --key worktreePreparation');
    expect(prepare, 'outside the main-checkout lock').toContain('outside the main-checkout lock');
    expect(prepare, 'while the setting is not empty it is the only way').toMatch(/While the setting is not empty this step is the only way a worktree is prepared/u);
    expect(prepare, 'the agent installs, links or copies nothing itself').toMatch(/you install, link or copy no dependencies/u);
    expect(prepare, 'a failed step runs no gate').toContain('run no gate');
    expect(prepare, 'a failed step flags the work item with the command and its exit status').toMatch(/flag the work item as "When you cannot finish" says, naming that command and its exit status/u);
    expect(steps.get(4) ?? '', 'the task choice follows as step 4').toContain('Choose tasks explicitly from `sdlc task linearize`');
    expect(start.indexOf(STEP), 'the step comes after the unlock step').toBeGreaterThan(start.indexOf('STATE unlock --name main-checkout'));

    const resume = definitionSection(body, 'Resume (stage `resume`)');
    const flatResume = flat(resume);
    expect(flatResume, 'resume keeps adding a missing worktree').toContain('add it with `git worktree add ../<repo>-<branch> <branch>` if it is missing');
    expect(flatResume.indexOf(STEP), 'resume runs the step').toBeGreaterThan(flatResume.indexOf('git worktree add ../<repo>-<branch> <branch>'));
    expect(flatResume, 'after the worktree is added and before any test or gate run').toMatch(/after you add it, prepare it[^.]*before any test or gate run there, and in no other way/u);
    expect(flatResume, 'a refused gate runs the step again').toMatch(/gate-run` refuses a gate because the preparation of the worktree failed, run `STATE prepare-worktree --work-item <ID>` again before any gate/u);
    expect(flatResume, 'resume keeps its other sentences').toContain('Do not start over, and do not discard work you have not read.');
  });
});
