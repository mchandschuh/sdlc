/**
 * WI-0050 collection-list removal tests.
 *
 * The collection-list API (src/core/collection-list.ts, `sdlc work-item <collection> list`,
 * `sdlc task <collection> list`, their parameterized runner registration, and the
 * collection-list v1 response schema) is removed in favor of the WI-0045 `work-item data` and
 * `task data` commands. These tests prove the removal, the replacement read for each of the 53
 * former collection registrations, and that the remaining commands still work.
 *
 * CLI cases run `main()` inside temporary Git repositories whose records are generated here. Static
 * scans read only src/, tests/, scripts/, schemas/, .claude/agents/, SKILL.md, and README.md of this
 * repository, never its .docs/work-items. HOME points at an empty temporary directory and
 * SDLC_CONFIG is unset, so no user configuration is read.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { runDiscoveredCommands } from '../src/cli/command-runner.js';
import { discoverCommands, enumerateCommandFiles } from '../src/cli/command-discovery.js';
import { discoverReferenceSchemas } from '../src/core/reference.js';
import { storedWorkItemFixtures } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thisFile = fileURLToPath(import.meta.url);
const mainModuleUrl = new URL('../src/cli/main.ts', import.meta.url).href;

/** Removed names, built from fragments so this file never matches its own scans. */
const REMOVED_MODULE = ['collection', 'list'].join('-');
const REMOVED_SCHEMA_PATTERNS = [`${REMOVED_MODULE}/v1`, `sdlc-${REMOVED_MODULE}`];
const REMOVED_EXPORTS = [
  ['list', 'Collection'],
  ['list', 'WorkItem', 'Collection'],
  ['list', 'Task', 'Collection'],
  ['collection', 'Definitions'],
  ['collection', 'NamesForCommand'],
  ['resolve', 'CollectionDefinition'],
  ['format', 'HumanItem'],
  ['project', 'HumanItem'],
  ['read', 'CollectionPath'],
  ['COLLECTION', 'LIST', 'SCHEMA'],
].map((parts) => parts.join(parts[0] === 'COLLECTION' ? '_' : ''));
const REMOVED_SOURCE_FILES = [
  `src/core/${REMOVED_MODULE}.ts`,
  `src/cli/commands/work-item/${REMOVED_MODULE}.command.ts`,
  `src/cli/commands/task/${REMOVED_MODULE}.command.ts`,
];

/**
 * Time limit for the tests that run the CLI in process against a temporary Git repository (FIND-012).
 * Measured at 0.3 to 5 s under orchestrator load averages of 12 to 78, where vitest's 5000 ms default timed
 * out and left a still-running main() sharing this file's console spies and working directory with the
 * next test. 60 s is over ten times the slowest measurement; a timeout here means a hang, not load.
 */
const PROCESS_TEST_TIMEOUT_MS = 60_000;
const temporaryDirectories: string[] = [];
const savedEnvironment: Record<string, string | undefined> = {};
let gitEnvironment: NodeJS.ProcessEnv = {};

interface SyntheticCall {
  readonly command: string;
  readonly name: unknown;
}

declare global {
  // Handlers of the synthetic command modules record their invocations here.
  var __wi0050SyntheticCalls: SyntheticCall[] | undefined;
}

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-wi0050-home-'));
  temporaryDirectories.push(home);
  for (const key of ['HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
  gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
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
  globalThis.__wi0050SyntheticCalls = undefined;
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment });
  return stdout;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run the CLI with captured console output, from `cwd` when given (restored afterwards). */
async function run(args: readonly string[], cwd?: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    if (cwd) process.chdir(cwd);
    const code = await main(args);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

/** Run the CLI and parse its stdout as one JSON document. */
async function runJson(args: readonly string[], cwd: string): Promise<{ readonly code: number; readonly value: any; readonly stderr: string[] }> {
  const result = await run(args, cwd);
  expect(result.code, `${args.join(' ')}: ${result.stderr.join('\n')}${result.stdout.join('\n').slice(0, 4000)}`).toBe(0);
  return { code: result.code, value: JSON.parse(result.stdout.join('\n')), stderr: result.stderr };
}

async function filesUnder(directory: string, accept: (path: string) => boolean): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      files.push(...await filesUnder(path, accept));
    } else if (entry.isFile() && accept(path)) files.push(path);
  }
  return files.sort();
}

async function fileHashes(root: string, directory = root): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git' && directory === root) continue;
      Object.assign(hashes, await fileHashes(root, path));
    } else if (entry.isFile()) {
      hashes[relative(root, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  }
  return Object.fromEntries(Object.entries(hashes).sort(([left], [right]) => left.localeCompare(right)));
}

/** Every file's bytes, `git status --porcelain`, and every Git reference. */
async function snapshot(root: string): Promise<unknown> {
  return {
    files: await fileHashes(root),
    status: await git(root, ['status', '--porcelain', '--ignored']),
    refs: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    head: (await git(root, ['symbolic-ref', 'HEAD'])).trim(),
  };
}

// ---------------------------------------------------------------------------------------------
// FIX-TEMP-REPO: a qualified work-item v3 WI-0001 with a test-strategy, an implementation, and a
// delivery task, all planned, cloned from the stored WI-0055 fixture record.
// ---------------------------------------------------------------------------------------------

const FIXTURE_WORK_ITEM = 'WI-0001';
const STRATEGY_TASK = 'WI-0001-10000000';
const IMPLEMENTATION_TASK = 'WI-0001-20000000';
const DELIVERY_TASK = 'WI-0001-90000000';
const FIXTURE_REQUIREMENT = 'WI-0001_REQ_001';
const FIXTURE_ACCEPTANCE_CRITERION = 'WI-0001_REQ_001_AC_001';

function taskEnvelope(workItemId: string, orderKey: string, taskType: string, extra: Record<string, unknown>, task: Record<string, unknown>): Record<string, unknown> {
  const schema = `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId,
    taskUid: `${workItemId}-${orderKey}`,
    orderKey,
    parentTaskUid: null,
    taskType,
    processingStatus: 'unprocessed',
    title: `Fixture ${taskType} task`,
    objective: `Fixture ${taskType} objective.`,
    references: { required: [], informational: [] },
    dependsOn: [],
    ...extra,
    task: {
      status: 'planned',
      taskSchema: schema,
      intentSchema: `${schema}#/properties/intent`,
      resultSchema: `${schema}#/properties/result`,
      ...task,
    },
  };
}

const FIXTURE_GOVERNANCE = {
  schema: 'https://schemas.handschuh.dev/sdlc/task-governance/v1',
  ownedPaths: ['src/'],
  commitSubject: 'WI-0001: feat(fixture): implement',
  commitBody: { requiredSections: ['Why', 'What'] },
  validationProcedures: [{ id: 'tests', executable: 'npm', arguments: ['test'], expectedExitCode: 0 }],
  requiredForExecution: true,
};

async function tempRepository(): Promise<string> {
  const root = await temporaryDirectory('sdlc-wi0050-temp-repo-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.name', 'collection removal tests']);
  await git(root, ['config', 'user.email', 'collection-removal-tests@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  const record = JSON.parse(await readFile(join(storedWorkItemFixtures, 'WI-0055', 'work-item.json'), 'utf8')) as Record<string, any>;
  delete record.dependsOn;
  record.workItemId = FIXTURE_WORK_ITEM;
  record.status = 'planned';
  record.title = 'Fixture WI-0001';
  record.repository = { root, authority: 'local' };
  record.context.branch = { name: 'WI-0001-fixture', created: false, rationale: 'Fixture context branch.' };
  record.stepsPath = `.docs/work-items/${FIXTURE_WORK_ITEM}/steps/`;
  record.requirements = {
    items: [{
      id: FIXTURE_REQUIREMENT,
      name: 'fixture-requirement',
      description: 'Fixture requirement.',
      reason: 'Fixture reason.',
      acceptanceCriteria: [{ id: FIXTURE_ACCEPTANCE_CRITERION, description: 'Fixture acceptance criterion.' }],
    }],
  };
  const directory = join(root, '.docs', 'work-items', FIXTURE_WORK_ITEM);
  await mkdir(join(directory, 'steps'), { recursive: true });
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(record, null, 2)}\n`);
  const requirementRef = `${FIXTURE_WORK_ITEM}#work-item.json#requirement/${FIXTURE_REQUIREMENT}`;
  const tasks: ReadonlyArray<readonly [string, string, Record<string, unknown>, Record<string, unknown>]> = [
    ['10000000', 'test-strategy', {}, {
      summary: 'Fixture strategy.',
      inputs: [{ id: `${STRATEGY_TASK}_INPUT-REQ-001`, kind: 'requirement', ref: requirementRef, purpose: 'Fixture input.', required: true }],
      requirements: [{ id: 'REQ-001', kind: 'requirement', statement: 'Fixture requirement.', inputRefs: [`${STRATEGY_TASK}_INPUT-REQ-001`], required: true }],
      invariants: [{ id: `${STRATEGY_TASK}_INV-001`, statement: 'Fixture invariant.', inputRefs: [`${STRATEGY_TASK}_INPUT-REQ-001`], required: true }],
      objectives: [{ id: `${STRATEGY_TASK}_OBJ-001`, statement: 'Fixture objective.', inputRefs: [`${STRATEGY_TASK}_INPUT-REQ-001`], requirementRefs: ['REQ-001'], invariantRefs: [`${STRATEGY_TASK}_INV-001`] }],
      nonGoals: ['Fixture non-goal.'],
    }],
    ['20000000', 'implementation', { dependsOn: [STRATEGY_TASK], governance: FIXTURE_GOVERNANCE }, {
      summary: 'Fixture implementation.',
      changeTypes: ['production-code'],
      changeIntent: 'feature',
      inputs: [{ id: `${IMPLEMENTATION_TASK}_INPUT-REQ-001`, kind: 'requirement', ref: requirementRef, purpose: 'Fixture input.', required: true }],
      objectives: [{ id: `${IMPLEMENTATION_TASK}_OBJ-001`, statement: 'Fixture objective.', inputRefs: [`${IMPLEMENTATION_TASK}_INPUT-REQ-001`], testCaseRefs: [] }],
      ownedPaths: ['src/'],
      nonGoals: ['Fixture non-goal.'],
      steps: ['Implement the fixture.'],
    }],
    ['90000000', 'delivery', {}, {
      summary: 'Fixture delivery.',
      deliveryTypes: ['package'],
      inputs: [{ id: `${DELIVERY_TASK}_INPUT-REQ-001`, kind: 'constraint', ref: requirementRef, purpose: 'Fixture input.', required: true }],
      artifacts: [{ id: `${DELIVERY_TASK}_ART-001`, kind: 'package', path: 'dist/fixture.tgz', purpose: 'Fixture package.', required: true }],
      procedures: [{
        id: `${DELIVERY_TASK}_PROC-001`,
        sequence: 1,
        name: 'build-package',
        description: 'Build the fixture package.',
        steps: ['Build the package.'],
        command: 'npm run build',
        expected: { result: 'The package builds.' },
        required: true,
      }],
      nonGoals: ['Fixture non-goal.'],
    }],
  ];
  for (const [orderKey, taskType, extra, intent] of tasks) {
    const envelope = taskEnvelope(FIXTURE_WORK_ITEM, orderKey, taskType, extra, { intent });
    await writeFile(join(directory, 'steps', `${FIXTURE_WORK_ITEM}-${orderKey}-${taskType}.yaml`), YAML.stringify(envelope));
  }
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

// ---------------------------------------------------------------------------------------------
// The 53 former collection registrations and their replacement reads.
// ---------------------------------------------------------------------------------------------

type DocumentType = 'work-item' | 'task-envelope' | 'decomposition' | 'research' | 'decision' | 'design' | 'implementation'
  | 'test-strategy' | 'validation' | 'review' | 'delivery' | 'rework';

/**
 * One former registration: the document type and collection name, the path the former registry
 * read (task paths below the envelope, so `/task/...`), and the documented replacement. Recorded
 * from the registry in src/core/collection-list.ts before its removal.
 */
interface MappingRow {
  readonly documentType: DocumentType;
  readonly collection: string;
  readonly formerPath: string;
  readonly replacement:
    | { readonly kind: 'work-item-data'; readonly path: string }
    | { readonly kind: 'task-data'; readonly path: string }
    | { readonly kind: 'ref-resolve'; readonly path: readonly string[] };
}

function workItemRow(collection: string, path: string): MappingRow {
  return { documentType: 'work-item', collection, formerPath: path, replacement: { kind: 'work-item-data', path } };
}

function taskRow(documentType: DocumentType, collection: string, path: string): MappingRow {
  return { documentType, collection, formerPath: `/task${path}`, replacement: { kind: 'task-data', path } };
}

const MAPPING: readonly MappingRow[] = [
  workItemRow('requirement', '/requirements/items'),
  workItemRow('acceptance-criterion', '/requirements/items'),
  workItemRow('scope', '/scope'),
  workItemRow('non-goal', '/nonGoals'),
  { documentType: 'task-envelope', collection: 'dependency', formerPath: '/dependsOn', replacement: { kind: 'ref-resolve', path: ['dependsOn'] } },
  { documentType: 'task-envelope', collection: 'validation-procedure', formerPath: '/governance/validationProcedures', replacement: { kind: 'ref-resolve', path: ['governance', 'validationProcedures'] } },
  taskRow('decomposition', 'child', '/result/tasks'),
  taskRow('decomposition', 'subrange', '/intent/range/subranges'),
  taskRow('research', 'question', '/intent/questions'),
  taskRow('research', 'source', '/intent/sources'),
  taskRow('research', 'finding', '/result/findings'),
  taskRow('research', 'unresolved-question', '/result/unresolvedQuestions'),
  taskRow('research', 'recommendation', '/result/recommendations'),
  taskRow('decision', 'alternative', '/intent/alternatives'),
  taskRow('decision', 'criterion', '/intent/criteria'),
  taskRow('decision', 'assumption', '/intent/assumptions'),
  taskRow('decision', 'risk', '/result/consequences/risks'),
  taskRow('design', 'consideration', '/intent/considerations'),
  taskRow('design', 'activity', '/intent/activities'),
  taskRow('design', 'element', '/result/elements'),
  taskRow('design', 'relation', '/result/relations'),
  taskRow('design', 'view', '/result/views'),
  taskRow('design', 'artifact', '/result/artifacts'),
  taskRow('design', 'outcome', '/result/outcomes'),
  taskRow('design', 'verification-obligation', '/result/verificationObligations'),
  taskRow('implementation', 'input', '/intent/inputs'),
  taskRow('implementation', 'objective', '/intent/objectives'),
  taskRow('implementation', 'change', '/result/implementation/changes'),
  taskRow('implementation', 'test-implementation', '/result/implementation/testImplementations'),
  taskRow('implementation', 'verification-test', '/result/verification/tests'),
  taskRow('test-strategy', 'requirement', '/intent/requirements'),
  taskRow('test-strategy', 'invariant', '/intent/invariants'),
  taskRow('test-strategy', 'objective', '/intent/objectives'),
  taskRow('test-strategy', 'test-case', '/result/testCases'),
  taskRow('test-strategy', 'fixture', '/result/fixtures'),
  taskRow('test-strategy', 'coverage', '/result/coverage'),
  taskRow('validation', 'input', '/intent/inputs'),
  taskRow('validation', 'target', '/intent/targets'),
  taskRow('validation', 'procedure', '/intent/procedures'),
  taskRow('validation', 'execution', '/result/executions'),
  taskRow('validation', 'finding', '/result/findings'),
  taskRow('review', 'criterion', '/intent/criteria'),
  taskRow('review', 'evidence-requirement', '/intent/evidenceRequirements'),
  taskRow('review', 'criterion-evaluation', '/result/criteriaEvaluations'),
  taskRow('review', 'evidence', '/result/evidence'),
  taskRow('delivery', 'input', '/intent/inputs'),
  taskRow('delivery', 'objective', '/intent/objectives'),
  taskRow('delivery', 'acceptance-criterion', '/intent/acceptanceCriteria'),
  // The former `artifact --phase intent|result` selected one of two variants; each is one data path.
  taskRow('delivery', 'artifact', '/intent/artifacts'),
  taskRow('delivery', 'procedure', '/intent/procedures'),
  taskRow('delivery', 'execution', '/result/executions'),
  taskRow('delivery', 'evidence', '/result/evidence'),
  taskRow('rework', 'correction', '/result/corrections'),
];

const TASK_ORDER_KEYS: Readonly<Record<Exclude<DocumentType, 'work-item' | 'task-envelope'>, string>> = {
  decomposition: '10000000',
  research: '11000000',
  decision: '12000000',
  design: '13000000',
  implementation: '14000000',
  'test-strategy': '15000000',
  validation: '16000000',
  review: '17000000',
  delivery: '18000000',
  rework: '19000000',
};
const MAPPING_TASK_IDS = Object.fromEntries(Object.entries(TASK_ORDER_KEYS).map(([type, key]) => [type, `${FIXTURE_WORK_ITEM}-${key}`])) as Record<keyof typeof TASK_ORDER_KEYS, string>;
const REQUEST_ONLY_WORK_ITEM = 'WI-0002';

/** Two distinct items for one collection, so every array is recognizably its own. */
function items(key: string): Array<Record<string, unknown>> {
  return [1, 2].map((index) => ({ id: `${key.toUpperCase().replace(/[^A-Z0-9]+/gu, '-')}-${index}`, note: `${key} item ${index}` }));
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('/').slice(1);
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    node[segment] ??= {};
    node = node[segment] as Record<string, unknown>;
  }
  node[segments.at(-1)!] = value;
}

const FILTER_REQUIREMENT = 'WI-0001_REQ_002';
const STRATEGY_REQUIREMENTS = [
  { id: 'REQ-001', kind: 'requirement', statement: 'First requirement.' },
  { id: 'REQ-001-AC-001', kind: 'acceptanceCriterion', statement: 'First criterion.' },
  { id: 'REQ-002', kind: 'requirement', statement: 'Second requirement.' },
  { id: 'REQ-002-AC-001', kind: 'acceptanceCriterion', statement: 'Second criterion.' },
];
const WORK_ITEM_REQUIREMENTS = [1, 2].map((requirement) => ({
  id: `WI-0001_REQ_00${requirement}`,
  name: `requirement-${requirement}`,
  acceptanceCriteria: [1, 2].map((criterion) => ({ id: `WI-0001_REQ_00${requirement}_AC_00${criterion}`, description: `Criterion ${criterion} of ${requirement}.` })),
}));
const DELIVERY_RESULT_ARTIFACTS = items('delivery result artifact');
const ENVELOPE_DEPENDENCIES = ['WI-0001-10000000', 'WI-0001-11000000'];
const ENVELOPE_PROCEDURES = [
  { id: 'tests', executable: 'npm', arguments: ['test'], expectedExitCode: 0 },
  { id: 'build', executable: 'yarn', arguments: ['build'], expectedExitCode: 0 },
];

/** The value the fixture holds at one row's former path. */
function fixtureValue(row: MappingRow): unknown {
  if (row.documentType === 'work-item') {
    if (row.formerPath === '/requirements/items') return WORK_ITEM_REQUIREMENTS;
    return items(`work-item ${row.collection}`);
  }
  if (row.collection === 'dependency') return ENVELOPE_DEPENDENCIES;
  if (row.collection === 'validation-procedure') return ENVELOPE_PROCEDURES;
  if (row.documentType === 'test-strategy' && row.collection === 'requirement') return STRATEGY_REQUIREMENTS;
  return items(`${row.documentType} ${row.collection}`);
}

/** FIX-MAPPING-REPO: one work item and one task per task type, every former collection populated. */
async function mappingRepository(): Promise<string> {
  const root = await temporaryDirectory('sdlc-wi0050-mapping-repo-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.name', 'collection removal tests']);
  await git(root, ['config', 'user.email', 'collection-removal-tests@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  const directory = join(root, '.docs', 'work-items', FIXTURE_WORK_ITEM);
  await mkdir(join(directory, 'steps'), { recursive: true });
  const workItem: Record<string, unknown> = { workItemId: FIXTURE_WORK_ITEM, status: 'planned', title: 'Mapping fixture', stepsPath: `.docs/work-items/${FIXTURE_WORK_ITEM}/steps/` };
  for (const row of MAPPING.filter((candidate) => candidate.documentType === 'work-item')) setPath(workItem, row.formerPath, fixtureValue(row));
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(workItem, null, 2)}\n`);
  for (const [taskType, orderKey] of Object.entries(TASK_ORDER_KEYS)) {
    const envelope = taskEnvelope(FIXTURE_WORK_ITEM, orderKey, taskType, { governance: { ...FIXTURE_GOVERNANCE } }, { intent: {}, result: {} });
    // Envelope collections are populated on the implementation task only, so no task depends on itself.
    const envelopeRows = taskType === 'implementation' ? ['task-envelope'] : [];
    for (const row of MAPPING.filter((candidate) => candidate.documentType === taskType || envelopeRows.includes(candidate.documentType))) {
      setPath(envelope, row.formerPath, fixtureValue(row));
    }
    if (taskType === 'delivery') setPath(envelope, '/task/result/artifacts', DELIVERY_RESULT_ARTIFACTS);
    await writeFile(join(directory, 'steps', `${FIXTURE_WORK_ITEM}-${orderKey}-${taskType}.yaml`), YAML.stringify(envelope));
  }
  await mkdir(join(root, '.docs', 'work-items', REQUEST_ONLY_WORK_ITEM), { recursive: true });
  await writeFile(join(root, '.docs', 'work-items', REQUEST_ONLY_WORK_ITEM, 'work-item-request.md'), '# Request-only fixture\n\nNot qualified.\n');
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/** Read one row through its documented replacement in `root`. */
async function readReplacement(row: MappingRow, root: string): Promise<unknown> {
  const taskId = row.documentType === 'work-item' || row.documentType === 'task-envelope' ? MAPPING_TASK_IDS.implementation : MAPPING_TASK_IDS[row.documentType];
  switch (row.replacement.kind) {
    case 'work-item-data':
      return (await runJson(['work-item', 'data', '--work-item', FIXTURE_WORK_ITEM, '--path', row.replacement.path], root)).value;
    case 'task-data':
      return (await runJson(['task', 'data', '--task', taskId, '--path', row.replacement.path], root)).value;
    case 'ref-resolve': {
      const report = (await runJson(['ref', 'resolve', '--ref', taskId, '--json'], root)).value;
      return row.replacement.path.reduce<any>((value, key) => value?.[key], report.resolution?.data);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Static scans.
// ---------------------------------------------------------------------------------------------

const SCANNED_SOURCE = (path: string) => ['.ts', '.mts', '.js', '.mjs'].includes(extname(path));

interface ImportMatch {
  readonly file: string;
  readonly specifiers: readonly string[];
  readonly identifiers: readonly string[];
}

/** Report every file that imports the removed module or names one of its exports. */
async function scanForImporters(directories: readonly string[], skip: readonly string[]): Promise<ImportMatch[]> {
  const specifier = new RegExp(`(?:import|export)[^;]*?from\\s*['"]([^'"]*${REMOVED_MODULE}(?:\\.js)?)['"]|import\\(\\s*['"]([^'"]*${REMOVED_MODULE}(?:\\.js)?)['"]`, 'gu');
  const identifier = new RegExp(`\\b(${REMOVED_EXPORTS.join('|')})\\b`, 'gu');
  const matches: ImportMatch[] = [];
  for (const directory of directories) {
    for (const file of await filesUnder(directory, SCANNED_SOURCE)) {
      if (skip.includes(file)) continue;
      const text = await readFile(file, 'utf8');
      const specifiers = [...text.matchAll(specifier)].map((match) => match[1] ?? match[2]!);
      const identifiers = [...new Set([...text.matchAll(identifier)].map((match) => match[1]!))];
      if (specifiers.length > 0 || identifiers.length > 0) matches.push({ file, specifiers, identifiers });
    }
  }
  return matches;
}

/** Inline-code citations of a `sdlc work-item <name> list` or `sdlc task <name> list` command. */
function collectionCitations(text: string): string[] {
  const cited: string[] = [];
  for (const code of text.matchAll(/`([^`\n]*)`/gu)) {
    const match = /^sdlc (work-item|task) ([a-z][a-z-]*) list\b/u.exec(code[1]!.trim());
    if (match) cited.push(`sdlc ${match[1]} ${match[2]} list`);
  }
  return cited;
}

/** Lines of help output that list a `<name> list` collection command. */
function collectionHelpLines(output: string): string[] {
  return output.split('\n').filter((line) => line.includes('<collection>') || /sdlc (?:work-item|task) [a-z][a-z-]* list\b/u.test(line));
}

describe('collection-list module removal', () => {
  // SDLC-TEST-CASE: WI-0050-10000000_TC-MODULE-FILES-REMOVED
  it('WI-0050-10000000_TC-MODULE-FILES-REMOVED deletes the collection-list module and command files', async () => {
    for (const file of REMOVED_SOURCE_FILES) expect(existsSync(join(repositoryRoot, file)), file).toBe(false);
    const commandFiles = await enumerateCommandFiles(mainModuleUrl);
    expect(commandFiles.length).toBeGreaterThan(0);
    expect(commandFiles.filter((file) => file.endsWith(`${REMOVED_MODULE}.command.ts`))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0050-10000000_TC-NO-IMPORTERS
  it('WI-0050-10000000_TC-NO-IMPORTERS finds no importer or caller of the removed collection-list exports', async () => {
    const directories = ['src', 'tests', 'scripts'].map((directory) => join(repositoryRoot, directory));
    expect(await scanForImporters(directories, [thisFile])).toEqual([]);

    const planted = await temporaryDirectory('sdlc-wi0050-planted-');
    const plantedFile = join(planted, 'planted.ts');
    await writeFile(plantedFile, `import { ${REMOVED_EXPORTS[0]} } from '../core/${REMOVED_MODULE}.js';\n`);
    await writeFile(join(planted, 'clean.ts'), "import { main } from '../cli/main.js';\n");
    expect(await scanForImporters([planted], [])).toEqual([
      { file: plantedFile, specifiers: [`../core/${REMOVED_MODULE}.js`], identifiers: [REMOVED_EXPORTS[0]] },
    ]);
  });
});

describe('removed collection commands', () => {
  /** Snapshot the fixture, run each invocation, and compare its result with the never-registered reference. */
  async function expectUnknownCommands(reference: readonly string[], invocations: ReadonlyArray<readonly string[]>): Promise<void> {
    const root = await tempRepository();
    const before = await snapshot(root);
    const expected = await run(reference, root);
    expect(expected.code).toBe(2);
    expect(expected.stdout).toEqual([]);
    expect(expected.stderr).toHaveLength(2);
    expect(expected.stderr[0]).toMatch(/^Unknown /u);
    expect(expected.stderr[1]).toBe('Run "sdlc --help" to see available options.');
    for (const args of invocations) {
      const result = await run(args, root);
      expect({ args: args.join(' '), code: result.code, stdout: result.stdout, lines: result.stderr.length }).toEqual({ args: args.join(' '), code: 2, stdout: [], lines: 2 });
      expect(result.stderr[0], args.join(' ')).toMatch(/^Unknown /u);
      expect(result.stderr[1], args.join(' ')).toBe(expected.stderr[1]);
    }
    expect(await snapshot(root)).toEqual(before);
  }

  // SDLC-TEST-CASE: WI-0050-10000000_TC-WORK-ITEM-COLLECTION-UNKNOWN
  it('WI-0050-10000000_TC-WORK-ITEM-COLLECTION-UNKNOWN rejects former work-item collection invocations as unknown commands without side effects', async () => {
    await expectUnknownCommands(['work-item', 'nosuch', 'list', '--work-item', FIXTURE_WORK_ITEM], [
      ['work-item', 'requirement', 'list', '--work-item', FIXTURE_WORK_ITEM],
      ['work-item', 'requirement', 'list', '--work-item', FIXTURE_WORK_ITEM, '--json'],
      ['work-item', 'acceptance-criterion', 'list', '--work-item', FIXTURE_WORK_ITEM, '--requirement', FIXTURE_REQUIREMENT],
      ['work-item', 'scope', 'list', '--work-item', FIXTURE_WORK_ITEM],
      ['work-item', 'non-goal', 'list', '--work-item', FIXTURE_WORK_ITEM],
    ]);
  }, PROCESS_TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0050-10000000_TC-TASK-COLLECTION-UNKNOWN
  it('WI-0050-10000000_TC-TASK-COLLECTION-UNKNOWN rejects former task collection invocations as unknown commands without side effects', async () => {
    await expectUnknownCommands(['task', 'nosuch', 'list', '--task', STRATEGY_TASK], [
      ['task', 'dependency', 'list', '--task', IMPLEMENTATION_TASK, '--json'],
      ['task', 'validation-procedure', 'list', '--task', IMPLEMENTATION_TASK],
      ['task', 'test-case', 'list', '--task', STRATEGY_TASK],
      ['task', 'requirement', 'list', '--task', STRATEGY_TASK, '--kind', 'requirement'],
      ['task', 'artifact', 'list', '--task', DELIVERY_TASK, '--phase', 'result'],
    ]);
  }, PROCESS_TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0050-10000000_TC-HELP-SURFACES
  it('WI-0050-10000000_TC-HELP-SURFACES lists no collection commands in any help output', async () => {
    const outputs = new Map<string, string>();
    for (const args of [['-h'], ['work-item', '-h'], ['task', '-h'], ['work-item', 'requirement', 'list', '-h']]) {
      const result = await run(args);
      expect(result.code, args.join(' ')).toBe(0);
      const output = result.stdout.join('\n');
      expect(collectionHelpLines(output), args.join(' ')).toEqual([]);
      outputs.set(args.join(' '), output);
    }
    expect(outputs.get('work-item -h')).toMatch(/sdlc work-item list\s/u);
    expect(outputs.get('work-item -h')).toMatch(/sdlc work-item data\s/u);
    expect(outputs.get('task -h')).toMatch(/sdlc task list\s/u);
    expect(outputs.get('task -h')).toMatch(/sdlc task data\s/u);
  }, PROCESS_TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0050-10000000_TC-PARAMETERIZED-PATH-REMOVED
  it('WI-0050-10000000_TC-PARAMETERIZED-PATH-REMOVED stops registering parameterized command paths in the runner', async () => {
    const root = await temporaryDirectory('sdlc-wi0050-synthetic-commands-');
    await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
    for (const [file, command] of [['alpha/run.command.js', 'alpha run'], ['gamma/list.command.js', 'gamma <item> list']] as const) {
      const path = join(root, 'commands', file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, [
        'export default () => ({',
        `  command: ${JSON.stringify(command)},`,
        "  describe: 'synthetic command',",
        "  builder: (argv) => argv.option('name', { type: 'string', demandOption: true }),",
        '  handler: (argv) => {',
        `    (globalThis.__wi0050SyntheticCalls ??= []).push({ command: ${JSON.stringify(command)}, name: argv.name });`,
        '    return 0;',
        '  },',
        '});',
        '',
      ].join('\n'));
    }
    const entry = pathToFileURL(join(root, 'entry.js')).href;
    const invoke = async (args: readonly string[]): Promise<{ code: number; calls: SyntheticCall[] }> => {
      globalThis.__wi0050SyntheticCalls = [];
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const code = await runDiscoveredCommands(args, entry, root, '0.0.0-test') ?? 0;
        return { code, calls: [...globalThis.__wi0050SyntheticCalls] };
      } finally {
        vi.restoreAllMocks();
      }
    };
    expect(await invoke(['alpha', 'run', '--name', 'n'])).toEqual({ code: 0, calls: [{ command: 'alpha run', name: 'n' }] });
    expect(await invoke(['gamma', 'x', 'list', '--name', 'n'])).toEqual({ code: 2, calls: [] });

    const runner = await readFile(join(repositoryRoot, 'src', 'cli', 'command-runner.ts'), 'utf8');
    for (const removed of [['parameterized', 'CommandMatches'].join(''), REMOVED_EXPORTS[4]!, ['<collection>', 'list'].join(' ')]) {
      expect(runner.includes(removed), removed).toBe(false);
    }
  }, PROCESS_TEST_TIMEOUT_MS);
});

describe('collection-list schema removal', () => {
  // SDLC-TEST-CASE: WI-0050-10000000_TC-SCHEMA-REMOVED
  it('WI-0050-10000000_TC-SCHEMA-REMOVED deletes the collection-list schema and every live reference to it', async () => {
    expect(existsSync(join(repositoryRoot, 'schemas', `sdlc-${REMOVED_MODULE}`))).toBe(false);
    const files = [
      ...await filesUnder(join(repositoryRoot, 'schemas'), () => true),
      ...await filesUnder(join(repositoryRoot, 'src'), () => true),
      ...(await filesUnder(join(repositoryRoot, 'tests'), () => true)).filter((file) => file !== thisFile),
      ...await filesUnder(join(repositoryRoot, 'scripts'), () => true),
      join(repositoryRoot, 'SKILL.md'),
      join(repositoryRoot, 'README.md'),
    ];
    expect(files.length).toBeGreaterThan(10);
    const mentions: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      for (const pattern of REMOVED_SCHEMA_PATTERNS) if (text.includes(pattern)) mentions.push(`${relative(repositoryRoot, file)}: ${pattern}`);
    }
    expect(mentions).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0050-10000000_TC-SCHEMA-DISCOVERY-INTACT
  it('WI-0050-10000000_TC-SCHEMA-DISCOVERY-INTACT keeps schema discovery, $ref resolution, and validation working after the schema removal', async () => {
    const discovered = await discoverReferenceSchemas(repositoryRoot);
    expect(discovered.length).toBeGreaterThan(0);
    expect(discovered.filter((schema) => schema.path.includes(`sdlc-${REMOVED_MODULE}`))).toEqual([]);

    const unparseable: string[] = [];
    const missing: string[] = [];
    const collectRefs = (value: unknown, refs: string[]): string[] => {
      if (Array.isArray(value)) for (const item of value) collectRefs(item, refs);
      else if (value !== null && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          if (key === '$ref' && typeof child === 'string') refs.push(child);
          else collectRefs(child, refs);
        }
      }
      return refs;
    };
    const schemaFiles = await filesUnder(join(repositoryRoot, 'schemas'), (path) => path.endsWith('.json'));
    expect(schemaFiles.length).toBeGreaterThan(10);
    let relativeRefs = 0;
    for (const file of schemaFiles) {
      let document: unknown;
      try {
        document = JSON.parse(await readFile(file, 'utf8'));
      } catch {
        unparseable.push(relative(repositoryRoot, file));
        continue;
      }
      for (const ref of collectRefs(document, [])) {
        if (ref.startsWith('#') || /^[a-z][a-z0-9+.-]*:/iu.test(ref)) continue;
        relativeRefs += 1;
        const target = resolve(dirname(file), ref.split('#')[0]!);
        if (!existsSync(target)) missing.push(`${relative(repositoryRoot, file)}: ${ref}`);
      }
    }
    expect(unparseable).toEqual([]);
    expect(missing).toEqual([]);
    expect(relativeRefs).toBeGreaterThan(0);

    const root = await tempRepository();
    for (const ref of [FIXTURE_WORK_ITEM, FIXTURE_REQUIREMENT, STRATEGY_TASK]) {
      const report = (await runJson(['ref', 'validate', '--ref', ref, '--json'], root)).value;
      expect({ ref: report.ref, valid: report.valid, findings: report.findings }).toEqual({ ref, valid: true, findings: [] });
    }
    const validation = (await runJson(['work-item', 'validate', '--work-item', FIXTURE_WORK_ITEM, '--json'], root)).value;
    expect({ valid: validation.valid, findings: validation.findings }).toEqual({ valid: true, findings: [] });
  }, PROCESS_TEST_TIMEOUT_MS);
});

describe('replacement reads', () => {
  // SDLC-TEST-CASE: WI-0050-10000000_TC-REPLACEMENT-MAPPING
  it('WI-0050-10000000_TC-REPLACEMENT-MAPPING reads every former collection through its documented replacement', async () => {
    expect(MAPPING).toHaveLength(53);
    expect(MAPPING.filter((row) => row.documentType === 'work-item')).toHaveLength(4);
    expect(MAPPING.filter((row) => row.documentType === 'task-envelope')).toHaveLength(2);
    expect(MAPPING.filter((row) => row.replacement.kind === 'task-data')).toHaveLength(47);
    expect(new Set(MAPPING.map((row) => `${row.documentType}/${row.collection}`)).size).toBe(53);
    for (const row of MAPPING) {
      if (row.replacement.kind === 'task-data') expect(row.formerPath, row.collection).toBe(`/task${row.replacement.path}`);
    }

    const root = await mappingRepository();
    for (const row of MAPPING) {
      const value = await readReplacement(row, root);
      expect(value, `${row.documentType} ${row.collection}`).toEqual(fixtureValue(row));
    }

    // acceptance-criterion --requirement R: select the parent requirement client-side, or resolve it.
    const requirements = (await runJson(['work-item', 'data', '--work-item', FIXTURE_WORK_ITEM, '--path', '/requirements/items'], root)).value as typeof WORK_ITEM_REQUIREMENTS;
    const selected = requirements.find((requirement) => requirement.id === FILTER_REQUIREMENT)!.acceptanceCriteria;
    expect(selected).toEqual(WORK_ITEM_REQUIREMENTS[1]!.acceptanceCriteria);
    expect(requirements.flatMap((requirement) => requirement.acceptanceCriteria)).toHaveLength(4);
    const resolved = (await runJson(['ref', 'resolve', '--ref', FILTER_REQUIREMENT, '--json'], root)).value;
    expect(resolved.resolution.data.acceptanceCriteria).toEqual(selected);

    // test-strategy requirement --kind K: read the parent array and filter by kind client-side.
    const strategyRequirements = (await runJson(['task', 'data', '--task', MAPPING_TASK_IDS['test-strategy'], '--path', '/intent/requirements'], root)).value as typeof STRATEGY_REQUIREMENTS;
    expect(strategyRequirements.filter((item) => item.kind === 'requirement').map((item) => item.id)).toEqual(['REQ-001', 'REQ-002']);
    expect(strategyRequirements.filter((item) => item.kind === 'acceptanceCriterion').map((item) => item.id)).toEqual(['REQ-001-AC-001', 'REQ-002-AC-001']);

    // delivery artifact --phase intent|result: each phase is its own data path.
    const deliveryTask = MAPPING_TASK_IDS.delivery;
    expect((await runJson(['task', 'data', '--task', deliveryTask, '--path', '/intent/artifacts'], root)).value).toEqual(items('delivery artifact'));
    expect((await runJson(['task', 'data', '--task', deliveryTask, '--path', '/result/artifacts'], root)).value).toEqual(DELIVERY_RESULT_ARTIFACTS);

    // dependency: task linearize reports the same envelope dependsOn.
    const linearized = (await runJson(['task', 'linearize', '--work-item', FIXTURE_WORK_ITEM, '--json'], root)).value as { nodes: Array<{ taskUid: string; dependsOn: string[] }> };
    expect(linearized.nodes.find((node) => node.taskUid === MAPPING_TASK_IDS.implementation)?.dependsOn).toEqual(ENVELOPE_DEPENDENCIES);
  }, PROCESS_TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0050-10000000_TC-REPLACEMENT-NEGATIVES
  it('WI-0050-10000000_TC-REPLACEMENT-NEGATIVES fails replacement reads for absent or out-of-boundary selections', async () => {
    const root = await mappingRepository();
    for (const args of [
      ['task', 'data', '--task', MAPPING_TASK_IDS.implementation, '--path', '/dependsOn'],
      ['task', 'data', '--task', MAPPING_TASK_IDS.implementation, '--path', '/intent/questions'],
      ['work-item', 'data', '--work-item', REQUEST_ONLY_WORK_ITEM, '--path', '/requirements/items'],
    ]) {
      const result = await run(args, root);
      expect(result.code, args.join(' ')).not.toBe(0);
      expect(result.stderr.join('\n').length, args.join(' ')).toBeGreaterThan(0);
      expect(result.stdout, args.join(' ')).toEqual([]);
    }
  }, PROCESS_TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0050-10000000_TC-SKILL-TABLE
  it('WI-0050-10000000_TC-SKILL-TABLE documents the replacement instead of the removed commands in SKILL.md', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const start = skill.indexOf('### Implemented command families');
    expect(start).toBeGreaterThanOrEqual(0);
    const next = skill.indexOf('\n#', start + 1);
    const section = skill.slice(start, next === -1 ? undefined : next);
    const rows = section.split('\n').filter((line) => line.startsWith('|'));
    expect(rows.filter((row) => row.includes('<collection> list'))).toEqual([]);
    expect(rows.filter((row) => row.startsWith('| `work-item data`'))).toHaveLength(1);
    expect(rows.filter((row) => row.startsWith('| `task data`'))).toHaveLength(1);
    for (const term of ['--path', 'ref resolve', 'client-side', 'task linearize']) expect(section, term).toContain(term);
  });
});

describe('remaining commands', () => {
  // SDLC-TEST-CASE: WI-0050-10000000_TC-COMMAND-REGRESSION
  it('WI-0050-10000000_TC-COMMAND-REGRESSION keeps every remaining command discoverable and working', async () => {
    const files = await enumerateCommandFiles(mainModuleUrl);
    // The list on master minus the two collection-list command files.
    expect(files.map((file) => file.replaceAll('\\', '/').split('/src/').at(-1))).toEqual([
      'cli/commands/bind.command.ts',
      'cli/commands/bootstrap.command.ts',
      'cli/commands/bundle/install.command.ts',
      'cli/commands/bundle/list.command.ts',
      'cli/commands/bundle/pack.command.ts',
      'cli/commands/bundle/prune.command.ts',
      'cli/commands/completion.command.ts',
      'cli/commands/config/show.command.ts',
      'cli/commands/doctor.command.ts',
      'cli/commands/guidelines/show.command.ts',
      'cli/commands/guidelines/validate.command.ts',
      'cli/commands/hook.command.ts',
      'cli/commands/hook/post-checkout.command.ts',
      'cli/commands/hook/post-merge.command.ts',
      'cli/commands/hook/pre-commit.command.ts',
      'cli/commands/hook/pre-push.command.ts',
      'cli/commands/hook/precommit-test-case.command.ts',
      'cli/commands/hook/precommit.command.ts',
      'cli/commands/launch.command.ts',
      'cli/commands/migrate.command.ts',
      'cli/commands/question/answer.command.ts',
      'cli/commands/question/ask.command.ts',
      'cli/commands/question/list.command.ts',
      'cli/commands/question/resolve.command.ts',
      'cli/commands/question/show.command.ts',
      'cli/commands/question/withdraw.command.ts',
      'cli/commands/ref/migrate-task-local-up.command.ts',
      'cli/commands/ref/migrate-work-item-up.command.ts',
      'cli/commands/ref/resolve.command.ts',
      'cli/commands/ref/validate.command.ts',
      'cli/commands/release/check.command.ts',
      'cli/commands/repository/info.command.ts',
      'cli/commands/repository/list.command.ts',
      'cli/commands/skill/install.command.ts',
      'cli/commands/skill/status.command.ts',
      'cli/commands/stat.command.ts',
      'cli/commands/task/data.command.ts',
      'cli/commands/task/linearize.command.ts',
      'cli/commands/task/list.command.ts',
      'cli/commands/task/next.command.ts',
      'cli/commands/task/validate.command.ts',
      'cli/commands/unbind.command.ts',
      'cli/commands/uninstall.command.ts',
      'cli/commands/use.command.ts',
      'cli/commands/version.command.ts',
      'cli/commands/work-item/abandon.command.ts',
      'cli/commands/work-item/accept.command.ts',
      'cli/commands/work-item/amendments.command.ts',
      'cli/commands/work-item/data.command.ts',
      'cli/commands/work-item/dispatch-agents.command.ts',
      'cli/commands/work-item/dispatch.command.ts',
  'cli/commands/work-item/evidence-check.command.ts',
      'cli/commands/work-item/list.command.ts',
      'cli/commands/work-item/new-edit.command.ts',
      'cli/commands/work-item/new.command.ts',
      'cli/commands/work-item/next.command.ts',
      'cli/commands/work-item/paths-check.command.ts',
      'cli/commands/work-item/plan-currency.command.ts',
      'cli/commands/work-item/proof-check.command.ts',
      'cli/commands/work-item/reconsider.command.ts',
      'cli/commands/work-item/reject.command.ts',
      'cli/commands/work-item/start.command.ts',
      'cli/commands/work-item/summary.command.ts',
      'cli/commands/work-item/trace.command.ts',
      'cli/commands/work-item/update-dependents.command.ts',
      'cli/commands/work-item/update-priority.command.ts',
      'cli/commands/work-item/validate.command.ts',
      'cli/commands/work-item/withdraw.command.ts',
    ]);

    const commands = await discoverCommands(mainModuleUrl, { schemaRegistryRoot: repositoryRoot });
    expect(commands).toHaveLength(files.length);
    for (const command of commands) {
      const tokens = command.command.split(/\s+/u).filter((token) => !token.startsWith('<') && !token.startsWith('[') && !token.startsWith('-'));
      const result = await run([...tokens, '--help']);
      expect(result.code, `${tokens.join(' ')} --help`).toBe(0);
      expect(result.stdout.join('\n').length, `${tokens.join(' ')} --help`).toBeGreaterThan(0);
    }

    const root = await tempRepository();
    const workItems = (await runJson(['work-item', 'list', '--json'], root)).value as { items: Array<{ workItemId: string; status: string }> };
    expect(workItems.items.map((item) => [item.workItemId, item.status])).toEqual([[FIXTURE_WORK_ITEM, 'planned']]);
    const tasks = (await runJson(['task', 'list', '--work-item', FIXTURE_WORK_ITEM, '--json'], root)).value as { items: Array<{ taskUid: string; taskType: string }> };
    expect(tasks.items.map((task) => [task.taskUid, task.taskType])).toEqual([
      [STRATEGY_TASK, 'test-strategy'],
      [IMPLEMENTATION_TASK, 'implementation'],
      [DELIVERY_TASK, 'delivery'],
    ]);
    const linearized = (await runJson(['task', 'linearize', '--work-item', FIXTURE_WORK_ITEM, '--json'], root)).value as { valid: boolean; linearization: Array<{ taskUid: string }> };
    expect(linearized.valid).toBe(true);
    expect(linearized.linearization.map((node) => node.taskUid)).toEqual([STRATEGY_TASK, IMPLEMENTATION_TASK, DELIVERY_TASK]);
    const next = (await runJson(['task', 'next', '--work-item', FIXTURE_WORK_ITEM, '--json'], root)).value as { selection: string; task: { taskUid: string } };
    expect([next.selection, next.task.taskUid]).toEqual(['selected', STRATEGY_TASK]);
    const validation = (await runJson(['work-item', 'validate', '--work-item', FIXTURE_WORK_ITEM, '--json'], root)).value as { valid: boolean; objectCount: number };
    expect([validation.valid, validation.objectCount]).toEqual([true, 4]);
  }, PROCESS_TEST_TIMEOUT_MS);
});

describe('agent definitions', () => {
  // SDLC-TEST-CASE: WI-0050-10000000_TC-AGENT-DEFINITIONS
  it('WI-0050-10000000_TC-AGENT-DEFINITIONS cites no removed collection-list command in the agent definitions', async () => {
    const agents = await filesUnder(join(repositoryRoot, '.claude', 'agents'), (path) => path.endsWith('.md'));
    expect(agents.length).toBeGreaterThan(0);
    const cited: string[] = [];
    for (const file of agents) {
      for (const citation of collectionCitations(await readFile(file, 'utf8'))) cited.push(`${relative(repositoryRoot, file)}: ${citation}`);
    }
    expect(cited).toEqual([]);

    const planted = 'Read `sdlc task test-case list --task X` or `sdlc work-item acceptance-criterion list`, not `sdlc task list` or `sdlc work-item list --json`.';
    expect(collectionCitations(planted)).toEqual(['sdlc task test-case list', 'sdlc work-item acceptance-criterion list']);

    const definitionsTest = await readFile(join(repositoryRoot, 'tests', 'agent-definitions.test.ts'), 'utf8');
    const planned = /const PLANNED_COMMANDS = new Set\(\[([\s\S]*?)\]\);/u.exec(definitionsTest);
    expect(planned).not.toBeNull();
    const plannedCommands = [...planned![1]!.matchAll(/'([^']+)'/gu)].map((match) => match[1]);
    expect(plannedCommands.length).toBeGreaterThan(0);
    expect(plannedCommands).not.toContain('sdlc task data');
    expect(plannedCommands).not.toContain('sdlc work-item data');
  });
});
