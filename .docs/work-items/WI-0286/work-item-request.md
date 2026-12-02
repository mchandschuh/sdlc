---
title: "[installer] Steward, stability-improver and defect filing as dev-only roles"
priority: medium
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0283
---

Nine agents file sdlc defects by writing into `$SDLC_REPO` (the checkout); the steward edits agent definitions there and holds its lock in the checkout's `.git`; `isSdlcRepository` compares git common dirs.
Make these roles require an explicit user-level `sdlcSourceRepository` setting; move the steward lock and state to `~/.sdlc/steward/`; with no source repository configured, run in proposal-only mode writing drafts under `~/.sdlc/repositories/<slug>-<id8>/drafts/`.
Acceptance: with the checkout absent and no setting, no agent errors, filing produces local drafts; with the setting, behavior matches today.
Depends on: configuration item.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
