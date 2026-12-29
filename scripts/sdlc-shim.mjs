#!/usr/bin/env node
// The version-independent shim: the file `sdlc` on PATH runs. It holds no sdlc logic. It chooses one installed
// bundle, `<home>/<id>`, or the local sdlc checkout that the repository's binding names (WI-0367), checks it, and runs
// its `bin/cli.js` with the arguments, the working directory, the standard streams, the exit status and the signals
// forwarded. It imports only Node.js built-in modules, reads the sdlc home from the environment and never from the
// place its own file is in, so only a binding, never its own location, leads it into a checkout, and it writes nothing.
//
// The home is `SDLC_HOME` when that is set and not empty, otherwise `~/.sdlc`. The leading arguments are
// `--repository <name>` and `--force-binding-override`, in either order, before the command; the flag is removed and
// everything else, `--repository <name>` included, goes to the bundle. The bundle is chosen by the first of these that
// applies, and no later one is consulted:
//   1. SDLC_BUNDLE, the id of an installed bundle (source `env`), unless a binding applies to the run (the binding of
//      the repository `--repository` names, otherwise the nearest one) that pins another id: that is a refusal, one
//      line naming both ids and `--force-binding-override`, which runs the SDLC_BUNDLE bundle with one warning instead;
//   2. a leading `--repository <name>`, the `.sdlc/binding.json` of the repository registered under that id or
//      directory name in `~/.sdlc/registry.json` (source `pin`);
//   3. the nearest `.sdlc/binding.json` walking up from the working directory (source `pin`);
//   4. `<home>/current.json` (source `current`): one warning line on standard error, or an error when SDLC_STRICT=1.
// Before the bundle runs it is verified: with a binding its `bundle.json` must carry the binding's id and hash, and
// whatever chose it, the hash must follow from the manifest and every listed file must have the bytes the manifest
// states. A missing, invalid or modified bundle is one line on standard error, exit status 1, and nothing runs.
//
// A binding whose `sdlc` is `{ "kind": "checkout", "directory"? }` names a checkout instead (source `pin`): without a
// directory the repository's own main checkout, otherwise `~/…`, an absolute path or a path relative to the main
// checkout. It runs only when the directory exists, is a Git checkout of the sdlc package and has a build, and when
// `<home>/checkout-approvals.json` approves it for the repository (`sdlc bind --checkout` writes that file). Otherwise
// one line says why and how to fix it, and nothing else runs. `sdlc bind --checkout [<directory>]` itself runs the CLI
// of the checkout it names, so that it works from that refused state. src/core/checkout-binding.ts holds the same rules
// and the same lines: change both together.
//
// `sdlc version [--json]` is answered here, without running the bundle or checkout: what runs, its version and source.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const VERSION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-version/v2';
const APPROVALS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/checkout-approvals/v1';
/** Git variables that point a Git process at a repository; the shim runs inside Git hooks, which export some of them. */
const LOCATING_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
];
const REGISTRY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/registry/v1';
/** The bundle id `<semVer>-<first 12 hex characters of the hash>`: the `sdlc.id` pattern of sdlc-binding/v1. It has no `/` and no `..`. */
const BUNDLE_ID = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?-[0-9a-f]{12}$/u;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const NUL = '\u0000';
const FIX = 'run the repository\'s setup script, or `bundle install` (sdlc bundle install --bundle <directory>)';
/** The fix of a bundle that is not installed and that no repository init script can install: `bundle install`. */
const INSTALL_FIX = 'install it with `bundle install` (sdlc bundle install --bundle <directory>)';

/** A refusal: one line on standard error, exit status 1. */
class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message.replace(/\s+/gu, ' ').trim());
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The text of a file, undefined when it does not exist; any other failure is a refusal that names the file. */
function readOptional(path, description) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    return refuse(`${description} ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseJson(text, path, description) {
  try {
    return JSON.parse(text);
  } catch {
    return refuse(`${description} ${path} is not valid JSON; fix or remove it.`);
  }
}

function checkedId(id, where) {
  if (typeof id !== 'string' || !BUNDLE_ID.test(id)) {
    refuse(`${where} does not name a valid bundle id (<semVer>-<12 lowercase hex characters>): ${JSON.stringify(id)}.`);
  }
  return id;
}

function sdlcHome() {
  const configured = process.env.SDLC_HOME;
  return resolve(configured !== undefined && configured !== '' ? configured : join(homedir(), '.sdlc'));
}

/** The binding file's content as far as the shim reads it: the bundle id and hash, or the checkout form. */
function readBinding(path) {
  const text = readOptional(path, 'binding file');
  if (text === undefined) return undefined;
  const document = parseJson(text, path, 'binding file');
  const sdlc = isObject(document) ? document.sdlc : undefined;
  if (!isObject(sdlc)) return refuse(`binding file ${path} has no \`sdlc\` object that names the bundle; fix it or run the repository's setup script.`);
  if (Object.hasOwn(sdlc, 'kind')) return readCheckoutForm(sdlc, path);
  const id = checkedId(sdlc.id, `binding file ${path} (sdlc.id)`);
  if (typeof sdlc.hash !== 'string' || !SHA256.test(sdlc.hash)) refuse(`binding file ${path} has no valid sdlc.hash (64 lowercase hex characters).`);
  return { id, hash: sdlc.hash, from: `binding file ${path}`, root: dirname(dirname(path)) };
}

/** The checkout form: `{ "kind": "checkout", "directory"?: "<non-empty string>" }` and nothing else. */
function readCheckoutForm(sdlc, path) {
  if (sdlc.kind !== 'checkout') refuse(`binding file ${path} has the sdlc.kind ${JSON.stringify(sdlc.kind)}; the only kind a binding names is "checkout".`);
  for (const name of Object.keys(sdlc)) {
    if (name === 'kind' || name === 'directory') continue;
    if (['commit', 'tag', 'version'].includes(name)) refuse(`binding file ${path}: sdlc.${name} is not allowed beside kind "checkout", which runs whatever the checkout holds; to bind a fixed version run \`sdlc install <version>\`.`);
    refuse(`binding file ${path}: sdlc.${name} is not a property of the checkout form.`);
  }
  if (Object.hasOwn(sdlc, 'directory') && (typeof sdlc.directory !== 'string' || sdlc.directory === '')) refuse(`binding file ${path}: sdlc.directory must be a non-empty string.`);
  return { checkout: { directory: sdlc.directory }, from: `binding file ${path}`, root: dirname(dirname(path)) };
}

/** The registry's roots as `{ id, root }`, the rules of sdlc-registry/v1 in code. */
function readRegistry() {
  const path = join(homedir(), '.sdlc', 'registry.json');
  const text = readOptional(path, 'registry');
  if (text === undefined) return refuse(`--repository needs the registry ${path}, which does not exist; run scripts/install.mjs in the repository to register it.`);
  const document = parseJson(text, path, 'registry');
  const invalid = (why) => refuse(`registry ${path} is not a valid ${REGISTRY_SCHEMA} registry: ${why}.`);
  if (!isObject(document) || document.schema !== REGISTRY_SCHEMA || !isObject(document.repositories)) invalid('it needs the schema and a repositories object');
  const roots = [];
  for (const [id, entry] of Object.entries(document.repositories)) {
    if (!/^[0-9a-f]{32}$/u.test(id)) invalid(`the key ${JSON.stringify(id)} is not 32 lowercase hex characters`);
    if (!isObject(entry) || !Array.isArray(entry.roots) || entry.roots.length === 0) invalid(`repositories.${id}.roots must be a non-empty array`);
    for (const root of entry.roots) {
      if (typeof root !== 'string' || !isAbsolute(root) || root.length < 2 || root.split('/').includes('..')) invalid(`repositories.${id}.roots must hold absolute paths without a ".." segment`);
      roots.push({ id, root });
    }
  }
  return { path, roots };
}

/** The one registered root that `--repository <name>` selects, by id or else by directory name. */
function registeredRoot(name) {
  if (name === undefined || name === '') refuse('--repository needs the name of a registered repository.');
  const { path, roots } = readRegistry();
  const byId = roots.filter((entry) => entry.id === name);
  const matches = byId.length > 0 ? byId : roots.filter((entry) => entry.root.slice(entry.root.lastIndexOf('/') + 1) === name);
  if (matches.length === 0) refuse(`--repository: repository ${JSON.stringify(name)} is not registered in ${path}; run scripts/install.mjs in that repository to register it.`);
  if (matches.length > 1) refuse(`--repository: repository ${JSON.stringify(name)} is ambiguous, it matches ${matches.length} registered roots in ${path}: ${matches.map((entry) => `${entry.id} ${entry.root}`).join(', ')}; name the repository by its id or run the command in its directory.`);
  return matches[0].root;
}

/** The binding of the repository `--repository <name>` selects. */
function bindingOfRegisteredRepository(name) {
  const root = registeredRoot(name);
  const bindingPath = join(root, '.sdlc', 'binding.json');
  const binding = readBinding(bindingPath);
  if (binding === undefined) refuse(`--repository: the registered root ${root} of ${JSON.stringify(name)} has no ${bindingPath}; run the repository's setup script there.`);
  return binding;
}

/** The nearest `.sdlc/binding.json` of the working directory or a directory above it, undefined when there is none. */
function nearestBinding() {
  let directory = process.cwd();
  for (;;) {
    const binding = readBinding(join(directory, '.sdlc', 'binding.json'));
    if (binding !== undefined) return binding;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** The binding that applies to the run: the one of the repository `--repository` names, otherwise the nearest one; undefined when none. */
function applicableBinding(repository) {
  return repository.given ? bindingOfRegisteredRepository(repository.name) : nearestBinding();
}

/** One read-only Git command in `directory`; its standard output, or undefined when Git fails. */
function readGit(directory, args) {
  const environment = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const name of LOCATING_VARIABLES) delete environment[name];
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: environment, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The main checkout of the repository that holds `root`; `root` itself when it is in no Git repository. */
function mainCheckoutOf(root) {
  const listing = readGit(root, ['worktree', 'list', '--porcelain']);
  const entry = listing?.split('\n\n')[0]?.split('\n') ?? [];
  const first = entry.find((line) => line.startsWith('worktree '));
  if (first === undefined) return realPath(root);
  if (entry.includes('bare')) return realPath(readGit(root, ['rev-parse', '--show-toplevel'])?.trim() || root);
  return realPath(first.slice('worktree '.length));
}

/** The resolved directory a checkout binding names; without `directory` the main checkout itself. */
function resolveCheckoutDirectory(directory, mainCheckout) {
  if (directory === undefined) return realPath(mainCheckout);
  if (directory === '~' || directory.startsWith('~/')) return realPath(join(homedir(), directory.slice(1)));
  return realPath(isAbsolute(directory) ? directory : resolve(mainCheckout, directory));
}

/** The checkout a binding in the working tree `root` names: the repository (its main checkout), the directory and it as given. */
function namedCheckout(root, directory) {
  const repository = mainCheckoutOf(root);
  return { repository, directory: resolveCheckoutDirectory(directory, repository), asGiven: directory };
}

function isSdlcCheckout(directory) {
  if (!existsSync(join(directory, '.git')) || !existsSync(join(directory, 'bin', 'cli.js'))) return false;
  try {
    return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).name === 'sdlc';
  } catch {
    return false;
  }
}

/** Refuse a checkout that cannot run: it does not exist, it is not an sdlc checkout, or it has no build. */
function checkCheckout(directory, self) {
  if (!isDirectory(directory)) refuse(`the checkout directory ${directory} does not exist; fix: put a built sdlc checkout there, or name another one with sdlc bind --checkout <directory>.`);
  if (!isSdlcCheckout(directory)) {
    refuse(self
      ? `the repository ${directory} is not an sdlc checkout, so its binding cannot name itself; fix: name an sdlc checkout with sdlc bind --checkout <directory>.`
      : `${directory} is not an sdlc checkout (a Git checkout of the package sdlc with bin/cli.js); fix: name the directory of one with sdlc bind --checkout <directory>.`);
  }
  const entry = join(directory, 'dist', 'cli', 'main.js');
  if (!existsSync(entry)) refuse(`the checkout ${directory} has no build (${entry} is missing); fix: run yarn install and yarn build in ${directory}.`);
}

/** `text` as one word of a shell command line. */
function shellWord(text) {
  return /^[A-Za-z0-9_./~+@:,=-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/** Refuse a checkout that `<home>/checkout-approvals.json` does not approve for the repository. */
function checkApproval(named, home) {
  const path = join(home, 'checkout-approvals.json');
  const text = readOptional(path, 'approvals file');
  let approvals = [];
  if (text !== undefined) {
    const document = parseJson(text, path, 'approvals file');
    const closed = (value, members) => isObject(value) && Object.keys(value).length === members.length && members.every((name) => Object.hasOwn(value, name));
    const valid = closed(document, ['schema', 'approvals']) && document.schema === APPROVALS_SCHEMA && Array.isArray(document.approvals)
      && document.approvals.every((entry) => closed(entry, ['repository', 'checkout']) && [entry.repository, entry.checkout].every((member) => typeof member === 'string' && member.startsWith('/')));
    if (!valid) refuse(`the approvals file ${path} is not a valid ${APPROVALS_SCHEMA} document; fix or remove it, then approve again with sdlc bind --checkout.`);
    approvals = document.approvals;
  }
  if (approvals.some((entry) => entry.repository === named.repository && entry.checkout === named.directory)) return;
  refuse(`the repository ${named.repository} is not approved to run the checkout ${named.directory} on this machine; fix: if you trust that checkout, run \`sdlc bind --checkout${named.asGiven === undefined ? '' : ` ${shellWord(named.asGiven)}`}\` in the repository.`);
}

/**
 * Choose what runs, after the stated order: a bundle `{ id, source, from, hash? }` (`hash` only with a binding) or, for a checkout
 * binding, `{ checkout, source: 'pin', from, root }`.
 */
function resolveBundle(leading, home) {
  const environment = process.env.SDLC_BUNDLE;
  if (environment !== undefined && environment !== '') {
    const id = checkedId(environment, 'SDLC_BUNDLE');
    const bound = applicableBinding(leading.repository);
    if (bound === undefined || bound.id === id) return { id, source: 'env', from: 'SDLC_BUNDLE' };
    if (bound.checkout !== undefined) {
      const { directory } = namedCheckout(bound.root, bound.checkout.directory);
      if (!leading.force) return refuse(`SDLC_BUNDLE names bundle ${id}, but the ${bound.from} binds the repository to the checkout ${directory}; refusing to run a bundle in place of that checkout. Unset SDLC_BUNDLE, or pass --force-binding-override before the command to run ${id} anyway.`);
      return { id, source: 'env', from: 'SDLC_BUNDLE', warning: `sdlc: warning: --force-binding-override runs bundle ${id} from SDLC_BUNDLE although the ${bound.from} binds the repository to the checkout ${directory}.` };
    }
    if (!leading.force) {
      return refuse(`SDLC_BUNDLE names bundle ${id}, but the ${bound.from} pins bundle ${bound.id}; refusing to run a bundle other than the pinned one. Unset SDLC_BUNDLE, or pass --force-binding-override before the command to run ${id} anyway.`);
    }
    return { id, source: 'env', from: 'SDLC_BUNDLE', warning: `sdlc: warning: --force-binding-override runs bundle ${id} from SDLC_BUNDLE although the ${bound.from} pins bundle ${bound.id}.` };
  }
  const binding = applicableBinding(leading.repository);
  if (binding?.checkout !== undefined) return { checkout: binding.checkout, source: 'pin', from: binding.from, root: binding.root };
  if (binding !== undefined) return { id: binding.id, hash: binding.hash, source: 'pin', from: binding.from, root: binding.root };
  const currentPath = join(home, 'current.json');
  const text = readOptional(currentPath, 'current.json');
  if (text === undefined) {
    return refuse(`no bundle is chosen: SDLC_BUNDLE is not set, no .sdlc/binding.json is bound at or above ${process.cwd()} and ${currentPath} does not exist; ${FIX}.`);
  }
  const document = parseJson(text, currentPath, 'current.json');
  const id = checkedId(isObject(document) ? document.id : undefined, `current.json ${currentPath} (id)`);
  if (process.env.SDLC_STRICT === '1') refuse(`SDLC_STRICT=1 refuses the bundle ${id} that current.json ${currentPath} names; bind the repository to a bundle with a .sdlc/binding.json or unset SDLC_STRICT.`);
  return { id, source: 'current', from: `current.json ${currentPath}`, warning: `sdlc: warning: no SDLC_BUNDLE and no .sdlc/binding.json found, so current.json ${currentPath} chose bundle ${id}; bind the repository (set SDLC_STRICT=1 to make this an error).` };
}

function safeRelativePath(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.includes(NUL) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Verify the installed bundle `directory` and return its manifest; every disagreement is a refusal that names the bundle id. */
function verifyBundle(chosen, directory) {
  const { id } = chosen;
  const disagree = (why) => refuse(`bundle ${id} in ${directory} is not intact: ${why}; reinstall it (${FIX}).`);
  if (!isDirectory(directory)) {
    // The repository's init script, when it holds one, installs the bundle and registers the terminal; `bundle install` always can.
    const script = chosen.root === undefined ? undefined : join(chosen.root, 'scripts', 'init.mjs');
    const init = script !== undefined && existsSync(script) ? `run the repository's init script ${script} (\`eval "$(node scripts/init.mjs)"\` in ${chosen.root}), or ` : '';
    return refuse(`${chosen.from} names bundle ${id}, which is not installed in ${dirname(directory)}; ${chosen.root === undefined ? FIX : `${init}${INSTALL_FIX}`}.`);
  }
  const manifestPath = join(directory, 'bundle.json');
  let text;
  try {
    text = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    return disagree(`bundle.json cannot be read (${error?.code ?? 'error'})`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return disagree('bundle.json is not valid JSON');
  }
  if (!isObject(manifest)) return disagree('bundle.json is not a JSON object');
  if (typeof manifest.id !== 'string' || typeof manifest.version !== 'string' || !SEMVER.test(manifest.version) || typeof manifest.hash !== 'string' || !SHA256.test(manifest.hash)) {
    return disagree('bundle.json lacks a valid id, version or hash');
  }
  if (manifest.id !== id) disagree(`bundle.json has the id ${manifest.id}, not ${id}`);
  if (chosen.hash !== undefined && manifest.hash !== chosen.hash) disagree(`bundle.json has the hash ${manifest.hash}, the binding the hash ${chosen.hash}`);
  if (manifest.id !== `${manifest.version}-${manifest.hash.slice(0, 12)}`) disagree(`the id ${manifest.id} is not the version ${manifest.version}, a hyphen and the first 12 characters of the hash`);
  if (typeof manifest.lockfileSha256 !== 'string' || !SHA256.test(manifest.lockfileSha256) || !Array.isArray(manifest.files)) return disagree('bundle.json lacks a valid lockfileSha256 or files list');
  const seen = new Set();
  for (const entry of manifest.files) {
    if (!isObject(entry) || !safeRelativePath(entry.path) || !['644', '755'].includes(entry.mode) || !SHA256.test(entry.sha256 ?? '') || !SHA256.test(entry.installedSha256 ?? '')) {
      return disagree(`bundle.json lists an invalid file entry ${JSON.stringify(entry)}`);
    }
    if (seen.has(entry.path)) return disagree(`bundle.json lists ${entry.path} twice`);
    seen.add(entry.path);
  }
  if (!seen.has('bin/cli.js')) return disagree('bundle.json does not list bin/cli.js');
  const sorted = [...manifest.files].sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const lines = sorted.map((entry) => `${entry.path}${NUL}${entry.mode}${NUL}${entry.sha256}\n`);
  lines.push(`yarn.lock${NUL}644${NUL}${manifest.lockfileSha256}\n`);
  const recomputed = sha256(lines.join(''));
  if (recomputed !== manifest.hash) disagree(`the hash ${manifest.hash} does not follow from the manifest, whose files and lockfileSha256 give ${recomputed}`);
  for (const entry of sorted) {
    const path = join(directory, ...entry.path.split('/'));
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      return disagree(`${entry.path} is missing`);
    }
    if (!stat.isFile()) return disagree(`${entry.path} is not a regular file`);
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      return disagree(`${entry.path} cannot be read`);
    }
    if (sha256(bytes) !== entry.installedSha256) disagree(`${entry.path} was modified (its bytes are not those of the manifest)`);
  }
  return manifest;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The leading arguments: `--repository <name>` and `--force-binding-override`, in either order. Returns the flag, the
 * repository name when one is given, the arguments the bundle receives (the flag removed, `--repository <name>` kept)
 * and the command arguments after the leading ones.
 */
function parseLeading(args) {
  let force = false;
  let repository = { given: false, name: undefined };
  const forwarded = [];
  let index = 0;
  while (index < args.length) {
    if (args[index] === '--force-binding-override') {
      force = true;
      index += 1;
    } else if (args[index] === '--repository' && !repository.given) {
      repository = { given: true, name: args[index + 1] };
      forwarded.push(...args.slice(index, index + 2));
      index += 2;
    } else break;
  }
  const command = args.slice(index);
  return { force, repository, forwarded: [...forwarded, ...command], command };
}

/** `version [--json]` as the first command argument, after the leading arguments; the arguments after it, or undefined. */
function versionArguments(command) {
  return command[0] === 'version' ? command.slice(1) : undefined;
}

function run(directory, args) {
  const child = spawn(process.execPath, [join(directory, 'bin', 'cli.js'), ...args], { stdio: 'inherit' });
  const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
  const handlers = forwarded.map((signal) => {
    const handler = () => {
      child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  child.on('error', (error) => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    console.error(`sdlc: cannot run ${join(directory, 'bin', 'cli.js')}: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    for (const [name, handler] of handlers) process.off(name, handler);
    if (signal) {
      // Ending because of the same signal is the status the bundle ended with.
      process.kill(process.pid, signal);
      setTimeout(() => process.exit(128 + (osConstants.signals[signal] ?? 1)), 1000);
      return;
    }
    process.exit(code ?? 1);
  });
}

/**
 * The directory argument of `bind --checkout [<directory>]` (`null` without one), or undefined when the command is not that, or asks
 * for help.
 */
function bindCheckoutArgument(command) {
  if (command[0] !== 'bind') return undefined;
  const end = command.indexOf('--');
  const tokens = end < 0 ? command : command.slice(0, end);
  if (tokens.includes('--help') || tokens.includes('-h')) return undefined;
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index] === '--checkout') {
      const next = tokens[index + 1];
      return next === undefined || next === '' || next.startsWith('-') ? null : next;
    }
    if (tokens[index].startsWith('--checkout=')) return tokens[index].slice('--checkout='.length) || null;
  }
  return undefined;
}

/** `bind --checkout`: run the CLI of the checkout the command names, whatever the repository is bound to and whether it is approved. */
function runBindCheckout(leading, argument) {
  const start = leading.repository.given ? registeredRoot(leading.repository.name) : process.cwd();
  const directory = argument === null ? undefined : argument;
  const named = namedCheckout(readGit(start, ['rev-parse', '--show-toplevel'])?.trim() || start, directory);
  checkCheckout(named.directory, directory === undefined);
  run(named.directory, leading.forwarded);
}

/** `version` for a checkout: its package version, commit and state now. */
function answerCheckoutVersion(directory, source, json) {
  const version = parseJson(readFileSync(join(directory, 'package.json'), 'utf8'), join(directory, 'package.json'), 'package.json').version;
  const commit = readGit(directory, ['rev-parse', '--verify', 'HEAD'])?.trim();
  const status = readGit(directory, ['status', '--porcelain', '--untracked-files=normal']);
  if (commit === undefined || status === undefined) refuse(`the commit of the checkout ${directory} cannot be read; fix: make it a Git checkout with a commit.`);
  const dirty = status.trim() !== '';
  if (json) console.log(JSON.stringify({ schema: VERSION_SCHEMA, kind: 'checkout', directory, version, commit, dirty, source }));
  else console.log(`sdlc ${version} (checkout ${directory}, commit ${commit.slice(0, 12)}, ${dirty ? 'uncommitted changes' : 'working tree clean'}, source ${source})`);
}

function main() {
  const leading = parseLeading(process.argv.slice(2));
  const argument = bindCheckoutArgument(leading.command);
  if (argument !== undefined) {
    runBindCheckout(leading, argument);
    return;
  }
  const home = sdlcHome();
  const chosen = resolveBundle(leading, home);
  let directory;
  let manifest;
  if (chosen.checkout !== undefined) {
    const named = namedCheckout(chosen.root, chosen.checkout.directory);
    checkCheckout(named.directory, named.asGiven === undefined);
    checkApproval(named, home);
    directory = named.directory;
  } else {
    directory = join(home, chosen.id);
    manifest = verifyBundle(chosen, directory);
  }
  if (chosen.warning !== undefined) console.error(chosen.warning);
  const requested = versionArguments(leading.command);
  // The help of `version` is the command's own, printed by the sdlc that runs.
  if (requested === undefined || requested.some((argument) => ['--help', '-h', 'help'].includes(argument))) {
    run(directory, leading.forwarded);
    return;
  }
  if (requested.some((argument) => argument !== '--json') || requested.length > 1) refuse('usage: sdlc [--repository <name>] [--force-binding-override] version [--json]');
  const json = requested.length === 1;
  if (manifest === undefined) answerCheckoutVersion(directory, chosen.source, json);
  else if (json) console.log(JSON.stringify({ schema: VERSION_SCHEMA, kind: 'bundle', id: manifest.id, version: manifest.version, source: chosen.source }));
  else console.log(`sdlc ${manifest.version} (bundle ${manifest.id}, source ${chosen.source})`);
}

try {
  main();
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(`sdlc: ${error.message}`);
  process.exitCode = 1;
}
