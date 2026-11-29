import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import { commitFileToMaster, readRequestDocument, workItemIdValue, type MasterCommitWording } from './work-item-new-edit.js';
import { DEFAULT_REQUEST_PRIORITY, parseRequestDocument, WITHDRAWN_STATUS } from './work-item-request.js';

const TARGET_BRANCH = 'master';
const MASTER_REF = `refs/heads/${TARGET_BRANCH}`;
const WORK_ITEM_V2 = 'https://schemas.handschuh.dev/sdlc/work-item/v2';
const execFileAsync = promisify(execFile);

export const WORK_ITEM_WITHDRAW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-withdraw/v1';

export interface WorkItemWithdrawOptions {
  readonly workItemId: string;
  /** The reason, which becomes the commit body; no body when undefined. */
  readonly reason?: string;
}

export interface WorkItemWithdrawReport {
  readonly schema: typeof WORK_ITEM_WITHDRAW_SCHEMA;
  readonly workItemId: string;
  /** The record that holds the status: work-item.json, or work-item-request.md for a request-only item. */
  readonly path: string;
  readonly changed: boolean;
  readonly commit: string | null;
  /** The full commit message: the subject, and a blank line and the reason when one was given. */
  readonly message: string | null;
}

const WITHDRAW_WORDING: MasterCommitWording = {
  subject: 'withdrawal',
  file: 'record',
  commitNoun: 'withdraw commit',
  change: 'withdrawal',
  action: 'withdrawing the work item',
};

/** Whether `refs/heads/<branch>` names a commit in the repository. */
async function branchExists(repositoryRoot: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

/** The commit body: a non-empty reason, or none. */
function reasonValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const reason = value.trim();
  if (reason.length === 0) throw new DiscoveryError('--reason requires a non-empty reason when supplied.');
  return reason;
}

/** The line break that ends the line before the closing `---` of a front-matter head. */
const LAST_FRONT_MATTER_LINE_BREAK = /(\r?\n)---(?:\r?\n)?$/u;

/**
 * The withdrawn request built from master's bytes. A front-matter request gets the line `status: withdrawn`
 * directly before its closing `---` line, with the line break of the line before it, and keeps every other
 * byte. A legacy `# Title` request becomes a front-matter document of the heading's title (quoted as
 * formatRequestDocument quotes it), `priority: medium` and `status: withdrawn`, followed by every byte after
 * the heading line. The result is checked against the request document rule and the expected title,
 * priority, and body before it is used.
 */
function withdrawnRequest(current: Buffer, requestPath: string): { readonly bytes: Buffer; readonly title: string } {
  const { document, head, body } = readRequestDocument(current, requestPath);
  let newHead: string;
  if (document.priority !== undefined) {
    const match = LAST_FRONT_MATTER_LINE_BREAK.exec(head)!;
    const closing = match.index + match[1]!.length;
    newHead = `${head.slice(0, closing)}status: ${WITHDRAWN_STATUS}${match[1]}${head.slice(closing)}`;
  } else {
    const frontMatter = YAML.stringify({ title: document.title, priority: DEFAULT_REQUEST_PRIORITY, status: WITHDRAWN_STATUS }, { lineWidth: 0 });
    newHead = `---\n${frontMatter}---\n`;
  }
  const bytes = Buffer.concat([Buffer.from(newHead, 'utf8'), body]);
  const result = parseRequestDocument(bytes.toString('utf8'));
  if (result === undefined || result.status !== WITHDRAWN_STATUS || result.title !== document.title
    || result.priority !== (document.priority ?? DEFAULT_REQUEST_PRIORITY) || result.body !== document.body) {
    throw new DiscoveryError(`The withdrawn ${requestPath} would not keep its title, priority, and body, so nothing was written or committed.`);
  }
  return { bytes, title: document.title };
}

/** The offsets of the value of the top-level member `key` in a JSON object text that JSON.parse accepted. */
function topLevelValue(text: string, key: string): { readonly start: number; readonly end: number } | undefined {
  const skipSpace = (index: number): number => {
    while (index < text.length && /\s/u.test(text[index]!)) index += 1;
    return index;
  };
  const skipString = (index: number): number => {
    for (let position = index + 1; position < text.length; position += 1) {
      if (text[position] === '\\') position += 1;
      else if (text[position] === '"') return position + 1;
    }
    return text.length;
  };
  const skipValue = (index: number): number => {
    if (text[index] === '"') return skipString(index);
    if (text[index] === '{' || text[index] === '[') {
      let depth = 0;
      for (let position = index; position < text.length; position += 1) {
        const character = text[position];
        if (character === '"') position = skipString(position) - 1;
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
  };
  let index = skipSpace(skipSpace(0) + 1);
  let found: { start: number; end: number } | undefined;
  while (index < text.length && text[index] === '"') {
    const keyEnd = skipString(index);
    const name = JSON.parse(text.slice(index, keyEnd)) as string;
    const start = skipSpace(skipSpace(keyEnd) + 1);
    const end = skipValue(start);
    // JSON.parse keeps the last of repeated keys; so does this.
    if (name === key) found = { start, end };
    index = skipSpace(end);
    if (text[index] !== ',') break;
    index = skipSpace(index + 1);
  }
  return found;
}

/** Deep equality of two parsed JSON values. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
  return leftKeys.every((key) => sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

/** The work-item.json text with its top-level `status` replaced by `withdrawn` and every other byte kept. */
function withdrawnRecord(source: string, record: Record<string, unknown>, recordPath: string): Buffer {
  const value = topLevelValue(source, 'status');
  const updated = value === undefined ? undefined : `${source.slice(0, value.start)}${JSON.stringify(WITHDRAWN_STATUS)}${source.slice(value.end)}`;
  let result: unknown;
  try {
    result = updated === undefined ? undefined : JSON.parse(updated);
  } catch {
    result = undefined;
  }
  if (updated === undefined || !sameJson(result, { ...record, status: WITHDRAWN_STATUS })) {
    throw new DiscoveryError(`Setting the status of ${recordPath} on ${TARGET_BRANCH} would change more than its status, so nothing was written or committed.`);
  }
  return Buffer.from(updated, 'utf8');
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The withdrawn bytes of one record and the title for the commit subject. */
interface Withdrawal {
  readonly path: string;
  readonly bytes: Buffer | null;
  readonly title: string;
}

/**
 * Decide the withdrawal of a qualified work item from master's work-item.json: null bytes when it is
 * already withdrawn; a refusal while its planning branch exists, for a work-item/v2 record, for a started
 * item (`active`, or a planned item whose context branch exists), for `complete`, and for any other status.
 */
async function recordWithdrawal(repositoryRoot: string, workItemId: string, recordPath: string, current: Buffer): Promise<Withdrawal> {
  const source = current.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    parsed = undefined;
  }
  const record = objectValue(parsed);
  if (record === undefined || !Buffer.from(source, 'utf8').equals(current)) {
    throw new DiscoveryError(`${recordPath} on ${TARGET_BRANCH} is not a JSON object; nothing was changed.`);
  }
  const title = typeof record.title === 'string' && record.title.trim().length > 0 ? record.title : workItemId;
  const status = record.status;
  if (status === WITHDRAWN_STATUS) return { path: recordPath, bytes: null, title };
  if (await branchExists(repositoryRoot, `${workItemId}-planning`)) {
    throw new DiscoveryError(`${workItemId} has a planning branch ${workItemId}-planning; it cannot be withdrawn while it is being planned, and nothing was changed.`);
  }
  if (record.schema === WORK_ITEM_V2) {
    throw new DiscoveryError(`${workItemId} has a work-item/v2 record on ${TARGET_BRANCH} (${recordPath}), which has no withdrawn status; nothing was changed.`);
  }
  if (status === 'active') {
    throw new DiscoveryError(`${workItemId} is started (status active); only a request-only or planned work item can be withdrawn, and nothing was changed.`);
  }
  if (status === 'complete') {
    throw new DiscoveryError(`${workItemId} is complete; only a request-only or planned work item can be withdrawn, and nothing was changed.`);
  }
  if (status !== 'planned') {
    throw new DiscoveryError(`${workItemId} has status ${JSON.stringify(status) ?? String(status)}; only a request-only or planned work item can be withdrawn, and nothing was changed.`);
  }
  const branchName = objectValue(objectValue(record.context)?.branch)?.name;
  if (typeof branchName === 'string' && branchName.length > 0 && await branchExists(repositoryRoot, branchName)) {
    throw new DiscoveryError(`${workItemId} is started (its context branch ${branchName} exists); only a work item whose context branch does not exist can be withdrawn, and nothing was changed.`);
  }
  return { path: recordPath, bytes: withdrawnRecord(source, record, recordPath), title };
}

/** Decide the withdrawal of a request-only work item from master's request: null bytes when it is already withdrawn. */
async function requestWithdrawal(repositoryRoot: string, workItemId: string, requestPath: string, current: Buffer): Promise<Withdrawal> {
  if (parseRequestDocument(current.toString('utf8')) === undefined) {
    throw new DiscoveryError(`Invalid work-item request document on ${TARGET_BRANCH}: ${requestPath}; nothing was changed.`);
  }
  const { document } = readRequestDocument(current, requestPath);
  if (document.status === WITHDRAWN_STATUS) return { path: requestPath, bytes: null, title: document.title };
  if (await branchExists(repositoryRoot, `${workItemId}-planning`)) {
    throw new DiscoveryError(`${workItemId} has a planning branch ${workItemId}-planning; it cannot be withdrawn while it is being planned, and nothing was changed.`);
  }
  const withdrawn = withdrawnRequest(current, requestPath);
  return { path: requestPath, bytes: withdrawn.bytes, title: withdrawn.title };
}

/**
 * Withdraw a work item that will not be done, with one commit on master.
 *
 * The record and every decision come from master's tree only: a request-only work item gets
 * `status: withdrawn` in the front matter of its work-item-request.md, and a `planned` work item whose
 * context branch does not exist gets `"status": "withdrawn"` in its work-item.json. The commit changes only
 * that record, with the subject `<id>: withdraw: <title>` and the reason as its body, and is made as
 * `work-item new edit` makes its commit (commitFileToMaster): an isolated index, a compare-and-swap on the
 * master tip that was read, and a rollback when staging in a master checkout fails. A work item that is
 * already withdrawn succeeds without a commit.
 */
export async function withdrawWorkItem(repositoryRoot: string, options: WorkItemWithdrawOptions): Promise<WorkItemWithdrawReport> {
  const workItemId = workItemIdValue(options.workItemId);
  const reason = reasonValue(options.reason);
  const directory = `.docs/work-items/${workItemId}`;
  const recordPath = `${directory}/work-item.json`;
  const requestPath = `${directory}/work-item-request.md`;
  const git = Git.fromRepository(repositoryRoot);
  let parent: string;
  try {
    parent = (await execFileAsync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', '--quiet', `${MASTER_REF}^{commit}`], { encoding: 'utf8' })).stdout.trim();
  } catch {
    throw new DiscoveryError(`Branch ${TARGET_BRANCH} does not exist in ${repositoryRoot}.`);
  }

  const record = await git.readFileAtRef(parent, recordPath);
  let withdrawal: Withdrawal;
  if (record !== undefined) {
    withdrawal = await recordWithdrawal(repositoryRoot, workItemId, recordPath, record);
  } else {
    const request = await git.readFileAtRef(parent, requestPath);
    if (request === undefined) throw new DiscoveryError(`${workItemId} has no work-item.json or request on ${TARGET_BRANCH}: ${directory}`);
    withdrawal = await requestWithdrawal(repositoryRoot, workItemId, requestPath, request);
  }

  const report = { schema: WORK_ITEM_WITHDRAW_SCHEMA, workItemId, path: withdrawal.path } as const;
  if (withdrawal.bytes === null) return { ...report, changed: false, commit: null, message: null };
  const subject = `${workItemId}: withdraw: ${withdrawal.title}`;
  const message = reason === undefined ? subject : `${subject}\n\n${reason}`;
  const commit = await commitFileToMaster(repositoryRoot, { workItemId, path: withdrawal.path, bytes: withdrawal.bytes, message, parent }, WITHDRAW_WORDING);
  return { ...report, changed: true, commit, message };
}
