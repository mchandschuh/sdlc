---
title: "BUG: install.mjs registers a linked worktree as a separate repository"
priority: low
authoredBy: claude-code (michaeld session)
fromRepository: michaeld
---

## Observed need

Repository: michaeld, 2026-11-30, sdlc 0.12.0. `node scripts/install.mjs --hooks` was run inside a linked
worktree of the consumer repository (`<consumer-worktree>`,
main checkout `<consumer-checkout>`). It had to be run there: on the main
checkout, which is on `master`, the installer would have committed the binding to `master`, and the binding
was already committed on the branch.

The installer added `repositories["michaeld-WI-0006-gen-adv-review"]` pointing at the worktree to
`~/.sdlc/config.json`, beside the existing `repositories["michaeld"]` for the main checkout. A linked
worktree is not a separate repository: `sdlc --repository michaeld-WI-0006-gen-adv-review ...` would run
against a checkout that disappears when the work item is integrated, and dependency resolution reads the
registry in order for a checkout with a matching repository ID. The entry was removed by hand.

## Required behavior

When `install.mjs` runs in a linked worktree (its Git directory differs from its Git common directory), it
registers the main checkout of that repository under the main checkout's directory name, or registers
nothing when that entry already exists, and never registers the worktree path. Its report says which.

## Scope limits

Hook installation, the binding, and the agents link are unchanged. No cleanup of entries that earlier runs
wrote.
