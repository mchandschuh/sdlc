---
title: Carry out the user's decision to merge a work item past its review-round limit
priority: medium
---

## Observed need

Repository: sdlc. Sources: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`), the dispatcher
session that started at 2026-11-29T00:31:47Z, the dispatch classification at 03:13Z, and the process reviews of
2026-11-29 (third review, issue 1 and proposal P13; fourth review, issue 1). All times are UTC on 2026-11-29.

Two work items ended their last allowed review round with `changes_requested`, and the user decided for each
that it is to be merged as it is:

| Work item | Open finding | User's decision | State at 03:13 |
| --- | --- | --- | --- |
| WI-0051 | FIND-009, now tracked as WI-0125 | 01:14:25, merge as is and track the finding separately | `needs-user`, "review round 2 still requests changes" |
| WI-0050 | FIND-012, the time limit of the work item's own test under load | 01:41:20, merge as is | `needs-user`, "review round 3 still requests changes" |

Nothing in the process can carry out that decision. The classification keeps a work item `needs-user` while its
latest review record says `changes_requested` at the round limit. The dispatcher writes no file. No agent may
change another agent's review record. The two ways open today are both wrong for the purpose:

- a person rewrites the reviewer's record to `accepted`, which makes the record say that the reviewer accepted
  what it did not, and leaves no trace that the decision was the user's;
- the user raises `reviewRounds` in the configuration, which changes the limit for every work item.

Both work items were still waiting 119 and 92 minutes after the user's answers. The user was asked about them
three times (01:11:47, 01:38:27, 02:51:23). At 02:52:53 the user wrote in the dispatcher session: "we need a
process improvement to handle the blocked case in WI-0050 and WI-0051." At 02:53:27 the user asked whether
proposal P13 had been created as a work item. It had not; this request is that work item.

## Required behavior

- When the user has decided that a work item whose last allowed review round ended with `changes_requested` is
  to be merged as it is, one command records the decision: the work item, the review record it applies to, the
  findings the user accepts as open, the reason, and that the user made it.
- With a recorded decision the work item leaves `needs-user` and reaches the integrator. Without one,
  everything behaves as today.
- The reviewer's record is never changed to carry the decision. It stays as the reviewer committed it.
- The decision is part of the repository's history: the merge commit, or a record committed with the merge,
  names the user's decision, its reason, and every finding that was still open.
- A decision covers one work item and the one review record it names. A later review record that requests
  changes is not covered by it.
- Only a decision of the user may be recorded. No agent records one on its own judgment. The dispatcher may
  run the command only to carry out an answer the user gave it, and the `needs-user` reason of such a work
  item names the command, so that the answer can be carried out without a hand edit.
- Every other gate still applies to the work item: the integrator's gates, the trace gate, and the re-review
  after a conflicted rebase.

## Scope limits

- The mechanism is the user's choice and is not made by this request or by the planner. Two were put to the
  user at 02:53:01 and neither was chosen:
  - a recorded override: a command of the orchestrator state script records the decision, the classification
    treats the work item as accepted, and the integrator copies the decision into the merge commit;
  - an extra review round that the user grants for one work item, in which a reviewer records the user's
    waiver of the named findings and accepts if no other high finding remains.

  The first lets a work item merge without a reviewer's acceptance, by the user's word; that changes the
  independent-review rule for that work item, and only the user can approve it. If the user's choice is not
  known when planning starts, the planner asks for it and plans nothing until it is given.
- No change to `reviewRounds` or to any other value in `.claude/sdlc-orchestrator.json`.
- Not a general way to skip a gate: only the case of the review-round limit.
- Closing a work item as a duplicate (WI-0075) is a different missing step and is not part of this.
- WI-0123 plans a questions inbox and, in general terms, how an answer reaches something that may carry it
  out. This request is the one concrete case that is blocked today and does not wait for that design to be
  implemented.
- Tests use temporary repositories and temporary orchestrator state, never the live event log or the
  repository's own `.docs` data.
