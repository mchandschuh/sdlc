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
// rules that hold for every agent (no push, tag, stash, hook bypass, write to the shared repository's
// Git configuration, or amending, replacing or deleting a commit on its primary branch).
//
// Git commands are parsed, not pattern-matched: the command line is split into simple commands, and the
// rules look at each Git call's subcommand and arguments. A commit message that mentions "push" or a path
// named "checkout.ts" is therefore not a push or a checkout, and `git merge-base` is not a merge.
//
// Request drafts (WI-0232): every role may write a new draft with the Write tool into
// `.claude/.scratch/sdlc-work-item-new/requires-approval/<key>.md` of a repository's main checkout, and nothing
// else new. No role runs `sdlc work-item new`: the request filer (sdlc-request-filer.mjs) files the drafts the
// user approved. Only the dispatcher runs `request approve` and `request reject` of the state script.
// Local drafts (WI-0286): every role may also write a new draft with the Write tool directly into
// `<sdlc home>/repositories/<name>/drafts/<key>.md`, where drafts for the sdlc tooling go while the user setting
// `sdlcSourceRepository` is not set (`filing-target` of the state script); the request filer does not file them.
// Nothing else under the sdlc home is written by any role.
//
// The steward (WI-0286): its writes outside the temporary directory are limited to `.claude/agents`, `.claude/hooks`,
// `.claude/scripts` and `.docs/process-reviews` of the repository the setting `sdlcSourceRepository` names, read
// through the one configuration resolution only when the steward writes a file; without the setting it writes
// request drafts only (proposal-only mode).
//
// Pauses (WI-0231): only the dispatcher runs `pause` and `resume` of the state script, and only on the user's
// instruction; no other role pauses or resumes dispatching.
//
// Escalation (WI-0272): only the dispatcher runs `escalation-decide`, the user's decision on an escalated work item;
// the request acceptor may run `escalate` besides `lock`, `unlock` and `flag`, and the integrator writes its work item's
// work-item.json (never a task record) while the user's approval at point `merge` is recorded for it.
//
// Request decisions (WI-0268): only the `request-acceptor` role runs `sdlc work-item accept` and `sdlc work-item
// reject` among the agents, and among the commands that change state it runs nothing else than those two and the
// `lock`, `unlock` and `flag` commands of the state script. It writes no file apart from the request draft every role may
// queue.
//
// Questions (WI-0312): the inbox write commands `sdlc question ask`, `answer`, `resolve` and `withdraw` change repository
// state. Every role, the roles that otherwise change nothing included, may ask, resolve and withdraw a question; only the
// dispatcher runs `answer`, and only to record an answer the user gave. `question list` and `question show` change nothing.
//
// Test runs (WI-0327): the implementer, reviewer and integrator start a test runner (`testRunners` of the orchestrator
// configuration) or a configured gate command (`gates`) only through `gate-run` of the state script, so that the
// `gateConcurrency` limit covers every test run. Every simple command is judged by the program it starts, after
// assignments, redirections (also one written against a word), shell keywords and prefixes such as `timeout`, also in
// `sh -c` and `eval` strings, in command substitutions and in heredoc bodies that are not data; an argument word, such as
// the `--command` value of `gate-run` or a commit message, starts nothing, and neither does a substitution the shell
// leaves as single-quoted text. A runner started from inside a script file is not detected.
//
// The body of a heredoc that is data is not analysed: one that `cat` reads, that `python3` or `node` reads as its
// program (`python3 - <<'EOF'`), or that `git commit` reads as its message with no editor (`git commit -F - <<'EOF'`,
// or `cat` inside `git commit -m "$(...)"`), each named as the first word of its command and piped only into such
// programs, outside any group, loop, condition, or command substitution that the shell runs. When the body of an
// unquoted (`<<EOF`) data heredoc holds `$(` or a backtick, a command substitution that the shell runs, the whole
// command line is analysed as it is. The file a data heredoc is redirected into is decided by the role's write rules,
// as a Write call to it would be, in both cases. Every other heredoc is analysed as commands, like every command word
// outside a heredoc body: one that a shell or another program reads, and every heredoc of a command line that the guard
// cannot follow exactly as bash reads it. That is a line with a builtin that can change what a later command runs
// (anything but cd, echo, true, false, :, pwd, exit, and wait), an alias, function, eval, or source, an expansion as a
// command name, an assignment to PATH, HOME, a BASH_, GIT_, LD_ or XDG_ variable, or an editor or pager variable,
// arithmetic, an expansion other than `$NAME` and `${NAME}`, ANSI-C quoting (`$'...'`), a Git command that is given or
// writes configuration, a heredoc delimiter other than a plain name, a body line that bash may take as its end (a
// continued line of an unquoted body, or a line starting with the delimiter), or a redirect target the guard cannot
// resolve. Aliases, functions, and Git configuration set outside the call, such as in the shell's startup files, and a
// program written onto PATH under a reader's name, are not visible to the guard.
//
// The guard is a best-effort backstop, not a sandbox: other shell redirection, indirect writes, and
// scripts that call Git themselves, including scripts written or read through a data heredoc, are not
// analysed. The merge rules are temporary and are to be removed once agents merge through a
// deterministic `sdlc work-item merge` command.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { loadDefaults, mergeConfigurations, resolveConfiguration, sdlcHome as configuredSdlcHome } from '../scripts/sdlc-configuration.mjs';

export const SCRATCH = join('.claude', '.scratch');
export const ROLES = ['read-only', 'dispatcher', 'strategy-reviewer', 'planner', 'implementer', 'reviewer', 'scope-request-reviewer', 'integrator', 'rebaser', 'steward', 'stability-improver', 'request-acceptor'];

const PRIMARY_BRANCHES = new Set(['master', 'main']);
// `git commit --amend`, also abbreviated as Git accepts it.
const AMEND = /^--am(?:e(?:nd?)?)?$/u;
const SDLC_ROOT = resolve(import.meta.dirname, '..', '..');
const STEWARD_PATHS = ['.claude/agents', '.claude/hooks', '.claude/scripts', '.docs/process-reviews'];
const WORK_ITEMS = '.docs/work-items';
const STRATEGY_REVIEWS = 'strategy-review';
const STEPS = 'steps';
const PLANNING_BRANCH = /^([A-Z]{1,10}-[0-9]+)-planning$/u;
// Where agents queue new work-item requests, in a main checkout (the draft layout of sdlc-orchestrator-lib.mjs).
const REQUEST_DRAFTS = join('.claude', '.scratch', 'sdlc-work-item-new', 'requires-approval');
const REQUEST_DRAFT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u;
const STATE_SCRIPT = 'sdlc-orchestrator-state.mjs';
const CONTEXT_BRANCH = /^([A-Z]{1,10}-[0-9]+)-[a-z0-9][a-z0-9-]*$/u;

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
const WRAPPERS = new Set(['env', 'command', 'exec', 'time', 'nice', 'nohup', 'sudo']);
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
const MUTATING_SUBCOMMANDS = new Set(['add', 'commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'reset', 'restore', 'checkout', 'switch', 'clean', 'rm', 'mv', 'apply', 'am', 'pull', 'update-ref', 'filter-branch', 'gc']);
const HISTORY_JOINS = new Set(['merge', 'rebase', 'cherry-pick']);
const TAG_READ_FLAGS = new Set(['-l', '--list', '--points-at', '--contains', '--no-contains', '--merged', '--no-merged', '-v', '--verify', '-n', '--sort', '--format', '--column']);
// `git config`: options that name another configuration than the repository's, options that take a value,
// and the subcommands and legacy action options that read or write.
const CONFIG_ELSEWHERE = new Set(['--global', '--system', '-f', '--file', '--blob']);
const CONFIG_OPTIONS_WITH_VALUE = new Set(['-f', '--file', '--blob', '-t', '--type', '--default', '--comment', '--value', '--url']);
const CONFIG_READ_SUBCOMMANDS = new Set(['list', 'get']);
const CONFIG_WRITE_SUBCOMMANDS = new Set(['set', 'unset', 'rename-section', 'remove-section', 'edit']);
const CONFIG_READ_ACTIONS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '-l', '--list']);
const CONFIG_WRITE_ACTIONS = new Set(['--add', '--unset', '--unset-all', '--replace-all', '--rename-section', '--remove-section', '-e', '--edit']);
const REDIRECTION = /^(?:\d+|&)?(?:>|<)/u;
const REDIRECTION_OPERATOR = /^(?:\d+|&)?(?:>>?|<|>&|<&|>\|)$/u;
const REMOTE_WRITE_SUBCOMMANDS = new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-branches', 'set-head']);
const SHARED_CONFIG_REASON = 'writing the Git configuration of the shared repository is never allowed: its main checkout and every worktree share one configuration file. Reading it stays allowed; write configuration only in a repository of your own under a scratch or temporary directory';

/**
 * Whether `args[index]` is a redirection word that simpleCommands keeps in a Git call's arguments
 * (`2>/dev/null`, `>&2`, or an operator such as `>` and its target): the number of words to skip after it
 * (1 for an operator, which takes the next word as its target, otherwise 0), or undefined when it is not a
 * redirection. A word whose leading redirection characters were quoted is an ordinary argument, never a
 * redirection: `quotedRedirections` holds the indices of those words.
 */
function redirectionTargets(args, index, quotedRedirections) {
  if (quotedRedirections?.has(index) || !REDIRECTION.test(args[index])) return undefined;
  return REDIRECTION_OPERATOR.test(args[index]) ? 1 : 0;
}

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

/**
 * The branch a rebase in progress is rebasing, read from `rebase-merge/head-name` (`git rebase`) or
 * `rebase-apply/head-name` (`git rebase --apply`) in a worktree's own Git directory, or undefined when no
 * rebase of a branch is in progress there.
 */
function rebasedBranch(gitDirectory) {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    let headName;
    try {
      headName = readFileSync(join(gitDirectory, state, 'head-name'), 'utf8').trim();
    } catch {
      continue;
    }
    if (headName.startsWith('refs/heads/') && headName.length > 'refs/heads/'.length) return headName.slice('refs/heads/'.length);
  }
  return undefined;
}

/**
 * The directory name, in the Git common directory, of the integrator lock of the branch `target` is on (one lock per
 * merge target, as sdlc-orchestrator-lib.mjs keeps it): `sdlc-integrator.lock` for the primary branch (master when
 * refs/heads/master exists, otherwise main), `sdlc-integrator.lock.<branch>` with the branch URI-encoded otherwise.
 */
function integratorLockName(target) {
  const primary = git(target.root, ['rev-parse', '--verify', '--quiet', 'refs/heads/master']) === undefined ? 'main' : 'master';
  return target.branch === primary ? 'sdlc-integrator.lock' : `sdlc-integrator.lock.${encodeURIComponent(target.branch)}`;
}

/** Git facts for the repository that contains `path`, or undefined outside a repository. */
function repository(path) {
  const directory = existingDirectory(path);
  const root = git(directory, ['rev-parse', '--show-toplevel']);
  if (root === undefined) return undefined;
  const gitDirectory = canonical(resolve(directory, git(directory, ['rev-parse', '--git-dir']) ?? '.git'));
  const commonDirectory = canonical(resolve(directory, git(directory, ['rev-parse', '--git-common-dir']) ?? '.git'));
  const linkedWorktree = gitDirectory !== commonDirectory;
  // HEAD is detached while a rebase stops on a conflict. In a linked worktree the branch is then the one
  // being rebased, so every rule decides as on that branch; a detached HEAD without a rebase has no branch.
  const branch = git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    ?? (linkedWorktree ? rebasedBranch(gitDirectory) : undefined)
    ?? '';
  return {
    root: canonical(root),
    commonDirectory,
    linkedWorktree,
    branch,
  };
}

/**
 * The index of the character that closes the command substitution opening at `start`, the `(` of a `$(` or a
 * backquote: the matching `)`, counting parentheses outside quotes, or the next unescaped backquote. The
 * length of `command` when the substitution is not closed.
 */
function substitutionEnd(command, start) {
  if (command[start] === '`') {
    for (let index = start + 1; index < command.length; index += 1) {
      if (command[index] === '\\') index += 1;
      else if (command[index] === '`') return index;
    }
    return command.length;
  }
  let depth = 0;
  for (let index = start; index < command.length; index += 1) {
    const character = command[index];
    if (character === '\\') {
      index += 1;
    } else if (character === '\'' || character === '"' || character === '`') {
      for (index += 1; index < command.length && command[index] !== character; index += 1) {
        if (command[index] === '\\' && character !== '\'') index += 1;
      }
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return command.length;
}

/**
 * The index of the `}` that closes the parameter expansion whose `${` begins at `start`, as the shell matches
 * it: a nested `${...}` (also inside double quotes), a quoted section, and a backslash-escaped character do
 * not close it. -1 when the command line ends first.
 */
function expansionEnd(command, start) {
  let quote = null;
  for (let index = start + 2; index < command.length; index += 1) {
    const character = command[index];
    if (quote === '\'') {
      if (character === '\'') quote = null;
    } else if (character === '\\') {
      index += 1;
    } else if (character === '$' && command[index + 1] === '{') {
      const end = expansionEnd(command, index);
      if (end === -1) return -1;
      index = end;
    } else if (quote === '"') {
      if (character === '"') quote = null;
    } else if (character === '\'' || character === '"') {
      quote = character;
    } else if (character === '}') {
      return index;
    }
  }
  return -1;
}

/**
 * The index of the `}` that closes the unquoted `${...}` expansion beginning at `start` when the splitter may
 * keep it in its word, otherwise -1: the expansion is not terminated, or it holds a character that ends a simple
 * command (`;`, `|`, `&`, a parenthesis, a backquote or a newline) or separates words (whitespace), as a
 * command substitution, a `${ command; }` block, a process substitution or a default word that holds a command
 * does. Such an expansion is split as before, so the guard's rules keep seeing the commands inside it.
 */
function keptExpansionEnd(command, start) {
  const end = expansionEnd(command, start);
  if (end === -1 || /[;|&()`\s]/u.test(command.slice(start, end + 1))) return -1;
  return end;
}

/**
 * The index of the `}` that closes the unquoted `${...}` expansion beginning at `start` when it holds no
 * character that starts a command (`;`, `|`, `&`, a parenthesis, a backquote or a newline), otherwise -1. Unlike
 * `keptExpansionEnd` it may hold whitespace, so `${x/ #/y}` is one word and its `#` starts no comment.
 */
function plainExpansionEnd(command, start) {
  if (command[start + 1] !== '{') return -1;
  const end = expansionEnd(command, start);
  return end === -1 || /[;|&()`\n]/u.test(command.slice(start, end + 1)) ? -1 : end;
}

/** The index of the first word of a simple command that is not an assignment or a wrapper such as `env`. */
function commandHead(words) {
  let first = 0;
  while (first < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[first]) || WRAPPERS.has(words[first]))) first += 1;
  return first;
}

/** True when a word names the `git` executable. */
function isGit(word) {
  return word === 'git' || word.endsWith('/git');
}

/**
 * True when the rules would derive a tool call, a `cd`, a shell or `eval` string, or a merge-as-is call from the
 * words of a simple command that the splitter, before it kept `${...}` expansions, ended at the `}` of one.
 */
function hidesCall(words) {
  const head = words[commandHead(words)];
  if (head !== undefined && (SHELLS.has(basename(head)) || head === 'eval' || head === 'cd' || basename(head) === 'sdlc')) return true;
  return words.some((word) => isGit(word) || /(?:^|\/)bin\/cli\.js$/u.test(word) || word.endsWith(STATE_SCRIPT));
}

/**
 * Split a shell command line into simple commands, each a list of unquoted words. An unquoted command
 * substitution, `$(...)` or a backquoted command, stays part of the word it occurs in, as written, so the
 * simple command continues after it; the substitution's own simple commands follow the simple command that
 * contains it, so every command inside it, nested substitutions included, is analysed too. An unquoted `${...}`
 * parameter expansion stays, as its source text, in the word it is part of when the simple command so far is
 * a Git call (`git -C ${HOME}/x push`), the expansion holds no command boundary and no whitespace, and the
 * text after its `}`, which ended a simple command before, starts no command a rule derives a call from.
 * Every other unquoted `{` and `}`, and every other expansion, ends a simple command as it always did, so no
 * call a rule saw before is hidden.
 *
 *
 * Each list of words also carries `quotedRedirections`, the set of indices of its words that look like a
 * redirection (`REDIRECTION`) but whose leading redirection characters were quoted by single quotes, double
 * quotes or a backslash: such a word is an ordinary argument, not a redirection.
 *
 * Comments (WI-0303): a `#` that starts a word outside quotes starts a comment that ends at the end of its line,
 * as in the shell, so a quote or a trailing backslash inside it does not change how the following lines are
 * split; a `#` inside a word (`a#b`, `${#x}`, `a\ #b`, `${x/ #/y}`) or inside quotes is not a comment. A command
 * line with a `#` is split twice, with the comment rule and without it (as the guard split every command line
 * before): the guard does not read the quotes of a heredoc body, so the two splits can disagree on which quotes
 * pair, and a command that either split finds is analysed, so the comment rule hides no command the guard
 * analysed before. When the two splits agree this returns the one split; otherwise it returns the words of the
 * split with the comment rule followed by those of the other that it lacks. Rules that follow `cd` use
 * `commandSplits`, which keeps the two splits apart.
 */
export function simpleCommands(command) {
  const [commented, plain] = commandSplits(command);
  return plain === undefined ? commented : [...commented, ...plain.filter((words) => !commented.some((other) => sameWords(words, other)))];
}

/**
 * The splits of a command line into simple commands that the rules analyse: one split when the command line
 * holds no `#` or the split with the comment rule equals the split without it, otherwise the split with the
 * comment rule and then the split without it (see `simpleCommands`).
 */
function commandSplits(command) {
  const plain = scan(command, true, false, false);
  if (!command.includes('#')) return [plain];
  const commented = scan(command, true, false, true);
  return commented.length === plain.length && commented.every((words, index) => sameWords(words, plain[index])) ? [plain] : [commented, plain];
}

/** True when two simple commands have the same words and the same `quotedRedirections`. */
function sameWords(first, second) {
  const quoted = (words) => [...(words.quotedRedirections ?? [])].sort().join(',');
  return first.length === second.length && first.every((word, index) => word === second[index]) && quoted(first) === quoted(second);
}

/**
 * `simpleCommands` without the merge of two splits; `keep` false splits at every `{` and `}`, `firstOnly` ends the
 * scan at the first command end, `comments` reads a `#` that starts a word outside quotes as a comment to the
 * end of its line and an unquoted `${...}` expansion that holds no command as a part of its word. `redirects`, for the
 * test-run rule (WI-0327), ends a word at an unquoted redirection operator written against it, unless the word is a
 * file descriptor, and keeps the `&` of `>&` and `<&` and the `|` of `>|` in the operator's word.
 */
function scan(command, keep, firstOnly, comments, redirects = false) {
  const result = [];
  let words = [];
  let word = '';
  let started = false;
  let quote = null;
  let quotedFrom = Infinity;
  let substituted = [];
  let stop = false;
  const endWord = () => {
    if (started) {
      const redirection = REDIRECTION.exec(word);
      if (redirection !== null && quotedFrom < redirection[0].length) (words.quotedRedirections ??= new Set()).add(words.length);
      words.push(word);
    }
    word = '';
    started = false;
    quotedFrom = Infinity;
  };
  const addQuoted = (character) => {
    quotedFrom = Math.min(quotedFrom, word.length);
    word += character;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) result.push(words);
    words = [];
    result.push(...substituted);
    substituted = [];
    if (firstOnly) stop = true;
  };
  const keepsExpansion = (index) => {
    const end = keep && command[index + 1] === '{' ? keptExpansionEnd(command, index) : -1;
    if (end === -1) return -1;
    const first = commandHead(words);
    if (!words.slice(first).some(isGit)) return -1;
    const [tail = []] = scan(command.slice(end + 1), false, true, comments);
    return hidesCall(tail) ? -1 : end;
  };
  for (let index = 0; index < command.length && !stop; index += 1) {
    const character = command[index];
    let end;
    if (quote) {
      if (character === quote) quote = null;
      else if (character === '\\' && quote === '"' && index + 1 < command.length) addQuoted(command[++index]);
      else addQuoted(character);
    } else if (character === '\'' || character === '"') {
      quote = character;
      started = true;
    } else if (character === '\\' && index + 1 < command.length) {
      addQuoted(command[++index]);
      started = true;
    } else if (character === '`' || (character === '$' && command[index + 1] === '(')) {
      const end = substitutionEnd(command, character === '`' ? index : index + 1);
      substituted.push(...scan(command.slice(character === '`' ? index + 1 : index + 2, end), true, false, comments, redirects));
      word += command.slice(index, end + 1);
      started = true;
      index = end;
    } else if (character === '$' && (end = keepsExpansion(index)) !== -1) {
      word += command.slice(index, end + 1);
      started = true;
      index = end;
    } else if (comments && character === '#' && !started) {
      const lineEnd = command.indexOf('\n', index);
      if (lineEnd === -1) break;
      index = lineEnd - 1;
    } else if (comments && character === '$' && (end = plainExpansionEnd(command, index)) !== -1) {
      word += command.slice(index, end + 1);
      started = true;
      index = end;
    } else if (redirects && quotedFrom === Infinity && ((character === '&' && /^\d*[<>]$/u.test(word)) || (character === '|' && /^\d*>$/u.test(word)))) {
      word += character;
    } else if (character === '\n' || ';|&(){}'.includes(character)) {
      endCommand();
    } else if (/\s/u.test(character)) {
      endWord();
    } else {
      if (redirects && (character === '<' || character === '>') && started && !/^\d*[<>]*$/u.test(word)) endWord();
      word += character;
      started = true;
    }
  }
  if (!stop) endCommand();
  return result;
}

// Programs that read a heredoc as data, never as shell commands, when named by these bare words as the first
// word of their command. Git is one only as gitReadsData allows.
const DATA_READERS = new Set(['cat', 'python', 'python3', 'node']);
// Interpreter options that neither name the program nor load other code; see interpreterReadsProgram.
const INTERPRETER_OPTIONS = {
  python: new Set(['-u', '-B', '-E', '-I', '-s', '-S', '-q', '-O', '-OO']),
  node: new Set(['--input-type=module', '--input-type=commonjs']),
};
// Commands that can change what a reader's name runs (an alias, a function, the command hash table, a
// loaded builtin), or that run text which can. A command line that uses one is left as it is.
const REDEFINERS = new Set(['alias', 'hash', 'enable', 'source', '.', 'eval', 'builtin']);
// Variables that change what a reader's name runs, or Git's configuration. A command line whose words
// name one is left as it is.
const REDEFINING_VARIABLE = /(?:^|[^A-Za-z0-9_])(?:PATH|BASH_ALIASES|BASH_CMDS|GIT_CONFIG[A-Za-z0-9_]*)(?![A-Za-z0-9_])/u;
// Bash builtins and reserved words. Only a builtin runs in the shell itself and so can change what a later command runs
// (a variable, an alias, a function, a trap, a shell option, an arithmetic assignment); an external program cannot,
// except by writing a program onto PATH under a reader's name, which the guard does not follow (see the header
// comment). A command line in which one of these, other than SAFE_SHELL_WORDS, is a command's first word is left as it
// is.
const SHELL_WORDS = new Set([
  'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen', 'complete', 'compopt', 'continue',
  'declare', 'dirs', 'disown', 'echo', 'enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts',
  'hash', 'help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf', 'pushd', 'pwd',
  'read', 'readarray', 'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'suspend', 'test', 'times', 'trap',
  'true', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'wait', '.', ':', '[', '[[', ']]', 'case', 'esac',
  'for', 'select', 'in', 'function', 'coproc', 'time', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do',
  'done', '!', '{', '}',
]);
// Builtins and reserved words that change nothing a later command depends on, apart from the directory, which
// the guard follows.
const SAFE_SHELL_WORDS = new Set(['cd', 'echo', 'true', 'false', ':', 'pwd', 'exit', 'wait', 'fi', 'done']);
// Reserved words that may start a command whose next word is a command of its own.
const LEADING_RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
// Variables whose assignment can change what a reader's name runs or what it does with its input: command
// lookup, the shell's own behaviour, the dynamic loader, and Git's configuration and editors.
const UNSAFE_ASSIGNMENT = /^(?:PATH|BASH[A-Za-z0-9_]*|ENV|SHELLOPTS|IFS|CDPATH|GLOBIGNORE|PS4|PROMPT_COMMAND|HOME|XDG_[A-Za-z0-9_]+|GIT_[A-Za-z0-9_]+|LD_[A-Za-z0-9_]+|DYLD_[A-Za-z0-9_]+|[A-Za-z0-9_]*EDITOR|VISUAL|[A-Za-z0-9_]*PAGER|GCONV_PATH|LOCPATH)$/u;
// Git subcommands after which a later Git command of the same line may run with another configuration.
const GIT_CONFIGURING_SUBCOMMANDS = new Set(['config', 'init', 'clone']);
// `git commit` options that neither open an editor nor run a program on the message; any other option makes
// the commit not a data reader.
const COMMIT_DATA_FLAGS = new Set(['-a', '--all', '-q', '--quiet', '-s', '--signoff', '--no-signoff', '--allow-empty', '--allow-empty-message', '--amend', '--no-edit']);
const COMPOUND_OPENERS = new Set(['if', 'while', 'until', 'for', 'select']);
const COMPOUND_CLOSERS = new Set(['fi', 'done']);
// Commands that may change a shell variable without a plain NAME=value assignment.
const VARIABLE_SETTERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'read', 'mapfile', 'readarray', 'printf', 'getopts', 'source', '.', 'eval']);
const STDOUT_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '>&']);
const HEREDOC_DELIMITER = /^(?:[A-Za-z_][A-Za-z0-9_]*|'[A-Za-z_][A-Za-z0-9_]*'|"[A-Za-z_][A-Za-z0-9_]*"|\\[A-Za-z_][A-Za-z0-9_]*)$/u;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/u;

/**
 * The literal value of a shell word given as source text, or undefined when it depends on anything the
 * guard cannot evaluate: a command substitution, an unknown variable, or a glob. `variables` maps names
 * assigned a literal value earlier in the command line.
 */
function literalWord(raw, variables) {
  let value = '';
  let quote = null;
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    if (quote === '\'') {
      if (character === '\'') quote = null;
      else value += character;
    } else if (character === '\\' && index + 1 < raw.length) {
      const next = raw[++index];
      if (quote === '"' && !'$`"\\'.includes(next)) value += character;
      value += next;
    } else if (character === '$') {
      const name = /^\{([A-Za-z_][A-Za-z0-9_]*)\}|^([A-Za-z_][A-Za-z0-9_]*)/u.exec(raw.slice(index + 1));
      if (!name || !variables.has(name[1] ?? name[2])) return undefined;
      value += variables.get(name[1] ?? name[2]);
      index += name[0].length;
    } else if (character === '`') {
      return undefined;
    } else if (quote === '"') {
      if (character === '"') quote = null;
      else value += character;
    } else if (character === '\'' || character === '"') {
      quote = character;
    } else if ('*?['.includes(character)) {
      return undefined;
    } else {
      value += character;
    }
  }
  if (quote) return undefined;
  return /^~(?=\/|$)/u.test(raw) ? value.replace(/^~/u, process.env.HOME ?? '~') : value;
}

/**
 * Whether git, given the tokens after its name, reads a heredoc as data. Only `git commit` does, built in so
 * that no alias can replace it, with every word literal except the value of `-m`, no global option but
 * `-C <directory>` and `--no-pager` (so no `-c` or `--config-env` configuration), a message from `-m` or from
 * standard input (`-F -`), and otherwise only COMMIT_DATA_FLAGS and pathspecs: an option that opens an editor
 * (`-e`, `-c`, `-t`, no message) would let a configured editor run the message.
 */
function gitReadsData(tokens) {
  const words = tokens.filter((token) => token.word);
  let index = 0;
  for (; index < words.length && words[index].literal && words[index].value.startsWith('-'); index += 1) {
    const { value } = words[index];
    if (value === '-C' && words[index + 1]?.literal === true) index += 1;
    else if (value !== '--no-pager') return false;
  }
  if (words[index]?.literal !== true || words[index].value !== 'commit') return false;
  let message = false;
  let pathspecs = false;
  for (index += 1; index < words.length; index += 1) {
    const { value, literal } = words[index];
    if (!pathspecs && (value === '-m' || value === '--message' || /^-[aqs]+m$/u.test(value)) && literal) {
      // The message may come from a command substitution, as in `-m "$(cat <<'EOF' ... EOF)"`.
      if (index + 1 >= words.length) return false;
      message = true;
      index += 1;
    } else if (!literal) {
      return false;
    } else if (pathspecs || !value.startsWith('-')) {
      continue;
    } else if (value === '--') {
      pathspecs = true;
    } else if (value === '-F' || value === '--file' || /^-[aqs]+F$/u.test(value)) {
      if (words[index + 1]?.literal !== true || words[index + 1].value !== '-') return false;
      message = true;
      index += 1;
    } else if (value === '-F-' || value === '--file=-') {
      message = true;
    } else if (!COMMIT_DATA_FLAGS.has(value) && !/^-[aqs]+$/u.test(value) && !/^--(?:cleanup|author|date)=/u.test(value)) {
      return false;
    }
  }
  return message;
}

/**
 * Whether an interpreter, given the tokens after its name, reads its program from standard input, so that a
 * heredoc is the script itself: no word before an optional `-` but INTERPRETER_OPTIONS, every word literal.
 * With `-c`, `-e`, `-m`, a script file, or a preloaded module, the program comes from elsewhere and may run
 * its input through a shell.
 */
function interpreterReadsProgram(name, tokens) {
  const options = INTERPRETER_OPTIONS[name === 'node' ? 'node' : 'python'];
  for (const { value, literal } of tokens.filter((token) => token.word)) {
    if (!literal) return false;
    if (value === '-') return true;
    if (!options.has(value)) return false;
  }
  return true;
}

/**
 * Whether a simple command can change what a later command of the line runs: a builtin or reserved word that
 * is not in SAFE_SHELL_WORDS, a first word the guard cannot read (an expansion, an option of a wrapper, an
 * array assignment), an assignment of an UNSAFE_ASSIGNMENT variable, or a Git command that writes or
 * creates configuration or is given configuration on the command line.
 */
function changesShell(tokens) {
  const words = tokens.filter((token) => token.word);
  let index = 0;
  for (; index < words.length; index += 1) {
    const { value, raw, literal } = words[index];
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)(\[|\+?=)/u.exec(raw);
    if (assignment) {
      if (assignment[2] === '[' || UNSAFE_ASSIGNMENT.test(assignment[1])) return true;
    } else if (!(literal && raw === value && (WRAPPERS.has(value) || LEADING_RESERVED_WORDS.has(value)))) {
      break;
    }
  }
  const head = words[index];
  if (head === undefined) return false;
  if (!head.literal || head.value.startsWith('-') || /[=[\]]/u.test(head.value)) return true;
  if (SHELL_WORDS.has(head.value)) return !SAFE_SHELL_WORDS.has(head.value);
  if (head.value !== 'git' && !head.value.endsWith('/git')) return false;
  for (index += 1; index < words.length; index += 1) {
    const { value, literal } = words[index];
    if (!literal || value.startsWith('-c') || value.startsWith('--config-env')) return true;
    if (GIT_OPTIONS_WITH_VALUE.has(value)) index += 1;
    else if (!value.startsWith('-')) return GIT_CONFIGURING_SUBCOMMANDS.has(value);
  }
  return false;
}

/**
 * Find the heredocs of a command line and take out the bodies that are data, so the command rules never
 * see them. A heredoc is data when the program that reads it and every program its output is piped into
 * are readers (`cat`, an interpreter as interpreterReadsProgram allows, git as gitReadsData allows) named
 * by the first word of their command, it is not inside a group, loop, or condition, and it is not inside a
 * command substitution whose text the shell runs; its reader's standard-output redirections must resolve to
 * files, which are returned in `writes` for the write rules. `data`, returned when bodies are taken out, holds where
 * each of them begins in the command line. When an unquoted data heredoc's body holds `$(`
 * or a backtick, a command substitution the shell runs, the command line is returned exactly as it is, with
 * the `writes` of its data heredocs. The command line is left exactly as it is, with no `writes`, when it uses
 * REDEFINERS, names a REDEFINING_VARIABLE, has a command for which changesShell holds, or holds anything
 * else the scanner does not follow as bash does (see the header comment), and so it is on an error in the
 * scanner.
 */
export function withoutDataHeredocs(command, cwd) {
  try {
    return scanHeredocs(command, cwd);
  } catch {
    return { command, writes: [] };
  }
}

function scanHeredocs(command, cwd) {
  const unchanged = { command, writes: [] };
  const heredocs = [];
  const pending = [];
  let directory = cwd;
  let variables = new Map();
  let untellable = false;

  const newCommand = (context) => ({ context, tokens: [], heredocs: [], group: false, compound: context.compound, directory, variables: new Map(variables) });
  const newContext = (kind, parent) => {
    const context = { kind, parent, parentCommand: parent?.command, parentToken: parent?.command.tokens.length, quote: null, compound: 0, pipeline: [], afterPipe: false, word: null, redirect: null };
    context.command = newCommand(context);
    return context;
  };
  let context = newContext('top', undefined);

  const startWord = (index) => {
    if (!context.word) context.word = { value: '', start: index, literal: true };
    return context.word;
  };
  const endWord = (index) => {
    const word = context.word;
    context.word = null;
    if (!word) return;
    const token = { value: word.value, raw: command.slice(word.start, index), literal: word.literal };
    if (context.redirect) {
      context.command.tokens.push({ ...context.redirect, target: token });
      context.redirect = null;
    } else {
      context.command.tokens.push({ word: true, ...token });
    }
  };
  const headIndex = (current) => {
    const words = current.tokens;
    for (let index = 0; index < words.length; index += 1) {
      if (!words[index].word || ASSIGNMENT.test(words[index].value) || WRAPPERS.has(words[index].value)) continue;
      return index;
    }
    return undefined;
  };
  const endCommand = (index) => {
    endWord(index);
    const current = context.command;
    if (context.redirect) {
      current.tokens.push({ ...context.redirect, target: undefined });
      context.redirect = null;
    }
    if (current.tokens.length > 0 || current.heredocs.length > 0 || current.group) {
      const head = headIndex(current);
      const name = head === undefined ? undefined : current.tokens[head].value;
      // A case pattern's ')' and a function body, run later, are not followed.
      if (name === 'case' || name === 'function') untellable = true;
      // An alias, function, hash entry, or PATH set in this call can make a reader's name run a shell, and
      // so can any other builtin that changes the shell or a Git command that changes Git's configuration.
      if (REDEFINERS.has(name) || current.tokens.some((token) => token.word && REDEFINING_VARIABLE.test(token.value))) untellable = true;
      if (changesShell(current.tokens)) untellable = true;
      if (COMPOUND_OPENERS.has(name)) context.compound += 1;
      if (COMPOUND_CLOSERS.has(name)) context.compound -= 1;
      current.pipeline = context.pipeline;
      context.pipeline.push(current);
    }
    context.command = newCommand(context);
  };
  // Effects of the commands that ran in this shell, applied once a pipeline of one command ends.
  const endPipeline = (index) => {
    endCommand(index);
    const [only, ...rest] = context.pipeline;
    context.pipeline = [];
    context.afterPipe = false;
    if (only && rest.length === 0 && !only.group) applyEffects(only);
    // The next command sees the directory and variables as they are now.
    context.command = newCommand(context);
  };
  const applyEffects = (only) => {
    const head = headIndex(only);
    const name = head === undefined ? undefined : only.tokens[head].value;
    const persists = context.kind === 'top' || context.kind === 'brace';
    if (VARIABLE_SETTERS.has(name)) variables = new Map();
    if (name === 'source' || name === '.' || name === 'eval') directory = undefined;
    if (name === 'cd' || name === 'pushd' || name === 'popd') {
      const argument = only.tokens.slice(head + 1).find((token) => token.word);
      const target = name === 'cd' && argument !== undefined && argument.value !== '-' ? literalWord(argument.raw, only.variables) : undefined;
      if (persists) directory = target !== undefined && only.directory !== undefined && context.kind === 'top' && context.compound === 0 ? resolveDirectory(target, only.directory) : undefined;
    }
    if (head === undefined) {
      for (const token of only.tokens.filter((candidate) => candidate.word && ASSIGNMENT.test(candidate.value))) {
        const name = ASSIGNMENT.exec(token.value)[1];
        const value = context.kind === 'top' && context.compound === 0 ? literalWord(token.raw.slice(token.raw.indexOf('=') + 1), only.variables) : undefined;
        if (!persists) continue;
        if (value === undefined) variables.delete(name);
        else variables.set(name, value);
      }
    }
  };
  const readBodies = (newline) => {
    let position = newline + 1;
    for (const heredoc of pending.splice(0)) {
      if (heredoc.command.context !== context) return -1;
      heredoc.start = position;
      for (;;) {
        if (position >= command.length) return -1;
        const lineEnd = command.indexOf('\n', position);
        const line = command.slice(position, lineEnd < 0 ? command.length : lineEnd);
        const next = lineEnd < 0 ? command.length : lineEnd + 1;
        if ((heredoc.stripTabs ? line.replace(/^\t+/u, '') : line) === heredoc.delimiter) {
          heredoc.bodyEnd = position;
          heredoc.end = next;
          position = next;
          break;
        }
        // Where bash may end the body on another line than this scanner: a line of an unquoted body that
        // ends in a backslash (bash joins it with the next line before comparing), or a line that starts
        // with the delimiter without being it (bash ends a body inside a command substitution at `EOF)`).
        if ((!heredoc.quoted && line.endsWith('\\')) || line.trim().startsWith(heredoc.delimiter)) return -1;
        position = next;
      }
    }
    return position;
  };
  // Read a heredoc delimiter word starting at `index`; returns its end, or -1.
  const readHeredoc = (index, stripTabs) => {
    let position = index;
    while (command[position] === ' ' || command[position] === '\t') position += 1;
    const start = position;
    let delimiter = '';
    let quoted = false;
    while (position < command.length && !/[\s;|&<>()]/u.test(command[position])) {
      const character = command[position];
      if (character === '\'' || character === '"') {
        const close = command.indexOf(character, position + 1);
        if (close < 0) return -1;
        delimiter += command.slice(position + 1, close);
        quoted = true;
        position = close + 1;
      } else if (character === '\\' && position + 1 < command.length) {
        delimiter += command[position + 1];
        quoted = true;
        position += 2;
      } else {
        delimiter += character;
        position += 1;
      }
    }
    // Only a plain name, bare or quoted as a whole: any other form (`$'EOF'`, `E"O"F`, `E\OF`) is a
    // delimiter whose value or quoting bash may read differently.
    if (!HEREDOC_DELIMITER.test(command.slice(start, position))) return -1;
    const heredoc = { delimiter, quoted, stripTabs, command: context.command };
    context.command.heredocs.push(heredoc);
    heredocs.push(heredoc);
    pending.push(heredoc);
    return position;
  };
  // Skip from an opening character to its matching close, for text the scanner does not descend into.
  const skipBalanced = (index, open, close) => {
    let depth = 0;
    for (let position = index; position < command.length; position += 1) {
      if (command[position] === '\\') position += 1;
      else if (command[position] === open) depth += 1;
      else if (command[position] === close && --depth === 0) return position;
    }
    return -1;
  };

  for (let index = 0; index < command.length && !untellable; index += 1) {
    const character = command[index];
    const next = command[index + 1];
    const quote = context.quote;
    // A heredoc body starts after the next newline that ends a line; a newline inside a quoted or skipped
    // span, or a continued line, while a body is pending is not followed.
    const spansLine = (end) => pending.length > 0 && command.slice(index, end).includes('\n');
    if (character === '\\' && next !== undefined) {
      if (next !== '\n') {
        const word = startWord(index);
        if (quote === '"' && !'$`"\\'.includes(next)) word.value += character;
        word.value += next;
      } else if (pending.length > 0) {
        untellable = true;
      }
      index += 1;
    } else if (character === '"' && quote === '"') {
      context.quote = null;
    } else if (character === '$' && next === '\'' && quote !== '"') {
      // ANSI-C quoting: inside `$'...'` a backslash escapes a quote, so the string may end elsewhere than
      // at the next quote, where the scanner would end it.
      untellable = true;
    } else if (character === '$' && ((next === '(' && command[index + 2] === '(') || next === '[')) {
      // Arithmetic expansion can assign to a variable whose name is computed, such as PATH.
      untellable = true;
    } else if (character === '$' && next === '(') {
      startWord(index).literal = false;
      context.word.value += '$(';
      context = newContext('sub', context);
      index += 1;
    } else if (character === '$' && next === '{') {
      const end = skipBalanced(index + 1, '{', '}');
      // Only `${NAME}`: other forms can assign (`${X:=v}`), evaluate arithmetic (`${X[i]}`, `${X:i}`), or
      // expand text as a prompt (`${X@P}`).
      if (end < 0 || !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u.test(command.slice(index, end + 1))) untellable = true;
      startWord(index).literal = false;
      context.word.value += command.slice(index, end + 1);
      index = end;
    } else if (character === '`') {
      let end = index + 1;
      while (end < command.length && command[end] !== '`') end += command[end] === '\\' ? 2 : 1;
      if (end >= command.length || command.slice(index, end).includes('<<') || spansLine(end)) untellable = true;
      startWord(index).literal = false;
      context.word.value += command.slice(index, end + 1);
      index = end;
    } else if (character === '$') {
      startWord(index).literal = false;
      context.word.value += character;
    } else if (quote === '"') {
      if (character === '\n' && pending.length > 0) untellable = true;
      startWord(index).value += character;
    } else if (character === '\'') {
      const close = command.indexOf('\'', index + 1);
      if (close < 0 || spansLine(close)) untellable = true;
      startWord(index).value += command.slice(index + 1, close);
      index = close;
    } else if (character === '"') {
      startWord(index);
      context.quote = '"';
    } else if (character === '#' && !context.word) {
      const lineEnd = command.indexOf('\n', index);
      index = (lineEnd < 0 ? command.length : lineEnd) - 1;
    } else if (character === ' ' || character === '\t') {
      endWord(index);
    } else if (character === '\n') {
      endWord(index);
      const continues = context.afterPipe && context.command.tokens.length === 0;
      if (pending.length > 0) {
        const resume = readBodies(index);
        if (resume < 0) untellable = true;
        else index = resume - 1;
      }
      if (!continues) endPipeline(index);
    } else if (character === ';') {
      endPipeline(index);
    } else if (character === '&' && next === '>') {
      endWord(index);
      const append = command[index + 2] === '>';
      context.redirect = { op: append ? '&>>' : '&>' };
      index += append ? 2 : 1;
    } else if (character === '&' || (character === '|' && next === '|')) {
      endPipeline(index);
      if (next === character) index += 1;
    } else if (character === '|') {
      endCommand(index);
      context.afterPipe = true;
      if (next === '&') index += 1;
    } else if (character === '<' || character === '>') {
      let fd;
      if (context.word && /^[0-9]+$/u.test(context.word.value) && command.slice(context.word.start, index) === context.word.value) {
        fd = context.word.value;
        context.word = null;
      } else {
        endWord(index);
      }
      if (context.redirect) untellable = true;
      const operator = /^(?:<<-|<<<|<<|<>|<&|<|>>|>\||>&|>)/u.exec(command.slice(index))[0];
      index += operator.length - 1;
      if (command[index + 1] === '(') untellable = true;
      else if (operator === '<<' || operator === '<<-') {
        const end = readHeredoc(index + 1, operator === '<<-');
        if (end < 0) untellable = true;
        else index = end - 1;
      } else {
        context.redirect = { op: operator, fd };
      }
    } else if (character === '(') {
      // `((...))` is an arithmetic command, which can assign to a variable whose name is computed.
      if (context.word || context.command.tokens.length > 0 || context.redirect || next === '(') untellable = true;
      context.command.group = true;
      context = newContext('group', context);
    } else if (character === ')') {
      endPipeline(index);
      if (context.kind !== 'sub' && context.kind !== 'group') untellable = true;
      else if (pending.some((heredoc) => heredoc.command.context === context)) untellable = true;
      else context = context.parent;
    } else if (character === '{' && !context.word && context.command.tokens.length === 0 && /\s/u.test(next ?? '')) {
      context.command.group = true;
      context = newContext('brace', context);
    } else if (character === '}' && !context.word && context.command.tokens.length === 0 && context.kind === 'brace') {
      endPipeline(index);
      context = context.parent;
    } else {
      startWord(index).value += character;
    }
  }
  if (untellable || heredocs.length === 0) return unchanged;
  endPipeline(command.length);
  if (context.kind !== 'top' || context.quote || context.word || pending.length > 0) return unchanged;

  const isReader = (current) => {
    if (current.group) return false;
    const head = headIndex(current);
    if (head === undefined || !current.tokens[head].literal) return false;
    // The reader is the command's first word: an assignment or wrapper before it could change what it runs.
    if (current.tokens.slice(0, head).some((token) => token.word)) return false;
    // A bare name only: a path such as ./cat may name any program.
    const name = current.tokens[head].value;
    if (name === 'git') return gitReadsData(current.tokens.slice(head + 1));
    if (!DATA_READERS.has(name)) return false;
    if (name === 'cat') return true;
    return interpreterReadsProgram(name, current.tokens.slice(head + 1));
  };
  // The reader, every program its output is piped into, and, inside a substitution, the command that
  // takes the substitution as an argument, all read data.
  const isData = (current) => {
    const { context: where, pipeline } = current;
    if (current.compound !== 0 || !isReader(current) || !pipeline) return false;
    if (!pipeline.slice(pipeline.indexOf(current) + 1).every(isReader)) return false;
    if (where.kind === 'top') return true;
    if (where.kind !== 'sub') return false;
    const head = headIndex(where.parentCommand);
    return head !== undefined && head < where.parentToken && isData(where.parentCommand);
  };
  // The files the reader's standard output is redirected into, or undefined when one cannot be resolved.
  const outputFiles = (current) => {
    const files = [];
    for (const token of current.tokens) {
      if (token.word || !STDOUT_REDIRECTS.has(token.op) || (token.fd !== undefined && token.fd !== '1')) continue;
      if (token.target === undefined) return undefined;
      if (token.op === '>&' && /^(?:[0-9]+|-)$/u.test(token.target.value)) continue;
      const value = literalWord(token.target.raw, current.variables);
      if (value === undefined || value.length === 0) return undefined;
      if (value === '/dev/null') continue;
      if (!isAbsolute(value) && current.directory === undefined) return undefined;
      files.push({ path: isAbsolute(value) ? value : resolve(current.directory, value), directory: current.directory ?? cwd });
    }
    return files;
  };

  const decided = new Map();
  const writes = [];
  const data = new Set();
  let result = '';
  let copied = 0;
  let substitutes = false;
  for (const heredoc of [...heredocs].sort((left, right) => left.start - right.start)) {
    const current = heredoc.command;
    if (!decided.has(current)) {
      const files = isData(current) ? outputFiles(current) : undefined;
      decided.set(current, files);
      if (files) writes.push(...files);
    }
    if (decided.get(current) === undefined) continue;
    // The shell runs the command substitutions of an unquoted body. Cutting them out of the body would take
    // bash's quoting rules, so the body, and the whole command line with it, is analysed as it is.
    if (!heredoc.quoted && /\$\(|`/u.test(command.slice(heredoc.start, heredoc.bodyEnd))) substitutes = true;
    data.add(heredoc.start);
    result += command.slice(copied, heredoc.start);
    copied = heredoc.end;
  }
  return substitutes ? { command, writes } : { command: result + command.slice(copied), writes, data };
}

function resolveDirectory(target, current) {
  const expanded = target.replace(/^~(?=\/|$)/u, process.env.HOME ?? '~');
  return isAbsolute(expanded) ? expanded : resolve(current, expanded);
}

/** A `cd`, `-C`, `--git-dir` or `GIT_DIR` value the guard cannot evaluate: empty, or with a shell expansion. */
function unresolvable(value) {
  return value === '' || /[$`]/u.test(value);
}

/**
 * The command with every backtick that sits inside a closed single-quoted word replaced by a space, so a
 * scan for backquoted substitutions skips it, as the shell treats it as data. Quotes are read as the
 * shell reads them: a single quote inside double quotes or after a backslash outside quotes opens
 * nothing, and a double quote inside single quotes opens nothing. A single quote that is never closed
 * blanks nothing. The result has the length of the command, so positions carry over.
 */
function blankSingleQuotedBackticks(command) {
  let result = command;
  let quote = null;
  let opened = -1;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (quote === '\'') {
      if (character === '\'') {
        result = result.slice(0, opened) + result.slice(opened, index).replaceAll('`', ' ') + result.slice(index);
        quote = null;
      }
    } else if (quote === '"') {
      if (character === '\\') index += 1;
      else if (character === '"') quote = null;
    } else if (character === '\\') {
      index += 1;
    } else if (character === '\'' || character === '"') {
      quote = character;
      opened = index;
    }
  }
  return result;
}

/**
 * The command with the `$` of every `$(` that sits inside a closed single-quoted word (`'...'`, or the
 * ANSI-C form `$'...'`, where a backslash escapes the next character) replaced by a space, so a scan for
 * `$(...)` substitutions skips it, as the shell treats it as data. Quotes are read as the shell reads
 * them: a single quote inside double quotes or after a backslash outside quotes opens nothing, a double
 * quote inside single quotes opens nothing, `$$` is the process id and so does not start a `$'...'` word,
 * a comment runs to the end of its line, and a `$(` or a backquote outside single quotes starts a new
 * quoting context that its matching `)` or backquote ends, so a quote inside a command substitution does
 * not pair with one outside it. The guard stays conservative: a single quote that is never closed blanks
 * nothing, and a command with a heredoc or `<<` operator outside quotes is returned unchanged, because its
 * body is read by the heredoc handling (WI-0102), not here. The result has the length of the command, so
 * positions carry over.
 */
function blankSingleQuotedSubstitutions(command) {
  const spans = [];
  // 'command' is the command line itself, 'double' a double-quoted string, 'substitution' the body of a
  // `$(`, whose `depth` counts the parentheses opened inside it, and 'backquote' the body of a backquoted
  // command. Quotes inside any of them are read afresh.
  const contexts = [{ kind: 'command', depth: 0 }];
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    const context = contexts[contexts.length - 1];
    if (character === '\\') {
      index += 1;
    } else if (context.kind === 'double') {
      if (character === '"') contexts.pop();
      else if (character === '`') contexts.push({ kind: 'backquote', depth: 0 });
      else if (character === '$' && command[index + 1] === '(') {
        contexts.push({ kind: 'substitution', depth: 0 });
        index += 1;
      }
    } else if (character === '\'' || (character === '$' && command[index + 1] === '\'')) {
      const ansiC = character === '$';
      const start = index + (ansiC ? 2 : 1);
      let end = start;
      while (end < command.length && command[end] !== '\'') end += ansiC && command[end] === '\\' ? 2 : 1;
      if (end >= command.length) break;
      spans.push([start, end]);
      index = end;
    } else if (character === '$' && command[index + 1] === '$') {
      index += 1;
    } else if (character === '"') {
      contexts.push({ kind: 'double', depth: 0 });
    } else if (character === '`') {
      if (context.kind === 'backquote') contexts.pop();
      else contexts.push({ kind: 'backquote', depth: 0 });
    } else if (character === '$' && command[index + 1] === '(') {
      contexts.push({ kind: 'substitution', depth: 0 });
      index += 1;
    } else if (character === '<' && command[index + 1] === '<') {
      return command;
    } else if (character === '#' && (index === 0 || /[\s;&|()<>]/u.test(command[index - 1]))) {
      const lineEnd = command.indexOf('\n', index);
      if (lineEnd === -1) break;
      index = lineEnd;
    } else if (context.kind === 'substitution' && character === '(') {
      context.depth += 1;
    } else if (context.kind === 'substitution' && character === ')') {
      if (context.depth === 0) contexts.pop();
      else context.depth -= 1;
    }
  }
  let result = command;
  for (const [start, end] of spans.reverse()) result = result.slice(0, start) + result.slice(start, end).replaceAll('$(', ' (') + result.slice(end);
  return result;
}

/**
 * Every Git, sdlc and state-script call in a command line: { tool: 'git', subcommand, args, directory, config,
 * configDirectory, gitDir }, { tool: 'sdlc', words } or { tool: 'state', words } (a word ending in
 * sdlc-orchestrator-state.mjs). `directory` follows `cd` and `git -C`. `configDirectory` follows them too,
 * except that a value the guard cannot evaluate (empty, or with a shell expansion) leaves it unchanged;
 * `gitDir` is the value of `--git-dir`, or else of a `GIT_DIR=` assignment before `git`. Command
 * substitutions and `sh -c` strings are analysed too.
 */
export function toolCalls(command, cwd, depth = 0, configCwd = cwd) {
  const calls = [];
  // Each split of a command line (see `simpleCommands`) is followed from `cwd` on its own.
  for (const commands of commandSplits(command)) calls.push(...splitCalls(commands, cwd, depth, configCwd));
  if (depth < 3) {
    // Substitutions inside double quotes stay inside one word above, so analyse them separately. A backtick
    // inside a single-quoted word is data, as the shell treats it, and so is a `$(...)` there (`sh -c` and
    // `eval` command lines are analysed by the recursion above).
    for (const match of blankSingleQuotedBackticks(blankSingleQuotedSubstitutions(command)).matchAll(/\$\(([^()]+)\)|`([^`]+)`/gu)) {
      const offset = match.index + (match[1] === undefined ? 1 : 2);
      calls.push(...toolCalls(command.slice(offset, offset + (match[1] ?? match[2]).length), cwd, depth + 1, configCwd));
    }
  }
  return calls;
}

/** The tool calls of the simple commands of one split of a command line (see `toolCalls`). */
function splitCalls(commands, cwd, depth, configCwd) {
  const calls = [];
  let directory = cwd;
  let configDirectory = configCwd;
  for (const words of commands) {
    let first = 0;
    while (first < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[first]) || WRAPPERS.has(words[first]))) first += 1;
    const head = words[first];
    if (head === undefined) continue;
    if (head === 'cd' && words[first + 1] !== undefined) {
      directory = resolveDirectory(words[first + 1], directory);
      if (!unresolvable(words[first + 1])) configDirectory = resolveDirectory(words[first + 1], configDirectory);
      continue;
    }
    if (depth < 3 && SHELLS.has(basename(head))) {
      const flag = words.findIndex((word, index) => index > first && /^-[a-z]*c$/u.test(word));
      if (flag >= 0 && words[flag + 1] !== undefined) calls.push(...toolCalls(words[flag + 1], directory, depth + 1, configDirectory));
      continue;
    }
    if (depth < 3 && head === 'eval') {
      calls.push(...toolCalls(words.slice(first + 1).join(' '), directory, depth + 1, configDirectory));
      continue;
    }
    const gitIndex = words.findIndex((word, index) => index >= first && (word === 'git' || word.endsWith('/git')));
    if (gitIndex >= 0) {
      const call = { tool: 'git', subcommand: undefined, args: [], directory, config: [], configDirectory, gitDir: undefined };
      for (const word of words.slice(0, gitIndex)) if (word.startsWith('GIT_DIR=')) call.gitDir = word.slice('GIT_DIR='.length);
      let gitDirOption;
      for (let index = gitIndex + 1; index < words.length; index += 1) {
        const word = words[index];
        if (GIT_OPTIONS_WITH_VALUE.has(word)) {
          const value = words[++index];
          if (word === '-C' && value !== undefined) {
            call.directory = resolveDirectory(value, call.directory);
            if (!unresolvable(value)) call.configDirectory = resolveDirectory(value, call.configDirectory);
          }
          if (word === '-c' && value !== undefined) call.config.push(value);
          if (word === '--git-dir' && value !== undefined) gitDirOption = value;
        } else if (word.startsWith('-')) {
          if (word.startsWith('--config-env=') || word.startsWith('-c')) call.config.push(word);
          if (word.startsWith('--git-dir=')) gitDirOption = word.slice('--git-dir='.length);
        } else {
          call.subcommand = word;
          call.args = words.slice(index + 1);
          // `quotedRedirections` (see simpleCommands), as indices into `args`.
          call.quotedRedirections = new Set([...(words.quotedRedirections ?? [])].filter((position) => position > index).map((position) => position - index - 1));
          break;
        }
      }
      // `--git-dir` sets GIT_DIR for the call, so it wins over an assignment.
      if (gitDirOption !== undefined) call.gitDir = gitDirOption;
      calls.push(call);
      continue;
    }
    if (basename(head) === 'sdlc' || words.some((word) => /(?:^|\/)bin\/cli\.js$/u.test(word))) calls.push({ tool: 'sdlc', words: words.slice(first) });
    else if (words.some((word, index) => index >= first && word.endsWith(STATE_SCRIPT))) calls.push({ tool: 'state', words: words.slice(first) });
  }
  return calls;
}

/**
 * True when the command line runs the orchestrator state script's `merge-as-is` command: a word naming the
 * script (the `STATE` form of the definitions, a plain path, or a repository's .sdlc/scripts entry script)
 * directly followed by `merge-as-is`. `sh -c` strings and `eval` are analysed too. A shell function or
 * alias that wraps the script is not recognised (the guard is a best-effort backstop).
 */
export function runsMergeAsIs(command, depth = 0) {
  return runsStateCommand(command, 'merge-as-is', depth);
}

/** True when the command line runs the state script's `escalation-decide` command (WI-0272), found as `runsMergeAsIs` finds its command. */
export function runsEscalationDecide(command) {
  return runsStateCommand(command, 'escalation-decide');
}

function runsStateCommand(command, name, depth = 0) {
  for (const words of commandSplits(command).flat()) {
    if (words.some((word, index) => basename(word) === STATE_SCRIPT && words[index + 1] === name)) return true;
    if (depth >= 3) continue;
    let first = 0;
    while (first < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[first]) || WRAPPERS.has(words[first]))) first += 1;
    const head = words[first];
    if (head === undefined) continue;
    if (SHELLS.has(basename(head))) {
      const flag = words.findIndex((word, index) => index > first && /^-[a-z]*c$/u.test(word));
      if (flag >= 0 && words[flag + 1] !== undefined && runsStateCommand(words[flag + 1], name, depth + 1)) return true;
    }
    if (head === 'eval' && runsStateCommand(words.slice(first + 1).join(' '), name, depth + 1)) return true;
  }
  return false;
}

/**
 * True while the orchestrator item state of `workItemId` records the user's approval at point `merge` (WI-0272): the
 * latest decision kept for that point is an approval, so a later rejection withdraws an earlier approval.
 */
function hasMergeEscalationApproval(commonDirectory, workItemId) {
  try {
    const state = JSON.parse(readFileSync(join(commonDirectory, 'sdlc-orchestrator', 'items', `${workItemId}.json`), 'utf8'));
    const atMerge = (Array.isArray(state?.escalationDecisions) ? state.escalationDecisions : []).filter((decision) => decision?.point === 'merge');
    return atMerge.length > 0 && atMerge[atMerge.length - 1].decision === 'approved';
  } catch {
    return false;
  }
}

/** True while the orchestrator item state of `workItemId` holds the user's recorded merge-as-is decision. */
function hasMergeAsIsDecision(commonDirectory, workItemId) {
  try {
    const state = JSON.parse(readFileSync(join(commonDirectory, 'sdlc-orchestrator', 'items', `${workItemId}.json`), 'utf8'));
    return typeof state?.mergeAsIs === 'object' && state.mergeAsIs !== null && state.mergeAsIs.workItemId === workItemId;
  } catch {
    return false;
  }
}

/**
 * True for an sdlc call whose words after the launcher are exactly the command path of `work-item new`,
 * `work-item new edit`, `work-item start` or `ref migrate-<name>` and one `--help` or `-h`: for exactly these
 * forms the CLI prints that help and runs nothing. The launcher is the word `sdlc` (by basename) or the word
 * ending in `bin/cli.js`, at the start of the call or directly after `node`. Every other form, a help option
 * the CLI does not read (after `--`, with a value, `--help=<value>`) and a form the guard cannot tell alike,
 * is not a help call.
 */
function isHelpCall(call) {
  const words = call.words;
  const cli = (word) => /(?:^|\/)bin\/cli\.js$/u.test(word ?? '');
  let launcher;
  if (basename(words[0]) === 'sdlc' || cli(words[0])) launcher = 0;
  else if (basename(words[0]) === 'node' && cli(words[1])) launcher = 1;
  else return false;
  const rest = words.slice(launcher + 1);
  const option = rest[rest.length - 1];
  if (option !== '--help' && option !== '-h') return false;
  const path = rest.slice(0, -1);
  const is = (...expected) => path.length === expected.length && expected.every((word, index) => path[index] === word);
  return is('work-item', 'new') || is('work-item', 'new', 'edit') || is('work-item', 'start') || (path.length === 2 && path[0] === 'ref' && /^migrate-.+/u.test(path[1]));
}

function sdlcAction(call) {
  if (isHelpCall(call)) return undefined;
  const index = call.words.indexOf('work-item');
  if (index >= 0 && ['new', 'start', 'update-priority', 'withdraw', 'accept', 'reject', 'reconsider', 'abandon', 'update-dependents'].includes(call.words[index + 1])) return `work-item ${call.words[index + 1]}`;
  const ref = call.words.indexOf('ref');
  if (ref >= 0 && call.words[ref + 1]?.startsWith('migrate-')) return 'ref migrate';
  const question = call.words.findIndex((word, position) => word === 'question' && QUESTION_WRITE_COMMANDS.has(call.words[position + 1]));
  if (question >= 0) return `question ${call.words[question + 1]}`;
  return undefined;
}

/** The `sdlc question` commands that write the inbox (WI-0312); `list` and `show` only read it. */
const QUESTION_WRITE_COMMANDS = new Set(['ask', 'answer', 'resolve', 'withdraw']);

/** The commands of the state script that the request acceptor runs: the main-checkout lock around a decision, and the flag. */
const REQUEST_ACCEPTOR_STATE_COMMANDS = new Set(['lock', 'unlock', 'flag', 'escalate']);

/** The command word of a state-script call (`lock`, `claim`, ...); undefined when it has none. */
function stateCommand(call) {
  const index = call.words.findIndex((word) => word.endsWith(STATE_SCRIPT));
  return index >= 0 ? call.words[index + 1] : undefined;
}

/** Whether a state-script call is one the request acceptor may run: `flag`, or `lock` and `unlock` of the main-checkout lock only. */
function isRequestAcceptorStateCall(call) {
  const command = stateCommand(call);
  if (!REQUEST_ACCEPTOR_STATE_COMMANDS.has(command)) return false;
  if (command === 'flag' || command === 'escalate') return true;
  const names = call.words.flatMap((word, index) => (word === '--name' ? [call.words[index + 1]] : word.startsWith('--name=') ? [word.slice('--name='.length)] : []));
  return names.length === 1 && names[0] === 'main-checkout';
}

/** `request approve` or `request reject` of the state script: the user's decision on a request draft. */
function isRequestDecision(call) {
  const index = call.words.findIndex((word) => word.endsWith(STATE_SCRIPT));
  return index >= 0 && call.words[index + 1] === 'request' && ['approve', 'reject'].includes(call.words[index + 2]);
}

/** `pause` or `resume` of the state script (WI-0231): the user's instruction to hold or release dispatching of a stage. */
function isPauseCommand(call) {
  const index = call.words.findIndex((word) => word.endsWith(STATE_SCRIPT));
  return index >= 0 && ['pause', 'resume'].includes(call.words[index + 1]);
}

/**
 * A new request draft: a `.md` file directly in `.claude/.scratch/sdlc-work-item-new/requires-approval/` of a
 * repository's main checkout, never of a linked worktree.
 */
function isRequestDraft(path) {
  if (!REQUEST_DRAFT_FILE.test(basename(path))) return false;
  const target = repository(path);
  return target !== undefined && !target.linkedWorktree && canonical(dirname(path)) === canonical(join(target.root, REQUEST_DRAFTS));
}

/** The sdlc home: SDLC_HOME when it is set and not empty, otherwise `<home directory>/.sdlc`, read at each call. */
function sdlcHome() {
  return configuredSdlcHome(process.env, homedir());
}

/**
 * A new local request draft: a `.md` file directly in `<sdlc home>/repositories/<name>/drafts/`, `<name>` one directory
 * of the per-user repository directories (WI-0286).
 */
function isLocalRequestDraft(path) {
  if (!REQUEST_DRAFT_FILE.test(basename(path))) return false;
  const repositories = canonical(join(sdlcHome(), 'repositories'));
  const drafts = canonical(dirname(path));
  if (!drafts.startsWith(repositories + sep)) return false;
  const [name, directory, ...rest] = drafts.slice(repositories.length + 1).split(sep);
  return name !== undefined && name.length > 0 && directory === 'drafts' && rest.length === 0;
}

/**
 * The root of the sdlc repository the user setting `sdlcSourceRepository` names for the repository of `cwd`, read through
 * the one resolution function of sdlc-configuration.mjs at the call (the committed file cannot set it): { root } or
 * { problem } (no setting, an unusable one, or a configuration that does not resolve).
 */
function sourceRepositoryRoot(cwd) {
  const target = repository(cwd);
  const resolved = resolveConfiguration({
    sdlcRoot: SDLC_ROOT, ...(target === undefined ? {} : { repository: target.root }), committed: false, sourceRepository: true,
  });
  if (!resolved.config) return { problem: resolved.problems.join('; ') };
  const path = resolved.config.sdlcSourceRepository;
  if (typeof path !== 'string') return { problem: 'sdlcSourceRepository is not set' };
  const named = existsSync(path) ? repository(path) : undefined;
  return named === undefined ? { problem: `sdlcSourceRepository names ${path}, which is not a directory of a Git repository` } : { root: named.root };
}

function isTagWrite(args) {
  if (args.length === 0) return false;
  if (args.some((arg) => TAG_READ_FLAGS.has(arg.split('=')[0]))) return false;
  return true;
}

function isBranchWrite(args) {
  return args.some((arg) => /^-[dDmMcCf]$/u.test(arg) || ['--delete', '--move', '--copy', '--force', '--set-upstream-to', '--unset-upstream', '--edit-description'].includes(arg.split('=')[0]));
}

/** Rules that hold for every agent. */
function checkUniversal(calls) {
  for (const call of calls) {
    if (call.tool !== 'git') continue;
    if (call.subcommand === 'push') return 'pushing is never allowed without the user\'s explicit approval';
    if (call.args.includes('--no-verify')) return 'bypassing Git hooks with --no-verify is never allowed';
    if (call.subcommand === 'commit' && call.args.some((arg) => /^-[a-tv-zA-Z]*n[a-zA-Z]*$/u.test(arg))) return 'bypassing Git hooks with commit -n is never allowed';
    if (call.config.some((entry) => /core\.hookspath/iu.test(entry)) || (call.subcommand === 'config' && call.args.some((arg) => /^core\.hookspath$/iu.test(arg)) && call.args.filter((arg) => !arg.startsWith('-')).length > 1)) {
      return 'redirecting core.hooksPath bypasses the Git hooks and is never allowed';
    }
    if (call.subcommand === 'stash' && call.args[0] !== 'list') return 'the stash is shared between worktrees and sessions; do not use it';
    if (call.subcommand === 'tag' && isTagWrite(call.args)) return 'creating, moving or deleting tags is never allowed without the user\'s explicit approval';
    if (call.subcommand === 'rebase') {
      if (call.args.some((arg) => arg === '--autostash' || arg.startsWith('--autostash='))) return 'git rebase --autostash uses the stash, which is shared between worktrees and sessions; commit first, then rebase';
      if (call.args.some((arg) => arg === '--interactive' || arg === '-i')) return 'interactive rebase is not available to agents; rebase onto the primary branch without -i';
      if (call.args.some((arg) => arg === '--exec' || arg.startsWith('--exec=') || arg === '-x')) return 'git rebase --exec runs arbitrary commands between commits; rebase without it and run the gates afterwards';
    }
  }
  return undefined;
}

/** Whether `git config <args>` writes the configuration of the repository it runs in. */
function isConfigWrite(args, quotedRedirections) {
  const subcommand = CONFIG_READ_SUBCOMMANDS.has(args[0]) || CONFIG_WRITE_SUBCOMMANDS.has(args[0]) ? args[0] : undefined;
  const options = [];
  const positionals = [];
  for (let index = subcommand === undefined ? 0 : 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    // simpleCommands keeps redirections as words: `2>/dev/null`, `>&2`, or an operator and its target. A word whose
    // leading `<` or `>` was quoted (`">x"`, `'<'x`, `\>x`) is an ordinary argument, never a redirection.
    const skipped = redirectionTargets(args, index, quotedRedirections);
    if (skipped !== undefined) {
      index += skipped;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      const name = arg.split('=')[0];
      options.push(name);
      if (CONFIG_OPTIONS_WITH_VALUE.has(name) && !arg.includes('=')) index += 1;
    } else {
      positionals.push(arg);
    }
  }
  if (options.some((name) => CONFIG_ELSEWHERE.has(name))) return false;
  if (subcommand !== undefined) return CONFIG_WRITE_SUBCOMMANDS.has(subcommand);
  if (options.some((name) => CONFIG_WRITE_ACTIONS.has(name))) return true;
  if (options.some((name) => CONFIG_READ_ACTIONS.has(name))) return false;
  // Legacy form: `git config <name>` reads, `git config <name> <value> [<value-pattern>]` writes.
  return positionals.length >= 2;
}

/** Whether `git remote <args>` changes a remote, which lives in the repository's configuration. */
function isRemoteWrite(args) {
  return REMOTE_WRITE_SUBCOMMANDS.has(args.find((arg) => !arg.startsWith('-')));
}

/**
 * The Git common directory of the repository Git would use from `directory`, or with `gitDir` as its
 * Git directory; undefined when there is none. A `gitDir` the guard cannot evaluate is ignored, so the
 * repository is resolved from the directory, as for an unresolvable `-C`.
 */
function commonDirectory(directory, gitDir) {
  const options = gitDir !== undefined && !unresolvable(gitDir) ? ['--git-dir', resolveDirectory(gitDir, directory)] : [];
  const output = git(existingDirectory(directory), [...options, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  return output === undefined || output === '' ? undefined : canonical(output);
}

/**
 * The repository of the hook's working directory is shared: its main checkout and every linked worktree
 * have one Git common directory and one configuration file. Block a `git config` or `git remote` write
 * whose repository has that common directory, from wherever inside it the call runs.
 */
function checkSharedConfig(calls, cwd) {
  let shared;
  for (const call of calls) {
    if (call.tool !== 'git') continue;
    if (!(call.subcommand === 'config' && isConfigWrite(call.args, call.quotedRedirections)) && !(call.subcommand === 'remote' && isRemoteWrite(call.args))) continue;
    shared ??= commonDirectory(cwd) ?? null;
    if (shared === null) return undefined;
    if (commonDirectory(call.configDirectory, call.gitDir) === shared) return SHARED_CONFIG_REASON;
  }
  return undefined;
}

/** Every argument before `--`, without the redirection words simpleCommands keeps (`2>/dev/null`, `> out`). */
function optionsAndOperands(args, quotedRedirections) {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') break;
    const skipped = redirectionTargets(args, index, quotedRedirections);
    if (skipped !== undefined) {
      index += skipped;
      continue;
    }
    result.push(arg);
  }
  return result;
}

/** Git in the repository a call changes: from its directory, with its `--git-dir` or `GIT_DIR` when the guard can evaluate it. */
function gitOfCall(call, args) {
  const options = call.gitDir !== undefined && !unresolvable(call.gitDir) ? ['--git-dir', resolveDirectory(call.gitDir, call.configDirectory)] : [];
  return git(existingDirectory(call.configDirectory), [...options, ...args]);
}

/**
 * Whether moving `branch` of the call's repository to `target` keeps its current tip: the tip is an ancestor
 * of the target. A branch that does not exist has no tip to lose. A target the guard cannot resolve to a
 * commit before the command runs does not: a shell expansion, or a word the command splitter cut short at
 * `{` (`@{1}` and `@{u}` arrive as `@`, which Git would read as HEAD; `X^{/text}` arrives as `X^`).
 */
function keepsTip(call, branch, target) {
  const tip = gitOfCall(call, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (tip === undefined || tip === '') return true;
  if (unresolvable(target) || target.endsWith('@') || target.endsWith('^')) return false;
  const commit = gitOfCall(call, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${target}^{commit}`]);
  if (commit === undefined || commit === '') return false;
  return gitOfCall(call, ['merge-base', '--is-ancestor', tip, commit]) === '';
}

/**
 * What a Git call would do to a branch, parsed from its arguments without running Git: { amend: true } for
 * `commit --amend`; { ref, dereference, remove, target } for `update-ref`; { branch, remove, target } for
 * `branch -f` and `branch -D`; { reset: true, target, operand } for `reset` without paths, `operand` being true
 * for a single operand given without `--`, which Git may read as a path. Undefined for anything else.
 */
function branchMove(call) {
  const args = optionsAndOperands(call.args, call.quotedRedirections);
  const operands = (valued) => {
    const result = [];
    for (let index = 0; index < args.length; index += 1) {
      if (valued.includes(args[index])) index += 1;
      else if (!args[index].startsWith('-')) result.push(args[index]);
    }
    return result;
  };
  if (call.subcommand === 'commit') return args.some((arg) => AMEND.test(arg)) ? { amend: true } : undefined;
  if (call.subcommand === 'update-ref') {
    if (args.includes('--stdin')) return undefined;
    const [ref, target] = operands(['-m']);
    if (ref === undefined) return undefined;
    return { ref, dereference: !args.includes('--no-deref'), remove: args.includes('-d'), target };
  }
  if (call.subcommand === 'branch') {
    const flags = args.filter((arg) => arg.startsWith('-'));
    if (flags.some((flag) => ['-r', '--remotes', '-a', '--all'].includes(flag))) return undefined;
    const short = flags.filter((flag) => /^-[a-zA-Z]+$/u.test(flag)).join('');
    const force = short.includes('f') || flags.includes('--force');
    const remove = short.includes('D') || ((short.includes('d') || flags.includes('--delete')) && force);
    if (!remove && (!force || /[mMcC]/u.test(short))) return undefined;
    const [branch, target] = operands(['-u', '--set-upstream-to', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format']);
    if (remove) {
      const primary = operands([]).find((name) => PRIMARY_BRANCHES.has(name));
      return primary === undefined ? undefined : { branch: primary, remove: true };
    }
    return PRIMARY_BRANCHES.has(branch) ? { branch, remove: false, target: target ?? 'HEAD' } : undefined;
  }
  if (call.subcommand === 'reset') {
    // Arguments after `--`, more than one operand, and the patch and pathspec-file forms name paths: HEAD stays.
    const separator = call.args.indexOf('--');
    if (separator >= 0 && separator < call.args.length - 1) return undefined;
    if (args.some((arg) => arg === '-p' || arg === '--patch' || arg.startsWith('--pathspec-from-file'))) return undefined;
    const targets = operands([]);
    // A single operand given without `--` is a revision or, when it is no commit, a path (readsAsPath).
    return targets.length > 1 ? undefined : { reset: true, target: targets[0] ?? 'HEAD', operand: targets.length === 1 && separator < 0 };
  }
  return undefined;
}

/**
 * Whether Git would read the single `git reset` operand `target`, given without `--`, as a path and so leave
 * the branch where it is: it is not a word with a shell expansion or a word the command splitter cut short
 * (see keepsTip), it does not resolve to a commit, and it names an existing path relative to the directory
 * Git runs in for the call (its directory after `cd` and `-C`). Anything else is judged as a revision.
 */
function readsAsPath(call, target) {
  if (unresolvable(target) || target.endsWith('@') || target.endsWith('^')) return false;
  const commit = gitOfCall(call, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${target}^{commit}`]);
  if (commit !== undefined && commit !== '') return false;
  return existsSync(resolve(existingDirectory(call.configDirectory), target));
}

/** The primary branch checked out in the call's repository, or undefined. */
function checkedOutPrimary(call) {
  const branch = gitOfCall(call, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return PRIMARY_BRANCHES.has(branch) ? branch : undefined;
}

/** The primary branch a parsed move would leave without the commit it points to, or undefined. */
function replacedPrimaryBranch(call, move) {
  if (move.amend) return checkedOutPrimary(call);
  if (move.reset) {
    const branch = checkedOutPrimary(call);
    if (branch === undefined || keepsTip(call, branch, move.target)) return undefined;
    return move.operand && readsAsPath(call, move.target) ? undefined : branch;
  }
  let branch = move.branch;
  if (move.ref !== undefined) {
    if (move.ref.startsWith('refs/heads/') && PRIMARY_BRANCHES.has(move.ref.slice('refs/heads/'.length))) branch = move.ref.slice('refs/heads/'.length);
    else if (move.ref === 'HEAD' && move.dereference) branch = checkedOutPrimary(call);
    if (branch === undefined) return undefined;
    if (!move.remove && move.target === undefined) return undefined;
  }
  return move.remove || !keepsTip(call, branch, move.target) ? branch : undefined;
}

/**
 * Commits on a primary branch of the shared repository (the repository of the hook's working directory,
 * identified by its Git common directory) are never amended or replaced, whatever the role: other branches
 * are rebased onto them, and the sdlc CLI commits to the branch at any time. Block `git commit --amend` on a
 * checked-out primary branch; `git update-ref`, `git branch -f` and `git reset` that move a primary branch to
 * a commit that does not have its current tip among its ancestors; and `git update-ref -d` and
 * `git branch -D` of a primary branch. A `git reset` with one operand and no `--` that Git reads as a path (it is
 * no commit and names an existing path in the call's directory, see readsAsPath) leaves the branch where it is
 * and is allowed. The repository a call changes is resolved as for configuration
 * writes, so a repository with its own Git common directory, such as one an agent created for itself, is
 * not checked.
 */
function checkPrimaryReplacement(calls, cwd) {
  let shared;
  for (const call of calls) {
    if (call.tool !== 'git') continue;
    const move = branchMove(call);
    if (move === undefined) continue;
    shared ??= commonDirectory(cwd) ?? null;
    if (shared === null) return undefined;
    if (commonDirectory(call.configDirectory, call.gitDir) !== shared) continue;
    const branch = replacedPrimaryBranch(call, move);
    if (branch !== undefined) {
      return `a commit on ${branch} is never amended or replaced, and ${branch} is never deleted: other branches are rebased onto its commits and sdlc commits to it at any time. ${branch} only moves forward (the integrator's git merge --no-ff under the integrator lock); amend, reset or update-ref only your own branch`;
    }
  }
  return undefined;
}

function isReadOnlyViolation(call) {
  if (call.tool === 'sdlc') return sdlcAction(call) !== undefined;
  if (MUTATING_SUBCOMMANDS.has(call.subcommand)) return true;
  if (call.subcommand === 'worktree') return ['add', 'remove', 'prune', 'move', 'repair', 'lock', 'unlock'].includes(call.args[0]);
  if (call.subcommand === 'branch') return isBranchWrite(call.args);
  if (call.subcommand === 'notes') return call.args.length > 0 && !['list', 'show'].includes(call.args[0]);
  return false;
}

/** The roles whose own test runs go through `gate-run` (WI-0327). */
const GATE_RUN_ROLES = new Set(['implementer', 'reviewer', 'integrator']);

/** The programs that start the command named after their own options, each with the options that take the next word. */
const COMMAND_PREFIXES = new Map([
  ['env', ['-u', '--unset', '-C', '--chdir']],
  ['time', ['-o', '--output', '-f', '--format']],
  ['timeout', ['-s', '--signal', '-k', '--kill-after']],
  ['nice', ['-n', '--adjustment']],
  ['nohup', []],
  ['command', []],
  ['exec', ['-a']],
]);

/** The options of `yarn` and `npx` that take the next word, so that it is not read as what they run. */
const LAUNCHER_VALUE_OPTIONS = new Map([
  ['yarn', ['--cwd', '--cache-folder', '--modules-folder', '--mutex', '--network-timeout', '--registry', '--use-yarnrc']],
  ['npx', ['-c', '--call', '-p', '--package', '-w', '--workspace', '--prefix', '--cache', '--registry']],
]);

/**
 * The words of a simple command from the program it starts: its redirections, leading assignments, shell keywords and
 * COMMAND_PREFIXES with their options left out. Empty when it starts no program (`command -v` only looks a name up).
 */
function programWords(command) {
  const words = [];
  for (let index = 0; index < command.length; index += 1) {
    const skipped = redirectionTargets(command, index, command.quotedRedirections);
    if (skipped !== undefined) {
      index += skipped;
      continue;
    }
    // A backslash at the end of a line leaves its newline in the word it touches, or as a word of its own.
    const word = command[index].replace(/^\n+|\n+$/gu, '');
    if (word !== '') words.push(word);
  }
  let index = 0;
  while (index < words.length) {
    if (ASSIGNMENT.test(words[index]) || LEADING_RESERVED_WORDS.has(words[index])) {
      index += 1;
      continue;
    }
    const prefix = basename(words[index]);
    const valued = COMMAND_PREFIXES.get(prefix);
    if (valued === undefined) break;
    for (index += 1; index < words.length && words[index].startsWith('-'); index += 1) {
      if (prefix === 'command' && /^-p?[vV]/u.test(words[index])) return [];
      if (valued.includes(words[index])) index += 1;
    }
    // `timeout` takes its duration before the command.
    if (prefix === 'timeout') index += 1;
  }
  return words.slice(index);
}

/** What `yarn` or `npx` (`launcher`) runs: its arguments from the first word after its options and `run` or `exec`. */
function launched(launcher, args) {
  let index = 0;
  let verb = false;
  for (; index < args.length; index += 1) {
    if (LAUNCHER_VALUE_OPTIONS.get(launcher).includes(args[index])) index += 1;
    else if (!verb && (args[index] === 'run' || args[index] === 'exec')) verb = true;
    else if (!args[index].startsWith('-')) break;
  }
  return args.slice(index);
}

/** The words of a started program as `yarn` and `npx` mean them, without their options and `run` or `exec`. */
function withoutLauncherOptions(words) {
  const launcher = basename(words[0]);
  return LAUNCHER_VALUE_OPTIONS.has(launcher) ? [words[0], ...launched(launcher, words.slice(1))] : words;
}

/** Whether `words` begin with the words of `gate`; a program the gate names bare also matches when started by a path. */
function beginsWith(words, gate) {
  return words.length >= gate.length
    && gate.every((word, index) => words[index] === word || (index === 0 && !word.includes('/') && basename(words[0]) === word));
}

/**
 * The test of one started program against the `gates` and `testRunners` in force for the repository of `cwd`: the
 * configuration `config` of the state script prints (the recorded effective configuration over the shipped defaults).
 * Undefined outside a repository and when neither key names anything.
 */
function testRunMatcher(cwd) {
  const common = commonDirectory(cwd);
  if (common === undefined) return undefined;
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(join(common, 'sdlc-orchestrator', 'config.json'), 'utf8'));
  } catch {
    recorded = undefined;
  }
  const config = mergeConfigurations(loadDefaults(SDLC_ROOT), recorded);
  const strings = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []);
  const runners = new Set(strings(config.testRunners));
  // A gate that splits into more than one simple command contributes no prefix.
  const gates = strings(config.gates).map((gate) => scan(gate, true, false, true, true)).filter((commands) => commands.length === 1)
    .map(([command]) => programWords(command)).filter((words) => words.length > 0);
  if (runners.size === 0 && gates.length === 0) return undefined;
  return (words) => {
    const [program, ...args] = words;
    const launcher = basename(program);
    if (runners.has(launcher)) return true;
    // A package run by name may carry a version, as in `npx vitest@2`.
    if (LAUNCHER_VALUE_OPTIONS.has(launcher) && runners.has(basename(launched(launcher, args)[0] ?? '').replace(/(?<=.)@.*$/u, ''))) return true;
    return gates.some((gate) => beginsWith(words, gate) || beginsWith(withoutLauncherOptions(words), withoutLauncherOptions(gate)));
  };
}

/**
 * The inner command lines of the outermost command substitutions of a command line, in double quotes or not: the split
 * into simple commands keeps one in double quotes inside a word. With `every`, for text whose quotes the shell does not
 * read (the body of an unquoted heredoc), every unescaped substitution.
 */
function substitutedCommands(command, every = false) {
  const found = [];
  let quoted = false;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (character === '\\') {
      index += 1;
    } else if (character === '`' || (character === '$' && command[index + 1] === '(')) {
      const start = character === '`' ? index : index + 1;
      const end = substitutionEnd(command, start);
      found.push(command.slice(start + 1, end));
      index = end;
    } else if (every) {
      continue;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && character === '\'') {
      const end = command.indexOf('\'', index + 1);
      if (end >= 0) index = end;
    } else if (!quoted && character === '#' && (index === 0 || /[\s;&|()<>]/u.test(command[index - 1]))) {
      const end = command.indexOf('\n', index);
      index = end < 0 ? command.length : end;
    }
  }
  return found;
}

/**
 * A command line parted at its heredocs: `text`, the line without their bodies (each terminator line stays), and
 * `bodies`, each with where it begins (`start`), its `text` and whether its delimiter is `quoted`. Quotes, comments,
 * `${...}` expansions, substitutions and arithmetic are followed as the shell reads them, so a `<<` that is quoted,
 * commented out or a shift opens no heredoc. Undefined when a heredoc cannot be followed: its delimiter is not a plain
 * name, its terminator line is missing, a body line starts with the delimiter without being it, or a line of an
 * unquoted body ends in a backslash.
 */
function heredocParts(command) {
  const bodies = [];
  const pending = [];
  let text = '';
  let copied = 0;
  // 'command' is the command line, a `$(` or a subshell, 'double' a double-quoted string, 'backquote' a backquoted command.
  const contexts = ['command'];
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    const context = contexts.at(-1);
    if (character === '\\') {
      index += 1;
      continue;
    }
    // `$((...))` and `((...))` on one line are arithmetic, where `<<` is a shift.
    const arithmetic = command.startsWith('$((', index) ? index + 1 : context !== 'double' && command.startsWith('((', index) ? index : -1;
    if (arithmetic !== -1) {
      const end = substitutionEnd(command, arithmetic);
      if (command[end - 1] === ')' && !command.slice(index, end).includes('\n')) {
        index = end;
        continue;
      }
    }
    if (character === '`') {
      if (context === 'backquote') contexts.pop();
      else contexts.push('backquote');
    } else if (character === '$' && command[index + 1] === '(') {
      contexts.push('command');
      index += 1;
    } else if (context === 'double') {
      if (character === '"') contexts.pop();
    } else if (character === '"') {
      contexts.push('double');
    } else if (character === '\'' || (character === '$' && command[index + 1] === '\'')) {
      // Inside `$'...'` a backslash escapes the next character.
      const ansiC = character === '$';
      let end = index + (ansiC ? 2 : 1);
      while (end < command.length && command[end] !== '\'') end += ansiC && command[end] === '\\' ? 2 : 1;
      index = end;
    } else if (character === '$' && plainExpansionEnd(command, index) !== -1) {
      index = plainExpansionEnd(command, index);
    } else if (character === '#' && (index === 0 || /[\s;&|()<>]/u.test(command[index - 1]))) {
      const lineEnd = command.indexOf('\n', index);
      index = (lineEnd < 0 ? command.length : lineEnd) - 1;
    } else if (character === '(') {
      contexts.push('command');
    } else if (character === ')') {
      if (contexts.length > 1 && context === 'command') contexts.pop();
    } else if (command.startsWith('<<<', index)) {
      index += 2;
    } else if (command.startsWith('<<', index)) {
      const [operator, dash, word] = /^<<(-?)[ \t]*([^\s;|&<>()`]*)/u.exec(command.slice(index));
      if (!HEREDOC_DELIMITER.test(word)) return undefined;
      const delimiter = word.replace(/^['"\\]|['"]$/gu, '');
      pending.push({ delimiter, quoted: delimiter !== word, stripTabs: dash === '-' });
      index += operator.length - 1;
    } else if (character === '\n' && pending.length > 0) {
      let position = index + 1;
      for (const { delimiter, quoted, stripTabs } of pending.splice(0)) {
        const start = position;
        for (;;) {
          if (position >= command.length) return undefined;
          const lineEnd = command.indexOf('\n', position);
          const next = lineEnd < 0 ? command.length : lineEnd;
          const line = command.slice(position, next);
          if ((stripTabs ? line.replace(/^\t+/u, '') : line) === delimiter) {
            bodies.push({ start, text: command.slice(start, position), quoted });
            text += command.slice(copied, start);
            copied = position;
            position = next + 1;
            break;
          }
          // Where bash may end the body on another line (as in `EOF)` inside a substitution), as `scanHeredocs` reads it.
          if ((!quoted && line.endsWith('\\')) || line.trim().startsWith(delimiter)) return undefined;
          position = next + 1;
        }
      }
      index = position - 1;
    }
  }
  return { text: text + command.slice(copied), bodies };
}

/**
 * Whether a command line starts a program that `matches`: in one of its simple commands, in the string a shell, `eval`
 * or `npx -c` runs, in a command substitution, or in a heredoc body that is not data (`data` holds where the data
 * bodies begin). The command line outside its heredoc bodies is read by its own quotes and comments. Each body that is
 * not data is read as a command line of its own, as a shell would run it, and the substitutions of an unquoted one run
 * whatever its quotes. A line whose heredocs `heredocParts` cannot follow is read whole, with and without the comment
 * rule, with every substitution.
 */
function startsTestRun(command, matches, depth = 0, data = new Set()) {
  const parts = heredocParts(command);
  const text = parts?.text ?? command;
  const commands = (parts === undefined ? [true, false] : [true]).flatMap((comments) => scan(text, true, false, comments, true));
  for (const words of commands.map(programWords)) {
    if (words.length === 0) continue;
    if (matches(words)) return true;
    if (depth >= 3) continue;
    const [program, ...args] = words;
    const name = basename(program);
    let script;
    if (SHELLS.has(name) || name === 'npx') {
      const flag = args.findIndex((word) => (name === 'npx' ? word === '-c' || word === '--call' : /^-[a-z]*c$/u.test(word)));
      script = flag < 0 ? undefined : args[flag + 1];
    } else if (name === 'eval') {
      script = args.join(' ');
    }
    if (script !== undefined && startsTestRun(script, matches, depth + 1)) return true;
  }
  if (depth >= 3) return false;
  const runs = (inner) => startsTestRun(inner, matches, depth + 1);
  if (substitutedCommands(text, parts === undefined).some(runs)) return true;
  return (parts?.bodies ?? []).some((body) => !data.has(body.start)
    && (runs(body.text) || (!body.quoted && substitutedCommands(body.text, true).some(runs))));
}

/** Why a command line of one of the GATE_RUN_ROLES starts a test run outside `gate-run`, or undefined (WI-0327). */
function checkTestRuns(role, command, cwd, data) {
  if (!GATE_RUN_ROLES.has(role)) return undefined;
  const matches = testRunMatcher(cwd);
  if (matches === undefined || !startsTestRun(command, matches, 0, data)) return undefined;
  return `a test runner or gate command is never started directly: every test run goes through STATE gate-run, which keeps the test runs at once within gateConcurrency. Run it as STATE gate-run --work-item <ID> --agent <role> --command "<command>", with your agent name sdlc-${role} as <role>`;
}

function checkBash(role, command, cwd) {
  const { command: analysed, writes, data } = withoutDataHeredocs(command, cwd);
  const calls = toolCalls(analysed, cwd);
  const universal = checkUniversal(calls) ?? checkPrimaryReplacement(calls, cwd);
  if (universal) return universal;
  if (role !== 'dispatcher' && runsMergeAsIs(analysed)) {
    return 'only the dispatcher runs merge-as-is, and only to carry out an answer the user gave; no agent records a user decision on its own judgment';
  }
  if (role !== 'dispatcher' && runsEscalationDecide(command)) {
    return 'only the dispatcher runs escalation-decide, and only to carry out the user\'s answer on an escalated work item; no agent records a user decision on its own judgment';
  }
  for (const call of calls) {
    const subcommand = call.subcommand;
    // The inbox write commands (WI-0312): every role may ask, resolve and withdraw, so no rule that keeps a role from
    // changing repository state applies to them; only the dispatcher answers. Only this call is exempt, never the others of the line.
    const action = call.tool === 'sdlc' ? sdlcAction(call) : undefined;
    if (action?.startsWith('question ')) {
      if (action === 'question answer' && role !== 'dispatcher') {
        return 'only the dispatcher runs sdlc question answer, and only to record an answer the user gave; agents ask, resolve and withdraw questions';
      }
      continue;
    }
    if (call.tool === 'sdlc' && sdlcAction(call) === 'work-item new') {
      return 'no agent files work-item requests: write the request as a draft with the Write tool into the draft directory that `filing-target` of the state script prints (requires-approval/ of the sdlc main checkout, or the local drafts/ directory of the sdlc home); the request filer files the drafts the user approves';
    }
    if (call.tool === 'state') {
      if (role !== 'dispatcher' && isRequestDecision(call)) return 'only the dispatcher approves or rejects request drafts, and only on the user\'s answer';
      if (role !== 'dispatcher' && isPauseCommand(call)) return 'only the dispatcher pauses or resumes dispatching, and only on the user\'s instruction';
      if (role === 'request-acceptor' && !isRequestAcceptorStateCall(call)) {
        return `the request acceptor runs only the ${[...REQUEST_ACCEPTOR_STATE_COMMANDS].join(', ')} commands of the state script, and lock and unlock only for --name main-checkout: it takes the main-checkout lock around a decision, releases it, flags an undecided request, and escalates one that touches an escalation area (escalate)`;
      }
      continue;
    }
    // Under the orchestrator only the request acceptor records an acceptance decision; the owner runs the two commands by hand.
    if (call.tool === 'sdlc' && role !== 'request-acceptor' && ['work-item accept', 'work-item reject'].includes(sdlcAction(call) ?? '')) {
      return 'only the request acceptor records acceptance decisions under the orchestrator (sdlc work-item accept and reject); the owner runs them by hand';
    }
    // It changes nothing but the request, through the two decision commands: no Git change, no other sdlc command that changes state.
    if (role === 'request-acceptor' && isReadOnlyViolation(call) && !(call.tool === 'sdlc' && ['work-item accept', 'work-item reject'].includes(sdlcAction(call) ?? ''))) {
      return 'the request acceptor changes repository state only with sdlc work-item accept and reject, under the main-checkout lock; it changes no file and runs no other command that changes state';
    }
    if (role === 'read-only' && isReadOnlyViolation(call)) return 'this agent is read-only and may not change repository state';
    if (role === 'strategy-reviewer' && isReadOnlyViolation(call)) {
      // The one change it makes: committing its findings record on the planning branch.
      const target = call.tool === 'git' && (subcommand === 'add' || subcommand === 'commit') ? repository(call.directory) : undefined;
      if (!target || !target.linkedWorktree || !PLANNING_BRANCH.test(target.branch)) {
        return 'the strategy reviewer changes nothing except committing its findings record in the planning worktree';
      }
    }
    if (role === 'dispatcher' && isReadOnlyViolation(call)) return 'the dispatcher starts agents; it never changes repository state itself';
    // It changes no repository: its remedies are request drafts, which only the Write tool creates.
    if (role === 'stability-improver' && isReadOnlyViolation(call)) {
      return 'the stability improver changes no repository; it queues each remedy as a request draft in the draft directory that `filing-target` of the state script prints';
    }
    if (role === 'scope-request-reviewer' && isReadOnlyViolation(call)) {
      // The one change it makes: committing the widened ownedPaths in the work item's task records, on
      // the work item's context branch. It never starts, merges, resets or switches anything.
      const target = call.tool === 'git' && (subcommand === 'add' || subcommand === 'commit') ? repository(call.directory) : undefined;
      if (!target || !target.linkedWorktree || PLANNING_BRANCH.test(target.branch) || !CONTEXT_BRANCH.test(target.branch)) {
        return 'the scope-request reviewer changes nothing except committing task records in the work item\'s worktree, on its context branch';
      }
    }
    if (call.tool === 'sdlc') {
      if ((role === 'planner' || role === 'steward') && sdlcAction(call) === 'work-item start') return `the ${role} never starts a work item`;
      continue;
    }
    if (role === 'planner') {
      if (subcommand === 'switch' || subcommand === 'checkout') return 'the planner never switches branches; it works in its planning worktree';
      if (subcommand === 'rebase' || subcommand === 'cherry-pick') return 'the planner never rebases or cherry-picks; bring a planning branch up to date with git merge <primary>';
      if (subcommand === 'worktree' && call.args[0] === 'add' && !call.args.some((arg) => PLANNING_BRANCH.test(arg))) {
        return 'the planner creates only its planning worktree, on a branch named <ID>-planning';
      }
      if (subcommand === 'commit' || subcommand === 'merge' || subcommand === 'reset') {
        const target = repository(call.directory);
        if (!target || !target.linkedWorktree || !PLANNING_BRANCH.test(target.branch)) {
          return `the planner runs git ${subcommand} only in its planning worktree, on its <ID>-planning branch; the integrator merges planning into the primary branch`;
        }
      }
    }
    if (role === 'reviewer' && HISTORY_JOINS.has(subcommand)) return 'the reviewer reviews the branch as it is; it never merges, rebases, or cherry-picks';
    if (role === 'implementer' && HISTORY_JOINS.has(subcommand)) {
      const target = repository(call.directory);
      if (target && PRIMARY_BRANCHES.has(target.branch)) return `only the integrator merges into ${target.branch}`;
    }
    if (role === 'integrator' && (HISTORY_JOINS.has(subcommand) || subcommand === 'commit')) {
      const target = repository(call.directory);
      if (target && PRIMARY_BRANCHES.has(target.branch) && !existsSync(join(target.commonDirectory, integratorLockName(target)))) {
        return `take the integrator lock before changing ${target.branch}`;
      }
    }
    // The rebaser (WI-0275) resolves the conflicts of a rebase of one context branch and nothing else: it rebases, stages the
    // files it resolved and restores the old tip, in the work item's linked worktree on its context branch. Every other
    // change of repository state is blocked, and so is every one of these on the primary branch's checkout.
    if (role === 'rebaser' && isReadOnlyViolation(call)) {
      const rebasing = call.tool === 'git' && (subcommand === 'rebase' || subcommand === 'add' || (subcommand === 'reset' && call.args.includes('--hard')));
      const target = rebasing ? repository(call.directory) : undefined;
      if (!target || !target.linkedWorktree || PLANNING_BRANCH.test(target.branch) || !CONTEXT_BRANCH.test(target.branch)) {
        return 'the rebaser changes nothing except rebasing, staging resolved files and restoring the old tip with reset --hard, in the work item\'s worktree, on its context branch';
      }
    }
    if (role === 'steward' && (subcommand === 'switch' || subcommand === 'checkout' || HISTORY_JOINS.has(subcommand))) {
      return 'the steward never switches branches, merges, or rebases';
    }
  }
  // Checked after the rules above, so every block of those rules keeps its own reason.
  const shared = checkSharedConfig(calls, cwd);
  if (shared) return shared;
  // A data heredoc's body is not analysed, but the file it is written to is decided like a Write call.
  for (const write of writes) {
    const reason = checkWrite(role, 'Write', write.path, write.directory);
    if (reason) return reason;
  }
  // Checked last, so every block of the rules above keeps its own reason.
  return checkTestRuns(role, command, cwd, data);
}

function checkWrite(role, tool, filePath, cwd) {
  const path = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  // Every role may queue a new request with the Write tool, in a main checkout or in the local draft directory of the
  // sdlc home; Edit and NotebookEdit keep the role's rules.
  if (tool === 'Write' && (isRequestDraft(path) || isLocalRequestDraft(path))) return undefined;
  // Nothing else under the sdlc home (its configuration, bundles, steward state and lock) is written by an agent.
  if (isInside(path, sdlcHome())) return `no agent writes under the sdlc home ${sdlcHome()} except a new request draft <key>.md, with the Write tool, directly in repositories/<name>/drafts/`;
  if (role === 'read-only') return 'this agent is read-only and may not write files';
  if (role === 'dispatcher') return 'the dispatcher never writes files';
  if (role === 'request-acceptor') return 'the request acceptor changes no file; it records a decision with sdlc work-item accept or reject, and queues a request only as a new draft, with the Write tool, in the draft directory that `filing-target` of the state script prints';
  if (role === 'stability-improver') return 'the stability improver writes only new request drafts, with the Write tool, into the draft directory that `filing-target` of the state script prints (requires-approval/ of a main checkout, or drafts/ of the sdlc home)';
  const target = repository(path);
  // Scratch files are allowed in the temporary directory, but a repository or worktree that
  // happens to live there is still governed by its role's rules.
  if (!target && isTemporary(path)) return undefined;

  if (role === 'steward') {
    const source = sourceRepositoryRoot(cwd);
    if (source.root === undefined) {
      return `the steward runs in proposal-only mode: without a usable sdlcSourceRepository setting (${source.problem}) it edits no agent definition, hook or script and writes only new request drafts, with the Write tool, into the draft directory that \`filing-target\` of the state script prints`;
    }
    if (STEWARD_PATHS.some((owned) => isInside(path, join(source.root, owned)))) return undefined;
    return `the steward writes only under ${STEWARD_PATHS.join(', ')} in ${source.root}, the repository sdlcSourceRepository names`;
  }
  if (!target) return 'writes outside a Git repository are limited to the temporary directory';
  if (isInside(path, target.commonDirectory)) return 'never write inside the Git directory; change orchestrator state with sdlc-orchestrator-state.mjs';
  if (!target.linkedWorktree) return `the ${role} writes only inside a linked worktree, never the main checkout`;
  // Every worktree agent may write its scratch files under .claude/.scratch/<ID>/ of the work item whose
  // worktree this is. Git ignores the directory, and it is removed with the worktree.
  const scratchId = PLANNING_BRANCH.exec(target.branch)?.[1] ?? CONTEXT_BRANCH.exec(target.branch)?.[1];
  if (scratchId && isInside(path, join(target.root, SCRATCH, scratchId))) return undefined;
  if (isInside(path, join(target.root, SCRATCH))) return `write scratch files only under ${SCRATCH}/${scratchId ?? '<ID>'}/, the directory of this worktree's work item`;

  if (role === 'planner' || role === 'strategy-reviewer') {
    const id = PLANNING_BRANCH.exec(target.branch)?.[1];
    if (!id) return `the ${role} writes only in a planning worktree, on a branch named <ID>-planning`;
    const reviews = join(target.root, WORK_ITEMS, id, STRATEGY_REVIEWS);
    if (role === 'strategy-reviewer') return isInside(path, reviews) ? undefined : `the strategy reviewer writes only its findings record under ${WORK_ITEMS}/${id}/${STRATEGY_REVIEWS}/`;
    if (isInside(path, reviews)) return 'strategy-review findings belong to the strategy reviewer; the planner never edits them';
    return isInside(path, join(target.root, WORK_ITEMS, id)) ? undefined : `the planner writes only under ${WORK_ITEMS}/${id}/`;
  }
  const id = PLANNING_BRANCH.test(target.branch) ? undefined : CONTEXT_BRANCH.exec(target.branch)?.[1];
  if (role === 'implementer') {
    return id ? undefined : 'the implementer writes only in a work item\'s worktree, on its context branch';
  }
  if (role === 'scope-request-reviewer') {
    if (!id) return 'the scope-request reviewer writes only in a work item\'s worktree, on its context branch';
    return isInside(path, join(target.root, WORK_ITEMS, id, STEPS)) ? undefined : `the scope-request reviewer writes only task records under ${WORK_ITEMS}/${id}/${STEPS}/; ownedPaths live there`;
  }
  if (role === 'reviewer') {
    if (!id) return 'the reviewer writes only in a work item\'s worktree, on its context branch';
    return isInside(path, join(target.root, WORK_ITEMS, id)) ? undefined : `the reviewer writes only task records and work-item.json under ${WORK_ITEMS}/${id}/; defects are findings, not fixes`;
  }
  if (role === 'rebaser') {
    // Only a file with an unresolved conflict of the rebase in the work item's worktree.
    if (!id) return 'the rebaser writes only in a work item\'s worktree, on its context branch';
    const unmerged = (git(target.root, ['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean);
    return unmerged.some((file) => canonical(join(target.root, file)) === canonical(path)) ? undefined : 'the rebaser edits only files with unresolved rebase conflicts';
  }
  if (role === 'integrator') {
    // The one record the integrator writes: the work item's work-item.json in its own context worktree, to set its
    // status to complete while the user's merge-as-is decision is recorded for it, or to add the user's approval at
    // point `merge` to its `escalations` list (WI-0272) while that approval is recorded for it.
    if (id && canonical(path) === canonical(join(target.root, WORK_ITEMS, id, 'work-item.json'))
      && (hasMergeAsIsDecision(target.commonDirectory, id) || hasMergeEscalationApproval(target.commonDirectory, id))) return undefined;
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
    if (input?.tool_name !== 'Bash' || typeof toolInput.command !== 'string') return undefined;
    const calls = toolCalls(withoutDataHeredocs(toolInput.command, cwd).command, cwd);
    return checkUniversal(calls) ?? checkPrimaryReplacement(calls, cwd) ?? checkSharedConfig(calls, cwd);
  }
  if (input?.tool_name === 'Bash') return typeof toolInput.command === 'string' ? checkBash(role, toolInput.command, cwd) : undefined;
  if (input?.tool_name === 'Write' || input?.tool_name === 'Edit' || input?.tool_name === 'NotebookEdit') {
    const filePath = toolInput.file_path ?? toolInput.notebook_path;
    return typeof filePath === 'string' ? checkWrite(role, input.tool_name, filePath, cwd) : 'the tool call names no file path';
  }
  return undefined;
}

/**
 * Record a blocked call in the orchestrator event log, as evidence for the steward. Best effort.
 * Only a real hook invocation is recorded: Claude Code always sends `session_id` and `hook_event_name`.
 * Input without either comes from a test or a manual run, and must not add events to a live log.
 */
function logBlock(role, agent, input, reason) {
  if (typeof input?.session_id !== 'string' && typeof input?.hook_event_name !== 'string') return;
  try {
    const cwd = typeof input?.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
    const target = repository(cwd);
    if (!target) return;
    const directory = join(target.commonDirectory, 'sdlc-orchestrator');
    mkdirSync(directory, { recursive: true });
    const event = { at: new Date().toISOString(), type: 'guard-block', role, agent: input?.agent_type ?? agent, tool: input?.tool_name, reason };
    appendFileSync(join(directory, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  } catch {
    // ignored
  }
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
  logBlock(role, agent, input, reason);
  console.error(`sdlc-agent-guard (${role}): blocked: ${reason}.`);
  process.exit(2);
}

if (process.argv[1] && canonical(process.argv[1]) === canonical(import.meta.filename)) await main();
