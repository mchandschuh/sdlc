import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { resolveSdlcConfig, type SdlcConfigResolutionOptions } from './configuration.js';
import { DiscoveryError } from './discovery.js';
import { repositoryIdentity } from './repository-identity.js';

/** WI-0281: the schema identifier of `~/.sdlc/registry.json`. */
export const REGISTRY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/registry/v1';

/** One registered repository: its clone roots, in the order they were registered. */
export interface RegisteredRepository {
  readonly roots: readonly string[];
}

/** The content of `~/.sdlc/registry.json` (schema sdlc-registry/v1). */
export interface RepositoryRegistryDocument {
  readonly schema: typeof REGISTRY_SCHEMA;
  readonly repositories: Readonly<Record<string, RegisteredRepository>>;
}

/** One registered root with the repository id it is registered under and its display slug (the directory name of the root). */
export interface RegisteredRoot {
  readonly id: string;
  readonly slug: string;
  readonly root: string;
}

/**
 * Where the registered repositories come from: the registry file when it exists (the only source then), the
 * `repositories` map of the sdlc configuration, read unchanged, while it does not, and nothing otherwise.
 */
export type RegistrySource =
  | { readonly kind: 'registry'; readonly path: string; readonly roots: readonly RegisteredRoot[] }
  | { readonly kind: 'legacy'; readonly path: string; readonly map: Readonly<Record<string, string>> }
  | { readonly kind: 'none'; readonly path: string };

export interface RegistryOptions {
  /** Testable home directory; defaults to the one configuration resolution uses, os.homedir(). */
  readonly homeDirectory?: string;
}

const REPOSITORY_ID = /^[0-9a-f]{32}$/u;

/** The registry file of a home directory: `<home>/.sdlc/registry.json`. */
export function registryPath(options: RegistryOptions = {}): string {
  return join(options.homeDirectory ?? homedir(), '.sdlc', 'registry.json');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validRoot(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && value.length > 1 && !value.split('/').includes('..');
}

/** The rules of the sdlc-registry/v1 schema, in code. One finding per violation. */
export function registryFindings(value: unknown): string[] {
  if (!isObject(value)) return ['the registry must be a JSON object'];
  const findings: string[] = [];
  for (const name of Object.keys(value)) if (name !== 'schema' && name !== 'repositories') findings.push(`${name} is not a property of the registry`);
  if (value.schema !== REGISTRY_SCHEMA) findings.push(`schema must be ${REGISTRY_SCHEMA}`);
  const repositories = value.repositories;
  if (!isObject(repositories)) {
    findings.push('repositories must be an object');
    return findings;
  }
  for (const [id, entry] of Object.entries(repositories)) {
    if (!REPOSITORY_ID.test(id)) findings.push(`repositories key ${JSON.stringify(id)} is not 32 lowercase hex characters`);
    if (!isObject(entry)) {
      findings.push(`repositories.${id} must be an object`);
      continue;
    }
    for (const name of Object.keys(entry)) if (name !== 'roots') findings.push(`repositories.${id}.${name} is not a property of a registered repository`);
    const roots = entry.roots;
    if (!Array.isArray(roots) || roots.length === 0) {
      findings.push(`repositories.${id}.roots must be a non-empty array`);
      continue;
    }
    roots.forEach((root: unknown, index) => {
      if (!validRoot(root)) findings.push(`repositories.${id}.roots[${index}] must be an absolute path without a ".." segment`);
    });
    if (new Set(roots).size !== roots.length) findings.push(`repositories.${id}.roots must not repeat a root`);
  }
  return findings;
}

/** Parse the text of a registry file. Throws a one-line DiscoveryError naming `path` when it is not valid JSON or not a valid registry. */
export function parseRegistry(text: string, path: string): RepositoryRegistryDocument {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DiscoveryError(`${path} does not contain valid JSON; fix or remove it.`);
  }
  const findings = registryFindings(value);
  if (findings.length > 0) throw new DiscoveryError(`${path} is not a valid ${REGISTRY_SCHEMA} registry: ${findings.join('; ')}.`);
  return value as RepositoryRegistryDocument;
}

/** The registered roots of a registry document, repository by repository in registry order, each repository's roots in their order. */
export function registeredRoots(document: RepositoryRegistryDocument): RegisteredRoot[] {
  return Object.entries(document.repositories).flatMap(([id, entry]) => entry.roots.map((root) => ({ id, slug: basename(root), root })));
}

/** Read and validate the registry file; undefined when it does not exist. */
export async function readRegistryFile(options: RegistryOptions = {}): Promise<RepositoryRegistryDocument | undefined> {
  const path = registryPath(options);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new DiscoveryError(`Cannot read ${path}: ${(error as Error).message}`);
  }
  return parseRegistry(text, path);
}

/**
 * Where the registered repositories come from. The registry file is the only source when it exists; an invalid
 * one is an error naming it. While it does not exist, the configuration's `repositories` map is the legacy source
 * (`legacy`, read as it always was and never written), and without a map there is nothing (`none`).
 */
export async function registrySource(options: SdlcConfigResolutionOptions = {}): Promise<RegistrySource> {
  const path = registryPath(options);
  const document = await readRegistryFile(options);
  if (document !== undefined) return { kind: 'registry', path, roots: registeredRoots(document) };
  const map = (await resolveSdlcConfig(options)).config?.repositories;
  return map !== undefined && Object.keys(map).length > 0 ? { kind: 'legacy', path, map } : { kind: 'none', path };
}

/**
 * The registered checkouts the dependency resolution reads, as the `Record` that ForeignWorkItemReader takes, in
 * registration order: the registry's roots, each keyed by its own path (two clones with one directory name stay two
 * entries), when the registry file exists, and `legacyMap`, the configuration's `repositories` map, unchanged
 * while it does not. Nothing is written.
 */
export async function registeredRepositories(
  legacyMap: Readonly<Record<string, string>> | undefined,
  options: RegistryOptions = {},
): Promise<Readonly<Record<string, string>> | undefined> {
  const document = await readRegistryFile(options);
  if (document === undefined) return legacyMap;
  return Object.fromEntries(registeredRoots(document).map(({ root }) => [root, root]));
}

/** One listed root: the registered root with its id and slug, and its position in the registry's order. */
export interface ListedRepository extends RegisteredRoot {
  readonly order: number;
}

/** The listing `repository list` prints: every registered root ordered by directory name, then id, then the registry's order of the roots. */
export interface RepositoryListing {
  /** The registry file, whether or not it exists. */
  readonly path: string;
  /** True when the registry file does not exist and the listing came from the configuration's map. */
  readonly legacy: boolean;
  readonly repositories: readonly RegisteredRoot[];
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export async function listRepositories(options: SdlcConfigResolutionOptions = {}): Promise<RepositoryListing> {
  const source = await registrySource(options);
  let entries: ListedRepository[];
  if (source.kind === 'registry') {
    entries = source.roots.map((root, order) => ({ ...root, order }));
  } else if (source.kind === 'legacy') {
    entries = [];
    for (const [order, root] of Object.values(source.map).entries()) {
      entries.push({ id: (await repositoryIdentity(root)).id, slug: basename(root), root, order });
    }
  } else {
    entries = [];
  }
  entries.sort((left, right) => compareText(left.slug, right.slug) || compareText(left.id, right.id) || left.order - right.order);
  return { path: source.path, legacy: source.kind === 'legacy', repositories: entries.map(({ id, slug, root }) => ({ id, slug, root })) };
}

/** The roots a `--repository <name>` matches in the registry: the roots of the entry whose id is the name, otherwise every root whose directory name is the name. */
export function matchRegisteredRoots(roots: readonly RegisteredRoot[], name: string): RegisteredRoot[] {
  const byId = roots.filter((root) => root.id === name);
  return byId.length > 0 ? byId : roots.filter((root) => root.slug === name);
}
