---
title: "[installer] Git hooks call the shim, never an absolute checkout path"
priority: high
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0282
---

`install.mjs --hooks` writes managed blocks into 28 hooks containing the absolute checkout path. Install four per-clone hooks (pre-commit, pre-push fail closed when the pinned bundle is missing; post-merge, post-checkout print a notice when a pulled change alters the binding), each calling `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook <name>`.
Reinstall replaces old absolute-path blocks and preserves unmanaged content; honors `core.hooksPath` (a committed hooksPath is not modified; warn); rerun is byte-identical.
Acceptance: no hook contains a path into a checkout or a bundle; with the pinned bundle removed pre-commit blocks with the actionable message; with no binding it passes silently; teammates on different bound versions run their own validators.
Depends on: shim item.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
