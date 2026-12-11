---
title: "[installer] bundle prune, uninstall, and pack/install archives for CI"
priority: medium
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0287
---

- `bundle prune`: dry-run by default; with `--yes` never removes `current`, an id pinned by any registered repository's HEAD, main or worktrees; keeps the newest N unreferenced.
- `sdlc uninstall [--purge]`: removes the PATH link when it points into `~/.sdlc`, hook blocks, registry entries; never touches user files, committed bindings, or a regular file at the PATH location; `--purge` removes bundles.
- `bundle pack <id>` and `bundle install <archive> --expect-hash`: rejects `..`, absolute and symlink members; wrong hash installs nothing; documented CI cache key via `--print-id`.
Acceptance: prune never removes a referenced bundle under a concurrent shim start; a tampered archive installs nothing; uninstall leaves a bound repository's committed pin intact.
Depends on: installer rewrite item.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
