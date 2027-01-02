#!/usr/bin/env node

import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALL_GIT_HOOKS, DISPATCHING_GIT_HOOKS, SHIM_GIT_HOOKS, NOTICE_MARKER, NOTICE_PATH, noticeHiddenBy } from './git_hooks.mjs';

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
 * WI-0281, WI-0298: register the repository the installer runs in. Every read and check happens before the first write, so a
 * refusal leaves both files unchanged:
 *  - the identity of the repository (an invalid committed binding is refused);
 *  - ~/.sdlc/registry.json, when it exists, is the starting point (an invalid file is refused);
 *  - the `repositories` map of ~/.sdlc/config.json, whenever that file holds one and whether or not a registry exists, is
 *    migrated: each mapped path is registered under its identity's root (a linked worktree as its main checkout), and a
 *    config.json that is not a JSON object, or whose map is not one of absolute paths, is refused.
 * The main checkout's root is then added to its id and removed from every other entry. The registry is written (through
 * a temporary file and a rename) only when its content changes. After writing the registry, a config.json whose map was
 * migrated is rewritten without `repositories`, keeping every other property; no config.json is ever created. A run that
 * migrates a map, or on a dry run would migrate one, reports it as `migrated`: the path of config.json and each entry of the
 * map with its name, its mapped path and the id and root the registry holds for it.
 */
async function installRegistration(directoryOfRun, { idOverride, dryRun = false } = {}) {
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is required to install ~/.sdlc/registry.json.');
  const directory = resolve(home, '.sdlc');
  const registryPath = resolve(directory, 'registry.json');
  const configPath = resolve(directory, 'config.json');
  const identity = repositoryIdentity(directoryOfRun);
  if (idOverride !== undefined) identity.id = idOverride;

  const repositories = new Map();
  let existing;
  let config;
  const mapped = [];
  if (existsSync(registryPath)) {
    try {
      existing = JSON.parse(await readFile(registryPath, 'utf8'));
    } catch {
      throw new Error(`Cannot update ${registryPath}: it does not contain valid JSON. Fix or remove it and rerun the installer.`);
    }
    const problems = registryProblems(existing);
    if (problems.length > 0) throw new Error(`Cannot update ${registryPath}: it is not a valid ${REGISTRY_SCHEMA} registry (${problems.join('; ')}). Fix or remove it and rerun the installer.`);
    for (const [id, entry] of Object.entries(existing.repositories)) repositories.set(id, [...entry.roots]);
  }
  const registered = repositories.get(identity.id)?.includes(identity.root) ?? false;
  if (existsSync(configPath)) {
    try {
      config = JSON.parse(await readFile(configPath, 'utf8'));
    } catch {
      throw new Error(`Cannot migrate ${configPath}: it does not contain valid JSON. Fix or remove it and rerun the installer.`);
    }
    if (!jsonObject(config)) throw new Error(`Cannot migrate ${configPath}: its content is not a JSON object. Fix or remove it and rerun the installer.`);
    if (Object.hasOwn(config, 'repositories')) {
      if (!jsonObject(config.repositories)) throw new Error(`Cannot migrate ${configPath}: its repositories property is not a JSON object. Fix or remove it and rerun the installer.`);
      for (const [name, path] of Object.entries(config.repositories)) {
        if (!registryRoot(path)) throw new Error(`Cannot migrate ${configPath}: repositories.${name} is not an absolute path without ".." segments. Fix or remove it and rerun the installer.`);
        mapped.push({ name, path, ...repositoryIdentity(path) });
      }
      for (const { id, root } of mapped) placeRoot(repositories, id, root);
    }
  }
  const migrate = config !== undefined && Object.hasOwn(config, 'repositories');
  const before = existing === undefined ? undefined : JSON.stringify(existing.repositories);
  const preexisting = existing !== undefined && registered;
  placeRoot(repositories, identity.id, identity.root);
  const document = { schema: REGISTRY_SCHEMA, repositories: Object.fromEntries([...repositories].map(([id, roots]) => [id, { roots }])) };
  const result = { path: registryPath, id: identity.id, root: identity.root, status: preexisting ? 'present' : dryRun ? 'would-register' : 'registered' };
  if (migrate) {
    result.migrated = {
      path: configPath,
      repositories: mapped.map(({ name, path, id, root }) => ({ name, path, id: [...repositories].find(([, roots]) => roots.includes(root))?.[0] ?? id, root })),
    };
  }
  if (dryRun) return result;
  if (before === undefined || before !== JSON.stringify(document.repositories)) {
    await mkdir(directory, { recursive: true });
    await writeAtomically(registryPath, document);
  }
  if (migrate) {
    const { repositories: _migrated, ...rest } = config;
    await writeAtomically(configPath, rest);
  }
  return result;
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

async function installHooks(root, dryRun = false) {
  const directory = hooksDirectory(root);
  if (dryRun) {
    if (isSelfRepository(root)) return ALL_GIT_HOOKS.map((name) => resolve(directory, name));
    const tracked = runGit(root, ['ls-files', '-z', '--', directory]);
    if (tracked.ok && tracked.stdout.split('\0').some(Boolean)) return [];
    return SHIM_GIT_HOOKS.map((name) => resolve(directory, name));
  }
  return isSelfRepository(root) ? installSelfHooks(directory) : installShimHooks(root, directory);
}

// The sdlc checkout this installer belongs to, resolved from the script's own directory like the dispatcher.
const SDLC_ROOT = resolve(import.meta.dirname, '..');

const USAGE = `Usage: node <sdlc>/scripts/install.mjs [options]

The developer setup step. <sdlc> is the sdlc checkout this installer belongs to: ${SDLC_ROOT}
A run builds the bundle of the checkout's HEAD commit, installs it into the sdlc home (SDLC_HOME when that is set
and not empty, otherwise ~/.sdlc) and sets up the Git repository that contains the current directory. Nothing it
writes refers to the checkout, so the checkout can be renamed or removed afterwards.
Every run, with or without --bind, leaves the sdlc notice SDLC-NOTICE.md in the repository root, and is refused when a
file of that name is not an sdlc notice or a Git ignore rule or the export-ignore attribute hides it (--link-source
reports that instead). Without --bind the run commits nothing and says so when the notice is not committed yet.
The repository's own LICENSE, NOTICE and README are never touched. The sdlc repository itself gets no notice.

Options:
  -h, --help         Print this help and exit. Changes nothing.
  --bind             Also bind the repository: write .sdlc/binding.json for the bundle and the repository's init script
                     scripts/init.mjs and scripts/init.sh, byte copies of scripts/init-template.mjs and
                     scripts/init-sh-template.sh of the bundle (executable), and the sdlc notice SDLC-NOTICE.md, a byte
                     copy of scripts/notice-template.md of the bundle that states the terms of the files sdlc writes
                     into a repository (its own LICENSE, NOTICE and README are never touched), and commit them
                     on main or master in one commit that also removes the legacy pin .sdlc/version.json and the six
                     .sdlc/scripts/*.mjs entry scripts where they are committed, and no other path. A repository
                     already bound to that bundle gets no commit when both init scripts and the notice have those bytes and
                     the scripts are executable, and otherwise one commit that adds or updates only those files. Refused, changing
                     nothing, on another branch, on a detached HEAD, with uncommitted changes to a path the commit
                     would change, when HEAD holds a scripts/init.mjs or scripts/init.sh that is not an sdlc init script
                     or a SDLC-NOTICE.md that is not an sdlc notice (it lacks the marker line of the template), in the sdlc
                     repository itself, and for a bundle of a lower version
                     than the bound one without --allow-downgrade. After a bind it prints one warning line on standard
                     error when no remote-tracking branch of this checkout's origin contains the bound commit (or
                     there is no origin): a clone on a machine without an sdlc checkout that holds the commit cannot
                     install the bundle; push the commit, or evaluate \`node scripts/init.mjs --sdlc <checkout>\`
                     there. Equivalent to running \`sdlc bind <id>\` afterwards.
  --allow-downgrade  With --bind, bind a bundle of a lower version than the one the repository is bound to.
  --dry-run          Make every check of the run it stands for, including the build (into a temporary directory
                     that is removed), print that run's report marked as a dry run with what each step would do,
                     exit as that run would, and write nothing. The report's registry.migrated names the
                     migration of the repositories map of ~/.sdlc/config.json that the run would perform.
  --link-source      The rollback to the legacy layout: build and install nothing and write nothing in the sdlc
                     home; link ~/.claude/agents to <sdlc>/.claude/agents; and otherwise run the installer as it
                     was before the bundle layout: the Git hooks with --hooks, the --skill link to
                     <sdlc>/SKILL.md, the commit of the pin .sdlc/version.json and the entry scripts
                     .sdlc/scripts/*.mjs and the notice, and the .gitignore step. Cannot be combined with --bind.
  --hooks            Install the Git hooks (accepted for compatibility: a default run always installs them). In a
                     repository other than the sdlc repository they are pre-commit, pre-push, post-merge and
                     post-checkout, each running \`\${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>\` when
                     .sdlc/binding.json exists and nothing otherwise, with no path into a checkout or a bundle;
                     the blocks of earlier installers are replaced, and a hooks directory the repository tracks is
                     left unchanged with one warning. In the sdlc repository itself pre-commit, post-merge and
                     pre-push call node <sdlc>/scripts/git_hooks.mjs dispatch and the other hooks get a block that
                     does nothing; that needs <sdlc>/dist (run \`yarn build\`) and a runnable <sdlc>/bin/cli.js.
                     Content outside the block is kept.
  --skill <dir>      Also --skill=<dir>. Link <dir>/SKILL.md to the SKILL.md of the installed bundle (with
                     --link-source: of <sdlc>), creating <dir>; ~ expands to HOME. Replaces a link that points
                     elsewhere, never a regular file.
  --no-agents        Accepted for compatibility. A default run never links ~/.claude/agents; --link-source does,
                     unless --no-agents is given.
  --from-bundle      Set the repository up from the installed bundle this script belongs to, with no sdlc checkout
                     and no build: the setup the repository's own bootstrap script (\`sdlc bootstrap\`) runs after it
                     has installed the bundle. This script must be <home>/<id>/scripts/install.mjs of an installed
                     bundle. Installs the bundle's shim as the executable <home>/bin/sdlc.mjs with <home>/bin/sdlc
                     and <home>/bin/init.mjs, writes <home>/current.json naming the bundle only when none exists,
                     registers the repository, installs the Git hooks and adds the info/exclude line. Installs no
                     bundle, builds nothing, commits nothing, prints one line on standard output and no JSON
                     report. Refused, changing nothing, with --bind, --link-source, --dry-run or --skill, and for a
                     copy of the bundle outside <home>/<id>.

A default run (not --help, --dry-run, --link-source or --from-bundle):
  - builds the bundle of HEAD with the final path <home>/<id> and installs it (created, or unchanged for an id
    already installed), and records where it was built from in <home>/sources/<id>.json (sdlc-bundle-source/v1);
  - installs the bundle's shim as the executable <home>/bin/sdlc.mjs, an executable <home>/bin/sdlc that runs it,
    and the bundle's scripts/init.mjs as <home>/bin/init.mjs;
  - writes <home>/current.json (sdlc-current/v1) naming the bundle only when none exists;
  - registers the repository in ~/.sdlc/registry.json (schema sdlc-registry/v1; whenever ~/.sdlc/config.json holds
    a repositories map, as older installers wrote it, the map is migrated into the registry, also beside an
    existing registry, and removed from that file, and the report's registry.migrated names the migration; a
    config.json that cannot be migrated is refused), installs the Git hooks, and adds the line .claude/.scratch/
    to the info/exclude of the repository's common Git directory when it has none (no .gitignore commit); without
    --bind it makes no commit;
  - when the repository has a legacy .claude/sdlc-orchestrator.json (in its main checkout, otherwise the version its
    primary branch last committed before deleting it) and no per-user repository file
    <home>/repositories/<slug>-<id8>/config.json exists, writes that file from it (the keys sdlc-config/v2 defines and
    the committed .sdlc/config.json does not set) and prints one line on standard error naming it; an existing file is
    never overwritten.
  It changes no PATH, no shell startup file and no directory on PATH. To put the shim on the PATH of one terminal,
  evaluate in that terminal, in a directory of a bound repository:
      eval "$(node "\${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"
  Without --bind a run refuses, changing nothing, when the repository is bound (its committed
  .sdlc/binding.json) to another bundle than the one this checkout builds: add --bind to rebind it.
Every refusal is one line on standard error and a non-zero exit. The JSON report on standard output has the schema
sdlc-install-report/v1. An unknown option or an extra argument changes nothing and fails.`;

/** Parse every argument before anything changes; an argument error is thrown as one line. */
function parseArguments(argv) {
  const options = { help: false, hooks: false, agents: true, skill: undefined, bind: false, allowDowngrade: false, dryRun: false, linkSource: false, fromBundle: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '-h' || argument === '--help') options.help = true;
    else if (argument === '--hooks') options.hooks = true;
    else if (argument === '--no-agents') options.agents = false;
    else if (argument === '--bind') options.bind = true;
    else if (argument === '--allow-downgrade') options.allowDowngrade = true;
    else if (argument === '--dry-run') options.dryRun = true;
    else if (argument === '--link-source') options.linkSource = true;
    else if (argument === '--from-bundle') options.fromBundle = true;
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
  if (options.bind && options.linkSource) throw new Error('--bind cannot be combined with --link-source: the rollback binds nothing to a bundle. Nothing was changed.');
  if (options.allowDowngrade && !options.bind) throw new Error('--allow-downgrade is only meaningful with --bind. Nothing was changed.');
  if (options.fromBundle) {
    for (const [refused, name] of [[options.bind, '--bind'], [options.linkSource, '--link-source'], [options.dryRun, '--dry-run'], [options.skill !== undefined, '--skill']]) {
      if (refused) throw new Error(`--from-bundle cannot be combined with ${name}: it only sets the repository up from an installed bundle. Nothing was changed.`);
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

async function installSkill(directory, source = resolve(import.meta.dirname, '..', 'SKILL.md'), dryRun = false) {
  // The legacy source is resolved from this script's own directory (scripts/) up to the sdlc repository
  // root, independent of cwd, so the installer works when run from other repositories. A default run links the
  // SKILL.md of the bundle it installed.
  if (!dryRun && !existsSync(source)) throw new Error(`Skill source ${source} does not exist.`);
  const target = resolve(process.cwd(), expandHome(directory));
  const path = resolve(target, 'SKILL.md');
  if (!dryRun) await mkdir(target, { recursive: true });
  const existing = await lstatOrNull(path);
  let status = dryRun ? 'would-create' : 'created';
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error(`Refusing to overwrite non-symlink ${path}.`);
    const current = resolve(dirname(path), await readlink(path));
    if (current === source) return { path, target: source, status: 'unchanged' };
    if (!dryRun) await unlink(path);
    status = dryRun ? 'would-replace' : 'replaced';
  }
  if (!dryRun) await symlink(source, path, 'file');
  return { path, target: source, status };
}

/**
 * Link ~/.claude/agents to this repository's .claude/agents directory so the sdlc agents are
 * available in every repository. Runs by default; --no-agents disables it. An existing real
 * directory or file is never replaced: it is reported as skipped so the install still succeeds.
 */
async function installAgents(enabled, dryRun = false) {
  if (!enabled) return { status: 'disabled' };
  const source = resolve(import.meta.dirname, '..', '.claude', 'agents');
  if (!existsSync(source)) return { status: 'skipped', reason: `Agent definitions ${source} do not exist.` };
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is required to install ~/.claude/agents.');
  const path = resolve(home, '.claude', 'agents');
  const existing = await lstatOrNull(path);
  let status = dryRun ? 'would-create' : 'created';
  if (existing) {
    if (!existing.isSymbolicLink()) return { path, target: source, status: 'skipped', reason: `Refusing to replace non-symlink ${path}.` };
    const current = resolve(dirname(path), await readlink(path));
    if (current === source) return { path, target: source, status: 'unchanged' };
    if (!dryRun) await unlink(path);
    status = dryRun ? 'would-replace' : 'replaced';
  }
  if (dryRun) return { path, target: source, status };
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

/** The seven files the binding commits and the sdlc notice, or the reason they cannot be built from this checkout. */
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
  const noticePath = resolve(import.meta.dirname, 'notice-template.md');
  if (!existsSync(noticePath)) return { reason: `The sdlc checkout ${checkout} has no scripts/notice-template.md to commit as ${NOTICE_PATH}.` };
  files.set(NOTICE_PATH, await readFile(noticePath));
  return { version, files };
}

function committedBytes(root, path) {
  const result = runGit(root, ['cat-file', 'blob', `HEAD:${path}`], 'buffer');
  return result.ok ? result.stdout : null;
}

/** Put the binding paths, and the directories this run created, back as HEAD and the run found them. */
async function restoreBinding(root, createdDirectories) {
  const problems = [];
  for (const path of [...BINDING_PATHS, NOTICE_PATH]) {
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

async function installBinding(root, dryRun = false) {
  if (isSelfRepository(root)) return { status: 'self' };

  const expected = await expectedBinding();
  if (!expected.files) return { status: 'refused', reason: expected.reason };
  const { version, files } = expected;

  const paths = [...BINDING_PATHS, NOTICE_PATH];
  const differing = paths.filter((path) => {
    const committed = committedBytes(root, path);
    return committed === null || !committed.equals(files.get(path));
  });
  if (differing.length === 0) return { status: 'unchanged', version };
  const notice = committedBytes(root, NOTICE_PATH);
  if (notice !== null && !notice.toString('utf8').split('\n').includes(NOTICE_MARKER)) return { status: 'refused', reason: `${NOTICE_PATH} at HEAD is not an sdlc notice, so it is never replaced; move or remove it, commit that, and rerun.` };
  const refusal = noticeRefusal(root);
  if (refusal !== null) return { status: 'refused', reason: `${refusal}.` };

  const branchResult = runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branchResult.ok) return { status: 'refused', reason: 'HEAD is detached; check out main or master to bind this repository.' };
  const branch = branchResult.stdout.trim();
  if (!PRIMARY_BRANCHES.includes(branch)) {
    return { status: 'refused', reason: `The current branch is ${branch}; the binding is committed only on main or master.` };
  }
  const head = runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok) return { status: 'refused', reason: `The branch ${branch} has no commit yet; commit once before binding this repository.` };
  const previous = head.stdout.trim();

  const status = runGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', ...paths]);
  if (!status.ok) return { status: 'refused', reason: `git status failed: ${oneLine(status.stderr)}` };
  const dirty = status.stdout.split('\n').filter(Boolean).map((line) => line.slice(3)).filter((path) => path !== NOTICE_PATH);
  if (dirty.length > 0) {
    return { status: 'refused', reason: `Uncommitted changes to ${dirty.join(', ')}; commit or discard them before binding this repository.` };
  }

  if (dryRun) return { status: 'would-commit', version };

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
      const message = `chore(sdlc): bind this repository to sdlc ${version}\n\nWritten by the sdlc installer (scripts/install.mjs): the version pin ${PIN_PATH}, the entry scripts in .sdlc/scripts/ and the notice ${NOTICE_PATH}.\n`;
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

async function installGitignore(root, dryRun = false) {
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

  if (dryRun) return { path, status: 'would-commit' };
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

// WI-0287: the default run, the developer setup step. It builds the bundle of the checkout's HEAD, installs it with the shim
// and init.mjs into the sdlc home, and sets up the repository it runs in; nothing it writes refers to the checkout. Every
// refusal is decided before the first write and thrown as one line.
const REPORT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/install-report/v1';
const SOURCE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/bundle-source/v1';
const CURRENT_SCHEMA = 'https://schemas.handschuh.dev/sdlc/current/v1';
const BUNDLE_ID = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?-[0-9a-f]{12}$/u;
const SEMANTIC_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const URL_HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?';
const SOURCE_URL = [
  new RegExp(`^https://${URL_HOST}(?::[0-9]+)?/[^\\s?#]+$`, 'u'),
  new RegExp(`^ssh://git@${URL_HOST}(?::[0-9]+)?/[^\\s?#]+$`, 'u'),
  new RegExp(`^git@${URL_HOST}:[^\\s?#]+$`, 'u'),
];
// WI-0299: the repository's init script, committed by every bind: a byte copy of the bundle's scripts/init-template.mjs.
const INIT_SCRIPT_PATH = 'scripts/init.mjs';
const INIT_MARKER = '// SDLC-REPOSITORY-INIT-SCRIPT v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.';
// WI-0331: the sourceable init script, committed beside it: a byte copy of the bundle's scripts/init-sh-template.sh.
const INIT_SH_PATH = 'scripts/init.sh';
const INIT_SH_MARKER = '# SDLC-REPOSITORY-INIT-SH v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.';
const BIND_CHANGED_PATHS = [BINDING_FILE, ...BINDING_PATHS, INIT_SCRIPT_PATH, INIT_SH_PATH, NOTICE_PATH];

/** The sdlc home: SDLC_HOME when it is set and not empty, otherwise ~/.sdlc. */
function sdlcHome() {
  const configured = process.env.SDLC_HOME;
  if (configured !== undefined && configured !== '') return resolve(configured);
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is required to find the sdlc home ~/.sdlc (or set SDLC_HOME). Nothing was changed.');
  return resolve(home, '.sdlc');
}

/** Compare two semantic versions by the rules of semver.org. */
function compareVersions(left, right) {
  const parse = (version) => {
    const dash = version.indexOf('-');
    return { numbers: (dash < 0 ? version : version.slice(0, dash)).split('.').map(Number), pre: dash < 0 ? [] : version.slice(dash + 1).split('.') };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index];
    const y = b.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const numericX = /^[0-9]+$/u.test(x);
    const numericY = /^[0-9]+$/u.test(y);
    if (numericX && numericY && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    if (numericX !== numericY) return numericX ? -1 : 1;
    if (!numericX && x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * The binding committed at HEAD of `root`: undefined without one, a thrown line when it is not a usable binding. A binding that names
 * a checkout (WI-0367) is `{ repositoryId, checkout: true }`: it has no bundle id and no version.
 */
function committedBinding(root) {
  const bytes = committedBytes(root, BINDING_FILE);
  if (bytes === null) return undefined;
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    value = undefined;
  }
  const sdlc = jsonObject(value) ? value.sdlc : undefined;
  if (jsonObject(value) && REPOSITORY_ID.test(value.repositoryId ?? '') && jsonObject(sdlc) && sdlc.kind === 'checkout'
    && Object.keys(sdlc).every((name) => name === 'kind' || (name === 'directory' && typeof sdlc.directory === 'string' && sdlc.directory !== ''))) {
    return { repositoryId: value.repositoryId, checkout: true };
  }
  if (!jsonObject(value) || !REPOSITORY_ID.test(value.repositoryId ?? '') || !jsonObject(sdlc) || typeof sdlc.id !== 'string' || !BUNDLE_ID.test(sdlc.id)
    || typeof sdlc.version !== 'string' || !SEMANTIC_VERSION.test(sdlc.version) || typeof sdlc.hash !== 'string') {
    throw new Error(`${BINDING_FILE} at HEAD of ${root} is not a valid sdlc binding; repair it with git, or remove it and run install.mjs --bind. Nothing was changed.`);
  }
  return { repositoryId: value.repositoryId, id: sdlc.id, version: sdlc.version, hash: sdlc.hash };
}

/** Where the checkout's HEAD commit comes from, in the form sdlc-bundle-source/v1 and sdlc-binding/v1 take. */
function checkoutSource() {
  const rev = (...args) => runGit(SDLC_ROOT, ['rev-parse', '--verify', '--quiet', ...args]);
  const commit = rev('HEAD^{commit}');
  const tree = rev('HEAD^{tree}');
  if (!commit.ok || !tree.ok) throw new Error(`The sdlc checkout ${SDLC_ROOT} has no commit to build a bundle from. Nothing was changed.`);
  const manifest = runGit(SDLC_ROOT, ['show', 'HEAD:package.json']);
  let name = basename(SDLC_ROOT);
  let version;
  try {
    const parsed = JSON.parse(manifest.stdout);
    if (typeof parsed.name === 'string' && /^[^\r\n]+$/u.test(parsed.name)) name = parsed.name;
    version = parsed.version;
  } catch {
    version = undefined;
  }
  if (typeof version !== 'string' || !SEMANTIC_VERSION.test(version)) throw new Error(`The package.json of HEAD in the sdlc checkout ${SDLC_ROOT} has no semantic version. Nothing was changed.`);
  const tags = runGit(SDLC_ROOT, ['tag', '--points-at', 'HEAD']).stdout.split('\n').filter(Boolean).sort();
  const origin = runGit(SDLC_ROOT, ['config', '--get', 'remote.origin.url']);
  const url = origin.ok ? origin.stdout.trim() : '';
  return {
    version,
    source: { name, ...(SOURCE_URL.some((pattern) => pattern.test(url)) ? { url } : {}), commit: commit.stdout.trim(), tree: tree.stdout.trim(), tag: tags[0] ?? null },
  };
}

/** Build the bundle of HEAD into `out` with the final path `<home>/<id>`, and return its manifest. */
function buildBundle(out, home) {
  const build = spawnSync(process.execPath, [resolve(SDLC_ROOT, 'scripts', 'build-bundle.mjs'), '--out', out, '--final-home', home], {
    cwd: SDLC_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28,
  });
  if (build.error || build.status !== 0) {
    const detail = build.error ? build.error.message : `${build.stderr ?? ''}`.trim().split('\n').filter(Boolean).slice(-1)[0] ?? `exit status ${build.status}`;
    throw new Error(`Building the bundle of ${SDLC_ROOT} failed: ${oneLine(detail)}. Nothing was changed.`);
  }
  return JSON.parse(readFileSync(resolve(out, 'bundle.json'), 'utf8'));
}

/** Run the CLI of the bundle in `directory`, with SDLC_HOME set to `home`; throws one line for a non-zero exit. */
function runBundleCli(directory, home, args, cwd = directory) {
  const result = spawnSync(process.execPath, [resolve(directory, 'bin', 'cli.js'), ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28, env: { ...process.env, SDLC_HOME: home },
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : oneLine(`${result.stderr ?? ''}`.trim().split('\n').filter(Boolean).slice(-1)[0] ?? `exit status ${result.status}`);
    throw new Error(`sdlc ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
  return result.stdout;
}

/** Write `bytes` to `path` through a temporary file and a rename, with `mode`; returns the status. */
async function placeFile(path, bytes, mode, dryRun) {
  const existing = await lstatOrNull(path);
  let same = false;
  if (existing && existing.isFile() && (existing.mode & 0o111) === (mode & 0o111)) same = (await readFile(path)).equals(bytes);
  if (same) return 'unchanged';
  if (dryRun) return existing ? 'would-replace' : 'would-create';
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, bytes);
  await chmod(temporary, mode);
  await rename(temporary, path);
  return existing ? 'replaced' : 'created';
}

/** Make `path` a symbolic link to the relative `target`; returns the status. */
async function placeLink(path, target, dryRun) {
  const existing = await lstatOrNull(path);
  if (existing && existing.isSymbolicLink() && (await readlink(path)) === target) return 'unchanged';
  if (dryRun) return existing ? 'would-replace' : 'would-create';
  await mkdir(dirname(path), { recursive: true });
  if (existing) await rm(path, { force: true });
  await symlink(target, path);
  return existing ? 'replaced' : 'created';
}

function combineStatus(...statuses) {
  for (const status of ['created', 'would-create', 'replaced', 'would-replace']) if (statuses.includes(status)) return status;
  return 'unchanged';
}

/** The file `git rev-parse --git-path info/exclude` names, shared by every worktree. */
function excludeFile(root) {
  const result = runGit(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (!result.ok) throw new Error(`Cannot find the info/exclude of ${root}: ${oneLine(result.stderr)}. Nothing was changed.`);
  return resolve(root, result.stdout.trim());
}

async function installExclude(root, dryRun) {
  const path = excludeFile(root);
  const content = existsSync(path) ? await readFile(path, 'utf8') : '';
  if (content.split(/\r?\n/u).some((line) => line.trim() === SCRATCH_RULE)) return { path, status: 'present' };
  if (dryRun) return { path, status: 'would-add' };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${content}${content === '' || content.endsWith('\n') ? '' : '\n'}${SCRATCH_RULE}\n`, 'utf8');
  return { path, status: 'added' };
}

/** The text of the notice in the working tree of `root` with LF line ends, or null. */
function workingNotice(root) {
  const path = resolve(root, NOTICE_PATH);
  return existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : null;
}

/** Whether the notice may be written in the working tree: it is missing, or an sdlc notice. A file of the repository's own is never replaced. */
function replaceableNotice(root) {
  const text = workingNotice(root);
  return text === null || text.split('\n').includes(NOTICE_MARKER);
}

/** Why the notice cannot be written into `root`, with the fix, or null. */
function noticeRefusal(root) {
  if (!replaceableNotice(root)) return `${NOTICE_PATH} in ${root} is not an sdlc notice (it lacks the marker line of scripts/notice-template.md), so it is never replaced; fix: move or remove it, and rerun`;
  const hidden = noticeHiddenBy(root);
  return hidden === null ? null : `${hidden.problem}, but it must stay visible in the repository; fix: ${hidden.fix}, and rerun`;
}

/** Every mode of the installer leaves the notice in the repository root. It makes no commit; only --bind and --link-source commit. */
async function installNotice(root, template, dryRun) {
  const path = resolve(root, NOTICE_PATH);
  const text = workingNotice(root);
  if (text === template.toString('utf8')) return { path, status: 'unchanged' };
  if (!dryRun) await writeFile(path, template);
  const created = text === null;
  return { path, status: dryRun ? (created ? 'would-create' : 'would-replace') : (created ? 'created' : 'replaced') };
}

/** Say that the notice is not committed, when it is not. */
function uncommittedNotice(root, template) {
  if (committedBytes(root, NOTICE_PATH)?.equals(template) !== true) console.error(`sdlc: commit ${NOTICE_PATH}, which states the terms of the files sdlc writes: git add -- ${NOTICE_PATH}`);
}

/** Every refusal that needs only Git, decided before the build: the sdlc repository itself, the branch, a commit to build on, and uncommitted changes to the paths a binding commit changes. */
function checkBindRepository(root, self) {
  if (self) throw new Error(`--bind is refused in the sdlc repository itself (${root} shares its Git directory with the checkout this installer belongs to): it is never bound to a bundle; run install.mjs without --bind. Nothing was changed.`);
  const branchResult = runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branchResult.ok) throw new Error('--bind is refused: HEAD is detached; check out main or master and rerun. Nothing was changed.');
  const branch = branchResult.stdout.trim();
  if (!PRIMARY_BRANCHES.includes(branch)) throw new Error(`--bind is refused: the current branch is ${branch}, and the binding is committed only on main or master; check one out and rerun. Nothing was changed.`);
  if (!runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok) throw new Error(`--bind is refused: the branch ${branch} has no commit yet; commit once and rerun. Nothing was changed.`);
  const status = runGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', ...BIND_CHANGED_PATHS]);
  if (!status.ok) throw new Error(`--bind is refused: git status failed: ${oneLine(status.stderr)}. Nothing was changed.`);
  const dirty = status.stdout.split('\n').filter(Boolean).map((line) => line.slice(3)).filter((path) => path !== NOTICE_PATH || !replaceableNotice(root));
  if (dirty.length > 0) throw new Error(`--bind is refused: uncommitted changes to ${dirty.join(', ')}; commit or discard them and rerun. Nothing was changed.`);
  const init = committedBytes(root, INIT_SCRIPT_PATH);
  if (init !== null && !init.toString('utf8').split('\n').includes(INIT_MARKER)) {
    throw new Error(`--bind is refused: ${INIT_SCRIPT_PATH} at HEAD of ${root} is not an sdlc init script (it lacks the marker line of scripts/init-template.mjs), so a bind never replaces it; move or remove it, commit that, and rerun. Nothing was changed.`);
  }
  const initSh = committedBytes(root, INIT_SH_PATH);
  if (initSh !== null && !initSh.toString('utf8').split('\n').includes(INIT_SH_MARKER)) {
    throw new Error(`--bind is refused: ${INIT_SH_PATH} at HEAD of ${root} is not an sdlc init script (it lacks the marker line of scripts/init-sh-template.sh), so a bind never replaces it; fix: move or remove it, commit that, and rerun. Nothing was changed.`);
  }
  const notice = committedBytes(root, NOTICE_PATH);
  if (notice !== null && !notice.toString('utf8').split('\n').includes(NOTICE_MARKER)) {
    throw new Error(`--bind is refused: ${NOTICE_PATH} at HEAD of ${root} is not an sdlc notice (it lacks the marker line of scripts/notice-template.md), so a bind never replaces it; fix: move or remove it, commit that, and rerun. Nothing was changed.`);
  }
  return branch;
}

/** The mode Git records for `path` at HEAD (\`100755\`), null when HEAD does not hold it. */
function committedMode(root, path) {
  const result = runGit(root, ['ls-tree', 'HEAD', '--', path]);
  return result.ok && result.stdout.trim() !== '' ? result.stdout.split(/\s/u)[0] : null;
}

/** The warning for a bound commit that no remote-tracking branch of origin in the checkout contains, or null when one does. */
function unpublishedCommitWarning(commit, id) {
  const refs = runGit(SDLC_ROOT, ['for-each-ref', '--contains', commit, '--format=%(refname)', 'refs/remotes/origin/']);
  if (refs.ok && refs.stdout.trim() !== '') return null;
  return `sdlc: warning: the commit ${commit} that the binding pins is on no remote-tracking branch of origin in ${SDLC_ROOT}, so a clone on a machine without an sdlc checkout that holds it cannot install the bundle ${id}; push the commit, or evaluate \`node scripts/init.mjs --sdlc ${SDLC_ROOT}\` in the clone on a machine that has the checkout.`;
}

// WI-0295: the per-user repository file. A repository that still has the legacy `.claude/sdlc-orchestrator.json` (WI-0283 stopped
// reading it) gets the per-user repository file `<sdlc home>/repositories/<slug>-<id8>/config.json` that the configuration
// resolution reads for it, so that no hand-written file is needed: from the legacy file in its main checkout, otherwise from the
// version its primary branch last committed before a commit of that branch deleted it. The file holds `schema` and the keys of the
// legacy file that sdlc-config/v2 defines and that the `.sdlc/config.json` committed on the primary branch does not set. An
// existing file is never replaced, a dry run and a refused run write nothing, and the one line printed names the file written.
const LEGACY_CONFIG_PATH = '.claude/sdlc-orchestrator.json';
const COMMITTED_CONFIG_PATH = '.sdlc/config.json';

/** The legacy configuration of the repository whose main checkout is `root`: { text, source }, or undefined when there is none. */
function legacyConfiguration(root, branch) {
  const path = join(root, LEGACY_CONFIG_PATH);
  if (existsSync(path)) {
    try {
      return { text: readFileSync(path, 'utf8'), source: path };
    } catch {
      return undefined;
    }
  }
  if (branch === undefined) return undefined;
  const deleted = runGit(root, ['log', '-1', '--diff-filter=D', '--format=%H', `refs/heads/${branch}`, '--', LEGACY_CONFIG_PATH]);
  const commit = deleted.ok ? deleted.stdout.trim() : '';
  if (commit === '') return undefined;
  const blob = runGit(root, ['show', `${commit}^:${LEGACY_CONFIG_PATH}`]);
  if (!blob.ok) return undefined;
  return { text: blob.stdout, source: `${LEGACY_CONFIG_PATH} as the branch ${branch} committed it before ${commit.slice(0, 12)} deleted it` };
}

/** The keys the `.sdlc/config.json` committed on the primary branch `branch` sets (none when it is not committed or not a JSON object). */
function committedConfigurationKeys(root, branch) {
  if (branch === undefined) return [];
  const listed = runGit(root, ['ls-tree', '--name-only', '-z', `refs/heads/${branch}`, '--', COMMITTED_CONFIG_PATH]);
  if (!listed.ok || !listed.stdout.split('\0').includes(COMMITTED_CONFIG_PATH)) return [];
  const blob = runGit(root, ['cat-file', 'blob', `refs/heads/${branch}:${COMMITTED_CONFIG_PATH}`]);
  try {
    const value = JSON.parse(blob.ok ? blob.stdout : '');
    return jsonObject(value) ? Object.keys(value) : [];
  } catch {
    return [];
  }
}

/** Write the per-user repository file of `identity` ({ id, root }, the registry entry after any binding commit) when it is missing and a legacy configuration exists. */
async function installUserRepositoryFile(identity, home) {
  const branch = IDENTITY_BRANCHES.find((name) => runGit(identity.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`]).ok);
  const legacy = legacyConfiguration(identity.root, branch);
  if (legacy === undefined) return;
  const file = join(home, 'repositories', `${basename(identity.root)}-${identity.id.slice(0, 8)}`, 'config.json');
  if (await lstatOrNull(file) !== null) return;
  const skip = (reason) => console.error(`install: did not write the per-user repository file ${file} from ${legacy.source}: ${reason}`);
  let legacyValue;
  try {
    legacyValue = JSON.parse(legacy.text);
  } catch {
    legacyValue = undefined;
  }
  if (!jsonObject(legacyValue)) return skip('it is not a JSON object; move its values there by hand');
  let configuration;
  try {
    configuration = await import(pathToFileURL(join(SDLC_ROOT, '.claude', 'scripts', 'sdlc-configuration.mjs')).href);
  } catch (error) {
    return skip(`the configuration module of ${SDLC_ROOT} cannot be loaded (${error instanceof Error ? error.message : String(error)})`);
  }
  const committed = committedConfigurationKeys(identity.root, branch);
  const values = Object.fromEntries(Object.entries(legacyValue).filter(([key]) => configuration.ALL_KEYS.includes(key) && !committed.includes(key)));
  if (Object.keys(values).length === 0) return;
  let problems;
  try {
    problems = configuration.validateConfig(configuration.mergeConfigurations(configuration.loadDefaults(SDLC_ROOT), values));
  } catch (error) {
    return skip(error instanceof Error ? error.message : String(error));
  }
  if (problems.length > 0) return skip(`its values are not valid configuration (${problems.join('; ')}); move them there by hand`);
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, `${JSON.stringify({ schema: configuration.CONFIG_SCHEMA_V2, ...values }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST') return;
    throw error;
  }
  const left = committed.filter((key) => Object.hasOwn(legacyValue, key) && key !== 'schema');
  console.error(`install: wrote the per-user repository file ${file} from ${legacy.source}${left.length > 0 ? `, leaving out ${left.join(', ')}, which the committed ${COMMITTED_CONFIG_PATH} sets` : ''}`);
}

/** The default run. Returns the report. */
async function runBundleInstall(options) {
  const root = repositoryRoot();
  const home = sdlcHome();
  const dryRun = options.dryRun;
  const self = isSelfRepository(root);
  const steps = [];

  // 1. Every refusal that needs no build.
  const branch = options.bind ? checkBindRepository(root, self) : undefined;
  if (self) checkHookPrerequisites();
  await installRegistration(root, { dryRun: true });
  if (options.skill) await installSkill(options.skill, resolve(home, 'SKILL.md'), true);
  if (!self) {
    const refusal = noticeRefusal(root);
    if (refusal !== null) throw new Error(`${options.bind ? '--bind is refused: ' : ''}${refusal}. Nothing was changed.`);
  }
  const checkout = checkoutSource();
  const existing = committedBinding(root);
  if (options.bind) {
    if (existing && !existing.checkout && !options.allowDowngrade && compareVersions(checkout.version, existing.version) < 0) {
      throw new Error(`--bind would downgrade this repository from sdlc ${existing.version} (bundle ${existing.id}) to ${checkout.version}; add --allow-downgrade to bind it anyway. Nothing was changed.`);
    }
  }

  // 2. The build, in a temporary directory outside HOME and the sdlc home, and the refusal that needs the id.
  const temporary = await mkdtemp(join(tmpdir(), 'sdlc-install-'));
  try {
    const out = join(temporary, 'bundle');
    const manifest = buildBundle(out, home);
    const { id } = manifest;
    if (existing && !existing.checkout && existing.id !== id && !options.bind) {
      throw new Error(`This repository is bound to sdlc ${existing.version} (bundle ${existing.id}), but this checkout builds ${manifest.version} (bundle ${id}); nothing was changed. Run install.mjs --bind from this checkout to rebind the repository to it, or run the installer from a checkout of ${existing.version}.`);
    }
    steps.push(`build the bundle ${id} of HEAD ${checkout.source.commit} with the final path ${join(home, id)} in a temporary directory${dryRun ? ' and remove it' : ''}`);

    const bundlePath = join(home, id);
    const sourcePath = join(home, 'sources', `${id}.json`);
    const sourceBytes = Buffer.from(`${JSON.stringify({ schema: SOURCE_SCHEMA, id, source: checkout.source }, null, 2)}\n`, 'utf8');
    const shimPath = join(home, 'bin', 'sdlc.mjs');
    const initPath = join(home, 'bin', 'init.mjs');
    const currentPath = join(home, 'current.json');

    // 3. The global step.
    let bundleStatus;
    if (dryRun) bundleStatus = existsSync(join(bundlePath, 'bundle.json')) ? 'unchanged' : 'would-create';
    else bundleStatus = JSON.parse(runBundleCli(out, home, ['bundle', 'install', '--bundle', out, '--json'])).status;
    steps.push(`install the bundle into ${bundlePath} (${bundleStatus})`);
    const source = { path: sourcePath, status: await placeFile(sourcePath, sourceBytes, 0o644, dryRun) };
    steps.push(`record where it was built from in ${sourcePath} (${source.status})`);
    const shimBytes = await readFile(join(out, 'scripts', 'sdlc-shim.mjs'));
    const initBytes = await readFile(join(out, 'scripts', 'init.mjs'));
    const shimFile = await placeFile(shimPath, shimBytes, 0o755, dryRun);
    const linkPath = join(home, 'bin', 'sdlc');
    const shim = { path: shimPath, link: linkPath, status: combineStatus(shimFile, await placeLink(linkPath, 'sdlc.mjs', dryRun)) };
    const init = { path: initPath, status: await placeFile(initPath, initBytes, 0o755, dryRun) };
    steps.push(`install the shim as ${shimPath} and ${linkPath} (${shim.status}) and the terminal registration script as ${initPath} (${init.status})`);
    let current;
    if (existsSync(currentPath)) {
      let currentId = id;
      try {
        currentId = JSON.parse(await readFile(currentPath, 'utf8')).id ?? id;
      } catch {
        // A current.json that is not readable is left as it is.
      }
      current = { path: currentPath, id: String(currentId), status: 'present' };
    } else {
      if (!dryRun) await placeFile(currentPath, Buffer.from(`${JSON.stringify({ schema: CURRENT_SCHEMA, id }, null, 2)}\n`, 'utf8'), 0o644, false);
      current = { path: currentPath, id, status: dryRun ? 'would-create' : 'created' };
    }
    steps.push(current.status === 'present' ? `leave ${currentPath} as it is (it names ${current.id})` : `write ${currentPath} naming ${id}`);
    const skill = options.skill ? await installSkill(options.skill, join(bundlePath, 'SKILL.md'), dryRun) : null;
    if (skill) steps.push(`link ${skill.path} to ${skill.target} (${skill.status})`);

    // 4. The per-repository steps.
    const hooks = await installHooks(root, dryRun);
    steps.push(`install ${hooks.length} Git hook${hooks.length === 1 ? '' : 's'}`);
    const exclude = await installExclude(root, dryRun);
    steps.push(`${exclude.status === 'present' ? 'keep' : 'add'} the line ${SCRATCH_RULE} in ${exclude.path}`);
    let binding = { status: self ? 'self' : 'skipped' };
    let repositoryId;
    if (options.bind) {
      const legacy = BINDING_PATHS.filter((path) => committedBytes(root, path) !== null);
      const bound = existing && existing.id === id && existing.hash === manifest.hash;
      const templateBytes = await readFile(join(out, 'scripts', 'init-template.mjs'));
      const committedInit = committedBytes(root, INIT_SCRIPT_PATH);
      const shTemplateBytes = await readFile(join(out, 'scripts', 'init-sh-template.sh'));
      const committedSh = committedBytes(root, INIT_SH_PATH);
      const initCurrent = committedInit !== null && committedInit.equals(templateBytes) && committedMode(root, INIT_SCRIPT_PATH) === '100755'
        && committedSh !== null && committedSh.equals(shTemplateBytes) && committedMode(root, INIT_SH_PATH) === '100755';
      const noticeCurrent = committedBytes(root, NOTICE_PATH)?.equals(await readFile(join(out, 'scripts', 'notice-template.md'))) === true;
      if (bound && legacy.length === 0 && initCurrent && noticeCurrent) binding = { status: 'unchanged', id, version: manifest.version };
      else if (dryRun) {
        binding = { status: 'would-commit', id, version: manifest.version };
        const parts = [...(bound ? [] : [`a binding that names the bundle ${id}`]), ...(initCurrent ? [] : [`the init scripts ${INIT_SCRIPT_PATH} and ${INIT_SH_PATH}`]), ...(noticeCurrent ? [] : [`the sdlc notice ${NOTICE_PATH}`])];
        steps.push(`commit ${parts.length === 0 ? 'the removal of' : `${parts.join(' and ')}${legacy.length > 0 ? ', removing' : ''}`} ${legacy.length > 0 ? `${legacy.length} legacy path${legacy.length === 1 ? '' : 's'}` : ''} on ${branch}`.replace(/ {2,}/gu, ' '));
      } else {
        const before = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        runBundleCli(bundlePath, home, ['bind', id, ...(options.allowDowngrade ? ['--allow-downgrade'] : [])], root);
        const after = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        binding = after !== before ? { status: 'committed', id, version: manifest.version, commit: after } : { status: 'unchanged', id, version: manifest.version };
      }
      if (!dryRun) repositoryId = JSON.parse(await readFile(resolve(root, BINDING_FILE), 'utf8')).repositoryId;
    }
    const noticeTemplate = await readFile(join(out, 'scripts', 'notice-template.md'));
    const notice = self ? null : await installNotice(root, noticeTemplate, dryRun);
    if (notice) steps.push(`write the sdlc notice ${notice.path} (${notice.status})`);
    const registry = await installRegistration(root, { idOverride: repositoryId, dryRun });
    steps.push(`register ${registry.root} under ${registry.id} (${registry.status})`);
    if (registry.migrated) steps.push(`migrate the repositories map of ${registry.migrated.path} (${registry.migrated.repositories.length} entr${registry.migrated.repositories.length === 1 ? 'y' : 'ies'}) into ${registry.path}`);
    if (!dryRun) await installUserRepositoryFile(registry, home);

    const report = {
      schema: REPORT_SCHEMA, mode: 'bundle', dryRun, repositoryRoot: root, registry, hooks, skill, binding,
      home, bundle: { id, version: manifest.version, path: bundlePath, status: bundleStatus }, source, shim, init, current, exclude,
      ...(notice ? { notice } : {}),
    };
    if (!dryRun && notice) uncommittedNotice(root, noticeTemplate);
    if (dryRun) report.steps = steps;
    else if (options.bind) {
      // WI-0367: the CLI that bound said so on a stream this run does not show.
      if (existing?.checkout) console.error(`sdlc: warning: records that the checkout wrote may not validate with the bound version ${manifest.version}.`);
      // The binding is committed (or was current): say so when its commit exists in no remote-tracking branch of origin.
      const warning = unpublishedCommitWarning(checkout.source.commit, id);
      if (warning !== null) console.error(warning);
    }
    return report;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * WI-0288: `--from-bundle`. The per-clone setup of a repository from the installed bundle this script belongs to, which the
 * repository's own bootstrap script runs after it has installed the bundle. It builds nothing, installs no bundle and commits
 * nothing: the shim and init.mjs of the bundle go into the sdlc home, current.json is written only when none exists, and the
 * repository is registered, gets its Git hooks and the info/exclude line. Every refusal is decided before the first write.
 */
async function runFromBundle() {
  const bundlePath = realpathSync(SDLC_ROOT);
  const id = basename(bundlePath);
  const home = sdlcHome();
  let homeReal;
  try {
    homeReal = realpathSync(home);
  } catch {
    homeReal = home;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(bundlePath, 'bundle.json'), 'utf8'));
  } catch {
    manifest = undefined;
  }
  if (!BUNDLE_ID.test(id) || dirname(bundlePath) !== homeReal || !jsonObject(manifest) || manifest.id !== id) {
    throw new Error(`--from-bundle must run from an installed bundle: this script is in ${bundlePath}, which is not <home>/<id> of the sdlc home ${home} with a bundle.json that names that id. Nothing was changed.`);
  }
  for (const name of ['sdlc-shim.mjs', 'init.mjs']) {
    if (!existsSync(join(bundlePath, 'scripts', name))) throw new Error(`The bundle ${id} has no scripts/${name}. Nothing was changed.`);
  }
  const root = repositoryRoot();
  const noticePath = join(bundlePath, 'scripts', 'notice-template.md');
  const noticeTemplate = existsSync(noticePath) ? readFileSync(noticePath) : null;
  const refusal = noticeTemplate === null ? null : noticeRefusal(root);
  if (refusal !== null) throw new Error(`${refusal}. Nothing was changed.`);
  await installRegistration(root, { dryRun: true });

  const shimPath = join(home, 'bin', 'sdlc.mjs');
  const linkPath = join(home, 'bin', 'sdlc');
  const initPath = join(home, 'bin', 'init.mjs');
  const currentPath = join(home, 'current.json');
  const shimFile = await placeFile(shimPath, await readFile(join(bundlePath, 'scripts', 'sdlc-shim.mjs')), 0o755, false);
  combineStatus(shimFile, await placeLink(linkPath, 'sdlc.mjs', false));
  await placeFile(initPath, await readFile(join(bundlePath, 'scripts', 'init.mjs')), 0o755, false);
  if (!existsSync(currentPath)) await placeFile(currentPath, Buffer.from(`${JSON.stringify({ schema: CURRENT_SCHEMA, id }, null, 2)}\n`, 'utf8'), 0o644, false);
  const hooks = await installHooks(root, false);
  if (noticeTemplate !== null) {
    await installNotice(root, noticeTemplate, false);
    uncommittedNotice(root, noticeTemplate);
  }
  await installExclude(root, false);
  const registry = await installRegistration(root, { dryRun: false });
  await installUserRepositoryFile(registry, home);
  return `set up ${registry.root} from the installed bundle ${id}: shim ${shimPath}, ${hooks.length} Git hook${hooks.length === 1 ? '' : 's'}, registry entry ${registry.status}.`;
}

/** The legacy run (`--link-source`), as the installer ran before the bundle layout, with the report marked and a dry run that writes nothing. */
async function runLinkSource(options) {
  const dryRun = options.dryRun;
  if (options.hooks) checkHookPrerequisites();
  const root = repositoryRoot();
  const registry = await installRegistration(root, { dryRun });
  const hooks = options.hooks ? await installHooks(root, dryRun) : [];
  const skill = options.skill ? await installSkill(options.skill, undefined, dryRun) : null;
  const agents = await installAgents(options.agents, dryRun);
  let binding;
  try {
    binding = await installBinding(root, dryRun);
  } catch (error) {
    binding = { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
  }
  // A binding that was refused (another branch, no commit yet) still leaves the notice in the working tree.
  let notice = null;
  const noticeTemplate = resolve(import.meta.dirname, 'notice-template.md');
  if (binding.status !== 'self' && existsSync(noticeTemplate)) {
    const refusal = noticeRefusal(root);
    const template = await readFile(noticeTemplate);
    notice = refusal === null ? await installNotice(root, template, dryRun) : { path: resolve(root, NOTICE_PATH), status: 'refused', reason: refusal };
    if (!dryRun && refusal === null) uncommittedNotice(root, template);
  }
  let gitignore;
  try {
    gitignore = await installGitignore(root, dryRun);
  } catch (error) {
    gitignore = { path: resolve(root, GITIGNORE), status: 'refused', reason: error instanceof Error ? error.message : String(error) };
  }
  const report = { schema: REPORT_SCHEMA, mode: 'link-source', dryRun, repositoryRoot: root, registry, hooks, skill, agents, binding, gitignore, ...(notice ? { notice } : {}) };
  if (dryRun) {
    report.steps = [
      `register ${registry.root} under ${registry.id} (${registry.status})`,
      ...(registry.migrated ? [`migrate the repositories map of ${registry.migrated.path} (${registry.migrated.repositories.length} entr${registry.migrated.repositories.length === 1 ? 'y' : 'ies'}) into ${registry.path}`] : []),
      `install ${hooks.length} Git hook${hooks.length === 1 ? '' : 's'}`,
      ...(skill ? [`link ${skill.path} to ${skill.target} (${skill.status})`] : []),
      `link ~/.claude/agents (${agents.status})`,
      `bind the repository to the pin and entry scripts (${binding.status})`,
      ...(notice ? [`write the sdlc notice ${notice.path} (${notice.status})`] : []),
      `commit the .gitignore rule (${gitignore.status})`,
    ];
  }
  return report;
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
  } else {
    if (options.fromBundle) console.log(await runFromBundle());
    else {
      const report = options.linkSource ? await runLinkSource(options) : await runBundleInstall(options);
      console.log(JSON.stringify(report, null, 2));
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'SDLC installation failed');
  process.exitCode = 1;
}
