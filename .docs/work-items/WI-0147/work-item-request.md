---
title: "BUG: launching another repository modifies the sdlc repository's tracked steward state"
priority: urgent
---

## Observed need

Found while preparing to launch the orchestrator in ~/src/github/llm. `scripts/launch.mjs` runs
`sdlc-orchestrator-state.mjs steward-baseline --repository <root>` on every launch. `steward-baseline`
writes `STEWARD_STATE_FILE`, which `.claude/scripts/sdlc-orchestrator-lib.mjs` defines as
`<SDLC_ROOT>/.docs/process-reviews/state.json`, a file tracked in the sdlc repository, and keys it by
the launched repository's absolute path (`state.covered[root]`). Launching llm therefore modifies a
tracked file in the sdlc main checkout with a machine-specific path, which makes sdlc's own launch
warn about modified tracked files and holds up the sdlc integrator until someone commits or reverts it.
Today the file holds only `/home/michael/src/github/sdlc`.

## Required behavior

- Launching the orchestrator for a repository other than sdlc never modifies a file in the sdlc
  repository's working tree or index.
- The steward state of a consumer repository lives with that repository: either in its Git common
  directory (`<git-common-dir>/sdlc-orchestrator/`, beside config.json and events.jsonl) or in a file
  committed in that repository. Decide which, and where the steward commits its process reviews for a
  consumer repository.
- The sdlc repository's own steward state keeps working; existing entries are migrated or left
  readable.
- No absolute, machine-specific path is committed to any repository.
- Tests launch (or call steward-baseline) for a temporary consumer repository and assert the sdlc
  checkout's status is unchanged.

## Scope limits

- No change to the steward's review cadence (`stewardEvery`) or review content.
