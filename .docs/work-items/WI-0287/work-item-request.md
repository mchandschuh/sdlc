---
title: "[installer] Rewrite scripts/install.mjs as the dev-machine step; bind, unbind, use and doctor"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
dependsOn:
  - WI-0282
  - WI-0283
  - WI-0284
  - WI-0285
---

`scripts/install.mjs` becomes the developer setup step and leaves nothing that needs the checkout.
- Builds and installs the bundle, installs the shim and the PATH link, then per repository: registry entry, hooks, `.git/info/exclude` (replacing the `.gitignore` commit). `--bind` writes and commits `.sdlc/binding.json` (main/master only; refuses a downgrade without `--allow-downgrade`; no silent rebind when run from a different-version checkout; no repointing of global state); every refusal exits non-zero; `--dry-run`.
- Commands: `sdlc bind <id>`, `sdlc unbind`, `sdlc use <id>`, `sdlc doctor [--verify]` (checks binding, bundle present and hash, hooks, agents, registry, PATH, node).
- The six `.sdlc/scripts/*.mjs` copies in bound repositories are removed in one commit by `--bind` migration; rollback flag `--link-source` restores the legacy layout.
Acceptance: install from a clean HOME, bind a clone, rename the checkout away: `sdlc version`, `work-item list`, `work-item validate`, a commit through the hooks and `launch.mjs --dry-run` succeed; running from another-version checkout changes nothing without `--bind`.
Depends on: shim, configuration, agents, hooks items. Unblocks: bootstrap, prune/uninstall.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
