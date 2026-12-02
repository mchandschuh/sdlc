---
title: "[installer] Bundle manifest, content hash and production build"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0278
---

Introduce the bundle: a relocatable, content-addressed copy of everything sdlc needs at runtime.
- File set: bin, dist, scripts, schemas, SKILL.md, a trimmed package.json (no devDependencies), `.claude/agents`, `.claude/hooks`, `.claude/scripts`, shipped neutral default configuration (`config/defaults.json`: no personal commit trailer, no repo-specific gates), and production `node_modules` from a frozen-lockfile install (including the vendored common code and schema validator). Excluded: src, tests, .docs, .git, worktrees, `.claude/settings*.json`, and the dev repository's own `.claude/sdlc-orchestrator.json`.
- Agent definitions, hooks and scripts in the bundle carry a `{{SDLC_HOME}}` placeholder that the build replaces with the bundle's final absolute path, so no agent or hook derives the sdlc root from `~/.claude/agents`.
- Content hash: sha256 over the sorted lines `path NUL mode NUL sha256(bytes)` of sdlc-owned files plus the lockfile digest (not byte-level node_modules, so the hash reproduces across operating systems). No clock, hostname or absolute path enters the hash. Bundle id is `<semVer>-<first 12 hex of hash>`.
- Manifest `bundle.json` (id, version, hash, files with sha256, node range, platform, source commit, builtAt) with schema `sdlc-bundle/v1`. Add `scripts/build-bundle.mjs`.
Acceptance: two builds of the same commit in different directories give the same hash; a scan of the bundle finds no absolute path into the build checkout; with the source checkout renamed away, the bundle's `bin/cli.js --version`, `work-item list` on a fixture repository, `git_hooks.mjs dispatch pre-commit` and `launch.mjs --dry-run` all work.
Non-goals: installing into the home directory, the shim, the binding file.
Depends on: the dependency-resolution item. Unblocks: install, agents.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
