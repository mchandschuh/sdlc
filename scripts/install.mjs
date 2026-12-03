#!/usr/bin/env node

import { chmod, lstat, mkdir, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, dirname, relative, resolve } from 'node:path';
import { ALL_GIT_HOOKS, DISPATCHING_GIT_HOOKS, SHIM_GIT_HOOKS } from './git_hooks.mjs';

const START = '# >>> sdlc managed hook >>>';
const END = '# <<< sdlc managed hook <<<';
const LEGACY_BLOCKS = {
  'pre-commit': ['# >>> sdlc work-item validation >>>', '# <<< sdlc work-item validation <<<'],
  'post-merge': ['# >>> sdlc work-item completion reminder >>>', '# <<< sdlc work-item completion reminder <<<'],
  'pre-push': ['# >>> sdlc primary release validation >>>', '# <<< sdlc primary release validation <<<'],
};

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

function repositoryRoot() {
  return git(process.cwd(), ['rev-parse', '--show-toplevel']);
}

function hooksDirectory(root) {
  return resolve(root, git(root, ['rev-parse', '--git-path', 'hooks']));
}

function removeBlock(content, [startMarker, endMarker]) {
  let result = content;
  while (true) {
    const start = result.indexOf(startMarker);
    if (start < 0) return result;
    const end = result.indexOf(endMarker, start);
    if (end < 0) return result;
    const lineStart = result.lastIndexOf('\n', start - 1) + 1;
    const prefix = result.slice(0, lineStart);
    const normalizedPrefix = prefix.endsWith('\n\n') ? prefix.slice(0, -1) : prefix;
    let after = end + endMarker.length;
    while (result[after] === '\n' || result[after] === '\r') after += 1;
    result = normalizedPrefix + result.slice(after);
  }
}

function removeManaged(content, name) {
  let result = removeBlock(content, [START, END]);
  const legacy = LEGACY_BLOCKS[name];
  if (legacy) result = removeBlock(result, legacy);
  return result;
}

// The dispatcher is the git_hooks.mjs beside this installer. It is resolved from this script's
// own directory, never from the target repository, because consumer repositories that install
// sdlc hooks do not contain sdlc scripts.
const DISPATCHER = resolve(import.meta.dirname, 'git_hooks.mjs');

// WI-0088: a hook whose handler does nothing gets a block that starts no Node process. It still
// reads its stdin to the end, as the dispatcher does, so Git or another writer never fails writing
// to it. The shell builtin read returns at once when stdin is empty; only when there is input does
// cat drain the rest. The block always ends with status 0, so unmanaged content after it still runs.
const NO_OP_BLOCK_BODY = ['IFS= read -r _ && cat >/dev/null', ':'];

function managedBlock(name) {
  if (!DISPATCHING_GIT_HOOKS.includes(name)) return [START, ...NO_OP_BLOCK_BODY, END].join('\n');
  return [
    START,
    `node "${DISPATCHER}" dispatch "${name}" "$@"`,
    'status=$?',
    'if [ "$status" -ne 0 ]; then exit "$status"; fi',
    END,
  ].join('\n');
}

// WI-0285: in a repository other than the sdlc repository a managed block holds no path: it calls the shim of the sdlc home,
// `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>`, which runs the hook of the bundle the repository's `.sdlc/binding.json`
// pins. The block runs the shim only when the repository is bound (Git runs a hook in the root of the work tree), so a repository
// without a binding passes silently and starts no Node process. pre-commit and pre-push fail closed: they return the shim's
// non-zero status, and one line names the shim when it does not exist. post-merge and post-checkout never end the hook with a
// non-zero status, so the merge or the checkout the user asked for is never turned into a failure. pre-push, the only one of the
// four that Git feeds through standard input, drains it when the block runs nothing, as the no-op block does.
const SHIM_PATH = '"${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs"';
const SHIM_DISPLAY = '${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs';
const FAIL_CLOSED_HOOKS = ['pre-commit', 'pre-push'];

function shimBlock(name) {
  const failClosed = FAIL_CLOSED_HOOKS.includes(name);
  const missing = `sdlc: ${SHIM_DISPLAY} does not exist, so the ${name} hook cannot run the checks of the sdlc bundle this repository is bound to (.sdlc/binding.json); run the repository's setup script or the sdlc installer to install it.`;
  return [
    START,
    'if [ -f .sdlc/binding.json ]; then',
    `  if [ -f ${SHIM_PATH} ]; then`,
    ...(failClosed
      ? [
        `    node ${SHIM_PATH} hook ${name} "$@"`,
        '    sdlc_status=$?',
        '    if [ "$sdlc_status" -ne 0 ]; then exit "$sdlc_status"; fi',
      ]
      : [`    node ${SHIM_PATH} hook ${name} "$@" || :`]),
    '  else',
    `    echo "${missing}" >&2`,
    ...(failClosed ? ['    exit 1'] : []),
    '  fi',
    ...(name === 'pre-push' ? ['else', '  IFS= read -r _ && cat >/dev/null', '  :'] : []),
    'fi',
    END,
  ].join('\n');
}

function withManagedBlock(content, name, block = managedBlock(name)) {
  const base = removeManaged(content, name);
  const lines = base.split('\n');
  const exitIndex = lines.findLastIndex((line) => line.trim() === 'exit 0');
  const blockLines = block.split('\n');
  if (exitIndex >= 0) lines.splice(exitIndex, 0, ...blockLines, '');
  else {
    if (lines.at(-1) !== '') lines.push('');
    lines.push(...blockLines, '');
  }
  return lines.join('\n');
}

function jsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// WI-0281: the registration step. The repository the installer runs in is registered in ~/.sdlc/registry.json
// (schema sdlc-registry/v1) under its identity, and the `repositories` map that older installers wrote to
// ~/.sdlc/config.json is migrated into it. The identity is computed as src/core/repository-identity.ts computes it;
// this script imports no sdlc module because test fixtures copy it alone.
const REGISTRY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/registry/v1';
const REPOSITORY_ID = /^[0-9a-f]{32}$/u;
const BINDING_FILE = '.sdlc/binding.json';
const IDENTITY_BRANCHES = ['master', 'main'];

function hashIdentity(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function normalizeRemoteUrl(origin) {
  return origin
    .replace(/^[a-z]+:\/\//u, '')
    .replace(/^git@/u, '')
    .replace(/^[^:]+:/u, (prefix) => prefix.slice(0, -1) + '/')
    .replace(/\.git$/u, '')
    .replace(/^\/+|\/+$/gu, '');
}

/** The root of the main checkout of the repository containing `path`, or undefined when `path` is in no repository. */
function mainCheckout(path) {
  const top = runGit(path, ['rev-parse', '--show-toplevel']);
  const toplevel = top.ok ? top.stdout.trim() : '';
  if (!toplevel) return undefined;
  const listing = runGit(toplevel, ['worktree', 'list', '--porcelain']);
  if (!listing.ok) return toplevel;
  const first = listing.stdout.split('\n\n')[0].split('\n');
  const entry = first.find((line) => line.startsWith('worktree '));
  if (entry === undefined || first.includes('bare')) return toplevel;
  return resolve(entry.slice('worktree '.length));
}

/**
 * The identity of the repository containing `path`: the repositoryId committed in .sdlc/binding.json on its primary
 * branch (an invalid committed file throws one line naming the file and the branch), otherwise the hash of its
 * normalized origin URL, otherwise of its main checkout's root. A path outside any repository gets the hash of the
 * path as given.
 */
function repositoryIdentity(path) {
  const root = mainCheckout(path);
  if (root === undefined) return { id: hashIdentity(path), root: path };
  const branch = IDENTITY_BRANCHES.find((name) => runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`]).ok);
  if (branch !== undefined) {
    const entry = runGit(root, ['ls-tree', '--name-only', '-z', `refs/heads/${branch}`, '--', BINDING_FILE]);
    if (entry.ok && entry.stdout.split('\0').includes(BINDING_FILE)) {
      const content = runGit(root, ['cat-file', 'blob', `refs/heads/${branch}:${BINDING_FILE}`]);
      let id;
      try {
        const value = JSON.parse(content.ok ? content.stdout : '');
        if (jsonObject(value) && typeof value.repositoryId === 'string' && REPOSITORY_ID.test(value.repositoryId)) id = value.repositoryId;
      } catch {
        // Reported below.
      }
      if (id === undefined) throw new Error(`${BINDING_FILE} on branch ${branch} of ${root} is not valid JSON with a repositoryId of 32 lowercase hex characters; fix it and rerun the installer. Nothing was changed.`);
      return { id, root };
    }
  }
  const origin = runGit(root, ['config', '--get', 'remote.origin.url']);
  const normalized = origin.ok ? normalizeRemoteUrl(origin.stdout.trim()) : '';
  return { id: hashIdentity(normalized || root), root };
}

function registryRoot(value) {
  return typeof value === 'string' && value.startsWith('/') && value.length > 1 && !value.split('/').includes('..');
}

/** The problems of a registry document against sdlc-registry/v1; empty when it is valid. */
function registryProblems(value) {
  if (!jsonObject(value)) return ['it is not a JSON object'];
  const problems = Object.keys(value).filter((name) => name !== 'schema' && name !== 'repositories').map((name) => `${name} is not a property of the registry`);
  if (value.schema !== REGISTRY_SCHEMA) problems.push(`schema must be ${REGISTRY_SCHEMA}`);
  if (!jsonObject(value.repositories)) return [...problems, 'repositories must be an object'];
  for (const [id, entry] of Object.entries(value.repositories)) {
    if (!REPOSITORY_ID.test(id)) problems.push(`repositories key ${JSON.stringify(id)} is not 32 lowercase hex characters`);
    if (!jsonObject(entry) || Object.keys(entry).some((name) => name !== 'roots')) problems.push(`repositories.${id} must be an object with only roots`);
    else if (!Array.isArray(entry.roots) || entry.roots.length === 0 || !entry.roots.every(registryRoot) || new Set(entry.roots).size !== entry.roots.length) {
      problems.push(`repositories.${id}.roots must be a non-empty array of distinct absolute paths without ".." segments`);
    }
  }
  return problems;
}

async function writeAtomically(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/** Make `root` a root of `id` only: add it when missing and remove it from every other entry; entries left without roots are dropped. */
function placeRoot(repositories, id, root) {
  for (const [other, roots] of repositories) {
    if (other !== id && roots.includes(root)) repositories.set(other, roots.filter((candidate) => candidate !== root));
  }
  if (!repositories.has(id)) repositories.set(id, []);
  if (!repositories.get(id).includes(root)) repositories.get(id).push(root);
  for (const [other, roots] of [...repositories]) if (roots.length === 0) repositories.delete(other);
}

/**
 * WI-0281: register the repository the installer runs in. Every read and check happens before the first write, so a
 * refusal leaves both files unchanged:
 *  - the identity of the repository (an invalid committed binding is refused);
 *  - ~/.sdlc/registry.json, when it exists, is the only source (an invalid file is refused); otherwise the
 *    `repositories` map of ~/.sdlc/config.json, when there is one, is migrated: each mapped path is registered under
 *    its identity's root (a linked worktree as its main checkout), and a config.json that is not a JSON object is refused.
 * The main checkout's root is then added to its id and removed from every other entry. The registry is written (through
 * a temporary file and a rename) only when its content changes. After writing a registry it migrated, config.json is
 * rewritten without `repositories`, keeping every other property; no config.json is ever created.
 */
async function installRegistration(directoryOfRun) {
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is required to install ~/.sdlc/registry.json.');
  const directory = resolve(home, '.sdlc');
  const registryPath = resolve(directory, 'registry.json');
  const configPath = resolve(directory, 'config.json');
  const identity = repositoryIdentity(directoryOfRun);

  const repositories = new Map();
  let existing;
  let config;
  let migrate = false;
  if (existsSync(registryPath)) {
    try {
      existing = JSON.parse(await readFile(registryPath, 'utf8'));
    } catch {
      throw new Error(`Cannot update ${registryPath}: it does not contain valid JSON. Fix or remove it and rerun the installer.`);
    }
    const problems = registryProblems(existing);
    if (problems.length > 0) throw new Error(`Cannot update ${registryPath}: it is not a valid ${REGISTRY_SCHEMA} registry (${problems.join('; ')}). Fix or remove it and rerun the installer.`);
    for (const [id, entry] of Object.entries(existing.repositories)) repositories.set(id, [...entry.roots]);
  } else if (existsSync(configPath)) {
    try {
      config = JSON.parse(await readFile(configPath, 'utf8'));
    } catch {
      throw new Error(`Cannot migrate ${configPath}: it does not contain valid JSON. Fix or remove it and rerun the installer.`);
    }
    if (!jsonObject(config)) throw new Error(`Cannot migrate ${configPath}: its content is not a JSON object. Fix or remove it and rerun the installer.`);
    if (Object.hasOwn(config, 'repositories')) {
      if (!jsonObject(config.repositories)) throw new Error(`Cannot migrate ${configPath}: its repositories property is not a JSON object. Fix or remove it and rerun the installer.`);
      migrate = true;
      const migrated = [];
      for (const [name, path] of Object.entries(config.repositories)) {
        if (!registryRoot(path)) throw new Error(`Cannot migrate ${configPath}: repositories.${name} is not an absolute path without ".." segments. Fix or remove it and rerun the installer.`);
        migrated.push(repositoryIdentity(path));
      }
      for (const { id, root } of migrated) placeRoot(repositories, id, root);
    }
  }
  const registered = repositories.get(identity.id)?.includes(identity.root) ?? false;
  const before = existing === undefined ? undefined : JSON.stringify(existing.repositories);
  const startedFromRegistry = existing !== undefined;
  const preexisting = startedFromRegistry && registered;
  placeRoot(repositories, identity.id, identity.root);
  const document = { schema: REGISTRY_SCHEMA, repositories: Object.fromEntries([...repositories].map(([id, roots]) => [id, { roots }])) };
  if (before === undefined || before !== JSON.stringify(document.repositories)) {
    await mkdir(directory, { recursive: true });
    await writeAtomically(registryPath, document);
  }
  if (migrate) {
    const { repositories: _migrated, ...rest } = config;
    await writeAtomically(configPath, rest);
  }
  return { path: registryPath, id: identity.id, root: identity.root, status: preexisting ? 'present' : 'registered' };
}

/**
 * WI-0285: whether `root` shares its Git common directory with the sdlc checkout holding this installer, the rule the binding
 * step uses for `self`. The sdlc repository and its linked worktrees keep the hooks that run this checkout's dispatcher.
 */
function isSelfRepository(root) {
  const installerCommon = commonDirectory(resolve(import.meta.dirname, '..'));
  return installerCommon !== null && installerCommon === commonDirectory(root);
}

/** The hooks of the sdlc repository itself: every hook of ALL_GIT_HOOKS gets a block, as before WI-0285. */
async function installSelfHooks(directory) {
  await mkdir(directory, { recursive: true });
  for (const name of ALL_GIT_HOOKS) {
    const path = resolve(directory, name);
    const existing = existsSync(path) ? await readFile(path, 'utf8') : '#!/bin/sh\n';
    await writeFile(path, withManagedBlock(existing, name), 'utf8');
    await chmod(path, 0o755);
  }
  return ALL_GIT_HOOKS.map((name) => resolve(directory, name));
}

/**
 * WI-0285: the hooks of a repository other than the sdlc repository. The four SHIM_GIT_HOOKS get the shim block; the managed,
 * no-op and legacy blocks of earlier installers are removed from every other hook, a hook file left with nothing but its
 * `#!/bin/sh` line is removed, and every other line is kept. The hooks directory is the one Git uses for the repository
 * (`core.hooksPath` included); a directory that holds a file the repository tracks is left unchanged, with one warning line.
 */
async function installShimHooks(root, directory) {
  const tracked = runGit(root, ['ls-files', '-z', '--', directory]);
  if (tracked.ok && tracked.stdout.split('\0').some(Boolean)) {
    const shown = relative(root, directory) || directory;
    console.error(`sdlc: the hooks directory ${shown} holds files that this repository tracks, so no hook was installed there; make its pre-commit, pre-push, post-merge and post-checkout hooks run \`${SHIM_DISPLAY} hook <name>\` when .sdlc/binding.json exists.`);
    return [];
  }
  await mkdir(directory, { recursive: true });
  const written = [];
  for (const name of ALL_GIT_HOOKS) {
    const path = resolve(directory, name);
    const existing = existsSync(path) ? await readFile(path, 'utf8') : null;
    if (SHIM_GIT_HOOKS.includes(name)) {
      await writeFile(path, withManagedBlock(existing ?? '#!/bin/sh\n', name, shimBlock(name)), 'utf8');
      await chmod(path, 0o755);
      written.push(path);
      continue;
    }
    if (existing === null) continue;
    const remaining = removeManaged(existing, name);
    if (remaining === existing) continue;
    if (remaining.trim() === '#!/bin/sh') await rm(path);
    else await writeFile(path, remaining, 'utf8');
  }
  return written;
}

async function installHooks(root) {
  const directory = hooksDirectory(root);
  return isSelfRepository(root) ? installSelfHooks(directory) : installShimHooks(root, directory);
}

// The sdlc checkout this installer belongs to, resolved from the script's own directory like the dispatcher.
const SDLC_ROOT = resolve(import.meta.dirname, '..');

const USAGE = `Usage: node <sdlc>/scripts/install.mjs [options]

Installs sdlc for the Git repository that contains the current directory. <sdlc> is the sdlc checkout
this installer belongs to: ${SDLC_ROOT}

Options:
  -h, --help       Print this help and exit. Changes nothing.
  --hooks          Install the sdlc managed block into the Git hooks of the repository, in the hooks
                   directory Git uses for it (git rev-parse --git-path hooks, core.hooksPath included).
                   In a repository other than the sdlc repository the hooks are pre-commit, pre-push,
                   post-merge and post-checkout, each running \`\${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook
                   <name>\` when .sdlc/binding.json exists and nothing otherwise, with no path into a
                   checkout or a bundle; the blocks of earlier installers are replaced, and a hooks
                   directory the repository tracks is left unchanged with one warning. In the sdlc
                   repository itself pre-commit, post-merge and pre-push call node
                   <sdlc>/scripts/git_hooks.mjs dispatch and the other hooks get a block that does
                   nothing. Content outside the block is kept. Requires <sdlc>/dist (run \`yarn build\`)
                   and a runnable <sdlc>/bin/cli.js; without them nothing is changed.
  --skill <dir>    Also --skill=<dir>. Link <dir>/SKILL.md to <sdlc>/SKILL.md, creating <dir>; ~ expands
                   to HOME. Replaces a link that points elsewhere, never a regular file.
  --no-agents      Do not link ~/.claude/agents.

Every run except --help:
  - registers the repository in ~/.sdlc/registry.json (schema sdlc-registry/v1), which maps each repository
    id to the roots of its clones: the id is the repositoryId committed in .sdlc/binding.json on the primary
    branch, otherwise a hash of the normalized origin URL, otherwise of the root path, and the root is the
    main checkout, also when the installer runs in a linked worktree. The file is created when it does not
    exist and rewritten only when its content changes; the root is added to its id and removed from every
    other entry, so two repositories with one directory name both stay registered. When there is no registry
    yet, the repositories map of ~/.sdlc/config.json that older installers wrote is migrated into it (each
    mapped path under its identity) and removed from ~/.sdlc/config.json, which keeps every other property
    and is never created. An invalid registry, an invalid ~/.sdlc/config.json to migrate, or an invalid
    committed binding fails the run before anything else changes, naming the file. The registry entry of the
    JSON report gives path, id, root and status (registered or present);
  - links ~/.claude/agents to <sdlc>/.claude/agents, replacing a link that points elsewhere and never
    a real directory, unless --no-agents is given;
  - binds the repository to the version of <sdlc>: on main or master it commits the pin
    .sdlc/version.json and the entry scripts .sdlc/scripts/*.mjs, and only those paths, when they
    differ from HEAD. It changes nothing when they already match or in the sdlc repository itself, and
    refuses without changes on another branch, on a detached HEAD, or when those paths have uncommitted
    changes. The binding entry of the JSON report gives the outcome;
  - adds the ignore rule .claude/.scratch/, where sdlc agents keep their temporary files, to the
    repository's .gitignore: when the .gitignore committed at HEAD has no such line, on main or master
    it appends the line (creating .gitignore) and commits only .gitignore. It changes nothing when the
    rule is already there, and refuses without changes on another branch, on a detached HEAD, on a
    branch with no commit, or when .gitignore has uncommitted changes. The gitignore entry of the JSON
    report gives the outcome.
Without --hooks the Git hooks are not changed; without --skill no SKILL.md link is made.
An unknown option or an extra argument changes nothing and fails.`;

/** Parse every argument before anything changes; an argument error is thrown as one line. */
function parseArguments(argv) {
  const options = { help: false, hooks: false, agents: true, skill: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '-h' || argument === '--help') options.help = true;
    else if (argument === '--hooks') options.hooks = true;
    else if (argument === '--no-agents') options.agents = false;
    else if (argument === '--skill' || argument.startsWith('--skill=')) {
      const value = argument === '--skill' ? argv[index + 1] : argument.slice('--skill='.length);
      if (!value || (argument === '--skill' && value.startsWith('-'))) throw new Error('--skill requires a directory argument.');
      if (argument === '--skill') index += 1;
      options.skill ??= value;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown option ${JSON.stringify(argument)}; run install.mjs --help for the options. Nothing was changed.`);
    } else {
      throw new Error(`Unexpected argument ${JSON.stringify(argument)}; install.mjs takes options only (run install.mjs --help). Nothing was changed.`);
    }
  }
  return options;
}

/**
 * WI-0148: the installed hooks run the sdlc CLI, which needs the build. Check both before anything is written: dist/
 * must exist, and bin/cli.js must run the way the dispatcher runs it (node <cli>), here with --version.
 */
function checkHookPrerequisites() {
  const dist = resolve(SDLC_ROOT, 'dist');
  if (!existsSync(dist)) {
    throw new Error(`${dist} is missing, and the sdlc Git hooks need the built CLI: run \`yarn build\` in ${SDLC_ROOT}, then rerun. Nothing was changed.`);
  }
  const cli = resolve(SDLC_ROOT, 'bin', 'cli.js');
  const probe = spawnSync(process.execPath, [cli, '--version'], { cwd: SDLC_ROOT, stdio: 'ignore', timeout: 60_000 });
  if (probe.error || probe.status !== 0) {
    const cause = probe.error ? probe.error.message : probe.status === null ? `signal ${probe.signal}` : `exit status ${probe.status}`;
    throw new Error(`The sdlc CLI ${cli} cannot run (${cause.replace(/\s+/gu, ' ')}): run \`yarn install\` and \`yarn build\` in ${SDLC_ROOT}, then rerun. Nothing was changed.`);
  }
}

function expandHome(path) {
  if (path !== '~' && !path.startsWith('~/')) return path;
  const home = process.env.HOME;
  if (!home) throw new Error(`HOME is required to expand ${path}.`);
  return resolve(home, path.slice(2));
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function installSkill(directory) {
  // Resolve from this script's own directory (scripts/) up to the sdlc repository
  // root, independent of cwd, so the installer works when run from other repositories.
  const source = resolve(import.meta.dirname, '..', 'SKILL.md');
  if (!existsSync(source)) throw new Error(`Skill source ${source} does not exist.`);
  const target = resolve(process.cwd(), expandHome(directory));
  await mkdir(target, { recursive: true });
  const path = resolve(target, 'SKILL.md');
  const existing = await lstatOrNull(path);
  let status = 'created';
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error(`Refusing to overwrite non-symlink ${path}.`);
    const current = resolve(dirname(path), await readlink(path));
    if (current === source) return { path, target: source, status: 'unchanged' };
    await unlink(path);
    status = 'replaced';
  }
  await symlink(source, path, 'file');
  return { path, target: source, status };
}

/**
 * Link ~/.claude/agents to this repository's .claude/agents directory so the sdlc agents are
 * available in every repository. Runs by default; --no-agents disables it. An existing real
 * directory or file is never replaced: it is reported as skipped so the install still succeeds.
 */
async function installAgents(enabled) {
  if (!enabled) return { status: 'disabled' };
  const source = resolve(import.meta.dirname, '..', '.claude', 'agents');
  if (!existsSync(source)) return { status: 'skipped', reason: `Agent definitions ${source} do not exist.` };
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is required to install ~/.claude/agents.');
  const path = resolve(home, '.claude', 'agents');
  const existing = await lstatOrNull(path);
  let status = 'created';
  if (existing) {
    if (!existing.isSymbolicLink()) return { path, target: source, status: 'skipped', reason: `Refusing to replace non-symlink ${path}.` };
    const current = resolve(dirname(path), await readlink(path));
    if (current === source) return { path, target: source, status: 'unchanged' };
    await unlink(path);
    status = 'replaced';
  }
  await mkdir(dirname(path), { recursive: true });
  await symlink(source, path, 'dir');
  return { path, target: source, status };
}

// WI-0169: the binding step. A repository other than the sdlc repository is bound to the version of
// the sdlc checkout holding this installer: the pin .sdlc/version.json and six entry scripts, byte
// copies of scripts/repository-entry.mjs, are committed on `main` or `master`. Only the pin and the
// entry scripts are committed, never the sdlc scripts themselves (see SKILL.md section 7).
const ENTRY_SCRIPT_NAMES = [
  'launch.mjs',
  'sdlc-status.mjs',
  'sdlc-dispatch-watch.mjs',
  'sdlc-dispatch-preview.mjs',
  'sdlc-orchestrator-state.mjs',
  'sdlc-run-usage.mjs',
];
const PIN_PATH = '.sdlc/version.json';
const BINDING_PATHS = [PIN_PATH, ...ENTRY_SCRIPT_NAMES.map((name) => `.sdlc/scripts/${name}`)];
const PRIMARY_BRANCHES = ['main', 'master'];

/** Run git without inheriting any stream, so its output never mixes with the JSON report. */
function runGit(root, args, encoding = 'utf8') {
  const result = spawnSync('git', ['-C', root, ...args], { encoding, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: !result.error && result.status === 0, stdout: result.stdout, stderr: String(result.stderr ?? result.error?.message ?? '') };
}

function oneLine(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

function commonDirectory(directory) {
  const result = runGit(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!result.ok) return null;
  try {
    return realpathSync(result.stdout.trim());
  } catch {
    return null;
  }
}

/** The seven files the binding commits, or the reason they cannot be built from this checkout. */
async function expectedBinding() {
  const checkout = resolve(import.meta.dirname, '..');
  let version;
  try {
    version = JSON.parse(await readFile(resolve(checkout, 'package.json'), 'utf8')).version;
  } catch {
    version = undefined;
  }
  if (typeof version !== 'string' || version === '') return { reason: `The sdlc checkout ${checkout} has no package.json version to pin.` };
  const entryPath = resolve(import.meta.dirname, 'repository-entry.mjs');
  if (!existsSync(entryPath)) return { reason: `The sdlc checkout ${checkout} has no scripts/repository-entry.mjs to commit as the entry scripts.` };
  const entry = await readFile(entryPath);
  const files = new Map([[PIN_PATH, Buffer.from(`${JSON.stringify({ version }, null, 2)}\n`, 'utf8')]]);
  for (const name of ENTRY_SCRIPT_NAMES) files.set(`.sdlc/scripts/${name}`, entry);
  return { version, files };
}

function committedBytes(root, path) {
  const result = runGit(root, ['cat-file', 'blob', `HEAD:${path}`], 'buffer');
  return result.ok ? result.stdout : null;
}

/** Put the binding paths, and the directories this run created, back as HEAD and the run found them. */
async function restoreBinding(root, createdDirectories) {
  const problems = [];
  for (const path of BINDING_PATHS) {
    const inHead = runGit(root, ['cat-file', '-e', `HEAD:${path}`]).ok;
    if (inHead) {
      const restored = runGit(root, ['checkout', 'HEAD', '--', path]);
      if (!restored.ok) problems.push(`${path}: ${oneLine(restored.stderr)}`);
      continue;
    }
    const unstaged = runGit(root, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', path]);
    if (!unstaged.ok) problems.push(`${path}: ${oneLine(unstaged.stderr)}`);
    await rm(resolve(root, path), { force: true });
  }
  for (const directory of [...createdDirectories].reverse()) {
    try {
      await rmdir(directory);
    } catch {
      // A directory that is not empty holds files this run did not write; it stays.
    }
  }
  return problems;
}

async function installBinding(root) {
  if (isSelfRepository(root)) return { status: 'self' };

  const expected = await expectedBinding();
  if (!expected.files) return { status: 'refused', reason: expected.reason };
  const { version, files } = expected;

  const differing = BINDING_PATHS.filter((path) => {
    const committed = committedBytes(root, path);
    return committed === null || !committed.equals(files.get(path));
  });
  if (differing.length === 0) return { status: 'unchanged', version };

  const branchResult = runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branchResult.ok) return { status: 'refused', reason: 'HEAD is detached; check out main or master to bind this repository.' };
  const branch = branchResult.stdout.trim();
  if (!PRIMARY_BRANCHES.includes(branch)) {
    return { status: 'refused', reason: `The current branch is ${branch}; the binding is committed only on main or master.` };
  }
  const head = runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok) return { status: 'refused', reason: `The branch ${branch} has no commit yet; commit once before binding this repository.` };
  const previous = head.stdout.trim();

  const status = runGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', ...BINDING_PATHS]);
  if (!status.ok) return { status: 'refused', reason: `git status failed: ${oneLine(status.stderr)}` };
  const dirty = status.stdout.split('\n').filter(Boolean).map((line) => line.slice(3));
  if (dirty.length > 0) {
    return { status: 'refused', reason: `Uncommitted changes to ${dirty.join(', ')}; commit or discard them before binding this repository.` };
  }

  const createdDirectories = [];
  for (const directory of [resolve(root, '.sdlc'), resolve(root, '.sdlc', 'scripts')]) {
    if (!existsSync(directory)) createdDirectories.push(directory);
  }
  let failure;
  try {
    await mkdir(resolve(root, '.sdlc', 'scripts'), { recursive: true });
    for (const path of differing) await writeFile(resolve(root, path), files.get(path));
    const added = runGit(root, ['add', '--', ...differing]);
    if (!added.ok) failure = `git add failed: ${oneLine(added.stderr)}`;
    else {
      const message = `chore(sdlc): bind this repository to sdlc ${version}\n\nWritten by the sdlc installer (scripts/install.mjs): the version pin ${PIN_PATH} and the entry scripts in .sdlc/scripts/.\n`;
      const committed = runGit(root, ['commit', '--quiet', '--only', '-m', message, '--', ...differing]);
      if (!committed.ok) failure = `git commit failed: ${oneLine(committed.stderr) || 'no reason given'}`;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (failure === undefined) {
    const tip = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
    const parent = runGit(root, ['rev-parse', 'HEAD^']).stdout.trim();
    if (tip !== previous && parent === previous) return { status: 'committed', version, commit: tip };
    failure = 'git commit did not create a commit on top of the previous tip.';
  }
  const problems = await restoreBinding(root, createdDirectories);
  const restored = problems.length === 0 ? '' : ` Restoring the binding paths also failed: ${problems.join('; ')}.`;
  return { status: 'refused', reason: `${failure}${restored}` };
}

// WI-0140: the ignore rule for the agents' scratch files (`.claude/.scratch/<ID>/` in every worktree). The sdlc
// repository commits it to its own .gitignore; this step commits it to the .gitignore of the repository the
// installer runs in, on `main` or `master`, and touches no other path.
const SCRATCH_RULE = '.claude/.scratch/';
const GITIGNORE = '.gitignore';

/** Put .gitignore, in the index and the working tree, back as HEAD and the run found it. */
async function restoreGitignore(root, inHead) {
  if (inHead) {
    const restored = runGit(root, ['checkout', 'HEAD', '--', GITIGNORE]);
    return restored.ok ? [] : [`${GITIGNORE}: ${oneLine(restored.stderr)}`];
  }
  const problems = [];
  const unstaged = runGit(root, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', GITIGNORE]);
  if (!unstaged.ok) problems.push(`${GITIGNORE}: ${oneLine(unstaged.stderr)}`);
  await rm(resolve(root, GITIGNORE), { force: true });
  return problems;
}

async function installGitignore(root) {
  const path = resolve(root, GITIGNORE);
  const committed = committedBytes(root, GITIGNORE);
  const content = committed === null ? '' : committed.toString('utf8');
  if (content.split(/\r?\n/u).some((line) => line.trim() === SCRATCH_RULE)) return { path, status: 'present' };

  const branchResult = runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branchResult.ok) return { path, status: 'refused', reason: `HEAD is detached; check out main or master to commit the ${SCRATCH_RULE} rule to ${GITIGNORE}.` };
  const branch = branchResult.stdout.trim();
  if (!PRIMARY_BRANCHES.includes(branch)) {
    return { path, status: 'refused', reason: `The current branch is ${branch}; the ${SCRATCH_RULE} rule is committed to ${GITIGNORE} only on main or master.` };
  }
  const head = runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok) return { path, status: 'refused', reason: `The branch ${branch} has no commit yet; commit once before the ${SCRATCH_RULE} rule can be committed to ${GITIGNORE}.` };
  const previous = head.stdout.trim();

  const status = runGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', GITIGNORE]);
  if (!status.ok) return { path, status: 'refused', reason: `git status failed: ${oneLine(status.stderr)}` };
  if (status.stdout.split('\n').some(Boolean)) {
    return { path, status: 'refused', reason: `Uncommitted changes to ${GITIGNORE}; commit or discard them before the ${SCRATCH_RULE} rule can be committed.` };
  }

  const separator = content === '' || content.endsWith('\n') ? '' : '\n';
  let failure;
  try {
    await writeFile(path, `${content}${separator}${SCRATCH_RULE}\n`, 'utf8');
    const added = runGit(root, ['add', '--', GITIGNORE]);
    if (!added.ok) failure = `git add failed: ${oneLine(added.stderr)}`;
    else {
      const message = `chore(sdlc): ignore agent scratch files\n\nWritten by the sdlc installer (scripts/install.mjs): adds ${SCRATCH_RULE} to ${GITIGNORE}, where sdlc agents keep their temporary files.\n`;
      const commit = runGit(root, ['commit', '--quiet', '--only', '-m', message, '--', GITIGNORE]);
      if (!commit.ok) failure = `git commit failed: ${oneLine(commit.stderr) || 'no reason given'}`;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (failure === undefined) {
    const tip = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
    const parent = runGit(root, ['rev-parse', 'HEAD^']).stdout.trim();
    if (tip !== previous && parent === previous) return { path, status: 'committed', commit: tip };
    failure = 'git commit did not create a commit on top of the previous tip.';
  }
  const problems = await restoreGitignore(root, committed !== null);
  const restored = problems.length === 0 ? '' : ` Restoring ${GITIGNORE} also failed: ${problems.join('; ')}.`;
  return { path, status: 'refused', reason: `${failure}${restored}` };
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
  } else {
    if (options.hooks) checkHookPrerequisites();
    const root = repositoryRoot();
    const registry = await installRegistration(root);
    const hooks = options.hooks ? await installHooks(root) : [];
    const skill = options.skill ? await installSkill(options.skill) : null;
    const agents = await installAgents(options.agents);
    let binding;
    try {
      binding = await installBinding(root);
    } catch (error) {
      binding = { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
    }
    let gitignore;
    try {
      gitignore = await installGitignore(root);
    } catch (error) {
      gitignore = { path: resolve(root, GITIGNORE), status: 'refused', reason: error instanceof Error ? error.message : String(error) };
    }
    console.log(JSON.stringify({ repositoryRoot: root, registry, hooks, skill, agents, binding, gitignore }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'SDLC installation failed');
  process.exitCode = 1;
}
