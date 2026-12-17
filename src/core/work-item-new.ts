import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import { DiscoveryError } from './discovery.js';
import {
  assertNoRefusedOverride,
  overrideDocument,
  overrideLeaves,
  overridesDependsOn,
  partialRecordSchema,
  undefinedOverrideMember,
  type WorkItemOverrides,
} from './work-item-overrides.js';
import { validateAgainstSchema } from './work-item-validation.js';
import {
  DEFAULT_REQUEST_PRIORITY,
  REQUEST_DEPENDENCY_ID,
  REQUEST_PRIORITIES,
  formatRequestDocument,
  isRequestPriority,
  parseRequestDocument,
  type RequestOrigin,
  type RequestPriority,
} from './work-item-request.js';

const TARGET_BRANCH = 'master';
const MASTER_REF = `refs/heads/${TARGET_BRANCH}`;
const WORK_ITEM_DIRECTORY = /^WI-([0-9]+)$/u;
const REQUEST_PATH = 'work-item-request.md';
/** Identifiers below this number are zero-padded to four digits; from it on they are written in plain digits (WI-0162). */
const PADDED_WORK_ITEM_LIMIT = 10000;
const GIT_IDENTITY_FAILURE = /identity unknown|empty ident name|unable to auto-detect email address|auto-detection is disabled/iu;
const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** The work-item schema overrides are checked against: the one planning writes new records in. */
const WORK_ITEM_SCHEMA_PATH = 'work-item/v4/work-item.schema.json';

export const WORK_ITEM_NEW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-new/v1';

export interface WorkItemNewReport {
  readonly schema: typeof WORK_ITEM_NEW_SCHEMA;
  readonly workItemId: string;
  readonly requestPath: string;
  readonly commit: string;
  readonly message: string;
}

/** Trim a `--title` value and require one non-empty line. */
export function titleValue(value: string): string {
  const title = value.trim();
  if (title.length === 0) throw new DiscoveryError('--title requires a non-empty title.');
  if (/\r|\n/u.test(title)) throw new DiscoveryError('--title must be a single line.');
  return title;
}

/**
 * Trim an origin option value (`--authored-by` or `--from-repository`, WI-0150) and require one non-empty line,
 * as `--title` is checked. The value is not checked against any registry or identifier format.
 */
export function originValue(option: 'authored-by' | 'from-repository', value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new DiscoveryError(`--${option} requires a non-empty value.`);
  if (/\r|\n/u.test(trimmed)) throw new DiscoveryError(`--${option} must be a single line.`);
  return trimmed;
}

/** The request priority: `medium` when none is given, otherwise exactly one of REQUEST_PRIORITIES. */
export function priorityValue(value: string | undefined): RequestPriority {
  if (value === undefined) return DEFAULT_REQUEST_PRIORITY;
  if (!isRequestPriority(value)) throw new DiscoveryError(`--priority must be one of ${REQUEST_PRIORITIES.join(', ')}.`);
  return value;
}

/**
 * The values of a dependency option (`--depends-on` of `work-item new`; `--add-dependency` and `--remove-dependency`
 * of `work-item new edit`, WI-0261), in the given order: each must be a bare work-item identifier, given once. Every
 * value is checked before anything is written; the first that breaks the rule is refused with one line naming `option`.
 */
export function dependsOnValues(values: readonly string[], option = '--depends-on'): string[] {
  const identifiers: string[] = [];
  for (const value of values) {
    if (!REQUEST_DEPENDENCY_ID.test(value)) throw new DiscoveryError(`${option} must be a work-item identifier such as WI-0001: ${JSON.stringify(value)}`);
    if (identifiers.includes(value)) throw new DiscoveryError(`${option} names ${value} more than once.`);
    identifiers.push(value);
  }
  return identifiers;
}

const FRONT_MATTER_FENCE = '---';
const FRONT_MATTER_REQUEST_REFUSAL = '--request content begins with a front-matter block (a --- line, a YAML mapping, and a closing --- line); pass the request body alone, without the front matter.';

/**
 * Whether `content` begins with a front-matter block: a first line `---`, a later `---` line, and between them lines
 * that parse as a YAML mapping. Which keys the mapping holds is not checked. A `---` line after the first line of
 * the content, a block that is not closed, and a block that is not a mapping are not front matter.
 */
function beginsWithFrontMatter(content: string): boolean {
  const lines = content.split(/\r?\n/u);
  if (lines[0] !== FRONT_MATTER_FENCE) return false;
  const closing = lines.indexOf(FRONT_MATTER_FENCE, 1);
  if (closing < 0) return false;
  const document = YAML.parseDocument(lines.slice(1, closing).join('\n'));
  if (document.errors.length > 0) return false;
  const value: unknown = document.toJS();
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolve a `--request` value: the bytes of a regular file it names, otherwise the inline content itself. An empty
 * or whitespace-only value is rejected, and so is content that begins with a front-matter block (WI-0224): the
 * commands write the request body below the front matter of the request, so a complete request document would be
 * written as a second front-matter block into the body.
 */
export async function requestContent(value: string | undefined): Promise<string> {
  if (value === undefined) return '';
  if (value.trim().length === 0) throw new DiscoveryError('--request requires a non-empty request when supplied.');
  const content = await resolvedRequestContent(value);
  if (beginsWithFrontMatter(content)) throw new DiscoveryError(FRONT_MATTER_REQUEST_REFUSAL);
  return content;
}

async function resolvedRequestContent(value: string): Promise<string> {
  try {
    const metadata = await lstat(value);
    if (!metadata.isFile()) throw new DiscoveryError(`Request path is not a file: ${value}`);
    return await readFile(value, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG') return value;
    throw error;
  }
}

/**
 * A `--file` request: the file's bytes, committed unchanged, its front-matter title, its front-matter dependsOn, and
 * its front-matter workItemOverrides.
 */
export interface RequestFile {
  readonly title: string;
  readonly bytes: Buffer;
  readonly dependsOn: readonly string[];
  readonly workItemOverrides: Readonly<Record<string, unknown>>;
}

/**
 * Read a `--file` value: an existing regular file that parseRequestDocument reads as a front-matter request
 * document stating its origin. A legacy `# Title` document, which states no priority, and a document without
 * `authoredBy` or `fromRepository` (WI-0150) are refused like any other nonconforming file: the file is committed
 * unchanged, so it must record its origin itself.
 */
export async function requestFile(path: string): Promise<RequestFile> {
  if (path.trim().length === 0) throw new DiscoveryError('--file requires a non-empty file path.');
  let isFile: boolean;
  try {
    isFile = (await lstat(path)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') throw new DiscoveryError(`Request file not found: ${path}`);
    throw error;
  }
  if (!isFile) throw new DiscoveryError(`Request file is not a regular file: ${path}`);
  const bytes = await readFile(path);
  const document = parseRequestDocument(bytes.toString('utf8'));
  if (document?.priority === undefined || document.authoredBy === undefined || document.fromRepository === undefined) {
    throw new DiscoveryError(
      `Request file is not a front-matter work-item request document: ${path}; it must start with a --- line, hold a non-empty single-line title, a priority (one of ${REQUEST_PRIORITIES.join(', ')}), non-empty single-line authoredBy and fromRepository values, and optionally a dependsOn sequence of distinct work-item identifiers and a workItemOverrides mapping, and nothing else, and close with a --- line.`,
    );
  }
  return { title: document.title, bytes, dependsOn: document.dependsOn ?? [], workItemOverrides: document.workItemOverrides ?? {} };
}

/** The first validator error line of a schema finding, as ` (<message>)`, or nothing. */
function schemaFindingDetail(findings: readonly string[]): string {
  for (const line of findings.join('\n').split('\n')) {
    const match = /^\s+(\S*)\s+\[[A-Za-z]+\]\s+(.+)$/u.exec(line);
    if (match) return ` (${match[2]!.trim()})`;
  }
  return '';
}

/**
 * Refuse overrides the work-item/v4 schema rejects at their place (WI-0174): a member the schema does not define
 * there, or an array or scalar its subschema there rejects. The overrides are validated as a partial record, with
 * `required` removed only from the object schemas they descend through, so an array keeps every requirement of its
 * items. Required members of the whole record, the branch policy and dependency resolution are left to the
 * validation of the work-item.json planning writes. Every refusal is one line naming the pointer.
 */
async function assertOverridesFitSchema(overrides: Readonly<Record<string, unknown>>, source: string): Promise<void> {
  if (Object.keys(overrides).length === 0) return;
  const schema = JSON.parse(await readFile(join(packageRoot, 'schemas', WORK_ITEM_SCHEMA_PATH), 'utf8')) as unknown;
  const undefinedMember = undefinedOverrideMember(schema, overrides);
  if (undefinedMember !== undefined) {
    throw new DiscoveryError(`${source} ${undefinedMember} names no member the work-item/v4 schema defines there; nothing was written or committed.`);
  }
  // A copy of the registry, so the partial record schema resolves the references of the work-item schema.
  const registry = await mkdtemp(join(tmpdir(), 'sdlc-work-item-overrides-'));
  try {
    await cp(join(packageRoot, 'schemas'), join(registry, 'schemas'), { recursive: true });
    const findingsFor = async (document: Readonly<Record<string, unknown>>): Promise<string[]> => {
      await writeFile(join(registry, 'schemas', WORK_ITEM_SCHEMA_PATH), JSON.stringify(partialRecordSchema(schema, document), null, 2));
      return validateAgainstSchema(WORK_ITEM_SCHEMA_PATH, document, registry);
    };
    if ((await findingsFor(overrides)).length === 0) return;
    // Name the first value the schema rejects, checked alone.
    for (const leaf of overrideLeaves(overrides)) {
      const findings = await findingsFor(overrideDocument(leaf));
      if (findings.length > 0) {
        throw new DiscoveryError(`${source} ${leaf.pointer} sets ${JSON.stringify(leaf.value)}, which the work-item/v4 schema rejects there${schemaFindingDetail(findings)}; nothing was written or committed.`);
      }
    }
    throw new DiscoveryError(`${source} sets values the work-item/v4 schema rejects together; nothing was written or committed.`);
  } finally {
    await rm(registry, { recursive: true, force: true });
  }
}

/**
 * Check a request's overrides before anything is written (WI-0174): no refused member, every value accepted by the
 * work-item/v4 schema at its place, and no override of `/dependsOn` beside a front-matter dependsOn. `source` names the
 * overrides and `dependsOnSource` the dependencies in the refusal line.
 */
async function assertOverridesAccepted(
  overrides: Readonly<Record<string, unknown>>,
  dependencies: readonly string[],
  source: string,
  dependsOnSource: string,
): Promise<void> {
  assertNoRefusedOverride(overrides, source);
  await assertOverridesFitSchema(overrides, source);
  if (dependencies.length > 0 && overridesDependsOn(overrides)) {
    throw new DiscoveryError(`${dependsOnSource} cannot be combined with an override of /dependsOn: the dependencies are a floor the planner extends, while an override replaces the planned value; nothing was written or committed.`);
  }
}

/**
 * Refuse a front-matter `dependsOn` naming a work item that does not exist on master (WI-0233): one whose directory on
 * master holds neither work-item-request.md nor work-item.json, whatever the working tree holds. Checked before anything
 * is written; the refusal is one line naming every such identifier, in the given order.
 */
export async function assertDependenciesExist(repositoryRoot: string, dependencies: readonly string[], source: string, ref = MASTER_REF): Promise<void> {
  if (dependencies.length === 0) return;
  const git = Git.fromRepository(repositoryRoot);
  const present = async (path: string): Promise<boolean> => {
    try {
      return (await git.readFileAtRef(ref, path)) !== undefined;
    } catch {
      return false;
    }
  };
  const missing: string[] = [];
  for (const workItemId of dependencies) {
    const directory = `.docs/work-items/${workItemId}`;
    if (!(await present(`${directory}/${REQUEST_PATH}`)) && !(await present(`${directory}/work-item.json`))) missing.push(workItemId);
  }
  if (missing.length > 0) {
    throw new DiscoveryError(`${source} names ${missing.length === 1 ? 'a work item' : 'work items'} that ${missing.length === 1 ? 'does' : 'do'} not exist on ${TARGET_BRANCH}: ${missing.join(', ')}; nothing was written or committed.`);
  }
}

async function nextWorkItemId(repositoryRoot: string): Promise<string> {
  const directories = await Git.fromRepository(repositoryRoot).listDirectories({
    ref: MASTER_REF,
    directory: '.docs/work-items/',
    pattern: WORK_ITEM_DIRECTORY,
    order: 'asc',
  });
  const numbers = directories
    .map((directory) => Number(WORK_ITEM_DIRECTORY.exec(directory)?.[1]))
    .filter((number): number is number => Number.isSafeInteger(number));
  const next = (numbers.length === 0 ? 0 : Math.max(...numbers)) + 1;
  return `WI-${next < PADDED_WORK_ITEM_LIMIT ? String(next).padStart(4, '0') : String(next)}`;
}

async function assertWorkItemDirectoryIsNew(repositoryRoot: string, workItemId: string): Promise<void> {
  const directory = resolve(repositoryRoot, '.docs/work-items', workItemId);
  try {
    await lstat(directory);
    throw new DiscoveryError(`Work-item directory already exists: ${workItemId}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Remove the generated request file and every directory this run created for it,
 * stopping at the first directory that is not empty.
 */
export async function removeGeneratedRequest(
  requestPath: string,
  workItemDirectory: string,
  createdDirectory: string | undefined,
): Promise<void> {
  await rm(requestPath, { force: true });
  if (createdDirectory === undefined) return;
  for (let directory = workItemDirectory; ; directory = dirname(directory)) {
    try {
      await rmdir(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return;
      if (code !== 'ENOENT') throw error;
    }
    if (directory === createdDirectory || dirname(directory) === directory) return;
  }
}

/**
 * Map a master commit failure to one actionable line prefixed
 * `Unable to commit the <id> <subject> to master`.
 */
export function commitFailure(workItemId: string, error: unknown, subject = 'request'): DiscoveryError {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = `Unable to commit the ${workItemId} ${subject} to ${TARGET_BRANCH}`;
  if (GIT_IDENTITY_FAILURE.test(message)) {
    return new DiscoveryError(
      `${prefix}: Git user identity is not configured; set it with \`git config user.name "<name>"\` and \`git config user.email "<email>"\`.`,
    );
  }
  const detail = message.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1) ?? 'unknown Git error';
  return new DiscoveryError(`${prefix}: ${detail}`);
}

/** Run Git in `repositoryRoot`; the trimmed standard output, or null when Git fails. */
async function gitOptional(repositoryRoot: string, args: readonly string[]): Promise<string | null> {
  try {
    return (await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' })).stdout.trim();
  } catch {
    return null;
  }
}

/** The first meaningful line of the staging failure, without Git's `fatal:` or `error:` prefix. */
function stagingCause(error: CommittedButNotStagedError): string {
  const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
  const line = cause.split(/\r?\n/u).map((part) => part.trim()).find(Boolean) ?? 'unknown Git error';
  const detail = line.replace(/^(?:fatal|error):\s*/u, '').replace(/[.\s]+$/u, '');
  return /index\.lock/u.test(detail) ? `${detail}; another Git process holds the index lock of this checkout` : detail;
}

/**
 * Undo a request commit that reached master but could not be staged in this master checkout:
 * move master back to the commit's parent with a compare-and-swap and remove the generated
 * request. The checkout's index never received the request, so it needs no repair. When the
 * compare-and-swap fails because master moved past the request commit, master and the
 * generated request stay, and the error names the commit and the index entry to fix. Every
 * outcome is one line.
 */
async function rollBackRequest(
  repositoryRoot: string,
  workItemId: string,
  requestPath: string,
  error: CommittedButNotStagedError,
  remove: () => Promise<void>,
): Promise<DiscoveryError> {
  const cause = `staging the request in this checkout failed (${stagingCause(error)})`;
  const parent = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${error.commit}^`]);
  const rolledBack = parent !== null && parent.length > 0
    && await gitOptional(repositoryRoot, ['update-ref', '-m', `${workItemId}: roll back request`, MASTER_REF, parent, error.commit]) !== null;
  if (!rolledBack) {
    const tip = await gitOptional(repositoryRoot, ['rev-parse', '--verify', '--quiet', MASTER_REF]);
    const reason = tip !== null && tip !== error.commit ? `${TARGET_BRANCH} moved to ${tip} after that commit` : `moving ${TARGET_BRANCH} back from it failed`;
    return new DiscoveryError(`The ${workItemId} request is committed on ${TARGET_BRANCH} as ${error.commit}, but ${cause}, and ${reason}, so it could not be rolled back; the request stays at ${requestPath}. Run \`git reset -- ${requestPath}\` in this checkout to fix its index entry, and do not run work-item new again for this request.`);
  }
  const prefix = `Unable to commit the ${workItemId} request to ${TARGET_BRANCH}: ${cause}; request commit ${error.commit} was rolled back`;
  try {
    await remove();
  } catch {
    return new DiscoveryError(`${prefix} and nothing was committed, but the generated request remains; delete ${requestPath} before running work-item new again.`);
  }
  return new DiscoveryError(`${prefix}, and nothing was changed: ${TARGET_BRANCH}, the working tree, and the index are as they were. Run work-item new again once the cause is resolved.`);
}

export async function createWorkItemNew(
  repositoryRoot: string,
  title: string,
  origin: RequestOrigin,
  request?: string,
  priority?: string,
  dependsOn: readonly string[] = [],
  workItemOverrides: WorkItemOverrides = {},
  messageLines: readonly string[] = [],
): Promise<WorkItemNewReport> {
  const normalizedTitle = titleValue(title);
  const requestOrigin: RequestOrigin = {
    authoredBy: originValue('authored-by', origin.authoredBy),
    fromRepository: originValue('from-repository', origin.fromRepository),
  };
  const requestPriority = priorityValue(priority);
  const dependencies = dependsOnValues(dependsOn);
  const content = await requestContent(request);
  await assertOverridesAccepted(workItemOverrides, dependencies, '--override', '--depends-on');
  await assertDependenciesExist(repositoryRoot, dependencies, '--depends-on');
  const markdown = formatRequestDocument(normalizedTitle, requestPriority, content, requestOrigin, dependencies, workItemOverrides);
  return commitNewRequest(repositoryRoot, normalizedTitle, markdown, messageLines);
}

/**
 * Create a request from a `--file` document: the file is checked before anything is written, then committed
 * unchanged as the next work item's request, with its trimmed front-matter title in the subject (WI-0195).
 */
export async function createWorkItemNewFromFile(repositoryRoot: string, path: string, messageLines: readonly string[] = []): Promise<WorkItemNewReport> {
  const { title, bytes, dependsOn, workItemOverrides } = await requestFile(path);
  await assertOverridesAccepted(workItemOverrides, dependsOn, `The workItemOverrides of ${path}:`, `The dependsOn of ${path}`);
  await assertDependenciesExist(repositoryRoot, dependsOn, `The dependsOn of ${path}`);
  // The subject title is trimmed as a --title value is; the bytes stay as read.
  return commitNewRequest(repositoryRoot, title.trim(), bytes, messageLines);
}

/**
 * Allocate the next identifier, write the request document, and commit only it to master (WI-0235): the commit
 * message is the subject, and when `messageLines` is not empty a blank line and the lines in the given order. The
 * report's `message` is the subject alone.
 */
async function commitNewRequest(repositoryRoot: string, normalizedTitle: string, markdown: string | Buffer, messageLines: readonly string[]): Promise<WorkItemNewReport> {
  const workItemId = await nextWorkItemId(repositoryRoot);
  await assertWorkItemDirectoryIsNew(repositoryRoot, workItemId);

  const workItemDirectory = resolve(repositoryRoot, '.docs/work-items', workItemId);
  const requestPath = `.docs/work-items/${workItemId}/${REQUEST_PATH}`;
  const fullRequestPath = join(workItemDirectory, REQUEST_PATH);
  const message = `${workItemId}: request: ${normalizedTitle}`;
  const commitMessage = messageLines.length === 0 ? message : `${message}\n\n${messageLines.join('\n')}`;

  const createdDirectory = await mkdir(workItemDirectory, { recursive: true });
  await writeFile(fullRequestPath, markdown, 'utf8');
  const git = Git.fromRepository(repositoryRoot);
  let commit: string;
  try {
    commit = await git.commitToBranch({ branch: TARGET_BRANCH, files: [requestPath], message: commitMessage });
  } catch (error) {
    // Master already holds the request commit; only staging it in this master checkout failed.
    if (error instanceof CommittedButNotStagedError) {
      throw await rollBackRequest(repositoryRoot, workItemId, requestPath, error, () => removeGeneratedRequest(fullRequestPath, workItemDirectory, createdDirectory));
    }
    await removeGeneratedRequest(fullRequestPath, workItemDirectory, createdDirectory);
    throw commitFailure(workItemId, error);
  }
  // The request now lives on master; only a master worktree keeps the generated copy.
  if (!(await git.isCheckedOutHere(TARGET_BRANCH))) {
    await removeGeneratedRequest(fullRequestPath, workItemDirectory, createdDirectory);
  }
  return { schema: WORK_ITEM_NEW_SCHEMA, workItemId, requestPath, commit, message };
}
