#!/usr/bin/env node
// Registers the sdlc tool bound to the repository you are in on the PATH of one terminal. It prints shell code for a
// POSIX shell (sh, bash, zsh) to evaluate, and writes no file, so the registration lasts for that shell and the
// processes it starts, and for nothing else. scripts/install.mjs installs this script as `<home>/bin/init.mjs`.
//
// It holds no sdlc logic and imports only Node.js built-in modules, like the shim.
//
// The home is `SDLC_HOME` when that is set and not empty, otherwise `~/.sdlc`.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const BUNDLE_ID = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const EVAL_LINE = 'eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"';

const USAGE = `Usage: node <home>/bin/init.mjs [--remove]

Puts the sdlc tool of the repository you are in on the PATH of this terminal, and of nothing else. Run it in the
terminal, in a directory of the repository:

  ${EVAL_LINE}

It looks up the nearest .sdlc/binding.json at or above the working directory, checks that it is valid and that the
bundle it names is installed (the id and hash of its bundle.json equal the binding's), or that the binding names a
local sdlc checkout in place of a bundle, and prints the code that makes
<home>/bin, where \`sdlc\` runs the shim and the shim runs the bundle each repository is bound to, the first entry of
PATH, once: an entry of that path further back is removed. It prints one line on standard error that names the
repository, the bound version and the id. When there is no usable binding it prints nothing on standard output and
exits 1 with one line on standard error that names the cause and the fix, so evaluating its output changes nothing.
<home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.

Options:
  -h, --help   Print this help and exit. Changes nothing.
  --remove     Print the code that removes <home>/bin from PATH, in a directory of any repository. The terminal keeps
               every other PATH entry.

The shell code works in sh, bash and zsh. It writes no file: no startup file, no link, no directory on PATH. The
registration lasts until the terminal ends; to end it earlier evaluate the output of \`init.mjs --remove\`.`;

class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message.replace(/\s+/gu, ' ').trim());
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sdlcHome() {
  const configured = process.env.SDLC_HOME;
  return resolve(configured !== undefined && configured !== '' ? configured : join(homedir(), '.sdlc'));
}

/** The text of a file, undefined when it does not exist. */
function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    return refuse(`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

function parseJson(text, path) {
  try {
    return JSON.parse(text);
  } catch {
    return refuse(`${path} is not valid JSON; fix it, or run the repository's setup, or \`sdlc bind <id>\`.`);
  }
}

/** The nearest `.sdlc/binding.json` at or above the working directory, with the repository root that holds it. */
function nearestBinding() {
  let directory = process.cwd();
  for (;;) {
    const path = join(directory, '.sdlc', 'binding.json');
    const text = readOptional(path);
    if (text !== undefined) return { path, root: directory, document: parseJson(text, path) };
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** The shell code that takes `bin` off PATH (every position), and, with `first`, puts it back as the first entry, once. */
function shellCode(bin, first) {
  const quoted = `'${bin.replaceAll("'", "'\\''")}'`;
  return [
    `__sdlc_bin=${quoted}`,
    '__sdlc_p=":$PATH:"',
    'while :; do',
    '  case $__sdlc_p in',
    '    *":$__sdlc_bin:"*)',
    '      __sdlc_a=${__sdlc_p%%":$__sdlc_bin:"*}',
    '      __sdlc_b=${__sdlc_p#*":$__sdlc_bin:"}',
    '      __sdlc_p=$__sdlc_a:$__sdlc_b',
    '      ;;',
    '    *) break ;;',
    '  esac',
    'done',
    '__sdlc_p=${__sdlc_p#:}',
    '__sdlc_p=${__sdlc_p%:}',
    first ? 'PATH=$__sdlc_bin${__sdlc_p:+:$__sdlc_p}' : 'PATH=$__sdlc_p',
    'export PATH',
    'unset __sdlc_bin __sdlc_p __sdlc_a __sdlc_b',
    'hash -r 2>/dev/null || :',
    '',
  ].join('\n');
}

function register(home) {
  const found = nearestBinding();
  if (found === undefined) {
    return refuse(`no .sdlc/binding.json at or above ${process.cwd()}, so no sdlc tool is bound to a repository here; run \`sdlc bind <id>\` or \`install.mjs --bind\` in the repository.`);
  }
  const { path, root, document } = found;
  const sdlc = isObject(document) ? document.sdlc : undefined;
  // WI-0367: a checkout binding has no bundle to check; the shim checks the checkout when it runs.
  if (isObject(sdlc) && sdlc.kind === 'checkout' && Object.keys(sdlc).every((name) => name === 'kind' || (name === 'directory' && typeof sdlc.directory === 'string' && sdlc.directory !== ''))) {
    const named = sdlc.directory === undefined ? 'its own checkout' : `the checkout ${sdlc.directory}`;
    process.stderr.write(`sdlc: ${root} is bound to ${named}; ${join(home, 'bin')} is now first on the PATH of this shell.\n`);
    return shellCode(join(home, 'bin'), true);
  }
  if (!isObject(sdlc) || typeof sdlc.id !== 'string' || !BUNDLE_ID.test(sdlc.id) || typeof sdlc.hash !== 'string' || !SHA256.test(sdlc.hash)) {
    return refuse(`${path} does not name a bundle (sdlc.id and sdlc.hash); fix it with git, or rebind the repository with \`sdlc bind <id>\`.`);
  }
  const manifestPath = join(home, sdlc.id, 'bundle.json');
  const text = readOptional(manifestPath);
  if (text === undefined) {
    // The repository's init script, when it holds one, installs the bundle and registers the terminal in one step.
    const script = join(root, 'scripts', 'init.mjs');
    const fix = existsSync(script)
      ? `run the repository's init script ${script} (\`eval "$(node scripts/init.mjs)"\` in ${root}), or install it (\`install.mjs\` from a checkout of that version, or \`sdlc bundle install --bundle <directory>\`)`
      : 'install it (`install.mjs` from a checkout of that version, or `sdlc bundle install --bundle <directory>`)';
    return refuse(`${path} binds this repository to sdlc bundle ${sdlc.id}, which is not installed in ${home}; ${fix}.`);
  }
  const manifest = parseJson(text, manifestPath);
  if (!isObject(manifest) || manifest.id !== sdlc.id || manifest.hash !== sdlc.hash) {
    return refuse(`${manifestPath} does not have the id and hash ${path} binds this repository to (${sdlc.id}); reinstall the bundle, or rebind the repository with \`sdlc bind <id>\`.`);
  }
  process.stderr.write(`sdlc: ${root} is bound to sdlc ${typeof manifest.version === 'string' ? manifest.version : sdlc.id} (bundle ${sdlc.id}); ${join(home, 'bin')} is now first on the PATH of this shell.\n`);
  return shellCode(join(home, 'bin'), true);
}

try {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
  } else {
    const unknown = args.find((argument) => argument !== '--remove');
    if (unknown !== undefined) refuse(`unknown argument ${JSON.stringify(unknown)}; run init.mjs --help for the usage. Nothing was printed to evaluate.`);
    if (args.length > 1) refuse('--remove is given twice; run init.mjs --help for the usage.');
    const home = sdlcHome();
    process.stdout.write(args[0] === '--remove' ? shellCode(join(home, 'bin'), false) : register(home));
  }
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  process.stderr.write(`sdlc: ${error.message}\n`);
  process.exitCode = 1;
}
