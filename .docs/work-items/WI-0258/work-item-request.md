---
title: "BUG: the state script ignores the repository's orchestrator file until a session has been launched"
priority: low
authoredBy: claude-code (michaeld session)
fromRepository: michaeld
---

## Observed need

Repository: michaeld, 2026-11-30, sdlc 0.12.0. The consumer repository commits its own gates in
`.claude/sdlc-orchestrator.json` (`npm run typecheck:legal`, `npm run test:sdlc`), and
`launch.mjs --print-config` reports them. Before any orchestrator session has been launched for the
repository, `node .sdlc/scripts/sdlc-orchestrator-state.mjs gates --work-item WI-0006` printed the sdlc
defaults instead:

```text
yarn typecheck
yarn build
yarn test
```

`loadConfig` in `.claude/scripts/sdlc-orchestrator-lib.mjs` falls back to `loadFileConfig()`, the sdlc file
alone, when `<git-common-dir>/sdlc-orchestrator/config.json` does not exist; only `recordSession`, which
`launch.mjs` calls, merges the repository file. An agent or a person who asks for the gates outside a
launched session is told to run commands that do not exist in the repository.

## Required behavior

Without a recorded session, the state script's configuration reads (`gates`, `config --key ...`) resolve
the same layers `launch.mjs --print-config` does: defaults, the sdlc file, then the repository file of the
repository they run in. A repository file that is invalid is reported as it is at launch.

## Scope limits

No change to the configuration recorded by a launched session or to its precedence over later file edits.
