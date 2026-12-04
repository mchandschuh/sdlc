---
title: Route answered questions and list needs-user conditions as questions in the dispatch classification (human-questions design, item 5)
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
through the inbox": the dispatcher runs `sdlc question ask` for the classification's `ask` list, carries out
its `carryOut` list and withdraws its `withdraw` list. Those lists come from item 5. Item 1 is WI-0205
(planned), item 2 is WI-0206 (request-only) and item 4 is WI-0173 (accepted in review). Items 3 and 5 were
never filed:

- The planner of WI-0161 wrote both requests on 2026-11-29 at 21:03, could not file them, and flagged WI-0161
  (flag of 21:03:48, still `needs-user`). Its texts are
  `../sdlc-WI-0161-planning/.claude/.scratch/WI-0161/planner-request-item-5-routing.md` and
  `planner-request-item-3-guard.md` beside it; this request restates the first.
- `sdlc work-item list --json` on master (781a4d6e) has no work item for item 5. `.claude/scripts/sdlc-dispatch-preview.mjs`
  has no `ask`, `carryOut` or `withdraw` list. WI-0252 asks only that an open blocking question hold its work
  items ahead of `needs-user`.

Until item 5 is a work item, WI-0161 cannot be planned.

## Required behavior

Implement item 5 of `.docs/human-questions-design.md`, "Route answers and turn needs-user conditions into
questions in the classification", as the design defines it, following the rules of its "Dispatching" section
for answered questions and needs-user conditions:

- the dispatch classification routes answered questions by their action: the `Questions:` prompt line for
  `continue`, the hold of an answered question's work items until the dispatcher or the user has carried it
  out, the `carryOut` list, and the `user` reason;
- it adds the `ask` list, one entry per needs-user condition, and the `withdraw` list;
- the dispatch watcher's signature includes the inbox entries.

## Scope limits

- No change to the `sdlc question` commands (WI-0205, WI-0206), the agent guard (item 3), the dispatcher or
  any agent definition (items 6 to 10), and no change to how an open blocking question holds its work items
  (item 4: WI-0173, and WI-0252).
- The design names items 1 (WI-0205) and 4 (WI-0173) as needed first. A deviation from the design is a decision
  recorded in the plan.
