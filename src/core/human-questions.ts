import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DiscoveryError } from './discovery.js';
import { validateAgainstSchema } from './work-item-validation.js';

const execFileAsync = promisify(execFile);

export const HUMAN_QUESTION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/human-question/v1' as const;
export const HUMAN_QUESTION_SCHEMA_PATH = 'human-question/v1/human-question.schema.json';
export const QUESTION_LIST_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-list/v1' as const;
export const QUESTION_SHOW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-show/v1' as const;
export const QUESTION_ASK_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-ask/v1' as const;
export const QUESTION_ANSWER_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-answer/v1' as const;
export const QUESTION_RESOLVE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-resolve/v1' as const;
export const QUESTION_WITHDRAW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-question-withdraw/v1' as const;

/** The inbox directory on the primary branch, and the shape of a question id. */
export const HUMAN_QUESTIONS_DIRECTORY = '.docs/human-questions';
export const QUESTION_ID = /^HQ-[0-9]{4,}$/u;
export const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const CONCURRENCY = 8;

/** The values of `question list --state`. */
export const QUESTION_STATE_FILTERS = ['open', 'answered', 'resolved', 'withdrawn', 'all'] as const;
export type QuestionStateFilter = typeof QUESTION_STATE_FILTERS[number];

/** The priorities of `origin.priority`, from highest to lowest. */
export const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'nit'] as const;

export interface QuestionAction {
  readonly kind: string;
  readonly [parameter: string]: unknown;
}

export interface QuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly action: QuestionAction;
}

export interface QuestionOrigin {
  readonly agent: string;
  readonly stage: string;
  readonly round: number | null;
  readonly workItemId: string | null;
  readonly priority: string;
  readonly askedAt: string;
}

export interface QuestionAnswer {
  readonly optionId: string | null;
  readonly text: string | null;
  readonly action: QuestionAction;
  readonly by: string;
  readonly via: string;
  readonly answeredAt: string;
}

export interface QuestionResolution {
  readonly by: string;
  readonly at: string;
  readonly outcome: string;
}

export interface QuestionWithdrawal {
  readonly by: string;
  readonly at: string;
  readonly reason: string;
}

/** One valid inbox entry, as committed. */
export interface HumanQuestion {
  readonly schema: typeof HUMAN_QUESTION_SCHEMA;
  readonly questionId: string;
  readonly state: 'open' | 'answered' | 'resolved' | 'withdrawn';
  readonly title: string;
  readonly text: string;
  readonly options: readonly QuestionOption[];
  readonly allowOther: boolean;
  readonly otherAction?: QuestionAction;
  readonly recommendation?: { readonly optionId: string; readonly reason: string };
  readonly origin: QuestionOrigin;
  readonly blocks: readonly string[];
  readonly key?: string;
  readonly answer: QuestionAnswer | null;
  readonly resolution: QuestionResolution | null;
  readonly withdrawal: QuestionWithdrawal | null;
}

/** One question of `question list --json`. */
export interface QuestionListItem {
  readonly questionId: string;
  readonly state: HumanQuestion['state'];
  readonly title: string;
  readonly origin: QuestionOrigin;
  readonly blocks: readonly string[];
  readonly answeredAt: string | null;
}

export interface QuestionListReport {
  readonly schema: typeof QUESTION_LIST_SCHEMA;
  readonly state: QuestionStateFilter;
  readonly workItemId: string | null;
  readonly questions: readonly QuestionListItem[];
  readonly findings: readonly string[];
}

export interface QuestionShowReport {
  readonly schema: typeof QUESTION_SHOW_SCHEMA;
  readonly question: HumanQuestion;
}

/** Run one read-only Git command in `root`; a failed command is `undefined`. No command refreshes or rewrites the index. */
async function git(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return stdout;
  } catch {
    return undefined;
  }
}

/** The name of the primary branch: `master` when it exists, otherwise `main`. */
export async function primaryBranchName(root: string): Promise<string> {
  for (const branch of ['master', 'main']) {
    if ((await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])) !== undefined) return branch;
  }
  throw new DiscoveryError('No primary branch (master or main) exists in this repository.');
}

/** The ref of the primary branch: `refs/heads/master` when it exists, otherwise `refs/heads/main`. */
async function primaryRef(root: string): Promise<string> {
  return `refs/heads/${await primaryBranchName(root)}`;
}

async function mapWithLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function entryPath(questionId: string): string {
  return `${HUMAN_QUESTIONS_DIRECTORY}/${questionId}.json`;
}

/** The first lines of a failed validation that say what is wrong, without the noise of the state variants. */
export function summarizeSchemaFindings(findings: readonly string[]): string {
  const lines = findings
    .flatMap((finding) => finding.split('\n'))
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('FAIL ') && !/^\/(?:state|allowOther) \[const\]/u.test(line));
  const unique = [...new Set(lines)].slice(0, 3);
  return unique.length === 0 ? 'does not validate against human-question/v1' : `does not validate against human-question/v1 (${unique.join('; ')})`;
}

interface EntryOutcome {
  readonly question?: HumanQuestion;
  readonly finding?: string;
}

/** Validate the committed text of one entry file: JSON, human-question/v1, and the file name against the questionId. */
async function validateEntry(fileName: string, text: string): Promise<EntryOutcome> {
  const path = `${HUMAN_QUESTIONS_DIRECTORY}/${fileName}`;
  const invalid = (reason: string): EntryOutcome => ({ finding: `Invalid human question: ${path}: ${reason}`.replace(/\s*\r?\n\s*/gu, ' ') });
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return invalid('not valid JSON');
  }
  const schemaFindings = await validateAgainstSchema(HUMAN_QUESTION_SCHEMA_PATH, value);
  if (schemaFindings.length > 0) return invalid(summarizeSchemaFindings(schemaFindings));
  const question = value as HumanQuestion;
  if (`${question.questionId}.json` !== fileName) return invalid(`questionId ${question.questionId} is not the file name ${fileName.replace(/\.json$/u, '')}`);
  return { question };
}

export interface Inbox {
  /** The valid entries, in file-name order. */
  readonly questions: readonly HumanQuestion[];
  /** One finding for each entry file that is not valid, naming its path. */
  readonly findings: readonly string[];
  /** The names of every `HQ-*.json` file of the inbox, valid or not, in name order: what an id is allocated after. */
  readonly entryFiles: readonly string[];
}

/**
 * Read every `.docs/human-questions/HQ-*.json` from the committed tree of the primary branch with read-only Git
 * commands, never from a working tree or the index, so every checkout and linked worktree reads the same inbox.
 * An entry that is not valid JSON, does not validate against human-question/v1, or whose questionId is not its
 * file name is a finding and is not returned as a question. `at` names the commit to read instead of the tip of the
 * primary branch: the write commands read everything of one attempt from the one commit they commit on.
 */
export async function readInbox(root: string, at?: string): Promise<Inbox> {
  const ref = at ?? await primaryRef(root);
  const listing = await git(root, ['ls-tree', '-z', `${ref}:${HUMAN_QUESTIONS_DIRECTORY}`]);
  const names: string[] = [];
  for (const record of (listing ?? '').split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [, type] = record.slice(0, tab).split(' ');
    const name = record.slice(tab + 1);
    if (type === 'blob' && name.startsWith('HQ-') && name.endsWith('.json')) names.push(name);
  }
  names.sort();
  const outcomes = await mapWithLimit(names, CONCURRENCY, async (name): Promise<EntryOutcome> => {
    const text = await git(root, ['show', `${ref}:${HUMAN_QUESTIONS_DIRECTORY}/${name}`]);
    if (text === undefined) return { finding: `Invalid human question: ${HUMAN_QUESTIONS_DIRECTORY}/${name}: cannot be read from ${ref}` };
    return validateEntry(name, text);
  });
  return {
    questions: outcomes.flatMap((outcome) => outcome.question ? [outcome.question] : []),
    findings: outcomes.flatMap((outcome) => outcome.finding ? [outcome.finding] : []),
    entryFiles: names,
  };
}

/** Read one entry from the committed tree of the primary branch (or of the commit `at`): the question, or one line saying why not. */
export async function readQuestion(root: string, questionId: string, at?: string): Promise<HumanQuestion> {
  if (!QUESTION_ID.test(questionId)) throw new DiscoveryError(`Invalid question ID: ${questionId}`);
  const ref = at ?? await primaryRef(root);
  const text = await git(root, ['show', `${ref}:${entryPath(questionId)}`]);
  if (text === undefined) throw new DiscoveryError(`Question not found: ${questionId}`);
  const outcome = await validateEntry(`${questionId}.json`, text);
  if (outcome.finding !== undefined) throw new DiscoveryError(outcome.finding);
  return outcome.question!;
}

export class QuestionListOptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuestionListOptionError';
  }
}

function singleString(value: unknown, option: string): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) throw new QuestionListOptionError(`Duplicate ${option} option.`);
  if (typeof value !== 'string') throw new QuestionListOptionError(`${option} requires a value.`);
  return value;
}

export interface QuestionListOptions {
  readonly state: QuestionStateFilter;
  readonly workItemId: string | null;
}

/** Validate the raw option values of `question list` before anything is read. */
export function parseQuestionListOptions(raw: { readonly state?: unknown; readonly workItem?: unknown }): QuestionListOptions {
  const state = singleString(raw.state, '--state') ?? 'open';
  if (!(QUESTION_STATE_FILTERS as readonly string[]).includes(state)) {
    throw new QuestionListOptionError(`Unknown --state value: ${state === '' ? '(empty)' : state}. Accepted values: ${QUESTION_STATE_FILTERS.join(', ')}.`);
  }
  const workItem = singleString(raw.workItem, '--work-item');
  if (workItem !== undefined && !WORK_ITEM_ID.test(workItem)) throw new QuestionListOptionError(`Invalid work-item ID for --work-item: ${workItem}`);
  return { state: state as QuestionStateFilter, workItemId: workItem ?? null };
}

function priorityRank(priority: string): number {
  const rank = (PRIORITIES as readonly string[]).indexOf(priority);
  return rank === -1 ? PRIORITIES.length : rank;
}

function idNumber(questionId: string): number {
  return Number(questionId.slice('HQ-'.length));
}

/** Order by priority (urgent first), then asked-at time, then question id. */
export function compareQuestions(left: HumanQuestion, right: HumanQuestion): number {
  const byPriority = priorityRank(left.origin.priority) - priorityRank(right.origin.priority);
  if (byPriority !== 0) return byPriority;
  const leftTime = Date.parse(left.origin.askedAt);
  const rightTime = Date.parse(right.origin.askedAt);
  if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
  if (left.origin.askedAt !== right.origin.askedAt) return left.origin.askedAt < right.origin.askedAt ? -1 : 1;
  const byNumber = idNumber(left.questionId) - idNumber(right.questionId);
  if (byNumber !== 0) return byNumber;
  return left.questionId < right.questionId ? -1 : left.questionId > right.questionId ? 1 : 0;
}

/** The listed entries of an inbox: the state filter, the work-item filter, and the order. */
export function selectQuestions(questions: readonly HumanQuestion[], options: QuestionListOptions): HumanQuestion[] {
  return questions
    .filter((question) => options.state === 'all' || question.state === options.state)
    .filter((question) => options.workItemId === null || question.origin.workItemId === options.workItemId || question.blocks.includes(options.workItemId))
    .sort(compareQuestions);
}

export async function listQuestions(root: string, options: QuestionListOptions): Promise<{ readonly report: QuestionListReport; readonly selected: readonly HumanQuestion[] }> {
  const inbox = await readInbox(root);
  const selected = selectQuestions(inbox.questions, options);
  const report: QuestionListReport = {
    schema: QUESTION_LIST_SCHEMA,
    state: options.state,
    workItemId: options.workItemId,
    questions: selected.map((question) => ({
      questionId: question.questionId,
      state: question.state,
      title: question.title,
      origin: question.origin,
      blocks: question.blocks,
      answeredAt: question.answer?.answeredAt ?? null,
    })),
    findings: inbox.findings,
  };
  return { report, selected };
}

/**
 * The human output of `question list`: per question one line of id, priority, work item, agent, stage and round,
 * asked-at time, state and blocks, its fields aligned in columns across the lines, then the title indented to the
 * second column; then the count line, or the no-match line.
 */
export function formatQuestionList(questions: readonly HumanQuestion[], state: QuestionStateFilter): string[] {
  if (questions.length === 0) return [state === 'all' ? 'No questions.' : `No ${state} questions.`];
  const rows = questions.map((question) => [
    question.questionId,
    question.origin.priority,
    question.origin.workItemId ?? '-',
    `${question.origin.agent} ${question.origin.stage}${question.origin.round === null ? '' : ` r${question.origin.round}`}`,
    question.origin.askedAt,
    question.state,
    question.blocks.length === 0 ? 'blocks nothing' : `blocks ${question.blocks.join(', ')}`,
  ]);
  const columns = rows[0]!.length;
  const widths = Array.from({ length: columns }, (_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  const lines: string[] = [];
  rows.forEach((row, index) => {
    lines.push(row.map((field, column) => (column === columns - 1 ? field : field.padEnd(widths[column]! + 2))).join(''));
    lines.push(`${' '.repeat(widths[0]! + 2)}${questions[index]!.title}`);
  });
  const count = questions.length;
  const noun = count === 1 ? 'question' : 'questions';
  lines.push(`${count} ${state === 'all' ? '' : `${state} `}${noun}. Show one with: sdlc question show --question <id>`);
  return lines;
}

/** Who carries out each action kind. */
const EXECUTORS: Readonly<Record<string, string>> = {
  continue: 'the next agent started for the work item',
  'clear-flag': 'the dispatcher',
  'restart-planning': 'the dispatcher',
  'release-claim': 'the dispatcher',
  unlock: 'the dispatcher',
  'merge-as-is': 'the dispatcher',
  close: 'the integrator',
  steward: 'the steward',
  user: 'the user',
};

/** Who carries out an action of `kind`, in the words `question show` prints. */
export function executorOf(kind: string): string {
  return EXECUTORS[kind] ?? 'unknown';
}

function actionLines(action: QuestionAction, indent: string): string[] {
  const { kind, ...parameters } = action;
  const lines = [`${indent}-> ${kind} (${executorOf(kind)})`];
  if (Object.keys(parameters).length > 0) lines.push(`${indent}   parameters: ${JSON.stringify(parameters)}`);
  return lines;
}

/** The human output of `question show`: the whole entry, and for an open question the command that answers it. */
export function formatQuestionShow(question: HumanQuestion): string[] {
  const lines: string[] = [];
  lines.push(`${question.questionId} [${question.state}]`);
  lines.push(`Title: ${question.title}`);
  lines.push('Origin:');
  lines.push(`  agent: ${question.origin.agent}`);
  lines.push(`  stage: ${question.origin.stage}`);
  lines.push(`  round: ${question.origin.round === null ? '-' : question.origin.round}`);
  lines.push(`  work item: ${question.origin.workItemId ?? '-'}`);
  lines.push(`  priority: ${question.origin.priority}`);
  lines.push(`  asked at: ${question.origin.askedAt}`);
  lines.push(`Blocks: ${question.blocks.length === 0 ? 'nothing' : question.blocks.join(', ')}`);
  lines.push('Text:');
  lines.push(question.text);
  lines.push('Options:');
  for (const option of question.options) {
    lines.push(`${option.id}. ${option.label}`);
    if (option.description !== undefined) lines.push(...option.description.split('\n').map((line) => `   ${line}`));
    lines.push(...actionLines(option.action, '   '));
  }
  if (question.allowOther) {
    lines.push('Free text: allowed');
    if (question.otherAction) lines.push(...actionLines(question.otherAction, '  '));
  } else {
    lines.push('Free text: not allowed');
  }
  if (question.recommendation) lines.push(`Recommendation: ${question.recommendation.optionId} - ${question.recommendation.reason}`);
  if (question.key !== undefined) lines.push(`Key: ${question.key}`);
  if (question.answer) {
    lines.push('Answer:');
    lines.push(`  option: ${question.answer.optionId ?? '-'}`);
    lines.push(`  text: ${question.answer.text ?? '-'}`);
    lines.push(`  action: ${question.answer.action.kind}`);
    lines.push(`  by: ${question.answer.by}`);
    lines.push(`  via: ${question.answer.via}`);
    lines.push(`  answered at: ${question.answer.answeredAt}`);
  }
  if (question.resolution) {
    lines.push('Resolution:');
    lines.push(`  by: ${question.resolution.by}`);
    lines.push(`  at: ${question.resolution.at}`);
    lines.push(`  outcome: ${question.resolution.outcome}`);
  }
  if (question.withdrawal) {
    lines.push('Withdrawal:');
    lines.push(`  by: ${question.withdrawal.by}`);
    lines.push(`  at: ${question.withdrawal.at}`);
    lines.push(`  reason: ${question.withdrawal.reason}`);
  }
  if (question.state === 'open') lines.push(`Answer with: sdlc question answer --question ${question.questionId} --option <id>`);
  return lines;
}
