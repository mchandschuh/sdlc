import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import { commitFailure, removeGeneratedRequest, requestContent, titleValue } from './work-item-new.js';
import { parseRequestDocument, type RequestDocument } from './work-item-request.js';

const TARGET_BRANCH = 'master';
const MASTER_REF = `refs/heads/${TARGET_BRANCH}`;
const WORK_ITEM_ID = /^WI-[0-9]{4}$/u;
const execFileAsync = promisify(execFile);

export const WORK_ITEM_NEW_EDIT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-new-edit/v1';

export type WorkItemNewEditField = 'title' | 'request';

export interface WorkItemNewEditOptions {
  readonly workItemId: string;
  readonly title?: string;
  readonly request?: string;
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

function workItemIdValue(value: string): string {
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
    `Invalid work-item request document on ${TARGET_BRANCH}: ${requestPath}; only a front-matter document with exactly a single-line title, a priority, optionally single-line authoredBy and fromRepository values and a dependsOn sequence of distinct work-item identifiers, and no other key, or a legacy "# <title>" heading document, can be edited.`,
  );
}

/**
 * Split master's request into its parsed document and its head bytes: the front matter through
 * the closing `---` line, or the legacy heading line with its line break. Whether the document
 * follows the work-item-request rule is decided by parseRequestDocument, the check `work-item
 * list` and `work-item summary` apply; the body bytes after the head are kept as they are.
 */
function readRequestDocument(current: Buffer, requestPath: string): { readonly document: RequestDocument; readonly head: string; readonly body: Buffer } {
  const source = current.toString('utf8');
  const document = parseRequestDocument(source);
  if (document === undefined) throw invalidRequestDocument(requestPath);
  const head = source.slice(0, source.length - document.body.length);
  const headBytes = Buffer.from(head, 'utf8');
  // A head that is not valid UTF-8 cannot be rebuilt byte for byte.
  if (!headBytes.equals(current.subarray(0, headBytes.length))) throw invalidRequestDocument(requestPath);
  return { document, head, body: current.subarray(headBytes.length) };
}

/** Replace the `title` value of a front-matter block, keeping the other keys, the key order, and comments. */
function frontMatterWithTitle(frontMatter: string, title: string): string {
  const yaml = YAML.parseDocument(frontMatter, { uniqueKeys: true });
  // A new node is stringified, and quoted where YAML needs it, as formatRequestDocument writes it.
  yaml.set('title', yaml.createNode(title));
  return yaml.toString({ lineWidth: 0 });
}

/**
 * Build the edited request from master's bytes. In a front-matter document `--title` replaces
 * the `title` value and keeps the `priority`, the origin keys, the key order, and every byte from the closing
 * `---` line on; in a legacy heading document it replaces the heading line with `# <title>` and
 * keeps every byte from its line break on. `--request` keeps the head (or the retitled head) and
 * replaces everything below it with a blank line and the content. The result is checked against
 * the request document rule and against the intended title, priority, origin, and body before it is used.
 */
function editedRequest(current: Buffer, requestPath: string, title: string | undefined, content: string | undefined): { readonly bytes: Buffer; readonly title: string } {
  const { document, head, body } = readRequestDocument(current, requestPath);
  let newHead = head;
  // An unchanged front-matter title keeps its head bytes, so repeating an edit commits nothing.
  if (title !== undefined && document.priority !== undefined && title !== document.title) {
    const opening = FRONT_MATTER_OPENING.exec(head)![0];
    const closing = FRONT_MATTER_CLOSING.exec(head)![0];
    newHead = `${opening}${frontMatterWithTitle(head.slice(opening.length, head.length - closing.length), title)}${closing}`;
  } else if (title !== undefined && document.priority === undefined) {
    newHead = `# ${title}${LINE_BREAK_END.exec(head)?.[0] ?? ''}`;
  }
  const bytes = content === undefined
    ? Buffer.concat([Buffer.from(newHead, 'utf8'), body])
    : Buffer.from(`${newHead.replace(LINE_BREAK_END, '')}\n\n${content}`, 'utf8');

  const expectedTitle = title ?? document.title;
  const expectedBody = content === undefined ? document.body : `\n${content}`;
  const result = parseRequestDocument(bytes.toString('utf8'));
  if (result === undefined) {
    throw new DiscoveryError(`The edited ${requestPath} would not be a valid work-item request document, so nothing was written or committed; choose a title that fits the request's ${document.priority === undefined ? '"# <title>" heading line' : 'front matter'}.`);
  }
  if (
    result.title !== expectedTitle
    || result.priority !== document.priority
    || result.authoredBy !== document.authoredBy
    || result.fromRepository !== document.fromRepository
    || result.body !== expectedBody
  ) {
    throw new DiscoveryError(`The edited ${requestPath} would not keep the requested title, the priority, the origin, and the body, so nothing was written or committed.`);
  }
  return { bytes, title: expectedTitle };
}

async function snapshotPath(path: string, requestPath: string): Promise<PathSnapshot> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile()) {
      throw new DiscoveryError(`Cannot stage the request edit because the working-tree path is not a regular file: ${requestPath}`);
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
 * Undo an edit whose commit reached master but could not be staged in this master checkout:
 * move master back to `parent` with a compare-and-swap, restore the request bytes, and make the
 * index entry match `parent`. When master moved past the edit commit in the meantime, master is
 * left alone, the checkout keeps the edited request, and the error names the commit to revert.
 * Every outcome is one line.
 */
async function rollBackEdit(
  repositoryRoot: string,
  workItemId: string,
  requestPath: string,
  parent: string,
  error: CommittedButNotStagedError,
  restore: () => Promise<void>,
): Promise<DiscoveryError> {
  const prefix = `Unable to commit the ${workItemId} request edit to ${TARGET_BRANCH}: staging the request in this checkout failed (${stagingCause(error)})`;
  const resetHint = `run \`git reset -- ${requestPath}\` in this checkout`;
  const rolledBack = await gitOptional(repositoryRoot, ['update-ref', '-m', `${workItemId}: roll back request edit`, MASTER_REF, parent, error.commit]) !== null;
  if (!rolledBack) {
    const indexHint = await stageAt(repositoryRoot, 'HEAD', requestPath) ? '' : `, and ${resetHint}`;
    return new DiscoveryError(`${prefix}, and ${TARGET_BRANCH} moved after edit commit ${error.commit}, so the edit could not be rolled back; revert ${error.commit} on ${TARGET_BRANCH} if the edit is unwanted${indexHint}.`);
  }
  const left: string[] = [];
  try {
    await restore();
  } catch {
    left.push(`restore ${requestPath} with \`git checkout ${parent} -- ${requestPath}\``);
  }
  if (!(await stageAt(repositoryRoot, parent, requestPath))) left.push(resetHint);
  if (left.length > 0) {
    return new DiscoveryError(`${prefix}; edit commit ${error.commit} was rolled back and nothing was committed, but the checkout still differs: ${left.join('; ')}.`);
  }
  return new DiscoveryError(`${prefix}; nothing was committed: ${TARGET_BRANCH}, the working tree, and the index are unchanged. Run the edit again once the cause is resolved.`);
}

/**
 * Rewrite the title line, the body, or both of a request-only work item's request on master.
 *
 * The current request and the request-only decision come from master's tree only. A changing
 * edit is committed to master through Git.commitToBranch, which stages the request from the
 * working tree, so the request path is written for the commit and restored afterwards unless
 * master is checked out in this worktree. A byte-identical result commits nothing.
 */
export async function editWorkItemRequest(repositoryRoot: string, options: WorkItemNewEditOptions): Promise<WorkItemNewEditReport> {
  const workItemId = workItemIdValue(options.workItemId);
  if (options.title === undefined && options.request === undefined) {
    throw new DiscoveryError('--title, --request, or both are required.');
  }
  const title = options.title === undefined ? undefined : titleValue(options.title);
  const content = options.request === undefined ? undefined : await requestContent(options.request);
  const fields: WorkItemNewEditField[] = [
    ...(title === undefined ? [] : ['title' as const]),
    ...(content === undefined ? [] : ['request' as const]),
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

  const edited = editedRequest(current, requestPath, title, content);
  const report = { schema: WORK_ITEM_NEW_EDIT_SCHEMA, workItemId, requestPath, fields } as const;
  if (edited.bytes.equals(current)) return { ...report, changed: false, commit: null, message: null };

  const masterHere = await git.isCheckedOutHere(TARGET_BRANCH);
  if (masterHere && await git.hasLocalChanges([requestPath])) {
    throw new DiscoveryError(`${requestPath} has uncommitted changes on ${TARGET_BRANCH}; commit, stash, or discard them before editing the request.`);
  }

  const fullRequestPath = resolve(repositoryRoot, requestPath);
  const snapshot = await snapshotPath(fullRequestPath, requestPath);
  const message = `${workItemId}: request(edit): ${edited.title}`;
  const createdDirectory = await mkdir(dirname(fullRequestPath), { recursive: true });
  let commit: string;
  try {
    await writeFile(fullRequestPath, edited.bytes);
    commit = await git.commitToBranch({ branch: TARGET_BRANCH, files: [requestPath], message, expectedParent: parent });
  } catch (error) {
    // Master already holds the edit commit; only staging it in this master checkout failed.
    if (error instanceof CommittedButNotStagedError) {
      throw await rollBackEdit(repositoryRoot, workItemId, requestPath, parent, error, () => restorePath(fullRequestPath, snapshot, createdDirectory));
    }
    await restorePath(fullRequestPath, snapshot, createdDirectory);
    throw commitFailure(workItemId, error, 'request edit');
  }
  // The edit now lives on master; only a master worktree keeps the edited copy.
  if (!masterHere) await restorePath(fullRequestPath, snapshot, createdDirectory);
  return { ...report, changed: true, commit, message };
}
