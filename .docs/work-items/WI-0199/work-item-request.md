---
title: "BUG: the agent guard reads a quoted git config value that starts with < or > as a redirection and allows the write"
priority: low
---

## Observed need

Repository: sdlc. Observed while reviewing WI-0126 (branch WI-0126-shared-git-config-guard, tip bce9284), whose
new rule in `.claude/hooks/sdlc-agent-guard.mjs` blocks writes to the shared repository's Git configuration.

`isConfigWrite` skips the redirection words that `simpleCommands` keeps in a Git call (`2>/dev/null`, `>&2`, or an
operator such as `>` and its target), so that a redirected read such as `git config user.name 2>/dev/null` is not
counted as a write. `simpleCommands` drops quoting, so a quoted value whose first character is `<` or `>` looks like
a redirection and is skipped too. With the hook's working directory in a linked worktree, the guard allows:

- `git config user.email "<me@example.invalid>"`
- `git config user.name ">x"`

Both set a value in the shared repository's configuration, which WI-0126_REQ_001 says the guard blocks. The
unquoted equivalent `git config user.name x` is blocked. Evidence: the reviewer probe
`.claude/.scratch/WI-0126/reviewer-probe.mjs` and its output `reviewer-probe.txt` in the WI-0126 worktree (rows
marked `DIFF` for these two commands).

## Required behavior

A word that was quoted, entirely or in its leading `<` or `>`, is never treated as a redirection when the guard
classifies a Git call's arguments. With the hook's working directory in a linked worktree:

- `git config user.email "<me@example.invalid>"` and `git config user.name ">x"` are blocked with the shared
  Git configuration reason;
- `git config user.name 2>/dev/null`, `git config user.name > out.txt` and the other redirected reads of WI-0126's
  TC-READS-WITH-REDIRECTION-ALLOWED stay allowed.

A test in the `sdlc agent guard` describe block of tests/agent-definitions.test.ts covers both.

## Scope limits

The guard's recognition of redirection words only. Not included: the splitter defects of WI-0196 (unquoted command
substitution) and WI-0198 (unquoted `${...}`), heredoc handling (WI-0102), and any other rule of the guard. WI-0102
also changes `simpleCommands`; whichever lands second keeps both changes.
