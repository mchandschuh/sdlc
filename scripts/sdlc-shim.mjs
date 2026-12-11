#!/usr/bin/env node
// The version-independent shim: the file `sdlc` on PATH runs. It holds no sdlc logic. It chooses one installed
// bundle, `<home>/<id>`, verifies it, and runs that bundle's `bin/cli.js` with the arguments, the working directory,
// the standard streams, the exit status and the signals forwarded. It imports only Node.js built-in modules, reads
// the sdlc home from the environment and never from the place its own file is in, so it never resolves into an sdlc
// source checkout, and it writes nothing.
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
// `sdlc version [--json]` is answered here, without running the bundle: the id, the version and the source.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const VERSION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-version/v1';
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

/** The binding file's content as far as the shim reads it: the bundle id and hash. */
function readBinding(path) {
  const text = readOptional(path, 'binding file');
  if (text === undefined) return undefined;
  const document = parseJson(text, path, 'binding file');
  const sdlc = isObject(document) ? document.sdlc : undefined;
  if (!isObject(sdlc)) return refuse(`binding file ${path} has no \`sdlc\` object that names the bundle; fix it or run the repository's setup script.`);
  const id = checkedId(sdlc.id, `binding file ${path} (sdlc.id)`);
  if (typeof sdlc.hash !== 'string' || !SHA256.test(sdlc.hash)) refuse(`binding file ${path} has no valid sdlc.hash (64 lowercase hex characters).`);
  return { id, hash: sdlc.hash, from: `binding file ${path}`, root: dirname(dirname(path)) };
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

/** The binding of the repository `--repository <name>` selects: exactly one registered root, by id or else by directory name. */
function bindingOfRegisteredRepository(name) {
  if (name === undefined || name === '') refuse('--repository needs the name of a registered repository.');
  const { path, roots } = readRegistry();
  const byId = roots.filter((entry) => entry.id === name);
  const matches = byId.length > 0 ? byId : roots.filter((entry) => entry.root.slice(entry.root.lastIndexOf('/') + 1) === name);
  if (matches.length === 0) refuse(`--repository: repository ${JSON.stringify(name)} is not registered in ${path}; run scripts/install.mjs in that repository to register it.`);
  if (matches.length > 1) refuse(`--repository: repository ${JSON.stringify(name)} is ambiguous, it matches ${matches.length} registered roots in ${path}: ${matches.map((entry) => `${entry.id} ${entry.root}`).join(', ')}; name the repository by its id or run the command in its directory.`);
  const bindingPath = join(matches[0].root, '.sdlc', 'binding.json');
  const binding = readBinding(bindingPath);
  if (binding === undefined) refuse(`--repository: the registered root ${matches[0].root} of ${JSON.stringify(name)} has no ${bindingPath}; run the repository's setup script there.`);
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

/** Choose the bundle: `{ id, source, from, hash? }` (`hash` only with a binding), after the stated order. */
function resolveBundle(leading, home) {
  const environment = process.env.SDLC_BUNDLE;
  if (environment !== undefined && environment !== '') {
    const id = checkedId(environment, 'SDLC_BUNDLE');
    const bound = applicableBinding(leading.repository);
    if (bound === undefined || bound.id === id) return { id, source: 'env', from: 'SDLC_BUNDLE' };
    if (!leading.force) {
      return refuse(`SDLC_BUNDLE names bundle ${id}, but the ${bound.from} pins bundle ${bound.id}; refusing to run a bundle other than the pinned one. Unset SDLC_BUNDLE, or pass --force-binding-override before the command to run ${id} anyway.`);
    }
    return { id, source: 'env', from: 'SDLC_BUNDLE', warning: `sdlc: warning: --force-binding-override runs bundle ${id} from SDLC_BUNDLE although the ${bound.from} pins bundle ${bound.id}.` };
  }
  const binding = applicableBinding(leading.repository);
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

function main() {
  const leading = parseLeading(process.argv.slice(2));
  const home = sdlcHome();
  const chosen = resolveBundle(leading, home);
  const directory = join(home, chosen.id);
  const manifest = verifyBundle(chosen, directory);
  if (chosen.warning !== undefined) console.error(chosen.warning);
  const requested = versionArguments(leading.command);
  if (requested === undefined) {
    run(directory, leading.forwarded);
    return;
  }
  if (requested.some((argument) => argument !== '--json') || requested.length > 1) refuse('usage: sdlc [--repository <name>] [--force-binding-override] version [--json]');
  if (requested.length === 1) console.log(JSON.stringify({ schema: VERSION_SCHEMA, id: manifest.id, version: manifest.version, source: chosen.source }));
  else console.log(`sdlc ${manifest.version} (bundle ${manifest.id}, source ${chosen.source})`);
}

try {
  main();
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(`sdlc: ${error.message}`);
  process.exitCode = 1;
}
