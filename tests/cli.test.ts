import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../src/cli/main.js';
import { discoverNextTask, discoverTasks, discoverWorkItems, DiscoveryError, enumerateWorkItemObjects, SUPPORTED_WORK_ITEM_OBJECT_EXTENSIONS, statTrackedPath } from '../src/core/discovery.js';
import { collectionDefinitions, collectionNamesForCommand, listCollection, listWorkItemCollection } from '../src/core/collection-list.js';
import { discoverReferenceSchemas } from '../src/core/reference.js';
import { isPendingResolution, resolveReference, type TaskContext } from '../src/core/reference-resolution.js';
import { validateAgainstSchema, validateTaskLifecycleTransition, validateWorkItem } from '../src/core/work-item-validation.js';
import { buildDependencyGraph } from '../src/core/dependency-graph.js';
import { repositoryInfo } from '../src/core/repository.js';
import { commandContext, resolveSdlcConfig } from '../src/core/configuration.js';
import { defineReferencedTestCases } from './support/test-strategy-fixture.js';
import {
  acceptanceCriterionId,
  copyStoredWorkItemFixture,
  createReferenceFixtureRepository,
  createWorkItemFixtureRepository,
  FIXTURE_GLOBAL_REPOSITORY_ID,
  removeFixtureRepository,
  requirementId,
  writeFixtureWorkItems,
} from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);

/** The package root; captured at module load because tests change the working directory. */
const packageRoot = process.cwd();
const temporaryDirectories: string[] = [];

/**
 * Copy the stored WI-0026 fixture work item and the package sources into a temporary root,
 * defining the test cases WI-0026 references so the copy validates as a complete work item.
 */
async function workItem26Fixture(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(root);
  await copyStoredWorkItemFixture(root, 'WI-0026');
  for (const entry of ['schemas', '.cline', 'src', 'tests']) {
    await cp(join(process.cwd(), entry), join(root, entry), { recursive: true });
  }
  for (const entry of ['package.json', 'tsconfig.json', 'README.md', 'yarn.lock']) {
    await cp(join(process.cwd(), entry), join(root, entry));
  }
  await defineReferencedTestCases(root, 'WI-0026');
  return root;
}

/** The WI-0026 fixture as a Git repository with the work item tracked. */
async function trackedWorkItem26Fixture(prefix: string): Promise<string> {
  const root = await workItem26Fixture(prefix);
  await execFileAsync('git', ['-C', root, 'init', '--quiet', '--initial-branch=master']);
  await execFileAsync('git', ['-C', root, 'add', '--', '.docs']);
  return root;
}

async function inDirectory<T>(directory: string, callback: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  try {
    process.chdir(directory);
    return await callback();
  } finally {
    process.chdir(originalCwd);
  }
}

/**
 * Run a callback with the working directory inside a temporary reference fixture repository
 * (see REFERENCE_FIXTURE_WORK_ITEMS). Commands such as `ref`, `stat`, `work-item list`, and
 * `task list` have no repository option, so the test enters the fixture instead of the checkout.
 */
async function inReferenceFixture<T>(callback: (root: string) => Promise<T>, directory = '.'): Promise<T> {
  const root = await createReferenceFixtureRepository();
  try {
    return await inDirectory(join(root, directory), () => callback(root));
  } finally {
    await removeFixtureRepository(root);
  }
}

interface ResolutionFixtureTask {
  readonly orderKey: string;
  readonly taskType: string;
  readonly status: string;
  readonly intent?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
}

/** Write a minimal work item and task envelopes for reference-resolution tests. */
async function writeResolutionWorkItem(root: string, workItemId: string, tasks: readonly ResolutionFixtureTask[]): Promise<void> {
  const steps = join(root, '.docs', 'work-items', workItemId, 'steps');
  await mkdir(steps, { recursive: true });
  await writeFile(join(root, '.docs', 'work-items', workItemId, 'work-item.json'), JSON.stringify({
    workItemId,
    status: 'planned',
    title: 'Resolution fixture',
    stepsPath: `.docs/work-items/${workItemId}/steps/`,
    requirements: { items: [{ id: `${workItemId}_REQ_001`, acceptanceCriteria: [] }] },
  }));
  for (const task of tasks) {
    const taskUid = `${workItemId}-${task.orderKey}`;
    const schema = task.taskType === 'test-strategy' ? 'task-test-strategy' : `task-${task.taskType}`;
    await writeFile(join(steps, `${taskUid}-${task.taskType}.yaml`), YAML.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
      workItemId,
      taskUid,
      orderKey: task.orderKey,
      parentTaskUid: null,
      taskType: task.taskType,
      processingStatus: 'unprocessed',
      title: 'Resolution fixture',
      objective: 'Resolution fixture',
      references: { required: [], informational: [] },
      dependsOn: [],
      task: {
        status: task.status,
        taskSchema: `https://schemas.handschuh.dev/sdlc/${schema}/v1`,
        intentSchema: `https://schemas.handschuh.dev/sdlc/${schema}/v1#/properties/intent`,
        resultSchema: `https://schemas.handschuh.dev/sdlc/${schema}/v1#/properties/result`,
        intent: task.intent ?? {},
        ...(task.result === undefined ? {} : { result: task.result }),
      },
    }));
  }
}

async function resolutionContext(root: string, workItemId: string, taskUid: string): Promise<TaskContext> {
  const steps = join(root, '.docs', 'work-items', workItemId, 'steps');
  const name = (await readdir(steps)).find((entry) => entry.startsWith(`${taskUid}-`))!;
  const fullPath = join(steps, name);
  return {
    taskUid,
    document: { fullPath, repositoryPath: `.docs/work-items/${workItemId}/steps/${name}`, format: 'yaml', value: YAML.parse(await readFile(fullPath, 'utf8')) },
  };
}

const WORK_ITEM_VALIDATION_RESPONSE_SCHEMA = 'sdlc-work-item-validation/v2/sdlc-work-item-validation.schema.json';

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('CLI interface', () => {
  it.each(['-h', '--help'])('prints help for %s', async (argument) => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([argument])).resolves.toBe(0);

    expect(output.join('\n')).toContain('Usage: sdlc [options]');
    expect(output.join('\n')).toContain('-h, --help');
    expect(output.join('\n')).toContain('-v, --version');
  });

  it('exposes work-item start help', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'start', '--help'])).resolves.toBe(0);

    expect(output.join('\n')).toContain('Usage: sdlc work-item start --work-item <work-item>');
  });

  it('lists every registry-backed collection under its resource help', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['task', '--help'])).resolves.toBe(0);
    await expect(main(['work-item', '--help'])).resolves.toBe(0);

    const help = output.join('\n');
    expect(collectionDefinitions().length).toBeGreaterThan(collectionNamesForCommand('task').length);
    for (const collection of collectionNamesForCommand('task')) expect(help).toContain(`sdlc task ${collection} list`);
    for (const collection of collectionNamesForCommand('work-item')) expect(help).toContain(`sdlc work-item ${collection} list`);
  });

  it('resolves repository-dependent commands from a nested CWD repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-operative-root-'));
    temporaryDirectories.push(root);
    const nested = join(root, 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(join(root, 'README.md'), 'separate repository\n');
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await execFileAsync('git', ['-C', root, 'add', '--', 'README.md']);

    const originalCwd = process.cwd();
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    try {
      process.chdir(nested);
      await expect(main(['stat', '--path', 'README.md', '--json'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }

    const report = JSON.parse(output.join('\n')) as { repositoryPath: string; fullPath: string; tracked: boolean };
    expect(report.repositoryPath).toBe('README.md');
    expect(report.fullPath).toBe(join(root, 'README.md'));
    expect(report.tracked).toBe(true);
  });

  it('fails repository-dependent commands outside any Git repository', async () => {
    const originalCwd = process.cwd();
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    try {
      process.chdir(tmpdir());
      await expect(main(['stat', '--path', 'README.md'])).resolves.toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
    expect(errors.at(-1)).toContain('No Git repository found from path');
  });

  it('resolves configuration provenance without using a configured repository root fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-config-precedence-'));
    temporaryDirectories.push(root);
    const application = join(root, 'application');
    const home = join(root, 'home');
    const environmentRoot = join(root, 'environment');
    const applicationRepository = join(root, 'application-repository');
    const homeRepository = join(root, 'home-repository');
    const environmentRepository = join(root, 'environment-repository');
    await Promise.all([
      mkdir(join(application, '.config'), { recursive: true }),
      mkdir(join(home, '.sdlc'), { recursive: true }),
      mkdir(environmentRoot, { recursive: true }),
      mkdir(applicationRepository, { recursive: true }),
      mkdir(homeRepository, { recursive: true }),
      mkdir(environmentRepository, { recursive: true }),
    ]);
    const config = (repositoryRoot: string) => JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositoryRoot });
    await writeFile(join(application, '.config', 'config.json'), config(applicationRepository));
    await writeFile(join(home, '.sdlc', 'config.json'), config(homeRepository));
    await writeFile(join(environmentRoot, 'config.json'), config(environmentRepository));
    const options = { applicationSourceDirectory: application, homeDirectory: home, environment: { SDLC_CONFIG: environmentRoot } };
    await expect(resolveSdlcConfig(options)).resolves.toEqual(expect.objectContaining({
      config: expect.objectContaining({ repositoryRoot: environmentRepository }),
      source: 'environment',
      sourcePath: join(environmentRoot, 'config.json'),
    }));
    await execFileAsync('git', ['-C', applicationRepository, 'init', '--quiet']);
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(commandContext(undefined, options)).rejects.toThrow('No Git repository found from path');
      await expect(commandContext(applicationRepository, options)).resolves.toEqual(expect.objectContaining({ repositoryRoot: applicationRepository }));
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('rejects invalid configured paths before selecting a repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-invalid-config-'));
    temporaryDirectories.push(root);
    const application = join(root, 'application');
    await mkdir(join(application, '.config'), { recursive: true });
    await writeFile(join(application, '.config', 'config.json'), JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositoryRoot: '../outside' }));
    await expect(resolveSdlcConfig({ applicationSourceDirectory: application, homeDirectory: join(root, 'home'), environment: {} })).rejects.toThrow('repositoryRoot must be an absolute path without parent traversal.');
  });

  it('prints repository-dependent command help without requiring a Git repository', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(tmpdir());
      await expect(main(['stat', '--help'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
    expect(output.join('\n')).toContain('Usage: sdlc stat --path <file-path>');
  });

  it('prints help when no option is supplied', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([])).resolves.toBe(0);

    expect(output.join('\n')).toContain('Usage: sdlc [options]');
  });

  it('fails with a stable message for an unknown option', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(['--unknown'])).resolves.toBe(2);

    expect(errors).toEqual([
      'Unknown option: --unknown',
      'Run "sdlc --help" to see available options.',
    ]);
  });

  it('documents and validates reference command errors', async () => {
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(['ref', 'validate', '--help'])).resolves.toBe(0);
    expect(output.join('\n')).toContain('Usage: sdlc ref validate --ref <reference>');
    await expect(main(['ref', 'validate'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Usage: sdlc ref validate --ref <reference>');
    await expect(main(['ref', 'validate', '--ref', '#not-a-reference'])).resolves.toBe(1);
    const invalid = JSON.parse(output.at(-1)!) as { valid: boolean; findings: string[] };
    expect(invalid.valid).toBe(false);
    expect(invalid.findings).toContain('No registered reference schema matched the supplied reference.');
  });

  it.each([
    ['ref resolve', 'Usage: sdlc ref resolve --ref <reference> [--depth [positive-integer]] [--json]'],
    ['ref migrate-task-local-up', 'Usage: sdlc ref migrate-task-local-up [--path <path> | --work-item <work-item-id>] [--json]'],
  ])('exposes generated help for %s', async (command, usage) => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main([...command.split(' '), '--help'])).resolves.toBe(0);

    expect(output.join('\n')).toContain(usage);
  });

  it.each([
    ['WI-0001', 'https://schemas.handschuh.dev/sdlc/work-item-id/v1'],
    ['WI-0001-80000000', 'https://schemas.handschuh.dev/sdlc/task-uid/v1'],
    ['WI-0001_REQ_001', 'https://schemas.handschuh.dev/sdlc/requirement-identifier/v1'],
    ['WI-0001_REQ_001_AC_001', 'https://schemas.handschuh.dev/sdlc/acceptance-criterion-identifier/v1'],
  ])('validates bare identity reference %s', async (ref, schemaId) => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(inReferenceFixture(() => main(['ref', 'validate', '--ref', ref]))).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { valid: boolean; matches: Array<{ schemaId: string }> };
    expect(report.valid).toBe(true);
    expect(report.matches.some((match) => match.schemaId === schemaId)).toBe(true);
  });

  it('returns global resource identity and repository path for canonical task-owned identifiers', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await inReferenceFixture(async (root) => {
      await expect(main(['ref', 'validate', '--ref', 'WI-0026-10000000_OBJ-001', '--json'])).resolves.toBe(0);
      const validation = JSON.parse(output.at(-1)!) as { valid: boolean; globalResourceId: string; repositoryRoot: string; fullPath: string; repositoryPath: string };
      expect(validation).toEqual(expect.objectContaining({
        valid: true,
        globalResourceId: `sdlc://repo/${FIXTURE_GLOBAL_REPOSITORY_ID}/WI-0026-10000000#objective/WI-0026-10000000_OBJ-001`,
        repositoryRoot: root,
        fullPath: join(root, '.docs/work-items/WI-0026/steps/WI-0026-10000000-repository-identifier-implementation.yaml'),
        repositoryPath: '.docs/work-items/WI-0026/steps/WI-0026-10000000-repository-identifier-implementation.yaml',
      }));

      await expect(main(['ref', 'resolve', '--ref', 'WI-0026-10000000_OBJ-001', '--json'])).resolves.toBe(0);
      const resolution = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { globalResourceId: string; repositoryPath: string; data: { id: string } } };
      expect(resolution.valid).toBe(true);
      expect(resolution.resolution).toEqual(expect.objectContaining({
        globalResourceId: validation.globalResourceId,
        repositoryPath: validation.repositoryPath,
        data: expect.objectContaining({ id: 'WI-0026-10000000_OBJ-001' }),
      }));
    });
  });

  it('validates an external repository without a local schemas directory when explicitly selected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-external-validation-'));
    temporaryDirectories.push(root);
    const item = join(root, '.docs', 'work-items', 'BTCUSD-0000');
    await mkdir(join(item, 'steps'), { recursive: true });
    await writeFile(join(item, 'work-item.json'), JSON.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/work-item/v2',
      workItemId: 'BTCUSD-0000',
      status: 'planned',
      title: 'External fixture',
      objective: 'Validate an external repository without vendored schemas.',
      repository: { root, authority: 'local' },
      context: { mergeTarget: { branch: 'main' }, branch: { name: 'BTCUSD-0000-fixture', created: false, rationale: 'fixture' } },
      request: { source: 'conversation', text: 'fixture', sha256: '0'.repeat(64) },
      scope: [{ name: 'external-fixture', description: 'fixture', reason: 'fixture' }],
      nonGoals: [{ name: 'none', description: 'none', reason: 'fixture', forbiddenFileWrites: [], forbiddenFileReads: [] }],
      requirements: { items: [{ id: 'BTCUSD-0000_REQ_001', name: 'fixture', description: 'fixture', reason: 'fixture', acceptanceCriteria: [{ id: 'BTCUSD-0000_REQ_001_AC_001', description: 'fixture' }] }] },
      stepsPath: '.docs/work-items/BTCUSD-0000/steps/',
    }, null, 2));
    const before = await readFile(join(item, 'work-item.json'), 'utf8');
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await execFileAsync('git', ['-C', root, 'checkout', '-b', 'main']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main(['work-item', 'validate', '--work-item', 'BTCUSD-0000', '--repository-root', root, '--json'])).resolves.toBe(0);
    const report = JSON.parse(output.at(-1)!) as { valid: boolean; workItemId: string; invalidObjectCount: number };
    expect(report).toEqual(expect.objectContaining({ valid: true, workItemId: 'BTCUSD-0000', invalidObjectCount: 0 }));
    expect(await readFile(join(item, 'work-item.json'), 'utf8')).toBe(before);
  });

  it('resolves every canonical task-owned identifier prefix directly', async () => {
    const prefixes = ['INPUT', 'OBJ', 'TARGET', 'VAL', 'TC', 'CHANGE', 'EXEC', 'ART', 'FIND', 'PROC', 'INV', 'R', 'O', 'Q', 'UQ'] as const;
    const root = await mkdtemp(join(tmpdir(), 'sdlc-task-owned-prefixes-'));
    temporaryDirectories.push(root);
    const workItem = join(root, '.docs', 'work-items', 'WI-0099');
    const steps = join(workItem, 'steps');
    await mkdir(steps, { recursive: true });
    await writeFile(join(workItem, 'work-item.json'), JSON.stringify({
      workItemId: 'WI-0099',
      status: 'planned',
      title: 'Task-owned identifier fixture',
      stepsPath: '.docs/work-items/WI-0099/steps/',
    }));
    await writeFile(join(steps, 'WI-0099-10000000-fixture.yaml'), [
      'schema: https://schemas.handschuh.dev/sdlc/task-envelope/v1',
      'workItemId: WI-0099',
      'taskUid: WI-0099-10000000',
      "orderKey: '10000000'",
      'parentTaskUid: null',
      'taskType: implementation',
      'processingStatus: unprocessed',
      'title: Task-owned fixture',
      'objective: Task-owned fixture',
      'references:',
      '  required: []',
      '  informational: []',
      'dependsOn: []',
      'task:',
      '  status: planned',
      '  intent:',
      '    objectives:',
      `      - id: WI-0099-10000000_OBJ-001`,
      '        statement: objective',
      '    inputs:',
      `      - id: WI-0099-10000000_INPUT-001`,
      '        kind: artifact',
      '    targets:',
      `      - id: WI-0099-10000000_TARGET-001`,
      '        kind: artifact',
      '    procedures:',
      `      - id: WI-0099-10000000_VAL-001`,
      '        name: procedure',
      '    testCaseRefs:',
      `      - '#test-case/WI-0099-10000000_TC-001'`,
      '  result:',
      '    implementation:',
      '      changes:',
      `        - id: WI-0099-10000000_CHANGE-001`,
      '          type: production-code',
      '    verification:',
      '      tests:',
      `        - id: WI-0099-10000000_EXEC-001`,
      '          status: passed',
      '    artifacts:',
      `      - id: WI-0099-10000000_ART-001`,
      '        name: artifact',
      '    findings:',
      `      - id: WI-0099-10000000_FIND-001`,
      '        summary: finding',
      '    procedures:',
      `      - id: WI-0099-10000000_PROC-001`,
      '        name: procedure',
      '    invariants:',
      `      - id: WI-0099-10000000_INV-001`,
      '        statement: invariant',
      '    results:',
      `      - id: WI-0099-10000000_R-001`,
      '        summary: result',
      '    outcomes:',
      `      - id: WI-0099-10000000_O-001`,
      '        summary: outcome',
      '    questions:',
      `      - id: WI-0099-10000000_Q-001`,
      '        question: question',
      '    unresolvedQuestions:',
      `      - id: WI-0099-10000000_UQ-001`,
      '        question: unresolved',
      '',
    ].join('\n'));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await execFileAsync('git', ['-C', root, 'checkout', '-b', 'main']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      for (const prefix of prefixes) {
        const ref = `WI-0099-10000000_${prefix}-001`;
        output.length = 0;
        await expect(main(['ref', 'validate', '--ref', ref, '--json'])).resolves.toBe(0);
        const validation = JSON.parse(output.at(-1)!) as { valid: boolean; globalResourceId?: string; repositoryRoot?: string; fullPath?: string; repositoryPath?: string };
        expect(validation.valid, ref).toBe(true);
        expect(validation.globalResourceId, ref).toContain(`WI-0099-10000000#`);
        expect(validation.repositoryRoot, ref).toBe(root);
        expect(validation.fullPath, ref).toBe(join(steps, 'WI-0099-10000000-fixture.yaml'));
        expect(validation.repositoryPath, ref).toBe('.docs/work-items/WI-0099/steps/WI-0099-10000000-fixture.yaml');
        await expect(main(['ref', 'resolve', '--ref', ref, '--json'])).resolves.toBe(0);
        const resolution = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { globalResourceId: string; fullPath: string; repositoryPath: string; data: unknown } };
        expect(resolution.valid, ref).toBe(true);
        expect(resolution.resolution.globalResourceId, ref).toBe(validation.globalResourceId);
        expect(resolution.resolution.fullPath, ref).toBe(validation.fullPath);
        expect(resolution.resolution.repositoryPath, ref).toBe(validation.repositoryPath);
      }
    } finally {
      process.chdir(originalCwd);
    }
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-DYNAMIC-REFERENCES
  it('validates every root example from every marked reference schema', async () => {
    const schemas = await discoverReferenceSchemas(packageRoot);
    expect(schemas.length).toBeGreaterThan(0);
    await inReferenceFixture(async () => {
      for (const schema of schemas) {
        expect(schema.examples.length, `${schema.path} must provide examples`).toBeGreaterThan(0);
        for (const example of schema.examples) {
          const output: string[] = [];
          vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
          await expect(main(['ref', 'validate', '--ref', example])).resolves.toBe(0);
          const report = JSON.parse(output.at(-1)!) as { valid: boolean; matches: Array<{ schemaId: string }> };
          expect(report.valid, `${schema.path} example ${example}`).toBe(true);
          expect(report.matches.some((match) => match.schemaId === schema.id), `${schema.path} example ${example}`).toBe(true);
          vi.restoreAllMocks();
        }
      }
    });
  });

  it('confirms work-item.json is the authoritative requirement declaration source', async () => {
    const repositoryRoot = process.cwd();
    /** Audit a work-item corpus; returns one `<repository path>: <rule>` entry per violation. */
    async function auditRequirementDeclarations(corpusRoot: string): Promise<{ workItemCount: number; violations: string[] }> {
      const violations: string[] = [];
      const relative = (path: string): string => path.slice(corpusRoot.length + 1);
      const files = await filesUnder(join(corpusRoot, '.docs', 'work-items'));
      const workItemFiles = files.filter((path) => path.endsWith('/work-item.json'));
      for (const path of workItemFiles) {
        const workItem = JSON.parse(await readFile(path, 'utf8')) as { requirements?: { items?: Array<{ id?: string }> } };
        if (!Array.isArray(workItem.requirements?.items)) {
          violations.push(`${relative(path)}: requirements.items is not an array`);
          continue;
        }
        for (const requirement of workItem.requirements.items) {
          if (!/^[A-Z]{1,10}-[0-9]+_REQ_[0-9]{3,}$/u.test(String(requirement.id))) violations.push(`${relative(path)}: malformed requirement id ${requirement.id}`);
        }
      }
      for (const path of files.filter((candidate) => candidate.endsWith('.yaml') || candidate.endsWith('.yml'))) {
        const task = YAML.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
        if (Object.hasOwn(task, 'requirements')) violations.push(`${relative(path)}: task declares root requirements`);
      }
      return { workItemCount: workItemFiles.length, violations: violations.sort() };
    }

    // FIX-AUDIT-CORPUS: valid records only.
    const corpus = await createWorkItemFixtureRepository({
      prefix: 'sdlc-requirement-audit-',
      workItems: [
        { id: 'WI-0001', requirements: 2, tasks: [{ orderKey: '10000000', taskType: 'implementation' }, { orderKey: '20000000', taskType: 'validation' }] },
        { id: 'WI-0002', requirements: 1, tasks: [{ orderKey: '10000000', taskType: 'review' }] },
      ],
    });
    try {
      const valid = await auditRequirementDeclarations(corpus);
      expect(valid.workItemCount).toBeGreaterThan(0);
      expect(valid.violations).toEqual([]);

      // One violating record per rule.
      await writeFixtureWorkItems(corpus, [
        { id: 'WI-0090', requirements: [{ id: 'WI-0090_REQ_01', name: 'malformed', description: 'Malformed id.', reason: 'Violation.', acceptanceCriteria: [] }] },
        { id: 'WI-0091', tasks: [{ orderKey: '10000000', taskType: 'implementation' }] },
      ]);
      const rootRequirementsTask = join(corpus, '.docs', 'work-items', 'WI-0091', 'steps', 'WI-0091-10000000-implementation.yaml');
      await writeFile(rootRequirementsTask, YAML.stringify({ ...YAML.parse(await readFile(rootRequirementsTask, 'utf8')) as Record<string, unknown>, requirements: { items: [] } }));
      expect((await auditRequirementDeclarations(corpus)).violations).toEqual([
        '.docs/work-items/WI-0090/work-item.json: malformed requirement id WI-0090_REQ_01',
        '.docs/work-items/WI-0091/steps/WI-0091-10000000-implementation.yaml: task declares root requirements',
      ]);
    } finally {
      await removeFixtureRepository(corpus);
    }

    const requirementSchemaFiles = (await filesUnder(join(repositoryRoot, 'schemas')))
      .filter((path) => path.endsWith('.schema.json'));
    const rootRequirementSchemas = requirementSchemaFiles.filter((path) => {
      const schema = JSON.parse(readFileSync(path, 'utf8')) as { properties?: Record<string, unknown> };
      return Object.hasOwn(schema.properties ?? {}, 'requirements');
    }).map((path) => path.slice(repositoryRoot.length + 1).split('\\').join('/')).sort();
    expect(rootRequirementSchemas).toEqual([
      'schemas/work-item-assessment/v1/work-item-assessment.schema.json',
      'schemas/work-item-requirements/v1/sdlc-work-item-requirements.schema.json',
      'schemas/work-item/v2/work-item.schema.json',
      'schemas/work-item/v3/work-item.schema.json',
    ]);
  });

  it('uses the installed reference schema registry outside a repository', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(tmpdir());
      await expect(main(['ref', 'validate', '--ref', 'WI-0001'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
    const report = JSON.parse(output.join('\n')) as { valid: boolean; matches: Array<{ schemaId: string }> };
    expect(report.valid).toBe(true);
    expect(report.matches.some((match) => match.schemaId === 'https://schemas.handschuh.dev/sdlc/work-item-id/v1')).toBe(true);
  });

  it('resolves bare work-item and task references to absolute documents and data', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await inReferenceFixture(async (root) => {
      await expect(main(['ref', 'resolve', '--ref', 'WI-0007'])).resolves.toBe(0);
      const workItem = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { fullPath: string; repositoryPath: string; format: string; data: { workItemId: string } } };
      expect(workItem.valid).toBe(true);
      expect(workItem.resolution.fullPath).toBe(join(root, '.docs/work-items/WI-0007/work-item.json'));
      expect(workItem.resolution.repositoryPath).toBe('.docs/work-items/WI-0007/work-item.json');
      expect(workItem.resolution.format).toBe('json');
      expect(workItem.resolution.data.workItemId).toBe('WI-0007');

      await expect(main(['ref', 'resolve', '--ref', 'WI-0007-10000000'])).resolves.toBe(0);
      const task = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { fullPath: string; repositoryPath: string; format: string; data: { taskUid: string } } };
      expect(task.valid).toBe(true);
      expect(task.resolution.fullPath).toBe(join(root, '.docs/work-items/WI-0007/steps/WI-0007-10000000-implementation.yaml'));
      expect(task.resolution.repositoryPath).toBe('.docs/work-items/WI-0007/steps/WI-0007-10000000-implementation.yaml');
      expect(task.resolution.format).toBe('yaml');
      expect(task.resolution.data.taskUid).toBe('WI-0007-10000000');
    });
  });

  it('resolves a bare requirement identifier from authoritative work-item.json data', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await inReferenceFixture(async (root) => {
      const workItemPath = join(root, '.docs', 'work-items', 'WI-0023', 'work-item.json');
      const before = await readFile(workItemPath, 'utf8');

      await expect(main(['ref', 'resolve', '--ref', 'WI-0023_REQ_001'])).resolves.toBe(0);

      const requirement = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { repositoryPath: string; format: string; data: { id: string; name: string; description: string; reason: string; acceptanceCriteria: unknown[] } } };
      expect(requirement.valid).toBe(true);
      expect(requirement.resolution.repositoryPath).toBe('.docs/work-items/WI-0023/work-item.json');
      expect(requirement.resolution.format).toBe('json');
      expect(requirement.resolution.data).toEqual(expect.objectContaining({
        id: 'WI-0023_REQ_001',
        name: 'requirement-authority',
        description: expect.any(String),
        reason: expect.any(String),
        acceptanceCriteria: expect.any(Array),
      }));
      expect(await readFile(workItemPath, 'utf8')).toBe(before);
    });
  });

  it('resolves a bare acceptance-criterion identifier from authoritative work-item.json data', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await inReferenceFixture(async (root) => {
      const workItemPath = join(root, '.docs', 'work-items', 'WI-0002', 'work-item.json');
      const before = await readFile(workItemPath, 'utf8');

      await expect(main(['ref', 'resolve', '--ref', 'WI-0002_REQ_001_AC_001'])).resolves.toBe(0);

      const criterion = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { repositoryPath: string; format: string; data: { id: string; description: string } } };
      expect(criterion.valid).toBe(true);
      expect(criterion.resolution.repositoryPath).toBe('.docs/work-items/WI-0002/work-item.json');
      expect(criterion.resolution.format).toBe('json');
      expect(criterion.resolution.data).toEqual(expect.objectContaining({ id: 'WI-0002_REQ_001_AC_001', description: expect.any(String) }));
      expect(await readFile(workItemPath, 'utf8')).toBe(before);
    });
  });

  it.each(['WI-0002_REQ_001_AC_01', 'WI-0002_REQ_001_AC_ABC'])('rejects malformed bare acceptance-criterion identifier %s', async (ref) => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main(['ref', 'validate', '--ref', ref])).resolves.toBe(1);
    expect((JSON.parse(output.at(-1)!) as { valid: boolean }).valid).toBe(false);
  });

  it('resolves a bare requirement identifier from a nested repository CWD', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const nested = join('.docs', 'work-items', 'WI-0023', 'steps');
    await expect(inReferenceFixture(() => main(['ref', 'resolve', '--ref', 'WI-0023_REQ_002']), nested)).resolves.toBe(0);
    const requirement = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { repositoryPath: string; data: { id: string } } };
    expect(requirement.valid).toBe(true);
    expect(requirement.resolution.repositoryPath).toBe('.docs/work-items/WI-0023/work-item.json');
    expect(requirement.resolution.data.id).toBe('WI-0023_REQ_002');
  });

  it.each(['WI-0001_REQ_01', 'WI-0001_REQ_0001', 'WI-0001-REQ-001', 'WI-0001_REQ_ABC'])('rejects malformed bare requirement identifier %s', async (ref) => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main(['ref', 'validate', '--ref', ref])).resolves.toBe(1);
    expect((JSON.parse(output.at(-1)!) as { valid: boolean }).valid).toBe(false);
  });

  it('reports missing and duplicate requirement identifiers without mutating the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-requirement-resolution-'));
    temporaryDirectories.push(root);
    const workItemDirectory = join(root, '.docs', 'work-items', 'WI-0099');
    await mkdir(workItemDirectory, { recursive: true });
    const workItemPath = join(workItemDirectory, 'work-item.json');
    const fixture = JSON.stringify({ requirements: { items: [
      { id: 'WI-0099_REQ_001', name: 'first', description: 'first', reason: 'first', acceptanceCriteria: [{ id: 'WI-0099_REQ_001_AC_001', description: 'first' }] },
      { id: 'WI-0099_REQ_001', name: 'duplicate', description: 'duplicate', reason: 'duplicate', acceptanceCriteria: [{ id: 'WI-0099_REQ_001_AC_002', description: 'duplicate' }] },
    ] } });
    await writeFile(workItemPath, fixture);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const originalCwd = process.cwd();
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    try {
      process.chdir(root);
      await expect(main(['ref', 'resolve', '--ref', 'WI-0099_REQ_001'])).resolves.toBe(1);
      const duplicate = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: null; findings: string[] };
      expect(duplicate.valid).toBe(false);
      expect(duplicate.resolution).toBeNull();
      expect(duplicate.findings[0]).toContain('Duplicate requirement identifier');

      await expect(main(['ref', 'resolve', '--ref', 'WI-0099_REQ_999'])).resolves.toBe(1);
      const missing = JSON.parse(output.at(-1)!) as { valid: boolean; findings: string[] };
      expect(missing.valid).toBe(false);
      expect(missing.findings[0]).toContain('Requirement not found');
    } finally {
      process.chdir(originalCwd);
    }
    expect(await readFile(workItemPath, 'utf8')).toBe(fixture);
  });

  it('resolves work-item-local and task-qualified selectors and reports unsupported scopes', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['ref', 'resolve', '--ref', 'WI-0007#work-item.json#requirement/WI-0007_REQ_001'])).resolves.toBe(0);
      const requirement = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { data: { id: string } } };
      expect(requirement.valid).toBe(true);
      expect(requirement.resolution.data.id).toBe('WI-0007_REQ_001');

      await expect(main(['ref', 'resolve', '--ref', 'WI-0007-10000000#result/R-001'])).resolves.toBe(0);
      const result = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { repositoryPath: string; data: { status: string } } };
      expect(result.valid).toBe(true);
      expect(result.resolution.repositoryPath).toContain('WI-0007-10000000-implementation.yaml');
      expect(result.resolution.data.status).toBeDefined();

      await expect(main(['ref', 'resolve', '--ref', '#objective/OBJ-001'])).resolves.toBe(1);
      const local = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: null; findings: string[] };
      expect(local.valid).toBe(false);
      expect(local.resolution).toBeNull();
      expect(local.findings[0]).toContain('migration');
    });
  });

  it('resolves explicit task-local intent/result JSON paths and rejects unrooted local paths', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['ref', 'resolve', '--ref', 'WI-0007-10000000#result/implementation/changes/CHANGE-001'])).resolves.toBe(0);
      const qualified = JSON.parse(output.at(-1)!) as { valid: boolean; resolution: { data: { id: string } } };
      expect(qualified.valid).toBe(true);
      expect(qualified.resolution.data.id).toBe('CHANGE-001');

      await expect(main(['ref', 'resolve', '--ref', '#objective/OBJ-001'])).resolves.toBe(1);
      const legacy = JSON.parse(output.at(-1)!) as { valid: boolean; findings: string[] };
      expect(legacy.valid).toBe(false);
      expect(legacy.findings[0]).toContain('migration');
    });
  });

  it('accepts canonical hyphen task identifiers and rejects pipe-separated task references', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['ref', 'validate', '--ref', 'WI-0007-10000000#result/R-001'])).resolves.toBe(0);
      expect((JSON.parse(output.at(-1)!) as { valid: boolean }).valid).toBe(true);

      await expect(main(['ref', 'validate', '--ref', 'WI-0007|10000000#result/R-001'])).resolves.toBe(1);
      expect((JSON.parse(output.at(-1)!) as { valid: boolean }).valid).toBe(false);
    });
  });

  it('migrates recognized task-local references within the selected path and reports replacements', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-task-local-migration-'));
    temporaryDirectories.push(root);
    const selected = join(root, 'nested');
    await mkdir(selected, { recursive: true });
    await writeFile(join(root, 'outside.yaml'), 'ref: "WI-0099|10000000#result/R-001"\n');
    const target = join(selected, 'WI-0099-10000000-task.yaml');
    await writeFile(target, [
      'taskUid: WI-0099-10000000',
      'task:',
      '  intent:',
      '    objectives:',
      '      - id: OBJ-001',
      '        statement: objective',
      '  result:',
      '    results:',
      '      - id: R-001',
      '        summary: result',
      '      - id: R-002',
      '        summary: result',
      'references:',
      '  - "#objective/OBJ-001"',
      '  - "WI-0099|10000000#result/R-001"',
      '  - "WI-0099-10000000#result/R-002"',
      '  - "OBJ-001"',
      '  - "WI-0099|10000000"',
      '',
    ].join('\n'));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);

    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-task-local-up', '--path', 'nested', '--json'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }

    const report = JSON.parse(output.at(-1)!) as { changedFiles: string[]; replacements: Array<{ from: string; to: string; count: number }>; unresolvable: Array<{ reference: string }> };
    expect(report.changedFiles).toEqual(['nested/WI-0099-10000000-task.yaml']);
    expect(report.replacements).toEqual(expect.arrayContaining([
      { from: '#objective/OBJ-001', to: '#intent/objectives/OBJ-001', count: 1 },
      { from: 'WI-0099|10000000#result/R-001', to: 'WI-0099-10000000#result/results/R-001', count: 1 },
      { from: 'WI-0099-10000000#result/R-002', to: 'WI-0099-10000000#result/results/R-002', count: 1 },
      { from: 'WI-0099|10000000', to: 'WI-0099-10000000', count: 1 },
    ]));
    expect(report.unresolvable).toEqual([]);
    expect(await readFile(target, 'utf8')).toContain('#intent/objectives/OBJ-001');
    expect(await readFile(target, 'utf8')).toContain('WI-0099-10000000#result/results/R-001');
    expect(await readFile(join(root, 'outside.yaml'), 'utf8')).toContain('WI-0099|10000000#result/R-001');
    expect(await readFile(target, 'utf8')).toContain('OBJ-001');
  });

  it('is a no-op for canonical content and rejects unsafe migration paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-task-local-migration-safe-'));
    temporaryDirectories.push(root);
    await writeFile(join(root, 'canonical.yaml'), 'ref: "#intent/objectives/OBJ-001"\nvalue: "OBJ-001"\n');
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const before = await readFile(join(root, 'canonical.yaml'), 'utf8');
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-task-local-up', '--path', 'canonical.yaml', '--json'])).resolves.toBe(0);
      await expect(main(['ref', 'migrate-task-local-up', '--path', '../outside'])).resolves.toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
    const report = JSON.parse(output.at(-1)!) as { changedFiles: string[]; files: Array<{ changed: boolean }> };
    expect(report.changedFiles).toEqual([]);
    expect(report.files).toEqual([{ path: 'canonical.yaml', changed: false, replacements: [] }]);
    expect(await readFile(join(root, 'canonical.yaml'), 'utf8')).toBe(before);
    expect(errors.at(-1)).toContain('Path must remain within the repository');
  });

  it('preserves and reports recognized references whose task-local targets cannot resolve', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-task-local-migration-unresolvable-'));
    temporaryDirectories.push(root);
    const target = join(root, 'WI-0099-10000000-task.yaml');
    await writeFile(target, [
      'taskUid: WI-0099-10000000',
      'task:',
      '  intent:',
      '    objectives:',
      '      - id: OBJ-001',
      '        statement: objective',
      'references:',
      '  - "#objective/OBJ-999"',
      '  - "WI-0099|10000000#result/R-001"',
      '',
    ].join('\n'));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-task-local-up', '--path', 'WI-0099-10000000-task.yaml', '--json'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
    const report = JSON.parse(output.at(-1)!) as { changedFiles: string[]; unresolvable: Array<{ path: string; reference: string; reason: string; preserved: true }> };
    expect(report.changedFiles).toEqual([]);
    expect(report.unresolvable).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'WI-0099-10000000-task.yaml', reference: '#objective/OBJ-999', preserved: true }),
      expect.objectContaining({ path: 'WI-0099-10000000-task.yaml', reference: 'WI-0099|10000000#result/R-001', preserved: true }),
    ]));
    const content = await readFile(target, 'utf8');
    expect(content).toContain('#objective/OBJ-999');
    expect(content).toContain('WI-0099|10000000#result/R-001');
  });

  it('migrates an entire selected work item and leaves sibling work items unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-migration-'));
    temporaryDirectories.push(root);
    const selected = join(root, '.docs', 'work-items', 'WI-0099');
    const sibling = join(root, '.docs', 'work-items', 'WI-0100');
    await mkdir(join(selected, 'steps'), { recursive: true });
    await mkdir(join(sibling, 'steps'), { recursive: true });
    await writeFile(join(selected, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', ref: 'WI-0099|10000000#work-item/WI-0099', value: 'OBJ-001' }, null, 2));
    await writeFile(join(selected, 'steps', 'WI-0099-10000000-task.yaml'), [
      'taskUid: WI-0099-10000000',
      'task:',
      '  result:',
      '    results:',
      '      - id: R-001',
      '        summary: result',
      'references:',
      '  - "WI-0099|10000000#result/R-001"',
      '',
    ].join('\n'));
    await writeFile(join(sibling, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0100', ref: 'WI-0100|10000000#work-item/WI-0100' }, null, 2));
    await writeFile(join(sibling, 'steps', 'WI-0100-10000000-task.yaml'), 'ref: "#objective/OBJ-001"\n');
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);

    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-task-local-up', '--work-item', 'WI-0099', '--json'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }

    const report = JSON.parse(output.at(-1)!) as { path: string; changedFiles: string[] };
    expect(report.path).toBe('.docs/work-items/WI-0099');
    expect(report.changedFiles).toEqual([
      '.docs/work-items/WI-0099/steps/WI-0099-10000000-task.yaml',
      '.docs/work-items/WI-0099/work-item.json',
    ]);
    expect(await readFile(join(selected, 'work-item.json'), 'utf8')).toContain('WI-0099#work-item.json#work-item/WI-0099');
    expect(await readFile(join(selected, 'steps', 'WI-0099-10000000-task.yaml'), 'utf8')).toContain('WI-0099-10000000#result/results/R-001');
    expect(await readFile(join(sibling, 'work-item.json'), 'utf8')).toContain('WI-0100|10000000#work-item/WI-0100');
    expect(await readFile(join(sibling, 'steps', 'WI-0100-10000000-task.yaml'), 'utf8')).toContain('#objective/OBJ-001');
  });

  it('rejects invalid, missing, and conflicting whole-work-item migration options', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-migration-errors-'));
    temporaryDirectories.push(root);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-task-local-up', '--work-item', 'bad-id'])).resolves.toBe(1);
      await expect(main(['ref', 'migrate-task-local-up', '--work-item', 'WI-0999'])).resolves.toBe(1);
      await expect(main(['ref', 'migrate-task-local-up', '--path', '.', '--work-item', 'WI-0999'])).resolves.toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
    expect(errors).toEqual([
      'Invalid work-item ID: bad-id',
      'Migration path does not exist: .docs/work-items/WI-0999',
      '--path and --work-item are mutually exclusive.',
    ]);
  });

  it('provides a distinct migrate-work-item-up command with deterministic idempotent scope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-migrate-work-item-up-'));
    temporaryDirectories.push(root);
    const selected = join(root, '.docs', 'work-items', 'WI-0099');
    const sibling = join(root, '.docs', 'work-items', 'WI-0100');
    await mkdir(join(selected, 'steps'), { recursive: true });
    await mkdir(join(sibling, 'steps'), { recursive: true });
    await writeFile(join(selected, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', ref: 'WI-0099|10000000#work-item/WI-0099' }, null, 2));
    await writeFile(join(selected, 'steps', 'WI-0099-10000000-task.yaml'), [
      'taskUid: WI-0099-10000000',
      'task:',
      '  result:',
      '    results:',
      '      - id: R-001',
      '        summary: result',
      'references:',
      '  - "WI-0099|10000000#result/R-001"',
      '  - "#objective/OBJ-999"',
      '',
    ].join('\n'));
    await writeFile(join(sibling, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0100', ref: 'WI-0100|10000000#work-item/WI-0100' }, null, 2));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const siblingBefore = await readFile(join(sibling, 'work-item.json'), 'utf8');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-work-item-up', '--work-item', 'WI-0099', '--json'])).resolves.toBe(0);
      const first = JSON.parse(output.at(-1)!) as { schema: string; workItemId: string; path: string; changedFiles: string[]; unresolvable: Array<{ reference: string; preserved: true }> };
      expect(first).toEqual(expect.objectContaining({ schema: 'https://schemas.handschuh.dev/sdlc/ref/work-item-migration/v1', workItemId: 'WI-0099', path: '.docs/work-items/WI-0099' }));
      expect(first.changedFiles).toEqual([
        '.docs/work-items/WI-0099/steps/WI-0099-10000000-task.yaml',
        '.docs/work-items/WI-0099/work-item.json',
      ]);
      expect(first.unresolvable).toEqual(expect.arrayContaining([expect.objectContaining({ reference: '#objective/OBJ-999', preserved: true })]));
      expect(await readFile(join(selected, 'work-item.json'), 'utf8')).toContain('WI-0099#work-item.json#work-item/WI-0099');
      expect(await readFile(join(selected, 'steps', 'WI-0099-10000000-task.yaml'), 'utf8')).toContain('WI-0099-10000000#result/results/R-001');
      expect(await readFile(join(sibling, 'work-item.json'), 'utf8')).toBe(siblingBefore);

      output.length = 0;
      await expect(main(['ref', 'migrate-work-item-up', '--work-item=WI-0099', '--json'])).resolves.toBe(0);
      const second = JSON.parse(output.at(-1)!) as { changedFiles: string[]; files: Array<{ changed: boolean }>; replacements: unknown[] };
      expect(second.changedFiles).toEqual([]);
      expect(second.files.every((file) => !file.changed)).toBe(true);
      expect(second.replacements).toEqual([]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('reports migrate-work-item-up help and rejects unsafe selections without writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-migrate-work-item-up-errors-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'work-items', 'WI-0099'), { recursive: true });
    const marker = join(root, '.docs', 'work-items', 'WI-0099', 'work-item.json');
    await writeFile(marker, '{"workItemId":"WI-0099"}\n');
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-work-item-up', '--help'])).resolves.toBe(0);
      await expect(main(['ref', 'migrate-work-item-up'])).resolves.toBe(1);
      await expect(main(['ref', 'migrate-work-item-up', '--work-item', 'bad-id'])).resolves.toBe(1);
      await expect(main(['ref', 'migrate-work-item-up', '--work-item', 'WI-0999'])).resolves.toBe(1);
      await expect(main(['ref', 'migrate-work-item-up', '--work-item', 'WI-0099', '--work-item', 'WI-0100'])).resolves.toBe(1);
      await expect(main(['ref', 'migrate-work-item-up', '--path', '.'])).resolves.toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
    expect(output.join('\n')).toContain('Usage: sdlc ref migrate-work-item-up --work-item <work-item-id> [--json]');
    expect(errors).toEqual([
      'Usage: sdlc ref migrate-work-item-up --work-item <work-item-id> [--json]',
      'Invalid work-item ID: bad-id',
      'Migration path does not exist: .docs/work-items/WI-0999',
      'Duplicate --work-item option.',
      'Unknown option: --path',
    ]);
    expect(await readFile(marker, 'utf8')).toBe('{"workItemId":"WI-0099"}\n');
  });

  it('centralizes deterministic enumeration for every supported work-item object extension', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-supported-object-enumeration-'));
    temporaryDirectories.push(root);
    const steps = join(root, '.docs', 'work-items', 'WI-0099', 'steps');
    await mkdir(steps, { recursive: true });
    for (const extension of SUPPORTED_WORK_ITEM_OBJECT_EXTENSIONS) {
      await writeFile(join(steps, `WI-0099-10000000-object${extension}`), `fixture-${extension}\n`);
    }
    const objects = await enumerateWorkItemObjects(steps);
    expect(objects.map((path) => path.slice(path.lastIndexOf('.')))).toEqual([...SUPPORTED_WORK_ITEM_OBJECT_EXTENSIONS].sort());
  });

  it.each([...SUPPORTED_WORK_ITEM_OBJECT_EXTENSIONS])('discovers migration task context for %s files', async (extension) => {
    const root = await mkdtemp(join(tmpdir(), `sdlc-migration-context-${extension.slice(1)}-`));
    temporaryDirectories.push(root);
    const directory = join(root, '.docs', 'work-items', 'WI-0099');
    const steps = join(directory, 'steps');
    await mkdir(steps, { recursive: true });
    await writeFile(join(directory, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', ref: 'WI-0099|10000000#work-item/WI-0099' }, null, 2));
    const taskValue = {
      taskUid: 'WI-0099-10000000',
      task: { intent: { objectives: [{ id: 'OBJ-001', statement: 'fixture' }] } },
      reference: '#objective/OBJ-001',
    };
    const content = extension === '.json'
      ? JSON.stringify(taskValue, null, 2)
      : ['taskUid: WI-0099-10000000', 'task:', '  intent:', '    objectives:', '      - id: OBJ-001', '        statement: fixture', 'reference: "#objective/OBJ-001"', ''].join('\n');
    const taskPath = join(steps, `WI-0099-10000000-task${extension}`);
    await writeFile(taskPath, content);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-work-item-up', '--work-item', 'WI-0099', '--json'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
    const report = JSON.parse(output.at(-1)!) as { files: Array<{ path: string; changed: boolean }>; unresolvable: Array<{ reference: string }> };
    expect(report.files.some((file) => file.path.endsWith(`task${extension}`) && file.changed)).toBe(true);
    expect(report.unresolvable).toEqual([]);
    expect(await readFile(taskPath, 'utf8')).toContain('#intent/objectives/OBJ-001');
  });

  it('migrates a BTCUSD-style JSON task and no longer reports no-task-context for the JSON extension', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-btcusd-json-context-'));
    temporaryDirectories.push(root);
    const directory = join(root, '.docs', 'work-items', 'BTCUSD-0000');
    const steps = join(directory, 'steps');
    await mkdir(steps, { recursive: true });
    await writeFile(join(directory, 'work-item.json'), JSON.stringify({ workItemId: 'BTCUSD-0000', ref: 'BTCUSD-0000|01000000#work-item/BTCUSD-0000' }, null, 2));
    await writeFile(join(steps, 'BTCUSD-0000-01000000-implement-schema-registry.json'), JSON.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
      taskUid: 'BTCUSD-0000-01000000',
      task: { intent: { objectives: [{ id: 'OBJ-001', statement: 'fixture' }] } },
      references: ['#objective/OBJ-001', '#objective/OBJ-999', 'BTCUSD-0000|01000000'],
    }, null, 2));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['ref', 'migrate-work-item-up', '--work-item', 'BTCUSD-0000', '--json'])).resolves.toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
    const report = JSON.parse(output.at(-1)!) as { changedFiles: string[]; unresolvable: Array<{ context: string; reason: string }> };
    expect(report.changedFiles).toContain('.docs/work-items/BTCUSD-0000/steps/BTCUSD-0000-01000000-implement-schema-registry.json');
    expect(report.unresolvable).not.toEqual(expect.arrayContaining([expect.objectContaining({ context: 'no-task-context' })]));
    expect(report.unresolvable).toEqual(expect.arrayContaining([expect.objectContaining({ context: 'BTCUSD-0000-01000000' })]));
  });

  it('applies depth defaults and expands a flat deduplicated reference map by rounds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-reference-depth-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'work-items', 'WI-0099'), { recursive: true });
    await mkdir(join(root, '.docs', 'work-items', 'WI-0100'), { recursive: true });
    await mkdir(join(root, '.docs', 'work-items', 'WI-0101'), { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', 'WI-0099', 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', sourceWorkItem: 'WI-0100', repeated: 'WI-0100', cycle: 'WI-0099' }));
    await writeFile(join(root, '.docs', 'work-items', 'WI-0100', 'work-item.json'), JSON.stringify({ workItemId: 'WI-0100', sourceWorkItem: 'WI-0101', repeated: 'WI-0101', cycle: 'WI-0099' }));
    await writeFile(join(root, '.docs', 'work-items', 'WI-0101', 'work-item.json'), JSON.stringify({ workItemId: 'WI-0101', sourceWorkItem: 'WI-0099' }));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await execFileAsync('git', ['-C', root, 'add', '--', '.docs']);

    const originalCwd = process.cwd();
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const run = async (extra: string[] = []) => {
      output.length = 0;
      process.chdir(root);
      await expect(main(['ref', 'resolve', '--ref', 'WI-0099', '--json', ...extra])).resolves.toBe(0);
      return JSON.parse(output.join('\n')) as { schema: string; resolution: { references: Record<string, { references?: unknown }> } };
    };
    try {
      const omitted = await run();
      const bare = await run(['--depth']);
      const one = await run(['--depth', '1']);
      expect(bare).toEqual(omitted);
      expect(one).toEqual(omitted);
      expect(omitted.schema).toBe('https://schemas.handschuh.dev/sdlc/ref/resolution/v2');
      expect(Object.keys(omitted.resolution.references)).toEqual([]);

      const two = await run(['--depth', '2']);
      expect(Object.keys(two.resolution.references)).toEqual(['WI-0100']);
      expect(two.resolution.references['WI-0100']!.references).toBeUndefined();

      const three = await run(['--depth', '3']);
      expect(Object.keys(three.resolution.references)).toEqual(['WI-0100', 'WI-0101']);
      expect(three.resolution.references['WI-0099']).toBeUndefined();
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('rejects malformed and duplicate depth options', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(['ref', 'resolve', '--ref', 'WI-0007', '--depth', '0'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('--depth requires a positive integer.');
    await expect(main(['ref', 'resolve', '--ref', 'WI-0007', '--depth', '2', '--depth', '3'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Duplicate --depth option.');
  });

  it('discovers repository information from nested files and directories', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(main(['repository', 'info', '--path', 'src/core/discovery.ts', '--json'])).resolves.toBe(0);
    const report = JSON.parse(output.join('\n')) as { schema: string; fullPath: string; repositoryRoot: string; gitDir: string; isBare: boolean; origin: string | null };
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/repository/info/v1');
    expect(report.fullPath).toBe(join(process.cwd(), 'src/core/discovery.ts'));
    expect(report.repositoryRoot).toBe(process.cwd());
    // A linked worktree's Git directory lives under the main repository's .git/worktrees/, not at <root>/.git.
    expect(report.gitDir).toBe((await execFileAsync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' })).stdout.trim());
    expect(report.isBare).toBe(false);
    expect(report.origin).toBeTruthy();
    const directoryReport = await repositoryInfo(join(process.cwd(), 'src/core'));
    expect(directoryReport.repositoryRoot).toBe(process.cwd());
  });

  it('rejects repository info paths without a repository and missing selectors', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    await expect(main(['repository', 'info'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Usage: sdlc repository info --path <path> [--json]');
    await expect(main(['repository', 'info', '--path', '/tmp'])).resolves.toBe(1);
    expect(errors.at(-1)).toContain('No Git repository found from path');
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-DYNAMIC-REFERENCES
  it('validates every example from every schema-registered reference type dynamically', async () => {
    async function schemaFiles(directory: string): Promise<string[]> {
      const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
      const files: string[] = [];
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) files.push(...await schemaFiles(path));
        else if (entry.isFile() && entry.name.endsWith('.schema.json')) files.push(path);
      }
      return files;
    }

    const schemas = [] as Array<{ id: string; examples: string[] }>;
    for (const path of await schemaFiles(join(packageRoot, 'schemas'))) {
      const schema = JSON.parse(await readFile(path, 'utf8')) as { ['x-sdlc-reference-type']?: boolean; $id?: string; examples?: unknown };
      if (schema['x-sdlc-reference-type'] === true) schemas.push({ id: schema.$id!, examples: schema.examples as string[] });
    }
    expect(schemas.length).toBeGreaterThan(0);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await inReferenceFixture(async () => {
      for (const schema of schemas) {
        expect(schema.examples.length, `${schema.id} must provide examples`).toBeGreaterThan(0);
        for (const example of schema.examples) {
          output.length = 0;
          await expect(main(['ref', 'validate', '--ref', example])).resolves.toBe(0);
          const report = JSON.parse(output.join('\n')) as { valid: boolean; matches: Array<{ schemaId: string }> };
          expect(report.valid).toBe(true);
          expect(report.matches.some((match) => match.schemaId === schema.id)).toBe(true);
        }
      }
    });
  });
});

describe('discovery commands', () => {
  it('returns one stable stat envelope for tracked text, JSON, and YAML files', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
      const paths = ['README.md', 'package.json', '.docs/work-items/WI-0001/work-item.json'];
      const reports: Array<Record<string, unknown>> = [];

      for (const path of paths) {
        output.length = 0;
        await expect(main(['stat', '--path', path])).resolves.toBe(0);
        reports.push(JSON.parse(output.join('\n')) as Record<string, unknown>);
      }

      expect(reports.map((report) => Object.keys(report))).toEqual([Object.keys(reports[0]!), Object.keys(reports[0]!), Object.keys(reports[0]!)]);
      for (const report of reports) {
        expect(report.schema).toBe('sdlc/stat/v1');
        expect(report.tracked).toBe(true);
        expect(report.objectKind).toBe('file');
        expect(report.stat).toEqual(expect.objectContaining({ size: expect.any(Number), mtime: expect.any(String), mode: expect.any(Number) }));
      }
      expect(reports[0]).toEqual(expect.objectContaining({ ref: null, objectType: 'file', objectSchemaPath: null }));
      expect(reports[1]).toEqual(expect.objectContaining({ ref: null, objectType: 'file', objectSchemaPath: null }));
      expect(reports[2]).toEqual(expect.objectContaining({
        ref: 'WI-0001#work-item.json#work-item/WI-0001',
        objectType: 'work-item',
        objectSchemaPath: 'schemas/work-item/v2/work-item.schema.json',
      }));
    });
  });

  it('returns object identity and schema metadata for task envelopes', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['stat', '--path', '.docs/work-items/WI-0007/steps/WI-0007-10000000-implementation.yaml'])).resolves.toBe(0);

      const report = JSON.parse(output.join('\n')) as Record<string, unknown>;
      expect(report).toEqual(expect.objectContaining({
        ref: 'WI-0007#steps/WI-0007-10000000-implementation.yaml#task/WI-0007-10000000',
        objectType: 'task',
        objectSchemaPath: 'schemas/sdlc-task-envelope/v1/sdlc-task-envelope.schema.json',
      }));
    });
  });

  it('rejects invalid stat options and untracked or escaping paths', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(['stat'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Usage: sdlc stat --path <file-path>');
    await expect(main(['stat', '--path', 'README.md', '--path', 'package.json'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Duplicate --path option.');
    await expect(main(['stat', '--path', '/tmp/outside'])).resolves.toBe(1);
    expect(errors.at(-1)).toContain('Path must remain within the repository');
    await expect(main(['stat', '--path', 'node_modules/not-tracked.txt'])).resolves.toBe(1);
    expect(errors.at(-1)).toContain('Path is not tracked by sdlc');
  });

  it('does not modify the inspected file', async () => {
    const before = await readFile('README.md', 'utf8');
    const result = await statTrackedPath(process.cwd(), 'README.md');
    const after = await readFile('README.md', 'utf8');
    expect(result.repositoryPath).toBe('README.md');
    expect(result.fullPath).toBe(join(process.cwd(), 'README.md'));
    expect(after).toBe(before);
  });

  it('lists work items from the repository in deterministic order', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['work-item', 'list', '--work-item', 'WI-0001', '--json'])).resolves.toBe(0);

      const report = JSON.parse(output.join('\n')) as { schema: string; items: Array<{ workItemId: string; path: string }> };
      expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1');
      expect(report.items.map((item) => item.workItemId)).toEqual(['WI-0001']);
      expect(report.items[0]?.path).toBe('.docs/work-items/WI-0001/work-item.json');
    });
  });

  it('lists selected work-item tasks from its declared steps path', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['task', 'list', '--work-item', 'WI-0001', '--json'])).resolves.toBe(0);

      const report = JSON.parse(output.join('\n')) as { schema: string; workItemId: string; items: Array<{ taskUid: string; path: string }> };
      expect(report.schema).toBe('sdlc-task-list/v1');
      expect(report.workItemId).toBe('WI-0001');
      expect(report.items.map((item) => item.taskUid)).toEqual([
        'WI-0001-10000000',
        'WI-0001-20000000',
        'WI-0001-30000000',
        'WI-0001-40000000',
      ]);
      expect(report.items[0]?.path).toBe('.docs/work-items/WI-0001/steps/WI-0001-10000000-implementation.yaml');
    });
  });

  it('lists declarative work-item collections with human and lossless JSON projections', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['work-item', 'requirement', 'list', '--work-item', 'WI-0036'])).resolves.toBe(0);
      expect(output.join('\n')).toContain('WI-0036_REQ_001');
      expect(output.join('\n')).toContain('declarative-collection-indexes');

      output.length = 0;
      await expect(main(['work-item', 'acceptance-criterion', 'list', '--work-item', 'WI-0036', '--requirement', 'WI-0036_REQ_001', '--json'])).resolves.toBe(0);
      const report = JSON.parse(output.join('\n')) as { schema: string; collection: string; data: Array<Record<string, unknown>>; source: { format: string } };
      expect(report).toEqual(expect.objectContaining({
        schema: 'https://schemas.handschuh.dev/sdlc/collection-list/v1',
        collection: 'acceptance-criterion',
        source: expect.objectContaining({ format: 'json' }),
      }));
      expect(report.data[0]).toEqual(expect.objectContaining({ id: 'WI-0036_REQ_001_AC_001', description: expect.any(String) }));
    });
  });

  it('lists declarative task collections and preserves plain-string dependencies', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['task', 'dependency', 'list', '--task', 'WI-0036-20000000', '--json'])).resolves.toBe(0);
      const report = JSON.parse(output.join('\n')) as { schema: string; data: unknown[]; findings: string[] };
      expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/collection-list/v1');
      expect(report.data).toEqual(['WI-0036-11000000']);
      expect(report.findings).toEqual([]);
    });
  });

  it('indexes batch 02 decomposition and research collections through the generic boundary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-02-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'decomposition.yaml'), [
      'task:',
      '  intent:',
      '    range:',
      '      subranges:',
      '        - name: pre-work',
      '          description: Research and decisions.',
      '  result:',
      '    tasks:',
      '      - ref: WI-0099-10000000#task/T-001',
      '        taskType: research',
      ''].join('\n'));
    await writeFile(join(root, '.docs', 'tasks', 'research.yaml'), [
      'task:',
      '  intent:',
      '    questions:',
      '      - id: Q-001',
      '        question: Which collection is authoritative?',
      '        reason: Define the index boundary.',
      '        impact: 80',
      '        confidence: 90',
      '        status: open',
      '    sources:',
      '      - id: SRC-001',
      '        location: README.md',
      '        sourceType: file',
      '        purpose: Explain the collection contract.',
      '  result:',
      '    findings: []',
      '    unresolvedQuestions: []',
      '    recommendations: []',
      '    evidenceLimitations: []',
      ''].join('\n'));

    const child = await listCollection(root, '.docs/tasks/decomposition.yaml', 'https://schemas.handschuh.dev/sdlc/task-decomposition/v1', 'child');
    expect(child).toEqual(expect.objectContaining({ valid: true, data: [{ ref: 'WI-0099-10000000#task/T-001', taskType: 'research' }], findings: [] }));
    const subrange = await listCollection(root, '.docs/tasks/decomposition.yaml', 'https://schemas.handschuh.dev/sdlc/task-decomposition/v1', 'subrange');
    expect(subrange.data).toEqual([{ name: 'pre-work', description: 'Research and decisions.' }]);
    const question = await listCollection(root, '.docs/tasks/research.yaml', 'https://schemas.handschuh.dev/sdlc/task-research/v1', 'question');
    expect(question.data[0]).toEqual(expect.objectContaining({ id: 'Q-001', question: 'Which collection is authoritative?' }));
    const source = await listCollection(root, '.docs/tasks/research.yaml', 'https://schemas.handschuh.dev/sdlc/task-research/v1', 'source');
    expect(source.data[0]).toEqual(expect.objectContaining({ id: 'SRC-001', sourceType: 'file', purpose: 'Explain the collection contract.' }));
  });

  it('indexes batch 03 research result and decision intent collections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-03-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'research.yaml'), [
      'task:',
      '  result:',
      '    findings:',
      '      - id: F-001',
      '        statement: The registry is schema keyed.',
      '    unresolvedQuestions:',
      '      - id: Q-002',
      '        question: Which future schemas need collection definitions?',
      '    recommendations:',
      '      - id: R-001',
      '        recommendation: Keep the registry declarative.',
      ''].join('\n'));
    await writeFile(join(root, '.docs', 'tasks', 'decision.yaml'), [
      'task:',
      '  intent:',
      '    alternatives:',
      '      - id: ALT-001',
      '        description: Keep command-specific collection implementations.',
      '    criteria:',
      '      - id: CRIT-001',
      '        description: The registry must remain schema keyed.',
      ''].join('\n'));

    const research = 'https://schemas.handschuh.dev/sdlc/task-research/v1';
    expect((await listCollection(root, '.docs/tasks/research.yaml', research, 'finding')).data).toEqual([{ id: 'F-001', statement: 'The registry is schema keyed.' }]);
    expect((await listCollection(root, '.docs/tasks/research.yaml', research, 'unresolved-question')).data).toEqual([{ id: 'Q-002', question: 'Which future schemas need collection definitions?' }]);
    expect((await listCollection(root, '.docs/tasks/research.yaml', research, 'recommendation')).data).toEqual([{ id: 'R-001', recommendation: 'Keep the registry declarative.' }]);
    const decision = 'https://schemas.handschuh.dev/sdlc/task-decision/v1';
    expect((await listCollection(root, '.docs/tasks/decision.yaml', decision, 'alternative')).data).toEqual([{ id: 'ALT-001', description: 'Keep command-specific collection implementations.' }]);
    expect((await listCollection(root, '.docs/tasks/decision.yaml', decision, 'criterion')).data).toEqual([{ id: 'CRIT-001', description: 'The registry must remain schema keyed.' }]);
  });

  it('indexes batch 04 decision and design collections through schema-specific paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-04-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'decision.yaml'), [
      'task:',
      '  intent:',
      '    assumptions:',
      '      - id: A-001',
      '        statement: The registry is authoritative.',
      '    alternatives: []',
      '    criteria: []',
      '  result:',
      '    consequences:',
      '      risks:',
      '        - id: RISK-001',
      '          description: A stale registry could hide supported collections.',
      ''].join('\n'));
    await writeFile(join(root, '.docs', 'tasks', 'design.yaml'), [
      'task:',
      '  intent:',
      '    considerations:',
      '      - id: CON-001',
      '        statement: Keep selectors declarative.',
      '    activities:',
      '      - id: ACT-001',
      '        summary: Review schema collection paths.',
      '  result:',
      '    elements:',
      '      - id: ELEM-001',
      '        description: A versioned collection response.',
      ''].join('\n'));

    const decision = 'https://schemas.handschuh.dev/sdlc/task-decision/v1';
    expect((await listCollection(root, '.docs/tasks/decision.yaml', decision, 'assumption')).data).toEqual([{ id: 'A-001', statement: 'The registry is authoritative.' }]);
    expect((await listCollection(root, '.docs/tasks/decision.yaml', decision, 'risk')).data).toEqual([{ id: 'RISK-001', description: 'A stale registry could hide supported collections.' }]);
    const design = 'https://schemas.handschuh.dev/sdlc/task-design/v1';
    expect((await listCollection(root, '.docs/tasks/design.yaml', design, 'consideration')).data).toEqual([{ id: 'CON-001', statement: 'Keep selectors declarative.' }]);
    expect((await listCollection(root, '.docs/tasks/design.yaml', design, 'activity')).data).toEqual([{ id: 'ACT-001', summary: 'Review schema collection paths.' }]);
    expect((await listCollection(root, '.docs/tasks/design.yaml', design, 'element')).data).toEqual([{ id: 'ELEM-001', description: 'A versioned collection response.' }]);
  });

  it('indexes batch 05 design result collections through the shared registry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-05-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'design.yaml'), [
      'task:',
      '  result:',
      '    relations:',
      '      - id: REL-001',
      '        description: Relates the registry to the CLI.',
      '    views:',
      '      - id: VIEW-001',
      '        name: Human view',
      '        description: Shows identifiers and text.',
      '    artifacts:',
      '      - id: ART-001',
      '        name: Response schema',
      '        description: Defines the JSON envelope.',
      '    outcomes:',
      '      - id: OUT-001',
      '        statement: Complete objects are preserved.',
      '    verificationObligations:',
      '      - id: VO-001',
      '        description: Verify lossless JSON output.',
      ''].join('\n'));
    const schema = 'https://schemas.handschuh.dev/sdlc/task-design/v1';
    expect((await listCollection(root, '.docs/tasks/design.yaml', schema, 'relation')).data).toEqual([{ id: 'REL-001', description: 'Relates the registry to the CLI.' }]);
    expect((await listCollection(root, '.docs/tasks/design.yaml', schema, 'view')).data).toEqual([{ id: 'VIEW-001', name: 'Human view', description: 'Shows identifiers and text.' }]);
    expect((await listCollection(root, '.docs/tasks/design.yaml', schema, 'artifact')).data).toEqual([{ id: 'ART-001', name: 'Response schema', description: 'Defines the JSON envelope.' }]);
    expect((await listCollection(root, '.docs/tasks/design.yaml', schema, 'outcome')).data).toEqual([{ id: 'OUT-001', statement: 'Complete objects are preserved.' }]);
    expect((await listCollection(root, '.docs/tasks/design.yaml', schema, 'verification-obligation')).data).toEqual([{ id: 'VO-001', description: 'Verify lossless JSON output.' }]);
  });

  it('indexes batch 06 implementation collections through task-implementation paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-06-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'implementation.yaml'), [
      'task:',
      '  intent:',
      '    inputs:',
      '      - id: INPUT-001',
      '        purpose: Define the implementation boundary.',
      '    objectives:',
      '      - id: OBJ-001',
      '        statement: Preserve selected objects.',
      '  result:',
      '    implementation:',
      '      changes:',
      '        - id: CHANGE-001',
      '          summary: Add the indexer.',
      '      testImplementations:',
      '        - testCaseRef: "#test-case/TC-001"',
      '          selector: indexes the collection',
      '    verification:',
      '      tests:',
      '        - id: EXEC-001',
      '          result: The test passed.',
      ''].join('\n'));
    const schema = 'https://schemas.handschuh.dev/sdlc/task-implementation/v1';
    expect((await listCollection(root, '.docs/tasks/implementation.yaml', schema, 'input')).data).toEqual([{ id: 'INPUT-001', purpose: 'Define the implementation boundary.' }]);
    expect((await listCollection(root, '.docs/tasks/implementation.yaml', schema, 'objective')).data).toEqual([{ id: 'OBJ-001', statement: 'Preserve selected objects.' }]);
    expect((await listCollection(root, '.docs/tasks/implementation.yaml', schema, 'change')).data).toEqual([{ id: 'CHANGE-001', summary: 'Add the indexer.' }]);
    expect((await listCollection(root, '.docs/tasks/implementation.yaml', schema, 'test-implementation')).data).toEqual([{ testCaseRef: '#test-case/TC-001', selector: 'indexes the collection' }]);
    expect((await listCollection(root, '.docs/tasks/implementation.yaml', schema, 'verification-test')).data).toEqual([{ id: 'EXEC-001', result: 'The test passed.' }]);
  });

  it('indexes batch 07 test-strategy collections and supports the kind filter', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-07-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'strategy.yaml'), [
      'task:',
      '  intent:',
      '    requirements:',
      '      - id: REQ-001',
      '        kind: requirement',
      '        statement: Requirements are covered.',
      '        inputRefs: [INPUT-001]',
      '        required: true',
      '      - id: REQ-002',
      '        kind: acceptanceCriterion',
      '        statement: Acceptance criteria are covered.',
      '        inputRefs: [INPUT-001]',
      '        required: true',
      '    invariants:',
      '      - id: INV-001',
      '        statement: Existing reference semantics remain unchanged.',
      '        required: true',
      '    objectives:',
      '      - id: OBJ-001',
      '        statement: The strategy is complete.',
      '  result:',
      '    testCases:',
      '      - id: TC-001',
      '        title: Strategy test',
      '        purpose: Validate the strategy.',
      '    fixtures:',
      '      - id: FIX-001',
      '        name: Strategy fixture',
      '        purpose: Supply deterministic inputs.',
      ''].join('\n'));
    const schema = 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v1';
    expect((await listCollection(root, '.docs/tasks/strategy.yaml', schema, 'requirement', { kind: 'requirement' })).data).toEqual([{ id: 'REQ-001', kind: 'requirement', statement: 'Requirements are covered.', inputRefs: ['INPUT-001'], required: true }]);
    expect((await listCollection(root, '.docs/tasks/strategy.yaml', schema, 'invariant')).data).toEqual([{ id: 'INV-001', statement: 'Existing reference semantics remain unchanged.', required: true }]);
    expect((await listCollection(root, '.docs/tasks/strategy.yaml', schema, 'objective')).data).toEqual([{ id: 'OBJ-001', statement: 'The strategy is complete.' }]);
    expect((await listCollection(root, '.docs/tasks/strategy.yaml', schema, 'test-case')).data).toEqual([{ id: 'TC-001', title: 'Strategy test', purpose: 'Validate the strategy.' }]);
    expect((await listCollection(root, '.docs/tasks/strategy.yaml', schema, 'fixture')).data).toEqual([{ id: 'FIX-001', name: 'Strategy fixture', purpose: 'Supply deterministic inputs.' }]);
  });

  it('indexes batch 08 test-strategy and validation collections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-08-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'validation.yaml'), [
      'task:',
      '  intent:',
      '    inputs:',
      '      - id: INPUT-001',
      '        purpose: Define the validation input.',
      '    targets:',
      '      - id: TARGET-001',
      '        purpose: Select the validation target.',
      '    procedures:',
      '      - id: PROC-001',
      '        description: Run the validation.',
      '  result:',
      '    executions:',
      '      - id: EXEC-001',
      '        observed:',
      '          summary: Validation passed.',
      ''].join('\n'));
    await writeFile(join(root, '.docs', 'tasks', 'strategy.yaml'), [
      'task:',
      '  result:',
      '    coverage:',
      '      - id: COV-001',
      '        rationale: Covers the required behavior.',
      ''].join('\n'));
    const validation = 'https://schemas.handschuh.dev/sdlc/task-validation/v1';
    expect((await listCollection(root, '.docs/tasks/validation.yaml', validation, 'input')).data).toEqual([{ id: 'INPUT-001', purpose: 'Define the validation input.' }]);
    expect((await listCollection(root, '.docs/tasks/validation.yaml', validation, 'target')).data).toEqual([{ id: 'TARGET-001', purpose: 'Select the validation target.' }]);
    expect((await listCollection(root, '.docs/tasks/validation.yaml', validation, 'procedure')).data).toEqual([{ id: 'PROC-001', description: 'Run the validation.' }]);
    expect((await listCollection(root, '.docs/tasks/validation.yaml', validation, 'execution')).data).toEqual([{ id: 'EXEC-001', observed: { summary: 'Validation passed.' } }]);
    const strategy = 'https://schemas.handschuh.dev/sdlc/task-test-strategy/v1';
    expect((await listCollection(root, '.docs/tasks/strategy.yaml', strategy, 'coverage')).data).toEqual([{ id: 'COV-001', rationale: 'Covers the required behavior.' }]);
  });

  it('indexes batch 09 review and validation result collections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-09-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'review.yaml'), [
      'task:',
      '  intent:',
      '    criteria:',
      '      - id: CRIT-001',
      '        statement: The implementation is bounded.',
      '    evidenceRequirements:',
      '      - id: EVID-REQ-001',
      '        purpose: Inspect the implementation diff.',
      '  result:',
      '    criteriaEvaluations:',
      '      - criterionRef: "#criterion/CRIT-001"',
      '        summary: The scope is bounded.',
      '    evidence:',
      '      - id: EVID-001',
      '        claim: The tests passed.',
      ''].join('\n'));
    await writeFile(join(root, '.docs', 'tasks', 'validation.yaml'), [
      'task:',
      '  result:',
      '    findings:',
      '      - code: FIND-001',
      '        message: No findings.',
      ''].join('\n'));
    const review = 'https://schemas.handschuh.dev/sdlc/task-review/v1';
    expect((await listCollection(root, '.docs/tasks/review.yaml', review, 'criterion')).data).toEqual([{ id: 'CRIT-001', statement: 'The implementation is bounded.' }]);
    expect((await listCollection(root, '.docs/tasks/review.yaml', review, 'evidence-requirement')).data).toEqual([{ id: 'EVID-REQ-001', purpose: 'Inspect the implementation diff.' }]);
    expect((await listCollection(root, '.docs/tasks/review.yaml', review, 'criterion-evaluation')).data).toEqual([{ criterionRef: '#criterion/CRIT-001', summary: 'The scope is bounded.' }]);
    expect((await listCollection(root, '.docs/tasks/review.yaml', review, 'evidence')).data).toEqual([{ id: 'EVID-001', claim: 'The tests passed.' }]);
    const validation = 'https://schemas.handschuh.dev/sdlc/task-validation/v1';
    expect((await listCollection(root, '.docs/tasks/validation.yaml', validation, 'finding')).data).toEqual([{ code: 'FIND-001', message: 'No findings.' }]);
  });

  it('indexes batch 10 delivery, rework, and task-input collections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-10-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'delivery.yaml'), [
      'task:',
      '  intent:',
      '    inputs:',
      '      - id: INPUT-001',
      '        purpose: Confirm delivery input.',
      '    objectives:',
      '      - id: OBJ-001',
      '        statement: Deliver the collection feature.',
      '    acceptanceCriteria:',
      '      - id: AC-001',
      '        description: The release candidate builds.',
      '    artifacts:',
      '      - id: ART-INT-001',
      '        kind: manifest',
      '        purpose: Intent manifest.',
      '    procedures:',
      '      - id: PROC-001',
      '        description: Build the release candidate.',
      '  result:',
      '    artifacts:',
      '      - id: ART-RES-001',
      '        kind: binary',
      '        path: dist/cli/main.js',
      '        checksum: sha256:0000000000000000000000000000000000000000000000000000000000000000',
      '    executions:',
      '      - id: EXEC-001',
      '        result:',
      '          summary: Release candidate built.',
      ''].join('\n'));
    await writeFile(join(root, '.docs', 'tasks', 'rework.yaml'), [
      'task:',
      '  result:',
      '    corrections:',
      '      - id: COR-001',
      '        summary: Corrected the collection selector.',
      ''].join('\n'));
    const delivery = 'https://schemas.handschuh.dev/sdlc/task-delivery/v1';
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'input')).data).toEqual([{ id: 'INPUT-001', purpose: 'Confirm delivery input.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'objective')).data).toEqual([{ id: 'OBJ-001', statement: 'Deliver the collection feature.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'acceptance-criterion')).data).toEqual([{ id: 'AC-001', description: 'The release candidate builds.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'artifact', { phase: 'intent' })).data).toEqual([{ id: 'ART-INT-001', kind: 'manifest', purpose: 'Intent manifest.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'artifact', { phase: 'result' })).data).toEqual([{ id: 'ART-RES-001', kind: 'binary', path: 'dist/cli/main.js', checksum: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'procedure')).data).toEqual([{ id: 'PROC-001', description: 'Build the release candidate.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'execution')).data).toEqual([{ id: 'EXEC-001', result: { summary: 'Release candidate built.' } }]);
    const rework = 'https://schemas.handschuh.dev/sdlc/task-rework/v1';
    expect((await listCollection(root, '.docs/tasks/rework.yaml', rework, 'correction')).data).toEqual([{ id: 'COR-001', summary: 'Corrected the collection selector.' }]);
  });

  it('indexes batch 11 delivery artifact/procedure/execution collections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-batch-11-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'tasks'), { recursive: true });
    await writeFile(join(root, '.docs', 'tasks', 'delivery.yaml'), [
      'task:',
      '  intent:',
      '    artifacts:',
      '      - id: ART-INT-001',
      '        kind: manifest',
      '        purpose: Intent manifest.',
      '    procedures:',
      '      - id: PROC-001',
      '        description: Build the release candidate.',
      '  result:',
      '    artifacts:',
      '      - id: ART-RES-001',
      '        kind: binary',
      '        path: dist/cli/main.js',
      '        checksum: sha256:0000000000000000000000000000000000000000000000000000000000000000',
      '    executions:',
      '      - id: EXEC-001',
      '        result:',
      '          summary: Release candidate built.',
      ''].join('\n'));
    const delivery = 'https://schemas.handschuh.dev/sdlc/task-delivery/v1';
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'artifact', { phase: 'intent' })).data).toEqual([{ id: 'ART-INT-001', kind: 'manifest', purpose: 'Intent manifest.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'procedure')).data).toEqual([{ id: 'PROC-001', description: 'Build the release candidate.' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'artifact', { phase: 'result' })).data).toEqual([{ id: 'ART-RES-001', kind: 'binary', path: 'dist/cli/main.js', checksum: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }]);
    expect((await listCollection(root, '.docs/tasks/delivery.yaml', delivery, 'execution')).data).toEqual([{ id: 'EXEC-001', result: { summary: 'Release candidate built.' } }]);
  });

  it('reports collection selection failures without fabricating items', async () => {
    await inReferenceFixture(async () => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

      await expect(main(['work-item', 'acceptance-criterion', 'list', '--work-item', 'WI-0036', '--json'])).resolves.toBe(1);
      const report = JSON.parse(output.join('\n')) as { valid: boolean; data: unknown[]; findings: string[] };
      expect(report.valid).toBe(false);
      expect(report.data).toEqual([]);
      expect(report.findings[0]).toContain('requires --requirement');
    });
  });

  it('preserves valid empty collections and reports constrained path failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-collection-list-'));
    temporaryDirectories.push(root);
    const workItemDirectory = join(root, '.docs', 'work-items', 'WI-0099');
    await mkdir(workItemDirectory, { recursive: true });
    await writeFile(join(workItemDirectory, 'work-item.json'), JSON.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
      workItemId: 'WI-0099',
      requirements: { items: [] },
      scope: [],
      nonGoals: [],
    }));

    const empty = await listWorkItemCollection(root, 'WI-0099', 'scope');
    expect(empty).toEqual(expect.objectContaining({ valid: true, data: [], findings: [] }));

    const invalid = await listCollection(
      root,
      '.docs/work-items/WI-0099/work-item.json',
      'https://schemas.handschuh.dev/sdlc/work-item/v3',
      'not-registered',
    );
    expect(invalid).toEqual(expect.objectContaining({ valid: false, data: [] }));
    expect(invalid.findings[0]).toContain('Unknown collection definition');
  });

  it('selects the first unprocessed task and reports no task when exhausted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-next-task-'));
    temporaryDirectories.push(root);
    const workItems = join(root, '.docs', 'work-items', 'WI-0099', 'steps');
    await mkdir(workItems, { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', 'WI-0099', 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', status: 'planned', title: 'Fixture', stepsPath: '.docs/work-items/WI-0099/steps/' }));
    const task = (uid: string, status: string) => [
      'schema: https://schemas.handschuh.dev/sdlc/task-envelope/v1',
      `workItemId: WI-0099`,
      `taskUid: ${uid}`,
      `orderKey: '${uid.slice(-8)}'`,
      'parentTaskUid: null',
      'taskType: implementation',
      `processingStatus: ${status}`,
      'title: Fixture task',
      'objective: Fixture task',
      'references:',
      '  required: []',
      '  informational: []',
      'dependsOn: []',
      'task:',
      '  status: planned',
      '  taskSchema: https://schemas.handschuh.dev/sdlc/task-implementation/v1',
      '  intentSchema: https://schemas.handschuh.dev/sdlc/task-implementation/v1#/properties/intent',
      '  resultSchema: https://schemas.handschuh.dev/sdlc/task-implementation/v1#/properties/result',
      '  intent: {}',
      '  result: {}',
      '',
    ].join('\n');
    await writeFile(join(workItems, 'WI-0099-10000000.yaml'), task('WI-0099-10000000', 'processing_completed'));
    await writeFile(join(workItems, 'WI-0099-20000000.yaml'), task('WI-0099-20000000', 'unprocessed'));
    await writeFile(join(workItems, 'WI-0099-30000000.yaml'), task('WI-0099-30000000', 'processing_blocked'));

    const selected = await discoverNextTask(root, 'WI-0099');
    expect(selected?.taskUid).toBe('WI-0099-20000000');
    const selectedBytes = await readFile(join(workItems, 'WI-0099-20000000.yaml'), 'utf8');
    expect(await readFile(join(workItems, 'WI-0099-20000000.yaml'), 'utf8')).toBe(selectedBytes);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await execFileAsync('git', ['-C', root, 'checkout', '-b', 'main']);
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      output.length = 0;
      await expect(main(['task', 'next', '--work-item', 'WI-0099', '--json'])).resolves.toBe(0);
      const selectedAgain = JSON.parse(output.join('\n')) as { schema: string; selection: string; task: { taskUid: string } };
      expect(selectedAgain.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-task-next/v1');
      expect(selectedAgain.selection).toBe('selected');
      expect(selectedAgain.task.taskUid).toBe('WI-0099-10000000');
    } finally {
      process.chdir(originalCwd);
    }
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-NEXT-V2-CLI-REGRESSION
  it('WI-0064-10000000_TC-NEXT-V2-CLI-REGRESSION selects dependency-aware tasks and initial non-complete work items read-only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-next-dependency-'));
    temporaryDirectories.push(root);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await execFileAsync('git', ['-C', root, 'checkout', '-b', 'main']);
    const workItemDir = join(root, '.docs', 'work-items', 'WI-0099');
    const steps = join(workItemDir, 'steps');
    await mkdir(steps, { recursive: true });
    await writeFile(join(workItemDir, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', status: 'planned', title: 'Fixture', stepsPath: '.docs/work-items/WI-0099/steps/' }));
    const task = (uid: string, orderKey: string, dependsOn: string[], taskStatus: string) => YAML.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1', workItemId: 'WI-0099', taskUid: uid, orderKey, parentTaskUid: null, taskType: 'implementation', processingStatus: 'unprocessed', title: 'Fixture', objective: 'Fixture', references: { required: [], informational: [] }, dependsOn, task: { status: taskStatus, taskSchema: 'https://schemas.handschuh.dev/sdlc/task-implementation/v1', intentSchema: 'https://schemas.handschuh.dev/sdlc/task-implementation/v1#/properties/intent', resultSchema: 'https://schemas.handschuh.dev/sdlc/task-implementation/v1#/properties/result', intent: {}, result: {} } });
    const first = join(steps, 'WI-0099-10000000.yaml');
    const second = join(steps, 'WI-0099-20000000.yaml');
    const firstBefore = task('WI-0099-10000000', '10000000', [], 'active');
    await writeFile(first, firstBefore);
    await writeFile(second, task('WI-0099-20000000', '20000000', ['WI-0099-10000000'], 'planned'));
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['task', 'next', '--work-item', 'WI-0099', '--json'])).resolves.toBe(0);
      const active = JSON.parse(output.join('\n')) as { schema: string; selection: string; task: { taskUid: string; taskStatus: string } };
      expect(active.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-task-next/v1');
      expect(active.selection).toBe('selected');
      expect(active.task).toEqual(expect.objectContaining({ taskUid: 'WI-0099-10000000', taskStatus: 'active' }));
      expect(await readFile(first, 'utf8')).toBe(firstBefore);
      output.length = 0;
      await expect(main(['work-item', 'next', '--json'])).resolves.toBe(0);
      const workItem = JSON.parse(output.join('\n')) as { schema: string; selection: string; workItem: { workItemId: string } };
      expect(workItem.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-next/v2');
      expect(workItem.selection).toBe('selected');
      expect(workItem.workItem.workItemId).toBe('WI-0099');
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('rejects invalid task-next selectors', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    await expect(main(['task', 'next'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Usage: sdlc task next --work-item <work-item> [--json]');
    await expect(main(['task', 'next', '--work-item', 'WI-0001', '--work-item', 'WI-0002'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Duplicate --work-item option.');
  });

  // SDLC-TEST-CASE: WI-0042-10000000_TC-HELP-USAGE
  it('WI-0042-10000000_TC-HELP-USAGE documents the work-item inventory and normalized task option forms in command help', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(main(['work-item', 'list', '--help'])).resolves.toBe(0);
    await expect(main(['task', 'list', '--help'])).resolves.toBe(0);

    expect(output).toContain('Usage: sdlc work-item list [--work-item <work-item>] [--status <status>]... [--search <text>] [--sort <asc|desc>] [--limit <number>] [--json]');
    expect(output).toContain('Usage: sdlc task list --work-item <work-item> [--json]');
  });

  it.each([
    [['task', 'list'], 'Usage: sdlc task list --work-item <work-item> [--json]'],
    [['task', 'list', '--work-item', 'WI-0001', '--work-item', 'WI-0002'], 'Duplicate --work-item option.'],
    [['task', 'list', 'WI-0001'], 'Unknown option: WI-0001'],
  ] as const)('rejects invalid normalized option form %j', async (args, expected) => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(main(args)).resolves.toBe(1);
    expect(errors[0]).toBe(expected);
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-COMPLETE-OBJECTS
  it('validates every object in a complete work item', async () => {
    const root = await trackedWorkItem26Fixture('sdlc-complete-work-item-');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));

    await expect(inDirectory(root, () => main(['work-item', 'validate', '--work-item', 'WI-0026', '--json']))).resolves.toBe(0);

    const report = JSON.parse(output.join('\n')) as { schema: string; valid: boolean; workItemId: string; objectCount: number; validObjectCount: number; invalidObjectCount: number; unresolvedReferenceCount: number; objects: Array<Record<string, unknown>> };
    expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/work-item-validation/v2');
    expect(report.valid).toBe(true);
    expect(report.workItemId).toBe('WI-0026');
    expect(report.objectCount).toBe(4);
    expect(report.validObjectCount).toBe(4);
    expect(report.invalidObjectCount).toBe(0);
    expect(report.unresolvedReferenceCount).toBe(0);
    expect(report.objects.map((object) => object.objectType)).toEqual(['work-item', 'task', 'task', 'task']);
    await expect(validateAgainstSchema(WORK_ITEM_VALIDATION_RESPONSE_SCHEMA, report)).resolves.toEqual([]);
    expect(report.objects[0]).toEqual(expect.objectContaining({
      schema: 'sdlc/stat/v1',
      repositoryPath: '.docs/work-items/WI-0026/work-item.json',
      fullPath: join(root, '.docs/work-items/WI-0026/work-item.json'),
      tracked: true,
      objectKind: 'file',
      ref: 'WI-0026#work-item.json#work-item/WI-0026',
      objectType: 'work-item',
      objectSchemaPath: 'schemas/work-item/v2/work-item.schema.json',
    }));
  });

  it('validates one canonical task and reports structured reference metrics', async () => {
    const root = await trackedWorkItem26Fixture('sdlc-task-validation-');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    await expect(inDirectory(root, () => main(['task', 'validate', '--task', 'WI-0026-10000000', '--json']))).resolves.toBe(0);
    const report = JSON.parse(output.join('\n')) as { scope: string; taskUid: string; objectCount: number; referenceCount: number; references: Array<{ value: string; remediation: string }> };
    expect(report.scope).toBe('task');
    expect(report.taskUid).toBe('WI-0026-10000000');
    expect(report.objectCount).toBe(1);
    expect(report.referenceCount).toBeGreaterThan(0);
    expect(report.references.every((reference) => reference.remediation.length > 0)).toBe(true);
  });

  it('audits established x-sdlc metadata conventions while allowing additional fields', async () => {
    const metadataKeys = new Set<string>();
    for (const path of await filesUnder(join(process.cwd(), 'schemas'))) {
      if (!path.endsWith('.schema.json')) continue;
      const visit = (value: unknown): void => {
        if (!value || typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value)) {
          if (key.startsWith('x-sdlc-')) metadataKeys.add(key);
          visit(child);
        }
      };
      visit(JSON.parse(readFileSync(path, 'utf8')));
    }
    const readme = await readFile(join(process.cwd(), 'schemas', 'README.md'), 'utf8');
    const establishedMetadataKeys = ['x-sdlc-reference-type', 'x-sdlc-task-lifecycle'];
    for (const key of establishedMetadataKeys) {
      expect(metadataKeys).toContain(key);
      expect(readme).toContain(`\`${key}\``);
    }
  });

  it('documents the WI-0038 CLI response schema family and Phase 2 boundaries', async () => {
    const expected = [
      ['schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json', 'https://schemas.handschuh.dev/sdlc/cli-dependency-linearization/v1'],
      ['schemas/sdlc-cli-task-next/v1/sdlc-cli-task-next.schema.json', 'https://schemas.handschuh.dev/sdlc/cli-task-next/v1'],
      ['schemas/sdlc-cli-work-item-next/v1/sdlc-cli-work-item-next.schema.json', 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v1'],
    ] as const;
    for (const [relativePath, id] of expected) {
      const schema = JSON.parse(await readFile(join(process.cwd(), relativePath), 'utf8')) as { $id?: string; type?: string; additionalProperties?: boolean; examples?: unknown[] };
      expect(schema.$id).toBe(id);
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
      expect(schema.examples?.length ?? 0).toBeGreaterThan(0);
    }
    const completeness = await readFile(join(process.cwd(), '.docs/agentic-completeness-phases.md'), 'utf8');
    expect(completeness).toContain('graph from explicit `dependsOn` references only');
    expect(completeness).toContain('initial deterministic `work-item next` selector');
  });

  it('builds explicit dependency graphs with deterministic linearization and blocking findings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-dependency-graph-'));
    temporaryDirectories.push(root);
    const steps = join(root, '.docs', 'work-items', 'WI-0099', 'steps');
    await mkdir(steps, { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', 'WI-0099', 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', status: 'planned', title: 'Graph fixture', stepsPath: '.docs/work-items/WI-0099/steps/' }));
    const task = (uid: string, orderKey: string, dependsOn: string[], status = 'planned') => YAML.stringify({
      schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1', workItemId: 'WI-0099', taskUid: uid, orderKey, parentTaskUid: null, taskType: 'implementation', processingStatus: 'unprocessed', title: 'Graph fixture', objective: 'Graph fixture', references: { required: [], informational: [] }, dependsOn, task: { status, taskSchema: 'https://schemas.handschuh.dev/sdlc/task-implementation/v1', intentSchema: 'https://schemas.handschuh.dev/sdlc/task-implementation/v1#/properties/intent', resultSchema: 'https://schemas.handschuh.dev/sdlc/task-implementation/v1#/properties/result', intent: {}, result: {} },
    });
    await writeFile(join(steps, 'WI-0099-10000000.yaml'), task('WI-0099-10000000', '10000000', []));
    await writeFile(join(steps, 'WI-0099-20000000.yaml'), task('WI-0099-20000000', '20000000', ['WI-0099-10000000']));
    const valid = await buildDependencyGraph(root, 'WI-0099');
    expect(valid.valid).toBe(true);
    expect(valid.linearization.map((item) => item.taskUid)).toEqual(['WI-0099-10000000', 'WI-0099-20000000']);
    const stateChanged = await readFile(join(steps, 'WI-0099-10000000.yaml'), 'utf8');
    await writeFile(join(steps, 'WI-0099-10000000.yaml'), stateChanged.replace('processingStatus: unprocessed', 'processingStatus: processing_completed').replace('status: planned', 'status: active'));
    const sameStructure = await buildDependencyGraph(root, 'WI-0099');
    expect(sameStructure.linearization.map((item) => item.taskUid)).toEqual(valid.linearization.map((item) => item.taskUid));
    await writeFile(join(steps, 'WI-0099-30000000.yaml'), task('WI-0099-30000000', '30000000', ['WI-0099-MISSING']));
    const missing = await buildDependencyGraph(root, 'WI-0099');
    expect(missing.valid).toBe(false);
    expect(missing.linearization).toEqual([]);
    expect(missing.findings.some((item) => item.code === 'MISSING_DEPENDENCY')).toBe(true);
  });

  it.each([
    ['planned', 'omitted'],
    ['active', 'null'],
    ['blocked', 'partial'],
  ])('allows %s task lifecycle records with %s results', async (status, resultMode) => {
    const root = await workItem26Fixture(`sdlc-task-lifecycle-${status}-`);
    const taskPath = join(root, '.docs', 'work-items', 'WI-0026', 'steps', 'WI-0026-10000000-repository-identifier-implementation.yaml');
    const task = YAML.parse(await readFile(taskPath, 'utf8')) as Record<string, any>;
    task.processingStatus = 'unprocessed';
    task.task.status = status;
    if (resultMode === 'omitted') delete task.task.result;
    if (resultMode === 'null') task.task.result = null;
    if (resultMode === 'partial') task.task.result = {};
    await writeFile(taskPath, YAML.stringify(task));

    const report = await validateWorkItem(root, 'WI-0026', undefined, process.cwd());
    const implementation = report.objects.find((object) => object.taskUid === 'WI-0026-10000000');
    expect(implementation?.valid, report.findings.join('\n')).toBe(true);
  });

  it('requires complete task results for milestone lifecycle statuses', async () => {
    const root = await workItem26Fixture('sdlc-task-lifecycle-milestone-');
    const taskPath = join(root, '.docs', 'work-items', 'WI-0026', 'steps', 'WI-0026-10000000-repository-identifier-implementation.yaml');
    const task = YAML.parse(await readFile(taskPath, 'utf8')) as Record<string, any>;
    task.task.status = 'implemented';
    task.task.result = {};
    await writeFile(taskPath, YAML.stringify(task));

    const report = await validateWorkItem(root, 'WI-0026', 'WI-0026-10000000', process.cwd());
    expect(report.valid).toBe(false);
    expect(report.findings.some((finding) => finding.includes('Lifecycle status implemented requires /result/implementation'))).toBe(true);
  });

  it('audits every persisted task status against its selected task contract', async () => {
    const lifecycleStatuses = new Map<string, Set<string>>();
    for (const path of await filesUnder(join(process.cwd(), 'schemas'))) {
      if (!path.match(/sdlc-task-[^/]+\/v1\/sdlc-task-[^/]+\.schema\.json$/u)) continue;
      const schema = JSON.parse(readFileSync(path, 'utf8')) as { $id?: string; properties?: { status?: { enum?: string[] } } };
      if (schema.$id && schema.properties?.status?.enum) lifecycleStatuses.set(schema.$id, new Set(schema.properties.status.enum));
    }
    expect(lifecycleStatuses.size).toBeGreaterThan(0);

    /** Audit every task record of a corpus; returns one `<repository path>: <rule>` entry per violation. */
    async function auditTaskStatuses(corpusRoot: string): Promise<{ taskCount: number; violations: string[] }> {
      const violations: string[] = [];
      let taskCount = 0;
      for (const path of await filesUnder(join(corpusRoot, '.docs', 'work-items'))) {
        if (!path.endsWith('.yaml')) continue;
        const document = YAML.parse(await readFile(path, 'utf8')) as Record<string, any>;
        if (!document.taskType || !document.task?.taskSchema) continue;
        taskCount += 1;
        const name = path.slice(corpusRoot.length + 1);
        const allowed = lifecycleStatuses.get(document.task.taskSchema);
        if (!allowed?.has(document.task.status)) violations.push(`${name}: status ${document.task.status} is outside its task contract`);
        if (!/^processing_|^unprocessed$/u.test(String(document.processingStatus))) violations.push(`${name}: invalid processingStatus ${document.processingStatus}`);
        const result = document.task.result;
        if (document.task.status === 'planned' && !(result === undefined || result === null || (typeof result === 'object' && Object.keys(result).length === 0))) {
          violations.push(`${name}: planned task has a non-empty result`);
        }
        if (result && typeof result === 'object' && 'status' in result && (typeof document.task.status !== 'string' || typeof result.status !== 'string')) {
          violations.push(`${name}: result status is not a string`);
        }
      }
      return { taskCount, violations: violations.sort() };
    }

    // FIX-AUDIT-CORPUS: one valid planned record and one valid record per further status, for every task contract.
    const taskTypes = [...lifecycleStatuses.keys()].map((id) => /\/sdlc\/task-([a-z-]+)\/v1$/u.exec(id)?.[1]).filter((type): type is string => type !== undefined).sort();
    expect(taskTypes.length).toBe(lifecycleStatuses.size);
    const corpus = await createWorkItemFixtureRepository({
      prefix: 'sdlc-task-status-audit-',
      workItems: [{
        id: 'WI-0001',
        tasks: taskTypes.flatMap((taskType, index) => {
          const statuses = [...lifecycleStatuses.get(`https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`)!];
          return statuses.map((status, statusIndex) => ({
            orderKey: `${String(10 + index).padStart(2, '0')}${String(statusIndex).padStart(2, '0')}0000`,
            taskType,
            name: `${taskType}-${status}`,
            status,
            processingStatus: status === 'planned' ? 'unprocessed' : 'processing_in_progress',
            ...(status === 'planned' ? {} : { result: { status: 'recorded' } }),
          }));
        }),
      }],
    });
    try {
      const valid = await auditTaskStatuses(corpus);
      expect(valid.taskCount).toBe([...lifecycleStatuses.values()].reduce((count, statuses) => count + statuses.size, 0));
      expect(valid.violations).toEqual([]);

      // One violating record per rule.
      await writeFixtureWorkItems(corpus, [{
        id: 'WI-0090',
        tasks: [
          { orderKey: '10000000', taskType: 'implementation', name: 'status-outside-contract', status: 'not-a-status', processingStatus: 'processing_in_progress' },
          { orderKey: '20000000', taskType: 'implementation', name: 'invalid-processing-status', status: 'active', processingStatus: 'done' },
          { orderKey: '30000000', taskType: 'implementation', name: 'planned-with-result', status: 'planned', result: { status: 'implemented' } },
        ],
      }]);
      expect((await auditTaskStatuses(corpus)).violations).toEqual([
        '.docs/work-items/WI-0090/steps/WI-0090-10000000-status-outside-contract.yaml: status not-a-status is outside its task contract',
        '.docs/work-items/WI-0090/steps/WI-0090-20000000-invalid-processing-status.yaml: invalid processingStatus done',
        '.docs/work-items/WI-0090/steps/WI-0090-30000000-planned-with-result.yaml: planned task has a non-empty result',
      ]);
    } finally {
      await removeFixtureRepository(corpus);
    }
  });

  it('covers the declared lifecycle vocabulary and result policy for every task type', async () => {
    const expectedTypes = ['decomposition', 'research', 'decision', 'design', 'implementation', 'test-strategy', 'validation', 'review', 'rework', 'delivery'];
    for (const type of expectedTypes) {
      const path = join(process.cwd(), 'schemas', `sdlc-task-${type}`, 'v1', `sdlc-task-${type}.schema.json`);
      const schema = JSON.parse(await readFile(path, 'utf8')) as {
        properties?: { status?: { enum?: string[] } };
        ['x-sdlc-task-lifecycle']?: {
          statusProperty?: string;
          resultProperty?: string;
          initialStatuses?: string[];
          statuses?: Record<string, { kind?: string; result?: string; resultPresence?: string; allowedResultPaths?: string[]; requiredResultPaths?: string[]; forbiddenResultPaths?: string[] }>;
          transitions?: Record<string, string[]>;
        };
      };
      const statuses = schema.properties?.status?.enum ?? [];
      const policy = schema['x-sdlc-task-lifecycle'];
      expect(statuses.length, type).toBeGreaterThanOrEqual(6);
      expect(policy?.statusProperty, type).toBe('/status');
      expect(policy?.resultProperty, type).toBe('/result');
      expect(policy?.initialStatuses, type).toEqual(['planned']);
      expect(Object.keys(policy?.statuses ?? {}), type).toEqual(statuses);
      expect(Object.keys(policy?.transitions ?? {}), type).toEqual(statuses);
      for (const status of statuses) {
        expect(policy?.statuses?.[status]?.kind, `${type}:${status}`).toBeTruthy();
        expect(['optional', 'required']).toContain(policy?.statuses?.[status]?.result);
        expect(['empty-only', 'partial', 'required']).toContain(policy?.statuses?.[status]?.resultPresence);
        expect(policy?.statuses?.[status]?.requiredResultPaths?.some((path) => policy?.statuses?.[status]?.allowedResultPaths?.includes(path) !== true), `${type}:${status}`).toBe(false);
        expect(policy?.statuses?.[status]?.forbiddenResultPaths?.some((path) => policy?.statuses?.[status]?.allowedResultPaths?.includes(path) || policy?.statuses?.[status]?.requiredResultPaths?.includes(path)), `${type}:${status}`).toBe(false);
        expect(policy?.transitions?.[status]?.includes(status), `${type}:${status}`).toBe(false);
      }
    }
  });

  it('enforces generic lifecycle result policies and transition graphs', async () => {
    const schemaRoot = join(process.cwd(), 'schemas');
    const schemaPath = 'sdlc-task-implementation/v1/sdlc-task-implementation.schema.json';
    const planned = { status: 'planned', intent: {}, result: { status: 'implemented' } };
    expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, null, planned)).toEqual([
      'Lifecycle status planned permits only an omitted, null, or empty result in sdlc-task-implementation/v1/sdlc-task-implementation.schema.json.',
      'Lifecycle status planned does not allow /result/status in sdlc-task-implementation/v1/sdlc-task-implementation.schema.json.',
      'Lifecycle status planned forbids /result/status in sdlc-task-implementation/v1/sdlc-task-implementation.schema.json.',
    ]);

    expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'planned', { status: 'implemented', intent: {}, result: {} })).toContain(
      'Invalid task lifecycle transition in sdlc-task-implementation/v1/sdlc-task-implementation.schema.json: planned -> implemented.',
    );
    expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'complete', { status: 'active', intent: {}, result: {} })).toContain(
      'Invalid task lifecycle transition in sdlc-task-implementation/v1/sdlc-task-implementation.schema.json: complete -> active.',
    );
    expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'implemented-unproven', { status: 'complete', intent: {}, result: {} })).toContain(
      'Invalid task lifecycle transition in sdlc-task-implementation/v1/sdlc-task-implementation.schema.json: implemented-unproven -> complete.',
    );
  });

  it('covers lifecycle matrix edges for every supported task type', async () => {
    const taskTypes = ['decomposition', 'research', 'decision', 'design', 'implementation', 'test-strategy', 'validation', 'review', 'rework', 'delivery'];
    const schemaRoot = join(process.cwd(), 'schemas');
    for (const type of taskTypes) {
      const schemaPath = `sdlc-task-${type}/v1/sdlc-task-${type}.schema.json`;
      const schema = JSON.parse(await readFile(join(schemaRoot, schemaPath), 'utf8')) as {
        properties: { status: { enum: string[] } };
        ['x-sdlc-task-lifecycle']: {
          statuses: Record<string, { resultPresence: string; allowedResultPaths: string[]; requiredResultPaths: string[]; forbiddenResultPaths: string[] }>;
          transitions: Record<string, string[]>;
        };
      };
      const policy = schema['x-sdlc-task-lifecycle'];
      const statuses = schema.properties.status.enum;
      const populatedResult = Object.fromEntries(policy.statuses[statuses.find((status) => policy.statuses[status].allowedResultPaths.length > 0)!]!.allowedResultPaths.map((path) => [path.slice('/result/'.length), null]));
      const requiredStatus = statuses.find((status) => policy.statuses[status].resultPresence === 'required')!;
      const requiredPolicy = policy.statuses[requiredStatus]!;
      const completeResult = Object.fromEntries(requiredPolicy.requiredResultPaths.map((path) => [path.slice('/result/'.length), {}]));

      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, null, { status: 'planned', intent: {}, result: {} }), `${type}: planned`).toEqual([]);
      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, null, { status: requiredStatus, intent: {}, result: completeResult }), `${type}: initial milestone`).toEqual(expect.arrayContaining([expect.stringContaining('is not an initial status')]));
      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'planned', { status: requiredStatus, intent: {}, result: completeResult }), `${type}: planned transition`).toEqual(expect.arrayContaining([expect.stringContaining(`planned -> ${requiredStatus}`)]));
      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'complete', { status: 'active', intent: {}, result: {} }), `${type}: terminal closure`).toEqual(expect.arrayContaining([expect.stringContaining('complete -> active')]));

      const partialStatus = statuses.find((status) => policy.statuses[status].resultPresence === 'partial')!;
      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'planned', { status: partialStatus, intent: {}, result: populatedResult }), `${type}: partial result`).toEqual([]);
      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, 'planned', { status: 'planned', intent: {}, result: { unexpected: true } }), `${type}: planned allowlist`).toEqual(expect.arrayContaining([
        expect.stringContaining('permits only an omitted, null, or empty result'),
        expect.stringContaining('does not allow /result/unexpected'),
      ]));

      const superseded = statuses.find((status) => policy.statuses[status].resultPresence === 'partial' && policy.transitions[status]?.includes('planned') && status !== 'deferred');
      if (superseded) {
        expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, superseded, { status: 'planned', intent: {}, result: {} }), `${type}: superseded recovery`).toEqual([]);
      }
      const forwardStatus = statuses.find((status) => policy.transitions[status]?.includes('complete') && status !== 'complete');
      expect(forwardStatus, `${type}: complete predecessor`).toBeTruthy();
      expect(validateTaskLifecycleTransition(schemaRoot, schemaPath, forwardStatus!, { status: 'complete', intent: {}, result: completeResult }), `${type}: complete edge`).toEqual([]);
    }
  });

  it('preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses', async () => {
    const root = await workItem26Fixture('sdlc-lifecycle-independence-');
    const taskPath = join(root, '.docs', 'work-items', 'WI-0026', 'steps', 'WI-0026-10000000-repository-identifier-implementation.yaml');
    const task = YAML.parse(await readFile(taskPath, 'utf8')) as Record<string, any>;
    task.processingStatus = 'processing_completed';
    task.task.status = 'implemented';
    task.task.result = {
      status: 'failed',
      implementation: {
        summary: 'Implementation exists.',
        changes: [{ id: 'WI-0026-10000000_CHANGE-001', type: 'production-code', summary: 'A representative implementation change.', objectiveRefs: ['WI-0026-10000000_OBJ-001'], paths: ['src/example.ts'] }],
        testImplementations: [],
      },
      verification: { status: 'not-run', objectiveRefs: [], tests: [] },
      limitations: ['Verification was not run.'],
    };
    await writeFile(taskPath, YAML.stringify(task));

    const report = await validateWorkItem(root, 'WI-0026', 'WI-0026-10000000', process.cwd());
    expect(report.valid, report.findings.join('\n')).toBe(true);
    expect(task.processingStatus).toBe('processing_completed');
    expect(task.task.status).toBe('implemented');
    expect(task.task.result.status).toBe('failed');
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-DYNAMIC-REFERENCES
  it('exercises every marked reference schema example through complete work-item validation', async () => {
    const examples = [...new Set((await discoverReferenceSchemas(packageRoot)).flatMap((schema) => schema.examples))];
    expect(examples.length).toBeGreaterThan(0);
    // The schema examples that name a target defined by the fixture work items below. The set is asserted
    // exactly, so an example that stops resolving, or a new resolvable example, fails the test.
    const locallyResolvable = [
      requirementId('WI-0001', 1),
      'WI-0002',
      acceptanceCriterionId('WI-0002', 1, 1),
      'WI-0003',
      'WI-0003-10000000',
      requirementId('WI-0023', 5),
      acceptanceCriterionId('WI-0025', 4, 2),
    ].sort();

    const root = await createWorkItemFixtureRepository({
      prefix: 'sdlc-dynamic-reference-boundary-',
      workItems: [
        { id: 'WI-0001' },
        { id: 'WI-0002' },
        { id: 'WI-0003', tasks: [{ orderKey: '10000000', taskType: 'implementation' }] },
        { id: 'WI-0023', requirements: 5 },
        { id: 'WI-0025', requirements: 4, acceptanceCriteriaPerRequirement: 2 },
      ],
    });
    try {
      await writeResolutionWorkItem(root, 'WI-0099', [
        { orderKey: '10000000', taskType: 'implementation', status: 'planned', intent: { examples: examples.map((ref) => ({ ref })) } },
      ]);

      // Without a task context, exactly the fixture-defined targets resolve.
      const resolvedWithoutContext: string[] = [];
      for (const example of examples) {
        const resolved = await resolveReference(root, packageRoot, example);
        if (resolved.valid && resolved.resolution) resolvedWithoutContext.push(example);
      }
      expect(resolvedWithoutContext.sort()).toEqual(locallyResolvable);

      const report = await validateWorkItem(root, 'WI-0099', undefined, packageRoot);
      for (const [index, example] of examples.entries()) {
        const finding = report.references.find((reference) => reference.path === `$.task.intent.examples[${index}].ref`);
        expect(finding, example).toBeDefined();
        expect(finding?.value).toBe(example);
        expect(finding?.syntaxValid, `${example}: ${finding?.reason}`).toBe(true);
        expect(finding?.category, example).not.toBe('syntax');
        if (locallyResolvable.includes(example)) expect(finding?.resolved, `${example}: ${finding?.reason}`).toBe(true);
      }
    } finally {
      await removeFixtureRepository(root);
    }
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-REFERENCE-RESOLUTION
  it('resolves task results to recorded results and reports results that are pending or missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-result-resolution-'));
    temporaryDirectories.push(root);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await writeResolutionWorkItem(root, 'WI-0099', [
      { orderKey: '10000000', taskType: 'implementation', status: 'planned' },
      { orderKey: '20000000', taskType: 'implementation', status: 'implemented' },
      { orderKey: '30000000', taskType: 'implementation', status: 'active', result: null as unknown as Record<string, unknown> },
      { orderKey: '40000000', taskType: 'implementation', status: 'complete', result: { status: 'implemented', implementation: { summary: 'Recorded.' } } },
    ]);
    const schemaRoot = process.cwd();

    const planned = await resolveReference(root, schemaRoot, 'WI-0099-10000000#result/R-001');
    expect(planned.valid).toBe(false);
    expect(isPendingResolution(planned)).toBe(true);
    expect(planned.findings[0]).toContain('Pending target: task WI-0099-10000000 is planned');

    const required = await resolveReference(root, schemaRoot, 'WI-0099-20000000#result/R-001');
    expect(required.valid).toBe(false);
    expect(isPendingResolution(required)).toBe(false);
    expect(required.findings[0]).toContain('task WI-0099-20000000 is implemented, which requires a recorded result');

    const nullResult = await resolveReference(root, schemaRoot, 'WI-0099-30000000#result/R-001');
    expect(nullResult.valid).toBe(false);
    expect(isPendingResolution(nullResult)).toBe(true);

    const recorded = await resolveReference(root, schemaRoot, 'WI-0099-40000000#result/R-001');
    expect(recorded.valid, recorded.findings.join('\n')).toBe(true);
    expect(recorded.resolution?.data).toEqual({ status: 'implemented', implementation: { summary: 'Recorded.' } });

    const missingTask = await resolveReference(root, schemaRoot, 'WI-0099-90000000#result/R-001');
    expect(missingTask.valid).toBe(false);
    expect(missingTask.findings[0]).toContain('Task document not found');

    const missingProperty = await resolveReference(root, schemaRoot, 'WI-0099-40000000#result/outcomes/O-404');
    expect(missingProperty.valid).toBe(false);
    expect(missingProperty.findings[0]).toContain('Selector not found');
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-REFERENCE-RESOLUTION
  it('resolves test-case references only to their test-strategy definitions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-test-case-resolution-'));
    temporaryDirectories.push(root);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const definedId = 'WI-0099-05000000_TC-DEFINED';
    const definition = { id: definedId, title: 'Defined case' };
    const consumerIntent = { objectives: [{ id: 'WI-0099-10000000_OBJ-001', testCaseRefs: [`#test-case/${definedId}`, '#test-case/WI-0099-05000000_TC-MISSING'] }] };
    await writeResolutionWorkItem(root, 'WI-0099', [
      { orderKey: '05000000', taskType: 'test-strategy', status: 'complete', result: { status: 'defined', testCases: [definition] } },
      { orderKey: '10000000', taskType: 'implementation', status: 'planned', intent: consumerIntent },
    ]);
    await writeResolutionWorkItem(root, 'WI-0098', [
      { orderKey: '05000000', taskType: 'test-strategy', status: 'planned' },
      { orderKey: '10000000', taskType: 'implementation', status: 'planned', intent: { objectives: [{ id: 'WI-0098-10000000_OBJ-001', testCaseRefs: ['#test-case/WI-0098-05000000_TC-FUTURE'] }] } },
    ]);
    await writeResolutionWorkItem(root, 'WI-0097', [
      { orderKey: '10000000', taskType: 'implementation', status: 'planned', intent: { objectives: [{ id: 'WI-0097-10000000_OBJ-001', testCaseRefs: ['#test-case/WI-0097-05000000_TC-NONE'] }] } },
    ]);
    await writeResolutionWorkItem(root, 'WI-0096', [
      { orderKey: '05000000', taskType: 'test-strategy', status: 'complete', result: { status: 'defined', testCases: [{ id: 'WI-0096-05000000_TC-TWICE' }] } },
      { orderKey: '06000000', taskType: 'test-strategy', status: 'complete', result: { status: 'defined', testCases: [{ id: 'WI-0096-05000000_TC-TWICE' }] } },
    ]);
    const schemaRoot = process.cwd();
    const consumer = await resolutionContext(root, 'WI-0099', 'WI-0099-10000000');

    for (const ref of [`#test-case/${definedId}`, `WI-0099-10000000#test-case/${definedId}`]) {
      const resolved = await resolveReference(root, schemaRoot, ref, 1, consumer);
      expect(resolved.valid, `${ref}: ${resolved.findings.join(' ')}`).toBe(true);
      expect(resolved.resolution?.data).toEqual(definition);
      expect(resolved.resolution?.repositoryPath).toBe('.docs/work-items/WI-0099/steps/WI-0099-05000000-test-strategy.yaml');
    }

    const undefinedCase = await resolveReference(root, schemaRoot, '#test-case/WI-0099-05000000_TC-MISSING', 1, consumer);
    expect(undefinedCase.valid).toBe(false);
    expect(isPendingResolution(undefinedCase)).toBe(false);
    expect(undefinedCase.findings[0]).toContain('Test case definition not found in the test-strategy tasks of WI-0099');

    const future = await resolveReference(root, schemaRoot, '#test-case/WI-0098-05000000_TC-FUTURE', 1, await resolutionContext(root, 'WI-0098', 'WI-0098-10000000'));
    expect(isPendingResolution(future)).toBe(true);
    expect(future.findings[0]).toContain('test-strategy task WI-0098-05000000 (planned) has not recorded its test cases yet');

    const noStrategy = await resolveReference(root, schemaRoot, '#test-case/WI-0097-05000000_TC-NONE', 1, await resolutionContext(root, 'WI-0097', 'WI-0097-10000000'));
    expect(noStrategy.valid).toBe(false);
    expect(isPendingResolution(noStrategy)).toBe(false);
    expect(noStrategy.findings[0]).toContain('WI-0097 has no test-strategy task');

    const duplicate = await resolveReference(root, schemaRoot, 'WI-0096-05000000#test-case/WI-0096-05000000_TC-TWICE');
    expect(duplicate.valid).toBe(false);
    expect(duplicate.findings[0]).toContain('defined more than once');

    const withoutContext = await resolveReference(root, schemaRoot, `#test-case/${definedId}`);
    expect(withoutContext.valid).toBe(false);
    expect(withoutContext.findings[0]).toContain('require an explicit current-task context');

    const malformed = await resolveReference(root, schemaRoot, '#test-case/');
    expect(malformed.valid).toBe(false);
    expect(malformed.resolution).toBeNull();
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-PENDING-TARGETS
  it('reports pending references in work-item validation without failing it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-pending-references-'));
    temporaryDirectories.push(root);
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    await writeResolutionWorkItem(root, 'WI-0099', [
      { orderKey: '10000000', taskType: 'implementation', status: 'planned' },
      { orderKey: '11000000', taskType: 'review', status: 'planned', intent: { target: { result: { ref: 'WI-0099-10000000#result/R-001' } } } },
      { orderKey: '20000000', taskType: 'implementation', status: 'implemented' },
      { orderKey: '21000000', taskType: 'review', status: 'planned', intent: { target: { result: { ref: 'WI-0099-20000000#result/R-001' } } } },
    ]);

    const report = await validateWorkItem(root, 'WI-0099', undefined, process.cwd());
    const pending = report.references.find((reference) => reference.value === 'WI-0099-10000000#result/R-001');
    const missing = report.references.find((reference) => reference.value === 'WI-0099-20000000#result/R-001');
    expect(pending).toEqual(expect.objectContaining({ category: 'pending', syntaxValid: true, resolved: false }));
    expect(missing).toEqual(expect.objectContaining({ category: 'target', syntaxValid: true, resolved: false }));
    expect(report.pendingReferenceCount).toBe(1);
    expect(report.unresolvedReferenceCount).toBe(1);
    expect(report.findings.some((finding) => finding.includes('WI-0099-10000000#result/R-001') || finding.includes('Pending target'))).toBe(false);
    expect(report.findings.some((finding) => finding.includes('requires a recorded result'))).toBe(true);
    await expect(validateAgainstSchema(WORK_ITEM_VALIDATION_RESPONSE_SCHEMA, report)).resolves.toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0013-05000000_TC-VALIDATE-OBJECT-FINDINGS
  it('continues reference validation after schema failure and preserves remediation context', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-validation-continuation-'));
    temporaryDirectories.push(root);
    const workItem = join(root, '.docs', 'work-items', 'WI-0099');
    await mkdir(join(workItem, 'steps'), { recursive: true });
    await writeFile(join(workItem, 'work-item.json'), JSON.stringify({ workItemId: 'WI-0099', status: 'planned', title: 'Invalid fixture', objective: 'fixture', references: { required: ['#not-a-reference'] }, stepsPath: '.docs/work-items/WI-0099/steps/' }));
    await writeFile(join(workItem, 'steps', 'WI-0099-10000000.yaml'), 'not: a valid task envelope\n');
    await execFileAsync('git', ['-C', root, 'init', '--quiet']);
    const before = await readFile(join(workItem, 'work-item.json'), 'utf8');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await expect(main(['work-item', 'validate', '--work-item', 'WI-0099', '--json'])).resolves.toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
    const report = JSON.parse(output.join('\n')) as { valid: boolean; invalidObjectCount: number; references: Array<{ category: string; value: string; remediation: string }>; findings: string[] };
    expect(report.valid).toBe(false);
    expect(report.invalidObjectCount).toBeGreaterThan(0);
    expect(report.findings.length).toBeGreaterThan(0);
    expect(report.references.some((reference) => reference.value === '#not-a-reference')).toBe(true);
    expect(report.references.every((reference) => reference.remediation.length > 0)).toBe(true);
    expect(await readFile(join(workItem, 'work-item.json'), 'utf8')).toBe(before);
  });

  it('rejects non-canonical task validation identifiers', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    await expect(main(['task', 'validate', '--task', 'WI-0008|10000000'])).resolves.toBe(1);
    expect(errors.at(-1)).toBe('Invalid task identifier: WI-0008|10000000');
  });

  it('reports malformed work-item objects without mutating the fixture', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-validation-'));
    temporaryDirectories.push(root);
    const workItem = join(root, '.docs', 'work-items', 'WI-0098');
    await mkdir(join(workItem, 'steps'), { recursive: true });
    const workItemPath = join(workItem, 'work-item.json');
    await writeFile(workItemPath, JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/work-item/v2', workItemId: 'WI-0098', status: 'planned', title: 'Fixture', objective: 'Fixture', repository: { root, authority: 'local' }, context: { mergeTarget: { branch: 'main' }, branch: { name: 'main', created: false, rationale: 'fixture' } }, request: { source: 'test', text: 'fixture', sha256: 'fixture' }, scope: [], nonGoals: [], requirements: { items: [] }, stepsPath: '.docs/work-items/WI-0098/steps/' }));
    await writeFile(join(workItem, 'steps', 'WI-0098-10000000.yaml'), 'not: a valid task envelope\n');
    const before = await readFile(workItemPath, 'utf8');
    const report = await validateWorkItem(root, 'WI-0098');
    expect(report.valid).toBe(false);
    expect(report.invalidObjectCount).toBeGreaterThan(0);
    expect(await readFile(workItemPath, 'utf8')).toBe(before);
  });

  it('lists all work items without a selector in plain and JSON forms', async () => {
    await inReferenceFixture(async (root) => {
      const output: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
      const workItemPath = join(root, '.docs', 'work-items', 'WI-0001', 'work-item.json');
      const before = await readFile(workItemPath, 'utf8');

      await expect(main(['work-item', 'list'])).resolves.toBe(0);
      expect(output.join('\n')).toContain('Work items:');
      expect(output.join('\n')).toContain('WI-0001');
      output.length = 0;

      await expect(main(['work-item', 'list', '--json'])).resolves.toBe(0);
      const report = JSON.parse(output.join('\n')) as { schema: string; items: Array<{ workItemId: string }> };
      expect(report.schema).toBe('https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1');
      expect(report.items.map((item) => item.workItemId)).toContain('WI-0001');
      expect(await readFile(workItemPath, 'utf8')).toBe(before);
    });
  });

  it('lists request-only work items from their Markdown heading in plain and JSON forms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-request-only-heading-'));
    temporaryDirectories.push(root);
    const originalCwd = process.cwd();
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => output.push(values.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
    try {
      await execFileAsync('git', ['init', '--quiet', '--initial-branch=master', root]);
      await mkdir(join(root, '.docs', 'work-items', 'WI-0099'), { recursive: true });
      await writeFile(join(root, '.docs', 'work-items', 'WI-0099', 'work-item-request.md'), '# Request-only fixture title\n\nRequest body.\n');
      process.chdir(root);

      await expect(main(['work-item', 'list', '--work-item', 'WI-0099', '--json'])).resolves.toBe(0);
      const report = JSON.parse(output.join('\n')) as {
        schema: string;
        items: Array<{ workItemId: string; status: string; title: string; path: string }>;
        findings: string[];
      };
      expect(report).toEqual({
        schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-list/v1',
        items: [{
          workItemId: 'WI-0099',
          status: 'written',
          title: 'Request-only fixture title',
          path: '.docs/work-items/WI-0099/work-item-request.md',
        }],
        findings: [],
      });

      output.length = 0;
      await expect(main(['work-item', 'list', '--work-item', 'WI-0099'])).resolves.toBe(0);
      expect(output.join('\n')).toContain('WI-0099  written');
      expect(output.join('\n')).toContain('Request-only fixture title');
      expect(errors).toEqual([]);
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports request-only documents without a level-one heading', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-request-only-list-'));
    temporaryDirectories.push(root);
    const requestPath = join(root, '.docs', 'work-items', 'WI-0099', 'work-item-request.md');
    await mkdir(join(root, '.docs', 'work-items', 'WI-0099'), { recursive: true });
    await writeFile(requestPath, 'Request body without a title\n');

    const report = await discoverWorkItems(root);
    expect(report.items).toEqual([]);
    expect(report.findings).toEqual([`Invalid work-item request document: ${requestPath}`]);
    await rm(root, { recursive: true, force: true });
  });

  it('discovers fixture records and preserves their bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdlc-discovery-'));
    temporaryDirectories.push(root);
    const workItems = join(root, '.docs', 'work-items');
    const workItemDirectory = join(workItems, 'WI-0009');
    const stepsDirectory = join(workItemDirectory, 'steps');
    await mkdir(stepsDirectory, { recursive: true });
    const workItem = JSON.stringify({ workItemId: 'WI-0009', status: 'planned', title: 'Fixture', stepsPath: '.docs/work-items/WI-0009/steps/' });
    const workItemPath = join(workItemDirectory, 'work-item.json');
    await writeFile(workItemPath, workItem);
    await writeFile(join(stepsDirectory, 'WI-0009-10000000.yaml'), [
      'taskUid: WI-0009-10000000',
      'taskType: implementation',
      'processingStatus: unprocessed',
      'task:',
      '  status: planned',
      '',
    ].join('\n'));

    const before = await readFile(workItemPath, 'utf8');
    const report = await discoverWorkItems(root);
    const tasks = await discoverTasks(root, 'WI-0009');
    const after = await readFile(workItemPath, 'utf8');

    expect(report.items).toEqual([{ workItemId: 'WI-0009', status: 'planned', title: 'Fixture', path: '.docs/work-items/WI-0009/work-item.json' }]);
    expect(tasks.items[0]?.taskUid).toBe('WI-0009-10000000');
    expect(after).toBe(before);
  });

  it('reports malformed records and unknown work-item IDs without throwing from the CLI', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

    await expect(inReferenceFixture(() => main(['task', 'list', '--work-item', 'WI-9999']))).resolves.toBe(1);
    expect(errors).toEqual(['Work item not found: WI-9999']);

    const root = await mkdtemp(join(tmpdir(), 'sdlc-malformed-'));
    temporaryDirectories.push(root);
    await mkdir(join(root, '.docs', 'work-items', 'WI-0001'), { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', 'WI-0001', 'work-item.json'), '{');
    const report = await discoverWorkItems(root);
    expect(report.items).toEqual([]);
    expect(report.findings[0]).toContain('in JSON at position');
    expect(() => { throw new DiscoveryError('stable error vocabulary'); }).toThrow('stable error vocabulary');
  });
});
