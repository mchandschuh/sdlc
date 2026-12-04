import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';

// WI-0232: request drafts. `request approve` and `request reject` of the state script, and the request filer,
// run as child processes of this worktree's scripts on a temporary repository with its own orchestrator
// configuration and event log in its Git common directory, a temporary HOME, and Git's global and system
// configuration ignored. The filer files with this worktree's built CLI (`yarn build` runs before `yarn test`).

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, '..');
const scripts = join(repositoryRoot, '.claude', 'scripts');
const stateScript = join(scripts, 'sdlc-orchestrator-state.mjs');
const filerScript = join(scripts, 'sdlc-request-filer.mjs');
const DRAFTS = join('.claude', '.scratch', 'sdlc-work-item-new');
const TRAILER = 'Filed-By: request drafts tests <request-drafts-tests@example.invalid>';

// Generous: a filing pass starts the CLI once per draft, and the suite may run on a loaded host.
const TEST_TIMEOUT_MS = 120_000;
const HOUR_MS = 60 * 60 * 1000;

const temporaryDirectories: string[] = [];

beforeAll(() => {
  if (!existsSync(join(repositoryRoot, 'dist', 'cli', 'main.js'))) throw new Error('the filer tests need the built CLI: run yarn build first');
});

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Fixture {
  readonly main: string;
  readonly base: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly events: string;
}

interface Run {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function git(fx: Fixture, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', fx.main, ...args], { encoding: 'utf8', env: fx.environment })).stdout.trim();
}

/**
 * FIX-DRAFTS-REPO: a main checkout on master with a tracked README.md and .gitignore, a local Git identity,
 * an effective orchestrator configuration with a commit trailer, and a temporary HOME.
 */
async function fixture(): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sdlc-request-drafts-')));
  temporaryDirectories.push(base);
  const main = join(base, 'main');
  const home = join(base, 'home');
  await mkdir(main, { recursive: true });
  await mkdir(home, { recursive: true });
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  delete environment.GIT_CONFIG_GLOBAL;
  delete environment.SDLC_CONFIG;
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete environment[name];
  const fx: Fixture = { main, base, environment, events: join(main, '.git', 'sdlc-orchestrator', 'events.jsonl') };
  await git(fx, ['init', '--quiet', '--initial-branch=master']);
  await git(fx, ['config', 'user.name', 'request drafts tests']);
  await git(fx, ['config', 'user.email', 'request-drafts-tests@example.invalid']);
  await writeFile(join(main, 'README.md'), 'request drafts fixture\n');
  await writeFile(join(main, '.gitignore'), '.claude/.scratch/\n');
  await git(fx, ['add', '--', 'README.md', '.gitignore']);
  await git(fx, ['commit', '--quiet', '--no-verify', '-m', 'fixture']);
  // Always written: without it the scripts would read the live .claude/sdlc-orchestrator.json.
  await mkdir(join(main, '.git', 'sdlc-orchestrator'), { recursive: true });
  await writeFile(join(main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify({ commitTrailer: TRAILER }, null, 2)}\n`);
  return fx;
}

async function run(fx: Fixture, script: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { cwd: fx.main, encoding: 'utf8', env: { ...fx.environment, ...extra } });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

function state(fx: Fixture, args: readonly string[]): Promise<Run> {
  return run(fx, stateScript, [...args, '--repository', fx.main]);
}

/** One filing pass. */
function filer(fx: Fixture, extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  return run(fx, filerScript, ['--once', '--repository', fx.main], extra);
}

function outputLines(result: Run): string[] {
  return result.stdout.split('\n').filter(Boolean);
}

function draftPath(fx: Fixture, directory: string, name: string): string {
  return join(fx.main, DRAFTS, directory, name);
}

function draft(key: string, title: string, priority: string, header: Record<string, string> = {}): string {
  const fields = {
    title: JSON.stringify(title), priority, requestedBy: JSON.stringify(`sdlc-implementer WI-0099 (${key})`), fromRepository: 'request-drafts-fixture', key, ...header,
  };
  const lines = Object.entries(fields).filter(([, value]) => value !== '').map(([name, value]) => `${name}: ${value}`);
  return ['---', ...lines, '---', '', `## Observed need`, '', `The need of ${key}.`, '', '## Required behavior', '', `The behavior of ${key}.`, '', '## Scope limits', '', 'Nothing else.', ''].join('\n');
}

/** Writes `content` as `<directory>/<name>` of the drafts directory and returns its path. */
async function putDraft(fx: Fixture, directory: string, name: string, content: string): Promise<string> {
  const path = draftPath(fx, directory, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}

async function markdownFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
}

async function events(fx: Fixture, type: string): Promise<Array<Record<string, unknown>>> {
  let text = '';
  try {
    text = await readFile(fx.events, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === type);
}

function masterTip(fx: Fixture): Promise<string> {
  return git(fx, ['rev-parse', 'refs/heads/master']);
}

function mainCheckoutLock(fx: Fixture): string {
  return join(fx.main, '.git', 'sdlc-main-checkout.lock');
}

/** The front matter and body of a committed request document. */
function requestDocument(text: string): { title: string; priority: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(text);
  if (!match) throw new Error(`not a front-matter request document: ${text}`);
  const header = YAML.parse(match[1]) as { title: string; priority: string };
  return { title: header.title, priority: header.priority, body: match[2] };
}

function draftBody(content: string): string {
  return content.slice(content.indexOf('\n---\n', 4) + 5).trim();
}


describe('request approve and request reject (WI-0232)', () => {
  // SDLC-TEST-CASE: WI-0232-10000000_TC-REQUEST-APPROVE-REJECT
  it('WI-0232-10000000_TC-REQUEST-APPROVE-REJECT moves a draft to accepted/ with request approve and to rejected/ with its reason with request reject, logging one event each', async () => {
    const fx = await fixture();
    const a = draft('a-1', 'First request', 'high');
    const b = draft('b-1', 'Second request', 'low');
    await putDraft(fx, 'requires-approval', 'a-1.md', a);
    await putDraft(fx, 'requires-approval', 'b-1.md', b);
    expect(existsSync(join(fx.main, DRAFTS, 'accepted')), 'accepted/ does not exist yet').toBe(false);
    expect(existsSync(join(fx.main, DRAFTS, 'rejected')), 'rejected/ does not exist yet').toBe(false);

    const approve = await state(fx, ['request', 'approve', 'a-1']);
    expect(approve.status, approve.stderr).toBe(0);
    const reject = await state(fx, ['request', 'reject', 'b-1', '--reason', 'duplicate of WI-0001']);
    expect(reject.status, reject.stderr).toBe(0);

    expect(await markdownFiles(join(fx.main, DRAFTS, 'requires-approval')), 'requires-approval/ is empty').toEqual([]);
    expect(await readFile(draftPath(fx, 'accepted', 'a-1.md'), 'utf8'), 'accepted/a-1.md keeps its bytes').toBe(a);
    expect(await readFile(draftPath(fx, 'rejected', 'b-1.md'), 'utf8'), 'rejected/b-1.md keeps its bytes').toBe(b);
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ holds only a-1').toEqual(['a-1.md']);
    expect(await markdownFiles(join(fx.main, DRAFTS, 'rejected')), 'rejected/ holds only b-1').toEqual(['b-1.md']);
    expect(await readFile(draftPath(fx, 'rejected', 'b-1.reason'), 'utf8'), 'the reason').toContain('duplicate of WI-0001');

    const approved = await events(fx, 'request-approved');
    const rejected = await events(fx, 'request-rejected');
    expect(approved.map((event) => event.key), 'one request-approved event').toEqual(['a-1']);
    expect(rejected.map((event) => [event.key, event.reason]), 'one request-rejected event').toEqual([['b-1', 'duplicate of WI-0001']]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-REQUEST-COMMAND-ERRORS
  it('WI-0232-10000000_TC-REQUEST-COMMAND-ERRORS refuses approve and reject of a missing draft, of a key that is not a plain file name, and reject without a reason, changing nothing', async () => {
    const fx = await fixture();
    const c = draft('c-1', 'Third request', 'medium');
    await putDraft(fx, 'requires-approval', 'c-1.md', c);
    const attempts = [
      ['request', 'approve', 'missing-1'],
      ['request', 'approve', '../requires-approval/c-1'],
      ['request', 'reject', 'sub/c-1', '--reason', 'x'],
      ['request', 'reject', 'missing-1', '--reason', 'x'],
      ['request', 'reject', 'c-1'],
    ];
    for (const args of attempts) {
      const result = await state(fx, args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr.trim(), `${args.join(' ')}: message`).not.toBe('');
    }
    expect(await readFile(draftPath(fx, 'requires-approval', 'c-1.md'), 'utf8'), 'the draft keeps its bytes').toBe(c);
    for (const directory of ['accepted', 'rejected']) {
      const path = join(fx.main, DRAFTS, directory);
      expect(existsSync(path) ? await readdir(path) : [], `${directory}/ holds nothing`).toEqual([]);
    }
    expect([...await events(fx, 'request-approved'), ...await events(fx, 'request-rejected')], 'no event').toEqual([]);
    // The refusals were for the input, not the draft: the same draft is approved by its own key.
    const valid = await state(fx, ['request', 'approve', 'c-1']);
    expect(valid.status, `the draft itself is approvable: ${valid.stderr}`).toBe(0);
  }, TEST_TIMEOUT_MS);
});

describe('the request filer (WI-0232)', () => {
  // SDLC-TEST-CASE: WI-0232-10000000_TC-FILER-FILES
  it('WI-0232-10000000_TC-FILER-FILES files every accepted draft in one commit each, with the Request-Draft line and the configured trailer, and leaves the other drafts alone', async () => {
    const fx = await fixture();
    const before = await masterTip(fx);
    const idle = await filer(fx);
    expect(idle.status, idle.stderr).toBe(0);
    expect(idle.stdout, 'no draft directory: no output').toBe('');
    expect(await masterTip(fx), 'no draft directory: master unchanged').toBe(before);
    expect(existsSync(mainCheckoutLock(fx)), 'no draft directory: no lock').toBe(false);

    const first = draft('first-key', 'First filed request', 'high');
    const second = draft('second-key', 'Second filed request: with a colon', 'low');
    await putDraft(fx, 'accepted', 'first-key.md', first);
    await putDraft(fx, 'accepted', 'second-key.md', second);
    const others: Record<string, string> = {};
    for (const directory of ['requires-approval', 'rejected', 'failed']) {
      others[directory] = draft(`${directory}-key`, `${directory} request`, 'medium');
      await putDraft(fx, directory, `${directory}-key.md`, others[directory]);
    }

    const pass = await filer(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const commits = (await git(fx, ['rev-list', '--reverse', `${before}..refs/heads/master`])).split('\n').filter(Boolean);
    expect(commits, 'two commits on master').toHaveLength(2);
    expect(outputLines(pass), 'one line per draft').toEqual([`filed first-key as WI-0001 at ${commits[0]}`, `filed second-key as WI-0002 at ${commits[1]}`]);
    for (const [index, [key, content, priority, id]] of ([['first-key', first, 'high', 'WI-0001'], ['second-key', second, 'low', 'WI-0002']] as const).entries()) {
      const commit = commits[index];
      expect(await git(fx, ['show', '--name-status', '--format=', commit]), `${key}: adds only its request`).toBe(`A\t.docs/work-items/${id}/work-item-request.md`);
      const document = requestDocument(await git(fx, ['show', `${commit}:.docs/work-items/${id}/work-item-request.md`]));
      const header = YAML.parse(content.split('\n---\n')[0].slice(4)) as { title: string };
      expect(document.title, `${key}: title`).toBe(header.title);
      expect(document.priority, `${key}: priority`).toBe(priority);
      expect(document.body.trim(), `${key}: body`).toBe(draftBody(content));
      const message = await git(fx, ['log', '-1', '--format=%B', commit]);
      expect(message.split('\n'), `${key}: Request-Draft line`).toContain(`Request-Draft: ${key}`);
      expect(message.split('\n').filter((line) => line.trim() !== '').at(-1), `${key}: trailer last`).toBe(TRAILER);
    }
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ is empty').toEqual([]);
    for (const [directory, content] of Object.entries(others)) {
      expect(await readFile(draftPath(fx, directory, `${directory}-key.md`), 'utf8'), `${directory} draft untouched`).toBe(content);
      expect(pass.stdout, `${directory} draft not named`).not.toContain(`${directory}-key`);
    }
    expect(await git(fx, ['rev-parse', 'HEAD']), 'the main checkout is at the new tip').toBe(commits[1]);
    expect(await git(fx, ['status', '--porcelain', '--untracked-files=no']), 'no tracked changes').toBe('');
    expect(existsSync(mainCheckoutLock(fx)), 'the lock is free after the pass').toBe(false);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-FILER-WAITS-FOR-LOCKS
  it('WI-0232-10000000_TC-FILER-WAITS-FOR-LOCKS files nothing and prints waiting for lock while the integrator lock or the main-checkout lock is held', async () => {
    const fx = await fixture();
    const content = draft('wait-key', 'Waiting request', 'medium');
    await putDraft(fx, 'accepted', 'wait-key.md', content);
    const before = await masterTip(fx);

    expect((await state(fx, ['lock', '--name', 'integrator', '--owner', 'sdlc-integrator'])).status).toBe(0);
    const integratorHeld = await filer(fx);
    expect(integratorHeld.status, integratorHeld.stderr).toBe(0);
    expect(outputLines(integratorHeld), 'integrator lock held').toEqual(['waiting for lock']);
    expect(await masterTip(fx), 'integrator lock held: master unchanged').toBe(before);
    expect(await readFile(draftPath(fx, 'accepted', 'wait-key.md'), 'utf8'), 'integrator lock held: draft kept').toBe(content);
    expect(existsSync(mainCheckoutLock(fx)), 'integrator lock held: no main-checkout lock taken').toBe(false);
    expect((await state(fx, ['unlock', '--name', 'integrator', '--owner', 'sdlc-integrator'])).status).toBe(0);

    expect((await state(fx, ['lock', '--name', 'main-checkout', '--owner', 'sdlc-implementer'])).status).toBe(0);
    const owner = await readFile(join(mainCheckoutLock(fx), 'owner.json'), 'utf8');
    const mainHeld = await filer(fx);
    expect(mainHeld.status, mainHeld.stderr).toBe(0);
    expect(outputLines(mainHeld), 'main-checkout lock held').toEqual(['waiting for lock']);
    expect(await masterTip(fx), 'main-checkout lock held: master unchanged').toBe(before);
    expect(await readFile(draftPath(fx, 'accepted', 'wait-key.md'), 'utf8'), 'main-checkout lock held: draft kept').toBe(content);
    expect(await readFile(join(mainCheckoutLock(fx), 'owner.json'), 'utf8'), 'the held lock is left as it was').toBe(owner);
    expect((await state(fx, ['unlock', '--name', 'main-checkout', '--owner', 'sdlc-implementer'])).status).toBe(0);

    const free = await filer(fx);
    expect(free.status, free.stderr).toBe(0);
    expect(outputLines(free), 'both locks free').toEqual([`filed wait-key as WI-0001 at ${await masterTip(fx)}`]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-FILER-CHECKOUT-PRECONDITIONS
  it('WI-0232-10000000_TC-FILER-CHECKOUT-PRECONDITIONS files nothing when the main checkout is on another branch or has a staged or unstaged change to a tracked file', async () => {
    const fx = await fixture();
    const content = draft('check-key', 'Checked request', 'medium');
    await putDraft(fx, 'accepted', 'check-key.md', content);
    const before = await masterTip(fx);
    const expectNothingFiled = async (label: string, result: Run) => {
      expect(result.status, `${label}: ${result.stderr}`).toBe(0);
      const lines = outputLines(result);
      expect(lines, `${label}: one failure line`).toHaveLength(1);
      expect(lines[0], `${label}: failed with a reason`).toMatch(/^failed check-key: \S/u);
      expect(await masterTip(fx), `${label}: master unchanged`).toBe(before);
      expect(await readFile(draftPath(fx, 'accepted', 'check-key.md'), 'utf8'), `${label}: draft kept`).toBe(content);
      expect(existsSync(mainCheckoutLock(fx)), `${label}: lock released`).toBe(false);
    };

    await git(fx, ['switch', '--quiet', '-c', 'other']);
    await expectNothingFiled('another branch', await filer(fx));
    expect(await git(fx, ['symbolic-ref', '--short', 'HEAD']), 'still on other').toBe('other');

    await git(fx, ['switch', '--quiet', 'master']);
    await writeFile(join(fx.main, 'README.md'), 'an unstaged change\n');
    await expectNothingFiled('unstaged change', await filer(fx));
    expect(await git(fx, ['diff', '--name-only']), 'the unstaged change is kept').toBe('README.md');

    await git(fx, ['add', '--', 'README.md']);
    await expectNothingFiled('staged change', await filer(fx));
    expect(await git(fx, ['diff', '--cached', '--name-only']), 'the staged change is kept').toBe('README.md');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-FILER-IDEMPOTENT
  it('WI-0232-10000000_TC-FILER-IDEMPOTENT deletes an accepted draft that is already filed on master without filing it again, and files a draft whose key is a prefix of a filed key', async () => {
    const fx = await fixture();
    const filed = draft('once-key-2', 'Filed once', 'medium');
    await putDraft(fx, 'accepted', 'once-key-2.md', filed);
    const first = await filer(fx);
    expect(first.status, first.stderr).toBe(0);
    const firstCommit = await masterTip(fx);
    expect(outputLines(first)).toEqual([`filed once-key-2 as WI-0001 at ${firstCommit}`]);

    // A crash between the filing commit and the deletion of the draft leaves the draft in accepted/.
    await putDraft(fx, 'accepted', 'once-key-2.md', filed);
    await putDraft(fx, 'accepted', 'once-key.md', draft('once-key', 'A prefix of a filed key', 'medium'));
    const second = await filer(fx);
    expect(second.status, second.stderr).toBe(0);
    const commits = (await git(fx, ['rev-list', `${firstCommit}..refs/heads/master`])).split('\n').filter(Boolean);
    expect(commits, 'one new commit').toHaveLength(1);
    expect(outputLines(second).sort(), 'both drafts reported').toEqual([`filed once-key as WI-0002 at ${commits[0]}`, `filed once-key-2 as WI-0001 at ${firstCommit}`].sort());
    expect(await git(fx, ['show', '--name-status', '--format=', commits[0]]), 'the new commit adds WI-0002').toBe('A\t.docs/work-items/WI-0002/work-item-request.md');
    expect(requestDocument(await git(fx, ['show', `${commits[0]}:.docs/work-items/WI-0002/work-item-request.md`])).title).toBe('A prefix of a filed key');
    expect((await git(fx, ['log', '-1', '--format=%B', commits[0]])).split('\n'), 'its Request-Draft line').toContain('Request-Draft: once-key');
    const lines = (await git(fx, ['log', '--format=%B', 'refs/heads/master'])).split('\n');
    expect(lines.filter((line) => line === 'Request-Draft: once-key-2'), 'once-key-2 is filed once').toHaveLength(1);
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ is empty').toEqual([]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-FILER-PARSE-FAILURE
  it('WI-0232-10000000_TC-FILER-PARSE-FAILURE moves a settled draft whose header does not parse to failed/ with the reason, and leaves a young one where it is', async () => {
    const fx = await fixture();
    const before = await masterTip(fx);
    const old = new Date(Date.now() - HOUR_MS);
    const future = new Date(Date.now() + HOUR_MS);
    const invalid: Record<string, string> = {
      'no-requested-by': draft('no-requested-by', 'No requestedBy', 'medium', { requestedBy: '' }),
      'huge-priority': draft('huge-priority', 'Huge priority', 'huge'),
      'wrong-key': draft('other-key', 'Wrong key', 'medium'),
      'no-header': '## Observed need\n\nNo header at all.\n',
    };
    for (const [key, content] of Object.entries(invalid)) {
      const path = await putDraft(fx, 'accepted', `${key}.md`, content);
      await utimes(path, old, old);
    }
    const young = draft('young-no-title', 'unused', 'medium', { title: '' });
    const youngPath = await putDraft(fx, 'accepted', 'young-no-title.md', young);
    await utimes(youngPath, future, future);

    const pass = await filer(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const lines = outputLines(pass);
    for (const [key, content] of Object.entries(invalid)) {
      expect(await readFile(draftPath(fx, 'failed', `${key}.md`), 'utf8'), `${key}: moved to failed/ with its bytes`).toBe(content);
      expect((await readFile(draftPath(fx, 'failed', `${key}.reason`), 'utf8')).trim(), `${key}: reason`).not.toBe('');
      expect(lines.filter((line) => line.startsWith(`failed ${key}: `) && line.length > `failed ${key}: `.length), `${key}: one failure line`).toHaveLength(1);
    }
    expect(lines, 'one line per old draft').toHaveLength(4);
    expect(await readFile(youngPath, 'utf8'), 'the young draft stays').toBe(young);
    expect(pass.stdout, 'the young draft is not named').not.toContain('young-no-title');
    expect(await masterTip(fx), 'master unchanged').toBe(before);
    expect(await git(fx, ['ls-tree', '-r', '--name-only', 'refs/heads/master', '--', '.docs']), 'no work-item directory').toBe('');
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0232-10000000_TC-FILER-ROLLBACK
  it('WI-0232-10000000_TC-FILER-ROLLBACK undoes a filing that fails after sdlc work-item new has run, keeping the drafts filed before it, and releases the lock', async () => {
    const fx = await fixture();
    const b = draft('b-key', 'Failing request', 'medium');
    await putDraft(fx, 'accepted', 'a-key.md', draft('a-key', 'Filed request', 'medium'));
    await putDraft(fx, 'accepted', 'b-key.md', b);
    const seamReport = join(fx.base, 'seam-lock-owner.json');

    const pass = await filer(fx, { SDLC_REQUEST_FILER_TEST_FAIL_KEY: 'b-key', SDLC_REQUEST_FILER_TEST_REPORT: seamReport });
    expect(pass.status, pass.stderr).toBe(0);
    const tip = await masterTip(fx);
    const lines = outputLines(pass);
    expect(lines[0], 'a-key is filed').toBe(`filed a-key as WI-0001 at ${tip}`);
    expect(lines[1], 'b-key fails with a reason').toMatch(/^failed b-key: \S/u);
    expect(lines).toHaveLength(2);
    expect(await git(fx, ['log', '--format=%H', '--', '.docs/work-items/WI-0002']), 'no commit adds WI-0002').toBe('');
    expect(await git(fx, ['log', '-1', '--format=%B', tip]), 'the tip is a-key\'s filing commit').toContain('Request-Draft: a-key');
    expect(existsSync(join(fx.main, '.docs', 'work-items', 'WI-0002')), 'no WI-0002 in the working tree').toBe(false);
    expect(await git(fx, ['ls-files', '--', '.docs/work-items/WI-0002']), 'no WI-0002 in the index').toBe('');
    expect(await git(fx, ['status', '--porcelain', '--untracked-files=no']), 'no tracked changes').toBe('');
    expect(await readFile(draftPath(fx, 'failed', 'b-key.md'), 'utf8'), 'b-key in failed/').toBe(b);
    expect((await readFile(draftPath(fx, 'failed', 'b-key.reason'), 'utf8')).trim(), 'b-key reason').not.toBe('');
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ is empty').toEqual([]);
    const seam = JSON.parse(await readFile(seamReport, 'utf8')) as { lockOwner?: { owner?: string } };
    expect(seam.lockOwner?.owner, 'the filer held the main-checkout lock').toBe('sdlc-request-filer');
    expect(existsSync(mainCheckoutLock(fx)), 'the lock is free after the pass').toBe(false);
  }, TEST_TIMEOUT_MS);
});

// WI-0150: a draft states the repository where the need was observed (`fromRepository`), and the filer records
// the origin in the request it commits: `requestedBy` as `authoredBy` and `fromRepository` as `fromRepository`.

/** The front-matter lines and the parsed front matter of a committed request document. */
function requestFrontMatter(text: string): { lines: string[]; header: Record<string, unknown> } {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(text);
  if (!match) throw new Error(`not a front-matter request document: ${text}`);
  return { lines: match[1].split('\n'), header: YAML.parse(match[1]) as Record<string, unknown> };
}

describe('the request filer records the request origin (WI-0150)', () => {
  // SDLC-TEST-CASE: WI-0150-10000000_TC-FILER-ORIGIN
  it('WI-0150-10000000_TC-FILER-ORIGIN files an accepted draft with its requestedBy as authoredBy and its fromRepository as fromRepository', async () => {
    const fx = await fixture();
    const before = await masterTip(fx);
    const requestedBy = 'sdlc-reviewer WI-0007: lesser finding #2';
    const fromRepository = 'other-repository: a #1';
    const content = draft('origin-key', 'A request with its origin', 'low', { requestedBy: JSON.stringify(requestedBy), fromRepository: JSON.stringify(fromRepository) });
    await putDraft(fx, 'accepted', 'origin-key.md', content);

    const pass = await filer(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const tip = await masterTip(fx);
    expect(tip, 'master moved').not.toBe(before);
    expect(outputLines(pass), 'filed').toEqual([`filed origin-key as WI-0001 at ${tip}`]);
    const committed = await git(fx, ['show', `${tip}:.docs/work-items/WI-0001/work-item-request.md`]);
    const { lines, header } = requestFrontMatter(committed);
    expect(header, 'the front matter holds the title, the priority and the origin').toEqual({ title: 'A request with its origin', priority: 'low', authoredBy: requestedBy, fromRepository });
    expect(Object.keys(header), 'key order').toEqual(['title', 'priority', 'authoredBy', 'fromRepository']);
    expect(lines, 'one line per key').toHaveLength(4);
    expect(requestDocument(committed).body.trim(), 'the body').toBe(draftBody(content));
    expect((await git(fx, ['log', '-1', '--format=%B', tip])).split('\n'), 'its Request-Draft line').toContain('Request-Draft: origin-key');
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ is empty').toEqual([]);
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0150-10000000_TC-FILER-ORIGIN-REJECTED
  it('WI-0150-10000000_TC-FILER-ORIGIN-REJECTED moves a settled draft without a non-empty single-line fromRepository to failed/ naming the key, leaves a young one, and files nothing', async () => {
    const fx = await fixture();
    const before = await masterTip(fx);
    const old = new Date(Date.now() - HOUR_MS);
    const future = new Date(Date.now() + HOUR_MS);
    const invalid: Record<string, string> = {
      'no-origin': draft('no-origin', 'No origin', 'medium', { fromRepository: '' }),
      'blank-origin': draft('blank-origin', 'Blank origin', 'medium', { fromRepository: '"   "' }),
      'two-line-origin': draft('two-line-origin', 'Two-line origin', 'medium', { fromRepository: '"first\\nsecond"' }),
      'list-origin': draft('list-origin', 'List origin', 'medium', { fromRepository: '[a, b]' }),
    };
    for (const [key, content] of Object.entries(invalid)) {
      const path = await putDraft(fx, 'accepted', `${key}.md`, content);
      await utimes(path, old, old);
    }
    const young = draft('young-no-origin', 'Young without origin', 'medium', { fromRepository: '' });
    const youngPath = await putDraft(fx, 'accepted', 'young-no-origin.md', young);
    await utimes(youngPath, future, future);

    const pass = await filer(fx);
    expect(pass.status, pass.stderr).toBe(0);
    const lines = outputLines(pass);
    for (const [key, content] of Object.entries(invalid)) {
      expect(await readFile(draftPath(fx, 'failed', `${key}.md`), 'utf8'), `${key}: moved to failed/ with its bytes`).toBe(content);
      expect(await readFile(draftPath(fx, 'failed', `${key}.reason`), 'utf8'), `${key}: the reason names fromRepository`).toContain('fromRepository');
      expect(lines.filter((line) => line.startsWith(`failed ${key}: `) && line.includes('fromRepository')), `${key}: one failure line naming fromRepository`).toHaveLength(1);
    }
    expect(lines, 'one line per settled draft').toHaveLength(4);
    expect(await readFile(youngPath, 'utf8'), 'the young draft stays').toBe(young);
    expect(pass.stdout, 'the young draft is not named').not.toContain('young-no-origin');
    expect(await masterTip(fx), 'master unchanged').toBe(before);
    expect(await git(fx, ['ls-tree', '-r', '--name-only', 'refs/heads/master', '--', '.docs']), 'no work-item directory').toBe('');
    expect(existsSync(mainCheckoutLock(fx)), 'no lock left').toBe(false);
  }, TEST_TIMEOUT_MS);
});

// WI-0234: the undo of a failed filing removes only the filer's own commit. The test lands a commit on master
// between the filer's read of the master tip and the creation of the request commit, by a `git` executable of
// its own that the filer finds first on its PATH.

describe('the request filer undo keeps commits it did not create (WI-0234)', () => {
  // SDLC-TEST-CASE: WI-0234-10000000_TC-FILER-UNDO-KEEPS-INJECTED-COMMIT
  it('WI-0234-10000000_TC-FILER-UNDO-KEEPS-INJECTED-COMMIT keeps a commit that reached master after the filer read the tip, and removes only the request commit', async () => {
    const fx = await fixture();
    const content = draft('x-key', 'Request behind another commit', 'medium');
    await putDraft(fx, 'accepted', 'x-key.md', content);
    const before = await masterTip(fx);

    // A `git` that, after answering the filer's first `rev-parse --verify refs/heads/master` of the main checkout, commits X there.
    const wrapperDirectory = join(fx.base, 'wrapper');
    const injected = join(fx.base, 'injected');
    await mkdir(wrapperDirectory, { recursive: true });
    await writeFile(join(wrapperDirectory, 'git'), [
      '#!/bin/sh',
      `PATH="\${PATH#${wrapperDirectory}:}"`,
      `if [ "$#" -eq 5 ] && [ "$1" = "-C" ] && [ "$2" = "${fx.main}" ] && [ "$3 $4 $5" = "rev-parse --verify refs/heads/master" ] && [ ! -e "${injected}" ]; then`,
      `  : > "${injected}"`,
      '  git "$@" || exit $?',
      `  git -C "${fx.main}" commit --quiet --allow-empty -m "injected commit X" > /dev/null || exit 1`,
      '  exit 0',
      'fi',
      'exec git "$@"',
      '',
    ].join('\n'), { mode: 0o755 });

    const pass = await filer(fx, { PATH: `${wrapperDirectory}:${fx.environment.PATH ?? process.env.PATH ?? ''}` });
    expect(pass.status, pass.stderr).toBe(0);
    expect(existsSync(injected), 'the commit X was landed during the filing').toBe(true);
    const x = await masterTip(fx);
    expect(await git(fx, ['log', '-1', '--format=%s', x]), 'master ends at X').toBe('injected commit X');
    expect(await git(fx, ['rev-parse', `${x}^`]), 'X is on the tip the filer read').toBe(before);

    const lines = outputLines(pass);
    expect(lines, 'one outcome line').toHaveLength(1);
    const match = /^failed x-key: the request commit ([0-9a-f]{40}) is not on ([0-9a-f]{40})$/u.exec(lines[0]);
    expect(match, `the failure line is exactly the request-commit-not-on-before one: ${lines[0]}`).not.toBeNull();
    const [, requestCommit, readTip] = match as RegExpExecArray;
    expect(readTip, 'the read tip').toBe(before);
    expect(await git(fx, ['rev-parse', `${requestCommit}^`]), 'the request commit sits on X').toBe(x);
    await expect(git(fx, ['merge-base', '--is-ancestor', requestCommit, 'refs/heads/master']), 'the request commit is not on master').rejects.toThrow();
    expect(await git(fx, ['log', '--format=%H', 'refs/heads/master', '--', '.docs']), 'no commit on master adds the request').toBe('');
    expect(await git(fx, ['ls-files', '--', '.docs']), 'the request is not in the index').toBe('');
    expect(existsSync(join(fx.main, '.docs', 'work-items', 'WI-0001')), 'the request is not in the working tree').toBe(false);
    expect(await git(fx, ['status', '--porcelain', '--untracked-files=no']), 'no tracked changes').toBe('');
    expect(await readFile(draftPath(fx, 'failed', 'x-key.md'), 'utf8'), 'the draft is in failed/').toBe(content);
    expect((await readFile(draftPath(fx, 'failed', 'x-key.reason'), 'utf8')).trim(), 'the reason').not.toBe('');
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ is empty').toEqual([]);
    expect(existsSync(mainCheckoutLock(fx)), 'the lock is free after the pass').toBe(false);
  }, TEST_TIMEOUT_MS);
});

// WI-0248: when `sdlc work-item new` reports no commit, the filer's undo moves master only when it shows that the tip is
// the request commit this filing's `work-item new` made. Both tests put a `git` executable first on the filer's PATH,
// so that it reaches the `git update-ref` of `work-item new` (the one whose message starts `WI-####: request:`) and, once,
// either lands a request commit that something else made on `before` (so the compare-and-swap fails) or lets the
// update-ref succeed and ends `work-item new` before it can report. Every other Git call passes through unchanged.

/**
 * Writes the `git` wrapper into the fixture's temporary directory and returns the environment that puts it first on
 * PATH. `report` receives the commit the wrapper made (foreign) or the commit `work-item new` made (own).
 */
async function gitWrapper(fx: Fixture, mode: 'foreign' | 'own', report: string, foreign = { title: '', document: '' }): Promise<NodeJS.ProcessEnv> {
  const directory = join(fx.base, 'git-wrapper');
  await mkdir(directory, { recursive: true });
  const realGit = (await execFileAsync('which', ['git'], { encoding: 'utf8', env: fx.environment })).stdout.trim();
  const script = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const real = process.env.WRAPPER_REAL_GIT;
const mode = process.env.WRAPPER_MODE;
const report = process.env.WRAPPER_REPORT;
const message = args[args.indexOf('-m') + 1] ?? '';
const git = (argv, options = {}) => spawnSync(real, argv, { encoding: 'utf8', ...options });
if (!args.includes('update-ref') || !/^WI-[0-9]{4}: request:/u.test(message) || existsSync(report)) {
  process.exit(spawnSync(real, args, { stdio: 'inherit' }).status ?? 1);
}
const reference = args.indexOf('refs/heads/master');
if (mode === 'own') {
  const result = git(args);
  if (result.status !== 0) { process.stderr.write(result.stderr); process.exit(result.status ?? 1); }
  writeFileSync(report, args[reference + 1] + '\\n');
  process.kill(process.ppid, 'SIGKILL');
  process.exit(0);
}
const before = args[reference + 2];
const id = /^(WI-[0-9]{4}): request:/u.exec(message)[1];
const path = '.docs/work-items/' + id + '/work-item-request.md';
const blob = git(['hash-object', '-w', '--stdin'], { input: process.env.WRAPPER_FOREIGN_DOCUMENT }).stdout.trim();
const env = { ...process.env, GIT_INDEX_FILE: report + '.index' };
git(['read-tree', before], { env });
git(['update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + path], { env });
const tree = git(['write-tree'], { env }).stdout.trim();
const commit = git(['commit-tree', tree, '-p', before, '-m', id + ': request: ' + process.env.WRAPPER_FOREIGN_TITLE], { env }).stdout.trim();
git(['update-ref', 'refs/heads/master', commit, before]);
writeFileSync(report, commit + '\\n');
process.exit(spawnSync(real, args, { stdio: 'inherit' }).status ?? 1);
`;
  await writeFile(join(directory, 'git'), script, { mode: 0o755 });
  return {
    PATH: `${directory}:${fx.environment.PATH ?? ''}`, WRAPPER_REAL_GIT: realGit, WRAPPER_MODE: mode, WRAPPER_REPORT: report, WRAPPER_FOREIGN_TITLE: foreign.title, WRAPPER_FOREIGN_DOCUMENT: foreign.document,
  };
}

describe('the request filer undoes only the request commit it can show is its own (WI-0248)', () => {
  // SDLC-TEST-CASE: WI-0248-10000000_TC-FILER-UNDO-KEEPS-FOREIGN-REQUEST
  it('WI-0248-10000000_TC-FILER-UNDO-KEEPS-FOREIGN-REQUEST keeps on master a request commit another process landed on before when the filer\'s work-item new fails without committing', async () => {
    // The foreign commit adds the request path of the work-item id the filer's work-item new allocates; once under another
    // title, and once under the draft's own title (so its subject matches) with another priority, origin and body.
    const scenarios = [
      { label: 'another title', title: 'Another request', document: ['---', 'title: Another request', 'priority: high', 'authoredBy: someone else', 'fromRepository: elsewhere', '---', '', 'Another body.', ''].join('\n') },
      { label: 'the draft\'s title, another body', title: 'The filer request', document: ['---', 'title: The filer request', 'priority: high', 'authoredBy: someone else', 'fromRepository: elsewhere', '---', '', 'Another body.', ''].join('\n') },
    ];
    for (const scenario of scenarios) {
      const fx = await fixture();
      const content = draft('foreign-key', 'The filer request', 'medium');
      await putDraft(fx, 'accepted', 'foreign-key.md', content);
      const before = await masterTip(fx);
      const report = join(fx.base, 'wrapper-report');

      const pass = await filer(fx, await gitWrapper(fx, 'foreign', report, scenario));
      expect(pass.status, `${scenario.label}: ${pass.stderr}`).toBe(0);
      const foreign = (await readFile(report, 'utf8')).trim();
      expect(foreign, `${scenario.label}: the wrapper landed a commit`).toMatch(/^[0-9a-f]{40}$/u);
      expect(await git(fx, ['rev-parse', `${foreign}^`]), `${scenario.label}: the foreign commit sits on before`).toBe(before);
      const note = `; master moved to ${foreign} and was left there`;
      const lines = outputLines(pass);
      expect(lines, `${scenario.label}: one line`).toHaveLength(1);
      expect(lines[0], `${scenario.label}: the line is a failure`).toMatch(/^failed foreign-key: \S/u);
      expect(lines[0].endsWith(note), `${scenario.label}: the line ends with the note: ${lines[0]}`).toBe(true);
      expect(await masterTip(fx), `${scenario.label}: master is the foreign commit`).toBe(foreign);
      expect(await git(fx, ['show', `${foreign}:.docs/work-items/WI-0001/work-item-request.md`]), `${scenario.label}: its request is unchanged`).toBe(scenario.document.trim());
      expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), `${scenario.label}: accepted/ is empty`).toEqual([]);
      expect(await readFile(draftPath(fx, 'failed', 'foreign-key.md'), 'utf8'), `${scenario.label}: the draft is in failed/ unchanged`).toBe(content);
      expect((await readFile(draftPath(fx, 'failed', 'foreign-key.reason'), 'utf8')).trim().endsWith(note), `${scenario.label}: the reason ends with the note`).toBe(true);
      expect(existsSync(mainCheckoutLock(fx)), `${scenario.label}: the lock is free after the pass`).toBe(false);
    }
  }, TEST_TIMEOUT_MS);

  // SDLC-TEST-CASE: WI-0248-10000000_TC-FILER-UNDO-OWN-UNREPORTED-COMMIT
  it('WI-0248-10000000_TC-FILER-UNDO-OWN-UNREPORTED-COMMIT still moves master back to before and removes the request when work-item new made its request commit and ended without reporting it', async () => {
    const fx = await fixture();
    const content = draft('own-key', 'The filer request', 'medium');
    await putDraft(fx, 'accepted', 'own-key.md', content);
    const before = await masterTip(fx);
    const report = join(fx.base, 'wrapper-report');

    const pass = await filer(fx, await gitWrapper(fx, 'own', report));
    expect(pass.status, pass.stderr).toBe(0);
    const own = (await readFile(report, 'utf8')).trim();
    expect(own, 'work-item new moved master to its request commit').toMatch(/^[0-9a-f]{40}$/u);
    expect(await git(fx, ['rev-parse', `${own}^`]), 'its request commit sits on before').toBe(before);
    expect(await git(fx, ['show', '--name-status', '--format=', own]), 'it adds only its request').toBe('A\t.docs/work-items/WI-0001/work-item-request.md');
    expect(requestDocument(await git(fx, ['show', `${own}:.docs/work-items/WI-0001/work-item-request.md`])).title, 'with the draft\'s title').toBe('The filer request');
    const lines = outputLines(pass);
    expect(lines, 'one line').toHaveLength(1);
    expect(lines[0], 'the line is a failure').toMatch(/^failed own-key: \S/u);
    expect(lines[0], 'no note').not.toMatch(/master moved to|could not be moved back/u);
    expect(await masterTip(fx), 'master is before').toBe(before);
    expect(await git(fx, ['merge-base', '--is-ancestor', own, 'refs/heads/master']).then(() => true, () => false), 'the request commit is not on master').toBe(false);
    expect(existsSync(join(fx.main, '.docs', 'work-items', 'WI-0001')), 'no request in the working tree').toBe(false);
    expect(await git(fx, ['ls-files', '--', '.docs/work-items/WI-0001']), 'no request in the index').toBe('');
    expect(await git(fx, ['status', '--porcelain', '--untracked-files=no']), 'no tracked changes').toBe('');
    expect(await markdownFiles(join(fx.main, DRAFTS, 'accepted')), 'accepted/ is empty').toEqual([]);
    expect(await readFile(draftPath(fx, 'failed', 'own-key.md'), 'utf8'), 'the draft is in failed/ unchanged').toBe(content);
    expect((await readFile(draftPath(fx, 'failed', 'own-key.reason'), 'utf8')).trim(), 'a reason').not.toBe('');
    expect(existsSync(mainCheckoutLock(fx)), 'the lock is free after the pass').toBe(false);
  }, TEST_TIMEOUT_MS);
});
