#!/usr/bin/env node
// PreToolUse guard for the sdlc agents in .claude/agents/.
//
// Usage (agent frontmatter):  node <sdlc>/.claude/hooks/sdlc-agent-guard.mjs <role> --agent <name>
// Reads the hook input JSON on stdin. Exit 0 allows the tool call; exit 2 blocks it and
// the message on stderr is returned to the agent.
//
// An agent's frontmatter hooks also fire for tool calls made by the subagents it starts (observed with
// an agent running as the main thread via `claude --agent`). The hook input names the calling agent in
// `agent_type`, so role rules apply only when it matches `--agent`; calls from other agents get only the
// rules that hold for every agent (no push, tag, stash, or hook bypass).
//
// The guard is a best-effort backstop, not a sandbox: shell redirection and indirect
// writes are not analysed. The merge rules are temporary and are to be removed once
// agents merge through a deterministic `sdlc work-item merge` command.

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export const ROLES = ['read-only', 'planner', 'implementer', 'reviewer', 'integrator', 'steward'];

const PRIMARY_BRANCHES = new Set(['master', 'main']);
const SDLC_ROOT = resolve(import.meta.dirname, '..', '..');
const STEWARD_PATHS = ['.claude/agents', '.claude/hooks', '.claude/scripts', '.docs/process-reviews'];
const WORK_ITEMS = '.docs/work-items';

// Never allowed for any role.
const ALWAYS_DENIED = [
  [/\bgit\b[^|;&]*\bpush\b/u, 'pushing is never allowed without the user\'s explicit approval'],
  [/--no-verify\b/u, 'bypassing Git hooks with --no-verify is never allowed'],
  [/\bgit\b[^|;&]*\bstash\b(?![^|;&]*\blist\b)/u, 'the stash is shared between worktrees and sessions; do not use it'],
];
const TAG_WRITE = /\bgit\b[^|;&]*\btag\b(?![^|;&]*(?:\s-l\b|\s--list\b|\s--points-at\b|\s--contains\b))\s+\S/u;
const BRANCH_SWITCH = /\bgit\b[^|;&]*\b(?:switch|checkout)\b/u;
const MERGE = /\bgit\b[^|;&]*\b(?:merge|rebase|cherry-pick)\b/u;
const READ_ONLY_DENIED = /\bgit\b[^|;&]*\b(?:add|commit|merge|rebase|cherry-pick|reset|restore|checkout|switch|clean|rm|mv|apply|am)\b|\bgit\b[^|;&]*\bworktree\s+(?:add|remove|prune|move)\b|\bgit\b[^|;&]*\bbranch\s+(?:-[dDmMcC]|--delete|--move)\b|\bsdlc\b[^|;&]*\bwork-item\s+(?:new|start)\b|\bsdlc\b[^|;&]*\bref\s+migrate-/u;

function git(directory, args) {
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

function canonical(path) {
  let current = resolve(path);
  const missing = [];
  while (!existsSync(current) && dirname(current) !== current) {
    missing.unshift(current.slice(dirname(current).length + 1));
    current = dirname(current);
  }
  return join(realpathSync(current), ...missing);
}

function isInside(path, directory) {
  const target = canonical(path);
  const base = canonical(directory);
  return target === base || target.startsWith(base + sep);
}

function isTemporary(path) {
  return isInside(path, tmpdir()) || isInside(path, '/tmp');
}

function existingDirectory(path) {
  let current = canonical(path);
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return statSync(current).isDirectory() ? current : dirname(current);
}

/** Git facts for the repository that contains `path`, or undefined outside a repository. */
function repository(path) {
  const directory = existingDirectory(path);
  const root = git(directory, ['rev-parse', '--show-toplevel']);
  if (root === undefined) return undefined;
  const gitDirectory = canonical(resolve(directory, git(directory, ['rev-parse', '--git-dir']) ?? '.git'));
  const commonDirectory = canonical(resolve(directory, git(directory, ['rev-parse', '--git-common-dir']) ?? '.git'));
  return {
    root: canonical(root),
    commonDirectory,
    linkedWorktree: gitDirectory !== commonDirectory,
    branch: git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']) ?? '',
  };
}

/** The directory a shell command acts in: its first `cd <dir>` or `git -C <dir>`, else the hook cwd. */
function effectiveDirectory(command, cwd) {
  const match = /(?:^|[;&|]\s*)cd\s+("[^"]+"|'[^']+'|\S+)/u.exec(command) ?? /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/u.exec(command);
  if (!match) return cwd;
  const target = match[1].replace(/^["']|["']$/gu, '').replace(/^~(?=\/|$)/u, process.env.HOME ?? '~');
  return isAbsolute(target) ? target : resolve(cwd, target);
}

function checkUniversal(command) {
  for (const [pattern, reason] of ALWAYS_DENIED) if (pattern.test(command)) return reason;
  if (TAG_WRITE.test(command)) return 'creating or moving tags is never allowed without the user\'s explicit approval';
  return undefined;
}

function checkBash(role, command, cwd) {
  const universal = checkUniversal(command);
  if (universal) return universal;
  if (role === 'read-only' && READ_ONLY_DENIED.test(command)) return 'this agent is read-only and may not change repository state';
  if (role === 'planner') {
    if (BRANCH_SWITCH.test(command) || MERGE.test(command)) return 'the planner never switches branches, merges, or rebases';
    if (/\bsdlc\b[^|;&]*\bwork-item\s+start\b/u.test(command) || /\bgit\b[^|;&]*\bworktree\s+add\b/u.test(command)) {
      return 'the planner\'s ownership ends at planned; it never starts a work item or creates a worktree';
    }
  }
  if ((role === 'implementer' || role === 'reviewer') && MERGE.test(command)) {
    const target = repository(effectiveDirectory(command, cwd));
    if (target && PRIMARY_BRANCHES.has(target.branch)) return `only the integrator merges into ${target.branch}`;
  }
  if (role === 'steward' && (BRANCH_SWITCH.test(command) || MERGE.test(command))) return 'the steward never switches branches, merges, or rebases';
  return undefined;
}

function checkWrite(role, filePath, cwd) {
  const path = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  if (role === 'read-only') return 'this agent is read-only and may not write files';
  const target = repository(path);
  // Scratch files are allowed in the temporary directory, but a repository or worktree that
  // happens to live there is still governed by its role's rules.
  if (!target && isTemporary(path)) return undefined;

  if (role === 'steward') {
    if (STEWARD_PATHS.some((owned) => isInside(path, join(SDLC_ROOT, owned)))) return undefined;
    return `the steward writes only under ${STEWARD_PATHS.join(', ')} in ${SDLC_ROOT}`;
  }
  if (!target) return 'writes outside a Git repository are limited to the temporary directory';

  if (role === 'planner') {
    if (!isInside(path, join(target.root, WORK_ITEMS))) return `the planner writes only under ${WORK_ITEMS}/`;
    if (!existsSync(join(target.commonDirectory, 'sdlc-planner.lock'))) return 'acquire the planner lock (sdlc-planner.lock in the Git common directory) before writing';
    return undefined;
  }
  if (!target.linkedWorktree) return `the ${role} writes only inside the work item's linked worktree, never the main checkout`;
  if (role === 'implementer') return undefined;
  if (role === 'reviewer') {
    return isInside(path, join(target.root, WORK_ITEMS)) ? undefined : `the reviewer writes only task records and work-item.json under ${WORK_ITEMS}/; defects are findings, not fixes`;
  }
  if (role === 'integrator') {
    const unmerged = (git(target.root, ['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean);
    return unmerged.some((file) => canonical(join(target.root, file)) === canonical(path)) ? undefined : 'the integrator edits only files with unresolved merge conflicts';
  }
  return `unknown role: ${role}`;
}

/**
 * Decide one hook input. Returns undefined to allow, or the reason to block. `agent` is the name of the
 * agent whose definition declared this hook; role rules apply only to that agent's own tool calls.
 */
export function decide(role, input, agent) {
  if (!ROLES.includes(role)) return `unknown guard role "${role}"; expected one of ${ROLES.join(', ')}`;
  const cwd = typeof input?.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
  const toolInput = input?.tool_input ?? {};
  const caller = typeof input?.agent_type === 'string' ? input.agent_type : undefined;
  if (agent !== undefined && caller !== undefined && caller !== agent) {
    return input?.tool_name === 'Bash' && typeof toolInput.command === 'string' ? checkUniversal(toolInput.command) : undefined;
  }
  if (input?.tool_name === 'Bash') return typeof toolInput.command === 'string' ? checkBash(role, toolInput.command, cwd) : undefined;
  if (input?.tool_name === 'Write' || input?.tool_name === 'Edit' || input?.tool_name === 'NotebookEdit') {
    const filePath = toolInput.file_path ?? toolInput.notebook_path;
    return typeof filePath === 'string' ? checkWrite(role, filePath, cwd) : 'the tool call names no file path';
  }
  return undefined;
}

async function main() {
  const role = process.argv[2] ?? '';
  const agentIndex = process.argv.indexOf('--agent');
  const agent = agentIndex >= 0 ? process.argv[agentIndex + 1] : undefined;
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    console.error('sdlc-agent-guard: hook input is not valid JSON; blocking.');
    process.exit(2);
  }
  const reason = decide(role, input, agent);
  if (reason === undefined) process.exit(0);
  console.error(`sdlc-agent-guard (${role}): blocked: ${reason}.`);
  process.exit(2);
}

if (process.argv[1] && canonical(process.argv[1]) === canonical(import.meta.filename)) await main();
