import { commandContext, type SdlcCommandContext } from './configuration.js';
import { repositoryStartingDirectory } from './repository-selection.js';

/**
 * Resolve the repository whose contents repository-dependent commands operate on.
 * Keep this policy boundary separate from command handlers so root selection can
 * change without coupling every command to the current working directory.
 * Without an explicit root, the lookup starts from the repository a leading
 * `--repository <name>` selected (WI-0138), otherwise from the working directory.
 */
export async function resolveOperativeRoot(explicitRepositoryRoot?: string): Promise<string> {
  return (await commandContext(explicitRepositoryRoot ?? repositoryStartingDirectory())).repositoryRoot;
}

export async function resolveSchemaRoot(explicitRepositoryRoot?: string): Promise<string> {
  return (await commandContext(explicitRepositoryRoot ?? repositoryStartingDirectory())).schemaRegistryRoot;
}

export async function resolveCommandContext(explicitRepositoryRoot?: string): Promise<SdlcCommandContext> {
  return commandContext(explicitRepositoryRoot ?? repositoryStartingDirectory());
}