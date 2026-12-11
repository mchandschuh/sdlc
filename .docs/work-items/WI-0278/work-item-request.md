---
title: "[installer] Resolve runtime dependencies from the package: schema-validate and nodejs-common"
priority: urgent
authoredBy: claude-code
fromRepository: sdlc
---

sdlc cannot run or be bundled away from the checkout and its sibling directories.
- `src/core/work-item-validation.ts` hard-codes `.../.cline/skills/sdlc/node_modules/.bin/schema-validate` and otherwise falls back to a `schema-validate` on PATH that belongs to another checkout. Resolve the validator from the sdlc package's own dependencies (vendored or a declared dependency), relative to the package root.
- `package.json` depends on `file:../nodejs-common`, a sibling directory, so a clone of sdlc alone cannot be installed, built or bundled; `scripts/launch.mjs` and `.claude/scripts/sdlc-dispatch-preview.mjs` also resolve `yaml` from the checkout. Make the common code and the runtime dependencies (yaml, yargs, simple-git) part of a relocatable closure: vendor the needed common code into the build, or use a registry/git dependency with lockfile integrity. Record the choice and its reason in the README.
Acceptance: a clean clone of sdlc with no sibling directories installs, builds and passes `yarn test`; work-item validation passes with PATH lacking `schema-validate` and with the package copied to another directory.
Non-goals: the bundle format and installation (next items).
Depends on: none. Unblocks: the bundle item.

Series constraints (installer series, stage 0 of the versioned-install effort):
- Non-negotiable goal: after `scripts/install.mjs` has installed sdlc for a repository, nothing at runtime (CLI, git hooks, agents, launch, orchestrator, schema validation) may reference or require the sdlc source checkout. The installed copy lives under `~/.sdlc/<semVer>-<hash12>/` (several versions coexist).
- Tests never touch the real `~/.sdlc` or `~/.claude`: use `SDLC_HOME` (or a temp HOME) pointing at a temporary directory; no network in tests.
- Every new persisted or emitted shape gets a versioned JSON Schema under `schemas/`.
- SKILL.md section 7 and README describe the behavior as implemented, updated in the same work item, with no `/home/<user>` paths.
- The installer, shim and hooks never modify the sdlc repository itself.
- Hot shared files (agent definitions, SKILL.md, tests/agent-definitions.test.ts): keep changes minimal and add new tests in new files to limit rebase conflicts.
