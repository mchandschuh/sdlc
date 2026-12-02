/**
 * Tests of WI-0203: a test about an agent definition or the agent guard goes in a file of its own work item,
 * `tests/agent-definitions/<work-item id>.test.ts`, and not into tests/agent-definitions.test.ts, so two work
 * items never insert at the same line. The shared helpers come from tests/support/agent-definitions.ts.
 * This file is the first of its kind; the helpers only it uses are defined below.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentBody,
  agentsDirectory,
  cleanupTemporaryDirectories,
  definitionSection,
  fixtureRepository,
  flat,
  git,
  loadAgents,
  repositoryRoot,
  runGuard,
  sectionBullets,
  trackTemporaryDirectory,
} from '../support/agent-definitions.js';

const execFileAsync = promisify(execFile);

afterEach(cleanupTemporaryDirectories);

/** One clause of the rule, as a pattern over text whose whitespace is collapsed. */
interface RuleClause {
  readonly name: string;
  readonly pattern: RegExp;
}

const SCOPE_CLAUSE: RuleClause = { name: 'scope', pattern: /\btest about an agent definition or the agent guard\b/u };
const OWN_FILE_CLAUSE: RuleClause = { name: 'own file', pattern: /\bown file `tests\/agent-definitions\/<work-item id>\.test\.ts`/u };
const NOT_SHARED_CLAUSE: RuleClause = { name: 'not the shared file', pattern: /\bnot (?:in|into) `tests\/agent-definitions\.test\.ts`/u };
const HELPER_MODULE_CLAUSE: RuleClause = { name: 'shared helper module', pattern: /`tests\/support\/agent-definitions\.ts`/u };
const OWN_HELPERS_CLAUSE: RuleClause = { name: 'own helpers', pattern: /\ba helper only that work item uses stays in its own file\b/u };

const PLANNER_CLAUSES = [SCOPE_CLAUSE, OWN_FILE_CLAUSE, NOT_SHARED_CLAUSE, HELPER_MODULE_CLAUSE, OWN_HELPERS_CLAUSE];
const RULE_CLAUSES = [SCOPE_CLAUSE, OWN_FILE_CLAUSE, NOT_SHARED_CLAUSE];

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

/** A bullet of the Proportion section of a definition body, on one line; '' when there is none starting with `start`. */
function proportionBullet(body: string, start: string): string {
  return sectionBullets(definitionSection(body, 'Proportion')).find((bullet) => bullet.startsWith(start)) ?? '';
}

async function skillText(): Promise<string> {
  return readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
}

/** The paragraph of SKILL.md section 3.3 that starts with the planning-proportion sentence, on one line; '' when there is none. */
function planningProportionParagraph(skill: string): string {
  const start = skill.indexOf('\n### 3.3 ');
  const end = skill.indexOf('\n### 3.4 ', start + 1);
  if (start < 0 || end < 0) return '';
  const paragraphs = skill.slice(start, end).split(/\n[ \t]*\n/u).map((paragraph) => flat(paragraph).trim());
  return paragraphs.find((paragraph) => paragraph.startsWith('Planning is proportional to the request')) ?? '';
}

const SHARED_FILE = 'tests/agent-definitions.test.ts';
const SHARED_FILE_PATTERN = /tests\/agent-definitions\.test\.ts/u;

/** The sentences of `text` that name tests/agent-definitions.test.ts, taken block by block (blank line or list item) so a sentence never borrows a neighbour's context. */
function sentencesNamingSharedFile(text: string): string[] {
  const blocks = text.split(/\n[ \t]*\n|\n(?=[ \t]*(?:- |\d+\. ))/u).map((block) => flat(block).trim());
  return blocks.flatMap((block) => block.split(/(?<=\.)\s+(?=[A-Z`])/u)).filter((sentence) => SHARED_FILE_PATTERN.test(sentence));
}

const PINNED_LIST_SENTENCE = /\bpins?\b|\bpinned\b|PLANNED_COMMANDS/u;
const EXCLUDED_SENTENCE = /\bnot (?:in|into)\b[^.]*tests\/agent-definitions\.test\.ts/u;

/** Classifies each sentence naming the shared test file as one about a pinned list, one that names it as the place a test does not go, or neither. */
function classifySharedFileSentences(text: string): { pinned: string[]; excluded: string[]; directing: string[] } {
  const result = { pinned: [] as string[], excluded: [] as string[], directing: [] as string[] };
  for (const sentence of sentencesNamingSharedFile(text)) {
    if (EXCLUDED_SENTENCE.test(sentence)) result.excluded.push(sentence);
    else if (PINNED_LIST_SENTENCE.test(sentence)) result.pinned.push(sentence);
    else result.directing.push(sentence);
  }
  return result;
}

/** The describe blocks of tests/agent-definitions.test.ts end with a line that is only `});`: inserts `addition` before that line of the block `title`. */
function insertAtBlockEnd(source: string, title: string, addition: string): string {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`describe('${title}'`));
  const end = lines.findIndex((line, index) => index > start && line === '});');
  if (start < 0 || end < 0) throw new Error(`describe block "${title}" not found in ${SHARED_FILE}`);
  lines.splice(end, 0, ...addition.split('\n'));
  return lines.join('\n');
}

function definitionTest(id: string): string {
  return `  it('${id} loads the definitions', async () => {\n    expect((await loadAgents()).length).toBeGreaterThan(0);\n  });\n`;
}

function guardTest(id: string): string {
  return `  it('${id} blocks a push', async () => {\n    expect((await runGuard('implementer', { tool_name: 'Bash', tool_input: { command: 'git push' }, cwd: '.' })).status).toBe(2);\n  });\n`;
}

type Layout = 'file-per-work-item' | 'shared-file';

/**
 * Builds a repository whose first commit holds tests/agent-definitions.test.ts of the checkout under test, makes
 * two branches from it that each add one definition test and one guard test under their own work-item id in the
 * given layout, and rebases the second branch onto the first.
 */
async function rebaseTwoWorkItems(layout: Layout): Promise<{ status: number; conflicted: string[]; files: string[] }> {
  const directory = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-agent-definitions-rebase-')));
  await execFileAsync('git', ['init', '--quiet', '--initial-branch=master', directory]);
  await git(directory, ['config', 'user.name', 'agent definitions tests']);
  await git(directory, ['config', 'user.email', 'agent-definitions-tests@example.invalid']);
  await git(directory, ['config', 'commit.gpgsign', 'false']);
  const source = await readFile(join(repositoryRoot, SHARED_FILE), 'utf8');
  await mkdir(join(directory, 'tests'), { recursive: true });
  await writeFile(join(directory, SHARED_FILE), source);
  await git(directory, ['add', '--', SHARED_FILE]);
  await git(directory, ['commit', '--quiet', '-m', 'base']);
  const ids = ['WI-9001', 'WI-9002'];
  for (const id of ids) {
    await git(directory, ['checkout', '--quiet', '-b', id, 'master']);
    const path = layout === 'file-per-work-item' ? `tests/agent-definitions/${id}.test.ts` : SHARED_FILE;
    if (layout === 'file-per-work-item') {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), `describe('${id}', () => {\n${definitionTest(id)}\n${guardTest(id)}});\n`);
    } else {
      const withDefinition = insertAtBlockEnd(source, 'sdlc agent definitions', `\n${definitionTest(id)}`);
      await writeFile(join(directory, path), insertAtBlockEnd(withDefinition, 'sdlc agent guard', `\n${guardTest(id)}`));
    }
    await git(directory, ['add', '--', path]);
    await git(directory, ['commit', '--quiet', '-m', id]);
  }
  let status = 0;
  try {
    await execFileAsync('git', ['-C', directory, 'rebase', ids[0]], { env: { ...process.env, GIT_EDITOR: 'true' } });
  } catch (error) {
    status = Number((error as { code?: number }).code ?? 1);
  }
  const conflicted = (await git(directory, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
  if (status !== 0) await git(directory, ['rebase', '--abort']);
  const files = (await git(directory, ['ls-tree', '-r', '--name-only', 'HEAD'])).split('\n').filter(Boolean);
  return { status, conflicted, files };
}

describe('definition and guard tests of their own file per work item (WI-0203)', () => {
  // SDLC-TEST-CASE: WI-0203-10000000_TC-REBASE-WITHOUT-CONFLICT
  it('WI-0203-10000000_TC-REBASE-WITHOUT-CONFLICT rebases two work items that add definition and guard tests in files of their own without a conflict, and conflicts at the shared file', async () => {
    const own = await rebaseTwoWorkItems('file-per-work-item');
    expect(own.status, 'rebase of files per work item').toBe(0);
    expect(own.conflicted).toEqual([]);
    expect(own.files).toEqual(expect.arrayContaining(['tests/agent-definitions/WI-9001.test.ts', 'tests/agent-definitions/WI-9002.test.ts', SHARED_FILE]));

    const control = await rebaseTwoWorkItems('shared-file');
    expect(control.status, 'rebase of tests added to the shared file').not.toBe(0);
    expect(control.conflicted).toContain(SHARED_FILE);
  });

  // SDLC-TEST-CASE: WI-0203-10000000_TC-SHARED-HELPERS
  it('WI-0203-10000000_TC-SHARED-HELPERS reads every definition and runs the guard through the shared helper module without importing the shared test file', async () => {
    const onDisk = (await readdir(agentsDirectory)).filter((file) => file.endsWith('.md')).sort();
    const agents = await loadAgents();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(agents.map((agent) => agent.file)).toEqual(onDisk);
    expect(await agentBody(onDisk[0])).not.toBe('');

    const { main } = await fixtureRepository();
    const blocked = await runGuard('implementer', { tool_name: 'Bash', tool_input: { command: 'git push origin master' }, cwd: main });
    expect(blocked.status, 'git push').toBe(2);
    expect(blocked.stderr, 'git push reason').not.toBe('');
    const allowed = await runGuard('implementer', { tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: main });
    expect(allowed.status, 'git status').toBe(0);

    const importsSharedTest = /\bfrom\s+['"][^'"]*agent-definitions\.test(?:\.js|\.ts)?['"]/u;
    for (const file of [import.meta.filename, join(repositoryRoot, 'tests', 'support', 'agent-definitions.ts')]) {
      expect(importsSharedTest.test(await readFile(file, 'utf8')), `${file} imports ${SHARED_FILE}`).toBe(false);
    }
    const pinnedLists = new RegExp(`${['EXPECTED', 'AGENTS'].join('_')}|${['PLANNED', 'COMMANDS'].join('_')}`, 'u');
    expect(pinnedLists.test(await readFile(join(repositoryRoot, 'tests', 'support', 'agent-definitions.ts'), 'utf8')), 'pinned lists in the helper module').toBe(false);
  });

  // SDLC-TEST-CASE: WI-0203-10000000_TC-PLANNER-RULE
  it('WI-0203-10000000_TC-PLANNER-RULE has the planner put a definition or guard test in the work item\'s own file', async () => {
    const body = await agentBody('sdlc-planner.md');
    const bullet = proportionBullet(body, '**Follow an established pattern.**');
    expect(bullet, 'bullet').not.toBe('');
    expect(bullet).toContain('Plan a new test file or fixture only when none fits, and say why.');
    expectRuleClauses(bullet, PLANNER_CLAUSES);
    // The same text outside the bullet does not satisfy it.
    const elsewhere = body.replace('**Follow an established pattern.**', '**Follow another pattern.**');
    expect(proportionBullet(elsewhere, '**Follow an established pattern.**')).toBe('');
    const outsideSection = body.replace('\n## Proportion\n', '\n## Scale\n');
    expect(proportionBullet(outsideSection, '**Follow an established pattern.**')).toBe('');
  });

  // SDLC-TEST-CASE: WI-0203-10000000_TC-STRATEGY-REVIEWER-RULE
  it('WI-0203-10000000_TC-STRATEGY-REVIEWER-RULE has the strategy reviewer judge plans by the file-per-work-item rule', async () => {
    const body = await agentBody('sdlc-strategy-reviewer.md');
    const section = flat(definitionSection(body, 'Proportion'));
    expect(section, 'section').not.toBe('');
    expect(section).toContain('plans follow an existing test file and helpers where one fits');
    expectRuleClauses(section, RULE_CLAUSES);
    // Text outside the Proportion section does not satisfy it.
    const outsideSection = body.replace('\n## Proportion\n', '\n## Scale\n');
    expect(missingClauses(flat(definitionSection(outsideSection, 'Proportion')), RULE_CLAUSES)).toEqual(RULE_CLAUSES.map((clause) => clause.name));
  });

  // SDLC-TEST-CASE: WI-0203-10000000_TC-SKILL-RULE
  it('WI-0203-10000000_TC-SKILL-RULE states the file-per-work-item rule in the SKILL.md section 3.3 paragraph on the closest completed work item', async () => {
    const skill = await skillText();
    const paragraph = planningProportionParagraph(skill);
    expect(paragraph, 'paragraph').not.toBe('');
    expect(paragraph).toContain('a plan follows the test file and helpers of the closest completed work item');
    expectRuleClauses(paragraph, RULE_CLAUSES);
    // Text outside section 3.3 does not satisfy it.
    const outsideSection = skill.replace('\n### 3.3 ', '\n### 3.3x ').replace('\n### 3.4 ', '\n### 3.4x ');
    expect(planningProportionParagraph(outsideSection)).toBe('');
  });

  // SDLC-TEST-CASE: WI-0203-10000000_TC-NO-SHARED-INSERTION-POINT
  it('WI-0203-10000000_TC-NO-SHARED-INSERTION-POINT sends no definition or guard test into the shared test file in the planner, strategy reviewer, implementer or SKILL.md', async () => {
    const documents = new Map<string, string>([
      ['sdlc-planner.md', await agentBody('sdlc-planner.md')],
      ['sdlc-strategy-reviewer.md', await agentBody('sdlc-strategy-reviewer.md')],
      ['sdlc-implementer.md', await agentBody('sdlc-implementer.md')],
      ['SKILL.md', await skillText()],
    ]);
    let pinned = 0;
    let excluded = 0;
    for (const [name, text] of documents) {
      const classified = classifySharedFileSentences(text);
      expect(classified.directing, `${name}: sentences that name ${SHARED_FILE} and are neither about a pinned list nor an exclusion`).toEqual([]);
      pinned += classified.pinned.length;
      excluded += classified.excluded.length;
    }
    // Both kinds are present, so the classification is not vacuous.
    expect(pinned, 'sentences about a pinned list').toBeGreaterThan(0);
    expect(excluded, 'sentences that exclude the file').toBeGreaterThan(0);

    const planted = 'Add a test about an agent definition to the `sdlc agent definitions` describe block of tests/agent-definitions.test.ts.';
    const plannedBody = `${documents.get('sdlc-planner.md')}\n\n${planted}\n`;
    expect(classifySharedFileSentences(plannedBody).directing).toEqual([planted]);
    // A planted sentence without a final period, directly after a list item that mentions a pin, is not absorbed by it.
    const unterminated = 'Put the new definition test into tests/agent-definitions.test.ts';
    const listBody = `${documents.get('sdlc-planner.md')}\n- Pinned lists are tests that pin a list.\n- ${unterminated}\n`;
    expect(classifySharedFileSentences(listBody).directing).toEqual([`- ${unterminated}`]);
  });
});
