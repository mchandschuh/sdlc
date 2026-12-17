import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/main.js';

// WI-0307: work-item summary reports the status `withdrawn` of a withdrawn request. The cases run the CLI in
// process through `main` in temporary Git repositories; they read no repository .docs data, HOME or configuration.

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];
const REQUEST_BODY = 'Request body line.\n';
const DECISION_REASON = 'A local read-only report command is inside SCOPE-1.';
const ACCEPTANCE_BLOCK = `acceptance:
  decision: accepted
  reason: "${DECISION_REASON}"
  clauses:
    - SCOPE-1
    - ROADMAP-2
  guidelinesVersion: 4
  decidedBy: sdlc-request-acceptor
  decidedAt: 2026-12-01T18:00:00Z
`;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

/** A temporary repository on master with a local identity and one commit. */
async function createRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-work-item-summary-wi0307-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'work-item-summary-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'work-item summary tests']);
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await git(root, ['add', '--', 'README.md']);
  await git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

async function writeFixture(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

function requestPath(workItemId: string): string {
  return `.docs/work-items/${workItemId}/work-item-request.md`;
}

/** A request-only document: `withdrawn` adds `status: withdrawn`, `decided` adds an acceptance mapping. */
function requestDocument({ withdrawn = false, decided = false }: { withdrawn?: boolean; decided?: boolean }): string {
  const statusLine = withdrawn ? 'status: withdrawn\n' : '';
  const acceptance = decided ? ACCEPTANCE_BLOCK : '';
  return `---\ntitle: Request under test\npriority: high\n${statusLine}${acceptance}---\n\n${REQUEST_BODY}`;
}

interface RunResult {
  readonly code: number;
  /** Captured stdout, split into lines; empty when nothing was written. */
  readonly stdout: string[];
  readonly stderr: string;
}

/** Run the CLI from `cwd` with captured console output. */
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

async function summary(root: string, workItemId: string, json = false): Promise<RunResult> {
  return run(['work-item', 'summary', '--work-item', workItemId, ...(json ? ['--json'] : [])], root);
}

interface SummaryReport {
  readonly status: string;
  readonly [key: string]: unknown;
}

function summaryReport(result: RunResult): SummaryReport {
  return JSON.parse(result.stdout.join('\n')) as SummaryReport;
}

interface ListReport {
  readonly items: Array<{ workItemId: string; status: string }>;
}

function listStatus(result: RunResult, workItemId: string): string | undefined {
  const report = JSON.parse(result.stdout.join('\n')) as ListReport;
  return report.items.find((item) => item.workItemId === workItemId)?.status;
}

describe('WI-0307 work-item summary status of a request', { timeout: 60_000 }, () => {
  // SDLC-TEST-CASE: WI-0307-10000000_TC-SUMMARY-WITHDRAWN-PLAIN
  it('WI-0307-10000000_TC-SUMMARY-WITHDRAWN-PLAIN prints Status: withdrawn for a withdrawn request, with and without a decision', async () => {
    const withdrawn = await createRepository();
    await writeFixture(withdrawn, requestPath('WI-0001'), requestDocument({ withdrawn: true }));
    const plain = await summary(withdrawn, 'WI-0001');
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toEqual(['WI-0001: Request under test', 'Status: withdrawn', '', 'Tasks: none', '', 'Request body line.']);

    const decidedWithdrawn = await createRepository();
    await writeFixture(decidedWithdrawn, requestPath('WI-0001'), requestDocument({ withdrawn: true, decided: true }));
    const decidedPlain = await summary(decidedWithdrawn, 'WI-0001');
    expect(decidedPlain.code).toBe(0);
    expect(decidedPlain.stderr).toBe('');
    expect(decidedPlain.stdout).toEqual([
      'WI-0001: Request under test',
      'Status: withdrawn',
      'Decision: accepted',
      `Reason: ${DECISION_REASON}`,
      'Clauses: SCOPE-1, ROADMAP-2',
      'Guidelines version: 4',
      'Decided by: sdlc-request-acceptor',
      'Decided at: 2026-12-01T18:00:00Z',
      '',
      'Tasks: none',
      '',
      'Request body line.',
    ]);

    // The decided request without the status key differs only in its Status line.
    const decidedWritten = await createRepository();
    await writeFixture(decidedWritten, requestPath('WI-0001'), requestDocument({ decided: true }));
    const reference = await summary(decidedWritten, 'WI-0001');
    expect(reference.stdout).toContain('Status: written');
    expect(decidedPlain.stdout).toEqual(reference.stdout.map((line) => (line === 'Status: written' ? 'Status: withdrawn' : line)));
  });

  // SDLC-TEST-CASE: WI-0307-10000000_TC-SUMMARY-WITHDRAWN-JSON
  it('WI-0307-10000000_TC-SUMMARY-WITHDRAWN-JSON reports status withdrawn in JSON, agrees with work-item list, and differs from the request without the key only in status', async () => {
    for (const decided of [false, true]) {
      const withdrawnRoot = await createRepository();
      await writeFixture(withdrawnRoot, requestPath('WI-0001'), requestDocument({ withdrawn: true, decided }));
      const writtenRoot = await createRepository();
      await writeFixture(writtenRoot, requestPath('WI-0001'), requestDocument({ decided }));

      const json = await summary(withdrawnRoot, 'WI-0001', true);
      expect(json.code, `decided ${decided}`).toBe(0);
      expect(json.stderr, `decided ${decided}`).toBe('');
      const reference = await summary(writtenRoot, 'WI-0001', true);
      expect(reference.code, `decided ${decided}`).toBe(0);
      expect(reference.stderr, `decided ${decided}`).toBe('');
      const report = summaryReport(json);
      expect(report.status, `decided ${decided}`).toBe('withdrawn');
      expect(summaryReport(reference).status, `decided ${decided}`).toBe('written');

      const list = await run(['work-item', 'list', '--json'], withdrawnRoot);
      expect(list.code, `decided ${decided}`).toBe(0);
      expect(list.stderr, `decided ${decided}`).toBe('');
      expect(listStatus(list, 'WI-0001'), `decided ${decided}`).toBe('withdrawn');
      expect(report.status, `decided ${decided}`).toBe(listStatus(list, 'WI-0001'));

      const { status: _withdrawnStatus, ...withoutStatus } = report;
      const { status: _writtenStatus, ...referenceWithoutStatus } = summaryReport(reference);
      expect(withoutStatus, `decided ${decided}`).toEqual(referenceWithoutStatus);
    }
  });

  // SDLC-TEST-CASE: WI-0307-10000000_TC-SUMMARY-WRITTEN-UNCHANGED
  it('WI-0307-10000000_TC-SUMMARY-WRITTEN-UNCHANGED keeps status written for a request without the status key', async () => {
    const root = await createRepository();
    await writeFixture(root, requestPath('WI-0001'), requestDocument({}));

    const plain = await summary(root, 'WI-0001');
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toEqual(['WI-0001: Request under test', 'Status: written', '', 'Tasks: none', '', 'Request body line.']);

    const json = await summary(root, 'WI-0001', true);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe('');
    expect(summaryReport(json).status).toBe('written');
  });
});
