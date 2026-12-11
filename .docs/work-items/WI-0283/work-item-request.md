---
title: "[installer] Configuration layering v2 with shipped defaults and per-repository overrides"
priority: high
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0280
  - WI-0281
---

One config schema and one merge function replace `resolveConfigJson` (common code) and the orchestrator-lib merge.
- Layers, lowest to highest: bundle `config/defaults.json`; `~/.sdlc/config.json`; `~/.sdlc/repositories/<slug>-<id8>/config.json` (per-user per-repository, never committed); committed `.sdlc/config.json` (team policy keys only; machine-scope keys are rejected); `SDLC_*` environment; flags. (Precedence of committed policy over the per-user file is a recorded decision to confirm in planning.)
- The orchestrator's "sdlc file" layer stops being the dev repository's own `.claude/sdlc-orchestrator.json` (yarn gates, personal trailer); the shipped defaults are neutral and a repository supplies gates and caps through the per-repository files. `launch.mjs --print-config` and `sdlc config show --origin` print which layer supplied each value; `session.json` stops recording absolute layer paths.
Acceptance: a repository using npm gates configured only in `~/.sdlc/repositories/...` launches with those gates; a machine-scope key in the committed file is rejected; origins are reported.
Non-goals: moving per-clone runtime state out of `.git/sdlc-orchestrator`.
Depends on: install item, binding item. Unblocks: dev-only roles, installer rewrite.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
