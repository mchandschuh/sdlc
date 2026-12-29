import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { CommittedButNotStagedError } from '../git/git.js';
import { Git } from '../git/index.js';
import {
  DependencyRepositories,
  committedWorkItems,
  globalDependency,
  parseNamedDependency,
  parseStoredDependency,
  type NamedDependency,
  type RegisteredCheckouts,
} from './dependency-reference.js';
import { DiscoveryError } from './discovery.js';
import { matchRegisteredRoots, registrySource, type RegisteredRoot } from './repository-registry.js';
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
 * of `work-item new edit`, WI-0261), in the given order: each must be a bare work-item identifier, a global work-item
 * reference, or `<name>/<WI>` (WI-0384), given once. Every value is checked for its form before anything is read or
 * written; the first that breaks the rule is refused with one line naming `option`.
 */
export function dependsOnValues(values: readonly string[], option = '--depends-on'): string[] {
  const identifiers: string[] = [];
  for (const value of values) {
    if (parseStoredDependency(value) === null && (/[\r\n]/u.test(value) || parseNamedDependency(value) === null)) {
      throw new DiscoveryError(`${option} must be a work-item identifier such as WI-0001, a global work-item reference, or <name>/<WI> of a registered repository: ${JSON.stringify(value)}`);
    }
    if (identifiers.includes(value)) throw new DiscoveryError(`${option} names ${value} more than once.`);
    identifiers.push(value);
  }
  return identifiers;
}

/** The registered repositories as the dependency options name them: the checkouts, and each one's registry id and name. */
export interface DeclaringRepositories {
  readonly repositories: DependencyRepositories;
  readonly roots: readonly RegisteredRoot[];
}

/** The registry the commands that declare dependencies read, once, when a value or an entry is not a bare identifier. */
export async function declaringRepositories(repositoryRoot: string): Promise<DeclaringRepositories> {
  const source = await registrySource();
  const roots = source.kind === 'registry'
    ? source.roots
    : source.kind === 'legacy' ? Object.entries(source.map).map(([name, root]) => ({ id: '', slug: name, root })) : [];
  const checkouts: RegisteredCheckouts = source.kind === 'legacy' ? source.map : Object.fromEntries(roots.map(({ root }) => [root, root]));
  return { repositories: new DependencyRepositories(repositoryRoot, checkouts), roots };
}

const NOTHING_WRITTEN = 'nothing was written or committed.';

function stableIdFixes(root: string): string {
  return `${root} has neither an origin nor a committed binding, so no reference to it would stay valid; run \`sdlc bind <id>\` in that repository or add an \`origin\``;
}

/**
 * The registered checkout `<name>` names, as `sdlc --repository <name>` matches it: by registry id, otherwise by
 * directory name. Refused, with `refuse`, when no repository has the name or repositories with different identities
 * share it, or when no checkout of the repository exists.
 */
export function namedCheckout({ repositories, roots }: DeclaringRepositories, name: string, refuse: (reason: string) => never): string {
  const matches = matchRegisteredRoots(roots, name);
  if (matches.length === 0) {
    const names = [...new Set(roots.map((root) => root.slug))];
    refuse(`${name} is not a registered repository; ${names.length === 0 ? 'no repository is registered' : `the registered names are ${names.join(', ')}`}`);
  }
  if (new Set(matches.map((match) => match.id || match.root)).size > 1) {
    refuse(`${name} is ambiguous, it names several repositories: ${matches.map((match) => `${match.id} ${match.root}`).join(', ')}; name one by its id`);
  }
  const existing = matches.find((match) => statSync(match.root, { throwIfNoEntry: false })?.isDirectory() === true);
  return existing === undefined
    ? refuse(`the registered checkout of ${name} does not exist: ${matches.map((match) => match.root).join(', ')}`)
    : existing.root;
}

/** Refuse a work item the primary branch of the checkout at `root` holds neither as a request nor with a work-item.json. */
function assertForeignWorkItem(root: string, workItemId: string, refuse: (reason: string) => never): void {
  const committed = committedWorkItems(root);
  if (committed === undefined) refuse(`${root} has neither a master nor a main branch`);
  else if (!committed.records.has(workItemId) && !committed.requests.has(workItemId)) {
    refuse(`${workItemId} has neither work-item-request.md nor work-item.json on ${committed.branch} of ${root}`);
  }
}

/** Refuse a `local/<directory name>` reference, with the reference to use instead where exactly one can be told. */
function refuseLocalReference(repositories: DependencyRepositories, repositoryId: string, workItemId: string, refuse: (reason: string) => never): never {
  const candidates = repositories.localCandidates(repositoryId.slice('local/'.length));
  const reason = `a ${repositoryId} reference does not survive a new origin or a new directory name`;
  const [candidate] = candidates;
  // Where the repository cannot be told, or the one that may be meant is not there, no reference is offered for it.
  if (candidates.length !== 1 || !candidate!.present) {
    const stable = candidates.some((each) => each.present && repositories.stableId(each.root) !== null);
    const fix = stable || candidates.length === 0 ? '' : ', after running `sdlc bind <id>` or adding an `origin` in it';
    return refuse(`${reason}; name the repository as <name>/<WI> or by the reference with its origin or binding id${fix}`);
  }
  if (candidate!.own) return refuse(`${reason}; use ${workItemId} instead`);
  const stable = repositories.stableId(candidate!.root);
  return refuse(stable === null ? `${reason}; ${stableIdFixes(candidate!.root)}` : `${reason}; use ${globalDependency(stable, workItemId)} instead`);
}

/** The repository-relative identity of a value: the bare identifier for the own repository, else its global reference. */
function storedValue(declaring: DeclaringRepositories, value: string, refuse: (reason: string) => never): string {
  const { repositories } = declaring;
  const stored = parseStoredDependency(value);
  let root: string;
  let workItemId: string;
  if (stored !== null) {
    if (stored.repositoryId === null) return stored.workItemId;
    workItemId = stored.workItemId;
    if (stored.repositoryId.startsWith('local/')) refuseLocalReference(repositories, stored.repositoryId, workItemId, refuse);
    const location = repositories.locate(stored.repositoryId);
    if (location.kind === 'current') return workItemId;
    if (location.kind === 'unavailable') return refuse(location.detail);
    root = location.checkout.root;
  } else {
    const named = parseNamedDependency(value) as NamedDependency;
    workItemId = named.workItemId;
    root = namedCheckout(declaring, named.name, refuse);
    if (repositories.isOwn(root)) return workItemId;
  }
  const stable = repositories.stableId(root);
  if (stable === null) return refuse(stableIdFixes(root));
  assertForeignWorkItem(root, workItemId, refuse);
  return globalDependency(stable, workItemId);
}

/**
 * The stored entries of the values of a dependency option, in the given order (WI-0384): a bare identifier as given,
 * a value of the own repository as its bare identifier, and a value of another repository as the global reference of
 * its origin or, without one, of its committed binding, after the work item was found on the primary branch of the
 * registered checkout. Refused with one line naming the option and the value, before anything is written; that a bare
 * identifier exists is left to {@link assertDependenciesExist}.
 */
export async function storedDependencies(repositoryRoot: string, values: readonly string[], option: string): Promise<string[]> {
  if (values.every((value) => parseStoredDependency(value)?.repositoryId === null)) return [...values];
  const declaring = await declaringRepositories(repositoryRoot);
  const entries: string[] = [];
  for (const value of values) {
    const refuse = (reason: string): never => {
      throw new DiscoveryError(`${option} ${value}: ${reason}; ${NOTHING_WRITTEN}`);
    };
    const entry = storedValue(declaring, value, refuse);
    const first = entries.indexOf(entry);
    if (first >= 0) refuse(`names the same work item as ${values[first]}`);
    entries.push(entry);
  }
  return entries;
}

/**
 * Check the front-matter `dependsOn` of a `--file` document, which is committed unchanged (WI-0384): every entry of
 * another repository names a work item that exists on the primary branch of its registered checkout, and no work item
 * stands there twice. Returns the bare identifiers of the entries of the own repository, whose existence
 * {@link assertDependenciesExist} checks.
 */
async function checkedFileDependencies(repositoryRoot: string, dependencies: readonly string[], source: string): Promise<string[]> {
  if (dependencies.every((entry) => parseStoredDependency(entry)?.repositoryId === null)) return [...dependencies];
  const declaring = await declaringRepositories(repositoryRoot);
  const own: string[] = [];
  const keys = new Map<string, string>();
  for (const entry of dependencies) {
    const refuse = (reason: string): never => {
      throw new DiscoveryError(`${source} names ${entry}: ${reason}; ${NOTHING_WRITTEN}`);
    };
    const stored = parseStoredDependency(entry)!;
    const { repositories } = declaring;
    const key = repositories.key(stored);
    const first = keys.get(key);
    if (first !== undefined) refuse(`the same work item as ${first}`);
    keys.set(key, entry);
    if (stored.repositoryId === null) {
      own.push(stored.workItemId);
      continue;
    }
    if (stored.repositoryId.startsWith('local/')) refuseLocalReference(repositories, stored.repositoryId, stored.workItemId, refuse);
    const location = repositories.locate(stored.repositoryId);
    if (location.kind === 'current') own.push(stored.workItemId);
    else if (location.kind === 'unavailable') refuse(location.detail);
    else assertForeignWorkItem(location.checkout.root, stored.workItemId, refuse);
  }
  return own;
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
      `Request file is not a front-matter work-item request document: ${path}; it must start with a --- line, hold a non-empty single-line title, a priority (one of ${REQUEST_PRIORITIES.join(', ')}), non-empty single-line authoredBy and fromRepository values, and optionally a dependsOn sequence of distinct work-item identifiers and global work-item references and a workItemOverrides mapping, and nothing else, and close with a --- line.`,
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
  const values = dependsOnValues(dependsOn);
  const content = await requestContent(request);
  await assertOverridesAccepted(workItemOverrides, values, '--override', '--depends-on');
  const dependencies = await storedDependencies(repositoryRoot, values, '--depends-on');
  await assertDependenciesExist(repositoryRoot, dependencies.filter((entry) => parseStoredDependency(entry)?.repositoryId === null), '--depends-on');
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
  const own = await checkedFileDependencies(repositoryRoot, dependsOn, `The dependsOn of ${path}`);
  await assertDependenciesExist(repositoryRoot, own, `The dependsOn of ${path}`);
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
