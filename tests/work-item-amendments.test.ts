import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

const execFileAsync = promisify(execFile);
const AMENDMENTS_SCHEMA_PATH = 'sdlc-cli-work-item-amendments/v1/sdlc-cli-work-item-amendments.schema.json';
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function writeFixture(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

interface FixtureRequirement {
  readonly id: string;
  readonly criteria: readonly string[];
  readonly amends?: ReadonlyArray<{ ref: string; kind: 'amends' | 'supersedes'; reason: string }>;
  readonly history?: ReadonlyArray<{ previousDescription: string; reason: string; conflictRefs?: readonly string[] }>;
}

async function writeWorkItem(root: string, workItemId: string, status: string, requirements: readonly FixtureRequirement[]): Promise<void> {
  const record = {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4',
    workItemId,
    status,
    title: `Fixture ${workItemId}`,
    requirements: {
      items: requirements.map((requirement) => ({
        id: requirement.id,
        name: 'fixture-requirement',
        description: `Description of ${requirement.id}.`,
        reason: 'Fixture.',
        ...(requirement.amends ? { amends: requirement.amends } : {}),
        ...(requirement.history ? { amendmentHistory: requirement.history } : {}),
        acceptanceCriteria: requirement.criteria.map((id) => ({ id, description: `Description of ${id}.` })),
      })),
    },
  };
  await writeFixture(root, `.docs/work-items/${workItemId}/work-item.json`, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * FIX-AMENDMENTS-REPO: a temporary repository on master where complete WI-0001 has requirement WI-0001_REQ_001
 * (criterion WI-0001_REQ_001_AC_001) and WI-0001_REQ_002 (criteria WI-0001_REQ_002_AC_001 and _AC_002); complete
 * WI-0002's requirement amends WI-0001_REQ_001 and supersedes WI-0001_REQ_002_AC_002; planned WI-0003's requirement
 * supersedes WI-0001_REQ_002_AC_001; active WI-0004's requirement has an amendmentHistory entry whose conflictRefs
 * names WI-0001_REQ_002. WI-0005 is request-only.
 */
async function createAmendmentsRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-amendments-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'work-item-amendments-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'work-item amendments tests']);
  await writeWorkItem(root, 'WI-0001', 'complete', [
    { id: 'WI-0001_REQ_001', criteria: ['WI-0001_REQ_001_AC_001'] },
    { id: 'WI-0001_REQ_002', criteria: ['WI-0001_REQ_002_AC_001', 'WI-0001_REQ_002_AC_002'] },
  ]);
  await writeWorkItem(root, 'WI-0002', 'complete', [{
    id: 'WI-0002_REQ_001',
    criteria: ['WI-0002_REQ_001_AC_001'],
    amends: [
      { ref: 'WI-0001_REQ_001', kind: 'amends', reason: 'The first requirement changes.' },
      { ref: 'WI-0001_REQ_002_AC_002', kind: 'supersedes', reason: 'The second criterion is replaced.' },
    ],
  }]);
  await writeWorkItem(root, 'WI-0003', 'planned', [{
    id: 'WI-0003_REQ_001',
    criteria: ['WI-0003_REQ_001_AC_001'],
    amends: [{ ref: 'WI-0001_REQ_002_AC_001', kind: 'supersedes', reason: 'A later plan replaces it.' }],
  }]);
  await writeWorkItem(root, 'WI-0004', 'active', [{
    id: 'WI-0004_REQ_001',
    criteria: ['WI-0004_REQ_001_AC_001'],
    history: [{ previousDescription: 'The old wording.', reason: 'To agree with WI-0001.', conflictRefs: ['WI-0001_REQ_002'] }],
  }]);
  await writeFixture(root, '.docs/work-items/WI-0005/work-item-request.md', '# Request-only fixture\n\nNot qualified.\n');
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string;
}

async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.length === 0 ? [] : stdout.join('\n').split('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    log.mockRestore();
    error.mockRestore();
  }
}

async function amendments(root: string, workItemId: string, json: boolean): Promise<RunResult> {
  return run(['work-item', 'amendments', '--work-item', workItemId, ...(json ? ['--json'] : [])], root);
}

interface ItemReport {
  id: string;
  kind: string;
  inForce: boolean;
  followedInstead: Array<{ workItemId: string; status: string; requirementId: string; kind: string; reason: string }>;
  amendmentHistory: Array<{ previousDescription: string; reason: string; conflictRefs: string[] }>;
  amendedBy: Array<{ workItemId: string; status: string; requirementId: string; kind: string; reason: string }>;
  namedConflictingBy: Array<{ workItemId: string; status: string; id: string; reason: string }>;
}

interface Report {
  workItemId: string;
  items: ItemReport[];
  amends: Array<{ requirementId: string; ref: string; kind: string; reason: string; targetWorkItemId: string; targetStatus: string; targetFound: boolean }>;
}

async function jsonReport(root: string, workItemId: string): Promise<Report> {
  const result = await amendments(root, workItemId, true);
  expect(result.code, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout.join('\n')) as Report;
  expect(await validateAgainstSchema(AMENDMENTS_SCHEMA_PATH, parsed), workItemId).toEqual([]);
  return parsed;
}

async function snapshot(root: string): Promise<{ files: Record<string, string>; status: string; refs: string }> {
  const files: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git' || directory !== root) await walk(path);
      } else {
        files[relative(root, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
      }
    }
  };
  await walk(root);
  return {
    files,
    status: await git(root, ['status', '--porcelain', '--untracked-files=all']),
    refs: await git(root, ['show-ref']),
  };
}

describe('work-item amendments command (WI-0259)', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0259-10000000_TC-AMENDMENTS-VIEW
  it('WI-0259-10000000_TC-AMENDMENTS-VIEW reports both directions, the history and what is in force, and changes nothing', async () => {
    const root = await createAmendmentsRepository();
    const before = await snapshot(root);

    const first = await jsonReport(root, 'WI-0001');
    const item = (id: string): ItemReport => {
      const found = first.items.find((candidate) => candidate.id === id);
      expect(found, id).toBeDefined();
      return found!;
    };
    expect(first.items.map((entry) => entry.id)).toEqual([
      'WI-0001_REQ_001', 'WI-0001_REQ_001_AC_001', 'WI-0001_REQ_002', 'WI-0001_REQ_002_AC_001', 'WI-0001_REQ_002_AC_002',
    ]);

    // Amended by a complete work item: the requirement and, through it, its criterion are not in force.
    for (const id of ['WI-0001_REQ_001', 'WI-0001_REQ_001_AC_001']) {
      expect(item(id).inForce, id).toBe(false);
      expect(item(id).followedInstead, id).toEqual([expect.objectContaining({ workItemId: 'WI-0002', status: 'complete', requirementId: 'WI-0002_REQ_001', kind: 'amends', reason: 'The first requirement changes.' })]);
    }
    expect(item('WI-0001_REQ_001').amendedBy).toEqual([expect.objectContaining({ ref: 'WI-0001_REQ_001', workItemId: 'WI-0002' })]);
    expect(item('WI-0001_REQ_001_AC_001').amendedBy, 'the criterion shows the amendment of its requirement').toEqual([expect.objectContaining({ ref: 'WI-0001_REQ_001', workItemId: 'WI-0002' })]);

    // Superseded by a complete work item: the criterion is out of force; its requirement stays in force.
    expect(item('WI-0001_REQ_002_AC_002').inForce).toBe(false);
    expect(item('WI-0001_REQ_002_AC_002').followedInstead).toEqual([expect.objectContaining({ workItemId: 'WI-0002', status: 'complete', requirementId: 'WI-0002_REQ_001', kind: 'supersedes' })]);

    // Superseded by a planned work item: still in force, and listed.
    expect(item('WI-0001_REQ_002_AC_001').inForce).toBe(true);
    expect(item('WI-0001_REQ_002_AC_001').followedInstead).toEqual([]);
    expect(item('WI-0001_REQ_002_AC_001').amendedBy).toEqual([
      expect.objectContaining({ workItemId: 'WI-0003', status: 'planned', requirementId: 'WI-0003_REQ_001', kind: 'supersedes', reason: 'A later plan replaces it.' }),
    ]);

    // Named as conflicting by an active work item's history entry: in force.
    expect(item('WI-0001_REQ_002').inForce).toBe(true);
    expect(item('WI-0001_REQ_002').namedConflictingBy).toEqual([{ workItemId: 'WI-0004', status: 'active', id: 'WI-0004_REQ_001', reason: 'To agree with WI-0001.' }]);
    expect(item('WI-0001_REQ_002').amendedBy).toEqual([]);
    expect(first.amends, 'WI-0001 declares no links').toEqual([]);

    const second = await jsonReport(root, 'WI-0002');
    expect(second.amends).toEqual([
      { requirementId: 'WI-0002_REQ_001', ref: 'WI-0001_REQ_001', kind: 'amends', reason: 'The first requirement changes.', targetWorkItemId: 'WI-0001', targetStatus: 'complete', targetFound: true },
      { requirementId: 'WI-0002_REQ_001', ref: 'WI-0001_REQ_002_AC_002', kind: 'supersedes', reason: 'The second criterion is replaced.', targetWorkItemId: 'WI-0001', targetStatus: 'complete', targetFound: true },
    ]);
    expect(second.items.every((entry) => entry.inForce)).toBe(true);

    const fourth = await jsonReport(root, 'WI-0004');
    expect(fourth.items.find((entry) => entry.id === 'WI-0004_REQ_001')?.amendmentHistory).toEqual([
      { previousDescription: 'The old wording.', reason: 'To agree with WI-0001.', conflictRefs: ['WI-0001_REQ_002'] },
    ]);

    const plain = await amendments(root, 'WI-0001', false);
    expect(plain.code).toBe(0);
    const text = plain.stdout.join('\n');
    for (const needle of ['WI-0001_REQ_001', 'WI-0002_REQ_001', 'WI-0003_REQ_001', 'WI-0004_REQ_001', 'WI-0002', 'WI-0003', 'WI-0004']) expect(text, needle).toContain(needle);
    expect(plain.stdout.find((line) => line.startsWith('WI-0001_REQ_002_AC_001'))).toContain('in force');
    expect(plain.stdout.find((line) => line.startsWith('WI-0001_REQ_001 '))).toContain('not in force');

    expect(await snapshot(root), 'files, status and refs are unchanged').toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0259-10000000_TC-AMENDMENTS-VIEW-REFUSED
  it('WI-0259-10000000_TC-AMENDMENTS-VIEW-REFUSED refuses a missing or request-only work item and a missing --work-item', async () => {
    const root = await createAmendmentsRepository();
    for (const [workItemId, named] of [['WI-0099', 'WI-0099'], ['WI-0005', 'WI-0005']] as const) {
      for (const json of [false, true]) {
        const result = await amendments(root, workItemId, json);
        expect(result.code, `${workItemId} json=${json}`).toBe(1);
        expect(result.stdout, `${workItemId} json=${json}`).toEqual([]);
        expect(result.stderr.split('\n'), `${workItemId} json=${json}`).toHaveLength(1);
        expect(result.stderr).toContain(named);
      }
    }
    for (const args of [['work-item', 'amendments'], ['work-item', 'amendments', '--json']]) {
      const result = await run(args, root);
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.stdout, args.join(' ')).toEqual([]);
    }
  });
});
