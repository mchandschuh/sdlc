/**
 * Tests of WI-0260: SKILL.md section 3 says that an instruction in a work item, plan or document to file a work item
 * with `sdlc work-item new` is carried out as a request draft in `requires-approval/` that waits for the user's
 * approval and the request filer's filing, and that a later step that needs the new work item waits for the filing
 * and names the work item filed from the draft. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flat, repositoryRoot } from '../support/agent-definitions.js';

/** One clause of the rule, as a pattern over text whose whitespace is collapsed. */
interface RuleClause {
  readonly name: string;
  readonly pattern: RegExp;
}

const RULE_CLAUSES: readonly RuleClause[] = [
  { name: 'applies to a work item, plan or document', pattern: /\bwherever a work item, plan or document tells an agent to file a work item with `sdlc work-item new`/iu },
  { name: 'names the form with --request', pattern: /\bincluding the form with `--request`/u },
  { name: 'agent does not run the command', pattern: /\bthe agent does not run the command\b/u },
  { name: 'draft goes to requires-approval of the main checkout', pattern: /\bwrites a request draft into `requires-approval\/` of the main checkout's `\.claude\/\.scratch\/sdlc-work-item-new\/`/u },
  { name: 'waits for approval and filing', pattern: /\bwaits until the user approves the draft and the request filer files it\b/u },
];

const FILED_CLAUSES: readonly RuleClause[] = [
  { name: 'later step that needs the new work item', pattern: /\bA later step that needs the new work item, for example a command that names it,/u },
  { name: 'waits until the draft is filed', pattern: /\bwaits until the draft is filed\b/u },
  { name: 'names the work item filed from the draft', pattern: /\bnames the work item filed from that draft\b/u },
  { name: 'found by the Request-Draft line of its request commit', pattern: /\bthe work item whose request commit on the primary branch carries the line `Request-Draft: <key>`, `<key>` being the draft's key/u },
];

/** Words that offer a way to run the command, or a case in which the agent may. */
const RUN_ALTERNATIVE = /\b(?:unless|except|otherwise|alternatively|or runs? it|may run|can run|could run|may then run|is allowed to run)\b/iu;

/** Section 3 of SKILL.md of the checkout under test, from its `## 3. ` heading up to its `## 4. ` heading. */
async function skillSection3(): Promise<string> {
  const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
  const start = skill.indexOf('\n## 3. ');
  const end = skill.indexOf('\n## 4. ');
  return start < 0 || end < start ? '' : skill.slice(start, end);
}

/**
 * The paragraph of `section` that names `requires-approval/` and `sdlc work-item new`, with the list that follows it
 * when it has one, on one line; '' when there is none.
 */
function ruleText(section: string): string {
  const blocks = section.split(/\n[ \t]*\n/u);
  const index = blocks.findIndex((block) => block.includes('`requires-approval/`') && block.includes('`sdlc work-item new`'));
  if (index < 0) return '';
  const next = blocks[index + 1] ?? '';
  const list = /^\s*(?:- |\d+\. )/u.test(next) ? [next] : [];
  return flat([blocks[index] ?? '', ...list].join('\n'));
}

/** The names of the clauses `text` lacks. */
function missingClauses(text: string, clauses: readonly RuleClause[]): string[] {
  return clauses.filter((clause) => !clause.pattern.test(text)).map((clause) => clause.name);
}

/** The sentences of `text` that name the command and offer a way to run it. */
function runAlternatives(text: string): string[] {
  return text.split(/(?<=\.)\s+(?=[A-Z`])/u).filter((sentence) => sentence.includes('work-item new') && RUN_ALTERNATIVE.test(sentence));
}

/** Checks that `text` states every clause, and that removing any one clause is reported as exactly that clause. */
function expectClauses(text: string, clauses: readonly RuleClause[]): void {
  expect(missingClauses(text, clauses)).toEqual([]);
  for (const clause of clauses) {
    expect(missingClauses(text.replace(clause.pattern, ''), clauses), `without the ${clause.name} clause`).toEqual([clause.name]);
  }
}

describe('WI-0260 SKILL.md carries out a filing instruction as a request draft', () => {
  // SDLC-TEST-CASE: WI-0260-10000000_TC-SKILL-FILING-RULE
  it('WI-0260-10000000_TC-SKILL-FILING-RULE SKILL.md section 3 says an instruction to file with sdlc work-item new is carried out as a request draft that waits for approval and filing', async () => {
    const text = ruleText(await skillSection3());
    expect(text, 'section 3 has a paragraph that names `sdlc work-item new` and `requires-approval/`').not.toBe('');
    expectClauses(text, RULE_CLAUSES);
    expect(runAlternatives(text)).toEqual([]);
    // The check reports a text that keeps running the command as an alternative or in an exception.
    expect(runAlternatives(`${text} Unless the user asks otherwise, the agent runs \`sdlc work-item new\`.`)).toHaveLength(1);
    expect(runAlternatives(`${text} The agent may run \`sdlc work-item new\` itself.`)).toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0260-10000000_TC-SKILL-FILED-WORK-ITEM
  it('WI-0260-10000000_TC-SKILL-FILED-WORK-ITEM SKILL.md section 3 says a later step that needs the new work item waits for the filing and names the work item filed from the draft', async () => {
    const text = ruleText(await skillSection3());
    expect(text, 'section 3 has a paragraph that names `sdlc work-item new` and `requires-approval/`').not.toBe('');
    expectClauses(text, FILED_CLAUSES);
    // A work item found by guessing its identifier is not what the text says.
    expect(text).not.toMatch(/\b(?:next free|next unused|next available|guess(?!ing))/iu);
  });
});
