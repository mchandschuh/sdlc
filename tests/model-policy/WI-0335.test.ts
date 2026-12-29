/**
 * Tests of WI-0335, the trusted function of the model policy: `resolveModelFunctionModule` of
 * src/core/model-function-module.ts, `runModelFunction` and its budget of src/core/model-function.ts, and
 * `readRepositoryText`, the host side of `context.read`, of src/core/model-repository-read.ts. Every fixture is a
 * temporary Git repository, a temporary HOME and sdlc home and a pure fixture module written by the test; nothing reads
 * this repository's own `.docs` data or orchestrator state, the user's HOME or sdlc home, or the network, and no agent
 * runs. The fixture modules use no file, network, clock or randomness: the hanging and worker-ending ones only loop,
 * wait or end their own worker. No test relies on a worker to keep a module from anything. Nothing in dispatch calls
 * the function, so these tests call it directly.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { liveModelFunctionWorkers, resolveModelFunctionBudget, runModelFunction, type ModelFunctionOutcome, type RunModelFunctionOptions } from '../../src/core/model-function.js';
import {
  resolveModelFunctionModule, type ModelFunctionModuleResolution, type ModelFunctionModuleSnapshot, type ResolveModelFunctionModuleOptions,
} from '../../src/core/model-function-module.js';
import { readRepositoryText } from '../../src/core/model-repository-read.js';
import { buildModelSelectionContext } from '../../src/core/model-selection-context.js';
import { commitAll, git, ITEMS, write } from '../support/claude-entry-dispatch.js';

const TIMEOUT = 120_000;
/** The declared budget of every run that expects a result, so that host load cannot fail it. */
const AMPLE = 10_000;
const WORK_ITEM = 'WI-9001';
const OTHER_WORK_ITEM = 'WI-9002';
const checkout = resolve(import.meta.dirname, '..', '..');
const DECISION = { model: 'haiku', source: 'rule', rule: 'routine-by-score', reason: 'The score is routine.' } as const;
const LIMITS = { timeoutMs: 2000, maxTimeoutMs: 10_000 };

const savedEnvironment: Record<string, string | undefined> = {};
let home = '';
let sdlcHome = '';
const temporaryDirectories: string[] = [];

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0335-home-')));
  for (const key of ['HOME', 'SDLC_HOME', 'SDLC_CONFIG', 'XDG_CONFIG_HOME']) savedEnvironment[key] = process.env[key];
  process.env.HOME = home;
  process.env.SDLC_HOME = join(home, '.sdlc');
  delete process.env.SDLC_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0335-')));
  temporaryDirectories.push(directory);
  return directory;
}

async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  await chmod(path, info.mode | (info.isDirectory() ? 0o700 : 0o200));
  if (info.isDirectory()) for (const name of await readdir(path)) await makeWritable(join(path, name));
}

afterEach(async () => {
  vi.restoreAllMocks();
  const live = liveModelFunctionWorkers();
  for (const directory of temporaryDirectories.splice(0)) {
    await makeWritable(directory);
    await rm(directory, { recursive: true, force: true });
  }
  await rm(join(home, '.sdlc'), { recursive: true, force: true });
  expect(live).toBe(0);
});

// ---------------------------------------------------------------------------------------------------------------------
// FIX-MODEL-REPOSITORY and FIX-PURE-MODULES

async function repository(): Promise<string> {
  const root = await temporaryDirectory();
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  return root;
}

const tip = (root: string): Promise<string> => git(root, ['rev-parse', '--verify', 'refs/heads/master']);

/** The sdlc home of one test, below the temporary HOME. */
async function temporarySdlcHome(): Promise<string> {
  sdlcHome = join(home, '.sdlc');
  await mkdir(join(sdlcHome, 'modules'), { recursive: true });
  return sdlcHome;
}

let modules = 0;

/** The snapshot of a user-owned fixture module holding `source`, with a declared budget unless `timeoutMs` is null. */
async function moduleSnapshot(source: string, timeoutMs: number | null = AMPLE): Promise<ModelFunctionModuleSnapshot> {
  await temporarySdlcHome();
  modules += 1;
  const module = join(sdlcHome, 'modules', `fixture-${modules}.mjs`);
  await writeFile(module, source);
  const snapshot = resolveModelFunctionModule({
    source: 'user', function: { module, export: 'selectModel', ...(timeoutMs === null ? {} : { timeoutMs }) }, repository: sdlcHome, sdlcHome,
  });
  expect(snapshot.ok).toBe(true);
  return snapshot as ModelFunctionModuleSnapshot;
}

/** A module whose function returns the expression `value`, synchronously or from a Promise. */
const returning = (value: string, asynchronous = false): string => `export ${asynchronous ? 'async ' : ''}function selectModel() { return (${value}); }\n`;

/** A context of a run that reads nothing from a repository. */
const context = { source: { commit: '0'.repeat(40) }, workItem: { id: WORK_ITEM } };

/** A run of `snapshot` whose host read finds nothing, unless `options` say otherwise. */
async function run(snapshot: ModelFunctionModuleSnapshot, options: Partial<RunModelFunctionOptions> = {}): Promise<ModelFunctionOutcome> {
  return runModelFunction({
    snapshot, repository: sdlcHome, context, decision: DECISION, modelFunction: LIMITS, read: async () => undefined, ...options,
  });
}

/** `items` mapped by `use`, at most eight at a time. */
async function inBatches<T, R>(items: readonly T[], use: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += 8) results.push(...await Promise.all(items.slice(start, start + 8).map(use)));
  return results;
}

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
const refusalOf = (outcome: ModelFunctionOutcome): string | undefined => (outcome.ok ? undefined : outcome.code);

describe('WI-0335 the module of the model function', () => {
  // SDLC-TEST-CASE: WI-0335-10000000_TC-MODULE-PINNED
  it('WI-0335-10000000_TC-MODULE-PINNED pins a committed module to the trusted commit and takes a user-owned module below the sdlc home', async () => {
    const marked = (marker: string): string => returning(`{ model: 'haiku', reason: '${marker}' }`);
    const path = '.sdlc/model-policy.mjs';
    const root = await repository();
    await write(root, path, marked('bytes-A'));
    await commitAll(root, 'bytes A');
    const trusted = await tip(root);
    for (const branch of [`${WORK_ITEM}-planning`, `${WORK_ITEM}-branch`]) {
      await git(root, ['checkout', '--quiet', '-b', branch, 'master']);
      await write(root, path, marked('bytes-B'));
      await commitAll(root, 'bytes B');
      await git(root, ['checkout', '--quiet', 'master']);
    }
    await write(root, path, marked('bytes-B'));
    await git(root, ['add', path]);
    await temporarySdlcHome();
    const userModule = join(sdlcHome, 'modules', 'user.mjs');
    await writeFile(userModule, marked('user-owned'));
    await write(sdlcHome, path, marked('sdlc-home-namesake'));

    const resolved = (source: ResolveModelFunctionModuleOptions['source'], module: string, commit: string | undefined): ModelFunctionModuleSnapshot => {
      const snapshot = resolveModelFunctionModule({
        source, function: { module, export: 'selectModel', timeoutMs: AMPLE }, repository: root, sdlcHome, ...(commit === undefined ? {} : { commit }),
      });
      expect(snapshot.ok).toBe(true);
      return snapshot as ModelFunctionModuleSnapshot;
    };
    const committed = (['committed-explicit', 'committed-conventional', 'user', 'user-repository'] as const).map((source) => resolved(source, path, trusted));
    committed.push(resolved('committed-explicit', path, undefined));
    for (const snapshot of committed) {
      expect(snapshot).toMatchObject({ kind: 'committed', commit: trusted, path, export: 'selectModel', timeoutMs: AMPLE, sha256: sha256(marked('bytes-A')) });
      expect(snapshot.bytes.toString('utf8')).toBe(marked('bytes-A'));
    }
    const userOwned = resolved('user', userModule, trusted);
    expect(userOwned).toMatchObject({ kind: 'user-owned', commit: null, path: userModule, export: 'selectModel', timeoutMs: AMPLE, sha256: sha256(marked('user-owned')) });

    // Neither a later commit, nor an edit of the file, nor a change of a handed-out copy alters a snapshot.
    await write(root, path, marked('bytes-C'));
    await commitAll(root, 'bytes C');
    await writeFile(userModule, marked('edited'));
    committed[0]!.bytes.fill(0);
    expect(Object.isFrozen(committed[0])).toBe(true);
    expect(committed[0]!.bytes.toString('utf8')).toBe(marked('bytes-A'));
    expect(userOwned.bytes.toString('utf8')).toBe(marked('user-owned'));
    expect([committed[0]!.sha256, userOwned.sha256]).toEqual([sha256(marked('bytes-A')), sha256(marked('user-owned'))]);
    expect(await run(committed[0]!)).toEqual({ ok: true, result: { model: 'haiku', reason: 'bytes-A' } });
    expect(await run(userOwned)).toEqual({ ok: true, result: { model: 'haiku', reason: 'user-owned' } });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-MODULE-REJECTED
  it('WI-0335-10000000_TC-MODULE-REJECTED refuses traversal, revisions, unapproved locations and non-regular files with a stable code', async () => {
    const path = '.sdlc/model-policy.mjs';
    const root = await repository();
    await write(root, path, returning('undefined'));
    await write(root, 'lib/other.mjs', returning('undefined'));
    await write(root, 'dir.mjs/inside.txt', 'inside\n');
    await symlink(path, join(root, 'link.mjs'));
    await symlink('lib', join(root, 'linkdir'));
    await commitAll(root, 'fixture');
    await git(root, ['update-index', '--add', '--cacheinfo', `160000,${await tip(root)},sub.mjs`]);
    await git(root, ['commit', '--quiet', '--no-verify', '-m', 'submodule entry']);
    await git(root, ['checkout', '--quiet', '-b', `${WORK_ITEM}-planning`]);
    await write(root, 'only-planning.mjs', returning('undefined'));
    await git(root, ['add', 'only-planning.mjs']);
    await git(root, ['commit', '--quiet', '--no-verify', '-m', 'planning only']);
    await git(root, ['checkout', '--quiet', 'master']);
    await write(root, 'only-planning.mjs', returning('undefined'));
    const trusted = await tip(root);

    await temporarySdlcHome();
    const inHome = (name: string): string => `${sdlcHome}/${name}`;
    await writeFile(inHome('modules/user.mjs'), returning('undefined'));
    await symlink('user.mjs', inHome('modules/alias.mjs'));
    await write(sdlcHome, 'elsewhere/x.mjs', returning('undefined'));
    await symlink('../elsewhere', inHome('modules/linkdir'));
    await mkdir(inHome('modules/dir.mjs'));
    const outside = join(await temporaryDirectory(), 'outside.mjs');
    await writeFile(outside, returning('undefined'));

    type Source = ResolveModelFunctionModuleOptions['source'];
    const committedSources: Source[] = ['committed-explicit', 'committed-conventional'];
    const userSources: Source[] = ['user', 'user-repository'];
    const cases: ReadonlyArray<readonly [readonly Source[], string, string]> = [
      [committedSources, '../outside.mjs', 'module-path-invalid'],
      [committedSources, '.sdlc/../../x.mjs', 'module-path-invalid'],
      [committedSources, '.sdlc/model-policy.js', 'module-path-invalid'],
      [committedSources, '.sdlc/model\0policy.mjs', 'module-path-invalid'],
      [[...committedSources, ...userSources], `${WORK_ITEM}-planning:${path}`, 'module-path-invalid'],
      [userSources, `${sdlcHome}/modules/../modules/user.mjs`, 'module-path-invalid'],
      [committedSources, inHome('modules/user.mjs'), 'module-location-unapproved'],
      [userSources, outside, 'module-location-unapproved'],
      [[...committedSources, ...userSources], 'only-planning.mjs', 'module-missing'],
      [[...committedSources, ...userSources], 'missing.mjs', 'module-missing'],
      [userSources, inHome('modules/absent.mjs'), 'module-missing'],
      [[...committedSources, ...userSources], 'link.mjs', 'module-not-regular'],
      [[...committedSources, ...userSources], 'linkdir/other.mjs', 'module-not-regular'],
      [[...committedSources, ...userSources], 'dir.mjs', 'module-not-regular'],
      [[...committedSources, ...userSources], 'sub.mjs', 'module-not-regular'],
      [userSources, inHome('modules/alias.mjs'), 'module-not-regular'],
      [userSources, inHome('modules/linkdir/x.mjs'), 'module-not-regular'],
      [userSources, inHome('modules/dir.mjs'), 'module-not-regular'],
    ];
    for (const [sources, module, code] of cases) {
      for (const source of sources) {
        const resolveOnce = (): ModelFunctionModuleResolution => resolveModelFunctionModule({
          source, function: { module, export: 'selectModel' }, repository: root, sdlcHome, commit: trusted,
        });
        const refusal = resolveOnce();
        expect({ source, module, ...refusal }).toEqual({ source, module, ok: false, code, path: module, message: expect.stringContaining(module) });
        expect(resolveOnce()).toEqual(refusal);
      }
    }
    // A branch name is not a trusted commit.
    expect(resolveModelFunctionModule({
      source: 'committed-explicit', function: { module: path, export: 'selectModel' }, repository: root, sdlcHome, commit: `${WORK_ITEM}-planning`,
    })).toMatchObject({ ok: false, code: 'module-missing' });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-MODULE-OWNER
  it.skipIf(process.getuid === undefined)('WI-0335-10000000_TC-MODULE-OWNER refuses a module below the sdlc home that another user owns', async () => {
    await temporarySdlcHome();
    const module = join(sdlcHome, 'modules', 'owned.mjs');
    await writeFile(module, returning('undefined'));
    const resolveOnce = (): ModelFunctionModuleResolution => resolveModelFunctionModule({
      source: 'user', function: { module, export: 'selectModel' }, repository: sdlcHome, sdlcHome,
    });
    expect(resolveOnce().ok).toBe(true);
    const user = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(user + 1);
    expect(resolveOnce()).toMatchObject({ ok: false, code: 'module-location-unapproved', path: module });
  });
});

describe('WI-0335 the run of the model function', () => {
  // SDLC-TEST-CASE: WI-0335-10000000_TC-FUNCTION-VALID
  it('WI-0335-10000000_TC-FUNCTION-VALID keeps or replaces the decision, gives frozen inputs and calls the function once', async () => {
    const root = await repository();
    await write(root, `${ITEMS}/${WORK_ITEM}/work-item-request.md`, '---\ntitle: "Fixture request"\npriority: medium\n---\n\nThe request.\n');
    await commitAll(root, 'request');
    const built = buildModelSelectionContext({
      repository: root, workItemId: WORK_ITEM, stage: 'plan', round: 0, itemState: {}, policyCommit: null,
      configuration: { planner: { model: 'sonnet', upgradeModel: 'opus', upgradeAfterFailedRounds: 2 } },
    });
    expect(built.ok).toBe(true);
    const stageContext = (built as Extract<typeof built, { ok: true }>).context;

    for (const asynchronous of [false, true]) {
      expect(await run(await moduleSnapshot(returning('undefined', asynchronous)), { context: stageContext })).toStrictEqual({ ok: true, result: undefined });
    }
    const replacements = (['sonnet', 'opus', 'haiku', 'fable', null] as const).flatMap((model) => [false, true].map((asynchronous) => ({ model, asynchronous })));
    for (const { model, asynchronous } of replacements) {
      const reason = `Chosen ${String(model)} ${asynchronous ? 'later' : 'now'}.`;
      const snapshot = await moduleSnapshot(returning(JSON.stringify({ model, reason }), asynchronous));
      expect(await run(snapshot, { context: stageContext })).toStrictEqual({ ok: true, result: { model, reason } });
    }

    const reporting = await moduleSnapshot(`import { createHash } from 'node:crypto';
export function selectModel(context, decision) {
  const throws = (change) => { try { change(); return false; } catch { return true; } };
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const frozen = [context, context.workItem, context.configuration.modelAliases, context.read, decision].map((value) => Object.isFrozen(value));
  const assignments = [throws(() => { context.round = 9; }), throws(() => { decision.model = 'opus'; }), throws(() => { context.workItem.id = 'x'; })];
  const values = [context.workItem.id, context.round, decision.source, decision.rule, typeof context.read];
  return { model: null, reason: JSON.stringify([frozen, assignments, values, digest(context).slice(0, 32), digest(decision).slice(0, 32)]) };
}
`);
    const reported = await run(reporting, { context: stageContext });
    expect(reported.ok).toBe(true);
    expect(JSON.parse((reported as Extract<ModelFunctionOutcome, { ok: true }>).result!.reason)).toEqual([
      [true, true, true, true, true],
      [true, true, true],
      [WORK_ITEM, 0, 'rule', 'routine-by-score', 'function'],
      // Without the `read` added in the worker, which JSON leaves out, both are what was passed.
      sha256(JSON.stringify(stageContext)).slice(0, 32),
      sha256(JSON.stringify(DECISION)).slice(0, 32),
    ]);
    expect(Object.keys(stageContext)).not.toContain('read');
    expect(Object.isFrozen(stageContext)).toBe(false);

    const read = vi.fn(async () => 'text');
    const reading = await moduleSnapshot('export async function selectModel(context) { await context.read(\'README.md\'); }\n');
    expect(await run(reading, { context: stageContext, read })).toStrictEqual({ ok: true, result: undefined });
    expect(read.mock.calls).toEqual([['README.md']]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-FUNCTION-INVALID-RETURN
  it('WI-0335-10000000_TC-FUNCTION-INVALID-RETURN refuses every other return with invalid-return and holds the reason limits', async () => {
    const reason = (value: string): string => `{ model: 'opus', reason: ${value} }`;
    const invalid = [
      `{ model: 'Opus', reason: 'SENTINEL' }`, `{ model: 'gpt-4', reason: 'SENTINEL' }`, `{ model: '', reason: 'SENTINEL' }`,
      `{ model: undefined, reason: 'SENTINEL' }`, `{ model: 1, reason: 'SENTINEL' }`, `{ reason: 'SENTINEL' }`, `{ model: 'opus' }`,
      reason("''"), reason("'   '"), reason("'x'.repeat(513)"), reason("'SENTINEL\\tx'"), reason("'SENTINEL\\nx'"), reason("'SENTINEL\\u0000x'"),
      reason("'SENTINEL\\n'"), reason('7'), reason('null'), reason('{}'), reason('() => 1'),
      `{ model: 'opus', reason: 'r', extra: 'SENTINEL' }`,
      `Object.defineProperty({ model: 'opus', reason: 'r' }, 'hidden', { value: 'SENTINEL' })`,
      `{ model: 'opus', reason: 'r', [Symbol('extra')]: 1 }`,
      'null', '[]', `Object.assign([], { model: 'opus', reason: 'r' })`, `'SENTINEL'`, '7', 'true', `() => ({ model: 'opus', reason: 'r' })`,
    ];
    const snapshots: ModelFunctionModuleSnapshot[] = [];
    for (const value of invalid) for (const asynchronous of [false, true]) snapshots.push(await moduleSnapshot(returning(value, asynchronous)));
    const first = await inBatches(snapshots, (snapshot) => run(snapshot));
    const second = await inBatches(snapshots, (snapshot) => run(snapshot));
    first.forEach((outcome, index) => {
      const expected = { ok: false, code: 'invalid-return', message: expect.stringContaining(snapshots[index]!.path) };
      expect({ source: snapshots[index]!.bytes.toString(), outcome }).toStrictEqual({ source: snapshots[index]!.bytes.toString(), outcome: expected });
      expect(JSON.stringify(outcome)).not.toContain('SENTINEL');
    });
    expect(second).toEqual(first);

    const boundary = async (value: string): Promise<ModelFunctionOutcome> => run(await moduleSnapshot(returning(`{ model: null, reason: ${value} }`)));
    expect(await boundary("'x'.repeat(512)")).toStrictEqual({ ok: true, result: { model: null, reason: 'x'.repeat(512) } });
    expect(refusalOf(await boundary("'x'.repeat(513)"))).toBe('invalid-return');
    expect(await boundary("'x'")).toStrictEqual({ ok: true, result: { model: null, reason: 'x' } });
    expect(await boundary("' ok '")).toStrictEqual({ ok: true, result: { model: null, reason: 'ok' } });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-FUNCTION-FAILURES
  it('WI-0335-10000000_TC-FUNCTION-FAILURES gives a stable code and no decision for every failure and leaves nothing behind', async () => {
    const failing = (body: string, asynchronous = false): string => `export ${asynchronous ? 'async ' : ''}function selectModel() { ${body} }\n`;
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['export const other = 1;\n', 'export-missing'],
      ['export const selectModel = 42;\n', 'export-missing'],
      [`throw new Error('SENTINEL-top');\n${returning('undefined')}`, 'module-init-failed'],
      [`import './missing.mjs';\n${returning('undefined')}`, 'module-init-failed'],
      ['export function selectModel( {\n', 'module-init-failed'],
      [failing("throw new Error('SENTINEL-threw');"), 'function-threw'],
      [failing("throw 'SENTINEL-string';"), 'function-threw'],
      [failing('throw undefined;'), 'function-threw'],
      [failing("throw new Error('SENTINEL-rejected');", true), 'function-rejected'],
      [`process.exit(0);\n${returning('undefined')}`, 'worker-failed'],
      [failing('process.exit(0);'), 'worker-failed'],
    ];
    const scratchRoot = await temporaryDirectory();
    for (const [source, code] of cases) {
      const snapshot = await moduleSnapshot(source);
      const outcomes: ModelFunctionOutcome[] = [];
      for (let repetition = 0; repetition < 2; repetition += 1) {
        outcomes.push(await run(snapshot, { scratchRoot }));
        expect({ source, live: liveModelFunctionWorkers(), scratch: await readdir(scratchRoot) }).toEqual({ source, live: 0, scratch: [] });
      }
      expect({ source, outcome: outcomes[0] }).toStrictEqual({ source, outcome: { ok: false, code, message: expect.stringContaining(snapshot.path) } });
      expect(outcomes[1]).toStrictEqual(outcomes[0]);
      expect(JSON.stringify(outcomes)).not.toMatch(/SENTINEL|\bat /u);
    }
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-BUDGET-RESOLUTION
  it('WI-0335-10000000_TC-BUDGET-RESOLUTION takes the declared or configured budget within the maximum and refuses any other', async () => {
    const shipped = (JSON.parse(await readFile(join(checkout, 'config', 'defaults.json'), 'utf8')) as { modelFunction: typeof LIMITS }).modelFunction;
    expect(shipped).toEqual(LIMITS);
    const budget = (timeoutMs: unknown, limits = shipped) => resolveModelFunctionBudget(timeoutMs === undefined ? {} : { timeoutMs }, limits);
    expect([budget(undefined), budget(5000), budget(undefined, { ...shipped, timeoutMs: 3000 }), budget(1), budget(10_000)])
      .toEqual([2000, 5000, 3000, 1, 10_000].map((timeoutMs) => ({ ok: true, timeoutMs })));
    for (const value of [0, -1, 1.5, '5000', Number.NaN, 10_001, null]) {
      expect({ value, budget: budget(value) }).toMatchObject({ value, budget: { ok: false, code: 'timeout-invalid' } });
    }
    expect(budget(5000, { timeoutMs: 2000, maxTimeoutMs: 3000 })).toMatchObject({ ok: false, code: 'timeout-invalid' });
    expect(budget(3000, { timeoutMs: 2000, maxTimeoutMs: 3000 })).toEqual({ ok: true, timeoutMs: 3000 });

    const scratchRoot = await temporaryDirectory();
    const read = vi.fn(async () => undefined);
    for (const timeoutMs of [0, 10_001]) {
      const snapshot = await moduleSnapshot('export async function selectModel(context) { await context.read(\'a\'); }\n', timeoutMs);
      const refusal = { ok: false, code: 'timeout-invalid', message: expect.stringContaining(snapshot.path) };
      expect(await run(snapshot, { scratchRoot, read })).toStrictEqual(refusal);
      expect({ live: liveModelFunctionWorkers(), scratch: await readdir(scratchRoot) }).toEqual({ live: 0, scratch: [] });
      // Nothing is made before the budget is checked: a scratch directory that does not exist is never reached.
      expect(await run(snapshot, { scratchRoot: join(scratchRoot, 'absent'), read })).toStrictEqual(refusal);
    }
    expect(read).not.toHaveBeenCalled();
    // Without a declared budget the runner takes the configured one.
    const undeclared = await moduleSnapshot(returning('new Promise(() => {})'), null);
    expect(undeclared.timeoutMs).toBeUndefined();
    expect(refusalOf(await run(undeclared, { scratchRoot, modelFunction: { timeoutMs: 100, maxTimeoutMs: 100 } }))).toBe('timeout');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-TIMEOUT-ENFORCED
  it('WI-0335-10000000_TC-TIMEOUT-ENFORCED ends a hanging module, function, Promise or read in timeout within one budget', async () => {
    const hangs = await Promise.all([
      `for (;;) {}\n${returning('undefined')}`,
      `await new Promise(() => {});\n${returning('undefined')}`,
      'export function selectModel() { for (;;) {} }\n',
      returning('new Promise(() => {})'),
      'export async function selectModel(context) { await context.read(\'a\'); }\n',
    ].map((source) => moduleSnapshot(source, 300)));
    const twoReads = await moduleSnapshot('export async function selectModel(context) { await context.read(\'a\'); await context.read(\'b\'); }\n', 1500);
    const looping = await moduleSnapshot('export function selectModel() { for (;;) {} }\n', 300);
    const normal = await moduleSnapshot(returning("{ model: 'haiku', reason: 'done' }"), 5000);
    const scratchRoot = await temporaryDirectory();
    const left = async (): Promise<unknown> => ({ live: liveModelFunctionWorkers(), scratch: await readdir(scratchRoot) });
    const nothing = { live: 0, scratch: [] };
    const never = (): Promise<string> => new Promise(() => {});

    const timed = await Promise.all(hangs.map(async (snapshot) => {
      const started = performance.now();
      const outcome = await run(snapshot, { scratchRoot, read: never });
      return { outcome, elapsed: performance.now() - started };
    }));
    for (const { outcome, elapsed } of timed) {
      expect(refusalOf(outcome)).toBe('timeout');
      expect(elapsed).toBeGreaterThanOrEqual(250);
    }
    expect(await left()).toEqual(nothing);

    const timers: NodeJS.Timeout[] = [];
    const slow = (): Promise<string> => new Promise((done) => { timers.push(setTimeout(() => done('text'), 900)); });
    expect(refusalOf(await run(twoReads, { scratchRoot, read: slow }))).toBe('timeout');
    timers.forEach(clearTimeout);
    expect(await left()).toEqual(nothing);

    const [hung, completed] = await Promise.all([run(looping, { scratchRoot }), run(normal, { scratchRoot })]);
    expect(refusalOf(hung)).toBe('timeout');
    expect(completed).toStrictEqual({ ok: true, result: { model: 'haiku', reason: 'done' } });
    expect(await left()).toEqual(nothing);
  }, 5_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// The mediated read

/** A repository whose master holds ordinary files and the records of the current work item. */
async function readRepository(): Promise<string> {
  const root = await repository();
  await write(root, 'src/a.ts', 'export const a = "héllo — 世界";\n');
  await write(root, 'empty.txt', '');
  await write(root, 'docs/my note $x.md', 'a note\n');
  await write(root, '-dash.txt', 'dash\n');
  await write(root, `${ITEMS}/${WORK_ITEM}/work-item.json`, '{"own":true}\n');
  await write(root, `${ITEMS}/${WORK_ITEM}/steps/t.yaml`, 'own: true\n');
  await commitAll(root, 'pinned');
  return root;
}

describe('WI-0335 context.read', () => {
  // SDLC-TEST-CASE: WI-0335-10000000_TC-READ-PINNED
  it('WI-0335-10000000_TC-READ-PINNED returns the text of the pinned commit, undefined for a missing path, and logs nothing', async () => {
    const root = await readRepository();
    const pinned = await tip(root);
    await git(root, ['checkout', '--quiet', '-b', 'other']);
    await write(root, 'src/a.ts', 'other branch\n');
    await commitAll(root, 'other');
    await git(root, ['checkout', '--quiet', 'master']);

    const written: unknown[] = [];
    const record = (...values: unknown[]): boolean => { written.push(...values); return true; };
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation(record);
    vi.spyOn(process.stdout, 'write').mockImplementation(record);
    vi.spyOn(process.stderr, 'write').mockImplementation(record);

    const reader = (path: string): Promise<string | undefined> => readRepositoryText(root, pinned, WORK_ITEM, path);
    const text = 'export const a = "héllo — 世界";\n';
    expect(await reader('src/a.ts')).toBe(text);
    expect(await reader('empty.txt')).toBe('');
    expect(await reader('docs/my note $x.md')).toBe('a note\n');
    expect(await reader('-dash.txt')).toBe('dash\n');
    expect(await reader(`${ITEMS}/${WORK_ITEM}/work-item.json`)).toBe('{"own":true}\n');
    expect(await reader(`${ITEMS}/${WORK_ITEM}/steps/t.yaml`)).toBe('own: true\n');
    expect(await reader('missing.txt')).toBeUndefined();
    expect(await reader('src/a.ts/below')).toBeUndefined();

    // The function logs what it reads; the module's output does not reach the host's streams.
    const echo = await moduleSnapshot(`export async function selectModel(context) {
  const text = await context.read('src/a.ts');
  const missing = await context.read('missing.txt');
  console.log(text);
  process.stderr.write(text);
  return { model: null, reason: JSON.stringify([text, missing === undefined]) };
}
`);
    const expected = { ok: true, result: { model: null, reason: JSON.stringify([text, true]) } };
    const pinnedContext = { source: { commit: pinned }, workItem: { id: WORK_ITEM } };
    const byDefault = (): Promise<ModelFunctionOutcome> => run(echo, { repository: root, context: pinnedContext, read: undefined as never });
    expect(await byDefault()).toStrictEqual(expected);
    const counted = vi.fn(reader);
    expect(await run(echo, { read: counted })).toStrictEqual(expected);
    expect(counted.mock.calls).toEqual([['src/a.ts'], ['missing.txt']]);

    await write(root, 'src/a.ts', 'a later commit\n');
    await commitAll(root, 'later');
    await write(root, 'src/a.ts', 'the index\n');
    await git(root, ['add', 'src/a.ts']);
    await write(root, 'src/a.ts', 'the working tree\n');
    expect(await reader('src/a.ts')).toBe(text);
    expect(await byDefault()).toStrictEqual(expected);
    expect(written.map(String).join('')).not.toMatch(/héllo|a note/u);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-READ-REJECTED
  it('WI-0335-10000000_TC-READ-REJECTED rejects unsafe paths, other records, links, directories, submodules and non-text blobs', async () => {
    const root = await readRepository();
    for (const name of ['work-item.json', 'work-item-request.md', 'steps/t.yaml']) await write(root, `${ITEMS}/${OTHER_WORK_ITEM}/${name}`, 'SECRET other record\n');
    await symlink('src/a.ts', join(root, 'ln'));
    await symlink('/etc/hostname', join(root, 'out'));
    await symlink('src', join(root, 'd'));
    await writeFile(join(root, 'bin.dat'), Buffer.from('SECRET\0binary'));
    await writeFile(join(root, 'bad.txt'), Buffer.from([0x53, 0x45, 0xc3, 0x28, 0x0a]));
    await write(root, 'docs/b.md', 'b\n');
    await write(root, 'docs/c.md', 'c\n');
    await write(root, '$(touch SIDE)', 'literal name\n');
    await commitAll(root, 'unsafe');
    await git(root, ['update-index', '--add', '--cacheinfo', `160000,${await tip(root)},sub`]);
    await git(root, ['commit', '--quiet', '--no-verify', '-m', 'submodule entry']);
    const pinned = await tip(root);
    const reader = (path: string): Promise<string | undefined> => readRepositoryText(root, pinned, WORK_ITEM, path);

    const refused: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['read-path-invalid', ['/etc/passwd', join(root, 'src/a.ts'), '..', 'src/../x', './src/a.ts', 'src//a.ts', 'src/', '', 'src/a.ts\0', 'src\\a.ts', '..\\x',
        'C:\\x', 'C:/x', '\\\\server\\share\\x', '//server/share/x']],
      ['read-excluded', [`${ITEMS}/${OTHER_WORK_ITEM}/work-item.json`, `${ITEMS}/${OTHER_WORK_ITEM}/work-item-request.md`, `${ITEMS}/${OTHER_WORK_ITEM}/steps/t.yaml`,
        `${ITEMS}/${OTHER_WORK_ITEM}`]],
      ['read-not-regular', ['ln', 'out', 'd/a.ts', 'src', 'sub', 'sub/file', ITEMS, `${ITEMS}/${WORK_ITEM}`]],
      ['read-not-text', ['bin.dat', 'bad.txt']],
    ];
    for (const [code, paths] of refused) {
      for (const path of paths) {
        const error = await reader(path).then((text) => ({ text }), (failure: unknown) => failure as Error & { code?: string });
        expect({ path, code: (error as { code?: string }).code }).toEqual({ path, code });
        expect((error as Error).message).not.toMatch(/SECRET|literal name/u);
      }
    }
    expect(await reader(`${ITEMS}/${WORK_ITEM}/work-item.json`)).toBe('{"own":true}\n');
    expect(await reader('$(touch SIDE)')).toBe('literal name\n');
    for (const path of [';touch SIDE', '-x', 'docs/*.md', 'docs/b?.md', ':(top)src/a.ts']) expect({ path, text: await reader(path) }).toEqual({ path, text: undefined });
    for (const directory of [root, join(root, 'docs'), process.cwd()]) expect(existsSync(join(directory, 'SIDE'))).toBe(false);

    const catching = await moduleSnapshot(`export async function selectModel(context) {
  const codes = [];
  for (const path of ['../x', 7, () => 1]) {
    try { await context.read(path); codes.push('read'); } catch (error) { codes.push(error.code); }
  }
  return { model: null, reason: codes.join(' ') };
}
`);
    const outcome = await run(catching, { repository: root, context: { source: { commit: pinned }, workItem: { id: WORK_ITEM } }, read: undefined as never });
    expect(outcome).toStrictEqual({ ok: true, result: { model: null, reason: 'read-path-invalid read-path-invalid read-path-invalid' } });
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0335-10000000_TC-READ-FAILURE
  it('WI-0335-10000000_TC-READ-FAILURE fails the run when the host cannot read, even when the function catches the rejection', async () => {
    const root = await readRepository();
    const absent = 'f'.repeat(40);
    await expect(readRepositoryText(root, absent, WORK_ITEM, 'src/a.ts')).rejects.toThrow();
    await expect(readRepositoryText(root, 'master', WORK_ITEM, 'src/a.ts')).rejects.toThrow('full ID');

    const swallowing = await moduleSnapshot('export async function selectModel(context) { try { await context.read(\'src/a.ts\'); } catch {} }\n');
    const failed = { ok: false, code: 'worker-failed', message: expect.stringContaining(swallowing.path) };
    expect(await run(swallowing, { repository: root, context: { source: { commit: absent }, workItem: { id: WORK_ITEM } }, read: undefined as never })).toStrictEqual(failed);
    expect(await run(swallowing, { read: async () => { throw new Error('SENTINEL-host'); } })).toStrictEqual(failed);
    expect(await run(swallowing, { read: () => { throw new Error('SENTINEL-host'); } })).toStrictEqual(failed);
  }, TIMEOUT);
});
