import { execFile } from 'node:child_process';
import { access, chmod, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyBundleDirectory, resolveBundleHome, BUNDLE_MANIFEST } from './bundle-install.js';
import { approveCheckout, checkoutProblem, mainCheckoutOf, readApprovals, resolveCheckoutDirectory } from './checkout-binding.js';
import { DiscoveryError } from './discovery.js';
import {
  BINDING_PATH,
  BINDING_SCHEMA,
  LEGACY_PIN_PATH,
  bindingFromManifest,
  bundleDirectory,
  generateRepositoryId,
  isBundleId,
  isCheckoutSdlc,
  parseBinding,
  readBinding,
  writeBinding,
  type BindingSource,
  type RepositoryBinding,
} from './repository-binding.js';
import { checkNoticePath, isNotice, NOTICE_MARKER, NOTICE_PATH, NOTICE_TEMPLATE_PATH, writeNotice } from './repository-notice.js';
import { repositoryIdentity } from './repository-identity.js';
import { REGISTRY_SCHEMA, readRegistryFile, registryPath } from './repository-registry.js';
import { validateAgainstSchema } from './work-item-validation.js';

const execFileAsync = promisify(execFile);

/** `sdlc bind`, `sdlc unbind` and the binding step of `scripts/install.mjs --bind` (WI-0287). See README.md, section "Installer". */

/** The schema of the source record `<home>/sources/<id>.json`, relative to the schema registry root. */
export const BUNDLE_SOURCE_SCHEMA_PATH = 'sdlc-bundle-source/v1/sdlc-bundle-source.schema.json';

/** The six entry scripts the legacy layout committed beside the pin. */
export const LEGACY_ENTRY_SCRIPTS = [
  'launch.mjs',
  'sdlc-status.mjs',
  'sdlc-dispatch-watch.mjs',
  'sdlc-dispatch-preview.mjs',
  'sdlc-orchestrator-state.mjs',
  'sdlc-run-usage.mjs',
] as const;

/** The paths of the legacy layout, which a binding commit removes where they are committed. */
export const LEGACY_PATHS: readonly string[] = [LEGACY_PIN_PATH, ...LEGACY_ENTRY_SCRIPTS.map((name) => `.sdlc/scripts/${name}`)];

/** The repository's init script (WI-0299): a byte copy of `scripts/init-template.mjs` of the sdlc installation that runs the bind. */
export const INIT_SCRIPT_PATH = 'scripts/init.mjs';
/** The template of the init script, relative to the sdlc root (a checkout or an installed bundle) that runs the command. */
export const INIT_TEMPLATE_PATH = 'scripts/init-template.mjs';
/** The one line that identifies an sdlc init script: a `scripts/init.mjs` without it is never replaced by a bind. */
export const INIT_MARKER = '// SDLC-REPOSITORY-INIT-SCRIPT v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.';

/** The repository's sourceable init script (WI-0331): a byte copy of `scripts/init-sh-template.sh`, committed beside `scripts/init.mjs`. */
export const INIT_SH_PATH = 'scripts/init.sh';
/** The template of `scripts/init.sh`, relative to the sdlc root that runs the command. */
export const INIT_SH_TEMPLATE_PATH = 'scripts/init-sh-template.sh';
/** The one line that identifies an sdlc `scripts/init.sh`: a file without it is never replaced by a bind. */
export const INIT_SH_MARKER = '# SDLC-REPOSITORY-INIT-SH v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.';

/** Every path an unbind commit may change. */
const CHANGED_PATHS: readonly string[] = [BINDING_PATH, ...LEGACY_PATHS];
/** Every path a bind commit may change: the binding, the legacy pin and entry scripts, the two init scripts and the notice. */
const BIND_PATHS: readonly string[] = [...CHANGED_PATHS, INIT_SCRIPT_PATH, INIT_SH_PATH, NOTICE_PATH];

const PRIMARY_BRANCHES = ['main', 'master'];

export interface BindOptions {
  /** The sdlc home; defaults to SDLC_HOME, otherwise `~/.sdlc`. */
  readonly home?: string;
  /** The home directory that holds `.sdlc/registry.json`; defaults to os.homedir(). */
  readonly homeDirectory?: string;
  readonly allowDowngrade?: boolean;
}

export interface BindResult {
  readonly status: 'committed' | 'unchanged';
  readonly id: string;
  readonly version: string;
  readonly repositoryId: string;
  /** The commit that holds the binding, when committed. */
  readonly commit?: string;
  /** Whether the binding that was replaced named a checkout (WI-0367). */
  readonly replacedCheckout?: boolean;
}

export interface BindCheckoutOptions extends Pick<BindOptions, 'home' | 'homeDirectory'> {
  /** The directory as the user gave it; undefined for the sdlc repository's binding to itself. */
  readonly checkoutDirectory?: string;
  /** Whether the binding is committed; otherwise it stays in the working tree. */
  readonly commit: boolean;
}

export interface BindCheckoutResult {
  /** `approved` when the working tree's binding already named the checkout, so only the approval was recorded. */
  readonly status: 'committed' | 'written' | 'approved';
  /** The resolved checkout directory. */
  readonly directory: string;
  /** The commit that holds the binding, when committed. */
  readonly commit?: string;
}

export interface UnbindResult {
  readonly status: 'committed' | 'unchanged';
  readonly commit?: string;
}

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const LOCATING_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
] as const;

function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of LOCATING_VARIABLES) delete environment[name];
  return environment;
}

async function git(root: string, args: readonly string[]): Promise<GitResult> {
  try {
    const result = await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnvironment(), maxBuffer: 64 * 1024 * 1024 });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: failed.stdout ?? '', stderr: failed.stderr ?? failed.message ?? '' };
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Compare two semantic versions by the rules of semver.org: the numbers, then a version without a prerelease is higher. */
export function compareVersions(left: string, right: string): number {
  const parse = (version: string): { numbers: number[]; pre: string[] } => {
    const dash = version.indexOf('-');
    const core = dash < 0 ? version : version.slice(0, dash);
    return { numbers: core.split('.').map((part) => Number.parseInt(part, 10)), pre: dash < 0 ? [] : version.slice(dash + 1).split('.') };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index];
    const y = b.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const numericX = /^[0-9]+$/u.test(x);
    const numericY = /^[0-9]+$/u.test(y);
    if (numericX && numericY) {
      const difference = Number.parseInt(x, 10) - Number.parseInt(y, 10);
      if (difference !== 0) return difference < 0 ? -1 : 1;
    } else if (numericX !== numericY) return numericX ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The fields of an installed bundle that a binding takes over, with where it was built from. */
export interface InstalledBundle {
  readonly id: string;
  readonly version: string;
  readonly hash: string;
  readonly lockfileSha256: string;
  readonly node: string;
  readonly source: BindingSource;
}

/**
 * Read the installed bundle `id` of `home`: the id is checked before a path is built, the bundle is verified against its own
 * manifest, and its source record `<home>/sources/<id>.json` must validate against sdlc-bundle-source/v1. Nothing is written.
 */
export async function readInstalledBundle(home: string, id: string): Promise<InstalledBundle> {
  if (!isBundleId(id)) throw new DiscoveryError(`${JSON.stringify(id)} is not a bundle id (<semVer>-<12 lowercase hex characters>, without "/" or ".."); list the installed bundles with: sdlc bundle list`);
  const directory = bundleDirectory(home, id);
  let text: string;
  try {
    text = await readFile(join(directory, BUNDLE_MANIFEST), 'utf8');
  } catch {
    throw new DiscoveryError(`bundle ${id} is not installed in ${home}; install it with scripts/install.mjs from a checkout of that version, or list the installed bundles with: sdlc bundle list`);
  }
  const verification = await verifyBundleDirectory(directory);
  if (verification.findings.length > 0) throw new DiscoveryError(`bundle ${id} in ${directory} is not intact: ${verification.findings[0]}; reinstall it with scripts/install.mjs`);
  const manifest = JSON.parse(text) as { id: string; version: string; hash: string; lockfileSha256: string; node: string };
  const sourcePath = join(home, 'sources', `${id}.json`);
  let sourceText: string;
  try {
    sourceText = await readFile(sourcePath, 'utf8');
  } catch {
    throw new DiscoveryError(`bundle ${id} has no source record ${sourcePath}, so a binding cannot say where it was built from; install it again with scripts/install.mjs from the sdlc checkout it was built from`);
  }
  let record: unknown;
  try {
    record = JSON.parse(sourceText);
  } catch {
    throw new DiscoveryError(`the source record ${sourcePath} is not valid JSON; install the bundle again with scripts/install.mjs`);
  }
  const findings = await validateAgainstSchema(BUNDLE_SOURCE_SCHEMA_PATH, record);
  if (findings.length > 0) throw new DiscoveryError(`the source record ${sourcePath} does not validate against sdlc-bundle-source/v1; install the bundle again with scripts/install.mjs`);
  const typed = record as { id: string; source: BindingSource };
  if (typed.id !== id) throw new DiscoveryError(`the source record ${sourcePath} names the bundle ${typed.id}, not ${id}; install the bundle again with scripts/install.mjs`);
  return { id: manifest.id, version: manifest.version, hash: manifest.hash, lockfileSha256: manifest.lockfileSha256, node: manifest.node, source: typed.source };
}

/** The root of the working tree that holds `directory`. */
async function workingTreeRoot(directory: string): Promise<string> {
  const result = await git(directory, ['rev-parse', '--show-toplevel']);
  const root = result.stdout.trim();
  if (!result.ok || root === '') throw new DiscoveryError(`${directory} is not inside a Git repository; run the command in the repository to bind`);
  return root;
}

async function committedBytes(root: string, path: string): Promise<string | undefined> {
  const result = await git(root, ['cat-file', 'blob', `HEAD:${path}`]);
  return result.ok ? result.stdout : undefined;
}

/** The mode Git records for `path` at HEAD (`100755`), undefined when HEAD does not hold it. */
async function committedMode(root: string, path: string): Promise<string | undefined> {
  const result = await git(root, ['ls-tree', 'HEAD', '--', path]);
  return result.ok && result.stdout.trim() !== '' ? result.stdout.split(/\s/u)[0] : undefined;
}

/** The sdlc root of the running code (a checkout or an installed bundle), two levels above `dist/core` and `src/core`. */
function sdlcRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** The template of the init script of the sdlc installation that runs the bind. */
async function readInitTemplate(): Promise<string> {
  let template: string;
  try {
    template = await readFile(join(sdlcRoot(), INIT_TEMPLATE_PATH), 'utf8');
  } catch {
    throw new DiscoveryError(`the template ${INIT_TEMPLATE_PATH} is missing from the sdlc installation that runs this command, so the init script cannot be committed`);
  }
  if (!template.split('\n').includes(INIT_MARKER)) throw new DiscoveryError(`the template ${INIT_TEMPLATE_PATH} of this sdlc installation lacks the marker line of an init script, so it cannot be committed`);
  return template;
}

/** Whether `text` is an sdlc init script: it holds the marker line. */
export function isInitScript(text: string): boolean {
  return text.split('\n').includes(INIT_MARKER);
}

/** The template of `scripts/init.sh` of the sdlc installation that runs the bind. */
async function readInitShTemplate(): Promise<string> {
  let template: string;
  try {
    template = await readFile(join(sdlcRoot(), INIT_SH_TEMPLATE_PATH), 'utf8');
  } catch {
    throw new DiscoveryError(`the template ${INIT_SH_TEMPLATE_PATH} is missing from the sdlc installation that runs this command, so ${INIT_SH_PATH} cannot be committed`);
  }
  if (!template.split('\n').includes(INIT_SH_MARKER)) throw new DiscoveryError(`the template ${INIT_SH_TEMPLATE_PATH} of this sdlc installation lacks the marker line of ${INIT_SH_PATH}, so it cannot be committed`);
  return template;
}

/** The notice template of the bundle in `directory`, or of the sdlc installation that runs the bind when that bundle predates the notice. */
async function readNoticeTemplate(directory: string): Promise<string> {
  for (const root of [directory, sdlcRoot()]) {
    const template = await readFile(join(root, NOTICE_TEMPLATE_PATH), 'utf8').catch(() => undefined);
    if (template === undefined) continue;
    if (!isNotice(template)) throw new DiscoveryError(`the template ${NOTICE_TEMPLATE_PATH} in ${root} lacks the marker line of ${NOTICE_PATH}, so it cannot be committed`);
    return template;
  }
  throw new DiscoveryError(`the template ${NOTICE_TEMPLATE_PATH} is missing from the sdlc installation that runs this command, so ${NOTICE_PATH} cannot be committed`);
}

/** The `name` of the package this bundle (or checkout) was built from. */
async function ownPackageName(): Promise<string | undefined> {
  try {
    const name = (JSON.parse(await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8')) as { name?: unknown }).name;
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the repository at `root` is the sdlc repository itself, which is never bound to a bundle: its committed package.json
 * has the name of this package and it commits files under schemas/, the test the pre-commit hook uses to tell the sdlc
 * repository from a consumer (a clone or a linked worktree alike).
 */
async function isSdlcRepository(root: string): Promise<boolean> {
  const own = await ownPackageName();
  if (own === undefined) return false;
  const committed = await committedBytes(root, 'package.json');
  if (committed === undefined) return false;
  let name: unknown;
  try {
    name = (JSON.parse(committed) as { name?: unknown }).name;
  } catch {
    return false;
  }
  if (name !== own) return false;
  const schemas = await git(root, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'schemas/']);
  return schemas.ok && schemas.stdout.trim() !== '';
}

/** The refusals that need only Git: the branch, a commit to build on, and no uncommitted change to a path the commit would change. Returns the root and the tip. */
async function checkRepository(directory: string, action: string, paths: readonly string[]): Promise<{ root: string; tip: string }> {
  const root = await workingTreeRoot(directory);
  const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch.ok) throw new DiscoveryError(`HEAD is detached; check out main or master to ${action} this repository`);
  const name = branch.stdout.trim();
  if (!PRIMARY_BRANCHES.includes(name)) throw new DiscoveryError(`the current branch is ${name}; a binding is committed only on main or master, so check one out to ${action} this repository`);
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok) throw new DiscoveryError(`the branch ${name} has no commit yet; commit once before you ${action} this repository`);
  const status = await git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', ...paths]);
  if (!status.ok) throw new DiscoveryError(`git status failed: ${oneLine(status.stderr)}`);
  const dirty: string[] = [];
  for (const path of status.stdout.split('\n').filter(Boolean).map((line) => line.slice(3))) {
    // An uncommitted sdlc notice (an install without --bind writes one) or a deleted one is no work to lose: the bind writes it again.
    if (path === NOTICE_PATH && isNotice(await readFile(join(root, NOTICE_PATH), 'utf8').catch(() => NOTICE_MARKER))) continue;
    dirty.push(path);
  }
  if (dirty.length > 0) throw new DiscoveryError(`uncommitted changes to ${dirty.join(', ')}; commit or discard them before you ${action} this repository`);
  return { root, tip: head.stdout.trim() };
}

/** Run `step`; when it fails, put back the notice the working tree held before, which the restore of a bind removes when HEAD lacks it. */
async function keepingNotice<T>(root: string, step: () => Promise<T>): Promise<T> {
  const before = await readFile(join(root, NOTICE_PATH)).catch(() => undefined);
  try {
    return await step();
  } catch (error) {
    if (before !== undefined) await writeFile(join(root, NOTICE_PATH), before);
    throw error;
  }
}

/** Put the paths of a commit that failed back as HEAD found them, and remove the directories this run created. */
async function restore(root: string, paths: readonly string[], created: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const path of paths) {
    const inHead = (await git(root, ['cat-file', '-e', `HEAD:${path}`])).ok;
    if (inHead) {
      const restored = await git(root, ['checkout', 'HEAD', '--', path]);
      if (!restored.ok) problems.push(`${path}: ${oneLine(restored.stderr)}`);
    } else {
      const unstaged = await git(root, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', path]);
      if (!unstaged.ok) problems.push(`${path}: ${oneLine(unstaged.stderr)}`);
      await rm(join(root, path), { force: true });
    }
  }
  for (const directory of [...created].reverse()) await rmdir(directory).catch(() => undefined);
  return problems;
}

/** Commit exactly `paths` (already staged or removed) with `message`; on a failure restore them and throw one line. Returns the commit. */
async function commitPaths(root: string, tip: string, paths: readonly string[], message: string, created: readonly string[]): Promise<string> {
  const committed = await git(root, ['commit', '--quiet', '--only', '-m', message, '--', ...paths]);
  let failure: string | undefined = committed.ok ? undefined : `git commit failed: ${oneLine(committed.stderr) || oneLine(committed.stdout) || 'no reason given'}`;
  if (failure === undefined) {
    const newTip = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
    const parent = (await git(root, ['rev-parse', 'HEAD^'])).stdout.trim();
    if (newTip !== tip && parent === tip) return newTip;
    failure = 'git commit did not create a commit on top of the previous tip';
  }
  const problems = await restore(root, paths, created);
  throw new DiscoveryError(`${failure}${problems.length === 0 ? '; the repository is as it was' : `; restoring ${problems.join('; ')} also failed`}`);
}

/** The registry document with `root` placed under `id` only, as a map from repository id to roots. */
function placeRoot(repositories: Map<string, string[]>, id: string, root: string): void {
  for (const [other, roots] of repositories) if (other !== id && roots.includes(root)) repositories.set(other, roots.filter((candidate) => candidate !== root));
  if (!repositories.has(id)) repositories.set(id, []);
  if (!repositories.get(id)!.includes(root)) repositories.get(id)!.push(root);
  for (const [other, roots] of [...repositories]) if (roots.length === 0) repositories.delete(other);
}

/** Register `root` under `id` in the registry of `homeDirectory`, writing only when the content changes. An invalid registry throws. */
export async function registerRoot(id: string, root: string, homeDirectory?: string): Promise<void> {
  const options = homeDirectory === undefined ? {} : { homeDirectory };
  const existing = await readRegistryFile(options);
  const repositories = new Map<string, string[]>();
  if (existing !== undefined) for (const [key, entry] of Object.entries(existing.repositories)) repositories.set(key, [...entry.roots]);
  const before = JSON.stringify([...repositories]);
  placeRoot(repositories, id, root);
  if (existing !== undefined && before === JSON.stringify([...repositories])) return;
  const path = registryPath(options);
  await mkdir(dirname(path), { recursive: true });
  const document = { schema: REGISTRY_SCHEMA, repositories: Object.fromEntries([...repositories].map(([key, roots]) => [key, { roots }])) };
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/**
 * Bind the repository that holds `directory` to the installed bundle `id`, as `install.mjs --bind` binds it: the binding takes
 * `sdlc` from the bundle's manifest and `source` from its source record, keeps the `repositoryId` of the binding it replaces (or
 * generates one), and one commit on main or master adds it, the init scripts and the notice and removes the legacy pin and entry scripts where they are committed.
 * A repository already bound to that bundle, with no legacy path committed and current init scripts and notice, gets no commit. Every refusal throws one line before
 * anything is written; a commit that fails restores the paths.
 */
export async function bindRepository(directory: string, id: string, options: BindOptions = {}): Promise<BindResult> {
  return keepingNotice(await workingTreeRoot(directory), () => bindToBundle(directory, id, options));
}

async function bindToBundle(directory: string, id: string, options: BindOptions): Promise<BindResult> {
  const home = options.home ?? resolveBundleHome();
  const bundle = await readInstalledBundle(home, id);
  const top = await workingTreeRoot(directory);
  if (await isSdlcRepository(top)) throw new DiscoveryError(`${top} is the sdlc repository itself, which is never bound to a bundle; run the command in the repository to bind`);
  const { root, tip } = await checkRepository(directory, 'bind', BIND_PATHS);
  const identity = await repositoryIdentity(root);
  await readRegistryFile(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory });
  const template = await readInitTemplate();
  const shTemplate = await readInitShTemplate();
  const noticeTemplate = await readNoticeTemplate(join(home, bundle.id));
  const committedInit = await committedBytes(root, INIT_SCRIPT_PATH);
  if (committedInit !== undefined && !isInitScript(committedInit)) {
    throw new DiscoveryError(`${INIT_SCRIPT_PATH} at HEAD of ${root} is not an sdlc init script (it lacks the marker line of the template ${INIT_TEMPLATE_PATH}), so a bind never replaces it; move or remove it, commit that, and bind again`);
  }
  const committedSh = await committedBytes(root, INIT_SH_PATH);
  if (committedSh !== undefined && !committedSh.split('\n').includes(INIT_SH_MARKER)) {
    throw new DiscoveryError(`${INIT_SH_PATH} at HEAD of ${root} is not an sdlc init script (it lacks the marker line of the template ${INIT_SH_TEMPLATE_PATH}), so a bind never replaces it; fix: move or remove it, commit that, and bind again`);
  }
  const committedNotice = await committedBytes(root, NOTICE_PATH);
  if (committedNotice !== undefined && !isNotice(committedNotice)) {
    throw new DiscoveryError(`${NOTICE_PATH} at HEAD of ${root} is not an sdlc notice (it lacks the marker line of the template ${NOTICE_TEMPLATE_PATH}), so a bind never replaces it; fix: move or remove it, commit that, and bind again`);
  }
  await checkNoticePath(root);

  const committed = await committedBytes(root, BINDING_PATH);
  const existing: RepositoryBinding | undefined = committed === undefined ? undefined : parseBinding(committed, `${BINDING_PATH} at HEAD of ${root}`);
  // WI-0367: a checkout binding has no version to compare; the bind replaces it.
  const bound = existing === undefined || isCheckoutSdlc(existing.sdlc) ? undefined : existing.sdlc;
  const replacedCheckout = existing !== undefined && bound === undefined;
  if (bound !== undefined && options.allowDowngrade !== true && compareVersions(bundle.version, bound.version) < 0) {
    throw new DiscoveryError(`sdlc ${bundle.version} is lower than the version ${bound.version} (bundle ${bound.id}) this repository is bound to; add --allow-downgrade to bind it anyway`);
  }
  const legacy = (await git(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...LEGACY_PATHS])).stdout.split('\0').filter(Boolean);
  const current = bound !== undefined && bound.id === bundle.id && bound.hash === bundle.hash;
  const mjsCurrent = committedInit === template && (await committedMode(root, INIT_SCRIPT_PATH)) === '100755';
  const shCurrent = committedSh === shTemplate && (await committedMode(root, INIT_SH_PATH)) === '100755';
  const initCurrent = mjsCurrent && shCurrent;
  const noticeCurrent = committedNotice === noticeTemplate;
  const repositoryId = existing?.repositoryId ?? generateRepositoryId();
  if (current && legacy.length === 0 && initCurrent && noticeCurrent) {
    if (await writeNotice(root, noticeTemplate)) await git(root, ['add', '--', NOTICE_PATH]);
    await registerRoot(repositoryId, identity.root, options.homeDirectory);
    return { status: 'unchanged', id: bundle.id, version: bundle.version, repositoryId };
  }

  const created: string[] = [];
  if (!(await pathExists(join(root, '.sdlc')))) created.push(join(root, '.sdlc'));
  if (!initCurrent && !(await pathExists(join(root, 'scripts')))) created.push(join(root, 'scripts'));
  const changed: string[] = [...legacy];
  try {
    if (!current) {
      await writeBinding(root, bindingFromManifest(bundle, { repositoryId, source: bundle.source }));
      const added = await git(root, ['add', '--', BINDING_PATH]);
      if (!added.ok) throw new DiscoveryError(`git add failed: ${oneLine(added.stderr)}`);
      changed.push(BINDING_PATH);
    }
    for (const [path, text, currentCopy] of [[INIT_SCRIPT_PATH, template, mjsCurrent], [INIT_SH_PATH, shTemplate, shCurrent]] as const) {
      if (currentCopy) continue;
      changed.push(path);
      await mkdir(join(root, 'scripts'), { recursive: true });
      await writeFile(join(root, path), text, 'utf8');
      await chmod(join(root, path), 0o755);
      const added = await git(root, ['add', '--chmod=+x', '--', path]);
      if (!added.ok) throw new DiscoveryError(`git add failed: ${oneLine(added.stderr)}`);
    }
    if (!noticeCurrent) {
      changed.push(NOTICE_PATH);
      await writeFile(join(root, NOTICE_PATH), noticeTemplate, 'utf8');
      const added = await git(root, ['add', '--', NOTICE_PATH]);
      if (!added.ok) throw new DiscoveryError(`git add failed: ${oneLine(added.stderr)}`);
    }
    if (legacy.length > 0) {
      const removed = await git(root, ['rm', '--quiet', '--', ...legacy]);
      if (!removed.ok) throw new DiscoveryError(`git rm failed: ${oneLine(removed.stderr)}`);
    }
  } catch (error) {
    await restore(root, changed, created);
    throw error;
  }
  const parts: string[] = [];
  if (!current) parts.push(`${BINDING_PATH} names the bundle ${bundle.id}`);
  if (!mjsCurrent) parts.push(`${INIT_SCRIPT_PATH} is the repository's init script (a copy of ${INIT_TEMPLATE_PATH} of that bundle)`);
  if (!shCurrent) parts.push(`${INIT_SH_PATH} is the repository's sourceable init script (a copy of ${INIT_SH_TEMPLATE_PATH} of that bundle)`);
  if (!noticeCurrent) parts.push(`${NOTICE_PATH} states the terms of the files sdlc writes (a copy of ${NOTICE_TEMPLATE_PATH} of that bundle)`);
  if (legacy.length > 0) parts.push('the legacy version pin and entry scripts are removed');
  const refreshed = initCurrent && !noticeCurrent
    ? `${committedNotice === undefined ? 'add' : 'update'} the sdlc notice`
    : `${committedInit === undefined && committedSh === undefined ? 'add' : 'update'} the repository init scripts${noticeCurrent ? '' : ' and the sdlc notice'}`;
  const subject = current ? `chore(sdlc): ${refreshed} for sdlc ${bundle.version}` : `chore(sdlc): bind this repository to sdlc ${bundle.version}`;
  const message = `${subject}\n\nWritten by sdlc bind (or scripts/install.mjs --bind): ${parts.join('; ')}.\n`;
  const commit = await commitPaths(root, tip, changed, message, created);
  await registerRoot(repositoryId, identity.root, options.homeDirectory);
  return { status: 'committed', id: bundle.id, version: bundle.version, repositoryId, commit, ...(replacedCheckout ? { replacedCheckout } : {}) };
}

/**
 * Bind the repository that holds `directory` to a local sdlc checkout (WI-0367) and approve that checkout for it on this machine.
 * The working tree's binding that already names the checkout is only approved, on any branch. Otherwise the binding is written,
 * keeping the `repositoryId` of the binding it replaces (the id of the repository's identity without one), and, unless `commit`
 * is false, committed alone on main or master with the refusals of a bind. Every refusal throws one line before anything is written.
 */
export async function bindCheckout(directory: string, options: BindCheckoutOptions): Promise<BindCheckoutResult> {
  return keepingNotice(await workingTreeRoot(directory), () => bindToCheckout(directory, options));
}

async function bindToCheckout(directory: string, options: BindCheckoutOptions): Promise<BindCheckoutResult> {
  const home = options.home ?? resolveBundleHome();
  const asGiven = options.checkoutDirectory;
  const top = await workingTreeRoot(directory);
  const repository = mainCheckoutOf(top);
  if (asGiven === undefined && !(await isSdlcRepository(repository))) {
    throw new DiscoveryError(`${repository} is not the sdlc repository, so it cannot be bound to itself; name the checkout: sdlc bind --checkout <directory>`);
  }
  const checkout = resolveCheckoutDirectory(asGiven, repository);
  const problem = checkoutProblem(checkout, asGiven === undefined);
  if (problem !== undefined) throw new DiscoveryError(problem);
  await readApprovals(home);
  const reading = await readBinding(top);
  const existing = reading.status === 'bound' ? reading.binding : undefined;
  if (existing !== undefined && isCheckoutSdlc(existing.sdlc) && resolveCheckoutDirectory(existing.sdlc.directory, repository) === checkout) {
    await approveCheckout(home, repository, checkout);
    return { status: 'approved', directory: checkout };
  }

  const tip = options.commit ? (await checkRepository(directory, 'bind', [BINDING_PATH, NOTICE_PATH])).tip : undefined;
  // The sdlc repository itself needs no notice: it holds the license.
  const notice = await isSdlcRepository(repository) ? undefined : await readNoticeTemplate(checkout);
  const committedNotice = notice === undefined ? undefined : await committedBytes(top, NOTICE_PATH);
  if (committedNotice !== undefined && !isNotice(committedNotice)) throw new DiscoveryError(`${NOTICE_PATH} at HEAD of ${top} is not an sdlc notice, so a bind never replaces it; fix: move or remove it, commit that, and bind again`);
  if (notice !== undefined) await checkNoticePath(top);
  const paths = notice === undefined || committedNotice === notice ? [BINDING_PATH] : [BINDING_PATH, NOTICE_PATH];
  await readRegistryFile(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory });
  const identity = await repositoryIdentity(top);
  const binding: RepositoryBinding = {
    schema: BINDING_SCHEMA,
    repositoryId: existing?.repositoryId ?? identity.id,
    sdlc: { kind: 'checkout', ...(asGiven === undefined ? {} : { directory: asGiven }) },
  };
  let commit: string | undefined;
  if (tip === undefined) {
    await writeBinding(top, binding);
    if (notice !== undefined) await writeNotice(top, notice);
  }
  else {
    const created = (await pathExists(join(top, '.sdlc'))) ? [] : [join(top, '.sdlc')];
    const message = `chore(sdlc): bind this repository to a local sdlc checkout\n\nWritten by sdlc bind --checkout: ${BINDING_PATH} names ${asGiven === undefined ? 'the repository itself' : `the checkout ${asGiven}`}${paths.length === 1 ? '' : `; ${NOTICE_PATH} states the terms of the files sdlc writes`}.\n`;
    // The commit runs the repository's hooks, and they run the checkout the written binding names: approve it before, and take
    // the approval back when the commit is not made.
    const revoke = await approveCheckout(home, repository, checkout);
    try {
      try {
        await writeBinding(top, binding);
        if (notice !== undefined) await writeNotice(top, notice);
        const added = await git(top, ['add', '--', ...paths]);
        if (!added.ok) throw new DiscoveryError(`git add failed: ${oneLine(added.stderr)}`);
      } catch (error) {
        await restore(top, paths, created);
        throw error;
      }
      commit = await commitPaths(top, tip, paths, message, created);
    } catch (error) {
      await revoke?.();
      throw error;
    }
  }
  await approveCheckout(home, repository, checkout);
  await registerRoot(binding.repositoryId, identity.root, options.homeDirectory);
  return commit === undefined ? { status: 'written', directory: checkout } : { status: 'committed', directory: checkout, commit };
}

/**
 * Remove `.sdlc/binding.json` of the repository that holds `directory` in one commit on main or master. Nothing committed to
 * remove is `unchanged`. The registry then lists the repository under the identity it has without a binding.
 */
export async function unbindRepository(directory: string, options: BindOptions = {}): Promise<UnbindResult> {
  const { root, tip } = await checkRepository(directory, 'unbind', CHANGED_PATHS);
  if ((await committedBytes(root, BINDING_PATH)) === undefined) return { status: 'unchanged' };
  await readRegistryFile(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory });
  const removed = await git(root, ['rm', '--quiet', '--', BINDING_PATH]);
  if (!removed.ok) throw new DiscoveryError(`git rm failed: ${oneLine(removed.stderr)}`);
  const commit = await commitPaths(root, tip, [BINDING_PATH], `chore(sdlc): unbind this repository from sdlc\n\nWritten by sdlc unbind: ${BINDING_PATH} is removed.\n`, []);
  const identity = await repositoryIdentity(root);
  await registerRoot(identity.id, identity.root, options.homeDirectory);
  return { status: 'committed', commit };
}

/** The home directory used for the registry when the caller gives none. */
export function defaultHomeDirectory(): string {
  return resolve(homedir());
}
