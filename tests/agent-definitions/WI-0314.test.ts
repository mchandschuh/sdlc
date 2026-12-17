/**
 * Tests of WI-0314: the steward definition names the five kinds of issue (human input, rework, slowdown, wasted tokens
 * and wasted time) with their evidence and identification rule for every repository the review reads, says how a
 * finding becomes a request draft or a proposal, and requires the process review to report each kind for each
 * repository read, with counts, and to say when a figure was joined by hand. The pins read only the passage of the
 * definition that holds each rule, so a word found in another kind's bullet does not satisfy a pin.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, markdownSection, sectionBullets } from '../support/agent-definitions.js';

const KINDS = 'Kinds of issue';

/** The `Kinds of issue` section of the steward definition, '' when the definition has none. */
async function kindsSection(): Promise<string> {
  return definitionSection(await agentBody('sdlc-steward.md'), KINDS);
}

/** The text of the one bullet of the section that begins with `prefix`; fails when there is not exactly one. */
function bulletBeginning(section: string, prefix: string): string {
  expect(section, `the \`${KINDS}\` section exists`).not.toBe('');
  const found = sectionBullets(section).filter((bullet) => bullet.startsWith(prefix));
  expect(found, `one bullet beginning "${prefix}" in the \`${KINDS}\` section`).toHaveLength(1);
  return flat(found[0]);
}

describe('WI-0314 steward kinds of issue', () => {
  // SDLC-TEST-CASE: WI-0314-10000000_TC-KIND-HUMAN-INPUT
  it('WI-0314-10000000_TC-KIND-HUMAN-INPUT the human-input bullet names its evidence and classifies each needs-user occurrence', async () => {
    const bullet = bulletBeginning(await kindsSection(), 'Human input:');
    expect(bullet, 'the flag event').toContain('`flag`');
    expect(bullet, 'the clear event').toContain('`clear`');
    expect(bullet, 'the merge-as-is event').toContain('`merge-as-is`');
    expect(bullet, 'rejected scope-resolve events').toMatch(/\brejected `scope-resolve` events\b/u);
    expect(bullet, 'request drafts the user approved or rejected').toMatch(/\brequest drafts of that repository that the user approved or rejected\b/u);
    expect(bullet, 'user corrections').toMatch(/\buser corrections\b/u);
    expect(bullet, 'classifies each needs-user occurrence').toMatch(/\bClassify each needs-user occurrence as\b/u);
    expect(bullet, 'a person\'s decision').toMatch(/\bone that needed a person's decision\b/u);
    expect(bullet, 'caused by the process').toMatch(/\bone the process caused\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-KIND-REWORK
  it('WI-0314-10000000_TC-KIND-REWORK the rework bullet names its evidence and groups it by the cause of the required findings', async () => {
    const bullet = bulletBeginning(await kindsSection(), 'Rework:');
    expect(bullet, 'rounds beyond the first').toMatch(/\brounds beyond the first\b/u);
    expect(bullet, 'planning events').toContain('`planning` events');
    expect(bullet, 'revise-requested').toContain('`revise-requested`');
    expect(bullet, 'upgrade-requested').toContain('`upgrade-requested`');
    expect(bullet, 'the handoff event').toContain('`handoff`');
    expect(bullet, 'the rereview event').toContain('`rereview`');
    expect(bullet, 'the scope-request event').toContain('`scope-request`');
    expect(bullet, 'groups by the cause of the required findings').toMatch(/\bGroup the rework by the cause of its required findings\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-KIND-SLOWDOWN
  it('WI-0314-10000000_TC-KIND-SLOWDOWN the slowdown bullet names its evidence and compares it across stages and repositories', async () => {
    const bullet = bulletBeginning(await kindsSection(), 'Slowdown:');
    expect(bullet, 'wait and run times of gate-end events').toMatch(/\bthe wait and run times of `gate-end` events\b/u);
    expect(bullet, 'lock-refused events').toContain('`lock-refused` events');
    expect(bullet, 'claim-to-release time per stage').toMatch(/\bthe claim-to-release time per stage\b/u);
    expect(bullet, 'stale claims of release-ended events').toMatch(/\bthe stale claims of `release-ended` events\b/u);
    expect(bullet, 'run durations of STATE usage').toMatch(/\bthe run durations of `STATE usage --repository <path>`/u);
    expect(bullet, 'compares across stages and across repositories').toMatch(/\bCompare them across stages and across repositories\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-KIND-WASTED-TOKENS
  it('WI-0314-10000000_TC-KIND-WASTED-TOKENS the wasted-tokens bullet sums the tokens of runs whose work was not kept per stage, agent and model', async () => {
    const bullet = bulletBeginning(await kindsSection(), 'Wasted tokens:');
    expect(bullet, 'the tokens of STATE usage runs whose work was not kept').toMatch(/\bthe tokens of the runs of `STATE usage --repository <path>` whose work was not kept\b/u);
    expect(bullet, 'a round that requested changes').toMatch(/\ba round that requested changes\b/u);
    expect(bullet, 'a flagged run').toMatch(/\ba flagged run\b/u);
    expect(bullet, 'a restarted run').toMatch(/\ba restarted run\b/u);
    expect(bullet, 'a stale run').toMatch(/\ba stale run\b/u);
    expect(bullet, 'sums per stage, agent and model').toMatch(/\bSum them per stage, per agent and per model\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-KIND-WASTED-TIME
  it('WI-0314-10000000_TC-KIND-WASTED-TIME the wasted-time bullet counts runs that ended without progress and repeated guard blocks for one rule with their durations', async () => {
    const bullet = bulletBeginning(await kindsSection(), 'Wasted time:');
    expect(bullet, 'runs that ended without progress').toMatch(/\bthe runs that ended without progress\b/u);
    expect(bullet, 'repeated guard-block events for one rule').toMatch(/\bthe repeated `guard-block` events for one rule\b/u);
    expect(bullet, 'counts them with their durations').toMatch(/\bCount them with their durations\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-KINDS-EVERY-REPOSITORY
  it('WI-0314-10000000_TC-KINDS-EVERY-REPOSITORY the five rules apply to every repository the review reads, the sdlc repository included', async () => {
    const section = await kindsSection();
    expect(section, `the \`${KINDS}\` section exists`).not.toBe('');
    const opening = flat(section.split(/\n- /u)[0]);
    expect(opening, 'applies to every repository the review reads').toMatch(/\bapply to every repository the review reads\b/u);
    expect(opening, 'the sdlc repository included').toMatch(/\bthe sdlc repository included\b/u);
    expect(opening, 'not only the other repositories').toMatch(/\bnot only to the other repositories\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-ROUTING-DRAFT
  it('WI-0314-10000000_TC-ROUTING-DRAFT an sdlc defect or missing capability seen in any repository is one request draft naming every repository where it was seen', async () => {
    const body = await agentBody('sdlc-steward.md');
    const classification = 'Classify each issue as an agent-definition defect, an sdlc code defect, a missing sdlc capability, or a repository convention, and count its occurrences.';
    expect(markdownSection(body, '## Evidence'), 'the Evidence section keeps its classification sentence').toContain(flat(classification));
    const bullet = bulletBeginning(await kindsSection(), 'From a finding to a change:');
    expect(bullet, 'a finding of any of the five kinds').toMatch(/\bclassify a finding of any of the five kinds\b/iu);
    expect(bullet, 'an agent-definition defect').toContain('an agent-definition defect');
    expect(bullet, 'an sdlc code defect').toContain('an sdlc code defect');
    expect(bullet, 'a missing sdlc capability').toContain('a missing sdlc capability');
    expect(bullet, 'a repository convention').toContain('a repository convention');
    expect(bullet, 'a defect or missing capability seen in any repository becomes a request draft').toMatch(
      /\bAn sdlc defect or missing capability seen in any repository becomes a request draft\b/u,
    );
    expect(bullet, 'whose fromRepository names a repository where it was seen').toMatch(/\bwhose `fromRepository` names a repository where it was seen\b/u);
    expect(bullet, 'one draft for an issue seen in several repositories').toMatch(
      /\bAn issue seen in more than one repository is one request draft, not one per repository\b/u,
    );
    expect(bullet, 'the draft names every repository where it was seen').toMatch(/\bnames every repository where it was seen\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-ROUTING-CONVENTION-PROPOSAL
  it('WI-0314-10000000_TC-ROUTING-CONVENTION-PROPOSAL a consumer repository\'s own convention is a proposal to the user in the process review', async () => {
    const bullet = bulletBeginning(await kindsSection(), 'A repository\'s own convention:');
    expect(bullet, 'a convention of a consumer repository').toMatch(/\ba convention of a consumer repository\b/u);
    expect(bullet, 'gates or caps as examples').toMatch(/\(for example its gates or caps\)/u);
    expect(bullet, 'a proposal to the user in the process review').toMatch(/\bis a proposal to the user in the process review\b/u);
    expect(bullet, 'not a request draft').toMatch(/\bnot a request draft\b/u);
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-REPORT-PER-KIND
  it('WI-0314-10000000_TC-REPORT-PER-KIND the Record section has the process review report each of the five kinds for each repository read, with counts', async () => {
    const record = markdownSection(await agentBody('sdlc-steward.md'), '## Record');
    expect(record, 'the Record section exists').not.toBe('');
    const sentence = /The process review reports each of the five kinds of issue \(([^)]*)\) for each repository read, with counts/u.exec(record);
    expect(sentence, 'reports each of the five kinds for each repository read, with counts').not.toBeNull();
    const kinds = sentence?.[1] ?? '';
    for (const kind of ['human input', 'rework', 'slowdown', 'wasted tokens', 'wasted time']) {
      expect(kinds, `names ${kind}`).toContain(kind);
    }
  });

  // SDLC-TEST-CASE: WI-0314-10000000_TC-REPORT-BY-HAND
  it('WI-0314-10000000_TC-REPORT-BY-HAND the Record section has the process review say when a figure was joined by hand because no lasting run outcome exists', async () => {
    const record = markdownSection(await agentBody('sdlc-steward.md'), '## Record');
    expect(record, 'the Record section exists').not.toBe('');
    expect(record, 'says so in the process review when a figure was joined by hand').toMatch(/\bWhere a figure was joined by hand\b[^.]*\bsay so in the process review\b/u);
    expect(record, 'gives the reason: no lasting run outcome exists').toMatch(/\bbecause no lasting run outcome exists\b/u);
  });
});
