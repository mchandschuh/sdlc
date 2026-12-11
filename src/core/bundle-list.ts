import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BUNDLE_ID_PATTERN, BUNDLE_MANIFEST, resolveBundleHome } from './bundle-install.js';
import { resolveSdlcConfig } from './configuration.js';

/** `sdlc bundle list` (WI-0280): the bundles installed in the home, with their sizes and the registered repositories that reference them. */

const execFileAsync = promisify(execFile);

export const BUNDLE_LIST_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-bundle-list/v1';
/** The file in which a repository pins the version of the sdlc bundle it uses. */
export const VERSION_PIN_PATH = '.sdlc/version.json';

export interface ListedBundle {
  readonly id: string;
  readonly version: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly referencedBy: readonly string[];
}

export interface BundleListResult {
  readonly schema: typeof BUNDLE_LIST_SCHEMA;
  readonly home: string;
  readonly bundles: readonly ListedBundle[];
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

/** The `version` of `.sdlc/version.json` in the committed tree of the primary branch of a repository, or undefined when it cannot be read. */
export async function readPinnedVersion(root: string): Promise<string | undefined> {
  for (const branch of ['master', 'main']) {
    if (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) === undefined) continue;
    const text = await git(root, ['cat-file', 'blob', `refs/heads/${branch}:${VERSION_PIN_PATH}`]);
    if (text === undefined) return undefined;
    try {
      const pin: unknown = JSON.parse(text);
      const version = typeof pin === 'object' && pin !== null && !Array.isArray(pin) ? (pin as { version?: unknown }).version : undefined;
      return typeof version === 'string' ? version : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The sum of the sizes of the regular files below `directory`; symbolic links are not followed and count as no file. */
async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) total += await directorySize(path);
    else if (entry.isFile()) total += (await lstat(path)).size;
  }
  return total;
}

async function manifestVersion(directory: string, fallback: string): Promise<string> {
  try {
    const version = (JSON.parse(await readFile(join(directory, BUNDLE_MANIFEST), 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' ? version : fallback;
  } catch {
    return fallback;
  }
}

/** The directories of `home` that are installed bundles, in ascending order of id; an absent home lists nothing. */
export async function listBundles(options: { readonly home?: string } = {}): Promise<BundleListResult> {
  const home = options.home ?? resolveBundleHome();
  // The configuration is read first, so that one that cannot be read ends the command whether or not a bundle is installed.
  const repositories = (await resolveSdlcConfig()).config?.repositories ?? {};
  let names: string[];
  try {
    names = (await readdir(home, { withFileTypes: true })).filter((entry) => entry.isDirectory() && BUNDLE_ID_PATTERN.test(entry.name)).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return { schema: BUNDLE_LIST_SCHEMA, home, bundles: [] };
    throw error;
  }
  const installed: { id: string; version: string; path: string }[] = [];
  for (const id of names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    const path = join(home, id);
    if (!(await lstat(join(path, BUNDLE_MANIFEST)).then((stat) => stat.isFile(), () => false))) continue;
    installed.push({ id, version: await manifestVersion(path, BUNDLE_ID_PATTERN.exec(id)![1]!), path });
  }
  if (installed.length === 0) return { schema: BUNDLE_LIST_SCHEMA, home, bundles: [] };

  // Each registered repository is read once: its pinned version, from the committed tree of its primary branch.
  const pinned = new Map<string, string>();
  for (const [name, root] of Object.entries(repositories)) {
    const version = await readPinnedVersion(root);
    if (version !== undefined) pinned.set(name, version);
  }
  const bundles: ListedBundle[] = [];
  for (const { id, version, path } of installed) {
    const referencedBy = [...pinned].filter(([, pin]) => pin === version).map(([name]) => name).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    bundles.push({ id, version, path, sizeBytes: await directorySize(path), referencedBy });
  }
  return { schema: BUNDLE_LIST_SCHEMA, home, bundles };
}
