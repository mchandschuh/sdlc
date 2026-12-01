---
title: Close a work item on the user's answer through a close stage of the integrator
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/human-questions-design.md` (WI-0123) reports, from the third review of 2026-11-29 (issue 1), answers that
name a step no agent may carry out, so that the user does it by hand; "close as duplicate" for WI-0075 is one. The
design gives the answer action `close` (with an optional `duplicateOf`) to the integrator, in a new dispatch stage
`close`, because the integrator already changes the primary branch under the integrator lock. Its proposed work item
8, "Close a work item on the user's answer", builds that stage.

## Required behavior

As item 8 of `.docs/human-questions-design.md` describes:

- The dispatch classification gives a work item with an answered question whose action is `close` the stage
  `close`, which starts the integrator with the question id in its prompt.
- The integrator definition gains the stage: under the integrator lock it runs `sdlc work-item withdraw` for a work
  item without a context branch, or `sdlc work-item abandon` for a started one, with the reason and the question id,
  then resolves the question.
- The agent guard lets the integrator run those two commands.

## Scope limits

- Only an answered `close` question starts the stage; no agent closes a work item on its own judgment.
- Do not change what `withdraw` and `abandon` do.

## Depends on

- Request 0202 of roadmap 2026-12-01 (agents ask through the inbox) and design item 5 (answer routing; the request
  draft `WI-0161-steward-question-answer-routing.md` on 2026-12-01).
- WI-0143 (`sdlc work-item withdraw`) and WI-0135 (abandon a work item) complete; both were active on 2026-12-01.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0203, phase 02 "questions that never stop dispatching".
Reviewed document: `.docs/human-questions-design.md` ("Action kinds and their executors", "The three actions of the
request", proposed item 8).
