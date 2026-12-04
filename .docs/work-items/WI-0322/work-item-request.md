---
title: "Add sdlc work-item plan-currency: report what landed on the primary branch since a plan that the plan or its tests depend on"
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-07 "Plans and requirements overtaken by later landings".

A plan is written against the primary branch as it was when the planner read it. By the time an implementer or a
reviewer works on it, other work items have landed, and the conflict with them is found late, at review, at rebase or
when the work stops for a decision. Evidence from `.docs/process-reviews/2026-12-01.md`, issue "Work that waited met rules
that landed while it waited" (seven work items in the table):

- WI-0242: WI-0121 defined a re-pin after the plan; review round 2 (FIND-006, required) found a modified test without a
  marker, fixed in round 3.
- WI-0235: WI-0150 changed `work-item new` 107 minutes after its planning commit; strategy review SR-1 (required)
  came 23 hours after the plan was written.
- WI-0127: WI-0232 and WI-0128 added callers that release a lock without an owner; 8 tests failed after the rebase and
  the handoff took a scope request for two files.
- WI-0118: WI-0187 added a hook notice that its requirements exclude; it has been flagged for the user since
  2026-11-30T18:45.
- WI-0160, WI-0154 and WI-0194: WI-0232 forbade agents to run the command their plans tell them to run.

`.docs/process-reviews/2026-11-29.md`, issue "A re-review after a rebase without a conflict found a required defect that
every gate passed", is the same case: WI-0090's branch added a temporary directory that WI-0080, merged after the branch
was cut, requires to be registered.

What exists does not look at this. `STATE overlap` (`.claude/scripts/sdlc-orchestrator-state.mjs`) compares the
`ownedPaths` of a plan with plans that merged since the planning branch was cut, once, at the planning merge. WI-0171
(active) records which work items depend on which. WI-0259 (planned) defines how an amended requirement is traced.
None reports, when the implementer starts or the reviewer begins, what landed on the primary branch since the plan.

## Required behavior

- `sdlc work-item plan-currency --work-item <ID> [--json]` reads, without changing anything, the committed trees of the
  primary branch and of the work item's context branch, takes as its baseline the primary-branch commit at which the
  work item's plan landed (the commit that first added its `work-item.json` there), and lists the commits on the primary
  branch since the baseline, reporting:
  - `touched-path`: a commit that changed a path inside an `ownedPaths` of any of the work item's tasks, a path named in
    a task's `references.required`, or a test file recorded in a `testImplementations` entry or named by the test
    strategy, with the commit, subject and path;
  - `overlapping-work-item`: a work item whose `work-item.json` became `complete` on the primary branch since the
    baseline, and whose tasks' `ownedPaths` overlap this work item's, with its identifier, title and the overlapping
    paths;
  - `plan-record-changed`: the work item's own `work-item.json`, request or task records changed on the primary branch
    since the baseline.
- It exits 0 without findings and 1 with any, follows the command help standard, has a response schema, and is listed in
  SKILL.md. The sdlc-implementer definition runs it before the first change and the sdlc-reviewer definition before each
  review round, and each reads the findings as input: a finding is a place to look, not a defect.

## Scope limits

- A report only; it rebases, blocks and flags nothing and is not wired into a hook (that is the later request, draft key
  `WI-0168-implementer-wire-reliability-checks`). It judges nothing about whether a landing conflicts with the plan.
- It is not the pre-planning context step of roadmap `.docs/roadmaps/2026-12-01/` (requests 0601 to 0603, proposals that
  are not work items): it reads a plan that exists, after it landed, and does not list test-case markers. It does not
  replace `STATE overlap`, WI-0171's map or WI-0259's process.
- It reads only committed trees and Git history of the repository it runs in; no other repository, no network.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
