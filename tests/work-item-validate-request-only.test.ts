import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { validateAgainstSchema } from '../src/core/work-item-validation.js';

/** Paths returned by every mkdtemp call in this file's module graph, including validateWorkItem's own call. */
const mkdtempRecorder = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    mkdtemp: async (...args: Parameters<typeof original.mkdtemp>) => {
      const created = await original.mkdtemp(...args);
      mkdtempRecorder.paths.push(String(created));
      return created;
    },
  };
});

const execFileAsync = promisify(execFile);
const VALIDATION_DIRECTORY_PREFIX = 'sdlc-work-item-validation-';
const temporaryDirectories: string[] = [];
const WORK_ITEM_VALIDATION_RESPONSE_SCHEMA = 'sdlc-work-item-validation/v2/sdlc-work-item-validation.schema.json';

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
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

/** Assert the defined missing-record response: exit 1, no stdout, and one single-line stderr message without ENOENT. */
function expectOneLineError(result: RunResult, label: string): string {
  expect(result.code, label).toBe(1);
  expect(result.stdout, label).toEqual([]);
  expect(result.stderr, label).toHaveLength(1);
  const message = result.stderr[0] ?? '';
  expect(message.split('\n'), label).toHaveLength(1);
  expect(message, label).not.toContain('ENOENT');
  return message;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A minimal qualified work-item v3 record built inline. */
function qualifiedRecord(root: string, workItemId: string): Record<string, unknown> {
  const requestText = `# Request ${workItemId}\n\nRequest body.`;
  return {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v3',
    workItemId,
    status: 'planned',
    title: `Fixture ${workItemId}`,
    objective: `Fixture objective of ${workItemId}.`,
    repository: { root, authority: 'local' },
    context: {
      mergeTarget: { branch: 'master' },
      branch: { name: `${workItemId}-fixture`, created: false, rationale: 'Fixture context branch.' },
    },
    request: { source: 'conversation', text: requestText, sha256: sha256(requestText) },
    scope: [{ name: 'fixture-scope', description: `Fixture scope of ${workItemId}.`, reason: 'Fixture scope reason.' }],
    nonGoals: [{ name: 'fixture-non-goal', description: 'Fixture non-goal.', reason: 'Fixture non-goal reason.', forbiddenFileWrites: [], forbiddenFileReads: [] }],
    requirements: {
      items: [{
        id: `${workItemId}_REQ_001`,
        name: 'fixture-requirement',
        description: `Fixture requirement of ${workItemId}.`,
        reason: 'Fixture requirement reason.',
        acceptanceCriteria: [{ id: `${workItemId}_REQ_001_AC_001`, description: `Fixture acceptance criterion of ${workItemId}.` }],
      }],
    },
    stepsPath: `.docs/work-items/${workItemId}/steps/`,
    versionSuggestion: { impact: 'revision', rationale: 'Fixture rationale.', disclaimer: 'Fixture disclaimer.' },
  };
}

/**
 * FIX-CLI-VALIDATE-REPO: a temporary repository on master with request-only WI-0001, WI-0002 holding a request and a
 * steps file but no work-item.json, and qualified WI-0003 built inline. WI-0009 has no directory. No repository data
 * is copied.
 */
async function createValidateRepository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-validate-request-only-')));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'validate-request-only-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'validate request-only tests']);
  const workItems = join(root, '.docs', 'work-items');
  await mkdir(join(workItems, 'WI-0001'), { recursive: true });
  await writeFile(join(workItems, 'WI-0001', 'work-item-request.md'), '# Request WI-0001\n\nRequest body.\n');
  await mkdir(join(workItems, 'WI-0002', 'steps'), { recursive: true });
  await writeFile(join(workItems, 'WI-0002', 'work-item-request.md'), '# Request WI-0002\n\nRequest body.\n');
  await writeFile(join(workItems, 'WI-0002', 'steps', 'WI-0002-10000000-draft.yaml'), 'draft: true\n');
  await mkdir(join(workItems, 'WI-0003', 'steps'), { recursive: true });
  await writeFile(join(workItems, 'WI-0003', 'work-item.json'), `${JSON.stringify(qualifiedRecord(root, 'WI-0003'), null, 2)}\n`);
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

describe('work-item validate for work items without work-item.json', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0049-10000000_TC-VALIDATE-REQUEST-ONLY-RESPONSE
  it('WI-0049-10000000_TC-VALIDATE-REQUEST-ONLY-RESPONSE reports a request-only work item from work-item validate and task validate with a defined error', async () => {
    const root = await createValidateRepository();
    const runs: Record<string, readonly string[]> = {
      'work-item validate --json': ['work-item', 'validate', '--work-item', 'WI-0001', '--repository-root', root, '--json'],
      'work-item validate': ['work-item', 'validate', '--work-item', 'WI-0001', '--repository-root', root],
      'task validate --json': ['task', 'validate', '--task', 'WI-0001-10000000', '--repository-root', root, '--json'],
    };
    for (const [label, args] of Object.entries(runs)) {
      const message = expectOneLineError(await run(args), label);
      expect(message, label).toContain('WI-0001');
      expect(message, label).toContain('.docs/work-items/WI-0001/work-item-request.md');
      expect(message, label).toContain('request-only');
    }
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-VALIDATE-MISSING-RECORD-RESPONSES
  it('WI-0049-10000000_TC-VALIDATE-MISSING-RECORD-RESPONSES reports missing work items and missing records with defined errors', async () => {
    const root = await createValidateRepository();
    const cases: Record<string, string> = {
      'WI-0009': 'Work item not found: WI-0009',
      'WI-0002': 'Work item record not found: .docs/work-items/WI-0002/work-item.json',
      'wi-1': 'Invalid work-item ID: wi-1',
    };
    for (const [workItemId, expected] of Object.entries(cases)) {
      const message = expectOneLineError(await run(['work-item', 'validate', '--work-item', workItemId, '--repository-root', root, '--json']), workItemId);
      expect(message, workItemId).toContain(expected);
    }
  });

  // SDLC-TEST-CASE: WI-0049-10000000_TC-VALIDATE-QUALIFIED-UNCHANGED
  it('WI-0049-10000000_TC-VALIDATE-QUALIFIED-UNCHANGED keeps the validation report for a qualified work item unchanged', async () => {
    const root = await createValidateRepository();
    const result = await run(['work-item', 'validate', '--work-item', 'WI-0003', '--repository-root', root, '--json']);
    expect(result.code, [...result.stdout, ...result.stderr].join('\n')).toBe(0);
    const report = JSON.parse(result.stdout.join('\n')) as { valid: boolean; objectCount: number };
    expect(report.valid).toBe(true);
    expect(report.objectCount).toBeGreaterThanOrEqual(1);
    await expect(validateAgainstSchema(WORK_ITEM_VALIDATION_RESPONSE_SCHEMA, report)).resolves.toEqual([]);
  });
});

interface TmpdirRun {
  readonly result: RunResult;
  readonly validationDirectories: string[];
  readonly temporaryRoot: string;
}

/** Run main() with TMPDIR set to a fresh empty temporary directory D, restoring TMPDIR afterwards, even on failure. */
async function runWithTmpdir(args: readonly string[]): Promise<TmpdirRun> {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-validate-tmpdir-')));
  temporaryDirectories.push(temporaryRoot);
  const previous = process.env.TMPDIR;
  mkdtempRecorder.paths.length = 0;
  let result: RunResult;
  try {
    process.env.TMPDIR = temporaryRoot;
    result = await run(args);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
  expect(process.env.TMPDIR).toBe(previous);
  const validationDirectories = mkdtempRecorder.paths.filter((path) => basename(path).startsWith(VALIDATION_DIRECTORY_PREFIX));
  return { result, validationDirectories, temporaryRoot };
}

/** Assert that the validation directory was created directly under D and that neither it nor a sibling remains. */
async function expectCreatedUnderAndRemoved(run: TmpdirRun): Promise<void> {
  const output = [...run.result.stdout, ...run.result.stderr].join('\n');
  expect(run.validationDirectories, output).toHaveLength(1);
  const [created] = run.validationDirectories;
  expect(dirname(created ?? ''), output).toBe(run.temporaryRoot);
  expect(existsSync(created ?? ''), output).toBe(false);
  const leftovers = (await readdir(run.temporaryRoot)).filter((name) => name.startsWith(VALIDATION_DIRECTORY_PREFIX));
  expect(leftovers, output).toEqual([]);
}

describe('work-item validate temporary directory', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0117-10000000_TC-VALIDATE-UNDER-TMPDIR
  it('WI-0117-10000000_TC-VALIDATE-UNDER-TMPDIR creates the validation temporary directory under TMPDIR and removes it after a passing run', async () => {
    const root = await createValidateRepository();
    const tmpdirRun = await runWithTmpdir(['work-item', 'validate', '--work-item', 'WI-0003', '--repository-root', root, '--json']);
    expect(tmpdirRun.result.code, [...tmpdirRun.result.stdout, ...tmpdirRun.result.stderr].join('\n')).toBe(0);
    const report = JSON.parse(tmpdirRun.result.stdout.join('\n')) as { valid: boolean };
    expect(report.valid).toBe(true);
    await expectCreatedUnderAndRemoved(tmpdirRun);
  });

  // SDLC-TEST-CASE: WI-0117-10000000_TC-FAILED-VALIDATE-CLEANS-TMPDIR
  it('WI-0117-10000000_TC-FAILED-VALIDATE-CLEANS-TMPDIR removes the validation temporary directory under TMPDIR after a failing run', async () => {
    const root = await createValidateRepository();
    // WI-0004 has a work-item.json that the schema rejects (no objective), so validation fails after the directory exists.
    const { objective: _objective, ...invalidRecord } = qualifiedRecord(root, 'WI-0004');
    await mkdir(join(root, '.docs', 'work-items', 'WI-0004', 'steps'), { recursive: true });
    await writeFile(join(root, '.docs', 'work-items', 'WI-0004', 'work-item.json'), `${JSON.stringify(invalidRecord, null, 2)}\n`);
    await git(root, ['add', '--', '.docs/work-items/WI-0004/work-item.json']);
    await git(root, ['commit', '--quiet', '-m', 'invalid fixture']);
    const tmpdirRun = await runWithTmpdir(['work-item', 'validate', '--work-item', 'WI-0004', '--repository-root', root, '--json']);
    expect(tmpdirRun.result.code, [...tmpdirRun.result.stdout, ...tmpdirRun.result.stderr].join('\n')).not.toBe(0);
    const report = JSON.parse(tmpdirRun.result.stdout.join('\n')) as { valid: boolean };
    expect(report.valid).toBe(false);
    await expectCreatedUnderAndRemoved(tmpdirRun);
  });
});
