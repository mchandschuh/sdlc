#!/usr/bin/env node

import { chmod, lstat, mkdir, readFile, readlink, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
    a real directory, unless --no-agents is given.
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
    console.log(JSON.stringify({ repositoryRoot: root, config, hooks, skill, agents }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'SDLC installation failed');
  process.exitCode = 1;
}
