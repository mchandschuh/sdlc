---
title: Let the steward run the suite through STATE gate-run, which needs a work item today
priority: low
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the process review of 2026-11-30, which
covered WI-0101 to WI-0233 (`.docs/process-reviews/2026-11-30.md`, "Agent edits").

The steward's definition says that after it edits an agent definition "the sdlc test suite must pass".
Every other agent runs the suite through `STATE gate-run`, which keeps at most `gateConcurrency` gate runs
going at once (WI-0108). The steward cannot: `gate-run` takes its work item with `workItem(options)` in
`.claude/scripts/sdlc-orchestrator-state.mjs`, which refuses anything that is not a work-item identifier,
including the name `steward` that `claim` accepts. The steward has no work item.

What happened on 2026-11-30 (times in UTC):

- 19:01:35: the review committed an edit of `.claude/agents/sdlc-integrator.md` (42af44c9).
- 19:03:23: it ran `yarn test` in the main checkout directly, outside `gate-run`. The load average was 80.
- That run overlapped the `yarn test` gate of WI-0166's integration, which had started at about 19:02:51.
  The integrator's gate ended at 19:06:46 with exit 1 after 232,799 ms (event log, `gate-end`). The review's
  run ended at 19:06:47 with 1 failed test of 927 after 203 seconds.
- The integrator reran one test file, which passed (19:08:22). The review's second run passed (926 passed,
  1 skipped) in 66 seconds at a load average of 50.
- With `gateConcurrency` 2, the review's run was a full-suite run that the limit did not count. Whether it
  caused either failure is not shown.

An earlier case: the suite run of the fourteenth review of 2026-11-29 (21:50:57 to 21:52:28) fell inside the
integration of WI-0106 (`.docs/process-reviews/2026-11-29.md`, watch item W56). Two occurrences.

## Required behavior

- `STATE gate-run` accepts a run by the steward that names no work item, for example
  `--work-item steward --agent sdlc-steward`, counts it against `gateConcurrency` like every other run, and
  logs its `gate-start` and `gate-end` events.
- The steward's definition says to run the suite after a definition edit through `STATE gate-run` in the
  main checkout, as the other definitions say for their gates.

## Scope limits

- No change to the limit, to the order in which waiting runs get a turn, or to the gate runs of other agents.
- No change to what the steward may write or commit.
- `STATE primary-gates` is not part of this request (WI-0228).
