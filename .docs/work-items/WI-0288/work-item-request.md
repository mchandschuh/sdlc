---
title: "[installer] Bootstrap for teammates: a repository script that fetches, verifies and installs the pinned sdlc"
priority: high
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0287
---

A generator writes the repository's own setup script (default `scripts/install.mjs`, containing no sdlc code). Given a fresh clone it reads `.sdlc/binding.json`; if the bundle already exists with a matching hash it does nothing (works offline); otherwise, after a one-time trust decision (allow-list, prompt or `--yes`), it obtains sdlc from `--sdlc <path>`, a sha256-verified archive, or a git clone at the exact pinned commit followed by the build, into a temporary directory; compares the content hash with the pin before an atomic install; runs the per-clone setup (registry, hooks, exclude); removes the temporary directory on success, failure and signals.
Exit codes: 2 invalid binding, 10 missing bundle while offline, 11 authentication failure, 12 commit mismatch, 13 hash or integrity mismatch, 14 build failure, 15 untrusted source, 16 unsupported Node. Flags `--offline`, `--ci`, `--yes`, `--print-id`. Private sdlc repositories use the user's own git/ssh credentials; `--ci` never prompts.
Acceptance: fresh clone plus one script ends with the bundle installed, hooks present, temp directory gone; rerun is a no-op with the network blocked; wrong commit or tampered archive installs nothing.
Depends on: installer rewrite item.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
