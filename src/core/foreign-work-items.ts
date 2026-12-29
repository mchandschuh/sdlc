import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DependencyRepositories,
  committedWorkItems,
  parseStoredDependency,
  type CommittedWorkItems,
  type LocatedRepository,
} from './dependency-reference.js';
import { parseRequestDocument, type RequestDocument } from './work-item-request.js';

const execFileAsync = promisify(execFile);

/** The `repositories` registry of the sdlc configuration: registered name to absolute repository root. */
export type RepositoryRegistry = Readonly<Record<string, string>>;

/** The primary branches, in the order they are chosen: `master` when it exists, otherwise `main`. */
const PRIMARY_BRANCHES = ['master', 'main'] as const;

/**
 * Git variables that point a Git process at a repository, index, or object store (`git rev-parse --local-env-vars`).
 * A Git hook exports some of them, for example GIT_DIR in a linked worktree and GIT_INDEX_FILE, and they would make
 * `git -C <other checkout>` read the hook's repository instead, so they are removed for every command run here.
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

/**
 * The registered checkout may be a partial clone whose promisor remote is a network remote, and a Git command that
 * needs an object it lacks would fetch it. Reading another repository must never touch a remote, so every command run
 * here sets this variable (Git 2.44 and later): the missing object then fails the command like any unreadable one.
 */
const NO_LAZY_FETCH_VARIABLE = 'GIT_NO_LAZY_FETCH';

/** Why another repository cannot be read. */
export type ForeignRepositoryUnavailableReason = 'not-registered' | 'checkout-missing' | 'no-primary-branch' | 'replaced';

/** A registered checkout of another repository and the primary branch its records are read from. */
export interface ForeignCheckout {
  readonly repositoryId: string;
  /** The registered name. */
  readonly name: string;
  /** The registered absolute path. */
  readonly root: string;
  readonly branch: (typeof PRIMARY_BRANCHES)[number];
}

/** One work item of another repository, as the primary branch of its registered checkout holds it. */
export type ForeignWorkItem =
  | { readonly status: 'unavailable'; readonly reason: ForeignRepositoryUnavailableReason; readonly detail: string }
  | { readonly status: 'missing' | 'request-only'; readonly checkout: ForeignCheckout; readonly detail: string }
  | { readonly status: 'unreadable'; readonly checkout: ForeignCheckout; readonly detail: string }
  | { readonly status: 'record'; readonly checkout: ForeignCheckout; readonly record: unknown };

type CheckoutLookup =
  | { readonly status: 'available'; readonly checkout: ForeignCheckout }
  | { readonly status: 'unavailable'; readonly reason: ForeignRepositoryUnavailableReason; readonly detail: string };

/** The environment of every Git command run here: the repository-locating variables removed and lazy fetching disabled. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment[NO_LAZY_FETCH_VARIABLE] = '1';
  return environment;
}

/** Run one local, read-only Git command in `root`; undefined when Git fails. Never a network command, and never a lazy fetch. */
async function readGit(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment(), maxBuffer: 16 * 1024 * 1024 });
    return result.stdout;
  } catch {
    return undefined;
  }
}

/** One `git cat-file --batch` answer: the object's type and content, or null when the name names no object. */
type BatchObject = { readonly type: string; readonly data: Buffer } | null;

const OBJECT_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) ([0-9]+)$/u;

/**
 * Read every object `names` names in `root` with one local `git cat-file --batch` process. Each answer is the object,
 * or null when it does not exist; undefined when Git fails or its output cannot be parsed. Names are object names of
 * the form `<ref>:<path>`, built here from validated work-item IDs and branch names, so none holds a newline.
 */
function readObjects(root: string, names: readonly string[]): Promise<Map<string, BatchObject> | undefined> {
  return new Promise((resolvePromise) => {
    const child = spawn('git', ['-C', root, 'cat-file', '--batch'], { env: gitEnvironment(), stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => resolvePromise(undefined));
    child.on('close', (code) => {
      if (code !== 0) {
        resolvePromise(undefined);
        return;
      }
      const output = Buffer.concat(chunks);
      const objects = new Map<string, BatchObject>();
      let offset = 0;
      for (const name of names) {
        const end = output.indexOf(0x0a, offset);
        if (end < 0) {
          resolvePromise(undefined);
          return;
        }
        const header = output.toString('utf8', offset, end);
        offset = end + 1;
        const object = OBJECT_HEADER.exec(header);
        if (object) {
          const size = Number(object[3]);
          objects.set(name, { type: object[2]!, data: output.subarray(offset, offset + size) });
          offset += size + 1;
        } else if (header === `${name} missing`) {
          objects.set(name, null);
        } else {
          resolvePromise(undefined);
          return;
        }
      }
      resolvePromise(objects);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(names.map((name) => `${name}\n`).join(''));
  });
}

/**
 * Reads work items of other repositories from their registered local checkouts.
 *
 * A repository is found as {@link DependencyRepositories} locates it (WI-0384): by its origin, its committed binding
 * id, or an unambiguous `local/<directory name>`. Its primary branch is `master` when
 * `refs/heads/master` exists, otherwise `main` when `refs/heads/main` exists. A work item is read from that branch's
 * committed tree, never from the checkout's working tree or index, with local Git commands only: nothing is fetched.
 * Each repository is looked up once and each work item read once per reader.
 */
export class ForeignWorkItemReader {
  /** The repositories this reader reads, as the commands of one run see them. */
  readonly repositories: DependencyRepositories;
  readonly #checkouts = new Map<string, Promise<CheckoutLookup>>();
  readonly #workItems = new Map<string, Promise<ForeignWorkItem>>();

  constructor(registry: RepositoryRegistry = {}, ownRoot?: string) {
    this.repositories = new DependencyRepositories(ownRoot, registry);
  }

  /** Read work item `workItemId` of the repository `repositoryId` (percent-decoded). */
  read(repositoryId: string, workItemId: string): Promise<ForeignWorkItem> {
    const key = JSON.stringify([repositoryId, workItemId]);
    let pending = this.#workItems.get(key);
    if (!pending) {
      pending = this.#read(repositoryId, workItemId);
      this.#workItems.set(key, pending);
    }
    return pending;
  }

  /**
   * Read several work items of the repository `repositoryId` (percent-decoded) together: after the repository is
   * looked up, every record is read with one `git cat-file --batch` process, whatever the number of work items, and
   * each answer is what {@link read} gives for that work item. Work items already read by this reader are not read
   * again. When the batch fails, the work items are read one by one.
   */
  async readMany(repositoryId: string, workItemIds: readonly string[]): Promise<Map<string, ForeignWorkItem>> {
    const results = new Map<string, ForeignWorkItem>();
    const unread = [...new Set(workItemIds)].filter((workItemId) => {
      const known = this.#workItems.get(JSON.stringify([repositoryId, workItemId]));
      return known === undefined;
    });
    if (unread.length > 0) {
      const batch = this.#readBatch(repositoryId, unread);
      for (const workItemId of unread) {
        this.#workItems.set(JSON.stringify([repositoryId, workItemId]), batch.then((read) => read.get(workItemId) ?? this.#read(repositoryId, workItemId)));
      }
    }
    for (const workItemId of new Set(workItemIds)) results.set(workItemId, await this.read(repositoryId, workItemId));
    return results;
  }

  async #readBatch(repositoryId: string, workItemIds: readonly string[]): Promise<Map<string, ForeignWorkItem>> {
    const results = new Map<string, ForeignWorkItem>();
    const lookup = await this.#checkout(repositoryId);
    if (lookup.status === 'unavailable') {
      for (const workItemId of workItemIds) results.set(workItemId, this.#unavailable(lookup, repositoryId, workItemId));
      return results;
    }
    const { checkout } = lookup;
    const ref = `refs/heads/${checkout.branch}`;
    const where = `branch ${checkout.branch} of ${checkout.root}`;
    const names = workItemIds.flatMap((workItemId) => [
      `${ref}:.docs/work-items/${workItemId}/work-item.json`,
      `${ref}:.docs/work-items/${workItemId}/work-item-request.md`,
    ]);
    const objects = await readObjects(checkout.root, names);
    if (objects === undefined) return results;
    for (const workItemId of workItemIds) {
      const directory = `.docs/work-items/${workItemId}`;
      const record = objects.get(`${ref}:${directory}/work-item.json`);
      const request = objects.get(`${ref}:${directory}/work-item-request.md`);
      if (record === undefined || request === undefined) continue;
      if (record === null) {
        results.set(workItemId, request === null
          ? { status: 'missing', checkout, detail: `${directory}/work-item.json does not exist on ${where}` }
          : { status: 'request-only', checkout, detail: `${directory} holds only work-item-request.md on ${where}` });
        continue;
      }
      if (record.type !== 'blob') {
        results.set(workItemId, { status: 'unreadable', checkout, detail: `${directory}/work-item.json could not be read on ${where}` });
        continue;
      }
      try {
        results.set(workItemId, { status: 'record', checkout, record: JSON.parse(record.data.toString('utf8')) as unknown });
      } catch {
        results.set(workItemId, { status: 'unreadable', checkout, detail: `${directory}/work-item.json on ${where} is not valid JSON` });
      }
    }
    return results;
  }

  async #read(repositoryId: string, workItemId: string): Promise<ForeignWorkItem> {
    const lookup = await this.#checkout(repositoryId);
    if (lookup.status === 'unavailable') return this.#unavailable(lookup, repositoryId, workItemId);
    const { checkout } = lookup;
    const directory = `.docs/work-items/${workItemId}`;
    const where = `branch ${checkout.branch} of ${checkout.root}`;
    const listing = await readGit(checkout.root, ['ls-tree', '--name-only', '-z', `refs/heads/${checkout.branch}`, '--', `${directory}/`]);
    if (listing === undefined) return { status: 'unreadable', checkout, detail: `${directory} could not be listed on ${where}` };
    const names = new Set(listing.split('\0').filter(Boolean).map((path) => path.slice(directory.length + 1)));
    if (!names.has('work-item.json')) {
      return names.has('work-item-request.md')
        ? { status: 'request-only', checkout, detail: `${directory} holds only work-item-request.md on ${where}` }
        : { status: 'missing', checkout, detail: `${directory}/work-item.json does not exist on ${where}` };
    }
    const content = await readGit(checkout.root, ['cat-file', 'blob', `refs/heads/${checkout.branch}:${directory}/work-item.json`]);
    if (content === undefined) return { status: 'unreadable', checkout, detail: `${directory}/work-item.json could not be read on ${where}` };
    try {
      return { status: 'record', checkout, record: JSON.parse(content) as unknown };
    } catch {
      return { status: 'unreadable', checkout, detail: `${directory}/work-item.json on ${where} is not valid JSON` };
    }
  }

  #checkout(repositoryId: string): Promise<CheckoutLookup> {
    let pending = this.#checkouts.get(repositoryId);
    if (!pending) {
      pending = this.#locate(repositoryId);
      this.#checkouts.set(repositoryId, pending);
    }
    return pending;
  }

  /** The unavailable answer for one work item: a `local/` reference that no longer resolves names its replacement. */
  #unavailable(lookup: CheckoutLookup & { readonly status: 'unavailable' }, repositoryId: string, workItemId: string): ForeignWorkItem {
    const replacement = lookup.reason === 'replaced' ? this.repositories.replacement(repositoryId, workItemId) : '';
    return replacement === '' ? lookup : { ...lookup, detail: `${lookup.detail}; ${replacement}` };
  }

  async #locate(repositoryId: string): Promise<CheckoutLookup> {
    const location = this.repositories.locate(repositoryId);
    if (location.kind === 'unavailable') return { status: 'unavailable', reason: location.reason, detail: location.detail };
    // The own repository is read by its callers, never here.
    if (location.kind === 'current') return { status: 'unavailable', reason: 'not-registered', detail: 'this repository ID names the current repository' };
    const { name, root } = location.checkout;
    for (const branch of PRIMARY_BRANCHES) {
      if (await readGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined) {
        return { status: 'available', checkout: { repositoryId, name, root, branch } };
      }
    }
    return { status: 'unavailable', reason: 'no-primary-branch', detail: `the registered checkout ${name} (${root}) has neither a master nor a main branch` };
  }
}

/** Why a request-only work item waits for a work item of another repository. */
export type ForeignCause = 'not planned' | 'missing' | 'repository unavailable';

/** What a request's entry that names a work item of another repository comes to. */
export interface ForeignWait {
  /** The entry as declared. */
  readonly entry: string;
  /** The entry as a person reads it: `<repository>/<WI>`. */
  readonly label: string;
  /** Why the request is held; null when the work item has a work-item.json. */
  readonly cause: ForeignCause | null;
  /** The held work item's request there is withdrawn or rejected, so the wait cannot end by itself. */
  readonly ended?: 'withdrawn' | 'rejected';
  /** The status of a work-item.json that releases the request although the work will not be done. */
  readonly released?: 'withdrawn' | 'abandoned';
  /** For a `local/` entry that no longer resolves: what to replace it with. */
  readonly replacement?: string;
  /** For an ended wait: the value by which `new edit --remove-dependency` names the work item, when there is one. */
  readonly removal?: string;
}

/** The request-only work items of the own repository: the entries each one waits on, undefined for any other work item. */
export type OwnRequestDependencies = (workItemId: string) => readonly string[] | undefined;

/** What one other repository holds, read once. */
interface RepositorySnapshot {
  readonly committed: CommittedWorkItems | undefined;
  readonly requests: ReadonlyMap<string, RequestDocument | undefined>;
  readonly statuses: ReadonlyMap<string, unknown>;
}

interface WaitNode {
  readonly repository: LocatedRepository | null;
  readonly workItemId: string;
  readonly key: string;
  readonly label: string;
}

/** The withdrawn or rejected request: nothing will plan it, so it neither ends a wait nor declares one. */
function endedRequest(document: RequestDocument | undefined): 'withdrawn' | 'rejected' | undefined {
  if (document?.status === 'withdrawn') return 'withdrawn';
  return document?.acceptance?.decision === 'rejected' ? 'rejected' : undefined;
}

/**
 * The waits of request-only work items on other repositories, for `work-item next` and both dispatch classifications
 * (WI-0384). Each other repository is read once, from its primary branch, with a number of Git processes that does not
 * depend on the number of work items read: one listing and one batch.
 */
export class RequestWaits {
  readonly #repositories: DependencyRepositories;
  readonly #snapshots = new Map<string, RepositorySnapshot>();
  readonly #wanted = new Map<string, Set<string>>();

  constructor(repositories: DependencyRepositories) {
    this.#repositories = repositories;
  }

  /** Note the entries that will be asked about, so that the records they name are read with the first batch. */
  prefetch(entries: Iterable<string>): void {
    for (const entry of entries) {
      const stored = parseStoredDependency(entry);
      if (stored === null || stored.repositoryId === null) continue;
      const location = this.#repositories.locate(stored.repositoryId);
      if (location.kind !== 'found') continue;
      const wanted = this.#wanted.get(location.checkout.root) ?? new Set<string>();
      wanted.add(stored.workItemId);
      this.#wanted.set(location.checkout.root, wanted);
    }
  }

  #snapshot(root: string): RepositorySnapshot {
    let snapshot = this.#snapshots.get(root);
    if (snapshot === undefined) {
      const committed = committedWorkItems(root);
      const requests = new Map<string, RequestDocument | undefined>();
      const statuses = new Map<string, unknown>();
      if (committed !== undefined) {
        const records = [...this.#wanted.get(root) ?? []].filter((workItemId) => committed.records.has(workItemId));
        const contents = committed.read([
          ...[...committed.requests].map((workItemId) => `${workItemId}/work-item-request.md`),
          ...records.map((workItemId) => `${workItemId}/work-item.json`),
        ]);
        for (const workItemId of committed.requests) {
          const content = contents.get(`${workItemId}/work-item-request.md`);
          requests.set(workItemId, content === undefined ? undefined : parseRequestDocument(content));
        }
        for (const workItemId of records) {
          try {
            statuses.set(workItemId, (JSON.parse(contents.get(`${workItemId}/work-item.json`) ?? 'null') as { status?: unknown } | null)?.status);
          } catch {
            // A record that is not JSON still exists, which is what a request waits for.
          }
        }
      }
      snapshot = { committed, requests, statuses };
      this.#snapshots.set(root, snapshot);
    }
    return snapshot;
  }

  /** What `entry` comes to; undefined for a bare identifier, a work item of the own repository, and an invalid entry. */
  of(entry: string): ForeignWait | undefined {
    const stored = parseStoredDependency(entry);
    if (stored === null || stored.repositoryId === null) return undefined;
    const location = this.#repositories.locate(stored.repositoryId);
    if (location.kind === 'current') return undefined;
    const label = this.#repositories.display(entry);
    if (location.kind === 'unavailable') {
      const replacement = this.#repositories.replacement(stored.repositoryId, stored.workItemId);
      return { entry, label, cause: 'repository unavailable', ...(replacement === '' ? {} : { replacement }) };
    }
    this.prefetch([entry]);
    const snapshot = this.#snapshot(location.checkout.root);
    if (snapshot.committed === undefined) return { entry, label, cause: 'repository unavailable' };
    if (snapshot.committed.records.has(stored.workItemId)) {
      const status = snapshot.statuses.get(stored.workItemId);
      return { entry, label, cause: null, ...(status === 'withdrawn' || status === 'abandoned' ? { released: status } : {}) };
    }
    if (!snapshot.committed.requests.has(stored.workItemId)) return { entry, label, cause: 'missing' };
    const ended = endedRequest(snapshot.requests.get(stored.workItemId));
    if (ended === undefined) return { entry, label, cause: 'not planned' };
    const removal = this.#repositories.commandValue(location.checkout, stored.workItemId);
    return { entry, label, cause: 'not planned', ended, ...(removal === undefined ? {} : { removal }) };
  }

  /** The requests one request-only node waits on, in declaration order; a work item with a work-item.json waits on none. */
  #edges(node: WaitNode, own: OwnRequestDependencies): WaitNode[] {
    let entries: readonly string[];
    if (node.repository === null) entries = own(node.workItemId) ?? [];
    else {
      const document = this.#snapshot(node.repository.root).requests.get(node.workItemId);
      entries = endedRequest(document) === undefined ? document?.dependsOn ?? [] : [];
    }
    return entries.flatMap((entry) => {
      const stored = parseStoredDependency(entry);
      if (stored === null) return [];
      if (stored.repositoryId === null) return [this.#node(node.repository, node.repository === null ? stored.workItemId : `${node.label.slice(0, -node.workItemId.length)}${stored.workItemId}`, stored.workItemId)];
      const location = this.#repositories.locate(stored.repositoryId);
      if (location.kind === 'unavailable') return [];
      return [location.kind === 'current' ? this.#node(null, stored.workItemId, stored.workItemId) : this.#node(location.checkout, this.#repositories.display(entry), stored.workItemId)];
    });
  }

  #node(repository: LocatedRepository | null, label: string, workItemId: string): WaitNode {
    return { repository, workItemId, label, key: JSON.stringify([repository?.repositoryId ?? null, workItemId]) };
  }

  /**
   * A cycle of request-only work items, at least one of them in another repository, that the own work item
   * `workItemId` is part of, as the path of repository and work item from it back to it; undefined when there is none.
   * Without a global reference in the own requests reachable from it, no other repository is read.
   */
  cycle(workItemId: string, own: OwnRequestDependencies): string[] | undefined {
    const reachable = new Set([workItemId]);
    let global = false;
    for (const id of reachable) {
      for (const entry of own(id) ?? []) {
        const stored = parseStoredDependency(entry);
        if (stored?.repositoryId === null) reachable.add(stored.workItemId);
        else if (stored !== null) global = true;
      }
    }
    if (!global) return undefined;
    const start = this.#node(null, workItemId, workItemId);
    // Every node reachable from the start, with its edges; then those from which the start is reachable again.
    const graph = new Map<string, { readonly node: WaitNode; readonly edges: readonly WaitNode[] }>();
    const queue = [start];
    for (const node of queue) {
      if (graph.has(node.key)) continue;
      const edges = this.#edges(node, own);
      graph.set(node.key, { node, edges });
      queue.push(...edges);
    }
    const returning = new Set([start.key]);
    for (let grown = true; grown;) {
      grown = false;
      for (const [key, { edges }] of graph) {
        if (returning.has(key) || !edges.some((edge) => returning.has(edge.key))) continue;
        returning.add(key);
        grown = true;
      }
    }
    const path = [start];
    const onPath = new Set([start.key]);
    const walk = (node: WaitNode, foreign: boolean): boolean => {
      for (const next of graph.get(node.key)!.edges) {
        if (next.key === start.key) {
          if (!foreign) continue;
          path.push(start);
          return true;
        }
        if (onPath.has(next.key) || !returning.has(next.key)) continue;
        path.push(next);
        onPath.add(next.key);
        if (walk(next, foreign || next.repository !== null)) return true;
        path.pop();
        onPath.delete(next.key);
      }
      return false;
    };
    return walk(start, false) ? path.map((node) => node.label) : undefined;
  }
}

/** A held entry as a reason names it: `<repository>/<WI> (<cause>)`, with the replacement of an unresolvable `local/` one. */
export function foreignWaitText(wait: ForeignWait): string {
  return `${wait.label} (${wait.cause}${wait.replacement === undefined ? '' : `; ${wait.replacement}`})`;
}

/** The `needs-user` reason of a request that declares work items of other repositories that will never be planned. */
export function endedWaitReason(workItemId: string, waits: readonly ForeignWait[]): string {
  // `<name>/<WI>` or `<registry id>/<WI>` removes the entry; without either, the entry is given literally.
  const value = (wait: ForeignWait): string => {
    if (wait.removal === undefined) return wait.entry;
    return /^[A-Za-z0-9._/-]+$/u.test(wait.removal) ? wait.removal : `'${wait.removal.replaceAll("'", "'\\''")}'`;
  };
  const declared = waits.map((wait) => `${wait.label}, which is ${wait.ended}`).join(', and ');
  return `request waits for ${declared} without a work-item.json, so the wait cannot end; remove it with `
    + `\`sdlc work-item new edit --work-item ${workItemId} ${waits.map((wait) => `--remove-dependency ${value(wait)}`).join(' ')}\``;
}

/** What the reason of a stage says about released waits, or an empty string. */
export function releasedWaitNote(waits: readonly ForeignWait[]): string {
  return waits.flatMap((wait) => wait.released === undefined ? [] : [`${wait.label} is ${wait.released}`]).join(', ');
}

/** The reason and finding of a cycle of requests across repositories. */
export function requestCycleReason(path: readonly string[]): string {
  return `requests wait for each other in a cycle across repositories: ${path.join(' -> ')}; remove one of these dependencies`;
}
