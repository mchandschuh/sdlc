/**
 * Tests of WI-0321: `sdlc work-item paths-check`. Each test builds a temporary Git repository on master with one active work
 * item (two implementation tasks, non-goals with forbiddenFileWrites entries) and a context branch, runs the command through
 * `main`, and reads its text and `--json` reports. Git ignores the user's configuration (tests/support/git-config-isolation.ts).
 */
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
const SCHEMA_PATH = 'sdlc-cli-work-item-paths-check/v1/sdlc-cli-work-item-paths-check.schema.json';
const ID = 'WI-0001';
const BRANCH = 'WI-0001-fixture';
const T1 = 'WI-0001-20000000';
const T2 = 'WI-0001-30000000';
const RECORD = `.docs/work-items/${ID}/work-item.json`;
const STEPS = `.docs/work-items/${ID}/steps`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(root: string, args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=paths-check tests', '-c', 'user.email=paths-check-tests@example.invalid'];
  return (await execFileAsync('git', ['-C', root, ...identity, ...args], { encoding: 'utf8' })).stdout.trim();
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

/** A file body that is unique to `name` and long enough for Git to detect a rename. */
const body = (name: string): string => `${Array.from({ length: 20 }, (_, index) => createHash('sha256').update(`${name}:${index}`).digest('hex')).join('\n')}\n`;

interface Setup {
  /** The ownedPaths of task T1 and task T2 at the merge base. */
  readonly t1?: readonly string[];
  readonly t2?: readonly string[];
  /** The forbiddenFileWrites entries of each non-goal, by name. */
  readonly nonGoals?: Readonly<Record<string, readonly string[]>>;
  /** Files of the base commit (path to short name; the body is derived). */
  readonly files?: readonly string[];
  /** Overrides of the work-item record (for example `context`). */
  readonly record?: Readonly<Record<string, unknown>>;
}

function taskEnvelope(uid: string, owned: readonly string[]): string {
  return `${JSON.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/task-envelope/v1',
    workItemId: ID,
    taskUid: uid,
    taskType: 'implementation',
    governance: { ownedPaths: [...owned] },
    task: { status: 'planned', intent: { ownedPaths: [...owned] }, result: null },
  }, null, 2)}\n`;
}

function workItemRecord(setup: Setup): string {
  return `${JSON.stringify({
    schema: 'https://schemas.handschuh.dev/sdlc/work-item/v4',
    workItemId: ID,
    status: 'active',
    title: 'Fixture work item',
    context: { mergeTarget: { branch: 'master' }, branch: { name: BRANCH, created: true } },
    nonGoals: Object.entries(setup.nonGoals ?? {}).map(([name, entries]) => ({ name, description: name, reason: name, forbiddenFileWrites: [...entries], forbiddenFileReads: [] })),
    ...setup.record,
  }, null, 2)}\n`;
}

/**
 * FIX-PATHS-REPO: a repository on master with the work item (WI-0001), its task records T1 and T2, the `files` of the setup,
 * and the context branch WI-0001-fixture cut at that commit. The checkout stays on master.
 */
async function createRepository(setup: Setup = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sdlc-paths-check-'));
  temporaryDirectories.push(root);
  await git(root, ['init', '--quiet', '--initial-branch=master']);
  await write(root, RECORD, workItemRecord(setup));
  await write(root, `${STEPS}/${T1}-implementation.yaml`, taskEnvelope(T1, setup.t1 ?? []));
  await write(root, `${STEPS}/${T2}-implementation.yaml`, taskEnvelope(T2, setup.t2 ?? []));
  for (const file of setup.files ?? []) await write(root, file, body(file));
  await git(root, ['add', '--', '.']);
  await git(root, ['commit', '--quiet', '-m', 'base']);
  await git(root, ['branch', BRANCH]);
  return root;
}

/** Runs `change` with the context branch checked out, then returns the checkout to master. */
async function onBranch(root: string, change: () => Promise<void>): Promise<void> {
  await git(root, ['switch', '--quiet', BRANCH]);
  try {
    await change();
  } finally {
    await git(root, ['switch', '--quiet', 'master']);
  }
}

/** Commits on the context branch: `null` deletes a file, a string writes it, and `moves` renames files. */
async function commitOnBranch(root: string, message: string, files: Readonly<Record<string, string | null>>, moves: ReadonlyArray<readonly [string, string]> = []): Promise<void> {
  await onBranch(root, async () => {
    for (const [from, to] of moves) {
      await mkdir(dirname(join(root, to)), { recursive: true });
      await git(root, ['mv', from, to]);
    }
    for (const [path, content] of Object.entries(files)) {
      if (content === null) await rm(join(root, path));
      else await write(root, path, content);
    }
    await git(root, ['add', '-A']);
    await git(root, ['commit', '--quiet', '--no-verify', '-m', message]);
  });
}

/** Adds `entries` to the ownedPaths of `task` on the context branch in a commit with `subject` and `detail` as its message. */
async function extendOwnedPaths(root: string, task: string, entries: readonly string[], subject: string, detail = ''): Promise<string> {
  const path = `${STEPS}/${task}-implementation.yaml`;
  await onBranch(root, async () => {
    const envelope = JSON.parse(await readFile(join(root, path), 'utf8')) as { governance: { ownedPaths: string[] }; task: { intent: { ownedPaths: string[] } } };
    envelope.governance.ownedPaths.push(...entries);
    envelope.task.intent.ownedPaths.push(...entries);
    await write(root, path, `${JSON.stringify(envelope, null, 2)}\n`);
    await git(root, ['add', '--', path]);
    await git(root, ['commit', '--quiet', '--no-verify', '-m', detail ? `${subject}\n\n${detail}` : subject]);
  });
  return git(root, ['rev-parse', BRANCH]);
}

const approval = (task: string): string => `${ID}: scope: extend ownedPaths of ${task}`;

interface RunResult {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string;
}

async function run(args: readonly string[], cwd: string): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { stdout.push(values.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { stderr.push(values.join(' ')); });
  const originalCwd = process.cwd();
  try {
    process.chdir(cwd);
    const code = await main(args);
    return { code, stdout: stdout.length === 0 ? [] : stdout.join('\n').split('\n'), stderr: stderr.join('\n') };
  } finally {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  }
}

interface ReportedPath {
  path: string;
  change: string;
  owners: string[];
  lifecycle: boolean;
  forbidden: Array<{ nonGoal: string; entry: string }>;
  granted: { commit: string; task: string } | null;
}

interface ReportedFinding {
  path: string;
  kind: string;
  tasks: string[];
  nonGoal: string | null;
  entry: string | null;
}

interface Report {
  schema: string;
  workItemId: string;
  primaryBranch: string;
  contextBranch: string;
  mergeBase: string;
  paths: ReportedPath[];
  findings: ReportedFinding[];
  valid: boolean;
}

/** Runs the command with and without `--json`, checks that the two agree and that the report validates against the schema. */
async function check(root: string, workItemId = ID): Promise<{ report: Report; text: RunResult; json: RunResult }> {
  const json = await run(['work-item', 'paths-check', '--work-item', workItemId, '--json'], root);
  const text = await run(['work-item', 'paths-check', '--work-item', workItemId], root);
  expect(json.stderr, 'json stderr').toBe('');
  expect(text.stderr, 'text stderr').toBe('');
  const report = JSON.parse(json.stdout.join('\n')) as Report;
  expect(await validateAgainstSchema(SCHEMA_PATH, report), 'the report validates against its schema').toEqual([]);
  expect(text.code, 'text and json exit statuses agree').toBe(json.code);
  expect(json.code).toBe(report.valid ? 0 : 1);
  // The text report names every changed path, and every finding on its own line, with the same path and what is involved.
  const textLines = text.stdout.slice(0, -1);
  for (const entry of report.paths) expect(textLines.some((line) => line.startsWith(`${entry.path} (${entry.change}): `)), `text names ${entry.path}`).toBe(true);
  const findingLines = textLines.filter((line) => /: (?:not inside the ownedPaths|inside the forbiddenFileWrites entry)/u.test(line));
  expect(findingLines, 'one text line per finding').toHaveLength(report.findings.length);
  report.findings.forEach((finding, index) => {
    const line = findingLines[index] ?? '';
    expect(line, 'text finding').toContain(`${finding.path} (`);
    if (finding.entry !== null) expect(line, 'text names the entry').toContain(`"${finding.entry}"`);
    if (finding.nonGoal !== null) expect(line, 'text names the non-goal').toContain(`"${finding.nonGoal}"`);
    for (const task of finding.tasks) expect(line, 'text names the owner').toContain(task);
  });
  return { report, text, json };
}

const byPath = (report: Report, path: string): ReportedPath => {
  const found = report.paths.filter((entry) => entry.path === path);
  expect(found, `path ${path} is listed exactly once`).toHaveLength(1);
  return found[0]!;
};

async function snapshot(root: string): Promise<{ files: Record<string, string>; status: string; index: string; refs: string; worktrees: string; head: string }> {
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
    index: await git(root, ['ls-files', '--stage']),
    refs: await git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    worktrees: await git(root, ['worktree', 'list', '--porcelain']),
    head: await git(root, ['symbolic-ref', '--quiet', 'HEAD']),
  };
}

describe('work-item paths-check (WI-0321)', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0321-10000000_TC-OWNERSHIP
  it('WI-0321-10000000_TC-OWNERSHIP lists every changed path with its owning tasks, a rename as two paths, from the committed branches', async () => {
    const root = await createRepository({
      t1: ['src/a', 'docs/one.md'],
      t2: ['docs/two.md', 'src/a'],
      files: ['src/a/old.ts', 'src/a/moved.ts', 'src/a/keep.ts', 'docs/one.md', 'docs/two.md', 'untouched.txt', 'late.txt'],
    });
    await commitOnBranch(root, 'the branch change', {
      'src/a/added.ts': body('added'),
      'src/a/keep.ts': `${body('src/a/keep.ts')}one more line\n`,
      'docs/one.md': `${body('docs/one.md')}edit\n`,
      'docs/two.md': `${body('docs/two.md')}edit\n`,
      'src/a/old.ts': null,
    }, [['src/a/moved.ts', 'src/a/moved-again.ts']]);
    // After the branch was cut the primary branch changes late.txt, and the checkout holds an uncommitted change.
    await write(root, 'late.txt', 'changed on master\n');
    await git(root, ['commit', '--quiet', '-am', 'primary change after the cut']);
    await write(root, 'untouched.txt', 'uncommitted\n');
    await write(root, 'scratch.txt', 'untracked\n');

    const { report, json, text } = await check(root);
    expect(json.code).toBe(0);
    expect(report).toMatchObject({ schema: 'https://schemas.handschuh.dev/sdlc/cli-work-item-paths-check/v1', workItemId: ID, primaryBranch: 'master', contextBranch: BRANCH, valid: true, findings: [] });
    expect(report.mergeBase).toMatch(/^[0-9a-f]{40,64}$/u);
    expect(report.paths.map((entry) => `${entry.change} ${entry.path}`).sort()).toEqual([
      'added src/a/added.ts',
      'deleted src/a/old.ts',
      'modified docs/one.md',
      'modified docs/two.md',
      'modified src/a/keep.ts',
      'renamed-from src/a/moved.ts',
      'renamed-to src/a/moved-again.ts',
    ]);
    expect(byPath(report, 'src/a/added.ts').owners, 'the directory entry of both tasks').toEqual([T1, T2]);
    expect(byPath(report, 'docs/one.md').owners, 'a file entry of the first task').toEqual([T1]);
    expect(byPath(report, 'docs/two.md').owners, 'a file entry of the second task').toEqual([T2]);
    expect(byPath(report, 'src/a/old.ts').owners).toEqual([T1, T2]);
    expect(byPath(report, 'src/a/moved.ts').owners, 'the old side of the rename').toEqual([T1, T2]);
    expect(byPath(report, 'src/a/moved-again.ts').owners, 'the new side of the rename').toEqual([T1, T2]);
    expect(report.paths.every((entry) => !entry.lifecycle && entry.forbidden.length === 0 && entry.granted === null)).toBe(true);
    expect(text.stdout, 'the text report lists both sides of the rename').toEqual(expect.arrayContaining([
      `src/a/moved.ts (renamed-from): owned by ${T1}, ${T2}`,
      `src/a/moved-again.ts (renamed-to): owned by ${T1}, ${T2}`,
    ]));
    expect(text.stdout.at(-1), 'the summary line').toContain(`${ID}: 7 changed paths on ${BRANCH} against master`);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-UNOWNED
  it('WI-0321-10000000_TC-UNOWNED exits 1 and names a changed path that no task owns', async () => {
    const root = await createRepository({ t1: ['src/a'], files: ['src/a/in.ts', 'other/out.ts', 'src/ab.ts'] });
    await commitOnBranch(root, 'the branch change', {
      'src/a/in.ts': `${body('src/a/in.ts')}edit\n`,
      'other/out.ts': `${body('other/out.ts')}edit\n`,
      'src/ab.ts': `${body('src/ab.ts')}edit\n`,
    });
    const { report, json, text } = await check(root);
    expect(json.code).toBe(1);
    expect(report.valid).toBe(false);
    expect(report.findings).toEqual([
      { path: 'other/out.ts', kind: 'not-owned', tasks: [], nonGoal: null, entry: null },
      { path: 'src/ab.ts', kind: 'not-owned', tasks: [], nonGoal: null, entry: null },
    ]);
    expect(byPath(report, 'src/a/in.ts').owners).toEqual([T1]);
    expect(byPath(report, 'src/ab.ts').owners, 'a name prefix of an entry is not covered').toEqual([]);
    expect(text.stdout.join('\n')).toContain('other/out.ts (modified): not inside the ownedPaths of any task');
    expect(text.stdout.join('\n')).toContain(`src/a/in.ts (modified): owned by ${T1}`);
    expect(text.stdout.at(-1)).toContain('2 findings');
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-APPROVAL-ONLY
  it('WI-0321-10000000_TC-APPROVAL-ONLY lets only a scope approval commit add to the ownership; an edit of a task record by any other commit does not', async () => {
    const root = await createRepository({ t1: ['src'], files: ['src/x.ts', 'extra/a.txt', 'extra/b.txt'] });
    await commitOnBranch(root, 'the branch change', { 'extra/a.txt': `${body('extra/a.txt')}edit\n`, 'extra/b.txt': `${body('extra/b.txt')}edit\n` });
    await extendOwnedPaths(root, T1, ['extra/a.txt'], approval(T1), 'Why: a.txt is needed.');
    await extendOwnedPaths(root, T1, ['extra/b.txt'], `${ID}: chore: edit the task record`);
    const { report, json } = await check(root);
    expect(json.code).toBe(1);
    expect(byPath(report, 'extra/a.txt').owners, 'owned through the approval commit').toEqual([T1]);
    expect(byPath(report, 'extra/b.txt').owners, 'a commit with another subject owns nothing').toEqual([]);
    expect(report.findings).toEqual([{ path: 'extra/b.txt', kind: 'not-owned', tasks: [], nonGoal: null, entry: null }]);
    // The task records themselves are lifecycle files: they were changed by both commits and give no finding.
    expect(byPath(report, `${STEPS}/${T1}-implementation.yaml`).lifecycle).toBe(true);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-FORBIDDEN
  it('WI-0321-10000000_TC-FORBIDDEN reports a path inside a forbiddenFileWrites entry as a finding that names the non-goal and the entry, also when a task owns it', async () => {
    const root = await createRepository({
      t1: ['tools', 'secret.txt', 'src'],
      nonGoals: { 'no-tools': ['tools/'], 'no-secret': ['secret.txt', 'tools/private'] },
      files: ['tools/x.ts', 'tools/private/y.ts', 'secret.txt', 'src/ok.ts'],
    });
    await commitOnBranch(root, 'the branch change', {
      'tools/x.ts': `${body('tools/x.ts')}edit\n`,
      'tools/private/y.ts': `${body('tools/private/y.ts')}edit\n`,
      'secret.txt': `${body('secret.txt')}edit\n`,
      'src/ok.ts': `${body('src/ok.ts')}edit\n`,
    });
    const { report, json, text } = await check(root);
    expect(json.code).toBe(1);
    expect(byPath(report, 'tools/x.ts').owners, 'owned and still forbidden').toEqual([T1]);
    expect(byPath(report, 'tools/x.ts').forbidden).toEqual([{ nonGoal: 'no-tools', entry: 'tools/' }]);
    expect(byPath(report, 'tools/private/y.ts').forbidden).toEqual([{ nonGoal: 'no-tools', entry: 'tools/' }, { nonGoal: 'no-secret', entry: 'tools/private' }]);
    expect(byPath(report, 'src/ok.ts').forbidden).toEqual([]);
    expect(report.findings).toEqual([
      { path: 'secret.txt', kind: 'forbidden', tasks: [T1], nonGoal: 'no-secret', entry: 'secret.txt' },
      { path: 'tools/private/y.ts', kind: 'forbidden', tasks: [T1], nonGoal: 'no-tools', entry: 'tools/' },
      { path: 'tools/private/y.ts', kind: 'forbidden', tasks: [T1], nonGoal: 'no-secret', entry: 'tools/private' },
      { path: 'tools/x.ts', kind: 'forbidden', tasks: [T1], nonGoal: 'no-tools', entry: 'tools/' },
    ]);
    expect(text.stdout[0]).toBe(`secret.txt (modified): inside the forbiddenFileWrites entry "secret.txt" of non-goal "no-secret" (owned by ${T1}; no scope approval commit granted exactly this path)`);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-GRANT
  it('WI-0321-10000000_TC-GRANT grants a forbidden path only for exactly the path an approval commit added and named', async () => {
    const root = await createRepository({
      t1: ['src'],
      nonGoals: { vault: ['vault/'] },
      files: ['vault/p1.txt', 'vault/p2.txt', 'vault/d/p3.txt', 'vault/p4.txt', 'vault/p5.txt'],
    });
    const edit = (path: string) => ({ [path]: `${body(path)}edit\n` });
    await commitOnBranch(root, 'the branch change', { ...edit('vault/p1.txt'), ...edit('vault/p2.txt'), ...edit('vault/d/p3.txt'), ...edit('vault/p4.txt'), ...edit('vault/p5.txt') });
    const c1 = await extendOwnedPaths(root, T1, ['vault/p1.txt'], approval(T1), 'Decisions: grants vault/p1.txt, which overlaps the entry vault/ of non-goal vault.');
    await extendOwnedPaths(root, T1, ['vault/p2.txt'], approval(T1), 'Decisions: grants a path that it does not name.');
    await extendOwnedPaths(root, T1, ['vault/d'], approval(T1), 'Decisions: grants vault/d, which overlaps the entry vault/ of non-goal vault.');
    await extendOwnedPaths(root, T1, ['vault/p5.txt'], approval(T1), 'Decisions: grants vault/p5.txt, and names no entry.');
    const { report, json } = await check(root);
    expect(json.code).toBe(1);
    expect(byPath(report, 'vault/p1.txt').granted, 'exactly the path, named with the entry').toEqual({ commit: c1, task: T1 });
    for (const path of ['vault/p2.txt', 'vault/d/p3.txt', 'vault/p4.txt', 'vault/p5.txt']) expect(byPath(report, path).granted, path).toBeNull();
    expect(byPath(report, 'vault/p2.txt').owners, 'an approval that adds the path owns it but does not grant the entry').toEqual([T1]);
    expect(byPath(report, 'vault/d/p3.txt').owners, 'a directory above the path owns it').toEqual([T1]);
    expect(byPath(report, 'vault/p4.txt').owners).toEqual([]);
    expect(report.findings.map((finding) => `${finding.kind} ${finding.path}`)).toEqual([
      'forbidden vault/d/p3.txt',
      'forbidden vault/p2.txt',
      'not-owned vault/p4.txt',
      'forbidden vault/p4.txt',
      'forbidden vault/p5.txt',
    ]);
    expect(report.findings.find((finding) => finding.path === 'vault/p2.txt')).toMatchObject({ nonGoal: 'vault', entry: 'vault/', tasks: [T1] });

    // A variant with only the granted path changed exits 0, and the text report says who granted it.
    const variant = await createRepository({ t1: ['src'], nonGoals: { vault: ['vault/'] }, files: ['vault/p1.txt', 'src/a.ts'] });
    await commitOnBranch(variant, 'the branch change', { 'vault/p1.txt': `${body('vault/p1.txt')}edit\n`, 'src/a.ts': `${body('src/a.ts')}edit\n` });
    const commit = await extendOwnedPaths(variant, T1, ['vault/p1.txt'], approval(T1), 'Decisions: grants `vault/p1.txt`, inside the forbiddenFileWrites entry `vault/` of non-goal vault.');
    const granted = await check(variant);
    expect(granted.json.code).toBe(0);
    expect(granted.report.findings).toEqual([]);
    expect(byPath(granted.report, 'vault/p1.txt')).toMatchObject({ owners: [T1], forbidden: [{ nonGoal: 'vault', entry: 'vault/' }], granted: { commit, task: T1 } });
    expect(granted.text.stdout).toContain(`vault/p1.txt (modified): owned by ${T1}; granted by ${commit.slice(0, 12)} for ${T1}`);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-RENAME
  it('WI-0321-10000000_TC-RENAME checks both sides of a rename', async () => {
    const setup = { t1: ['src'], nonGoals: { vault: ['vault/'] }, files: ['other/u.txt', 'src/r.ts', 'src/s.ts'] } satisfies Setup;

    // An unowned file renamed to an owned path: the old side is a finding, the new side is owned.
    const toOwned = await createRepository(setup);
    await commitOnBranch(toOwned, 'rename in', {}, [['other/u.txt', 'src/u.txt']]);
    const first = await check(toOwned);
    expect(first.json.code).toBe(1);
    expect(first.report.paths.map((entry) => `${entry.change} ${entry.path}`)).toEqual(['renamed-from other/u.txt', 'renamed-to src/u.txt']);
    expect(first.report.findings).toEqual([{ path: 'other/u.txt', kind: 'not-owned', tasks: [], nonGoal: null, entry: null }]);

    // An owned file renamed to a path no task owns.
    const toUnowned = await createRepository(setup);
    await commitOnBranch(toUnowned, 'rename out', {}, [['src/r.ts', 'elsewhere/r.ts']]);
    const second = await check(toUnowned);
    expect(second.json.code).toBe(1);
    expect(byPath(second.report, 'src/r.ts').owners).toEqual([T1]);
    expect(second.report.findings).toEqual([{ path: 'elsewhere/r.ts', kind: 'not-owned', tasks: [], nonGoal: null, entry: null }]);

    // An owned file renamed into a forbiddenFileWrites entry, which a task owns too.
    const intoForbidden = await createRepository({ ...setup, t2: ['vault'] });
    await commitOnBranch(intoForbidden, 'rename into the vault', {}, [['src/s.ts', 'vault/s.ts']]);
    const third = await check(intoForbidden);
    expect(third.json.code).toBe(1);
    expect(byPath(third.report, 'vault/s.ts')).toMatchObject({ change: 'renamed-to', owners: [T2], forbidden: [{ nonGoal: 'vault', entry: 'vault/' }] });
    expect(third.report.findings).toEqual([{ path: 'vault/s.ts', kind: 'forbidden', tasks: [T2], nonGoal: 'vault', entry: 'vault/' }]);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-LIFECYCLE
  it('WI-0321-10000000_TC-LIFECYCLE gives no finding for the work item\'s work-item.json and task records, and checks every other file', async () => {
    const root = await createRepository({ t1: ['src'], nonGoals: { 'no-docs': ['.docs/'] }, files: ['src/ok.ts'] });
    const record = JSON.parse(await readFile(join(root, RECORD), 'utf8')) as Record<string, unknown>;
    await commitOnBranch(root, 'lifecycle only', {
      [RECORD]: `${JSON.stringify({ ...record, status: 'active', note: 'edited' }, null, 2)}\n`,
      [`${STEPS}/${T2}-implementation.yaml`]: taskEnvelope(T2, ['src']),
      [`${STEPS}/${ID}-extra-review.yaml`]: 'taskType: review\n',
    });
    const first = await check(root);
    expect(first.json.code).toBe(0);
    expect(first.report.findings).toEqual([]);
    expect(first.report.paths.filter((entry) => entry.lifecycle).map((entry) => entry.path).sort()).toEqual([RECORD, `${STEPS}/${ID}-extra-review.yaml`, `${STEPS}/${T2}-implementation.yaml`].sort());
    expect(byPath(first.report, RECORD).forbidden, 'forbidden entries are still reported').toEqual([{ nonGoal: 'no-docs', entry: '.docs/' }]);

    await commitOnBranch(root, 'other files of the directory', {
      [`.docs/work-items/${ID}/notes.md`]: 'notes\n',
      '.docs/work-items/WI-0002/steps/WI-0002-task.yaml': 'taskType: review\n',
      '.docs/work-items/WI-0002/work-item.json': '{}\n',
    });
    const second = await check(root);
    expect(second.json.code).toBe(1);
    expect(second.report.findings.map((finding) => `${finding.kind} ${finding.path}`)).toEqual([
      `not-owned .docs/work-items/${ID}/notes.md`,
      `forbidden .docs/work-items/${ID}/notes.md`,
      'not-owned .docs/work-items/WI-0002/steps/WI-0002-task.yaml',
      'forbidden .docs/work-items/WI-0002/steps/WI-0002-task.yaml',
      'not-owned .docs/work-items/WI-0002/work-item.json',
      'forbidden .docs/work-items/WI-0002/work-item.json',
    ]);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-FAILURES-AND-READ-ONLY
  it('WI-0321-10000000_TC-FAILURES-AND-READ-ONLY refuses a target it cannot check and never changes the repository', async () => {
    const root = await createRepository({ t1: ['src'], files: ['src/a.ts'] });
    await write(root, '.docs/work-items/WI-0005/work-item-request.md', '# Request only\n');
    await write(root, '.docs/work-items/WI-0006/work-item.json', `${JSON.stringify({ workItemId: 'WI-0006', status: 'active', title: 'No branch', context: { mergeTarget: { branch: 'master' } } })}\n`);
    await write(root, '.docs/work-items/WI-0007/work-item.json', `${JSON.stringify({ workItemId: 'WI-0007', status: 'active', title: 'No such branch', context: { branch: { name: 'WI-0007-missing' } } })}\n`);
    await git(root, ['add', '-A']);
    await git(root, ['commit', '--quiet', '-m', 'more work items']);
    await commitOnBranch(root, 'the branch change', { 'src/a.ts': `${body('src/a.ts')}edit\n` });
    await write(root, 'uncommitted.txt', 'dirty\n');
    await git(root, ['worktree', 'add', '--quiet', `${root}-extra`, '-b', 'unrelated']);
    temporaryDirectories.push(`${root}-extra`);

    const failures: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['no --work-item', []],
      ['a malformed id', ['--work-item', 'wi-1']],
      ['a repeated --work-item', ['--work-item', ID, '--work-item', ID]],
      ['a work item with no directory', ['--work-item', 'WI-0404']],
      ['a request-only work item', ['--work-item', 'WI-0005']],
      ['a work item that names no context branch', ['--work-item', 'WI-0006']],
      ['a work item whose context branch does not exist', ['--work-item', 'WI-0007']],
    ];
    for (const json of [false, true]) {
      for (const [label, args] of failures) {
        const before = await snapshot(root);
        const result = await run(['work-item', 'paths-check', ...args, ...(json ? ['--json'] : [])], root);
        expect(result.code, `${label} (json ${json})`).toBe(1);
        expect(result.stdout, `${label} (json ${json}) writes nothing to stdout`).toEqual([]);
        expect(result.stderr.split('\n').filter((line) => line.length > 0), `${label} (json ${json}) is one line`).toHaveLength(1);
        expect(await snapshot(root), `${label} (json ${json}) changed the repository`).toEqual(before);
      }
    }

    // Runs that exit 0 and 1 change nothing either.
    for (const args of [['--work-item', ID], ['--work-item', ID, '--json']]) {
      const before = await snapshot(root);
      const result = await run(['work-item', 'paths-check', ...args], root);
      expect(result.code).toBe(0);
      expect(await snapshot(root)).toEqual(before);
    }
    await commitOnBranch(root, 'an unowned change', { 'unowned.txt': 'x\n' });
    const before = await snapshot(root);
    expect((await run(['work-item', 'paths-check', '--work-item', ID], root)).code).toBe(1);
    expect(await snapshot(root)).toEqual(before);
  });

  // SDLC-TEST-CASE: WI-0321-10000000_TC-JSON-SCHEMA
  it('WI-0321-10000000_TC-JSON-SCHEMA validates the --json reports against the closed response schema', async () => {
    const passing = await createRepository({ t1: ['src'], files: ['src/a.ts'] });
    await commitOnBranch(passing, 'the branch change', { 'src/a.ts': `${body('src/a.ts')}edit\n` });
    const passed = await check(passing);
    expect(passed.json.code).toBe(0);

    const failing = await createRepository({ t1: ['src'], nonGoals: { vault: ['vault/'] }, files: ['src/a.ts', 'src/b.ts', 'vault/granted.txt', 'vault/bad.txt', 'other/x.txt'] });
    await commitOnBranch(failing, 'the branch change', {
      'src/a.ts': `${body('src/a.ts')}edit\n`,
      'vault/granted.txt': `${body('vault/granted.txt')}edit\n`,
      'vault/bad.txt': `${body('vault/bad.txt')}edit\n`,
      'other/x.txt': `${body('other/x.txt')}edit\n`,
      [RECORD]: `${JSON.stringify({ edited: true })}\n`,
    }, [['src/b.ts', 'src/c.ts']]);
    await extendOwnedPaths(failing, T1, ['vault/granted.txt'], approval(T1), 'Decisions: grants vault/granted.txt, inside the entry vault/.');
    const failed = await check(failing);
    expect(failed.json.code).toBe(1);
    expect(failed.report.paths.some((entry) => entry.granted !== null)).toBe(true);
    expect(failed.report.paths.some((entry) => entry.lifecycle)).toBe(true);
    expect(failed.report.paths.some((entry) => entry.change === 'renamed-from')).toBe(true);
    expect(new Set(failed.report.findings.map((finding) => finding.kind))).toEqual(new Set(['not-owned', 'forbidden']));

    // The schema is closed: an extra property is rejected, at the top level and in a path.
    expect((await validateAgainstSchema(SCHEMA_PATH, { ...failed.report, extra: true })).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(SCHEMA_PATH, { ...failed.report, paths: [{ ...failed.report.paths[0], extra: true }] })).length).toBeGreaterThan(0);
  });
});
