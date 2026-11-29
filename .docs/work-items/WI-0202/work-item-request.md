---
title: Land an accepted plan with one command instead of a multi-step integrator run
priority: medium
---

## Observed need

Repository: sdlc. Sources: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`) and
`sdlc-orchestrator-state.mjs usage` of 2026-11-29, read by the process review of that date (eleventh review).
All times are UTC.

Stage `plan-integrate` of `.claude/agents/sdlc-integrator.md` is five steps, and every one of them is a fixed
check or a fixed command: the strategy-review record names the commit and has verdict `accept` (or the
planner's decline is recorded), the work item is still request-only on the primary branch, the planning
worktree is clean, the planning branch changes nothing outside `.docs/work-items/<ID>/`, `overlap`,
`git merge --no-ff` with a message built from those results, `sdlc work-item validate`, the cleanup of the
worktree and branch, and `clear --key planning`. The agent decides nothing. It still runs as a model session
of about six turns, on the one integrator slot that `integrate` also needs.

In the dispatcher session that started at 15:48:43, up to 19:47:11:

- 77 `plan-integrate` runs. 75 ended with "planning merged". The other 2 stopped at a precondition and merged
  nothing: the main checkout had an uncommitted file, and the integrator lock was held by another session.
  No run ended with a judgment of the plan.
- Those runs took 2,124 seconds of agent time (28 seconds on average), 484 model turns, 197,660 output tokens
  and 14,828,921 cache-read input tokens. The 43 `integrate` runs of the same period took 6,673 seconds.

From 19:05:40 to 19:47:11 (2,491 seconds) the integrator claim was held for 510 seconds by 15 planning merges
(34 seconds each from claim to release) and for 1,570 seconds by 10 integrations, and about 7 seconds passed
between each release and the next claim. Planning merges took a quarter of the slot. At 19:49, 27 accepted work
items waited in stage `integrate` and 15 accepted plans in stage `plan-integrate` for that slot; at 19:20 the
numbers were 22 and 5. WI-0188 (planned) changes the order in which the two stages share the slot, not what a
planning merge costs.

## Required behavior

- One command lands an accepted plan: given the work item, the round and the commit, it performs the checks of
  `plan-integrate` step 1, the overlap check, the merge with the message the stage prescribes (the `Overlaps:`
  and `Declined findings:` paragraphs when they apply, and the commit trailer the definitions require), the validation of
  the merged work item, the cleanup, and the clearing of the planning state.
- It holds the integrator lock for its whole run and refuses, with nothing changed, when the lock is held.
- When a check before the merge fails, it merges nothing, changes nothing, and names the failed check in one
  line. When the merge conflicts, it aborts the merge and reports it. When a step after the merge fails, it
  finishes the cleanup and reports the failed step, as the stage says today; it never reverts the merge.
- Its JSON report names the merge commit, the overlaps recorded, and each cleanup step with its outcome.
- The integrator definition's `plan-integrate` stage runs this command instead of the separate steps, and
  flags the work item when the command reports a failure.

## Scope limits

- The strategy review still precedes every planning merge: the command refuses a plan without an accepting
  round for its newest planning commit, or a recorded decline.
- Every landing stays `git merge --no-ff`; a planning branch is never rebased; no push, no tag, no
  `--no-verify`.
- Who runs the command is not changed here: the integrator, started by the dispatcher, runs it. Letting the
  dispatcher's own cycle run it without an agent would change who lands on the primary branch and needs the
  user's decision first.
- Stage `integrate` is not changed.
- Tests use temporary repositories, never the repository's own `.docs` data or its live orchestrator state.
