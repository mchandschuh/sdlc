#!/usr/bin/env node
// Launches the sdlc orchestrator for one repository: checks the installation, resolves the configuration,
// takes the entry lock, and runs `claude --agent sdlc-claude-entry` in that repository.
//
// Usage: node <sdlc>/scripts/launch.mjs [options] [-- <extra claude arguments>]; `--help` lists every option (HELP below).
//
// A launch from an installed bundle (WI-0284, WI-0300): when the sdlc root holds bundle.json, this script was started from a
// bundle installed under SDLC_HOME (`~/.sdlc/<semVer>-<hash12>`), not from a source checkout. It then starts
// `claude --add-dir <bundle root> --agent sdlc-claude-entry`: Claude Code resolves the definitions of
// `<bundle root>/.claude/agents` through `--add-dir` (the directory to name is the one that holds `.claude/agents`), under
// their plain names, so the launch writes nothing to `~/.claude/agents` or to the repository, and neither reads nor checks
// whether `~/.claude/agents` is a link. The bundle root holds no `.claude/skills` and no `.claude/commands`, so the session
// loads from it the agent definitions and nothing else that Claude Code loads. A definition of the repository's own
// `.claude/agents` would be used in place of a bundle's definition of the same front-matter `name`, so the launch, the dry run
// included, refuses while the repository holds one, naming each file. It also passes SDLC_HOME (the variable when set and not
// empty, otherwise `<HOME>/.sdlc`) to the claude session. A launch from a source checkout needs `~/.claude/agents` linked to
// the checkout's definitions and passes no `--add-dir`, except for the development launch below.
//
// The development launch (WI-0295): the sdlc repository itself runs from its own main checkout, never from a bundle. When this
// script runs from a source checkout and the launched repository shares that checkout's Git common directory, the launch needs
// no `~/.claude/agents` link, which would block every bundle launch on the machine: while `~/.claude/agents` is not a symbolic
// link it writes, as regular files (creating the directory), one copy of each of the checkout's agent definitions under the
// suffix `-dev-<8 hex characters of the sha256 of the checkout's path>` (the copies a bundle launch used to write had the suffix
// `-<semVer>-<hash12>`, which starts with a digit after the hyphen, so the two never collide). The suffix goes only on the `name:`
// value, the entry agent's `Agent(...)` list and the guard hook's `--agent` value, with one added instruction for the entry agent
// to append it to the agent of a start entry; every other agent name stays as it is. The root derivation
// `$(cd "$HOME/.claude/agents" && pwd -P)` is replaced by the checkout's own `.claude/agents` directory, so that every command of
// a copy runs the checkout's guard and scripts as they are at each run; the launch starts the suffixed entry agent. While
// `~/.claude/agents` is a link to the checkout's own agents the launch runs as before; a link anywhere else is the missing-link
// error. In both cases the session's PATH starts, once, with a directory in the repository's Git common directory
// (`sdlc-orchestrator/bin`) whose `sdlc` runs the checkout's bin/cli.js, and one warning line says when the build (`dist/`) is
// older than the sources: a tracked file under `src/`, or `tsconfig.json`, modified after the newest file under `dist/`. Nothing
// is written into the checkout's working tree, and a dry run writes nothing. A repository whose `.sdlc/binding.json` names this
// checkout (WI-0367) is launched in the same way, as the checkout's own, except that the warning line about the build is for the
// checkout's own repository only. A launch of any other repository is unchanged.
//
// Trust (WI-0300): Claude Code skips the guard hooks of an agent whose definition comes from a folder it does not trust, and a
// folder added with --add-dir is not trusted by default. A launch from a bundle therefore checks, before it starts claude, that
// `~/.claude.json` has a `projects` entry with `hasTrustDialogAccepted: true` for the bundle root or a parent of it, and
// refuses otherwise, naming the directory and the two ways to fix it: `--trust`, which writes that one entry itself (the file is
// replaced atomically, created when absent, never overwritten when it cannot be parsed), or running `claude` in the directory
// once and accepting the trust prompt.
//
// Configuration, from six layers merged lowest first (objects member by member; arrays and single values
// replaced, so a higher layer's gates replace the gates below, and --gate replaces them all):
//   1. defaults         <sdlc>/config/defaults.json, the neutral values shipped with sdlc (no gates, no trailer)
//   2. user             <sdlc home>/config.json
//   3. user-repository  <sdlc home>/repositories/<slug>-<id8>/config.json, per user and never committed;
//                       <slug> is the directory name of the repository and <id8> the first 8 characters of its id
//   4. repository       .sdlc/config.json as committed on the primary branch (master, otherwise main): the team
//                       policy keys only (gates, reviewRounds, strategyRounds, stewardEvery, stabilityImproverEvery,
//                       staleLock, acceptance, scoring, modelPolicy); a machine-scope key (caps, models, commitTrailer,
//                       paths) is rejected
//   5. environment      <SDLC_CONFIG>/config.json
//   6. flags            the command-line options above
// <sdlc home> is $SDLC_HOME when it is set and not empty, otherwise ~/.sdlc. A problem names the file (or the
// options) that introduced it and the key. `.claude/sdlc-orchestrator.json` is no longer read; a launch for a
// repository that still holds it is refused while no gates are configured in the layers above.
// The effective configuration is written to the repository's Git common directory (sdlc-orchestrator/config.json),
// where the dispatch classifier and the agents read it, and these options are recorded next to it
// (sdlc-orchestrator/session.json, which holds no path of a layer). An edit to a layer applies to the running
// session at its next dispatch classification, and these options keep their precedence over every layer; agents
// already running keep the values they were started with. The advisor model is fixed when the session starts.
// `sdlc config show --origin` prints the same information without launching.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import {
  commonDirectory, ensureScratchIgnored, entryOwner, git, isAlive, logEvent, recordSession, repositoryRoot, resolveRepositoryConfiguration,
  SCRATCH_DIRECTORY, SDLC_ROOT, stateDirectory, writeJsonFile,
} from '../.claude/scripts/sdlc-orchestrator-lib.mjs';
import { DISPATCHING_GIT_HOOKS } from './git_hooks.mjs';

const ENTRY_AGENT = 'sdlc-claude-entry';
const AGENTS = [
  ENTRY_AGENT, 'sdlc-planner', 'sdlc-strategy-reviewer', 'sdlc-implementer', 'sdlc-reviewer', 'sdlc-scope-request-reviewer', 'sdlc-integrator',
  'sdlc-steward', 'sdlc-stability-improver',
];
const BUNDLE_MANIFEST = join(SDLC_ROOT, 'bundle.json');
const ENTRY_INSTRUCTION = 'The agents of this installation carry the suffix `<suffix>`: when you start an agent with the Agent tool, use the subagent type `<agent><suffix>`, ' +
  'where `<agent>` is the `agent` of the start entry; every other agent name stays as the entry gives it.';
const VALUE_OPTIONS = new Set([
  'repository', 'name', 'planners', 'strategy-reviewers', 'implementers', 'reviewers', 'steward-every', 'review-rounds',
  'strategy-rounds', 'planner-model', 'planner-upgrade-model', 'advisor', 'gate', 'permission-mode',
]);
const FLAG_OPTIONS = new Set(['take-over', 'print-config', 'dry-run', 'trust', 'help']);

/** WI-0300_REQ_011: `--help`. Every option in VALUE_OPTIONS and FLAG_OPTIONS has a line here that starts with its name. */
const HELP = `Starts the sdlc agent orchestrator for one Git repository.

It checks the installation, resolves the configuration, takes the entry lock and runs \`claude --agent sdlc-claude-entry\` in
that repository.

Usage: node <sdlc>/scripts/launch.mjs [options] [-- <extra claude arguments>]

Options:
  --repository <path>              Repository to orchestrate. Default: the current directory.
  --name <name>                    Session name. Default: the repository directory name.
  --planners <n>                   Concurrent planners (integer of at least 1). Default: the configured cap.
  --strategy-reviewers <n>         Concurrent strategy reviewers (integer of at least 1). Default: the configured cap.
  --implementers <n>               Concurrent implementers (integer of at least 1). Default: the configured cap.
  --reviewers <n>                  Concurrent reviewers (integer of at least 1). Default: the configured cap.
  --steward-every <n>              Completed work items between process reviews. Default: the configured value.
  --review-rounds <n>              Review rounds before the user is asked. Default: the configured value.
  --strategy-rounds <n>            Strategy-review rounds before the user is asked. Default: the configured value.
  --planner-model <alias>          Planner model (sonnet, opus, haiku, fable). Default: the configured model.
  --planner-upgrade-model <alias>  Model for a planner whose scope analysis asks for an upgrade. Default: the configured model.
  --advisor <model|off>            Advisor model for the session and its agents, or off. Default: the configured value.
  --gate <command>                 Gate command to run before a merge; repeat for several. Replaces the configured list.
  --permission-mode <mode>         Claude Code permission mode. Default: acceptEdits.
  --take-over                      Replace an entry lock whose process is no longer running. Default: off.
  --trust                          Launch from an installed bundle only: when Claude Code does not trust the bundle directory
                                   <sdlc home>/<id> (the --add-dir folder), write its trust into ~/.claude.json (the
                                   \`projects\` entry of that directory, \`hasTrustDialogAccepted: true\`; the file is created
                                   when absent, replaced atomically and never overwritten when it cannot be parsed) and
                                   continue. Without it an untrusted directory is refused. With --dry-run nothing is written.
                                   No effect on a launch from a source checkout. Default: off.
  --print-config                   Print the effective configuration as one JSON document (schema cli-config-show/v1) and exit.
  --dry-run                        Run every check, print the command, and exit without launching or writing anything.
  --help, -h                       Print this help and exit.
  -- <claude arguments>            Everything after -- is passed to claude unchanged.

A launch from an installed bundle (this script is <sdlc home>/<id>/scripts/launch.mjs) starts \`claude --add-dir <sdlc home>/<id>
--agent sdlc-claude-entry\`, so the session uses that bundle's agent definitions; it writes nothing to ~/.claude/agents. A launch
from a source checkout needs ~/.claude/agents linked to the checkout's definitions and passes no --add-dir, except the launch of the
sdlc repository itself from its own checkout, and of a repository whose binding names that checkout, which write development
copies when ~/.claude/agents is not a link.

Configuration, from six layers merged lowest first (objects member by member; arrays and single values replaced, so a higher
layer's gates replace the gates below, and --gate replaces them all):
  1. defaults         <sdlc>/config/defaults.json, the neutral values shipped with sdlc (no gates, no trailer)
  2. user             <sdlc home>/config.json
  3. user-repository  <sdlc home>/repositories/<slug>-<id8>/config.json, per user and never committed; <slug> is the directory name
                      of the repository and <id8> the first 8 characters of its id
  4. repository       .sdlc/config.json as committed on the primary branch (master, otherwise main): the team policy keys only
                      (gates, reviewRounds, strategyRounds, stewardEvery, stabilityImproverEvery, staleLock, acceptance, scoring,
                      modelPolicy); a machine-scope key (caps, models, commitTrailer, paths) is rejected
  5. environment      <SDLC_CONFIG>/config.json
  6. flags            the options above
<sdlc home> is $SDLC_HOME when it is set and not empty, otherwise ~/.sdlc. \`sdlc config show --origin\` prints the effective
configuration without launching.

Examples:
  node ~/.sdlc/<id>/scripts/launch.mjs --repository ~/src/app
  node ~/.sdlc/<id>/scripts/launch.mjs --repository ~/src/app --trust
  node ~/.sdlc/<id>/scripts/launch.mjs --repository ~/src/app --dry-run

Exit status:
  0  launched and claude exited normally, or the dry run, --print-config or help finished
  1  refused, with the reason on standard error: lock held, invalid configuration, failed preflight check, a repository definition
     that shadows a bundle agent, an untrusted bundle directory (rerun with --trust), or an unparseable ~/.claude.json
     (claude exits with its own status otherwise)
`;

function fail(message) {
  console.error(`launch: ${message}`);
  // The reason above can be read as one more warning; say outright that no session was started.
  console.error('launch: error: claude was not started.');
  process.exit(1);
}

function parse(argv) {
  const options = { gate: [], extra: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      options.extra = argv.slice(index + 1);
      break;
    }
    if (token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) fail(`unexpected argument "${token}"; pass extra claude arguments after --, or run with --help for the options`);
    const [name, inline] = token.slice(2).split(/=(.*)/su);
    if (FLAG_OPTIONS.has(name)) {
      options[name] = true;
    } else if (VALUE_OPTIONS.has(name)) {
      const value = inline ?? argv[++index];
      if (value === undefined) fail(`option --${name} needs a value; give it as --${name} <value> or --${name}=<value>`);
      if (name === 'gate') options.gate.push(value);
      else options[name] = value;
    } else {
      fail(`unknown option --${name}; run with --help for the options, and pass claude's own options after --`);
    }
  }
  return options;
}

function count(options, name) {
  if (options[name] === undefined) return undefined;
  const value = Number(options[name]);
  if (!Number.isInteger(value) || value < 1) fail(`--${name} must be an integer of at least 1, but is "${options[name]}"; correct the value`);
  return value;
}

function overrides(options) {
  return {
    caps: {
      planner: count(options, 'planners'),
      strategyReviewer: count(options, 'strategy-reviewers'),
      implementer: count(options, 'implementers'),
      reviewer: count(options, 'reviewers'),
    },
    planner: { model: options['planner-model'], upgradeModel: options['planner-upgrade-model'] },
    advisor: options.advisor,
    stewardEvery: count(options, 'steward-every'),
    reviewRounds: count(options, 'review-rounds'),
    strategyRounds: count(options, 'strategy-rounds'),
    gates: options.gate.length > 0 ? options.gate : undefined,
  };
}

function realpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** WI-0284: the manifest of the bundle this script runs from, or undefined for a source checkout (no bundle.json). */
function readBundle() {
  if (!existsSync(BUNDLE_MANIFEST)) return undefined;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(BUNDLE_MANIFEST, 'utf8'));
  } catch (error) {
    fail(`cannot read ${BUNDLE_MANIFEST}: ${error instanceof Error ? error.message : String(error)}; reinstall the bundle with \`sdlc bundle install\``);
  }
  if (typeof manifest?.id !== 'string' || !/^[0-9A-Za-z.+-]+$/u.test(manifest.id)) {
    fail(`${BUNDLE_MANIFEST} has no valid "id"; reinstall the bundle with \`sdlc bundle install\``);
  }
  return { id: manifest.id };
}

let BUNDLE;
// WI-0295: true for the launch of this source checkout's own repository (no bundle, same Git common directory), and (WI-0367)
// of a repository whose binding names this checkout.
let OWN_REPOSITORY = false;
// WI-0295: true when that launch writes suffixed copies of the checkout's definitions (`~/.claude/agents` is not a link).
let DEVELOPMENT_COPIES = false;

/** WI-0284: the home the bundles are installed into, as `sdlc bundle install` resolves it. */
function sdlcHome() {
  const value = process.env.SDLC_HOME;
  return value !== undefined && value !== '' ? value : join(homedir(), '.sdlc');
}

/** WI-0284: the agent directory the copies of the development launch's definitions are written into. */
function agentDirectory() {
  return join(homedir(), '.claude', 'agents');
}

/** WI-0295: whether `path` is a symbolic link (false when it does not exist). */
function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** WI-0295: whether `directory` (a repository root) shares its Git common directory with the source checkout this script runs from. */
function sharesCommonDirectory(directory) {
  const mine = commonDirectory(SDLC_ROOT);
  const theirs = commonDirectory(directory);
  return mine !== undefined && theirs !== undefined && (realpath(mine) ?? mine) === (realpath(theirs) ?? theirs);
}

/** WI-0367: whether the binding of the repository whose working tree root is `directory` names this source checkout. */
function bindingNamesThisCheckout(directory) {
  let sdlc;
  try {
    sdlc = JSON.parse(readFileSync(join(directory, '.sdlc', 'binding.json'), 'utf8')).sdlc;
  } catch {
    return false;
  }
  if (sdlc?.kind !== 'checkout' || typeof sdlc.directory !== 'string' || sdlc.directory === '') return false;
  // A relative directory is read from the main checkout, the first entry of the worktree list.
  const listed = spawnSync('git', ['-C', directory, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const main = listed.status === 0 ? listed.stdout.split('\n').find((line) => line.startsWith('worktree '))?.slice('worktree '.length) : undefined;
  const named = sdlc.directory.startsWith('~/') ? join(homedir(), sdlc.directory.slice(2)) : resolve(main ?? directory, sdlc.directory);
  const mine = realpath(SDLC_ROOT);
  return mine !== undefined && realpath(named) === mine;
}

/**
 * WI-0295: the suffix of the development copies of this checkout. A bundle suffix is `-<semVer>-<hash12>` and starts with a
 * digit after the hyphen, so `-dev-` names no bundle; the hash of the checkout's path keeps the copies of two checkouts apart.
 */
function developmentSuffix() {
  return `-dev-${createHash('sha256').update(realpath(SDLC_ROOT) ?? SDLC_ROOT).digest('hex').slice(0, 8)}`;
}

/**
 * WI-0284: a bundle definition as the suffixed copy: the suffix is appended to the `name:` value, to each name of the entry
 * agent's `Agent(...)` list and to the guard hook's `--agent` value, and the entry agent's copy gets one instruction to
 * append the suffix to the agent of a start entry. Nothing else changes. Returns the copy, or an error text.
 */
function suffixedDefinition(text, name, suffix) {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(text);
  if (!match) return { error: 'it has no front matter' };
  let front = match[1];
  const named = new RegExp(`^name: ${name}$`, 'mu');
  if (!named.test(front)) return { error: `its front matter has no \`name: ${name}\` line` };
  front = front.replace(named, `name: ${name}${suffix}`);
  const guard = new RegExp(`( --agent )${name}(?=['"\\s]|$)`, 'u');
  if (!guard.test(front)) return { error: `its guard hook has no \`--agent ${name}\`` };
  front = front.replace(guard, `$1${name}${suffix}`);
  let body = text.slice(match[0].length);
  if (name === ENTRY_AGENT) {
    const list = /^(tools: .*?Agent\()([^)]*)(\))/mu.exec(front);
    if (!list) return { error: 'its tools line has no `Agent(...)` list' };
    const names = list[2].split(',').map((entry) => `${entry.trim()}${suffix}`).join(', ');
    front = front.replace(list[0], `${list[1]}${names}${list[3]}`);
    body = `\n${ENTRY_INSTRUCTION.replaceAll('<suffix>', suffix)}\n${body}`;
  }
  return { text: `---\n${front}\n---\n${body}` };
}

/**
 * WI-0300: Claude Code's own record of the folders it trusts is `~/.claude.json`: its `projects` object maps a directory to an
 * entry whose `hasTrustDialogAccepted` is true once the trust prompt was accepted for it or for a parent. A definition that comes
 * from a folder that is not trusted runs without its frontmatter hooks, which for a bundle's agents is the guard.
 */
function claudeRecordPath() {
  return join(homedir(), '.claude.json');
}

/** The parsed record: `{ state: 'absent' }`, `{ state: 'ok', data }` or `{ state: 'unreadable', reason }`; never throws. */
function readClaudeRecord() {
  const path = claudeRecordPath();
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const data = JSON.parse(text);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { state: 'unreadable', reason: 'it is not a JSON object' };
    return { state: 'ok', data };
  } catch (error) {
    return { state: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** True when the record has `hasTrustDialogAccepted: true` for `directory` or a parent of it (a record that cannot be read trusts nothing). */
function isTrusted(record, directory) {
  if (record.state !== 'ok') return false;
  const projects = record.data.projects;
  if (projects === null || typeof projects !== 'object' || Array.isArray(projects)) return false;
  const start = [directory, realpath(directory)].filter((value) => value !== undefined);
  for (const first of start) {
    for (let current = first; ; current = dirname(current)) {
      const entry = Object.hasOwn(projects, current) ? projects[current] : undefined;
      if (entry !== null && typeof entry === 'object' && entry.hasTrustDialogAccepted === true) return true;
      if (dirname(current) === current) break;
    }
  }
  return false;
}

/** The text of the entry `--trust` writes, for the dry run's line. */
function trustLine(directory) {
  return `projects[${JSON.stringify(directory)}].hasTrustDialogAccepted = true in ${claudeRecordPath()}`;
}

/**
 * WI-0300: write the trust of `directory` into `~/.claude.json`: set `hasTrustDialogAccepted` true in its `projects` entry
 * (a new entry has the shape Claude Code writes), keep every other key and value, create the file when it is absent and replace
 * it atomically (a temporary file in the same directory, then a rename, with the mode of the file it replaces).
 */
function writeTrust(directory) {
  const path = claudeRecordPath();
  const record = readClaudeRecord();
  if (record.state === 'unreadable') throw new Error(`${path} cannot be parsed (${record.reason}); it is not overwritten`);
  const data = record.state === 'ok' ? record.data : {};
  if (data.projects === undefined || data.projects === null) data.projects = {};
  else if (typeof data.projects !== 'object' || Array.isArray(data.projects)) throw new Error(`${path} has a "projects" value that is not an object; it is not overwritten`);
  const existing = Object.hasOwn(data.projects, directory) ? data.projects[directory] : undefined;
  if (existing !== undefined && (existing === null || typeof existing !== 'object' || Array.isArray(existing))) {
    throw new Error(`${path} has a "projects" entry for ${directory} that is not an object; it is not overwritten`);
  }
  data.projects[directory] = existing === undefined ? {
    allowedTools: [], mcpContextUris: [], mcpServers: {}, enabledMcpjsonServers: [], disabledMcpjsonServers: [],
    hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: false,
  } : { ...existing, hasTrustDialogAccepted: true };
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.sdlc-${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    if (record.state === 'ok') chmodSync(temporary, statSync(path).mode & 0o7777);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

const MANAGED_START = '# >>> sdlc managed hook >>>';
const MANAGED_END = '# <<< sdlc managed hook <<<';
const LOCKFILES = { npm: 'package-lock.json', yarn: 'yarn.lock', pnpm: 'pnpm-lock.yaml' };

/**
 * WI-0148: the dispatching hooks of the hooks directory Git uses for `root` (as install.mjs resolves it) must hold
 * the sdlc managed block. A missing block is an error naming the install command; a block that calls a dispatcher
 * other than this checkout's scripts/git_hooks.mjs (compared after resolving symbolic links, or as written when the
 * path cannot be resolved) is a warning. A block that calls the shim (WI-0285) is neither.
 */
function checkManagedHooks(root, errors, warnings) {
  const installer = `node ${join(SDLC_ROOT, 'scripts', 'install.mjs')} --hooks`;
  const gitPath = git(root, ['rev-parse', '--git-path', 'hooks'])?.trim();
  if (!gitPath) {
    errors.push(`cannot find the Git hooks directory of ${root}; run in the repository: ${installer}`);
    return;
  }
  const directory = resolve(root, gitPath);
  const expected = join(SDLC_ROOT, 'scripts', 'git_hooks.mjs');
  for (const name of DISPATCHING_GIT_HOOKS) {
    const path = join(directory, name);
    let content;
    try {
      content = readFileSync(path, 'utf8');
    } catch {
      content = '';
    }
    const start = content.indexOf(MANAGED_START);
    const end = start < 0 ? -1 : content.indexOf(MANAGED_END, start);
    if (end < 0) {
      errors.push(`the ${name} hook (${path}) has no sdlc managed block; run in the repository: ${installer}`);
      continue;
    }
    const block = content.slice(start, end);
    // WI-0285: a block that calls the shim `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>` is installed and current.
    if (new RegExp(`^\\s*node "\\$\\{SDLC_HOME:-\\$HOME/\\.sdlc\\}/bin/sdlc\\.mjs" hook ${name}(?: |$)`, 'mu').test(block)) continue;
    const dispatcher = /^node "([^"]*)" dispatch /mu.exec(block)?.[1];
    const matches = dispatcher !== undefined && (realpath(dispatcher) ?? dispatcher) === (realpath(expected) ?? expected);
    if (!matches) {
      warnings.push(`the sdlc managed block of the ${name} hook calls ${dispatcher ?? 'no dispatcher'}, not this checkout's ${expected}; to use this checkout, run in the repository: ${installer}`);
    }
  }
}

/** WI-0295: the root derivation every agent definition of a checkout holds; a development copy names the checkout's own agent directory instead. */
const HOME_DERIVATION = '$(cd "$HOME/.claude/agents" && pwd -P)';

/**
 * WI-0295: the suffixed copies of every definition of the checkout's `.claude/agents`, or the problems that prevent them. The
 * derivation of the sdlc root from `~/.claude/agents` is replaced by the checkout's own `.claude/agents` directory, as the bundle
 * build replaces it for a final path. WI-0300: only the development launch writes copies; a bundle's definitions are loaded with
 * `--add-dir`.
 */
function agentCopies(suffix) {
  const source = join(SDLC_ROOT, '.claude', 'agents');
  const copies = [];
  const problems = [];
  const remedy = `restore the definitions of ${source} with Git`;
  let files = [];
  try {
    files = readdirSync(source).filter((file) => file.endsWith('.md')).sort();
  } catch {
    problems.push(`cannot read the agent definitions of the checkout: ${source}; ${remedy}`);
  }
  if (/["$`\\\n]/u.test(source)) problems.push(`the checkout path ${source} holds a character (a quote, \`$\`, a backquote, a backslash or a line break) that its agent copies cannot quote; move the checkout`);
  for (const file of files) {
    const name = file.slice(0, -'.md'.length);
    const text = readFileSync(join(source, file), 'utf8').split(HOME_DERIVATION).join(source);
    const copy = suffixedDefinition(text, name, suffix);
    if (copy.error) problems.push(`cannot write a suffixed copy of ${join(source, file)}: ${copy.error}; ${remedy}`);
    else if (copy.text.includes('$HOME/.claude/agents')) problems.push(`the suffixed copy of ${join(source, file)} would still derive the sdlc root from $HOME/.claude/agents; ${remedy}`);
    else copies.push({ path: join(agentDirectory(), `${name}${suffix}.md`), text: copy.text });
  }
  return { copies, problems };
}

/** WI-0284: write each copy as a regular file in the agent directory of HOME, through a temporary file and a rename. */
function writeAgentCopies(copies) {
  mkdirSync(agentDirectory(), { recursive: true });
  for (const { path, text } of copies) {
    try {
      if (lstatSync(path).isFile() && readFileSync(path, 'utf8') === text) continue;
    } catch {
      // Not there yet: write it.
    }
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, text);
    renameSync(temporary, path);
  }
}

/** WI-0300: the front-matter `name` of an agent definition, or undefined when it has none. */
function definitionName(text) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1];
  const value = front === undefined ? undefined : /^name:[ \t]*(.*?)[ \t]*$/mu.exec(front)?.[1];
  const unquoted = value?.replace(/^(["'])(.*)\1$/u, '$2');
  return unquoted === undefined || unquoted === '' ? undefined : unquoted;
}

/**
 * WI-0300: the files of the repository's own `.claude/agents` whose front-matter `name` is the name of a definition of the
 * bundle (its file name without `.md`). Claude Code would use such a file in place of the bundle's definition.
 */
function shadowingDefinitions(root) {
  const own = join(root, '.claude', 'agents');
  let bundleNames;
  let files;
  try {
    bundleNames = new Set(readdirSync(join(SDLC_ROOT, '.claude', 'agents')).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -'.md'.length)));
    files = readdirSync(own).filter((file) => file.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return files.filter((file) => {
    try {
      const name = definitionName(readFileSync(join(own, file), 'utf8'));
      return name !== undefined && bundleNames.has(name);
    } catch {
      return false;
    }
  }).map((file) => join(own, file));
}

function onPath(executable) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, executable);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return true;
      }
    } catch {
      // Not here; try the next directory.
    }
  }
  return false;
}

/**
 * WI-0148: inspect each gate without running it. Its executable is its first whitespace-separated word. A package
 * manager whose lockfile is absent from the repository root while another manager's lockfile is present draws a
 * warning, and so does an executable that is not on PATH. A word containing a slash is a path, not a PATH lookup,
 * and is not checked.
 */
function checkGates(root, gates, warnings) {
  const present = Object.values(LOCKFILES).filter((lockfile) => existsSync(join(root, lockfile)));
  for (const gate of gates) {
    const executable = gate.trim().split(/\s+/u)[0];
    if (!executable || executable.includes('/')) continue;
    const own = LOCKFILES[executable];
    if (own && !present.includes(own)) {
      const others = present.filter((lockfile) => lockfile !== own);
      if (others.length > 0) {
        warnings.push(`the gate "${gate}" runs ${executable}, but ${root} has ${others.join(' and ')} and no ${own}; check the configured gates`);
      }
    }
    if (!onPath(executable)) warnings.push(`the gate "${gate}" runs ${executable}, which is not on PATH`);
  }
}

/** The file that earlier sdlc builds read as the repository's orchestrator configuration. */
const LEGACY_CONFIG_PATH = join('.claude', 'sdlc-orchestrator.json');

/**
 * WI-0283: `.claude/sdlc-orchestrator.json` is not a configuration layer any more. A repository whose main checkout
 * still holds it, with no gates in the layers that replace it, would run every gate run vacuously (an empty list
 * passes), so the launch is refused and names the files to move its values to. With gates set the old file may
 * stay, for teammates bound to an older sdlc.
 */
function checkLegacyConfigFile(root, config, layers, errors) {
  const legacy = join(root, LEGACY_CONFIG_PATH);
  if (config.gates.length > 0 || !existsSync(legacy)) return;
  const perUser = layers.find((layer) => layer.layer === 'user-repository')?.location ?? '<sdlc home>/repositories/<slug>-<id8>/config.json';
  errors.push(`${legacy} is no longer read, and no gates are configured, so every gate run would pass without running a command; ` +
    `move its team policy (gates and round limits) to ${join(root, '.sdlc', 'config.json')}, committed on the primary branch, ` +
    `and its other values (caps, models, trailer) to the per-user repository file ${perUser}`);
}

/** The modification time, in milliseconds, of the newest file below `directory` (links are not followed); 0 when there is none. */
function newestModification(directory) {
  let newest = 0;
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestModification(path));
    else if (entry.isFile()) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

/**
 * WI-0295: whether a file of the checkout tracked under `src/`, or its `tsconfig.json`, was modified after the newest file under
 * `dist/`: the build the CLI, the Git hooks and the scripts that read dist/ run is then older than the checkout's sources.
 */
function buildIsOlderThanSources() {
  const listed = git(SDLC_ROOT, ['ls-files', '-z', '--', 'src', 'tsconfig.json']);
  if (listed === undefined) return false;
  const built = newestModification(join(SDLC_ROOT, 'dist'));
  for (const path of listed.split('\0').filter(Boolean)) {
    try {
      if (statSync(join(SDLC_ROOT, path)).mtimeMs > built) return true;
    } catch {
      // A tracked file that is not in the working tree has no modification time.
    }
  }
  return false;
}

/** Problems that would make the session fail or misbehave; warnings are things worth knowing. */
function preflight(root, config, layers) {
  const errors = [];
  const warnings = [];
  const version = spawnSync('claude', ['--version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) errors.push('the `claude` command is not on PATH; install Claude Code, or add its directory to PATH (check with `claude --version`)');

  const agents = join(SDLC_ROOT, '.claude', 'agents');
  if (BUNDLE === undefined && DEVELOPMENT_COPIES) {
    // WI-0295: the development launch needs no link; it writes its copies into the agent directory, which must be a directory.
    let existing;
    try {
      existing = lstatSync(agentDirectory());
    } catch {
      existing = undefined;
    }
    if (existing !== undefined && !existing.isDirectory()) {
      errors.push(`${agentDirectory()} (~/.claude/agents) exists and is not a directory, and the launch of the sdlc repository writes its agent copies there; remove it`);
    }
    errors.push(...agentCopies(developmentSuffix()).problems);
  } else if (BUNDLE === undefined) {
    if (realpath(join(homedir(), '.claude', 'agents')) !== realpath(agents)) {
      errors.push(`~/.claude/agents is not linked to ${agents}; run: node ${join(SDLC_ROOT, 'scripts', 'install.mjs')} --link-source` +
        (OWN_REPOSITORY ? `, or remove the link, and this launch of the sdlc repository writes suffixed copies of ${agents} into the agent directory instead` : ''));
    }
  } else {
    // WI-0300: a bundle's definitions are loaded with --add-dir; ~/.claude/agents is neither read nor written.
    const shadowing = shadowingDefinitions(root);
    if (shadowing.length > 0) {
      errors.push(`${shadowing.join(' and ')} would be used in place of the definition of the same name of the installed bundle ${SDLC_ROOT}; ` +
        'rename or remove each file, or give it another front-matter `name`');
    }
    // WI-0300: Claude Code skips the guard hooks of agents from a folder it does not trust; a record that cannot be parsed is never overwritten.
    const record = readClaudeRecord();
    if (record.state === 'unreadable') {
      errors.push(`${claudeRecordPath()} cannot be read as JSON (${record.reason}), so the trust of ${SDLC_ROOT} cannot be checked and the file is never overwritten; ` +
        'repair or remove it (with --trust too)');
    } else if (!isTrusted(record, SDLC_ROOT) && options.trust !== true) {
      errors.push(`${SDLC_ROOT} is not a folder that Claude Code trusts, and Claude Code skips the guard hooks of the agents it loads from an untrusted --add-dir folder; ` +
        `rerun this launch with --trust, which writes the trust of ${SDLC_ROOT} into ${claudeRecordPath()}, ` +
        `or run \`claude\` in ${SDLC_ROOT} once and accept the trust prompt`);
    }
  }
  for (const agent of AGENTS) if (!existsSync(join(agents, `${agent}.md`))) errors.push(`agent definition missing: ${join(agents, `${agent}.md`)}; restore it with: git -C ${SDLC_ROOT} restore .claude/agents/${agent}.md`);
  if (existsSync(join(agents, 'sdlc-advisor.md'))) {
    warnings.push('sdlc-advisor.md is still present; the advisor agent was replaced by the advisor model, so remove it with `git rm`');
  }
  if (realpath(join(homedir(), '.claude', 'skills', 'sdlc', 'SKILL.md')) !== realpath(join(SDLC_ROOT, 'SKILL.md'))) {
    warnings.push(`the sdlc skill is not linked; run: node ${join(SDLC_ROOT, 'scripts', 'install.mjs')} --skill ~/.claude/skills/sdlc`);
  }
  for (const file of ['hooks/sdlc-agent-guard.mjs', 'scripts/sdlc-dispatch-preview.mjs', 'scripts/sdlc-dispatch-watch.mjs', 'scripts/sdlc-orchestrator-state.mjs']) {
    if (!existsSync(join(SDLC_ROOT, '.claude', file))) errors.push(`missing ${join(SDLC_ROOT, '.claude', file)}; restore it with: git -C ${SDLC_ROOT} restore .claude/${file}`);
  }
  try {
    createRequire(join(SDLC_ROOT, '.claude', 'scripts', 'sdlc-dispatch-preview.mjs')).resolve('yaml');
  } catch {
    errors.push(`the "yaml" package does not resolve from ${SDLC_ROOT}; run \`yarn install\` there (the dispatch classifier needs it)`);
  }
  if (!existsSync(join(SDLC_ROOT, 'dist'))) errors.push(`${join(SDLC_ROOT, 'dist')} is missing; run \`yarn build\` in the sdlc repository (the shared Git hooks run it)`);

  const primary = ['master', 'main'].find((branch) => git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined);
  // WI-0295, WI-0367: the stale-build line is for the checkout's own repository only, never for one that is only bound to it.
  if (OWN_REPOSITORY && sharesCommonDirectory(root) && primary && existsSync(join(SDLC_ROOT, 'dist')) && buildIsOlderThanSources()) {
    warnings.push(`the build of ${SDLC_ROOT} (dist/) is older than its sources on ${primary}: a file of src/ or tsconfig.json was modified after the newest file of dist/; ` +
      'run `yarn build` there, because the CLI, the Git hooks and the scripts that read dist/ still run the old build');
  }
  if (!primary) errors.push('the repository has neither a master nor a main branch; create one with a commit on it (for example `git switch -c main`, then commit)');
  const current = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim();
  if (primary && current !== primary) errors.push(`the main checkout is on "${current ?? 'a detached HEAD'}"; switch it to ${primary} before launching`);
  if (git(root, ['rev-parse', '--git-dir'])?.trim() !== git(root, ['rev-parse', '--git-common-dir'])?.trim()) {
    errors.push('launch from the main checkout, not from a linked worktree; `git worktree list` shows the main checkout first, so run this there or pass it with --repository');
  }
  const dirty = (git(root, ['status', '--porcelain', '--untracked-files=no']) ?? '').split('\n').filter(Boolean);
  if (dirty.length > 0) {
    warnings.push(`the main checkout has ${dirty.length} modified tracked file(s); the integrator refuses to merge until they are committed or reverted`);
  }
  checkManagedHooks(root, errors, warnings);
  checkLegacyConfigFile(root, config, layers, errors);
  checkGates(root, config.gates, warnings);
  if (config.commitTrailer.length === 0) warnings.push('commitTrailer is empty; agents fall back to the Co-Authored-By trailer in their session instructions');
  return { errors, warnings, primary };
}

function takeEntryLock(root, name, takeOver) {
  const lock = join(stateDirectory(root), 'entry.lock');
  const holder = entryOwner(root);
  if (holder) {
    if (holder.alive) fail(`an orchestrator session is already running for this repository (pid ${holder.pid}, started ${holder.at}, name "${holder.name}").\n` +
      `        Use that session, or end it (exit claude there, or \`kill ${holder.pid}\`) and launch again.`);
    if (!takeOver) {
      fail(`a stale entry lock exists (pid ${holder.pid}, started ${holder.at}) and that process is gone.\n` +
        '        Agents it started are no longer running: the new session releases their claims when it starts,\n' +
        '        and raises their locks as needs-user. Rerun with --take-over to replace the lock.');
    }
    rmSync(lock, { recursive: true, force: true });
  }
  mkdirSync(stateDirectory(root), { recursive: true });
  try {
    mkdirSync(lock);
  } catch {
    fail('another launch took the entry lock just now; use the session it started, or launch again if it did not start one');
  }
  const owner = { pid: process.pid, name, repository: root, at: new Date().toISOString() };
  writeJsonFile(join(lock, 'owner.json'), owner);
  return lock;
}

const options = parse(process.argv.slice(2));

/** WI-0300: true when this launch is from a bundle, was given --trust and the bundle directory is not trusted yet. */
function needsTrust() {
  return BUNDLE !== undefined && options.trust === true && !isTrusted(readClaudeRecord(), SDLC_ROOT);
}
if (options.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const root = repositoryRoot(resolve(options.repository ?? process.cwd()));
if (!root) fail(`not inside a Git repository: ${options.repository ?? process.cwd()}; run this from the repository to orchestrate, or pass it with --repository <path>`);

const launchOverrides = overrides(options);
const CONFIG_REMEDY = 'Correct the file or option each problem names (--print-config shows the layers read), then launch again.';
const resolution = resolveRepositoryConfiguration(root, { flags: launchOverrides, locations: true });
const { config: resolved, problems: configErrors, layers: resolvedLayers, origins } = resolution;
if (!resolved) fail(`invalid configuration:\n  - ${configErrors.join('\n  - ')}\n        ${CONFIG_REMEDY}`);
let config = resolved;

if (options['print-config']) {
  console.log(JSON.stringify({ schema: 'https://schemas.handschuh.dev/sdlc/cli-config-show/v1', repository: root, layers: resolvedLayers, config, origins }, null, 2));
  process.exit(0);
}

BUNDLE = readBundle();
// WI-0295: the launch of the checkout's own repository from a source checkout writes suffixed copies unless ~/.claude/agents is a link.
OWN_REPOSITORY = BUNDLE === undefined && (sharesCommonDirectory(root) || bindingNamesThisCheckout(root));
// A directory that resolves to the checkout's own agents (`~/.claude` itself is a link) is the link case too: copies would land in the working tree.
DEVELOPMENT_COPIES = OWN_REPOSITORY && !isLink(agentDirectory()) && realpath(agentDirectory()) !== realpath(join(SDLC_ROOT, '.claude', 'agents'));
// WI-0300: a bundle's entry agent keeps its plain name (--add-dir); only the development launch starts a suffixed one.
const entryAgent = DEVELOPMENT_COPIES ? `${ENTRY_AGENT}${developmentSuffix()}` : ENTRY_AGENT;
const name = options.name ?? basename(root);
const { errors, warnings } = preflight(root, config, resolvedLayers);
for (const warning of warnings) console.error(`launch: warning: ${warning}`);
if (errors.length > 0) fail(`cannot launch:\n  - ${errors.join('\n  - ')}\n        Resolve each problem above as it says, then launch again; --dry-run repeats these checks without launching.`);

// WI-0300: a launch from a bundle names the bundle's root, which holds `.claude/agents`, once.
const claudeArguments = [...(BUNDLE === undefined ? [] : ['--add-dir', SDLC_ROOT]), '--agent', entryAgent, '--name', name, '--permission-mode', options['permission-mode'] ?? 'acceptEdits'];
if (config.advisor !== 'off') claudeArguments.push('--advisor', config.advisor);
claudeArguments.push(...options.extra);

if (options['dry-run']) {
  console.log(`repository: ${root}`);
  console.log(`configuration: ${JSON.stringify(config)}`);
  console.log(`command: claude ${claudeArguments.map((argument) => (/\s/u.test(argument) ? JSON.stringify(argument) : argument)).join(' ')}`);
  if (needsTrust()) console.log(`trust: would write ${trustLine(SDLC_ROOT)}`);
  process.exit(0);
}

const lock = takeEntryLock(root, name, options['take-over'] === true);
if (ensureScratchIgnored(root)) {
  console.error(`launch: added ${SCRATCH_DIRECTORY}/ to this repository's info/exclude, so every worktree ignores agent scratch files`);
}
let released = false;
const release = () => {
  if (released) return;
  released = true;
  rmSync(lock, { recursive: true, force: true });
  logEvent(root, { type: 'entry-stopped', name });
};
process.on('exit', release);

try {
  config = recordSession(root, { overrides: launchOverrides });
} catch (error) {
  release();
  fail(`${error instanceof Error ? error.message : String(error)}\n        ${CONFIG_REMEDY}`);
}
logEvent(root, { type: 'entry-started', name, pid: process.pid, config });

if (DEVELOPMENT_COPIES) {
  try {
    writeAgentCopies(agentCopies(developmentSuffix()).copies);
  } catch (error) {
    release();
    fail(`cannot write the agent copies of the sdlc checkout into ${agentDirectory()}: ${error instanceof Error ? error.message : String(error)}; check that the directory is writable, then launch again`);
  }
}

// A repository with no steward baseline would otherwise make the first process review cover its whole
// history. Record what is already complete. A repository other than sdlc keeps its steward state in its
// own Git common directory (sdlc-orchestrator/steward.json); the sdlc repository keeps its own in
// ~/.sdlc/steward/state.json, carried over from the .docs/process-reviews/state.json it once committed.
// Neither is in a working tree, so this writes nothing into the sdlc checkout.
const baseline = spawnSync(process.execPath, [join(SDLC_ROOT, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'steward-baseline', '--repository', root], { encoding: 'utf8' });
if (baseline.status !== 0) console.error(`launch: warning: could not record the steward baseline: ${baseline.stderr.trim()}`);
else if (JSON.parse(baseline.stdout).created) console.error(`launch: recorded a steward baseline for ${root}`);

// Likewise for the stability improver, whose coverage record lives in this repository's Git common directory.
const stabilityBaseline = spawnSync(process.execPath, [join(SDLC_ROOT, '.claude', 'scripts', 'sdlc-orchestrator-state.mjs'), 'stability-baseline', '--repository', root], { encoding: 'utf8' });
if (stabilityBaseline.status !== 0) console.error(`launch: warning: could not record the stability-improver baseline: ${stabilityBaseline.stderr.trim()}`);
else if (JSON.parse(stabilityBaseline.stdout).created) console.error(`launch: recorded a stability-improver baseline for ${root}`);

/**
 * WI-0287: the PATH of a session a bundle launch starts: `<home>/bin`, where `sdlc` runs the shim, is the first entry, once, so
 * the agents of the session and the commands they run find `sdlc` without a global PATH entry. WI-0295: the launch of a source
 * checkout's own repository, and (WI-0367) of a repository bound to it, does the same with the directory of the checkout's `sdlc`
 * (`developmentBin`). Any other launch from a source checkout leaves PATH as it was and writes nothing.
 */
function sessionPath() {
  const current = process.env.PATH ?? '';
  const bin = BUNDLE !== undefined ? join(sdlcHome(), 'bin') : OWN_REPOSITORY ? developmentBin() : undefined;
  if (bin === undefined) return current;
  return [bin, ...current.split(delimiter).filter((entry) => entry !== '' && entry !== bin)].join(delimiter);
}

/**
 * WI-0295: the directory of the development session's `sdlc`: `sdlc-orchestrator/bin` of the repository's Git common directory, which
 * `git status` of the checkout never reports. Its executable `sdlc` runs the checkout's bin/cli.js with the caller's arguments, so
 * the session runs the CLI of the checkout's current build, not a copy of it. It is written again when its content differs.
 */
function developmentBin() {
  const bin = join(stateDirectory(root), 'bin');
  const quoted = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
  const text = `#!/bin/sh\n# Written by ${join(SDLC_ROOT, 'scripts', 'launch.mjs')} for the development session of ${root}.\nexec ${quoted(process.execPath)} ${quoted(join(SDLC_ROOT, 'bin', 'cli.js'))} "$@"\n`;
  const path = join(bin, 'sdlc');
  mkdirSync(bin, { recursive: true });
  let current;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    current = undefined;
  }
  if (current !== text) {
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, text);
    chmodSync(temporary, 0o755);
    renameSync(temporary, path);
  }
  return bin;
}

let launchPath = process.env.PATH ?? '';
if (BUNDLE !== undefined || OWN_REPOSITORY) {
  try {
    launchPath = sessionPath();
  } catch (error) {
    release();
    fail(`cannot write the \`sdlc\` of the session into the Git directory of ${root}: ${error instanceof Error ? error.message : String(error)}; check that the directory is writable, then launch again`);
  }
}

if (needsTrust()) {
  try {
    writeTrust(SDLC_ROOT);
    console.error(`launch: trusted ${SDLC_ROOT} in ${claudeRecordPath()} (--trust)`);
  } catch (error) {
    fail(`could not trust ${SDLC_ROOT}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const child = spawn('claude', claudeArguments, {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    SDLC_ORCHESTRATOR_REPOSITORY: root,
    // A bundle's agents locate the installed bundles through SDLC_HOME; a launch from a checkout adds nothing.
    ...(BUNDLE === undefined ? {} : { SDLC_HOME: sdlcHome() }),
    // WI-0295: a bundle's session and the development session put their `sdlc` first on PATH; any other launch leaves it.
    ...(BUNDLE !== undefined || OWN_REPOSITORY ? { PATH: launchPath } : {}),
    // The dispatcher starts every agent itself; agents never start agents.
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
  },
});
// The terminal delivers Ctrl+C to the child too, so only stay alive for it; forward the other signals.
process.on('SIGINT', () => {});
for (const signal of ['SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (isAlive(child.pid)) child.kill('SIGTERM');
  });
}
child.on('error', (error) => {
  release();
  fail(`could not start claude: ${error.message}; check that \`claude --version\` runs in this shell, then launch again`);
});
child.on('exit', (code, signal) => {
  release();
  process.exit(code ?? (signal ? 1 : 0));
});
