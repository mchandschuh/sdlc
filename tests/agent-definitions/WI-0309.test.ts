/**
 * Tests of WI-0309: the dispatcher definition (.claude/agents/sdlc-claude-entry.md) never opens a blocking question for
 * a request draft, keeps recording completions and starting entries, reports each draft once, and acts on the
 * user's message only; SKILL.md says the same. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBody, flat, loadAgents, markdownSection, repositoryRoot } from '../support/agent-definitions.js';

const ENTRY = 'sdlc-claude-entry.md';

/** The "Ask about:" bullets of the "Ask the user" section, each on one line. */
function askBullets(ask: string): string[] {
  const list = ask.slice(ask.indexOf('Ask about:'));
  return list.split(/\n- /u).slice(1).map((bullet) => flat(bullet.split(/\n(?=[A-Z])/u)[0] ?? bullet));
}

async function askSection(): Promise<string> {
  const body = await agentBody(ENTRY);
  const start = body.indexOf('\n## Ask the user');
  const end = body.indexOf('\n## ', start + 1);
  return body.slice(start, end < 0 ? undefined : end);
}

describe('the dispatcher and request drafts awaiting approval (WI-0309)', () => {
  // SDLC-TEST-CASE: WI-0309-10000000_TC-NO-DRAFT-QUESTION
  it('WI-0309-10000000_TC-NO-DRAFT-QUESTION tells the dispatcher never to open a blocking question for a draft, a new one or an edit one', async () => {
    const body = flat(await agentBody(ENTRY));
    const ask = flat(await askSection());
    expect(ask, 'a sentence says never to open a blocking question for a draft').toMatch(
      /Never open a blocking question \(AskUserQuestion\) for a draft, a new draft or an edit draft/u,
    );
    const bullets = askBullets(await askSection());
    expect(bullets.length, 'the Ask about list still has bullets').toBeGreaterThan(0);
    expect(bullets.filter((bullet) => bullet.includes('`requests`')), 'no Ask about bullet names requests').toEqual([]);
    expect(body, 'the old new-draft question is gone').not.toContain('ask with AskUserQuestion whether to approve or reject it');
    expect(body, 'the old edit-draft question is gone').not.toContain('ask whether to approve or reject it as an edit');
  });

  // SDLC-TEST-CASE: WI-0309-10000000_TC-DISPATCH-CONTINUES
  it('WI-0309-10000000_TC-DISPATCH-CONTINUES says a draft awaiting approval never delays recording agent completions or starting entries', async () => {
    const body = flat(await agentBody(ENTRY));
    expect(body).toMatch(
      /A draft awaiting approval never delays recording agent completions or starting `start` entries\./u,
    );
  });

  // SDLC-TEST-CASE: WI-0309-10000000_TC-REPORT-ONCE
  it('WI-0309-10000000_TC-REPORT-ONCE has the report name each draft once with its five fields and later only the count', async () => {
    const report = markdownSection(await agentBody(ENTRY), '## Report');
    expect(report, 'the count after every cycle stays').toMatch(/After each cycle:[^.]*`counts\.requires-approval`/u);
    expect(report, 'a draft is reported once, when it first appears in requests').toMatch(
      /A request draft is reported once, in the cycle report of the cycle in which it first appears in `requests`: its `key`, `title`, `priority`, `requestedBy` and `path`/u,
    );
    expect(report, 'later reports give only the count').toMatch(
      /Later reports give only the number of drafts awaiting approval, `counts\.requires-approval`/u,
    );
    expect(report, 'the report is not repeated every cycle').not.toMatch(/each cycle[^.]*each draft/iu);
  });

  // SDLC-TEST-CASE: WI-0309-10000000_TC-ANSWER-ON-USER-MESSAGE
  it('WI-0309-10000000_TC-ANSWER-ON-USER-MESSAGE runs the request commands only on the user\'s message for that draft and shows a draft\'s text on request', async () => {
    const ask = flat(await askSection());
    expect(ask, 'approve is carried out').toContain('a draft the user approved: `request approve <key>`');
    expect(ask, 'reject is carried out').toContain('a draft the user rejected: `request reject <key> --reason <the user\'s reason>`');
    expect(ask, 'only the user\'s answer, never own judgement or an agent\'s report').toContain(
      'Run `request approve` and `request reject` only to carry out the user\'s answer, never on your own judgement or on an agent\'s report.',
    );
    expect(ask, 'the answer is the user\'s message about that draft').toMatch(/the user's answer is a message about that draft/u);
    expect(ask, 'the full text is shown on request').toContain('When the user asks to see a draft, show its full text: the file at its `path`.');
  });

  // SDLC-TEST-CASE: WI-0309-10000000_TC-OTHER-QUESTIONS-KEPT
  it('WI-0309-10000000_TC-OTHER-QUESTIONS-KEPT keeps the questions about items other than drafts', async () => {
    const agents = await loadAgents();
    const entry = agents.find((agent) => agent.file === ENTRY);
    expect(String(entry?.frontmatter.tools), 'AskUserQuestion stays in the tools').toMatch(/\bAskUserQuestion\b/u);
    const section = await askSection();
    const bullets = askBullets(section);
    expect(bullets, 'a needs-user item bullet').toContain('every item whose stage is `needs-user`;');
    expect(
      bullets.find((bullet) => bullet.startsWith('every `attention` entry whose stage is `needs-user`')),
      'the attention bullet',
    ).toContain('(stale locks, stale claims, `config-invalid`, `primary-gates-failed`)');
    const escalated = bullets.find((bullet) => bullet.startsWith('every `needs-user` item that has an `escalation` property')) ?? '';
    expect(escalated, 'the escalation bullet asks with AskUserQuestion').toContain('Ask with AskUserQuestion, with the options to approve it or to reject it');
    expect(bullets, 'an unmappable agent report').toContain('an agent report you cannot map to an outcome.');
    const flatSection = flat(section);
    expect(flatSection, 'config-invalid is asked about once').toContain('ask about it once, not again on every cycle, and keep dispatching');
    expect(flatSection, 'other work goes on while a question is open').toContain('While a question is open, keep dispatching other items.');
  });

  // SDLC-TEST-CASE: WI-0309-10000000_TC-SKILL-DESCRIPTION
  it('WI-0309-10000000_TC-SKILL-DESCRIPTION has SKILL.md say the dispatcher reports each draft and acts on the user\'s message, not that it asks', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const flatSkill = flat(skill);
    const editStart = flatSkill.indexOf('- The classification lists the draft in `requests` with `workItem` set');
    const editBullet = flatSkill.slice(editStart, flatSkill.indexOf(' - ', editStart + 3));
    expect(editStart, 'the edit-draft bullet exists').toBeGreaterThanOrEqual(0);
    expect(editBullet, 'the edit-draft bullet no longer says the dispatcher asks').not.toMatch(/dispatcher asks/u);
    expect(editBullet, 'the edit-draft bullet says the dispatcher reports the draft').toMatch(/dispatcher reports it once, in its cycle report/u);
    expect(editBullet, 'the edit-draft bullet acts on the user\'s message').toMatch(/`request approve <key>` or `request reject <key> --reason <text>` when the user says so for that draft in a message/u);
    const decisionStart = flatSkill.indexOf('- **The decision.**');
    const decision = flatSkill.slice(decisionStart, flatSkill.indexOf(' - **', decisionStart + 3));
    expect(decisionStart, 'the decision bullet exists').toBeGreaterThanOrEqual(0);
    expect(decision, 'the decision bullet names the report').toMatch(/reports each draft once, in its cycle report/u);
    expect(decision, 'the decision bullet acts on the user\'s message').toMatch(/when the user says so for that draft in a message/u);
    expect(decision, 'the decision bullet no longer has the dispatcher ask').not.toMatch(/\basks\b/u);
    expect(decision, 'request approve still moves the draft to accepted/').toContain('`requires-approval/<key>.md` to `accepted/`');
  });
});
