---
title: Add sdlc work-item merge-check, a read-only report on whether a context branch may be merged
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

The reviewer and integrator definitions run `sdlc work-item merge-check --work-item <ID>` "if this build registers
it", and it does not: every one of the fourteen process reviews in `.docs/process-reviews/2026-11-29.md` records that
`merge-check` is not registered, from the fourth review on adding that the integrator reports or review records say
so.
`.docs/agentic-sandboxing-phases.md`, phase 4, describes a merge manifest that a merge check generates (source and
target branches, merge base, source head, changed paths, completeness and review results, expected release impact),
and `.docs/agentic-completeness-phases.md`, phase 7, the conditions merge checks reject.

## Required behavior

- `sdlc work-item merge-check --work-item <ID> [--json]` reads, without changing anything, the work item's context
  branch and the primary branch and reports:
  - the merge base, the branch tip, whether the branch is up to date with the primary branch, and the changed paths;
  - whether every changed path is inside the ownedPaths of the work item's tasks (paths a scope-request approval
    granted included) and outside every `forbiddenFileWrites` entry of its non-goals;
  - the work item's and its tasks' statuses on the context branch, and the latest review decision;
  - the result of `work-item validate` and `work-item trace` for the work item;
  - the work item's declared dependencies and whether each is complete;
  - the release impact the work item declares.
- It gives a decision (mergeable or not) with every blocking finding, exits 1 when not mergeable, follows the
  command help standard, has a response schema, and is listed in SKILL.md (and removed from its section 9).

## Scope limits

- A report only: it merges nothing and is not wired into a hook. The reviewer and integrator definitions already run
  it when it is registered; whether a failure blocks a merge is decided in a later work item.
- No receipts, commit trailers or hosted checks.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1102, phase 11 "readiness, merge and completion reports".
Reviewed documents: `.docs/agentic-sandboxing-phases.md` (phase 4, "Merge manifest");
`.docs/agentic-completeness-phases.md` (phase 7); `.docs/process-reviews/2026-11-29.md` ("Gate behavior").
