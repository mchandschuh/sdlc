import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { DiscoveryError } from './discovery.js';
import { REQUEST_PRIORITIES, isRequestPriority, parseRequestDocument, type RequestPriority } from './work-item-request.js';

const MASTER = 'master';
const WORK_ITEM_ID = /^WI-[0-9]{4}$/u;
const WORK_ITEM_V2 = 'https://schemas.handschuh.dev/sdlc/work-item/v2';
/** The opening `---` line of a front-matter document, with its line break. */
const FRONT_MATTER_OPENING = /^---\r?\n/u;

export const WORK_ITEM_UPDATE_PRIORITY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-update-priority/v1';

export interface WorkItemUpdatePriorityOptions {
  readonly workItemId: string;
  readonly priority: string;
}

export interface WorkItemUpdatePriorityBranch {
  readonly branch: string;
  readonly commit: string;
  /** The repository-relative paths the commit changed, sorted. */
  readonly paths: readonly string[];
}

export interface WorkItemUpdatePriorityReport {
  readonly schema: typeof WORK_ITEM_UPDATE_PRIORITY_SCHEMA;
  readonly workItemId: string;
  readonly priority: RequestPriority;
  readonly changed: boolean;
  /** Master first, then the context branch, for each branch this run committed to. */
  readonly branches: readonly WorkItemUpdatePriorityBranch[];
  /** The commit subject, or null when nothing was committed. */
  readonly message: string | null;
}

/**
 * Test seams: callbacks run at fixed points of an update. A callback that throws fails the update at that
 * point, as a failing Git operation would. The CLI does not expose them.
 */
export interface WorkItemUpdatePrioritySeams {
  /** After the branch tips and files are read, the refusal checks passed, and the commits were made, before the branches move. */
  readonly beforeBranchesMove?: () => Promise<void> | void;
  /** After the branches moved, before the checkouts that have them checked out are brought in line. */
  readonly afterBranchesMoved?: () => Promise<void> | void;
}

/** One branch the update changes: its tip as read, the new bytes of each changed path, and the commit made on it. */
interface BranchChange {
  readonly branch: string;
  readonly ref: string;
  readonly tip: string;
  readonly files: ReadonlyMap<string, Buffer>;
  commit?: string;
}

interface Worktree {
  readonly path: string;
  readonly branch: string | null;
}

/** A checkout that has a changed branch checked out, and the state of each changed path in it before the run. */
interface Checkout {
  readonly path: string;
  readonly change: BranchChange;
  readonly before: ReadonlyMap<string, { readonly bytes: Buffer | null; readonly index: string }>;
}

class GitError extends Error {
  constructor(readonly args: readonly string[], readonly stderr: string) {
    super(firstLine(stderr) || `git ${args.join(' ')} failed`);
  }
}

/** The first meaningful line of Git's error output, without its `fatal:` or `error:` prefix. */
function firstLine(text: string): string {
  const line = text.split(/\r?\n/u).map((part) => part.trim()).find(Boolean) ?? '';
  return line.replace(/^(?:fatal|error):\s*/u, '').replace(/[.\s]+$/u, '');
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/gu, '; ');
}

/** Run Git in `root` with the given standard input and environment; the untrimmed standard output. */
function runGit(root: string, args: readonly string[], options: { readonly input?: string | Buffer; readonly env?: NodeJS.ProcessEnv } = {}): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['-C', root, ...args], { env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => reject(new GitError(args, error.message)));
    child.on('close', (code) => {
      if (code === 0) resolvePromise(Buffer.concat(stdout));
      else reject(new GitError(args, Buffer.concat(stderr).toString('utf8')));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

async function git(root: string, args: readonly string[], options?: { readonly input?: string | Buffer; readonly env?: NodeJS.ProcessEnv }): Promise<string> {
  return (await runGit(root, args, options)).toString('utf8').trim();
}

async function gitOptional(root: string, args: readonly string[]): Promise<string | null> {
  try {
    return await git(root, args);
  } catch {
    return null;
  }
}

async function branchTip(root: string, branch: string): Promise<string | null> {
  return gitOptional(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
}

/** The bytes of `path` at `revision`, or null when the commit has no file there. */
async function blobAt(root: string, revision: string, path: string): Promise<Buffer | null> {
  const entry = await git(root, ['ls-tree', '--full-tree', revision, '--', path]);
  const match = /^(\d+) (\S+) ([0-9a-f]+)\t/u.exec(entry);
  if (match === null) return null;
  if (match[2] !== 'blob') throw new DiscoveryError(`${path} at ${revision} is not a file.`);
  return runGit(root, ['cat-file', 'blob', match[3]!]);
}

function workItemIdValue(value: string): string {
  if (!WORK_ITEM_ID.test(value)) {
    throw new DiscoveryError(`--work-item must be a work-item identifier such as WI-0001: ${JSON.stringify(value)}`);
  }
  return value;
}

function priorityValue(value: string): RequestPriority {
  if (!isRequestPriority(value)) throw new DiscoveryError(`--priority must be one of ${REQUEST_PRIORITIES.join(', ')}.`);
  return value;
}

/**
 * The request with its front-matter `priority` value replaced, every other byte kept: the title, the key
 * order, comments, and everything from the closing `---` line on. A legacy `# Title` request, which states no
 * priority, is returned unchanged. A request that breaks the request document rule is refused.
 */
function requestWithPriority(current: Buffer, path: string, branch: string, priority: RequestPriority): Buffer {
  const source = current.toString('utf8');
  const document = parseRequestDocument(source);
  if (document === undefined || !Buffer.from(source, 'utf8').equals(current)) {
    throw new DiscoveryError(`Invalid work-item request document on ${branch}: ${path}; nothing was changed.`);
  }
  if (document.priority === undefined) return current;
  const opening = FRONT_MATTER_OPENING.exec(source)![0];
  const yamlText = source.slice(opening.length, source.length - document.body.length);
  const node = YAML.parseDocument(yamlText, { uniqueKeys: true }).get('priority', true) as { range?: [number, number, number] } | undefined;
  const range = node?.range;
  if (range === undefined) throw new DiscoveryError(`Cannot find the priority of ${path} on ${branch}; nothing was changed.`);
  const start = opening.length + range[0];
  const end = opening.length + range[1];
  const updated = `${source.slice(0, start)}${priority}${source.slice(end)}`;
  const result = parseRequestDocument(updated);
  if (result === undefined || result.title !== document.title || result.priority !== priority || result.body !== document.body) {
    throw new DiscoveryError(`Setting the priority of ${path} on ${branch} would not keep its title and body; nothing was changed.`);
  }
  return Buffer.from(updated, 'utf8');
}

interface Member {
  readonly key: string;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly valueEnd: number;
}

function skipWhitespace(text: string, index: number): number {
  while (index < text.length && /\s/u.test(text[index]!)) index += 1;
  return index;
}

/** The index after the JSON string that starts at `index`. */
function skipString(text: string, index: number): number {
  for (let position = index + 1; position < text.length; position += 1) {
    if (text[position] === '\\') position += 1;
    else if (text[position] === '"') return position + 1;
  }
  return text.length;
}

/** The index after the JSON value that starts at `index`. */
function skipValue(text: string, index: number): number {
  if (text[index] === '"') return skipString(text, index);
  if (text[index] === '{' || text[index] === '[') {
    let depth = 0;
    for (let position = index; position < text.length; position += 1) {
      const character = text[position];
      if (character === '"') position = skipString(text, position) - 1;
      else if (character === '{' || character === '[') depth += 1;
      else if (character === '}' || character === ']') {
        depth -= 1;
        if (depth === 0) return position + 1;
      }
    }
    return text.length;
  }
  let position = index;
  while (position < text.length && !/[\s,}\]]/u.test(text[position]!)) position += 1;
  return position;
}

/** The members of the top-level object of a JSON text that JSON.parse accepted, with their source offsets. */
function topLevelMembers(text: string): Member[] {
  const members: Member[] = [];
  let index = skipWhitespace(text, 0) + 1;
  index = skipWhitespace(text, index);
  if (text[index] === '}') return members;
  for (;;) {
    index = skipWhitespace(text, index);
    const keyStart = index;
    const keyEnd = skipString(text, keyStart);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    const valueStart = skipWhitespace(text, skipWhitespace(text, keyEnd) + 1);
    const valueEnd = skipValue(text, valueStart);
    members.push({ key, keyStart, keyEnd, valueStart, valueEnd });
    index = skipWhitespace(text, valueEnd);
    if (text[index] !== ',') return members;
    index += 1;
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
  return leftKeys.every((key) => sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

/**
 * The work-item.json text with its top-level `priority` set, every other byte kept: an existing value is
 * replaced in place; otherwise one member is inserted before the member that follows `type` (or `title`, or the
 * first member), with the separator and spacing of its neighbours, so a pretty-printed record gains one line.
 */
function recordWithPriority(current: Buffer, path: string, branch: string, priority: RequestPriority): Buffer {
  const source = current.toString('utf8');
  let record: unknown;
  try {
    record = JSON.parse(source);
  } catch {
    record = undefined;
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record) || !Buffer.from(source, 'utf8').equals(current)) {
    throw new DiscoveryError(`${path} on ${branch} is not a JSON object; nothing was changed.`);
  }
  const members = topLevelMembers(source);
  const value = JSON.stringify(priority);
  let updated: string;
  const existing = members.filter((member) => member.key === 'priority');
  if (existing.length > 0) {
    updated = source;
    for (const member of [...existing].reverse()) updated = `${updated.slice(0, member.valueStart)}${value}${updated.slice(member.valueEnd)}`;
  } else if (members.length === 0) {
    const open = source.indexOf('{');
    updated = `${source.slice(0, open + 1)}${JSON.stringify('priority')}: ${value}${source.slice(open + 1)}`;
  } else {
    const after = ['type', 'title'].map((key) => members.findIndex((member) => member.key === key)).find((index) => index >= 0 && index + 1 < members.length);
    const anchorIndex = after === undefined ? 0 : after + 1;
    const anchor = members[anchorIndex]!;
    const separator = source.slice(anchor.keyEnd, anchor.valueStart);
    const gap = anchorIndex === 0 ? source.slice(source.indexOf('{') + 1, anchor.keyStart) : source.slice(source.indexOf(',', members[anchorIndex - 1]!.valueEnd) + 1, anchor.keyStart);
    updated = `${source.slice(0, anchor.keyStart)}${JSON.stringify('priority')}${separator}${value},${gap}${source.slice(anchor.keyStart)}`;
  }
  let result: unknown;
  try {
    result = JSON.parse(updated);
  } catch {
    result = undefined;
  }
  if (!sameJson(result, { ...(record as Record<string, unknown>), priority })) {
    throw new DiscoveryError(`Setting the priority of ${path} on ${branch} would change more than its priority; nothing was changed.`);
  }
  return Buffer.from(updated, 'utf8');
}

function isV2Record(bytes: Buffer): boolean {
  try {
    return (JSON.parse(bytes.toString('utf8')) as { schema?: unknown } | null)?.schema === WORK_ITEM_V2;
  } catch {
    return false;
  }
}

function contextBranchName(bytes: Buffer): string | undefined {
  try {
    const name = (JSON.parse(bytes.toString('utf8')) as { context?: { branch?: { name?: unknown } } } | null)?.context?.branch?.name;
    return typeof name === 'string' && name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The changed files of `branch` at `tip`: the request and work-item.json with the new priority, where they differ. */
async function branchChange(root: string, workItemId: string, branch: string, tip: string, priority: RequestPriority): Promise<BranchChange> {
  const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
  const recordPath = `.docs/work-items/${workItemId}/work-item.json`;
  const files = new Map<string, Buffer>();
  const request = await blobAt(root, tip, requestPath);
  if (request !== null) {
    const updated = requestWithPriority(request, requestPath, branch, priority);
    if (!updated.equals(request)) files.set(requestPath, updated);
  }
  const record = await blobAt(root, tip, recordPath);
  if (record !== null) {
    if (isV2Record(record)) {
      throw new DiscoveryError(`${workItemId} has a work-item/v2 record on ${branch} (${recordPath}), which has no priority; nothing was changed.`);
    }
    const updated = recordWithPriority(record, recordPath, branch, priority);
    if (!updated.equals(record)) files.set(recordPath, updated);
  }
  return { branch, ref: `refs/heads/${branch}`, tip, files };
}

async function listWorktrees(root: string): Promise<Worktree[]> {
  const worktrees: Worktree[] = [];
  let path: string | null = null;
  let branch: string | null = null;
  let usable = true;
  for (const line of [...(await git(root, ['worktree', 'list', '--porcelain'])).split(/\r?\n/u), '']) {
    if (line.startsWith('worktree ')) {
      path = line.slice('worktree '.length);
      branch = null;
      usable = true;
    } else if (line.startsWith('branch ')) {
      branch = line.slice('branch '.length);
    } else if (line === 'bare' || line.startsWith('prunable')) {
      usable = false;
    } else if (line === '' && path !== null) {
      if (usable) worktrees.push({ path, branch });
      path = null;
      branch = null;
    }
  }
  return worktrees;
}

/** The index entry of `path` in `checkout` (mode, object, and stage), or an empty string when it has none. */
async function indexEntry(checkout: string, path: string): Promise<string> {
  return git(checkout, ['--literal-pathspecs', 'ls-files', '--stage', '--', path]);
}

async function fileBytes(path: string): Promise<Buffer | null> {
  try {
    if (!(await lstat(path)).isFile()) return null;
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Create the commit of one branch change in an isolated index: the tip's tree with the changed blobs. */
async function createCommit(root: string, change: BranchChange, message: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sdlc-update-priority-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') };
  try {
    await git(root, ['read-tree', change.tip], { env });
    for (const [path, bytes] of change.files) {
      const mode = /^(\d+) /u.exec(await git(root, ['ls-tree', '--full-tree', change.tip, '--', path]))?.[1] ?? '100644';
      const blob = await git(root, ['hash-object', '-w', '--stdin'], { input: bytes });
      await git(root, ['update-index', '--cacheinfo', `${mode},${blob},${path}`], { env });
    }
    const tree = await git(root, ['write-tree'], { env });
    return await git(root, ['commit-tree', tree, '-p', change.tip, '-m', message], { env });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Move every ref of `updates` from its old to its new commit in one all-or-nothing transaction. */
async function moveRefs(root: string, updates: ReadonlyArray<{ readonly ref: string; readonly next: string; readonly old: string }>, reason: string): Promise<void> {
  const input = updates.map((update) => `update ${update.ref} ${update.next} ${update.old}\n`).join('');
  await git(root, ['update-ref', '-m', reason, '--stdin'], { input });
}

/** Make the files and index entries of the changed paths in `checkout` match `commit`. */
async function bringInLine(checkout: Checkout, commit: string): Promise<void> {
  const paths = [...checkout.change.files.keys()];
  await git(checkout.path, ['--literal-pathspecs', 'reset', '--quiet', commit, '--', ...paths]);
  for (const [path, bytes] of checkout.change.files) await writeFile(join(checkout.path, path), bytes);
}

/**
 * Put the changed paths of `checkout` back as they were before the run, touching only what differs, so a
 * checkout that was never changed needs no index lock. Returns what could not be restored.
 */
async function restoreCheckout(checkout: Checkout): Promise<string[]> {
  const left: string[] = [];
  for (const [path, before] of checkout.before) {
    try {
      if (await indexEntry(checkout.path, path) !== before.index) {
        await git(checkout.path, ['--literal-pathspecs', 'reset', '--quiet', checkout.change.tip, '--', path]);
      }
    } catch {
      left.push(`the index entry of ${path} in ${checkout.path} (run \`git reset -- ${path}\` there)`);
    }
    try {
      const full = join(checkout.path, path);
      const bytes = await fileBytes(full);
      if (before.bytes === null ? bytes !== null : bytes === null || !bytes.equals(before.bytes)) {
        if (before.bytes === null) await rm(full, { force: true });
        else await writeFile(full, before.bytes);
      }
    } catch {
      left.push(`${path} in ${checkout.path} (run \`git checkout ${checkout.change.tip} -- ${path}\` there)`);
    }
  }
  return left;
}

/**
 * Set the priority of one work item in its work-item-request.md and work-item.json on master and, when
 * master's work-item.json names a context branch that exists, on that branch too. Each changed branch gets
 * one commit made from its tip in an isolated index; all changed branches then move in one all-or-nothing ref
 * transaction against the tips read, and every checkout that has one of them checked out is brought in line
 * for the changed paths only. When that fails, the branches are moved back and the checkouts restored.
 * Planning branches are never written: a request-only work item with a planning branch is refused.
 */
export async function updateWorkItemPriority(
  repositoryRoot: string,
  options: WorkItemUpdatePriorityOptions,
  seams: WorkItemUpdatePrioritySeams = {},
): Promise<WorkItemUpdatePriorityReport> {
  const workItemId = workItemIdValue(options.workItemId);
  const priority = priorityValue(options.priority);
  const requestPath = `.docs/work-items/${workItemId}/work-item-request.md`;
  const recordPath = `.docs/work-items/${workItemId}/work-item.json`;
  const report = { schema: WORK_ITEM_UPDATE_PRIORITY_SCHEMA, workItemId, priority } as const;

  const masterTip = await branchTip(repositoryRoot, MASTER);
  if (masterTip === null) throw new DiscoveryError(`Branch ${MASTER} does not exist in ${repositoryRoot}.`);
  const request = await blobAt(repositoryRoot, masterTip, requestPath);
  if (request === null) throw new DiscoveryError(`${workItemId} has no request on ${MASTER}: ${requestPath}; nothing was changed.`);
  const record = await blobAt(repositoryRoot, masterTip, recordPath);

  const changes: BranchChange[] = [];
  if (record === null) {
    const document = parseRequestDocument(request.toString('utf8'));
    if (document !== undefined && document.priority === undefined) {
      throw new DiscoveryError(`${workItemId} is request-only and its request ${requestPath} on ${MASTER} is a legacy "# <title>" document, which states no priority; nothing was changed.`);
    }
    const planning = `${workItemId}-planning`;
    if (await branchTip(repositoryRoot, planning) !== null) {
      throw new DiscoveryError(`${workItemId} is request-only and its planning branch ${planning} exists; planning branches are never written, so set the priority once planning is merged. Nothing was changed.`);
    }
    changes.push(await branchChange(repositoryRoot, workItemId, MASTER, masterTip, priority));
  } else {
    changes.push(await branchChange(repositoryRoot, workItemId, MASTER, masterTip, priority));
    const context = contextBranchName(record);
    if (context !== undefined && context !== MASTER) {
      if (context === `${workItemId}-planning`) {
        throw new DiscoveryError(`${workItemId} names the planning branch ${context} as its context branch; planning branches are never written, so nothing was changed.`);
      }
      const contextTip = await branchTip(repositoryRoot, context);
      if (contextTip !== null) changes.push(await branchChange(repositoryRoot, workItemId, context, contextTip, priority));
    }
  }

  const changed = changes.filter((change) => change.files.size > 0);
  if (changed.length === 0) return { ...report, changed: false, branches: [], message: null };

  // Refuse before anything moves when a checkout of a changed branch has an uncommitted change to a changed path.
  const worktrees = await listWorktrees(repositoryRoot);
  const checkouts: Checkout[] = [];
  for (const change of changed) {
    for (const worktree of worktrees.filter((candidate) => candidate.branch === change.ref)) {
      const paths = [...change.files.keys()];
      const status = await git(worktree.path, ['--literal-pathspecs', 'status', '--porcelain=v1', '--untracked-files=all', '--', ...paths]);
      if (status !== '') {
        const dirty = paths.find((path) => status.includes(path)) ?? paths[0]!;
        throw new DiscoveryError(`Cannot set the priority of ${workItemId}: ${dirty} has uncommitted changes in ${worktree.path}, which has ${change.branch} checked out; commit or discard them first. Nothing was changed.`);
      }
      const before = new Map<string, { bytes: Buffer | null; index: string }>();
      for (const path of paths) before.set(path, { bytes: await fileBytes(join(worktree.path, path)), index: await indexEntry(worktree.path, path) });
      checkouts.push({ path: worktree.path, change, before });
    }
  }

  const message = `${workItemId}: chore(work-item): set priority to ${priority}`;
  for (const change of changed) {
    try {
      change.commit = await createCommit(repositoryRoot, change, message);
    } catch (error) {
      throw new DiscoveryError(`Cannot set the priority of ${workItemId}: creating the commit on ${change.branch} failed (${oneLine(error instanceof Error ? error.message : String(error))}); nothing was changed.`);
    }
  }

  await seams.beforeBranchesMove?.();
  try {
    await moveRefs(repositoryRoot, changed.map((change) => ({ ref: change.ref, next: change.commit!, old: change.tip })), message);
  } catch (error) {
    const moved: string[] = [];
    for (const change of changed) if (await branchTip(repositoryRoot, change.branch) !== change.tip) moved.push(change.branch);
    if (moved.length > 0) {
      throw new DiscoveryError(`Cannot set the priority of ${workItemId}: ${moved.join(' and ')} moved while the command ran; nothing was committed to any branch. Run it again.`);
    }
    throw new DiscoveryError(`Cannot set the priority of ${workItemId}: moving ${changed.map((change) => change.branch).join(' and ')} failed (${oneLine(error instanceof Error ? error.message : String(error))}); nothing was committed to any branch.`);
  }

  try {
    await seams.afterBranchesMoved?.();
    for (const checkout of checkouts) await bringInLine(checkout, checkout.change.commit!);
  } catch (error) {
    throw await rollBack(repositoryRoot, workItemId, changed, checkouts, oneLine(error instanceof Error ? error.message : String(error)));
  }

  return {
    ...report,
    changed: true,
    branches: changed.map((change) => ({ branch: change.branch, commit: change.commit!, paths: [...change.files.keys()].sort() })),
    message,
  };
}

/**
 * Undo an update whose branches already moved: move them back to the tips read in one transaction against the
 * new commits, then restore the changed paths of every checkout. When a branch moved again so the branches
 * cannot be moved back, the branches and checkouts are left as they are and the error names the commits to revert.
 */
async function rollBack(root: string, workItemId: string, changed: readonly BranchChange[], checkouts: readonly Checkout[], cause: string): Promise<DiscoveryError> {
  const prefix = `Cannot set the priority of ${workItemId}: bringing a checkout in line failed (${cause})`;
  try {
    await moveRefs(root, changed.map((change) => ({ ref: change.ref, next: change.tip, old: change.commit! })), `${workItemId}: roll back priority update`);
  } catch {
    const commits = changed.map((change) => `${change.commit} on ${change.branch}`).join(' and ');
    return new DiscoveryError(`${prefix}, and a branch moved again, so the update could not be rolled back; revert ${commits} if the update is unwanted, and run \`git reset\` on the changed files in each checkout that differs from its branch.`);
  }
  const left: string[] = [];
  for (const checkout of checkouts) left.push(...await restoreCheckout(checkout));
  if (left.length > 0) {
    return new DiscoveryError(`${prefix}; the branches were moved back and nothing was committed, but the rollback left: ${left.join('; ')}.`);
  }
  return new DiscoveryError(`${prefix}; the branches were moved back and every checkout restored, so nothing was changed. Run it again once the cause is resolved.`);
}
