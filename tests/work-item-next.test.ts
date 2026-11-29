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

/** One fixture work item: a work-item.json record, a request-only directory, or raw work-item.json text. */
type ItemSpec =
  | { readonly status: string; readonly dependsOn?: unknown; readonly workItemId?: string; readonly priority?: string }
  | { readonly request: true; readonly priority?: string }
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
    const request = spec.priority === undefined
      ? `# Request ${workItemId}\n\nFixture request body.\n`
      : `---\ntitle: Request ${workItemId}\npriority: ${spec.priority}\n---\n\nFixture request body.\n`;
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
}

/** Run `sdlc work-item next` through main() inside the fixture with an empty HOME and no SDLC_CONFIG. */
async function runNext(root: string, args: readonly string[] = []): Promise<RunResult> {
  const stdout: string[] = [];
  const home = await temporaryDirectory('sdlc-work-item-next-home-');
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SDLC_CONFIG: process.env.SDLC_CONFIG };
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const originalCwd = process.cwd();
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.SDLC_CONFIG;
    process.chdir(root);
    const code = await main(['work-item', 'next', ...args]);
    return { code, stdout };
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
  readonly status: string | null;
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
      schema: NEXT_SCHEMA_V2,
      selection: 'selected',
      workItem: summary('WI-0002', 'planned'),
      skipped: [{ ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0002', status: 'planned' }] }],
      findings: [],
    });

    await setItem(root, 'WI-0002', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V2, selection: 'selected', workItem: summary('WI-0001', 'planned'), skipped: [], findings: [] });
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
      expect(response.skipped, variant.name).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0002', status: variant.status }] }]);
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
    expect(first.response.skipped).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0004', status: 'planned' }] }]);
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
      { ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0001', status: 'planned' }] },
      { ...summary('WI-0002', 'planned'), blockedBy: [{ workItemId: 'WI-0003', status: 'planned' }] },
      { ...summary('WI-0003', 'planned'), blockedBy: [{ workItemId: 'WI-0002', status: 'planned' }] },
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
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V2, selection: 'none', workItem: null, skipped: blocked, findings: [] });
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
      expect(response.skipped).toEqual([{ ...summary('WI-0001', 'planned'), blockedBy: blockers.map((workItemId) => ({ workItemId, status: 'planned' })) }]);
    }
    expect(response.skipped.flatMap((item) => item.blockedBy.map((blocker) => blocker.workItemId))).toEqual(fromDeclared);
  });

  // SDLC-TEST-CASE: WI-0064-10000000_TC-SKIPPED-REPORT
  it('WI-0064-10000000_TC-SKIPPED-REPORT reports skipped items in order with their blockers', async () => {
    const root = await createNextRepository(skippedReportItems());
    const first = await nextJson(root);
    expect({ schema: first.response.schema, skipped: first.response.skipped }).toEqual({
      schema: NEXT_SCHEMA_V2,
      skipped: [
        { ...summary('WI-0002', 'planned'), blockedBy: [{ workItemId: 'WI-0009', status: null }, { workItemId: 'WI-0003', status: 'implemented' }] },
        { ...summary('WI-0003', 'implemented'), blockedBy: [{ workItemId: 'WI-0004', status: 'planned' }] },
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
    expect(second.response.skipped[2]).toEqual({ ...summary('WI-0004', 'active'), blockedBy: [{ workItemId: 'WI-0003', status: 'implemented' }] });
    expect(second.response.skipped[3]).toEqual({ ...summary('WI-0005', 'planned'), blockedBy: [{ workItemId: 'WI-0002', status: 'planned' }] });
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

    for (const [name, response] of responses) {
      expect(response.schema, name).toBe(NEXT_SCHEMA_V2);
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA, response, packageRoot), name).toEqual([]);
    }

    const mutate = (change: (copy: Record<string, any>) => void): unknown => {
      const copy = structuredClone(skippedReport) as unknown as Record<string, any>;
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
      expect(await validateAgainstSchema(NEXT_RESPONSE_SCHEMA, response, packageRoot), `run ${run + 1}`).toEqual([]);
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
      { ...summary('WI-0002', 'planned'), blockedBy: [{ workItemId: 'WI-0004', status }] },
      { ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0004', status }] },
    ];
    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response).toEqual({ schema: NEXT_SCHEMA_V2, selection: 'selected', workItem: summary('WI-0003', 'planned'), skipped: blocked('planned'), findings: [] });

    await setItem(root, 'WI-0003', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V2, selection: 'selected', workItem: summary('WI-0004', 'planned'), skipped: blocked('planned'), findings: [] });

    await setItem(root, 'WI-0004', { status: 'complete', priority: 'low' });
    const third = await nextJson(root);
    expect(third.code).toBe(0);
    expect(third.response).toEqual({ schema: NEXT_SCHEMA_V2, selection: 'selected', workItem: summary('WI-0002', 'planned'), skipped: [], findings: [] });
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
      expect(code, entry).toBe(1);
      expect(response.selection, entry).toBe('none');
      expect(response.workItem, entry).toBeNull();
      expect(response.skipped, entry).toEqual([]);
      expect(response.findings.filter((finding) => finding.includes('WI-0001') && finding.includes(entry)), response.findings.join('\n')).toHaveLength(1);
    }
  });

  // SDLC-TEST-CASE: WI-0142-10000000_TC-NEXT-CURRENT-REPOSITORY
  it('WI-0142-10000000_TC-NEXT-CURRENT-REPOSITORY treats a global reference to the current repository as the bare ID', async () => {
    const root = await createNextRepository({ 'WI-0001': { status: 'planned' }, 'WI-0002': { status: 'planned' } });
    await setItem(root, 'WI-0001', { status: 'planned', dependsOn: [globalWorkItemReference(await repositoryIdentifier(root), 'WI-0002')] });
    const first = await nextJson(root);
    expect(first.code).toBe(0);
    expect(first.response).toEqual({
      schema: NEXT_SCHEMA_V2,
      selection: 'selected',
      workItem: summary('WI-0002', 'planned'),
      skipped: [{ ...summary('WI-0001', 'planned'), blockedBy: [{ workItemId: 'WI-0002', status: 'planned' }] }],
      findings: [],
    });

    await setItem(root, 'WI-0002', { status: 'complete' });
    const second = await nextJson(root);
    expect(second.code).toBe(0);
    expect(second.response).toEqual({ schema: NEXT_SCHEMA_V2, selection: 'selected', workItem: summary('WI-0001', 'planned'), skipped: [], findings: [] });
  });
});
