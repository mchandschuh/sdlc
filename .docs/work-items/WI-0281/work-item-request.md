---
title: "[installer] Repository binding file, repository identity and registry"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0279
---

Define `.sdlc/binding.json`, the only file a repository must commit, and a collision-free repository registry.
- Schema `sdlc-binding/v1`: `repositoryId` (random, committed), `sdlc.{version, hash, id, source{name, url?, commit, tree, tag}, archives[{url, sha256}], lockfileSha256, node}`. No machine paths, tokens or sdlc code. A reader/writer library; the legacy `.sdlc/version.json` reads as `legacy` with a warning. Ids containing `/`, `..` or not matching `<semVer>-<12 hex>` are rejected before any path is built.
- Repository identity: the committed `repositoryId`; unbound repositories fall back to a hash of the normalized remote URL, then of the root path; the directory name is only a display slug. `~/.sdlc/registry.json` maps id to clone roots and replaces the basename map in `~/.sdlc/config.json` (migrated), fixing the collision where two repositories with the same directory name overwrite each other. `--repository <name>` resolves through it and reports ambiguity; add `sdlc repository list`. Linked worktrees resolve to their repository.
Acceptance: two clones named `llm` in different directories both register and `--repository` reports the ambiguity; a v1 pin reads as legacy; a malicious id is rejected.
Non-goals: the shim, hooks, installer rewrite.
Depends on: the bundle item. Unblocks: shim, config.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
