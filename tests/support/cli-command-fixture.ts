/**
 * WI-0060 characterization support: the CLI fixture repositories, the in-process runner, output normalization
 * and usage masking, repository snapshots, the row table, and every literal captured from the implementation
 * base (CAPTURED_ROWS and PARSER_SNAPSHOT). The help tests import the row table and the literals from here,
 * never from tests/cli-command-behavior.test.ts.
 *
 * This file and tests/cli-command-behavior.test.ts are proven on the implementation-base source with the same
 * bytes, so they import only modules that exist there and never run git against their own source tree.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import yargs from 'yargs/yargs';
import YAML from 'yaml';
import { main } from '../../src/cli/main.js';
import { discoverCommands } from '../../src/cli/command-discovery.js';
import type { SdlcCommandModule } from '../../src/cli/command-types.js';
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
export const INFORMATIONAL_GROUPS: readonly string[] = ['guidelines', 'task', 'work-item', 'ref', 'repository'];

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
}

/** Run git with the fixture environment (temporary HOME, no system or global configuration). */
export async function fixtureGit(fixture: CliFixture, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...isolationEnvironment(fixture) };
  for (const name of REMOVED_ENVIRONMENT) delete env[name];
  const result = await execFileAsync('git', ['-C', fixture.root, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  return result.stdout;
}

const REMOVED_ENVIRONMENT = ['SDLC_CONFIG', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX'] as const;

function isolationEnvironment(fixture: CliFixture): Record<string, string> {
  return {
    HOME: fixture.home,
    XDG_CONFIG_HOME: fixture.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(fixture.home, '.gitconfig'),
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

/** Remove a fixture, including any worktree a row created. */
export async function removeCliFixture(fixture: CliFixture | undefined): Promise<void> {
  if (!fixture) return;
  const worktrees = await fixtureGit(fixture, ['worktree', 'list', '--porcelain']).catch(() => '');
  for (const line of worktrees.split('\n')) {
    const path = line.startsWith('worktree ') ? line.slice('worktree '.length) : '';
    if (path && path !== fixture.root) await fixtureGit(fixture, ['worktree', 'remove', '--force', path]).catch(() => '');
  }
  await rm(fixture.parent, { recursive: true, force: true });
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

/** Refs, HEAD, status including ignored files, the index, every commit subject, and every file hash outside .git. */
export async function repositorySnapshot(fixture: CliFixture): Promise<RepositorySnapshot> {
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
export type RowFixture = 'cli' | 'fresh' | 'staged' | 'staged-undefined' | 'traced' | 'prioritized' | 'abandonable';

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

interface ModuleRowSpec {
  readonly kind: RowKind;
  readonly args: readonly string[];
  readonly fixture?: RowFixture;
  readonly omits?: string;
  readonly conditional?: boolean;
  readonly mutating?: boolean;
  readonly label?: string;
}

const NODE_REF = 'WI-0902#work-item.json#requirement/WI-0902_REQ_001';

/** The hand-written rows of every module, keyed by module command. */
const MODULE_ROWS: Readonly<Record<string, readonly ModuleRowSpec[]>> = {
  hook: [
    { kind: 'bare', args: [], fixture: 'staged' },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'hook precommit': [
    { kind: 'bare', args: [], fixture: 'staged' },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'hook precommit testCase': [
    { kind: 'success', args: [], fixture: 'staged' },
    { kind: 'json', args: ['--json'], fixture: 'staged' },
    { kind: 'success', args: [], label: 'clean' },
    { kind: 'invalid', args: [], fixture: 'staged-undefined' },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'ref migrate-task-local-up': [
    { kind: 'success', args: ['--work-item', 'WI-0902'], fixture: 'fresh', mutating: true },
    { kind: 'success', args: ['--path', '.docs/work-items/WI-0902'], fixture: 'fresh', mutating: true },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'], fixture: 'fresh', mutating: true },
    { kind: 'missing', args: [], omits: 'path', conditional: true },
    { kind: 'missing', args: ['--json'], omits: 'work-item', conditional: true },
    { kind: 'invalid', args: ['--path', '.docs', '--work-item', 'WI-0902'] },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'ref migrate-work-item-up': [
    { kind: 'success', args: ['--work-item', 'WI-0902'], fixture: 'fresh', mutating: true },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'], fixture: 'fresh', mutating: true },
    { kind: 'missing', args: [], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'ref resolve': [
    { kind: 'success', args: ['--ref', NODE_REF] },
    { kind: 'json', args: ['--ref', NODE_REF, '--json'] },
    { kind: 'missing', args: ['--depth', '2'], omits: 'ref' },
    { kind: 'invalid', args: ['--ref', NODE_REF, '--depth', '0'] },
    { kind: 'invalid', args: ['--ref', 'WI-0999#work-item.json#work-item/WI-0999'] },
    { kind: 'unknown', args: ['--ref', NODE_REF, '--bogus'] },
  ],
  'ref validate': [
    { kind: 'success', args: ['--ref', NODE_REF] },
    { kind: 'json', args: ['--ref', NODE_REF, '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'ref' },
    { kind: 'invalid', args: ['--ref', 'not a reference'] },
    { kind: 'unknown', args: ['--ref', NODE_REF, '--bogus'] },
  ],
  'repository info': [
    { kind: 'success', args: ['--path', 'notes.txt'] },
    { kind: 'json', args: ['--path', 'notes.txt', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'path' },
    { kind: 'invalid', args: ['--path', 'missing-directory/nested'] },
    { kind: 'unknown', args: ['--path', 'notes.txt', '--bogus'] },
  ],
  stat: [
    { kind: 'success', args: ['--path', 'notes.txt'] },
    { kind: 'json', args: ['--path', 'notes.txt', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'path' },
    { kind: 'invalid', args: ['--path', 'missing.txt'] },
    { kind: 'unknown', args: ['--path', 'notes.txt', '--bogus'] },
  ],
  'task data': [
    { kind: 'success', args: ['--task', WI_0902_TEST_STRATEGY, '--path', '/result/status'] },
    { kind: 'json', args: ['--task', WI_0902_TEST_STRATEGY, '--path', '/result/status', '--json'] },
    { kind: 'missing', args: ['--path', '/result/status'], omits: 'task' },
    { kind: 'missing', args: ['--task', WI_0902_TEST_STRATEGY], omits: 'path' },
    { kind: 'invalid', args: ['--task', 'wi-0902', '--path', '/result/status'] },
    { kind: 'invalid', args: ['--task', WI_0902_TEST_STRATEGY, '--path', '/status'] },
    { kind: 'unknown', args: ['--task', WI_0902_TEST_STRATEGY, '--path', '/result/status', '--bogus'] },
  ],
  'task linearize': [
    { kind: 'success', args: ['--work-item', 'WI-0902'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'task list': [
    { kind: 'success', args: ['--work-item', 'WI-0902'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'task next': [
    { kind: 'success', args: ['--work-item', 'WI-0902'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'wi-0902'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'task validate': [
    { kind: 'success', args: ['--task', WI_0902_TEST_STRATEGY] },
    { kind: 'json', args: ['--task', WI_0902_TEST_STRATEGY, '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'task' },
    { kind: 'invalid', args: ['--task', 'WI-0902'] },
    { kind: 'invalid', args: ['--task', 'WI-0999-10000000'] },
    { kind: 'unknown', args: ['--task', WI_0902_TEST_STRATEGY, '--bogus'] },
  ],
  'work-item abandon': [
    { kind: 'success', args: ['--work-item', ABANDONABLE_WORK_ITEM], fixture: 'abandonable', mutating: true },
    { kind: 'json', args: ['--work-item', ABANDONABLE_WORK_ITEM, '--json'], fixture: 'abandonable', mutating: true },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'WI-0901'], label: 'not-active' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'], label: 'not-found' },
    { kind: 'invalid', args: ['--work-item', 'WI-0901', '--work-item', 'WI-0901'], label: 'duplicate' },
    { kind: 'unknown', args: ['--work-item', 'WI-0901', '--bogus'] },
  ],
  'work-item amendments': [
    { kind: 'success', args: ['--work-item', 'WI-0902'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'wi-0902'], label: 'malformed' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904'], label: 'request-only' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'], label: 'not-found' },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'work-item data': [
    { kind: 'success', args: ['--work-item', 'WI-0902', '--path', '/title'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--path', '/title', '--json'] },
    { kind: 'missing', args: ['--path', '/title'], omits: 'work-item' },
    { kind: 'missing', args: ['--work-item', 'WI-0902'], omits: 'path' },
    { kind: 'invalid', args: ['--work-item', 'wi-0902', '--path', '/title'] },
    { kind: 'invalid', args: ['--work-item', 'WI-0902', '--path', '/missing'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--path', '/title', '--bogus'] },
  ],
  'work-item dispatch': [
    { kind: 'success', args: [] },
    { kind: 'json', args: ['--json'] },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'work-item list': [
    { kind: 'success', args: [] },
    { kind: 'json', args: ['--json'] },
    { kind: 'success', args: ['--status', 'planned', '--search', 'Fixture', '--sort', 'desc', '--limit', '2'], label: 'filtered' },
    { kind: 'invalid', args: ['--sort', 'sideways'] },
    { kind: 'invalid', args: ['--priority', 'someday'], label: 'priority' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'] },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'work-item new': [
    { kind: 'success', args: ['--title', 'Fixture request', ...REQUEST_ORIGIN], fixture: 'fresh', mutating: true },
    { kind: 'json', args: ['--title', 'Fixture request', ...REQUEST_ORIGIN, '--request', 'Fixture request body.', '--json'], fixture: 'fresh', mutating: true },
    { kind: 'success', args: ['--file', 'request.md'], fixture: 'fresh', mutating: true, label: 'file' },
    { kind: 'missing', args: ['--request', 'Fixture request body.'], omits: 'title', conditional: true },
    { kind: 'missing', args: ['--title', 'Fixture request', '--from-repository', 'fixture-repository'], omits: 'authored-by', conditional: true },
    { kind: 'missing', args: ['--title', 'Fixture request', '--authored-by', 'cli-command-fixture'], omits: 'from-repository', conditional: true },
    { kind: 'invalid', args: ['--title', '   '] },
    { kind: 'invalid', args: ['--title', 'Fixture request', ...REQUEST_ORIGIN, '--priority', 'someday'], label: 'priority' },
    { kind: 'unknown', args: ['--title', 'Fixture request', '--bogus'] },
  ],
  'work-item new edit': [
    { kind: 'success', args: ['--work-item', 'WI-0904', '--title', 'Edited fixture request'], fixture: 'fresh', mutating: true },
    { kind: 'success', args: ['--work-item', 'WI-0904', '--title', 'Request-only fixture'], fixture: 'fresh', mutating: true, label: 'unchanged' },
    { kind: 'success', args: ['--work-item', 'WI-0904', '--request', 'Edited fixture body.'], fixture: 'fresh', mutating: true, label: 'request' },
    { kind: 'json', args: ['--work-item', 'WI-0904', '--request', 'Edited fixture body.', '--json'], fixture: 'fresh', mutating: true },
    { kind: 'missing', args: ['--title', 'Edited fixture request'], omits: 'work-item' },
    { kind: 'missing', args: ['--work-item', 'WI-0904'], omits: 'title', conditional: true },
    { kind: 'missing', args: ['--work-item', 'WI-0904', '--json'], omits: 'request', conditional: true },
    { kind: 'missing', args: ['--work-item', 'WI-0904'], omits: 'add-dependency', conditional: true, label: 'add-dependency' },
    { kind: 'missing', args: ['--work-item', 'WI-0904'], omits: 'remove-dependency', conditional: true, label: 'remove-dependency' },
    { kind: 'invalid', args: ['--work-item', 'wi-0904', '--title', 'Edited fixture request'], label: 'malformed' },
    { kind: 'invalid', args: ['--work-item', 'WI-0902', '--title', 'Edited fixture request'], label: 'no-request' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904', '--title', '   '], label: 'empty-title' },
    { kind: 'unknown', args: ['--work-item', 'WI-0904', '--title', 'Edited fixture request', '--priority', 'high'], label: 'priority' },
    { kind: 'unknown', args: ['--work-item', 'WI-0904', '--title', 'Edited fixture request', '--bogus'] },
  ],
  'work-item next': [
    { kind: 'success', args: [] },
    { kind: 'json', args: ['--json'] },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'work-item start': [
    { kind: 'success', args: ['--work-item', 'WI-0901'], fixture: 'fresh', mutating: true },
    { kind: 'json', args: ['--work-item', 'WI-0901', '--json'], fixture: 'fresh', mutating: true },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0901', '--bogus'] },
  ],
  'work-item summary': [
    { kind: 'success', args: ['--work-item', 'WI-0902'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'] },
    { kind: 'success', args: ['--work-item', 'WI-0904'], label: 'request-only' },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'wi-0902'], label: 'malformed' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'], label: 'not-found' },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'work-item trace': [
    { kind: 'success', args: ['--work-item', 'WI-0905'], fixture: 'traced' },
    { kind: 'json', args: ['--work-item', 'WI-0905', '--json'], fixture: 'traced' },
    { kind: 'invalid', args: ['--work-item', 'WI-0901'], label: 'gaps' },
    { kind: 'invalid', args: ['--work-item', 'WI-0901', '--json'], label: 'gaps' },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'wi-0902'], label: 'malformed' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'], label: 'not-found' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904'], label: 'request-only' },
    { kind: 'invalid', args: ['--work-item', 'WI-0902', '--work-item', 'WI-0902'], label: 'duplicate' },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
  'work-item update-dependents': [
    { kind: 'success', args: [], fixture: 'fresh', mutating: true },
    { kind: 'unknown', args: ['--bogus'] },
  ],
  'work-item update-priority': [
    { kind: 'success', args: ['--work-item', 'WI-0906', '--priority', 'high'], fixture: 'prioritized', mutating: true },
    { kind: 'success', args: ['--work-item', 'WI-0906', '--priority', 'medium'], fixture: 'prioritized', mutating: true, label: 'unchanged' },
    { kind: 'json', args: ['--work-item', 'WI-0906', '--priority', 'low', '--json'], fixture: 'prioritized', mutating: true },
    { kind: 'missing', args: ['--priority', 'high'], omits: 'work-item' },
    { kind: 'missing', args: ['--work-item', 'WI-0904', '--json'], omits: 'priority' },
    { kind: 'invalid', args: ['--work-item', 'wi-0904', '--priority', 'high'], label: 'malformed' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904', '--priority', 'someday'], label: 'priority' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904', '--priority', 'high', '--priority', 'low'], label: 'duplicate' },
    { kind: 'invalid', args: ['--work-item', 'WI-0902', '--priority', 'high'], label: 'no-request' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904', '--priority', 'high'], label: 'legacy-request' },
    { kind: 'unknown', args: ['--work-item', 'WI-0904', '--priority', 'high', '--bogus'] },
  ],
  'work-item withdraw': [
    { kind: 'success', args: ['--work-item', 'WI-0904'], fixture: 'fresh', mutating: true },
    { kind: 'success', args: ['--work-item', 'WI-0901', '--reason', 'Fixture reason.'], fixture: 'fresh', mutating: true, label: 'planned' },
    { kind: 'json', args: ['--work-item', 'WI-0904', '--reason', 'Fixture reason.', '--json'], fixture: 'fresh', mutating: true },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'wi-0904'], label: 'malformed' },
    { kind: 'invalid', args: ['--work-item', 'WI-0999'], label: 'no-record' },
    { kind: 'invalid', args: ['--work-item', 'WI-0902'], label: 'complete' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904', '--reason', '   '], label: 'empty-reason' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904', '--reason', 'First.', '--reason', 'Second.'], label: 'duplicate' },
    { kind: 'unknown', args: ['--work-item', 'WI-0904', '--bogus'] },
  ],
  'guidelines validate': [
    { kind: 'success', args: ['--file', 'guidelines.md'] },
    { kind: 'json', args: ['--file', 'guidelines.md', '--json'] },
    { kind: 'invalid', args: [], label: 'no-file-on-master' },
    { kind: 'invalid', args: ['--file', 'missing.md', '--json'], label: 'missing-file' },
    { kind: 'invalid', args: ['--file', 'a.md', '--file', 'b.md'], label: 'duplicate' },
    { kind: 'unknown', args: ['--file', 'guidelines.md', '--bogus'] },
  ],
  'work-item validate': [
    { kind: 'success', args: ['--work-item', 'WI-0902'] },
    { kind: 'json', args: ['--work-item', 'WI-0902', '--json'] },
    { kind: 'missing', args: ['--json'], omits: 'work-item' },
    { kind: 'invalid', args: ['--work-item', 'WI-0904'] },
    { kind: 'unknown', args: ['--work-item', 'WI-0902', '--bogus'] },
  ],
};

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

export const PARSER_SNAPSHOT: Readonly<Record<string, ParserConfiguration>> = {
  "guidelines validate": {"command":"guidelines validate","keys":["file","help","json","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"file":"string","help":"boolean","json":"boolean","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "hook": {"command":"hook","keys":["help","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","version":"boolean"},"defaults":{},"demanded":[],"positionals":[]},
  "hook precommit testCase": {"command":"hook precommit testCase","keys":["help","json","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "hook precommit": {"command":"hook precommit","keys":["help","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","version":"boolean"},"defaults":{},"demanded":[],"positionals":[]},
  "ref migrate-task-local-up": {"command":"ref migrate-task-local-up","keys":["help","json","path","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","path":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "ref migrate-work-item-up": {"command":"ref migrate-work-item-up","keys":["help","json","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "ref resolve": {"command":"ref resolve","keys":["depth","help","json","ref","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"depth":"number","help":"boolean","json":"boolean","ref":"string","version":"boolean"},"defaults":{"depth":1,"json":false},"demanded":[],"positionals":[]},
  "ref validate": {"command":"ref validate","keys":["help","json","ref","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","ref":"string","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "repository info": {"command":"repository info","keys":["help","json","path","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","path":"string","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "stat": {"command":"stat","keys":["help","json","path","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","path":"string","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "task data": {"command":"task data","keys":["help","json","path","repository-root","task","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","path":"string","repository-root":"string","task":"string","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "task linearize": {"command":"task linearize","keys":["help","json","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "task list": {"command":"task list","keys":["help","json","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "task next": {"command":"task next","keys":["help","json","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "task validate": {"command":"task validate","keys":["help","json","repository-root","task","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","repository-root":"string","task":"string","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item abandon": {"command":"work-item abandon","keys":["help","json","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item amendments": {"command":"work-item amendments","keys":["help","json","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item data": {"command":"work-item data","keys":["help","json","path","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","path":"string","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item dispatch": {"command":"work-item dispatch","keys":["help","json","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item list": {"command":"work-item list","keys":["help","json","limit","priority","search","sort","status","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","limit":"string","priority":"string","search":"string","sort":"string","status":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item new": {"command":"work-item new","keys":["authored-by","depends-on","file","from-repository","help","json","priority","repository-root","request","title","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"authored-by":"string","depends-on":"string","file":"string","from-repository":"string","help":"boolean","json":"boolean","priority":"string","repository-root":"string","request":"string","title":"string","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item new edit": {"command":"work-item new edit","keys":["add-dependency","help","json","remove-dependency","repository-root","request","title","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"add-dependency":"string","help":"boolean","json":"boolean","remove-dependency":"string","repository-root":"string","request":"string","title":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":["work-item"],"positionals":[]},
  "work-item next": {"command":"work-item next","keys":["help","json","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item start": {"command":"work-item start","keys":["help","json","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item summary": {"command":"work-item summary","keys":["help","json","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item trace": {"command":"work-item trace","keys":["help","json","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item update-dependents": {"command":"work-item update-dependents","keys":["help","repository-root","version"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","repository-root":"string","version":"boolean"},"defaults":{},"demanded":[],"positionals":[]},
  "work-item update-priority": {"command":"work-item update-priority","keys":["help","json","priority","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","priority":"string","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":["priority","work-item"],"positionals":[]},
  "work-item validate": {"command":"work-item validate","keys":["help","json","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":[],"positionals":[]},
  "work-item withdraw": {"command":"work-item withdraw","keys":["help","json","reason","repository-root","version","work-item"],"aliases":{"help":["h"],"version":["v"]},"types":{"help":"boolean","json":"boolean","reason":"string","repository-root":"string","version":"boolean","work-item":"string"},"defaults":{"json":false},"demanded":["work-item"],"positionals":[]},
};

export const CAPTURED_ROWS: Readonly<Record<string, CapturedRow>> = {
  "success : guidelines validate --file guidelines.md": {"code":0,"stdout":["guidelines.md is valid."],"stderr":[]},
  "json : guidelines validate --file guidelines.md --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-guidelines-validate/v1\",\n  \"branch\": null,\n  \"path\": \"guidelines.md\",\n  \"valid\": true,\n  \"findings\": []\n}"],"stderr":[]},
  "invalid #no-file-on-master : guidelines validate": {"code":1,"stdout":[".docs/repository-guidelines.md on master is not valid: 1 finding."],"stderr":["Finding: .docs/repository-guidelines.md does not exist in the committed tree of branch master."]},
  "invalid #missing-file : guidelines validate --file missing.md --json": {"code":1,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-guidelines-validate/v1\",\n  \"branch\": null,\n  \"path\": \"missing.md\",\n  \"valid\": false,\n  \"findings\": [\n    \"missing.md does not exist.\"\n  ]\n}"],"stderr":[]},
  "invalid #duplicate : guidelines validate --file a.md --file b.md": {"code":1,"stdout":[],"stderr":["Duplicate --file option."]},
  "unknown : guidelines validate --file guidelines.md --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : guidelines validate --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : guidelines validate -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : guidelines validate --file guidelines.md --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : guidelines validate --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : guidelines validate --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : guidelines --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : guidelines -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : guidelines help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help guidelines": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : guidelines --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus","Run \"sdlc --help\" to see available options."]},
  "control : guidelines bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus","Run \"sdlc --help\" to see available options."]},
  "help #token : guidelines validate help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "bare @staged : hook": {"code":2,"stdout":[],"stderr":["<usage>"]},
  "unknown : hook --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "bare @staged : hook precommit": {"code":2,"stdout":[],"stderr":["<usage>"]},
  "unknown : hook precommit --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success @staged : hook precommit testCase": {"code":0,"stdout":["added WI-0902-05000000_TC-FIXTURE-MARKER tests/example.test.ts:1"],"stderr":[]},
  "json @staged : hook precommit testCase --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-hook-precommit-test-case/v3\",\n  \"repositoryRoot\": \"<root>\",\n  \"baseCommit\": \"<oid>\",\n  \"added\": [\n    {\n      \"testCaseId\": \"WI-0902-05000000_TC-FIXTURE-MARKER\",\n      \"path\": \"tests/example.test.ts\",\n      \"line\": 1\n    }\n  ],\n  \"modified\": [],\n  \"deleted\": [],\n  \"malformed\": [],\n  \"skipped\": [],\n  \"valid\": true,\n  \"findings\": []\n}"],"stderr":[]},
  "success #clean : hook precommit testCase": {"code":0,"stdout":["No staged test-case marker changes."],"stderr":[]},
  "invalid @staged-undefined : hook precommit testCase": {"code":1,"stdout":["added WI-0902-05000000_TC-NOT-DEFINED tests/example.test.ts:1","finding TEST_CASE_UNDEFINED WI-0902-05000000_TC-NOT-DEFINED tests/example.test.ts:1 Test case WI-0902-05000000_TC-NOT-DEFINED is not defined in result.testCases of test-strategy task WI-0902-05000000. Remediation: Define WI-0902-05000000_TC-NOT-DEFINED in the test-strategy task WI-0902-05000000 and stage it, or correct the marker identifier."],"stderr":[]},
  "unknown : hook precommit testCase --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : ref migrate-task-local-up --work-item WI-0902": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/task-local-migration/v1\",\n  \"path\": \".docs/work-items/WI-0902\",\n  \"changedFiles\": [],\n  \"files\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/work-item.json\",\n      \"changed\": false,\n      \"replacements\": []\n    }\n  ],\n  \"replacements\": [],\n  \"unresolvable\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"WI-0902-10000000#result/R-001\",\n      \"context\": \"WI-0902-10000000\",\n      \"reason\": \"No task-local entity with id R-001 exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-11000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-12000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    }\n  ],\n  \"findings\": []\n}"],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "success : ref migrate-task-local-up --path .docs/work-items/WI-0902": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/task-local-migration/v1\",\n  \"path\": \".docs/work-items/WI-0902\",\n  \"changedFiles\": [],\n  \"files\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/work-item.json\",\n      \"changed\": false,\n      \"replacements\": []\n    }\n  ],\n  \"replacements\": [],\n  \"unresolvable\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"WI-0902-10000000#result/R-001\",\n      \"context\": \"WI-0902-10000000\",\n      \"reason\": \"No task-local entity with id R-001 exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-11000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-12000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    }\n  ],\n  \"findings\": []\n}"],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "json : ref migrate-task-local-up --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/task-local-migration/v1\",\n  \"path\": \".docs/work-items/WI-0902\",\n  \"changedFiles\": [],\n  \"files\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/work-item.json\",\n      \"changed\": false,\n      \"replacements\": []\n    }\n  ],\n  \"replacements\": [],\n  \"unresolvable\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"WI-0902-10000000#result/R-001\",\n      \"context\": \"WI-0902-10000000\",\n      \"reason\": \"No task-local entity with id R-001 exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-11000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-12000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    }\n  ],\n  \"findings\": []\n}"],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "missing : ref migrate-task-local-up": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "missing : ref migrate-task-local-up --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : ref migrate-task-local-up --path .docs --work-item WI-0902": {"code":1,"stdout":[],"stderr":["--path and --work-item are mutually exclusive."]},
  "invalid : ref migrate-task-local-up --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Migration path does not exist: .docs/work-items/WI-0999"]},
  "unknown : ref migrate-task-local-up --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : ref migrate-work-item-up --work-item WI-0902": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/work-item-migration/v1\",\n  \"path\": \".docs/work-items/WI-0902\",\n  \"changedFiles\": [],\n  \"files\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/work-item.json\",\n      \"changed\": false,\n      \"replacements\": []\n    }\n  ],\n  \"replacements\": [],\n  \"unresolvable\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"WI-0902-10000000#result/R-001\",\n      \"context\": \"WI-0902-10000000\",\n      \"reason\": \"No task-local entity with id R-001 exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-11000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-12000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    }\n  ],\n  \"findings\": [],\n  \"workItemId\": \"WI-0902\"\n}"],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "json : ref migrate-work-item-up --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/work-item-migration/v1\",\n  \"path\": \".docs/work-items/WI-0902\",\n  \"changedFiles\": [],\n  \"files\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"changed\": false,\n      \"replacements\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/work-item.json\",\n      \"changed\": false,\n      \"replacements\": []\n    }\n  ],\n  \"replacements\": [],\n  \"unresolvable\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"WI-0902-10000000#result/R-001\",\n      \"context\": \"WI-0902-10000000\",\n      \"reason\": \"No task-local entity with id R-001 exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-11000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"reference\": \"#repository-state/HEAD\",\n      \"context\": \"WI-0902-12000000\",\n      \"reason\": \"No task-local entity with id HEAD exists in intent or result.\",\n      \"preserved\": true\n    }\n  ],\n  \"findings\": [],\n  \"workItemId\": \"WI-0902\"\n}"],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "missing : ref migrate-work-item-up": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : ref migrate-work-item-up --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Migration path does not exist: .docs/work-items/WI-0999"]},
  "unknown : ref migrate-work-item-up --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : ref resolve --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/resolution/v2\",\n  \"ref\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n  \"valid\": true,\n  \"resolution\": {\n    \"globalResourceId\": \"sdlc://repo/local%2Frepo/WI-0902#work-item.json%23requirement/WI-0902_REQ_001\",\n    \"fullPath\": \"<root>/.docs/work-items/WI-0902/work-item.json\",\n    \"repositoryPath\": \".docs/work-items/WI-0902/work-item.json\",\n    \"format\": \"json\",\n    \"data\": {\n      \"id\": \"WI-0902_REQ_001\",\n      \"name\": \"installed-all-hook-coverage\",\n      \"description\": \"The implementation must install and exercise every hook in scripts/git_hooks.mjs ALL_GIT_HOOKS through the actual .git/hooks wrapper files.\",\n      \"reason\": \"The user explicitly requested testing through the newly created webhooks and ensuring they are installed.\",\n      \"acceptanceCriteria\": [\n        {\n          \"id\": \"WI-0902_REQ_001_AC_001\",\n          \"description\": \"The test installs 28 wrappers, confirms each is executable and dispatches its own hook name, and confirms repeated installation is byte-for-byte idempotent.\"\n        },\n        {\n          \"id\": \"WI-0902_REQ_001_AC_002\",\n          \"description\": \"The test preserves unmanaged hook content and verifies wrapper argument and stdin forwarding through an installed hook file.\"\n        }\n      ]\n    },\n    \"references\": {}\n  },\n  \"findings\": []\n}"],"stderr":[]},
  "json : ref resolve --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/resolution/v2\",\n  \"ref\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n  \"valid\": true,\n  \"resolution\": {\n    \"globalResourceId\": \"sdlc://repo/local%2Frepo/WI-0902#work-item.json%23requirement/WI-0902_REQ_001\",\n    \"fullPath\": \"<root>/.docs/work-items/WI-0902/work-item.json\",\n    \"repositoryPath\": \".docs/work-items/WI-0902/work-item.json\",\n    \"format\": \"json\",\n    \"data\": {\n      \"id\": \"WI-0902_REQ_001\",\n      \"name\": \"installed-all-hook-coverage\",\n      \"description\": \"The implementation must install and exercise every hook in scripts/git_hooks.mjs ALL_GIT_HOOKS through the actual .git/hooks wrapper files.\",\n      \"reason\": \"The user explicitly requested testing through the newly created webhooks and ensuring they are installed.\",\n      \"acceptanceCriteria\": [\n        {\n          \"id\": \"WI-0902_REQ_001_AC_001\",\n          \"description\": \"The test installs 28 wrappers, confirms each is executable and dispatches its own hook name, and confirms repeated installation is byte-for-byte idempotent.\"\n        },\n        {\n          \"id\": \"WI-0902_REQ_001_AC_002\",\n          \"description\": \"The test preserves unmanaged hook content and verifies wrapper argument and stdin forwarding through an installed hook file.\"\n        }\n      ]\n    },\n    \"references\": {}\n  },\n  \"findings\": []\n}"],"stderr":[]},
  "missing : ref resolve --depth 2": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : ref resolve --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --depth 0": {"code":1,"stdout":[],"stderr":["--depth requires a positive integer."]},
  "invalid : ref resolve --ref WI-0999#work-item.json#work-item/WI-0999": {"code":1,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/resolution/v2\",\n  \"ref\": \"WI-0999#work-item.json#work-item/WI-0999\",\n  \"valid\": false,\n  \"resolution\": null,\n  \"findings\": [\n    \"ENOENT: no such file or directory, open '<root>/.docs/work-items/WI-0999/work-item.json'\"\n  ]\n}"],"stderr":[]},
  "unknown : ref resolve --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : ref validate --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/validation/v1\",\n  \"ref\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n  \"valid\": true,\n  \"matches\": [\n    {\n      \"schemaId\": \"https://schemas.handschuh.dev/sdlc/any-reference/v1\",\n      \"path\": \"schemas/common/v1/sdlc-any-reference.schema.json\"\n    },\n    {\n      \"schemaId\": \"https://schemas.handschuh.dev/sdlc/work-item-local-reference/v1\",\n      \"path\": \"schemas/common/v1/sdlc-work-item-local-reference.schema.json\"\n    },\n    {\n      \"schemaId\": \"https://schemas.handschuh.dev/sdlc/delivery-any-reference/v1\",\n      \"path\": \"schemas/sdlc-task-delivery/v1/sdlc-delivery-any-reference.schema.json\"\n    }\n  ],\n  \"findings\": [],\n  \"globalResourceId\": \"sdlc://repo/local%2Frepo/WI-0902#work-item.json%23requirement/WI-0902_REQ_001\",\n  \"repositoryRoot\": \"<root>\",\n  \"fullPath\": \"<root>/.docs/work-items/WI-0902/work-item.json\",\n  \"repositoryPath\": \".docs/work-items/WI-0902/work-item.json\"\n}"],"stderr":[]},
  "json : ref validate --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/validation/v1\",\n  \"ref\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n  \"valid\": true,\n  \"matches\": [\n    {\n      \"schemaId\": \"https://schemas.handschuh.dev/sdlc/any-reference/v1\",\n      \"path\": \"schemas/common/v1/sdlc-any-reference.schema.json\"\n    },\n    {\n      \"schemaId\": \"https://schemas.handschuh.dev/sdlc/work-item-local-reference/v1\",\n      \"path\": \"schemas/common/v1/sdlc-work-item-local-reference.schema.json\"\n    },\n    {\n      \"schemaId\": \"https://schemas.handschuh.dev/sdlc/delivery-any-reference/v1\",\n      \"path\": \"schemas/sdlc-task-delivery/v1/sdlc-delivery-any-reference.schema.json\"\n    }\n  ],\n  \"findings\": [],\n  \"globalResourceId\": \"sdlc://repo/local%2Frepo/WI-0902#work-item.json%23requirement/WI-0902_REQ_001\",\n  \"repositoryRoot\": \"<root>\",\n  \"fullPath\": \"<root>/.docs/work-items/WI-0902/work-item.json\",\n  \"repositoryPath\": \".docs/work-items/WI-0902/work-item.json\"\n}"],"stderr":[]},
  "missing : ref validate --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : ref validate --ref not a reference": {"code":1,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/ref/validation/v1\",\n  \"ref\": \"not a reference\",\n  \"valid\": false,\n  \"matches\": [],\n  \"findings\": [\n    \"No registered reference schema matched the supplied reference.\"\n  ]\n}"],"stderr":[]},
  "unknown : ref validate --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : repository info --path notes.txt": {"code":0,"stdout":["Repository: <root>","Git directory: <root>/.git"],"stderr":[]},
  "json : repository info --path notes.txt --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/repository/info/v1\",\n  \"fullPath\": \"<root>/notes.txt\",\n  \"repositoryRoot\": \"<root>\",\n  \"gitDir\": \"<root>/.git\",\n  \"isBare\": false,\n  \"origin\": null\n}"],"stderr":[]},
  "missing : repository info --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : repository info --path missing-directory/nested": {"code":1,"stdout":[],"stderr":["Path not found: missing-directory/nested"]},
  "unknown : repository info --path notes.txt --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : stat --path notes.txt": {"code":0,"stdout":["{\n  \"schema\": \"sdlc/stat/v1\",\n  \"repositoryPath\": \"notes.txt\",\n  \"fullPath\": \"<root>/notes.txt\",\n  \"tracked\": true,\n  \"objectKind\": \"file\",\n  \"ref\": null,\n  \"objectType\": \"file\",\n  \"objectSchemaPath\": null,\n  \"stat\": {\n    \"size\": 15,\n    \"mtime\": \"<timestamp>\",\n    \"mode\": 33188\n  }\n}"],"stderr":[]},
  "json : stat --path notes.txt --json": {"code":0,"stdout":["{\n  \"schema\": \"sdlc/stat/v1\",\n  \"repositoryPath\": \"notes.txt\",\n  \"fullPath\": \"<root>/notes.txt\",\n  \"tracked\": true,\n  \"objectKind\": \"file\",\n  \"ref\": null,\n  \"objectType\": \"file\",\n  \"objectSchemaPath\": null,\n  \"stat\": {\n    \"size\": 15,\n    \"mtime\": \"<timestamp>\",\n    \"mode\": 33188\n  }\n}"],"stderr":[]},
  "missing : stat --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : stat --path missing.txt": {"code":1,"stdout":[],"stderr":["Path is not tracked by sdlc: missing.txt"]},
  "unknown : stat --path notes.txt --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : task data --task WI-0902-05000000 --path /result/status": {"code":0,"stdout":["\"defined\""],"stderr":[]},
  "json : task data --task WI-0902-05000000 --path /result/status --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-data/v1\",\n  \"valid\": true,\n  \"recordType\": \"task\",\n  \"recordId\": \"WI-0902-05000000\",\n  \"path\": \"/result/status\",\n  \"source\": {\n    \"repositoryPath\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n    \"format\": \"yaml\"\n  },\n  \"data\": \"defined\",\n  \"findings\": []\n}"],"stderr":[]},
  "missing : task data --path /result/status": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "missing : task data --task WI-0902-05000000": {"code":1,"stdout":[],"stderr":["--path requires a non-empty JSON path. Usage: sdlc task data --task <task-identifier> --path <json-path> [--repository-root <path>] [--json]"]},
  "invalid : task data --task wi-0902 --path /result/status": {"code":1,"stdout":[],"stderr":["Invalid task identifier: wi-0902"]},
  "invalid : task data --task WI-0902-05000000 --path /status": {"code":1,"stdout":[],"stderr":["Finding: Task data path \"/status\" must begin with /intent or /result; it is evaluated against the task object of the envelope."]},
  "unknown : task data --task WI-0902-05000000 --path /result/status --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : task linearize --work-item WI-0902": {"code":0,"stdout":["Task linearization for WI-0902:","  1. WI-0902-05000000","  2. WI-0902-10000000","  3. WI-0902-11000000 depends-on WI-0902-10000000","  4. WI-0902-12000000 depends-on WI-0902-11000000"],"stderr":[]},
  "json : task linearize --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-dependency-linearization/v1\",\n  \"workItemId\": \"WI-0902\",\n  \"valid\": true,\n  \"algorithm\": \"explicit-depends-on-topological-order-v1\",\n  \"nodes\": [\n    {\n      \"taskUid\": \"WI-0902-05000000\",\n      \"orderKey\": \"05000000\",\n      \"taskType\": \"test-strategy\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"complete\",\n      \"dependsOn\": []\n    },\n    {\n      \"taskUid\": \"WI-0902-10000000\",\n      \"orderKey\": \"10000000\",\n      \"taskType\": \"implementation\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"implemented\",\n      \"dependsOn\": []\n    },\n    {\n      \"taskUid\": \"WI-0902-11000000\",\n      \"orderKey\": \"11000000\",\n      \"taskType\": \"validation\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"complete\",\n      \"dependsOn\": [\n        \"WI-0902-10000000\"\n      ]\n    },\n    {\n      \"taskUid\": \"WI-0902-12000000\",\n      \"orderKey\": \"12000000\",\n      \"taskType\": \"delivery\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"complete\",\n      \"dependsOn\": [\n        \"WI-0902-11000000\"\n      ]\n    }\n  ],\n  \"linearization\": [\n    {\n      \"rank\": 1,\n      \"taskUid\": \"WI-0902-05000000\",\n      \"dependencies\": []\n    },\n    {\n      \"rank\": 2,\n      \"taskUid\": \"WI-0902-10000000\",\n      \"dependencies\": []\n    },\n    {\n      \"rank\": 3,\n      \"taskUid\": \"WI-0902-11000000\",\n      \"dependencies\": [\n        \"WI-0902-10000000\"\n      ]\n    },\n    {\n      \"rank\": 4,\n      \"taskUid\": \"WI-0902-12000000\",\n      \"dependencies\": [\n        \"WI-0902-11000000\"\n      ]\n    }\n  ],\n  \"findings\": []\n}"],"stderr":[]},
  "missing : task linearize --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : task linearize --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Work item not found: WI-0999"]},
  "unknown : task linearize --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : task list --work-item WI-0902": {"code":0,"stdout":["Tasks for WI-0902:","  WI-0902-05000000  test-strategy  processing_completed   .docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml","  WI-0902-10000000  implementation processing_completed   .docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml","  WI-0902-11000000  validation     processing_completed   .docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml","  WI-0902-12000000  delivery       processing_completed   .docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml"],"stderr":[]},
  "json : task list --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"sdlc-task-list/v1\",\n  \"workItemId\": \"WI-0902\",\n  \"items\": [\n    {\n      \"taskUid\": \"WI-0902-05000000\",\n      \"taskType\": \"test-strategy\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"complete\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\"\n    },\n    {\n      \"taskUid\": \"WI-0902-10000000\",\n      \"taskType\": \"implementation\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"implemented\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\"\n    },\n    {\n      \"taskUid\": \"WI-0902-11000000\",\n      \"taskType\": \"validation\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"complete\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\"\n    },\n    {\n      \"taskUid\": \"WI-0902-12000000\",\n      \"taskType\": \"delivery\",\n      \"processingStatus\": \"processing_completed\",\n      \"taskStatus\": \"complete\",\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\"\n    }\n  ],\n  \"findings\": []\n}"],"stderr":[]},
  "missing : task list --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : task list --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Work item not found: WI-0999"]},
  "unknown : task list --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : task next --work-item WI-0902": {"code":0,"stdout":["Next task for WI-0902:","  WI-0902-10000000  implementation processing_completed   .docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml"],"stderr":[]},
  "json : task next --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-task-next/v1\",\n  \"workItemId\": \"WI-0902\",\n  \"selection\": \"selected\",\n  \"task\": {\n    \"taskUid\": \"WI-0902-10000000\",\n    \"taskType\": \"implementation\",\n    \"processingStatus\": \"processing_completed\",\n    \"taskStatus\": \"implemented\",\n    \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n    \"dependencies\": []\n  },\n  \"findings\": []\n}"],"stderr":[]},
  "missing : task next --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : task next --work-item wi-0902": {"code":1,"stdout":[],"stderr":["Invalid work-item ID: wi-0902"]},
  "unknown : task next --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : task validate --task WI-0902-05000000": {"code":0,"stdout":["Task validation: passed","  PASS task .docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml"],"stderr":[]},
  "json : task validate --task WI-0902-05000000 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/work-item-validation/v2\",\n  \"workItemId\": \"WI-0902\",\n  \"valid\": true,\n  \"objectCount\": 1,\n  \"validObjectCount\": 1,\n  \"invalidObjectCount\": 0,\n  \"objects\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"schema\": \"sdlc/stat/v1\",\n      \"repositoryPath\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"fullPath\": \"<root>/.docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"tracked\": true,\n      \"objectKind\": \"file\",\n      \"ref\": \"WI-0902#steps/WI-0902-05000000-test-strategy.yaml#task/WI-0902-05000000\",\n      \"objectType\": \"task\",\n      \"objectSchemaPath\": \"schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json\",\n      \"taskUid\": \"WI-0902-05000000\",\n      \"valid\": true,\n      \"findings\": [],\n      \"schemaFindings\": [],\n      \"referenceFindings\": [\n        {\n          \"path\": \"$.task.intent.inputs[0].ref\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.fixtures[0].sourceRefs[0]\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        }\n      ],\n      \"remediation\": [],\n      \"identifierFindings\": []\n    }\n  ],\n  \"findings\": [],\n  \"scope\": \"task\",\n  \"taskUid\": \"WI-0902-05000000\",\n  \"referenceCount\": 2,\n  \"validReferenceCount\": 2,\n  \"invalidReferenceCount\": 0,\n  \"unresolvedReferenceCount\": 0,\n  \"pendingReferenceCount\": 0,\n  \"references\": [\n    {\n      \"path\": \"$.task.intent.inputs[0].ref\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.fixtures[0].sourceRefs[0]\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    }\n  ],\n  \"branch\": {\n    \"currentBranch\": \"master\",\n    \"detachedHead\": false,\n    \"mergeTargetBranch\": \"master\",\n    \"contextBranch\": \"WI-0902-hook-delivery-tests\",\n    \"mergeTargetLocal\": true,\n    \"mergeTargetRemote\": false,\n    \"remotes\": []\n  },\n  \"delivery\": {\n    \"primaryBranch\": \"master\",\n    \"tagRequired\": true,\n    \"expectedVersion\": null,\n    \"findings\": []\n  }\n}"],"stderr":[]},
  "missing : task validate --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : task validate --task WI-0902": {"code":1,"stdout":[],"stderr":["Invalid task identifier: WI-0902"]},
  "invalid : task validate --task WI-0999-10000000": {"code":1,"stdout":[],"stderr":["Work item not found: WI-0999"]},
  "unknown : task validate --task WI-0902-05000000 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item amendments --work-item WI-0902": {"code":0,"stdout":["WI-0902: Exercise installed Git hook wrappers and branch-aware release delivery\nStatus: complete\n\nWI-0902_REQ_001 [requirement]: in force\n\nWI-0902_REQ_001_AC_001 [acceptance-criterion]: in force\n\nWI-0902_REQ_001_AC_002 [acceptance-criterion]: in force\n\nWI-0902_REQ_002 [requirement]: in force\n\nWI-0902_REQ_002_AC_001 [acceptance-criterion]: in force\n\nWI-0902_REQ_002_AC_002 [acceptance-criterion]: in force\n\nWI-0902_REQ_003 [requirement]: in force\n\nWI-0902_REQ_003_AC_001 [acceptance-criterion]: in force\n\nWI-0902_REQ_003_AC_002 [acceptance-criterion]: in force"],"stderr":[]},
  "json : work-item amendments --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-amendments/v1\",\n  \"workItemId\": \"WI-0902\",\n  \"title\": \"Exercise installed Git hook wrappers and branch-aware release delivery\",\n  \"status\": \"complete\",\n  \"items\": [\n    {\n      \"id\": \"WI-0902_REQ_001\",\n      \"kind\": \"requirement\",\n      \"description\": \"The implementation must install and exercise every hook in scripts/git_hooks.mjs ALL_GIT_HOOKS through the actual .git/hooks wrapper files.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_001_AC_001\",\n      \"kind\": \"acceptance-criterion\",\n      \"description\": \"The test installs 28 wrappers, confirms each is executable and dispatches its own hook name, and confirms repeated installation is byte-for-byte idempotent.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_001_AC_002\",\n      \"kind\": \"acceptance-criterion\",\n      \"description\": \"The test preserves unmanaged hook content and verifies wrapper argument and stdin forwarding through an installed hook file.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_002\",\n      \"kind\": \"requirement\",\n      \"description\": \"The validation must exercise work-item start, task-processing branch enforcement, merge/post-merge behavior, primary pre-push release checks, and local no-remote delivery behavior.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_002_AC_001\",\n      \"kind\": \"acceptance-criterion\",\n      \"description\": \"Disposable repository tests prove task processing is blocked on the wrong branch and allowed on the declared context branch after work-item start.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_002_AC_002\",\n      \"kind\": \"acceptance-criterion\",\n      \"description\": \"Disposable repository tests prove post-merge reminders, primary-only release-tag checks, annotated-tag alignment, and no-remote local release evidence.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_003\",\n      \"kind\": \"requirement\",\n      \"description\": \"After implementation, validation, and primary merge, perform the next computed revision release using package.json and an annotated SemVer tag without persisting a duplicate version value.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_003_AC_001\",\n      \"kind\": \"acceptance-criterion\",\n      \"description\": \"The release task derives the next revision from the latest reachable annotated tag and WI-0902 versionSuggestion impact, updates only the existing package version source, and tags the primary tip.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    },\n    {\n      \"id\": \"WI-0902_REQ_003_AC_002\",\n      \"kind\": \"acceptance-criterion\",\n      \"description\": \"WI-0902 task and work-item validation pass with zero invalid objects and no unresolved references before the release tag is pushed.\",\n      \"inForce\": true,\n      \"followedInstead\": [],\n      \"amendmentHistory\": [],\n      \"amendedBy\": [],\n      \"namedConflictingBy\": []\n    }\n  ],\n  \"amends\": []\n}"],"stderr":[]},
  "missing : work-item amendments --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid #malformed : work-item amendments --work-item wi-0902": {"code":1,"stdout":[],"stderr":["Invalid work-item ID: wi-0902"]},
  "invalid #request-only : work-item amendments --work-item WI-0904": {"code":1,"stdout":[],"stderr":["Work item WI-0904 is request-only: it has no work-item.json and so no requirements."]},
  "invalid #not-found : work-item amendments --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Work item not found: WI-0999"]},
  "unknown : work-item amendments --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item data --work-item WI-0902 --path /title": {"code":0,"stdout":["\"Exercise installed Git hook wrappers and branch-aware release delivery\""],"stderr":[]},
  "json : work-item data --work-item WI-0902 --path /title --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-data/v1\",\n  \"valid\": true,\n  \"recordType\": \"work-item\",\n  \"recordId\": \"WI-0902\",\n  \"path\": \"/title\",\n  \"source\": {\n    \"repositoryPath\": \".docs/work-items/WI-0902/work-item.json\",\n    \"format\": \"json\"\n  },\n  \"data\": \"Exercise installed Git hook wrappers and branch-aware release delivery\",\n  \"findings\": []\n}"],"stderr":[]},
  "missing : work-item data --path /title": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "missing : work-item data --work-item WI-0902": {"code":1,"stdout":[],"stderr":["--path requires a non-empty JSON path. Usage: sdlc work-item data --work-item <work-item> --path <json-path> [--repository-root <path>] [--json]"]},
  "invalid : work-item data --work-item wi-0902 --path /title": {"code":1,"stdout":[],"stderr":["Invalid work-item identifier: wi-0902"]},
  "invalid : work-item data --work-item WI-0902 --path /missing": {"code":1,"stdout":[],"stderr":["Finding: Data path not found: \"/missing\" (no property \"missing\" at the document root)."]},
  "unknown : work-item data --work-item WI-0902 --path /title --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item dispatch": {"code":0,"stdout":["WI-0901  implement  planned; no dependencies\nWI-0903  implement  planned; no dependencies\nWI-0904  plan  work item is written (request only)"],"stderr":[]},
  "json : work-item dispatch --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-dispatch/v1\",\n  \"repository\": \"<root>\",\n  \"primaryBranch\": \"master\",\n  \"locks\": {\n    \"planner\": null,\n    \"integrator\": null\n  },\n  \"items\": [\n    {\n      \"workItemId\": \"WI-0901\",\n      \"title\": \"Fixture WI-0901\",\n      \"stage\": \"implement\",\n      \"reason\": \"planned; no dependencies\"\n    },\n    {\n      \"workItemId\": \"WI-0903\",\n      \"title\": \"Fixture WI-0903\",\n      \"stage\": \"implement\",\n      \"reason\": \"planned; no dependencies\"\n    },\n    {\n      \"workItemId\": \"WI-0904\",\n      \"stage\": \"plan\",\n      \"reason\": \"work item is written (request only)\"\n    }\n  ]\n}"],"stderr":[]},
  "unknown : work-item dispatch --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item list": {"code":0,"stdout":["Work items:","  WI-0901  planned      medium Fixture WI-0901","  WI-0902  complete     medium Exercise installed Git hook wrappers and branch-aware release delivery","  WI-0903  planned      medium Fixture WI-0903","  WI-0904  written      medium Request-only fixture"],"stderr":[]},
  "json : work-item list --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1\",\n  \"items\": [\n    {\n      \"workItemId\": \"WI-0901\",\n      \"status\": \"planned\",\n      \"title\": \"Fixture WI-0901\",\n      \"path\": \".docs/work-items/WI-0901/work-item.json\"\n    },\n    {\n      \"workItemId\": \"WI-0902\",\n      \"status\": \"complete\",\n      \"title\": \"Exercise installed Git hook wrappers and branch-aware release delivery\",\n      \"path\": \".docs/work-items/WI-0902/work-item.json\"\n    },\n    {\n      \"workItemId\": \"WI-0903\",\n      \"status\": \"planned\",\n      \"title\": \"Fixture WI-0903\",\n      \"path\": \".docs/work-items/WI-0903/work-item.json\"\n    },\n    {\n      \"workItemId\": \"WI-0904\",\n      \"status\": \"written\",\n      \"title\": \"Request-only fixture\",\n      \"path\": \".docs/work-items/WI-0904/work-item-request.md\"\n    }\n  ],\n  \"findings\": []\n}"],"stderr":[]},
  "success #filtered : work-item list --status planned --search Fixture --sort desc --limit 2": {"code":0,"stdout":["Work items:","  WI-0903  planned      medium Fixture WI-0903","  WI-0901  planned      medium Fixture WI-0901"],"stderr":[]},
  "invalid : work-item list --sort sideways": {"code":1,"stdout":[],"stderr":["--sort must be asc or desc: sideways"]},
  "invalid #priority : work-item list --priority someday": {"code":1,"stdout":[],"stderr":["Unknown --priority value: someday. Accepted values: urgent, high, medium, low, nit."]},
  "invalid : work-item list --work-item WI-0999": {"code":1,"stdout":["Work items:","  none"],"stderr":["Finding: Work item not found: WI-0999"]},
  "unknown : work-item list --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item new --title Fixture request --authored-by cli-command-fixture --from-repository fixture-repository": {"code":0,"stdout":["Created WI-0905 in .docs/work-items/WI-0905/work-item-request.md (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0905: request: Fixture request"],"files":{".docs/work-items/WI-0905/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0905/work-item-request.md":"ff2187bcdaae62b248839bdd66e968ef32f21ddb5d6c577e49c2d9284edf502b"}}},
  "json : work-item new --title Fixture request --authored-by cli-command-fixture --from-repository fixture-repository --request Fixture request body. --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-new/v1\",\n  \"workItemId\": \"WI-0905\",\n  \"requestPath\": \".docs/work-items/WI-0905/work-item-request.md\",\n  \"commit\": \"<oid>\",\n  \"message\": \"WI-0905: request: Fixture request\"\n}"],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0905: request: Fixture request"],"files":{".docs/work-items/WI-0905/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0905/work-item-request.md":"79e502f4a6004f30cb13dd8b93041d9cbaa6f6bd4b56b437e2fea1861cd88a25"}}},
  "success #file : work-item new --file request.md": {"code":0,"stdout":["Created WI-0905 in .docs/work-items/WI-0905/work-item-request.md (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0905: request: File fixture request"],"files":{".docs/work-items/WI-0905/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0905/work-item-request.md":"98eb97fcdbb409e0b7a814d2f644f4c060e74527fbd365a528ef37cf7edd8fe2"}}},
  "missing : work-item new --request Fixture request body.": {"code":1,"stdout":[],"stderr":["Missing required argument: title"]},
  "missing : work-item new --title Fixture request --from-repository fixture-repository": {"code":1,"stdout":[],"stderr":["Missing required argument: authored-by"]},
  "missing : work-item new --title Fixture request --authored-by cli-command-fixture": {"code":1,"stdout":[],"stderr":["Missing required argument: from-repository"]},
  "invalid : work-item new --title    ": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid #priority : work-item new --title Fixture request --authored-by cli-command-fixture --from-repository fixture-repository --priority someday": {"code":1,"stdout":[],"stderr":["--priority must be one of urgent, high, medium, low, nit."]},
  "unknown : work-item new --title Fixture request --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item next": {"code":0,"stdout":["Next work item: WI-0901  planned  Fixture WI-0901"],"stderr":[]},
  "json : work-item next --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-next/v3\",\n  \"selection\": \"selected\",\n  \"workItem\": {\n    \"workItemId\": \"WI-0901\",\n    \"status\": \"planned\",\n    \"title\": \"Fixture WI-0901\",\n    \"path\": \".docs/work-items/WI-0901/work-item.json\"\n  },\n  \"skipped\": [],\n  \"findings\": []\n}"],"stderr":[]},
  "unknown : work-item next --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item start --work-item WI-0901": {"code":0,"stdout":["Started WI-0901: committed status active on master (<oid>), created branch WI-0901-fixture, and added its worktree. Work only in the worktree <root>-WI-0901-fixture; do not work in this checkout."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/WI-0901-fixture added","refs/heads/master changed"],"status":[],"commits":["WI-0901: chore(work-item): start processing branch"],"files":{".docs/work-items/WI-0901/work-item.json":"written"},"contents":{".docs/work-items/WI-0901/work-item.json":"dd7a204928fe35eb583a15ff407e3961d9dc771d6350840817b0a7f935d01516"}}},
  "json : work-item start --work-item WI-0901 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/work-item-start/v2\",\n  \"workItemId\": \"WI-0901\",\n  \"started\": true,\n  \"status\": \"active\",\n  \"branch\": \"WI-0901-fixture\",\n  \"primaryCommit\": \"<oid>\",\n  \"worktreePath\": \"<root>-WI-0901-fixture\",\n  \"message\": \"Started WI-0901: committed status active on master (<oid>), created branch WI-0901-fixture, and added its worktree. Work only in the worktree <root>-WI-0901-fixture; do not work in this checkout.\"\n}"],"stderr":[],"effects":{"head":null,"refs":["refs/heads/WI-0901-fixture added","refs/heads/master changed"],"status":[],"commits":["WI-0901: chore(work-item): start processing branch"],"files":{".docs/work-items/WI-0901/work-item.json":"written"},"contents":{".docs/work-items/WI-0901/work-item.json":"dd7a204928fe35eb583a15ff407e3961d9dc771d6350840817b0a7f935d01516"}}},
  "missing : work-item start --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : work-item start --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Cannot start WI-0999: .docs/work-items/WI-0999/work-item.json does not exist, so the work item is request-only (written); only a planned work item can be started."]},
  "unknown : work-item start --work-item WI-0901 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item summary --work-item WI-0902": {"code":0,"stdout":["WI-0902: Exercise installed Git hook wrappers and branch-aware release delivery\nStatus: complete\nObjective: Add end-to-end coverage that installs every documented Git hook wrapper, exercises wrapper dispatch and\nbranch-aware repository operations in disposable repositories, and completes the next computed revision release without\nintroducing a duplicate repository-version source.\n\nType            Status       Title\ntest-strategy   complete     Fixture test strategy\nimplementation  implemented  Implement installed hook and branch-operation exercise coverage\nvalidation      complete     Validate installed hook and branch-operation delivery\ndelivery        complete     Perform the next revision release after hook delivery exercise\n\nGenerate a new .docs/work-items/* in order to test through the newly created webhooks. Ensure they are installed and go\nthrough branch operations followed by a new revision release. Commit the new work item. Implement the new work item and\nperform a release."],"stderr":[]},
  "json : work-item summary --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-summary/v2\",\n  \"workItemId\": \"WI-0902\",\n  \"title\": \"Exercise installed Git hook wrappers and branch-aware release delivery\",\n  \"status\": \"complete\",\n  \"objective\": \"Add end-to-end coverage that installs every documented Git hook wrapper, exercises wrapper dispatch and branch-aware repository operations in disposable repositories, and completes the next computed revision release without introducing a duplicate repository-version source.\",\n  \"tasks\": [\n    {\n      \"taskType\": \"test-strategy\",\n      \"title\": \"Fixture test strategy\",\n      \"status\": \"complete\"\n    },\n    {\n      \"taskType\": \"implementation\",\n      \"title\": \"Implement installed hook and branch-operation exercise coverage\",\n      \"status\": \"implemented\"\n    },\n    {\n      \"taskType\": \"validation\",\n      \"title\": \"Validate installed hook and branch-operation delivery\",\n      \"status\": \"complete\"\n    },\n    {\n      \"taskType\": \"delivery\",\n      \"title\": \"Perform the next revision release after hook delivery exercise\",\n      \"status\": \"complete\"\n    }\n  ],\n  \"source\": \"work-item.json\",\n  \"path\": \".docs/work-items/WI-0902/work-item.json\",\n  \"request\": \"Generate a new .docs/work-items/* in order to test through the newly created webhooks. Ensure they are installed and go through branch operations followed by a new revision release. Commit the new work item. Implement the new work item and perform a release.\"\n}"],"stderr":[]},
  "success #request-only : work-item summary --work-item WI-0904": {"code":0,"stdout":["WI-0904: Request-only fixture\nStatus: written\n\nTasks: none\n\nA request that has not been qualified."],"stderr":[]},
  "missing : work-item summary --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid #malformed : work-item summary --work-item wi-0902": {"code":1,"stdout":[],"stderr":["Invalid work-item ID: wi-0902"]},
  "invalid #not-found : work-item summary --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Work item not found: WI-0999"]},
  "unknown : work-item summary --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success @traced : work-item trace --work-item WI-0905": {"code":0,"stdout":["Trace for WI-0905: 1 rows, 0 gaps, 0 unresolved references","  row WI-0905_REQ_001_AC_001 (WI-0905_REQ_001) WI-0905-10000000_TC-TRACED strategy=WI-0905-10000000 mode=operational level=required implementations=0 markers=0 executions=1(WI-0905-20000000_EXEC-001 passed)"],"stderr":[]},
  "json @traced : work-item trace --work-item WI-0905 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-trace/v2\",\n  \"workItemId\": \"WI-0905\",\n  \"valid\": true,\n  \"rowCount\": 1,\n  \"gapCount\": 0,\n  \"unresolvedReferenceCount\": 0,\n  \"rows\": [\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0905_REQ_001_AC_001\",\n        \"requirementId\": \"WI-0905_REQ_001\"\n      },\n      \"testCase\": {\n        \"id\": \"WI-0905-10000000_TC-TRACED\",\n        \"strategyTaskUid\": \"WI-0905-10000000\",\n        \"defined\": true,\n        \"executionMode\": \"operational\",\n        \"requirementLevel\": \"required\"\n      },\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [\n        {\n          \"taskUid\": \"WI-0905-20000000\",\n          \"id\": \"WI-0905-20000000_EXEC-001\",\n          \"type\": \"operational\",\n          \"status\": \"passed\"\n        }\n      ],\n      \"gaps\": []\n    }\n  ],\n  \"unresolvedReferences\": []\n}"],"stderr":[]},
  "invalid #gaps : work-item trace --work-item WI-0901": {"code":1,"stdout":["Trace for WI-0901: 12 rows, 12 gaps, 0 unresolved references","  row WI-0055_REQ_001_AC_001 (WI-0055_REQ_001) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_001_AC_001 - No test case covers acceptance criterion WI-0055_REQ_001_AC_001 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_001_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_001_AC_002 (WI-0055_REQ_001) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_001_AC_002 - No test case covers acceptance criterion WI-0055_REQ_001_AC_002 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_001_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_001_AC_003 (WI-0055_REQ_001) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_001_AC_003 - No test case covers acceptance criterion WI-0055_REQ_001_AC_003 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_001_AC_003, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_002_AC_001 (WI-0055_REQ_002) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_002_AC_001 - No test case covers acceptance criterion WI-0055_REQ_002_AC_001 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_002_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_002_AC_002 (WI-0055_REQ_002) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_002_AC_002 - No test case covers acceptance criterion WI-0055_REQ_002_AC_002 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_002_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_002_AC_003 (WI-0055_REQ_002) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_002_AC_003 - No test case covers acceptance criterion WI-0055_REQ_002_AC_003 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_002_AC_003, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_003_AC_001 (WI-0055_REQ_003) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_003_AC_001 - No test case covers acceptance criterion WI-0055_REQ_003_AC_001 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_003_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_003_AC_002 (WI-0055_REQ_003) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_003_AC_002 - No test case covers acceptance criterion WI-0055_REQ_003_AC_002 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_003_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_003_AC_003 (WI-0055_REQ_003) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_003_AC_003 - No test case covers acceptance criterion WI-0055_REQ_003_AC_003 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_003_AC_003, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_004_AC_001 (WI-0055_REQ_004) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_004_AC_001 - No test case covers acceptance criterion WI-0055_REQ_004_AC_001 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_004_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_005_AC_001 (WI-0055_REQ_005) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_005_AC_001 - No test case covers acceptance criterion WI-0055_REQ_005_AC_001 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_005_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.","  row WI-0055_REQ_005_AC_002 (WI-0055_REQ_005) -","    gap ACCEPTANCE_CRITERION_UNCOVERED WI-0055_REQ_005_AC_002 - No test case covers acceptance criterion WI-0055_REQ_005_AC_002 of WI-0901. Remediation: Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_005_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry."],"stderr":[]},
  "invalid #gaps : work-item trace --work-item WI-0901 --json": {"code":1,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-trace/v2\",\n  \"workItemId\": \"WI-0901\",\n  \"valid\": false,\n  \"rowCount\": 12,\n  \"gapCount\": 12,\n  \"unresolvedReferenceCount\": 0,\n  \"rows\": [\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_001_AC_001\",\n        \"requirementId\": \"WI-0055_REQ_001\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_001_AC_001\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_001_AC_001 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_001_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_001_AC_002\",\n        \"requirementId\": \"WI-0055_REQ_001\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_001_AC_002\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_001_AC_002 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_001_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_001_AC_003\",\n        \"requirementId\": \"WI-0055_REQ_001\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_001_AC_003\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_001_AC_003 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_001_AC_003, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_002_AC_001\",\n        \"requirementId\": \"WI-0055_REQ_002\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_002_AC_001\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_002_AC_001 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_002_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_002_AC_002\",\n        \"requirementId\": \"WI-0055_REQ_002\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_002_AC_002\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_002_AC_002 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_002_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_002_AC_003\",\n        \"requirementId\": \"WI-0055_REQ_002\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_002_AC_003\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_002_AC_003 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_002_AC_003, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_003_AC_001\",\n        \"requirementId\": \"WI-0055_REQ_003\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_003_AC_001\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_003_AC_001 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_003_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_003_AC_002\",\n        \"requirementId\": \"WI-0055_REQ_003\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_003_AC_002\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_003_AC_002 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_003_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_003_AC_003\",\n        \"requirementId\": \"WI-0055_REQ_003\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_003_AC_003\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_003_AC_003 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_003_AC_003, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_004_AC_001\",\n        \"requirementId\": \"WI-0055_REQ_004\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_004_AC_001\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_004_AC_001 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_004_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_005_AC_001\",\n        \"requirementId\": \"WI-0055_REQ_005\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_005_AC_001\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_005_AC_001 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_005_AC_001, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    },\n    {\n      \"acceptanceCriterion\": {\n        \"id\": \"WI-0055_REQ_005_AC_002\",\n        \"requirementId\": \"WI-0055_REQ_005\"\n      },\n      \"testCase\": null,\n      \"testImplementations\": [],\n      \"markers\": {\n        \"count\": 0,\n        \"locations\": []\n      },\n      \"executions\": [],\n      \"gaps\": [\n        {\n          \"code\": \"ACCEPTANCE_CRITERION_UNCOVERED\",\n          \"acceptanceCriterionId\": \"WI-0055_REQ_005_AC_002\",\n          \"testCaseId\": null,\n          \"message\": \"No test case covers acceptance criterion WI-0055_REQ_005_AC_002 of WI-0901.\",\n          \"remediation\": \"Add a test-strategy input of kind acceptanceCriterion whose ref resolves to WI-0901#work-item.json#acceptance-criterion/WI-0055_REQ_005_AC_002, map it from a strategy requirement, and list that requirement with a covering test case in a coverage entry.\"\n        }\n      ]\n    }\n  ],\n  \"unresolvedReferences\": []\n}"],"stderr":[]},
  "missing : work-item trace --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid #malformed : work-item trace --work-item wi-0902": {"code":1,"stdout":[],"stderr":["Invalid work-item ID: wi-0902"]},
  "invalid #not-found : work-item trace --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Work item not found: WI-0999"]},
  "invalid #request-only : work-item trace --work-item WI-0904": {"code":1,"stdout":[],"stderr":["Work item WI-0904 is request-only: .docs/work-items/WI-0904/work-item-request.md exists but work-item.json does not. Qualify the work item before running work-item trace."]},
  "invalid #duplicate : work-item trace --work-item WI-0902 --work-item WI-0902": {"code":1,"stdout":[],"stderr":["Duplicate --work-item option. Usage: sdlc work-item trace --work-item <work-item> [--repository-root <path>] [--json]"]},
  "unknown : work-item trace --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "success : work-item validate --work-item WI-0902": {"code":0,"stdout":["Work item validation for WI-0902: passed","  Objects: 5/5 valid","  PASS work-item .docs/work-items/WI-0902/work-item.json","  PASS task .docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml","  PASS task .docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml","  PASS task .docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml","  PASS task .docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml"],"stderr":[]},
  "json : work-item validate --work-item WI-0902 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/work-item-validation/v2\",\n  \"workItemId\": \"WI-0902\",\n  \"valid\": true,\n  \"objectCount\": 5,\n  \"validObjectCount\": 5,\n  \"invalidObjectCount\": 0,\n  \"objects\": [\n    {\n      \"path\": \".docs/work-items/WI-0902/work-item.json\",\n      \"schema\": \"sdlc/stat/v1\",\n      \"repositoryPath\": \".docs/work-items/WI-0902/work-item.json\",\n      \"fullPath\": \"<root>/.docs/work-items/WI-0902/work-item.json\",\n      \"tracked\": true,\n      \"objectKind\": \"file\",\n      \"ref\": \"WI-0902#work-item.json#work-item/WI-0902\",\n      \"objectType\": \"work-item\",\n      \"objectSchemaPath\": \"schemas/work-item/v3/work-item.schema.json\",\n      \"valid\": true,\n      \"findings\": [],\n      \"schemaFindings\": [],\n      \"referenceFindings\": [],\n      \"remediation\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"schema\": \"sdlc/stat/v1\",\n      \"repositoryPath\": \".docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"fullPath\": \"<root>/.docs/work-items/WI-0902/steps/WI-0902-05000000-test-strategy.yaml\",\n      \"tracked\": true,\n      \"objectKind\": \"file\",\n      \"ref\": \"WI-0902#steps/WI-0902-05000000-test-strategy.yaml#task/WI-0902-05000000\",\n      \"objectType\": \"task\",\n      \"objectSchemaPath\": \"schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json\",\n      \"taskUid\": \"WI-0902-05000000\",\n      \"valid\": true,\n      \"findings\": [],\n      \"schemaFindings\": [],\n      \"referenceFindings\": [\n        {\n          \"path\": \"$.task.intent.inputs[0].ref\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.fixtures[0].sourceRefs[0]\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        }\n      ],\n      \"remediation\": [],\n      \"identifierFindings\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"schema\": \"sdlc/stat/v1\",\n      \"repositoryPath\": \".docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"fullPath\": \"<root>/.docs/work-items/WI-0902/steps/WI-0902-10000000-implementation.yaml\",\n      \"tracked\": true,\n      \"objectKind\": \"file\",\n      \"ref\": \"WI-0902#steps/WI-0902-10000000-implementation.yaml#task/WI-0902-10000000\",\n      \"objectType\": \"task\",\n      \"objectSchemaPath\": \"schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json\",\n      \"taskUid\": \"WI-0902-10000000\",\n      \"valid\": true,\n      \"findings\": [],\n      \"schemaFindings\": [],\n      \"referenceFindings\": [\n        {\n          \"path\": \"$.task.intent.inputs[0].ref\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.inputs[1].ref\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_002\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.objectives[0].testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.objectives[1].testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.implementation.testImplementations[0].testCaseRef\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.implementation.testImplementations[1].testCaseRef\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.verification.tests[0].testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.verification.tests[0].testCaseRefs[1]\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.verification.tests[1].testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.verification.tests[2].testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        }\n      ],\n      \"remediation\": [],\n      \"identifierFindings\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"schema\": \"sdlc/stat/v1\",\n      \"repositoryPath\": \".docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"fullPath\": \"<root>/.docs/work-items/WI-0902/steps/WI-0902-11000000-validation.yaml\",\n      \"tracked\": true,\n      \"objectKind\": \"file\",\n      \"ref\": \"WI-0902#steps/WI-0902-11000000-validation.yaml#task/WI-0902-11000000\",\n      \"objectType\": \"task\",\n      \"objectSchemaPath\": \"schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json\",\n      \"taskUid\": \"WI-0902-11000000\",\n      \"valid\": true,\n      \"findings\": [],\n      \"schemaFindings\": [],\n      \"referenceFindings\": [\n        {\n          \"path\": \"$.task.intent.inputs[0].ref\",\n          \"value\": \"WI-0902-10000000#result/R-001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.inputs[1].ref\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.inputs[2].ref\",\n          \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_002\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.targets[0].ref\",\n          \"value\": \"#repository-state/HEAD\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.objectiveRefs[0]\",\n          \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.objectiveRefs[1]\",\n          \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-002\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-11000000_TC-INSTALLED-HOOKS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.testCaseRefs[1]\",\n          \"value\": \"#test-case/WI-0902-11000000_TC-BRANCH-OPERATIONS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.procedures[0].targetRefs[0]\",\n          \"value\": \"#target/WI-0902-11000000_TARGET-REPOSITORY-001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.procedures[0].objectiveRefs[0]\",\n          \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.procedures[0].objectiveRefs[1]\",\n          \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-002\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.procedures[0].testCaseRefs[0]\",\n          \"value\": \"#test-case/WI-0902-11000000_TC-INSTALLED-HOOKS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.procedures[0].testCaseRefs[1]\",\n          \"value\": \"#test-case/WI-0902-11000000_TC-BRANCH-OPERATIONS\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.executions[0].procedureRef\",\n          \"value\": \"#procedure/WI-0902-11000000_VAL-DELIVERY\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        }\n      ],\n      \"remediation\": [],\n      \"identifierFindings\": []\n    },\n    {\n      \"path\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"schema\": \"sdlc/stat/v1\",\n      \"repositoryPath\": \".docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"fullPath\": \"<root>/.docs/work-items/WI-0902/steps/WI-0902-12000000-release.yaml\",\n      \"tracked\": true,\n      \"objectKind\": \"file\",\n      \"ref\": \"WI-0902#steps/WI-0902-12000000-release.yaml#task/WI-0902-12000000\",\n      \"objectType\": \"task\",\n      \"objectSchemaPath\": \"schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json\",\n      \"taskUid\": \"WI-0902-12000000\",\n      \"valid\": true,\n      \"findings\": [],\n      \"schemaFindings\": [],\n      \"referenceFindings\": [\n        {\n          \"path\": \"$.task.intent.inputs[0].ref\",\n          \"value\": \"WI-0902-11000000#result/WI-0902-11000000_R-001\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.intent.inputs[1].ref\",\n          \"value\": \"#repository-state/HEAD\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        },\n        {\n          \"path\": \"$.task.result.executions[0].procedureRef\",\n          \"value\": \"#procedure/WI-0902-12000000_PROC-COMPUTE\",\n          \"category\": \"target\",\n          \"syntaxValid\": true,\n          \"resolved\": true,\n          \"reason\": \"Reference syntax and local target resolved successfully.\",\n          \"remediation\": \"No remediation required.\"\n        }\n      ],\n      \"remediation\": [],\n      \"identifierFindings\": []\n    }\n  ],\n  \"findings\": [],\n  \"scope\": \"work-item\",\n  \"referenceCount\": 29,\n  \"validReferenceCount\": 29,\n  \"invalidReferenceCount\": 0,\n  \"unresolvedReferenceCount\": 0,\n  \"pendingReferenceCount\": 0,\n  \"references\": [\n    {\n      \"path\": \"$.task.intent.inputs[0].ref\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.fixtures[0].sourceRefs[0]\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[0].ref\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[1].ref\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_002\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.objectives[0].testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.objectives[1].testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.implementation.testImplementations[0].testCaseRef\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.implementation.testImplementations[1].testCaseRef\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.verification.tests[0].testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.verification.tests[0].testCaseRefs[1]\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.verification.tests[1].testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-BRANCH-OPERATIONS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.verification.tests[2].testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-10000000_TC-INSTALLED-HOOKS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[0].ref\",\n      \"value\": \"WI-0902-10000000#result/R-001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[1].ref\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[2].ref\",\n      \"value\": \"WI-0902#work-item.json#requirement/WI-0902_REQ_002\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.targets[0].ref\",\n      \"value\": \"#repository-state/HEAD\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.objectiveRefs[0]\",\n      \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.objectiveRefs[1]\",\n      \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-002\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-11000000_TC-INSTALLED-HOOKS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.testCaseRefs[1]\",\n      \"value\": \"#test-case/WI-0902-11000000_TC-BRANCH-OPERATIONS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.procedures[0].targetRefs[0]\",\n      \"value\": \"#target/WI-0902-11000000_TARGET-REPOSITORY-001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.procedures[0].objectiveRefs[0]\",\n      \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.procedures[0].objectiveRefs[1]\",\n      \"value\": \"WI-0902-10000000#intent/objectives/WI-0902-10000000_OBJ-002\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.procedures[0].testCaseRefs[0]\",\n      \"value\": \"#test-case/WI-0902-11000000_TC-INSTALLED-HOOKS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.procedures[0].testCaseRefs[1]\",\n      \"value\": \"#test-case/WI-0902-11000000_TC-BRANCH-OPERATIONS\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.executions[0].procedureRef\",\n      \"value\": \"#procedure/WI-0902-11000000_VAL-DELIVERY\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[0].ref\",\n      \"value\": \"WI-0902-11000000#result/WI-0902-11000000_R-001\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.intent.inputs[1].ref\",\n      \"value\": \"#repository-state/HEAD\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    },\n    {\n      \"path\": \"$.task.result.executions[0].procedureRef\",\n      \"value\": \"#procedure/WI-0902-12000000_PROC-COMPUTE\",\n      \"category\": \"target\",\n      \"syntaxValid\": true,\n      \"resolved\": true,\n      \"reason\": \"Reference syntax and local target resolved successfully.\",\n      \"remediation\": \"No remediation required.\"\n    }\n  ],\n  \"branch\": {\n    \"currentBranch\": \"master\",\n    \"detachedHead\": false,\n    \"mergeTargetBranch\": \"master\",\n    \"contextBranch\": \"WI-0902-hook-delivery-tests\",\n    \"mergeTargetLocal\": true,\n    \"mergeTargetRemote\": false,\n    \"remotes\": []\n  },\n  \"delivery\": {\n    \"primaryBranch\": \"master\",\n    \"tagRequired\": true,\n    \"expectedVersion\": null,\n    \"findings\": []\n  }\n}"],"stderr":[]},
  "missing : work-item validate --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid : work-item validate --work-item WI-0904": {"code":1,"stdout":[],"stderr":["Work item WI-0904 is request-only: .docs/work-items/WI-0904/work-item-request.md exists but work-item.json does not. Qualify the work item before running work-item validate."]},
  "unknown : work-item validate --work-item WI-0902 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : hook precommit testCase --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : hook precommit testCase -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : hook precommit testCase --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : hook precommit testCase --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : hook precommit testCase --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : ref migrate-task-local-up --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref migrate-task-local-up -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : ref migrate-task-local-up --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref migrate-task-local-up --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : ref migrate-task-local-up --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : ref migrate-work-item-up --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref migrate-work-item-up -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : ref migrate-work-item-up --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref migrate-work-item-up --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : ref migrate-work-item-up --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : ref resolve --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref resolve -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : ref resolve --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref resolve --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : ref resolve --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : ref validate --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref validate -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : ref validate --ref WI-0902#work-item.json#requirement/WI-0902_REQ_001 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref validate --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : ref validate --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : repository info --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : repository info -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : repository info --path notes.txt --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : repository info --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : repository info --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : stat --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : stat -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : stat --path notes.txt --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : stat --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : stat --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : task data --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task data -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : task data --task WI-0902-05000000 --path /result/status --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task data --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : task data --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : task linearize --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task linearize -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : task linearize --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task linearize --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : task linearize --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : task list --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task list -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : task list --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task list --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : task list --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : task next --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task next -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : task next --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task next --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : task next --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : task validate --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task validate -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : task validate --task WI-0902-05000000 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task validate --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : task validate --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item amendments --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item amendments -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item amendments --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item amendments --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help #valid-options : work-item amendments --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item data --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item data -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item data --work-item WI-0902 --path /title --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item data --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item data --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item dispatch --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item dispatch -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item dispatch --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item dispatch --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item dispatch --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item list --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item list -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item list --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item list --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item list --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item new --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item new -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item new --title Fixture request --authored-by cli-command-fixture --from-repository fixture-repository --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item new --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item new --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item next --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item next -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item next --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item next --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item next --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item start --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item start -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item start --work-item WI-0901 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item start --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item start --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item summary --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item summary -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item summary --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item summary --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item summary --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item trace --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item trace -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help @traced #valid-options : work-item trace --work-item WI-0905 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item trace --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item trace --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item validate --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item validate -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item validate --work-item WI-0902 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item validate --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item validate --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : (none)": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus","Run \"sdlc --help\" to see available options."]},
  "help : hook --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : hook -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : hook help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help hook": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : hook --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "control : hook bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus"]},
  "help : hook precommit --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : hook precommit -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : hook precommit help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help hook precommit": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : hook precommit --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "control : hook precommit bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus"]},
  "help : ref --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : ref help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help ref": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : ref --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus","Run \"sdlc --help\" to see available options."]},
  "control : ref bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus","Run \"sdlc --help\" to see available options."]},
  "help : repository --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : repository -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : repository help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help repository": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : repository --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus","Run \"sdlc --help\" to see available options."]},
  "control : repository bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus","Run \"sdlc --help\" to see available options."]},
  "help : task --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : task help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help task": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : task --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus","Run \"sdlc --help\" to see available options."]},
  "control : task bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus","Run \"sdlc --help\" to see available options."]},
  "help : work-item --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : --help work-item": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item --bogus": {"code":2,"stdout":[],"stderr":["Unknown option: --bogus","Run \"sdlc --help\" to see available options."]},
  "control : work-item bogus": {"code":2,"stdout":[],"stderr":["Unknown option: bogus","Run \"sdlc --help\" to see available options."]},
  "control : stat -- --help": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "help #token : hook precommit testCase help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : ref migrate-task-local-up help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : ref migrate-work-item-up help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : ref resolve help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : ref validate help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : repository info help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : stat help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : task data help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : task linearize help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : task list help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : task next help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : task validate help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item amendments help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item data help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item dispatch help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item list help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item new help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item next help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item start help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item summary help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item trace help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #token : work-item validate help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "success : work-item new edit --work-item WI-0904 --title Edited fixture request": {"code":0,"stdout":["Edited the WI-0904 request on master in .docs/work-items/WI-0904/work-item-request.md (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0904: request(edit): Edited fixture request"],"files":{".docs/work-items/WI-0904/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0904/work-item-request.md":"35e0f0039adad27d5308cf050df15f0031516d701478b2270af17258477dfe7e"}}},
  "success #unchanged : work-item new edit --work-item WI-0904 --title Request-only fixture": {"code":0,"stdout":["The WI-0904 request on master already has this content; nothing was committed."],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "success #request : work-item new edit --work-item WI-0904 --request Edited fixture body.": {"code":0,"stdout":["Edited the WI-0904 request on master in .docs/work-items/WI-0904/work-item-request.md (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0904: request(edit): Request-only fixture"],"files":{".docs/work-items/WI-0904/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0904/work-item-request.md":"7cc8a0e9d3645c5149298f75b85f7c6de5bd522b2539e3047c11ec7e98b26b11"}}},
  "json : work-item new edit --work-item WI-0904 --request Edited fixture body. --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-new-edit/v1\",\n  \"workItemId\": \"WI-0904\",\n  \"requestPath\": \".docs/work-items/WI-0904/work-item-request.md\",\n  \"fields\": [\n    \"request\"\n  ],\n  \"changed\": true,\n  \"commit\": \"<oid>\",\n  \"message\": \"WI-0904: request(edit): Request-only fixture\"\n}"],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0904: request(edit): Request-only fixture"],"files":{".docs/work-items/WI-0904/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0904/work-item-request.md":"7cc8a0e9d3645c5149298f75b85f7c6de5bd522b2539e3047c11ec7e98b26b11"}}},
  "missing : work-item new edit --title Edited fixture request": {"code":1,"stdout":[],"stderr":["Missing required argument: work-item"]},
  "missing : work-item new edit --work-item WI-0904": {"code":1,"stdout":[],"stderr":["--title, --request, --add-dependency, or --remove-dependency is required."]},
  "missing : work-item new edit --work-item WI-0904 --json": {"code":1,"stdout":[],"stderr":["--title, --request, --add-dependency, or --remove-dependency is required."]},
  "missing #add-dependency : work-item new edit --work-item WI-0904": {"code":1,"stdout":[],"stderr":["--title, --request, --add-dependency, or --remove-dependency is required."]},
  "missing #remove-dependency : work-item new edit --work-item WI-0904": {"code":1,"stdout":[],"stderr":["--title, --request, --add-dependency, or --remove-dependency is required."]},
  "invalid #malformed : work-item new edit --work-item wi-0904 --title Edited fixture request": {"code":1,"stdout":[],"stderr":["--work-item must be a work-item identifier such as WI-0001: \"wi-0904\""]},
  "invalid #no-request : work-item new edit --work-item WI-0902 --title Edited fixture request": {"code":1,"stdout":[],"stderr":["WI-0902 has no request on master: .docs/work-items/WI-0902/work-item-request.md"]},
  "invalid #empty-title : work-item new edit --work-item WI-0904 --title    ": {"code":1,"stdout":[],"stderr":["--title requires a non-empty title."]},
  "unknown #priority : work-item new edit --work-item WI-0904 --title Edited fixture request --priority high": {"code":1,"stdout":[],"stderr":["Unknown option: --priority"]},
  "unknown : work-item new edit --work-item WI-0904 --title Edited fixture request --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item new edit --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item new edit -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item new edit --work-item WI-0904 --title Edited fixture request --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item new edit --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item new edit --bogus": {"code":1,"stdout":[],"stderr":["Missing required argument: work-item","Unknown option: --bogus"]},
  "help #token : work-item new edit help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "success : work-item update-dependents": {"code":0,"stdout":["Wrote .docs/work-item-dependents.json; its content changed."],"stderr":[],"effects":{"head":null,"refs":[],"status":["?? .docs/work-item-dependents.json"],"commits":[],"files":{".docs/work-item-dependents.json":"written"},"contents":{".docs/work-item-dependents.json":"a516b020ed5fb4f1e93d89d4f896ee359c616ecfe8f0c01541d0a119f12b179e"}}},
  "unknown : work-item update-dependents --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item update-dependents --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item update-dependents -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item update-dependents --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item update-dependents --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item update-dependents --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help #token : work-item update-dependents help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "success @prioritized : work-item update-priority --work-item WI-0906 --priority high": {"code":0,"stdout":["Set the priority of WI-0906 to high on master (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0906: chore(work-item): set priority to high"],"files":{".docs/work-items/WI-0906/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0906/work-item-request.md":"b9eecf758d8ef93131b5dd2cf0c35767b2b2543efed501682daaf5c601f0bbb4"}}},
  "success @prioritized #unchanged : work-item update-priority --work-item WI-0906 --priority medium": {"code":0,"stdout":["WI-0906 already has priority medium; nothing was committed."],"stderr":[],"effects":{"head":null,"refs":[],"status":[],"commits":[],"files":{},"contents":{}}},
  "json @prioritized : work-item update-priority --work-item WI-0906 --priority low --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-update-priority/v1\",\n  \"workItemId\": \"WI-0906\",\n  \"priority\": \"low\",\n  \"changed\": true,\n  \"branches\": [\n    {\n      \"branch\": \"master\",\n      \"commit\": \"<oid>\",\n      \"paths\": [\n        \".docs/work-items/WI-0906/work-item-request.md\"\n      ]\n    }\n  ],\n  \"message\": \"WI-0906: chore(work-item): set priority to low\"\n}"],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0906: chore(work-item): set priority to low"],"files":{".docs/work-items/WI-0906/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0906/work-item-request.md":"f53a5f5fda900363cb09deb113e17467df2f03d5fdbfbf13de2f5cdcdf63f1d3"}}},
  "missing : work-item update-priority --priority high": {"code":1,"stdout":[],"stderr":["Missing required argument: work-item"]},
  "missing : work-item update-priority --work-item WI-0904 --json": {"code":1,"stdout":[],"stderr":["Missing required argument: priority"]},
  "invalid #malformed : work-item update-priority --work-item wi-0904 --priority high": {"code":1,"stdout":[],"stderr":["--work-item must be a work-item identifier such as WI-0001: \"wi-0904\""]},
  "invalid #priority : work-item update-priority --work-item WI-0904 --priority someday": {"code":1,"stdout":[],"stderr":["--priority must be one of urgent, high, medium, low, nit."]},
  "invalid #duplicate : work-item update-priority --work-item WI-0904 --priority high --priority low": {"code":1,"stdout":[],"stderr":["Duplicate --priority option."]},
  "invalid #no-request : work-item update-priority --work-item WI-0902 --priority high": {"code":1,"stdout":[],"stderr":["WI-0902 has no request on master: .docs/work-items/WI-0902/work-item-request.md; nothing was changed."]},
  "invalid #legacy-request : work-item update-priority --work-item WI-0904 --priority high": {"code":1,"stdout":[],"stderr":["WI-0904 is request-only and its request .docs/work-items/WI-0904/work-item-request.md on master is a legacy \"# <title>\" document, which states no priority; nothing was changed."]},
  "unknown : work-item update-priority --work-item WI-0904 --priority high --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item update-priority --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item update-priority -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help @prioritized #valid-options : work-item update-priority --work-item WI-0906 --priority high --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item update-priority --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item update-priority --bogus": {"code":1,"stdout":[],"stderr":["Missing required arguments: work-item, priority","Unknown option: --bogus"]},
  "help #token : work-item update-priority help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "success : work-item withdraw --work-item WI-0904": {"code":0,"stdout":["Withdrew WI-0904 on master in .docs/work-items/WI-0904/work-item-request.md (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0904: withdraw: Request-only fixture"],"files":{".docs/work-items/WI-0904/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0904/work-item-request.md":"73912b9af0e05e482885449aecca1511e02c6cd0e0048e36f1a3d2e3f2c25c15"}}},
  "success #planned : work-item withdraw --work-item WI-0901 --reason Fixture reason.": {"code":0,"stdout":["Withdrew WI-0901 on master in .docs/work-items/WI-0901/work-item.json (<oid>)."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0901: withdraw: Fixture WI-0901"],"files":{".docs/work-items/WI-0901/work-item.json":"written"},"contents":{".docs/work-items/WI-0901/work-item.json":"7b8e459b27ad738be8fa11d4c1091bf763be4a7218a17389b554ff13eec01a5b"}}},
  "json : work-item withdraw --work-item WI-0904 --reason Fixture reason. --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-withdraw/v1\",\n  \"workItemId\": \"WI-0904\",\n  \"path\": \".docs/work-items/WI-0904/work-item-request.md\",\n  \"changed\": true,\n  \"commit\": \"<oid>\",\n  \"message\": \"WI-0904: withdraw: Request-only fixture\\n\\nFixture reason.\"\n}"],"stderr":[],"effects":{"head":null,"refs":["refs/heads/master changed"],"status":[],"commits":["WI-0904: withdraw: Request-only fixture"],"files":{".docs/work-items/WI-0904/work-item-request.md":"written"},"contents":{".docs/work-items/WI-0904/work-item-request.md":"73912b9af0e05e482885449aecca1511e02c6cd0e0048e36f1a3d2e3f2c25c15"}}},
  "missing : work-item withdraw --json": {"code":1,"stdout":[],"stderr":["Missing required argument: work-item"]},
  "invalid #malformed : work-item withdraw --work-item wi-0904": {"code":1,"stdout":[],"stderr":["--work-item must be a work-item identifier such as WI-0001: \"wi-0904\""]},
  "invalid #no-record : work-item withdraw --work-item WI-0999": {"code":1,"stdout":[],"stderr":["WI-0999 has no work-item.json or request on master: .docs/work-items/WI-0999"]},
  "invalid #complete : work-item withdraw --work-item WI-0902": {"code":1,"stdout":[],"stderr":["WI-0902 is complete; only a request-only or planned work item can be withdrawn, and nothing was changed."]},
  "invalid #empty-reason : work-item withdraw --work-item WI-0904 --reason    ": {"code":1,"stdout":[],"stderr":["--reason requires a non-empty reason when supplied."]},
  "invalid #duplicate : work-item withdraw --work-item WI-0904 --reason First. --reason Second.": {"code":1,"stdout":[],"stderr":["Duplicate --reason option."]},
  "unknown : work-item withdraw --work-item WI-0904 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item withdraw --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item withdraw -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help #valid-options : work-item withdraw --work-item WI-0904 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item withdraw --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item withdraw --bogus": {"code":1,"stdout":[],"stderr":["Missing required argument: work-item","Unknown option: --bogus"]},
  "help #token : work-item withdraw help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "success @abandonable : work-item abandon --work-item WI-0907": {"code":0,"stdout":["Abandoned WI-0907: committed status abandoned on master (<oid>), removed the worktree <root>-WI-0907-fixture, and deleted branch WI-0907-fixture at <oid>; `git branch WI-0907-fixture <oid>` recreates it."],"stderr":[],"effects":{"head":null,"refs":["refs/heads/WI-0907-fixture removed","refs/heads/master changed"],"status":[],"commits":["WI-0907: chore(work-item): abandon work item"],"files":{".docs/work-items/WI-0907/work-item.json":"written"},"contents":{".docs/work-items/WI-0907/work-item.json":"55ae1a32d708f6a02cb06f0de25a06ebc76fb2373e51223c375c0a47e3e09065"}}},
  "json @abandonable : work-item abandon --work-item WI-0907 --json": {"code":0,"stdout":["{\n  \"schema\": \"https://schemas.handschuh.dev/sdlc/cli-work-item-abandon/v1\",\n  \"workItemId\": \"WI-0907\",\n  \"status\": \"abandoned\",\n  \"branch\": \"WI-0907-fixture\",\n  \"branchTip\": \"<oid>\",\n  \"primaryCommit\": \"<oid>\",\n  \"worktreePath\": \"<root>-WI-0907-fixture\",\n  \"message\": \"Abandoned WI-0907: committed status abandoned on master (<oid>), removed the worktree <root>-WI-0907-fixture, and deleted branch WI-0907-fixture at <oid>; `git branch WI-0907-fixture <oid>` recreates it.\"\n}"],"stderr":[],"effects":{"head":null,"refs":["refs/heads/WI-0907-fixture removed","refs/heads/master changed"],"status":[],"commits":["WI-0907: chore(work-item): abandon work item"],"files":{".docs/work-items/WI-0907/work-item.json":"written"},"contents":{".docs/work-items/WI-0907/work-item.json":"55ae1a32d708f6a02cb06f0de25a06ebc76fb2373e51223c375c0a47e3e09065"}}},
  "missing : work-item abandon --json": {"code":1,"stdout":[],"stderr":["<usage>"]},
  "invalid #not-active : work-item abandon --work-item WI-0901": {"code":1,"stdout":[],"stderr":["Cannot abandon WI-0901: its status on master is planned; only an active work item can be abandoned."]},
  "invalid #not-found : work-item abandon --work-item WI-0999": {"code":1,"stdout":[],"stderr":["Cannot abandon WI-0999: .docs/work-items/WI-0999/work-item.json does not exist, so the work item is missing or request-only (written); only an active work item can be abandoned."]},
  "invalid #duplicate : work-item abandon --work-item WI-0901 --work-item WI-0901": {"code":1,"stdout":[],"stderr":["Duplicate --work-item option."]},
  "unknown : work-item abandon --work-item WI-0901 --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help : work-item abandon --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item abandon -h": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help @abandonable #valid-options : work-item abandon --work-item WI-0907 --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "help : work-item abandon --bogus --help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
  "control : work-item abandon --bogus": {"code":1,"stdout":[],"stderr":["Unknown option: --bogus"]},
  "help #token : work-item abandon help": {"code":0,"stdoutEmpty":false,"stderrEmpty":true},
};
