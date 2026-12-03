import { AsyncLocalStorage } from 'node:async_hooks';
import { stat } from 'node:fs/promises';
import { resolveSdlcConfig, type SdlcConfigResolutionOptions } from './configuration.js';
import { DiscoveryError } from './discovery.js';
import { matchRegisteredRoots, readRegistryFile, registeredRoots, registryPath } from './repository-registry.js';

/** WI-0138: the option that selects a registered repository; it is a selection only as the first argument. */
export const REPOSITORY_OPTION = '--repository';

export interface RepositorySelection {
  /** The registered name given after `--repository`. */
  readonly name: string;
  /** The registered absolute path; repository lookups start here instead of the working directory. */
  readonly root: string;
  /** The arguments after `--repository <name>`, for the command runner. */
  readonly args: readonly string[];
}

const selectedRoot = new AsyncLocalStorage<string>();

/**
 * The directory every repository lookup that would start from the working directory starts from: the root
 * of the repository `--repository` selected for the running command, otherwise the working directory. The
 * process working directory itself never changes, so path-valued arguments keep resolving against the caller's.
 */
export function repositoryStartingDirectory(): string {
  return selectedRoot.getStore() ?? process.cwd();
}

/** Run `callback` with `root` as the starting directory of repository lookups. */
export function runInSelectedRepository<T>(root: string, callback: () => T): T {
  return selectedRoot.run(root, callback);
}

/**
 * Resolve a leading `--repository <name>`. When `~/.sdlc/registry.json` exists it is the only source: the name is
 * a repository id or the directory name of a registered root, and a name that matches more than one root is
 * reported as ambiguous. While the registry file does not exist, the name is a name of the `repositories` map of the
 * sdlc configuration, as before. Returns undefined when the first argument is not `--repository`, so those
 * arguments reach the command runner unchanged. Throws a one-line DiscoveryError when no name follows the option,
 * when the name is not registered or is ambiguous, or when its registered path is not a directory; no command has
 * run at that point.
 */
export async function selectRepository(
  args: readonly string[],
  options: SdlcConfigResolutionOptions = {},
): Promise<RepositorySelection | undefined> {
  if (args[0] !== REPOSITORY_OPTION) return undefined;
  const name = args[1];
  if (name === undefined || name.length === 0) {
    throw new DiscoveryError(`${REPOSITORY_OPTION} requires the name of a repository registered in the repositories of ~/.sdlc/config.json.`);
  }
  const registry = await readRegistryFile(options);
  if (registry !== undefined) return selectFromRegistry(name, args, registeredRoots(registry), registryPath(options));
  const resolution = await resolveSdlcConfig(options);
  const repositories = resolution.config?.repositories ?? {};
  if (!Object.hasOwn(repositories, name)) {
    const source = resolution.sourcePath ?? '~/.sdlc/config.json';
    throw new DiscoveryError(`${REPOSITORY_OPTION}: repository ${JSON.stringify(name)} is not registered in the repositories of ${source}; run scripts/install.mjs in that repository to register it.`);
  }
  const root = repositories[name]!;
  if ((await stat(root).catch(() => undefined))?.isDirectory() !== true) {
    throw new DiscoveryError(`${REPOSITORY_OPTION}: repository ${JSON.stringify(name)} is registered to a path that is not a directory: ${root}`);
  }
  return { name, root, args: args.slice(2) };
}

async function selectFromRegistry(
  name: string,
  args: readonly string[],
  roots: ReturnType<typeof registeredRoots>,
  path: string,
): Promise<RepositorySelection> {
  const matches = matchRegisteredRoots(roots, name);
  if (matches.length === 0) {
    throw new DiscoveryError(`${REPOSITORY_OPTION}: repository ${JSON.stringify(name)} is not registered in ${path}; run scripts/install.mjs in that repository to register it.`);
  }
  if (matches.length > 1) {
    const candidates = matches.map((match) => `${match.id} ${match.root}`).join(', ');
    const advice = matches.every((match) => match.id === name)
      ? 'a repository with several clones cannot be selected by its id; run the command in the directory of one of them'
      : 'name the repository by its id or run the command in its directory';
    throw new DiscoveryError(`${REPOSITORY_OPTION}: repository ${JSON.stringify(name)} is ambiguous, it matches ${matches.length} registered roots: ${candidates}; ${advice}.`);
  }
  const root = matches[0]!.root;
  if ((await stat(root).catch(() => undefined))?.isDirectory() !== true) {
    throw new DiscoveryError(`${REPOSITORY_OPTION}: repository ${JSON.stringify(name)} is registered to a path that is not a directory: ${root}`);
  }
  return { name, root, args: args.slice(2) };
}
