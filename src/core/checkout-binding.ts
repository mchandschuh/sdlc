import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DiscoveryError } from './discovery.js';

/**
 * WI-0367: the checkout form of `.sdlc/binding.json`, which names a local sdlc checkout in place of a bundle: how its directory is
 * resolved, when that directory can run, the approval that lets it run on this machine, and the lines that refuse it.
 * scripts/sdlc-shim.mjs imports no sdlc module, so it holds the same rules and the same lines: change both together.
 */

export const CHECKOUT_APPROVALS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/checkout-approvals/v1';
export const CHECKOUT_APPROVALS_FILE = 'checkout-approvals.json';

/** The package name every sdlc checkout has. */
const PACKAGE_NAME = 'sdlc';

/** The members a checkout binding must not have: they belong to a fixed version. */
const FIXED_VERSION_MEMBERS = ['commit', 'tag', 'version'];

/** Git variables that point a Git process at a repository; a hook exports some of them. */
const LOCATING_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
] as const;

/** The findings of a `sdlc` member that has a `kind`: empty for a valid checkout form. */
export function checkoutFindings(sdlc: Readonly<Record<string, unknown>>): string[] {
  if (sdlc.kind !== 'checkout') return [`$.sdlc.kind must be "checkout", the only kind a binding names: ${JSON.stringify(sdlc.kind)}.`];
  const findings: string[] = [];
  for (const name of Object.keys(sdlc)) {
    if (name === 'kind' || name === 'directory') continue;
    findings.push(FIXED_VERSION_MEMBERS.includes(name)
      ? `$.sdlc.${name} is not allowed beside kind "checkout", which runs whatever the checkout holds; to bind a fixed version run \`sdlc install <version>\`.`
      : `$.sdlc.${name} is not a property of the checkout form.`);
  }
  if (Object.hasOwn(sdlc, 'directory') && (typeof sdlc.directory !== 'string' || sdlc.directory === '')) findings.push('$.sdlc.directory must be a non-empty string.');
  return findings;
}

/** One read-only Git command in `directory`; its standard output, or undefined when Git fails. */
function readGit(directory: string, args: readonly string[]): string | undefined {
  const environment: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const name of LOCATING_VARIABLES) delete environment[name];
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: environment, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The main checkout of the repository that holds `root`: for a linked worktree, the checkout of the common Git directory; `root`
 * itself when it is in no Git repository.
 */
export function mainCheckoutOf(root: string): string {
  const listing = readGit(root, ['worktree', 'list', '--porcelain']);
  const entry = listing?.split('\n\n')[0]?.split('\n') ?? [];
  const first = entry.find((line) => line.startsWith('worktree '));
  if (first === undefined) return realPath(root);
  if (entry.includes('bare')) return realPath(readGit(root, ['rev-parse', '--show-toplevel'])?.trim() || root);
  return realPath(first.slice('worktree '.length));
}

/**
 * The directory a checkout binding names, resolved: without one the main checkout of the repository itself, `~/…` below the user's
 * home directory, an absolute path as it is, and a relative one against the main checkout. An existing directory has its symbolic
 * links resolved.
 */
export function resolveCheckoutDirectory(directory: string | undefined, mainCheckout: string): string {
  if (directory === undefined) return realPath(mainCheckout);
  if (directory === '~' || directory.startsWith('~/')) return realPath(join(homedir(), directory.slice(1)));
  return realPath(isAbsolute(directory) ? directory : resolve(mainCheckout, directory));
}

/** Whether `directory` is a Git checkout of the sdlc package. */
export function isSdlcCheckout(directory: string): boolean {
  if (!existsSync(join(directory, '.git')) || !existsSync(join(directory, 'bin', 'cli.js'))) return false;
  try {
    return (JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: unknown }).name === PACKAGE_NAME;
  } catch {
    return false;
  }
}

/**
 * Why the checkout at `directory` cannot run, as the one line that names it and the fix, or undefined when it can: it does not
 * exist, it is not an sdlc checkout, or it has no build. `self` says that the binding names no directory, the repository itself.
 */
export function checkoutProblem(directory: string, self = false): string | undefined {
  let isDirectory = false;
  try {
    isDirectory = statSync(directory).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) return `the checkout directory ${directory} does not exist; fix: put a built sdlc checkout there, or name another one with sdlc bind --checkout <directory>.`;
  if (!isSdlcCheckout(directory)) {
    return self
      ? `the repository ${directory} is not an sdlc checkout, so its binding cannot name itself; fix: name an sdlc checkout with sdlc bind --checkout <directory>.`
      : `${directory} is not an sdlc checkout (a Git checkout of the package ${PACKAGE_NAME} with bin/cli.js); fix: name the directory of one with sdlc bind --checkout <directory>.`;
  }
  const entry = join(directory, 'dist', 'cli', 'main.js');
  if (!existsSync(entry)) return `the checkout ${directory} has no build (${entry} is missing); fix: run yarn install and yarn build in ${directory}.`;
  return undefined;
}

/** `text` as one word of a shell command line. */
function shellWord(text: string): string {
  return /^[A-Za-z0-9_./~+@:,=-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The line that refuses a checkout that is not approved for the repository, naming the command that approves it. */
export function unapprovedLine(repository: string, checkout: string, asGiven: string | undefined): string {
  return `the repository ${repository} is not approved to run the checkout ${checkout} on this machine; fix: if you trust that checkout, run \`sdlc bind --checkout${asGiven === undefined ? '' : ` ${shellWord(asGiven)}`}\` in the repository.`;
}

export interface CheckoutApproval {
  /** The resolved path of the main checkout of the repository. */
  readonly repository: string;
  /** The resolved path of the checkout directory. */
  readonly checkout: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isClosed(value: Record<string, unknown>, members: readonly string[]): boolean {
  return Object.keys(value).length === members.length && members.every((name) => Object.hasOwn(value, name));
}

/** The approvals of the sdlc home: none without the file; a file that is not of the schema is a one-line error that names it. */
export async function readApprovals(home: string): Promise<CheckoutApproval[]> {
  const path = join(home, CHECKOUT_APPROVALS_FILE);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const valid = isObject(value) && isClosed(value, ['schema', 'approvals']) && value.schema === CHECKOUT_APPROVALS_SCHEMA && Array.isArray(value.approvals)
    && value.approvals.every((entry) => isObject(entry) && isClosed(entry, ['repository', 'checkout'])
      && [entry.repository, entry.checkout].every((member) => typeof member === 'string' && member.startsWith('/')));
  if (!valid) throw new DiscoveryError(`the approvals file ${path} is not a valid ${CHECKOUT_APPROVALS_SCHEMA} document; fix or remove it, then approve again with sdlc bind --checkout.`);
  return (value as { approvals: CheckoutApproval[] }).approvals;
}

export async function isApproved(home: string, repository: string, checkout: string): Promise<boolean> {
  const approval = { repository: realPath(repository), checkout: realPath(checkout) };
  return (await readApprovals(home)).some((entry) => entry.repository === approval.repository && entry.checkout === approval.checkout);
}

async function writeApprovals(home: string, approvals: readonly CheckoutApproval[]): Promise<void> {
  const path = join(home, CHECKOUT_APPROVALS_FILE);
  await mkdir(home, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ schema: CHECKOUT_APPROVALS_SCHEMA, approvals }, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/**
 * Approve `checkout` for `repository` in the sdlc home `home`, both as resolved paths; an approval that is there is left as it is.
 * The result takes back what the call added, for a bind whose commit fails; it is undefined when the approval was there.
 */
export async function approveCheckout(home: string, repository: string, checkout: string): Promise<(() => Promise<void>) | undefined> {
  const approval = { repository: realPath(repository), checkout: realPath(checkout) };
  const same = (entry: CheckoutApproval): boolean => entry.repository === approval.repository && entry.checkout === approval.checkout;
  const approvals = await readApprovals(home);
  if (approvals.some(same)) return undefined;
  const path = join(home, CHECKOUT_APPROVALS_FILE);
  const existed = existsSync(path);
  await writeApprovals(home, [...approvals, approval]);
  return async () => {
    const rest = (await readApprovals(home)).filter((entry) => !same(entry));
    if (rest.length === 0 && !existed) await rm(path, { force: true });
    else await writeApprovals(home, rest);
  };
}

/** The checkout a binding names, as it applies to one repository. */
export interface NamedCheckout {
  /** The main checkout of the repository. */
  readonly repository: string;
  /** The resolved checkout directory. */
  readonly directory: string;
  /** The `directory` as the binding gives it; undefined for the repository's binding to itself. */
  readonly asGiven: string | undefined;
}

/** The checkout that the checkout binding of the repository whose working tree holds `root` names. */
export function namedCheckout(root: string, directory: string | undefined): NamedCheckout {
  const repository = mainCheckoutOf(root);
  return { repository, directory: resolveCheckoutDirectory(directory, repository), asGiven: directory };
}

/**
 * Why a named checkout must not run, as one line, or undefined: the three checks of {@link checkoutProblem} come first, then the
 * approval of the sdlc home `home`.
 */
export async function checkoutRefusal(named: NamedCheckout, home: string): Promise<string | undefined> {
  const problem = checkoutProblem(named.directory, named.asGiven === undefined);
  if (problem !== undefined) return problem;
  return (await isApproved(home, named.repository, named.directory)) ? undefined : unapprovedLine(named.repository, named.directory, named.asGiven);
}

export interface CheckoutState {
  /** The `version` of the checkout's package.json. */
  readonly version: string;
  /** The commit of its HEAD. */
  readonly commit: string;
  /** Whether its working tree has uncommitted changes. */
  readonly dirty: boolean;
}

/** What the sdlc checkout at `directory` holds now. */
export function checkoutState(directory: string): CheckoutState {
  const version = (JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { version: string }).version;
  const commit = readGit(directory, ['rev-parse', '--verify', 'HEAD'])?.trim();
  const status = readGit(directory, ['status', '--porcelain', '--untracked-files=normal']);
  if (commit === undefined || status === undefined) throw new DiscoveryError(`the commit of the checkout ${directory} cannot be read; fix: make it a Git checkout with a commit.`);
  return { version, commit, dirty: status.trim() !== '' };
}
