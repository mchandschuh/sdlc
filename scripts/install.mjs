#!/usr/bin/env node

import { chmod, lstat, mkdir, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { ALL_GIT_HOOKS, DISPATCHING_GIT_HOOKS } from './git_hooks.mjs';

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

function withManagedBlock(content, name) {
  const base = removeManaged(content, name);
  const lines = base.split('\n');
  const exitIndex = lines.findLastIndex((line) => line.trim() === 'exit 0');
  const block = managedBlock(name).split('\n');
  if (exitIndex >= 0) lines.splice(exitIndex, 0, ...block, '');
  else {
    if (lines.at(-1) !== '') lines.push('');
    lines.push(...block, '');
  }
  return lines.join('\n');
}

const CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';

function jsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * WI-0138: record the repository the installer runs in, as `repositories[<basename of root>] = root`,
 * in ~/.sdlc/config.json. A missing file is created with `schema` and `repositories`; an existing file
 * keeps every other property and entry, and is rewritten only when the entry changes. A file that is
 * not a JSON object, or whose `repositories` is not one, is refused with one line and left unchanged.
 */
async function installConfig(root) {
  const home = process.env.HOME;
  if (!home) throw new Error('HOME is required to install ~/.sdlc/config.json.');
  const directory = resolve(home, '.sdlc');
  const path = resolve(directory, 'config.json');
  const name = basename(root);
  if (!existsSync(path)) {
    await mkdir(directory, { recursive: true });
    await writeFile(path, `${JSON.stringify({ schema: CONFIG_SCHEMA, repositories: { [name]: root } }, null, 2)}\n`, 'utf8');
    return { path, created: true };
  }
  let config;
  try {
    config = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`Cannot update ${path}: it does not contain valid JSON. Fix or remove it and rerun the installer.`);
  }
  if (!jsonObject(config)) throw new Error(`Cannot update ${path}: its content is not a JSON object. Fix or remove it and rerun the installer.`);
  const repositories = config.repositories ?? {};
  if (!jsonObject(repositories)) throw new Error(`Cannot update ${path}: its repositories property is not a JSON object. Fix or remove it and rerun the installer.`);
  if (Object.hasOwn(repositories, name) && repositories[name] === root) return { path, created: false };
  const updated = { ...config, repositories: { ...repositories, [name]: root } };
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
  return { path, created: false };
}

async function installHooks(root) {
  const directory = hooksDirectory(root);
  await mkdir(directory, { recursive: true });
  for (const name of ALL_GIT_HOOKS) {
    const path = resolve(directory, name);
    const existing = existsSync(path) ? await readFile(path, 'utf8') : '#!/bin/sh\n';
    await writeFile(path, withManagedBlock(existing, name), 'utf8');
    await chmod(path, 0o755);
  }
  return ALL_GIT_HOOKS.map((name) => resolve(directory, name));
}

// The sdlc checkout this installer belongs to, resolved from the script's own directory like the dispatcher.
const SDLC_ROOT = resolve(import.meta.dirname, '..');

const USAGE = `Usage: node <sdlc>/scripts/install.mjs [options]

Installs sdlc for the Git repository that contains the current directory. <sdlc> is the sdlc checkout
this installer belongs to: ${SDLC_ROOT}

Options:
  -h, --help       Print this help and exit. Changes nothing.
  --hooks          Install the sdlc managed block into every Git hook of the repository, in the hooks
                   directory Git uses for it (git rev-parse --git-path hooks). pre-commit, post-merge and
                   pre-push call node <sdlc>/scripts/git_hooks.mjs dispatch; the other hooks get a block
                   that does nothing. Content outside the block is kept. Requires <sdlc>/dist (run
                   \`yarn build\`) and a runnable <sdlc>/bin/cli.js; without them nothing is changed.
  --skill <dir>    Also --skill=<dir>. Link <dir>/SKILL.md to <sdlc>/SKILL.md, creating <dir>; ~ expands
                   to HOME. Replaces a link that points elsewhere, never a regular file.
  --no-agents      Do not link ~/.claude/agents.

Every run except --help:
  - records the repository in the repositories map of ~/.sdlc/config.json, the basename of its root
    mapped to the absolute root: creates the file when it does not exist, and otherwise rewrites it
    only to add or update that entry, keeping every other property and entry; a file whose content
    is not a JSON object, or whose repositories is not one, fails the run before anything else changes;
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
  const installerCommon = commonDirectory(resolve(import.meta.dirname, '..'));
  if (installerCommon !== null && installerCommon === commonDirectory(root)) return { status: 'self' };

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
    const config = await installConfig(root);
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
    console.log(JSON.stringify({ repositoryRoot: root, config, hooks, skill, agents, binding, gitignore }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'SDLC installation failed');
  process.exitCode = 1;
}
