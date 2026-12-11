---
title: "[installer] Gate: migration, documentation and the no-checkout end-to-end acceptance suite"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0278
  - WI-0279
  - WI-0280
  - WI-0281
  - WI-0282
  - WI-0283
  - WI-0284
  - WI-0285
  - WI-0286
  - WI-0287
  - WI-0288
  - WI-0289
---

Gate work item for the installer series. It depends on every other `[installer]` item, and nothing is tagged or released until it completes.
- Migration from the legacy layout (v1 pin plus six entry scripts, global `~/.claude/agents` link, PATH `sdlc` linked to a checkout) with rollback.
- README (remove stale "seed" text) and SKILL.md section 7 describe the installed model, the binding file, the bootstrap flow and recovery messages, with no `/home/<user>` paths.
- Acceptance suite (test files): no-checkout run (rename the checkout away; CLI, hooks, launch dry-run, agent snippets, schema validation all work, and a scan of `~/.sdlc/<id>` finds no path into the checkout); no installation artifacts tracked in a bound repository (only the binding file, optional team config, optional setup script); two clones bound to two versions run concurrently with their own agents and hooks.
Depends on: all `[installer]` items.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
