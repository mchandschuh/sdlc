---
title: Run each repository's bound sdlc version from the sdlc command, Git hooks and entry scripts
priority: medium
status: withdrawn
---

## Observed need

Step 7 of the release path forward in .docs/release-methodology.md (WI-0159). With releases installed in
`~/.sdlc/versions/` (WI-0219), each repository and every worktree of it must run the version it is bound
to. Today three entry points are machine-wide: the `sdlc` command on PATH (which install.mjs does not
install), the hook block, which calls one checkout's `scripts/git_hooks.mjs` by absolute path from the
hooks directory all worktrees share, and the entry scripts `.sdlc/scripts/*.mjs`, which follow
`~/.claude/agents` and read the pin from their own worktree.

## Required behavior

Must be complete before this work item starts: WI-0159 and WI-0219.

- A resolver decides the version for a repository: the pin `.sdlc/version.json` committed on the
  repository's primary branch (`main` or `master`), read through the Git common directory, so every
  worktree, including one on a branch cut before a rebind, uses the same version. It runs that version
  from `~/.sdlc/versions/<pin>/`. A pinned version that is not installed fails with one line naming the
  pin and the install command, never falling back to another version. A repository with no pin on its
  primary branch is unbound and runs the development checkout that install.mjs records when it runs in
  the sdlc repository.
- install.mjs installs the resolver as an `sdlc` command (for example in `~/.sdlc/bin/`, which the user
  puts on PATH), and the command runs the resolved version's `bin/cli.js`, honoring `--repository`.
- install.mjs `--hooks` writes hook blocks that call the resolver with the hook name instead of an
  absolute dispatcher path, so a rebind needs no hook reinstall; DISPATCHING_GIT_HOOKS and the no-op
  blocks stay as they are.
- The entry scripts hand over to the resolver instead of following `~/.claude/agents`.
- The sdlc repository and its worktrees stay unbound and keep running the development checkout.
- SKILL.md section 7 and .docs/release-methodology.md describe the resolution.

Tests use a temporary HOME, temporary repositories with linked worktrees on branches with an older pin,
and stub installed versions.

## Scope limits

- Agent definitions, the agent guard, `STATE` and SKILL.md loading do not change; that is the next step.
- `sdlc -v` does not change.
- Push nothing and create no tag.
