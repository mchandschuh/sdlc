---
title: "[installer] Version-independent shim: sdlc runs the bundle the repository pins"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0280
  - WI-0281
---

`~/.sdlc/bin/sdlc.mjs` (no sdlc logic) is what `sdlc` on PATH runs; it never resolves into a checkout.
- Resolution order: `SDLC_BUNDLE`, `--repository`, the nearest `.sdlc/binding.json` walking up from the working directory, `~/.sdlc/current.json` (one warning line; `SDLC_STRICT=1` makes it an error).
- Verifies `bundle.json`'s hash against the binding before running; forwards arguments, cwd, stdio, exit code and signals.
- Missing bundle: exit 1, run nothing, message names the binding file, the id and the fix (the repository's setup script, or `bundle install`). Never silently falls back.
- `sdlc version [--json]` reports id, version and the source of the resolution (pin, env, current).
Acceptance: two repositories pinned to different bundles report their own ids when run concurrently; a missing bundle yields the actionable error; a modified bundle file is detected.
Non-goals: hooks, agents, installer rewrite.
Depends on: install item, binding item. Unblocks: hooks, installer rewrite.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
