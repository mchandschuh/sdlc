import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveBundleHome } from './bundle-install.js';
import { DiscoveryError } from './discovery.js';
import { BINDING_PATH, LEGACY_PIN_PATH, bundleDirectory, isCheckoutSdlc, readBinding } from './repository-binding.js';
import { readRegistryFile, registeredRoots } from './repository-registry.js';

const execFileAsync = promisify(execFile);

/** The sdlc notice in the repository root: a byte copy of `scripts/notice-template.md`, which states the terms of the files sdlc writes into the repository. */
export const NOTICE_PATH = 'SDLC-NOTICE.md';
/** The template of the notice, relative to an sdlc root (a checkout or an installed bundle). */
export const NOTICE_TEMPLATE_PATH = 'scripts/notice-template.md';
/** The one line that identifies an sdlc notice: a file without it is never replaced. */
export const NOTICE_MARKER = '<!-- SDLC-REPOSITORY-NOTICE v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it. -->';

export function isNotice(text: string): boolean {
  return text.split('\n').includes(NOTICE_MARKER);
}

export interface NoticeProblem {
  readonly problem: string;
  readonly fix: string;
}

async function gitResult(root: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string }> {
  const environment = { ...process.env };
  for (const name of Object.keys(environment)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM' && name !== 'GIT_CONFIG_GLOBAL') delete environment[name];
  try {
    return { ok: true, stdout: (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: environment })).stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

/** What keeps Git from showing or exporting the notice, or undefined: an ignore rule of any source, or the export-ignore attribute. `scripts/git_hooks.mjs` holds the same check. */
export async function noticeHiddenBy(root: string): Promise<NoticeProblem | undefined> {
  if ((await gitResult(root, ['check-ignore', '--no-index', '--quiet', '--', NOTICE_PATH])).ok) {
    const rule = (await gitResult(root, ['check-ignore', '--no-index', '--verbose', '--', NOTICE_PATH])).stdout.split('\t')[0];
    return { problem: `${NOTICE_PATH} is ignored by the Git ignore rule ${rule}`, fix: `remove that rule, or add the line !/${NOTICE_PATH} after it` };
  }
  if (/: export-ignore: set$/u.test((await gitResult(root, ['check-attr', 'export-ignore', '--', NOTICE_PATH])).stdout.trim())) {
    return { problem: `${NOTICE_PATH} has the Git attribute export-ignore, so an archive of the repository would lack it`, fix: `remove the attribute, or add the line /${NOTICE_PATH} -export-ignore after it in .gitattributes` };
  }
  return undefined;
}

/** The index flags that make Git overlook a change or the absence of the notice: skip-worktree (also set by a sparse checkout) and assume-unchanged. */
export async function noticeIndexFlag(root: string): Promise<NoticeProblem | undefined> {
  const tag = (await gitResult(root, ['ls-files', '-v', '--', NOTICE_PATH])).stdout[0];
  if (tag === undefined) return undefined;
  if (tag.toUpperCase() === 'S') return { problem: `${NOTICE_PATH} has the index flag skip-worktree, so Git overlooks changes to it`, fix: `git update-index --no-skip-worktree -- ${NOTICE_PATH} (and include it in a sparse checkout)` };
  if (tag !== tag.toUpperCase()) return { problem: `${NOTICE_PATH} has the index flag assume-unchanged, so Git overlooks changes to it`, fix: `git update-index --no-assume-unchanged -- ${NOTICE_PATH}` };
  return undefined;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The text of a file with LF line ends (a checkout may have converted them), or undefined when it cannot be read. */
async function fileText(path: string): Promise<string | undefined> {
  return (await readFile(path, 'utf8').catch(() => undefined))?.replaceAll('\r\n', '\n');
}

/** A command that writes the notice of the installation in `directory` into the repository root `root`; `cat`, because `cp` would copy the read-only mode of a bundle's files. */
function noticeCopyCommand(directory: string, root: string): string {
  const word = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
  return `cat ${word(join(directory, NOTICE_TEMPLATE_PATH))} > ${word(join(root, NOTICE_PATH))}`;
}

/** The refusals before the notice is written: a file of the repository's own at the path, in the working tree, and a Git setting that hides the path. */
export async function checkNoticePath(root: string): Promise<void> {
  const existing = await fileText(join(root, NOTICE_PATH));
  if (existing !== undefined && !isNotice(existing)) throw new DiscoveryError(`${NOTICE_PATH} in ${root} is not an sdlc notice (it lacks the marker line of ${NOTICE_TEMPLATE_PATH}), so it is never replaced; fix: move or remove it, and run the command again`);
  const hidden = await noticeHiddenBy(root);
  if (hidden !== undefined) throw new DiscoveryError(`${hidden.problem}, but it must stay visible in the repository; fix: ${hidden.fix}, and run the command again`);
}

/** Write `template` as the notice into the working tree of `root` when it lacks it or holds another; true when it was written. Call checkNoticePath first. */
export async function writeNotice(root: string, template: string): Promise<boolean> {
  if (await fileText(join(root, NOTICE_PATH)) === template) return false;
  await writeFile(join(root, NOTICE_PATH), template, 'utf8');
  return true;
}

/** The commands that set up, repair, inspect or remove an installation: they run without the notice, which some of them write. */
const EXEMPT_COMMANDS = new Set(['bind', 'bootstrap', 'bundle', 'completion', 'doctor', 'hook', 'migrate', 'skill', 'unbind', 'uninstall', 'use', 'version']);

/** The root of the working tree that holds `directory`, found without running Git. */
function workingTreeOf(directory: string): string | undefined {
  for (let current = resolve(directory); ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return undefined;
  }
}

async function isSdlcWorkingTree(root: string): Promise<boolean> {
  const name = async (directory: string): Promise<unknown> => {
    try {
      return (JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { name?: unknown }).name;
    } catch {
      return undefined;
    }
  };
  const own = await name(ROOT);
  return own !== undefined && own === await name(root) && existsSync(join(root, 'schemas'));
}

export interface NoticeFinding {
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

/** Whether the history of HEAD ever held the notice, so that deleting the binding and the notice does not end the requirement. */
async function everHeldNotice(root: string): Promise<boolean> {
  return (await gitResult(root, ['log', '-1', '--format=%H', 'HEAD', '--', NOTICE_PATH])).stdout.trim() !== '';
}

/**
 * The check every `sdlc` command makes before it runs: the repository that holds `directory` has the sdlc notice in its root, as sdlc
 * wrote it. A problem is an error in a repository bound to a bundle that ships the notice, and in every repository that has the notice or
 * whose history had it, so removing the binding does not end the requirement. In a repository that never had it and that is registered,
 * bound to a checkout or in the legacy layout it is a warning, because an sdlc that predates the notice set it up. Git runs only when the
 * notice is missing or changed; `sdlc doctor` and the pre-commit hook check that Git tracks the notice and does not hide it.
 */
export async function noticeFinding(args: readonly string[], directory: string): Promise<NoticeFinding | undefined> {
  const command = args[0];
  if (command === undefined || command.startsWith('-') || EXEMPT_COMMANDS.has(command) || args.includes('--help') || args.includes('-h')) return undefined;
  const root = workingTreeOf(directory);
  if (root === undefined || await isSdlcWorkingTree(root)) return undefined;
  let bound = false;
  let installation = ROOT;
  if (existsSync(join(root, BINDING_PATH))) {
    const reading = await readBinding(root).catch(() => undefined);
    if (reading?.status === 'bound' && !isCheckoutSdlc(reading.binding.sdlc)) {
      bound = true;
      installation = bundleDirectory(resolveBundleHome(), reading.binding.sdlc.id);
    }
  }
  const template = await fileText(join(installation, NOTICE_TEMPLATE_PATH));
  if (template === undefined) return undefined;
  const text = await fileText(join(root, NOTICE_PATH));
  if (text === template) return undefined;
  const severity: NoticeFinding['severity'] = bound || text !== undefined || await everHeldNotice(root) ? 'error' : 'warning';
  if (severity === 'warning' && !existsSync(join(root, BINDING_PATH)) && !existsSync(join(root, LEGACY_PIN_PATH))) {
    const registry = await readRegistryFile().catch(() => undefined);
    if (registry === undefined || !registeredRoots(registry).some((entry) => entry.root === root)) return undefined;
  }
  const problem = text === undefined
    ? `${NOTICE_PATH}, the terms of the files sdlc writes, is missing from the repository root ${root}`
    : `${NOTICE_PATH} in ${root} is not the notice of the sdlc this repository uses: it was changed, or another version wrote it`;
  return { severity, message: `sdlc: ${severity === 'warning' ? 'warning: ' : ''}${problem}; fix: ${noticeCopyCommand(installation, root)} and commit it` };
}
