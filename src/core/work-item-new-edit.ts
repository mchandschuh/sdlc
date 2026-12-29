import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import YAML from 'yaml';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import { parseNamedDependency, parseStoredDependency, type StoredDependency } from './dependency-reference.js';
import { DiscoveryError } from './discovery.js';
import {
  assertDependenciesExist,
  commitFailure,
  declaringRepositories,
  dependsOnValues,
  namedCheckout,
  removeGeneratedRequest,
  requestContent,
  storedDependencies,
  titleValue,
} from './work-item-new.js';
import { parseRequestDocument, type RequestDocument } from './work-item-request.js';

const TARGET_BRANCH = 'master';
const MASTER_REF = `refs/heads/${TARGET_BRANCH}`;
const WORK_ITEM_ID = /^WI-[0-9]+$/u;
const execFileAsync = promisify(execFile);

export const WORK_ITEM_NEW_EDIT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-new-edit/v1';

export type WorkItemNewEditField = 'title' | 'request' | 'dependsOn';

export interface WorkItemNewEditOptions {
  readonly workItemId: string;
  readonly title?: string;
  readonly request?: string;
  /** `--add-dependency` values: work items appended to the front-matter `dependsOn` when not declared yet (WI-0261). */
  readonly addDependencies?: readonly string[];
  /** `--remove-dependency` values: work items removed from the front-matter `dependsOn` (WI-0261). */
  readonly removeDependencies?: readonly string[];
}

export interface WorkItemNewEditReport {
  readonly schema: typeof WORK_ITEM_NEW_EDIT_SCHEMA;
  readonly workItemId: string;
  readonly requestPath: string;
  readonly changed: boolean;
  readonly fields: readonly WorkItemNewEditField[];
  readonly commit: string | null;
  readonly message: string | null;
}

/** The working-tree state of the request path before this run wrote it. */
type PathSnapshot =
  | { readonly kind: 'file'; readonly content: Buffer }
  | { readonly kind: 'absent' };

export function workItemIdValue(value: string): string {
  if (!WORK_ITEM_ID.test(value)) {
    throw new DiscoveryError(`--work-item must be a work-item identifier such as WI-0001: ${JSON.stringify(value)}`);
  }
  return value;
}

/** The opening `---` line of a front-matter document, with its line break. */
const FRONT_MATTER_OPENING = /^---\r?\n/u;
/** The closing `---` line of a front-matter head, with its line break when the document continues. */
const FRONT_MATTER_CLOSING = /---(?:\r?\n)?$/u;
/** The line break that ends a legacy heading line. */
const LINE_BREAK_END = /\r?\n$/u;

function invalidRequestDocument(requestPath: string): DiscoveryError {
  return new DiscoveryError(
    `Invalid work-item request document on ${TARGET_BRANCH}: ${requestPath}; only a front-matter document with exactly a single-line title, a priority, optionally single-line authoredBy and fromRepository values, a dependsOn sequence of distinct work-item identifiers and global work-item references, a workItemOverrides mapping, a \`status: withdrawn\`, an \`acceptance\` decision mapping, and no other key, or a legacy "# <title>" heading document, can be edited.`,
  );
}

/**
 * Split master's request into its parsed document and its head bytes: the front matter through
 * the closing `---` line, or the legacy heading line with its line break. Whether the document
 * follows the work-item-request rule is decided by parseRequestDocument, the check `work-item
 * list` and `work-item summary` apply; the body bytes after the head are kept as they are.
 */
export function readRequestDocument(current: Buffer, requestPath: string): { readonly document: RequestDocument; readonly head: string; readonly body: Buffer } {
  const source = current.toString('utf8');
  const document = parseRequestDocument(source);
  if (document === undefined) throw invalidRequestDocument(requestPath);
  const head = source.slice(0, source.length - document.body.length);
  const headBytes = Buffer.from(head, 'utf8');
  // A head that is not valid UTF-8 cannot be rebuilt byte for byte.
  if (!headBytes.equals(current.subarray(0, headBytes.length))) throw invalidRequestDocument(requestPath);
  return { document, head, body: current.subarray(headBytes.length) };
}

/**
 * Replace the `title` value of a front-matter block, and nothing else: every other byte is kept, so the other keys,
 * the key order, the comments, and the bytes of an `acceptance` mapping (its quoting, line continuations, and
 * sequence style) are not re-serialized.
 */
function frontMatterWithTitle(frontMatter: string, title: string): string {
  const node = YAML.parseDocument(frontMatter, { uniqueKeys: true }).get('title', true) as { range?: [number, number, number] } | undefined;
  const range = node?.range;
  if (range === undefined) throw new DiscoveryError('Cannot find the title in the front matter; nothing was written or committed.');
  // The new value is stringified, and quoted where YAML needs it, as formatRequestDocument writes it.
  const value = new YAML.Document(title).toString({ lineWidth: 0 }).replace(/\n$/u, '');
  // The range of a block scalar (`>-`, `|-`) ends after its last line break; that break ends the
  // title line and is kept, so the next key, or the closing `---`, stays on its own line.
  const lineBreak = /\r?\n$/u.exec(frontMatter.slice(range[0], range[1]))?.[0] ?? '';
  return `${frontMatter.slice(0, range[0])}${value}${lineBreak}${frontMatter.slice(range[1])}`;
}

/** The front-matter `dependsOn` after an edit: the declared entries without the removed ones, then the added ones not declared yet. */
function editedDependencies(declared: readonly string[], add: readonly string[], remove: readonly string[]): string[] {
  return [...declared.filter((entry) => !remove.includes(entry)), ...add.filter((entry) => !declared.includes(entry))];
}

/**
 * The entries an edit adds to and removes from the declared `dependsOn`, comparing work items by repository and
 * identifier, not by spelling (WI-0384): an added value of a work item declared under any spelling is not added, and a
 * removed value removes every entry that names its work item. A value equal to a declared entry is removed without
 * reading its repository. Bare identifiers alone are compared as they are, without reading the registry.
 */
async function dependencyEdit(
  repositoryRoot: string,
  workItemId: string,
  declared: readonly string[],
  addValues: readonly string[],
  removeValues: readonly string[],
): Promise<{ readonly add: readonly string[]; readonly remove: readonly string[] }> {
  const add = await storedDependencies(repositoryRoot, addValues, '--add-dependency');
  const bareOnly = [...declared, ...add, ...removeValues].every((entry) => parseStoredDependency(entry)?.repositoryId === null);
  const declaring = bareOnly ? undefined : await declaringRepositories(repositoryRoot);
  // The identity of a stored entry: the pair (repository, work item), one key for every spelling of it.
  const keyOf = (stored: StoredDependency): string => declaring === undefined ? stored.workItemId : declaring.repositories.key(stored);
  const entryKey = (entry: string): string => keyOf(parseStoredDependency(entry)!);
  if (add.some((entry) => entryKey(entry) === keyOf({ repositoryId: null, workItemId }))) {
    throw new DiscoveryError(`--add-dependency cannot name the edited work item ${workItemId}.`);
  }
  const removeKeys = new Map<string, string>();
  for (const value of removeValues) {
    const stored = parseStoredDependency(value);
    if (stored !== null) {
      removeKeys.set(keyOf(stored), value);
      continue;
    }
    // Only `<name>/<WI>` remains: it names a registered repository, whatever the request declares.
    const named = parseNamedDependency(value)!;
    const refuse = (reason: string): never => {
      throw new DiscoveryError(`--remove-dependency ${value}: ${reason}; nothing was written or committed.`);
    };
    const { repositories } = declaring!;
    const root = namedCheckout(declaring!, named.name, refuse);
    const repositoryId = repositories.isOwn(root) ? null : repositories.stableId(root) ?? `local/${basename(root)}`;
    removeKeys.set(keyOf({ repositoryId, workItemId: named.workItemId }), value);
  }
  const both = add.filter((entry) => removeKeys.has(entryKey(entry)));
  if (both.length > 0) {
    throw new DiscoveryError(`--add-dependency and --remove-dependency both name ${both.map((entry) => {
      const other = removeKeys.get(entryKey(entry))!;
      return other === entry ? entry : `${entry} and ${other}`;
    }).join(', ')}; give each work item to one of them.`);
  }
  const declaredKeys = new Set(declared.map(entryKey));
  return {
    add: add.filter((entry) => !declaredKeys.has(entryKey(entry))),
    remove: declared.filter((entry) => removeValues.includes(entry) || removeKeys.has(entryKey(entry))),
  };
}

/** What an edit changes in the front matter: a new title, and the added and removed `dependsOn` entries. */
interface FrontMatterEdit {
  readonly title?: string;
  readonly add: readonly string[];
  readonly remove: readonly string[];
}

/** One text change: delete `[start, end)` or, when `insert` is given, put it at `start`. */
interface TextChange {
  readonly start: number;
  readonly end: number;
  readonly insert?: string;
}

/** The start of the line that holds `offset`. */
function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/** The end of the line that holds `offset`, with its line break. */
function lineEnd(text: string, offset: number): number {
  const index = text.indexOf('\n', offset);
  return index === -1 ? text.length : index + 1;
}

/** Apply the changes from the end of the text to its start; at one offset a deletion goes before an insertion. */
function applyChanges(text: string, changes: readonly TextChange[]): string {
  const ordered = [...changes].sort((left, right) => right.start - left.start || (left.insert === undefined ? -1 : 1) - (right.insert === undefined ? -1 : 1));
  return ordered.reduce((current, change) => `${current.slice(0, change.start)}${change.insert ?? ''}${current.slice(change.end)}`, text);
}

/**
 * Change the `dependsOn` of a front-matter block by splicing text, and nothing else: every byte outside the `dependsOn`
 * block is kept (the other keys, their order and comments, an `acceptance` mapping's quoting and line continuations).
 * A block sequence loses the lines of the removed entries and gains one line per added entry after its last entry; a
 * flow sequence is rewritten in place as `[A, B]`; a missing key is created last, as a block sequence; a key whose
 * entries are all removed is dropped with its lines and its own comment.
 */
function frontMatterWithDependencies(frontMatter: string, add: readonly string[], remove: readonly string[]): string {
  const document = YAML.parseDocument(frontMatter, { uniqueKeys: true });
  const pair = YAML.isMap(document.contents)
    ? document.contents.items.find((item) => YAML.isScalar(item.key) && item.key.value === 'dependsOn')
    : undefined;
  const sequence = pair?.value;
  const entryOf = (item: unknown): string => String(YAML.isScalar(item) ? item.value : item);
  if (pair === undefined || !YAML.isSeq(sequence) || sequence.range == null || !YAML.isNode(pair.key) || pair.key.range == null) {
    if (add.length === 0) return frontMatter;
    const eol = frontMatter.includes('\r\n') ? '\r\n' : '\n';
    const lines = add.map((entry) => `  - ${entry}${eol}`).join('');
    return `${frontMatter}${frontMatter === '' || frontMatter.endsWith('\n') ? '' : eol}dependsOn:${eol}${lines}`;
  }
  const declared = sequence.items.map(entryOf);
  const kept = declared.filter((entry) => !remove.includes(entry));
  const appended = add.filter((entry) => !declared.includes(entry));
  const keyStart = lineStart(frontMatter, pair.key.range[0]);
  if (kept.length + appended.length === 0) {
    const last = sequence.flow === true ? sequence.range[1] : (sequence.items.at(-1) as { range: [number, number, number] }).range[1];
    return applyChanges(frontMatter, [{ start: keyStart, end: lineEnd(frontMatter, Math.max(last - 1, keyStart)) }]);
  }
  if (sequence.flow === true) {
    return applyChanges(frontMatter, [{ start: sequence.range[0], end: sequence.range[1], insert: `[${[...kept, ...appended].join(', ')}]` }]);
  }
  const changes: TextChange[] = [];
  let insertAt = -1;
  let prefix = '  - ';
  sequence.items.forEach((item, index) => {
    const range = (item as { range: [number, number, number] }).range;
    const start = lineStart(frontMatter, range[0]);
    const end = lineEnd(frontMatter, Math.max(range[1] - 1, start));
    if (remove.includes(declared[index]!)) {
      changes.push({ start, end });
      if (insertAt === -1 && kept.length === 0) insertAt = start;
    } else {
      insertAt = end;
      prefix = /^[ \t]*-[ \t]+/u.exec(frontMatter.slice(start, range[0] + 1))?.[0] ?? prefix;
    }
  });
  const eol = frontMatter.includes('\r\n') ? '\r\n' : '\n';
  const lines = appended.map((entry) => `${prefix}${entry}${eol}`).join('');
  if (lines !== '') {
    const glue = insertAt > 0 && insertAt === frontMatter.length && !frontMatter.endsWith('\n') ? eol : '';
    changes.push({ start: insertAt, end: insertAt, insert: `${glue}${lines}` });
  }
  return applyChanges(frontMatter, changes);
}

/**
 * Apply an edit to the YAML text of a front-matter block. Both the title and the dependsOn are spliced into the
 * text, so every other byte is kept.
 */
function frontMatterWithEdit(frontMatter: string, edit: FrontMatterEdit): string {
  const titled = edit.title !== undefined ? frontMatterWithTitle(frontMatter, edit.title) : frontMatter;
  if (edit.add.length === 0 && edit.remove.length === 0) return titled;
  return frontMatterWithDependencies(titled, edit.add, edit.remove);
}

/**
 * Build the edited request from master's bytes. In a front-matter document `--title` replaces
 * the `title` value and keeps the `priority`, the origin keys, the key order, and every byte from the closing
 * `---` line on (a `status: withdrawn` line and an `acceptance` mapping included); in a legacy heading document it replaces the heading line with
 * `# <title>` and keeps every byte from its line break on. `--add-dependency` and `--remove-dependency` change the
 * front-matter `dependsOn` (WI-0261) by splicing its lines, and keep every other byte of the front matter. `--request` keeps
 * the head (or the edited head) and replaces everything below it with a blank line and the content. The result is
 * checked against the request document rule and against the intended title, priority, origin, dependsOn, status, and
 * body before it is used. A head whose title and dependsOn do not change keeps its bytes, so repeating an edit commits nothing.
 */
function editedRequest(
  current: Buffer,
  requestPath: string,
  title: string | undefined,
  content: string | undefined,
  add: readonly string[],
  remove: readonly string[],
): { readonly bytes: Buffer; readonly title: string } {
  const { document, head, body } = readRequestDocument(current, requestPath);
  const frontMatter = document.priority !== undefined;
  const declared = document.dependsOn ?? [];
  const dependencies = editedDependencies(declared, add, remove);
  const dependenciesChanged = dependencies.length !== declared.length || dependencies.some((entry, index) => entry !== declared[index]);
  const titleChanged = title !== undefined && frontMatter && title !== document.title;
  let newHead = head;
  if (titleChanged || dependenciesChanged) {
    const opening = FRONT_MATTER_OPENING.exec(head)![0];
    const closing = FRONT_MATTER_CLOSING.exec(head)![0];
    const edit: FrontMatterEdit = {
      ...(titleChanged ? { title } : {}),
      add: dependenciesChanged ? add : [],
      remove: dependenciesChanged ? remove : [],
    };
    newHead = `${opening}${frontMatterWithEdit(head.slice(opening.length, head.length - closing.length), edit)}${closing}`;
  } else if (title !== undefined && !frontMatter) {
    newHead = `# ${title}${LINE_BREAK_END.exec(head)?.[0] ?? ''}`;
  }
  const bytes = content === undefined
    ? Buffer.concat([Buffer.from(newHead, 'utf8'), body])
    : Buffer.from(`${newHead.replace(LINE_BREAK_END, '')}\n\n${content}`, 'utf8');

  const expectedTitle = title ?? document.title;
  const expectedBody = content === undefined ? document.body : `\n${content}`;
  const expectedDependencies = dependenciesChanged ? (dependencies.length === 0 ? undefined : dependencies) : document.dependsOn;
  const result = parseRequestDocument(bytes.toString('utf8'));
  if (result === undefined) {
    throw new DiscoveryError(`The edited ${requestPath} would not be a valid work-item request document, so nothing was written or committed; choose a title that fits the request's ${document.priority === undefined ? '"# <title>" heading line' : 'front matter'}.`);
  }
  if (
    result.title !== expectedTitle
    || result.priority !== document.priority
    || result.authoredBy !== document.authoredBy
    || result.fromRepository !== document.fromRepository
    || JSON.stringify(result.dependsOn) !== JSON.stringify(expectedDependencies)
    || result.status !== document.status
    || !isDeepStrictEqual(result.acceptance, document.acceptance)
    || !isDeepStrictEqual(result.workItemOverrides, document.workItemOverrides)
    || result.body !== expectedBody
  ) {
    throw new DiscoveryError(`The edited ${requestPath} would not keep the requested title, the priority, the origin, the dependencies, the overrides, the acceptance mapping, and the body, so nothing was written or committed.`);
  }
  return { bytes, title: expectedTitle };
}

/**
 * The words that name one kind of master commit in its messages: the `work-item new edit` wording is the
 * default, and `work-item withdraw` (src/core/work-item-withdraw.ts) supplies its own.
 */
export interface MasterCommitWording {
  /** What is committed: `request edit` in "Unable to commit the <id> request edit to master". */
  readonly subject: string;
  /** The changed file: `request` in "staging the request in this checkout failed". */
  readonly file: string;
  /** The commit: `edit commit` in "edit commit <sha> was rolled back". */
  readonly commitNoun: string;
  /** The change: `edit` in "Run the edit again" and "if the edit is unwanted". */
  readonly change: string;
  /** The refusal for a dirty master checkout: `editing the request` in "before editing the request". */
  readonly action: string;
}

const EDIT_WORDING: MasterCommitWording = {
  subject: 'request edit',
  file: 'request',
  commitNoun: 'edit commit',
  change: 'edit',
  action: 'editing the request',
};

async function snapshotPath(path: string, requestPath: string, wording: MasterCommitWording): Promise<PathSnapshot> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile()) {
      throw new DiscoveryError(`Cannot stage the ${wording.subject} because the working-tree path is not a regular file: ${requestPath}`);
    }
    return { kind: 'file', content: await readFile(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    throw error;
  }
}

async function restorePath(path: string, snapshot: PathSnapshot, createdDirectory: string | undefined): Promise<void> {
  if (snapshot.kind === 'file') await writeFile(path, snapshot.content);
  else await removeGeneratedRequest(path, dirname(path), createdDirectory);
}

/** Run Git in `repositoryRoot`; the trimmed standard output, or null when Git fails. */
async function gitOptional(repositoryRoot: string, args: readonly string[]): Promise<string | null> {
  try {
    return (await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' })).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Make this checkout's index entry for `path` match `revision`. The entry is compared first and
 * reset only when it differs, so an index that is already right needs no index lock.
 */
async function stageAt(repositoryRoot: string, revision: string, path: string): Promise<boolean> {
  const expected = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${revision}:${path}`]);
  const staged = await gitOptional(repositoryRoot, ['ls-files', '--stage', '--', path]);
  if (expected !== null && staged !== null && staged.split(/\s+/u)[1] === expected) return true;
  return await gitOptional(repositoryRoot, ['reset', '--quiet', revision, '--', path]) !== null;
}

/** The first meaningful line of the staging failure, without Git's `fatal:` or `error:` prefix. */
function stagingCause(error: CommittedButNotStagedError): string {
  const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
  const line = cause.split(/\r?\n/u).map((part) => part.trim()).find(Boolean) ?? 'unknown Git error';
  const detail = line.replace(/^(?:fatal|error):\s*/u, '').replace(/[.\s]+$/u, '');
  return /index\.lock/u.test(detail) ? `${detail}; another Git process holds the index lock of this checkout` : detail;
}

/**
 * Undo a change whose commit reached master but could not be staged in this master checkout:
 * move master back to `parent` with a compare-and-swap, restore the file bytes, and make the
 * index entry match `parent`. When master moved past the commit in the meantime, master is
 * left alone, the checkout keeps the changed file, and the error names the commit to revert.
 * Every outcome is one line.
 */
async function rollBackEdit(
  repositoryRoot: string,
  workItemId: string,
  requestPath: string,
  parent: string,
  error: CommittedButNotStagedError,
  restore: () => Promise<void>,
  wording: MasterCommitWording,
): Promise<DiscoveryError> {
  const prefix = `Unable to commit the ${workItemId} ${wording.subject} to ${TARGET_BRANCH}: staging the ${wording.file} in this checkout failed (${stagingCause(error)})`;
  const resetHint = `run \`git reset -- ${requestPath}\` in this checkout`;
  const rolledBack = await gitOptional(repositoryRoot, ['update-ref', '-m', `${workItemId}: roll back ${wording.subject}`, MASTER_REF, parent, error.commit]) !== null;
  if (!rolledBack) {
    const indexHint = await stageAt(repositoryRoot, 'HEAD', requestPath) ? '' : `, and ${resetHint}`;
    return new DiscoveryError(`${prefix}, and ${TARGET_BRANCH} moved after ${wording.commitNoun} ${error.commit}, so the ${wording.change} could not be rolled back; revert ${error.commit} on ${TARGET_BRANCH} if the ${wording.change} is unwanted${indexHint}.`);
  }
  const left: string[] = [];
  try {
    await restore();
  } catch {
    left.push(`restore ${requestPath} with \`git checkout ${parent} -- ${requestPath}\``);
  }
  if (!(await stageAt(repositoryRoot, parent, requestPath))) left.push(resetHint);
  if (left.length > 0) {
    return new DiscoveryError(`${prefix}; ${wording.commitNoun} ${error.commit} was rolled back and nothing was committed, but the checkout still differs: ${left.join('; ')}.`);
  }
  return new DiscoveryError(`${prefix}; nothing was committed: ${TARGET_BRANCH}, the working tree, and the index are unchanged. Run the ${wording.change} again once the cause is resolved.`);
}

/** One commit to master that changes exactly one file of a work item. */
export interface MasterFileCommit {
  readonly workItemId: string;
  /** The repository-relative path of the file. */
  readonly path: string;
  /** The new bytes of the file. */
  readonly bytes: Buffer;
  /** The full commit message. */
  readonly message: string;
  /** The master commit the file was read from; the commit is a compare-and-swap on it. */
  readonly parent: string;
}

/**
 * Commit one changed file to master through Git.commitToBranch, which stages the file from the
 * working tree: the path is written for the commit and restored afterwards unless master is
 * checked out in this worktree, where the checkout then holds the committed file. A master
 * checkout with uncommitted changes to the path is refused, a master that moved since `parent`
 * fails the commit, and a commit that reached master but could not be staged in this master
 * checkout is rolled back. Every failure is one line.
 */
export async function commitFileToMaster(repositoryRoot: string, change: MasterFileCommit, wording: MasterCommitWording = EDIT_WORDING): Promise<string> {
  const { workItemId, path, bytes, message, parent } = change;
  const git = Git.fromRepository(repositoryRoot);
  const masterHere = await git.isCheckedOutHere(TARGET_BRANCH);
  if (masterHere && await git.hasLocalChanges([path])) {
    throw new DiscoveryError(`${path} has uncommitted changes on ${TARGET_BRANCH}; commit, stash, or discard them before ${wording.action}.`);
  }

  const fullPath = resolve(repositoryRoot, path);
  const snapshot = await snapshotPath(fullPath, path, wording);
  const createdDirectory = await mkdir(dirname(fullPath), { recursive: true });
  let commit: string;
  try {
    await writeFile(fullPath, bytes);
    commit = await git.commitToBranch({ branch: TARGET_BRANCH, files: [path], message, expectedParent: parent });
  } catch (error) {
    // Master already holds the commit; only staging it in this master checkout failed.
    if (error instanceof CommittedButNotStagedError) {
      throw await rollBackEdit(repositoryRoot, workItemId, path, parent, error, () => restorePath(fullPath, snapshot, createdDirectory), wording);
    }
    await restorePath(fullPath, snapshot, createdDirectory);
    throw commitFailure(workItemId, error, wording.subject);
  }
  // The change now lives on master; only a master worktree keeps the changed copy.
  if (!masterHere) await restorePath(fullPath, snapshot, createdDirectory);
  return commit;
}

/**
 * Rewrite the title line, the body, the front-matter dependencies, or any of them in one commit, of a request-only
 * work item's request on master.
 *
 * The current request and the request-only decision come from master's tree only. A changing
 * edit is committed to master through Git.commitToBranch, which stages the request from the
 * working tree, so the request path is written for the commit and restored afterwards unless
 * master is checked out in this worktree. A byte-identical result commits nothing.
 */
export async function editWorkItemRequest(repositoryRoot: string, options: WorkItemNewEditOptions): Promise<WorkItemNewEditReport> {
  const workItemId = workItemIdValue(options.workItemId);
  const addValues = options.addDependencies ?? [];
  const removeValues = options.removeDependencies ?? [];
  if (options.title === undefined && options.request === undefined && addValues.length === 0 && removeValues.length === 0) {
    throw new DiscoveryError('--title, --request, --add-dependency, or --remove-dependency is required.');
  }
  const title = options.title === undefined ? undefined : titleValue(options.title);
  const content = options.request === undefined ? undefined : await requestContent(options.request);
  dependsOnValues(addValues, '--add-dependency');
  dependsOnValues(removeValues, '--remove-dependency');
  // The same value is refused before anything is read; other spellings of one work item are told apart later.
  if (addValues.includes(workItemId)) throw new DiscoveryError(`--add-dependency cannot name the edited work item ${workItemId}.`);
  const repeated = addValues.filter((entry) => removeValues.includes(entry));
  if (repeated.length > 0) throw new DiscoveryError(`--add-dependency and --remove-dependency both name ${repeated.join(', ')}; give each work item to one of them.`);
  const fields: WorkItemNewEditField[] = [
    ...(title === undefined ? [] : ['title' as const]),
    ...(content === undefined ? [] : ['request' as const]),
    ...(addValues.length > 0 || removeValues.length > 0 ? ['dependsOn' as const] : []),
  ];

  const workItemDirectory = `.docs/work-items/${workItemId}`;
  const requestPath = `${workItemDirectory}/work-item-request.md`;
  const git = Git.fromRepository(repositoryRoot);
  // The request is read from this master commit, and the edit is committed on it with a
  // compare-and-swap, so a master that moves in between fails the edit instead of losing a change.
  const parent = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${MASTER_REF}^{commit}`]);
  if (parent === null) throw new DiscoveryError(`Branch ${TARGET_BRANCH} does not exist in ${repositoryRoot}.`);
  const current = await git.readFileAtRef(parent, requestPath);
  if (current === undefined) {
    throw new DiscoveryError(`${workItemId} has no request on ${TARGET_BRANCH}: ${requestPath}`);
  }
  if (await git.readFileAtRef(parent, `${workItemDirectory}/work-item.json`) !== undefined) {
    throw new DiscoveryError(`${workItemId} is qualified (it has work-item.json on ${TARGET_BRANCH}); only request-only work items can be edited.`);
  }

  let dependencies: { readonly add: readonly string[]; readonly remove: readonly string[] } = { add: [], remove: [] };
  if (addValues.length > 0 || removeValues.length > 0) {
    // A legacy "# <title>" request has no front matter to hold dependsOn.
    const { document } = readRequestDocument(current, requestPath);
    if (document.priority === undefined) {
      throw new DiscoveryError(`${requestPath} is a legacy "# <title>" request without front matter, so --add-dependency and --remove-dependency cannot edit it; nothing was written or committed.`);
    }
    dependencies = await dependencyEdit(repositoryRoot, workItemId, document.dependsOn ?? [], addValues, removeValues);
    // The rule `work-item new --depends-on` applies: an added work item must have a request or a work-item.json on master.
    const own = dependencies.add.filter((entry) => parseStoredDependency(entry)?.repositoryId === null);
    await assertDependenciesExist(repositoryRoot, own, '--add-dependency', parent);
  }
  const edited = editedRequest(current, requestPath, title, content, dependencies.add, dependencies.remove);
  const report = { schema: WORK_ITEM_NEW_EDIT_SCHEMA, workItemId, requestPath, fields } as const;
  if (edited.bytes.equals(current)) return { ...report, changed: false, commit: null, message: null };

  const message = `${workItemId}: request(edit): ${edited.title}`;
  const commit = await commitFileToMaster(repositoryRoot, { workItemId, path: requestPath, bytes: edited.bytes, message, parent });
  return { ...report, changed: true, commit, message };
}
