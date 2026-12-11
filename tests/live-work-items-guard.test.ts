import { execFile, spawnSync } from 'node:child_process';
import fs, { existsSync, readFileSync, statSync } from 'node:fs';
import { access, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverReferenceSchemas } from '../src/core/reference.js';
import { resolveReference } from '../src/core/reference-resolution.js';
import { drainLiveWorkItemAccesses, guardedRepositoryRoot, LiveWorkItemAccessError, liveWorkItemsDirectory } from './support/live-work-items-guard.js';
import { acceptanceCriterionId, createWorkItemFixtureRepository, removeFixtureRepository, requirementId, type FixtureWorkItem } from './support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const root = guardedRepositoryRoot;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

/** Run an operation the guard must refuse; returns the guard error. */
async function refused(operation: () => unknown): Promise<LiveWorkItemAccessError> {
  try {
    await operation();
  } catch (error) {
    expect(error).toBeInstanceOf(LiveWorkItemAccessError);
    return error as LiveWorkItemAccessError;
  }
  throw new Error('The guard did not refuse the operation.');
}

async function testSources(): Promise<Array<{ path: string; text: string }>> {
  const sources: Array<{ path: string; text: string }> = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith('.ts')) sources.push({ path: relative(root, path), text: await readFile(path, 'utf8') });
    }
  };
  await visit(join(root, 'tests'));
  return sources.sort((left, right) => left.path.localeCompare(right.path));
}

/** The guard module and this file build live paths only to prove the guard refuses them. */
const GUARD_FILES = ['tests/live-work-items-guard.test.ts', 'tests/support/live-work-items-guard.ts'];

interface InventoryTest {
  readonly file: string;
  readonly title: string;
  /** Number of executions (it.each cases); 1 for a plain test. */
  readonly executions?: number;
  /** The it.each parameter source text that must stay unchanged. */
  readonly parameters?: string;
  readonly marker?: string;
}

const CLI = 'tests/cli.test.ts';
const DEPENDENCIES = 'tests/work-item-dependencies.test.ts';
const dependencyCase = (name: string, title: string): InventoryTest => ({ file: DEPENDENCIES, title: `WI-0055-10000000_TC-${name} ${title}`, marker: `WI-0055-10000000_TC-${name}` });

/** The closed WI-0056 inventory: every test that used the repository's own work-item data (38 definitions, 43 executions; WI-0050 removed three collection-list tests). */
const INVENTORY: readonly InventoryTest[] = [
  // A: in-process commands that ran against the live checkout.
  { file: CLI, title: 'validates bare identity reference %s', executions: 4, parameters: "['WI-0001', 'https://schemas.handschuh.dev/sdlc/work-item-id/v1']" },
  { file: CLI, title: 'returns global resource identity and repository path for canonical task-owned identifiers' },
  { file: CLI, title: 'resolves bare work-item and task references to absolute documents and data' },
  { file: CLI, title: 'resolves a bare requirement identifier from authoritative work-item.json data' },
  { file: CLI, title: 'resolves a bare acceptance-criterion identifier from authoritative work-item.json data' },
  { file: CLI, title: 'resolves a bare requirement identifier from a nested repository CWD' },
  { file: CLI, title: 'resolves work-item-local and task-qualified selectors and reports unsupported scopes' },
  { file: CLI, title: 'resolves explicit task-local intent/result JSON paths and rejects unrooted local paths' },
  { file: CLI, title: 'accepts canonical hyphen task identifiers and rejects pipe-separated task references' },
  { file: CLI, title: 'returns one stable stat envelope for tracked text, JSON, and YAML files' },
  { file: CLI, title: 'returns object identity and schema metadata for task envelopes' },
  { file: CLI, title: 'lists work items from the repository in deterministic order' },
  { file: CLI, title: 'lists selected work-item tasks from its declared steps path' },
  { file: CLI, title: 'lists all work items without a selector in plain and JSON forms' },
  { file: CLI, title: 'reports malformed records and unknown work-item IDs without throwing from the CLI' },
  // B: direct reads of the live corpus.
  { file: CLI, title: 'confirms work-item.json is the authoritative requirement declaration source' },
  { file: CLI, title: 'audits every persisted task status against its selected task contract' },
  { file: CLI, title: 'documents the WI-0038 CLI response schema family and Phase 2 boundaries' },
  // C: schema examples resolved against the live checkout.
  { file: CLI, title: 'validates every root example from every marked reference schema', marker: 'WI-0013-05000000_TC-VALIDATE-DYNAMIC-REFERENCES' },
  { file: CLI, title: 'validates every example from every schema-registered reference type dynamically', marker: 'WI-0013-05000000_TC-VALIDATE-DYNAMIC-REFERENCES' },
  { file: CLI, title: 'exercises every marked reference schema example through complete work-item validation', marker: 'WI-0013-05000000_TC-VALIDATE-DYNAMIC-REFERENCES' },
  // D: copies of live work items.
  { file: CLI, title: 'validates every object in a complete work item', marker: 'WI-0013-05000000_TC-VALIDATE-COMPLETE-OBJECTS' },
  { file: CLI, title: 'validates one canonical task and reports structured reference metrics' },
  { file: CLI, title: 'allows %s task lifecycle records with %s results', executions: 3, parameters: "['planned', 'omitted'],\n    ['active', 'null'],\n    ['blocked', 'partial']," },
  { file: CLI, title: 'requires complete task results for milestone lifecycle statuses' },
  { file: CLI, title: 'preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses' },
  { file: 'tests/git-hooks.test.ts', title: 'exercises work-item start and task-processing branch enforcement through installed hooks' },
  { file: DEPENDENCIES, title: 'validates the dependency fixture baseline without findings' },
  dependencyCase('EXISTING-RECORDS-UNCHANGED', 'keeps a record without dependsOn valid with no dependency output'),
  dependencyCase('VALID-DECLARATIONS', 'accepts empty and populated dependsOn declarations'),
  dependencyCase('SCHEMA-REJECTIONS', 'rejects malformed dependsOn declarations at the dependsOn location'),
  dependencyCase('RESOLVED-REFERENCES', 'reports each dependency as a resolved work-item definition reference'),
  dependencyCase('UNRESOLVED-TARGETS', 'rejects dependencies on missing and request-only work items'),
  dependencyCase('SELF-DEPENDENCY', 'rejects a work item that depends on itself'),
  dependencyCase('DIRECT-CYCLES', 'reports two-item and three-item cycles with their paths'),
  dependencyCase('REACHABLE-CYCLE', 'reports a reachable cycle that excludes the validated work item'),
  dependencyCase('ACYCLIC-GRAPHS', 'accepts diamond and chain graphs and reports an unreadable shared dependency once'),
  dependencyCase('OUTPUT-SCHEMA', 'keeps validation reports conformant with sdlc-work-item-validation/v2'),
];
const INVENTORY_FILES = [...new Set(INVENTORY.map((test) => test.file))];

/** The schema examples that resolve in the C3 fixture of tests/cli.test.ts, and the work items that define them. */
const RESOLVABLE_EXAMPLES = [
  requirementId('WI-0001', 1),
  'WI-0002',
  acceptanceCriterionId('WI-0002', 1, 1),
  'WI-0003',
  'WI-0003-10000000',
  requirementId('WI-0023', 5),
  acceptanceCriterionId('WI-0025', 4, 2),
].sort();
const RESOLVABLE_EXAMPLE_WORK_ITEMS: readonly FixtureWorkItem[] = [
  { id: 'WI-0001' },
  { id: 'WI-0002' },
  { id: 'WI-0003', tasks: [{ orderKey: '10000000', taskType: 'implementation' }] },
  { id: 'WI-0023', requirements: 5 },
  { id: 'WI-0025', requirements: 4, acceptanceCriteriaPerRequirement: 2 },
];

async function resolvableExamples(workItems: readonly FixtureWorkItem[]): Promise<string[]> {
  const examples = [...new Set((await discoverReferenceSchemas(root)).flatMap((schema) => schema.examples))];
  const repository = await createWorkItemFixtureRepository({ prefix: 'sdlc-guard-schema-examples-', workItems });
  try {
    const resolved: string[] = [];
    for (const example of examples) {
      const resolution = await resolveReference(repository, root, example);
      if (resolution.valid && resolution.resolution) resolved.push(example);
    }
    return resolved.sort();
  } finally {
    await removeFixtureRepository(repository);
  }
}

describe('live work-item data guard', () => {
  // SDLC-TEST-CASE: WI-0056-10000000_TC-GUARD-REGISTRATION
  it('WI-0056-10000000_TC-GUARD-REGISTRATION registers the guard for every test file with a module-relative root', async () => {
    const config = await readFile(join(root, 'vitest.config.ts'), 'utf8');
    expect(config).toMatch(/setupFiles:\s*\[[^\]]*'tests\/support\/live-work-items-guard\.ts'[^\]]*\]/u);
    for (const override of ['include', 'dir', 'root']) expect(config, override).not.toMatch(new RegExp(`\\b${override}\\s*:`, 'u'));
    // WI-0107: the one exclude list allowed is vitest's default list extended by the agents' scratch directories.
    expect(config.match(/\bexclude\s*:/gu), 'exclude').toHaveLength(1);
    const { configDefaults } = await import('vitest/config');
    const { pathToFileURL } = await import('node:url');
    const loaded = (await import(pathToFileURL(join(root, 'vitest.config.ts')).href)) as { default: { test?: { exclude?: unknown } } };
    expect(loaded.default.test?.exclude, 'exclude').toEqual([...configDefaults.exclude, '.claude/.scratch/**']);

    const guard = await readFile(join(root, 'tests/support/live-work-items-guard.ts'), 'utf8');
    expect(guard).toContain('import.meta.url');
    expect(guard).not.toMatch(/guardedRepositoryRoot\s*=[^\n]*process\.cwd\(\)/u);
    const originalCwd = process.cwd();
    const elsewhere = await temporaryDirectory('sdlc-guard-cwd-');
    try {
      process.chdir(elsewhere);
      expect(guardedRepositoryRoot).toBe(await realpath(originalCwd));
      expect(liveWorkItemsDirectory).toBe(join(guardedRepositoryRoot, '.docs', 'work-items'));
      // The guard still refuses the live directory after the working directory moved.
      await refused(() => readdir(liveWorkItemsDirectory));
    } finally {
      process.chdir(originalCwd);
    }
    expect(drainLiveWorkItemAccesses()).toEqual([{ operation: 'readdir', path: liveWorkItemsDirectory }]);
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-GUARD-FS-ACCESS
  it('WI-0056-10000000_TC-GUARD-FS-ACCESS refuses and records every fs form aimed at the live work items', async () => {
    drainLiveWorkItemAccesses();
    const missing = join(liveWorkItemsDirectory, 'WI-0000', 'work-item.json');
    const nested = join(liveWorkItemsDirectory, 'WI-0000', 'steps');
    const scratch = await temporaryDirectory('sdlc-guard-fs-');
    const copiedDirectory = join(scratch, 'copied-directory');
    const copiedFile = join(scratch, 'copied-file.json');

    await refused(() => readFile(missing, 'utf8'));
    await refused(() => readdir(liveWorkItemsDirectory));
    await refused(() => statSync(nested));
    await refused(() => new Promise((resolvePromise, reject) => fs.stat(nested, (error, value) => (error ? reject(error) : resolvePromise(value)))));
    await refused(() => existsSync(missing));
    await refused(() => access(join(root, 'schemas', '..', '.docs', 'work-items')));
    await refused(() => cp(liveWorkItemsDirectory, copiedDirectory, { recursive: true }));
    await refused(() => copyFile(missing, copiedFile));

    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      await refused(() => readFile(join('.docs', 'work-items', 'WI-0000', 'work-item.json'), 'utf8'));
    } finally {
      process.chdir(originalCwd);
    }

    const link = join(scratch, 'link');
    await symlink(liveWorkItemsDirectory, link, 'dir');
    await refused(() => readdir(link));
    await refused(() => readFileSync(join(link, 'WI-0000', 'work-item.json'), 'utf8'));

    expect(drainLiveWorkItemAccesses()).toEqual([
      { operation: 'readFile', path: missing },
      { operation: 'readdir', path: liveWorkItemsDirectory },
      { operation: 'statSync', path: nested },
      { operation: 'stat', path: nested },
      { operation: 'existsSync', path: missing },
      { operation: 'access', path: liveWorkItemsDirectory },
      { operation: 'cp', path: liveWorkItemsDirectory },
      { operation: 'copyFile', path: missing },
      { operation: 'readFile', path: missing },
      { operation: 'readdir', path: liveWorkItemsDirectory },
      { operation: 'readFileSync', path: missing },
    ]);
    // Refused before touching the file system: neither copy destination was written.
    await expect(stat(copiedDirectory)).rejects.toThrow();
    await expect(stat(copiedFile)).rejects.toThrow();
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-GUARD-CHILD-PROCESS
  it('WI-0056-10000000_TC-GUARD-CHILD-PROCESS refuses child processes aimed at the live work items before they start', async () => {
    drainLiveWorkItemAccesses();
    const listed = await refused(() => execFileAsync('git', ['-C', root, 'ls-files', '--', join('.docs', 'work-items')], { encoding: 'utf8' }));
    const status = await refused(() => spawnSync('git', ['status'], { cwd: liveWorkItemsDirectory, encoding: 'utf8' }));
    const cli = await refused(() => execFile(process.execPath, [join(root, 'bin/cli.js'), 'work-item', 'list'], { cwd: root }, () => undefined));

    const records = drainLiveWorkItemAccesses();
    expect(records).toEqual([listed.access, status.access, cli.access]);
    expect(records.map((record) => record.operation)).toEqual([
      `execFile git -C ${root} ls-files -- ${join('.docs', 'work-items')}`,
      'spawnSync git status',
      `execFile ${process.execPath} ${join(root, 'bin/cli.js')} work-item list`,
    ]);
    expect(records.map((record) => record.path)).toEqual([liveWorkItemsDirectory, liveWorkItemsDirectory, liveWorkItemsDirectory]);
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-GUARD-NO-FALSE-POSITIVES
  it('WI-0056-10000000_TC-GUARD-NO-FALSE-POSITIVES leaves fixture, schema, and repository-resolution access untouched', async () => {
    drainLiveWorkItemAccesses();
    const repository = await createWorkItemFixtureRepository({ prefix: 'sdlc-guard-allowed-', workItems: [{ id: 'WI-0001' }] });
    temporaryDirectories.push(repository);
    const fixtureWorkItems = join(repository, '.docs', 'work-items');
    const originalCwd = process.cwd();
    try {
      process.chdir(repository);
      expect(JSON.parse(await readFile(join('.docs', 'work-items', 'WI-0001', 'work-item.json'), 'utf8'))).toEqual(expect.objectContaining({ workItemId: 'WI-0001' }));
      expect(await readdir(fixtureWorkItems)).toEqual(['WI-0001']);
      expect(statSync(join(fixtureWorkItems, 'WI-0001')).isDirectory()).toBe(true);
      expect(existsSync(join(fixtureWorkItems, 'WI-0001', 'work-item.json'))).toBe(true);
      await cp(fixtureWorkItems, join(repository, 'copy'), { recursive: true });
      expect(await readdir(join(repository, 'copy'))).toEqual(['WI-0001']);
      expect(spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repository, encoding: 'utf8' }).stdout.trim()).toBe(repository);
    } finally {
      process.chdir(originalCwd);
    }

    expect(JSON.parse(await readFile(join(root, 'schemas/work-item/v3/work-item.schema.json'), 'utf8'))).toEqual(expect.objectContaining({ $id: 'https://schemas.handschuh.dev/sdlc/work-item/v3' }));
    expect(await readFile(join(root, 'README.md'), 'utf8')).not.toBe('');
    expect(await readFile(join(root, '.docs/agentic-completeness-phases.md'), 'utf8')).not.toBe('');
    const topLevel = await execFileAsync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    expect(typeof topLevel.stdout).toBe('string');
    expect(typeof topLevel.stderr).toBe('string');
    expect(topLevel.stdout.trim()).toBe(root);

    expect(drainLiveWorkItemAccesses()).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-GUARD-FAILS-SUITE
  it('WI-0056-10000000_TC-GUARD-FAILS-SUITE fails a child vitest run for every way a test can read the live work items', async () => {
    const scratch = await temporaryDirectory('sdlc-guard-scratch-');
    await symlink(join(root, 'node_modules'), join(scratch, 'node_modules'), 'dir');
    const live = join(liveWorkItemsDirectory, 'WI-0001', 'work-item.json');
    const own = join(scratch, 'own.json');
    await writeFile(own, '{"own":true}\n');
    const header = "import { readFileSync } from 'node:fs';\nimport { readFile } from 'node:fs/promises';\nimport { expect, it } from 'vitest';\n";
    const scratchTests: Record<string, string> = {
      'awaited.test.ts': `${header}it('reads live data', async () => { await readFile(${JSON.stringify(live)}, 'utf8'); });\n`,
      'swallowed.test.ts': `${header}it('swallows the refusal', async () => { try { await readFile(${JSON.stringify(live)}, 'utf8'); } catch { /* swallowed */ } expect(true).toBe(true); });\n`,
      'module-load.test.ts': `${header}let loaded = false;\ntry { readFileSync(${JSON.stringify(live)}, 'utf8'); } catch { loaded = true; }\nit('read at module load', () => { expect(loaded).toBe(true); });\n`,
      'own-fixture.test.ts': `${header}it('reads its own fixture', async () => { expect(JSON.parse(await readFile(${JSON.stringify(own)}, 'utf8'))).toEqual({ own: true }); });\n`,
    };
    for (const [name, source] of Object.entries(scratchTests)) await writeFile(join(scratch, name), source);

    const run = async (names: readonly string[], options: readonly string[] = []): Promise<{ code: number; output: string }> => {
      const args = [join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', join(root, 'vitest.config.ts'), '--root', root, '--dir', scratch, ...options, ...names.map((name) => join(scratch, name))];
      return new Promise((resolvePromise) => {
        execFile(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }, (error, stdout, stderr) => {
          resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: `${stdout}\n${stderr}` });
        });
      });
    };
    // Two child runs instead of one per file: the three files that read the live work items share one run, whose JSON
    // report gives each file's own outcome; the own-fixture file keeps a run of its own, so its exit status covers every
    // error of that run, including one the report does not attribute to a file.
    const report = join(scratch, 'live-reads.json');
    const [liveReads, ownFixture] = await Promise.all([
      run(['awaited.test.ts', 'swallowed.test.ts', 'module-load.test.ts'], ['--reporter=default', '--reporter=json', `--outputFile.json=${report}`]),
      run(['own-fixture.test.ts']),
    ]);

    interface FileResult {
      readonly name: string;
      readonly status: string;
      readonly message: string;
      readonly assertionResults: ReadonlyArray<{ readonly fullName: string; readonly status: string; readonly failureMessages: readonly string[] }>;
    }
    let results: readonly FileResult[];
    try {
      results = (JSON.parse(await readFile(report, 'utf8')) as { testResults: FileResult[] }).testResults;
    } catch (error) {
      throw new Error(`The child run wrote no readable JSON report (${String(error)}):\n${liveReads.output}`);
    }
    /** One file's outcome in the shared run, with the output attributed to it: its path, its own error, and each of its failed tests. */
    const outcome = (name: string): { status: string; output: string } => {
      const file = results.find((result) => result.name === join(scratch, name));
      if (file === undefined) throw new Error(`The child run reported no result for ${name}:\n${liveReads.output}`);
      const failed = file.assertionResults.filter((test) => test.status === 'failed').flatMap((test) => [test.fullName, ...test.failureMessages]);
      return { status: file.status, output: [file.name, file.message, ...failed].join('\n') };
    };
    const awaited = outcome('awaited.test.ts');
    const swallowed = outcome('swallowed.test.ts');
    const moduleLoad = outcome('module-load.test.ts');

    expect(awaited.status, `awaited.test.ts:\n${awaited.output}`).toBe('failed');
    expect(awaited.output).toContain(live);
    expect(awaited.output).toContain('reads live data');
    expect(swallowed.status, `swallowed.test.ts:\n${swallowed.output}`).toBe('failed');
    expect(swallowed.output).toContain(live);
    expect(swallowed.output).toContain('swallows the refusal');
    expect(moduleLoad.status, `module-load.test.ts:\n${moduleLoad.output}`).toBe('failed');
    expect(moduleLoad.output).toContain(live);
    expect(moduleLoad.output).toContain('module-load.test.ts');
    expect(liveReads.code, liveReads.output).not.toBe(0);
    expect(ownFixture.code, ownFixture.output).toBe(0);
  }, 60_000);

  // SDLC-TEST-CASE: WI-0056-10000000_TC-SUITE-GUARD-CLEAN
  it('WI-0056-10000000_TC-SUITE-GUARD-CLEAN keeps every inventory test enabled under the guard', async () => {
    // The guard's afterEach and afterAll fail any inventory test that touches live data during this very run;
    // this check proves none of them can be skipped, pending, or exclusively focused.
    expect(INVENTORY).toHaveLength(38);
    expect(INVENTORY.reduce((count, test) => count + (test.executions ?? 1), 0)).toBe(43);
    for (const file of INVENTORY_FILES) {
      const source = await readFile(join(root, file), 'utf8');
      expect(source, file).not.toMatch(/\b(?:it|test|describe)\.(?:skip|todo|only|skipIf|runIf|fails)\b/u);
      expect(source, file).not.toMatch(/\bx(?:it|test|describe)\(/u);
    }
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-SUITE-WITHOUT-LIVE-DATA
  it.runIf(process.env.SDLC_TEST_WITHOUT_LIVE_DATA === '1')('WI-0056-10000000_TC-SUITE-WITHOUT-LIVE-DATA passes in a worktree whose work items are deleted, then malformed', async () => {
    // Runs the complete suite twice in a linked worktree, so it is opt-in: SDLC_TEST_WITHOUT_LIVE_DATA=1.
    // The child runs do not set the variable, so they do not recurse.
    const parent = await temporaryDirectory('sdlc-guard-worktree-');
    const worktree = join(parent, 'worktree');
    const git = (args: readonly string[]) => execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
    const suite = async (): Promise<{ code: number; passed: number; total: number }> => {
      const report = join(parent, 'report.json');
      const env = { ...process.env, SDLC_TEST_WITHOUT_LIVE_DATA: '' };
      const code = await new Promise<number>((resolvePromise) => {
        execFile(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', `--outputFile=${report}`], { cwd: worktree, env, maxBuffer: 64 * 1024 * 1024 }, (error) => {
          resolvePromise(error ? (typeof error.code === 'number' ? error.code : 1) : 0);
        });
      });
      const result = JSON.parse(await readFile(report, 'utf8')) as { numPassedTests: number; numTotalTests: number };
      return { code, passed: result.numPassedTests, total: result.numTotalTests };
    };
    await git(['worktree', 'add', '--detach', worktree, 'HEAD']);
    try {
      await symlink(join(root, 'node_modules'), join(worktree, 'node_modules'), 'dir');
      await execFileAsync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc')], { cwd: worktree });
      const worktreeWorkItems = join(worktree, '.docs', 'work-items');
      await rm(worktreeWorkItems, { recursive: true, force: true });
      const deleted = await suite();
      await mkdir(join(worktreeWorkItems, 'WI-0001'), { recursive: true });
      await writeFile(join(worktreeWorkItems, 'WI-0001', 'work-item.json'), '{');
      const malformed = await suite();
      expect(deleted.code).toBe(0);
      expect(malformed.code).toBe(0);
      expect(deleted.passed).toBeGreaterThan(0);
      expect(malformed.passed).toBe(deleted.passed);
    } finally {
      await git(['worktree', 'remove', '--force', worktree]);
    }
  }, 600_000);

  // SDLC-TEST-CASE: WI-0056-10000000_TC-STATIC-NO-LIVE-PATHS
  it('WI-0056-10000000_TC-STATIC-NO-LIVE-PATHS finds no test source or tracked fixture path aimed at the live work items', async () => {
    const liveRoot = /(?:process\.cwd\(\)|packageRoot|repositoryRoot\(\)|guardedRepositoryRoot|import\.meta)[^\n]*\.docs['"`\s,/]*work-items/u;
    const relativeRead = /\b(?:readFile|readFileSync|readdir|readdirSync|cp|cpSync|stat|statSync|existsSync|access)\(\s*['"`]\.docs\/work-items/u;
    const liveCopyConstant = /\bworkItemSource\b/u;
    const offenders: string[] = [];
    for (const { path, text } of await testSources()) {
      if (GUARD_FILES.includes(path)) continue;
      for (const [index, line] of text.split('\n').entries()) {
        if (liveRoot.test(line) || relativeRead.test(line) || liveCopyConstant.test(line)) offenders.push(`${path}:${index + 1}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);

    const tracked = (await execFileAsync('git', ['-C', root, 'ls-files', '--', 'tests'], { encoding: 'utf8' })).stdout.split('\n').filter(Boolean);
    expect(tracked.length).toBeGreaterThan(0);
    expect(tracked.filter((path) => path.includes('.docs/work-items'))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-TITLES-AND-MARKERS
  it('WI-0056-10000000_TC-TITLES-AND-MARKERS keeps every inventory title, parameter list, and trace marker', async () => {
    const sources = new Map<string, string[]>();
    for (const file of INVENTORY_FILES) sources.set(file, (await readFile(join(root, file), 'utf8')).split('\n'));
    const missing: string[] = [];
    for (const test of INVENTORY) {
      const lines = sources.get(test.file)!;
      const declaration = test.executions === undefined ? `  it('${test.title}', ` : `('${test.title}', `;
      const matches = lines.flatMap((line, index) => (line.includes(declaration) ? [index] : []));
      if (matches.length !== 1) {
        missing.push(`${test.file}: expected exactly one "${test.title}", found ${matches.length}`);
        continue;
      }
      const index = matches[0]!;
      if (test.marker !== undefined && !lines.slice(Math.max(0, index - 1), index + 2).includes(`${lines[index - 1]!.startsWith('  //') ? '  ' : '    '}// SDLC-TEST-CASE: ${test.marker}`)) {
        missing.push(`${test.file}: marker ${test.marker} is not beside "${test.title}"`);
      }
      if (test.parameters !== undefined && !lines.slice(Math.max(0, index - 6), index).join('\n').includes(test.parameters)) {
        missing.push(`${test.file}: it.each parameters changed for "${test.title}"`);
      }
    }
    expect(missing).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET
  it('WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET resolves exactly the fixture-defined schema examples and detects a removed target', async () => {
    expect(await resolvableExamples(RESOLVABLE_EXAMPLE_WORK_ITEMS)).toEqual(RESOLVABLE_EXAMPLES);

    // Removing one fixture target shrinks the set, so the exact-set assertion of the rewritten test fails.
    const removedTarget = acceptanceCriterionId('WI-0025', 4, 2);
    const withoutTarget = RESOLVABLE_EXAMPLE_WORK_ITEMS.map((workItem) => (workItem.id === 'WI-0025' ? { ...workItem, acceptanceCriteriaPerRequirement: 1 } : workItem));
    expect(await resolvableExamples(withoutTarget)).toEqual(RESOLVABLE_EXAMPLES.filter((example) => example !== removedTarget));

    const cliTests = await readFile(join(root, CLI), 'utf8');
    expect(cliTests).toContain('expect(resolvedWithoutContext.sort()).toEqual(locallyResolvable);');
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-AUDIT-FIXTURE-CORPUS
  it('WI-0056-10000000_TC-AUDIT-FIXTURE-CORPUS audits a fixture corpus with one injected violation per rule', async () => {
    const cliTests = await readFile(join(root, CLI), 'utf8');
    // The corpus audits assert exactly these injected violations.
    for (const violation of [
      'malformed requirement id WI-0090_REQ_01',
      'task declares root requirements',
      'status not-a-status is outside its task contract',
      'invalid processingStatus done',
      'planned task has a non-empty result',
    ]) expect(cliTests, violation).toContain(violation);
    expect(cliTests).toContain('expect(valid.violations).toEqual([]);');
    // The schema halves of the audits and the allowed document assertions are kept.
    expect(cliTests).toContain("'schemas/work-item/v3/work-item.schema.json',");
    expect(cliTests).toContain("expect(completeness).toContain('graph from explicit `dependsOn` references only');");
    // The four assertions on the completed WI-0038 contract document are gone.
    expect(cliTests).not.toContain('phase-2-dependency-graph-contract');
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-SCOPE-BOUNDARY
  it('WI-0056-10000000_TC-SCOPE-BOUNDARY changes no production, schema, or package file in WI-0056 commits', async () => {
    const forbidden = ['src', 'scripts', 'schemas', 'bin', 'package.json', 'yarn.lock', 'tsconfig.json'];
    const subjects = (await execFileAsync('git', ['-C', root, 'log', '--no-merges', '--format=%s', 'HEAD', '--', ...forbidden], { encoding: 'utf8' })).stdout.split('\n');
    expect(subjects.filter((subject) => subject.startsWith('WI-0056:'))).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0056-10000000_TC-QUALITY-GATES
  it('WI-0056-10000000_TC-QUALITY-GATES gives the guard no allow-list, environment switch, or per-test opt-out', async () => {
    const guard = await readFile(join(root, 'tests/support/live-work-items-guard.ts'), 'utf8');
    expect(guard).not.toMatch(/process\.env/u);
    expect(Object.keys(await import('./support/live-work-items-guard.js')).sort()).toEqual([
      'LiveWorkItemAccessError',
      'drainLiveWorkItemAccesses',
      'guardedRepositoryRoot',
      'liveWorkItemsDirectory',
    ]);
    const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(packageJson.scripts.test).toBe('vitest run');
  });
});
