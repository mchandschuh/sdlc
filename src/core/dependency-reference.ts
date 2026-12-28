import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { BINDING_PATH } from './repository-binding.js';
import { committedRepositoryId, normalizeRemoteUrl } from './repository-identity.js';

/**
 * WI-0384: the one place that reads, stores, compares and displays an entry of a `dependsOn` list. A stored entry is a
 * bare work-item identifier, which names a work item of the repository that holds the list, or the global work-item
 * reference of `sdlc/reference/v1`; on a command line the form `<name>/<WI>` is accepted as well.
 *
 * A global reference names a repository by its `repositoryIdentifier` (the normalized origin) or, for a repository
 * without an origin, by the `repositoryId` of its committed `.sdlc/binding.json`; a stored `local/<directory name>`
 * resolves only while exactly one repository has that directory name and it has no origin. Everything here reads local
 * Git data only, writes nothing, and is synchronous, because the dispatch classification of the agents is.
 */

export const BARE_WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

/** The global work-item form: the path names a work item, the selector the work-item.json of the same work item. */
const GLOBAL_WORK_ITEM = /^sdlc:\/\/repo\/((?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+)\/([A-Z]{1,10}-[0-9]+)#work-item\.json%23work-item\/([A-Z]{1,10}-[0-9]+)$/u;

const NAMED_WORK_ITEM = /^([^/]+)\/([A-Z]{1,10}-[0-9]+)$/u;
const BINDING_ID = /^[0-9a-f]{32}$/u;
const LOCAL_PREFIX = 'local/';
const PRIMARY_BRANCHES = ['master', 'main'] as const;

/** A stored entry: a bare identifier (`repositoryId` null), or a global reference with its repository segment decoded. */
export interface StoredDependency {
  readonly repositoryId: string | null;
  readonly workItemId: string;
}

/** The `<name>/<WI>` form of the command line. */
export interface NamedDependency {
  readonly name: string;
  readonly workItemId: string;
}

/** `entry` as a stored dependency; null for every other value, a repository segment that does not decode included. */
export function parseStoredDependency(entry: unknown): StoredDependency | null {
  if (typeof entry !== 'string') return null;
  if (BARE_WORK_ITEM_ID.test(entry)) return { repositoryId: null, workItemId: entry };
  const match = GLOBAL_WORK_ITEM.exec(entry);
  if (!match || match[2] !== match[3]) return null;
  try {
    return { repositoryId: decodeURIComponent(match[1]!), workItemId: match[2]! };
  } catch {
    return null;
  }
}

/** `value` as `<name>/<WI>`; null for every other value. `.` and `..` are no repository names. */
export function parseNamedDependency(value: string): NamedDependency | null {
  const match = NAMED_WORK_ITEM.exec(value);
  if (!match || match[1] === '.' || match[1] === '..') return null;
  return { name: match[1]!, workItemId: match[2]! };
}

/** The global reference to the work item `workItemId` of the repository `repositoryId`. */
export function globalDependency(repositoryId: string, workItemId: string): string {
  const segment = encodeURIComponent(repositoryId).replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `sdlc://repo/${segment}/${workItemId}#work-item.json%23work-item/${workItemId}`;
}

/** The registered checkouts, as `registeredRepositories` gives them: registered name, or the root itself, to root. */
export type RegisteredCheckouts = Readonly<Record<string, string>>;

/** A registered checkout and the name it is registered under. */
export interface RegisteredCheckoutEntry {
  readonly name: string;
  readonly root: string;
}

/** The entries of `registry`, in registry order: an entry keyed by its own path is named after its directory. */
export function registeredEntries(registry: RegisteredCheckouts): RegisteredCheckoutEntry[] {
  return Object.entries(registry).map(([key, root]) => ({ name: key === root ? basename(root) : key, root }));
}

/**
 * Git variables that point a Git process at a repository, index, or object store (`git rev-parse --local-env-vars`).
 * A Git hook exports some of them, and they would make `git -C <other checkout>` read the hook's repository instead.
 */
const REPOSITORY_LOCATING_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
] as const;

/** One local, read-only Git command in `root`; undefined when Git fails. Never a network command, never a lazy fetch. */
function readGit(root: string, args: readonly string[], input?: string): Buffer | undefined {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment.GIT_NO_LAZY_FETCH = '1';
  try {
    return execFileSync('git', ['-C', root, ...args], { env: environment, input, maxBuffer: 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

const OBJECT_HEADER = /^(?:[0-9a-f]{40}|[0-9a-f]{64}) [a-z]+ ([0-9]+)$/u;

/**
 * The content of every object `names` names (`<ref>:<path>` or `<ref>^{commit}`), read with one `git cat-file --batch`
 * process: null for a name that names no object; undefined when Git fails or its output cannot be read.
 */
function readObjects(root: string, names: readonly string[]): Map<string, Buffer | null> | undefined {
  const output = readGit(root, ['cat-file', '--batch'], names.map((name) => `${name}\n`).join(''));
  if (output === undefined) return undefined;
  const objects = new Map<string, Buffer | null>();
  let offset = 0;
  for (const name of names) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) return undefined;
    const header = output.toString('utf8', offset, end);
    offset = end + 1;
    const object = OBJECT_HEADER.exec(header);
    if (object) {
      const size = Number(object[1]);
      objects.set(name, output.subarray(offset, offset + size));
      offset += size + 1;
    } else if (header === `${name} missing`) {
      objects.set(name, null);
    } else {
      return undefined;
    }
  }
  return objects;
}

/** The work items one repository holds on its primary branch: which have a work-item.json, and which a request only. */
export interface CommittedWorkItems {
  readonly branch: (typeof PRIMARY_BRANCHES)[number];
  readonly records: ReadonlySet<string>;
  readonly requests: ReadonlySet<string>;
  /** The content of the given work-item files (`<WI>/<file>`), read with one process; an absent file is left out. */
  read(files: readonly string[]): Map<string, string>;
}

const WORK_ITEMS = '.docs/work-items';

/**
 * The work items committed on the primary branch of the checkout at `root` (`master` when it exists, otherwise `main`),
 * listed with one process whatever their number; undefined when the checkout has neither branch or cannot be read.
 */
export function committedWorkItems(root: string): CommittedWorkItems | undefined {
  for (const branch of PRIMARY_BRANCHES) {
    const listing = readGit(root, ['ls-tree', '-r', '--name-only', '-z', `refs/heads/${branch}`, '--', `${WORK_ITEMS}/`]);
    if (listing === undefined) continue;
    const records = new Set<string>();
    const requests = new Set<string>();
    for (const path of listing.toString('utf8').split('\0')) {
      const [workItemId, file, ...rest] = path.slice(WORK_ITEMS.length + 1).split('/');
      if (rest.length > 0 || workItemId === undefined || !BARE_WORK_ITEM_ID.test(workItemId)) continue;
      if (file === 'work-item.json') records.add(workItemId);
      else if (file === 'work-item-request.md') requests.add(workItemId);
    }
    for (const workItemId of records) requests.delete(workItemId);
    return {
      branch,
      records,
      requests,
      read(files) {
        const contents = new Map<string, string>();
        if (files.length === 0) return contents;
        const names = files.map((file) => `refs/heads/${branch}:${WORK_ITEMS}/${file}`);
        const objects = readObjects(root, names);
        files.forEach((file, index) => {
          const content = objects?.get(names[index]!);
          if (content != null) contents.set(file, content.toString('utf8'));
        });
        return contents;
      },
    };
  }
  return undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The ids one checkout answers to. */
interface Checkout {
  readonly name: string;
  readonly root: string;
}

/** A registered checkout that a reference names, and the id its work items are compared under. */
export interface LocatedRepository {
  readonly name: string;
  readonly root: string;
  readonly repositoryId: string;
}

export type RepositoryLocation =
  | { readonly kind: 'current' }
  | { readonly kind: 'found'; readonly checkout: LocatedRepository }
  | {
    readonly kind: 'unavailable';
    readonly reason: 'not-registered' | 'checkout-missing' | 'replaced';
    readonly detail: string;
    /** For a `local/` reference that no longer resolves: the repository ids a reference to use instead may have. */
    readonly replacements: readonly string[];
  };

/**
 * The repositories as one reader sees them: the repository at `ownRoot`, which holds the declarations, and the
 * registered checkouts. Each Git fact is read at most once per instance, and only when a reference needs it.
 */
export class DependencyRepositories {
  readonly #ownRoot: string | undefined;
  readonly #registry: readonly RegisteredCheckoutEntry[];
  readonly #origins = new Map<string, string | null>();
  readonly #bindings = new Map<string, string | null>();
  readonly #locations = new Map<string, RepositoryLocation>();

  constructor(ownRoot: string | undefined, registry: RegisteredCheckouts = {}) {
    this.#ownRoot = ownRoot;
    this.#registry = registeredEntries(registry);
  }

  /** The normalized origin of the checkout at `root`; null without one. */
  origin(root: string): string | null {
    let origin = this.#origins.get(root);
    if (origin === undefined) {
      const url = readGit(root, ['config', '--get', 'remote.origin.url'])?.toString('utf8').trim();
      origin = (url ? normalizeRemoteUrl(url) : '') || null;
      this.#origins.set(root, origin);
    }
    return origin;
  }

  /** The `repositoryId` of the binding committed on the primary branch of the checkout at `root`; null without one. */
  binding(root: string): string | null {
    let binding = this.#bindings.get(root);
    if (binding === undefined) {
      const names = PRIMARY_BRANCHES.flatMap((branch) => [`refs/heads/${branch}^{commit}`, `refs/heads/${branch}:${BINDING_PATH}`]);
      const objects = readObjects(root, names);
      const branch = PRIMARY_BRANCHES.find((name) => objects?.get(`refs/heads/${name}^{commit}`) != null);
      const content = branch === undefined ? null : objects?.get(`refs/heads/${branch}:${BINDING_PATH}`);
      binding = content == null ? null : committedRepositoryId(content.toString('utf8')) ?? null;
      this.#bindings.set(root, binding);
    }
    return binding;
  }

  /** The id a new reference to the repository at `root` is stored with; null when it has neither origin nor binding. */
  stableId(root: string): string | null {
    return this.origin(root) ?? this.binding(root);
  }

  /** The `repositoryIdentifier` of the own repository. */
  get currentId(): string {
    return this.#ownRoot === undefined ? '' : this.origin(this.#ownRoot) ?? `${LOCAL_PREFIX}${basename(this.#ownRoot)}`;
  }

  /** Whether the checkout at `root` is the own repository: the same checkout, or one with its origin or binding id. */
  isOwn(root: string): boolean {
    const own = this.#ownRoot;
    if (own === undefined) return false;
    if (realPath(root) === realPath(own)) return true;
    const origin = this.origin(own);
    if (origin !== null && this.origin(root) === origin) return true;
    const binding = this.binding(own);
    return binding !== null && this.binding(root) === binding;
  }

  /** What tells two repositories apart: the origin, else the binding id, else the checkout itself. */
  #identity(root: string): string {
    return this.stableId(root) ?? realPath(root);
  }

  /** The repositories whose directory name is `directory`: the own one and the registered ones, each once. */
  localCandidates(directory: string): { readonly root: string; readonly name: string; readonly own: boolean }[] {
    const checkouts: Checkout[] = this.#registry.filter((entry) => basename(entry.root) === directory && isDirectory(entry.root));
    const candidates = new Map<string, { root: string; name: string; own: boolean }>();
    if (this.#ownRoot !== undefined && basename(this.#ownRoot) === directory) {
      candidates.set(this.#identity(this.#ownRoot), { root: this.#ownRoot, name: directory, own: true });
    }
    for (const checkout of checkouts) {
      const own = this.isOwn(checkout.root);
      const key = own && this.#ownRoot !== undefined ? this.#identity(this.#ownRoot) : this.#identity(checkout.root);
      if (!candidates.has(key)) candidates.set(key, { root: checkout.root, name: checkout.name, own });
    }
    return [...candidates.values()];
  }

  /** The repository a global reference with the (decoded) `repositoryId` names. */
  locate(repositoryId: string): RepositoryLocation {
    let location = this.#locations.get(repositoryId);
    if (location === undefined) {
      location = this.#locate(repositoryId);
      this.#locations.set(repositoryId, location);
    }
    return location;
  }

  /** A located checkout; its comparison id is one `locate` resolves to it again: origin, else binding, else `local/`. */
  #found(checkout: Checkout): RepositoryLocation {
    const repositoryId = this.stableId(checkout.root) ?? `${LOCAL_PREFIX}${basename(checkout.root)}`;
    return { kind: 'found', checkout: { name: checkout.name, root: checkout.root, repositoryId } };
  }

  #locate(repositoryId: string): RepositoryLocation {
    const own = this.#ownRoot;
    if (own !== undefined) {
      if (this.origin(own) === repositoryId) return { kind: 'current' };
      if (BINDING_ID.test(repositoryId) && this.binding(own) === repositoryId) return { kind: 'current' };
    }
    if (repositoryId.startsWith(LOCAL_PREFIX)) {
      const candidates = this.localCandidates(repositoryId.slice(LOCAL_PREFIX.length));
      if (candidates.length === 1 && this.origin(candidates[0]!.root) === null) {
        return candidates[0]!.own ? { kind: 'current' } : this.#found(candidates[0]!);
      }
      if (candidates.length > 0) {
        const replacements = candidates.flatMap((candidate) => this.stableId(candidate.root) ?? []);
        const why = candidates.length === 1
          ? `the repository with the directory name ${repositoryId.slice(LOCAL_PREFIX.length)} has an origin now`
          : `several repositories have the directory name ${repositoryId.slice(LOCAL_PREFIX.length)}`;
        return { kind: 'unavailable', reason: 'replaced', replacements, detail: `${why}, so ${repositoryId} names none of them` };
      }
    }
    const missing: string[] = [];
    const existing = this.#registry.filter((entry) => {
      if (isDirectory(entry.root)) return true;
      missing.push(entry.root === entry.name ? entry.root : `${entry.name} (${entry.root})`);
      return false;
    });
    const byOrigin = existing.find((entry) => this.origin(entry.root) === repositoryId);
    if (byOrigin) return this.#found(byOrigin);
    if (BINDING_ID.test(repositoryId)) {
      const byBinding = existing.find((entry) => this.binding(entry.root) === repositoryId);
      if (byBinding) return this.#found(byBinding);
    }
    if (missing.length > 0) {
      return {
        kind: 'unavailable', reason: 'checkout-missing', replacements: [],
        detail: `no existing registered checkout has this repository ID; registered checkouts that do not exist: ${missing.join(', ')}`,
      };
    }
    return { kind: 'unavailable', reason: 'not-registered', replacements: [], detail: 'no checkout with this repository ID is registered in the repositories map of the sdlc configuration' };
  }

  /** The id a dependency on a work item of `repositoryId` is compared under, so that every spelling of one repository is one. */
  comparisonId(repositoryId: string): string {
    const location = this.locate(repositoryId);
    if (location.kind === 'current') return this.currentId;
    return location.kind === 'found' ? location.checkout.repositoryId : repositoryId;
  }

  /** The registered name of a located repository when exactly one registered repository has that name; else undefined. */
  uniqueName(checkout: Checkout): string | undefined {
    const identities = new Set(this.#registry
      .filter((entry) => entry.name === checkout.name && isDirectory(entry.root))
      .map((entry) => this.#identity(entry.root)));
    return identities.size === 1 ? checkout.name : undefined;
  }

  /** How the repository of a reference is shown: null for the own one, else its unique registered name or the id. */
  label(repositoryId: string): string | null {
    const location = this.locate(repositoryId);
    if (location.kind === 'current') return null;
    return location.kind === 'found' ? this.uniqueName(location.checkout) ?? repositoryId : repositoryId;
  }

  /** An entry as a person reads it: `<repository>/<WI>`, the own repository's as the bare identifier, else as declared. */
  display(entry: unknown): string {
    const stored = parseStoredDependency(entry);
    if (stored === null) return typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry);
    if (stored.repositoryId === null) return stored.workItemId;
    const label = this.label(stored.repositoryId);
    return label === null ? stored.workItemId : `${label}/${stored.workItemId}`;
  }

  /** The bare identifier of an entry that names a work item of the own repository; any other entry unchanged. */
  normalize(entry: string): string {
    const stored = parseStoredDependency(entry);
    if (stored === null || stored.repositoryId === null) return entry;
    return this.locate(stored.repositoryId).kind === 'current' ? stored.workItemId : entry;
  }

  /** Whether `entry` names a work item of another repository. */
  isForeign(entry: unknown): boolean {
    const stored = parseStoredDependency(entry);
    return stored !== null && stored.repositoryId !== null && this.locate(stored.repositoryId).kind !== 'current';
  }

  /** The identity of an entry as the pair (repository, work item), one key for every spelling of it. */
  key(stored: StoredDependency): string {
    return JSON.stringify([stored.repositoryId === null ? this.currentId : this.comparisonId(stored.repositoryId), stored.workItemId]);
  }

  /**
   * A blocking entry as a reason names it: `<repository>/<WI> (<cause>)`, and for a `local/` entry that no longer
   * resolves what to replace it with.
   */
  causeText(entry: unknown, cause: string): string {
    const stored = cause === 'repository unavailable' ? parseStoredDependency(entry) : null;
    const replacement = stored === null || stored.repositoryId === null ? '' : this.replacement(stored.repositoryId, stored.workItemId);
    return `${this.display(entry)} (${cause}${replacement === '' ? '' : `; ${replacement}`})`;
  }

  /** `replace it with <reference>` for a `local/` entry that no longer resolves; an empty string otherwise. */
  replacement(repositoryId: string, workItemId: string): string {
    const location = this.locate(repositoryId);
    if (location.kind !== 'unavailable' || location.replacements.length === 0) return '';
    return `replace it with ${location.replacements.map((id) => globalDependency(id, workItemId)).join(' or ')}`;
  }
}
