import { AsyncLocalStorage } from 'node:async_hooks';
import { stat } from 'node:fs/promises';
import { resolveSdlcConfig, type SdlcConfigResolutionOptions } from './configuration.js';
import { DiscoveryError } from './discovery.js';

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
 * Resolve a leading `--repository <name>` against the `repositories` registry of the sdlc configuration.
 * Returns undefined when the first argument is not `--repository`, so those arguments reach the command
 * runner unchanged. Throws a one-line DiscoveryError when no name follows the option, when the name is not
 * registered, or when its registered path is not a directory; no command has run at that point.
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
