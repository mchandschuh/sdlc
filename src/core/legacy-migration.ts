import { link, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLE_MANIFEST, resolveBundleHome } from './bundle-install.js';
import { DiscoveryError } from './discovery.js';
import { INIT_EVAL, findLeftoverCopies } from './doctor.js';
import { validateAgainstSchema } from './work-item-validation.js';

/** `sdlc migrate [--dry-run | --rollback]` (WI-0290, WI-0300): remove the legacy machine layout (and the agent copies of earlier launches) after recording it, and restore the links from the record. See README.md, section "Migrating from the legacy layout". */

export const MIGRATION_RECORD_SCHEMA = 'https://schemas.handschuh.dev/sdlc/migration-record/v1';
export const MIGRATION_RECORD_SCHEMA_PATH = 'sdlc-migration-record/v1/sdlc-migration-record.schema.json';
/** The directory of the home that holds the records, one file `<id>.json` for each run of `migrate` that removed a link or an agent copy. */
export const MIGRATIONS_DIRECTORY = 'migrations';
const ORCHESTRATOR_LIBRARY = join('.claude', 'scripts', 'sdlc-orchestrator-lib.mjs');

export interface MigrationLink {
  /** The absolute path of the link. */
  readonly path: string;
  /** The text the link held (`readlink`), never a resolved path. */
  readonly target: string;
}

export interface MigrationRemovedFile {
  /** The absolute path of the version-suffixed agent copy the run removed. */
  readonly path: string;
}

export interface MigrationRecord {
  readonly schema: typeof MIGRATION_RECORD_SCHEMA;
  /** The file name of the record without `.json`: the UTC time of the run with milliseconds, with `-<n>` when that name was taken. */
  readonly id: string;
  readonly createdAt: string;
  /** The links the run removed; absent when it removed none. */
  readonly links?: readonly MigrationLink[];
  /** WI-0300: the version-suffixed agent copies the run removed; absent when it removed none. A rollback never restores them. */
  readonly removedFiles?: readonly MigrationRemovedFile[];
  /** The time of the rollback that restored the links, or null while the record has not been rolled back. */
  readonly rolledBackAt: string | null;
}

export interface MigrateOptions {
  readonly home?: string;
  /** The home directory whose `.claude/agents` is looked at; defaults to os.homedir(). */
  readonly homeDirectory?: string;
  /** The PATH to scan; the PATH of the process when absent. */
  readonly path?: string;
  /** The sdlc root of the running code; resolved from the location of this module when absent. */
  readonly sdlcRoot?: string;
  readonly dryRun?: boolean;
  readonly now?: () => Date;
}

export interface MigrateResult {
  readonly dryRun: boolean;
  /** The links found, whether removed or (in a dry run) only found. */
  readonly links: readonly MigrationLink[];
  /** The version-suffixed agent copies found, whether removed or (in a dry run) only found. */
  readonly copies: readonly string[];
  /** The path of the record that was written; null in a dry run and when nothing was legacy. */
  readonly record: string | null;
  /** The lines to print. */
  readonly lines: readonly string[];
}

export interface RollbackResult {
  readonly record: string;
  readonly links: readonly MigrationLink[];
  /** The links that were recreated; the others already were in place. */
  readonly restored: readonly string[];
  readonly lines: readonly string[];
}

/** The root of the sdlc this code belongs to: two levels above `dist/core` or `src/core`. */
function runningRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

/**
 * Refuse unless the running sdlc is an installed bundle (its root holds bundle.json). A source checkout answers with the shim
 * command that runs the installed bundle. `needInit` also requires `<home>/bin/init.mjs`, which the printed `eval` line runs.
 */
async function requireInstalledBundle(root: string, home: string, needInit: boolean): Promise<void> {
  if (!(await exists(join(root, BUNDLE_MANIFEST)))) {
    throw new DiscoveryError('migrate runs only from an installed bundle, and this sdlc is a source checkout (its root has no bundle.json); run it through the shim: ${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc migrate');
  }
  if (needInit && !(await exists(join(home, 'bin', 'init.mjs')))) {
    throw new DiscoveryError(`${join(home, 'bin', 'init.mjs')} does not exist, so the line that puts the shim on a terminal's PATH would not work; install it with scripts/install.mjs from a checkout of sdlc, then run migrate again`);
  }
}

/**
 * Whether `target` (a path that exists) lies inside an sdlc source checkout: the nearest directory at or above it that holds the
 * orchestrator library holds no bundle.json. A directory without the library anywhere above it is not a checkout, and a bundle (which
 * holds the library and bundle.json) is not one.
 */
async function insideSourceCheckout(target: string): Promise<boolean> {
  for (let directory = target; ; directory = dirname(directory)) {
    if (await exists(join(directory, ORCHESTRATOR_LIBRARY))) return !(await exists(join(directory, BUNDLE_MANIFEST)));
    if (dirname(directory) === directory) return false;
  }
}

/** The legacy link at `path`, or undefined: a symbolic link that resolves into a source checkout and not into the sdlc home. */
async function legacyLink(path: string, homes: readonly string[]): Promise<MigrationLink | undefined> {
  const stat = await lstat(path).catch(() => undefined);
  if (stat === undefined || !stat.isSymbolicLink()) return undefined;
  const target = await readlink(path);
  const resolved = await realpath(path).catch(() => undefined);
  if (resolved === undefined) return undefined;
  if (homes.some((home) => resolved === home || resolved.startsWith(`${home}${sep}`))) return undefined;
  return (await insideSourceCheckout(resolved)) ? { path, target } : undefined;
}

/** `~/.claude/agents`, then the `sdlc` entry of each directory of PATH in order, each link once. */
export async function findLegacyLinks(options: { readonly home: string; readonly homeDirectory: string; readonly path: string }): Promise<MigrationLink[]> {
  const homes = new Set([resolve(options.home)]);
  await realpath(options.home).then((real) => homes.add(real), () => undefined);
  const found: MigrationLink[] = [];
  const seen = new Set<string>();
  const candidates = [join(options.homeDirectory, '.claude', 'agents')];
  for (const directory of options.path.split(delimiter)) {
    if (directory === '' || !isAbsolute(directory)) continue;
    candidates.push(join(directory, 'sdlc'));
  }
  for (const candidate of candidates) {
    const identity = await realpath(dirname(candidate)).then((directory) => join(directory, basename(candidate)), () => candidate);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const legacy = await legacyLink(candidate, [...homes]);
    if (legacy !== undefined) found.push(legacy);
  }
  return found;
}

function timestampId(now: Date): string {
  return now.toISOString().replaceAll(':', '-');
}

async function writeRecordFile(directory: string, record: Omit<MigrationRecord, 'id'>, now: Date): Promise<{ readonly path: string; readonly id: string }> {
  await mkdir(directory, { recursive: true });
  const base = timestampId(now);
  for (let attempt = 0; ; attempt += 1) {
    const id = attempt === 0 ? base : `${base}-${attempt}`;
    const path = join(directory, `${id}.json`);
    const temporary = join(directory, `.${id}.${process.pid}.tmp`);
    await writeFile(temporary, `${JSON.stringify({ ...record, id }, null, 2)}\n`, 'utf8');
    try {
      // `link` fails when the name is taken, so a record is never overwritten; the content is complete before the name exists.
      await link(temporary, path);
      return { path, id };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

/**
 * Migrate the machine: find the legacy links and the version-suffixed agent copies of earlier launches (WI-0300), write the record,
 * remove them. A dry run only reports. Nothing is created when there is neither. The record that lists them is complete before
 * anything is removed; the links and the copies are removed with `unlink`, one by one.
 */
export async function migrate(options: MigrateOptions = {}): Promise<MigrateResult> {
  const home = options.home ?? resolveBundleHome();
  await requireInstalledBundle(options.sdlcRoot ?? runningRoot(), home, true);
  const homeDirectory = options.homeDirectory ?? homedir();
  const links = await findLegacyLinks({ home, homeDirectory, path: options.path ?? process.env.PATH ?? '' });
  const copies = await findLeftoverCopies(homeDirectory);
  const describe = (item: MigrationLink): string => `${item.path} (a link to ${item.target})`;
  if (links.length === 0 && copies.length === 0) {
    return { dryRun: options.dryRun === true, links, copies, record: null, lines: ['nothing to migrate: no symbolic link into an sdlc source checkout was found at ~/.claude/agents or as an sdlc entry of PATH'] };
  }
  if (options.dryRun === true) {
    return { dryRun: true, links, copies, record: null, lines: [...links.map((item) => `would remove link ${describe(item)}`), ...copies.map((path) => `would remove agent copy ${path}`)] };
  }
  const now = (options.now ?? (() => new Date()))();
  const written = await writeRecordFile(join(home, MIGRATIONS_DIRECTORY), {
    schema: MIGRATION_RECORD_SCHEMA,
    createdAt: now.toISOString(),
    ...(links.length > 0 ? { links } : {}),
    ...(copies.length > 0 ? { removedFiles: copies.map((path) => ({ path })) } : {}),
    rolledBackAt: null,
  }, now);
  for (const item of links) await unlink(item.path);
  for (const path of copies) await unlink(path);
  return { dryRun: false, links, copies, record: written.path, lines: [...links.map((item) => `removed link ${describe(item)}`), ...copies.map((path) => `removed agent copy ${path}`), INIT_EVAL] };
}

interface StoredRecord {
  readonly path: string;
  readonly record: MigrationRecord;
}

/** The records of the migrations directory, newest first (the ids sort by time). A record that does not validate is an error naming its file. */
async function readRecords(directory: string): Promise<StoredRecord[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort().reverse();
  } catch {
    return [];
  }
  const records: StoredRecord[] = [];
  for (const name of names) {
    const path = join(directory, name);
    let value: unknown;
    try {
      value = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      throw new DiscoveryError(`the migration record ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}; remove it or restore it, then run migrate --rollback again`);
    }
    const findings = await validateAgainstSchema(MIGRATION_RECORD_SCHEMA_PATH, value);
    if (findings.length > 0) throw new DiscoveryError(`the migration record ${path} does not validate against sdlc-migration-record/v1 (${findings[0]}); remove it or restore it, then run migrate --rollback again`);
    records.push({ path, record: value as MigrationRecord });
  }
  return records;
}

type Occupant = 'absent' | 'restored' | { readonly refusal: string };

/** What stands at the recorded path: nothing, the very link (same text), or something that must not be replaced. */
async function inspectRecordedPath(item: MigrationLink): Promise<Occupant> {
  const stat = await lstat(item.path).catch(() => undefined);
  if (stat === undefined) return 'absent';
  if (stat.isSymbolicLink()) {
    const held = await readlink(item.path);
    if (held === item.target) return 'restored';
    return { refusal: `${item.path} is a link to ${held}, not to ${item.target}; remove it and run migrate --rollback again` };
  }
  if (stat.isDirectory()) {
    return { refusal: `${item.path} is a directory (it may hold agent copies that an earlier launch from a bundle wrote there); remove it and run migrate --rollback again` };
  }
  return { refusal: `${item.path} is a file; remove it and run migrate --rollback again` };
}

async function markRolledBack(stored: StoredRecord, now: Date): Promise<void> {
  const temporary = `${stored.path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ ...stored.record, rolledBackAt: now.toISOString() }, null, 2)}\n`, 'utf8');
  await rename(temporary, stored.path);
}

/**
 * Undo the newest record that is not rolled back: every recorded path is checked first, and nothing is created unless each is
 * absent or already the recorded link; then the missing links are created with their recorded text and the record is marked.
 */
export async function rollback(options: Pick<MigrateOptions, 'home' | 'sdlcRoot' | 'now'> = {}): Promise<RollbackResult> {
  const home = options.home ?? resolveBundleHome();
  await requireInstalledBundle(options.sdlcRoot ?? runningRoot(), home, false);
  const directory = join(home, MIGRATIONS_DIRECTORY);
  // WI-0300: a record that lists no link (only removed agent copies) has nothing to restore and is passed over.
  const stored = (await readRecords(directory)).find((candidate) => candidate.record.rolledBackAt === null && (candidate.record.links?.length ?? 0) > 0);
  if (stored === undefined) {
    throw new DiscoveryError(`there is no migration record to roll back in ${directory}: migrate has not removed any link, or every record there is already rolled back`);
  }
  const states = new Map<MigrationLink, Occupant>();
  const links = stored.record.links ?? [];
  for (const item of links) {
    const state = await inspectRecordedPath(item);
    if (typeof state === 'object') throw new DiscoveryError(`cannot roll back ${stored.path}: ${state.refusal}`);
    states.set(item, state);
  }
  const created: string[] = [];
  try {
    for (const item of links) {
      if (states.get(item) !== 'absent') continue;
      await mkdir(dirname(item.path), { recursive: true });
      await symlink(item.target, item.path);
      created.push(item.path);
    }
  } catch (error) {
    for (const path of created) await unlink(path).catch(() => undefined);
    throw new DiscoveryError(`cannot roll back ${stored.path}: ${error instanceof Error ? error.message : String(error)}; the links it created were removed again`);
  }
  await markRolledBack(stored, (options.now ?? (() => new Date()))());
  const lines = links.map((item) => (states.get(item) === 'absent' ? `restored link ${item.path} (a link to ${item.target})` : `link ${item.path} (a link to ${item.target}) was already in place`));
  return { record: stored.path, links, restored: created, lines };
}
