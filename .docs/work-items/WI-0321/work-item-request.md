---
title: "Add sdlc work-item paths-check: report the paths a context branch changes outside its tasks' ownedPaths or inside a non-goal's forbiddenFileWrites"
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-03 "Work outside its boundary", which threatens both the system going off
the rails and sticking to the repository vision.

The boundary of a work item is its tasks' `ownedPaths` and the non-goals' `forbiddenFileWrites`. Nothing compares the
paths a branch changes with them before the branch merges.

- `.claude/agents/sdlc-reviewer.md` requires that "every changed path is inside ownedPaths"; the reviewer checks it by
  reading the diff. `STATE scope-check` checks only the paths of a scope request. `SKILL.md`, section 7, says of schema
  changes that no hook or merge-time check inspects them: "What keeps such a change off the primary branch is the
  review".
- `.docs/process-reviews/2026-11-29.md`, issues "An agent removed the origin URL of the shared repository" (a planner's
  probe changed the shared repository's configuration; four work items stopped or flagged), "An implementer stopped
  processes by name across the machine" and "Launching llm changed a tracked file in the sdlc main checkout and stopped
  every integration for 10 minutes": agents acting outside the worktree and the paths that belong to them.
- `.docs/agentic-sandboxing-phases.md`, phase 4, proposes a merge manifest that lists the changed paths of a branch;
  `sdlc work-item merge-check` (roadmap `.docs/roadmaps/2026-12-01/`, request 1102) proposes a report that includes them
  and is not a work item.

## Required behavior

- `sdlc work-item paths-check --work-item <ID> [--json]` reads, without changing anything, the work item's context
  branch and the primary branch, lists `git diff --name-status <primary>...<context branch>`, and reports for each
  changed path:
  - whether it is inside the `ownedPaths` of at least one of the work item's tasks, counting the paths that an approval
    commit `<ID>: scope: extend ownedPaths of <taskUid>` added;
  - whether it is inside a `forbiddenFileWrites` entry of a non-goal, and whether a scope-request approval commit granted
    it as a forbidden path (the grant rule of SKILL.md section 6);
  - for a rename, both sides.
- The path matching is the matching `STATE scope-check` uses, so there is one rule for what an entry covers. The plan
  states how the lifecycle files that every stage writes (`work-item.json` status, the task records of the stage that
  owns them) are treated, and the command reports no finding for them under that rule.
- It exits 0 when every changed path is owned and none is forbidden without a grant, and 1 otherwise, naming each path
  with the task or non-goal entry involved. It follows the command help standard, has a response schema, and is listed
  in SKILL.md. The sdlc-reviewer and sdlc-integrator definitions name it for the ownership step.

## Scope limits

- A report only; it merges nothing and is not wired into a hook or the integrator (that is the later request, draft key
  `WI-0168-implementer-wire-reliability-checks`).
- It is not `work-item merge-check`: it reports no statuses, review decisions, dependencies or release impact, and checks
  no content of any changed file. That check may call this one.
- It does not change what a scope request may add, the `ownedPaths` rules, or `STATE scope-check`.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
