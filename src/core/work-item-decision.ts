import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import YAML from 'yaml';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import { parseRepositoryGuidelines } from './repository-guidelines.js';
import { commitFileToMaster, readRequestDocument, workItemIdValue, type MasterCommitWording } from './work-item-new-edit.js';
import { DEFAULT_REQUEST_PRIORITY, parseRequestDocument, WITHDRAWN_STATUS, type AcceptanceDecision, type RequestAcceptance } from './work-item-request.js';

const TARGET_BRANCH = 'master';
const MASTER_REF = `refs/heads/${TARGET_BRANCH}`;
const GUIDELINES_PATH = '.docs/repository-guidelines.md';
const execFileAsync = promisify(execFile);

export const WORK_ITEM_DECISION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-decision/v1';

/** The two commands: `work-item accept` records `accepted`, `work-item reject` records `rejected`. */
export type WorkItemDecisionCommand = 'accept' | 'reject';

export interface WorkItemDecisionOptions {
  readonly workItemId: string;
  readonly decision: AcceptanceDecision;
  /** Why the request is inside or outside the guidelines; it becomes the commit body. */
  readonly reason: string;
  /** `--clause` values: clause identifiers of the guidelines on master, in the order given. */
  readonly clauses?: readonly string[];
  /** `--by`: who decided; the Git `user.name` of the repository when undefined. */
  readonly by?: string;
}

export interface WorkItemDecisionReport {
  readonly schema: typeof WORK_ITEM_DECISION_SCHEMA;
  readonly workItemId: string;
  /** The request on master that holds the decision. */
  readonly path: string;
  readonly decision: AcceptanceDecision;
  readonly changed: boolean;
  readonly commit: string | null;
  /** The full commit message: the subject, a blank line, and the reason; null when nothing was committed. */
  readonly message: string | null;
  /** The `acceptance` mapping of the request on master after the run. */
  readonly acceptance: RequestAcceptance;
}

const SUBJECT_VERB: Readonly<Record<AcceptanceDecision, WorkItemDecisionCommand>> = { accepted: 'accept', rejected: 'reject' };

function decisionWording(decision: AcceptanceDecision): MasterCommitWording {
  return {
    subject: `request ${SUBJECT_VERB[decision]}`,
    file: 'request',
    commitNoun: 'decision commit',
    change: 'decision',
    action: 'recording the decision',
  };
}

/** Whether `refs/heads/<branch>` names a commit in the repository. */
async function branchExists(repositoryRoot: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

/** The configured Git `user.name` of the repository, trimmed; empty when there is none. */
async function gitUserName(repositoryRoot: string): Promise<string> {
  try {
    return (await execFileAsync('git', ['-C', repositoryRoot, 'config', 'user.name'], { encoding: 'utf8' })).stdout.trim();
  } catch {
    return '';
  }
}

const SINGLE_LINE = /^[^\r\n]*\S[^\r\n]*$/u;

/** The commit body and recorded reason: a non-empty text, trimmed. */
function reasonValue(value: string): string {
  const reason = value.trim();
  if (reason.length === 0) throw new DiscoveryError('--reason requires a non-empty reason.');
  return reason;
}

/** The `--clause` values: each a non-empty single line, none repeated. */
function clauseValues(values: readonly string[]): string[] {
  const clauses: string[] = [];
  for (const value of values) {
    const clause = value.trim();
    if (!SINGLE_LINE.test(clause)) throw new DiscoveryError(`--clause requires a clause identifier such as SCOPE-1: ${JSON.stringify(value)}`);
    if (clauses.includes(clause)) throw new DiscoveryError(`--clause ${clause} was given twice.`);
    clauses.push(clause);
  }
  return clauses;
}

/** The line break that ends the line before the closing `---` of a front-matter head. */
const LAST_FRONT_MATTER_LINE_BREAK = /(\r?\n)---(?:\r?\n)?$/u;
/** The opening `---` line of a front-matter head. */
const FRONT_MATTER_OPENING = /^---\r?\n/u;
/** The closing `---` line of a front-matter head, with its line break when the document continues. */
const FRONT_MATTER_CLOSING = /---(?:\r?\n)?$/u;

/** The mapping in the key order of the decision record. */
function acceptanceMapping(decision: AcceptanceDecision, reason: string, clauses: readonly string[], guidelinesVersion: number | null, decidedBy: string, decidedAt: string): RequestAcceptance {
  return { decision, reason, ...(clauses.length > 0 ? { clauses } : {}), guidelinesVersion, decidedBy, decidedAt };
}

/** The recorded mapping in the key order of the decision record (the order the parser need not keep). */
function orderedAcceptance(recorded: RequestAcceptance): RequestAcceptance {
  return acceptanceMapping(recorded.decision, recorded.reason, recorded.clauses ?? [], recorded.guidelinesVersion, recorded.decidedBy, recorded.decidedAt);
}

/** The lines of the `acceptance` block of a front-matter document, with `eol` as the line break. */
function acceptanceBlock(acceptance: RequestAcceptance, eol: string): string {
  const block = YAML.stringify({ acceptance }, { lineWidth: 0 });
  return eol === '\n' ? block : block.replace(/\n/gu, eol);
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

/**
 * The YAML text of a front-matter block with its `acceptance` lines (the key line through its last value line)
 * replaced by `block`; every other byte is kept.
 */
function replacedAcceptance(frontMatter: string, block: string, requestPath: string): string {
  const document = YAML.parseDocument(frontMatter, { uniqueKeys: true });
  const pair = YAML.isMap(document.contents)
    ? document.contents.items.find((item) => YAML.isScalar(item.key) && item.key.value === 'acceptance')
    : undefined;
  const keyRange = YAML.isNode(pair?.key) ? pair.key.range : undefined;
  const valueRange = YAML.isNode(pair?.value) ? pair.value.range : undefined;
  if (keyRange == null || valueRange == null) {
    throw new DiscoveryError(`Cannot find the acceptance mapping in the front matter of ${requestPath}; nothing was written or committed.`);
  }
  const start = lineStart(frontMatter, keyRange[0]);
  const end = lineEnd(frontMatter, Math.max(valueRange[1] - 1, start));
  return `${frontMatter.slice(0, start)}${block}${frontMatter.slice(end)}`;
}

/**
 * The request with the decision recorded, built from master's bytes. A front-matter request without a decision gets
 * the `acceptance` block as its last key, directly before the closing `---` line, with the line break of the line
 * before it; one with a decision has the lines of its `acceptance` block replaced; both keep every other byte. A
 * legacy `# Title` request becomes a front-matter document of the heading's title, `priority: medium` and the
 * block, followed by every byte after the heading line, as `work-item withdraw` converts it. The result is checked
 * against the request document rule and the expected title, priority, origin, dependencies, status, decision and
 * body before it is used.
 */
function decidedRequest(current: Buffer, requestPath: string, acceptance: RequestAcceptance): { readonly bytes: Buffer; readonly title: string } {
  const { document, head, body } = readRequestDocument(current, requestPath);
  let newHead: string;
  if (document.priority === undefined) {
    const frontMatter = YAML.stringify({ title: document.title, priority: DEFAULT_REQUEST_PRIORITY, acceptance }, { lineWidth: 0 });
    newHead = `---\n${frontMatter}---\n`;
  } else {
    const eol = head.includes('\r\n') ? '\r\n' : '\n';
    const block = acceptanceBlock(acceptance, eol);
    if (document.acceptance === undefined) {
      const match = LAST_FRONT_MATTER_LINE_BREAK.exec(head)!;
      const closing = match.index + match[1]!.length;
      newHead = `${head.slice(0, closing)}${block}${head.slice(closing)}`;
    } else {
      const opening = FRONT_MATTER_OPENING.exec(head)![0];
      const closing = FRONT_MATTER_CLOSING.exec(head)![0];
      newHead = `${opening}${replacedAcceptance(head.slice(opening.length, head.length - closing.length), block, requestPath)}${closing}`;
    }
  }
  const bytes = Buffer.concat([Buffer.from(newHead, 'utf8'), body]);
  const result = parseRequestDocument(bytes.toString('utf8'));
  if (
    result === undefined
    || result.title !== document.title
    || result.priority !== (document.priority ?? DEFAULT_REQUEST_PRIORITY)
    || result.authoredBy !== document.authoredBy
    || result.fromRepository !== document.fromRepository
    || JSON.stringify(result.dependsOn) !== JSON.stringify(document.dependsOn)
    || result.status !== document.status
    || !isDeepStrictEqual(result.acceptance, acceptance)
    || result.body !== document.body
  ) {
    throw new DiscoveryError(`The decided ${requestPath} would not keep its title, priority, origin, dependencies, and body, and record the decision as given, so nothing was written or committed.`);
  }
  return { bytes, title: document.title };
}

/**
 * The version of the guidelines on master, or null when it has none, after checking `--clause` values against them.
 * Guidelines that do not validate refuse the decision, with or without a clause; a clause with no guidelines file,
 * and a clause that is not an identifier of the guidelines, are refused.
 */
async function guidelinesVersion(git: Git, parent: string, clauses: readonly string[]): Promise<number | null> {
  const file = await git.readFileAtRef(parent, GUIDELINES_PATH);
  if (file === undefined) {
    if (clauses.length > 0) {
      throw new DiscoveryError(`--clause ${clauses.join(', ')} cannot be checked: ${GUIDELINES_PATH} does not exist on ${TARGET_BRANCH}; nothing was changed.`);
    }
    return null;
  }
  const guidelines = parseRepositoryGuidelines(file.toString('utf8'));
  if (guidelines.findings.length > 0 || guidelines.frontMatter === undefined) {
    const findings = guidelines.findings.map((finding) => finding.replace(/\s+/gu, ' ').trim()).join('; ');
    throw new DiscoveryError(`${GUIDELINES_PATH} on ${TARGET_BRANCH} does not validate (${findings}); check it with \`sdlc guidelines validate\`, and nothing was changed.`);
  }
  const known = new Set(Object.values(guidelines.clauses).flat().map((clause) => clause.id));
  const unknown = clauses.filter((clause) => !known.has(clause));
  if (unknown.length > 0) {
    throw new DiscoveryError(`--clause ${unknown.join(', ')} is not a clause of ${GUIDELINES_PATH} version ${guidelines.frontMatter.version} on ${TARGET_BRANCH}; nothing was changed.`);
  }
  return guidelines.frontMatter.version;
}

/** The words of the refusals that `work-item accept`, `reject` and `reconsider` share, by what the command does. */
interface TargetRefusals {
  /** What may be done to a request-only work item: `accepted or rejected`, in "only a request-only work item can be ...". */
  readonly qualified: string;
  /** What is never done to a withdrawn request: `accepted or rejected`, in "a withdrawn request is never ...". */
  readonly withdrawn: string;
  /** What cannot happen while the request is planned: `recorded`, in "its decision cannot be ... while it is being planned". */
  readonly planning: string;
}

const ACCEPT_REJECT_REFUSALS: TargetRefusals = { qualified: 'accepted or rejected', withdrawn: 'accepted or rejected', planning: 'recorded' };

/** The request on master that a decision command works on, with the master tip it was read from. */
interface TargetRequest {
  readonly git: Git;
  readonly parent: string;
  readonly requestPath: string;
  readonly current: Buffer;
  readonly document: NonNullable<ReturnType<typeof parseRequestDocument>>;
}

/**
 * Read master's tip once and the request of a work item from that commit only, and refuse, each with one line and
 * before anything is written, what every decision command refuses about its target: no master branch, a
 * work-item.json on master, no request on master, a request that breaks the request document rule, a withdrawn
 * request, and an existing `<id>-planning` branch.
 */
async function readTargetRequest(repositoryRoot: string, workItemId: string, refusals: TargetRefusals): Promise<TargetRequest> {
  const directory = `.docs/work-items/${workItemId}`;
  const requestPath = `${directory}/work-item-request.md`;
  const git = Git.fromRepository(repositoryRoot);
  let parent: string;
  try {
    parent = (await execFileAsync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', '--quiet', `${MASTER_REF}^{commit}`], { encoding: 'utf8' })).stdout.trim();
  } catch {
    throw new DiscoveryError(`Branch ${TARGET_BRANCH} does not exist in ${repositoryRoot}.`);
  }

  if (await git.readFileAtRef(parent, `${directory}/work-item.json`) !== undefined) {
    throw new DiscoveryError(`${workItemId} is qualified (it has work-item.json on ${TARGET_BRANCH}); only a request-only work item can be ${refusals.qualified}, and nothing was changed.`);
  }
  const current = await git.readFileAtRef(parent, requestPath);
  if (current === undefined) throw new DiscoveryError(`${workItemId} has no request on ${TARGET_BRANCH}: ${requestPath}`);
  const { document } = readRequestDocument(current, requestPath);
  if (document.status === WITHDRAWN_STATUS) {
    throw new DiscoveryError(`${workItemId} is withdrawn; a withdrawn request is never ${refusals.withdrawn}, and nothing was changed.`);
  }
  if (await branchExists(repositoryRoot, `${workItemId}-planning`)) {
    throw new DiscoveryError(`${workItemId} has a planning branch ${workItemId}-planning; its decision cannot be ${refusals.planning} while it is being planned, and nothing was changed.`);
  }
  return { git, parent, requestPath, current, document };
}

/** The run's time as an ISO 8601 UTC timestamp without fraction: `YYYY-MM-DDTHH:MM:SSZ`. */
function timestamp(now: Date): string {
  return now.toISOString().replace(/\.[0-9]+Z$/u, 'Z');
}

/** Whether the recorded decision is the one requested: the decision, the reason, and the clauses are equal. */
function sameDecision(recorded: RequestAcceptance, decision: AcceptanceDecision, reason: string, clauses: readonly string[]): boolean {
  const recordedClauses = recorded.clauses ?? [];
  return recorded.decision === decision
    && recorded.reason.trim() === reason
    && recordedClauses.length === clauses.length
    && recordedClauses.every((clause, index) => clause === clauses[index]);
}

/**
 * Record the acceptance decision of a request-only work item, with one commit on master.
 *
 * The request, work-item.json and the guidelines come from master's tip only. The `acceptance` mapping is written
 * into the request's front matter (a legacy `# Title` request is converted as `work-item withdraw` converts it),
 * and the commit changes only the request, with the subject `<id>: request(accept): <title>` or
 * `<id>: request(reject): <title>` and the reason as its body. It is made as `work-item new edit` makes its commit
 * (commitFileToMaster): an isolated index, a compare-and-swap on the master tip that was read, and a rollback when
 * staging in a master checkout fails. The same decision recorded again commits nothing; a different one replaces
 * the recorded mapping in one commit.
 */
export async function recordWorkItemDecision(repositoryRoot: string, options: WorkItemDecisionOptions, now: () => Date = () => new Date()): Promise<WorkItemDecisionReport> {
  const workItemId = workItemIdValue(options.workItemId);
  const reason = reasonValue(options.reason);
  const clauses = clauseValues(options.clauses ?? []);
  if (options.by !== undefined && !SINGLE_LINE.test(options.by.trim())) throw new DiscoveryError('--by requires a non-empty single-line name.');
  const { git, parent, requestPath, current, document } = await readTargetRequest(repositoryRoot, workItemId, ACCEPT_REJECT_REFUSALS);
  const version = await guidelinesVersion(git, parent, clauses);
  const decidedBy = options.by === undefined ? await gitUserName(repositoryRoot) : options.by.trim();
  if (decidedBy === '') {
    throw new DiscoveryError('--by is required: the Git user.name of this repository is empty, so there is nobody to record as the decider; nothing was changed.');
  }

  const report = { schema: WORK_ITEM_DECISION_SCHEMA, workItemId, path: requestPath, decision: options.decision } as const;
  if (document.acceptance !== undefined && sameDecision(document.acceptance, options.decision, reason, clauses)) {
    return { ...report, changed: false, commit: null, message: null, acceptance: orderedAcceptance(document.acceptance) };
  }
  const acceptance = acceptanceMapping(options.decision, reason, clauses, version, decidedBy, timestamp(now()));
  const decided = decidedRequest(current, requestPath, acceptance);
  const subject = `${workItemId}: request(${SUBJECT_VERB[options.decision]}): ${decided.title}`;
  const message = `${subject}\n\n${reason}`;
  const commit = await commitFileToMaster(repositoryRoot, { workItemId, path: requestPath, bytes: decided.bytes, message, parent }, decisionWording(options.decision));
  return { ...report, changed: true, commit, message, acceptance };
}

export const WORK_ITEM_RECONSIDER_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-reconsider/v1';

export interface WorkItemReconsiderOptions {
  readonly workItemId: string;
  /** Why the decision is reconsidered; it becomes the commit body when given. */
  readonly reason?: string;
}

export interface WorkItemReconsiderReport {
  readonly schema: typeof WORK_ITEM_RECONSIDER_SCHEMA;
  readonly workItemId: string;
  /** The request on master that held the decision. */
  readonly path: string;
  readonly changed: boolean;
  readonly commit: string | null;
  /** The full commit message: the subject, and a blank line and the reason when one was given; null when nothing was committed. */
  readonly message: string | null;
}

const RECONSIDER_REFUSALS: TargetRefusals = { qualified: 'reconsidered', withdrawn: 'reconsidered', planning: 'reconsidered' };

function reconsiderWording(): MasterCommitWording {
  return {
    subject: 'request reconsideration',
    file: 'request',
    commitNoun: 'reconsideration commit',
    change: 'reconsideration',
    action: 'reconsidering the decision',
  };
}

/**
 * The request with the lines of its `acceptance` block removed, from master's bytes; every other byte is kept, the
 * keys after the block included. The result is checked against the request document rule: it has no decision, and
 * its title, priority, origin, dependencies, status, and body are those of the request read.
 */
function reconsideredRequest(current: Buffer, requestPath: string): Buffer {
  const { document, head, body } = readRequestDocument(current, requestPath);
  const opening = FRONT_MATTER_OPENING.exec(head)![0];
  const closing = FRONT_MATTER_CLOSING.exec(head)![0];
  const newHead = `${opening}${replacedAcceptance(head.slice(opening.length, head.length - closing.length), '', requestPath)}${closing}`;
  const bytes = Buffer.concat([Buffer.from(newHead, 'utf8'), body]);
  const result = parseRequestDocument(bytes.toString('utf8'));
  if (
    result === undefined
    || result.acceptance !== undefined
    || result.title !== document.title
    || result.priority !== document.priority
    || result.authoredBy !== document.authoredBy
    || result.fromRepository !== document.fromRepository
    || JSON.stringify(result.dependsOn) !== JSON.stringify(document.dependsOn)
    || result.status !== document.status
    || result.body !== document.body
  ) {
    throw new DiscoveryError(`${requestPath} without its decision would not keep its title, priority, origin, dependencies, status, and body, so nothing was written or committed.`);
  }
  return bytes;
}

/**
 * Remove the acceptance decision of a request-only work item, so the request is `written` again, with one commit on
 * master.
 *
 * The request and work-item.json come from master's tip only, and the refusals are those of `work-item accept` and
 * `reject`. The commit changes only the request, removes exactly the lines of its `acceptance` mapping, and has the
 * subject `<id>: request(reconsider): <title>`, followed by a blank line and the reason when one is given. It is
 * made as the decision commit is (commitFileToMaster). A request without a decision, a legacy `# Title` request
 * included, is left as it is and reported with `changed: false`.
 */
export async function reconsiderWorkItemDecision(repositoryRoot: string, options: WorkItemReconsiderOptions): Promise<WorkItemReconsiderReport> {
  const workItemId = workItemIdValue(options.workItemId);
  if (options.reason !== undefined && options.reason.trim().length === 0) throw new DiscoveryError('--reason requires a non-empty reason when supplied.');
  const reason = options.reason?.trim();
  const { parent, requestPath, current, document } = await readTargetRequest(repositoryRoot, workItemId, RECONSIDER_REFUSALS);

  const report = { schema: WORK_ITEM_RECONSIDER_SCHEMA, workItemId, path: requestPath } as const;
  if (document.acceptance === undefined) return { ...report, changed: false, commit: null, message: null };

  const bytes = reconsideredRequest(current, requestPath);
  const subject = `${workItemId}: request(reconsider): ${document.title}`;
  const message = reason === undefined ? subject : `${subject}\n\n${reason}`;
  const commit = await commitFileToMaster(repositoryRoot, { workItemId, path: requestPath, bytes, message, parent }, reconsiderWording());
  return { ...report, changed: true, commit, message };
}
