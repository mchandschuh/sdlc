#!/usr/bin/env node
// Builds a relocatable, content-addressed bundle of everything sdlc needs at runtime from the tracked files of
// the HEAD commit of the sdlc checkout this script belongs to. The checkout is only read.
//
// Usage: node scripts/build-bundle.mjs --out <directory> [--final-path <absolute path> | --final-home <absolute path>]
//
//   --out <directory>         The directory the bundle is written to. It is created, or must exist and be empty,
//                             and must not lie inside the checkout. Required.
//   --final-path <path>       The absolute path the bundle will have where it is used (default: the output
//                             directory, with its symbolic links resolved). It replaces the placeholder and
//                             stands in the rewritten derivation of the sdlc root in the bundle's agent
//                             definitions, hooks and scripts, so it may not contain a quote, a backtick, a `$`,
//                             a backslash or a line break.
//   --final-home <path>       The sdlc home the bundle will be installed into: the final path is `<path>/<id>`,
//                             with the id this build computes (the id does not depend on the final path), so one
//                             build yields a bundle for `<home>/<id>`. Another form of --final-path; give one of the two.
//
// The bundle holds bin, dist (a production compile of the commit), scripts, schemas, SKILL.md, LICENSE, NOTICE.md, a package.json
// without devDependencies, .claude/agents, .claude/hooks, .claude/scripts, config/defaults.json, a production
// node_modules and the manifest bundle.json, which is written last. Nothing else of the checkout is copied. Both
// installs run `yarn install --frozen-lockfile` in a temporary directory outside the checkout, from the commit's
// package.json and yarn.lock.
//
// `builtAt` of the manifest is the committer time of the commit. `bundle pack` undoes the text replacements and
// `bundle install` redoes them (src/core/bundle-relocation.ts), so a change to them is made in both places.
//
// The content hash is the sha256 over the lines `<path> NUL <mode> NUL <sha256 of the bytes>` (LF-terminated, sorted
// bytewise by path, mode 755 or 644) of every file of the bundle except node_modules and bundle.json, followed by
// the line for the commit's yarn.lock. The bytes are those before the text replacements. The bundle id is
// `<version>-<first 12 hex characters of the hash>`.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const SCHEMA = 'https://schemas.handschuh.dev/sdlc/bundle/v1';
/** The placeholder is written from parts so that this script, which is shipped in the bundle, is not altered by its own build. */
const PLACEHOLDER = ['{{', 'SDLC_HOME', '}}'].join('');
/** The derivation of the sdlc root that the agent definitions use, from parts for the same reason. */
const HOME_AGENTS = ['$HOME/', '.claude/agents'].join('');
const HOME_DERIVATION = ['$(cd "$HOME/', '.claude/agents" && pwd -P)'].join('');
const SOURCE_ROOT = resolve(import.meta.dirname, '..');
/** Tracked directories copied as they are, and tracked files copied as they are. */
const COPIED_DIRECTORIES = ['bin', 'scripts', 'schemas', '.claude/agents', '.claude/hooks', '.claude/scripts'];
const COPIED_FILES = ['SKILL.md', 'LICENSE', 'NOTICE.md', 'config/defaults.json'];
/** The directories whose text files carry the placeholder, and the one whose files carry the derivation. */
const PLACEHOLDER_DIRECTORIES = ['.claude/agents', '.claude/hooks', '.claude/scripts', 'scripts'];
const DERIVATION_DIRECTORIES = ['.claude/agents'];
const NUL = '\u0000';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

class BuildError extends Error {}

function fail(message) {
  throw new BuildError(message);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The environment of a child process without the Git variables a hook or a worktree exports. */
function childEnvironment(extra = {}) {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) environment[key] = value;
  return { ...environment, ...extra };
}

function usage() {
  return 'usage: node scripts/build-bundle.mjs --out <directory> [--final-path <absolute path> | --final-home <absolute path>]';
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    const match = /^--(out|final-path|final-home)(?:=(.*))?$/su.exec(token);
    if (!match) fail(`unknown argument "${token}"; ${usage()}`);
    const value = match[2] ?? argv[++index];
    if (value === undefined || value === '' || (match[2] === undefined && value.startsWith('--'))) fail(`option --${match[1]} needs a value; ${usage()}`);
    if (options[match[1]] !== undefined) fail(`option --${match[1]} is given twice; ${usage()}`);
    options[match[1]] = value;
  }
  return options;
}

function git(args, options = {}) {
  try {
    return execFileSync('git', ['-C', SOURCE_ROOT, ...args], { env: childEnvironment(), maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  } catch (error) {
    const stderr = error?.stderr?.toString().trim();
    fail(`git ${args[0]} failed in ${SOURCE_ROOT}: ${stderr || (error instanceof Error ? error.message : String(error))}`);
  }
}

function run(executable, args, cwd, extraEnvironment = {}) {
  const result = spawnSync(executable, args, { cwd, env: childEnvironment(extraEnvironment), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (result.error) fail(`could not run ${executable} ${args.join(' ')}: ${result.error.message}; check that ${executable} is on PATH`);
  if (result.status !== 0) {
    const output = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n').slice(-20).join('\n');
    fail(`${executable} ${args.join(' ')} exited with status ${result.status ?? result.signal} in ${cwd}${output ? `:\n${output}` : ''}`);
  }
}

/** The output directory as an absolute path; it must be new or empty and outside the checkout. */
function checkedOutputDirectory(out) {
  const directory = resolve(out);
  let ancestor = directory;
  const rest = [];
  while (!existsSync(ancestor)) {
    rest.unshift(ancestor.slice(dirname(ancestor).length + 1));
    ancestor = dirname(ancestor);
  }
  const real = join(realpathSync(ancestor), ...rest);
  const inside = relative(realpathSync(SOURCE_ROOT), real);
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) fail(`the output directory ${directory} lies inside the sdlc checkout ${SOURCE_ROOT}; choose a directory outside it`);
  if (existsSync(directory)) {
    if (!statSync(directory).isDirectory()) fail(`the output path ${directory} exists and is not a directory`);
    if (readdirSync(directory).length > 0) fail(`the output directory ${directory} is not empty; choose a new or empty directory`);
  }
  return directory;
}

function checkedFinalPath(path, option = '--final-path') {
  const subject = option === '--out' ? `the output directory ${JSON.stringify(path)}, which is the default final path (give --final-path to use another),` : `${option} ${JSON.stringify(path)}`;
  if (!isAbsolute(path)) fail(`${subject} must be an absolute path`);
  if (/["'`$\\\n\r]/u.test(path)) fail(`${subject} may not contain a quote, a backtick, a $, a backslash or a line break`);
  return resolve(path);
}

/** The tracked files of HEAD as a map from path to the mode of the tree entry. */
function trackedFiles() {
  const entries = new Map();
  for (const line of git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], { encoding: 'utf8' }).split(NUL)) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    const [mode] = line.slice(0, tab).split(' ');
    entries.set(line.slice(tab + 1), mode);
  }
  return entries;
}

function walkFiles(directory, prefix = '') {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...walkFiles(join(directory, entry.name), path));
    else if (entry.isFile()) found.push(path);
    else fail(`${join(directory, entry.name)} is not a regular file or directory, which a bundle cannot hold`);
  }
  return found;
}

function hasExecuteBit(path) {
  return (lstatSync(path).mode & 0o111) !== 0;
}

function isTextFile(bytes) {
  return !bytes.includes(0) && Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

function under(path, directories) {
  return directories.some((directory) => path.startsWith(`${directory}/`));
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(readFileSync(import.meta.filename, 'utf8').split('\n').filter((line) => line.startsWith('//')).map((line) => line.slice(3)).join('\n'));
    return;
  }
  if (options.out === undefined) fail(`option --out is required; ${usage()}`);
  const outputDirectory = checkedOutputDirectory(options.out);
  if (options['final-path'] !== undefined && options['final-home'] !== undefined) fail(`give --final-path or --final-home, not both; ${usage()}`);
  const requestedFinal = options['final-path'] === undefined ? undefined : checkedFinalPath(options['final-path']);
  // The home is checked as a final path is, because `<home>/<id>` stands in the same expressions; `<id>` has no such character.
  const finalHome = options['final-home'] === undefined ? undefined : checkedFinalPath(options['final-home'], '--final-home');
  // The default final path is the output directory, which stands in the same expressions, so it is checked too.
  if (requestedFinal === undefined && finalHome === undefined) checkedFinalPath(outputDirectory, '--out');

  const commit = git(['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' }).trim();
  // The committer time of the commit, not the time of the build, so that two builds of one commit write the same manifest.
  const committedAt = Number(git(['show', '--no-patch', '--no-show-signature', '--format=%ct', commit], { encoding: 'utf8' }).trim());
  const tracked = trackedFiles();
  const temporary = mkdtempSync(join(tmpdir(), 'sdlc-bundle-'));
  const created = !existsSync(outputDirectory);
  let finished = false;
  try {
    const staging = join(temporary, 'staging');
    const production = join(temporary, 'production');
    mkdirSync(staging);
    mkdirSync(production);

    // The tracked files of HEAD, outside the checkout, with the development dependencies for the compile.
    const archive = join(temporary, 'source.tar');
    git(['archive', '--format=tar', `--output=${archive}`, 'HEAD', '--', '.', ':(exclude).docs', ':(exclude)tests']);
    run('tar', ['-xf', archive, '-C', staging], temporary);
    for (const file of ['package.json', 'yarn.lock']) if (!existsSync(join(staging, file))) fail(`${file} is not tracked in the HEAD commit ${commit}`);
    run('yarn', ['install', '--frozen-lockfile'], staging, { NODE_ENV: 'development' });
    run('yarn', ['build', '--sourceMap', 'false'], staging);
    if (!existsSync(join(staging, 'dist'))) fail('the compile wrote no dist directory');

    // The runtime dependencies come from a second install that holds the commit's package.json and yarn.lock only.
    for (const file of ['package.json', 'yarn.lock']) writeFileSync(join(production, file), readFileSync(join(staging, file)));
    run('yarn', ['install', '--frozen-lockfile', '--production'], production, { NODE_ENV: 'production' });
    if (!existsSync(join(production, 'node_modules'))) fail('the production install wrote no node_modules directory');

    // The sdlc-owned files of the bundle, with the bytes the hash uses.
    const files = new Map();
    const add = (path, bytes, mode) => files.set(path, { bytes, mode });
    for (const [path, entryMode] of tracked) {
      if (!COPIED_FILES.includes(path) && !under(path, COPIED_DIRECTORIES)) continue;
      if (entryMode !== '100644' && entryMode !== '100755') fail(`${path} is tracked as a ${entryMode === '120000' ? 'symbolic link' : `mode ${entryMode} entry`}, which a bundle cannot hold`);
      add(path, readFileSync(join(staging, path)), entryMode === '100755' ? '755' : '644');
    }
    for (const file of COPIED_FILES) if (!files.has(file)) fail(`${file} is not tracked in the HEAD commit ${commit}`);
    for (const directory of COPIED_DIRECTORIES) if (![...files.keys()].some((path) => path.startsWith(`${directory}/`))) fail(`no file is tracked under ${directory}/ in the HEAD commit ${commit}`);
    for (const path of walkFiles(join(staging, 'dist'))) add(`dist/${path}`, readFileSync(join(staging, 'dist', path)), hasExecuteBit(join(staging, 'dist', path)) ? '755' : '644');
    const manifest = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'));
    const { devDependencies: _development, ...trimmed } = manifest;
    if (typeof manifest.version !== 'string' || !SEMVER.test(manifest.version)) fail(`the package.json version "${manifest.version}" is not a semantic version without build metadata`);
    if (typeof manifest.engines?.node !== 'string') fail('package.json has no engines.node range');
    add('package.json', Buffer.from(`${JSON.stringify(trimmed, null, 2)}\n`), '644');

    // The content hash: sorted lines of the sdlc-owned files, then the lockfile.
    const lockfileSha256 = sha256(readFileSync(join(production, 'yarn.lock')));
    const paths = [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const lines = paths.map((path) => `${path}${NUL}${files.get(path).mode}${NUL}${sha256(files.get(path).bytes)}\n`);
    lines.push(`yarn.lock${NUL}644${NUL}${lockfileSha256}\n`);
    const hash = sha256(Buffer.from(lines.join('')));
    const id = `${manifest.version}-${hash.slice(0, 12)}`;

    // The bundle: the bytes with the placeholder and the derivation replaced, then node_modules, then the manifest.
    mkdirSync(outputDirectory, { recursive: true });
    const finalPath = finalHome === undefined ? requestedFinal ?? checkedFinalPath(realpathSync(outputDirectory), '--out') : join(finalHome, id);
    const entries = [];
    for (const path of paths) {
      const { bytes, mode } = files.get(path);
      let shipped = bytes;
      if ((under(path, PLACEHOLDER_DIRECTORIES) || under(path, DERIVATION_DIRECTORIES)) && isTextFile(bytes)) {
        let text = bytes.toString('utf8');
        if (under(path, PLACEHOLDER_DIRECTORIES)) text = text.split(PLACEHOLDER).join(finalPath);
        if (under(path, DERIVATION_DIRECTORIES)) text = text.split(HOME_DERIVATION).join(`${finalPath}/.claude/agents`);
        shipped = Buffer.from(text, 'utf8');
      }
      const target = join(outputDirectory, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, shipped);
      chmodSync(target, mode === '755' ? 0o755 : 0o644);
      entries.push({ path, mode, sha256: sha256(bytes), installedSha256: sha256(shipped) });
    }
    cpSync(join(production, 'node_modules'), join(outputDirectory, 'node_modules'), { recursive: true, verbatimSymlinks: true });

    for (const path of paths) {
      if (!under(path, ['.claude/agents', '.claude/hooks', '.claude/scripts', 'scripts'])) continue;
      const text = readFileSync(join(outputDirectory, path), 'utf8');
      if (text.includes(PLACEHOLDER)) fail(`${path} still holds the placeholder after the replacement`);
      if (!path.startsWith('scripts/') && text.includes(HOME_AGENTS)) fail(`${path} still derives the sdlc root from ~/.claude/agents after the replacement`);
    }

    const record = {
      schema: SCHEMA,
      id,
      version: manifest.version,
      hash,
      lockfileSha256,
      node: manifest.engines.node,
      platform: `${process.platform}-${process.arch}`,
      sourceCommit: commit,
      builtAt: new Date(committedAt * 1000).toISOString(),
      files: entries,
    };
    writeFileSync(join(outputDirectory, 'bundle.json'), `${JSON.stringify(record, null, 2)}\n`);
    finished = true;
    console.log(`built bundle ${id} in ${outputDirectory}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
    if (!finished && existsSync(outputDirectory)) {
      if (created) rmSync(outputDirectory, { recursive: true, force: true });
      else for (const entry of readdirSync(outputDirectory)) rmSync(join(outputDirectory, entry), { recursive: true, force: true });
    }
  }
}

try {
  main();
} catch (error) {
  console.error(`build-bundle: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
