/**
 * Tests of WI-0272 that run the guidelines parser, `sdlc guidelines validate`, `sdlc guidelines show`, the work-item/v4
 * schema and `sdlc work-item accept` on escalation areas: the optional `## Escalation areas` section of
 * .docs/repository-guidelines.md. Every fixture is a temporary repository or file written by the test (FIX-GUIDELINES-DOCUMENTS);
 * this repository's own .docs data and the user's HOME are never read. HOME, XDG_CONFIG_HOME and SDLC_CONFIG are isolated.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { parseRepositoryGuidelines, type RepositoryGuidelines } from '../src/core/repository-guidelines.js';
import { validateAgainstSchema, validateWorkItem, type WorkItemValidationReport } from '../src/core/work-item-validation.js';
import {
  addItems, commit as commitFiles, createFixture, git as fixtureGit, masterTip, outputLines, pass, trainRecord, TEST_TIMEOUT_MS, useMergeTrainFixtures,
} from './support/orchestrator-merge-train.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const SHOW_SCHEMA_PATH = 'sdlc-cli-guidelines-show/v1/sdlc-cli-guidelines-show.schema.json';
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const ENVIRONMENT_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'SDLC_CONFIG', 'GIT_CONFIG_NOSYSTEM'] as const;
const temporaryDirectories: string[] = [];
let previousEnvironment: Record<string, string | undefined> = {};

vi.setConfig({ testTimeout: 60_000 });

beforeEach(async () => {
  previousEnvironment = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-escalation-areas-home-')));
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

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run the CLI in-process from `cwd` with captured console output. */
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

// ---------------------------------------------------------------------------------------------------------------
// FIX-GUIDELINES-DOCUMENTS: the guidelines documents

const FRONT_MATTER = ['---', 'version: 2', 'updated: 2026-12-01', 'owner: Jane Example', '---', ''];
const BEFORE_ROADMAP = ['## Vision', '', '### Now', '', 'Now text.', '', '### Direction', '', 'Direction text.', '', '## Scope', '', '- SCOPE-1: Scope text one.', '', '## Bounds', '', '- BOUND-1: Bound text one.', '', '## Constraints', '', '- CONSTRAINT-1: Constraint text one.', ''];
const ROADMAP = ['## Roadmap', '', '### Now', '', '- ROADMAP-1: Roadmap now text.', '', '### Next', '', '### Later', '', '### Not planned', ''];
const CHANGE_LOG = ['## Change log', '', '- v2 (2026-12-01): Second version.', ''];
const ESCALATION_SECTION = [
  '## Escalation areas', '',
  '- ESCALATION-1: Changes to how users are authenticated.', '  Paths: src/auth/**, config/auth.json',
  '- ESCALATION-2: Changes to billing,', '  including indirect effects on invoices.', '',
];

/** A guidelines document of the parts, each a list of lines; the escalation section comes between the roadmap and the change log. */
function document(parts: { readonly escalation?: readonly string[]; readonly beforeRoadmap?: readonly string[]; readonly beforeChangeLog?: readonly string[] } = {}): string {
  return [
    ...FRONT_MATTER, '# Guidelines', '', ...(parts.beforeRoadmap ?? BEFORE_ROADMAP), ...ROADMAP,
    ...(parts.escalation ?? []), ...(parts.beforeChangeLog ?? []), ...CHANGE_LOG,
  ].join('\n');
}

const idsOf = (parsed: RepositoryGuidelines): string[] => parsed.clauses.escalation.map((clause) => clause.id);

async function validateFile(directory: string, name: string, text: string): Promise<RunResult> {
  await write(directory, name, text);
  return run(['guidelines', 'validate', '--file', name], directory);
}

describe('escalation areas in the guidelines format (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-AREAS-VALID
  it('WI-0272-10000000_TC-AREAS-VALID parses and validates an Escalation areas section with and without globs, and a document without it', async () => {
    const directory = await temporaryDirectory('sdlc-escalation-areas-valid-');
    const withAreas = document({ escalation: ESCALATION_SECTION });
    const parsed = parseRepositoryGuidelines(withAreas);
    expect(parsed.findings, 'no finding').toEqual([]);
    expect(idsOf(parsed), 'the escalation clauses in file order').toEqual(['ESCALATION-1', 'ESCALATION-2']);
    const [first, second] = parsed.clauses.escalation;
    expect(first!.text, 'the description of ESCALATION-1').toBe('Changes to how users are authenticated.');
    expect(first!.text, 'without its Paths line').not.toContain('Paths:');
    expect(first!.paths, 'its two globs in order').toEqual(['src/auth/**', 'config/auth.json']);
    expect(second!.text, 'the continuation of ESCALATION-2 is kept').toBe('Changes to billing, including indirect effects on invoices.');
    expect(second!.paths, 'no glob').toEqual([]);
    expect(parsed.clauses.scope.map((clause) => clause.id), 'the other kinds are unchanged').toEqual(['SCOPE-1']);
    expect(parsed.roadmap.now.map((clause) => clause.id)).toEqual(['ROADMAP-1']);
    const validated = await validateFile(directory, 'with-areas.md', withAreas);
    expect(validated.code, validated.stderr.join('\n')).toBe(0);

    const withoutSection = document();
    const plain = parseRepositoryGuidelines(withoutSection);
    expect(plain.findings, 'a document without the section validates').toEqual([]);
    expect(idsOf(plain), 'and has no escalation clause').toEqual([]);
    const plainRun = await validateFile(directory, 'without-areas.md', withoutSection);
    expect(plainRun.code, plainRun.stderr.join('\n')).toBe(0);
  });

  // SDLC-TEST-CASE: WI-0272-10000000_TC-AREAS-INVALID
  it('WI-0272-10000000_TC-AREAS-INVALID reports misplaced, malformed and repeated escalation clauses and a misplaced or repeated section', async () => {
    const directory = await temporaryDirectory('sdlc-escalation-areas-invalid-');
    const withEscalationUnderScope = BEFORE_ROADMAP.map((line) => (line === '- SCOPE-1: Scope text one.' ? '- ESCALATION-7: Wrongly under Scope.' : line));
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['an ESCALATION clause under Scope', document({ beforeRoadmap: withEscalationUnderScope }), 'ESCALATION-7'],
      ['a SCOPE clause under Escalation areas', document({ escalation: ['## Escalation areas', '', '- SCOPE-9: Wrongly under escalation areas.', ''] }), 'SCOPE-9'],
      ['a list item that is not a clause', document({ escalation: ['## Escalation areas', '', '- Just a plain item without an identifier', ''] }), 'Just a plain item without an identifier'],
      ['one identifier used for two clauses', document({ escalation: ['## Escalation areas', '', '- ESCALATION-1: First.', '- ESCALATION-1: Second.', ''] }), 'ESCALATION-1'],
      [
        'the section before the Roadmap',
        [...FRONT_MATTER, ...BEFORE_ROADMAP, ...ESCALATION_SECTION, ...ROADMAP, ...CHANGE_LOG].join('\n'),
        'Escalation areas',
      ],
      ['the section twice', document({ escalation: ESCALATION_SECTION, beforeChangeLog: ['## Escalation areas', '', '- ESCALATION-3: Again.', ''] }), 'Escalation areas'],
    ];
    for (const [label, text, concerned] of cases) {
      const parsed = parseRepositoryGuidelines(text);
      expect(parsed.findings.length, `${label} has a finding`).toBeGreaterThan(0);
      expect(parsed.findings.some((finding) => finding.includes(concerned)), `${label}: a finding names "${concerned}": ${parsed.findings.join(' | ')}`).toBe(true);
      const validated = await validateFile(directory, 'invalid.md', text);
      expect(validated.code, `${label} exits 1`).toBe(1);
      expect(validated.stderr.join('\n'), `${label}: the command names it`).toContain(concerned);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// guidelines show

/** A temporary repository on master with a local identity and the guidelines `text` committed. */
async function guidelinesRepository(text: string): Promise<string> {
  const root = await temporaryDirectory('sdlc-escalation-areas-show-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'escalation-areas-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'escalation areas tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await write(root, GUIDELINES_PATH, text);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'guidelines']);
  return root;
}

describe('escalation areas in guidelines show (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-SHOW-ALL
  it('WI-0272-10000000_TC-SHOW-ALL prints the escalation areas with --all, and the default and --future forms do not', async () => {
    const root = await guidelinesRepository(document({ escalation: ESCALATION_SECTION }));
    const human = await run(['guidelines', 'show', '--all'], root);
    expect(human.code, human.stderr.join('\n')).toBe(0);
    const output = human.stdout.join('\n');
    expect(output).toContain('Escalation areas');
    expect(output).toContain('ESCALATION-1: Changes to how users are authenticated.');
    expect(output).toContain('src/auth/**, config/auth.json');
    expect(output).toContain('ESCALATION-2: Changes to billing, including indirect effects on invoices.');
    expect(output.indexOf('Roadmap / Not planned'), 'in file order').toBeLessThan(output.indexOf('Escalation areas'));
    expect(output.indexOf('Escalation areas'), 'in file order').toBeLessThan(output.indexOf('Change log'));

    const json = await run(['guidelines', 'show', '--all', '--json'], root);
    expect(json.code, json.stderr.join('\n')).toBe(0);
    const all = JSON.parse(json.stdout.join('\n')) as Record<string, unknown>;
    expect(all.escalationAreas).toEqual([
      { id: 'ESCALATION-1', text: 'Changes to how users are authenticated.', paths: ['src/auth/**', 'config/auth.json'] },
      { id: 'ESCALATION-2', text: 'Changes to billing, including indirect effects on invoices.', paths: [] },
    ]);
    await expect(validateAgainstSchema(SHOW_SCHEMA_PATH, all, packageRoot), 'validates against cli-guidelines-show/v1').resolves.toEqual([]);

    for (const options of [[], ['--future']]) {
      const plain = await run(['guidelines', 'show', ...options], root);
      expect(plain.code, plain.stderr.join('\n')).toBe(0);
      expect(plain.stdout.join('\n'), `show ${options.join(' ')}`).not.toContain('ESCALATION-');
      expect(plain.stdout.join('\n'), `show ${options.join(' ')}`).not.toContain('Escalation areas');
      const plainJson = await run(['guidelines', 'show', ...options, '--json'], root);
      expect(plainJson.code, plainJson.stderr.join('\n')).toBe(0);
      const response = JSON.parse(plainJson.stdout.join('\n')) as Record<string, unknown>;
      expect(Object.keys(response), `show ${options.join(' ')} --json`).not.toContain('escalationAreas');
      expect(plainJson.stdout.join('\n')).not.toContain('ESCALATION-');
    }

    const empty = await guidelinesRepository(document());
    const emptyHuman = await run(['guidelines', 'show', '--all'], empty);
    expect(emptyHuman.code, emptyHuman.stderr.join('\n')).toBe(0);
    expect(emptyHuman.stdout.join('\n')).toMatch(/Escalation areas\n\(none\)/u);
    const emptyJson = await run(['guidelines', 'show', '--all', '--json'], empty);
    const emptyResponse = JSON.parse(emptyJson.stdout.join('\n')) as Record<string, unknown>;
    expect(emptyResponse.escalationAreas).toEqual([]);
    await expect(validateAgainstSchema(SHOW_SCHEMA_PATH, emptyResponse, packageRoot)).resolves.toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The escalations list of work-item/v4

const WORK_ITEM_V4 = 'https://schemas.handschuh.dev/sdlc/work-item/v4';
const VALID_ESCALATION = {
  point: 'review', areas: ['ESCALATION-1'], matchedBy: 'sdlc-reviewer', match: 'The branch changes src/auth/login.ts.',
  decidedBy: 'Jane Example', reason: 'Approved, the security team reviews it.', decidedAt: '2026-12-01T18:00:00Z',
};

/** A repository with the qualified work item WI-0001: a v4 record cloned from the stored WI-0055 fixture, with `escalations` set. */
async function recordRepository(escalations: unknown): Promise<{ readonly root: string; readonly record: Record<string, any> }> {
  const root = await temporaryDirectory('sdlc-escalation-areas-record-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  const record = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete record.dependsOn;
  delete record.baseline;
  record.schema = WORK_ITEM_V4;
  record.workItemId = 'WI-0001';
  record.status = 'planned';
  record.title = 'Fixture WI-0001';
  record.repository = { root, authority: 'local' };
  record.context.branch = { name: 'WI-0001-fixture', created: false, rationale: 'Fixture context branch.' };
  record.stepsPath = '.docs/work-items/WI-0001/steps/';
  if (escalations !== undefined) record.escalations = escalations;
  await mkdir(join(root, '.docs', 'work-items', 'WI-0001', 'steps'), { recursive: true });
  await writeFile(join(root, '.docs', 'work-items', 'WI-0001', 'work-item.json'), `${JSON.stringify(record, null, 2)}\n`);
  // The record's branch policy needs the merge target to exist.
  await git(root, ['config', 'user.email', 'escalation-areas-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'escalation areas tests']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return { root, record };
}

async function workItemFindings(escalations: unknown): Promise<{ readonly valid: boolean; readonly findings: string[] }> {
  const { root } = await recordRepository(escalations);
  const report: WorkItemValidationReport = await validateWorkItem(root, 'WI-0001', undefined, packageRoot);
  const object = report.objects.find((candidate) => candidate.objectType === 'work-item')!;
  return { valid: report.valid, findings: object.findings };
}

describe('the escalations list of a work item (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-RECORD-SCHEMA
  it('WI-0272-10000000_TC-RECORD-SCHEMA accepts escalations entries and reports malformed ones at $.escalations', async () => {
    const accepted = await workItemFindings([VALID_ESCALATION]);
    expect(accepted.findings, 'a record with a valid entry').toEqual([]);
    expect(accepted.valid).toBe(true);
    const without = await workItemFindings(undefined);
    expect(without.findings, 'a record without the property').toEqual([]);
    expect(without.valid).toBe(true);

    const { decidedBy: _decidedBy, ...withoutDecidedBy } = VALID_ESCALATION;
    const { reason: _reason, ...withoutReason } = VALID_ESCALATION;
    const malformed: ReadonlyArray<readonly [string, unknown]> = [
      ['a point other than planning, review and merge', { ...VALID_ESCALATION, point: 'deploy' }],
      ['an area that is not ESCALATION-n', { ...VALID_ESCALATION, areas: ['SCOPE-1'] }],
      ['no decidedBy', withoutDecidedBy],
      ['no reason', withoutReason],
      ['a property that is not listed', { ...VALID_ESCALATION, approvedBy: 'someone' }],
    ];
    for (const [label, entry] of malformed) {
      const result = await workItemFindings([entry]);
      expect(result.valid, `${label} is invalid`).toBe(false);
      expect(result.findings.join('\n'), `${label}: a schema finding at $.escalations`).toMatch(/\/escalations\/0[ \/]/u);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// work-item accept with an escalation clause

const REQUEST = '---\ntitle: First request\npriority: medium\n---\n\nFirst body\n';

/** A repository on master with guidelines holding ESCALATION-1 and SCOPE-1, and two request-only work items. */
async function decisionRepository(): Promise<string> {
  const root = await guidelinesRepository(document({ escalation: ESCALATION_SECTION }));
  await write(root, '.docs/work-items/WI-0001/work-item-request.md', REQUEST);
  await write(root, '.docs/work-items/WI-0002/work-item-request.md', REQUEST.replace('First', 'Second'));
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'requests']);
  return root;
}

describe('an escalation clause in an acceptance decision (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-ACCEPT-ESCALATION-CLAUSE
  it('WI-0272-10000000_TC-ACCEPT-ESCALATION-CLAUSE records an escalation clause in the acceptance and refuses an unknown one', async () => {
    const root = await decisionRepository();
    const accepted = await run(['work-item', 'accept', '--work-item', 'WI-0001', '--reason', 'Fine with the user.', '--clause', 'ESCALATION-1', '--clause', 'SCOPE-1', '--by', 'Jane Example'], root);
    expect(accepted.code, accepted.stderr.join('\n')).toBe(0);
    const request = await readFile(join(root, '.docs/work-items/WI-0001/work-item-request.md'), 'utf8');
    expect(request).toMatch(/clauses:\n {4}- ESCALATION-1\n {4}- SCOPE-1\n/u);
    expect(request).toContain('decidedBy: Jane Example');
    expect(request).toContain('reason: Fine with the user.');

    const tip = (await git(root, ['rev-parse', 'master'])).trim();
    const status = await git(root, ['status', '--porcelain']);
    const refused = await run(['work-item', 'accept', '--work-item', 'WI-0002', '--reason', 'Unknown area.', '--clause', 'ESCALATION-9', '--by', 'Jane Example'], root);
    expect(refused.code, 'an unknown escalation clause exits 1').toBe(1);
    expect(refused.stderr.join('\n')).toContain('ESCALATION-9');
    expect((await git(root, ['rev-parse', 'master'])).trim(), 'master is as it was').toBe(tip);
    expect(await readFile(join(root, '.docs/work-items/WI-0002/work-item-request.md'), 'utf8'), 'the request is as it was').toBe(REQUEST.replace('First', 'Second'));
    expect(await git(root, ['status', '--porcelain']), 'git status is as it was').toBe(status);
  });
});


useMergeTrainFixtures();

describe('the merge train and the escalation areas (WI-0272)', () => {
  // SDLC-TEST-CASE: WI-0272-10000000_TC-TRAIN-LEAVES-ITEM
  it('WI-0272-10000000_TC-TRAIN-LEAVES-ITEM leaves an integrate item to the integrator agent while the guidelines declare escalation areas or do not validate, and merges it otherwise', async () => {
    const fx = await createFixture();
    await addItems(fx, [{ id: 'WI-0201', commits: [{ 'a.txt': 'a\n' }] }]);
    const left = async (reason: RegExp, label: string): Promise<void> => {
      const before = await masterTip(fx);
      const result = await pass(fx);
      expect(result.status, result.stderr).toBe(0);
      expect(outputLines(result), `${label}: no merged line`).toEqual([]);
      expect(await masterTip(fx), `${label}: master is as it was`).toBe(before);
      const record = await trainRecord(fx);
      expect(record?.left.map((entry) => entry.workItemId), `${label}: the item is left`).toEqual(['WI-0201']);
      expect(record?.left[0].reason, `${label}: the reason`).toMatch(reason);
    };

    await commitFiles(fx, fx.main, { [GUIDELINES_PATH]: document({ escalation: ESCALATION_SECTION }) }, 'guidelines with escalation areas');
    await left(/escalation areas/u, 'with an area');
    await commitFiles(fx, fx.main, { [GUIDELINES_PATH]: document({ escalation: ['## Escalation areas', '', '- ESCALATION-1: First.', '- ESCALATION-1: Repeated.', ''] }) }, 'guidelines that do not validate');
    await left(/do not validate/u, 'with invalid guidelines');
    await commitFiles(fx, fx.main, { [GUIDELINES_PATH]: document() }, 'guidelines without an escalation section');
    const before = await masterTip(fx);
    const result = await pass(fx);
    expect(result.status, result.stderr).toBe(0);
    const merged = outputLines(result);
    expect(merged, 'without an area the train merges the item').toHaveLength(1);
    expect(merged[0]).toMatch(/^merged WI-0201 at [0-9a-f]{40}$/u);
    expect(await masterTip(fx), 'master gained the merge').not.toBe(before);
    expect(await fixtureGit(fx, ['log', '-1', '--format=%s']), 'the merge commit').toBe("Merge branch 'WI-0201-branch'");
  }, TEST_TIMEOUT_MS);
});
