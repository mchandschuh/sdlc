# BUG: the agent guard blocks heredoc text that is written to a file, not run

## Observed need

Found by the process reviews of 2026-11-28 and 2026-11-29 in the sdlc repository, from the `guard-block`
events of the orchestrator event log (`<git-common-dir>/sdlc-orchestrator/events.jsonl`) and the agent
transcripts of those calls.

The agent guard (`.claude/hooks/sdlc-agent-guard.mjs`) applies its command rules to the whole text of a
Bash call, including the body of a heredoc that is only written to a file or handed to a program as data.
Text that mentions a guarded command is blocked as if the command ran:

| Time (UTC) | Agent | What the heredoc held | Reason given |
| --- | --- | --- | --- |
| 2026-11-28T17:20:32Z | planner | a Python file that contained the words `git worktree` | "the planner creates only its planning worktree, on a branch named <ID>-planning" |
| 2026-11-28T19:17:13Z | reviewer | a commit message that described the integrator's rebase | "the reviewer reviews the branch as it is; it never merges, rebases, or cherry-picks" |
| 2026-11-29T00:20:02Z | planner (WI-0069) | a reproduction script written to `.claude/.scratch/WI-0069/`, containing `git commit` | "the planner runs git commit only in its planning worktree" |
| 2026-11-29T00:48:04Z | steward | a script that corrected the process-review record, whose text quoted the `--no-verify` flag | "bypassing Git hooks with --no-verify is never allowed" |

Each block cost a retry. After the third, the planner rewrote its script to make the commit with
`git commit-tree` and `git update-ref`, which the guard's commit rules do not look at, so a false block
moved an agent to commands the guard cannot see. The last review recorded the first two as a watch item,
to be acted on when the count doubled.

## Required behavior

The guard does not apply its command rules to the body of a heredoc that is data: one that is redirected
into a file, or read by a program that is not a shell (for example `cat > file <<EOF`, an interpreter
reading a script from standard input, or a commit message read from standard input).

A heredoc that feeds a shell, or whose text is evaluated by the shell, is analysed as commands exactly as
today. When the guard cannot tell which kind a heredoc is, it analyses the body.

The rules for where an agent may write still apply to the file a heredoc is redirected into.

## Scope limits

No rule is removed or relaxed for a command that runs: the decision for every existing guard test case
stays the same. `--help` on mutating sdlc commands and Git plumbing commands are not part of this work
item. Block logging is unchanged. Tests run the guard with fixture input and never write to the live
event log.
