/**
 * Tests of WI-0270: the request-draft instruction of the eleven agent definitions that write request drafts, and
 * SKILL.md section 3.1, tell a requester to read the guidelines of the repository the request is for with
 * `sdlc --repository <name> guidelines show` before writing, to name the scope clause the request falls under or
 * say that none does and why it should still be accepted, and to say that the repository has no guidelines file
 * when `guidelines show` reports that it has none. The documents are read as text; the shared helpers come from
 * tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bodySections, loadAgents, markdownSection, repositoryRoot } from '../support/agent-definitions.js';

/** One clause of the instruction, as a pattern over text whose whitespace is collapsed. */
interface Clause {
  readonly name: string;
  readonly pattern: RegExp;
}

const READ_FIRST: Clause = {
  name: 'read the guidelines first',
  pattern: /\bBefore (?:you )?writ(?:e|ing) the (?:draft|request), read the guidelines of the repository the (?:draft|request) is for with `sdlc --repository <name> guidelines show`/u,
};
const NAME_CLAUSE: Clause = {
  name: 'name the scope clause or say that none applies and why',
  pattern: /\bname the scope clause (?:the request|it) falls under, or say that none does and why (?:the request|it) should still be accepted\b/u,
};
const NO_FILE: Clause = {
  name: 'say that the repository has no guidelines file',
  pattern: /\bwhen `guidelines show` reports that the repository has no guidelines file, say in the (?:draft|request) that it has no guidelines file\b/iu,
};
const ALL_CLAUSES: readonly Clause[] = [READ_FIRST, NAME_CLAUSE, NO_FILE];

/** The text that tells a definition's agent where to write a request draft. */
const DRAFT_PATH = '`<draftDirectory>/<key>.md`';

const DRAFT_WRITING_DEFINITIONS = [
  'sdlc-claude-entry.md',
  'sdlc-implementer.md',
  'sdlc-integrator.md',
  'sdlc-planner.md',
  'sdlc-rebaser.md',
  'sdlc-reviewer.md',
  'sdlc-scope-request-reviewer.md',
  'sdlc-stability-improver.md',
  'sdlc-steward.md',
  'sdlc-strategy-reviewer.md',
  'sdlc-work-item-scorer.md',
];

/** One document under test: a name for the findings and its `## ` sections (or the one SKILL.md section), whitespace collapsed. */
interface Document {
  readonly name: string;
  readonly sections: readonly string[];
  /** The index of the section that holds the instruction. */
  readonly target: number;
}

/** The names of the clauses `text` lacks. */
function missingClauses(text: string, clauses: readonly Clause[]): string[] {
  return clauses.filter((clause) => !clause.pattern.test(text)).map((clause) => clause.name);
}

/** The documents of every definition whose body names the draft path; each document's target is the one section that names it. */
async function draftDefinitions(): Promise<Document[]> {
  const documents: Document[] = [];
  for (const agent of await loadAgents()) {
    const sections = bodySections(agent.body);
    const targets = sections.flatMap((section, index) => (section.includes(DRAFT_PATH) ? [index] : []));
    if (targets.length === 0) continue;
    expect(targets.length, `sections of ${agent.file} that name ${DRAFT_PATH}`).toBe(1);
    documents.push({ name: agent.file, sections, target: targets[0] ?? 0 });
  }
  return documents;
}

/** SKILL.md as two sections, 3.1 (the target) and the one after it, so a clause can be moved out of section 3.1. */
async function skillDocument(): Promise<Document> {
  const text = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
  return { name: 'SKILL.md section 3.1', sections: [markdownSection(text, '### 3.1'), markdownSection(text, '### 3.2')], target: 0 };
}

/** The clauses missing from the target section of `document`, prefixed with the document's name. */
function findings(document: Document, clauses: readonly Clause[]): string[] {
  const section = document.sections[document.target] ?? '';
  return missingClauses(section, clauses).map((clause) => `${document.name}: ${clause}`);
}

/** `document` without the text one clause matches in its target section. */
function withoutClause(document: Document, clause: Clause): Document {
  return { ...document, sections: document.sections.map((section, index) => (index === document.target ? section.replace(clause.pattern, '') : section)) };
}

/** `document` with the command of its target section written without `--repository <name>`. */
function withBareCommand(document: Document): Document {
  const sections = document.sections.map((section, index) => (index === document.target ? section.replace('`sdlc --repository <name> guidelines show`', '`sdlc guidelines show`') : section));
  return { ...document, sections };
}

/** `document` with the text one clause matches moved from its target section to the end of another section; null when there is no other section. */
function withMovedClause(document: Document, clause: Clause): Document | null {
  const other = document.sections.findIndex((_, index) => index !== document.target);
  if (other < 0) return null;
  const matched = clause.pattern.exec(document.sections[document.target] ?? '')?.[0] ?? '';
  const sections = document.sections.map((section, index) => {
    if (index === document.target) return section.replace(clause.pattern, '');
    return index === other ? `${section} ${matched}` : section;
  });
  return { ...document, sections };
}

/** Findings for every document and clause of `clauses`, in document order. */
function allFindings(documents: readonly Document[], clauses: readonly Clause[]): string[] {
  return documents.flatMap((document) => findings(document, clauses));
}

describe('requesters read the repository guidelines before writing a request (WI-0270)', () => {
  // SDLC-TEST-CASE: WI-0270-10000000_TC-AGENTS-READ-FIRST
  it('WI-0270-10000000_TC-AGENTS-READ-FIRST tells every draft-writing definition to read the guidelines with `sdlc --repository <name> guidelines show` before writing', async () => {
    const documents = await draftDefinitions();
    expect(documents.map((document) => document.name)).toEqual(expect.arrayContaining(DRAFT_WRITING_DEFINITIONS));
    expect(documents.map((document) => document.name).sort()).toEqual(DRAFT_WRITING_DEFINITIONS);
    expect(allFindings(documents, [READ_FIRST])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0270-10000000_TC-AGENTS-NAME-CLAUSE
  it('WI-0270-10000000_TC-AGENTS-NAME-CLAUSE tells every draft-writing definition to name the scope clause, or say that none applies and why the request should still be accepted', async () => {
    const documents = await draftDefinitions();
    expect(documents.map((document) => document.name).sort()).toEqual(DRAFT_WRITING_DEFINITIONS);
    expect(allFindings(documents, [NAME_CLAUSE])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0270-10000000_TC-AGENTS-NO-FILE
  it('WI-0270-10000000_TC-AGENTS-NO-FILE tells every draft-writing definition to say in the draft that the repository has no guidelines file', async () => {
    const documents = await draftDefinitions();
    expect(documents.map((document) => document.name).sort()).toEqual(DRAFT_WRITING_DEFINITIONS);
    expect(allFindings(documents, [NO_FILE])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0270-10000000_TC-SKILL-SECTION-3-1
  it('WI-0270-10000000_TC-SKILL-SECTION-3-1 tells a requester in SKILL.md section 3.1 to read the guidelines first, name the scope clause or say none applies, and say when there is no guidelines file', async () => {
    const document = await skillDocument();
    expect(document.sections[0], 'section 3.1 starts at its heading').toMatch(/^### 3\.1 Request-only intake /u);
    expect(document.sections[1], 'section 3.1 ends at the 3.2 heading').toMatch(/^### 3\.2 /u);
    expect(findings(document, ALL_CLAUSES)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0270-10000000_TC-CLAUSE-REMOVAL
  it('WI-0270-10000000_TC-CLAUSE-REMOVAL names the definition and the clause that is missing or sits outside its section', async () => {
    const documents = [...(await draftDefinitions()), await skillDocument()];
    expect(allFindings(documents, ALL_CLAUSES), 'unchanged documents').toEqual([]);
    for (const document of documents) {
      for (const clause of ALL_CLAUSES) {
        const others = documents.filter((candidate) => candidate !== document);
        const expected = [`${document.name}: ${clause.name}`];
        expect(findings(withoutClause(document, clause), ALL_CLAUSES), `${document.name} without "${clause.name}"`).toEqual(expected);
        expect(allFindings(others, ALL_CLAUSES), `the other documents with ${document.name} changed`).toEqual([]);
        const moved = withMovedClause(document, clause);
        expect(moved, `${document.name} has a section to move a clause to`).not.toBeNull();
        expect(findings(moved as Document, ALL_CLAUSES), `${document.name} with "${clause.name}" in another section`).toEqual(expected);
      }
      const bare = withBareCommand(document);
      expect(findings(bare, ALL_CLAUSES), `${document.name} with the command written without --repository <name>`).toEqual([`${document.name}: ${READ_FIRST.name}`]);
    }
  });
});
