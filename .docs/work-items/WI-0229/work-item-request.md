---
title: Count the split and scope-request-review stages as waiting in sdlc-status
priority: low
---

## Observed need

Found in the round 1 review of WI-0160 (finding WI-0160-30000000_FIND-002) in the sdlc repository, branch
WI-0160-split-work-item. WI-0160 adds the dispatch stage `split` to .claude/scripts/sdlc-dispatch-preview.mjs
(ACTIONABLE_STAGES, START_ORDER, ROLE_OF_STAGE: implementer). .claude/scripts/sdlc-status.mjs counts the
work items that wait for an agent only for the stages in its `WAITING_STAGES` list (line 21: plan,
plan-revise, strategy-review, plan-integrate, implement, resume, rework, review, integrate). The list names
neither `split` nor `scope-request-review`, which predates WI-0160, so the status display's `waiting`
counts leave out a work item waiting in either stage, although the dispatch classification lists and
starts it. WI-0160's non-goal `status-display-unchanged` forbade changing sdlc-status.mjs, and its
implementation result records this as a limitation.

## Required behavior

The `waiting` counts of .claude/scripts/sdlc-status.mjs include every stage of the dispatch classification
that starts an agent, among them `split` and `scope-request-review`, preferably derived from the
classification's own stage list (for example ACTIONABLE_STAGES without `needs-user` and `steward`, or the
stages ROLE_OF_STAGE maps) so that a new stage cannot be missed again. A test in a temporary repository
shows an unclaimed work item in each of the two stages counted as waiting.

## Scope limits

Only sdlc-status.mjs and its tests change. No change to the classification, the dispatch watcher, or any
agent definition.
