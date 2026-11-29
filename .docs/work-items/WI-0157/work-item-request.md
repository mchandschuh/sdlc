---
title: "BUG: the agent guard blocks --help on work-item new and work-item start for read-only roles"
priority: low
---

## Observed need

The agent guard (`.claude/hooks/sdlc-agent-guard.mjs`) treats every sdlc call whose words contain
`work-item new` or `work-item start` as a mutation (`sdlcAction`), also when the call only asks for the help
text. The roles that may not mutate (strategy-reviewer, dispatcher, scope-request-reviewer, read-only) cannot
read the help of these commands.

Occurrences in the sdlc repository, from the `guard-block` events of
`<git-common-dir>/sdlc-orchestrator/events.jsonl` and the blocked calls in the agents' transcripts. All five
were strategy reviewers, blocked with "the strategy reviewer changes nothing except committing its findings
record in the planning worktree":

| Time (UTC) | Plan under review | Blocked call |
| --- | --- | --- |
| 2026-11-28T19:10:49Z | recorded by the process review of 2026-11-28, issue 10 | `sdlc work-item new --help` |
| 2026-11-28T20:08:00Z | recorded by the process review of 2026-11-28, issue 10 | `sdlc work-item new --help` |
| 2026-11-29T15:53:47Z | WI-0110 | `node <sdlc>/bin/cli.js work-item new --help`, after a `sed -n` in the same call |
| 2026-11-29T16:21:28Z | WI-0125 | `node ./bin/cli.js work-item new edit --help`, in a call that also ran `work-item validate` and `task validate` |
| 2026-11-29T16:34:41Z | WI-0119 | `node ./bin/cli.js work-item new --help` |

Each reviewer wanted the option list to check what a plan says about the command. After the block, two
repeated the rest of the call without the help command, and one searched the tests and the source for the same
fact. The process review of 2026-11-28 watched this at a count of 2 and set double that count as the
threshold. WI-0102 excludes `--help` in its scope limits.

## Required behavior

For every role, a call to an sdlc command that only prints help and exits is not a mutation. This covers the
help option (`--help`, `-h`) of every action the guard names as mutating: `work-item new`, `work-item new
edit`, `work-item start` and `ref migrate-*`.

The rule follows what the CLI does. The call is allowed only in the forms for which the CLI prints help and
does not run the command. A `--help` that the CLI does not read as the help option, for example one after
`--`, stays blocked. When the guard cannot tell, it blocks as today.

## Scope limits

Only the help forms of the sdlc actions the guard already names. No Git rule changes. No rule changes for a
command that runs: the decision for every existing guard test case stays the same. Heredoc text is WI-0102.
Block logging is unchanged. Tests run the guard with fixture input and never write to the live event log.
