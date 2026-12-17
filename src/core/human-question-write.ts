/**
 * The write commands of the human-questions inbox (.docs/human-questions-design.md, "Commands"): `question ask`,
 * `answer`, `resolve` and `withdraw`. Each changes one entry file `.docs/human-questions/HQ-####.json` and commits only
 * that file to the primary branch through the commit path of `work-item new`: it reads the tip, builds the commit
 * with an isolated index (Git.commitToBranch), and moves the branch with a compare-and-swap on the tip it read. It runs
 * in the main checkout whatever directory it is started from, holds the orchestrator's `main-checkout` lock while it
 * writes, retries a moved tip, and changes nothing when it fails.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import {
  entryPath,
  executorOf,
  HUMAN_QUESTION_SCHEMA,
  HUMAN_QUESTION_SCHEMA_PATH,
  PRIORITIES,
  primaryBranchName,
  QUESTION_ID,
  readInbox,
  readQuestion,
  summarizeSchemaFindings,
  WORK_ITEM_ID,
  type HumanQuestion,
  type Inbox,
  type QuestionAction,
} from './human-questions.js';
import { removeGeneratedRequest, titleValue } from './work-item-new.js';
import { parseRequestDocument } from './work-item-request.js';
import { validateAgainstSchema } from './work-item-validation.js';

const execFileAsync = promisify(execFile);

/** The commands that write the inbox. */
export type QuestionWriteCommand = 'ask' | 'answer' | 'resolve' | 'withdraw';

/** The first attempt and three retries of a moved tip. */
export const MAX_ATTEMPTS = 4;

/** The agents `origin.agent` allows (human-question/v1), and the stages `origin.stage` allows. */
export const QUESTION_AGENTS = [
  'sdlc-planner',
  'sdlc-strategy-reviewer',
  'sdlc-implementer',
  'sdlc-reviewer',
  'sdlc-scope-request-reviewer',
  'sdlc-integrator',
  'sdlc-steward',
  'sdlc-claude-entry',
] as const;
export const QUESTION_STAGES = [
  'plan',
  'plan-revise',
  'strategy-review',
  'implement',
  'resume',
  'rework',
  'review',
  'scope-request-review',
  'integrate',
  'plan-integrate',
  'steward',
  'needs-user',
  'dispatch',
] as const;

/** The closed list of action kinds of the design, "Action kinds and their executors". */
export const ACTION_KINDS = ['continue', 'clear-flag', 'restart-planning', 'release-claim', 'unlock', 'merge-as-is', 'close', 'steward', 'user'] as const;

const ANSWER_VIA = ['cli', 'dispatcher'] as const;
const OPTION_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// ---------------------------------------------------------------------------------------------------------------
// The orchestrator's main-checkout lock

/** The orchestrator library of the sdlc installation this module belongs to, from src/core/ or dist/core/. */
const LIBRARY_PATH = '../../.claude/scripts/sdlc-orchestrator-lib.mjs';

interface LockLibrary {
  acquireLock(root: string, name: string, owner: Record<string, unknown>): { acquired: boolean; owner?: Record<string, unknown> };
  releaseLock(root: string, name: string, caller: Record<string, unknown>): unknown;
}

let library: LockLibrary | undefined;

/** Loaded on first use, so importing this module reads nothing. `require` of an ES module is synchronous. */
function lockLibrary(): LockLibrary {
  library ??= createRequire(import.meta.url)(LIBRARY_PATH) as LockLibrary;
  return library;
}

/** Another holder has the main-checkout lock: the command wrote nothing and exits 2 with this one line. */
export class MainCheckoutLockHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MainCheckoutLockHeldError';
  }
}

function oneLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/gu, ' ').trim();
}

function holderLine(holder: Record<string, unknown> | undefined): string {
  const owner = typeof holder?.owner === 'string' && holder.owner.length > 0 ? holder.owner : 'an unknown holder';
  const workItem = typeof holder?.workItemId === 'string' ? ` for ${holder.workItemId}` : '';
  const since = typeof holder?.at === 'string' ? ` since ${holder.at}` : '';
  return oneLine(`The main-checkout lock is held by ${owner}${workItem}${since}, so nothing was written; run the command again once it is released.`);
}

// ---------------------------------------------------------------------------------------------------------------
// Git helpers

async function gitOptional(root: string, args: readonly string[]): Promise<string | null> {
  try {
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' })).stdout.trim();
  } catch {
    return null;
  }
}

/** The main checkout of the repository `directory` belongs to: the first entry of `git worktree list`. */
export async function findMainCheckout(directory: string): Promise<string> {
  const listing = await gitOptional(directory, ['worktree', 'list', '--porcelain']);
  const first = listing?.split(/\r?\n/u).find((line) => line.startsWith('worktree '));
  if (first === undefined) throw new DiscoveryError(`Unable to find the main checkout of the repository of ${directory}.`);
  return first.slice('worktree '.length);
}

// ---------------------------------------------------------------------------------------------------------------
// The commit path

/** The snapshot of one attempt: everything an attempt reads is read from the one commit `tip` it commits on. */
export interface InboxSnapshot {
  readonly root: string;
  readonly git: Git;
  readonly branch: string;
  readonly tip: string;
  readonly inbox: Inbox;
}

/** What a command writes: the entry, the commit subject. */
export interface EntryChange {
  readonly entry: HumanQuestion;
  readonly subject: string;
}

export type PreparedWrite =
  | { readonly kind: 'existing'; readonly question: HumanQuestion }
  | { readonly kind: 'change'; readonly change: EntryChange };

export interface QuestionWriteResult {
  readonly question: HumanQuestion;
  /** The commit that was made, or null when an existing entry was returned. */
  readonly commit: string | null;
  readonly branch: string;
}

/** The entry as it is written: two-space indentation and a final line break, as the entries of the inbox are. */
export function entryBytes(entry: HumanQuestion): Buffer {
  return Buffer.from(`${JSON.stringify(entry, null, 2)}\n`, 'utf8');
}

/** Refuse an entry that does not validate against human-question/v1, with one line, before anything is written. */
async function assertEntryValid(entry: HumanQuestion): Promise<void> {
  const findings = await validateAgainstSchema(HUMAN_QUESTION_SCHEMA_PATH, entry);
  if (findings.length > 0) {
    throw new DiscoveryError(oneLine(`${entry.questionId} would not ${summarizeSchemaFindings(findings).replace(/^does not /u, '')}; nothing was written.`));
  }
}

/** The first meaningful line of a staging failure, without Git's `fatal:` or `error:` prefix. */
function stagingCause(error: CommittedButNotStagedError): string {
  const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
  const line = cause.split(/\r?\n/u).map((part) => part.trim()).find(Boolean) ?? 'unknown Git error';
  const detail = line.replace(/^(?:fatal|error):\s*/u, '').replace(/[.\s]+$/u, '');
  return /index\.lock/u.test(detail) ? `${detail}; another Git process holds the index lock of this checkout` : detail;
}

const GIT_IDENTITY_FAILURE = /identity unknown|empty ident name|unable to auto-detect email address|auto-detection is disabled/iu;

function commitFailure(questionId: string, branch: string, error: unknown): DiscoveryError {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = `Unable to commit ${questionId} to ${branch}`;
  if (GIT_IDENTITY_FAILURE.test(message)) {
    return new DiscoveryError(`${prefix}: Git user identity is not configured; set it with \`git config user.name "<name>"\` and \`git config user.email "<email>"\`.`);
  }
  const detail = message.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1) ?? 'unknown Git error';
  return new DiscoveryError(`${prefix}: ${detail}`);
}

type Attempt =
  | { readonly kind: 'committed'; readonly commit: string }
  | { readonly kind: 'moved'; readonly tip: string };

async function readOptional(path: string): Promise<Buffer | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new DiscoveryError(`${path} is not a regular file.`);
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * One attempt to commit `change` on `tip`: write the entry file in the main checkout, commit it with a compare-and-swap
 * on `tip`, and leave the checkout as it was when the commit does not happen. A moved tip is reported as `moved`; a commit
 * that reached the branch but could not be staged in the main checkout is moved back.
 */
async function attemptCommit(snapshot: InboxSnapshot, change: EntryChange): Promise<Attempt> {
  const { root, git, branch, tip } = snapshot;
  const questionId = change.entry.questionId;
  const path = entryPath(questionId);
  const checkedOutHere = await git.isCheckedOutHere(branch);
  if (checkedOutHere && await git.hasLocalChanges([path])) {
    throw new DiscoveryError(`${path} has uncommitted changes in the main checkout; commit, stash, or discard them first, so nothing was changed.`);
  }
  const fullPath = resolve(root, path);
  const previous = await readOptional(fullPath);
  const createdDirectory = await mkdir(dirname(fullPath), { recursive: true });
  const restore = async (): Promise<void> => {
    if (previous === undefined) await removeGeneratedRequest(fullPath, dirname(fullPath), createdDirectory);
    else await writeFile(fullPath, previous);
  };
  let commit: string;
  try {
    await writeFile(fullPath, entryBytes(change.entry));
    commit = await git.commitToBranch({ branch, files: [path], message: change.subject, expectedParent: tip });
  } catch (error) {
    if (error instanceof CommittedButNotStagedError) {
      // The branch holds the commit; only staging it in the main checkout failed.
      const cause = `staging ${path} in the main checkout failed (${stagingCause(error)})`;
      const rolledBack = await gitOptional(root, ['update-ref', '-m', `${questionId}: roll back question commit`, `refs/heads/${branch}`, tip, error.commit]) !== null;
      if (!rolledBack) {
        throw new DiscoveryError(oneLine(`Unable to commit ${questionId} to ${branch}: ${cause}, and ${branch} moved after commit ${error.commit}, so it could not be rolled back; revert ${error.commit} on ${branch} if it is unwanted and run \`git reset -- ${path}\` in the main checkout.`));
      }
      try {
        await restore();
      } catch {
        throw new DiscoveryError(oneLine(`Unable to commit ${questionId} to ${branch}: ${cause}; commit ${error.commit} was rolled back, but ${path} could not be restored in the main checkout; restore it with \`git checkout ${tip} -- ${path}\`.`));
      }
      throw new DiscoveryError(oneLine(`Unable to commit ${questionId} to ${branch}: ${cause}; commit ${error.commit} was rolled back and nothing was changed: ${branch}, the working tree and the index are as they were. Run the command again once the cause is resolved.`));
    }
    await restore();
    const now = await gitOptional(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
    if (now !== null && now !== tip) return { kind: 'moved', tip: now };
    throw commitFailure(questionId, branch, error);
  }
  // The entry now lives on the branch; only a checkout of the branch keeps the written copy.
  if (!checkedOutHere) await restore();
  return { kind: 'committed', commit };
}

/**
 * Write one entry as `command`: take the main-checkout lock, then up to MAX_ATTEMPTS times read the tip, let `prepare`
 * decide from the entries on it what to write, and commit that on the tip. The lock is released on every path out.
 * `repositoryRoot` is any checkout of the repository: the entry is written in the main checkout.
 */
export async function writeQuestionEntry(
  repositoryRoot: string,
  command: QuestionWriteCommand,
  prepare: (snapshot: InboxSnapshot) => Promise<PreparedWrite>,
): Promise<QuestionWriteResult> {
  const root = await findMainCheckout(repositoryRoot);
  const owner = { owner: `sdlc-question-${command}` };
  const taken = lockLibrary().acquireLock(root, 'main-checkout', owner);
  if (!taken.acquired) throw new MainCheckoutLockHeldError(holderLine(taken.owner));
  try {
    const git = Git.fromRepository(root);
    for (let attempt = 1; ; attempt += 1) {
      const branch = await primaryBranchName(root);
      const tip = await gitOptional(root, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
      if (tip === null || tip.length === 0) throw new DiscoveryError(`Branch ${branch} does not exist in ${root}.`);
      const snapshot: InboxSnapshot = { root, git, branch, tip, inbox: await readInbox(root, tip) };
      const prepared = await prepare(snapshot);
      if (prepared.kind === 'existing') return { question: prepared.question, commit: null, branch };
      await assertEntryValid(prepared.change.entry);
      const outcome = await attemptCommit(snapshot, prepared.change);
      if (outcome.kind === 'committed') return { question: prepared.change.entry, commit: outcome.commit, branch };
      if (attempt === MAX_ATTEMPTS) {
        throw new DiscoveryError(`Unable to commit ${prepared.change.entry.questionId} to ${branch}: ${branch} moved before each of ${MAX_ATTEMPTS} attempts (it is now ${outcome.tip}); nothing was changed.`);
      }
    }
  } finally {
    lockLibrary().releaseLock(root, 'main-checkout', owner);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Option values

/** `value` of a single-valued option: a repeated option is refused. */
function single(value: unknown, option: string): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) throw new DiscoveryError(`Duplicate --${option} option.`);
  if (typeof value !== 'string') throw new DiscoveryError(`--${option} requires a value.`);
  return value;
}

function required(value: unknown, option: string): string {
  const text = single(value, option);
  if (text === undefined) throw new DiscoveryError(`Missing required argument: ${option}`);
  return text;
}

function many(value: unknown, option: string): string[] {
  if (value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map((each) => {
    if (typeof each !== 'string') throw new DiscoveryError(`--${option} requires a value.`);
    return each;
  });
}

/** A non-empty single-line value, trimmed. */
function line(value: string, option: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new DiscoveryError(`--${option} requires a non-empty value.`);
  if (/\r|\n/u.test(trimmed)) throw new DiscoveryError(`--${option} must be a single line.`);
  return trimmed;
}

function questionIdValue(value: unknown): string {
  const id = required(value, 'question');
  if (!QUESTION_ID.test(id)) throw new DiscoveryError(`Invalid question ID: ${id}`);
  return id;
}

function workItemValue(value: string, option: string): string {
  if (!WORK_ITEM_ID.test(value)) throw new DiscoveryError(`--${option} must be a work-item identifier such as WI-0001: ${JSON.stringify(value)}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * An action of an option or of `--other-action`, parsed from JSON and checked against the closed list of the design:
 * the kind, and the parameters of that kind (`lock` of `unlock`, `openFindings` of `merge-as-is`, `reason` and the
 * optional `duplicateOf` of `close`, `proposal` of `steward`; the other kinds have none).
 */
export function parseAction(json: string, source: string): QuestionAction {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch {
    throw new DiscoveryError(`${source} is not valid JSON: ${JSON.stringify(json)}`);
  }
  if (!isRecord(value)) throw new DiscoveryError(`${source} must be a JSON object with a kind, such as {"kind":"continue"}.`);
  const kind = value.kind;
  if (typeof kind !== 'string' || !(ACTION_KINDS as readonly string[]).includes(kind)) {
    throw new DiscoveryError(`${source} has the action kind ${JSON.stringify(kind)}, which is not one of ${ACTION_KINDS.join(', ')}.`);
  }
  const parametersByKind: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = {
    unlock: { lock: nonEmptyString },
    'merge-as-is': { openFindings: (each) => Array.isArray(each) && each.every(nonEmptyString) },
    close: { reason: nonEmptyString, duplicateOf: (each) => typeof each === 'string' && WORK_ITEM_ID.test(each) },
    steward: { proposal: nonEmptyString },
  };
  const parameters = parametersByKind[kind] ?? {};
  const optional = kind === 'close' ? ['duplicateOf'] : [];
  for (const [name, valid] of Object.entries(parameters)) {
    if (value[name] === undefined) {
      if (optional.includes(name)) continue;
      throw new DiscoveryError(`${source} has the action kind ${kind} without its parameter ${name}.`);
    }
    if (!valid(value[name])) throw new DiscoveryError(`${source} has an invalid parameter ${name} for the action kind ${kind}.`);
  }
  const unknown = Object.keys(value).filter((name) => name !== 'kind' && !(name in parameters));
  if (unknown.length > 0) throw new DiscoveryError(`${source} has the parameter ${unknown[0]}, which the action kind ${kind} does not have.`);
  return value as QuestionAction;
}

/** The time of writing as an ISO 8601 UTC timestamp without fraction: `YYYY-MM-DDTHH:MM:SSZ`. */
function timestamp(now: Date): string {
  return now.toISOString().replace(/\.[0-9]+Z$/u, 'Z');
}

// ---------------------------------------------------------------------------------------------------------------
// question ask

export interface QuestionAskOptions {
  readonly agent: string;
  readonly stage: string;
  readonly round: number | null;
  readonly workItemId: string | null;
  readonly priority: string | undefined;
  readonly title: string;
  readonly text: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly action: QuestionAction }>;
  readonly allowOther: boolean;
  readonly otherAction: QuestionAction | undefined;
  readonly recommendation: { readonly optionId: string; readonly reason: string } | undefined;
  readonly blocks: readonly string[] | undefined;
  readonly noBlocks: boolean;
  readonly key: string | undefined;
}

/** The raw option values of `question ask`, as yargs hands them over. */
export interface RawAskOptions {
  readonly agent?: unknown;
  readonly stage?: unknown;
  readonly round?: unknown;
  readonly workItem?: unknown;
  readonly priority?: unknown;
  readonly title?: unknown;
  readonly text?: unknown;
  readonly option?: unknown;
  readonly allowOther?: unknown;
  readonly otherAction?: unknown;
  readonly recommend?: unknown;
  readonly because?: unknown;
  readonly blocks?: unknown;
  readonly noBlocks?: unknown;
  readonly key?: unknown;
}

/** `--text`: the content of the regular file it names, otherwise the inline text, as `work-item new --request` reads it. */
async function textValue(value: string): Promise<string> {
  if (value.trim().length === 0) throw new DiscoveryError('--text requires a non-empty text.');
  try {
    const metadata = await lstat(value);
    if (!metadata.isFile()) throw new DiscoveryError(`Text path is not a file: ${value}`);
    const content = await readFile(value, 'utf8');
    if (content.trim().length === 0) throw new DiscoveryError(`Text file is empty: ${value}`);
    return content;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR') return value;
    throw error;
  }
}

/** Check the raw options of `question ask` before anything is read or written; each refusal is one line. */
export async function parseAskOptions(raw: RawAskOptions): Promise<QuestionAskOptions> {
  const agent = required(raw.agent, 'agent');
  if (!(QUESTION_AGENTS as readonly string[]).includes(agent)) throw new DiscoveryError(`--agent must be one of ${QUESTION_AGENTS.join(', ')}: ${JSON.stringify(agent)}`);
  const stage = required(raw.stage, 'stage');
  if (!(QUESTION_STAGES as readonly string[]).includes(stage)) throw new DiscoveryError(`--stage must be one of ${QUESTION_STAGES.join(', ')}: ${JSON.stringify(stage)}`);
  const roundText = single(raw.round, 'round');
  if (roundText !== undefined && !/^[1-9][0-9]*$/u.test(roundText)) throw new DiscoveryError(`--round must be a positive integer: ${JSON.stringify(roundText)}`);
  const workItem = single(raw.workItem, 'work-item');
  const priority = single(raw.priority, 'priority');
  if (priority !== undefined && !(PRIORITIES as readonly string[]).includes(priority)) throw new DiscoveryError(`--priority must be one of ${PRIORITIES.join(', ')}: ${JSON.stringify(priority)}`);
  const title = titleValue(required(raw.title, 'title'));
  const textOption = required(raw.text, 'text');

  const optionValues = many(raw.option, 'option');
  if (optionValues.length === 0) throw new DiscoveryError('Missing required argument: option');
  if (optionValues.length > OPTION_LETTERS.length) throw new DiscoveryError(`--option is given ${optionValues.length} times; a question has at most ${OPTION_LETTERS.length} options, A to Z.`);
  const options = optionValues.map((value) => {
    const separator = value.indexOf('=');
    if (separator < 0) throw new DiscoveryError(`--option must be '<label>=<action json>', such as 'Go on={"kind":"continue"}': ${JSON.stringify(value)}`);
    const label = value.slice(0, separator).trim();
    if (label.length === 0 || /\r|\n/u.test(label)) throw new DiscoveryError(`--option needs a non-empty single-line label before the first =: ${JSON.stringify(value)}`);
    return { label, action: parseAction(value.slice(separator + 1), `--option ${JSON.stringify(label)}`) };
  });

  const allowOther = raw.allowOther === true;
  const otherActionText = single(raw.otherAction, 'other-action');
  if (allowOther && otherActionText === undefined) throw new DiscoveryError('--allow-other requires --other-action, the action of a free-text answer.');
  if (!allowOther && otherActionText !== undefined) throw new DiscoveryError('--other-action requires --allow-other.');
  const otherAction = otherActionText === undefined ? undefined : parseAction(otherActionText, '--other-action');

  const recommend = single(raw.recommend, 'recommend');
  const because = single(raw.because, 'because');
  if ((recommend === undefined) !== (because === undefined)) throw new DiscoveryError('--recommend and --because are given together.');
  let recommendation: QuestionAskOptions['recommendation'];
  if (recommend !== undefined && because !== undefined) {
    if (!OPTION_LETTERS.slice(0, options.length).includes(recommend) || recommend.length !== 1) {
      throw new DiscoveryError(`--recommend names ${JSON.stringify(recommend)}, which is not one of the options ${OPTION_LETTERS.slice(0, options.length).split('').join(', ')}.`);
    }
    if (because.trim().length === 0) throw new DiscoveryError('--because requires a non-empty reason.');
    recommendation = { optionId: recommend, reason: because };
  }

  const blockValues = many(raw.blocks, 'blocks').map((value) => workItemValue(value, 'blocks'));
  const noBlocks = raw.noBlocks === true;
  if (noBlocks && blockValues.length > 0) throw new DiscoveryError('--blocks cannot be combined with --no-blocks.');
  if (new Set(blockValues).size !== blockValues.length) throw new DiscoveryError('--blocks names a work item more than once.');
  const key = single(raw.key, 'key');

  return {
    agent,
    stage,
    round: roundText === undefined ? null : Number(roundText),
    workItemId: workItem === undefined ? null : workItemValue(workItem, 'work-item'),
    priority,
    title,
    text: await textValue(textOption),
    options,
    allowOther,
    otherAction,
    recommendation,
    blocks: blockValues.length === 0 ? undefined : blockValues,
    noBlocks,
    key: key === undefined ? undefined : line(key, 'key'),
  };
}

/** The priority of a work item on `tip`: its work-item.json, else its request front matter; undefined when neither states one. */
async function workItemPriority(git: Git, tip: string, workItemId: string): Promise<string | undefined> {
  const read = async (path: string): Promise<string | undefined> => {
    try {
      return (await git.readFileAtRef(tip, path))?.toString('utf8');
    } catch {
      return undefined;
    }
  };
  const directory = `.docs/work-items/${workItemId}`;
  const record = await read(`${directory}/work-item.json`);
  if (record !== undefined) {
    try {
      const priority = (JSON.parse(record) as { priority?: unknown }).priority;
      if (typeof priority === 'string' && (PRIORITIES as readonly string[]).includes(priority)) return priority;
    } catch {
      // A record that is not JSON states no priority.
    }
  }
  const request = await read(`${directory}/work-item-request.md`);
  return request === undefined ? undefined : parseRequestDocument(request)?.priority;
}

/** The next id: one more than the highest id among the entry files of the inbox on the tip, valid or not. */
function nextQuestionId(inbox: Inbox): string {
  const numbers = inbox.entryFiles
    .map((name) => /^HQ-([0-9]{4,})\.json$/u.exec(name)?.[1])
    .filter((digits): digits is string => digits !== undefined)
    .map(Number);
  const next = (numbers.length === 0 ? 0 : Math.max(...numbers)) + 1;
  return `HQ-${String(next).padStart(4, '0')}`;
}

/**
 * Ask a question: write a new `open` entry, or, when `--key` names an `open` or `answered` entry, write nothing and
 * return that entry. Every attempt allocates the id and checks the key again on the tip it reads.
 */
export async function askQuestion(repositoryRoot: string, options: QuestionAskOptions, now: () => Date = () => new Date()): Promise<QuestionWriteResult> {
  return writeQuestionEntry(repositoryRoot, 'ask', async (snapshot) => {
    if (options.key !== undefined) {
      const existing = snapshot.inbox.questions.find((question) => question.key === options.key && (question.state === 'open' || question.state === 'answered'));
      if (existing !== undefined) return { kind: 'existing', question: existing };
    }
    const questionId = nextQuestionId(snapshot.inbox);
    const priority = options.priority
      ?? (options.workItemId === null ? undefined : await workItemPriority(snapshot.git, snapshot.tip, options.workItemId))
      ?? 'medium';
    const blocks = options.noBlocks ? [] : (options.blocks ?? (options.workItemId === null ? [] : [options.workItemId]));
    const entry: HumanQuestion = {
      schema: HUMAN_QUESTION_SCHEMA,
      questionId,
      state: 'open',
      title: options.title,
      text: options.text,
      options: options.options.map((option, index) => ({ id: OPTION_LETTERS[index]!, label: option.label, action: option.action })),
      allowOther: options.allowOther,
      ...(options.otherAction === undefined ? {} : { otherAction: options.otherAction }),
      ...(options.recommendation === undefined ? {} : { recommendation: options.recommendation }),
      origin: {
        agent: options.agent,
        stage: options.stage,
        round: options.round,
        workItemId: options.workItemId,
        priority,
        askedAt: timestamp(now()),
      },
      blocks,
      ...(options.key === undefined ? {} : { key: options.key }),
      answer: null,
      resolution: null,
      withdrawal: null,
    };
    return { kind: 'change', change: { entry, subject: `${questionId}: question: ${options.title}` } };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// question answer

export interface QuestionAnswerOptions {
  readonly questionId: string;
  readonly optionId: string | undefined;
  readonly text: string | undefined;
  readonly via: 'cli' | 'dispatcher';
}

export interface RawAnswerOptions {
  readonly question?: unknown;
  readonly option?: unknown;
  readonly text?: unknown;
  readonly via?: unknown;
}

export function parseAnswerOptions(raw: RawAnswerOptions): QuestionAnswerOptions {
  const questionId = questionIdValue(raw.question);
  const optionId = single(raw.option, 'option');
  if (optionId !== undefined && !/^[A-Z]$/u.test(optionId)) throw new DiscoveryError(`--option must be one capital letter, an option id of the question: ${JSON.stringify(optionId)}`);
  const text = single(raw.text, 'text');
  if (text !== undefined && text.trim().length === 0) throw new DiscoveryError('--text requires a non-empty text when supplied.');
  if (optionId === undefined && text === undefined) throw new DiscoveryError('The answer is empty: give --option, or --text for a free-text answer.');
  const via = single(raw.via, 'via') ?? 'cli';
  if (!(ANSWER_VIA as readonly string[]).includes(via)) throw new DiscoveryError(`--via must be one of ${ANSWER_VIA.join(', ')}: ${JSON.stringify(via)}`);
  return { questionId, optionId, text, via: via as 'cli' | 'dispatcher' };
}

/** Read the entry `questionId` on the tip of the attempt, and require it to be in one of `states`. */
async function entryInState(snapshot: InboxSnapshot, questionId: string, states: readonly HumanQuestion['state'][], verb: string): Promise<HumanQuestion> {
  const question = await readQuestion(snapshot.root, questionId, snapshot.tip);
  if (!states.includes(question.state)) {
    throw new DiscoveryError(`${questionId} is ${question.state}; only ${states.length === 1 ? 'an' : 'an'} ${states.join(' or ')} question can be ${verb}, and nothing was changed.`);
  }
  return question;
}

/** The first line of `question answer`: the answer, its action, and who carries the action out. */
export function answerLine(question: HumanQuestion): string {
  const answer = question.answer!;
  return `Answered ${question.questionId} with ${answer.optionId ?? 'free text'} (${answer.action.kind}). Carried out by: ${executorOf(answer.action.kind)}.`;
}

/** Answer an `open` question with an option, with free text, or with both, as the user. */
export async function answerQuestion(repositoryRoot: string, options: QuestionAnswerOptions, now: () => Date = () => new Date()): Promise<QuestionWriteResult> {
  return writeQuestionEntry(repositoryRoot, 'answer', async (snapshot) => {
    const question = await entryInState(snapshot, options.questionId, ['open'], 'answered');
    let action: QuestionAction;
    if (options.optionId !== undefined) {
      const chosen = question.options.find((option) => option.id === options.optionId);
      if (chosen === undefined) {
        throw new DiscoveryError(`${question.questionId} has no option ${options.optionId}; its options are ${question.options.map((option) => option.id).join(', ')}, and nothing was changed.`);
      }
      action = chosen.action;
    } else {
      if (!question.allowOther || question.otherAction === undefined) {
        throw new DiscoveryError(`${question.questionId} does not allow a free-text answer (allowOther is false); give --option, and nothing was changed.`);
      }
      action = question.otherAction;
    }
    const answered: HumanQuestion = {
      ...question,
      state: 'answered',
      answer: {
        optionId: options.optionId ?? null,
        text: options.text ?? null,
        action,
        by: 'user',
        via: options.via,
        answeredAt: timestamp(now()),
      },
    };
    return { kind: 'change', change: { entry: answered, subject: `${question.questionId}: answer: ${question.title}` } };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// question resolve and withdraw

export interface QuestionRecordOptions {
  readonly questionId: string;
  readonly by: string;
  /** The `--outcome` of resolve or the `--reason` of withdraw. */
  readonly text: string;
}

export interface RawRecordOptions {
  readonly question?: unknown;
  readonly by?: unknown;
  readonly outcome?: unknown;
  readonly reason?: unknown;
}

export function parseRecordOptions(raw: RawRecordOptions, textOption: 'outcome' | 'reason'): QuestionRecordOptions {
  const questionId = questionIdValue(raw.question);
  const by = line(required(raw.by, 'by'), 'by');
  const text = required(textOption === 'outcome' ? raw.outcome : raw.reason, textOption);
  if (text.trim().length === 0) throw new DiscoveryError(`--${textOption} requires a non-empty value.`);
  return { questionId, by, text: text.trim() };
}

/** Resolve an `answered` question: the answer was carried out, or needed nothing more. */
export async function resolveQuestion(repositoryRoot: string, options: QuestionRecordOptions, now: () => Date = () => new Date()): Promise<QuestionWriteResult> {
  return writeQuestionEntry(repositoryRoot, 'resolve', async (snapshot) => {
    const question = await entryInState(snapshot, options.questionId, ['answered'], 'resolved');
    const resolved: HumanQuestion = { ...question, state: 'resolved', resolution: { by: options.by, at: timestamp(now()), outcome: options.text } };
    return { kind: 'change', change: { entry: resolved, subject: `${question.questionId}: resolve: ${question.title}` } };
  });
}

/** Withdraw an `open` or `answered` question: it no longer applies. */
export async function withdrawQuestion(repositoryRoot: string, options: QuestionRecordOptions, now: () => Date = () => new Date()): Promise<QuestionWriteResult> {
  return writeQuestionEntry(repositoryRoot, 'withdraw', async (snapshot) => {
    const question = await entryInState(snapshot, options.questionId, ['open', 'answered'], 'withdrawn');
    const withdrawn: HumanQuestion = { ...question, state: 'withdrawn', withdrawal: { by: options.by, at: timestamp(now()), reason: options.text } };
    return { kind: 'change', change: { entry: withdrawn, subject: `${question.questionId}: withdraw: ${question.title}` } };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Command output

/** Run a write command's handler body: a held main-checkout lock is one line on standard error and exit status 2. */
export async function withLockExit(body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof MainCheckoutLockHeldError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

/** The output of `question ask`: the id, what the question blocks, and the commit; or the entry the key names. */
export function askOutput(result: QuestionWriteResult): string[] {
  const { question } = result;
  if (result.commit === null) {
    return [`${question.questionId} is already ${question.state} with the key ${question.key ?? ''}; nothing was written.`];
  }
  return [
    `Asked ${question.questionId}: ${question.title}`,
    question.blocks.length === 0 ? 'Blocks nothing.' : `Blocks ${question.blocks.join(', ')}.`,
    `Committed ${result.commit} on ${result.branch}.`,
  ];
}

/** The output of `question answer`: the answer line of the design, and the commit. */
export function answerOutput(result: QuestionWriteResult): string[] {
  return [answerLine(result.question), `Committed ${result.commit} on ${result.branch}.`];
}

/** The output of `question resolve` and `question withdraw`: the id, the new state, who, and the commit. */
export function transitionOutput(result: QuestionWriteResult): string[] {
  const { question } = result;
  const by = question.resolution?.by ?? question.withdrawal?.by;
  return [`${question.questionId} is now ${question.state} (by ${by}).`, `Committed ${result.commit} on ${result.branch}.`];
}
