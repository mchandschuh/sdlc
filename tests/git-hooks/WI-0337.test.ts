/**
 * Tests of WI-0337: the pre-commit hook gives, for a staged work item, the result of `work-item validate` over the same
 * records, also over a read-only schema registry. The hook repository (FIX-HOOK-REPOSITORY) has the hooks installed and the
 * real CLI built from this checkout, and its index holds no schemas path: the schemas are a working-tree copy that is
 * ignored. The validation child receives SDLC_CONFIG and SDLC_SCHEMA_VALIDATE from the commit's environment, which name a temporary
 * read-only copy of this checkout's schemas (FIX-READ-ONLY-REGISTRY) and an executable that runs the bundled validator, so that
 * the validation copies the registry, as a validator other than the bundled one does. No test reads this repository's own `.docs` data, the user's HOME
 * or the sdlc home.
 */
import { execFile, spawn } from 'node:child_process';
import { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/main.js';

const execFileAsync = promisify(execFile);
const TIME_LIMIT_MS = 300_000;
const CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';
const temporaryPaths: string[] = [];

afterEach(async () => {
  for (const path of temporaryPaths.splice(0)) {
    await makeWritable(path).catch(() => undefined);
    await rm(path, { recursive: true, force: true });
  }
});

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout.trim();
}

async function runProcess(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run main() in process with captured console output. */
async function run(args: readonly string[]): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  try {
    return { code: await main(args), stdout, stderr };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

/** Run main() with the given environment variables set, restoring every one of them afterwards. */
async function runWithEnvironment(environment: Readonly<Record<string, string>>, args: readonly string[]): Promise<RunResult> {
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    return await run(args);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Makes every entry below `path`, and `path` itself, owner-writable, so that the tree can be removed. */
async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await chmod(path, 0o755);
    for (const name of await readdir(path)) await makeWritable(join(path, name));
  } else if (info.isFile()) {
    await chmod(path, 0o644);
  }
}

/** Removes write permission from every entry below `path`, and from `path` itself. */
async function makeReadOnly(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await makeReadOnly(join(path, name));
    await chmod(path, 0o555);
  } else if (info.isFile()) {
    await chmod(path, 0o444);
  }
}

/** The entries below `path`, and `path` itself, that the process can still write. */
async function writableEntries(path: string): Promise<string[]> {
  const found: string[] = [];
  if (await access(path, constants.W_OK).then(() => true, () => false)) found.push(path);
  if ((await lstat(path)).isDirectory()) {
    for (const name of await readdir(path)) found.push(...await writableEntries(join(path, name)));
  }
  return found;
}

/**
 * FIX-READ-ONLY-REGISTRY: a temporary registry root holding a copy of this checkout's schemas directory with every entry
 * made read-only, and a temporary configuration directory whose config.json names that root as schemaRegistryRoot. The
 * test fails first when the process can still write an entry of the copy. Returns the configuration directory.
 */
async function readOnlyRegistry(): Promise<string> {
  const registry = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-hook-registry-')));
  temporaryPaths.push(registry);
  await cp(join(process.cwd(), 'schemas'), join(registry, 'schemas'), { recursive: true });
  await makeReadOnly(registry);
  expect(await writableEntries(registry), 'every entry of the copied registry is read-only').toEqual([]);
  const configDirectory = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-hook-config-')));
  temporaryPaths.push(configDirectory);
  await writeFile(join(configDirectory, 'config.json'), `${JSON.stringify({ schema: CONFIG_SCHEMA, schemaRegistryRoot: registry }, null, 2)}\n`);
  // The validator of the commit is a named executable rather than the bundled one, so that the run takes the route that copies the registry.
  const validator = join(configDirectory, 'schema-validate');
  await writeFile(validator, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(process.cwd(), 'bin', 'schema-validate.js'))} "$@"\n`);
  await chmod(validator, 0o755);
  return configDirectory;
}

/** The request-only record of the planned work item `id`, with its repository root. */
function workItemRecord(root: string, id: string): Record<string, unknown> {
  const requestText = `# Request ${id}\n\nRequest body.`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId: id,
    status: 'planned',
    title: `Fixture ${id}`,
    objective: `Fixture objective of ${id}.`,
    repository: { root, authority: 'local' },
    context: {
      mergeTarget: { branch: 'master' },
      branch: { name: `${id}-fixture`, created: false, rationale: 'Fixture context branch.' },
    },
    request: { source: 'conversation', text: requestText, sha256: sha256(requestText) },
    scope: [{ name: 'fixture-scope', description: `Fixture scope of ${id}.`, reason: 'Fixture scope reason.' }],
    nonGoals: [{ name: 'fixture-non-goal', description: 'Fixture non-goal.', reason: 'Fixture non-goal reason.', forbiddenFileWrites: [], forbiddenFileReads: [] }],
    requirements: {
      items: [{
        id: `${id}_REQ_001`,
        name: 'fixture-requirement',
        description: `Fixture requirement of ${id}.`,
        reason: 'Fixture requirement reason.',
        acceptanceCriteria: [{ id: `${id}_REQ_001_AC_001`, description: `Fixture acceptance criterion of ${id}.` }],
      }],
    },
    stepsPath: `.docs/work-items/${id}/steps/`,
    versionSuggestion: { impact: 'revision', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' },
  };
}

/** A task envelope of the planned lifecycle status, with the result null as the planned status requires. */
function plannedEnvelope(id: string, orderKey: string, taskType: string, dependsOn: readonly string[], intent: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: id,
    taskUid: `${id}-${orderKey}`,
    orderKey,
    parentTaskUid: null,
    taskType,
    processingStatus: 'unprocessed',
    title: `Fixture ${taskType} task`,
    objective: `Fixture ${taskType} objective.`,
    references: { required: [], informational: [] },
    dependsOn: [...dependsOn],
    task: {
      status: 'planned',
      taskSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1`,
      intentSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1#/properties/intent`,
      resultSchema: `https://schemas.handschuh.dev/sdlc/task-${taskType}/v1#/properties/result`,
      intent,
      result: null,
    },
  };
}

function testStrategyIntent(id: string): Record<string, unknown> {
  return {
    summary: 'Fixture strategy.',
    inputs: [{ id: `${id}-10000000_INPUT-REQ-001`, kind: 'requirement', ref: `${id}#work-item.json#requirement/${id}_REQ_001`, purpose: 'Fixture.', required: true }],
    requirements: [{ id: 'REQ-001', kind: 'requirement', statement: 'Fixture requirement.', inputRefs: [`${id}-10000000_INPUT-REQ-001`], required: true }],
    invariants: [{ id: `${id}-10000000_INV-001`, statement: 'Fixture invariant.', inputRefs: [`${id}-10000000_INPUT-REQ-001`], required: true }],
    objectives: [{ id: `${id}-10000000_OBJ-001`, statement: 'Fixture objective.', inputRefs: [`${id}-10000000_INPUT-REQ-001`], requirementRefs: ['REQ-001'], invariantRefs: [`${id}-10000000_INV-001`] }],
    nonGoals: [],
  };
}

function implementationIntent(id: string): Record<string, unknown> {
  return {
    summary: 'Fixture implementation.',
    changeTypes: ['test-code'],
    changeIntent: 'bugfix',
    inputs: [{ id: `${id}-20000000_INPUT-REQ-001`, kind: 'requirement', ref: `${id}#work-item.json#requirement/${id}_REQ_001`, purpose: 'Fixture.', required: true }],
    objectives: [{ id: `${id}-20000000_OBJ-001`, statement: 'Fixture objective.', inputRefs: [`${id}-20000000_INPUT-REQ-001`], testCaseRefs: [] }],
    ownedPaths: ['src/fixture.ts'],
    nonGoals: ['Fixture non-goal.'],
    steps: ['Fixture step.'],
  };
}

function reviewIntent(id: string): Record<string, unknown> {
  return {
    summary: 'Fixture review.',
    reviewKind: 'code',
    target: { taskType: 'implementation', taskRef: `${id}-20000000`, result: { ref: `${id}-20000000#result/implementation`, sha256: null } },
    gateId: 'implementation-result',
    policyRef: { ref: 'repository-local-review-policy', sha256: null },
    criteria: [{ id: 'CRIT-001', statement: 'Fixture criterion.', purpose: 'Fixture purpose.', required: true, evidenceRefs: [] }],
    evidenceRequirements: [],
    nonGoals: [{ id: 'NON-001', statement: 'Fixture non-goal.' }],
    context: [],
  };
}

/**
 * Writes the planned records of work item `id` into `root`: a work-item.json and three planned task records. With `breakImplementation`
 * the planned implementation record carries one property the task envelope schema does not declare.
 */
async function writePlannedWorkItem(root: string, id: string, breakImplementation = false): Promise<void> {
  const directory = join(root, '.docs', 'work-items', id);
  const steps = join(directory, 'steps');
  await mkdir(steps, { recursive: true });
  await writeFile(join(directory, 'work-item.json'), `${JSON.stringify(workItemRecord(root, id), null, 2)}\n`);
  const implementation = plannedEnvelope(id, '20000000', 'implementation', [`${id}-10000000`], implementationIntent(id));
  if (breakImplementation) implementation.notDeclaredBySchema = true;
  await writeFile(join(steps, `${id}-10000000-test-strategy.yaml`), YAML.stringify(plannedEnvelope(id, '10000000', 'test-strategy', [], testStrategyIntent(id))));
  await writeFile(join(steps, `${id}-20000000-implementation.yaml`), YAML.stringify(implementation));
  await writeFile(join(steps, `${id}-30000000-review.yaml`), YAML.stringify(plannedEnvelope(id, '30000000', 'review', [`${id}-20000000`], reviewIntent(id))));
}

interface HookRepository {
  readonly root: string;
  readonly home: string;
  readonly sdlcHome: string;
}

/**
 * FIX-HOOK-REPOSITORY: a temporary repository on master with the installed hooks and the real CLI built from this checkout
 * beside the hook dispatcher. Its schemas are a working-tree copy that a `.gitignore` rule keeps out of the index, so the
 * commits hold no schemas path.
 */
async function hookRepository(): Promise<HookRepository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0337-hook-')));
  temporaryPaths.push(root);
  const home = join(root, 'home');
  const sdlcHome = join(root, 'sdlc-home');
  await mkdir(sdlcHome);
  await mkdir(join(root, 'bin'), { recursive: true });
  await cp(join(process.cwd(), 'bin/cli.js'), join(root, 'bin/cli.js'));
  await chmod(join(root, 'bin/cli.js'), 0o755);
  await cp(join(process.cwd(), 'dist'), join(root, 'dist'), { recursive: true });
  await cp(join(process.cwd(), 'schemas'), join(root, 'schemas'), { recursive: true });
  await cp(join(process.cwd(), 'package.json'), join(root, 'package.json'));
  await mkdir(join(root, '.claude/scripts'), { recursive: true });
  await cp(join(process.cwd(), '.claude/scripts/sdlc-configuration.mjs'), join(root, '.claude/scripts/sdlc-configuration.mjs'));
  await cp(join(process.cwd(), 'config'), join(root, 'config'), { recursive: true });
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\nschemas/\n');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/install.mjs'), await readFile(join(process.cwd(), 'scripts/install.mjs')));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(join(process.cwd(), 'scripts/git_hooks.mjs')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'wi-0337-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'wi-0337 tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
  await git(root, ['add', '--', '.gitignore', 'bin', 'dist', 'package.json', '.claude', 'config', 'scripts']);
  await git(root, ['commit', '--quiet', '-m', 'baseline']);
  return { root, home, sdlcHome };
}

/**
 * Stages the planned records of `id` and runs the two checks the test compares: the commit with the hooks, under the
 * read-only registry in its environment, and `work-item validate` over the same records, run after staging.
 */
async function commitWorkItem(repository: HookRepository, configDirectory: string, id: string, breakImplementation: boolean): Promise<{ commit: { code: number | null; output: string }; report: { valid: boolean; objects: { path: string; findings: string[]; valid: boolean }[] }; reportText: string }> {
  await writePlannedWorkItem(repository.root, id, breakImplementation);
  await git(repository.root, ['add', '--', `.docs/work-items/${id}`]);
  const validated = await runWithEnvironment({ SDLC_CONFIG: configDirectory, SDLC_HOME: repository.sdlcHome, SDLC_SCHEMA_VALIDATE: join(configDirectory, 'schema-validate') }, ['work-item', 'validate', '--work-item', id, '--repository-root', repository.root, '--json']);
  const reportText = [...validated.stdout, ...validated.stderr].join('\n');
  const report = validated.stdout.length === 1 ? JSON.parse(validated.stdout.join('\n')) as { valid: boolean; objects: { path: string; findings: string[]; valid: boolean }[] } : { valid: false, objects: [] };
  const commit = await runProcess('git', ['-C', repository.root, 'commit', '--quiet', '-m', `${id}: docs(planning): add the planned records`], {
    cwd: repository.root,
    env: { ...process.env, HOME: repository.home, SDLC_CONFIG: configDirectory, SDLC_HOME: repository.sdlcHome, SDLC_SCHEMA_VALIDATE: join(configDirectory, 'schema-validate') },
  });
  return { commit, report, reportText };
}

describe('pre-commit and work-item validation over a read-only registry (WI-0337)', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0337-10000000_TC-HOOK-READ-ONLY-REGISTRY
  it('WI-0337-10000000_TC-HOOK-READ-ONLY-REGISTRY accepts a commit that adds a valid planned work item and refuses one whose planned record breaks its schema, over a read-only registry', async () => {
    const configDirectory = await readOnlyRegistry();
    const repository = await hookRepository();

    const valid = await commitWorkItem(repository, configDirectory, 'WI-0101', false);
    expect(valid.report.valid, valid.reportText).toBe(true);
    expect(valid.commit.code, valid.commit.output).toBe(0);
    expect(valid.commit.output, 'no EACCES in the hook output').not.toContain('EACCES');
    expect(await git(repository.root, ['ls-tree', '--name-only', 'HEAD', '.docs/work-items/WI-0101/work-item.json'])).toBe('.docs/work-items/WI-0101/work-item.json');

    const broken = await commitWorkItem(repository, configDirectory, 'WI-0102', true);
    expect(broken.report.valid, broken.reportText).toBe(false);
    expect(broken.commit.code, broken.commit.output).not.toBe(0);
    expect(broken.commit.output, 'no EACCES in the hook output').not.toContain('EACCES');
    const findings = broken.report.objects.filter((object) => !object.valid).flatMap((object) => object.findings);
    expect(findings.length, 'the report has findings').toBeGreaterThan(0);
    // A finding names the validation directory of its run, which differs between the two runs: the name is normalized.
    const normalized = (text: string): string => text.replace(/sdlc-work-item-validation-[A-Za-z0-9]+/gu, 'sdlc-work-item-validation-<run>');
    expect(normalized(broken.commit.output), 'the refused commit prints the findings of the report').toContain(normalized(findings[0] ?? ''));
    expect(await git(repository.root, ['ls-tree', '--name-only', 'HEAD', '.docs/work-items/WI-0102/work-item.json']), 'nothing of the refused work item is committed').toBe('');
  });
});
