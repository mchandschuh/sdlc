/**
 * Test-owned work-item fixtures.
 *
 * Tests must never read the repository's own `.docs/work-items` data, which is mutable. This
 * module builds temporary Git repositories whose work items are generated in code or copied
 * from `tests/fixtures/work-items/<id>/`, so every expected value comes from the fixture.
 */
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);

/** Stored fixture work items; the directory name never contains a `.docs/work-items` segment. */
export const storedWorkItemFixtures = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'work-items');

/** The origin configured in fixture repositories, and the global-resource repository id derived from it. */
export const FIXTURE_ORIGIN_URL = 'https://github.com/sdlc-fixture/work-items.git';
export const FIXTURE_GLOBAL_REPOSITORY_ID = 'github.com%2Fsdlc-fixture%2Fwork-items';

export interface FixtureAcceptanceCriterion {
  readonly id: string;
  readonly description: string;
}

export interface FixtureRequirement {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly reason: string;
  readonly acceptanceCriteria: readonly FixtureAcceptanceCriterion[];
}

export interface FixtureTask {
  readonly orderKey: string;
  readonly taskType: string;
  /** File name suffix after `<taskUid>-`; defaults to the task type. */
  readonly name?: string;
  readonly status?: string;
  readonly processingStatus?: string;
  readonly dependsOn?: readonly string[];
  readonly intent?: Record<string, unknown>;
  readonly result?: Record<string, unknown> | null;
}

export interface FixtureWorkItem {
  readonly id: string;
  /** Work-item schema version recorded in the `schema` URI. */
  readonly schemaVersion?: 2 | 3;
  readonly status?: string;
  readonly title?: string;
  /** Number of requirements to generate (`<id>_REQ_001` ...), or explicit requirements. */
  readonly requirements?: number | readonly FixtureRequirement[];
  /** Acceptance criteria generated per requirement when `requirements` is a number. */
  readonly acceptanceCriteriaPerRequirement?: number;
  /** Names for generated requirements, by 1-based requirement number. */
  readonly requirementNames?: Readonly<Record<number, string>>;
  readonly tasks?: readonly FixtureTask[];
}

function sequence(count: number): number[] {
  return Array.from({ length: count }, (_value, index) => index + 1);
}

function padded(value: number): string {
  return String(value).padStart(3, '0');
}

/** Requirement identifier `<workItemId>_REQ_<nnn>`. */
export function requirementId(workItemId: string, requirement: number): string {
  return `${workItemId}_REQ_${padded(requirement)}`;
}

/** Acceptance-criterion identifier `<workItemId>_REQ_<nnn>_AC_<nnn>`. */
export function acceptanceCriterionId(workItemId: string, requirement: number, criterion: number): string {
  return `${requirementId(workItemId, requirement)}_AC_${padded(criterion)}`;
}

export function fixtureRequirements(workItem: FixtureWorkItem): FixtureRequirement[] {
  if (Array.isArray(workItem.requirements)) return [...workItem.requirements as readonly FixtureRequirement[]];
  const count = typeof workItem.requirements === 'number' ? workItem.requirements : 1;
  const criteria = workItem.acceptanceCriteriaPerRequirement ?? 1;
  return sequence(count).map((requirement) => ({
    id: requirementId(workItem.id, requirement),
    name: workItem.requirementNames?.[requirement] ?? `fixture-requirement-${padded(requirement)}`,
    description: `Fixture requirement ${requirement} of ${workItem.id}.`,
    reason: `Fixture reason ${requirement} of ${workItem.id}.`,
    acceptanceCriteria: sequence(criteria).map((criterion) => ({
      id: acceptanceCriterionId(workItem.id, requirement, criterion),
      description: `Fixture acceptance criterion ${criterion} of requirement ${requirement} of ${workItem.id}.`,
    })),
  }));
}

/** The work-item.json record generated for a fixture work item. */
export function fixtureWorkItemRecord(workItem: FixtureWorkItem): Record<string, unknown> {
  return {
    schema: `https://schemas.handschuh.dev/sdlc/work-item/v${workItem.schemaVersion ?? 2}`,
    workItemId: workItem.id,
    status: workItem.status ?? 'planned',
    title: workItem.title ?? `Fixture ${workItem.id}`,
    objective: `Fixture objective of ${workItem.id}.`,
    stepsPath: `.docs/work-items/${workItem.id}/steps/`,
    requirements: { items: fixtureRequirements(workItem) },
  };
}

export function fixtureTaskUid(workItemId: string, task: FixtureTask): string {
  return `${workItemId}-${task.orderKey}`;
}

/** Repository-relative path of a fixture task record. */
export function fixtureTaskPath(workItemId: string, task: FixtureTask): string {
  return `.docs/work-items/${workItemId}/steps/${fixtureTaskUid(workItemId, task)}-${task.name ?? task.taskType}.yaml`;
}

/** The task envelope generated for a fixture task. */
export function fixtureTaskEnvelope(workItemId: string, task: FixtureTask): Record<string, unknown> {
  const schema = `task-${task.taskType}`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId,
    taskUid: fixtureTaskUid(workItemId, task),
    orderKey: task.orderKey,
    parentTaskUid: null,
    taskType: task.taskType,
    processingStatus: task.processingStatus ?? 'unprocessed',
    title: `Fixture ${task.taskType} task`,
    objective: `Fixture ${task.taskType} objective.`,
    references: { required: [], informational: [] },
    dependsOn: [...task.dependsOn ?? []],
    task: {
      status: task.status ?? 'planned',
      taskSchema: `https://schemas.handschuh.dev/sdlc/${schema}/v1`,
      intentSchema: `https://schemas.handschuh.dev/sdlc/${schema}/v1#/properties/intent`,
      resultSchema: `https://schemas.handschuh.dev/sdlc/${schema}/v1#/properties/result`,
      intent: task.intent ?? {},
      ...(task.result === undefined ? {} : { result: task.result }),
    },
  };
}

/** Write generated work items below `<root>/.docs/work-items/`. */
export async function writeFixtureWorkItems(root: string, workItems: readonly FixtureWorkItem[]): Promise<void> {
  for (const workItem of workItems) {
    const directory = join(root, '.docs', 'work-items', workItem.id);
    await mkdir(join(directory, 'steps'), { recursive: true });
    await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(fixtureWorkItemRecord(workItem), null, 2)}\n`);
    for (const task of workItem.tasks ?? []) {
      await writeFile(join(root, fixtureTaskPath(workItem.id, task)), YAML.stringify(fixtureTaskEnvelope(workItem.id, task)));
    }
  }
}

/** Copy a stored fixture work item (`tests/fixtures/work-items/<id>/`) to `<root>/.docs/work-items/<id>/`. */
export async function copyStoredWorkItemFixture(root: string, workItemId: string): Promise<string> {
  const destination = join(root, '.docs', 'work-items', workItemId);
  await mkdir(dirname(destination), { recursive: true });
  await cp(join(storedWorkItemFixtures, workItemId), destination, { recursive: true });
  return destination;
}

export interface FixtureRepositoryOptions {
  readonly prefix?: string;
  readonly workItems?: readonly FixtureWorkItem[];
  /** Extra tracked files, by repository-relative path. */
  readonly files?: Readonly<Record<string, string>>;
  readonly initialBranch?: string;
}

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

/**
 * Create a temporary Git repository with a local identity, a fixture origin, and the given
 * work items and files staged with `git add`, so the files are tracked. Returns its canonical
 * root, which the caller removes with `removeFixtureRepository`.
 */
export async function createWorkItemFixtureRepository(options: FixtureRepositoryOptions = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), options.prefix ?? 'sdlc-work-item-fixture-')));
  await git(root, ['init', '--quiet', `--initial-branch=${options.initialBranch ?? 'master'}`]);
  await git(root, ['config', 'user.email', 'work-item-fixture@example.invalid']);
  await git(root, ['config', 'user.name', 'work-item fixture']);
  await git(root, ['config', 'remote.origin.url', FIXTURE_ORIGIN_URL]);
  await writeFixtureWorkItems(root, options.workItems ?? []);
  for (const [path, content] of Object.entries(options.files ?? {})) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(root, ['add', '--', '.']);
  return root;
}

export async function removeFixtureRepository(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

/**
 * The work items that the reference, stat, list, and collection tests assert against. Every
 * identifier, name, path, and dependency those tests expect is defined here.
 */
export const REFERENCE_FIXTURE_WORK_ITEMS: readonly FixtureWorkItem[] = [
  {
    id: 'WI-0001',
    tasks: [
      { orderKey: '10000000', taskType: 'implementation' },
      { orderKey: '20000000', taskType: 'validation' },
      { orderKey: '30000000', taskType: 'review' },
      { orderKey: '40000000', taskType: 'delivery' },
    ],
  },
  { id: 'WI-0002' },
  { id: 'WI-0003', tasks: [{ orderKey: '10000000', taskType: 'implementation' }] },
  {
    id: 'WI-0007',
    tasks: [{
      orderKey: '10000000',
      taskType: 'implementation',
      status: 'implemented',
      processingStatus: 'processing_completed',
      result: {
        status: 'implemented',
        implementation: {
          summary: 'Fixture implementation.',
          changes: [{ id: 'CHANGE-001', type: 'production-code', summary: 'Fixture change.', objectiveRefs: [], paths: ['src/fixture.ts'] }],
          testImplementations: [],
        },
      },
    }],
  },
  { id: 'WI-0023', requirements: 5, requirementNames: { 1: 'requirement-authority' } },
  { id: 'WI-0025', requirements: 4, acceptanceCriteriaPerRequirement: 2 },
  {
    id: 'WI-0026',
    tasks: [{
      orderKey: '10000000',
      taskType: 'implementation',
      name: 'repository-identifier-implementation',
      intent: { objectives: [{ id: 'WI-0026-10000000_OBJ-001', statement: 'Fixture objective.', inputRefs: [], testCaseRefs: [] }] },
    }],
  },
  {
    id: 'WI-0036',
    requirementNames: { 1: 'declarative-collection-indexes' },
    tasks: [
      { orderKey: '11000000', taskType: 'implementation' },
      { orderKey: '20000000', taskType: 'validation', dependsOn: ['WI-0036-11000000'] },
    ],
  },
];

/** A fixture repository holding `REFERENCE_FIXTURE_WORK_ITEMS` plus tracked README.md and package.json. */
export async function createReferenceFixtureRepository(prefix = 'sdlc-reference-fixture-'): Promise<string> {
  return createWorkItemFixtureRepository({
    prefix,
    workItems: REFERENCE_FIXTURE_WORK_ITEMS,
    files: { 'README.md': '# Reference fixture\n', 'package.json': `${JSON.stringify({ name: 'reference-fixture', version: '0.0.0' }, null, 2)}\n` },
  });
}
