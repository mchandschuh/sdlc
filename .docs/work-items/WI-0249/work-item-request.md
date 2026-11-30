---
title: "BUG: the agent guard reads $(...) inside single quotes as a command substitution"
priority: low
---


## Observed need

Observed in the sdlc repository while planning WI-0245 (planning branch WI-0245-planning, 2026-11-30).
WI-0245 stops the agent guard, `.claude/hooks/sdlc-agent-guard.mjs`, from reading backticks inside a
single-quoted word as a command substitution. Its request limits the change to backticks ("Only the
guard's quote handling for backticks changes"), so the same false positive for the `$(...)` form stays.

The substitution scan at the end of `toolCalls` (`command.matchAll(/\$\(([^()]+)\)|`([^`]+)`/gu)`) does
not look at quoting. Probed on master 15a56777 with the guard's exported `decide`, role reviewer, cwd
`/tmp`: `echo '$(git push)'` exits 2 with "pushing is never allowed without the user's explicit
approval", although the shell treats the single-quoted text as data and runs no push. Any agent that
writes shell or Markdown text containing `$(...)` through `sed`, `printf` or `echo` in single quotes can
hit it. Evidence: `.claude/.scratch/WI-0245/planner-repro-master-guard.txt` in the WI-0245 planning
worktree (removed with that worktree).

## Required behavior

- The guard does not treat `$(` inside a single-quoted word as the start of a command substitution: the
  text between the quotes is data, as the shell treats it.
- A `$(...)` that is unquoted or inside double quotes is still analysed as a command substitution, and a
  single-quoted word that the command hands to a shell (`sh -c`, `bash -c`, `eval`) is still analysed as
  that shell's command line.
- A test runs the guard on `echo '$(git push)'` and expects exit 0, and on `echo "$(git push)"` and
  `echo $(git push)` and expects exit 2.

## Scope limits

- Only the guard's quote handling for `$(...)` changes; no role rule is added, removed or relaxed.
- Backticks stay with WI-0245, heredoc bodies with WI-0102, unquoted substitutions that split a Git call
  with WI-0196.
