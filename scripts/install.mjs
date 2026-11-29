#!/usr/bin/env node

import { chmod, lstat, mkdir, readFile, readlink, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

function optionValue(argv, name) {
  const flag = `--${name}`;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument.startsWith(`${flag}=`)) {
      const value = argument.slice(flag.length + 1);
      if (!value) throw new Error(`${flag} requires a directory argument.`);
      return value;
    }
    if (argument === flag) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${flag} requires a directory argument.`);
      return value;
    }
  }
  return undefined;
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
async function installAgents() {
  if (process.argv.includes('--no-agents')) return { status: 'disabled' };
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
  const skillDirectory = optionValue(process.argv.slice(2), 'skill');
  const root = repositoryRoot();
  const config = await installConfig(root);
  const hooks = process.argv.includes('--hooks') ? await installHooks(root) : [];
  const skill = skillDirectory ? await installSkill(skillDirectory) : null;
  const agents = await installAgents();
  console.log(JSON.stringify({ repositoryRoot: root, config, hooks, skill, agents }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'SDLC installation failed');
  process.exitCode = 1;
}