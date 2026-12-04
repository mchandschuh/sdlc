/**
 * Tests of WI-0272: the guard rules for escalation (`escalation-decide`, `escalate`, the integrator's write of its
 * work-item.json), and the text of the request acceptor, planner, reviewer, integrator and dispatcher definitions and of
 * SKILL.md about escalation areas. The shared helpers come from tests/support/agent-definitions.ts. Guard cases run in
 * temporary repositories (FIX-GUARD-WORKTREE) and the definitions are read as text (FIX-GUIDANCE-DOCUMENTS); none reads this
 * repository's own `.docs` data.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentBody, cleanupTemporaryDirectories, fixtureRepository, flat, guardPath, markdownSection, repositoryRoot, runGuard,
} from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

const STATE_FORM = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';
const PLAIN_FORM = `node ${join(repositoryRoot, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs')}`;

// ---------------------------------------------------------------------------------------------------------------
// The guard

describe('the agent guard and escalation (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-GUARD-DECIDE
  it('WI-0272-10000000_TC-GUARD-DECIDE lets only the dispatcher run escalation-decide, and lets the request acceptor, planner, reviewer and integrator escalate', async () => {
    const { main } = await fixtureRepository();
    const { ROLES } = await import(guardPath) as { ROLES: readonly string[] };
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    const decide = '--work-item WI-0001 --decision approved --by "Jane User" --reason "the user decided"';
    for (const role of ROLES) {
      for (const script of [STATE_FORM, PLAIN_FORM]) {
        const result = await bash(role, `${script} escalation-decide ${decide}`);
        expect(result.status, `${role}: ${script} escalation-decide`).toBe(role === 'dispatcher' ? 0 : 2);
      }
    }
    const escalate = '--work-item WI-0001 --point review --area ESCALATION-1 --by sdlc-reviewer --reason "the change touches src/auth"';
    for (const role of ['request-acceptor', 'planner', 'reviewer', 'integrator']) {
      for (const script of [STATE_FORM, PLAIN_FORM]) {
        expect((await bash(role, `${script} escalate ${escalate}`)).status, `${role}: ${script} escalate`).toBe(0);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-GUARD-INTEGRATOR-RECORD
  it('WI-0272-10000000_TC-GUARD-INTEGRATOR-RECORD lets the integrator write work-item.json only while an approval at point merge is recorded', async () => {
    const { main, worktree } = await fixtureRepository();
    const itemState = join(main, '.git', 'sdlc-orchestrator', 'items', 'WI-0001.json');
    const decision = (point: string, outcome: string) => ({
      workItemId: 'WI-0001', point, areas: ['ESCALATION-1'], escalatedBy: 'sdlc-integrator', escalationReason: 'why', escalatedAt: '2026-12-01T10:00:00Z',
      decision: outcome, decidedBy: 'Jane User', reason: 'because', at: '2026-12-01T11:00:00Z',
    });
    const record = join(worktree, '.docs', 'work-items', 'WI-0001', 'work-item.json');
    const taskRecord = join(worktree, '.docs', 'work-items', 'WI-0001', 'steps', 'WI-0001-20000000-implementation.yaml');
    const integrator = (tool: 'Write' | 'Edit', path: string) => runGuard('integrator', { tool_name: tool, tool_input: { file_path: path }, cwd: worktree });
    const setState = async (decisions: readonly unknown[] | undefined): Promise<void> => {
      await mkdir(join(main, '.git', 'sdlc-orchestrator', 'items'), { recursive: true });
      await writeFile(itemState, `${JSON.stringify(decisions === undefined ? {} : { escalationDecisions: decisions })}\n`);
    };

    await setState([decision('merge', 'approved')]);
    for (const tool of ['Write', 'Edit'] as const) expect((await integrator(tool, record)).status, `${tool} with an approval at merge`).toBe(0);
    expect((await integrator('Write', taskRecord)).status, 'a task record with an approval at merge').toBe(2);

    const blocked: ReadonlyArray<readonly [string, readonly unknown[] | undefined]> = [
      ['no decision', undefined],
      ['approvals at planning and review only', [decision('planning', 'approved'), decision('review', 'approved')]],
      ['a rejection at merge', [decision('merge', 'rejected')]],
    ];
    for (const [label, decisions] of blocked) {
      await setState(decisions);
      for (const tool of ['Write', 'Edit'] as const) expect((await integrator(tool, record)).status, `${tool} with ${label}`).toBe(2);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The definitions and SKILL.md (FIX-GUIDANCE-DOCUMENTS)

const DOCUMENTS = ['sdlc-request-acceptor.md', 'sdlc-planner.md', 'sdlc-reviewer.md', 'sdlc-integrator.md'] as const;

/** The escalation section of each definition and of SKILL.md (its section 3.9), with whitespace collapsed. */
async function escalationSections(): Promise<ReadonlyArray<readonly [string, string]>> {
  const sections: Array<readonly [string, string]> = [];
  for (const file of DOCUMENTS) {
    const body = await agentBody(file);
    const heading = file === 'sdlc-integrator.md' ? '### Escalation areas' : '## Escalation areas';
    sections.push([file, markdownSection(body, heading)]);
  }
  sections.push(['SKILL.md', markdownSection(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'), '### 3.9 Escalation areas')]);
  return sections;
}

describe('the escalation guidance of the definitions and SKILL.md (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-JUDGE-RULE
  it('WI-0272-10000000_TC-JUDGE-RULE states in the four definitions and SKILL.md how to judge a match and that an agent that is unsure escalates', async () => {
    for (const [file, section] of await escalationSections()) {
      expect(section, `${file} has the section`).not.toBe('');
      const label = (part: string): string => `${file}: ${part}`;
      expect(section, label('reads the areas')).toContain('sdlc guidelines show --all --json');
      expect(section, label('nothing without a file or an area')).toMatch(/without a guidelines file, or whose file has no escalation area, escalates nothing/u);
      expect(section, label('a glob')).toMatch(/matches one of the area's globs/u);
      expect(section, label('the description')).toMatch(/falls under the area's description read in plain language/u);
      expect(section, label('indirect effects')).toContain('only indirectly');
      expect(section, label('the unsure case')).toMatch(/cannot tell whether the work item touches an area|cannot tell whether a work item touches an area|cannot tell whether the request touches an area/u);
      expect(section, label('the guidelines that do not validate')).toMatch(/cannot read the areas because the guidelines file does not validate/u);
      expect(section, label('does not pass its point, escalates')).toMatch(/(?:does|do) not pass (?:its|your) point: (?:it|you) escalates?/u);
      expect(section, label('flags without readable areas')).toMatch(/without readable areas, flags? the work item for the user/u);
    }
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-SKILL-DOC
  it('WI-0272-10000000_TC-SKILL-DOC documents the Escalation areas section, the four points, the two state commands, the hold and the records in SKILL.md', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const format = markdownSection(skill, '### 3.6 The repository guidelines file');
    expect(format, 'section 3.6 names the section').toContain('`## Escalation areas`');
    expect(format, 'its clauses').toContain('`ESCALATION-<n>`');
    expect(format, 'the Paths line').toContain('`Paths: <glob>, <glob>, ...`');

    const section = markdownSection(skill, '### 3.9 Escalation areas');
    for (const part of [
      '`acceptance`', '`planning`', '`review`', '`merge`',
      '`sdlc-request-acceptor`', '`sdlc-planner`', '`sdlc-reviewer`', '`sdlc-integrator`',
      '`escalate --work-item <ID>', '`escalation-decide --work-item <ID>', 'run only by the dispatcher',
      '`needs-user`', 'An approval lets the work item resume at its point', 'A rejection keeps the work item `needs-user`',
      '`acceptance` mapping', '`escalations` list',
    ]) {
      expect(section, part).toContain(part);
    }
    expect(section, 'the acceptor records the approval with work-item accept').toMatch(/request's `acceptance` mapping/u);
    expect(section, 'the other points').toMatch(/At the points `planning`, `review` and `merge` in the optional `escalations` list of work-item\.json/u);
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-ACCEPTOR-POINT
  it('WI-0272-10000000_TC-ACCEPTOR-POINT has the request acceptor escalate at acceptance and record the user\'s approval in the acceptance', async () => {
    const body = await agentBody('sdlc-request-acceptor.md');
    const section = markdownSection(body, '## Escalation areas');
    expect(section, 'a request the check accepts').toMatch(/applies only to a request the check accepts/u);
    expect(section, 'approvals are read with STATE status').toContain('with `STATE status`');
    expect(section, 'escalates at acceptance').toMatch(/run `STATE escalate --work-item <ID> --point acceptance` once, with one `--area ESCALATION-<n>` for each such area, `--by sdlc-request-acceptor` and `--reason "<why the request touches the areas>"`/u);
    expect(section, 'records no decision and stops').toMatch(/Record no decision \(do not take the lock, and run neither of the two decision commands\) and stop/u);
    expect(section, 'with approvals: by, reason and a clause per area').toMatch(/`--by` the decider of the approval and `--reason` the approval's reason .*add a `--clause ESCALATION-<n>` for each escalation area, besides the clauses of the check/u);
    expect(section, 'rejected and undecided requests as before').toMatch(/rejects or leaves undecided is handled as before/u);
    const flatBody = flat(body);
    expect(flatBody.indexOf('## Escalation areas'), 'the escalate step comes before the decision commands').toBeLessThan(flatBody.indexOf('## Record an accepted or rejected decision'));
    expect(section, 'only the acceptance point').not.toMatch(/--point (?:planning|review|merge)/u);
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-PLANNER-POINT
  it('WI-0272-10000000_TC-PLANNER-POINT has the planner escalate at planning before it commits and record the approval in work-item.json', async () => {
    const body = await agentBody('sdlc-planner.md');
    const section = markdownSection(body, '## Escalation areas');
    expect(section, 'stages plan and plan-revise, before the commit').toMatch(/Before you commit, in stages `plan` and `plan-revise`, you judge whether the work item touches one, from the request and the plan \(its requirements and its ownedPaths\)/u);
    expect(section, 'escalates at planning').toMatch(/run `STATE escalate --work-item <ID> --point planning` once, with one `--area ESCALATION-<n>` for each such area, `--by sdlc-planner` and `--reason/u);
    expect(section, 'commits nothing and stops').toMatch(/Commit nothing, leave the planning worktree clean, and stop/u);
    expect(section, 'writes each approval into escalations').toMatch(/write each approval at point `planning` that work-item\.json does not hold yet into its optional `escalations` list, in the planning commit/u);
    for (const field of ['`point` `planning`', '`areas`', '`matchedBy`', '`match`', '`decidedBy`', '`reason`', '`decidedAt`']) expect(section, field).toContain(field);
    expect(flat(body).indexOf('## Escalation areas'), 'before the gate and the one commit').toBeLessThan(flat(body).indexOf('## 4. Gate, then one commit'));
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-REVIEWER-POINT
  it('WI-0272-10000000_TC-REVIEWER-POINT has the reviewer escalate at review before it reviews and record the approval in its review commit', async () => {
    const section = markdownSection(await agentBody('sdlc-reviewer.md'), '## Escalation areas');
    expect(section, 'stage review, a re-review included').toContain('(stage `review`, a re-review included, before you review)');
    expect(section, 'the change of the branch').toContain('`git diff <primary>...HEAD`');
    expect(section, 'escalates at review').toMatch(/run `STATE escalate --work-item <ID> --point review` once, with one `--area ESCALATION-<n>` for each such area, `--by sdlc-reviewer` and `--reason/u);
    expect(section, 'commits nothing and stops').toMatch(/Commit nothing, record no review, and stop/u);
    expect(section, 'writes each approval into escalations in the review commit').toMatch(/write each approval at point `review` that work-item\.json does not hold yet into its optional `escalations` list, in your review commit/u);
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-INTEGRATOR-POINT
  it('WI-0272-10000000_TC-INTEGRATOR-POINT has the integrator escalate before merge and record the approval in a commit before the gates', async () => {
    const body = await agentBody('sdlc-integrator.md');
    const section = markdownSection(body, '### Escalation areas');
    expect(section, 'after the preconditions, before the gate').toMatch(/In stage `integrate`, after the preconditions and before the gate, you judge whether the change you are to merge \(`git diff <primary>\.\.\.<branch>`\) touches one/u);
    expect(section, 'escalates at merge').toMatch(/run `STATE escalate --work-item <ID> --point merge` once, with one `--area ESCALATION-<n>` for each such area, `--by sdlc-integrator` and `--reason/u);
    expect(section, 'releases the lock, merges nothing, stops').toMatch(/Release the integrator lock, merge nothing, and stop/u);
    expect(section, 'one commit before gate step 4 that changes nothing else').toMatch(/make one commit on the context branch, before gate step 4 .* that adds each approval at point `merge` that work-item\.json does not hold yet to its optional `escalations` list and changes nothing else/u);
    expect(flat(section), 'the merge train leaves the items to the integrator while areas are declared').toMatch(/The merge train does not make this judgment, so while the guidelines of the primary branch declare escalation areas, or do not validate, it leaves every `integrate` item to you/u);
    const flatBody = flat(body);
    expect(flatBody.indexOf('### Preconditions'), 'after the preconditions').toBeLessThan(flatBody.indexOf('### Escalation areas'));
    expect(flatBody.indexOf('### Escalation areas'), 'before the gate').toBeLessThan(flatBody.indexOf('### Gate (in the work item'));
    const opening = flat(body.slice(0, body.indexOf('## Scratch directory')));
    expect(opening, 'the sentence on the file content it changes names the commit').toMatch(/the one commit that adds that approval to the `escalations` list of its work-item\.json/u);
    expect(opening, 'and still names the dependents map').toContain('`.docs/work-item-dependents.json`');
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-DISPATCHER-QUESTION
  it('WI-0272-10000000_TC-DISPATCHER-QUESTION has the dispatcher ask about an escalated work item and carry out the answer with escalation-decide', async () => {
    const body = await agentBody('sdlc-claude-entry.md');
    const ask = markdownSection(body, '## Ask the user');
    expect(ask, 'asks about a needs-user item with an escalation').toMatch(/every `needs-user` item that has an `escalation` property/u);
    expect(ask, 'with AskUserQuestion and the options to approve or reject').toMatch(/Ask with AskUserQuestion, with the options to approve it or to reject it, naming the work item \(its ID and `title`\), the point/u);
    expect(ask, 'each area with its description, the agent and its reason').toMatch(/each area of `escalation\.areas` with its description .*the escalating agent \(`escalation\.agent`\) and its reason \(`escalation\.reason`\)/u);

    const answers = ask.slice(ask.indexOf("Carry out the user's answer with the state script"), ask.indexOf('Anything the answer requires beyond these'));
    expect(answers, 'the answer list is found').not.toBe('');
    expect(answers, 'approve').toContain('`escalation-decide --work-item <ID> --decision approved --by "<the name of the user who answered>" --reason "<the user\'s reason>"`');
    expect(answers, 'reject').toContain('`--decision rejected`');
    expect(answers, 'only to carry out the user\'s answer').toMatch(/Run it only to carry out an answer the user gave, with the user's own name and reason, never on your own judgment/u);
    expect(ask, 'it keeps dispatching other items while a question is open').toContain('While a question is open, keep dispatching other items.');
  });
});
