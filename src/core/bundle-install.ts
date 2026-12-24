import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { putFinalPath, UNUSABLE_IN_FINAL_PATH } from './bundle-relocation.js';
import { DiscoveryError } from './discovery.js';
import { validateAgainstSchema } from './work-item-validation.js';

/** `sdlc bundle install` and the verification of a bundle directory (WI-0280). See README.md, section "Bundle install and list". */

export const BUNDLE_INSTALL_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-bundle-install/v1';
/** The schema of the manifest bundle.json, written by scripts/build-bundle.mjs (WI-0279). */
export const BUNDLE_MANIFEST_SCHEMA_PATH = 'sdlc-bundle/v1/sdlc-bundle.schema.json';
export const BUNDLE_MANIFEST = 'bundle.json';
/** The directory of the home in which installs are staged before the atomic rename. */
export const STAGING_DIRECTORY = '.staging';
/** The name of an installed bundle directory: `<semVer>-<first 12 hex characters of the content hash>`. */
export const BUNDLE_ID_PATTERN = /^([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)-([0-9a-f]{12})$/u;

const NUL = '\u0000';

export type BundleInstallStatus = 'created' | 'unchanged';

export interface BundleInstallResult {
  readonly schema: typeof BUNDLE_INSTALL_SCHEMA;
  readonly status: BundleInstallStatus;
  readonly id: string;
  readonly version: string;
  readonly path: string;
}

/** The properties of bundle.json that the verification and the install read, after the schema accepted the document. */
export interface BundleManifest {
  readonly id: string;
  readonly version: string;
  readonly hash: string;
  readonly lockfileSha256: string;
  /** Set in the archive that `bundle pack` writes: the listed files hold no final path, and the install puts it in place (WI-0355). */
  readonly portable?: true;
  readonly files: readonly { readonly path: string; readonly mode: '644' | '755'; readonly sha256: string; readonly installedSha256: string }[];
}

export interface BundleVerification {
  /** The id of the manifest, when it could be read. */
  readonly id?: string;
  readonly version?: string;
  /** The parsed bundle.json, every property in the order of the file, when the schema accepted it. */
  readonly manifest?: BundleManifest;
  readonly findings: readonly string[];
}

export interface InstallOptions {
  /** The home to install into; defaults to {@link resolveBundleHome}. */
  readonly home?: string;
  /**
   * Called with the staging directory after the staged copy was verified and made read-only, and before the rename.
   * Used only by tests, from code: neither a command-line option nor an environment variable reaches it.
   */
  readonly afterStaging?: (stagingDirectory: string) => void | Promise<void>;
}

/** The home of the installed bundles: `SDLC_HOME` when it is set and not empty, otherwise `<home directory>/.sdlc`. */
export function resolveBundleHome(environment: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = environment.SDLC_HOME;
  return resolve(configured !== undefined && configured !== '' ? configured : join(homedir(), '.sdlc'));
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A manifest path is relative, uses `/` separators and has no empty, `.` or `..` segment. */
function safeRelativePath(path: string): boolean {
  return path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.includes(NUL) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function isManifest(value: unknown): value is BundleManifest {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check a bundle directory against its own manifest: bundle.json validates against sdlc-bundle/v1, its id follows
 * from the version and the hash, the hash follows from the manifest by the formula of WI-0279_REQ_003_AC_001, and
 * every listed file is a regular file (never a symbolic link) with the bytes of its `installedSha256` and the
 * execute bit its `mode` states. node_modules is neither listed nor hashed, so it is not checked.
 */
export async function verifyBundleDirectory(directory: string): Promise<BundleVerification> {
  let text: string;
  try {
    text = await readFile(join(directory, BUNDLE_MANIFEST), 'utf8');
  } catch (error) {
    return { findings: [errorCode(error) === 'ENOENT' ? `${BUNDLE_MANIFEST} is missing` : `${BUNDLE_MANIFEST} cannot be read: ${reason(error)}`] };
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { findings: [`${BUNDLE_MANIFEST} is not valid JSON`] };
  }
  const schemaFindings = await validateAgainstSchema(BUNDLE_MANIFEST_SCHEMA_PATH, document);
  if (schemaFindings.length > 0 || !isManifest(document)) {
    const first = (schemaFindings[0] ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('FAIL '))[0];
    return { findings: [`${BUNDLE_MANIFEST} does not validate against the schema sdlc-bundle/v1${first === undefined ? '' : `: ${first}`}`] };
  }
  const manifest = document;
  const findings: string[] = [];
  if (manifest.id !== `${manifest.version}-${manifest.hash.slice(0, 12)}`) findings.push(`id ${manifest.id} is not the version ${manifest.version}, a hyphen and the first 12 hex characters of the hash ${manifest.hash}`);

  const paths = new Set<string>();
  let usable = true;
  for (const entry of manifest.files) {
    if (!safeRelativePath(entry.path)) {
      findings.push(`the listed path ${JSON.stringify(entry.path)} is not a relative path inside the bundle`);
      usable = false;
    } else if (paths.has(entry.path)) {
      findings.push(`the path ${entry.path} is listed twice`);
      usable = false;
    }
    paths.add(entry.path);
  }
  if (usable) {
    const sorted = [...manifest.files].sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
    const lines = sorted.map((entry) => `${entry.path}${NUL}${entry.mode}${NUL}${entry.sha256}\n`);
    lines.push(`yarn.lock${NUL}644${NUL}${manifest.lockfileSha256}\n`);
    const recomputed = sha256(lines.join(''));
    if (recomputed !== manifest.hash) findings.push(`the hash ${manifest.hash} does not follow from the manifest: the sha256 entries of files and lockfileSha256 give ${recomputed}`);
  }

  for (const entry of manifest.files) {
    if (!safeRelativePath(entry.path)) continue;
    const path = join(directory, ...entry.path.split('/'));
    try {
      const stat = lstatSync(path);
      if (!stat.isFile()) {
        findings.push(`${entry.path} is not a regular file`);
        continue;
      }
      if (sha256(readFileSync(path)) !== entry.installedSha256) findings.push(`${entry.path} does not have the bytes of its installedSha256`);
      if (((stat.mode & 0o111) !== 0) !== (entry.mode === '755')) findings.push(`${entry.path} ${entry.mode === '755' ? 'lacks' : 'has'} an execute bit, but the manifest lists mode ${entry.mode}`);
    } catch (error) {
      findings.push(errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR' ? `${entry.path} is missing` : `${entry.path} cannot be read: ${reason(error)}`);
    }
  }
  return { id: manifest.id, version: manifest.version, manifest, findings };
}

/** One line for standard error: the id, the first disagreement and how many more there are. */
function findingLine(id: string, findings: readonly string[]): string {
  return `bundle ${id}: ${findings[0]}${findings.length > 1 ? ` (and ${findings.length - 1} more)` : ''}`;
}

/** The mode of a copied entry in the source, and whether it is a directory. */
interface EntryMode {
  readonly mode: number;
  readonly directory: boolean;
}

/**
 * Copy `source` to `target`, bundle.json last. Symbolic links are copied as links and never followed. Directories stay writable.
 * A bundle has some thousand files and nothing else runs in an install, so the files are handled synchronously, which is
 * several times faster than one asynchronous call after the other.
 */
function copyTree(source: string, target: string, modes: Map<string, EntryMode>, root = true): void {
  const entries = readdirSync(source, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const entry of entries) {
    if (root && entry.name === BUNDLE_MANIFEST) continue;
    copyEntry(join(source, entry.name), join(target, entry.name), modes);
  }
  if (root) copyEntry(join(source, BUNDLE_MANIFEST), join(target, BUNDLE_MANIFEST), modes);
}

function copyEntry(from: string, to: string, modes: Map<string, EntryMode>): void {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (stat.isDirectory()) {
    mkdirSync(to, { mode: 0o700 });
    copyTree(from, to, modes, false);
    modes.set(to, { mode: stat.mode, directory: true });
  } else if (stat.isFile()) {
    copyFileSync(from, to);
    chmodSync(to, stat.mode & 0o777);
    modes.set(to, { mode: stat.mode, directory: false });
  } else throw new Error(`${from} is not a regular file, a directory or a symbolic link, which a bundle cannot hold`);
}

/** Remove the write bits of every file and directory below `root` (not `root` itself), keeping the read and execute bits. Symbolic links are left alone. */
function makeReadOnly(modes: ReadonlyMap<string, EntryMode>): void {
  // Deeper paths first, so that a directory is changed after what it holds.
  const entries = [...modes].sort(([left], [right]) => right.length - left.length);
  for (const [path, { mode, directory }] of entries) chmodSync(path, (mode & 0o555) | (directory ? 0o500 : 0o400));
}

/** Refuse, before anything is written, a portable bundle that cannot be given the final path `finalPath`. */
function checkPortable(manifest: BundleManifest, finalPath: string): void {
  const replaced = manifest.files.find((entry) => entry.installedSha256 !== entry.sha256);
  if (replaced !== undefined) {
    throw new DiscoveryError(`bundle ${manifest.id}: ${BUNDLE_MANIFEST} has portable set, but its installedSha256 of ${replaced.path} differs from its sha256, as in a bundle built with a final path`);
  }
  if (UNUSABLE_IN_FINAL_PATH.test(finalPath)) {
    throw new DiscoveryError(`bundle ${manifest.id}: the final path ${JSON.stringify(finalPath)} contains a quote, a backtick, a $, a backslash or a line break, which the agent definitions of the bundle cannot hold; set SDLC_HOME to a path without them`);
  }
}

/** Replace the bytes of a staged file, whose mode may lack the write bit, and keep its mode. */
function overwriteStaged(path: string, bytes: Buffer | string): void {
  const mode = lstatSync(path).mode & 0o777;
  chmodSync(path, mode | 0o200);
  writeFileSync(path, bytes);
  chmodSync(path, mode);
}

/**
 * Give the staged copy of a portable bundle the final path `finalPath`, as the build does, and write its bundle.json last:
 * the source manifest without `portable` and with the installedSha256 of the staged bytes, in the form the build writes, so
 * that it is the bundle.json of a build for that final path.
 */
function relocate(staging: string, manifest: BundleManifest, finalPath: string): void {
  const files = manifest.files.map((entry) => {
    const path = join(staging, ...entry.path.split('/'));
    const bytes = readFileSync(path);
    const shipped = putFinalPath(entry.path, bytes, finalPath);
    if (!shipped.equals(bytes)) overwriteStaged(path, shipped);
    return { ...entry, installedSha256: sha256(shipped) };
  });
  const { portable: _portable, ...rest } = manifest;
  overwriteStaged(join(staging, BUNDLE_MANIFEST), `${JSON.stringify({ ...rest, files }, null, 2)}\n`);
}

/** Make a tree writable again so that it can be removed; symbolic links are not followed. */
export async function makeWritable(path: string): Promise<void> {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(path, 0o700);
    for (const entry of readdirSync(path)) await makeWritable(join(path, entry));
  } else chmodSync(path, stat.mode | 0o200);
}

/** Remove a staging directory of this install, including a read-only one. Failures are ignored: it is cleanup. */
async function removeStaging(path: string): Promise<void> {
  try {
    await makeWritable(path);
    await rm(path, { recursive: true, force: true });
  } catch {
    // The directory is under .staging, which nothing reads; a leftover is harmless.
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

/** Verify an installed directory and report `unchanged`, or fail with one line. Writes nothing. */
async function unchangedOrFail(target: string, id: string, version: string): Promise<BundleInstallResult> {
  const installed = await verifyBundleDirectory(target);
  if (installed.findings.length > 0) throw new DiscoveryError(findingLine(id, installed.findings));
  if (installed.id !== id) throw new DiscoveryError(findingLine(id, [`the installed directory holds the bundle ${installed.id}`]));
  return { schema: BUNDLE_INSTALL_SCHEMA, status: 'unchanged', id, version, path: target };
}

/**
 * Install the bundle in `sourceDirectory` into `<home>/<id>`. The source is verified first and nothing is written when it
 * disagrees with its manifest. An id that is already installed is verified and reported `unchanged`, without a write. A new id
 * is copied into a unique directory under `<home>/.staging` with bundle.json last, verified, made read-only, and renamed to
 * `<home>/<id>`; the staging root stays writable until the rename succeeded, because a directory that cannot be written
 * cannot be renamed, and loses its write bit after it. When the rename finds the directory installed by a concurrent install,
 * the own staging directory is removed and the installed one is verified.
 *
 * A source in the portable form (`portable: true`, the content of an archive that `bundle pack` wrote) gets the final path
 * `<home>/<id>` in the staged copy, before the verification of that copy and so before the rename: no `<home>/<id>` ever
 * exists without it. A final path the build would refuse, and a manifest that disagrees with the form, create nothing.
 */
export async function installBundle(sourceDirectory: string, options: InstallOptions = {}): Promise<BundleInstallResult> {
  const source = resolve(sourceDirectory);
  let sourceStat;
  try {
    sourceStat = await lstat(source);
  } catch {
    throw new DiscoveryError(`The bundle directory ${source} does not exist.`);
  }
  if (!sourceStat.isDirectory()) throw new DiscoveryError(`The bundle path ${source} is not a directory.`);

  const verified = await verifyBundleDirectory(source);
  if (verified.findings.length > 0 || verified.id === undefined || verified.version === undefined || verified.manifest === undefined) {
    throw new DiscoveryError(findingLine(verified.id ?? source, verified.findings));
  }
  const { id, version, manifest } = verified;
  const home = options.home ?? resolveBundleHome();
  const target = join(home, id);
  // The absolute form of `<home>/<id>`, which a build with --final-home writes into the files.
  const finalPath = resolve(target);
  if (manifest.portable === true) checkPortable(manifest, finalPath);

  if (await exists(target)) return unchangedOrFail(target, id, version);

  const stagingRoot = join(home, STAGING_DIRECTORY);
  await mkdir(stagingRoot, { recursive: true });
  const staging = await mkdtemp(join(stagingRoot, `${id}-`));
  try {
    const modes = new Map<string, EntryMode>();
    await chmod(staging, 0o755);
    copyTree(source, staging, modes);
    if (manifest.portable === true) relocate(staging, manifest, finalPath);
    const staged = await verifyBundleDirectory(staging);
    if (staged.findings.length > 0 || staged.id !== id) throw new DiscoveryError(findingLine(id, staged.findings.length > 0 ? staged.findings : [`the staged copy holds the bundle ${staged.id}`]));
    makeReadOnly(modes);
    await options.afterStaging?.(staging);
    try {
      await rename(staging, target);
    } catch (error) {
      // A concurrent install won the rename: the target is a non-empty directory. Anything else is a failure.
      if ((errorCode(error) === 'ENOTEMPTY' || errorCode(error) === 'EEXIST') && await exists(target)) {
        await removeStaging(staging);
        return await unchangedOrFail(target, id, version);
      }
      throw error;
    }
  } catch (error) {
    await removeStaging(staging);
    if (error instanceof DiscoveryError) throw error;
    throw new DiscoveryError(`bundle ${id}: the install failed: ${reason(error)}`);
  }
  try {
    await chmod(target, 0o555);
  } catch (error) {
    throw new DiscoveryError(`bundle ${id}: installed ${target}, but its root directory could not be made read-only: ${reason(error)}`);
  }
  return { schema: BUNDLE_INSTALL_SCHEMA, status: 'created', id, version, path: target };
}
