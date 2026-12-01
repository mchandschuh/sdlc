---
title: Carry out a "merge as is" answer from the human-questions inbox
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

When the last allowed review round of a work item requests changes, the user may decide to merge it as it is.
`.docs/human-questions-design.md` (WI-0123) cites "merge as is" for WI-0051 and WI-0050 among the answers the user had
to carry out by hand (third review of 2026-11-29, issue 1). The design gives the answer action `merge-as-is` (with
the open findings) to the dispatcher, which runs WI-0131's decision command with the question id as the reference of
the user's decision; until that command exists, the option carries the action `user`. Its proposed work item 9,
"Carry out 'merge as is' from the inbox", connects the two.

## Required behavior

As item 9 of `.docs/human-questions-design.md` describes:

- For an answered question whose action is `merge-as-is`, the classification's `carryOut` entry names WI-0131's
  decision command with the work item, the review record, the open findings from the action and the question id.
- The dispatcher definition runs that command and then resolves the question; the integrator then merges the work
  item as WI-0131 provides and names the decision in the merge commit.

This request adds, beyond item 9: the round-limit question that the classification asks offers "merge as it is"
with the action `merge-as-is`. The design gives that option the action `user` only while WI-0131's command does not
exist, and WI-0131 is complete.

## Scope limits

- The reviewer's record is not changed.
- Do not change WI-0131's decision command or the integrator's merge rule.

## Depends on

- Request 0201 of roadmap 2026-12-01 (the dispatcher asks through the inbox).
- WI-0131, "Carry out the user's decision to merge a work item past its review-round limit" (complete on
  2026-12-01).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0204, phase 02 "questions that never stop dispatching".
Reviewed document: `.docs/human-questions-design.md` ("The three actions of the request", proposed item 9).
