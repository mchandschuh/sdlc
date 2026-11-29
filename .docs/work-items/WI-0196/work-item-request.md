---
title: "BUG: the agent guard splits a Git call at an unquoted command substitution and misses its subcommand"
priority: medium
---

## Observed need

Repository: sdlc, work item WI-0126 (branch WI-0126-shared-git-config-guard, commit 6223c47), observed by the
implementer while probing the new shared-configuration rule of the agent guard
(`.claude/hooks/sdlc-agent-guard.mjs`).

The guard's command splitter, `simpleCommands`, ends a simple command at every unquoted `(`, `)` and backquote.
An unquoted command substitution used as the value of a Git option therefore cuts the Git call in two:

- `git -C $(git rev-parse --show-toplevel) config --unset remote.origin.url` becomes the Git call
  `git -C $` with no subcommand, the substitution `git rev-parse --show-toplevel`, and a separate command whose
  head is `config`. The guard allows it, with the hook's working directory in a linked worktree, although the
  same command with the substitution quoted (`-C "$(...)"`) is blocked by the WI-0126 rule.
- The same splitting applies to every rule: `git -C $(pwd) push origin master` is a Git call without a
  subcommand followed by a command headed `push`, so the rule that blocks pushing never sees a push.

Evidence: `.claude/.scratch/WI-0126/implementer-probe.txt` in the WI-0126 worktree (decision `ALLOW` for the
unquoted form, `BLOCK` for the quoted form); the limitation is recorded in the WI-0126 implementation result.

## Required behavior

An unquoted command substitution (`$(...)` or a backquoted command) that is part of a word of a simple command
stays part of that word: the simple command continues after it, so the Git call keeps its subcommand and
arguments and every guard rule sees them. The substitution itself is still analysed as its own command line, as
today. Tests cover a Git call whose `-C` value is an unquoted `$(...)` and one whose value is a backquoted command,
for a universal rule (push) and for the shared-configuration rule.

## Scope limits

The command splitter of the agent guard only. Not included: evaluating the substitution's output, heredoc
handling (WI-0102), and any change to what a rule decides for a call it already sees.
