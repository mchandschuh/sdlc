---
title: "Add sdlc work-item evidence-check: report whether the recorded evidence of a work item is complete and current at the branch tip"
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-02 "Completion accepted on missing, stale or open evidence".

A work item is accepted when its implementation result and its review record say so. Nothing derives from the branch
whether that evidence is complete, or whether it is older than the code it covers.

- `.docs/process-reviews/2026-11-29.md`, issue "Lesser findings left `open` on an accepted review": WI-0061's accepted
  review has 10 findings with status `open` (2 advisory, 8 informational) and WI-0044's has 10; the same issue recurs with
  4 of 9 and 8 of 19 accepted reviews checked. The review schema allows the finding statuses `open`, `resolved` and
  `waived` (`schemas/sdlc-task-review/v1/sdlc-task-review.schema.json`), and the schema does not tie the decision
  `accepted` to them.
- The same file, issue "A re-review after a rebase without a conflict found a required defect that every gate passed"
  (WI-0090, FIND-003), and issue "An accepted review with a criterion that failed as written" (WI-0077
  REQ_003_AC_001, recorded `failed` in the execution and `satisfied` in the review).
- `.docs/agentic-completeness-phases.md`, "Distinct facts and gates" and phase 6, "Execution, review, validation, and
  freshness closure", ask for evidence that is current; `sdlc work-item trace` checks that a test case has a
  marker, an implementation entry and an execution, and checks nothing about when the evidence was recorded.

## Required behavior

- `sdlc work-item evidence-check --work-item <ID> [--json]` reads, without changing anything, the work item's records on
  the branch it runs on (HEAD) and the Git history of that branch, and reports each of these as a finding with the path
  and its remediation:
  - `open-finding-on-accepted-review`: the latest review result of the work item has the decision `accepted` and a
    finding whose status is `open`, with its identifier and severity;
  - `criterion-not-evaluated`: an acceptance criterion of `work-item.json` that the latest review result does not
    evaluate;
  - `evidence-stale`: for each implementation and review task record that has a result, the commit that last changed
    the record is older than a later commit on the branch that changes a path outside `.docs/work-items/<ID>/`;
  - `trace-gap`: the gap count of `sdlc work-item trace` for the work item, with the command to run (the check reuses
    that result and does not recompute it).
- It exits 0 with no finding and 1 with any finding, follows the command help standard, has a response schema, and is
  listed in SKILL.md. The sdlc-reviewer definition names it for the review's evidence step and the sdlc-implementer
  definition for the step before it sets a task `implemented`.

## Scope limits

- A report only; it decides no lifecycle transition and is not wired into a hook or an agent's gate (that is the later
  request, draft key `WI-0168-implementer-wire-reliability-checks`).
- It is not `work-item completion-check` (roadmap `.docs/roadmaps/2026-12-01/`, request 1103, a proposal that is not a work
  item): it does not derive completion eligibility, dependencies or merge state. That check may call this one.
- It changes no record, no schema and no review rule, and does not change how reviewers set finding statuses; it reports
  the state they left.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
