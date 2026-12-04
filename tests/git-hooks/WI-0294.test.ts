/**
 * Tests of WI-0294: the pre-commit hook treats a work item whose index lists exactly its request and its score record
 * (`work-item-score.json`, committed by sdlc-work-item-scorer on the planning branch) as request-only, and every other staged
 * work item as before. Each test builds a temporary repository (FIX-HOOK-REPO) with the hooks installed and the real CLI
 * built from this checkout, or a stub CLI that fails every validation and logs its invocations, and a stored work-item
 * fixture of tests/fixtures; no test reads this repository's own `.docs` data.
 */
import { execFile, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { defineReferencedTestCases } from '../support/test-strategy-fixture.js';
import { copyStoredWorkItemFixture } from '../support/work-item-fixture-repository.js';

const execFileAsync = promisify(execFile);
const TIME_LIMIT_MS = 300_000;
const WORK_ITEM = 'WI-0032';
const OTHER_WORK_ITEM = 'WI-0033';
const directory = (id: string): string => `.docs/work-items/${id}`;
const REQUEST_PATH = `${directory(WORK_ITEM)}/work-item-request.md`;
const RECORD_PATH = `${directory(WORK_ITEM)}/work-item.json`;
const SCORE_PATH = `${directory(WORK_ITEM)}/work-item-score.json`;
const BASELINE_PATHS = ['.gitignore', 'bin/cli.js', 'dist', 'package.json', 'schemas', 'scripts', '.claude', 'config'];

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout.trim();
}

async function runProcess(command: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** A request document in the front-matter form. */
function request(title = 'Hook fixture request'): string {
  return ['---', `title: ${title}`, 'priority: medium', '---', '', 'The request.', ''].join('\n');
}

/** A score record of the work-item-score/v1 form for `id`. */
function scoreRecord(id: string): string {
  const score = (level: string) => ({ level, rationale: `Rated ${level} by the test.` });
  const record = {
    schema: 'https://schemas.handschuh.dev/sdlc/work-item-score/v1', workItemId: id, scoredBy: 'sdlc-work-item-scorer', scoredAt: '2026-12-03T12:00:00Z',
    scores: { complexity: score('routine'), risk: score('moderate'), levelOfEffort: score('routine') },
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}

interface HookRepository {
  readonly root: string;
  readonly home: string;
  readonly log: string;
}

/**
 * FIX-HOOK-REPO: a repository on master with the installed hooks and the real CLI built from this checkout (bin/cli.js, dist/,
 * schemas/, package.json), and the request of WI-0032 committed on master. With `stub` the CLI is a script that logs each
 * invocation and fails every validation. The branch is `<ID>-planning` when `planning` is true.
 */
async function hookRepository(options: { readonly stub?: boolean; readonly planning?: boolean } = {}): Promise<HookRepository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-wi0294-hook-')));
  temporaryDirectories.push(root);
  const home = join(root, 'home');
  const log = join(root, 'cli-invocations.log');
  await mkdir(join(root, 'bin'), { recursive: true });
  await cp(join(process.cwd(), 'bin/cli.js'), join(root, 'bin/cli.js'));
  await chmod(join(root, 'bin/cli.js'), 0o755);
  await cp(join(process.cwd(), 'dist'), join(root, 'dist'), { recursive: true });
  await cp(join(process.cwd(), 'schemas'), join(root, 'schemas'), { recursive: true });
  await cp(join(process.cwd(), 'package.json'), join(root, 'package.json'));
  await mkdir(join(root, '.claude/scripts'), { recursive: true });
  await cp(join(process.cwd(), '.claude/scripts/sdlc-configuration.mjs'), join(root, '.claude/scripts/sdlc-configuration.mjs'));
  await cp(join(process.cwd(), 'config'), join(root, 'config'), { recursive: true });
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, '.gitignore'), 'node_modules\nhome/\ncli-invocations.log\n');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts/install.mjs'), await readFile(join(process.cwd(), 'scripts/install.mjs')));
  await writeFile(join(root, 'scripts/git_hooks.mjs'), await readFile(join(process.cwd(), 'scripts/git_hooks.mjs')));
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await git(root, ['config', 'user.email', 'sdlc-tests@example.invalid']);
  await git(root, ['config', 'user.name', 'sdlc tests']);
  await execFileAsync(process.execPath, [join(root, 'scripts/install.mjs'), '--link-source', '--hooks'], { cwd: root, env: { ...process.env, HOME: home } });
  await mkdir(join(root, directory(WORK_ITEM)), { recursive: true });
  await writeFile(join(root, REQUEST_PATH), request());
  await mkdir(join(root, directory(OTHER_WORK_ITEM)), { recursive: true });
  await writeFile(join(root, `${directory(OTHER_WORK_ITEM)}/work-item-request.md`), request('Another request'));
  await git(root, ['add', '--', ...BASELINE_PATHS, REQUEST_PATH, `${directory(OTHER_WORK_ITEM)}/work-item-request.md`]);
  await git(root, ['commit', '--quiet', '--no-verify', '-m', 'baseline with the requests']);
  if (options.stub === true) {
    // After the baseline commit: a CLI that logs its arguments and fails every validation.
    await writeFile(join(root, 'bin/cli.js'), [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');`,
      "process.stderr.write('stub: every validation fails\\n');",
      'process.exitCode = 1;',
      '',
    ].join('\n'));
  }
  if (options.planning === true) await git(root, ['switch', '--quiet', '-c', `${WORK_ITEM}-planning`]);
  return { root, home, log };
}

async function stage(repository: HookRepository, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(repository.root, path, '..'), { recursive: true });
    await writeFile(join(repository.root, path), content);
  }
  await git(repository.root, ['add', '--', ...Object.keys(files)]);
}

/** Copies the stored fixture of WI-0032 (work-item.json, task records and their strategy) over the request and stages it. */
async function stagePlanning(repository: HookRepository): Promise<void> {
  const committedRequest = await readFile(join(repository.root, REQUEST_PATH), 'utf8');
  await copyStoredWorkItemFixture(repository.root, WORK_ITEM);
  await defineReferencedTestCases(repository.root, WORK_ITEM);
  await writeFile(join(repository.root, REQUEST_PATH), committedRequest);
  const record = JSON.parse(await readFile(join(repository.root, RECORD_PATH), 'utf8')) as { status: string; context: { mergeTarget: { branch: string }; branch: { created: boolean } } };
  record.status = 'planned';
  record.context.mergeTarget.branch = 'master';
  record.context.branch.created = false;
  await writeFile(join(repository.root, RECORD_PATH), `${JSON.stringify(record, null, 2)}\n`);
  await git(repository.root, ['add', '--', directory(WORK_ITEM)]);
}

async function tryCommit(repository: HookRepository, message: string): Promise<{ code: number | null; output: string }> {
  return runProcess('git', ['-C', repository.root, 'commit', '--quiet', '-m', message], { cwd: repository.root, env: { HOME: repository.home, SDLC_CONFIG: undefined } });
}

describe('pre-commit and the score record (WI-0294)', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0294-10000000_TC-HOOK-SCORE-COMMIT
  it('WI-0294-10000000_TC-HOOK-SCORE-COMMIT lets the scorer commit the score record beside the request, without validating the work item', async () => {
    const real = await hookRepository({ planning: true });
    await stage(real, { [SCORE_PATH]: scoreRecord(WORK_ITEM) });
    expect(await git(real.root, ['ls-files', directory(WORK_ITEM)]).then((names) => names.split('\n').sort()), 'the index lists the request and the score record').toEqual([REQUEST_PATH, SCORE_PATH]);
    const head = await git(real.root, ['rev-parse', 'HEAD']);

    const committed = await tryCommit(real, `${WORK_ITEM}: docs(scoring): score the work item`);

    expect(committed.code, committed.output).toBe(0);
    expect(committed.output, 'the hook prints nothing').toBe('');
    expect(await git(real.root, ['rev-list', '--count', `${head}..HEAD`]), 'one commit').toBe('1');
    expect(await git(real.root, ['ls-tree', '--name-only', 'HEAD', SCORE_PATH]), 'the record is committed').toBe(SCORE_PATH);

    // A stub CLI that fails every validation: the commit still passes, and no validation of the work item was asked for.
    const stub = await hookRepository({ stub: true, planning: true });
    await stage(stub, { [SCORE_PATH]: scoreRecord(WORK_ITEM) });
    const stubbed = await tryCommit(stub, `${WORK_ITEM}: docs(scoring): score the work item`);
    expect(stubbed.code, stubbed.output).toBe(0);
    expect(await git(stub.root, ['ls-tree', '--name-only', 'HEAD', SCORE_PATH]), 'the record is committed').toBe(SCORE_PATH);
    const invocations = await readFile(stub.log, 'utf8').catch(() => '');
    expect(invocations, 'the stub CLI never validated the work item').not.toContain('work-item validate');
  });

  // SDLC-TEST-CASE: WI-0294-10000000_TC-HOOK-OTHER-FILES
  it('WI-0294-10000000_TC-HOOK-OTHER-FILES keeps validating a work item that stages more than its request and score record, and leaves a lone request request-only', async () => {
    // The request, the score record and a task record, without a work-item.json: validated, and refused.
    const extra = await hookRepository({ planning: true });
    await stage(extra, {
      [SCORE_PATH]: scoreRecord(WORK_ITEM),
      [`${directory(WORK_ITEM)}/steps/${WORK_ITEM}-20000000-implementation.yaml`]: 'taskType: implementation\n',
    });
    const head = await git(extra.root, ['rev-parse', 'HEAD']);
    const stagedBefore = await git(extra.root, ['diff', '--cached', '--name-status']);
    const refused = await tryCommit(extra, 'a task record beside the score record');
    expect(refused.code, refused.output).not.toBe(0);
    expect(refused.output).toContain(`Work item record not found: ${RECORD_PATH}`);
    expect(await git(extra.root, ['rev-parse', 'HEAD']), 'nothing committed').toBe(head);
    expect(await git(extra.root, ['diff', '--cached', '--name-status']), 'the index is as it was').toBe(stagedBefore);

    // A work-item.json beside the score record is validated as before: the real CLI accepts it, a failing stub refuses it.
    const planned = await hookRepository({ planning: true });
    await stagePlanning(planned);
    await stage(planned, { [SCORE_PATH]: scoreRecord(WORK_ITEM) });
    const accepted = await tryCommit(planned, 'a work-item.json and the score record');
    expect(accepted.code, accepted.output).toBe(0);
    expect(await git(planned.root, ['ls-tree', '--name-only', 'HEAD', RECORD_PATH]), 'the record is committed').toBe(RECORD_PATH);
    expect(await git(planned.root, ['ls-tree', '--name-only', 'HEAD', SCORE_PATH]), 'with the score record').toBe(SCORE_PATH);

    const stub = await hookRepository({ stub: true, planning: true });
    await stagePlanning(stub);
    await stage(stub, { [SCORE_PATH]: scoreRecord(WORK_ITEM) });
    const stubHead = await git(stub.root, ['rev-parse', 'HEAD']);
    const stubbed = await tryCommit(stub, 'a work-item.json and the score record');
    expect(stubbed.code, stubbed.output).not.toBe(0);
    expect(await readFile(stub.log, 'utf8'), 'the work item was sent to validation').toContain(`work-item validate --work-item ${WORK_ITEM}`);
    expect(await git(stub.root, ['rev-parse', 'HEAD']), 'nothing committed').toBe(stubHead);

    // A request that is alone in its directory stays request-only: an edit commits, and the stub is never asked.
    const lone = await hookRepository({ stub: true });
    await stage(lone, { [`${directory(OTHER_WORK_ITEM)}/work-item-request.md`]: request('Another request, edited') });
    const edited = await tryCommit(lone, 'edit a lone request');
    expect(edited.code, edited.output).toBe(0);
    expect(edited.output, 'the hook prints nothing').toBe('');
    expect(await readFile(lone.log, 'utf8').catch(() => ''), 'no validation').not.toContain('work-item validate');
  });
});
