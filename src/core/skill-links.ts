import { lstat, mkdir, readFile, readlink, rename, rm, symlink, writeFile, copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBundleHome } from './bundle-install.js';
import { DiscoveryError } from './discovery.js';
import { namedCheckout } from './checkout-binding.js';
import { bundleDirectory, isBundleId, isCheckoutSdlc, readBinding } from './repository-binding.js';
import { repositoryStartingDirectory } from './repository-selection.js';

/** `sdlc skill install`, `sdlc skill status` and the re-linking of `use`, `bind` and `bundle install` (WI-0331). See README.md, section "Skill links". */

/** The schema of `<home>/skills.json`, the one record of the remembered skill directories. */
export const SKILL_DIRECTORIES_SCHEMA = 'https://schemas.handschuh.dev/sdlc/skill-directories/v1';
export const SKILL_DIRECTORIES_SCHEMA_PATH = 'sdlc-skill-directories/v1/sdlc-skill-directories.schema.json';
export const SKILL_DIRECTORIES_FILE = 'skills.json';
export const SKILL_FILE = 'SKILL.md';
export const SKILL_BACKUP = 'SKILL.md.sdlc.bak';

export type SkillTool = 'claude' | 'cline';

/** The skill directory of a tool in a home directory: `~/.<tool>/skills/sdlc`: `~/.claude/skills/sdlc` for claude and the directory of the same shape for cline. */
export function toolDirectory(tool: SkillTool, homeDirectory: string = homedir()): string {
  return join(homeDirectory, `.${tool}`, 'skills', 'sdlc');
}

/** What `skill status` finds at `<dir>/SKILL.md`, compared with the SKILL.md of the bundle `sdlc` runs. */
export type SkillState = 'current' | 'stale' | 'copy' | 'missing';

export type LinkOutcome = 'created' | 'unchanged' | 'replaced';

/** One line of `sdlc doctor` or `sdlc skill status`, and one entry of the `cli-checks/v1` document. */
export interface SkillCheck {
  readonly name: string;
  readonly status: 'ok' | 'warn';
  readonly message: string;
  readonly fix: string | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The path of `<home>/skills.json`. */
export function skillDirectoriesPath(home: string): string {
  return join(home, SKILL_DIRECTORIES_FILE);
}

/**
 * The remembered skill directories, in the order of `<home>/skills.json`; none when the file does not exist. The rules of
 * sdlc-skill-directories/v1 are checked here in code (the installed bundle carries no schema validator on this path): a closed object
 * with the schema identifier and a list of distinct absolute paths. A file that breaks them is a one-line error naming it.
 */
export async function readSkillDirectories(home: string): Promise<string[]> {
  const path = skillDirectoriesPath(home);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new DiscoveryError(`sdlc: ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}; fix: remove the file or make it readable`);
  }
  const invalid = (why: string): DiscoveryError => new DiscoveryError(`sdlc: ${path} is not a valid ${SKILL_DIRECTORIES_SCHEMA} document (${why}); fix: remove the file, then run sdlc skill install --dir <dir> again`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('it is not valid JSON');
  }
  if (!isObject(value) || Object.keys(value).some((key) => key !== 'schema' && key !== 'directories') || value.schema !== SKILL_DIRECTORIES_SCHEMA) throw invalid('it needs the schema and the directories only');
  const directories = value.directories;
  if (!Array.isArray(directories) || !directories.every((entry) => typeof entry === 'string' && isAbsolute(entry) && entry.length > 1)) throw invalid('directories must be a list of absolute paths');
  if (new Set(directories).size !== directories.length) throw invalid('directories must not repeat a path');
  return [...directories] as string[];
}

/** Add `directories` (absolute, resolved) to `<home>/skills.json`, each once, writing only when the list changes. */
export async function rememberSkillDirectories(home: string, directories: readonly string[]): Promise<void> {
  const known = await readSkillDirectories(home);
  const next = [...known];
  for (const directory of directories) if (!next.includes(directory)) next.push(directory);
  if (next.length === known.length && (await pathKind(skillDirectoriesPath(home))) !== 'missing') return;
  await mkdir(home, { recursive: true });
  const path = skillDirectoriesPath(home);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ schema: SKILL_DIRECTORIES_SCHEMA, directories: next }, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

type PathKind = 'missing' | 'link' | 'file' | 'directory' | 'other';

async function pathKind(path: string): Promise<PathKind> {
  const stat = await lstat(path).catch(() => undefined);
  if (stat === undefined) return 'missing';
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isFile()) return 'file';
  return stat.isDirectory() ? 'directory' : 'other';
}

/** The absolute target a link at `path` names (a relative target is taken from the link's directory). */
async function linkTarget(path: string): Promise<string> {
  const text = await readlink(path);
  return isAbsolute(text) ? text : resolve(dirname(path), text);
}

/** The SKILL.md of the installed bundle `id`. */
export function bundleSkillPath(home: string, id: string): string {
  return join(bundleDirectory(home, id), SKILL_FILE);
}

/**
 * The SKILL.md that a skill link should name for the run in `directory`: the SKILL.md of the bundle `sdlc` runs there, which is the
 * bundle of the nearest `.sdlc/binding.json` at or above it, otherwise the bundle `<home>/current.json` names, otherwise (no binding and
 * no current bundle, which only a direct run of a bundle's CLI can reach) the SKILL.md of the running sdlc itself.
 */
export async function expectedSkillTarget(home: string, directory: string = repositoryStartingDirectory()): Promise<string> {
  for (let current = resolve(directory); ; current = dirname(current)) {
    const reading = await readBinding(current).catch(() => ({ status: 'unbound' as const }));
    if (reading.status === 'bound') {
      const { sdlc } = reading.binding;
      // WI-0367: a checkout binding links the checkout's own SKILL.md.
      return isCheckoutSdlc(sdlc) ? join(namedCheckout(current, sdlc.directory).directory, SKILL_FILE) : bundleSkillPath(home, sdlc.id);
    }
    if (dirname(current) === current) break;
  }
  try {
    const document = JSON.parse(await readFile(join(home, 'current.json'), 'utf8')) as { id?: unknown };
    if (isBundleId(document.id)) return bundleSkillPath(home, document.id);
  } catch {
    // No current bundle: fall through to the running sdlc.
  }
  return join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), SKILL_FILE);
}

/** Make `<dir>/SKILL.md` a link to `target`. A link elsewhere is replaced, a regular file is refused unless `force` (then backed up). */
export async function linkSkill(directory: string, target: string, force: boolean): Promise<LinkOutcome> {
  const file = join(directory, SKILL_FILE);
  const kind = await pathKind(file);
  if (kind === 'file' && !force) {
    throw new SkillRefusal(`sdlc: ${file} is a regular file, not a link; fix: sdlc skill install --dir ${directory} --force`);
  }
  if (kind === 'directory' || kind === 'other') {
    throw new SkillRefusal(`sdlc: ${file} is not a file or a link; fix: remove it, then run sdlc skill install --dir ${directory}`);
  }
  if (kind === 'link' && (await linkTarget(file)) === target) return 'unchanged';
  await mkdir(directory, { recursive: true });
  if (kind === 'file') await copyFile(file, join(directory, SKILL_BACKUP));
  const temporary = join(directory, `.SKILL.md.${process.pid}.tmp`);
  await rm(temporary, { force: true });
  await symlink(target, temporary);
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return kind === 'missing' ? 'created' : 'replaced';
}

/** A refusal of `skill install` that the command reports as one line and exit status 1. */
export class SkillRefusal extends DiscoveryError {}

/** The state of `<dir>/SKILL.md` against the SKILL.md `expected`. `target` is where a stale link points. */
export async function skillState(directory: string, expected: string): Promise<{ readonly state: SkillState; readonly target?: string }> {
  if ((await pathKind(directory)) === 'missing') return { state: 'missing' };
  const file = join(directory, SKILL_FILE);
  const kind = await pathKind(file);
  if (kind === 'missing') return { state: 'missing' };
  if (kind === 'link') {
    const target = await linkTarget(file);
    return target === expected ? { state: 'current' } : { state: 'stale', target };
  }
  return { state: 'copy' };
}

/**
 * The `skill:<dir>` check of one remembered directory, with the exact messages and fixes of `skill status`. `bound` names what
 * the repository is bound to, a bundle or a checkout.
 */
export async function skillCheck(directory: string, expected: string, bound: 'bundle' | 'checkout' = 'bundle'): Promise<SkillCheck> {
  const name = `skill:${directory}`;
  const { state, target } = await skillState(directory, expected);
  if (state === 'current') return { name, status: 'ok', message: `${directory}/SKILL.md is current`, fix: null };
  if (state === 'stale') return { name, status: 'warn', message: `${directory}/SKILL.md links into ${target}, not the bound ${bound}`, fix: `sdlc skill install --dir ${directory}` };
  if (state === 'copy') return { name, status: 'warn', message: `${directory}/SKILL.md is a regular file, not a link`, fix: `sdlc skill install --dir ${directory} --force` };
  return { name, status: 'warn', message: `skill directory ${directory} is missing`, fix: `sdlc skill install --dir ${directory}` };
}

/** The checks of every remembered directory, in the order of `<home>/skills.json`. */
export async function skillChecks(home: string, directory: string = repositoryStartingDirectory()): Promise<SkillCheck[]> {
  const directories = await readSkillDirectories(home);
  if (directories.length === 0) return [];
  const expected = await expectedSkillTarget(home, directory);
  // A target outside the sdlc home is a checkout's.
  const bound = expected.startsWith(`${resolve(home)}${sep}`) ? 'bundle' : 'checkout';
  const checks: SkillCheck[] = [];
  for (const entry of directories) checks.push(await skillCheck(entry, expected, bound));
  return checks;
}

/**
 * Link every remembered directory to the SKILL.md of the bundle `id` of `home` (`use`, `bind` and `bundle install` call it after their
 * own work has succeeded). A directory that has been deleted, and one whose SKILL.md is a regular file, is left as it is; an existing
 * directory without a SKILL.md gets the link. Nothing is printed and no error is raised: a failure here never changes the exit status
 * or the output of the command that called it (`skill status` then reports the directory).
 */
export async function relinkRememberedSkills(id: string, home: string = resolveBundleHome()): Promise<void> {
  if (isBundleId(id)) await relinkRememberedSkillsTo(bundleSkillPath(home, id), home);
}

/** As {@link relinkRememberedSkills}, to the SKILL.md at `target` (a checkout's, WI-0367). */
export async function relinkRememberedSkillsTo(target: string, home: string = resolveBundleHome()): Promise<void> {
  try {
    const directories = await readSkillDirectories(home);
    for (const directory of directories) {
      try {
        if ((await pathKind(directory)) !== 'directory') continue;
        if ((await pathKind(join(directory, SKILL_FILE))) === 'file') continue;
        await linkSkill(directory, target, false);
      } catch {
        // This directory cannot be linked; the others still are.
      }
    }
  } catch {
    // An unreadable record is reported by `skill status` and `doctor`, never by the command that re-links.
  }
}
