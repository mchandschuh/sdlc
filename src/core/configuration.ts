import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscoveryError } from './discovery.js';
import { repositoryIdentity } from './repository-identity.js';
import { resolveRepositoryRoot } from './repository-root.js';

/** The schema identifier of the configuration files that earlier builds and the pre-commit hook write (config/v1). */
export const SDLC_CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';
/** The schema identifier of the configuration of every layer (sdlc-config/v2). */
export const SDLC_CONFIG_SCHEMA_V2 = 'https://schemas.handschuh.dev/sdlc/config/v2';

/** The keys the CLI reads from the resolved configuration; every other key belongs to the orchestrator. */
export interface SdlcConfig {
  /** Deprecated legacy field; retained for config compatibility but never selected. */
  readonly repositoryRoot?: string;
  readonly schemaRegistryRoot?: string;
  /** WI-0138: registered repositories, name to absolute root; `sdlc --repository <name>` selects one. */
  readonly repositories?: Readonly<Record<string, string>>;
}

export interface SdlcCommandContext {
  readonly repositoryRoot: string;
  readonly schemaRegistryRoot: string;
  readonly config?: SdlcConfig;
  readonly configSource?: string;
  readonly configSourcePath?: string;
}

export interface SdlcConfigResolutionOptions {
  /** The sdlc root (the checkout or bundle this build belongs to): its config/defaults.json is the lowest layer. */
  readonly applicationSourceDirectory?: string;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface SdlcConfigResolution {
  readonly config?: SdlcConfig;
  /** The highest layer, other than the shipped defaults, that exists (`user`, `user-repository`, `environment`). */
  readonly source?: string;
  readonly sourcePath?: string;
}

/** The name of a configuration layer: where a value of the resolved configuration comes from. */
export type ConfigLayerName = 'defaults' | 'user' | 'user-repository' | 'repository' | 'environment' | 'flags';

export interface ConfigLayer {
  readonly layer: ConfigLayerName;
  readonly location: string | null;
  readonly present: boolean;
}

/** What the one resolution function of .claude/scripts/sdlc-configuration.mjs returns. */
export interface ConfigurationReport {
  readonly config?: Readonly<Record<string, unknown>>;
  readonly layers: readonly ConfigLayer[];
  readonly origins?: Readonly<Record<string, ConfigLayerName>>;
  readonly problems: readonly string[];
  readonly file?: string;
}

interface ConfigurationModule {
  resolveConfiguration(options: Record<string, unknown>): ConfigurationReport;
  sdlcHome(environment: Readonly<Record<string, string | undefined>>, homeDirectory: string): string;
}

/** The one resolution of the sdlc configuration, loaded on first use from the sdlc root this module belongs to (src/core/ or dist/core/). */
let configurationModule: ConfigurationModule | undefined;
function configuration(): ConfigurationModule {
  configurationModule ??= createRequire(import.meta.url)('../../.claude/scripts/sdlc-configuration.mjs') as ConfigurationModule;
  return configurationModule;
}

const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function existingDirectory(value: unknown, label: string): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.startsWith('/')) throw new DiscoveryError(`${label} must be an absolute path.`);
  const path = resolve(value);
  try {
    if (!(await stat(path)).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new DiscoveryError(`${label} does not exist or is not a directory: ${path}`);
  }
  return path;
}

/** The sdlc home of the options: `SDLC_HOME` when it is set and not empty, otherwise `<home directory>/.sdlc`. */
function homeOf(options: SdlcConfigResolutionOptions): string {
  const homeDirectory = options.homeDirectory ?? homedir();
  return configuration().sdlcHome(options.environment ?? process.env, isAbsolute(homeDirectory) ? homeDirectory : homedir());
}

function baseOptions(options: SdlcConfigResolutionOptions): Record<string, unknown> {
  return {
    sdlcRoot: options.applicationSourceDirectory ?? packageRoot,
    environment: options.environment ?? process.env,
    homeDirectory: options.homeDirectory,
  };
}

/**
 * The effective configuration of the repository at `repository` with every layer but the launch options, as the
 * `sdlc config show` command and the launcher report it: the shipped defaults, the user file, the per-user
 * repository file, the committed `.sdlc/config.json` of the primary branch and the SDLC_CONFIG layer. The
 * repository identity (the name of the per-user repository directory) is the one of src/core/repository-identity.ts;
 * a problem with a layer is in `problems`, and nothing is thrown or written. `sdlcSourceRepository` is checked
 * (null or an absolute path); the commands the Git hooks run do not check it.
 */
export async function resolveRepositoryConfiguration(repository: string | undefined, options: SdlcConfigResolutionOptions = {}): Promise<ConfigurationReport> {
  let identity: { id: string; slug: string } | undefined;
  let failure: string | undefined;
  if (repository !== undefined) {
    try {
      const found = await repositoryIdentity(repository);
      identity = { id: found.id, slug: found.slug };
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
  }
  return configuration().resolveConfiguration({
    ...baseOptions(options),
    repository,
    committed: true,
    locations: true,
    // `sdlcSourceRepository` is checked here and where it is used, not by the commands the Git hooks run (WI-0286).
    sourceRepository: true,
    identity: () => {
      if (identity === undefined) throw new Error(failure ?? 'no repository');
      return identity;
    },
  });
}

/** The keys of the resolved configuration the CLI reads. */
function cliKeys(config: Readonly<Record<string, unknown>>): SdlcConfig {
  const result: { repositoryRoot?: string; schemaRegistryRoot?: string; repositories?: Readonly<Record<string, string>> } = {};
  if (typeof config.repositoryRoot === 'string') result.repositoryRoot = config.repositoryRoot;
  if (typeof config.schemaRegistryRoot === 'string') result.schemaRegistryRoot = config.schemaRegistryRoot;
  const repositories = objectValue(config.repositories);
  if (repositories) result.repositories = repositories as Readonly<Record<string, string>>;
  return result;
}

function resolution(report: ConfigurationReport): SdlcConfigResolution {
  if (!report.config) throw new DiscoveryError(report.problems.join('; ') || 'Unable to resolve sdlc configuration.');
  const last = [...report.layers].reverse().find((layer) => layer.layer !== 'defaults' && layer.present);
  return {
    config: cliKeys(report.config),
    ...(last ? { source: last.layer, ...(last.location ? { sourcePath: last.location } : {}) } : {}),
  };
}

/**
 * The configuration the CLI reads without a repository: the shipped defaults, the user file and the SDLC_CONFIG layer.
 * A problem with a layer is a DiscoveryError naming its file.
 */
export async function resolveSdlcConfig(options: SdlcConfigResolutionOptions = {}): Promise<SdlcConfigResolution> {
  if (options.homeDirectory !== undefined && !isAbsolute(options.homeDirectory)) throw new DiscoveryError('homeDirectory must be an absolute path.');
  return resolution(configuration().resolveConfiguration(baseOptions(options)));
}

export async function commandContext(explicitRepositoryRoot?: string, options: SdlcConfigResolutionOptions = {}): Promise<SdlcCommandContext> {
  if (options.homeDirectory !== undefined && !isAbsolute(options.homeDirectory)) throw new DiscoveryError('homeDirectory must be an absolute path.');
  let repositoryRoot: string | undefined;
  let failure: unknown;
  try {
    repositoryRoot = (await resolveRepositoryRoot({ startingPath: explicitRepositoryRoot ?? process.cwd() })).repositoryRoot;
  } catch (error) {
    failure = error;
  }
  // The committed .sdlc/config.json holds no key the CLI reads, so only `sdlc config show` reads it: a broken team
  // file never stops the commands the Git hooks run. The per-user repository file is looked for only when the sdlc
  // home has a repositories directory, and a repository whose identity cannot be found has none.
  const perUserDirectory = join(homeOf(options), 'repositories');
  let identity: { id: string; slug: string } | undefined;
  if (repositoryRoot !== undefined && existsSync(perUserDirectory)) {
    try {
      const found = await repositoryIdentity(repositoryRoot);
      identity = { id: found.id, slug: found.slug };
    } catch {
      identity = undefined;
    }
  }
  const selected = identity === undefined
    ? await resolveSdlcConfig(options)
    : resolution(configuration().resolveConfiguration({ ...baseOptions(options), repository: repositoryRoot, committed: false, identity: () => identity }));
  if (repositoryRoot === undefined) throw failure;
  const schemaRegistryRoot = await existingDirectory(selected.config?.schemaRegistryRoot, 'schemaRegistryRoot') ?? packageRoot;
  const schemas = resolve(schemaRegistryRoot, 'schemas');
  if (!(await stat(schemas).catch(() => undefined))?.isDirectory()) throw new DiscoveryError(`Schema registry does not contain schemas/: ${schemas}`);
  return { repositoryRoot, schemaRegistryRoot, config: selected.config, configSource: selected.source, configSourcePath: selected.sourcePath };
}
