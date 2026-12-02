---
title: "[installer] Atomic, immutable install of a bundle under ~/.sdlc/<semVer>-<hash12>"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0279
---

Install a built bundle into `~/.sdlc/<semVer>-<hash12>/` (or `$SDLC_HOME/...`).
- Stage under `~/.sdlc/.staging`, write `bundle.json` last, verify the content hash, make files read-only, then rename atomically; a crash leaves no partial directory; concurrent installers of the same id converge on one valid directory; installing an existing id verifies it and reports `unchanged` without modifying it; a directory whose manifest hash disagrees makes the install fail and change nothing.
- `SDLC_HOME` overrides the home location (tests, CI).
- Commands: `bundle install`, `bundle list` (ids, sizes, which are referenced).
Acceptance: install twice gives `created` then `unchanged`; kill after staging leaves nothing and the next run succeeds; two concurrent installs exit 0 with one valid directory; writing into an installed bundle fails.
Non-goals: pruning, binding repositories, the shim.
Depends on: the bundle item. Unblocks: shim, config, agents.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
