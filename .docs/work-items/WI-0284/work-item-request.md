---
title: "[installer] Run agents, guard hooks and orchestrator scripts from the installed bundle"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0280
---

All ten agent definitions locate hooks and scripts with `$(cd "$HOME/.claude/agents" && pwd -P)/..`; `scripts/launch.mjs` refuses unless `~/.claude/agents` links to a checkout; `scripts/install.mjs` symlinks the whole directory, so only one sdlc version can exist per machine.
- Replace the derivation with the bundle's baked absolute paths and an `SDLC_HOME` exported by `launch.mjs` into the claude session; retire the `~/.claude/agents` symlink.
- Load the pinned version's agents per launch from its bundle (preferred: `claude --add-dir <bundle>` carrying `.claude/agents`; run a spike first to confirm `--agent`, subagent resolution, the per-agent PreToolUse hook and the entry agent's `Agent(...)` allowlist all work with that loading). If it fails, install version-suffixed agent files with the suffix applied only to the file `name:`, the entry's `Agent(...)` list and subagent types, never to values stored as data (`--by`, `authoredBy`, claim records, schema enums). Do not pass the agent set through `--agents` (the argument exceeds the OS limit).
Acceptance: with two bundles installed, two repositories launched concurrently each use their own agents and guard; every agent snippet works with the checkout renamed away; the guard hook resolves through the bundle.
Non-goals: hooks installation, installer rewrite.
Depends on: install item. Unblocks: installer rewrite.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
