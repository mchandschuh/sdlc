/**
 * Tests of WI-0277: the strategy reviewer, planner and implementer definitions and SKILL.md say that each work
 * item adds its own test file, that an existing shared test file changes only when the work item changes behavior
 * that file already pins, and where the dispatch tests and a command's fixture rows go. The shared helpers come
 * from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBody, definitionSection, flat, repositoryRoot, sectionBullets } from '../support/agent-definitions.js';

/** One clause of the rule, as a pattern over text whose whitespace is collapsed. */
interface RuleClause {
  readonly name: string;
  readonly pattern: RegExp;
}

const OWN_FILE: RuleClause = { name: 'own file', pattern: /\bEach work item adds its own test file\b|\bEvery work item adds its own test file\b/u };
const CHANGE_ONLY_WHEN_PINNED: RuleClause = { name: 'shared file changes only for pinned behavior', pattern: /\ban existing shared test file changes only when the work item changes behavior that file already pins\b/iu };
const DISPATCH_LOCATION: RuleClause = { name: 'dispatch location', pattern: /`tests\/claude-entry-dispatch\/<work-item id>\.test\.ts`/u };
const DISPATCH_NOT_SHARED: RuleClause = { name: 'not the shared dispatch file', pattern: /\bnot (?:in|into) `tests\/claude-entry-dispatch\.test\.ts`/u };
const CONTRIBUTION_FILE: RuleClause = { name: 'contribution file', pattern: /\bcontribution file of its own under `tests\/support\/cli-command-fixtures\/`/u };
const ROW_KINDS: RuleClause = { name: 'rows, captured literals and parser entry', pattern: /\brows, captured literals and parser entry\b/u };
const NOT_SHARED_FIXTURE: RuleClause = { name: 'not the shared fixture file', pattern: /\bnot (?:in |into )?`tests\/support\/cli-command-fixture\.ts`/u };
const NEW_FIXTURE_KIND: RuleClause = { name: 'new fixture-repository kind', pattern: /\bonly for a new fixture-repository kind its rows need\b/u };

const PLANNER_BULLET_CLAUSES = [OWN_FILE, CHANGE_ONLY_WHEN_PINNED, DISPATCH_LOCATION, DISPATCH_NOT_SHARED, CONTRIBUTION_FILE, ROW_KINDS, NOT_SHARED_FIXTURE, NEW_FIXTURE_KIND];
const PLANNER_STEP_CLAUSES = [CONTRIBUTION_FILE, ROW_KINDS, NOT_SHARED_FIXTURE, NEW_FIXTURE_KIND];
const IMPLEMENTER_CLAUSES = [OWN_FILE, CHANGE_ONLY_WHEN_PINNED, DISPATCH_LOCATION, CONTRIBUTION_FILE, NOT_SHARED_FIXTURE];
const SKILL_PROPORTION_CLAUSES = [OWN_FILE, CHANGE_ONLY_WHEN_PINNED, DISPATCH_LOCATION, DISPATCH_NOT_SHARED, CONTRIBUTION_FILE, ROW_KINDS, NOT_SHARED_FIXTURE];
const SKILL_COMMAND_CLAUSES = [CONTRIBUTION_FILE, ROW_KINDS, NOT_SHARED_FIXTURE, NEW_FIXTURE_KIND];

/** The names of the clauses `text` lacks. */
function missingClauses(text: string, clauses: readonly RuleClause[]): string[] {
  return clauses.filter((clause) => !clause.pattern.test(text)).map((clause) => clause.name);
}

/** Checks that `text` states every clause, and that removing any one clause is reported as exactly that clause. */
function expectRuleClauses(text: string, clauses: readonly RuleClause[]): void {
  expect(missingClauses(text, clauses)).toEqual([]);
  for (const clause of clauses) {
    expect(missingClauses(text.replace(clause.pattern, ''), clauses), `without the ${clause.name} clause`).toEqual([clause.name]);
  }
}

async function skillText(): Promise<string> {
  return readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
}

/** A bullet of the Proportion section of a definition body, on one line; '' when there is none starting with `start`. */
function proportionBullet(body: string, start: string): string {
  return sectionBullets(definitionSection(body, 'Proportion')).find((bullet) => bullet.startsWith(start)) ?? '';
}

/** The sentence of step 5 of the planner's `3. Plan` section that names `tests/command-discovery.test.ts`, on one line; '' when there is none. */
function plannerCommandSentence(body: string): string {
  const step = definitionSection(body, '3. Plan').split('\n').find((line) => line.startsWith('5. ')) ?? '';
  return step.split(/(?<=\.)\s+(?=[A-Z`])/u).map((sentence) => sentence.trim()).find((sentence) => sentence.includes('`tests/command-discovery.test.ts`')) ?? '';
}

/** The paragraphs of the SKILL.md section that starts with `start` (up to the next section of the same level), each on one line. */
function skillParagraphs(skill: string, start: string, next: string): string[] {
  const from = skill.indexOf(`\n${start}`);
  const to = skill.indexOf(`\n${next}`, from + 1);
  if (from < 0 || to < 0) return [];
  return skill.slice(from, to).split(/\n[ \t]*\n/u).map((paragraph) => flat(paragraph).trim());
}

/** The SKILL.md section 3.3 paragraph that starts with the planning-proportion sentence; '' when there is none. */
function planningProportionParagraph(skill: string): string {
  return skillParagraphs(skill, '### 3.3 ', '### 3.4 ').find((paragraph) => paragraph.startsWith('Planning is proportional to the request')) ?? '';
}

/** The SKILL.md section 2 paragraph that says where a new command's characterization rows go; '' when there is none. */
function newCommandParagraph(skill: string): string {
  return skillParagraphs(skill, '## 2. ', '## 3. ').find((paragraph) => paragraph.startsWith('A new command also needs a golden help file')) ?? '';
}

/** The numbered items of the first paragraph of the strategy reviewer's Checklist section, each on one line. */
function checklistItems(body: string): string[] {
  const start = body.indexOf('\n## Checklist');
  if (start < 0) return [];
  const end = body.indexOf('\n## ', start + 1);
  const lines = body.slice(start, end < 0 ? undefined : end).split('\n').slice(2);
  const items: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') break;
    if (/^\d+\. /u.test(line)) items.push(line.trim());
    else if (items.length > 0) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items.map(flat);
}

const SHARED_FILE_CLAUSES: readonly RuleClause[] = [
  { name: 'advisory', pattern: /\bRaise an advisory finding, never a required one\b/u },
  { name: 'agent definitions file', pattern: /`tests\/agent-definitions\.test\.ts`/u },
  { name: 'dispatch file', pattern: /`tests\/claude-entry-dispatch\.test\.ts`/u },
  { name: 'fixture file', pattern: /`tests\/support\/cli-command-fixture\.ts`/u },
  { name: 'file of its own', pattern: /\ba test file or fixture file of the work item's own would do\b/u },
];

const EXISTING_ITEM_TITLES = ['Coverage.', 'Negative cases.', 'Scope and proportion.', 'Groundedness.', 'Isolation.', 'Executability.', 'Identity and references.', 'Determinism.', 'Complexity ratings.', 'Dependencies.'];

/** The sentences of `text` that name `path`, taken block by block (blank line or list item) so a sentence never borrows a neighbour's context. */
function sentencesNaming(text: string, path: string): string[] {
  const blocks = text.split(/\n[ \t]*\n|\n(?=[ \t]*(?:- |\d+\. ))/u).map((block) => flat(block).trim());
  return blocks.flatMap((block) => block.split(/(?<=\.)\s+(?=[A-Z`])/u)).filter((sentence) => sentence.includes(path));
}

const SHARED_FIXTURE_PATH = '`tests/support/cli-command-fixture.ts`';
const SHARED_DISPATCH_PATH = '`tests/claude-entry-dispatch.test.ts`';
const REGISTRY_DIRECTORY = '`tests/support/cli-command-fixtures/`';

/** The sentences of `text` that send a command's rows, or a dispatch test, to a shared file instead of away from it. */
function staleSentences(text: string): string[] {
  const stale: string[] = [];
  for (const sentence of sentencesNaming(text, SHARED_FIXTURE_PATH)) {
    if (!sentence.includes(REGISTRY_DIRECTORY) || !NOT_SHARED_FIXTURE.pattern.test(sentence)) stale.push(sentence);
  }
  for (const sentence of sentencesNaming(text, SHARED_DISPATCH_PATH)) {
    if (!DISPATCH_NOT_SHARED.pattern.test(sentence)) stale.push(sentence);
  }
  return stale;
}

describe('guidance for a test file per work item beyond definition tests (WI-0277)', () => {
  // SDLC-TEST-CASE: WI-0277-10000000_TC-REVIEWER-CHECKLIST
  it('WI-0277-10000000_TC-REVIEWER-CHECKLIST gives the strategy reviewer a checklist item that makes adding tests to a hot shared file an advisory finding', async () => {
    const body = await agentBody('sdlc-strategy-reviewer.md');
    const items = checklistItems(body);
    expect(items.length, 'items of the list').toBeGreaterThan(EXISTING_ITEM_TITLES.length);
    expect(items.map((item) => Number(/^\d+/u.exec(item)?.[0])), 'numbering').toEqual(items.map((_, index) => index + 1));
    EXISTING_ITEM_TITLES.forEach((title, index) => expect(items[index], `existing item ${index + 1}`).toContain(` ${title} `));

    const item = items[EXISTING_ITEM_TITLES.length] ?? '';
    expect(item, 'the new item follows the last existing item').toMatch(/^11\. Shared test files\. /u);
    expect(missingClauses(item, SHARED_FILE_CLAUSES)).toEqual([]);
    for (const clause of SHARED_FILE_CLAUSES) {
      expect(missingClauses(item.replace(clause.pattern, ''), SHARED_FILE_CLAUSES), `without the ${clause.name} clause`).toEqual([clause.name]);
    }
    expect(item, 'never a required finding').not.toMatch(/\bRaise a required finding\b|\bis a required finding\b/u);
    // The item contains neither word that tests/agent-definitions.test.ts filters checklist items on.
    expect(item).not.toContain('complexity');
    expect(item).not.toContain('dependsOn');
    // An item set apart from the list by a blank line is not inside the numbered list.
    expect(checklistItems(body.replace('\n11. Shared test files.', '\n\n11. Shared test files.')).length, 'items of a list the item is cut from').toBe(EXISTING_ITEM_TITLES.length);
  });

  // SDLC-TEST-CASE: WI-0277-10000000_TC-PLANNER-RULE
  it('WI-0277-10000000_TC-PLANNER-RULE has the planner put a work item\'s tests in its own file and its command fixture rows in a contribution file', async () => {
    const body = await agentBody('sdlc-planner.md');
    const bullet = proportionBullet(body, '**Follow an established pattern.**');
    expect(bullet, 'bullet').not.toBe('');
    expect(bullet).toContain('Plan a new test file or fixture only when none fits, and say why.');
    expectRuleClauses(bullet, PLANNER_BULLET_CLAUSES);
    const sentence = plannerCommandSentence(body);
    expect(sentence, 'step 5 sentence').not.toBe('');
    expect(sentence).toMatch(/\ba work item that adds or removes a CLI command also owns\b/u);
    expectRuleClauses(sentence, PLANNER_STEP_CLAUSES);
    // The same text outside the bullet and the step does not satisfy it.
    expect(proportionBullet(body.replace('**Follow an established pattern.**', '**Follow another pattern.**'), '**Follow an established pattern.**')).toBe('');
    expect(proportionBullet(body.replace('\n## Proportion\n', '\n## Scale\n'), '**Follow an established pattern.**')).toBe('');
    expect(plannerCommandSentence(body.replace('\n## 3. Plan\n', '\n## 3. Other\n'))).toBe('');
  });

  // SDLC-TEST-CASE: WI-0277-10000000_TC-IMPLEMENTER-RULE
  it('WI-0277-10000000_TC-IMPLEMENTER-RULE has the implementer put a work item\'s tests in its own file and its command fixture rows in a contribution file', async () => {
    const section = definitionSection(await agentBody('sdlc-implementer.md'), 'Test cases and trace markers');
    expect(section, 'section').not.toBe('');
    const bullets = sectionBullets(section);
    const bullet = bullets.find((entry) => entry.startsWith('Each work item adds its own test file')) ?? '';
    expect(bullet, 'bullet').not.toBe('');
    expectRuleClauses(bullet, IMPLEMENTER_CLAUSES);
    // The marker rules of the section are still there.
    expect(bullets.some((entry) => entry.startsWith('Apart from a pinned-list entry') && entry.includes(`\`// ${'SDLC-TEST'}-CASE: <id>\` marker`)), 'marker rule').toBe(true);
    expect(bullets.some((entry) => entry.startsWith('Never delete, rename, or weaken an existing test case')), 'test-case rule').toBe(true);
  });

  // SDLC-TEST-CASE: WI-0277-10000000_TC-SKILL-RULE
  it('WI-0277-10000000_TC-SKILL-RULE states the rule in SKILL.md section 3.3 and in the sentence about a new command\'s characterization rows', async () => {
    const skill = await skillText();
    const paragraph = planningProportionParagraph(skill);
    expect(paragraph, 'section 3.3 paragraph').not.toBe('');
    expect(paragraph).toContain('a plan follows the test file and helpers of the closest completed work item');
    expectRuleClauses(paragraph, SKILL_PROPORTION_CLAUSES);
    const commandParagraph = newCommandParagraph(skill);
    expect(commandParagraph, 'section 2 paragraph').not.toBe('');
    expectRuleClauses(commandParagraph, SKILL_COMMAND_CLAUSES);
    // Text elsewhere in SKILL.md does not satisfy either.
    expect(planningProportionParagraph(skill.replace('\n### 3.3 ', '\n### 3.3x ').replace('\n### 3.4 ', '\n### 3.4x '))).toBe('');
    expect(newCommandParagraph(skill.replace('\n## 2. ', '\n## 2x. ').replace('\n## 3. ', '\n## 3x. '))).toBe('');
  });

  // SDLC-TEST-CASE: WI-0277-10000000_TC-NO-STALE-POINTER
  it('WI-0277-10000000_TC-NO-STALE-POINTER leaves no guidance sentence that sends a new command row or dispatch test to the shared file', async () => {
    const documents = new Map<string, string>([
      ['sdlc-planner.md', await agentBody('sdlc-planner.md')],
      ['sdlc-implementer.md', await agentBody('sdlc-implementer.md')],
      ['SKILL.md', await skillText()],
    ]);
    for (const [name, text] of documents) expect(staleSentences(text), `${name}: sentences that still send a row or a dispatch test to a shared file`).toEqual([]);
    for (const name of ['sdlc-planner.md', 'SKILL.md']) {
      expect(sentencesNaming(documents.get(name) ?? '', SHARED_FIXTURE_PATH).length, `${name}: sentences that name the shared fixture file`).toBeGreaterThan(0);
    }

    // The check can fail: planted stale sentences are found, a sentence that excludes the shared file is not.
    const planted = ['Add the rows of the new command to `tests/support/cli-command-fixture.ts`.', 'Append the new dispatch test to `tests/claude-entry-dispatch.test.ts`.'];
    expect(staleSentences(`${documents.get('sdlc-planner.md')}\n\n${planted[0]}\n\n${planted[1]}\n`)).toEqual(planted);
    const unterminated = 'Put the rows into `tests/support/cli-command-fixture.ts`';
    expect(staleSentences(`${documents.get('SKILL.md')}\n- Pinned lists are tests that pin a list.\n- ${unterminated}\n`)).toEqual([`- ${unterminated}`]);
    const guarded = `Put the rows in a contribution file under ${REGISTRY_DIRECTORY}, not in ${SHARED_FIXTURE_PATH}.`;
    expect(staleSentences(guarded)).toEqual([]);
  });
});
