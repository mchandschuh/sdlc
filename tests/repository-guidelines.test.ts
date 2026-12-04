/**
 * WI-0263: the `.docs/repository-guidelines.md` format, its front-matter schema and parser, and
 * `sdlc guidelines validate`.
 *
 * Every document is an inline literal or a variant of one (FIX-GUIDELINES-DOCUMENTS). The command tests build their own
 * temporary repositories (FIX-GUIDELINES-REPOSITORY) and run the command through main() from src/cli/main.ts with HOME,
 * XDG_CONFIG_HOME and SDLC_CONFIG isolated; no test reads this repository's .docs data, its branches, or its worktrees.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { parseRepositoryGuidelines } from '../src/core/repository-guidelines.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';
import { Git } from '../src/git/index.js';

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const FRONT_MATTER_SCHEMA = 'repository-guidelines/v1/repository-guidelines.schema.json';
const FRONT_MATTER_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/repository-guidelines/v1';
const REPORT_SCHEMA = 'sdlc-cli-guidelines-validate/v1/sdlc-cli-guidelines-validate.schema.json';
const REPORT_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-guidelines-validate/v1';
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
// The tests start Git, validate against schemas through child processes, and run the CLI; a shared CPU stretches them
// several times over their unloaded duration (WI-0104).
const TEST_TIME_LIMIT_MS = 300_000;
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-guidelines-home-')));
  temporaryDirectories.push(home);
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.SDLC_CONFIG;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/**
 * The Example document of .docs/work-item-request-acceptance/guidelines-template.md (the notes-cli guidelines, version
 * 4), as a literal. The tests never read that file.
 */
const EXAMPLE = [
  '---',
  'version: 4',
  'updated: 2026-12-01',
  'owner: Jane Example',
  '---',
  '',
  '# notes-cli: guidelines',
  '',
  '## Vision',
  '',
  '### Now',
  '',
  'notes-cli keeps plain-text notes in a Git repository and finds them again',
  'from the command line, for one person on one machine.',
  '',
  '### Direction',
  '',
  'Sharing a notes repository between a few people, still with plain files and',
  'Git as the only storage.',
  '',
  '## Scope',
  '',
  '- SCOPE-1: Commands that create, find, show and edit notes.',
  '- SCOPE-2: Defects in existing commands, their output and their help.',
  '- SCOPE-3: Import from and export to plain-text formats.',
  '',
  '## Bounds',
  '',
  '- BOUND-1: Storage other than plain files in a Git repository (databases,',
  '  cloud storage).',
  '- BOUND-2: Hosted services, web servers and graphical user interfaces.',
  '',
  '## Constraints',
  '',
  '- CONSTRAINT-1: No new runtime dependency without a stated reason in the plan.',
  "- CONSTRAINT-2: Tests never use the network or the user's home directory.",
  '',
  '## Roadmap',
  '',
  '### Now',
  '',
  '- ROADMAP-1: Full-text search across all notes.',
  '',
  '### Next',
  '',
  '- ROADMAP-2: Shared repositories with merge-friendly note files',
  '  (.docs/roadmaps/2026-12-01/01_sharing/).',
  '',
  '### Later',
  '',
  '- ROADMAP-3: Note templates.',
  '',
  '### Not planned',
  '',
  '- ROADMAP-4: Encryption of notes; Git-level tools already cover it.',
  '',
  '## Change log',
  '',
  '- v4 (2026-12-01): ROADMAP-1 moved from Next to Now; added ROADMAP-4.',
  '- v3 (2026-10-02): Added BOUND-2 after three requests for a web viewer.',
  '- v2 (2026-08-15): Added CONSTRAINT-2.',
  '- v1 (2026-06-01): First version.',
  '',
].join('\n');

const FRONT_MATTER_END = EXAMPLE.indexOf('\n---\n', 4) + '\n---\n'.length;
const EXAMPLE_BODY = EXAMPLE.slice(FRONT_MATTER_END);

/** The Example with its front matter replaced by the given YAML lines (none: no front matter at all). */
function withFrontMatter(yamlLines: readonly string[] | null): string {
  return yamlLines === null ? EXAMPLE_BODY.replace(/^\n/u, '') : `---\n${yamlLines.join('\n')}\n---\n${EXAMPLE_BODY}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Editing a document by headings

/** The depth of a heading line (`## Scope` is 2), or 0 for any other line. */
function depth(line: string): number {
  return /^(#{1,6}) /u.exec(line)?.[1]?.length ?? 0;
}

/** The index of the heading `path` names, each heading inside the block of the one before; throws when absent. */
function locate(lines: readonly string[], path: readonly string[]): { start: number; end: number } {
  let start = 0;
  let end = lines.length;
  for (const heading of path) {
    const found = lines.slice(start, end).indexOf(heading);
    if (found < 0) throw new Error(`Heading ${heading} not found in ${path.join(' > ')}`);
    start += found;
    const level = depth(heading);
    end = start + 1;
    while (end < lines.length && !(depth(lines[end]!) > 0 && depth(lines[end]!) <= level)) end += 1;
    if (path.at(-1) !== heading) start += 1;
  }
  return { start, end };
}

/** The document without the heading `path` names and its content. */
function removeBlock(document: string, path: readonly string[]): string {
  const lines = document.split('\n');
  const { start, end } = locate(lines, path);
  lines.splice(start, end - start);
  return lines.join('\n');
}

/** The document with the block `path` names moved before the sibling heading block `before` names. */
function moveBefore(document: string, path: readonly string[], before: readonly string[]): string {
  const lines = document.split('\n');
  const { start, end } = locate(lines, path);
  const block = lines.splice(start, end - start);
  const target = locate(lines, before);
  lines.splice(target.start, 0, ...block);
  return lines.join('\n');
}

/** The document with `item` added as the last line of the content of the block `path` names. */
function appendItem(document: string, path: readonly string[], item: string): string {
  const lines = document.split('\n');
  const { start, end } = locate(lines, path);
  let last = end - 1;
  while (last > start && lines[last]!.trim() === '') last -= 1;
  lines.splice(last + 1, 0, item);
  return lines.join('\n');
}

const SECTION_HEADINGS = ['## Vision', '## Scope', '## Bounds', '## Constraints', '## Roadmap', '## Change log'] as const;
const SUBSECTIONS: ReadonlyArray<readonly [string, string]> = [
  ['## Vision', '### Now'],
  ['## Vision', '### Direction'],
  ['## Roadmap', '### Now'],
  ['## Roadmap', '### Next'],
  ['## Roadmap', '### Later'],
  ['## Roadmap', '### Not planned'],
];

function expectFinding(document: string, needle: string, label: string): string[] {
  const { findings } = parseRepositoryGuidelines(document);
  expect(findings.length, `${label}: no finding`).toBeGreaterThan(0);
  expect(findings.some((finding) => finding.includes(needle)), `${label}: no finding names ${needle}\n${findings.join('\n')}`).toBe(true);
  return findings;
}

describe('WI-0263 the guidelines parser and front-matter schema', { timeout: TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0263-10000000_TC-VALID-DOCUMENTS
  it('WI-0263-10000000_TC-VALID-DOCUMENTS accepts the Example document and a document with empty clause sections', () => {
    expect(parseRepositoryGuidelines(EXAMPLE).findings).toEqual([]);
    const commented = EXAMPLE.replace('## Scope\n', '## Scope\n<!-- A comment line.\n  SCOPE-9: inside a multi-line comment, so not a clause. -->\n<!-- Another comment line. -->\n');
    expect(commented).not.toBe(EXAMPLE);
    expect(parseRepositoryGuidelines(commented).findings).toEqual([]);
    const bare = [
      '---', 'version: 1', 'updated: 2026-01-02', 'owner: Jane Example', '---', '',
      '## Vision', '', '### Now', '', 'Today.', '', '### Direction', '', 'Tomorrow.', '',
      '## Scope', '', '## Bounds', '', '## Constraints', '', '## Roadmap', '',
      '### Now', '', '### Next', '', '### Later', '', '### Not planned', '', '## Change log', '',
    ].join('\n');
    const result = parseRepositoryGuidelines(bare);
    expect(result.findings).toEqual([]);
    expect(result.clauses).toEqual({ scope: [], bounds: [], constraints: [], roadmap: [], escalation: [] });
    expect(result.roadmap).toEqual({ now: [], next: [], later: [], notPlanned: [] });
    expect(parseRepositoryGuidelines(EXAMPLE.replaceAll('\n', '\r\n')).findings).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-FRONT-MATTER
  it('WI-0263-10000000_TC-FRONT-MATTER reports front-matter violations as findings of the parser and rejections of the schema, with the same verdicts', async () => {
    const schemaFile = JSON.parse(await readFile(join(packageRoot, 'schemas', FRONT_MATTER_SCHEMA), 'utf8')) as { $id: string };
    expect(schemaFile.$id).toBe(FRONT_MATTER_SCHEMA_ID);

    const schemaErrors = async (document: string): Promise<string[]> => {
      const text = document.slice(4, document.indexOf('\n---\n'));
      return validateAgainstSchema(FRONT_MATTER_SCHEMA, YAML.parse(text), packageRoot);
    };
    expect(parseRepositoryGuidelines(EXAMPLE).findings).toEqual([]);
    expect(await schemaErrors(EXAMPLE)).toEqual([]);

    const variants: ReadonlyArray<readonly [string, readonly string[], string]> = [
      ['no version', ['updated: 2026-12-01', 'owner: Jane Example'], 'version'],
      ['no updated', ['version: 4', 'owner: Jane Example'], 'updated'],
      ['no owner', ['version: 4', 'updated: 2026-12-01'], 'owner'],
      ['version 0', ['version: 0', 'updated: 2026-12-01', 'owner: Jane Example'], 'version'],
      ['version -1', ['version: -1', 'updated: 2026-12-01', 'owner: Jane Example'], 'version'],
      ['version string', ['version: "4"', 'updated: 2026-12-01', 'owner: Jane Example'], 'version'],
      ['updated words', ['version: 4', 'updated: 1 December 2026', 'owner: Jane Example'], 'updated'],
      ['empty owner', ['version: 4', 'updated: 2026-12-01', 'owner: ""'], 'owner'],
      ['extra key', ['version: 4', 'updated: 2026-12-01', 'owner: Jane Example', 'maintainer: Jane'], 'maintainer'],
    ];
    for (const [label, yamlLines, key] of variants) {
      const document = withFrontMatter(yamlLines);
      const findings = expectFinding(document, key, label);
      expect(findings.length, `${label}: one finding per violation\n${findings.join('\n')}`).toBe(1);
      expect((await schemaErrors(document)).length, `${label}: the schema accepts it`).toBeGreaterThan(0);
    }
    const missing = parseRepositoryGuidelines(withFrontMatter(null));
    expect(missing.findings.length).toBeGreaterThan(0);
    expect(missing.findings.some((finding) => /front matter/iu.test(finding)), missing.findings.join('\n')).toBe(true);
    expect(parseRepositoryGuidelines('').findings.length).toBeGreaterThan(0);
    expect(parseRepositoryGuidelines('---\nversion: [unclosed\n').findings.some((finding) => /front matter/iu.test(finding))).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-SECTIONS
  it('WI-0263-10000000_TC-SECTIONS reports missing, misordered and missing-subsection documents as findings naming the section', () => {
    for (const heading of SECTION_HEADINGS) {
      expectFinding(removeBlock(EXAMPLE, [heading]), heading, `without ${heading}`);
    }
    for (const [parent, heading] of SUBSECTIONS) {
      const findings = expectFinding(removeBlock(EXAMPLE, [parent, heading]), heading, `without ${parent} ${heading}`);
      expect(findings.some((finding) => finding.includes(parent)), `${parent} ${heading}\n${findings.join('\n')}`).toBe(true);
    }
    expectFinding(moveBefore(EXAMPLE, ['## Bounds'], ['## Scope']), '## Bounds', 'Bounds before Scope');
    expectFinding(moveBefore(EXAMPLE, ['## Vision', '### Direction'], ['## Vision', '### Now']), '### Direction', 'Direction before Now');
    expectFinding(moveBefore(EXAMPLE, ['## Roadmap', '### Later'], ['## Roadmap', '### Next']), '### Later', 'Later before Next');
    // Each reordered document gets one finding, and one finding per missing section.
    expect(parseRepositoryGuidelines(moveBefore(EXAMPLE, ['## Bounds'], ['## Scope'])).findings).toHaveLength(1);
    expect(parseRepositoryGuidelines(removeBlock(EXAMPLE, ['## Roadmap', '### Next'])).findings).toHaveLength(1);
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-CLAUSES
  it('WI-0263-10000000_TC-CLAUSES reports clauses outside their section, non-clause list items and repeated identifiers as findings naming them', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['SCOPE-4 under Bounds', appendItem(EXAMPLE, ['## Bounds'], '- SCOPE-4: A scope clause in the wrong section.'), 'SCOPE-4'],
      ['BOUND-3 under Scope', appendItem(EXAMPLE, ['## Scope'], '- BOUND-3: A bound clause in the wrong section.'), 'BOUND-3'],
      ['CONSTRAINT-3 under Roadmap Now', appendItem(EXAMPLE, ['## Roadmap', '### Now'], '- CONSTRAINT-3: A constraint in the roadmap.'), 'CONSTRAINT-3'],
      ['ROADMAP-5 under Constraints', appendItem(EXAMPLE, ['## Constraints'], '- ROADMAP-5: A roadmap clause among the constraints.'), 'ROADMAP-5'],
      ['plain item under Scope', appendItem(EXAMPLE, ['## Scope'], '- Plain text item.'), 'Plain text item'],
      ['SCOPE-2 repeated', appendItem(EXAMPLE, ['## Scope'], '- SCOPE-2: The same identifier with other text.'), 'SCOPE-2'],
      ['ROADMAP-1 repeated under Later', appendItem(EXAMPLE, ['## Roadmap', '### Later'], '- ROADMAP-1: The same identifier in another subsection.'), 'ROADMAP-1'],
    ];
    for (const [label, document, needle] of cases) {
      const findings = expectFinding(document, needle, label);
      expect(findings.length, `${label}: one finding per violation\n${findings.join('\n')}`).toBe(1);
    }
    // A mention of an identifier inside a clause or a change-log entry is not a clause.
    expect(parseRepositoryGuidelines(EXAMPLE.replace('Full-text search across all notes.', 'Full-text search; see SCOPE-1: and BOUND-2.')).findings).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-PARSER-RESULT
  it('WI-0263-10000000_TC-PARSER-RESULT returns the front matter, the clauses by kind and the roadmap by section', () => {
    const result = parseRepositoryGuidelines(EXAMPLE);
    expect(result.findings).toEqual([]);
    expect(result.frontMatter).toEqual({ version: 4, updated: '2026-12-01', owner: 'Jane Example' });
    const ids = (clauses: ReadonlyArray<{ id: string }>): string[] => clauses.map((clause) => clause.id);
    expect(ids(result.clauses.scope)).toEqual(['SCOPE-1', 'SCOPE-2', 'SCOPE-3']);
    expect(ids(result.clauses.bounds)).toEqual(['BOUND-1', 'BOUND-2']);
    expect(ids(result.clauses.constraints)).toEqual(['CONSTRAINT-1', 'CONSTRAINT-2']);
    expect(ids(result.clauses.roadmap)).toEqual(['ROADMAP-1', 'ROADMAP-2', 'ROADMAP-3', 'ROADMAP-4']);
    expect(result.clauses.scope[0]!.text).toBe('Commands that create, find, show and edit notes.');
    const bound = result.clauses.bounds[0]!.text;
    expect(bound).toContain('Storage other than plain files');
    expect(bound).toContain('cloud storage');
    expect(ids(result.roadmap.now)).toEqual(['ROADMAP-1']);
    expect(ids(result.roadmap.next)).toEqual(['ROADMAP-2']);
    expect(ids(result.roadmap.later)).toEqual(['ROADMAP-3']);
    expect(ids(result.roadmap.notPlanned)).toEqual(['ROADMAP-4']);

    const second = parseRepositoryGuidelines(appendItem(EXAMPLE, ['## Roadmap', '### Next'], '- ROADMAP-5: Note links.'));
    expect(second.findings).toEqual([]);
    expect(ids(second.roadmap.next)).toEqual(['ROADMAP-2', 'ROADMAP-5']);
    expect(ids(second.clauses.roadmap)).toEqual(['ROADMAP-1', 'ROADMAP-2', 'ROADMAP-5', 'ROADMAP-3', 'ROADMAP-4']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// guidelines validate

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

interface Report {
  readonly schema: string;
  readonly branch: string | null;
  readonly path: string;
  readonly valid: boolean;
  readonly findings: string[];
}

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

/** Run the CLI from `cwd` with captured console output. */
async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

async function validate(cwd: string, options: readonly string[] = []): Promise<RunResult> {
  return run(['guidelines', 'validate', ...options], cwd);
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function commitFile(root: string, path: string, content: string): Promise<void> {
  await write(root, path, content);
  await git(root, ['add', '--', path]);
  await git(root, ['commit', '--quiet', '-m', `commit ${path}`]);
}

/** FIX-GUIDELINES-REPOSITORY: a temporary repository on master with one commit and no guidelines file. */
async function createRepository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-guidelines-repo-')));
  temporaryDirectories.push(root);
  await Git.createRepository({ path: root, initialBranch: 'master' });
  await git(root, ['config', 'user.email', 'guidelines-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'guidelines tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await write(root, 'README.md', 'fixture\n');
  await git(root, ['add', '--', 'README.md']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/** A linked worktree of `root` on a new branch `topic`, beside it. */
async function addTopicWorktree(root: string): Promise<string> {
  const path = `${root}-topic`;
  temporaryDirectories.push(path);
  await git(root, ['worktree', 'add', '--quiet', '-b', 'topic', path, 'master']);
  await git(path, ['config', 'user.email', 'guidelines-tests@example.invalid']);
  await git(path, ['config', 'user.name', 'guidelines tests']);
  await git(path, ['config', 'commit.gpgsign', 'false']);
  return path;
}

/** The refs, the index, and the status of a checkout: what a read-only command must leave as it was. */
async function listings(root: string): Promise<{ refs: string; index: string; status: string }> {
  return {
    refs: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    index: await git(root, ['ls-files', '--stage']),
    status: await git(root, ['status', '--porcelain']),
  };
}

const WITHOUT_OWNER = withFrontMatter(['version: 4', 'updated: 2026-12-01']);
const WITHOUT_DIRECTION = removeBlock(EXAMPLE, ['## Vision', '### Direction']);
const DUPLICATE_SCOPE = appendItem(EXAMPLE, ['## Scope'], '- SCOPE-2: The same identifier with other text.');

function findingLines(result: RunResult): string[] {
  return result.stderr.filter((line) => line.startsWith('Finding: '));
}

describe('WI-0263 sdlc guidelines validate', { timeout: TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0263-10000000_TC-VALIDATE-PRIMARY
  it('WI-0263-10000000_TC-VALIDATE-PRIMARY judges the committed file of the primary branch from every checkout and changes nothing', async () => {
    const checkouts = async (main: string, topic: string, expectation: (result: RunResult, where: string) => void): Promise<void> => {
      for (const [where, root] of [['main checkout', main], ['linked worktree', topic]] as const) {
        const before = await listings(root);
        expectation(await validate(root), where);
        expect(await listings(root), where).toEqual(before);
      }
    };

    // Input A: master holds the valid Example; every other copy of the file is invalid.
    const a = await createRepository();
    await commitFile(a, GUIDELINES_PATH, EXAMPLE);
    const topicA = await addTopicWorktree(a);
    await commitFile(topicA, GUIDELINES_PATH, WITHOUT_OWNER);
    await write(a, GUIDELINES_PATH, DUPLICATE_SCOPE);
    await write(topicA, GUIDELINES_PATH, WITHOUT_DIRECTION);
    await checkouts(a, topicA, (result, where) => {
      expect(result.code, `${where}: ${result.stderr.join('\n')}`).toBe(0);
      expect(findingLines(result), where).toEqual([]);
    });

    // Input B: master holds an invalid file; the other branch and the working tree hold the valid Example.
    const b = await createRepository();
    await commitFile(b, GUIDELINES_PATH, WITHOUT_OWNER);
    const topicB = await addTopicWorktree(b);
    await commitFile(topicB, GUIDELINES_PATH, EXAMPLE);
    await write(b, GUIDELINES_PATH, EXAMPLE);
    await checkouts(b, topicB, (result, where) => {
      expect(result.code, where).toBe(1);
      const lines = findingLines(result);
      expect(lines.length, `${where}: ${result.stderr.join('\n')}`).toBeGreaterThan(0);
      expect(lines.some((line) => line.includes('owner')), `${where}: ${lines.join('\n')}`).toBe(true);
    });
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-VALIDATE-FILE
  it('WI-0263-10000000_TC-VALIDATE-FILE judges the file given with --file instead of the primary branch', async () => {
    const root = await createRepository();
    await commitFile(root, GUIDELINES_PATH, DUPLICATE_SCOPE);
    await write(root, 'valid.md', EXAMPLE);
    await write(root, 'invalid.md', WITHOUT_DIRECTION);

    const valid = await validate(root, ['--file', 'valid.md']);
    expect(valid.code, valid.stderr.join('\n')).toBe(0);
    expect(findingLines(valid)).toEqual([]);

    await commitFile(root, GUIDELINES_PATH, EXAMPLE);
    const invalid = await validate(root, ['--file', 'invalid.md']);
    expect(invalid.code).toBe(1);
    const lines = findingLines(invalid);
    expect(lines.some((line) => line.includes('Direction')), invalid.stderr.join('\n')).toBe(true);
    expect(lines.some((line) => line.includes('SCOPE-2'))).toBe(false);
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-VALIDATE-JSON
  it('WI-0263-10000000_TC-VALIDATE-JSON prints a cli-guidelines-validate/v1 report with the same exit status', async () => {
    const root = await createRepository();
    await commitFile(root, GUIDELINES_PATH, EXAMPLE);
    await write(root, 'invalid.md', WITHOUT_OWNER);

    const primary = await validate(root, ['--json']);
    expect(primary.code, primary.stderr.join('\n')).toBe(0);
    expect(primary.stdout).toHaveLength(1);
    const primaryReport = JSON.parse(primary.stdout[0]!) as Report;
    expect(primaryReport).toEqual({ schema: REPORT_SCHEMA_ID, branch: 'master', path: GUIDELINES_PATH, valid: true, findings: [] });
    expect(await validateAgainstSchema(REPORT_SCHEMA, primaryReport, packageRoot)).toEqual([]);
    expect(await validateAgainstSchema(REPORT_SCHEMA, { ...primaryReport, extra: true }, packageRoot)).not.toEqual([]);

    const file = await validate(root, ['--file', 'invalid.md', '--json']);
    expect(file.code).toBe(1);
    expect(file.stdout).toHaveLength(1);
    const fileReport = JSON.parse(file.stdout[0]!) as Report;
    expect(fileReport.schema).toBe(REPORT_SCHEMA_ID);
    expect(fileReport.branch).toBeNull();
    expect(fileReport.path).toBe('invalid.md');
    expect(fileReport.valid).toBe(false);
    expect(fileReport.findings.length).toBeGreaterThan(0);
    expect(fileReport.findings.some((finding) => finding.includes('owner'))).toBe(true);
    expect(await validateAgainstSchema(REPORT_SCHEMA, fileReport, packageRoot)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0263-10000000_TC-VALIDATE-MISSING
  it('WI-0263-10000000_TC-VALIDATE-MISSING reports a missing file on the primary branch or at --file as one finding naming the path', async () => {
    const root = await createRepository();
    // The working tree holds a valid file that master does not commit: it must not be read.
    await write(root, GUIDELINES_PATH, EXAMPLE);
    const before = await listings(root);

    const plain = await validate(root);
    expect(plain.code).toBe(1);
    const plainLines = findingLines(plain);
    expect(plainLines, plain.stderr.join('\n')).toHaveLength(1);
    expect(plainLines[0]).toContain(GUIDELINES_PATH);

    const json = await validate(root, ['--json']);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.stdout[0]!) as Report;
    expect(report.valid).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toContain(GUIDELINES_PATH);
    expect(await validateAgainstSchema(REPORT_SCHEMA, report, packageRoot)).toEqual([]);

    const file = await validate(root, ['--file', 'missing.md']);
    expect(file.code).toBe(1);
    const fileLines = findingLines(file);
    expect(fileLines, file.stderr.join('\n')).toHaveLength(1);
    expect(fileLines[0]).toContain('missing.md');

    const fileJson = await validate(root, ['--file', 'missing.md', '--json']);
    expect(fileJson.code).toBe(1);
    const fileReport = JSON.parse(fileJson.stdout[0]!) as Report;
    expect(fileReport.findings).toHaveLength(1);
    expect(fileReport.findings[0]).toContain('missing.md');

    expect(await listings(root)).toEqual(before);
  });
});
