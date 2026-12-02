/**
 * WI-0045 `work-item data` and `task data` CLI tests.
 *
 * Every test builds a temporary Git repository whose records are generated here; no test reads
 * this repository's `.docs/work-items`. HOME points at an empty temporary directory and
 * SDLC_CONFIG is unset, so no user configuration is read, and Git runs without global or system
 * configuration.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const DATA_RESPONSE_SCHEMA = 'sdlc-cli-data/v1/sdlc-cli-data.schema.json';
const DATA_SCHEMA_ID = 'https://schemas.handschuh.dev/sdlc/cli-data/v1';

const temporaryDirectories: string[] = [];
// WI-0209: time limit of the work-item and task data commands, sized from the slowest duration of its listed test in full-suite runs that other
// full-suite runs overlap (at least 10 times that duration), the approach WI-0104 and WI-0106 use. The tests start many
// git and node processes, and a shared CPU stretches them several times over their unloaded duration.
const DATA_COMMAND_TEST_TIME_LIMIT_MS = 120_000;
const savedEnvironment: Record<string, string | undefined> = {};
let gitEnvironment: NodeJS.ProcessEnv = {};

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'sdlc-data-home-'));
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
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment });
  return stdout;
}

const WORK_ITEM_ID = 'WI-0001';
const SIBLING_WORK_ITEM_ID = 'WI-0002';
const REQUEST_ONLY_WORK_ITEM_ID = 'WI-0004';
const TASK_ID = 'WI-0001-10000000';
const NULL_RESULT_TASK_ID = 'WI-0001-20000000';
const TASK_PATH = `.docs/work-items/${WORK_ITEM_ID}/steps/${TASK_ID}-implementation.yaml`;
const NULL_RESULT_TASK_PATH = `.docs/work-items/${WORK_ITEM_ID}/steps/${NULL_RESULT_TASK_ID}-review.yaml`;
const WORK_ITEM_PATH = `.docs/work-items/${WORK_ITEM_ID}/work-item.json`;
const SIBLING_WORK_ITEM_PATH = `.docs/work-items/${SIBLING_WORK_ITEM_ID}/work-item.json`;
const SIBLING_TASK_PATH = `.docs/work-items/${SIBLING_WORK_ITEM_ID}/steps/${SIBLING_WORK_ITEM_ID}-10000000-implementation.yaml`;

function workItemRecord(id: string, marker: string): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId: id,
    status: 'planned',
    title: `Data fixture ${id}`,
    objective: `Fixture objective of ${id}.`,
    marker,
    stepsPath: `.docs/work-items/${id}/steps/`,
    requirements: {
      items: [
        {
          id: `${id}_REQ_002`,
          name: 'listed-first',
          description: `Listed first on purpose (${marker}).`,
          reason: 'Order must be preserved.',
          extra: { nested: [3, 1, 2], flag: true, absent: null },
          acceptanceCriteria: [{ id: `${id}_REQ_002_AC_001`, description: 'Second requirement criterion.' }],
        },
        {
          id: `${id}_REQ_001`,
          name: 'listed-second',
          description: 'Listed second.',
          reason: 'Order must be preserved.',
          acceptanceCriteria: [
            { id: `${id}_REQ_001_AC_002`, description: 'Listed before AC_001.' },
            { id: `${id}_REQ_001_AC_001`, description: 'Listed after AC_002.', note: 'unused by any formatter' },
          ],
        },
      ],
    },
    kinds: {
      object: { b: 2, a: { z: true, list: [3, 1, 2] } },
      array: ['z', 1, null, { k: 'v' }],
      string: 'text',
      number: 42.5,
      boolean: false,
      null: null,
      emptyArray: [],
    },
    'a/b': 'slash-key',
    'a~b': 'tilde-key',
    lossless: {
      status: 'planned',
      ref: `${id}#work-item.json#requirement/${id}_REQ_001`,
      nested: { refs: [`${id}_REQ_002`, `${id}_REQ_001`], unused: { deeper: 'kept' } },
    },
  };
}

function taskEnvelope(taskUid: string, taskType: string, marker: string, result: unknown): Record<string, unknown> {
  const schema = `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: taskUid.slice(0, taskUid.lastIndexOf('-')),
    taskUid,
    orderKey: taskUid.slice(taskUid.lastIndexOf('-') + 1),
    parentTaskUid: null,
    taskType,
    processingStatus: 'unprocessed',
    title: `Fixture ${taskType} task`,
    objective: `Fixture ${taskType} objective (${marker}).`,
    references: { required: [], informational: [] },
    dependsOn: [],
    governance: { ownedPaths: ['src/fixture.ts'] },
    task: {
      status: result === null ? 'planned' : 'implemented',
      taskSchema: schema,
      intentSchema: `${schema}#/properties/intent`,
      resultSchema: `${schema}#/properties/result`,
      intent: {
        summary: `Intent of ${taskUid} (${marker}).`,
        marker,
        objectives: [
          { id: `${taskUid}_OBJ-002`, statement: 'Listed first.', testCaseRefs: ['#test-case/TC-B', '#test-case/TC-A'] },
          { id: `${taskUid}_OBJ-001`, statement: 'Listed second.', inputRefs: [], extra: { kept: true } },
        ],
      },
      result,
    },
  };
}

function implementationResult(marker: string): Record<string, unknown> {
  return {
    status: 'implemented',
    marker,
    implementation: {
      summary: 'Fixture implementation.',
      changes: [
        { id: 'CHANGE-002', type: 'test-code', summary: 'Second.', objectiveRefs: ['OBJ-002'], paths: ['tests/b.test.ts'] },
        { id: 'CHANGE-001', type: 'production-code', summary: 'First.', objectiveRefs: ['OBJ-001'], paths: ['src/a.ts'] },
      ],
      testImplementations: [],
    },
    verification: { status: 'not-run', objectiveRefs: [], tests: [] },
    limitations: [],
  };
}

/** Repository-relative path to file content for the standard fixture. */
function fixtureFiles(): Record<string, string> {
  return {
    'README.md': '# Data fixture\n',
    [WORK_ITEM_PATH]: `${JSON.stringify(workItemRecord(WORK_ITEM_ID, 'WI-0001-MARKER'), null, 2)}\n`,
    [TASK_PATH]: YAML.stringify(taskEnvelope(TASK_ID, 'implementation', 'TASK-10000000-MARKER', implementationResult('RESULT-10000000-MARKER'))),
    [NULL_RESULT_TASK_PATH]: YAML.stringify(taskEnvelope(NULL_RESULT_TASK_ID, 'review', 'TASK-20000000-MARKER', null)),
    [SIBLING_WORK_ITEM_PATH]: `${JSON.stringify(workItemRecord(SIBLING_WORK_ITEM_ID, 'WI-0002-MARKER'), null, 2)}\n`,
    [SIBLING_TASK_PATH]: YAML.stringify(taskEnvelope(`${SIBLING_WORK_ITEM_ID}-10000000`, 'implementation', 'SIBLING-TASK-MARKER', implementationResult('SIBLING-RESULT-MARKER'))),
    [`.docs/work-items/${REQUEST_ONLY_WORK_ITEM_ID}/work-item-request.md`]: '# Request-only fixture\n\nNot qualified yet.\n',
  };
}

/** Create a temporary Git repository with the standard fixture files plus overrides, staged; optionally committed. */
async function fixtureRepository(overrides: Record<string, string> = {}, options: { commit?: boolean } = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-data-command-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'data-fixture@example.invalid']);
  await git(root, ['config', 'user.name', 'data fixture']);
  for (const [path, content] of Object.entries({ ...fixtureFiles(), ...overrides })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(root, ['add', '--', '.']);
  if (options.commit) await git(root, ['commit', '--quiet', '-m', 'fixture']);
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

function workItemData(root: string, path: string, ...extra: string[]): Promise<CliRun> {
  return run(['work-item', 'data', '--work-item', WORK_ITEM_ID, '--path', path, '--repository-root', root, ...extra]);
}

function taskData(root: string, path: string, task = TASK_ID, ...extra: string[]): Promise<CliRun> {
  return run(['task', 'data', '--task', task, '--path', path, '--repository-root', root, ...extra]);
}

interface DataResponse {
  readonly schema: string;
  readonly valid: boolean;
  readonly recordType: string;
  readonly recordId: string;
  readonly path: string;
  readonly source: { readonly repositoryPath: string; readonly format: string } | null;
  readonly data?: unknown;
  readonly findings: readonly string[];
}

async function filesUnder(directory: string, root = directory): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path, root));
    else files.push(path.slice(root.length + 1));
  }
  return files.sort();
}

/** Bytes of every working-tree file plus Git status, refs, HEAD, and the index. */
async function repositorySnapshot(root: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const path of await filesUnder(root)) snapshot[path] = (await readFile(join(root, path))).toString('base64');
  snapshot['git:status'] = await git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all']);
  snapshot['git:refs'] = await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']);
  snapshot['git:head'] = await git(root, ['rev-parse', 'HEAD']);
  snapshot['git:symbolic-head'] = await git(root, ['symbolic-ref', 'HEAD']);
  snapshot['git:index'] = (await readFile(join(root, '.git', 'index'))).toString('base64');
  return snapshot;
}

describe('work-item and task data commands', { timeout: DATA_COMMAND_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0045-10000000_TC-WORK-ITEM-SUCCESS
  it('WI-0045-10000000_TC-WORK-ITEM-SUCCESS selects nested work-item data by exact path', async () => {
    const root = await fixtureRepository();
    const expected = (workItemRecord(WORK_ITEM_ID, 'WI-0001-MARKER').requirements as { items: unknown[] }).items;
    const result = await workItemData(root, '/requirements/items');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(JSON.stringify(expected, null, 2));
    const parsed = JSON.parse(result.stdout) as Array<{ id: string; acceptanceCriteria: Array<{ id: string }> }>;
    expect(parsed).toEqual(expected);
    expect(parsed.map((item) => item.id)).toEqual(['WI-0001_REQ_002', 'WI-0001_REQ_001']);
    expect(parsed[1]!.acceptanceCriteria.map((criterion) => criterion.id)).toEqual(['WI-0001_REQ_001_AC_002', 'WI-0001_REQ_001_AC_001']);
    expect(result.stdout).not.toContain('WI-0002');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-TASK-SUCCESS
  it('WI-0045-10000000_TC-TASK-SUCCESS selects nested task intent and result data by exact path', async () => {
    const root = await fixtureRepository();
    const envelope = taskEnvelope(TASK_ID, 'implementation', 'TASK-10000000-MARKER', implementationResult('RESULT-10000000-MARKER'));
    const task = envelope.task as { intent: { objectives: unknown }; result: { implementation: { changes: unknown } } };

    const objectives = await taskData(root, '/intent/objectives');
    expect(objectives.code).toBe(0);
    expect(objectives.stderr).toBe('');
    expect(objectives.stdout).toBe(JSON.stringify(task.intent.objectives, null, 2));

    const changes = await taskData(root, '/result/implementation/changes');
    expect(changes.code).toBe(0);
    expect(JSON.parse(changes.stdout)).toEqual(task.result.implementation.changes);

    const intent = await taskData(root, '/intent');
    expect(JSON.parse(intent.stdout)).toEqual(task.intent);
    for (const output of [objectives.stdout, changes.stdout, intent.stdout]) {
      expect(output).not.toContain('SIBLING');
      expect(output).not.toContain('TASK-20000000-MARKER');
      expect(output).not.toContain('task-envelope/v1');
      expect(output).not.toContain('ownedPaths');
    }
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-SCOPE-SELECTION
  it('WI-0045-10000000_TC-SCOPE-SELECTION rejects missing unknown and duplicate record selectors', async () => {
    const root = await fixtureRepository();
    const missingWorkItem = await run(['work-item', 'data', '--path', '/title', '--repository-root', root]);
    expect(missingWorkItem.code).toBe(1);
    expect(missingWorkItem.stdout).toBe('');
    expect(missingWorkItem.stderr).toContain('Usage: sdlc work-item data --work-item <work-item>');

    const missingTask = await run(['task', 'data', '--path', '/intent', '--repository-root', root]);
    expect(missingTask.code).toBe(1);
    expect(missingTask.stdout).toBe('');
    expect(missingTask.stderr).toContain('Usage: sdlc task data --task <task-identifier>');

    const unknownWorkItem = await run(['work-item', 'data', '--work-item', 'WI-0999', '--path', '/title', '--repository-root', root]);
    expect(unknownWorkItem.code).toBe(1);
    expect(unknownWorkItem.stdout).toBe('');
    expect(unknownWorkItem.stderr).toContain('Work item not found: WI-0999');

    const unknownTask = await run(['task', 'data', '--task', 'WI-0001-99000000', '--path', '/intent', '--repository-root', root]);
    expect(unknownTask.code).toBe(1);
    expect(unknownTask.stdout).toBe('');
    expect(unknownTask.stderr).toContain('Task not found: WI-0001-99000000');

    const unknownTaskWorkItem = await run(['task', 'data', '--task', 'WI-0999-10000000', '--path', '/intent', '--repository-root', root]);
    expect(unknownTaskWorkItem.code).toBe(1);
    expect(unknownTaskWorkItem.stdout).toBe('');
    expect(unknownTaskWorkItem.stderr).toContain('Work item not found: WI-0999');

    const unknownJson = await run(['work-item', 'data', '--work-item', 'WI-0999', '--path', '/title', '--repository-root', root, '--json']);
    expect(unknownJson.code).toBe(1);
    const unknownReport = JSON.parse(unknownJson.stdout) as DataResponse;
    expect(unknownReport).toEqual({ schema: DATA_SCHEMA_ID, valid: false, recordType: 'work-item', recordId: 'WI-0999', path: '/title', source: null, findings: ['Work item not found: WI-0999'] });

    const duplicateWorkItem = await run(['work-item', 'data', '--work-item', WORK_ITEM_ID, '--work-item', SIBLING_WORK_ITEM_ID, '--path', '/title', '--repository-root', root]);
    expect(duplicateWorkItem.code).toBe(1);
    expect(duplicateWorkItem.stdout).toBe('');
    expect(duplicateWorkItem.stderr).toContain('Duplicate --work-item option.');

    const duplicateTask = await run(['task', 'data', '--task', TASK_ID, '--task', NULL_RESULT_TASK_ID, '--path', '/intent', '--repository-root', root]);
    expect(duplicateTask.code).toBe(1);
    expect(duplicateTask.stdout).toBe('');
    expect(duplicateTask.stderr).toContain('Duplicate --task option.');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-MISSING-PATH
  it('WI-0045-10000000_TC-MISSING-PATH reports unresolved paths without ancestor fallback', async () => {
    const root = await fixtureRepository();
    const cases: Array<[() => Promise<CliRun>, () => Promise<CliRun>, string]> = [
      [() => workItemData(root, '/kinds/missingLeaf'), () => workItemData(root, '/kinds/missingLeaf', '--json'), '/kinds/missingLeaf'],
      [() => workItemData(root, '/absent/leaf'), () => workItemData(root, '/absent/leaf', '--json'), '/absent/leaf'],
      [() => taskData(root, '/intent/missingLeaf'), () => taskData(root, '/intent/missingLeaf', TASK_ID, '--json'), '/intent/missingLeaf'],
      [() => taskData(root, '/result/absent/leaf'), () => taskData(root, '/result/absent/leaf', TASK_ID, '--json'), '/result/absent/leaf'],
    ];
    for (const [plain, json, path] of cases) {
      const text = await plain();
      expect(text.code, path).toBe(1);
      expect(text.stdout, path).toBe('');
      expect(text.stderr, path).toContain(`"${path}"`);
      expect(text.stderr, path).not.toContain('MARKER');

      const machine = await json();
      expect(machine.code, path).toBe(1);
      const report = JSON.parse(machine.stdout) as DataResponse;
      expect(report.valid, path).toBe(false);
      expect(report.path, path).toBe(path);
      expect(report, path).not.toHaveProperty('data');
      expect(report.findings.length, path).toBeGreaterThan(0);
      expect(report.findings.join('\n'), path).toContain(`"${path}"`);
      expect(machine.stdout, path).not.toContain('MARKER');
    }
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-JSON-LOSSLESS
  it('WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output', async () => {
    const root = await fixtureRepository();
    const record = workItemRecord(WORK_ITEM_ID, 'WI-0001-MARKER');
    const kinds = record.kinds as Record<string, unknown>;
    const workItemCases: Array<[string, unknown]> = [
      ['/lossless', record.lossless],
      ['/requirements', record.requirements],
      ['/kinds/object', kinds.object],
      ['/kinds/array', kinds.array],
      ['/kinds/string', 'text'],
      ['/kinds/number', 42.5],
      ['/kinds/boolean', false],
      ['/kinds/null', null],
      ['/kinds/emptyArray', []],
    ];
    for (const [path, expected] of workItemCases) {
      const result = await workItemData(root, path, '--json');
      expect(result.code, path).toBe(0);
      const report = JSON.parse(result.stdout) as DataResponse;
      expect(report, path).toEqual({
        schema: DATA_SCHEMA_ID,
        valid: true,
        recordType: 'work-item',
        recordId: WORK_ITEM_ID,
        path,
        source: { repositoryPath: WORK_ITEM_PATH, format: 'json' },
        data: expected,
        findings: [],
      });
      await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, report), path).resolves.toEqual([]);
    }

    const result = implementationResult('RESULT-10000000-MARKER');
    const taskResponse = await taskData(root, '/result', TASK_ID, '--json');
    expect(taskResponse.code).toBe(0);
    const taskReport = JSON.parse(taskResponse.stdout) as DataResponse;
    expect(taskReport).toEqual({
      schema: DATA_SCHEMA_ID,
      valid: true,
      recordType: 'task',
      recordId: TASK_ID,
      path: '/result',
      source: { repositoryPath: TASK_PATH, format: 'yaml' },
      data: result,
      findings: [],
    });
    await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, taskReport)).resolves.toEqual([]);

    const failure = await workItemData(root, '/kinds/absent', '--json');
    expect(failure.code).toBe(1);
    const failureReport = JSON.parse(failure.stdout) as DataResponse;
    expect(failureReport).not.toHaveProperty('data');
    await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, failureReport)).resolves.toEqual([]);
    // The response contract rejects a failure that carries data and a success that omits it.
    expect(await validateAgainstSchema(DATA_RESPONSE_SCHEMA, { ...failureReport, data: null })).not.toEqual([]);
    const { data: _data, ...withoutData } = JSON.parse((await workItemData(root, '/kinds/null', '--json')).stdout) as DataResponse;
    expect(await validateAgainstSchema(DATA_RESPONSE_SCHEMA, withoutData)).not.toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-SCOPE-ISOLATION
  it('WI-0045-10000000_TC-SCOPE-ISOLATION keeps selected records isolated from siblings and malformed neighbors', async () => {
    const malformedSiblingTask = `.docs/work-items/${WORK_ITEM_ID}/steps/${WORK_ITEM_ID}-30000000-validation.yaml`;
    const root = await fixtureRepository({
      [SIBLING_WORK_ITEM_PATH]: '{ "workItemId": "WI-0002", "marker": "WI-0002-MARKER", ',
      [malformedSiblingTask]: 'taskUid: WI-0001-30000000\ntask: [unclosed\nmarker: MALFORMED-SIBLING-MARKER\n',
      [SIBLING_TASK_PATH]: 'not: [valid\n',
    });
    const siblingBytes = {
      workItem: await readFile(join(root, SIBLING_WORK_ITEM_PATH)),
      task: await readFile(join(root, malformedSiblingTask)),
      siblingTask: await readFile(join(root, SIBLING_TASK_PATH)),
    };

    const workItem = await workItemData(root, '/marker');
    expect(workItem.code).toBe(0);
    expect(JSON.parse(workItem.stdout)).toBe('WI-0001-MARKER');
    const wholeWorkItem = await workItemData(root, '/requirements', '--json');
    expect(wholeWorkItem.code).toBe(0);
    expect(wholeWorkItem.stdout).not.toContain('WI-0002');

    const task = await taskData(root, '/intent/marker');
    expect(task.code).toBe(0);
    expect(JSON.parse(task.stdout)).toBe('TASK-10000000-MARKER');
    const result = await taskData(root, '/result/marker');
    expect(JSON.parse(result.stdout)).toBe('RESULT-10000000-MARKER');
    const otherTask = await taskData(root, '/intent/marker', NULL_RESULT_TASK_ID);
    expect(otherTask.code).toBe(0);
    expect(JSON.parse(otherTask.stdout)).toBe('TASK-20000000-MARKER');
    for (const output of [workItem, wholeWorkItem, task, result, otherTask]) {
      expect(output.stderr).toBe('');
      expect(output.stdout).not.toContain('SIBLING');
      expect(output.stdout).not.toContain('MALFORMED');
    }

    // A malformed sibling is reported only when it is the selected record.
    const sibling = await run(['work-item', 'data', '--work-item', SIBLING_WORK_ITEM_ID, '--path', '/marker', '--repository-root', root]);
    expect(sibling.code).toBe(1);
    expect(sibling.stdout).toBe('');
    expect(sibling.stderr).toContain(SIBLING_WORK_ITEM_PATH);

    expect(await readFile(join(root, SIBLING_WORK_ITEM_PATH))).toEqual(siblingBytes.workItem);
    expect(await readFile(join(root, malformedSiblingTask))).toEqual(siblingBytes.task);
    expect(await readFile(join(root, SIBLING_TASK_PATH))).toEqual(siblingBytes.siblingTask);
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-READ-ONLY
  it('WI-0045-10000000_TC-READ-ONLY proves successful and failed reads are read-only', async () => {
    const malformedTaskPath = `.docs/work-items/${SIBLING_WORK_ITEM_ID}/steps/${SIBLING_WORK_ITEM_ID}-20000000-review.yaml`;
    const root = await fixtureRepository({ [malformedTaskPath]: 'taskUid: WI-0002-20000000\ntask: {unclosed\n' }, { commit: true });
    const before = await repositorySnapshot(root);
    expect(before['git:refs']).toContain('refs/heads/master');

    const invocations: Array<[string, () => Promise<CliRun>, number]> = [
      ['work-item success', () => workItemData(root, '/requirements/items'), 0],
      ['work-item json success', () => workItemData(root, '/status', '--json'), 0],
      ['task success', () => taskData(root, '/intent/objectives'), 0],
      ['task json success', () => taskData(root, '/result/status', TASK_ID, '--json'), 0],
      ['missing path', () => workItemData(root, '/absent'), 1],
      ['missing task path', () => taskData(root, '/result/absent', TASK_ID, '--json'), 1],
      ['unsafe path', () => workItemData(root, '/__proto__/polluted'), 1],
      ['task boundary', () => taskData(root, '/status'), 1],
      ['unknown work item', () => run(['work-item', 'data', '--work-item', 'WI-0999', '--path', '/status', '--repository-root', root]), 1],
      ['unknown task', () => taskData(root, '/intent', 'WI-0001-99000000'), 1],
      ['malformed task', () => taskData(root, '/intent', 'WI-0002-20000000'), 1],
      ['duplicate option', () => run(['work-item', 'data', '--work-item', WORK_ITEM_ID, '--path', '/a', '--path', '/b', '--repository-root', root]), 1],
    ];
    for (const [name, invoke, expectedCode] of invocations) {
      const result = await invoke();
      expect(result.code, name).toBe(expectedCode);
    }
    expect(await repositorySnapshot(root)).toEqual(before);
    const workItem = JSON.parse(await readFile(join(root, WORK_ITEM_PATH), 'utf8')) as { status: string };
    expect(workItem.status).toBe('planned');
    const task = YAML.parse(await readFile(join(root, TASK_PATH), 'utf8')) as { processingStatus: string; task: { status: string } };
    expect(task.processingStatus).toBe('unprocessed');
    expect(task.task.status).toBe('implemented');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-INVALID-DOCUMENT
  it('WI-0045-10000000_TC-INVALID-DOCUMENT fails clearly for malformed selected documents', async () => {
    const twoDocumentsPath = `.docs/work-items/${WORK_ITEM_ID}/steps/${WORK_ITEM_ID}-40000000-validation.yaml`;
    const duplicateKeyPath = `.docs/work-items/${WORK_ITEM_ID}/steps/${WORK_ITEM_ID}-50000000-validation.yaml`;
    const wrongUidPath = `.docs/work-items/${WORK_ITEM_ID}/steps/${WORK_ITEM_ID}-60000000-validation.yaml`;
    const root = await fixtureRepository({
      [WORK_ITEM_PATH]: '{ "workItemId": "WI-0001", "stepsPath": ".docs/work-items/WI-0001/steps/", "marker": "MALFORMED-WORK-ITEM" ',
      [twoDocumentsPath]: YAML.stringify(taskEnvelope('WI-0001-40000000', 'validation', 'FIRST-DOCUMENT', null)) + '---\nsecond: document\n',
      [duplicateKeyPath]: 'taskUid: WI-0001-50000000\ntaskUid: WI-0001-50000000\ntask:\n  intent: {}\n',
      [wrongUidPath]: YAML.stringify(taskEnvelope('WI-0001-70000000', 'validation', 'WRONG-UID', null)),
    });
    const workItem = await workItemData(root, '/marker');
    expect(workItem.code).toBe(1);
    expect(workItem.stdout).toBe('');
    expect(workItem.stderr).toContain(WORK_ITEM_PATH);
    expect(workItem.stderr).not.toContain('WI-0002');

    const workItemJson = await workItemData(root, '/marker', '--json');
    expect(workItemJson.code).toBe(1);
    const workItemReport = JSON.parse(workItemJson.stdout) as DataResponse;
    expect(workItemReport.valid).toBe(false);
    expect(workItemReport).not.toHaveProperty('data');
    expect(workItemReport.source).toEqual({ repositoryPath: WORK_ITEM_PATH, format: 'json' });
    expect(workItemReport.findings.join('\n')).toContain(WORK_ITEM_PATH);
    await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, workItemReport)).resolves.toEqual([]);

    // The selected task's work item must parse too: no task is read from an unparseable work item.
    const taskOfMalformed = await taskData(root, '/intent');
    expect(taskOfMalformed.code).toBe(1);
    expect(taskOfMalformed.stdout).toBe('');
    expect(taskOfMalformed.stderr).toContain(WORK_ITEM_PATH);

    const taskRoot = await fixtureRepository({
      [TASK_PATH]: 'schema: https://schemas.handschuh.dev/sdlc/task-envelope/v1\ntaskUid: WI-0001-10000000\ntask:\n  intent: [unclosed\n',
      [twoDocumentsPath]: YAML.stringify(taskEnvelope('WI-0001-40000000', 'validation', 'FIRST-DOCUMENT', null)) + '---\nsecond: document\n',
      [duplicateKeyPath]: 'taskUid: WI-0001-50000000\ntaskUid: WI-0001-50000000\ntask:\n  intent: {}\n',
      [wrongUidPath]: YAML.stringify(taskEnvelope('WI-0001-70000000', 'validation', 'WRONG-UID', null)),
    });
    const cases: Array<[string, string]> = [
      [TASK_ID, TASK_PATH],
      ['WI-0001-40000000', twoDocumentsPath],
      ['WI-0001-50000000', duplicateKeyPath],
      ['WI-0001-60000000', wrongUidPath],
    ];
    for (const [taskId, path] of cases) {
      const text = await taskData(taskRoot, '/intent', taskId);
      expect(text.code, taskId).toBe(1);
      expect(text.stdout, taskId).toBe('');
      expect(text.stderr, taskId).toContain(path);
      const json = await taskData(taskRoot, '/intent', taskId, '--json');
      expect(json.code, taskId).toBe(1);
      const report = JSON.parse(json.stdout) as DataResponse;
      expect(report, taskId).not.toHaveProperty('data');
      expect(report.source, taskId).toEqual({ repositoryPath: path, format: 'yaml' });
      expect(json.stdout, taskId).not.toContain('FIRST-DOCUMENT');
      expect(json.stdout, taskId).not.toContain('WRONG-UID');
      expect(json.stdout, taskId).not.toContain('SIBLING');
    }
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-EXISTING-REGRESSIONS
  it('WI-0045-10000000_TC-EXISTING-REGRESSIONS preserves existing reference and list command behavior', async () => {
    const root = await fixtureRepository({}, { commit: true });
    const before = await repositorySnapshot(root);
    const previousDirectory = process.cwd();
    process.chdir(root);
    try {
      const resolved = await run(['ref', 'resolve', '--ref', `${WORK_ITEM_ID}#work-item.json#requirement/${WORK_ITEM_ID}_REQ_001`, '--json']);
      expect(resolved.code).toBe(0);
      const resolution = JSON.parse(resolved.stdout) as { valid: boolean; resolution: { repositoryPath: string; data: { id: string; name: string } } };
      expect(resolution.valid).toBe(true);
      expect(resolution.resolution.repositoryPath).toBe(WORK_ITEM_PATH);
      expect(resolution.resolution.data).toEqual(expect.objectContaining({ id: 'WI-0001_REQ_001', name: 'listed-second' }));

      const workItems = await run(['work-item', 'list', '--json']);
      expect(workItems.code).toBe(0);
      const workItemReport = JSON.parse(workItems.stdout) as { schema: string; items: unknown[] };
      expect(workItemReport.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1');
      expect(workItemReport.items).toEqual([
        { workItemId: 'WI-0001', status: 'planned', title: 'Data fixture WI-0001', path: WORK_ITEM_PATH },
        { workItemId: 'WI-0002', status: 'planned', title: 'Data fixture WI-0002', path: SIBLING_WORK_ITEM_PATH },
        { workItemId: 'WI-0004', status: 'written', title: 'Request-only fixture', path: `.docs/work-items/${REQUEST_ONLY_WORK_ITEM_ID}/work-item-request.md` },
      ]);

      const tasks = await run(['task', 'list', '--work-item', WORK_ITEM_ID, '--json']);
      expect(tasks.code).toBe(0);
      const taskReport = JSON.parse(tasks.stdout) as { schema: string; workItemId: string; items: Array<{ taskUid: string; path: string; taskStatus: string }> };
      expect(taskReport.schema).toBe('sdlc-task-list/v1');
      expect(taskReport.workItemId).toBe(WORK_ITEM_ID);
      expect(taskReport.items.map((item) => [item.taskUid, item.path, item.taskStatus])).toEqual([
        [TASK_ID, TASK_PATH, 'implemented'],
        [NULL_RESULT_TASK_ID, NULL_RESULT_TASK_PATH, 'planned'],
      ]);
    } finally {
      process.chdir(previousDirectory);
    }
    expect(await repositorySnapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-TASK-PATH-BOUNDARY
  it('WI-0045-10000000_TC-TASK-PATH-BOUNDARY rejects task paths outside the intent and result boundary', async () => {
    const root = await fixtureRepository();
    for (const path of ['/status', '/taskSchema', '/intentSchema', '/governance', '/taskUid', '/']) {
      const text = await taskData(root, path);
      expect(text.code, path).toBe(1);
      expect(text.stdout, path).toBe('');
      expect(text.stderr, path).toContain(`"${path}"`);
      const json = await taskData(root, path, TASK_ID, '--json');
      expect(json.code, path).toBe(1);
      const report = JSON.parse(json.stdout) as DataResponse;
      expect(report.valid, path).toBe(false);
      expect(report, path).not.toHaveProperty('data');
      expect(report.findings.join('\n'), path).toContain(`"${path}"`);
      expect(json.stdout, path).not.toContain('implementation/v1');
    }
    const boundary = await taskData(root, '/status');
    expect(boundary.stderr).toContain('/intent or /result');
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-PATH-OPTION-ERRORS
  it('WI-0045-10000000_TC-PATH-OPTION-ERRORS rejects missing duplicate and empty path options', async () => {
    const root = await fixtureRepository();
    const invocations: Array<[readonly string[], string]> = [
      [['work-item', 'data', '--work-item', WORK_ITEM_ID, '--repository-root', root], '--path'],
      [['task', 'data', '--task', TASK_ID, '--repository-root', root], '--path'],
      [['work-item', 'data', '--work-item', WORK_ITEM_ID, '--path', '/title', '--path', '/status', '--repository-root', root], 'Duplicate --path option.'],
      [['task', 'data', '--task', TASK_ID, '--path', '/intent', '--path', '/result', '--repository-root', root], 'Duplicate --path option.'],
      [['work-item', 'data', '--work-item', WORK_ITEM_ID, '--path', '', '--repository-root', root], '--path'],
      [['task', 'data', '--task', TASK_ID, '--path', '', '--repository-root', root], '--path'],
      [['work-item', 'data', '--work-item', WORK_ITEM_ID, '--path', '/title', '--repository-root', root, '--repository-root', root], 'Duplicate --repository-root option.'],
      [['task', 'data', '--task', TASK_ID, '--path', '/intent', '--repository-root', root, '--repository-root', root], 'Duplicate --repository-root option.'],
    ];
    for (const [args, message] of invocations) {
      const result = await run(args);
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.stdout, args.join(' ')).toBe('');
      expect(result.stderr, args.join(' ')).toContain(message);
    }
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-MALFORMED-SELECTOR
  it('WI-0045-10000000_TC-MALFORMED-SELECTOR rejects malformed record identifiers and unqualified work items', async () => {
    const root = await fixtureRepository();
    const malformed: Array<[readonly string[], string]> = [
      [['work-item', 'data', '--work-item', 'wi-0001'], 'Invalid work-item identifier: wi-0001'],
      [['work-item', 'data', '--work-item', '../WI-1'], 'Invalid work-item identifier: ../WI-1'],
      [['work-item', 'data', '--work-item', TASK_ID], `Invalid work-item identifier: ${TASK_ID}`],
      [['task', 'data', '--task', 'wi-0001-10000000'], 'Invalid task identifier: wi-0001-10000000'],
      [['task', 'data', '--task', '../WI-1'], 'Invalid task identifier: ../WI-1'],
      [['task', 'data', '--task', WORK_ITEM_ID], `Invalid task identifier: ${WORK_ITEM_ID}`],
    ];
    for (const [args, message] of malformed) {
      for (const extra of [[], ['--json']]) {
        const result = await run([...args, '--path', '/intent', '--repository-root', root, ...extra]);
        expect(result.code, args.join(' ')).toBe(1);
        expect(result.stdout, args.join(' ')).toBe('');
        expect(result.stderr, args.join(' ')).toContain(message);
      }
    }

    const requestOnly = await run(['work-item', 'data', '--work-item', REQUEST_ONLY_WORK_ITEM_ID, '--path', '/title', '--repository-root', root]);
    expect(requestOnly.code).toBe(1);
    expect(requestOnly.stdout).toBe('');
    expect(requestOnly.stderr).toContain(`Work item ${REQUEST_ONLY_WORK_ITEM_ID} is not qualified`);
    expect(requestOnly.stderr).toContain(`.docs/work-items/${REQUEST_ONLY_WORK_ITEM_ID}/work-item.json`);

    const requestOnlyTask = await run(['task', 'data', '--task', `${REQUEST_ONLY_WORK_ITEM_ID}-10000000`, '--path', '/intent', '--repository-root', root, '--json']);
    expect(requestOnlyTask.code).toBe(1);
    const report = JSON.parse(requestOnlyTask.stdout) as DataResponse;
    expect(report.valid).toBe(false);
    expect(report).not.toHaveProperty('data');
    expect(report.findings.join('\n')).toContain(`Work item ${REQUEST_ONLY_WORK_ITEM_ID} is not qualified`);
  });

  // SDLC-TEST-CASE: WI-0045-10000000_TC-NULL-RESULT
  it('WI-0045-10000000_TC-NULL-RESULT returns a null task result and rejects traversal through it', async () => {
    const root = await fixtureRepository();
    const nullResult = await taskData(root, '/result', NULL_RESULT_TASK_ID, '--json');
    expect(nullResult.code).toBe(0);
    const report = JSON.parse(nullResult.stdout) as DataResponse;
    expect(report.valid).toBe(true);
    expect(report).toHaveProperty('data', null);
    expect(report.source).toEqual({ repositoryPath: NULL_RESULT_TASK_PATH, format: 'yaml' });

    const plain = await taskData(root, '/result', NULL_RESULT_TASK_ID);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe('null');

    const below = await taskData(root, '/result/testCases', NULL_RESULT_TASK_ID, '--json');
    expect(below.code).toBe(1);
    const belowReport = JSON.parse(below.stdout) as DataResponse;
    expect(belowReport.valid).toBe(false);
    expect(belowReport).not.toHaveProperty('data');
    expect(belowReport.findings).toHaveLength(1);
    expect(belowReport.findings[0]).toContain('"/result/testCases"');
    expect(belowReport.findings[0]).toContain('null');
    expect(belowReport.findings[0]).not.toContain('not found');
  });
});

describe('work-item data reads the complexity ratings', () => {
  // SDLC-TEST-CASE: WI-0098-10000000_TC-DATA-READS-COMPLEXITY
  it('WI-0098-10000000_TC-DATA-READS-COMPLEXITY returns the ratings in JSON and reports a record without them', async () => {
    const complexity = { planning: 'moderate', implementation: 'routine', testing: 'high' };
    const rated = { ...workItemRecord(WORK_ITEM_ID, 'WI-0001-MARKER'), status: 'complete', complexity };
    // WI-0001 is a complete record with ratings; the standard WI-0002 record has none.
    const root = await fixtureRepository({ [WORK_ITEM_PATH]: `${JSON.stringify(rated, null, 2)}\n` }, { commit: true });
    const before = await repositorySnapshot(root);

    const reads: Array<readonly [string, unknown]> = [['/complexity', complexity], ['/complexity/testing', 'high']];
    for (const [path, expected] of reads) {
      const result = await workItemData(root, path, '--json');
      expect(result.code, `${path}\n${result.stderr}`).toBe(0);
      const report = JSON.parse(result.stdout) as DataResponse;
      expect(report.valid, path).toBe(true);
      expect(report.recordId, path).toBe(WORK_ITEM_ID);
      expect(report.path, path).toBe(path);
      expect(report.data, path).toEqual(expected);
      expect(report.findings, path).toEqual([]);
      await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, report), path).resolves.toEqual([]);
    }

    const unrated = await run(['work-item', 'data', '--work-item', SIBLING_WORK_ITEM_ID, '--path', '/complexity', '--repository-root', root, '--json']);
    expect(unrated.code).toBe(1);
    const unratedReport = JSON.parse(unrated.stdout) as DataResponse;
    expect(unratedReport.valid).toBe(false);
    expect(unratedReport.recordId).toBe(SIBLING_WORK_ITEM_ID);
    expect(unratedReport).not.toHaveProperty('data');
    expect(unratedReport.findings).toHaveLength(1);
    expect(unratedReport.findings[0]).toContain('/complexity');
    await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, unratedReport)).resolves.toEqual([]);

    expect(await repositorySnapshot(root)).toEqual(before);
  });
});

describe('data commands select values through array indexes', { timeout: DATA_COMMAND_TEST_TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0238-10000000_TC-CLI-INDEX-SELECT
  it('WI-0238-10000000_TC-CLI-INDEX-SELECT work-item data and task data print values selected through array indexes', async () => {
    const root = await fixtureRepository({}, { commit: true });
    const before = await repositorySnapshot(root);
    const items = (workItemRecord(WORK_ITEM_ID, 'WI-0001-MARKER').requirements as { items: Array<{ acceptanceCriteria: unknown }> }).items;
    const path = '/requirements/items/0/acceptanceCriteria';

    const plain = await workItemData(root, path);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toBe(JSON.stringify(items[0]!.acceptanceCriteria, null, 2));

    const machine = await workItemData(root, path, '--json');
    expect(machine.code, machine.stderr).toBe(0);
    const report = JSON.parse(machine.stdout) as DataResponse;
    expect(report.valid).toBe(true);
    expect(report.recordId).toBe(WORK_ITEM_ID);
    expect(report.path).toBe(path);
    expect(report.data).toEqual(items[0]!.acceptanceCriteria);
    expect(report.findings).toEqual([]);
    await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, report)).resolves.toEqual([]);

    const nested = await workItemData(root, '/requirements/items/1/acceptanceCriteria/0/id');
    expect(nested.code, nested.stderr).toBe(0);
    expect(JSON.parse(nested.stdout)).toBe(`${WORK_ITEM_ID}_REQ_001_AC_002`);

    const task = await taskData(root, '/intent/objectives/0/id');
    expect(task.code, task.stderr).toBe(0);
    expect(task.stderr).toBe('');
    expect(JSON.parse(task.stdout)).toBe(`${TASK_ID}_OBJ-002`);
    const taskJson = await taskData(root, '/intent/objectives/0/id', TASK_ID, '--json');
    expect(taskJson.code, taskJson.stderr).toBe(0);
    const taskReport = JSON.parse(taskJson.stdout) as DataResponse;
    expect(taskReport.valid).toBe(true);
    expect(taskReport.data).toBe(`${TASK_ID}_OBJ-002`);
    await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, taskReport)).resolves.toEqual([]);

    expect(await repositorySnapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0238-10000000_TC-CLI-ARRAY-FINDINGS
  it('WI-0238-10000000_TC-CLI-ARRAY-FINDINGS work-item data rejects the non-index path and an index past the end', async () => {
    const root = await fixtureRepository({}, { commit: true });
    const before = await repositorySnapshot(root);
    const cases: Array<readonly [string, boolean]> = [
      ['/requirements/items/acceptanceCriteria', true],
      ['/requirements/items/2', false],
    ];
    for (const [path, namesIndex] of cases) {
      const plain = await workItemData(root, path);
      expect(plain.code, path).toBe(1);
      expect(plain.stdout, path).toBe('');
      const lines = plain.stderr.split('\n').filter((line) => line.startsWith('Finding:'));
      expect(lines, path).toHaveLength(1);
      expect(lines[0], path).toContain(`"${path}"`);
      expect(lines[0], path).not.toContain('array traversal is not supported');
      if (namesIndex) expect(lines[0], path).toContain('index');

      const machine = await workItemData(root, path, '--json');
      expect(machine.code, path).toBe(1);
      const report = JSON.parse(machine.stdout) as DataResponse;
      expect(report.valid, path).toBe(false);
      expect(report.path, path).toBe(path);
      expect(report, path).not.toHaveProperty('data');
      expect(report.findings, path).toHaveLength(1);
      expect(report.findings[0], path).toContain(`"${path}"`);
      expect(report.findings[0], path).not.toContain('array traversal is not supported');
      if (namesIndex) expect(report.findings[0], path).toContain('index');
      await expect(validateAgainstSchema(DATA_RESPONSE_SCHEMA, report), path).resolves.toEqual([]);
    }
    expect(await repositorySnapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0238-10000000_TC-SKILL-RULE
  it('WI-0238-10000000_TC-SKILL-RULE SKILL.md describes selection by array index in Reading record data', async () => {
    const skill = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'SKILL.md'), 'utf8');
    const start = skill.indexOf('### Reading record data');
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = skill.slice(start + 1);
    const next = rest.search(/\n#{1,6} /u);
    const section = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/gu, ' ');
    expect(section).toContain('/requirements/items/0/acceptanceCriteria');
    expect(section).toMatch(/array index/u);
    expect(section).toMatch(/zero-based/u);
    expect(section).toMatch(/index past the end/u);
    expect(section).not.toContain('Array indexing is not supported');
    expect(section).not.toContain('selects object properties only');
    expect(section).not.toMatch(/`\/requirements\/items\/0` is reported as a boundary finding/u);
  });
});
