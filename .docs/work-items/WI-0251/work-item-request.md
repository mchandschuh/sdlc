---
title: "Dispatch: always start an integrate before a plan-integrate"
priority: urgent
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) during the dispatcher session of
2026-11-30. The user asked that the dispatch classification always prefer `integrate` over
`plan-integrate`.

There is one integrator slot. In `.claude/scripts/sdlc-dispatch-preview.mjs`, `startPlace` gives both
integrator stages the same first place (from WI-0188, which fixed the opposite starvation). Candidates are
sorted by effective priority, then by unblocking weight and count, then by `startPlace`, then by how long an
integrator item has waited, and only then by `START_ORDER`. In `START_ORDER`, `plan-integrate` comes before
`integrate`. So a planning merge with a higher effective priority, more unblocking weight or a longer wait
takes the slot ahead of an integration of completed, reviewed code. In the session, 14 to 15 work items
waited to integrate while 17 to 20 plans waited to be merged. Each planning merge that goes first also moves
master, so pending integrations need more rebases and re-reviews.

The dispatcher cannot change the order itself. Its classification lists only one integrator entry because
the cap has already been applied, so skipping a plan-integrate entry would leave the slot idle rather than
start an integration.

## Required behavior

- Whenever at least one `integrate` candidate can start (integrator cap, integrator lock and
  main-checkout lock allow it), the classification's `start` list gets an `integrate` entry and no
  `plan-integrate` entry, whatever the effective priorities, unblocking weights or waits of the planning
  merges.
- Among `integrate` candidates the existing order (effective priority, unblocking, wait, ID) still decides.
- A `plan-integrate` entry is started only when no `integrate` candidate can start.
- The dispatcher definition and SKILL.md describe the rule wherever they describe the start order.
- Tests in a temporary repository show:
  - an `urgent` plan-integrate loses to a `low` integrate;
  - a plan-integrate starts when no integrate is startable;
  - the order among integrations is unchanged.

## Scope limits

- Only the order between the two integrator stages changes; other stages, caps, urgent reserves and
  locks are unchanged.
- No new configuration option is required. If the planner adds one, the default must be
  integrate-first.
- `sdlc work-item dispatch` must agree with the classification if it orders integrator stages.
- The WI-0188 regression test must keep passing. Its scenario, where an integration is never started
  because planning merges keep arriving, must stay fixed.
