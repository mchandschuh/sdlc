# BUG: the agent guard lets an agent change the shared repository's Git configuration

## Observed need

Repository: sdlc, 2026-11-29T02:17:03Z (the modification time of `.git/config`). Sources: the final reports of
the planners of WI-0090 and WI-0091 and of the implementer of WI-0086, and the orchestrator event log.

The planner of WI-0090 ran a probe in the scratch directory of its planning worktree. A helper had failed and
left a shell variable empty, so a Git command of the form `git -C "" config --unset remote.origin.url` ran in
that directory. A scratch directory inside a worktree belongs to the shared repository, and worktrees share
one configuration file, so the command removed the origin URL of the main repository. The agent guard
(`.claude/hooks/sdlc-agent-guard.mjs`) recorded no block.

Consequences, one occurrence:

- Work-item validation reports "Merge target master is not available on any configured remote (origin)", so
  the pre-commit hook blocks every commit that touches a work item, for every agent.
- WI-0090: plan staged, not committed (event log 02:19:32). WI-0091: plan staged, not committed, flagged for
  the user (02:18:50, 02:19:10). WI-0086: the implementer's final gate run failed for this reason only
  (02:19:39).
- The planner's attempt to restore the value was refused by the permission check, so only the user can
  repair it.

## Required behavior

For every sdlc agent role, the guard blocks a Git command that writes the configuration of the shared
repository, which is the main checkout and every worktree of it:

- `git config` in a writing form (setting a value, `--add`, `--unset`, `--unset-all`, `--replace-all`,
  `--rename-section`, `--remove-section`, `--edit`, and the `set`, `unset`, `rename-section`,
  `remove-section` and `edit` subcommands);
- `git remote` with `add`, `remove`, `rename`, `set-url`, `set-branches` or `set-head`.

The repository is the one Git would use for the command: resolved from the working directory and from `-C`,
`--git-dir` and `GIT_DIR`, not from the path alone. An empty or unresolvable `-C` value counts as the working
directory. A scratch directory inside a worktree therefore counts as the shared repository, while a
repository an agent created for itself under a scratch directory or the system temporary directory does not,
and stays writable: tests and reproductions need that.

Reading the configuration stays allowed. A block names the reason and is written to the event log like every
other guard block. Tests cover a blocked write from a worktree, from a scratch directory inside a worktree and
through an empty `-C`, an allowed write in a self-made repository, and an allowed read.

## Scope limits

The guard only. Not included: `git -c <key>=<value>` for one command, the permission settings, restoring a
lost value, the commands named in watch item W18 of the process reviews (`commit-tree`, `update-ref`), and
the heredoc false positives of WI-0102.
