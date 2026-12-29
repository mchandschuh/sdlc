/**
 * WI-0064: `sdlc work-item next` honors work-item `dependsOn`.
 *
 * Every test builds its own temporary repository (FIX-NEXT-REPO) with minimal work-item records
 * and runs the selection through main() from src/cli/main.ts; no test reads the repository's own
 * .docs/work-items data.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { discoverWorkItems } from '../src/core/discovery.js';
import { repositoryIdentifier } from '../src/core/global-reference.js';
import { declaredDependencies } from '../src/core/work-item-dependencies.js';
import { nextWorkItem } from '../src/core/work-item-next.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NEXT_SCHEMA_V1 = 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v1';
const NEXT_SCHEMA_V2 = 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v2';
const NEXT_RESPONSE_SCHEMA = 'sdlc-cli-work-item-next/v2/sdlc-cli-work-item-next.schema.json';
// WI-0152: `work-item next` emits v3, whose blockers also carry the entry as declared and the reason it blocks.
const NEXT_SCHEMA_V3 = 'https://schemas.handschuh.dev/sdlc/cli-work-item-next/v3';
const NEXT_RESPONSE_SCHEMA_V3 = 'sdlc-cli-work-item-next/v3/sdlc-cli-work-item-next.schema.json';

/** One fixture work item: a work-item.json record, a request-only directory, or raw work-item.json text. */
type ItemSpec =
  | { readonly status: string; readonly dependsOn?: unknown; readonly workItemId?: string; readonly priority?: string }
  | { readonly request: true; readonly priority?: string; readonly dependsOn?: readonly string[]; readonly body?: string }
  | { readonly raw: string };

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout;
}

function itemFiles(workItemId: string, spec: ItemSpec): Record<string, string> {
  const directory = `.docs/work-items/${workItemId}`;
  if ('request' in spec) {
    // WI-0073: a request with a priority is a front-matter document (WI-0072); without one it is a `# Title` document.
    // WI-0156: a front matter may also declare dependsOn, and a request may give its own body.
    const body = spec.body ?? 'Fixture request body.\n';
    const dependsOn = spec.dependsOn === undefined ? '' : `dependsOn:\n${spec.dependsOn.map((id) => `  - ${id}\n`).join('')}`;
    const request = spec.priority === undefined
      ? `# Request ${workItemId}\n\n${body}`
      : `---\ntitle: Request ${workItemId}\npriority: ${spec.priority}\n${dependsOn}---\n\n${body}`;
    return { [`${directory}/work-item-request.md`]: request };
  }
  if ('raw' in spec) return { [`${directory}/work-item.json`]: spec.raw };
  const record: Record<string, unknown> = { workItemId: spec.workItemId ?? workItemId, status: spec.status, title: `Fixture ${workItemId}` };
  if ('dependsOn' in spec) record.dependsOn = spec.dependsOn;
  if (spec.priority !== undefined) record.priority = spec.priority;
  return { [`${directory}/work-item.json`]: `${JSON.stringify(record, null, 2)}\n` };
}

/** FIX-NEXT-REPO: a fresh committed repository holding exactly the given work items. */
async function createNextRepository(items: Readonly<Record<string, ItemSpec>>): Promise<string> {
  const root = await temporaryDirectory('sdlc-work-item-next-');
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.name', 'work-item next fixture']);
  await git(root, ['config', 'user.email', 'work-item-next@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(root, 'README.md'), '# Work-item next fixture\n');
  for (const [workItemId, spec] of Object.entries(items)) {
    for (const [path, content] of Object.entries(itemFiles(workItemId, spec))) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
  }
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/** Replace one work item's record in a fixture repository and commit it. */
async function setItem(root: string, workItemId: string, spec: ItemSpec): Promise<void> {
  for (const [path, content] of Object.entries(itemFiles(workItemId, spec))) await writeFile(join(root, path), content);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', `update ${workItemId}`]);
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  // WI-0176: what the command wrote to stderr, one entry per console.error call.
  readonly stderr: string[];
}

/**
 * Run `sdlc work-item next` through main() inside the fixture with an empty HOME and no SDLC_CONFIG. WI-0152: with a
 * `registry`, HOME holds a `.sdlc/config.json` whose `repositories` map is that registry (FIX-REGISTRY-HOME).
 */
async function runNext(root: string, args: readonly string[] = [], registry?: Readonly<Record<string, string>>): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const home = await temporaryDirectory('sdlc-work-item-next-home-');
  if (registry !== undefined) {
    await mkdir(join(home, '.sdlc'), { recursive: true });
    await writeFile(join(home, '.sdlc', 'config.json'), `${JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/config/v1', repositories: registry }, null, 2)}\n`);
  }
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.SDLC_CONFIG;
    process.chdir(root);
    const code = await main(['work-item', 'next', ...args]);
    return { code, stdout, stderr };
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
  }
}

interface Blocker {
  readonly workItemId: string;
  readonly dependency?: string;
  readonly status: string | null;
  readonly reason?: string;
}

interface Summary {
  readonly workItemId: string;
  readonly status: string;
  readonly title: string;
  readonly path: string;
}

interface NextResponse {
  readonly schema: string;
  readonly selection: 'selected' | 'none';
  readonly workItem: Summary | null;
  readonly skipped: Array<Summary & { readonly blockedBy: Blocker[] }>;
  readonly findings: string[];
}

/** Run `work-item next --json` through main() and check that it reports exactly what the core selection returns. */
async function nextJson(root: string): Promise<{ code: number; response: NextResponse }> {
  const result = await runNext(root, ['--json']);
  const response = JSON.parse(result.stdout.join('\n')) as NextResponse;
  expect(response, 'main() response equals the core selection').toEqual(JSON.parse(JSON.stringify(await nextWorkItem(root))));
  return { code: result.code, response };
}

/** Human output lines: the captured console output joined and split on newlines, without a trailing empty line. */
async function nextLines(root: string): Promise<{ code: number; lines: string[] }> {
  const result = await runNext(root);
  const lines = result.stdout.join('\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return { code: result.code, lines };
}

function summary(workItemId: string, status: string): Summary {
  return { workItemId, status, title: `Fixture ${workItemId}`, path: `.docs/work-items/${workItemId}/work-item.json` };
}

/** WI-0152: a v3 blocker for a bare-ID entry: the entry is the ID, and the reason follows from the status. */
function blocker(workItemId: string, status: string | null, dependency: string = workItemId): Blocker {
  return { workItemId, dependency, status, reason: status === null ? 'missing' : 'incomplete' };
}

function requestSummary(workItemId: string): Summary {
  return { workItemId, status: 'written', title: `Request ${workItemId}`, path: `.docs/work-items/${workItemId}/work-item-request.md` };
}

/** SELECT-AFTER-DEPENDENCY: WI-0001 waits on WI-0002. */
function selectAfterDependencyItems(): Record<string, ItemSpec> {
  return { 'WI-0001': { status: 'planned', dependsOn: ['WI-0002'] }, 'WI-0002': { status: 'planned' } };
}

/** SKIPPED-REPORT run 1: WI-0002 waits on missing WI-0009 and implemented WI-0003, which waits on WI-0004. */
function skippedReportItems(): Record<string, ItemSpec> {
  return {
    'WI-0001': { status: 'complete' },
    'WI-0002': { status: 'planned', dependsOn: ['WI-0009', 'WI-0001', 'WI-0003'] },
    'WI-0003': { status: 'implemented', dependsOn: ['WI-0004'] },
    'WI-0004': { status: 'planned' },
    'WI-0005': { status: 'planned', dependsOn: ['WI-0002'] },
  };
}

/** SKIPPED-REPORT run 2: WI-0004 now waits on WI-0003, so nothing is ready. */
function skippedReportBlockedItems(): Record<string, ItemSpec> {
  return { ...skippedReportItems(), 'WI-0004': { status: 'active', dependsOn: ['WI-0003'] } };
}

/** SELF-AND-CYCLE: WI-0001 depends on itself, WI-0002 and WI-0003 on each other; WI-0004 is free when present. */
function selfAndCycleItems(withFreeItem: boolean): Record<string, ItemSpec> {
  return {
    'WI-0001': { status: 'planned', dependsOn: ['WI-0001'] },
    'WI-0002': { status: 'planned', dependsOn: ['WI-0003'] },
    'WI-0003': { status: 'planned', dependsOn: ['WI-0002'] },
    ...withFreeItem ? { 'WI-0004': { status: 'planned' } } : {},
  };
}

/** EXIT-CODES run 2: SELECT-AFTER-DEPENDENCY run 1 plus an unreadable WI-0006 record. */
function discoveryFindingItems(): Record<string, ItemSpec> {
  return { ...selectAfterDependencyItems(), 'WI-0006': { raw: '{ not json\n' } };
}

/** NOT-COMPLETE-STATUSES: WI-0001 waits on WI-0002 in the given state; WI-0003 is free. */
function notCompleteItems(dependency: ItemSpec | null): Record<string, ItemSpec> {
  return {
    'WI-0001': { status: 'planned', dependsOn: ['WI-0002'] },
    ...dependency ? { 'WI-0002': dependency } : {},
    'WI-0003': { status: 'planned' },
  };
}

const MISMATCHED_ID_RECORD = `${JSON.stringify({ workItemId: 'WI-0099', status: 'complete', title: 'Mismatched fixture' }, null, 2)}\n`;

/** UNCHANGED-SELECTION: WI-0001 complete, the given WI-0002, and a free WI-0003. */
function unchangedItems(second: ItemSpec): Record<string, ItemSpec> {
  return { 'WI-0001': { status: 'complete' }, 'WI-0002': second, 'WI-0003': { status: 'planned' } };
}

async function snapshot(root: string): Promise<Record<string, unknown>> {
  const files: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[relative(root, path)] = (await readFile(path)).toString('base64');
    }
  };
  await walk(root);
  return {
    files,
    status: await git(root, ['status', '--porcelain']),
    refs: await git(root, ['for-each-ref']),
    head: await git(root, ['symbolic-ref', 'HEAD']),
    commit: await git(root, ['rev-parse', 'HEAD']),
  };
}

describe('work-item next honors work-item dependsOn', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY
  it('WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY selects the dependency first, then the dependent once it is complete', async () => {
    const root = await createNextRepository(selectAfterDependencyItems());
    const first = await nextJson(root);
    expect(first.response.workItem?.workItemId).toBe('WI-0002');
    expect(first.code).toBe(0);
    expect(first.response).toEqual({
      schema: NEXT_SCHEMA_V3,
      selection: 'selected',
      workItem: summary('WI-0002', 'planned'),
      skipped: [{ ...summary('WI-0001', 'planned'), blockedBy: [blocker('WI-0002', 'planned')] }],
      findings: [],
    });

    await setItem(root, 'WI-0002', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: summary('WI-0001', 'planned'), skipped: [], findings: [] });
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-NOT-COMPLETE-STATUSES
  it('WI-0064-10000000_TC-NOT-COMPLETE-STATUSES blocks on every dependency state other than complete', async () => {
    const variants: Array<{ name: string; dependency: ItemSpec | null; status: string | null; selected: Summary; discoveryFinding: boolean }> = [
      ...['planned', 'active', 'accepted', 'blocked', 'implemented', 'implemented-unproven', 'deferred'].map((status) => (
        { name: status, dependency: { status }, status, selected: summary('WI-0002', status), discoveryFinding: false })),
      { name: 'request-only', dependency: { request: true }, status: 'written', selected: requestSummary('WI-0002'), discoveryFinding: false },
      { name: 'missing directory', dependency: null, status: null, selected: summary('WI-0003', 'planned'), discoveryFinding: false },
      { name: 'invalid JSON', dependency: { raw: '{ not json\n' }, status: null, selected: summary('WI-0003', 'planned'), discoveryFinding: true },
      { name: 'mismatched workItemId', dependency: { raw: MISMATCHED_ID_RECORD }, status: null, selected: summary('WI-0003', 'planned'), discoveryFinding: true },
    ];
    for (const variant of variants) {
      const root = await createNextRepository(notCompleteItems(variant.dependency));
      const { code, response } = await nextJson(root);
      expect(response.selection, variant.name).toBe('selected');
      expect(response.workItem, variant.name).toEqual(variant.selected);
      expect(response.skipped, variant.name).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: [blocker('WI-0002', variant.status)] }]);
      if (variant.discoveryFinding) {
        const discovered = await discoverWorkItems(root);
        expect(discovered.findings, variant.name).toHaveLength(1);
        expect(response.findings, variant.name).toEqual(discovered.findings);
        expect(code, variant.name).toBe(1);
      } else {
        expect(response.findings, variant.name).toEqual([]);
        expect(code, variant.name).toBe(0);
      }
    }

    const root = await createNextRepository({
      'WI-0001': { status: 'planned', dependsOn: ['WI-0002', 'WI-0004'] },
      'WI-0002': { status: 'complete' },
      'WI-0004': { status: 'planned' },
    });
    const first = await nextJson(root);
    expect(first.response.workItem?.workItemId).toBe('WI-0004');
    expect(first.response.skipped).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: [blocker('WI-0004', 'planned')] }]);
    await setItem(root, 'WI-0004', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.response.workItem).toEqual(summary('WI-0001', 'planned'));
    expect(second.response.skipped).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-DIRECT-DEPENDENCIES-ONLY
  it('WI-0064-10000000_TC-DIRECT-DEPENDENCIES-ONLY checks only direct dependencies and never skips complete items', async () => {
    const root = await createNextRepository({
      'WI-0001': { status: 'complete', dependsOn: ['WI-0003'] },
      'WI-0002': { status: 'planned', dependsOn: ['WI-0001'] },
      'WI-0003': { status: 'planned' },
    });
    const { code, response } = await nextJson(root);
    expect(code).toBe(0);
    expect(response.selection).toBe('selected');
    expect(response.workItem).toEqual(summary('WI-0002', 'planned'));
    expect(response.skipped).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-SELF-AND-CYCLE
  it('WI-0064-10000000_TC-SELF-AND-CYCLE blocks self dependencies and cycles and still terminates', async () => {
    const blocked = [
      { ...summary('WI-0001', 'planned'), blockedBy: [blocker('WI-0001', 'planned')] },
      { ...summary('WI-0002', 'planned'), blockedBy: [blocker('WI-0003', 'planned')] },
      { ...summary('WI-0003', 'planned'), blockedBy: [blocker('WI-0002', 'planned')] },
    ];
    const root = await createNextRepository(selfAndCycleItems(true));
    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response.workItem).toEqual(summary('WI-0004', 'planned'));
    expect(first.response.skipped).toEqual(blocked);

    await git(root, ['rm', '--quiet', '-r', '--', '.docs/work-items/WI-0004']);
    await git(root, ['commit', '--quiet', '-m', 'remove WI-0004']);
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'none', workItem: null, skipped: blocked, findings: [] });
  }, 10_000);

  // SDLC-TEST-CASE: WI-0064-10000000_TC-DECLARED-EDGES
  it.each([
    { name: 'duplicated entries', dependsOn: ['WI-0002', 'WI-0002'], blockers: ['WI-0002'], invalid: [] },
    { name: 'only malformed entries', dependsOn: ['not-an-id', 42], blockers: [], invalid: ['not-an-id', 42] },
    { name: 'malformed beside well-formed', dependsOn: ['not-an-id', 'WI-0002'], blockers: ['WI-0002'], invalid: ['not-an-id'] },
    { name: 'a string instead of an array', dependsOn: 'WI-0002', blockers: [], invalid: [] },
  ])('WI-0064-10000000_TC-DECLARED-EDGES uses exactly the edges declaredDependencies returns: $name', async ({ dependsOn, blockers, invalid }) => {
    const root = await createNextRepository({
      'WI-0001': { status: 'planned', dependsOn },
      'WI-0002': { status: 'planned' },
      'WI-0003': { status: 'planned' },
    });
    const discovered = await discoverWorkItems(root);
    const statuses = new Map(discovered.items.map((item) => [item.workItemId, item.status]));
    const record = JSON.parse(await readFile(join(root, '.docs/work-items/WI-0001/work-item.json'), 'utf8')) as unknown;
    const declared = declaredDependencies(record, await repositoryIdentifier(root));
    const fromDeclared = [...new Set(declared.flatMap((entry) => entry.kind === 'current' ? [entry.workItemId] : []))].filter((id) => statuses.get(id) !== 'complete');
    expect(fromDeclared).toEqual(blockers);
    // WI-0142: a malformed entry is declared as invalid, never dropped.
    expect(declared.filter((entry) => entry.kind === 'invalid').map((entry) => entry.entry)).toEqual(invalid);

    const { code, response } = await nextJson(root);
    if (invalid.length > 0) {
      // WI-0142: an item with an entry next cannot evaluate is never selected and is reported in findings.
      expect(code).toBe(1);
      expect(response.workItem).toEqual(summary('WI-0002', 'planned'));
      for (const item of response.skipped.filter((skipped) => skipped.workItemId === 'WI-0001')) {
        for (const blocker of item.blockedBy) expect(blocker.workItemId).toMatch(/^[A-Z]{1,10}-[0-9]+$/u);
      }
      const findings = response.findings.filter((finding) => finding.includes('WI-0001') && invalid.every((entry) => finding.includes(JSON.stringify(entry))));
      expect(findings, response.findings.join('\n')).toHaveLength(1);
    } else {
      expect(code).toBe(0);
      if (blockers.length === 0) expect(response.workItem).toEqual(summary('WI-0001', 'planned'));
      else expect(response.workItem).toEqual(summary('WI-0002', 'planned'));
    }
    if (blockers.length === 0) {
      expect(response.skipped).toEqual([]);
    } else {
      expect(response.skipped).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: blockers.map((workItemId) => blocker(workItemId, 'planned')) }]);
    }
    expect(response.skipped.flatMap((item) => item.blockedBy.map((blocker) => blocker.workItemId))).toEqual(fromDeclared);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-SKIPPED-REPORT
  it('WI-0064-10000000_TC-SKIPPED-REPORT reports skipped items in order with their blockers', async () => {
    const root = await createNextRepository(skippedReportItems());
    const first = await nextJson(root);
    expect({ schema: first.response.schema, skipped: first.response.skipped }).toEqual({
      schema: NEXT_SCHEMA_V3,
      skipped: [
        { ...summary('WI-0002', 'planned'), blockedBy: [blocker('WI-0009', null), blocker('WI-0003', 'implemented')] },
        { ...summary('WI-0003', 'implemented'), blockedBy: [blocker('WI-0004', 'planned')] },
      ],
    });
    expect(first.code).toBe(0);
    expect(first.response.selection).toBe('selected');
    expect(first.response.workItem).toEqual(summary('WI-0004', 'planned'));
    expect(first.response.findings).toEqual([]);

    await setItem(root, 'WI-0004', { status: 'active', dependsOn: ['WI-0003'] });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response.selection).toBe('none');
    expect(second.response.workItem).toBeNull();
    expect(second.response.skipped.map((item) => item.workItemId)).toEqual(['WI-0002', 'WI-0003', 'WI-0004', 'WI-0005']);
    expect(second.response.skipped[2]).toEqual({ ...summary('WI-0004', 'active'), blockedBy: [blocker('WI-0003', 'implemented')] });
    expect(second.response.skipped[3]).toEqual({ ...summary('WI-0005', 'planned'), blockedBy: [blocker('WI-0002', 'planned')] });
    for (const item of second.response.skipped) expect(item.blockedBy.length).toBeGreaterThan(0);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-HUMAN-OUTPUT
  it('WI-0064-10000000_TC-HUMAN-OUTPUT prints skipped items and the right selection message', async () => {
    const one = await nextLines(await createNextRepository({ 'WI-0001': { status: 'planned', dependsOn: ['WI-0002'] }, 'WI-0002': { status: 'active' } }));
    expect(one.code).toBe(0);
    expect(one.lines).toHaveLength(2);
    for (const token of ['WI-0001', 'WI-0002', 'active']) expect(one.lines[0]).toContain(token);
    expect(one.lines[0]!.startsWith('Next work item:')).toBe(false);
    expect(one.lines[1]!.startsWith('Next work item: WI-0002')).toBe(true);

    const two = await nextLines(await createNextRepository(skippedReportItems()));
    expect(two.code).toBe(0);
    expect(two.lines).toHaveLength(3);
    for (const token of ['WI-0002', 'WI-0009', 'missing', 'WI-0003', 'implemented']) expect(two.lines[0]).toContain(token);
    expect(two.lines[0]).not.toContain('WI-0004');
    for (const token of ['WI-0003', 'WI-0004', 'planned']) expect(two.lines[1]).toContain(token);
    expect(two.lines[1]).not.toContain('WI-0009');
    expect(two.lines[2]!.startsWith('Next work item: WI-0004')).toBe(true);
    for (const line of two.lines) expect(line).not.toContain('WI-0005');

    const three = await nextLines(await createNextRepository({ 'WI-0001': { status: 'planned', dependsOn: ['WI-0009'] }, 'WI-0002': { status: 'complete' } }));
    expect(three.code).toBe(0);
    expect(three.lines).toHaveLength(2);
    for (const token of ['WI-0001', 'WI-0009', 'missing']) expect(three.lines[0]).toContain(token);
    expect(three.lines[1]).not.toContain('WI-0001');
    expect(three.lines[1]).not.toContain('WI-0009');
    expect(three.lines[1]!.startsWith('Next work item:')).toBe(false);
    expect(three.lines[1]).not.toBe('No incomplete work item found.');
    expect(three.lines[1]).toContain('dependenc');

    for (const items of [{ 'WI-0001': { status: 'complete' }, 'WI-0002': { status: 'complete', dependsOn: ['WI-0009'] } }, {}] as Array<Record<string, ItemSpec>>) {
      const four = await nextLines(await createNextRepository(items));
      expect(four.code).toBe(0);
      expect(four.lines).toEqual(['No incomplete work item found.']);
    }
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-EXIT-CODES
  it('WI-0064-10000000_TC-EXIT-CODES keeps blockers out of findings and the exit code', async () => {
    const blockedOnly = await nextJson(await createNextRepository(selfAndCycleItems(false)));
    expect(blockedOnly.code).toBe(0);
    expect(blockedOnly.response.findings).toEqual([]);
    expect(blockedOnly.response.skipped.length).toBeGreaterThan(0);
    expect(blockedOnly.response.selection).toBe('none');

    const root = await createNextRepository(discoveryFindingItems());
    const withFinding = await nextJson(root);
    const discovered = await discoverWorkItems(root);
    expect(withFinding.code).toBe(1);
    expect(discovered.findings).toHaveLength(1);
    expect(withFinding.response.findings).toEqual(discovered.findings);
    for (const finding of withFinding.response.findings) {
      expect(finding).not.toContain('WI-0002');
      expect(finding).not.toContain('WI-0001');
    }
    expect(withFinding.response.workItem?.workItemId).toBe('WI-0002');
    expect(withFinding.response.skipped.map((item) => item.workItemId)).toEqual(['WI-0001']);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-UNCHANGED-SELECTION
  it.each([
    { name: 'request-only', second: { request: true } as ItemSpec },
    { name: 'planned without dependsOn', second: { status: 'planned' } as ItemSpec },
    { name: 'planned with an empty dependsOn', second: { status: 'planned', dependsOn: [] } as ItemSpec },
    { name: 'implemented without dependsOn', second: { status: 'implemented' } as ItemSpec },
  ])('WI-0064-10000000_TC-UNCHANGED-SELECTION selects a $name item as the v1 rule does', async ({ second }) => {
    const root = await createNextRepository(unchangedItems(second));
    const v1Item = (await discoverWorkItems(root)).items.find((item) => item.status !== 'complete') ?? null;
    expect(v1Item?.workItemId).toBe('WI-0002');

    const { code, response } = await nextJson(root);
    expect(code).toBe(0);
    expect(response.selection).toBe('selected');
    expect(response.workItem).toEqual(v1Item);
    expect(Object.keys(response.workItem!).sort()).toEqual(['path', 'status', 'title', 'workItemId']);
    expect(response.findings).toEqual([]);
    expect(response.skipped).toEqual([]);
    expect(JSON.stringify(response)).not.toContain('WI-0001');

    const human = await nextLines(root);
    expect(human.code).toBe(0);
    expect(human.lines).toEqual([`Next work item: WI-0002  ${v1Item!.status}  ${v1Item!.title}`]);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-READ-ONLY
  it('WI-0064-10000000_TC-READ-ONLY leaves the repository unchanged', async () => {
    const root = await createNextRepository(skippedReportItems());
    const before = await snapshot(root);
    expect(before.status).toBe('');
    await runNext(root, ['--json']);
    expect(await snapshot(root)).toEqual(before);
    await runNext(root);
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-RESPONSE-SCHEMA-V2
  it('WI-0064-10000000_TC-RESPONSE-SCHEMA-V2 conforms to the closed v2 response schema', async () => {
    const afterDependency = await createNextRepository(selectAfterDependencyItems());
    const responses: Array<[string, NextResponse]> = [['select-after-dependency run 1', (await nextJson(afterDependency)).response]];
    await setItem(afterDependency, 'WI-0002', { status: 'complete' });
    responses.push(['select-after-dependency run 2', (await nextJson(afterDependency)).response]);
    const skippedReport = (await nextJson(await createNextRepository(skippedReportItems()))).response;
    responses.push(['skipped-report run 1', skippedReport]);
    responses.push(['skipped-report run 2', (await nextJson(await createNextRepository(skippedReportBlockedItems()))).response]);
    responses.push(['missing dependency', (await nextJson(await createNextRepository(notCompleteItems(null)))).response]);
    responses.push(['request-only', (await nextJson(await createNextRepository(unchangedItems({ request: true })))).response]);
    responses.push(['nothing selected', (await nextJson(await createNextRepository(selfAndCycleItems(false)))).response]);
    responses.push(['discovery finding', (await nextJson(await createNextRepository(discoveryFindingItems()))).response]);
    expect(responses.find(([name]) => name === 'nothing selected')![1].selection).toBe('none');
    expect(responses.find(([name]) => name === 'discovery finding')![1].findings).toHaveLength(1);

    // WI-0152: the command emits v3; the v2 schema still accepts the v2 shape of each response (the v2 schema id, and
    // blockers without the v3 `dependency` and `reason`) and rejects its mutations.
    const v2Shape = (response: NextResponse): NextResponse => ({
      ...response,
      schema: NEXT_SCHEMA_V2,
      skipped: response.skipped.map((item) => ({ ...item, blockedBy: item.blockedBy.map(({ workItemId, status }) => ({ workItemId, status })) })),
    });
    for (const [name, response] of responses) {
      expect(response.schema, name).toBe(NEXT_SCHEMA_V3);
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA, v2Shape(response), packageRoot), name).toEqual([]);
    }

    const mutate = (change: (copy: Record<string, any>) => void): unknown => {
      const copy = structuredClone(v2Shape(skippedReport)) as unknown as Record<string, any>;
      change(copy);
      return copy;
    };
    const mutations: Array<[string, unknown]> = [
      ['without skipped', mutate((copy) => { delete copy.skipped; })],
      ['extra top-level property', mutate((copy) => { copy.extra = true; })],
      ['extra skipped-entry property', mutate((copy) => { copy.skipped[0].extra = true; })],
      ['extra blockedBy-entry property', mutate((copy) => { copy.skipped[0].blockedBy[0].extra = true; })],
      ['empty blockedBy', mutate((copy) => { copy.skipped[0].blockedBy = []; })],
      ['empty blockedBy status', mutate((copy) => { copy.skipped[0].blockedBy[1].status = ''; })],
      ['numeric blockedBy status', mutate((copy) => { copy.skipped[0].blockedBy[1].status = 3; })],
      ['v1 schema id', mutate((copy) => { copy.schema = NEXT_SCHEMA_V1; })],
    ];
    for (const [name, value] of mutations) {
      expect((await validateAgainstSchema(NEXT_RESPONSE_SCHEMA, value, packageRoot)).length, name).toBeGreaterThan(0);
    }
  });
});

describe('work-item next selects by priority (WI-0073)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0073-10000000_TC-NEXT-PRIORITY-ORDER
  it('WI-0073-10000000_TC-NEXT-PRIORITY-ORDER selects ready work items from urgent to nit, with medium for none and discovery order for ties', async () => {
    const root = await createNextRepository({
      'WI-0001': { status: 'planned', priority: 'nit' },
      'WI-0002': { status: 'planned', priority: 'low' },
      'WI-0003': { status: 'planned' },
      'WI-0004': { status: 'planned', priority: 'high' },
      'WI-0005': { status: 'planned', priority: 'urgent' },
      'WI-0006': { status: 'planned', priority: 'medium' },
    });
    const priorities: Record<string, string | undefined> = {
      'WI-0001': 'nit', 'WI-0002': 'low', 'WI-0003': undefined, 'WI-0004': 'high', 'WI-0005': 'urgent', 'WI-0006': 'medium',
    };
    const selected: string[] = [];
    for (let run = 0; run < 7; run += 1) {
      const { code, response } = await nextJson(root);
      expect(code, `run ${run + 1}`).toBe(0);
      expect(response.skipped, `run ${run + 1}`).toEqual([]);
      expect(response.findings, `run ${run + 1}`).toEqual([]);
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA_V3, response, packageRoot), `run ${run + 1}`).toEqual([]);
      if (response.selection === 'none') {
        expect(response.workItem).toBeNull();
        break;
      }
      const id = response.workItem!.workItemId;
      expect(response.workItem).toEqual(summary(id, 'planned'));
      selected.push(id);
      const priority = priorities[id];
      await setItem(root, id, priority === undefined ? { status: 'complete' } : { status: 'complete', priority });
    }
    expect(selected).toEqual(['WI-0005', 'WI-0004', 'WI-0003', 'WI-0006', 'WI-0002', 'WI-0001']);
  });

  // SDLC-TEST-CASE: WI-0073-10000000_TC-NEXT-REQUEST-PRIORITY
  it('WI-0073-10000000_TC-NEXT-REQUEST-PRIORITY takes a request-only work item priority from its front matter', async () => {
    const root = await createNextRepository({
      'WI-0001': { request: true },
      'WI-0002': { status: 'planned' },
      'WI-0003': { request: true, priority: 'high' },
    });
    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response.selection).toBe('selected');
    expect(first.response.workItem).toEqual(requestSummary('WI-0003'));
    expect(first.response.skipped).toEqual([]);

    await setItem(root, 'WI-0003', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response.selection).toBe('selected');
    expect(second.response.workItem).toEqual(requestSummary('WI-0001'));
    expect(second.response.skipped).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0073-10000000_TC-NEXT-BLOCKED-PRIORITY
  it('WI-0073-10000000_TC-NEXT-BLOCKED-PRIORITY never selects a blocked high-priority work item and reports skipped items in priority order', async () => {
    const root = await createNextRepository({
      'WI-0001': { status: 'planned', priority: 'high', dependsOn: ['WI-0004'] },
      'WI-0002': { status: 'planned', priority: 'urgent', dependsOn: ['WI-0004'] },
      'WI-0003': { status: 'planned' },
      'WI-0004': { status: 'planned', priority: 'low' },
    });
    const blocked = (status: string) => [
      { ...summary('WI-0002', 'planned'), blockedBy: [blocker('WI-0004', status)] },
      { ...summary('WI-0001', 'planned'), blockedBy: [blocker('WI-0004', status)] },
    ];
    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: summary('WI-0003', 'planned'), skipped: blocked('planned'), findings: [] });

    await setItem(root, 'WI-0003', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: summary('WI-0004', 'planned'), skipped: blocked('planned'), findings: [] });

    await setItem(root, 'WI-0004', { status: 'complete', priority: 'low' });
    const third = await nextJson(root);
    expect(third.code).toBe(0);
    expect(third.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: summary('WI-0002', 'planned'), skipped: [], findings: [] });
  });
});

/** A repository ID that is never the fixture repository's own. */
const OTHER_REPOSITORY = 'example.invalid/other/repository';

/** The global work-item reference form of reference/v1. */
function globalWorkItemReference(repositoryId: string, workItemId: string): string {
  return `sdlc://repo/${encodeURIComponent(repositoryId)}/${workItemId}#work-item.json%23work-item/${workItemId}`;
}

describe('work-item next with global dependsOn entries', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0142-10000000_TC-NEXT-UNEVALUABLE-ENTRY
  it('WI-0142-10000000_TC-NEXT-UNEVALUABLE-ENTRY does not select an item whose dependency it cannot evaluate and reports it in findings', async () => {
    for (const entry of ['not-a-work-item', globalWorkItemReference(OTHER_REPOSITORY, 'WI-0001')]) {
      const root = await createNextRepository({ 'WI-0001': { status: 'planned', dependsOn: [entry] } });
      const { code, response } = await nextJson(root);
      expect(response.selection, entry).toBe('none');
      expect(response.workItem, entry).toBeNull();
      if (entry === 'not-a-work-item') {
        expect(code, entry).toBe(1);
        expect(response.skipped, entry).toEqual([]);
        expect(response.findings.filter((finding) => finding.includes('WI-0001') && finding.includes(entry)), response.findings.join('\n')).toHaveLength(1);
      } else {
        // WI-0152: a dependency on another repository's work item is a blocker, unavailable without a registry, not a finding.
        expect(code, entry).toBe(0);
        expect(response.skipped, entry).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0001', dependency: entry, status: null, reason: 'unavailable' }] }]);
        expect(response.findings, entry).toEqual([]);
      }
    }
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-NEXT-CURRENT-REPOSITORY
  it('WI-0142-10000000_TC-NEXT-CURRENT-REPOSITORY treats a global reference to the current repository as the bare ID', async () => {
    const root = await createNextRepository({ 'WI-0001': { status: 'planned' }, 'WI-0002': { status: 'planned' } });
    const entry = globalWorkItemReference(await repositoryIdentifier(root), 'WI-0002');
    await setItem(root, 'WI-0001', { status: 'planned', dependsOn: [entry] });
    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response).toEqual({
      schema: NEXT_SCHEMA_V3,
      selection: 'selected',
      workItem: summary('WI-0002', 'planned'),
      // WI-0152: the blocker reports the entry as declared.
      skipped: [{ ...summary('WI-0001', 'planned'), blockedBy: [blocker('WI-0002', 'planned', entry)] }],
      findings: [],
    });

    await setItem(root, 'WI-0002', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: summary('WI-0001', 'planned'), skipped: [], findings: [] });
  });
});

// WI-0152: dependencies on other repositories' work items, read from the primary branch of the checkout that the
// `repositories` registry of the configuration names, and the v3 response that reports every blocker as declared.
const WORK_ITEM_V4 = 'https://schemas.handschuh.dev/sdlc/work-item/v4';

/** A work-item/v4 record with the given dependsOn, written as raw text so it carries its schema. */
function v4Item(workItemId: string, status: string, dependsOn: readonly unknown[]): ItemSpec {
  return { raw: `${JSON.stringify({ schema: WORK_ITEM_V4, workItemId, status, title: `Fixture ${workItemId}`, dependsOn }, null, 2)}\n` };
}

/** Write one work item's record into the working tree without committing it. */
async function writeUncommitted(root: string, workItemId: string, spec: ItemSpec): Promise<void> {
  for (const [path, content] of Object.entries(itemFiles(workItemId, spec))) await writeFile(join(root, path), content);
}

/** The global work-item reference to `workItemId` of the fixture repository at `root`. */
async function referenceTo(root: string, workItemId: string): Promise<string> {
  return globalWorkItemReference(await repositoryIdentifier(root), workItemId);
}

/** `work-item next --json` through main() with the registry in HOME, checked against the core selection given the same registry. */
async function nextJsonWith(root: string, registry: Readonly<Record<string, string>>): Promise<{ code: number; response: NextResponse }> {
  const result = await runNext(root, ['--json'], registry);
  const response = JSON.parse(result.stdout.join('\n')) as NextResponse;
  const core = await nextWorkItem(root, { repositories: registry });
  expect(response, 'main() response equals the core selection').toEqual(JSON.parse(JSON.stringify(core)));
  return { code: result.code, response };
}

/** TC-NEXT-FOREIGN-COMPLETE: B's WI-0002 complete on master and active in B's working tree; A's WI-0003 complete only in A's working tree. */
async function foreignCompleteRun(): Promise<{ code: number; response: NextResponse }> {
  const foreign = await createNextRepository({ 'WI-0002': { status: 'complete' } });
  await writeUncommitted(foreign, 'WI-0002', { status: 'active' });
  const root = await createNextRepository({
    'WI-0001': v4Item('WI-0001', 'planned', [await referenceTo(foreign, 'WI-0002'), 'WI-0003']),
    'WI-0003': { status: 'active' },
  });
  await writeUncommitted(root, 'WI-0003', { status: 'complete' });
  return nextJsonWith(root, { other: foreign });
}

/** TC-NEXT-FOREIGN-BLOCKED: the three runs, with the entry each run declares. */
async function foreignBlockedRuns(): Promise<Array<{ name: string; entry: string; code: number; response: NextResponse }>> {
  const runs: Array<{ name: string; entry: string; code: number; response: NextResponse }> = [];

  const incomplete = await createNextRepository({ 'WI-0002': { status: 'active' } });
  await writeUncommitted(incomplete, 'WI-0002', { status: 'complete' });
  const incompleteEntry = await referenceTo(incomplete, 'WI-0002');
  const first = await createNextRepository({ 'WI-0001': v4Item('WI-0001', 'planned', [incompleteEntry]) });
  runs.push({ name: 'incomplete', entry: incompleteEntry, ...await nextJsonWith(first, { other: incomplete }) });

  const missing = await createNextRepository({ 'WI-0009': { status: 'complete' } });
  const missingEntry = await referenceTo(missing, 'WI-0002');
  const second = await createNextRepository({ 'WI-0001': v4Item('WI-0001', 'planned', [missingEntry]) });
  runs.push({ name: 'missing', entry: missingEntry, ...await nextJsonWith(second, { other: missing }) });

  const unregistered = await createNextRepository({ 'WI-0002': { status: 'complete' } });
  const unavailableEntry = await referenceTo(unregistered, 'WI-0002');
  const third = await createNextRepository({ 'WI-0001': v4Item('WI-0001', 'planned', [unavailableEntry]) });
  runs.push({ name: 'unavailable', entry: unavailableEntry, ...await nextJsonWith(third, { self: third }) });
  return runs;
}

/** Collapse runs of whitespace, so assertions on SKILL.md prose do not depend on line wrapping. */
function flatText(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

describe('work-item next with dependencies on other repositories (WI-0152)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0152-10000000_TC-NEXT-FOREIGN-COMPLETE
  it('WI-0152-10000000_TC-NEXT-FOREIGN-COMPLETE is satisfied by a foreign dependency complete on its primary branch, and reads local statuses from the working tree', async () => {
    const { code, response } = await foreignCompleteRun();
    expect(code).toBe(0);
    expect(response.selection).toBe('selected');
    expect(response.workItem).toEqual(summary('WI-0001', 'planned'));
    expect(response.skipped).toEqual([]);
    expect(response.findings).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0152-10000000_TC-NEXT-FOREIGN-BLOCKED
  it('WI-0152-10000000_TC-NEXT-FOREIGN-BLOCKED blocks on an incomplete, missing or unavailable foreign dependency with a reason and no finding', async () => {
    const expected: Record<string, { status: string | null; reason: string }> = {
      incomplete: { status: 'active', reason: 'incomplete' },
      missing: { status: null, reason: 'missing' },
      unavailable: { status: null, reason: 'unavailable' },
    };
    for (const { name, entry, code, response } of await foreignBlockedRuns()) {
      expect(code, name).toBe(0);
      expect(response.selection, name).toBe('none');
      expect(response.workItem, name).toBeNull();
      expect(response.findings, name).toEqual([]);
      expect(response.skipped, name).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0002', dependency: entry, ...expected[name] }] }]);
    }
  });

  // SDLC-TEST-CASE: WI-0152-10000000_TC-NEXT-RESPONSE-SCHEMA-V3
  it('WI-0152-10000000_TC-NEXT-RESPONSE-SCHEMA-V3 conforms to the closed v3 contract, which carries each blocker as declared', async () => {
    const responses: Array<[string, NextResponse]> = [['foreign complete', (await foreignCompleteRun()).response]];
    for (const run of await foreignBlockedRuns()) responses.push([`foreign ${run.name}`, run.response]);

    const foreign = await createNextRepository({ 'WI-0004': { status: 'planned' } });
    const root = await createNextRepository({ 'WI-0001': { status: 'planned' }, 'WI-0002': { status: 'active' }, 'WI-0003': { status: 'active' } });
    const entries = ['WI-0002', await referenceTo(root, 'WI-0003'), await referenceTo(foreign, 'WI-0004')];
    await setItem(root, 'WI-0001', v4Item('WI-0001', 'planned', entries));
    const declared = (await nextJsonWith(root, { other: foreign })).response;
    responses.push(['declared entries', declared]);

    for (const [name, response] of responses) {
      expect(response.schema, name).toBe(NEXT_SCHEMA_V3);
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA_V3, response, packageRoot), name).toEqual([]);
    }
    const blockers = declared.skipped.find((item) => item.workItemId === 'WI-0001')!.blockedBy as unknown as Array<Record<string, unknown>>;
    expect(blockers.map((blocker) => blocker.dependency)).toEqual(entries);
    expect(blockers.map((blocker) => blocker.workItemId)).toEqual(['WI-0002', 'WI-0003', 'WI-0004']);

    const mutate = (change: (copy: Record<string, any>) => void): unknown => {
      const copy = structuredClone(declared) as unknown as Record<string, any>;
      change(copy);
      return copy;
    };
    const index = declared.skipped.findIndex((item) => item.workItemId === 'WI-0001');
    const mutations: Array<[string, unknown]> = [
      ['blocker without dependency', mutate((copy) => { delete copy.skipped[index].blockedBy[0].dependency; })],
      ['blocker with an unknown reason', mutate((copy) => { copy.skipped[index].blockedBy[0].reason = 'blocked'; })],
      ['blocker with an extra property', mutate((copy) => { copy.skipped[index].blockedBy[0].extra = true; })],
      ['v2 schema id', mutate((copy) => { copy.schema = NEXT_SCHEMA_V2; })],
    ];
    for (const [name, value] of mutations) {
      expect((await validateAgainstSchema(NEXT_RESPONSE_SCHEMA_V3, value, packageRoot)).length, name).toBeGreaterThan(0);
    }
  });

  // SDLC-TEST-CASE: WI-0152-10000000_TC-NEXT-DECLARED-OUTPUT
  it('WI-0152-10000000_TC-NEXT-DECLARED-OUTPUT names each blocker as declared, and an invalid entry keeps its finding', async () => {
    const foreign = await createNextRepository({ 'WI-0009': { status: 'complete' } });
    const root = await createNextRepository({ 'WI-0001': { status: 'planned' }, 'WI-0002': { status: 'active' }, 'WI-0003': { status: 'active' } });
    const current = await referenceTo(root, 'WI-0003');
    const unregistered = globalWorkItemReference(OTHER_REPOSITORY, 'WI-0007');
    const absent = await referenceTo(foreign, 'WI-0008');
    await setItem(root, 'WI-0001', v4Item('WI-0001', 'planned', ['WI-0002', current, unregistered, absent]));
    const human = await runNext(root, [], { other: foreign });
    expect(human.code).toBe(0);
    const line = human.stdout.join('\n').split('\n').find((text) => text.startsWith('Skipped WI-0001'));
    expect(line, human.stdout.join('\n')).toBeDefined();
    for (const token of ['WI-0002 (active)', 'WI-0003 (active)', `${OTHER_REPOSITORY}/WI-0007 (repository unavailable)`, 'other/WI-0008 (missing)']) {
      expect(line).toContain(token);
    }

    const taskReference = `sdlc://repo/${encodeURIComponent(OTHER_REPOSITORY)}/WI-0009-20000000#task/WI-0009-20000000`;
    const invalid = await createNextRepository({
      'WI-0001': v4Item('WI-0001', 'planned', [taskReference]),
      'WI-0005': v4Item('WI-0005', 'planned', [unregistered]),
    });
    const { code, response } = await nextJsonWith(invalid, { other: foreign });
    expect(code).toBe(1);
    expect(response.selection).toBe('none');
    expect(response.findings).toHaveLength(1);
    expect(response.findings[0]).toContain('WI-0001');
    expect(response.findings[0]).toContain(taskReference);
    expect(response.findings.filter((finding) => finding.includes('WI-0005'))).toEqual([]);
    expect(response.skipped.map((item) => item.workItemId)).toEqual(['WI-0005']);
  });

  // SDLC-TEST-CASE: WI-0152-10000000_TC-SKILL-GUIDANCE
  it('WI-0152-10000000_TC-SKILL-GUIDANCE documents how work-item next and dispatch handle dependencies on other repositories', async () => {
    const skill = await readFile(join(packageRoot, 'SKILL.md'), 'utf8');
    const row = flatText(skill.split('\n').find((text) => text.startsWith('| `work-item next` |')) ?? '');
    expect(row).toMatch(/another repository's work item must be `complete` on that repository's primary branch/u);
    const section = flatText(skill.slice(skill.indexOf('### Dependencies, references, and ordering'), skill.indexOf('## 6. Task processing')));
    for (const statement of [
      '`work-item next` reads a dependency on another repository\'s work item through the `repositories` registry',
      'from the primary branch of the registered checkout, not its working tree',
      'the statuses of the current repository\'s work items are read from its working tree',
      'a missing work item or an unavailable repository blocks',
      'the `cli-work-item-next/v3` response',
      'the entry as declared, its status and its reason',
      '`cli-work-item-next/v2` is unchanged',
      'Dispatch classifies a work item `blocked` while any `dependsOn` entry is not complete on the primary branch of its own repository',
      'lists the blocking entries as declared',
      'with its cause',
      'A global reference to the current repository counts as its bare ID',
      'Nothing is fetched',
    ]) {
      expect(section, statement).toContain(statement);
    }
    expect(section).toMatch(/`work-item next` does not select a work item whose `dependsOn` holds an entry it cannot evaluate[^.]*`findings`/u);
    expect(section).not.toContain('cli-work-item-next/v2` JSON response');
  });
});

describe('work-item next waits for the work items a request declares (WI-0156)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0156-10000000_TC-NEXT-UNPLANNED-DEPENDENCY
  it('WI-0156-10000000_TC-NEXT-UNPLANNED-DEPENDENCY skips a request while a declared dependency has no work-item.json, and only for the declaration', async () => {
    const root = await createNextRepository({
      'WI-0001': { status: 'planned' },
      'WI-0002': { request: true, priority: 'medium' },
      'WI-0003': { status: 'planned' },
      'WI-0004': { request: true, priority: 'high', dependsOn: ['WI-0002', 'WI-0003', 'WI-0009'] },
      'WI-0005': { request: true, priority: 'high', body: 'Depends on WI-0002, which is request-only.\n' },
    });
    const waiting = {
      ...requestSummary('WI-0004'),
      blockedBy: [{ workItemId: 'WI-0002', dependency: 'WI-0002', status: 'written', reason: 'incomplete' }, blocker('WI-0009', null)],
    };

    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: requestSummary('WI-0005'), skipped: [waiting], findings: [] });
    expect(first.response.skipped.flatMap((item) => item.blockedBy.map((entry) => entry.workItemId))).not.toContain('WI-0003');
    expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA_V3, first.response, packageRoot)).toEqual([]);

    const human = await nextLines(root);
    expect(human.code).toBe(0);
    expect(human.lines).toContain('Skipped WI-0004  written: waiting on WI-0002 (written), WI-0009 (missing)');

    await setItem(root, 'WI-0005', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: summary('WI-0001', 'planned'), skipped: [waiting], findings: [] });
  });

  // SDLC-TEST-CASE: WI-0156-10000000_TC-NEXT-PLANNED-DEPENDENCY
  it('WI-0156-10000000_TC-NEXT-PLANNED-DEPENDENCY selects a request once its declared dependencies are planned but not complete', async () => {
    const root = await createNextRepository({
      'WI-0001': { request: true, priority: 'medium' },
      'WI-0002': { status: 'planned' },
      'WI-0003': { request: true, priority: 'high', dependsOn: ['WI-0001', 'WI-0009'] },
    });
    const before = await nextJson(root);
    expect(before.response.workItem).toEqual(requestSummary('WI-0001'));
    expect(before.response.skipped.map((item) => item.workItemId)).toEqual(['WI-0003']);

    await mkdir(join(root, '.docs', 'work-items', 'WI-0009'), { recursive: true });
    await setItem(root, 'WI-0001', { status: 'planned' });
    await setItem(root, 'WI-0009', { status: 'planned' });
    const after = await nextJson(root);
    expect(after.code).toBe(0);
    expect(after.response).toEqual({ schema: NEXT_SCHEMA_V3, selection: 'selected', workItem: requestSummary('WI-0003'), skipped: [], findings: [] });
  });
});

describe('work-item next passes over withdrawn work items (WI-0143)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0143-10000000_TC-NEXT-PASSES-OVER-WITHDRAWN
  it('WI-0143-10000000_TC-NEXT-PASSES-OVER-WITHDRAWN passes over withdrawn items and keeps their dependants blocked', async () => {
    const root = await createNextRepository({
      'WI-0002': { status: 'withdrawn', priority: 'urgent' },
      'WI-0003': { status: 'planned', priority: 'medium' },
      'WI-0004': { status: 'planned', priority: 'high', dependsOn: ['WI-0002'] },
    });
    await mkdir(join(root, '.docs', 'work-items', 'WI-0001'), { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', 'WI-0001', 'work-item-request.md'), '---\ntitle: Request WI-0001\npriority: urgent\nstatus: withdrawn\n---\n\nFixture request body.\n');
    await git(root, ['add', '--', '.']);
    await git(root, ['commit', '--quiet', '-m', 'withdrawn request']);

    const { code, response } = await nextJson(root);
    expect(code).toBe(0);
    expect(response).toEqual({
      schema: NEXT_SCHEMA_V3,
      selection: 'selected',
      workItem: summary('WI-0003', 'planned'),
      skipped: [{ ...summary('WI-0004', 'planned'), blockedBy: [blocker('WI-0002', 'withdrawn')] }],
      findings: [],
    });
  });
});

describe('work-item next passes over abandoned work items (WI-0135)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0135-10000000_TC-NEXT-PASSES-OVER
  it('WI-0135-10000000_TC-NEXT-PASSES-OVER passes over abandoned work items and keeps their dependants blocked', async () => {
    const root = await createNextRepository({
      'WI-0001': { status: 'abandoned', priority: 'high' },
      'WI-0002': { status: 'planned', dependsOn: ['WI-0001'] },
      'WI-0003': { status: 'planned', priority: 'medium' },
    });
    const { code, response } = await nextJson(root);
    expect(code).toBe(0);
    expect(response.selection).toBe('selected');
    expect(response.workItem).toEqual(summary('WI-0003', 'planned'));
    expect(response.skipped.some((entry) => entry.workItemId === 'WI-0001')).toBe(false);
    expect(response.skipped).toEqual([{ ...summary('WI-0002', 'planned'), blockedBy: [blocker('WI-0001', 'abandoned')] }]);
    expect(response.findings).toEqual([]);
  });
});

describe('work-item next passes over rejected requests (WI-0265)', { timeout: 120_000 }, () => {
  /** A front-matter request with a priority, the given decision, and optionally a `dependsOn`. */
  function decidedRequest(workItemId: string, priority: string, decision: 'accepted' | 'rejected', dependsOn: readonly string[] = []): string {
    const depends = dependsOn.length === 0 ? '' : `dependsOn:\n${dependsOn.map((id) => `  - ${id}\n`).join('')}`;
    return `---\ntitle: Request ${workItemId}\npriority: ${priority}\n${depends}acceptance:\n  decision: ${decision}\n  reason: The request is ${decision}.\n  guidelinesVersion: 2\n  decidedBy: sdlc-request-acceptor\n  decidedAt: 2026-12-01T18:00:00Z\n---\n\nFixture request body.\n`;
  }

  // SDLC-TEST-CASE: WI-0265-10000000_TC-NEXT-PASSES-OVER-REJECTED
  it('WI-0265-10000000_TC-NEXT-PASSES-OVER-REJECTED passes over a rejected request and keeps its dependant blocked', async () => {
    const root = await createNextRepository({});
    const requests: Readonly<Record<string, string>> = {
      'WI-0001': decidedRequest('WI-0001', 'urgent', 'rejected'),
      'WI-0002': decidedRequest('WI-0002', 'high', 'accepted', ['WI-0001']),
      'WI-0003': decidedRequest('WI-0003', 'medium', 'accepted'),
    };
    for (const [workItemId, content] of Object.entries(requests)) {
      await mkdir(join(root, '.docs', 'work-items', workItemId), { recursive: true });
      await writeFile(join(root, '.docs', 'work-items', workItemId, 'work-item-request.md'), content);
    }
    await git(root, ['add', '--', '.']);
    await git(root, ['commit', '--quiet', '-m', 'decided requests']);

    const { code, response } = await nextJson(root);
    const request = (workItemId: string, status: string): Summary => ({ ...requestSummary(workItemId), status });
    expect(code).toBe(0);
    expect(response).toEqual({
      schema: NEXT_SCHEMA_V3,
      selection: 'selected',
      workItem: request('WI-0003', 'accepted'),
      skipped: [{ ...request('WI-0002', 'accepted'), blockedBy: [blocker('WI-0001', 'rejected')] }],
      findings: [],
    });
    expect(JSON.stringify(response.skipped.map((entry) => entry.workItemId))).not.toContain('WI-0001');
  });
});

describe('work-item next prints its findings in human output (WI-0176)', { timeout: 120_000 }, () => {
  const BROKEN = '{ not json\n';

  /** FIX-FINDINGS-REPOS: the four repositories whose report has findings, built with createNextRepository. */
  const findingsRepositories: ReadonlyArray<readonly [string, () => Record<string, ItemSpec>]> = [
    ['lone invalid record', () => ({ 'WI-0001': { raw: BROKEN } })],
    ['selectable item and unreadable record', discoveryFindingItems],
    ['lone unevaluable dependsOn entry', () => ({ 'WI-0001': { status: 'planned', dependsOn: ['not-a-work-item'] } })],
    ['two unreadable records', () => ({ 'WI-0001': { raw: BROKEN }, 'WI-0002': { raw: BROKEN } })],
  ];

  // SDLC-TEST-CASE: WI-0176-10000000_TC-FINDINGS-ON-STDERR
  it('WI-0176-10000000_TC-FINDINGS-ON-STDERR prints every finding on stderr, one line each, in report order, with exit 1', async () => {
    for (const [name, items] of findingsRepositories) {
      const root = await createNextRepository(items());
      const { response } = await nextJson(root);
      expect(response.findings.length, name).toBeGreaterThan(0);
      const human = await runNext(root);
      expect(human.code, name).toBe(1);
      expect(human.stderr, name).toHaveLength(response.findings.length);
      human.stderr.forEach((line, index) => {
        expect(line, name).not.toContain('\n');
        expect(line, name).toContain(response.findings[index]);
      });
      for (const finding of response.findings) expect(human.stdout.join('\n'), name).not.toContain(finding);
    }
    const two = await nextJson(await createNextRepository(findingsRepositories[3]![1]()));
    expect(two.response.findings).toHaveLength(2);
  });

  // SDLC-TEST-CASE: WI-0176-10000000_TC-STDOUT-AND-EXIT-UNCHANGED
  it('WI-0176-10000000_TC-STDOUT-AND-EXIT-UNCHANGED keeps the skipped, selection, and waiting lines and the exit codes', async () => {
    const clean = await runNext(await createNextRepository(selectAfterDependencyItems()));
    expect(clean.code).toBe(0);
    expect(clean.stderr).toEqual([]);
    const withFinding = await runNext(await createNextRepository({ ...selectAfterDependencyItems(), 'WI-0006': { raw: BROKEN } }));
    expect(withFinding.code).toBe(1);
    expect(withFinding.stderr).toHaveLength(1);
    expect(withFinding.stdout).toEqual(clean.stdout);
    expect(clean.stdout.at(-1)).toMatch(/^Next work item: WI-0002 /);

    const blocked = await runNext(await createNextRepository({ ...selfAndCycleItems(false), 'WI-0006': { raw: BROKEN } }));
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toHaveLength(1);
    expect(blocked.stdout.filter((line) => line.startsWith('Skipped '))).toHaveLength(3);
    expect(blocked.stdout.at(-1)).toBe('No work item is ready: every remaining work item is waiting on dependencies.');

    const waiting = await runNext(await createNextRepository(selfAndCycleItems(false)));
    expect(waiting.code).toBe(0);
    expect(waiting.stderr).toEqual([]);
    expect(waiting.stdout.at(-1)).toBe('No work item is ready: every remaining work item is waiting on dependencies.');
    const complete = await runNext(await createNextRepository({ 'WI-0001': { status: 'complete' } }));
    expect([complete.code, complete.stderr]).toEqual([0, []]);
  });

  // SDLC-TEST-CASE: WI-0176-10000000_TC-NO-SELECTION-LINE
  it('WI-0176-10000000_TC-NO-SELECTION-LINE says no work item could be selected because of the findings', async () => {
    for (const index of [0, 2]) {
      const [name, items] = findingsRepositories[index]!;
      const human = await runNext(await createNextRepository(items()));
      expect(human.stdout, name).toHaveLength(1);
      const [line] = human.stdout;
      expect(line, name).not.toBe('No incomplete work item found.');
      expect(line, name).not.toMatch(/^Next work item:/);
      expect(line, name).toContain('selected');
      expect(line, name).toContain('finding');
    }
    for (const items of [{ 'WI-0001': { status: 'complete' } }, {}] as Array<Record<string, ItemSpec>>) {
      const human = await runNext(await createNextRepository(items));
      expect(human.code).toBe(0);
      expect(human.stdout).toEqual(['No incomplete work item found.']);
    }
  });

  // SDLC-TEST-CASE: WI-0176-10000000_TC-HELP-STDERR
  it('WI-0176-10000000_TC-HELP-STDERR states in the help that findings are printed on stderr in human output', async () => {
    const root = await createNextRepository({});
    const help = await runNext(root, ['--help']);
    expect(help.code).toBe(0);
    const text = `${help.stdout.join('\n')}\n`;
    const sentences = text.replace(/\s+/g, ' ').split(/(?<=\.) /);
    expect(sentences.some((sentence) => /finding/i.test(sentence) && /stderr/i.test(sentence) && /human output|without `?--json/i.test(sentence))).toBe(true);
    expect(text).toBe(await readFile(join(packageRoot, 'tests', 'fixtures', 'cli-help', 'work-item-next.txt'), 'utf8'));
  });

  // SDLC-TEST-CASE: WI-0176-10000000_TC-JSON-UNCHANGED
  it('WI-0176-10000000_TC-JSON-UNCHANGED keeps the --json response with findings and prints nothing on stderr', async () => {
    for (const [name, items] of findingsRepositories) {
      const root = await createNextRepository(items());
      const run = await runNext(root, ['--json']);
      expect(run.code, name).toBe(1);
      expect(run.stderr, name).toEqual([]);
      expect(run.stdout, name).toHaveLength(1);
      const response = JSON.parse(run.stdout[0]!) as NextResponse;
      expect(response, name).toEqual(JSON.parse(JSON.stringify(await nextWorkItem(root))));
      expect(response.findings.length, name).toBeGreaterThan(0);
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA_V3, response, packageRoot), name).toEqual([]);
      const v2Shape = {
        ...response,
        schema: NEXT_SCHEMA_V2,
        skipped: response.skipped.map((item) => ({ ...item, blockedBy: item.blockedBy.map(({ workItemId, status }) => ({ workItemId, status })) })),
      };
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA, v2Shape, packageRoot), name).toEqual([]);
    }
  });
});
