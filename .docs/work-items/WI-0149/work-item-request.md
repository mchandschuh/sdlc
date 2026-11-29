---
title: Per-repository orchestrator configuration for consumer repositories
priority: urgent
---

## Observed need

Found while preparing to launch the orchestrator in ~/src/github/llm. `scripts/launch.mjs` reads its
configuration from `CONFIG_FILE` = `<sdlc>/.claude/sdlc-orchestrator.json`, a single file shared by
every repository, whose gates are `yarn typecheck`, `yarn build`, `yarn test`. llm uses npm and needs
`npm ci` first (new worktrees have no node_modules), so every llm launch must repeat
`--gate 'npm ci' --gate 'npm run typecheck' --gate 'npm run build' --gate 'npm test'`; forgetting them
starts agents with gates that cannot pass. Editing the shared file instead would break the sdlc
repository's own launches. Caps, models, and round limits have the same problem.

## Required behavior

- A repository can commit its own orchestrator settings (for example `.claude/sdlc-orchestrator.json`
  in that repository) that are layered over the sdlc defaults: built-in defaults, then the sdlc file,
  then the repository's file, then command-line options. Decide whether gates replace or extend.
- The repository file is validated with the same rules as the sdlc file; an invalid value fails the
  launch naming the file and key.
- `launch.mjs --print-config` shows the effective configuration and which file supplied each value
  (or at least which files were read).
- SKILL.md and the launch.mjs header document the file and the precedence.
- Coordinate with WI-0099 (applying configuration changes without restarting the dispatcher): the
  dispatcher reads the effective configuration from `<git-common-dir>/sdlc-orchestrator/config.json`,
  which must keep reflecting the layered result.

## Scope limits

- No change to the meaning of existing settings.
- The sdlc repository keeps working with no repository file of its own beyond what it has today.
