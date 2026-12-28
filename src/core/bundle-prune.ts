import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BUNDLE_ID_PATTERN, BUNDLE_MANIFEST, STAGING_DIRECTORY, makeWritable, resolveBundleHome } from './bundle-install.js';
import { DiscoveryError } from './discovery.js';
import { BINDING_PATH, isBundleId, isCheckoutSdlc, parseBinding } from './repository-binding.js';
import { registrySource } from './repository-registry.js';

/** `sdlc bundle prune` (WI-0289): list, and with `yes` remove, the installed bundles that nothing needs. See README.md, section "Bundle install and list". */

const execFileAsync = promisify(execFile);

export const BUNDLE_PRUNE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-bundle-prune/v1';
export const CURRENT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/current/v1';
/** How many of the newest unreferenced bundles a prune keeps when `--keep` is not given. */
export const DEFAULT_KEEP = 2;

export type PruneAction = 'remove' | 'keep';
/** `current`: named by current.json. `referenced`: named by a binding of a registered repository. `newest-unreferenced`: one of the newest `keep` bundles nothing needs. `unreferenced`: nothing needs it. */
export type PruneReason = 'current' | 'referenced' | 'newest-unreferenced' | 'unreferenced';

export interface PrunedBundle {
  readonly id: string;
  readonly action: PruneAction;
  readonly reason: PruneReason;
}

export interface PruneResult {
  readonly schema: typeof BUNDLE_PRUNE_SCHEMA;
  readonly home: string;
  readonly dryRun: boolean;
  readonly keep: number;
  /** Every installed bundle in ascending order of id. */
  readonly bundles: readonly PrunedBundle[];
}

export interface PruneOptions {
  /** The home to prune; defaults to {@link resolveBundleHome}. */
  readonly home?: string;
  /** The home directory that holds `.sdlc/registry.json`; defaults to the one the registry reads, os.homedir(). */
  readonly homeDirectory?: string;
  /** How many of the newest unreferenced bundles to keep; {@link DEFAULT_KEEP} when absent. */
  readonly keep?: number;
  /** Remove the bundles that nothing needs; without it nothing is written. */
  readonly yes?: boolean;
  /**
   * Called with the id of each bundle on the removal list, after the list was made and before the references are read again for
   * that bundle. Used only by tests, from code: neither a command-line option nor an environment variable reaches it.
   */
  readonly beforeRemove?: (id: string) => void | Promise<void>;
}

interface References {
  /** The id `current.json` names, when it exists. */
  readonly current: string | undefined;
  /** The ids that a binding committed in a registered repository names. */
  readonly bound: ReadonlySet<string>;
}

/** The environment of a read-only Git command: no variable that would select another repository. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith('GIT_')) environment[name] = value;
  return { ...environment, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
}

/** The standard output of one read-only Git command in `root`; undefined when it fails. */
async function git(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnvironment() })).stdout;
  } catch {
    return undefined;
  }
}

function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((entry) => entry.isDirectory(), () => false);
}

/** The id `<home>/current.json` names, undefined when the file does not exist; a file that cannot be read as sdlc-current/v1 is an error. */
async function readCurrent(home: string): Promise<string | undefined> {
  const path = join(home, 'current.json');
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new DiscoveryError(`Cannot read ${path}: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new DiscoveryError(`${path} does not contain valid JSON; nothing was removed. Fix it or remove it.`);
  }
  const record = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  if (record === undefined || Object.keys(record).some((name) => name !== 'schema' && name !== 'id') || record.schema !== CURRENT_SCHEMA || !isBundleId(record.id)) {
    throw new DiscoveryError(`${path} is not a valid ${CURRENT_SCHEMA} document (an object with the schema and the id of a bundle, <semVer>-<12 lowercase hex characters>); nothing was removed. Fix it or remove it.`);
  }
  return record.id;
}

/** The commits of a repository whose committed binding counts as a reference: the tip of master, otherwise main, and the HEAD of the main checkout and of every linked worktree. */
async function referencingCommits(root: string): Promise<Map<string, string>> {
  const commits = new Map<string, string>();
  for (const branch of ['master', 'main']) {
    const tip = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]))?.trim();
    if (tip !== undefined && tip !== '') {
      commits.set(tip, `the tip of ${branch}`);
      break;
    }
  }
  const listing = await git(root, ['worktree', 'list', '--porcelain']);
  for (const block of (listing ?? '').split(/\n\n+/u)) {
    const lines = block.split('\n');
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const head = lines.find((line) => line.startsWith('HEAD '))?.slice('HEAD '.length).trim();
    if (path === undefined || head === undefined || !/^[0-9a-f]{40,64}$/u.test(head) || /^0+$/u.test(head)) continue;
    if (!commits.has(head)) commits.set(head, `the HEAD of ${path}`);
  }
  return commits;
}

/** The id that the binding committed at `commit` of the repository at `root` names; undefined when the commit has no binding or one that names a checkout (WI-0367), an error when it has an invalid one. */
async function committedBindingId(root: string, commit: string, where: string): Promise<string | undefined> {
  const entry = await git(root, ['ls-tree', commit, '--', BINDING_PATH]);
  if (entry === undefined || entry.trim() === '') return undefined;
  const content = await git(root, ['cat-file', 'blob', `${commit}:${BINDING_PATH}`]);
  if (content === undefined) throw new DiscoveryError(`Cannot read ${BINDING_PATH} committed at ${where} of ${root}; nothing was removed.`);
  try {
    const { sdlc } = parseBinding(content, `${BINDING_PATH} committed at ${where} of ${root}`);
    return isCheckoutSdlc(sdlc) ? undefined : sdlc.id;
  } catch (error) {
    throw new DiscoveryError(`${(error as Error).message} Nothing was removed; fix or remove that binding.`);
  }
}

/** Read `current.json` and the committed bindings of every registered repository, now. Anything that cannot be read is an error. */
async function readReferences(home: string, homeDirectory: string | undefined): Promise<References> {
  const current = await readCurrent(home);
  const source = await registrySource(homeDirectory === undefined ? {} : { homeDirectory });
  const roots = source.kind === 'registry' ? source.roots.map((entry) => entry.root) : source.kind === 'legacy' ? Object.values(source.map) : [];
  const bound = new Set<string>();
  for (const root of roots) {
    if (!(await isDirectory(root))) continue;
    if ((await git(root, ['rev-parse', '--git-dir'])) === undefined) continue;
    for (const [commit, where] of await referencingCommits(root)) {
      const id = await committedBindingId(root, commit, where);
      if (id !== undefined) bound.add(id);
    }
  }
  return { current, bound };
}

interface InstalledBundle {
  readonly id: string;
  readonly mtimeMs: number;
}

/** The directories of `home` that are installed bundles, as `bundle list` lists them: named like a bundle id and holding a bundle.json. */
async function installedBundles(home: string): Promise<InstalledBundle[]> {
  let entries;
  try {
    entries = await readdir(home, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
  const bundles: InstalledBundle[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !BUNDLE_ID_PATTERN.test(entry.name)) continue;
    if (!(await lstat(join(home, entry.name, BUNDLE_MANIFEST)).then((manifest) => manifest.isFile(), () => false))) continue;
    bundles.push({ id: entry.name, mtimeMs: (await lstat(join(home, entry.name))).mtimeMs });
  }
  return bundles;
}

/**
 * Move `<home>/<id>` into a unique directory under `<home>/.staging` with one rename, and delete it there: a shim that starts
 * meanwhile finds the bundle either whole or absent, never half removed. An installed bundle's root is read-only, and a directory
 * that cannot be written cannot be moved to another parent, so its root is made writable just before the rename.
 */
async function removeBundle(home: string, id: string): Promise<void> {
  const source = join(home, id);
  const staging = join(home, STAGING_DIRECTORY);
  await mkdir(staging, { recursive: true });
  const holder = await mkdtemp(join(staging, `prune-${id}-`));
  try {
    await chmod(source, 0o755);
    await rename(source, holder);
  } catch (error) {
    await chmod(source, 0o555).catch(() => undefined);
    await rm(holder, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new DiscoveryError(`bundle ${id}: cannot remove ${source}: ${(error as Error).message}`);
  }
  await makeWritable(holder);
  await rm(holder, { recursive: true, force: true });
}

function parseKeep(keep: number | undefined): number {
  if (keep === undefined) return DEFAULT_KEEP;
  if (!Number.isSafeInteger(keep) || keep < 0) throw new DiscoveryError(`--keep must be a non-negative integer: ${String(keep)}`);
  return keep;
}

/**
 * List the installed bundles of the home with the action a prune takes, and with `yes` remove the ones to remove. Nothing is
 * removed that `<home>/current.json` names or that a binding committed in a registered repository names (at the HEAD of its main
 * checkout, at the HEAD of a linked worktree, or at the tip of its primary branch), and the newest `keep` of the other bundles are
 * kept, by the modification time of the bundle directory, ties by id. Without `yes` nothing is written. When the references cannot
 * be determined the call fails before anything is removed. Each bundle to remove is checked against the references once more
 * right before it is removed, so a bundle that a repository came to reference after the list was made is kept.
 */
export async function pruneBundles(options: PruneOptions = {}): Promise<PruneResult> {
  const keep = parseKeep(options.keep);
  const home = options.home ?? resolveBundleHome();
  const installed = await installedBundles(home);
  const references = await readReferences(home, options.homeDirectory);

  const decisions = new Map<string, PrunedBundle>();
  const unreferenced: InstalledBundle[] = [];
  for (const bundle of installed) {
    if (references.current === bundle.id) decisions.set(bundle.id, { id: bundle.id, action: 'keep', reason: 'current' });
    else if (references.bound.has(bundle.id)) decisions.set(bundle.id, { id: bundle.id, action: 'keep', reason: 'referenced' });
    else unreferenced.push(bundle);
  }
  unreferenced.sort((left, right) => right.mtimeMs - left.mtimeMs || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0));
  const removal: string[] = [];
  for (const [index, bundle] of unreferenced.entries()) {
    if (index < keep) decisions.set(bundle.id, { id: bundle.id, action: 'keep', reason: 'newest-unreferenced' });
    else {
      decisions.set(bundle.id, { id: bundle.id, action: 'remove', reason: 'unreferenced' });
      removal.push(bundle.id);
    }
  }

  const yes = options.yes === true;
  if (yes) {
    for (const id of removal) {
      await options.beforeRemove?.(id);
      const now = await readReferences(home, options.homeDirectory);
      if (now.current === id) decisions.set(id, { id, action: 'keep', reason: 'current' });
      else if (now.bound.has(id)) decisions.set(id, { id, action: 'keep', reason: 'referenced' });
      else await removeBundle(home, id);
    }
  }
  const bundles = [...decisions.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { schema: BUNDLE_PRUNE_SCHEMA, home, dryRun: !yes, keep, bundles };
}
