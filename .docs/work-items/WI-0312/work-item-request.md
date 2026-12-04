---
title: Agent guard rules for the sdlc question commands (human-questions design, item 3)
priority: medium
authoredBy: sdlc-steward WI-0161
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the process review of 2026-11-30, second
review (`.docs/process-reviews/2026-11-30.md`, issue 1). All times are UTC.

The dispatcher asks the user with a call that returns only when the user answers, so an open question stops
all dispatching. On 2026-11-30 from 18:43:15 to 20:36:46 a question was open for 3,934 of 6,811 seconds
(58 %), and at 20:26:18 the user told the dispatcher not to ask questions for four hours.

WI-0161 ("Prevent needs-user items from blocking dispatch") is the fix. The user chose its Decision C: it
builds on the human-questions inbox that WI-0123 designed (`.docs/human-questions-design.md`, on master; WI-0123
is complete). In that design's "Proposed implementation work items", WI-0161 is item 6, "The dispatcher asks
through the inbox", which needs items 2, 3 and 5 first. Item 1 is WI-0205 (planned), item 2 is WI-0206
(request-only) and item 4 is WI-0173 (accepted in review). Items 3 and 5 were never filed:

- The planner of WI-0161 wrote both requests on 2026-11-29 at 21:03, could not file them, and flagged WI-0161
  (flag of 21:03:48, still `needs-user`). Its texts are
  `../sdlc-WI-0161-planning/.claude/.scratch/WI-0161/planner-request-item-3-guard.md` and
  `planner-request-item-5-routing.md` beside it; this request restates the first.
- `sdlc work-item list --json` on master (781a4d6e) has no work item for item 3, and no request or
  work-item.json names guard rules for `sdlc question`.

Until item 3 is a work item, WI-0161 cannot be planned.

## Required behavior

Implement item 3 of `.docs/human-questions-design.md`, "Agent guard rules for the inbox commands", as the design
defines it: the agent guard treats `sdlc question ask`, `answer`, `resolve` and `withdraw` as commands that
change repository state, and allows each only to the agents and the dispatcher that the "Who runs it" column
of the design's "Commands" section names; every other guard rule stays as it is.

## Scope limits

- Guard rules only: no change to the `sdlc question` commands themselves (WI-0205, WI-0206), the dispatch
  classification, the dispatch watcher, the dispatcher or any other agent definition (items 4 to 10).
- The design names item 2 (WI-0206) as needed first. A deviation from the design is a decision recorded in the
  plan.
