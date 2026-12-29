/**
 * Tests of WI-0347: the repository index. SKILL.md holds one section on the index (`INDEX.md` in the root of a
 * repository, with one file per entry under `index/`), the agent definitions state the rules of it that apply
 * to their role, and the README.md of this repository points to it. The documents are read as text; the index
 * itself is not read. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBody, flat, markdownSection, repositoryRoot } from '../support/agent-definitions.js';

/** One statement a document must make, as a pattern over text whose whitespace is collapsed. */
interface Statement {
  readonly name: string;
  readonly pattern: RegExp;
}

const CHANGE_KINDS = /\badds, moves, renames, removes or substantially changes the subject of an indexed document or code area\b/u;

const LOOKUP: readonly Statement[] = [
  { name: 'applies when the repository has an INDEX.md', pattern: /\bWhen the repository you work in has an `INDEX\.md` in its root\b/u },
  { name: 'look in the index before searching', pattern: /\blook in it\b[^.]*\bbefore you search the repository\b/u },
  { name: 'a missing entry is "not indexed", never "does not exist"', pattern: /\btreat a missing entry as "not indexed", never as "does not exist"/u },
];

const PLAN: readonly Statement[] = [
  { name: 'INDEX.md and index/ go into the ownedPaths of the implementation task', pattern: /`INDEX\.md` and `index\/`[^.]*\bimplementation task's ownedPaths\b|\bimplementation task's ownedPaths\b[^.]*`INDEX\.md` and `index\/`/u },
  { name: 'whenever the plan touches or adds an indexed document or code area', pattern: /\btouches an indexed document or code area or adds one\b/u },
];

/** The report rule of an agent that does not implement: outside its own work item, or every entry it finds. */
const REPORTS: Statement = {
  name: 'report a stale or missing entry outside its own work item, or every one',
  pattern: /\bReport a stale or missing index entry you find outside your own work item\b|\breport every stale or missing index entry you find\b/iu,
};
const EDITS_NOTHING: Statement = { name: 'do not edit the index for it', pattern: /\bdo not edit the index for it\b/u };

const DEFINITIONS = [
  'sdlc-advisor.md',
  'sdlc-implementer.md',
  'sdlc-integrator.md',
  'sdlc-planner.md',
  'sdlc-rebaser.md',
  'sdlc-request-acceptor.md',
  'sdlc-reviewer.md',
  'sdlc-scope-request-reviewer.md',
  'sdlc-stability-improver.md',
  'sdlc-steward.md',
  'sdlc-strategy-reviewer.md',
  'sdlc-work-item-scorer.md',
];

async function document(path: string): Promise<string> {
  return readFile(join(repositoryRoot, path), 'utf8');
}

/** The heading lines of the level-two sections of SKILL.md that name `INDEX.md`, and the text of the first of them. */
async function skillIndexSection(): Promise<{ readonly headings: readonly string[]; readonly text: string }> {
  const skill = await document('SKILL.md');
  const headings = skill.split('\n').filter((line) => /^## .*\bINDEX\.md\b/u.test(line));
  return { headings, text: headings.length > 0 ? markdownSection(skill, headings[0]) : '' };
}

/** The names of the statements `text` does not make. */
function missing(text: string, statements: readonly Statement[]): string[] {
  return statements.filter((statement) => !statement.pattern.test(text)).map((statement) => statement.name);
}

/** For each definition, the statements it does not make; a definition that makes them all is left out. */
async function missingByDefinition(files: readonly string[], statements: readonly Statement[]): Promise<Record<string, string[]>> {
  const findings: Record<string, string[]> = {};
  for (const file of files) {
    const names = missing(flat(await agentBody(file)), statements);
    if (names.length > 0) findings[file] = names;
  }
  return findings;
}

describe('the repository index', () => {
  // SDLC-TEST-CASE: WI-0347-10000000_TC-SKILL-INDEX
  it('WI-0347-10000000_TC-SKILL-INDEX has one SKILL.md section that says where the index is, that it is optional and what an entry holds', async () => {
    const section = await skillIndexSection();

    expect(section.headings).toHaveLength(1);
    expect(missing(section.text, [
      { name: 'the index is INDEX.md in the root directory', pattern: /\bThe index of a repository is the file `INDEX\.md` in its root directory\b/u },
      { name: 'a repository without it is valid', pattern: /\bA repository without `INDEX\.md` is valid\b/u },
      { name: 'agents then work as without an index', pattern: /\bagents then work as they do without an index\b/u },
      { name: 'keyed by what a reader looks for, not by file name', pattern: /\bkeyed by what a reader looks for \(a topic, a concept or a question\), not by a file name\b/u },
      { name: 'the path', pattern: /\bthe path of what it points to\b/u },
      { name: 'the section when the document is long', pattern: /\bthe section, when the document is long\b/u },
      { name: 'one line on what is found there', pattern: /\bone line on what is found there\b/u },
      { name: 'the kind', pattern: /- its kind\./u },
      { name: 'kind code area', pattern: /- code area:/u },
      { name: 'kind research', pattern: /- research:/u },
      { name: 'kind design or concept reference', pattern: /- design or concept reference:/u },
      { name: 'kind guideline or process rule', pattern: /- guideline or process rule:/u },
      { name: 'kind vision or roadmap', pattern: /- vision or roadmap:/u },
      { name: 'kind user documentation', pattern: /- user documentation:/u },
      { name: 'several entries per document and several documents per topic', pattern: /\bOne document may have several entries, and one topic may point to several documents\b/u },
    ])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-SKILL-RULES
  it('WI-0347-10000000_TC-SKILL-RULES states the lookup rule, the maintenance rule and the ownedPaths rule in the SKILL.md section', async () => {
    const { text } = await skillIndexSection();

    expect(missing(text, [
      { name: 'look in the index before searching', pattern: /\bLook in the index before you search the repository\b/u },
      { name: 'a missing entry is "not indexed", never "does not exist"', pattern: /\bTreat a missing entry as "not indexed", never as "does not exist"/u },
      { name: 'the five kinds of change', pattern: CHANGE_KINDS },
      { name: 'the index changes in the same commit', pattern: /\bupdates the index in the same commit\b/u },
      ...PLAN,
      { name: 'no scope request is needed for the index', pattern: /\bno scope request is needed for the index\b/u },
    ])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-SKILL-FINDINGS
  it('WI-0347-10000000_TC-SKILL-FINDINGS states the review check and the report rule in the SKILL.md section', async () => {
    const { text } = await skillIndexSection();

    expect(missing(text, [
      { name: 'the reviewer checks the index against the change', pattern: /\bThe reviewer checks that the index matches the change\b/u },
      { name: 'a missing or stale entry is a finding', pattern: /\ba missing or stale entry is a finding\b/u },
      { name: 'report a stale or missing entry outside the own work item', pattern: /\bstale or missing entry outside its own work item\b[^.]*\breports it\b/u },
      { name: 'edit nothing outside the ownedPaths', pattern: /\bdoes not edit outside its ownedPaths\b/u },
    ])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-SKILL-LAYOUT
  it('WI-0347-10000000_TC-SKILL-LAYOUT states one entry file under index/ per entry, its name and an INDEX.md without entries', async () => {
    const { text } = await skillIndexSection();

    expect(missing(text, [
      { name: 'INDEX.md holds no entry', pattern: /`INDEX\.md` holds no entry\b/u },
      { name: 'each entry is a file of its own under index/', pattern: /\bEach entry is a file of its own under `index\/`/u },
      { name: 'one entry per file', pattern: /\bholds exactly one entry\b/u },
      { name: 'the file name comes from the key and the target', pattern: /\bThe file name is derived from the entry's key and from what it points to, so two different entries never have the same file name\b/u },
    ])).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-AGENTS-LOOKUP
  it('WI-0347-10000000_TC-AGENTS-LOOKUP tells every agent that reads the repository to look in the index first', async () => {
    expect(await missingByDefinition(DEFINITIONS, LOOKUP)).toEqual({});
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-AGENTS-PLAN
  it('WI-0347-10000000_TC-AGENTS-PLAN tells the planner and the strategy reviewer that the plan owns the index', async () => {
    expect(await missingByDefinition(['sdlc-planner.md', 'sdlc-strategy-reviewer.md'], PLAN)).toEqual({});
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-AGENTS-CHANGE
  it('WI-0347-10000000_TC-AGENTS-CHANGE tells the implementer to update the index in the same commit and report the rest', async () => {
    expect(await missingByDefinition(['sdlc-implementer.md'], [
      { name: 'the five kinds of change', pattern: CHANGE_KINDS },
      { name: 'update the index in the same commit', pattern: /\bupdate the index in the same commit\b/u },
      { name: 'report a stale or missing entry outside the own work item', pattern: /\bReport a stale or missing index entry you find outside your own work item\b/u },
      { name: 'edit nothing outside the ownedPaths', pattern: /\bdo not edit outside your ownedPaths for it\b/u },
    ])).toEqual({});
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-AGENTS-REVIEW
  it('WI-0347-10000000_TC-AGENTS-REVIEW tells the reviewer to check the index against the change', async () => {
    expect(await missingByDefinition(['sdlc-reviewer.md'], [
      { name: 'check that the index matches the change', pattern: /\bcheck that the index matches the change\b/u },
      { name: 'a missing or stale entry is a finding', pattern: /\ba missing or stale entry is a finding\b/u },
    ])).toEqual({});
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-AGENTS-REPORT
  it('WI-0347-10000000_TC-AGENTS-REPORT tells every other agent to report a stale or missing entry and not to edit the index', async () => {
    const others = DEFINITIONS.filter((file) => file !== 'sdlc-implementer.md');

    expect(others).toHaveLength(11);
    expect(await missingByDefinition(others, [REPORTS, EDITS_NOTHING])).toEqual({});
  });

  // SDLC-TEST-CASE: WI-0347-10000000_TC-README-POINTER
  it('WI-0347-10000000_TC-README-POINTER links INDEX.md near the top of README.md, as SKILL.md says a repository with an index does', async () => {
    const readme = await document('README.md');
    const top = readme.slice(0, readme.indexOf('\n## '));
    const { text } = await skillIndexSection();

    expect(flat(top)).toMatch(/\[[^\]]+\]\(INDEX\.md\)/u);
    expect(text).toMatch(/`README\.md` in the root of a repository that has an `INDEX\.md` points to it\b/u);
  });
});
