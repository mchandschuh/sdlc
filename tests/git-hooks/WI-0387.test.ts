/**
 * Tests of WI-0387: a completed `major` work item on a 0.x baseline no longer requires 1.0.0 from the primary-branch
 * release check of pre-push. Each run uses a temporary repository on main with a copy of this checkout's dispatcher
 * (FIX-PUSH-REPOSITORY) and hands the pre-push handler its ref-update lines on standard input. No remote is configured
 * or contacted and nothing is pushed.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const dispatcherSource = join(process.cwd(), 'scripts/git_hooks.mjs');
const TIME_LIMIT_MS = 120_000;
const ZERO_SHA = '0'.repeat(40);
const temporaryDirectories: string[] = [];

type Impact = 'major' | 'minor' | 'revision';

interface Run {
  readonly code: number | null;
  readonly lines: string[];
}

/** A release to push: the base package.json version, the impact of the completed work item and the released version. */
interface Release {
  readonly base: string;
  /** An annotated tag on the base commit, which is then the baseline. */
  readonly baseTag?: string;
  readonly impact: Impact;
  readonly version: string;
  /** Whether the annotated tag of the released version is at the tip and in the push. */
  readonly tagged: boolean;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout.trim();
}

async function commitFiles(root: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(root, ['add', '--', ...Object.keys(files)]);
  await git(root, ['commit', '--quiet', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

function packageJson(version: string): string {
  return `${JSON.stringify({ name: 'consumer', version })}\n`;
}

/** The bytes of package.json, HEAD and every tag with the object it names. */
async function releaseState(root: string): Promise<readonly string[]> {
  return [
    await readFile(join(root, 'package.json'), 'utf8'),
    await git(root, ['rev-parse', 'HEAD']),
    await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags']),
  ];
}

async function runHook(root: string, lines: readonly string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'scripts/git_hooks.mjs'), 'dispatch', 'pre-push', 'origin'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, lines: output.split('\n').filter((line) => line.trim().length > 0) }));
    child.stdin.end(`${lines.join('\n')}\n`);
  });
}

/** Build the repository of one release, run pre-push for it, and check that the run changed nothing. */
async function push({ base, baseTag, impact, version, tagged }: Release): Promise<Run> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-wi0387-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=main']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  const baseSha = await commitFiles(root, {
    'scripts/git_hooks.mjs': await readFile(dispatcherSource, 'utf8'),
    'package.json': packageJson(base),
  }, 'base');
  if (baseTag) await git(root, ['tag', '--annotate', baseTag, '-m', `Release ${baseTag}`]);
  const head = await commitFiles(root, {
    '.docs/work-items/WI-0099/work-item.json': JSON.stringify({ status: 'complete', versionSuggestion: { impact } }),
    'package.json': packageJson(version),
  }, `release ${version}`);
  const lines = [`refs/heads/main ${head} refs/heads/main ${baseSha}`];
  if (tagged) {
    await git(root, ['tag', '--annotate', version, '-m', `Release ${version}`]);
    lines.push(`refs/tags/${version} ${await git(root, ['rev-parse', `refs/tags/${version}`])} refs/tags/${version} ${ZERO_SHA}`);
  }
  const before = await releaseState(root);
  const result = await runHook(root, lines);
  expect(await releaseState(root)).toEqual(before);
  return result;
}

function expectAccepted(result: Run): void {
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
}

/** The push is refused with exactly one finding that carries a remediation; returns that finding. */
function expectOneFinding(result: Run): string {
  expect(result.code, result.lines.join('\n')).toBe(1);
  expect(result.lines, result.lines.join('\n')).toHaveLength(1);
  const [line] = result.lines;
  expect(line).toMatch(/Remediation:\s*\S/u);
  return line!;
}

/** The finding names the package.json version and 0.4.0 as the lowest accepted version, and 1.0.0 beside it. */
function expectRangeFinding(result: Run, version: string): void {
  const line = expectOneFinding(result);
  expect(line).toContain(`package.json contains ${version}.`);
  expect(line).toContain('a 0.x version from 0.4.0 on, or 1.0.0');
}

describe('pre-push release of a completed major work item on a 0.x baseline', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0387-10000000_TC-ACCEPTED
  it('WI-0387-10000000_TC-ACCEPTED accepts 0.x versions from the next minor version on, and 1.0.0, each with its annotated tag', async () => {
    for (const version of ['0.7.0', '0.4.0', '1.0.0']) {
      expectAccepted(await push({ base: '0.3.1', impact: 'major', version, tagged: true }));
    }
    expectAccepted(await push({ base: '0.7.0', baseTag: '0.7.0', impact: 'major', version: '0.8.0', tagged: true }));
  });

  // SDLC-TEST-CASE: WI-0387-10000000_TC-REFUSED
  it('WI-0387-10000000_TC-REFUSED refuses a version below the next minor version or above 1.0.0, and an accepted version without its tag', async () => {
    for (const version of ['0.3.2', '1.1.0']) {
      expectRangeFinding(await push({ base: '0.3.1', impact: 'major', version, tagged: true }), version);
    }
    const untagged = expectOneFinding(await push({ base: '0.3.1', impact: 'major', version: '0.7.0', tagged: false }));
    expect(untagged).toContain('requires annotated tag 0.7.0 ');
    expect(untagged).not.toContain('1.0.0');
  });

  // SDLC-TEST-CASE: WI-0387-10000000_TC-NUMERIC-PLAIN
  it('WI-0387-10000000_TC-NUMERIC-PLAIN compares a 0.x version by its numbers and refuses one that is not a plain X.Y.Z version', async () => {
    expectAccepted(await push({ base: '0.3.1', impact: 'major', version: '0.10.0', tagged: true }));
    for (const version of ['0.7.0-rc.1', '0.07.0']) {
      expectRangeFinding(await push({ base: '0.3.1', impact: 'major', version, tagged: true }), version);
    }
  });

  // SDLC-TEST-CASE: WI-0387-10000000_TC-OTHER-RULES
  it('WI-0387-10000000_TC-OTHER-RULES keeps the exact version for a minor or revision impact and for a 1.x baseline', async () => {
    const refused: ReadonlyArray<[base: string, impact: Impact, version: string, required: string]> = [
      ['0.3.1', 'minor', '0.7.0', '0.4.0'],
      ['0.3.1', 'revision', '0.4.0', '0.3.2'],
      ['1.2.0', 'major', '1.3.0', '2.0.0'],
    ];
    for (const [base, impact, version, required] of refused) {
      const line = expectOneFinding(await push({ base, impact, version, tagged: true }));
      expect(line).toContain(`completed work items require ${required}, but package.json contains ${version}.`);
    }
    expectAccepted(await push({ base: '1.2.0', impact: 'major', version: '2.0.0', tagged: true }));
  });
});
