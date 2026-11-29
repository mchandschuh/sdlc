---
title: "BUG: the agent guard splits a Git call at an unquoted ${...} parameter expansion and misses its subcommand"
priority: medium
---

## Observed need

Repository: sdlc, observed while planning WI-0196 (planning branch WI-0196-planning), which fixes the same
kind of splitting for command substitutions only.

The agent guard's command splitter, `simpleCommands` in `.claude/hooks/sdlc-agent-guard.mjs`, ends a simple
command at every unquoted `{` and `}`, as it does at `(`, `)` and backquotes. An unquoted parameter expansion
in braces that is part of a word of a Git call therefore cuts the call in two, and the Git call loses its
subcommand:

- `git -C ${HOME}/x push origin master` becomes the Git call `git -C $` with no subcommand, a command `HOME`,
  and a command headed `/x` with the words `push origin master`. The guard allows it for the planner role
  on master, although the same command with `-C "$HOME/x"` or `-C $HOME/x` is blocked by the rule that
  blocks pushing.

Evidence: on master (b952007), `decide('planner', { tool_name: 'Bash', tool_input: { command:
'git -C ${HOME}/x push' }, cwd })` returns undefined (allow), and `simpleCommands` returns
`[["git","-C","$"],["HOME"],["/x","push"]]`.

## Required behavior

An unquoted `${...}` parameter expansion that is part of a word of a simple command stays part of that word:
the simple command continues after it, so a Git call keeps its subcommand and arguments and every guard rule
sees them. A `{` or `}` that opens or closes a command group (`{ git push; }`) still separates commands as
today. Tests cover a Git call whose `-C` value contains an unquoted `${...}` for the rule that blocks pushing.

## Scope limits

The command splitter of the agent guard only. Not included: evaluating the expansion's value, command
substitutions (WI-0196), heredoc handling (WI-0102), and any change to what a rule decides for a call it
already sees.
