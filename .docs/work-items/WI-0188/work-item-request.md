---
title: "BUG: the dispatch start order never starts an integration while planning merges of the same priority keep arriving"
priority: high
---

## Observed need

Repository: sdlc. Evidence: the orchestrator event log (`<git-common-dir>/sdlc-orchestrator/events.jsonl`)
of 2026-11-29; all times are UTC.

The dispatch start list sorts its candidates by priority, then by `START_ORDER`, then by work-item id
(`.claude/scripts/sdlc-dispatch-preview.mjs`). `START_ORDER` puts `plan-integrate` before `integrate`, and one
integrator serves both stages. While requests keep arriving, a planning merge of a priority is always ready,
so an accepted work item of the same priority is never started.

- The last integration of a `medium` work item that the start list began is WI-0097, claimed at 17:30:24.
  From then to 19:20:00 there are 33 `plan-integrate` claims (25 `medium`, 4 `high`, 4 `urgent`) and 16
  `integrate` claims: 11 `urgent`, 4 `high`, and one `medium` (WI-0060, 18:05:20) made by a session the user
  started in that work item's worktree.
- Work items in stage `integrate`: 6 at 17:04, 13 at 18:14, 21 at 19:10, 22 at 19:20 (20 of them `medium`).
- The oldest have waited since their review was accepted: WI-0100 (16:37), WI-0103 (16:50), WI-0101 (16:58),
  WI-0099 (17:11), WI-0105 (17:17), WI-0104 (17:19).
- From 18:49:25 to 19:02:03 the integrator slot went to nine planning-merge runs of `medium` work items and
  one integration (WI-0142, `high`), while 12 or more `medium` work items waited in `integrate`.

What it costs:

- WI-0149 (`urgent`) is `blocked` on WI-0099 (`medium`), which waits in `integrate`.
- WI-0119, which replaces this script, is `blocked` on WI-0097, WI-0099, WI-0110 and WI-0111, which all wait
  in `integrate`.
- WI-0104 to WI-0107 remove false suite failures that every agent still meets; they have waited since 17:17
  to 18:13.
- A branch that waits falls behind the primary branch. Each landing in between can turn its rebase into a
  conflict and a re-review: the event log has 5 `rereview` events from 18:13 to 19:05.

The comment above `START_ORDER` says the order "finishes what is closest to done first so worktrees and caps
are freed early". By that rule `integrate` is closer to done than `plan-integrate`: it completes a work item
and removes a context worktree, and a planning merge adds a work item to the `implement` queue (25 at 19:20).

The process review of 18:13 recorded this as watch item W46; the queue has grown by nine since.

## Required behavior

- Within one priority, a work item in stage `integrate` is started although work items of that priority keep
  arriving in `plan-integrate`: neither stage can keep the other from ever starting.
- Priority still decides first, as WI-0073 requires, and the order of the other stages is unchanged.
- The comment in the script, and any document that states the stage order, say what the rule is.
- A test on a fixture with an integrator cap of 1 and work items of one priority in both stages shows that
  `integrate` items are started while `plan-integrate` items remain, and that `plan-integrate` items are
  still started.
- If `sdlc work-item dispatch` carries a start order when this is implemented, it follows the same rule
  (WI-0119 requires that command to reproduce the script's start order).

## Scope limits

- The integrator cap and the priorities of waiting work items are the user's; this work item changes neither.
- No priority inheritance: a dependency of an `urgent` work item keeps its own priority.
- The re-review rule (WI-0122) and the repeated gates after a record-only landing (WI-0128) are separate
  work items.
- The choice between the possible rules (integrations first, alternating, or by waiting time) is for the plan.
