import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkoutFindings } from './checkout-binding.js';
import { DiscoveryError } from './discovery.js';

/** WI-0281: the schema identifier of `.sdlc/binding.json`, the only file a repository commits to be bound to sdlc. */
export const BINDING_SCHEMA = 'https://schemas.handschuh.dev/sdlc/binding/v1';

/** The binding file, relative to a repository root. */
export const BINDING_PATH = '.sdlc/binding.json';

/** The version pin that scripts/install.mjs wrote before the binding file existed. */
export const LEGACY_PIN_PATH = '.sdlc/version.json';

const SEMVER = '[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]+)?';
const URL_PATH = '[^\\s?#]+';

const REPOSITORY_ID = /^[0-9a-f]{32}$/u;
const SEMANTIC_VERSION = new RegExp(`^${SEMVER}$`, 'u');
const BUNDLE_ID = new RegExp(`^${SEMVER}-[0-9a-f]{12}$`, 'u');
const SHA256 = /^[0-9a-f]{64}$/u;
const GIT_OBJECT_ID = /^[0-9a-f]{40}$/u;
const SINGLE_LINE = /^[^\r\n]+$/u;
const HTTPS_URL = new RegExp(`^https://${HOST}/${URL_PATH}$`, 'u');
const SSH_URL = new RegExp(`^ssh://git@${HOST}/${URL_PATH}$`, 'u');
const SCP_URL = new RegExp(`^git@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?:${URL_PATH}$`, 'u');

/** Where a bundle can be downloaded from. */
export interface BindingArchive {
  readonly url: string;
  readonly sha256: string;
}

/** Where a bundle was built from. */
export interface BindingSource {
  readonly name: string;
  readonly url?: string;
  readonly commit: string;
  readonly tree: string;
  readonly tag: string | null;
}

/** The sdlc bundle a repository is bound to. */
export interface BindingSdlc {
  readonly version: string;
  readonly hash: string;
  readonly id: string;
  readonly source: BindingSource;
  readonly archives: readonly BindingArchive[];
  readonly lockfileSha256: string;
  readonly node: string;
}

/** The checkout form of the `sdlc` member (WI-0367): a local sdlc checkout in place of a bundle. */
export interface BindingCheckout {
  readonly kind: 'checkout';
  /** Relative to the repository's main checkout, `~/…` or absolute; absent for the sdlc repository's own binding. */
  readonly directory?: string;
}

/** The content of `.sdlc/binding.json` (schema sdlc-binding/v1). */
export interface RepositoryBinding {
  readonly schema: typeof BINDING_SCHEMA;
  readonly repositoryId: string;
  readonly sdlc: BindingSdlc | BindingCheckout;
}

/** A binding that names a bundle. */
export interface BundleBinding extends RepositoryBinding {
  readonly sdlc: BindingSdlc;
}

/** Whether the `sdlc` member of a binding is the checkout form. */
export function isCheckoutSdlc(sdlc: BindingSdlc | BindingCheckout): sdlc is BindingCheckout {
  return (sdlc as { readonly kind?: unknown }).kind === 'checkout';
}

/** What a directory says about its binding. */
export type BindingReading =
  | { readonly status: 'bound'; readonly binding: RepositoryBinding }
  | { readonly status: 'legacy'; readonly version: string; readonly warning: string }
  | { readonly status: 'unbound' };

/** The fields of a bundle manifest (sdlc-bundle/v1) a binding takes over. */
export interface BundleManifestFields {
  readonly version: string;
  readonly hash: string;
  readonly id: string;
  readonly lockfileSha256: string;
  readonly node: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkClosed(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[], where: string, findings: string[]): void {
  for (const name of required) if (!Object.hasOwn(value, name)) findings.push(`${where}.${name} is required.`);
  for (const name of Object.keys(value)) if (!allowed.includes(name)) findings.push(`${where}.${name} is not a property of the binding.`);
}

function checkPattern(value: unknown, pattern: RegExp, where: string, description: string, findings: string[]): void {
  if (typeof value !== 'string' || !pattern.test(value)) findings.push(`${where} must be ${description}.`);
}

/** Whether `id` is a bundle id: `<semVer>-<12 lowercase hex>` with no `/` and no `..`. Checked before any path is built from it. */
export function isBundleId(id: unknown): id is string {
  return typeof id === 'string' && !id.includes('/') && !id.includes('..') && BUNDLE_ID.test(id);
}

/**
 * The rules of the sdlc-binding/v1 schema, in code so that reading a binding needs no schema registry. Returns one
 * finding per violation; an empty array means the value is a valid binding.
 */
export function bindingFindings(value: unknown): string[] {
  const findings: string[] = [];
  if (!isObject(value)) return ['The binding must be a JSON object.'];
  checkClosed(value, ['schema', 'repositoryId', 'sdlc'], ['schema', 'repositoryId', 'sdlc'], '$', findings);
  if (value.schema !== undefined && value.schema !== BINDING_SCHEMA) findings.push(`$.schema must be ${BINDING_SCHEMA}.`);
  if (value.repositoryId !== undefined) checkPattern(value.repositoryId, REPOSITORY_ID, '$.repositoryId', '32 lowercase hex characters', findings);
  const sdlc = value.sdlc;
  if (sdlc === undefined) return findings;
  if (!isObject(sdlc)) return [...findings, '$.sdlc must be an object.'];
  // WI-0367: a `kind` member makes it the checkout form.
  if (Object.hasOwn(sdlc, 'kind')) return [...findings, ...checkoutFindings(sdlc)];
  checkClosed(sdlc, ['version', 'hash', 'id', 'source', 'archives', 'lockfileSha256', 'node'], ['version', 'hash', 'id', 'source', 'archives', 'lockfileSha256', 'node'], '$.sdlc', findings);
  if (sdlc.version !== undefined) checkPattern(sdlc.version, SEMANTIC_VERSION, '$.sdlc.version', 'a semantic version', findings);
  if (sdlc.hash !== undefined) checkPattern(sdlc.hash, SHA256, '$.sdlc.hash', '64 lowercase hex characters', findings);
  if (sdlc.id !== undefined && !isBundleId(sdlc.id)) findings.push(`$.sdlc.id must be <semVer>-<12 lowercase hex characters> without "/" and "..": ${JSON.stringify(sdlc.id)}.`);
  if (sdlc.lockfileSha256 !== undefined) checkPattern(sdlc.lockfileSha256, SHA256, '$.sdlc.lockfileSha256', '64 lowercase hex characters', findings);
  if (sdlc.node !== undefined) checkPattern(sdlc.node, SINGLE_LINE, '$.sdlc.node', 'a non-empty single line', findings);
  const source = sdlc.source;
  if (source !== undefined) {
    if (!isObject(source)) findings.push('$.sdlc.source must be an object.');
    else {
      checkClosed(source, ['name', 'url', 'commit', 'tree', 'tag'], ['name', 'commit', 'tree', 'tag'], '$.sdlc.source', findings);
      if (source.name !== undefined) checkPattern(source.name, SINGLE_LINE, '$.sdlc.source.name', 'a non-empty single line', findings);
      if (source.url !== undefined && !(typeof source.url === 'string' && (HTTPS_URL.test(source.url) || SSH_URL.test(source.url) || SCP_URL.test(source.url)))) {
        findings.push('$.sdlc.source.url must be https://<host>/<path>, ssh://git@<host>/<path> or git@<host>:<path>, without a query string or a user other than git.');
      }
      if (source.commit !== undefined) checkPattern(source.commit, GIT_OBJECT_ID, '$.sdlc.source.commit', '40 lowercase hex characters', findings);
      if (source.tree !== undefined) checkPattern(source.tree, GIT_OBJECT_ID, '$.sdlc.source.tree', '40 lowercase hex characters', findings);
      if (source.tag !== undefined && source.tag !== null && (typeof source.tag !== 'string' || source.tag.length === 0)) findings.push('$.sdlc.source.tag must be a non-empty string or null.');
    }
  }
  const archives = sdlc.archives;
  if (archives !== undefined) {
    if (!Array.isArray(archives)) findings.push('$.sdlc.archives must be an array.');
    else {
      archives.forEach((archive: unknown, index) => {
        const where = `$.sdlc.archives[${index}]`;
        if (!isObject(archive)) {
          findings.push(`${where} must be an object.`);
          return;
        }
        checkClosed(archive, ['url', 'sha256'], ['url', 'sha256'], where, findings);
        if (archive.url !== undefined && !(typeof archive.url === 'string' && HTTPS_URL.test(archive.url))) findings.push(`${where}.url must be https://<host>/<path> without a user part or a query string.`);
        if (archive.sha256 !== undefined) checkPattern(archive.sha256, SHA256, `${where}.sha256`, '64 lowercase hex characters', findings);
      });
    }
  }
  return findings;
}

/** Parse the text of a binding file. Throws a one-line DiscoveryError naming `label` when it is not a valid binding. */
export function parseBinding(text: string, label: string): RepositoryBinding {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DiscoveryError(`${label} does not contain valid JSON.`);
  }
  const findings = bindingFindings(value);
  if (findings.length > 0) throw new DiscoveryError(`${label} is not a valid ${BINDING_SCHEMA} binding: ${findings.join(' ')}`);
  return value as RepositoryBinding;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/**
 * Read the binding of the repository whose root is `directory`, from its working tree: `bound` for a valid
 * `.sdlc/binding.json`, `legacy` (with the pinned version and one warning line) for a directory that has only the
 * `.sdlc/version.json` pin, and `unbound` for neither. A binding file that is not valid is an error that names it,
 * also when the pin exists beside it. The bundle id is checked here, before anything builds a path from it. Nothing is written.
 */
export async function readBinding(directory: string): Promise<BindingReading> {
  const bindingPath = join(directory, BINDING_PATH);
  const text = await readIfExists(bindingPath);
  if (text !== undefined) return { status: 'bound', binding: parseBinding(text, bindingPath) };
  const pinPath = join(directory, LEGACY_PIN_PATH);
  const pin = await readIfExists(pinPath);
  if (pin === undefined) return { status: 'unbound' };
  let version = '';
  try {
    const value = JSON.parse(pin) as unknown;
    if (isObject(value) && typeof value.version === 'string') version = value.version;
  } catch {
    // An unreadable pin is still the legacy pin; the version is unknown.
  }
  return {
    status: 'legacy',
    version,
    warning: `${pinPath} is the legacy version pin; run the sdlc installer to replace it with ${BINDING_PATH}.`,
  };
}

/** A fresh repository id: 16 random bytes as 32 lowercase hex characters. */
export function generateRepositoryId(): string {
  return randomBytes(16).toString('hex');
}

/** Build a binding whose sdlc version, hash, id, lockfile digest and node come from a bundle manifest. */
export function bindingFromManifest(
  manifest: BundleManifestFields,
  parts: { readonly repositoryId: string; readonly source: BindingSource; readonly archives?: readonly BindingArchive[] },
): BundleBinding {
  return {
    schema: BINDING_SCHEMA,
    repositoryId: parts.repositoryId,
    sdlc: {
      version: manifest.version,
      hash: manifest.hash,
      id: manifest.id,
      source: parts.source,
      archives: parts.archives ?? [],
      lockfileSha256: manifest.lockfileSha256,
      node: manifest.node,
    },
  };
}

/**
 * Write `<directory>/.sdlc/binding.json` as two-space JSON with a final newline, through a temporary file and a
 * rename. The binding is validated first: an invalid one is an error and nothing is written.
 */
export async function writeBinding(directory: string, binding: RepositoryBinding): Promise<string> {
  const findings = bindingFindings(binding);
  if (findings.length > 0) throw new DiscoveryError(`Refusing to write ${BINDING_PATH}: ${findings.join(' ')}`);
  const target = join(directory, BINDING_PATH);
  await mkdir(join(directory, '.sdlc'), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(binding, null, 2)}\n`, 'utf8');
  await rename(temporary, target);
  return target;
}

/**
 * The directory of the bundle `id` below the sdlc home `home`: `<home>/<id>`. The id is checked before anything
 * else, so an id with `/` or `..`, or one that is not `<semVer>-<12 lowercase hex>`, throws and no path is built.
 * Nothing is created or removed.
 */
export function bundleDirectory(home: string, id: string): string {
  if (!isBundleId(id)) throw new DiscoveryError(`Not a bundle id (expected <semVer>-<12 lowercase hex characters>, without "/" or ".."): ${JSON.stringify(id)}`);
  return join(home, id);
}
