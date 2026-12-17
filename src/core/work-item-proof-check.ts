/**
 * `sdlc work-item proof-check` (WI-0323): the fail-without-change proof of one work item, as a read-only report.
 *
 * It reads the work item's context branch and the primary branch from Git, builds a temporary detached worktree at
 * the branch tip, restores to their merge-base content every path the branch changed that is neither a recorded
 * test path nor under `.docs/work-items/<ID>/`, and runs each recorded test of an executable test case there, by its
 * recorded path and selector. A recorded test that passes in the restored tree passes without the production change.
 * It changes nothing in the checkout it runs in and removes its worktree on every path out.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import YAML from 'yaml';
import { DiscoveryError } from './discovery.js';
import { findTestDeclarations, type TestDeclaration } from './test-declarations.js';

export const PROOF_CHECK_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-proof-check/v1';

/** The time limit of one recorded test run when the caller gives none. */
export const DEFAULT_TIME_LIMIT_MS = 120_000;

export type ProofCheckResult = 'fails' | 'passes-without-change' | 'not-run';

export interface ProofCheckTestCase {
  /** The `testCaseRef` of the testImplementations entry, as recorded. */
  readonly testCaseRef: string;
  readonly path: string | null;
  readonly selector: string | null;
  readonly result: ProofCheckResult;
  /** Why a `not-run` was not run; null for the other two results. */
  readonly reason: string | null;
  /** Tests declared in the recorded path at the merge base; null when the path is not a file there. */
  readonly mergeBaseCount: number | null;
  /** Tests declared in the recorded path at the tip; null when the path is not a file there. */
  readonly tipCount: number | null;
}

export interface ProofCheckRemovedTest {
  readonly path: string;
  readonly title: string;
  readonly fullName: string;
}

export interface ProofCheckLowerCount {
  readonly testCaseRef: string;
  readonly path: string;
  readonly mergeBaseCount: number;
  readonly tipCount: number;
}

export interface ProofCheckCommand {
  readonly command: string;
  /** The exit code; null when the process was killed or could not start. */
  readonly exitCode: number | null;
}

export interface ProofCheckReport {
  readonly schema: typeof PROOF_CHECK_SCHEMA;
  readonly workItemId: string;
  readonly primaryBranch: string;
  readonly branch: string;
  readonly mergeBase: string;
  readonly tip: string;
  readonly testCases: readonly ProofCheckTestCase[];
  readonly summary: { readonly fails: number; readonly passesWithoutChange: number; readonly notRun: number };
  readonly removedTests: readonly ProofCheckRemovedTest[];
  readonly lowerCounts: readonly ProofCheckLowerCount[];
  readonly commands: readonly ProofCheckCommand[];
}

/** The command that runs one recorded test in the temporary worktree. */
export interface ProofCheckInvocation {
  readonly command: string;
  readonly args: readonly string[];
}

export interface ProofCheckOptions {
  /** The time limit of one recorded test run, in milliseconds. */
  readonly timeLimitMs?: number;
  /**
   * Replaces the repository's own test runner (vitest), for tests that need no real runner. The invocation is run
   * in the temporary worktree; a missing node_modules is then not a missing dependency.
   */
  readonly runner?: (worktree: string, path: string, pattern: string) => ProofCheckInvocation;
}

const MAX_CAPTURE = 4 * 1024 * 1024;
const TEST_FILE = /\.[cm]?[jt]sx?$/u;
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

interface Captured {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly spawnError: string | null;
}

/** The environment of every child process: the Git variables of a caller would point Git at another repository. */
function childEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (name.startsWith('VITEST') || name.startsWith('GIT_DIR') || name === 'GIT_WORK_TREE' || name === 'GIT_INDEX_FILE' || name === 'GIT_COMMON_DIR' || name === 'GIT_PREFIX' || name === 'GIT_OBJECT_DIRECTORY') delete environment[name];
  }
  delete environment.NODE_ENV;
  return environment;
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function quote(argument: string): string {
  return /^[A-Za-z0-9_@%+=:,./^$|()\\-]+$/u.test(argument) ? argument : JSON.stringify(argument);
}

class Recorder {
  readonly commands: ProofCheckCommand[] = [];

  /** Run a process, record it with its exit code, and capture its standard output. A time limit stops its whole process group. */
  async run(command: string, args: readonly string[], options: { cwd?: string; input?: string; timeLimitMs?: number; env?: NodeJS.ProcessEnv; label?: string } = {}): Promise<Captured> {
    const captured = await new Promise<Captured>((resolveRun) => {
      let stdout = '';
      let timedOut = false;
      let settled = false;
      const child = spawn(command, [...args], { cwd: options.cwd, env: options.env ?? childEnvironment(), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const finish = (value: Captured): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolveRun(value);
      };
      const timer = options.timeLimitMs === undefined ? undefined : setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, options.timeLimitMs);
      child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < MAX_CAPTURE) stdout += chunk.toString('utf8'); });
      child.stderr.on('data', () => undefined);
      child.stdin.on('error', () => undefined);
      child.on('error', (error) => finish({ exitCode: null, timedOut, stdout, spawnError: error.message }));
      // 'close' waits for the output streams, which a killed process group closes too.
      child.on('close', (code) => finish({ exitCode: timedOut ? null : code, timedOut, stdout, spawnError: null }));
      child.stdin.end(options.input ?? '');
    });
    this.commands.push({ command: options.label ?? [command, ...args].map(quote).join(' '), exitCode: captured.exitCode });
    return captured;
  }
}

class GitReader {
  constructor(private readonly recorder: Recorder, private readonly root: string) {}

  /** Run `git -C <root> <args>`; the output on success, null on a non-zero exit. */
  async read(args: readonly string[]): Promise<string | null> {
    const run = await this.recorder.run('git', ['-C', this.root, ...args]);
    return run.exitCode === 0 ? run.stdout : null;
  }

  /** The text of `path` at `revision`, null when it is not a file there. */
  async show(revision: string, path: string): Promise<string | null> {
    return this.read(['show', `${revision}:${path}`]);
  }
}

interface RecordedEntry {
  readonly testCaseRef: string;
  readonly path: string | null;
  readonly selector: string | null;
}

interface ChangedPath {
  readonly status: string;
  readonly path: string;
}

const object = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

/** A recorded path in repository-relative form; null for an absolute path or one that leaves the repository. */
function normalizedPath(path: string): string | null {
  const normalized = posix.normalize(path).replace(/^\.\//u, '');
  if (isAbsolute(path) || normalized === '..' || normalized.startsWith('../') || normalized === '.') return null;
  return normalized;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The main checkout of the repository: the first worktree `git worktree list` names. */
async function mainCheckout(git: GitReader): Promise<string | null> {
  const listing = await git.read(['worktree', 'list', '--porcelain']);
  const first = listing?.split('\n').find((line) => line.startsWith('worktree '));
  return first === undefined ? null : first.slice('worktree '.length);
}

/** The result of one recorded test run, read from the exit code and the runner's JSON report when there is one. */
function classify(run: Captured, selector: string, path: string, limitMs: number): { result: ProofCheckResult; reason: string | null } {
  if (run.spawnError !== null) return { result: 'not-run', reason: `the test runner could not be started: ${oneLine(run.spawnError)}` };
  if (run.timedOut) return { result: 'not-run', reason: `the run of the test "${selector}" in ${path} exceeded the time limit of ${Math.round(limitMs / 100) / 10} s` };
  if (run.exitCode === 0) {
    let report: unknown;
    try {
      report = JSON.parse(run.stdout.slice(Math.max(0, run.stdout.indexOf('{'))));
    } catch {
      report = null;
    }
    const passed = object(report)?.numPassedTests;
    if (typeof passed === 'number' && passed === 0) return { result: 'not-run', reason: `the runner ran no test for the selector "${selector}" in ${path}` };
    return { result: 'passes-without-change', reason: null };
  }
  return { result: 'fails', reason: null };
}

async function removeWorktree(recorder: Recorder, git: GitReader, root: string, temporary: string, worktree: string): Promise<void> {
  try {
    await unlink(join(worktree, 'node_modules'));
  } catch {
    // no link was made
  }
  if (existsSync(worktree)) await recorder.run('git', ['-C', root, ...NO_HOOKS, 'worktree', 'remove', '--force', worktree]);
  await rm(temporary, { recursive: true, force: true });
  const listing = await git.read(['worktree', 'list', '--porcelain']);
  if (listing !== null && listing.split('\n').some((line) => line === `worktree ${worktree}`)) await recorder.run('git', ['-C', root, 'worktree', 'prune']);
}

/** The proof-check report of `workItemId` in the repository at `repositoryRoot`. */
export async function buildProofCheck(repositoryRoot: string, workItemId: string, options: ProofCheckOptions = {}): Promise<ProofCheckReport> {
  const limitMs = options.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS;
  const recorder = new Recorder();
  const git = new GitReader(recorder, repositoryRoot);

  // The work item and its branch, from Git.
  let primaryBranch: string | null = null;
  for (const candidate of ['master', 'main']) {
    if (await git.read(['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}^{commit}`]) !== null) {
      primaryBranch = candidate;
      break;
    }
  }
  if (primaryBranch === null) throw new DiscoveryError('Cannot run proof-check: the repository has no master or main branch.');
  const recordPath = `.docs/work-items/${workItemId}/work-item.json`;
  const recordText = await git.show(primaryBranch, recordPath);
  if (recordText === null) throw new DiscoveryError(`No such work item: ${workItemId} has no work-item.json on ${primaryBranch}.`);
  let record: Record<string, unknown> | null;
  try {
    record = object(JSON.parse(recordText));
  } catch {
    record = null;
  }
  if (record === null) throw new DiscoveryError(`Cannot read ${recordPath} on ${primaryBranch}: it is not a JSON object.`);
  const branch = text(object(object(record.context)?.branch)?.name);
  if (branch === null) throw new DiscoveryError(`Work item ${workItemId} has no context branch: its work-item.json records no context.branch.name.`);
  const tipText = await git.read(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  if (tipText === null) throw new DiscoveryError(`Work item ${workItemId} has no context branch: the branch ${branch} does not exist.`);
  const tip = tipText.trim();
  const mergeBaseText = await git.read(['merge-base', `refs/heads/${primaryBranch}`, tip]);
  if (mergeBaseText === null || mergeBaseText.trim().length === 0) throw new DiscoveryError(`Cannot run proof-check: the branch ${branch} has no merge base with ${primaryBranch}.`);
  const mergeBase = mergeBaseText.trim();

  // The strategy and implementation records at the tip.
  const stepsPath = (text(record.stepsPath) ?? `.docs/work-items/${workItemId}/steps/`).replace(/\/?$/u, '/');
  const listing = await git.read(['ls-tree', '-r', '--name-only', '-z', tip, '--', stepsPath]);
  const executable = new Set<string>();
  const entries: RecordedEntry[] = [];
  for (const recordFile of (listing ?? '').split('\0').filter((name) => /\.(?:ya?ml|json)$/u.test(name)).sort()) {
    const content = await git.show(tip, recordFile);
    if (content === null) continue;
    let document: Record<string, unknown> | null;
    try {
      document = object(YAML.parse(content));
    } catch {
      continue;
    }
    const task = object(document?.task);
    const result = object(task?.result);
    if (document?.taskType === 'test-strategy') {
      for (const testCase of array(result?.testCases)) {
        const id = text(object(testCase)?.id);
        if (id !== null && object(object(testCase)?.procedure)?.executionMode === 'executable') executable.add(id);
      }
    } else if (document?.taskType === 'implementation') {
      for (const entry of array(object(result?.implementation)?.testImplementations)) {
        const value = object(entry);
        const ref = text(value?.testCaseRef);
        if (ref !== null) entries.push({ testCaseRef: ref, path: text(value?.path), selector: text(value?.selector) });
      }
    }
  }
  const caseId = (ref: string): string => (ref.includes('#test-case/') ? ref.slice(ref.indexOf('#test-case/') + '#test-case/'.length) : ref);
  const recorded = entries.filter((entry) => executable.has(caseId(entry.testCaseRef)));
  const recordedPaths = new Set(entries.flatMap((entry) => (entry.path === null ? [] : [normalizedPath(entry.path)].filter((path): path is string => path !== null))));

  // What the branch changed since the merge base.
  const diff = await git.read(['diff', '--name-status', '--no-renames', '-z', mergeBase, tip]);
  if (diff === null) throw new DiscoveryError(`Cannot run proof-check: git diff ${mergeBase} ${tip} failed.`);
  const changed: ChangedPath[] = [];
  const fields = diff.split('\0');
  for (let index = 0; index + 1 < fields.length; index += 2) changed.push({ status: fields[index]!.charAt(0), path: fields[index + 1]! });
  const workItemDirectory = `.docs/work-items/${workItemId}/`;
  const toRestore = changed.filter((entry) => !recordedPaths.has(entry.path) && !entry.path.startsWith(workItemDirectory));

  // Test counts and removed tests, from the texts at the merge base and the tip.
  const declarationsAt = async (revision: string, path: string): Promise<readonly TestDeclaration[] | null> => {
    const content = await git.show(revision, path);
    return content === null ? null : findTestDeclarations(content);
  };
  const removedTests: ProofCheckRemovedTest[] = [];
  for (const entry of changed) {
    if (entry.status === 'A' || !TEST_FILE.test(entry.path)) continue;
    const before = await declarationsAt(mergeBase, entry.path);
    if (before === null || before.length === 0) continue;
    const remaining = new Map<string, number>();
    for (const declaration of (await declarationsAt(tip, entry.path)) ?? []) remaining.set(declaration.fullName, (remaining.get(declaration.fullName) ?? 0) + 1);
    for (const declaration of before) {
      const left = remaining.get(declaration.fullName) ?? 0;
      if (left > 0) remaining.set(declaration.fullName, left - 1);
      else removedTests.push({ path: entry.path, title: declaration.title, fullName: declaration.fullName });
    }
  }

  const counts = new Map<string, { before: number | null; tip: number | null }>();
  const countsOf = async (path: string): Promise<{ before: number | null; tip: number | null }> => {
    let value = counts.get(path);
    if (value === undefined) {
      value = { before: (await declarationsAt(mergeBase, path))?.length ?? null, tip: (await declarationsAt(tip, path))?.length ?? null };
      counts.set(path, value);
    }
    return value;
  };

  // The temporary worktree.
  const worktreeFailure = (reason: string): DiscoveryError => new DiscoveryError(`Cannot make the temporary worktree for ${workItemId}: ${oneLine(reason)}`);
  let temporary: string;
  try {
    temporary = await mkdtemp(join(tmpdir(), 'sdlc-proof-check-'));
  } catch (error) {
    throw worktreeFailure(error instanceof Error ? error.message : String(error));
  }
  const worktree = join(temporary, 'worktree');
  try {
    const added = await recorder.run('git', ['-C', repositoryRoot, ...NO_HOOKS, 'worktree', 'add', '--detach', '--quiet', worktree, tip]);
    if (added.exitCode !== 0) throw worktreeFailure(`git worktree add exited with ${added.exitCode ?? 'no exit code'}`);

    // The branch's other changes are undone: modified and deleted paths take their merge-base content, added paths go.
    const restoreEnvironment = { ...childEnvironment(), GIT_LITERAL_PATHSPECS: '1' };
    const present = toRestore.filter((entry) => entry.status !== 'A').map((entry) => entry.path);
    if (present.length > 0) {
      const restored = await recorder.run('git', ['-C', worktree, ...NO_HOOKS, 'checkout', mergeBase, '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: present.map((path) => `${path}\0`).join(''),
        env: restoreEnvironment,
        label: `git -C ${worktree} checkout ${mergeBase} --pathspec-from-file=- --pathspec-file-nul (${present.length} paths)`,
      });
      if (restored.exitCode !== 0) throw worktreeFailure(`restoring the merge-base content of ${present.length} paths failed`);
    }
    for (const entry of toRestore) if (entry.status === 'A') await rm(join(worktree, entry.path), { force: true });

    // The installed dependencies of the repository, or of its main checkout, as the state script's prepareCheckout links them.
    let dependencies = options.runner !== undefined;
    if (options.runner === undefined) {
      const main = await mainCheckout(git);
      const source = [repositoryRoot, main].filter((directory): directory is string => directory !== null).map((directory) => join(directory, 'node_modules')).find((path) => existsSync(path));
      if (source !== undefined && !(await lstat(join(worktree, 'node_modules')).then(() => true, () => false))) {
        await symlink(source, join(worktree, 'node_modules'), 'dir');
      }
      dependencies = await isFile(join(worktree, 'node_modules', 'vitest', 'vitest.mjs'));
    }

    // Run each recorded test by its recorded path and selector.
    const testCases: ProofCheckTestCase[] = [];
    const lowerCounts: ProofCheckLowerCount[] = [];
    for (const entry of recorded) {
      const normalized = entry.path === null ? null : normalizedPath(entry.path);
      const base = { testCaseRef: entry.testCaseRef, path: entry.path, selector: entry.selector };
      const count = normalized === null ? { before: null, tip: null } : await countsOf(normalized);
      const row = (result: ProofCheckResult, reason: string | null): ProofCheckTestCase => ({ ...base, result, reason, mergeBaseCount: count.before, tipCount: count.tip });
      if (normalized !== null && count.before !== null && (count.tip ?? 0) < count.before) {
        lowerCounts.push({ testCaseRef: entry.testCaseRef, path: normalized, mergeBaseCount: count.before, tipCount: count.tip ?? 0 });
      }
      if (entry.path === null) {
        testCases.push(row('not-run', 'the testImplementations entry records no path'));
        continue;
      }
      if (normalized === null || !(await isFile(join(worktree, normalized)))) {
        testCases.push(row('not-run', `the recorded path ${entry.path} is not a file in the temporary worktree`));
        continue;
      }
      const declarations = findTestDeclarations(await readFile(join(worktree, normalized), 'utf8'));
      const selected = entry.selector === null ? [] : declarations.filter((declaration) => declaration.title === entry.selector || declaration.fullName === entry.selector);
      if (entry.selector === null || selected.length === 0) {
        testCases.push(row('not-run', entry.selector === null ? 'the testImplementations entry records no selector' : `the selector "${entry.selector}" selects no test in ${normalized}`));
        continue;
      }
      if (!dependencies) {
        testCases.push(row('not-run', 'the dependencies are not installed: neither the repository nor its main checkout has node_modules with vitest'));
        continue;
      }
      const pattern = `^(?:${[...new Set(selected.map((declaration) => declaration.fullName))].map(escapeRegExp).join('|')})$`;
      const invocation = options.runner !== undefined
        ? options.runner(worktree, normalized, pattern)
        : { command: process.execPath, args: [join(worktree, 'node_modules', 'vitest', 'vitest.mjs'), 'run', normalized, '-t', pattern, '--reporter=json'] };
      // The runner's own temporary files go inside the temporary directory, so a run stopped at the time limit leaves none behind.
      const runnerTemporary = join(temporary, 'runner-tmp');
      await mkdir(runnerTemporary, { recursive: true });
      const run = await recorder.run(invocation.command, invocation.args, { cwd: worktree, timeLimitMs: limitMs, env: { ...childEnvironment(), TMPDIR: runnerTemporary } });
      const classified = classify(run, entry.selector, normalized, limitMs);
      testCases.push(row(classified.result, classified.reason));
    }

    return {
      schema: PROOF_CHECK_SCHEMA,
      workItemId,
      primaryBranch,
      branch,
      mergeBase,
      tip,
      testCases,
      summary: {
        fails: testCases.filter((testCase) => testCase.result === 'fails').length,
        passesWithoutChange: testCases.filter((testCase) => testCase.result === 'passes-without-change').length,
        notRun: testCases.filter((testCase) => testCase.result === 'not-run').length,
      },
      removedTests,
      lowerCounts,
      commands: recorder.commands,
    };
  } finally {
    await removeWorktree(recorder, git, repositoryRoot, temporary, worktree);
  }
}

/** The human form: one line per test case, one per removed test and per lower count, then the summary line. */
export function formatProofCheck(report: ProofCheckReport): string[] {
  const lines: string[] = [];
  for (const testCase of report.testCases) {
    lines.push(`${testCase.testCaseRef} ${testCase.path ?? '-'} "${testCase.selector ?? '-'}" ${testCase.result}${testCase.reason === null ? '' : `: ${testCase.reason}`}`);
  }
  for (const removed of report.removedTests) lines.push(`removed-test ${removed.path} "${removed.fullName}"`);
  for (const lower of report.lowerCounts) lines.push(`lower-count ${lower.testCaseRef} ${lower.path} ${lower.mergeBaseCount} -> ${lower.tipCount}`);
  lines.push(`Summary for ${report.workItemId}: fails ${report.summary.fails}, passes-without-change ${report.summary.passesWithoutChange}, not-run ${report.summary.notRun}`);
  return lines;
}
