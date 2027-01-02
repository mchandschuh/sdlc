/** WI-0384: the waits of requests on other repositories' work items in `work-item dispatch`, `next` and `validate`. */
import { chmod, rename } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { pinRoundLimits } from '../support/claude-entry-dispatch.js';
import {
  branchTips,
  commitFiles,
  createRepository,
  git,
  globalReference,
  removeTemporaryDirectories,
  runMain,
  temporaryDirectory,
  workItemRecord,
  writeFileIn,
  writeRegistry,
  type ProcessRun,
} from '../support/repository-registry.js';

const TIMEOUT = 90_000;
const A = 'github.com/example/a';
const B = 'github.com/example/b';
const C = 'github.com/example/c';
const BINDING_ID = 'c'.repeat(32);
const OTHER_BINDING_ID = 'd'.repeat(32);
/** What a reason asks for when no reference can be given for every repository a `local/` entry may mean. */
const FIX = 'run `sdlc bind <id>` or add an `origin` in the repository it means, then replace the entry';
const DISPATCH_SCHEMA = 'sdlc-cli-work-item-dispatch/v1/sdlc-cli-work-item-dispatch.schema.json';
const NEXT_SCHEMA = 'sdlc-cli-work-item-next/v3/sdlc-cli-work-item-next.schema.json';

afterEach(removeTemporaryDirectories);

interface Item {
  readonly workItemId: string;
  readonly stage: string;
  readonly reason: string;
  readonly dependsOn?: readonly string[];
}

interface Blocker {
  readonly workItemId: string;
  readonly dependency: string;
  readonly status: string | null;
  readonly reason: string;
}

interface NextReport {
  readonly workItem: { readonly workItemId: string } | null;
  readonly skipped: readonly { readonly workItemId: string; readonly blockedBy: readonly Blocker[] }[];
  readonly findings: readonly string[];
}

function requestPathOf(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

function recordPathOf(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item.json`;
}

function requestText(dependsOn: readonly string[] = [], extra = '', priority = 'medium'): string {
  const declared = dependsOn.length === 0 ? '' : `dependsOn:\n${dependsOn.map((entry) => `  - ${entry}\n`).join('')}`;
  return `---\ntitle: A request\npriority: ${priority}\n${extra}${declared}---\n\nA request.\n`;
}

/** Commits the request, also when its text is the committed one already. */
async function commitRequest(root: string, workItemId: string, dependsOn: readonly string[] = [], extra = '', priority = 'medium'): Promise<void> {
  await writeFileIn(root, requestPathOf(workItemId), requestText(dependsOn, extra, priority));
  await git(root, ['add', '--all', '--', '.']);
  await git(root, ['commit', '--quiet', '--allow-empty', '-m', `request ${workItemId}`]);
}

async function commitRecord(root: string, workItemId: string, status: string, dependsOn: readonly string[] = []): Promise<void> {
  await commitFiles(root, { [recordPathOf(workItemId)]: await workItemRecord(root, workItemId, status, dependsOn) }, `${workItemId} ${status}`);
}

async function bind(root: string, repositoryId: string): Promise<void> {
  await commitFiles(root, { '.sdlc/binding.json': `${JSON.stringify({ repositoryId }, null, 2)}\n` }, 'bind');
}

interface Home {
  readonly parent: string;
  readonly home: string;
}

async function temporaryHome(): Promise<Home> {
  return { parent: await temporaryDirectory('sdlc-wi0384-dispatch-'), home: await temporaryDirectory('sdlc-wi0384-home-') };
}

async function register(home: string, roots: readonly string[]): Promise<void> {
  // A registered repository without the sdlc notice gets a warning on standard error.
  const notice = await readFile(new URL('../../scripts/notice-template.md', import.meta.url), 'utf8');
  for (const root of roots) if (existsSync(join(root, '.git')) && !existsSync(join(root, 'SDLC-NOTICE.md'))) await commitFiles(root, { 'SDLC-NOTICE.md': notice }, 'notice');
  await writeRegistry(home, Object.fromEntries(roots.map((root, index) => [String(index + 1).repeat(32).slice(0, 32), [root]])));
}

async function json<T>(args: readonly string[], cwd: string, home: string): Promise<T> {
  const run = await runMain([...args, '--json'], cwd, home);
  expect(run.stderr, args.join(' ')).toBe('');
  return JSON.parse(run.stdout) as T;
}

function byId(items: readonly Item[]): Record<string, Item> {
  return Object.fromEntries(items.map((item) => [item.workItemId, item]));
}

/** The core classification, checked against its schema. */
async function dispatch(root: string, home: string): Promise<Record<string, Item>> {
  const report = await json<{ items: Item[] }>(['work-item', 'dispatch'], root, home);
  expect(await validateAgainstSchema(DISPATCH_SCHEMA, report)).toEqual([]);
  return byId(report.items);
}

/** The classification of the agents. */
async function agents(root: string, home: string): Promise<Record<string, Item>> {
  await pinRoundLimits(root);
  return byId((await json<{ items: Item[] }>(['work-item', 'dispatch', 'agents'], root, home)).items);
}

async function next(root: string, home: string): Promise<ProcessRun & { readonly report: NextReport }> {
  const run = await runMain(['work-item', 'next', '--json'], root, home);
  const report = JSON.parse(run.stdout) as NextReport;
  expect(await validateAgainstSchema(NEXT_SCHEMA, report)).toEqual([]);
  return { ...run, report };
}

function blockers(report: NextReport, workItemId: string): readonly Blocker[] {
  return report.skipped.find((item) => item.workItemId === workItemId)?.blockedBy ?? [];
}

interface Reference {
  readonly path: string;
  readonly category: string;
  readonly resolved: boolean;
  readonly reason: string;
}

/** The `dependsOn` references and the findings of `work-item validate`. */
async function validate(root: string, home: string, workItemId: string): Promise<{ readonly references: readonly Reference[]; readonly findings: string }> {
  const run = await runMain(['work-item', 'validate', '--work-item', workItemId, '--json'], root, home);
  const report = JSON.parse(run.stdout) as { references?: Reference[]; objects: { findings: string[] }[] };
  return {
    references: (report.references ?? []).filter((reference) => reference.path.startsWith('$.dependsOn')),
    findings: report.objects.flatMap((object) => object.findings).join('\n'),
  };
}

interface Holds extends Home {
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly reference: string;
}

/**
 * A with a planned WI-0001 and WI-0002 and a request WI-0003 that declares its own WI-0001 and B's WI-0002, which is
 * request-only; C holds a planned WI-0002 as well.
 */
async function holds(): Promise<Holds> {
  const { parent, home } = await temporaryHome();
  const planned = { status: 'planned' };
  const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: { 'WI-0001': planned, 'WI-0002': planned } });
  const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, requestId: 'WI-0002' });
  const c = await createRepository(parent, 'C', { origin: `https://${C}.git`, workItems: { 'WI-0002': planned } });
  await register(home, [a, b, c]);
  const reference = globalReference(B, 'WI-0002');
  await commitRequest(a, 'WI-0003', ['WI-0001', reference]);
  return { parent, home, a, b, c, reference };
}

interface HeldState {
  readonly label: string;
  readonly cause: 'not planned' | 'missing' | 'repository unavailable';
  readonly enter: () => Promise<void>;
}

/** The states of B in which the request is held, each entered from the previous one. */
function heldStates(fixture: Holds): readonly HeldState[] {
  const { parent, home, a, b, c } = fixture;
  return [
    { label: 'request only', cause: 'not planned', enter: async () => {} },
    {
      label: 'work-item.json in the working tree and on a planning branch', cause: 'not planned', enter: async () => {
        await git(b, ['switch', '--quiet', '-c', 'WI-0002-planning']);
        await commitRecord(b, 'WI-0002', 'planned');
        await git(b, ['switch', '--quiet', 'master']);
        await writeFileIn(b, recordPathOf('WI-0002'), await workItemRecord(b, 'WI-0002', 'planned'));
      },
    },
    {
      label: 'no work item', cause: 'missing', enter: async () => {
        await git(b, ['clean', '--quiet', '--force', '-d']);
        await git(b, ['rm', '--quiet', '-r', '.docs/work-items/WI-0002']);
        await git(b, ['commit', '--quiet', '-m', 'remove']);
      },
    },
    { label: 'not registered', cause: 'repository unavailable', enter: () => register(home, [a, c]) },
    { label: 'directory missing', cause: 'repository unavailable', enter: () => register(home, [a, join(parent, 'gone'), c]) },
  ];
}

/** The repository as a reason names it: the registered name while B is registered and available, else the id. */
function namedAs(state: HeldState): string {
  return state.cause === 'repository unavailable' ? `${B}/WI-0002` : 'B/WI-0002';
}

describe('dependencies of requests on other repositories (WI-0384)', () => {
  // SDLC-TEST-CASE: WI-0384-10000000_TC-DISPATCH-HOLDS
  it('WI-0384-10000000_TC-DISPATCH-HOLDS dispatch holds a request until the foreign work item is planned on its primary branch', async () => {
    const fixture = await holds();
    for (const state of heldStates(fixture)) {
      await state.enter();
      const item = (await dispatch(fixture.a, fixture.home))['WI-0003']!;
      expect(item.stage, state.label).toBe('blocked');
      expect(item.dependsOn, state.label).toEqual([fixture.reference]);
      expect(item.reason, state.label).toContain(`${namedAs(state)} (${state.cause}`);
    }
    await register(fixture.home, [fixture.a, fixture.b, fixture.c]);
    await commitRecord(fixture.b, 'WI-0002', 'planned');
    expect((await dispatch(fixture.a, fixture.home))['WI-0003']!.stage).toBe('plan');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-NEXT-HOLDS
  it('WI-0384-10000000_TC-NEXT-HOLDS next skips a request until the foreign work item is planned on its primary branch', async () => {
    const fixture = await holds();
    // A's planned items are complete here, so that the released request is the one next selects.
    await commitRecord(fixture.a, 'WI-0001', 'complete');
    await commitRecord(fixture.a, 'WI-0002', 'complete');
    const expected: Record<HeldState['cause'], readonly [string | null, string]> = {
      'not planned': ['written', 'incomplete'],
      missing: [null, 'missing'],
      'repository unavailable': [null, 'unavailable'],
    };
    for (const state of heldStates(fixture)) {
      await state.enter();
      const run = await next(fixture.a, fixture.home);
      expect(run.code, state.label).toBe(0);
      expect(run.report.findings, state.label).toEqual([]);
      const [status, reason] = expected[state.cause];
      expect(blockers(run.report, 'WI-0003'), state.label).toEqual([{ workItemId: 'WI-0002', dependency: fixture.reference, status, reason }]);
      expect(run.report.workItem, state.label).toBeNull();
    }
    await register(fixture.home, [fixture.a, fixture.b, fixture.c]);
    await commitRecord(fixture.b, 'WI-0002', 'planned');
    expect((await next(fixture.a, fixture.home)).report.workItem?.workItemId).toBe('WI-0003');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-REPOSITORY-GETS-REMOTE
  it('WI-0384-10000000_TC-REPOSITORY-GETS-REMOTE a reference to a repository without a remote keeps naming it after it gets one or moves', async () => {
    const { parent, home } = await temporaryHome();
    // next stops at the first item it can select, so A's WI-0001 waits for a work item that does not exist.
    const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: { 'WI-0001': { status: 'planned', dependsOn: ['WI-0099'] } } });
    let b = await createRepository(parent, 'B', { requestId: 'WI-0002' });
    await bind(b, BINDING_ID);
    await register(home, [a, b]);
    const created = await runMain(['work-item', 'new', '--title', 'Use B', '--authored-by', 'tests', '--from-repository', 'a', '--priority', 'low', '--depends-on', 'B/WI-0002', '--json'], a, home);
    expect(created.code, created.stderr).toBe(0);
    const request = (JSON.parse(created.stdout) as { workItemId: string }).workItemId;
    const reference = globalReference(BINDING_ID, 'WI-0002');
    expect(await git(a, ['show', `master:${requestPathOf(request)}`])).toContain(`\n  - ${reference}\n`);
    await commitRecord(a, 'WI-0004', 'planned', [reference]);

    const readers = async (label: string, released: boolean, complete: boolean): Promise<void> => {
      for (const stages of [await dispatch(a, home), await agents(a, home)]) {
        expect(stages[request]!.stage, label).toBe(released ? 'plan' : 'blocked');
        expect(stages['WI-0004']!.stage === 'blocked', label).toBe(!complete);
      }
      const { report } = await next(a, home);
      // WI-0004 comes first: the request, of low priority, is reached only while WI-0004 is held.
      expect(blockers(report, 'WI-0004').map((blocker) => blocker.dependency), label).toEqual(complete ? [] : [reference]);
      if (!complete) {
        expect(blockers(report, request).length, label).toBe(released ? 0 : 1);
        expect(report.workItem?.workItemId ?? null, label).toBe(released ? request : null);
      }
      const validated = await validate(a, home, 'WI-0004');
      expect(validated.references.filter((entry) => entry.category === 'pending'), label).toEqual([]);
      expect(validated.references.filter((entry) => entry.resolved).length, label).toBe(released ? 1 : 0);
    };
    const states = async (label: string): Promise<void> => {
      await readers(`${label}: request only`, false, false);
      await commitRecord(b, 'WI-0002', 'planned');
      await readers(`${label}: planned`, true, false);
      await commitRecord(b, 'WI-0002', 'complete');
      await readers(`${label}: complete`, true, true);
      await git(b, ['rm', '--quiet', recordPathOf('WI-0002')]);
      await git(b, ['commit', '--quiet', '-m', 'request only again']);
    };
    await states('no origin');
    await git(b, ['remote', 'add', 'origin', `https://${B}.git`]);
    await states('with an origin');
    const moved = join(parent, 'B-renamed');
    await rename(b, moved);
    b = moved;
    await register(home, [a, b]);
    await states('renamed');

    // The reference by the origin names the same work item as the stored one.
    const byOrigin = globalReference(B, 'WI-0002');
    const edited = await runMain(['work-item', 'new', 'edit', '--work-item', request, '--add-dependency', byOrigin, '--json'], a, home);
    expect(edited.code, edited.stderr).toBe(0);
    expect((JSON.parse(edited.stdout) as { changed: boolean }).changed).toBe(false);
    await commitRecord(a, 'WI-0005', 'planned', [reference, byOrigin]);
    expect((await validate(a, home, 'WI-0005')).findings).toContain('duplicates $.dependsOn[0]');

    // A reference with A's own binding id is A's bare identifier.
    await bind(a, OTHER_BINDING_ID);
    const own = globalReference(OTHER_BINDING_ID, 'WI-0001');
    await commitRecord(a, 'WI-0006', 'planned', [own]);
    for (const stages of [await dispatch(a, home), await agents(a, home)]) {
      expect(stages['WI-0006']!.stage).toBe('blocked');
      expect(stages['WI-0006']!.reason).toContain('WI-0001 (incomplete)');
      expect(stages['WI-0006']!.reason).not.toContain('/WI-0001');
    }
    expect(blockers((await next(a, home)).report, 'WI-0006')).toEqual([{ workItemId: 'WI-0001', dependency: own, status: 'planned', reason: 'incomplete' }]);
    expect((await validate(a, home, 'WI-0006')).references.filter((entry) => entry.category === 'pending')).toEqual([]);
    const update = await runMain(['work-item', 'update-dependents'], a, home);
    expect(update.code, update.stderr).toBe(0);
    const map = JSON.parse(await readFile(join(a, '.docs', 'work-item-dependents.json'), 'utf8')) as { dependents: Record<string, string[]> };
    expect(map.dependents['WI-0001']).toContain('WI-0006');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-LOCAL-REFERENCE
  it('WI-0384-10000000_TC-LOCAL-REFERENCE a stored local/ reference never resolves to a repository it may not mean', async () => {
    const { parent, home } = await temporaryHome();
    const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: {} });
    const complete = { status: 'complete' };
    const lib = await createRepository(join(parent, 'x'), 'lib', { workItems: { 'WI-0001': complete } });
    await register(home, [a, lib]);
    const reference = globalReference('local/lib', 'WI-0001');
    await commitRecord(a, 'WI-0004', 'planned', [reference]);

    for (const stages of [await dispatch(a, home), await agents(a, home)]) expect(stages['WI-0004']!.stage).not.toBe('blocked');
    expect((await validate(a, home, 'WI-0004')).references.map((entry) => entry.resolved)).toEqual([true]);

    const unavailable = async (root: string, workItemId: string, replacements: readonly string[], label: string): Promise<void> => {
      for (const stages of [await dispatch(root, home), await agents(root, home)]) {
        expect(stages[workItemId]!.stage, label).toBe('blocked');
        expect(stages[workItemId]!.reason, label).toContain('(repository unavailable');
        for (const replacement of replacements) expect(stages[workItemId]!.reason, label).toContain(replacement);
      }
      expect(blockers((await next(root, home)).report, workItemId).map((blocker) => blocker.reason), label).toEqual(['unavailable']);
      const human = await runMain(['work-item', 'next'], root, home);
      const { references } = await validate(root, home, workItemId);
      expect(references.map((entry) => entry.category), label).toEqual(['pending']);
      for (const replacement of replacements) {
        expect(human.stdout, label).toContain(replacement);
        expect(references[0]!.reason, label).toContain(replacement);
      }
    };

    await git(lib, ['remote', 'add', 'origin', 'https://github.com/example/lib.git']);
    await unavailable(a, 'WI-0004', [globalReference('github.com/example/lib', 'WI-0001')], 'lib has an origin');

    await git(lib, ['remote', 'remove', 'origin']);
    const second = await createRepository(join(parent, 'y'), 'lib', { workItems: { 'WI-0001': complete } });
    await bind(lib, BINDING_ID);
    await bind(second, OTHER_BINDING_ID);
    await register(home, [a, lib, second]);
    await unavailable(a, 'WI-0004', [globalReference(BINDING_ID, 'WI-0001'), globalReference(OTHER_BINDING_ID, 'WI-0001')], 'two repositories named lib');

    const own = await createRepository(parent, 'own', { workItems: { 'WI-0001': complete } });
    await commitRecord(own, 'WI-0004', 'planned', [globalReference('local/own', 'WI-0001')]);
    await register(home, [own]);
    for (const stages of [await dispatch(own, home), await agents(own, home)]) expect(stages['WI-0004']!.stage).not.toBe('blocked');
    await git(own, ['remote', 'add', 'origin', 'https://github.com/example/own.git']);
    await unavailable(own, 'WI-0004', [globalReference('github.com/example/own', 'WI-0001')], 'the own repository has an origin now');

    // The own repository has no origin and shares its directory name: the entry is not one of its own.
    const mine = await createRepository(join(parent, 'mine'), 'llm', { workItems: { 'WI-0001': complete } });
    const other = await createRepository(join(parent, 'other'), 'llm', { workItems: { 'WI-0001': { status: 'planned' } } });
    await commitRecord(mine, 'WI-0002', 'planned', [globalReference('local/llm', 'WI-0001')]);
    await register(home, [mine, other]);
    await unavailable(mine, 'WI-0002', [FIX], 'the own repository shares its name');
    expect((await runMain(['work-item', 'update-dependents'], mine, home)).code).toBe(0);
    expect((JSON.parse(await readFile(join(mine, '.docs/work-item-dependents.json'), 'utf8')) as { dependents: unknown }).dependents).toEqual({});
    await git(other, ['remote', 'add', 'origin', 'https://github.com/example/llm.git']);
    await unavailable(mine, 'WI-0002', [globalReference('github.com/example/llm', 'WI-0001'), FIX], 'the other repository of its name has an origin');

    // A registered checkout that is not there is still a repository of its directory name.
    const first = await createRepository(join(parent, 'p'), 'kit', { workItems: { 'WI-0001': { status: 'planned' } } });
    const there = await createRepository(join(parent, 'q'), 'kit', { workItems: { 'WI-0001': complete } });
    const kit = globalReference('local/kit', 'WI-0001');
    await commitRecord(a, 'WI-0005', 'planned', [kit]);
    await register(home, [a, first, there]);
    await rename(first, `${first}-away`);
    await unavailable(a, 'WI-0005', [FIX], 'one of two repositories named kit is away');

    // Nor is the reference of the one that is there offered as the only one, and its name is not shown as unique.
    await git(there, ['remote', 'add', 'origin', 'https://github.com/example/kit.git']);
    const stable = globalReference('github.com/example/kit', 'WI-0001');
    await unavailable(a, 'WI-0005', [stable, FIX], 'the kit that is there has an origin');
    await commitRequest(a, 'WI-0006');
    for (const args of [
      ['work-item', 'new', '--title', 'T', '--authored-by', 'tests', '--from-repository', 'A', '--depends-on', kit],
      ['work-item', 'new', 'edit', '--work-item', 'WI-0006', '--add-dependency', kit],
    ]) {
      const refused = await runMain(args, a, home);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('name the repository as <name>/<WI>');
      expect(refused.stderr).not.toContain(stable);
    }
    await git(there, ['rm', '--quiet', recordPathOf('WI-0001')]);
    await commitRequest(there, 'WI-0001');
    await commitRequest(a, 'WI-0006', [stable]);
    for (const stages of [await dispatch(a, home), await agents(a, home)]) {
      expect(stages['WI-0006']!.reason).toContain('github.com/example/kit/WI-0001 (not planned)');
    }

    // A checkout that is not there but has the registry id of one that is there is that repository.
    const kept = await createRepository(join(parent, 'r'), 'box', { workItems: { 'WI-0001': complete } });
    await commitRecord(a, 'WI-0007', 'planned', [globalReference('local/box', 'WI-0001')]);
    await writeRegistry(home, { ['1'.repeat(32)]: [a], ['2'.repeat(32)]: [join(parent, 's', 'box'), kept] });
    for (const stages of [await dispatch(a, home), await agents(a, home)]) expect(stages['WI-0007']!.stage).not.toBe('blocked');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-FOREIGN-READS
  it('WI-0384-10000000_TC-FOREIGN-READS the readers run as many git processes in a foreign repository for five requests as for one', async () => {
    const { parent, home } = await temporaryHome();
    const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: {} });
    // An origin no network command could reach.
    const b = await createRepository(parent, 'B', { origin: 'https://example.invalid/b.git', workItems: {} });
    const ids = [1, 2, 3, 4, 5].map((index) => `WI-000${index}`);
    for (const [index, id] of ids.entries()) await commitRequest(b, id, ids.slice(index + 1, index + 2));
    await register(home, [a, b]);
    const reference = (id: string): string => globalReference('example.invalid/b', id);
    await commitRequest(a, 'WI-0010', [reference('WI-0001')]);

    // A `git` ahead of the real one in PATH logs the directory and arguments of every process.
    const tools = await temporaryDirectory('sdlc-wi0384-git-');
    const log = join(tools, 'log');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    await writeFileIn(tools, 'git', `#!/bin/sh\nprintf '%s %s\\n' "$(pwd)" "$*" | tr '\\n' ' ' >> '${log}'\nprintf '\\n' >> '${log}'\nexec '${realGit}' "$@"\n`);
    await chmod(join(tools, 'git'), 0o755);
    const state = async (): Promise<readonly string[]> => [
      await branchTips(b),
      await git(b, ['ls-files', '--stage']),
      await git(b, ['status', '--porcelain', '--untracked-files=all']),
      await git(b, ['count-objects', '-v']),
    ];
    const readers = [['work-item', 'dispatch'], ['work-item', 'dispatch', 'agents'], ['work-item', 'next']];
    const counts = async (): Promise<number[]> => {
      const found: number[] = [];
      for (const args of readers) {
        await writeFileIn(tools, 'log', '');
        const path = process.env.PATH;
        process.env.PATH = `${tools}${delimiter}${path}`;
        try {
          expect((await runMain([...args, '--json'], a, home)).code).toBe(0);
        } finally {
          process.env.PATH = path;
        }
        const commands = (await readFile(log, 'utf8')).split('\n').filter((line) => line.includes(b));
        for (const command of commands) expect(command).not.toMatch(/ (fetch|pull|ls-remote|push)( |$)/u);
        found.push(commands.length);
      }
      return found;
    };

    const before = await state();
    const one = await counts();
    for (const [index, id] of ids.entries()) await commitRequest(a, `WI-001${index}`, [reference(id)]);
    const five = await counts();
    expect(one.every((count) => count > 0)).toBe(true);
    expect(five).toEqual(one);
    expect(await state()).toEqual(before);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-DEAD-DEPENDENCY
  it('WI-0384-10000000_TC-DEAD-DEPENDENCY a withdrawn or rejected foreign request needs the user and an ended work item releases', async () => {
    const { parent, home } = await temporaryHome();
    const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: {} });
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, requestId: 'WI-0002' });
    await register(home, [a, b]);
    const reference = globalReference(B, 'WI-0002');
    await commitRequest(a, 'WI-0003', [reference]);

    const rejected = 'acceptance:\n  decision: rejected\n  reason: Not wanted.\n  guidelinesVersion: null\n  decidedBy: tests\n  decidedAt: 2026-01-01T00:00:00Z\n';
    for (const [word, extra] of [['withdrawn', 'status: withdrawn\n'], ['rejected', rejected]] as const) {
      await commitRequest(b, 'WI-0002', [], extra);
      await commitRequest(a, 'WI-0003', [reference]);
      const item = (await dispatch(a, home))['WI-0003']!;
      expect(item.stage).toBe('needs-user');
      for (const part of ['B/WI-0002', word, 'work-item new edit', '--remove-dependency']) expect(item.reason).toContain(part);
      const run = await next(a, home);
      expect(blockers(run.report, 'WI-0003').map((blocker) => blocker.status)).toEqual([word]);
      const printed = /`sdlc (work-item new edit [^`]+)`/u.exec(item.reason)![1]!;
      const removed = await runMain(printed.split(' '), a, home);
      expect(removed.code, removed.stderr).toBe(0);
      expect((await dispatch(a, home))['WI-0003']!.stage).toBe('plan');
    }

    await commitRequest(a, 'WI-0003', [reference]);
    for (const status of ['abandoned', 'withdrawn']) {
      await commitRecord(b, 'WI-0002', status);
      const item = (await dispatch(a, home))['WI-0003']!;
      expect(item.stage).toBe('plan');
      expect(item.reason).toContain(`B/WI-0002 is ${status}`);
      expect((await next(a, home)).report.workItem?.workItemId).toBe('WI-0003');
    }

    await git(b, ['rm', '--quiet', recordPathOf('WI-0002')]);
    await commitRequest(b, 'WI-0002', [], 'status: withdrawn\n');
    await commitRequest(a, 'WI-0003', [reference], 'status: withdrawn\n');
    expect((await dispatch(a, home))['WI-0003']?.stage ?? 'other').toBe('other');

    // The printed command also runs when the name is shared: with a repository that is there, and with one that is not.
    const bound = await createRepository(join(parent, 'p'), 'twin', { requestId: 'WI-0002' });
    await bind(bound, BINDING_ID);
    const remote = await createRepository(join(parent, 'q'), 'twin', { origin: 'https://github.com/example/twin.git', requestId: 'WI-0002' });
    await commitRequest(bound, 'WI-0002', [], 'status: withdrawn\n');
    await commitRequest(remote, 'WI-0002', [], 'status: withdrawn\n');
    const runsAsPrinted = async (target: string, label: string): Promise<void> => {
      await commitRequest(a, 'WI-0003', [target]);
      for (const stages of [await dispatch(a, home), await agents(a, home)]) {
        const item = stages['WI-0003']!;
        expect(item.stage, label).toBe('needs-user');
        expect(item.reason, label).not.toContain('sdlc://');
      }
      const printed = /`sdlc (work-item new edit [^`]+)`/u.exec((await dispatch(a, home))['WI-0003']!.reason)![1]!;
      const removed = await runMain(printed.split(' '), a, home);
      expect(removed.code, `${label}: ${removed.stderr}`).toBe(0);
      expect((await dispatch(a, home))['WI-0003']!.stage, label).toBe('plan');
    };
    const targets = [globalReference(BINDING_ID, 'WI-0002'), globalReference('github.com/example/twin', 'WI-0002')];
    await register(home, [a, bound, remote]);
    for (const target of targets) await runsAsPrinted(target, 'both checkouts named twin are there');
    await register(home, [a, bound, join(parent, 'away', 'twin')]);
    await runsAsPrinted(targets[0]!, 'the other checkout named twin is not there');
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-CYCLE
  it('WI-0384-10000000_TC-CYCLE requests that wait for each other across repositories are reported with their path', async () => {
    const { parent, home } = await temporaryHome();
    const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: {} });
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, workItems: {} });
    await register(home, [a, b]);
    await commitRequest(b, 'WI-0002', ['WI-0003']);
    await commitRequest(b, 'WI-0003', [globalReference(A, 'WI-0001')]);
    await commitRequest(a, 'WI-0001', [globalReference(B, 'WI-0002')]);
    await commitRequest(a, 'WI-0005', [globalReference(B, 'WI-0002')]);
    const cycle = 'WI-0001 -> B/WI-0002 -> B/WI-0003 -> WI-0001';

    const members = async (label: string): Promise<void> => {
      const stages = await dispatch(a, home);
      expect(stages['WI-0001']!.stage, label).toBe('needs-user');
      expect(stages['WI-0001']!.reason, label).toContain(cycle);
      expect(stages['WI-0005']!.stage, label).toBe('blocked');
      expect(stages['WI-0005']!.reason, label).toContain('B/WI-0002 (not planned)');
      const run = await next(a, home);
      expect(run.code, label).toBe(1);
      expect(run.report.findings, label).toHaveLength(1);
      expect(run.report.findings[0], label).toContain(cycle);
      expect(run.report.workItem, label).toBeNull();
    };
    await members('the own repository by its origin');
    // The same cycle closed by the binding id of A.
    await bind(a, BINDING_ID);
    await commitRequest(b, 'WI-0003', [globalReference(BINDING_ID, 'WI-0001')]);
    await members('the own repository by its binding id');

    await commitRecord(b, 'WI-0003', 'planned');
    expect((await dispatch(a, home))['WI-0001']!.stage).toBe('blocked');
    const run = await next(a, home);
    expect(run.code).toBe(0);
    expect(run.report.findings).toEqual([]);
  }, TIMEOUT);

  // SDLC-TEST-CASE: WI-0384-10000000_TC-READABLE-DEPENDENCIES
  it('WI-0384-10000000_TC-READABLE-DEPENDENCIES next and dispatch name a dependency as repository and work item', async () => {
    const { parent, home } = await temporaryHome();
    const a = await createRepository(parent, 'A', { origin: `https://${A}.git`, workItems: {} });
    // Of low priority, so that next reaches the items that wait before it selects this one.
    await commitRequest(a, 'WI-0001', [], '', 'low');
    const b = await createRepository(parent, 'B', { origin: `https://${B}.git`, requestId: 'WI-0002' });
    const bound = await createRepository(parent, 'bound', { requestId: 'WI-0002' });
    await bind(bound, BINDING_ID);
    const first = await createRepository(join(parent, 'x'), 'twin', { origin: 'https://github.com/example/twin-x.git', requestId: 'WI-0002' });
    const second = await createRepository(join(parent, 'y'), 'twin', { origin: 'https://github.com/example/twin-y.git' });
    await register(home, [a, b, bound, first, second]);
    const entries = [
      globalReference(B, 'WI-0002'),
      globalReference(BINDING_ID, 'WI-0002'),
      globalReference(A, 'WI-0001'),
      globalReference('github.com/example/twin-x', 'WI-0002'),
    ];
    const names = ['B/WI-0002', 'bound/WI-0002', 'github.com/example/twin-x/WI-0002'];
    await commitRequest(a, 'WI-0003', entries);
    await commitRecord(a, 'WI-0004', 'planned', entries);
    const task = `sdlc://repo/${encodeURIComponent(B)}/WI-0002#steps%2FWI-0002-20000000-implementation.yaml%23task/WI-0002-20000000`;
    await commitRecord(a, 'WI-0005', 'planned', [task]);

    const human = await runMain(['work-item', 'next'], a, home);
    for (const name of [...names, 'WI-0001']) expect(human.stdout).toContain(name);
    // The item with the invalid entry is reported as a finding, which human output prints on stderr.
    expect(human.stderr).toContain(task);
    expect(human.stdout).not.toContain('sdlc://');
    for (const stages of [await dispatch(a, home), await agents(a, home)]) {
      for (const id of ['WI-0003', 'WI-0004']) {
        expect(stages[id]!.stage, id).toBe('blocked');
        for (const name of names) expect(stages[id]!.reason, id).toContain(name);
        expect(stages[id]!.reason, id).toMatch(/(^|[ :])WI-0001\b/u);
        expect(stages[id]!.reason, id).not.toContain('sdlc://');
        expect(stages[id]!.dependsOn, id).toEqual(entries);
      }
      expect(stages['WI-0005']!.reason).toContain(task);
    }
    const { report } = await next(a, home);
    for (const id of ['WI-0003', 'WI-0004']) expect(blockers(report, id).map((blocker) => blocker.dependency), id).toEqual(entries);
  }, TIMEOUT);
});
