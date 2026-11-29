---
title: Run STATE primary-gates within the gateConcurrency limit of STATE gate-run
priority: low
---

## Observed need

Found by the re-review of WI-0108 (branch WI-0108-limit-concurrent-gate-runs, rebased onto master 5b6980d1) in the
sdlc repository. WI-0108 adds `STATE gate-run`, which lets at most `gateConcurrency` gate runs (default 2) execute
at the same time across all worktrees of a repository, because unlimited concurrent full-suite runs made tests time
out (WI-0108 request, "Observed need"). The agent definitions now run every gate and full-suite run through it.

WI-0097, which landed on master while WI-0108 was in review, added `STATE primary-gates`
(.claude/scripts/sdlc-orchestrator-state.mjs, `'primary-gates'(root, options)`). It runs every configured gate,
`yarn test` included, in a temporary checkout of the primary branch tip through `runGates`, which calls `spawnSync`
for each gate directly. It takes no turn from `gate-run`'s turn directory (`sdlc-orchestrator/gate-turns/`), so a
primary-gates run is a full-suite run outside the limit, in addition to the `gateConcurrency` runs the limit allows.
No agent definition names `primary-gates` yet (process review 2026-11-29, P24 proposes a runner), so today it adds no
load; once a runner exists, every run of it does.

## Required behavior

- `STATE primary-gates` runs each gate it runs only while it holds one of the `gateConcurrency` turns that
  `STATE gate-run` uses, shared with every worktree of the repository, and waits for a turn otherwise; a run that
  ends in any way, including a killed process, frees its turn, as for `gate-run`.
- Its recorded result, exit codes, output summaries and the `primary-gates` event stay as they are today.

## Scope limits

No change to `gate-run`'s behavior, to `gateConcurrency` or its default, to the gate list, or to who runs
`primary-gates`. No retries and no wait timeout. It needs WI-0108 merged first, because the turns are WI-0108's.
