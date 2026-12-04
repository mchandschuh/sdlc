import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, readlink, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { BUNDLE_ID_PATTERN, BUNDLE_MANIFEST, makeWritable, resolveBundleHome } from './bundle-install.js';
import { registryPath, readRegistryFile } from './repository-registry.js';

/** `sdlc uninstall` (WI-0289): remove what sdlc put on the machine and nothing else. See README.md, section "Bundle install and list". */

const execFileAsync = promisify(execFile);

export const UNINSTALL_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-uninstall/v1';
const MANAGED_START = '# >>> sdlc managed hook >>>';
const MANAGED_END = '# <<< sdlc managed hook <<<';
const SHIM_HOOKS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'] as const;
/** The text that tells a managed block of a hook that calls the shim of the sdlc home from the dispatching and no-op blocks. */
const SHIM_CALL = '/bin/sdlc.mjs" hook';

export interface UninstalledHook {
  readonly path: string;
  /** `block-removed`: the lines of the shim block were removed; `file-removed`: nothing but the `#!/bin/sh` line was left, so the file was removed. */
  readonly result: 'block-removed' | 'file-removed';
}

export interface UninstallResult {
  readonly schema: typeof UNINSTALL_SCHEMA;
  readonly home: string;
  readonly purge: boolean;
  /** The `sdlc` links of PATH directories that were removed. */
  readonly pathLinks: readonly string[];
  readonly hooks: readonly UninstalledHook[];
  /** The registry file, when it existed and was removed. */
  readonly registry: readonly string[];
  /** The ids of the bundles removed by `purge`. */
  readonly bundles: readonly string[];
}

export interface UninstallOptions {
  readonly home?: string;
  /** The home directory that holds `.sdlc/registry.json`; defaults to os.homedir(). */
  readonly homeDirectory?: string;
  /** The PATH to scan; the PATH of the process when absent. */
  readonly path?: string;
  readonly purge?: boolean;
}

/** The environment of a Git command: no variable that would select another repository. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith('GIT_')) environment[name] = value;
  return { ...environment, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
}

async function git(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnvironment() })).stdout;
  } catch {
    return undefined;
  }
}

/**
 * Remove each `sdlc` entry of a directory of PATH that is a symbolic link whose target, resolved from the directory of the link,
 * lies inside the home. A regular file, a directory and a link elsewhere are never touched.
 */
async function removePathLinks(home: string, path: string): Promise<string[]> {
  const homes = new Set([resolve(home)]);
  await realpath(home).then((real) => homes.add(real), () => undefined);
  const inside = (target: string): boolean => [...homes].some((root) => target === root || target.startsWith(`${root}${sep}`));
  const removed: string[] = [];
  for (const directory of new Set(path.split(delimiter).filter((entry) => entry !== '' && isAbsolute(entry)))) {
    const link = join(directory, 'sdlc');
    const stat = await lstat(link).catch(() => undefined);
    if (stat === undefined || !stat.isSymbolicLink()) continue;
    const target = resolve(dirname(link), await readlink(link));
    if (!inside(target)) continue;
    await unlink(link);
    removed.push(link);
  }
  return removed;
}

/** The lines of `content` without each block from the start to the end marker that calls the shim; every other line stays. */
export function withoutShimBlocks(content: string): { readonly content: string; readonly removed: boolean } {
  const lines = content.split('\n');
  const kept: string[] = [];
  let removed = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim() === MANAGED_START) {
      const end = lines.findIndex((line, position) => position > index && line.trim() === MANAGED_END);
      if (end > index && lines.slice(index, end + 1).some((line) => line.includes(SHIM_CALL))) {
        removed = true;
        index = end;
        continue;
      }
    }
    kept.push(lines[index]!);
  }
  return { content: kept.join('\n'), removed };
}

/** Remove the shim blocks from the four hooks of the repository at `root`; a hooks directory that holds a tracked file is left alone. */
async function removeShimHooks(root: string): Promise<UninstalledHook[]> {
  const relative = (await git(root, ['rev-parse', '--git-path', 'hooks']))?.trim();
  if (relative === undefined || relative === '') return [];
  const directory = resolve(root, relative);
  const tracked = await git(root, ['ls-files', '-z', '--', directory]);
  if (tracked !== undefined && tracked.split('\0').some(Boolean)) return [];
  const changed: UninstalledHook[] = [];
  for (const name of SHIM_HOOKS) {
    const path = join(directory, name);
    let content: string;
    try {
      content = await readFile(path, 'utf8');
    } catch {
      continue;
    }
    const stripped = withoutShimBlocks(content);
    if (!stripped.removed) continue;
    if (stripped.content.trim() === '#!/bin/sh') {
      await rm(path);
      changed.push({ path, result: 'file-removed' });
    } else {
      await writeFile(path, stripped.content, 'utf8');
      changed.push({ path, result: 'block-removed' });
    }
  }
  return changed;
}

async function installedBundleIds(home: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(home, { withFileTypes: true });
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !BUNDLE_ID_PATTERN.test(entry.name)) continue;
    if (await lstat(join(home, entry.name, BUNDLE_MANIFEST)).then((manifest) => manifest.isFile(), () => false)) ids.push(entry.name);
  }
  return ids.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * Remove what sdlc put on the machine: each `sdlc` entry of a PATH directory that is a symbolic link into the home, the managed
 * hook blocks that call the shim from the hooks of every registered repository, and the registry; with `purge` also every installed
 * bundle. A registry that cannot be read ends the call before anything is removed. It never touches a user file, a binding, a
 * regular file at a PATH location, a hook line outside a shim block or any other file of a repository.
 */
export async function uninstall(options: UninstallOptions = {}): Promise<UninstallResult> {
  const home = options.home ?? resolveBundleHome();
  const registryOptions = options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory };
  const registry = await readRegistryFile(registryOptions);
  const roots = registry === undefined ? [] : [...new Set(Object.values(registry.repositories).flatMap((entry) => entry.roots))];

  const hooks: UninstalledHook[] = [];
  for (const root of roots) {
    if (!(await lstat(root).then((stat) => stat.isDirectory(), () => false))) continue;
    hooks.push(...(await removeShimHooks(root)));
  }
  const pathLinks = await removePathLinks(home, options.path ?? process.env.PATH ?? '');
  const registryFile = registryPath(registryOptions);
  const registryRemoved: string[] = [];
  if (registry !== undefined) {
    await rm(registryFile, { force: true });
    registryRemoved.push(registryFile);
  }
  const bundles: string[] = [];
  if (options.purge === true) {
    for (const id of await installedBundleIds(home)) {
      await makeWritable(join(home, id));
      await rm(join(home, id), { recursive: true, force: true });
      bundles.push(id);
    }
  }
  return { schema: UNINSTALL_SCHEMA, home, purge: options.purge === true, pathLinks, hooks, registry: registryRemoved, bundles };
}
