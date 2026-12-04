---
title: "BUG: dispatch counts an implementer commit that edits a review task's intent as a review round"
priority: high
authoredBy: sdlc-implementer WI-0110
fromRepository: sdlc
---


## Observed need

In the sdlc repository, WI-0110 (branch `WI-0110-stability-improver-agent`) was reviewed twice: 28a3b910
(round 1) and 1d7c55d1 (re-review, decision `changes_requested`, finding WI-0110-30000000_FIND-005). FIND-005
asked the implementer to correct the review task's intent criteria CRIT-001 and CRIT-002 together with
work-item.json, through a scope request for `.docs/work-items/WI-0110/steps/WI-0110-30000000-review.yaml`.
The scope request was approved (fea06e73), and the implementer's commit 51d95f58
(`WI-0110: feat(agents): add the sdlc-stability-improver agent`) changed the implementation record, work-item.json
and only the two intent statements of the review record.

`reviewHistory` in `.claude/scripts/sdlc-dispatch-preview.mjs` treats every commit that touches a review task
record as a review commit ("A commit that touches both records is the reviewer completing the tasks"). It
therefore counted 51d95f58 as review round 3, read the unchanged result decision `changes_requested` of the
round-2 review, and classified WI-0110 as `rework`, round 4, reason `review round 3 requested changes`, instead
of `review`. A fresh implementer was started for work that was already done, and one of the four allowed review
rounds (`reviewRounds` 4) was used without any review: the next real review is the last allowed one, and a
`changes_requested` there sends the work item to needs-user.

Any reviewer finding that asks for a review record correction through a scope request leads to the same
miscount.

## Required behavior

- The classification counts a commit as a review commit only when it is a review: for example, when it
  changes the review task record's `task.result` or `task.status`, or when its subject is the review task's
  governance `commitSubject`. A commit that changes only a review record's `task.intent`, with the
  implementation record, is an implementation commit.
- The decision read for the classification is that of the last commit counted as a review.
- A dispatch test builds a temporary repository with an implementation commit, a review commit requesting
  changes, and an implementation commit that also edits the review record's intent, and asserts stage `review`
  with the round count unchanged; a second test keeps a reviewer commit that changes both records counted as a
  review.

## Scope limits

- Only the review-commit detection of the dispatch classification (and the `merge-as-is` facts that read the
  same history). No change to the scope-request flow, the review task schema, or the round limit.
- Records already on branches are not rewritten.
