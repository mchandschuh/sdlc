import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { BUNDLE_MANIFEST, resolveBundleHome, verifyBundleDirectory } from './bundle-install.js';
import { DiscoveryError } from './discovery.js';
import { findLegacyLinks } from './legacy-migration.js';
import { INIT_SCRIPT_PATH, INIT_SH_PATH } from './repository-bind.js';
import { NOTICE_PATH, NOTICE_TEMPLATE_PATH, noticeHiddenBy, noticeIndexFlag } from './repository-notice.js';
import { checkoutRefusal, mainCheckoutOf, namedCheckout, type NamedCheckout } from './checkout-binding.js';
import { BINDING_PATH, isCheckoutSdlc, parseBinding, type BundleBinding, type RepositoryBinding } from './repository-binding.js';
import { repositoryIdentity } from './repository-identity.js';
import { readRegistryFile } from './repository-registry.js';
import { skillChecks } from './skill-links.js';

const execFileAsync = promisify(execFile);

/**
 * `sdlc doctor [--verify]` (WI-0287, WI-0299): one line per check of the binding, the init script, the source, the bundle, the hooks,
 * the agents, the registry, PATH and node. A binding that names a checkout (WI-0367) has the same checks, read from the checkout.
 */

export const DOCTOR_CHECKS = ['binding', 'init', 'source', 'bundle', 'hooks', 'agents', 'registry', 'PATH', 'node'] as const;
export type DoctorCheckName = (typeof DOCTOR_CHECKS)[number];

/** WI-0331: after the nine checks come `launch`, `notice` and one `skill:<dir>` check for each remembered skill directory. */
export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  readonly name: string;
  readonly status: DoctorStatus;
  /** What was found when ok; otherwise the problem. */
  readonly message: string;
  /** How to fix it; present only when not ok. */
  readonly fix?: string;
}

/** The entry of the cli-checks/v1 document of a check: `fix` is null for an `ok` check. */
export function checkEntry(check: DoctorCheck): { name: string; status: DoctorStatus; message: string; fix: string | null } {
  return { name: check.name, status: check.status, message: check.message, fix: check.status === 'ok' ? null : check.fix ?? null };
}

export interface DoctorOptions {
  readonly verify?: boolean;
  readonly home?: string;
  readonly homeDirectory?: string;
  readonly path?: string;
  readonly nodeVersion?: string;
}

const MANAGED_START = '# >>> sdlc managed hook >>>';
const MANAGED_END = '# <<< sdlc managed hook <<<';
const SHIM_HOOKS = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'] as const;
export const INIT_EVAL = 'eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"';

function fail(name: string, message: string, fix: string): DoctorCheck {
  return { name, status: 'fail', message, fix };
}

function pass(name: string, message: string): DoctorCheck {
  return { name, status: 'ok', message };
}

function warn(name: string, message: string, fix: string): DoctorCheck {
  return { name, status: 'warn', message, fix };
}

/** One output line of a check: `<name>: ok (<found>)`, `<name>: warn: <problem>; fix: <fix>` or, for a failure, `<name>: <problem>; fix: <fix>`. */
export function checkLine(check: DoctorCheck): string {
  if (check.status === 'ok') return `${check.name}: ok (${check.message})`;
  return check.status === 'warn' ? `${check.name}: warn: ${check.message}; fix: ${check.fix}` : `${check.name}: ${check.message}; fix: ${check.fix}`;
}

async function gitOutput(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const environment = { ...process.env };
    for (const name of Object.keys(environment)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM' && name !== 'GIT_CONFIG_GLOBAL') delete environment[name];
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', env: environment })).stdout;
  } catch {
    return undefined;
  }
}

/** The root of the working tree that holds the working directory, or the working directory itself outside a repository. */
async function repositoryRoot(): Promise<string> {
  const top = (await gitOutput(process.cwd(), ['rev-parse', '--show-toplevel']))?.trim();
  return top === undefined || top === '' ? process.cwd() : top;
}

/** What the checks of a bundle binding read: the binding, or why there is none. */
type BindingState = { readonly binding: BundleBinding } | { readonly problem: string };

async function readWorkingBinding(root: string): Promise<{ readonly binding: RepositoryBinding } | { readonly problem: string }> {
  const path = join(root, BINDING_PATH);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { problem: `${path} does not exist, so this repository is bound to no sdlc bundle` };
  }
  try {
    return { binding: parseBinding(text, path) };
  } catch (error) {
    return { problem: error instanceof DiscoveryError ? error.message : String(error) };
  }
}

/** Whether `version` satisfies the comparators of `range`: `>=`, `>`, `<=`, `<`, `=`, `^`, `~`, partial versions and `x`, joined by spaces (and) and `||` (or). */
export function satisfiesRange(version: string, range: string): boolean {
  const parse = (text: string): number[] => text.replace(/^v/u, '').split('-')[0]!.split('.').map((part) => (/^[0-9]+$/u.test(part) ? Number.parseInt(part, 10) : Number.NaN));
  const actual = parse(version);
  const compare = (left: number[], right: number[]): number => {
    for (let index = 0; index < 3; index += 1) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  };
  const comparator = (text: string): boolean => {
    const match = /^(>=|<=|>|<|=|\^|~)?\s*v?([0-9]+|[xX*])(?:\.([0-9]+|[xX*]))?(?:\.([0-9]+|[xX*]))?(?:-[0-9A-Za-z.-]+)?$/u.exec(text);
    if (!match) throw new DiscoveryError(`cannot read the range ${JSON.stringify(range)}`);
    const parts = [match[2], match[3], match[4]].map((part) => (part === undefined || /^[xX*]$/u.test(part) ? undefined : Number.parseInt(part, 10)));
    const known = parts.filter((part) => part !== undefined).length;
    const base = parts.map((part) => part ?? 0);
    const operator = match[1] ?? '=';
    if (known === 0) return true;
    const upper = (): number[] => {
      if (known === 1) return [base[0]! + 1, 0, 0];
      if (known === 2) return [base[0]!, base[1]! + 1, 0];
      return [base[0]!, base[1]!, base[2]! + 1];
    };
    switch (operator) {
      case '>=': return compare(actual, base) >= 0;
      case '>': return known === 3 ? compare(actual, base) > 0 : compare(actual, upper()) >= 0;
      case '<=': return known === 3 ? compare(actual, base) <= 0 : compare(actual, upper()) < 0;
      case '<': return compare(actual, base) < 0;
      case '~': return compare(actual, base) >= 0 && compare(actual, known === 1 ? [base[0]! + 1, 0, 0] : [base[0]!, base[1]! + 1, 0]) < 0;
      case '^': {
        const limit = base[0]! > 0 || known === 1 ? [base[0]! + 1, 0, 0] : base[1]! > 0 || known === 2 ? [0, base[1]! + 1, 0] : [0, 0, base[2]! + 1];
        return compare(actual, base) >= 0 && compare(actual, limit) < 0;
      }
      default: return compare(actual, base) >= 0 && compare(actual, upper()) < 0;
    }
  };
  return range.split('||').some((alternative) => {
    const tokens = alternative.replace(/(>=|<=|>|<|=|\^|~)\s+/gu, '$1').trim().split(/\s+/u).filter(Boolean);
    return tokens.length === 0 || tokens.every(comparator);
  });
}

/** `init` (WI-0299, WI-0331): the repository tracks its init scripts, `scripts/init.mjs` and the sourceable `scripts/init.sh`. Reads the index only. */
async function checkInit(root: string, state: BindingState): Promise<DoctorCheck> {
  if ('problem' in state) return fail('init', 'there is no valid binding, so the repository init script cannot be checked', 'bind the repository first (see the binding line)');
  const listed = (await gitOutput(root, ['ls-files', '--', INIT_SCRIPT_PATH, INIT_SH_PATH]))?.split('\n') ?? [];
  if (!listed.includes(INIT_SCRIPT_PATH)) {
    return fail('init', `${join(root, INIT_SCRIPT_PATH)} is not tracked, so a clone has no script of its own that installs the bundle ${state.binding.sdlc.id} and puts sdlc on the PATH`, `run: sdlc bind ${state.binding.sdlc.id} (it adds ${INIT_SCRIPT_PATH} in one commit), or run scripts/install.mjs --bind from an sdlc checkout`);
  }
  if (!listed.includes(INIT_SH_PATH)) {
    return fail('init', `${join(root, INIT_SH_PATH)} is not tracked, so a clone cannot put sdlc on the PATH of its terminal with: . ${INIT_SH_PATH}`, `run: sdlc bind ${state.binding.sdlc.id} (it adds ${INIT_SH_PATH} beside ${INIT_SCRIPT_PATH} in one commit), or run scripts/install.mjs --bind from an sdlc checkout`);
  }
  return pass('init', `${INIT_SCRIPT_PATH} is tracked; evaluate it in a clone with: eval "$(node ${INIT_SCRIPT_PATH})"; ${INIT_SH_PATH} is tracked; source it with: . ${INIT_SH_PATH}`);
}

/** `source` (WI-0299): the binding lists an archive or a source URL, a route by which a clone can obtain the bound bundle. No network is used. */
function checkSource(state: BindingState): DoctorCheck {
  if ('problem' in state) return fail('source', 'there is no valid binding to name the source of the bundle', 'bind the repository first (see the binding line)');
  const { source, archives } = state.binding.sdlc;
  if (archives.length > 0) return pass('source', `the binding lists ${archives.length === 1 ? 'an archive' : `${archives.length} archives`} (${archives[0]!.url}); whether it is still served is not checked`);
  if (source.url !== undefined) return pass('source', `the binding names the source ${source.url} at commit ${source.commit}; whether the remote still holds the commit is not checked`);
  return fail('source', `the binding lists no archive and no source URL, so the bundle ${state.binding.sdlc.id} can be installed only from an sdlc checkout that holds the bound commit ${source.commit}`, `bind from an sdlc checkout whose origin remote holds the commit (run scripts/install.mjs --bind there), or evaluate in a clone: node ${INIT_SCRIPT_PATH} --sdlc <checkout that holds ${source.commit}>`);
}

async function checkBundle(state: BindingState, home: string, verify: boolean): Promise<DoctorCheck> {
  if ('problem' in state) return fail('bundle', 'there is no valid binding to name the bundle', 'bind the repository first (see the binding line)');
  const { id, hash } = state.binding.sdlc;
  const directory = join(home, id);
  let manifest: { id?: unknown; hash?: unknown };
  try {
    manifest = JSON.parse(await readFile(join(directory, BUNDLE_MANIFEST), 'utf8')) as { id?: unknown; hash?: unknown };
  } catch {
    return fail('bundle', `the bundle ${id} the binding names is not installed in ${home}`, `install it with scripts/install.mjs from a checkout of sdlc ${state.binding.sdlc.version}, or run doctor through a bundle that is installed`);
  }
  if (manifest.id !== id || manifest.hash !== hash) {
    return fail('bundle', `${directory}/bundle.json has the id ${String(manifest.id)} and hash ${String(manifest.hash)}, not the binding's ${id} and ${hash}`, 'reinstall the bundle with scripts/install.mjs, or rebind the repository with: sdlc bind <id>');
  }
  if (verify) {
    const verification = await verifyBundleDirectory(directory);
    if (verification.findings.length > 0) {
      return fail('bundle', `bundle ${id} is not intact: ${verification.findings[0]}${verification.findings.length > 1 ? ` (and ${verification.findings.length - 1} more)` : ''}`, 'reinstall the bundle: make it writable (chmod -R u+w), remove it, and run scripts/install.mjs again');
    }
    return pass('bundle', `bundle ${id} is installed and every listed file has the bytes of its manifest`);
  }
  return pass('bundle', `bundle ${id} is installed; its manifest has the binding's id and hash`);
}

/** `self` names the repository's own hooks too: the dispatch blocks the installer writes in the sdlc repository (WI-0367). */
async function checkHooks(root: string, self = false): Promise<DoctorCheck> {
  const gitPath = (await gitOutput(root, ['rev-parse', '--git-path', 'hooks']))?.trim();
  if (gitPath === undefined || gitPath === '') return fail('hooks', `${root} has no Git hooks directory`, 'run the command in a Git repository');
  const directory = resolve(root, gitPath);
  const missing: string[] = [];
  for (const name of SHIM_HOOKS) {
    let content = '';
    try {
      content = await readFile(join(directory, name), 'utf8');
    } catch {
      content = '';
    }
    const start = content.indexOf(MANAGED_START);
    const end = start < 0 ? -1 : content.indexOf(MANAGED_END, start);
    const block = end < 0 ? '' : content.slice(start, end);
    // The sdlc repository's own post-checkout block starts nothing; its other three blocks call its dispatcher.
    const own = self && end >= 0 && (name === 'post-checkout' || block.includes(`git_hooks.mjs" dispatch "${name}"`));
    if (end < 0 || (!own && !block.includes(`bin/sdlc.mjs" hook ${name}`))) missing.push(name);
  }
  if (missing.length > 0) return fail('hooks', `the ${missing.join(', ')} hook${missing.length > 1 ? 's' : ''} in ${directory} ${missing.length > 1 ? 'have' : 'has'} no managed block that calls the shim`, 'run scripts/install.mjs in the repository to install the hooks');
  return pass('hooks', self ? `the ${SHIM_HOOKS.join(', ')} hooks are the sdlc repository's own` : `the ${SHIM_HOOKS.join(', ')} hooks call the shim`);
}

/**
 * WI-0300: the version-suffixed agent copies that launches from a bundle (WI-0284) left in the `~/.claude/agents` directory of
 * `homeDirectory`: regular files named `<agent><suffix>.md`, where `<agent>` is `sdlc-` followed by lowercase letters and hyphens and
 * `<suffix>` is `-<semVer>-<12 hex>` as the launch derived it from a bundle id (lowercase, each run of other characters one hyphen).
 * A development copy (`-dev-<hex>`, WI-0295), another definition and a file of another name are not copies. A `~/.claude/agents` that
 * is a link, or is missing, holds none: the link is never followed.
 */
const LEFTOVER_COPY = /^sdlc-[a-z]+(?:-[a-z]+)*-[0-9]+-[0-9]+-[0-9]+(?:-[0-9a-z]+)*-[0-9a-f]{12}\.md$/u;

export async function findLeftoverCopies(homeDirectory: string): Promise<string[]> {
  const directory = join(homeDirectory, '.claude', 'agents');
  const status = await lstat(directory).catch(() => undefined);
  if (status === undefined || !status.isDirectory()) return [];
  const found: string[] = [];
  for (const name of (await readdir(directory).catch(() => [] as string[])).sort()) {
    if (!LEFTOVER_COPY.test(name)) continue;
    const entry = await lstat(join(directory, name)).catch(() => undefined);
    if (entry?.isFile() === true) found.push(join(directory, name));
  }
  return found;
}

/** The front-matter `name` of an agent definition, or undefined when it has none. */
function definitionName(text: string): string | undefined {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1];
  const value = front === undefined ? undefined : /^name:[ \t]*(.*?)[ \t]*$/mu.exec(front)?.[1];
  const unquoted = value?.replace(/^(["'])(.*)\1$/u, '$2');
  return unquoted === undefined || unquoted === '' ? undefined : unquoted;
}

/** The definitions of `own` whose front-matter `name` is that of one of the definition files `names`. */
async function shadowingDefinitions(own: string, names: readonly string[]): Promise<string[]> {
  const bound = new Set(names.map((file) => file.slice(0, -'.md'.length)));
  const shadowing: string[] = [];
  for (const file of (await readdir(own).catch(() => [] as string[])).filter((entry) => entry.endsWith('.md')).sort()) {
    const name = definitionName(await readFile(join(own, file), 'utf8').catch(() => ''));
    if (name !== undefined && bound.has(name)) shadowing.push(join(own, file));
  }
  return shadowing;
}

/**
 * `agents` (WI-0300): the bound bundle's `.claude/agents` holds definitions, and the repository's own `.claude/agents` holds none whose
 * front-matter `name` is the name of one of them (Claude Code would use it in place of the bundle's). `~/.claude/agents` is not read
 * except for leftover copies, and a link there does not fail the check.
 */
async function checkAgents(state: BindingState, root: string, home: string, homeDirectory: string): Promise<DoctorCheck> {
  if ('problem' in state) return fail('agents', 'there is no valid binding to name the bundle whose agent definitions a launch loads', 'bind the repository first (see the binding line)');
  const { id } = state.binding.sdlc;
  const directory = join(home, id, '.claude', 'agents');
  const names = (await readdir(directory).catch(() => [] as string[])).filter((file) => file.endsWith('.md')).sort();
  if (names.length === 0) {
    return fail('agents', `the agent definitions of the bound bundle ${id} are missing: ${directory} does not exist or holds no .md definition`, `install the bundle with scripts/install.mjs from a checkout of sdlc ${state.binding.sdlc.version}, or run doctor through a bundle that is installed`);
  }
  const own = join(root, '.claude', 'agents');
  const shadowing = await shadowingDefinitions(own, names);
  if (shadowing.length > 0) {
    return fail('agents', `${shadowing.join(' and ')} would be used in place of the definition of the same name of the bound bundle ${id} (${directory})`, 'rename or remove each file, or give it another front-matter `name`');
  }
  const copies = await findLeftoverCopies(homeDirectory);
  const leftover = copies.length === 0 ? '' : `; ${join(homeDirectory, '.claude', 'agents')} holds ${copies.length} version-suffixed agent cop${copies.length === 1 ? 'y' : 'ies'} of earlier launches that nothing uses, remove ${copies.length === 1 ? 'it' : 'them'} with: sdlc migrate`;
  return pass('agents', `the bound bundle ${id} has ${names.length} agent definition${names.length === 1 ? '' : 's'} in ${directory}, and ${own} shadows none of them${leftover}`);
}

async function checkRegistry(root: string, homeDirectory: string): Promise<DoctorCheck> {
  let identity;
  try {
    identity = await repositoryIdentity(root);
  } catch (error) {
    return fail('registry', error instanceof Error ? error.message : String(error), 'fix the committed binding, then run scripts/install.mjs in the repository');
  }
  let document;
  try {
    document = await readRegistryFile({ homeDirectory });
  } catch (error) {
    return fail('registry', error instanceof Error ? error.message : String(error), 'fix or remove the registry, then run scripts/install.mjs in the repository');
  }
  if (document === undefined) return fail('registry', `the registry ${join(homeDirectory, '.sdlc', 'registry.json')} does not exist`, 'run scripts/install.mjs in the repository to register it');
  if (!(document.repositories[identity.id]?.roots.includes(identity.root) ?? false)) {
    return fail('registry', `the root ${identity.root} is not registered under the repository id ${identity.id}`, 'run scripts/install.mjs in the repository to register it');
  }
  return pass('registry', `${identity.root} is registered under ${identity.id}`);
}

async function firstOnPath(path: string): Promise<string | undefined> {
  for (const entry of path.split(delimiter)) {
    if (entry === '') continue;
    const candidate = join(isAbsolute(entry) ? entry : resolve(entry), 'sdlc');
    try {
      const found = await stat(candidate);
      if (found.isFile() && (found.mode & 0o111) !== 0) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

async function checkPath(home: string, path: string): Promise<DoctorCheck> {
  const expected = join(home, 'bin', 'sdlc');
  const found = await firstOnPath(path);
  const fix = 'run `. scripts/init.sh` in this terminal of a bound repository, and `node scripts/init.mjs --persist --yes` once so that every terminal has it';
  if (found === undefined) return fail('PATH', `no sdlc is on PATH, so the shim ${expected} is not found`, fix);
  const same = found === expected || (await realpath(join(found, '..')).catch(() => found)) === (await realpath(join(expected, '..')).catch(() => expected));
  if (!same) return fail('PATH', `the first sdlc on PATH is ${found}, not the shim ${expected}`, fix);
  return pass('PATH', `the first sdlc on PATH is ${expected}`);
}

function checkNode(state: BindingState, version: string): DoctorCheck {
  if ('problem' in state) return fail('node', 'there is no valid binding to name the Node range', 'bind the repository first (see the binding line)');
  const range = state.binding.sdlc.node;
  try {
    if (satisfiesRange(version, range)) return pass('node', `the running Node satisfies ${range}`);
  } catch (error) {
    return fail('node', error instanceof Error ? error.message : String(error), 'rebind the repository to a bundle with a valid node range: sdlc bind <id>');
  }
  return fail('node', `Node ${version} does not satisfy ${range}, the range the bound bundle needs`, `run sdlc with a Node that satisfies ${range}`);
}

/** `launch` (WI-0331): `~/.claude/agents` is not a link into an sdlc source checkout, which a launch from the bound bundle does not use. */
async function checkLaunch(home: string, homeDirectory: string): Promise<DoctorCheck> {
  const agents = join(homeDirectory, '.claude', 'agents');
  const links = await findLegacyLinks({ home, homeDirectory, path: '' });
  const link = links.find((candidate) => candidate.path === agents);
  if (link === undefined) return pass('launch', `${agents} is not a link into an sdlc source checkout, so a launch uses the agent definitions of the bound bundle`);
  const resolved = await realpath(agents).catch(() => link.target);
  return warn('launch', `${agents} is a link into the sdlc source checkout ${resolved}, which a launch from the bound bundle does not use`, 'sdlc migrate');
}

/** `notice`: the repository tracks the notice of the sdlc it uses in its root, holds it unchanged in the working tree, and no Git setting hides it. */
async function checkNotice(root: string, installation: string, sdlc: string, write: string): Promise<DoctorCheck> {
  const template = await readFile(join(installation, NOTICE_TEMPLATE_PATH), 'utf8').catch(() => undefined);
  if (template === undefined) return pass('notice', `no notice template can be read from ${sdlc}, so ${NOTICE_PATH} is not checked`);
  const hidden = await noticeHiddenBy(root);
  if (hidden !== undefined) return fail('notice', hidden.problem, hidden.fix);
  const tracked = await gitOutput(root, ['show', `:${NOTICE_PATH}`]);
  if (tracked === undefined) return fail('notice', `${NOTICE_PATH} is not tracked in the repository root, so the repository does not state the terms of the files sdlc wrote into it`, write);
  if (tracked !== template) return fail('notice', `${NOTICE_PATH} is not the notice of ${sdlc}`, write);
  const flag = await noticeIndexFlag(root);
  if (flag !== undefined) return fail('notice', flag.problem, flag.fix);
  const text = (await readFile(join(root, NOTICE_PATH), 'utf8').catch(() => undefined))?.replaceAll('\r\n', '\n');
  if (text !== template) return fail('notice', `${NOTICE_PATH} is ${text === undefined ? 'missing from' : 'changed in'} the working tree`, `git restore -- ${NOTICE_PATH}`);
  return pass('notice', `${NOTICE_PATH} is the notice of ${sdlc}, tracked and not ignored`);
}

/** One `skill:<dir>` check for each remembered skill directory (WI-0331), in the order of `<home>/skills.json`. */
async function checkSkills(home: string): Promise<DoctorCheck[]> {
  try {
    return (await skillChecks(home, process.cwd())).map((check) => (check.status === 'ok' ? pass(check.name, check.message) : warn(check.name, check.message, check.fix ?? '')));
  } catch (error) {
    return [warn(`skill:${join(home, 'skills.json')}`, (error instanceof Error ? error.message : String(error)).replace(/^sdlc: /u, '').replace(/; fix: .*$/u, ''), 'remove the file, then run sdlc skill install --dir <dir> again')];
  }
}

/** Whether `root` and `checkout` share their Git common directory: the repository is bound to itself. */
function isOwnCheckout(root: string, checkout: string): boolean {
  return mainCheckoutOf(root) === mainCheckoutOf(checkout);
}

/** The nine checks, `launch` and `notice` of a repository bound to a checkout (WI-0367): no bundle is read, the checkout is what runs. */
async function checkoutChecks(root: string, named: NamedCheckout, home: string, homeDirectory: string, options: DoctorOptions): Promise<DoctorCheck[]> {
  let refusal: string | undefined;
  try {
    refusal = await checkoutRefusal(named, home);
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  const { directory } = named;
  const self = isOwnCheckout(root, directory);
  const binding = refusal === undefined
    ? pass('binding', `a live checkout of sdlc is used: ${directory}`)
    : fail('binding', refusal.replace(/; fix: .*$/u, ''), refusal.replace(/^.*?; fix: /u, ''));
  const noBundle = `no bundle is bound: the checkout ${directory} runs`;

  const agents = join(directory, '.claude', 'agents');
  const names = (await readdir(agents).catch(() => [] as string[])).filter((file) => file.endsWith('.md')).sort();
  const own = join(root, '.claude', 'agents');
  const shadowing = self ? [] : await shadowingDefinitions(own, names);
  const definitions = names.length === 0
    ? fail('agents', `the agent definitions of the bound checkout are missing: ${agents} does not exist or holds no .md definition`, 'name an sdlc checkout that has them: sdlc bind --checkout <directory>')
    : shadowing.length > 0
      ? fail('agents', `${shadowing.join(' and ')} would be used in place of the definition of the same name of the bound checkout (${agents})`, 'rename or remove each file, or give it another front-matter `name`')
      : pass('agents', `the bound checkout has ${names.length} agent definition${names.length === 1 ? '' : 's'} in ${agents}`);

  let range: string | undefined;
  try {
    range = (JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { engines?: { node?: string } }).engines?.node;
  } catch {
    range = undefined;
  }
  const version = options.nodeVersion ?? process.versions.node;
  const node = range === undefined || satisfiesRange(version, range)
    ? pass('node', range === undefined ? 'the bound checkout names no Node range' : `the running Node satisfies ${range}`)
    : fail('node', `Node ${version} does not satisfy ${range}, the range the bound checkout needs`, `run sdlc with a Node that satisfies ${range}`);

  const userAgents = join(homeDirectory, '.claude', 'agents');
  const linked = (await lstat(userAgents).catch(() => undefined))?.isSymbolicLink() === true;
  const resolved = linked ? await realpath(userAgents).catch(() => undefined) : undefined;
  const launch = !linked || resolved === await realpath(agents).catch(() => agents)
    ? pass('launch', `${userAgents} is no link to other agent definitions, so a launch uses those of the bound checkout`)
    : await checkLaunch(home, homeDirectory);

  return [
    binding,
    pass('init', 'a checkout binding has no bundle to install, so a clone needs no init script of its own'),
    pass('source', noBundle),
    pass('bundle', noBundle),
    await checkHooks(root, self),
    definitions,
    await checkRegistry(root, homeDirectory),
    await checkPath(home, options.path ?? process.env.PATH ?? ''),
    node,
    launch,
    self
      ? pass('notice', 'the sdlc repository holds the license itself and needs no notice')
      : await checkNotice(root, directory, 'the bound checkout', `copy ${join(directory, NOTICE_TEMPLATE_PATH)} to ${NOTICE_PATH} in the repository root and commit it`),
  ];
}

/** Run the nine checks, then `launch`, `notice` and the `skill:<dir>` checks, in order. Nothing is written and no network is used. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const home = options.home ?? resolveBundleHome();
  const homeDirectory = options.homeDirectory ?? homedir();
  const root = await repositoryRoot();
  const read = await readWorkingBinding(root);
  if ('binding' in read && isCheckoutSdlc(read.binding.sdlc)) {
    return [...await checkoutChecks(root, namedCheckout(root, read.binding.sdlc.directory), home, homeDirectory, options), ...await checkSkills(home)];
  }
  const state = read as BindingState;
  const binding = 'problem' in state
    ? fail('binding', state.problem, 'restore the file with git, or bind the repository: sdlc bind <id>')
    : pass('binding', `${join(root, BINDING_PATH)} names sdlc ${state.binding.sdlc.version} (bundle ${state.binding.sdlc.id})`);
  return [
    binding,
    await checkInit(root, state),
    checkSource(state),
    await checkBundle(state, home, options.verify === true),
    await checkHooks(root),
    await checkAgents(state, root, home, homeDirectory),
    await checkRegistry(root, homeDirectory),
    await checkPath(home, options.path ?? process.env.PATH ?? ''),
    checkNode(state, options.nodeVersion ?? process.versions.node),
    await checkLaunch(home, homeDirectory),
    'problem' in state
      ? fail('notice', `there is no valid binding, so ${NOTICE_PATH} cannot be checked`, 'bind the repository first (see the binding line)')
      : await checkNotice(root, join(home, state.binding.sdlc.id), `the bound bundle ${state.binding.sdlc.id}`, `sdlc bind ${state.binding.sdlc.id}`),
    ...await checkSkills(home),
  ];
}
