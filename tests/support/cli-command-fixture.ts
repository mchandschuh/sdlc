/**
 * WI-0060 characterization support: the CLI fixture repositories, the in-process runner, output normalization
 * and usage masking, repository snapshots, the row functions, and the assembled row table and literals captured
 * from the implementation base (CAPTURED_ROWS and PARSER_SNAPSHOT), which the registry of
 * tests/support/cli-command-fixtures/ reads from one contribution file per command (WI-0277). The help tests import the row table and the literals from here,
 * never from tests/cli-command-behavior.test.ts.
 *
 * This file and tests/cli-command-behavior.test.ts are proven on the implementation-base source with the same
 * bytes, so they import only modules that exist there and never run git against their own source tree.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import yargs from 'yargs/yargs';
import YAML from 'yaml';
import { main } from '../../src/cli/main.js';
import { discoverCommands } from '../../src/cli/command-discovery.js';
import { registerRoot } from '../../src/core/repository-bind.js';
import { bindingFromManifest, writeBinding, type BundleManifestFields } from '../../src/core/repository-binding.js';
import type { SdlcCommandModule } from '../../src/cli/command-types.js';
import { loadFixtureRegistry } from './cli-command-fixtures/registry.js';
import { makeTreeWritable, writeFixtureBundle } from './bundle-install.js';
import { defineReferencedTestCases } from './test-strategy-fixture.js';
import { storedWorkItemFixtures } from './work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);

/** The package root of the source under test, derived from this file's location. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The module URL that main() passes to command discovery. */
export const MAIN_MODULE_URL = new URL('../../src/cli/main.ts', import.meta.url).href;

/** The output entry that replaces every console call starting with `Usage: sdlc `. */
export const USAGE_PLACEHOLDER = '<usage>';
const USAGE_PREFIX = 'Usage: sdlc ';

/** Facade groups at the implementation base: modules that run no operation and only report usage when run bare. */
export const FACADE_GROUPS: readonly string[] = ['hook', 'hook precommit'];
/** Informational groups whose bare invocation changes from printing nothing to printing group help. */
export const INFORMATIONAL_GROUPS: readonly string[] = ['bundle', 'config', 'guidelines', 'task', 'work-item', 'ref', 'repository', 'question', 'release'];

const WORK_ITEM_SCHEMA = 'https://schemas.handschuh.dev/sdlc/work-item/v3';
const TASK_ENVELOPE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/task-envelope/v1';

/** The origin options `work-item new` requires without --file (WI-0150). */
const REQUEST_ORIGIN = ['--authored-by', 'cli-command-fixture', '--from-repository', 'fixture-repository'] as const;
/**
 * A valid repository guidelines document (WI-0263), the fixture file `guidelines.md` that the `guidelines validate`
 * rows read with --file. It is never committed as .docs/repository-guidelines.md, so the bare command finds no file
 * on master.
 */
const GUIDELINES_FIXTURE = [
  '---', 'version: 1', 'updated: 2026-01-02', 'owner: Fixture Owner', '---', '',
  '# Fixture: guidelines', '',
  '## Vision', '', '### Now', '', 'A fixture repository.', '', '### Direction', '', 'Staying a fixture.', '',
  '## Scope', '', '- SCOPE-1: Commands of the fixture.', '',
  '## Bounds', '', '- BOUND-1: Anything outside the fixture.', '',
  '## Constraints', '', '- CONSTRAINT-1: Tests never use the network.', '',
  '## Roadmap', '', '### Now', '', '- ROADMAP-1: Keep the fixture valid.', '', '### Next', '', '### Later', '', '### Not planned', '',
  '## Change log', '', '- v1 (2026-01-02): First version.', '',
].join('\n');

/** The WI-0902 test-strategy record that defineReferencedTestCases() adds. */
export const WI_0902_TEST_STRATEGY = 'WI-0902-05000000';
/** The test case added to the WI-0902 test-strategy record for FIX-STAGED-MARKER; its id names that record. */
export const WI_0902_TEST_CASE = 'WI-0902-05000000_TC-FIXTURE-MARKER';

/** The repository.root recorded in the fixture work items: a constant, so copies of a fixture write identical bytes. */
const FIXTURE_REPOSITORY_ROOT = '/sdlc-fixture/repo';

/** The task types of the inline WI-0903 records and their task identifiers. */
export const WI_0903_TASKS: Readonly<Record<string, string>> = {
  decomposition: 'WI-0903-10000000',
  research: 'WI-0903-20000000',
  decision: 'WI-0903-30000000',
  design: 'WI-0903-40000000',
  implementation: 'WI-0903-50000000',
  validation: 'WI-0903-60000000',
  review: 'WI-0903-70000000',
  delivery: 'WI-0903-80000000',
  rework: 'WI-0903-90000000',
};

/** A marker line, built from parts so this file never contains one. */
export function markerLine(testCaseId: string): string {
  return `// ${'SDLC-TEST'}-CASE: ${testCaseId}`;
}

export interface CliFixture {
  /** The realpath-resolved temporary parent directory that holds `repo` and `home`. */
  readonly parent: string;
  /** The working directory of every row: a Git repository, or a plain directory for the non-Git fixture. */
  readonly root: string;
  /** The temporary HOME and XDG_CONFIG_HOME. */
  readonly home: string;
  /** The PATH of the rows that run in this fixture, when it is not the PATH of the test process (FIX-INSTALLED). */
  readonly path?: string;
}

/** Run git with the fixture environment (temporary HOME, no system or global configuration). */
export async function fixtureGit(fixture: CliFixture, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...isolationEnvironment(fixture) };
  for (const name of REMOVED_ENVIRONMENT) delete env[name];
  const result = await execFileAsync('git', ['-C', fixture.root, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  return result.stdout;
}

const REMOVED_ENVIRONMENT = ['SDLC_CONFIG', 'SDLC_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX'] as const;

function isolationEnvironment(fixture: CliFixture): Record<string, string> {
  return {
    HOME: fixture.home,
    XDG_CONFIG_HOME: fixture.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(fixture.home, '.gitconfig'),
    ...(fixture.path === undefined ? {} : { PATH: fixture.path }),
  };
}

async function writeText(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/**
 * The inline WI-0903 task records, one per task type, with one item at every path that the former collection-list
 * definitions of that task type indexed. They are literal, with the bytes the record generator of the earlier
 * implementation bases wrote, because src/core/collection-list.ts that generated them is gone (WI-0050).
 */
const WI_0903_RECORDS: Readonly<Record<string, Record<string, unknown>>> = {
  decomposition: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-10000000","orderKey":"10000000","parentTaskUid":null,"taskType":"decomposition","processingStatus":"unprocessed","title":"Fixture decomposition task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-decomposition/v1","intent":{"range":{"subranges":[{"name":"subrange-001","description":"Fixture subrange item."}]}},"result":{"tasks":[{"ref":"child-001","taskType":"Fixture child item."}]}}},
  research: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-20000000","orderKey":"20000000","parentTaskUid":null,"taskType":"research","processingStatus":"unprocessed","title":"Fixture research task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-research/v1","intent":{"questions":[{"id":"question-001","question":"Fixture question item."}],"sources":[{"id":"source-001","sourceType":"source title","purpose":"Fixture source item."}]},"result":{"findings":[{"id":"finding-001","statement":"Fixture finding item."}],"unresolvedQuestions":[{"id":"unresolved-question-001","question":"Fixture unresolved-question item."}],"recommendations":[{"id":"recommendation-001","recommendation":"Fixture recommendation item."}]}}},
  decision: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-30000000","orderKey":"30000000","parentTaskUid":null,"taskType":"decision","processingStatus":"unprocessed","title":"Fixture decision task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-decision/v1","intent":{"alternatives":[{"id":"alternative-001","description":"Fixture alternative item."}],"criteria":[{"id":"criterion-001","description":"Fixture criterion item."}],"assumptions":[{"id":"assumption-001","statement":"Fixture assumption item."}]},"result":{"consequences":{"risks":[{"id":"risk-001","description":"Fixture risk item."}]}}}},
  design: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-40000000","orderKey":"40000000","parentTaskUid":null,"taskType":"design","processingStatus":"unprocessed","title":"Fixture design task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-design/v1","intent":{"considerations":[{"id":"consideration-001","statement":"Fixture consideration item."}],"activities":[{"id":"activity-001","summary":"Fixture activity item."}]},"result":{"elements":[{"id":"element-001","description":"Fixture element item."}],"relations":[{"id":"relation-001","description":"Fixture relation item."}],"views":[{"id":"view-001","name":"view title","description":"Fixture view item."}],"artifacts":[{"id":"artifact-001","name":"artifact title","description":"Fixture artifact item."}],"outcomes":[{"id":"outcome-001","statement":"Fixture outcome item."}],"verificationObligations":[{"id":"verification-obligation-001","description":"Fixture verification-obligation item."}]}}},
  implementation: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-50000000","orderKey":"50000000","parentTaskUid":null,"taskType":"implementation","processingStatus":"unprocessed","title":"Fixture implementation task","dependsOn":["WI-0903-40000000"],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-implementation/v1","intent":{"inputs":[{"id":"input-001","purpose":"Fixture input item."}],"objectives":[{"id":"objective-001","statement":"Fixture objective item."}]},"result":{"implementation":{"changes":[{"id":"change-001","summary":"Fixture change item."}],"testImplementations":[{"testCaseRef":"test-implementation-001","selector":"Fixture test-implementation item."}]},"verification":{"tests":[{"id":"verification-test-001","result":"Fixture verification-test item."}]}}},"governance":{"validationProcedures":[{"id":"VP-001","name":"fixture procedure","expected":{"result":"Fixture procedure passes."}}]}},
  validation: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-60000000","orderKey":"60000000","parentTaskUid":null,"taskType":"validation","processingStatus":"unprocessed","title":"Fixture validation task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-validation/v1","intent":{"inputs":[{"id":"input-001","purpose":"Fixture input item."}],"targets":[{"id":"target-001","purpose":"Fixture target item."}],"procedures":[{"id":"procedure-001","description":"Fixture procedure item."}]},"result":{"executions":[{"id":"execution-001","observed":{"summary":"Fixture execution item."}}],"findings":[{"code":"finding-001","message":"Fixture finding item."}]}}},
  review: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-70000000","orderKey":"70000000","parentTaskUid":null,"taskType":"review","processingStatus":"unprocessed","title":"Fixture review task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-review/v1","intent":{"criteria":[{"id":"criterion-001","statement":"Fixture criterion item."}],"evidenceRequirements":[{"id":"evidence-requirement-001","purpose":"Fixture evidence-requirement item."}]},"result":{"criteriaEvaluations":[{"criterionRef":"criterion-evaluation-001","summary":"Fixture criterion-evaluation item."}],"evidence":[{"id":"evidence-001","claim":"Fixture evidence item."}]}}},
  delivery: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-80000000","orderKey":"80000000","parentTaskUid":null,"taskType":"delivery","processingStatus":"unprocessed","title":"Fixture delivery task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-delivery/v1","intent":{"objectives":[{"id":"objective-001","statement":"Fixture objective item."}],"acceptanceCriteria":[{"id":"acceptance-criterion-001","description":"Fixture acceptance-criterion item."}],"inputs":[{"id":"input-001","purpose":"Fixture input item."}],"artifacts":[{"id":"artifact-001","kind":"artifact title","purpose":"Fixture artifact item."}],"procedures":[{"id":"procedure-001","description":"Fixture procedure item."}]},"result":{"evidence":[{"id":"evidence-001","claim":"Fixture evidence item."}],"artifacts":[{"id":"artifact-001","kind":"artifact title","purpose":"Fixture artifact item."}],"executions":[{"id":"execution-001","result":{"summary":"Fixture execution item."}}]}}},
  rework: {"schema":"https://schemas.handschuh.dev/sdlc/task-envelope/v1","workItemId":"WI-0903","taskUid":"WI-0903-90000000","orderKey":"90000000","parentTaskUid":null,"taskType":"rework","processingStatus":"unprocessed","title":"Fixture rework task","dependsOn":[],"task":{"status":"planned","taskSchema":"https://schemas.handschuh.dev/sdlc/task-rework/v1","intent":{},"result":{"corrections":[{"id":"correction-001","summary":"Fixture correction item."}]}}},
};

async function writeWorkItemFromTemplate(root: string, workItemId: string, branch: string): Promise<void> {
  const template = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete template.dependsOn;
  template.workItemId = workItemId;
  template.status = 'planned';
  template.title = `Fixture ${workItemId}`;
  template.repository = { root: FIXTURE_REPOSITORY_ROOT, authority: 'local' };
  template.context.mergeTarget = { branch: 'master' };
  template.context.branch = { name: branch, created: false, rationale: 'Fixture context branch.' };
  template.stepsPath = `.docs/work-items/${workItemId}/steps/`;
  await writeText(join(root, '.docs', 'work-items', workItemId, 'work-item.json'), `${JSON.stringify(template, null, 2)}\n`);
}

/** Copy the stored WI-0032 fixture as WI-0902, renaming every identifier and branch, and add its test strategy. */
async function writeWi0902(root: string): Promise<void> {
  const source = join(storedWorkItemFixtures, 'WI-0032');
  const destination = join(root, '.docs', 'work-items', 'WI-0902');
  const rename = (text: string): string => text.replaceAll('WI-0032', 'WI-0902');
  const workItem = JSON.parse(rename(await readFile(join(source, 'work-item.json'), 'utf8'))) as Record<string, any>;
  workItem.repository = { root: FIXTURE_REPOSITORY_ROOT, authority: 'local' };
  workItem.context.mergeTarget = { branch: 'master' };
  await writeText(join(destination, 'work-item.json'), `${JSON.stringify(workItem, null, 2)}\n`);
  for (const name of (await readdir(join(source, 'steps'))).sort()) {
    await writeText(join(destination, 'steps', rename(name)), rename(await readFile(join(source, 'steps', name), 'utf8')));
  }
  await defineReferencedTestCases(root, 'WI-0902');
  // A staged marker is correlated with the test-strategy record its id names, so FIX-STAGED-MARKER needs a case
  // whose id starts with the WI-0902 test-strategy identifier.
  const strategyPath = join(destination, 'steps', `${WI_0902_TEST_STRATEGY}-test-strategy.yaml`);
  const strategy = YAML.parse(await readFile(strategyPath, 'utf8')) as { task: { result: Record<string, any> } };
  const result = strategy.task.result;
  result.testCases.push({ ...structuredClone(result.testCases[0]), id: WI_0902_TEST_CASE, title: `Fixture definition for ${WI_0902_TEST_CASE}` });
  result.coverage[0].testCaseRefs = [...result.coverage[0].testCaseRefs, WI_0902_TEST_CASE];
  result.minimumRequiredTestCaseRefs = [...result.minimumRequiredTestCaseRefs, WI_0902_TEST_CASE];
  await writeFile(strategyPath, YAML.stringify(strategy));
}

async function temporaryParent(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

/**
 * FIX-CLI-REPO: a clean main checkout on master with everything committed. WI-0901 is a startable planned work
 * item, WI-0902 carries implementation, validation, delivery, and test-strategy records, WI-0903 carries one
 * inline record per task type (WI_0903_RECORDS), WI-0904 is request-only, and notes.txt and request.md, a
 * front-matter request document for `work-item new --file`, are tracked.
 */
export async function createCliRepository(prefix = 'sdlc-wi0060-cli-'): Promise<CliFixture> {
  const parent = await temporaryParent(prefix);
  const fixture: CliFixture = { parent, root: join(parent, 'repo'), home: join(parent, 'home') };
  await mkdir(fixture.root, { recursive: true });
  await mkdir(fixture.home, { recursive: true });
  await writeFile(join(fixture.home, '.gitconfig'), '');
  await fixtureGit(fixture, ['init', '--quiet', '--initial-branch=master']);
  await fixtureGit(fixture, ['config', 'user.name', 'WI-0060 characterization']);
  await fixtureGit(fixture, ['config', 'user.email', 'wi0060-characterization@example.invalid']);
  await fixtureGit(fixture, ['config', 'commit.gpgsign', 'false']);
  await writeText(join(fixture.root, 'notes.txt'), 'Fixture notes.\n');
  await writeText(join(fixture.root, 'request.md'), '---\ntitle: File fixture request\npriority: high\nauthoredBy: cli-command-fixture\nfromRepository: fixture-repository\n---\n\nA request read from a file.\n');
  await writeText(join(fixture.root, 'guidelines.md'), GUIDELINES_FIXTURE);
  await writeWorkItemFromTemplate(fixture.root, 'WI-0901', 'WI-0901-fixture');
  await writeWi0902(fixture.root);
  await writeWorkItemFromTemplate(fixture.root, 'WI-0903', 'WI-0903-fixture');
  for (const taskType of Object.keys(WI_0903_TASKS)) {
    const record = WI_0903_RECORDS[taskType]!;
    await writeText(join(fixture.root, '.docs', 'work-items', 'WI-0903', 'steps', `${record.taskUid as string}-${taskType}.yaml`), YAML.stringify(record));
  }
  await writeText(join(fixture.root, '.docs', 'work-items', 'WI-0904', 'work-item-request.md'), '# Request-only fixture\n\nA request that has not been qualified.\n');
  await fixtureGit(fixture, ['add', '--', '.']);
  await fixtureGit(fixture, ['commit', '--quiet', '-m', 'fixture']);
  return fixture;
}

/** A fresh copy of a clean fixture, with its own parent directory and HOME. */
export async function copyCliRepository(fixture: CliFixture, prefix = 'sdlc-wi0060-copy-'): Promise<CliFixture> {
  const parent = await temporaryParent(prefix);
  const copy: CliFixture = { parent, root: join(parent, 'repo'), home: join(parent, 'home') };
  await cp(fixture.root, copy.root, { recursive: true });
  await mkdir(copy.home, { recursive: true });
  await writeFile(join(copy.home, '.gitconfig'), '');
  await fixtureGit(copy, ['update-index', '--refresh', '-q']).catch(() => '');
  return copy;
}

/** FIX-STAGED-MARKER: a copy with one staged marker line naming `testCaseId` (a WI-0902 case by default). */
export async function createStagedMarkerRepository(fixture: CliFixture, testCaseId = WI_0902_TEST_CASE): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0060-staged-');
  await writeText(join(copy.root, 'tests', 'example.test.ts'), `${markerLine(testCaseId)}\nexport {};\n`);
  await fixtureGit(copy, ['add', '--', 'tests/example.test.ts']);
  return copy;
}

/** The work item of FIX-TRACED: one acceptance criterion covered by one operational test case with a passed execution. */
export const TRACED_WORK_ITEM = 'WI-0905';

/**
 * FIX-TRACED (added in rework round 3 for `work-item trace`, which exits 0 only for a work item without trace gaps):
 * a copy with WI-0905 committed, a work item whose one acceptance criterion is covered by one operational test case
 * that an implementation record shows as executed and passed. Nothing else in the copy changes.
 */
export async function createTracedRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0060-traced-');
  const id = TRACED_WORK_ITEM;
  const criterion = `${id}_REQ_001_AC_001`;
  const strategy = `${id}-10000000`;
  const testCase = `${strategy}_TC-TRACED`;
  const directory = join(copy.root, '.docs', 'work-items', id);
  const envelope = (taskUid: string, taskType: string, status: string, intent: Record<string, unknown>, result: Record<string, unknown>): Record<string, unknown> => ({
    schema: TASK_ENVELOPE_SCHEMA, workItemId: id, taskUid, orderKey: taskUid.slice(id.length + 1), parentTaskUid: null, taskType,
    processingStatus: 'unprocessed', title: `Fixture ${taskType} task`, objective: `Fixture ${taskType} objective.`,
    references: { required: [], informational: [] }, dependsOn: [], governance: { ownedPaths: ['tests/'] },
    task: {
      status, taskSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`,
      intentSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1#/properties/intent`,
      resultSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1#/properties/result`, intent, result,
    },
  });
  await writeText(join(directory, 'work-item.json'), `${JSON.stringify({
    schema: WORK_ITEM_SCHEMA, workItemId: id, status: 'planned', title: `Fixture ${id}`, objective: 'Fixture objective.', stepsPath: `.docs/work-items/${id}/steps/`,
    requirements: { items: [{ id: `${id}_REQ_001`, name: 'traced', description: 'Traced requirement.', reason: 'Fixture.', acceptanceCriteria: [{ id: criterion, description: 'Traced criterion.' }] }] },
  }, null, 2)}\n`);
  await writeText(join(directory, 'steps', `${strategy}-test-strategy.yaml`), YAML.stringify(envelope(strategy, 'test-strategy', 'defined', {
    summary: 'Fixture strategy.',
    inputs: [{ id: 'INPUT-AC-1', kind: 'acceptanceCriterion', ref: `${id}#work-item.json#acceptance-criterion/${criterion}`, purpose: 'Fixture input.', required: true }],
    requirements: [{ id: 'REQ-AC-1', kind: 'acceptanceCriterion', inputRefs: ['INPUT-AC-1'], statement: 'Fixture requirement.', required: true }],
  }, {
    status: 'defined',
    testCases: [{ id: testCase, title: `Fixture ${testCase}`, requirementLevel: 'required', procedure: { executionMode: 'operational', steps: ['Run the fixture.'] } }],
    coverage: [{ id: 'COV-001', requirementRefs: ['REQ-AC-1'], testCaseRefs: [testCase] }],
    minimumRequiredTestCaseRefs: [testCase],
  })));
  await writeText(join(directory, 'steps', `${id}-20000000-implementation.yaml`), YAML.stringify(envelope(`${id}-20000000`, 'implementation', 'implemented', { summary: 'Fixture implementation.' }, {
    status: 'implemented',
    verification: { status: 'passed', tests: [{ id: `${id}-20000000_EXEC-001`, type: 'operational', testCaseRefs: [`${strategy}#test-case/${testCase}`], command: 'fixture', status: 'passed', result: 'Passed.' }] },
  })));
  await fixtureGit(copy, ['add', '--', `.docs/work-items/${id}`]);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'traced fixture']);
  return copy;
}

/** The request-only work item of FIX-PRIORITIZED, whose front-matter request states a priority. */
export const PRIORITIZED_WORK_ITEM = 'WI-0906';

/**
 * FIX-PRIORITIZED (added by WI-0165 for `work-item update-priority`, which exits 0 only for a work item whose request
 * states a priority, and no FIX-CLI-REPO work item has one): a copy with WI-0906 committed, a request-only work item
 * whose front-matter request has the priority `medium`. Nothing else in the copy changes.
 */
export async function createPrioritizedRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0060-prioritized-');
  const path = join('.docs', 'work-items', PRIORITIZED_WORK_ITEM, 'work-item-request.md');
  await writeText(join(copy.root, path), '---\ntitle: Prioritized fixture\npriority: medium\n---\n\nA request that states its priority.\n');
  await fixtureGit(copy, ['add', '--', path]);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'prioritized fixture']);
  return copy;
}

/** The question ids of FIX-INBOX: two open, one answered, one resolved, and no withdrawn question. */
export const INBOX_QUESTIONS = ['HQ-0001', 'HQ-0002', 'HQ-0003', 'HQ-0004'] as const;

function inboxEntry(questionId: string, state: string, fields: { readonly priority: string; readonly workItemId: string | null; readonly agent: string; readonly stage: string; readonly round: number | null; readonly blocks: readonly string[]; readonly askedAt: string; readonly title: string }): Record<string, unknown> {
  const answer = { optionId: 'A', text: 'Go on.', action: { kind: 'continue' }, by: 'user', via: 'cli', answeredAt: '2026-11-29T03:00:00Z' };
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/human-question/v1',
    questionId,
    state,
    title: fields.title,
    text: `Text of ${questionId}.`,
    options: [
      { id: 'A', label: 'Go on', description: 'Let the work item continue.', action: { kind: 'continue' } },
      { id: 'B', label: 'Do it by hand', action: { kind: 'user' } },
    ],
    allowOther: true,
    otherAction: { kind: 'user' },
    recommendation: { optionId: 'A', reason: 'It is the smallest step.' },
    origin: { agent: fields.agent, stage: fields.stage, round: fields.round, workItemId: fields.workItemId, priority: fields.priority, askedAt: fields.askedAt },
    blocks: [...fields.blocks],
    answer: state === 'open' ? null : answer,
    resolution: state === 'resolved' ? { by: 'sdlc-claude-entry', at: '2026-11-29T04:00:00Z', outcome: 'Carried out.' } : null,
    withdrawal: null,
  };
}

/**
 * FIX-INBOX (added by WI-0205 for `question list` and `question show`, which read .docs/human-questions on master):
 * a copy with HQ-0001 and HQ-0002 open, HQ-0003 answered and HQ-0004 resolved, committed on master. Nothing else in
 * the copy changes.
 */
export async function createInboxRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0205-inbox-');
  const entries: Record<string, Record<string, unknown>> = {
    'HQ-0001': inboxEntry('HQ-0001', 'open', { priority: 'high', workItemId: 'WI-0901', agent: 'sdlc-claude-entry', stage: 'needs-user', round: 2, blocks: ['WI-0901', 'WI-0902'], askedAt: '2026-11-29T01:11:47Z', title: 'WI-0901: review round 2 still requests changes. Merge it as it is?' }),
    'HQ-0002': inboxEntry('HQ-0002', 'open', { priority: 'medium', workItemId: null, agent: 'sdlc-steward', stage: 'steward', round: null, blocks: [], askedAt: '2026-11-29T02:30:00Z', title: 'Idea: show the age of each open question?' }),
    'HQ-0003': inboxEntry('HQ-0003', 'answered', { priority: 'low', workItemId: 'WI-0902', agent: 'sdlc-planner', stage: 'plan', round: 1, blocks: ['WI-0902'], askedAt: '2026-11-29T00:30:00Z', title: 'WI-0902: which of two readings of the request is meant?' }),
    'HQ-0004': inboxEntry('HQ-0004', 'resolved', { priority: 'nit', workItemId: null, agent: 'sdlc-integrator', stage: 'dispatch', round: null, blocks: [], askedAt: '2026-11-28T23:00:00Z', title: 'Release the stale integrator lock?' }),
  };
  for (const [id, entry] of Object.entries(entries)) await writeText(join(copy.root, '.docs', 'human-questions', `${id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  await fixtureGit(copy, ['add', '--', '.docs/human-questions']);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'inbox fixture']);
  return copy;
}

/**
 * FIX-INBOX-LOCKED (added by WI-0206 for the exit status 2 of the `question` write commands): FIX-INBOX with the
 * orchestrator's main-checkout lock held by another holder, the `sdlc-main-checkout.lock` directory of the Git common
 * directory with an `owner.json` that names the holder, so a write command exits 2 and writes nothing.
 */
export async function createLockedInboxRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await createInboxRepository(fixture);
  const lock = join(copy.root, '.git', 'sdlc-main-checkout.lock');
  await mkdir(lock, { recursive: true });
  await writeText(join(lock, 'owner.json'), `${JSON.stringify({ owner: 'sdlc-fixture-holder', workItemId: 'WI-0901', at: '2026-11-29T05:00:00.000Z' }, null, 2)}\n`);
  return copy;
}

/**
 * FIX-GUIDELINES (added by WI-0264 for `guidelines show`, which exits 0 only for a repository whose master commit
 * holds `.docs/repository-guidelines.md`, and FIX-CLI-REPO commits none): a copy with the valid guidelines document
 * GUIDELINES_FIXTURE committed as that file on master. Nothing else in the copy changes.
 */
export async function createGuidelinesRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0264-guidelines-');
  await writeText(join(copy.root, '.docs', 'repository-guidelines.md'), GUIDELINES_FIXTURE);
  await fixtureGit(copy, ['add', '--', '.docs/repository-guidelines.md']);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'guidelines fixture']);
  return copy;
}

/**
 * FIX-BUNDLE (added by WI-0280 for `bundle install`, whose success row needs a bundle to install): a copy with a fixture
 * bundle in `<parent>/bundle-source`, written by tests/support/bundle-install.ts, which a row names as `../bundle-source`.
 * Nothing in the repository of the copy changes; the install writes under the HOME of the copy, which removeCliFixture
 * makes writable before it removes it.
 */
export async function createBundleRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0280-bundle-');
  await writeFixtureBundle(join(copy.parent, 'bundle-source'));
  return copy;
}

/** The bundle FIX-INSTALLED installs: version 0.1.0, variant `a` of tests/support/bundle-install.ts. */
export const INSTALLED_BUNDLE_ID = '0.1.0-a271d373b254';

/**
 * FIX-INSTALLED (added by WI-0287 for `bind`, `use` and `doctor`, whose success rows need an installed bundle and a
 * healthy installation): a copy whose HOME holds the fixture bundle `INSTALLED_BUNDLE_ID` installed by `bundle install`
 * with a source record, the four shim hooks, `<home>/.sdlc/bin/sdlc` first on the PATH of its rows, and the repository
 * bound to the bundle by a committed binding (with an https source URL) and the committed repository init script
 * `scripts/init.mjs` (WI-0299: the bytes of this checkout's `scripts/init-template.mjs`, executable) and registered, so `doctor`
 * reports every check ok. Nothing outside its parent directory is written; removeCliFixture makes the installed bundle writable before it removes it.
 */
export async function createInstalledRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0287-installed-');
  const sdlcHome = join(copy.home, '.sdlc');
  // Built for this home, so that `bundle pack` can make the installed bundle portable (WI-0355).
  const bundle = await writeFixtureBundle(join(copy.parent, 'bundle-source'), { home: sdlcHome });
  if (bundle.id !== INSTALLED_BUNDLE_ID) throw new Error(`the fixture bundle is ${bundle.id}, not ${INSTALLED_BUNDLE_ID}`);
  const installed: CliFixture = { ...copy, path: [join(sdlcHome, 'bin'), process.env.PATH ?? ''].filter(Boolean).join(delimiter) };
  const install = await runCli(installed, ['bundle', 'install', '--bundle', bundle.directory]);
  if (install.code !== 0) throw new Error(`bundle install failed: ${install.stderr.join(' ')}`);
  await writeText(join(sdlcHome, 'sources', `${bundle.id}.json`), `${JSON.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/bundle-source/v1',
    id: bundle.id,
    source: { name: 'sdlc', url: 'https://example.invalid/owner/sdlc.git', commit: '0123456789abcdef0123456789abcdef01234567', tree: '89abcdef0123456789abcdef0123456789abcdef', tag: null },
  }, null, 2)}\n`);
  await writeText(join(sdlcHome, 'bin', 'sdlc'), '#!/bin/sh\n');
  await chmod(join(sdlcHome, 'bin', 'sdlc'), 0o755);
  // The binding is committed with a constant repository id, so the output that names it is the same in every run.
  const repositoryId = '00112233445566778899aabbccddeeff';
  await writeBinding(copy.root, bindingFromManifest(bundle.manifest as unknown as BundleManifestFields, {
    repositoryId,
    source: { name: 'sdlc', url: 'https://example.invalid/owner/sdlc.git', commit: '0123456789abcdef0123456789abcdef01234567', tree: '89abcdef0123456789abcdef0123456789abcdef', tag: null },
  }));
  await writeText(join(copy.root, 'scripts', 'init.mjs'), await readFile(join(PACKAGE_ROOT, 'scripts', 'init-template.mjs'), 'utf8'));
  await chmod(join(copy.root, 'scripts', 'init.mjs'), 0o755);
  // WI-0331: a bind also commits the sourceable init script, so the bound fixture tracks it too.
  await writeText(join(copy.root, 'scripts', 'init.sh'), await readFile(join(PACKAGE_ROOT, 'scripts', 'init-sh-template.sh'), 'utf8'));
  await chmod(join(copy.root, 'scripts', 'init.sh'), 0o755);
  // A bind also commits the sdlc notice.
  await writeText(join(copy.root, '.sdlc', 'NOTICE.md'), await readFile(join(PACKAGE_ROOT, 'scripts', 'notice-template.md'), 'utf8'));
  await fixtureGit(copy, ['add', '--', '.sdlc/binding.json', '.sdlc/NOTICE.md']);
  await fixtureGit(copy, ['add', '--chmod=+x', '--', 'scripts/init.mjs', 'scripts/init.sh']);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'bind the fixture repository']);
  await registerRoot(repositoryId, copy.root, copy.home);
  for (const name of ['pre-commit', 'pre-push', 'post-merge', 'post-checkout']) {
    const block = ['# >>> sdlc managed hook >>>', `"\${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs" hook ${name} "$@"`, '# <<< sdlc managed hook <<<', ''].join('\n');
    await writeText(join(copy.root, '.git', 'hooks', name), `#!/bin/sh\n${block}`);
    await chmod(join(copy.root, '.git', 'hooks', name), 0o755);
  }
  return installed;
}

/** The active work item of FIX-ABANDONABLE, with its context branch and worktree. */
export const ABANDONABLE_WORK_ITEM = 'WI-0907';

/**
 * FIX-ABANDONABLE (added by WI-0135 for `work-item abandon`, which exits 0 only for an active work item, and no
 * FIX-CLI-REPO work item is active): a copy with WI-0907 committed as an active work item, its context branch
 * WI-0907-fixture at that commit, and a worktree with the branch checked out at `<root>-WI-0907-fixture`, the path
 * `work-item start` would use. Nothing else in the copy changes; removeCliFixture removes the worktree.
 */
export async function createAbandonableRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0060-abandonable-');
  const id = ABANDONABLE_WORK_ITEM;
  const branch = `${id}-fixture`;
  const path = join('.docs', 'work-items', id, 'work-item.json');
  await writeWorkItemFromTemplate(copy.root, id, branch);
  const record = JSON.parse(await readFile(join(copy.root, path), 'utf8')) as Record<string, any>;
  record.status = 'active';
  record.context.branch.created = true;
  await writeFile(join(copy.root, path), `${JSON.stringify(record, null, 2)}\n`);
  await fixtureGit(copy, ['add', '--', path]);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'abandonable fixture']);
  await fixtureGit(copy, ['branch', branch]);
  await fixtureGit(copy, ['worktree', 'add', '--quiet', `${copy.root}-${branch}`, branch]);
  return copy;
}

/** The completed work item of FIX-RELEASE. */
export const RELEASED_WORK_ITEM = 'WI-0908';

/**
 * FIX-RELEASE (added by WI-0216 for `release check`, which exits 0 only for a repository with a release baseline and a
 * completed work item with an impact, and FIX-CLI-REPO has no tag): a copy with the annotated tag `0.1.0` at its master
 * tip and WI-0908, a completed work item with impact `minor`, committed after it. Nothing else in the copy changes.
 */
export async function createReleaseRepository(fixture: CliFixture): Promise<CliFixture> {
  const copy = await copyCliRepository(fixture, 'sdlc-wi0216-release-');
  await fixtureGit(copy, ['tag', '-a', '-m', '0.1.0', '0.1.0']);
  const id = RELEASED_WORK_ITEM;
  const path = join('.docs', 'work-items', id, 'work-item.json');
  await writeWorkItemFromTemplate(copy.root, id, `${id}-fixture`);
  const record = JSON.parse(await readFile(join(copy.root, path), 'utf8')) as Record<string, any>;
  record.status = 'complete';
  record.versionSuggestion = { impact: 'minor', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' };
  await writeFile(join(copy.root, path), `${JSON.stringify(record, null, 2)}\n`);
  await fixtureGit(copy, ['add', '--', path]);
  await fixtureGit(copy, ['commit', '--quiet', '-m', 'release fixture']);
  return copy;
}

/** Remove a fixture, including any worktree a row created. */
export async function removeCliFixture(fixture: CliFixture | undefined): Promise<void> {
  if (!fixture) return;
  const worktrees = await fixtureGit(fixture, ['worktree', 'list', '--porcelain']).catch(() => '');
  for (const line of worktrees.split('\n')) {
    const path = line.startsWith('worktree ') ? line.slice('worktree '.length) : '';
    if (path && path !== fixture.root) await fixtureGit(fixture, ['worktree', 'remove', '--force', path]).catch(() => '');
  }
  // An installed bundle is read-only, and its directory cannot be removed until it is writable.
  await makeTreeWritable(join(fixture.home, '.sdlc'));
  await rm(fixture.parent, { recursive: true, force: true });
  lastSnapshots.delete(fixture.root);
}

export interface CliRun {
  readonly code: number;
  /** One entry per console.log call (values joined with a space). */
  readonly stdout: readonly string[];
  /** One entry per console.error call (values joined with a space). */
  readonly stderr: readonly string[];
}

/**
 * Run main() in-process with the working directory and environment of `fixture`, capturing one entry per console
 * call. HOME and XDG_CONFIG_HOME point at the fixture HOME, Git ignores system and global configuration, and
 * SDLC_CONFIG is unset; everything is restored afterwards. `extraEnvironment` adds variables such as COLUMNS.
 */
export async function runCli(fixture: CliFixture, args: readonly string[], extraEnvironment: Readonly<Record<string, string | undefined>> = {}): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const environment: Record<string, string | undefined> = { ...isolationEnvironment(fixture), ...extraEnvironment };
  const saved = new Map<string, string | undefined>();
  for (const name of [...REMOVED_ENVIRONMENT, ...Object.keys(environment)]) saved.set(name, process.env[name]);
  const originalLog = console.log;
  const originalError = console.error;
  const originalCwd = process.cwd();
  try {
    for (const name of REMOVED_ENVIRONMENT) delete process.env[name];
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.chdir(fixture.root);
    console.log = (...values: unknown[]) => { stdout.push(values.map(String).join(' ')); };
    console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(' ')); };
    const code = await main([...args]);
    return { code, stdout, stderr };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalCwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const TEMPORARY_DIRECTORY = new RegExp(`${tmpdir().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}/[A-Za-z0-9._-]+/`, 'gu');

/** Replace the fixture, package, and other temporary paths, commit and object ids, and timestamps with stable tokens. */
export function normalizeOutput(text: string, fixture: CliFixture): string {
  return text
    .replaceAll(fixture.root, '<root>')
    .replaceAll(fixture.home, '<home>')
    .replaceAll(fixture.parent, '<parent>')
    .replaceAll(PACKAGE_ROOT, '<package>')
    .replace(TEMPORARY_DIRECTORY, '<tmp>/')
    .replace(/\b[0-9a-f]{40}\b/gu, '<oid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/gu, '<timestamp>');
}

/** Normalize every entry and replace each entry that starts with `Usage: sdlc ` by one placeholder. */
export function maskEntries(entries: readonly string[], fixture: CliFixture): string[] {
  return entries.map((entry) => entry.startsWith(USAGE_PREFIX) ? USAGE_PLACEHOLDER : normalizeOutput(entry, fixture));
}

async function fileHashes(root: string, directory = root): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git' && directory === root) continue;
      Object.assign(hashes, await fileHashes(root, path));
    } else if (entry.isFile()) {
      hashes[relative(root, path).split('\\').join('/')] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  }
  return hashes;
}

export interface RepositorySnapshot {
  readonly head: string;
  readonly refs: string;
  readonly status: string;
  readonly index: string;
  readonly commits: string;
  readonly files: Readonly<Record<string, string>>;
}

/** The last snapshot of each fixture root, with the fingerprint its repository had when the snapshot was complete. */
const lastSnapshots = new Map<string, { readonly fingerprint: string; readonly snapshot: RepositorySnapshot }>();

/**
 * The identity of every path below `root`, `.git` included: type, mode, inode, size, and the nanosecond modification and
 * change times. The change time is set by the kernel on every write, rename, link and chmod and cannot be set back, so
 * equal fingerprints mean that nothing in the repository was touched.
 */
function repositoryFingerprint(root: string): string {
  const entries: string[] = [];
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stats = lstatSync(path, { bigint: true });
      entries.push(`${path}\0${stats.mode}\0${stats.ino}\0${stats.size}\0${stats.mtimeNs}\0${stats.ctimeNs}`);
      if (stats.isDirectory()) visit(path);
    }
  };
  visit(root);
  return entries.join('\n');
}

/** The snapshot of a fixture. An untouched repository has the snapshot it had, so its five Git processes are not run again. */
export async function repositorySnapshot(fixture: CliFixture): Promise<RepositorySnapshot> {
  // A linked worktree keeps its refs and index outside its root, where the fingerprint does not see them.
  if (!(lstatSync(join(fixture.root, '.git'), { throwIfNoEntry: false })?.isDirectory() ?? false)) return takeRepositorySnapshot(fixture);
  const last = lastSnapshots.get(fixture.root);
  if (last !== undefined && last.fingerprint === repositoryFingerprint(fixture.root)) return last.snapshot;
  const snapshot = await takeRepositorySnapshot(fixture);
  // Taken after the Git processes, because `git status` may refresh the index file.
  lastSnapshots.set(fixture.root, { fingerprint: repositoryFingerprint(fixture.root), snapshot });
  return snapshot;
}

/** Refs, HEAD, status including ignored files, the index, every commit subject, and every file hash outside .git. */
async function takeRepositorySnapshot(fixture: CliFixture): Promise<RepositorySnapshot> {
  return {
    head: (await fixtureGit(fixture, ['symbolic-ref', '-q', 'HEAD']).catch(() => 'detached')).trim(),
    refs: await fixtureGit(fixture, ['for-each-ref', '--format=%(refname) %(objectname)']),
    status: await fixtureGit(fixture, ['status', '--porcelain', '--ignored', '--untracked-files=all']),
    index: await fixtureGit(fixture, ['ls-files', '--stage']),
    commits: await fixtureGit(fixture, ['log', '--all', '--format=%H %s']),
    files: await fileHashes(fixture.root),
  };
}

export interface RepositoryEffects {
  readonly head: string | null;
  readonly refs: readonly string[];
  readonly status: readonly string[];
  readonly commits: readonly string[];
  readonly files: Readonly<Record<string, string>>;
}

/** The normalized difference between two snapshots of one fixture. */
export function repositoryEffects(before: RepositorySnapshot, after: RepositorySnapshot, fixture: CliFixture): RepositoryEffects {
  const lines = (text: string): string[] => text.split('\n').filter((line) => line.length > 0);
  const refMap = (text: string): Map<string, string> => new Map(lines(text).map((line) => line.split(' ') as [string, string]));
  const beforeRefs = refMap(before.refs);
  const afterRefs = refMap(after.refs);
  const refs = [...new Set([...beforeRefs.keys(), ...afterRefs.keys()])].sort()
    .filter((name) => beforeRefs.get(name) !== afterRefs.get(name))
    .map((name) => `${name} ${!beforeRefs.has(name) ? 'added' : !afterRefs.has(name) ? 'removed' : 'changed'}`);
  const beforeCommits = new Set(lines(before.commits));
  const files: Record<string, string> = {};
  for (const path of [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort()) {
    if (before.files[path] !== after.files[path]) files[path] = after.files[path] === undefined ? 'deleted' : 'written';
  }
  return {
    head: after.head === before.head ? null : after.head,
    refs,
    status: lines(after.status).map((line) => normalizeOutput(line, fixture)),
    commits: lines(after.commits).filter((line) => !beforeCommits.has(line)).map((line) => line.slice(41)).sort(),
    files,
  };
}

/** The normalized content of the files a row wrote, so a mutating row's written bytes are characterized too. */
export async function writtenFileContents(effects: RepositoryEffects, fixture: CliFixture): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  for (const [path, change] of Object.entries(effects.files)) {
    if (change === 'written') contents[path] = createHash('sha256').update(normalizeOutput(await readFile(join(fixture.root, path), 'utf8'), fixture)).digest('hex');
  }
  return contents;
}

// ---------------------------------------------------------------------------------------------------------------
// Command paths

/** The discovered command modules of the source under test. */
export async function discoverCliModules(): Promise<readonly SdlcCommandModule[]> {
  return discoverCommands(MAIN_MODULE_URL, { schemaRegistryRoot: PACKAGE_ROOT });
}

/** Every expanded command path: each module other than a facade group (no module has a parameterized path). */
export function expandedCommandPaths(modules: readonly string[]): string[] {
  return modules.filter((module) => !FACADE_GROUPS.includes(module)).sort();
}

/** The module that handles an expanded command path. */
export function moduleOfPath(path: string, modules: readonly string[]): string | undefined {
  return modules.includes(path) ? path : undefined;
}

/**
 * Every group: each proper command-token prefix of a module path (positional tokens end the prefix), and every
 * facade group. A prefix that is itself a module with its own behavior (`work-item new`, the parent of
 * `work-item new edit`) is a command path, not a group.
 */
export function commandGroups(modules: readonly string[]): string[] {
  const groups = new Set<string>();
  for (const module of modules) {
    const tokens = module.split(' ');
    const end = tokens.findIndex((token) => token.startsWith('<') || token.startsWith('['));
    const literal = end === -1 ? tokens : tokens.slice(0, end);
    for (let length = 1; length < (end === -1 ? literal.length : literal.length + 1); length += 1) groups.add(literal.slice(0, length).join(' '));
  }
  for (const facade of FACADE_GROUPS) if (modules.includes(facade)) groups.add(facade);
  return [...groups].filter((group) => FACADE_GROUPS.includes(group) || !modules.includes(group)).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Row table

/** Which fixture a row runs in. `fresh` rows get a clean copy of FIX-CLI-REPO. */
export type RowFixture = 'cli' | 'fresh' | 'staged' | 'staged-undefined' | 'traced' | 'prioritized' | 'abandonable' | 'inbox' | 'inbox-locked' | 'guidelines' | 'bundle' | 'installed' | 'release';

export type RowKind =
  | 'success' | 'json' | 'missing' | 'invalid' | 'unknown' | 'bare'
  | 'help' | 'control' | 'version';

export interface CliRow {
  readonly id: string;
  /** The module that handles the row (the root and groups use their own name). */
  readonly module: string;
  /** The expanded path, group, or `root` the row addresses. */
  readonly path: string;
  readonly kind: RowKind;
  readonly args: readonly string[];
  readonly fixture: RowFixture;
  /** For `missing` rows: the option the row omits. */
  readonly omits?: string;
  /** For `missing` rows: the omission is under the condition of a conditionally required option. */
  readonly conditional?: boolean;
  /** For `help` rows: the help the invocation prints at the implementation base (a path, a group, or `root`). */
  readonly helpTarget?: string;
  /** The row may write to its fixture (it always runs in a fresh copy). */
  readonly mutating?: boolean;
}

export interface ModuleRowSpec {
  readonly kind: RowKind;
  readonly args: readonly string[];
  readonly fixture?: RowFixture;
  readonly omits?: string;
  readonly conditional?: boolean;
  readonly mutating?: boolean;
  readonly label?: string;
}

/**
 * The registry of the per-command contributions (WI-0277): the rows, captured literals and parser entries of every
 * command, read from the files of tests/support/cli-command-fixtures/. A new command adds a file there and edits
 * nothing in this file.
 */
const FIXTURE_REGISTRY = loadFixtureRegistry();

/** The hand-written rows of every module, keyed by module command; assembled from the contribution files. */
const MODULE_ROWS: Readonly<Record<string, readonly ModuleRowSpec[]>> = FIXTURE_REGISTRY.moduleRows;
function rowId(kind: RowKind, args: readonly string[], fixture: RowFixture, label?: string): string {
  return [kind, fixture === 'cli' || fixture === 'fresh' ? '' : `@${fixture}`, label ? `#${label}` : '', ':', args.length === 0 ? '(none)' : args.join(' ')]
    .filter((part) => part.length > 0).join(' ');
}

/** The characterization rows of every module the row table knows (TC-COMMAND-CHARACTERIZATION). */
export function characterizationRows(): CliRow[] {
  const rows: CliRow[] = [];
  for (const [module, specs] of Object.entries(MODULE_ROWS)) {
    for (const spec of specs) {
      const args = [...module.split(' '), ...spec.args];
      const fixture = spec.fixture ?? 'cli';
      rows.push({
        id: rowId(spec.kind, args, fixture, spec.label),
        module,
        path: module,
        kind: spec.kind,
        args,
        fixture,
        ...(spec.omits ? { omits: spec.omits } : {}),
        ...(spec.conditional ? { conditional: true } : {}),
        ...(spec.mutating ? { mutating: true } : {}),
      });
    }
  }
  return rows;
}

/** The valid options of a path: the arguments after the path in its first success row. */
function validOptions(path: string, rows: readonly CliRow[]): { readonly args: readonly string[]; readonly fixture: RowFixture } {
  const row = rows.find((candidate) => candidate.path === path && candidate.kind === 'success' && candidate.fixture !== 'staged');
  if (!row) return { args: [], fixture: 'cli' };
  return { args: row.args.slice(path.split(' ').length), fixture: row.fixture };
}

/**
 * The help-trigger matrix (TC-HELP-TRIGGER-MATRIX): help rows for every expanded path, the root, and every group,
 * plus the non-help controls.
 */
export function helpTriggerRows(modules: readonly string[]): CliRow[] {
  const rows: CliRow[] = [];
  const characterization = characterizationRows();
  const add = (row: Omit<CliRow, 'id'> & { readonly label?: string }): void => {
    const { label, ...rest } = row;
    rows.push({ id: rowId(rest.kind, rest.args, rest.fixture, label), ...rest });
  };
  for (const path of expandedCommandPaths(modules)) {
    const module = moduleOfPath(path, modules)!;
    const tokens = path.split(' ');
    const valid = validOptions(path, characterization);
    add({ module, path, kind: 'help', args: [...tokens, '--help'], fixture: 'cli', helpTarget: path });
    add({ module, path, kind: 'help', args: [...tokens, '-h'], fixture: 'cli', helpTarget: path });
    add({ module, path, kind: 'help', args: [...tokens, ...valid.args, '--help'], fixture: valid.fixture, helpTarget: path, label: 'valid-options' });
    add({ module, path, kind: 'help', args: [...tokens, '--bogus', '--help'], fixture: 'cli', helpTarget: path });
    add({ module, path, kind: 'control', args: [...tokens, '--bogus'], fixture: 'cli' });
  }
  for (const args of [[], ['-h'], ['--help'], ['help']]) add({ module: 'root', path: 'root', kind: 'help', args, fixture: 'cli', helpTarget: 'root' });
  add({ module: 'root', path: 'root', kind: 'control', args: ['--bogus'], fixture: 'cli' });
  for (const group of commandGroups(modules)) {
    const tokens = group.split(' ');
    for (const args of [[...tokens, '--help'], [...tokens, '-h'], [...tokens, 'help'], ['--help', ...tokens]]) {
      add({ module: group, path: group, kind: 'help', args, fixture: 'cli', helpTarget: group });
    }
    add({ module: group, path: group, kind: 'control', args: [...tokens, '--bogus'], fixture: 'cli' });
    add({ module: group, path: group, kind: 'control', args: [...tokens, 'bogus'], fixture: 'cli' });
  }
  add({ module: 'stat', path: 'stat', kind: 'control', args: ['stat', '--', '--help'], fixture: 'cli' });
  return rows;
}

/**
 * The `help` token after a command path (TC-HELP-TOKEN-AFTER-PATH, added during implementation): at the
 * implementation base `<path> help` prints the help of that path with exit 0, exactly like `<path> --help`.
 */
export function helpTokenRows(modules: readonly string[]): CliRow[] {
  return expandedCommandPaths(modules).map((path) => {
    const args = [...path.split(' '), 'help'];
    return { id: rowId('help', args, 'cli', 'token'), module: moduleOfPath(path, modules)!, path, kind: 'help' as const, args, fixture: 'cli' as const, helpTarget: path };
  });
}

/** `--version` and `-v` alone, after every group, and after every expanded path (TC-VERSION-UNCHANGED). */
export function versionRows(modules: readonly string[]): CliRow[] {
  const rows: CliRow[] = [];
  const targets: Array<readonly [string, string, readonly string[]]> = [
    ['root', 'root', []],
    ...commandGroups(modules).map((group) => [group, group, group.split(' ')] as const),
    ...expandedCommandPaths(modules).map((path) => [moduleOfPath(path, modules)!, path, path.split(' ')] as const),
  ];
  for (const [module, path, tokens] of targets) {
    for (const flag of ['--version', '-v']) {
      const args = [...tokens, flag];
      rows.push({ id: rowId('version', args, 'cli'), module, path, kind: 'version', args, fixture: 'cli' });
    }
  }
  return rows;
}

/** Every row of the table: characterization, help-trigger matrix, help token, and version rows. */
export function allRows(modules: readonly string[]): CliRow[] {
  return [...characterizationRows(), ...helpTriggerRows(modules), ...helpTokenRows(modules), ...versionRows(modules)];
}

export interface CapturedHelpRow {
  readonly code: number;
  readonly stdoutEmpty: boolean;
  readonly stderrEmpty: boolean;
}

export interface CapturedOutputRow {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
  readonly effects?: RepositoryEffects & { readonly contents: Readonly<Record<string, string>> };
}

export type CapturedRow = CapturedHelpRow | CapturedOutputRow;

/** Whether a captured row holds exact output (every row other than a help row). */
export function hasCapturedOutput(row: CapturedRow): row is CapturedOutputRow {
  return 'stdout' in row;
}

/** The number of usage placeholders a captured row recorded on each stream. */
export function capturedUsageCount(row: CapturedRow): { readonly stdout: number; readonly stderr: number } {
  if (!hasCapturedOutput(row)) return { stdout: 0, stderr: 0 };
  const count = (entries: readonly string[]): number => entries.filter((entry) => entry === USAGE_PLACEHOLDER).length;
  return { stdout: count(row.stdout), stderr: count(row.stderr) };
}

/** Prepared fixtures for running rows; `fresh` and the staged fixtures are copied from `cli` per row. */
export interface RowFixtures {
  readonly cli: CliFixture;
}

/** The fixture a row runs in, created on demand; the caller removes the returned fixture when `owned`. */
export async function fixtureForRow(row: CliRow, fixtures: RowFixtures): Promise<{ readonly fixture: CliFixture; readonly owned: boolean }> {
  if (row.fixture === 'cli') return { fixture: fixtures.cli, owned: false };
  if (row.fixture === 'fresh') return { fixture: await copyCliRepository(fixtures.cli), owned: true };
  if (row.fixture === 'staged') return { fixture: await createStagedMarkerRepository(fixtures.cli), owned: true };
  if (row.fixture === 'traced') return { fixture: await createTracedRepository(fixtures.cli), owned: true };
  if (row.fixture === 'prioritized') return { fixture: await createPrioritizedRepository(fixtures.cli), owned: true };
  if (row.fixture === 'inbox') return { fixture: await createInboxRepository(fixtures.cli), owned: true };
  if (row.fixture === 'inbox-locked') return { fixture: await createLockedInboxRepository(fixtures.cli), owned: true };
  if (row.fixture === 'guidelines') return { fixture: await createGuidelinesRepository(fixtures.cli), owned: true };
  if (row.fixture === 'bundle') return { fixture: await createBundleRepository(fixtures.cli), owned: true };
  if (row.fixture === 'release') return { fixture: await createReleaseRepository(fixtures.cli), owned: true };
  if (row.fixture === 'installed') return { fixture: await createInstalledRepository(fixtures.cli), owned: true };
  if (row.fixture === 'abandonable') return { fixture: await createAbandonableRepository(fixtures.cli), owned: true };
  return { fixture: await createStagedMarkerRepository(fixtures.cli, `${WI_0902_TEST_STRATEGY}_TC-NOT-DEFINED`), owned: true };
}

export interface RowResult {
  readonly run: CliRun;
  readonly captured: CapturedRow;
  readonly before: RepositorySnapshot;
  readonly after: RepositorySnapshot;
}

/** Run one row in its fixture and return its result in the captured form, with snapshots before and after. */
export async function runRow(row: CliRow, fixtures: RowFixtures): Promise<RowResult> {
  const { fixture, owned } = await fixtureForRow(row, fixtures);
  try {
    const before = await repositorySnapshot(fixture);
    const run = await runCli(fixture, row.args);
    const after = await repositorySnapshot(fixture);
    let captured: CapturedRow;
    if (row.kind === 'help') captured = { code: run.code, stdoutEmpty: run.stdout.length === 0, stderrEmpty: run.stderr.length === 0 };
    else {
      const output = { code: run.code, stdout: maskEntries(run.stdout, fixture), stderr: maskEntries(run.stderr, fixture) };
      if (row.mutating) {
        const effects = repositoryEffects(before, after, fixture);
        captured = { ...output, effects: { ...effects, contents: await writtenFileContents(effects, fixture) } };
      } else captured = output;
    }
    return { run, captured, before, after };
  } finally {
    if (owned) await removeCliFixture(fixture);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Parser configuration

export interface ParserConfiguration {
  readonly command: string;
  readonly keys: readonly string[];
  readonly aliases: Readonly<Record<string, readonly string[]>>;
  readonly types: Readonly<Record<string, string>>;
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly demanded: readonly string[];
  readonly positionals: readonly string[];
}

/** The positional names of a command string (`<name>` and `[name]` tokens). */
export function positionalNames(command: string): string[] {
  return command.split(/\s+/u).filter((token) => /^[<[].+[>\]]$/u.test(token)).map((token) => token.slice(1, -1).replace(/\.\.\.$/u, ''));
}

const kebab = (key: string): boolean => !/[A-Z]/u.test(key) || key === 'testCase';

/**
 * Apply a module's builder to a fresh yargs instance configured like the runner and read its configuration.
 * Option keys are kebab-case (yargs camelCase expansions are dropped) and positionals are excluded by name;
 * demanded options are the sorted keys of getOptions().demandedOptions.
 */
export function parserConfiguration(module: SdlcCommandModule, version: string): ParserConfiguration {
  const parser = yargs([]).help().alias('h', 'help').version(version).alias('v', 'version');
  const built = module.builder(parser as any);
  const options = (built as any).getOptions() as {
    key: Record<string, unknown>;
    alias: Record<string, string[]>;
    string: string[];
    boolean: string[];
    number: string[];
    array: string[];
    default: Record<string, unknown>;
    demandedOptions: Record<string, unknown>;
  };
  const positionals = positionalNames(module.command);
  const keys = Object.keys(options.key).filter((key) => kebab(key) && !positionals.includes(key)).sort();
  const linked = new Map<string, Set<string>>();
  for (const [name, list] of Object.entries(options.alias)) {
    for (const alias of list) {
      if (!kebab(name) || !kebab(alias)) continue;
      linked.set(name, (linked.get(name) ?? new Set()).add(alias));
      linked.set(alias, (linked.get(alias) ?? new Set()).add(name));
    }
  }
  const aliases: Record<string, string[]> = {};
  for (const key of keys) {
    const list = [...(linked.get(key) ?? [])].filter((alias) => alias !== key).sort();
    if (list.length > 0) aliases[key] = list;
  }
  const types: Record<string, string> = {};
  for (const key of keys) {
    const type = (['boolean', 'string', 'number', 'array'] as const).filter((candidate) => options[candidate].includes(key));
    types[key] = type.length === 0 ? 'none' : type.join('+');
  }
  const defaults: Record<string, unknown> = {};
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(options.default, key)) defaults[key] = options.default[key];
  return {
    command: module.command,
    keys,
    aliases,
    types,
    defaults,
    demanded: Object.keys(options.demandedOptions).sort(),
    positionals,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Captured literals (generated from the implementation-base source; see the WI-0060 implementation result)

/** The parser configuration of every command module, assembled from the contribution files. */
export const PARSER_SNAPSHOT: Readonly<Record<string, ParserConfiguration>> = FIXTURE_REGISTRY.parserSnapshot;

/** The captured output of every row, assembled from the contribution files. */
export const CAPTURED_ROWS: Readonly<Record<string, CapturedRow>> = FIXTURE_REGISTRY.capturedRows;
