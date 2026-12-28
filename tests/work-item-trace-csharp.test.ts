/**
 * WI-0388 tests: `sdlc work-item trace` reads C# test methods.
 *
 * Every test builds its own temporary Git repository under os.tmpdir() with generated work-item, test-strategy, and
 * implementation records and committed `.cs` files; no test reads this repository's `.docs/work-items`, and no C# is
 * compiled or run. HOME points at an empty temporary directory, SDLC_CONFIG and XDG_CONFIG_HOME are unset, and Git
 * runs without global or system configuration. Fixture marker lines are assembled from parts at run time, so this
 * file holds only its own markers.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { buildProofCheck } from '../src/core/work-item-proof-check.js';

const execFileAsync = promisify(execFile);
const TIMEOUT = 60_000;

const WI = 'WI-0001';
const BRANCH = 'WI-0001-fixture';
const STRATEGY = `${WI}-10000000`;
const IMPLEMENTATION = `${WI}-20000000`;
const CRITERION = `${WI}_REQ_001_AC_001`;
const PREFIX = ['/', '/', ' SDLC', '-TEST-CASE:'].join('');
const tc = (name: string): string => `${STRATEGY}_TC-${name}`;
const marker = (name: string): string => `${PREFIX} ${tc(name)}`;

const temporaryDirectories: string[] = [];
const savedEnvironment: Record<string, string | undefined> = {};

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-trace-csharp-home-'));
  temporaryDirectories.push(home);
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args]);
}

/** A test case of the fixture: its name and the selector of its testImplementations entry. */
type Case = readonly [name: string, selector: string];

const FILE = 'tests/ExampleTests.cs';

function envelope(taskUid: string, taskType: string, status: string, intent: Record<string, unknown>, result: unknown): Record<string, unknown> {
  const schema = `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: WI,
    taskUid,
    orderKey: taskUid.slice(taskUid.lastIndexOf('-') + 1),
    parentTaskUid: null,
    taskType,
    processingStatus: 'unprocessed',
    title: `Fixture ${taskType} task`,
    objective: `Fixture ${taskType} objective.`,
    references: { required: [], informational: [] },
    dependsOn: [],
    governance: { ownedPaths: ['tests/'] },
    task: { status, taskSchema: schema, intentSchema: `${schema}#/properties/intent`, resultSchema: `${schema}#/properties/result`, intent, result },
  };
}

/** The records of a work item with one acceptance criterion that every case covers, each case passed. */
function records(cases: readonly Case[], extra: Record<string, unknown> = {}): Record<string, string> {
  const ids = cases.map(([name]) => tc(name));
  return {
    [`.docs/work-items/${WI}/work-item.json`]: `${JSON.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3', workItemId: WI, status: 'planned', title: 'Fixture', objective: 'Fixture.',
      stepsPath: `.docs/work-items/${WI}/steps/`,
      requirements: { items: [{ id: `${WI}_REQ_001`, name: 'r', description: 'R.', reason: 'Fixture.', acceptanceCriteria: [{ id: CRITERION, description: 'C.' }] }] },
      ...extra,
    }, null, 2)}\n`,
    [`.docs/work-items/${WI}/steps/${STRATEGY}-test-strategy.yaml`]: YAML.stringify(envelope(STRATEGY, 'test-strategy', 'defined', {
      summary: 'Fixture strategy.',
      inputs: [{ id: 'INPUT-AC', kind: 'acceptanceCriterion', ref: `${WI}#work-item.json#acceptance-criterion/${CRITERION}`, purpose: 'Fixture.', required: true }],
      requirements: [{ id: 'REQ-AC', kind: 'acceptanceCriterion', inputRefs: ['INPUT-AC'], statement: 'Fixture.', required: true }],
      invariants: [], objectives: [], nonGoals: [],
    }, {
      status: 'defined',
      testCases: ids.map((id) => ({
        id, title: id, type: 'integration', requirementLevel: 'required', purpose: 'Fixture.',
        procedure: { executionMode: 'executable', target: 'fixture', steps: ['Run.'] },
        expectedOutcome: 'Passes.', passCriteria: 'Passes.', evidenceTier: 'integration', fixtureRefs: [], limitations: [],
      })),
      fixtures: [],
      coverage: [{ id: 'COV-001', requirementRefs: ['REQ-AC'], invariantRefs: [], objectiveRefs: [], testCaseRefs: ids, rationale: 'Fixture.' }],
      minimumRequiredTestCaseRefs: ids, recommendedTestCaseRefs: [], evidenceLimitations: [],
    })),
    [`.docs/work-items/${WI}/steps/${IMPLEMENTATION}-implementation.yaml`]: YAML.stringify(envelope(IMPLEMENTATION, 'implementation', 'implemented', { summary: 'Fixture.' }, {
      status: 'implemented',
      implementation: {
        summary: 'Fixture.',
        changes: [],
        testImplementations: cases.map(([name, selector]) => ({ testCaseRef: `${STRATEGY}#test-case/${tc(name)}`, path: FILE, selector, traceMarker: `SDLC-TEST-CASE: ${tc(name)}` })),
      },
      verification: {
        status: 'passed',
        objectiveRefs: [],
        tests: [{ id: `${IMPLEMENTATION}_EXEC-001`, type: 'integration', testCaseRefs: ids.map((id) => `${STRATEGY}#test-case/${id}`), command: 'dotnet test', status: 'passed', result: 'Fixture.' }],
      },
      limitations: [],
    })),
  };
}

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function commit(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  await writeFiles(root, files);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
}

async function emptyRepository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-trace-csharp-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'trace-fixture@example.invalid']);
  await git(root, ['config', 'user.name', 'trace fixture']);
  return root;
}

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(args: readonly string[]): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    const code = await main(args);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

interface Gap { readonly code: string; readonly message: string; readonly remediation: string }
interface Traced {
  readonly root: string;
  readonly code: number;
  readonly valid: boolean;
  readonly gapCount: number;
  /** The gap codes of each case, by case name. */
  readonly codes: Record<string, string[]>;
  readonly gaps: Record<string, readonly Gap[]>;
}

/** Commit `source` as the C# test file of `cases` and trace the work item. */
async function traceSource(source: string, cases: readonly Case[]): Promise<Traced> {
  const root = await emptyRepository();
  await commit(root, { ...records(cases), [FILE]: source });
  const result = await run(['work-item', 'trace', '--work-item', WI, '--repository-root', root, '--json']);
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout) as { valid: boolean; gapCount: number; unresolvedReferenceCount: number; rows: { testCase: { id: string }; gaps: Gap[] }[] };
  expect(report.unresolvedReferenceCount).toBe(0);
  const gaps = Object.fromEntries(report.rows.map((row) => [row.testCase.id.slice(tc('').length), row.gaps]));
  return {
    root,
    code: result.code,
    valid: report.valid,
    gapCount: report.gapCount,
    gaps,
    codes: Object.fromEntries(Object.entries(gaps).map(([name, list]) => [name, list.map((entry) => entry.code)])),
  };
}

/** A C# file whose one class holds `members`. */
const fixtureClass = (...members: readonly string[]): string => `using NUnit.Framework;

namespace Example;

[TestFixture]
public sealed class ExampleTests
{
${members.join('\n\n')}
}
`;

/** A method with its marker on the line directly above `attributes`. */
const marked = (name: string, attributes: string, declaration: string): string => `    ${marker(name)}
    ${attributes}
    ${declaration} { }`;

/** Every case of `cases` has no gap and the trace is valid. */
function expectClean(traced: Traced, cases: readonly Case[]): void {
  expect(traced.codes).toEqual(Object.fromEntries(cases.map(([name]) => [name, []])));
  expect(traced).toMatchObject({ code: 0, valid: true, gapCount: 0 });
}

describe('WI-0388 work-item trace of C# tests', () => {
  // SDLC-TEST-CASE: WI-0388-10000000_TC-EXAMPLE
  it('WI-0388-10000000_TC-EXAMPLE traces the request\'s NUnit example without a gap', async () => {
    const source = fixtureClass(marked('EXAMPLE', `[TestCase(TestName = "${tc('EXAMPLE')}: the example holds")]`, 'public void test_example()'));
    const cases: Case[] = [['EXAMPLE', 'test_example']];
    const traced = await traceSource(source, cases);
    expectClean(traced, cases);

    const text = await run(['work-item', 'trace', '--work-item', WI, '--repository-root', traced.root]);
    expect(text.code).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout.split('\n')[0]).toBe(`Trace for ${WI}: 1 rows, 0 gaps, 0 unresolved references`);
    expect(text.stdout).not.toContain('gap ');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-ATTRIBUTES
  it('WI-0388-10000000_TC-ATTRIBUTES finds a method with any of the six test attributes', async () => {
    const source = fixtureClass(
      marked('TEST', '[Category("x"), Test]', 'public void with_test()'),
      marked('TEST-CASE', '[TestCase(1)]', 'public void with_test_case(int value)'),
      marked('TEST-CASE-SOURCE', '[TestCaseSource(nameof(Cases))]', 'public void with_test_case_source(int value)'),
      marked('FACT', '[Fact]', 'public async Task with_fact()'),
      marked('THEORY', '[Theory]', 'public void with_theory(int value)'),
      marked('TEST-METHOD', '[TestMethod]', 'public void with_test_method()'),
    );
    const cases: Case[] = [
      ['TEST', 'with_test'], ['TEST-CASE', 'with_test_case'], ['TEST-CASE-SOURCE', 'with_test_case_source'],
      ['FACT', 'with_fact'], ['THEORY', 'with_theory'], ['TEST-METHOD', 'with_test_method'],
    ];
    expectClean(await traceSource(source, cases), cases);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-NOT-TESTS
  it('WI-0388-10000000_TC-NOT-TESTS reads no comment, string literal or unattributed method as a test', async () => {
    const source = fixtureClass(
      `    ${marker('LINE-COMMENT')}
    // [Test] public void in_line_comment() { }`,
      `    ${marker('BLOCK-COMMENT')}
    /* a disabled test:
    [Test]
    public void in_block_comment() { }
    */`,
      `    ${marker('REGULAR')}
    private const string Regular = "; [Test] public void in_regular_string() { } \\" [Test] public void after_escape() { }";`,
      `    ${marker('VERBATIM')}
    private const string Verbatim = @"
    she said ""run"";
    [Test]
    public void in_verbatim_string() { }
    ";`,
      `    ${marker('RAW')}
    private const string Raw = """
        "quoted";
        [Test]
        public void in_raw_string() { }
        """;`,
      marked('SET-UP', '[SetUp]', 'public void set_up()'),
      marked('TEST-INITIALIZE', '[TestInitialize]', 'public void initialize()'),
      '    private const string Open = "/*";',
      marked('CONTROL', '[Test]', 'public void after_the_string()'),
    );
    const cases: Case[] = [
      ['LINE-COMMENT', 'in_line_comment'], ['BLOCK-COMMENT', 'in_block_comment'], ['REGULAR', 'after_escape'],
      ['VERBATIM', 'in_verbatim_string'], ['RAW', 'in_raw_string'], ['SET-UP', 'set_up'], ['TEST-INITIALIZE', 'initialize'],
      ['CONTROL', 'after_the_string'],
    ];
    const traced = await traceSource(source, cases);
    expect(traced.codes).toEqual(Object.fromEntries(cases.map(([name]) => [name, name === 'CONTROL' ? [] : ['TEST_SELECTOR_UNMATCHED']])));
    expect(traced.code).toBe(1);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-SELECTOR-NAMES
  it('WI-0388-10000000_TC-SELECTOR-NAMES selects a method by its name and by each TestName string', async () => {
    const source = fixtureClass(
      `    ${marker('SECOND-NAME')}
    [TestCase(1, TestName = "${tc('SECOND-NAME')}: one")]
    [TestCase(2, TestName = "${tc('SECOND-NAME')}: two")]
    public void two_cases(int value) { }`,
      marked('TEST-NAME', `[TestCase(1, TestName = "${tc('TEST-NAME')}: by name string")]`, 'public void by_test_name(int value)'),
      marked('METHOD-NAME', `[TestCase(1, TestName = "${tc('METHOD-NAME')}: by method")]`, 'public void by_method_name(int value)'),
    );
    const cases: Case[] = [
      ['SECOND-NAME', `${tc('SECOND-NAME')}: two`],
      ['TEST-NAME', `${tc('TEST-NAME')}: by name string`],
      ['METHOD-NAME', 'by_method_name'],
    ];
    expectClean(await traceSource(source, cases), cases);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-SELECTOR-UNMATCHED
  it('WI-0388-10000000_TC-SELECTOR-UNMATCHED selects nothing by a removed method, a prefix or another attribute string', async () => {
    const source = fixtureClass(
      `    ${marker('REMOVED')}`,
      marked('PREFIX', '[Test]', 'public void whole_method_name()'),
      marked('NAME-PREFIX', `[TestCase(TestName = "${tc('NAME-PREFIX')}: the whole name")]`, 'public void named()'),
      `    ${marker('CATEGORY')}
    [Test]
    [Category("slow tests")]
    public void categorized() { }`,
      marked('CONTROL', '[Test]', 'public void control()'),
    );
    const cases: Case[] = [
      ['REMOVED', 'removed_method'], ['PREFIX', 'whole_method'], ['NAME-PREFIX', `${tc('NAME-PREFIX')}: the whole`],
      ['CATEGORY', 'slow tests'], ['CONTROL', 'control'],
    ];
    const traced = await traceSource(source, cases);
    expect(traced.codes).toEqual(Object.fromEntries(cases.map(([name]) => [name, name === 'CONTROL' ? [] : ['TEST_SELECTOR_UNMATCHED']])));
    expect(traced.code).toBe(1);
    expect(traced.gaps.PREFIX![0]!.message).toContain('equals the method name or a TestName string of no test method');
    expect(traced.gaps.PREFIX![0]!.remediation).toContain('[TestCaseSource]');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-NAME-ID
  it('WI-0388-10000000_TC-NAME-ID accepts the id in a DisplayName or a later TestName string', async () => {
    const source = fixtureClass(
      marked('FACT', `[Fact(DisplayName = "${tc('FACT')}: fact")]`, 'public void fact()'),
      `    ${marker('DATA-ROW')}
    [TestMethod]
    [DataRow(1, DisplayName = "${tc('DATA-ROW')}: row")]
    public void rows(int value) { }`,
      `    ${marker('SECOND')}
    [TestCase(1, TestName = "no id here")]
    [TestCase(2, TestName = "${tc('SECOND')}: second")]
    public void second(int value) { }`,
    );
    const cases: Case[] = [['FACT', 'fact'], ['DATA-ROW', 'rows'], ['SECOND', 'second']];
    expectClean(await traceSource(source, cases), cases);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-NAME-ID-MISSING
  it('WI-0388-10000000_TC-NAME-ID-MISSING reports a name string without the id', async () => {
    const source = fixtureClass(
      marked('TEST-NAME', `[TestCase(TestName = "without the id"), Category("${tc('TEST-NAME')}")]`, 'public void test_name()'),
      marked('DISPLAY-NAME', '[Fact(DisplayName = "without the id")]', 'public void display_name()'),
      `    ${marker('DATA-ROW')}
    [TestMethod]
    [DataRow(1, DisplayName = "without the id")]
    public void data_row(int value) { }`,
    );
    const cases: Case[] = [['TEST-NAME', 'test_name'], ['DISPLAY-NAME', 'display_name'], ['DATA-ROW', 'data_row']];
    const traced = await traceSource(source, cases);
    expect(traced.codes).toEqual(Object.fromEntries(cases.map(([name]) => [name, ['TEST_TITLE_ID_MISSING']])));
    expect(traced.code).toBe(1);
    expect(traced.gaps['TEST-NAME']![0]!.message).toContain(`has ${tc('TEST-NAME')} in a TestName or DisplayName string: line `);
    expect(traced.gaps['TEST-NAME']![0]!.message).toContain('"without the id"');
    expect(traced.gaps['TEST-NAME']![0]!.remediation).toContain('TestName or DisplayName string of its test method');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-MARKER-FIRST-ATTRIBUTE
  it('WI-0388-10000000_TC-MARKER-FIRST-ATTRIBUTE accepts a marker above the first attribute line', async () => {
    const source = fixtureClass(
      `    ${marker('CATEGORY-FIRST')}
    [Category("x")]
    [Test]
    public void category_first() { }`,
      `    ${marker('TEST-FIRST')}
    [Test]
    [Category("x")]
    public void test_first() { }`,
      `    ${marker('TWO-LINES')}
    [TestCase(1,
        TestName = "${tc('TWO-LINES')}: continued")]
    public void two_lines(int value) { }`,
    );
    const cases: Case[] = [['CATEGORY-FIRST', 'category_first'], ['TEST-FIRST', 'test_first'], ['TWO-LINES', 'two_lines']];
    expectClean(await traceSource(source, cases), cases);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-MARKER-MOVED
  it('WI-0388-10000000_TC-MARKER-MOVED reports a marker anywhere else', async () => {
    const source = fixtureClass(
      `    [Category("x")]
    ${marker('BETWEEN-ATTRIBUTES')}
    [Test]
    public void between_attributes() { }`,
      `    [Test]
    ${marker('BEFORE-DECLARATION')}
    public void before_declaration() { }`,
      `    ${marker('BLANK-LINE')}

    [Test]
    public void blank_line() { }`,
      marked('OTHER-METHOD', '[Test]', 'public void other()'),
      `    [Test]
    public void moved_from() { }`,
    );
    const cases: Case[] = [
      ['BETWEEN-ATTRIBUTES', 'between_attributes'], ['BEFORE-DECLARATION', 'before_declaration'],
      ['BLANK-LINE', 'blank_line'], ['OTHER-METHOD', 'moved_from'],
    ];
    const traced = await traceSource(source, cases);
    expect(traced.codes).toEqual(Object.fromEntries(cases.map(([name]) => [name, ['MARKER_NOT_ABOVE_TEST']])));
    expect(traced.code).toBe(1);
    expect(traced.gaps['BLANK-LINE']![0]!.message).toMatch(/\(its first attribute is on line \d+\)\.$/u);
    expect(traced.gaps['BLANK-LINE']![0]!.remediation).toContain('directly above the first attribute line of its selected test method');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-PROOF-CHECK
  it('WI-0388-10000000_TC-PROOF-CHECK leaves a recorded C# test not-run and starts no test command', async () => {
    const root = await emptyRepository();
    const cases: Case[] = [['EXAMPLE', 'test_example']];
    const all = records(cases, { context: { mergeTarget: { branch: 'master' }, branch: { name: BRANCH, created: true } } });
    const implementation = `.docs/work-items/${WI}/steps/${IMPLEMENTATION}-implementation.yaml`;
    await commit(root, Object.fromEntries(Object.entries(all).filter(([path]) => path !== implementation)));
    await git(root, ['checkout', '--quiet', '-b', BRANCH]);
    await commit(root, { [implementation]: all[implementation]!, [FILE]: fixtureClass(marked('EXAMPLE', '[Test]', 'public void test_example()')) });
    await git(root, ['checkout', '--quiet', 'master']);

    const runner = vi.fn(() => ({ command: process.execPath, args: ['-e', '0'] }));
    const report = await buildProofCheck(root, WI, { timeLimitMs: 20_000, runner });
    expect(report.testCases.map((testCase) => [testCase.result, testCase.reason])).toEqual([['not-run', `the selector "test_example" selects no test in ${FILE}`]]);
    expect(runner).not.toHaveBeenCalled();
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0388-10000000_TC-CSHARP-SYNTAX
  it('WI-0388-10000000_TC-CSHARP-SYNTAX reads ordinary C# written around a test method', async () => {
    const source = `\uFEFF#region tests
// it's a file with a byte-order mark and CRLF line ends
${fixtureClass(
    `    private readonly char quote = '"';
    private readonly string text = $"{Name("}")} {{ {DateTime.Now:o'} \\" [Test] public void in_interpolation() {{ }}";
    private readonly string raw = $$"""{{Name("a")}} " [Test] public void in_interpolated_raw() { } """;
    #if DEBUG // it's "open
    #endif`,
    marked('QUALIFIED', '[NUnit.Framework.TestAttribute]', 'public void qualified()'),
    marked('GLOBAL', '[global::Xunit.Fact]', 'internal static async System.Threading.Tasks.Task<(int, string)> tuple_result()'),
    marked('TUPLE', '[Test]', 'public (int Left, int Right) tuple()'),
    marked('GENERIC', '[TestCaseSource(typeof(Cases), nameof(Cases.All), new object[] { new[] { 1, 2 } })]', 'public void generic<TKey, TValue>(TKey key, TValue value) where TKey : notnull'),
    marked('JOINED', `[TestCase(TestName = "${tc('JOINED')}: " +
        "joined")]`, 'public void joined()'),
    marked('CONSTANT', '[TestCase(TestName = Names.Example)]', 'public void constant()'),
    `    ${marker('DIRECTIVE')}
    [Test]
#if NET8_0
    [Category("new")]
#endif
    public void directive() { }`,
    `    ${marker('PARAMETER')}
    public void not_a_test([Test] int value) { values[Test] = value; }`,
  )}#endregion
`.replaceAll('\n', '\r\n');
    const cases: Case[] = [
      ['QUALIFIED', 'qualified'], ['GLOBAL', 'tuple_result'], ['TUPLE', 'tuple'], ['GENERIC', 'generic'],
      ['JOINED', `${tc('JOINED')}: joined`], ['CONSTANT', 'constant'], ['DIRECTIVE', 'directive'], ['PARAMETER', 'not_a_test'],
    ];
    const traced = await traceSource(source, cases);
    expect(traced.codes).toEqual(Object.fromEntries(cases.map(([name]) => [name, name === 'PARAMETER' ? ['TEST_SELECTOR_UNMATCHED'] : []])));
    expect(traced.code).toBe(1);
  }, TIMEOUT);
});
