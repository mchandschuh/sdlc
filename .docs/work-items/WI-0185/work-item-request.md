---
title: "BUG: repositoryIdentifier inherits GIT_DIR, so foreign dependsOn entries stay pending in linked-worktree hooks"
priority: medium
---

## Observed need

Repository: sdlc, work item WI-0151 (branch WI-0151-foreign-depends-on, commit beb27f3), which resolves
work-item/v4 `dependsOn` entries naming another repository's work item through the `repositories`
registry: it takes the registered checkout whose `repositoryIdentifier` equals the entry's repository ID.

`repositoryIdentifier` in `src/core/global-reference.ts` runs `git -C <root> config --get remote.origin.url`
with the inherited process environment. Git exports `GIT_DIR` (and `GIT_INDEX_FILE`) to hooks; in a linked
worktree the pre-commit hook gets `GIT_DIR=<main>/.git/worktrees/<name>` (verified with a probe hook,
WI-0151 scratch `implementer-hookenv`). The pre-commit hook runs `work-item validate --json` with that
environment, so `git -C <registered checkout B> config ...` reads the validated repository's configuration:
B gets the validated repository's origin (or `local/<basename of B>`) as its ID, is not recognized, and
B's entries degrade to `pending` inside the hook, while the same command outside the hook resolves them.

Evidence (built CLI, two temporary repositories with origins, WI-0151 scratch `implementer-gitdir-probe`):
without `GIT_DIR`, a dependency on a work item B lacks is an unresolved `target` reference; with
`GIT_DIR=<A>/.git` it is `pending` ("no checkout with this repository ID is registered").
The degradation is safe (the hook does not fail), but a missing foreign work item is not caught by the
hook in a linked worktree. WI-0151 could not fix it: `src/core/global-reference.ts` is a forbidden path
there (non-goal "other-references-and-identity"). The reader WI-0151 adds
(`src/core/foreign-work-items.ts`) already strips these variables from its own Git commands.

## Required behavior

- `repositoryIdentifier(root)` computes the identifier of the repository at `root`, whatever
  repository-locating Git variables (`git rev-parse --local-env-vars`: `GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, ...) the process inherits: its Git
  command runs with those variables removed.
- A test runs `work-item validate` (or `repositoryIdentifier` directly) with `GIT_DIR` pointing at
  another repository and shows the identifier of the registered checkout is its own.
- The SKILL.md section 5 sentence WI-0151 adds about the linked-worktree hook limitation is removed.

## Scope limits

- `repositoryIdentifier` keeps its rules (normalized origin URL, otherwise `local/<basename>`); only the
  environment of its Git command changes.
- No change to the registry, the reader's lookup order, or `ref resolve`.
- No network access.
