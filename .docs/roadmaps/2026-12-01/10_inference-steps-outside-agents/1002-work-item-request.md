---
title: Plan a written request with sdlc work-item plan instead of the planner agent
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), portion P4: planning is correct but costly. In the first review of
2026-11-29, planning plus strategy review used more output tokens than implementation for every work item that
reached implementation (WI-0063: 270,857 against 58,670), and much of what the planner writes is mechanical
(identifiers, the digest, task envelopes, governance blocks, validation procedures, the review task). Component C1
proposes `sdlc work-item plan --work-item <ID>` (the request's alternative name is `sdlc work-item expand`): a
deterministic driver of C2 (scope), C3 (context), C4 (requirements call), C5 (test-strategy call) and C6 (record
assembly, validation and commit).

## Required behavior

As C1, C4, C5 and C6 of the document describe:

- `sdlc work-item plan --work-item <ID>` creates or reuses the planning worktree, runs the scope step (request 1001)
  and commits its result, gathers the context, makes the requirements call (`work-item-requirements`) and the
  test-strategy call (`work-item-test-strategy`), each with an output schema, and assembles `work-item.json`, the
  digest, canonical identifiers, the task envelopes, governance, validation procedures and the review task from the
  replies and fixed templates.
- It runs `sdlc work-item validate` before its commit; a validation failure is fed back to the failing call once, and
  a second failure flags the work item.
- Each step commits or validates its output, so a run interrupted between steps resumes from what is committed.
- Its commit goes to strategy review as a plan does today; `plan-revise` reruns it with the findings as input.
- It is started in the background after `sdlc work-item new` commits a request; the dispatcher process (request 0704
  of roadmap 2026-12-01) is the fallback that starts plans for requests filed while nothing was running.

This request adds, beyond the document: a configuration switch keeps the planner agent in use until the command has
been proven on a few work items.

## Scope limits

- The planning rules stay as they are: proportion, budgets per tier, requirements traced to sentences of the request.
- No change to the strategy review (request 1003).

## Depends on

Request 1001 of roadmap 2026-12-01 (bundle location and scope).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1002, phase 10 "inference steps outside Claude agents".
Reviewed document: `.docs/llm-modularization.md` (P4, C1, C4 to C6, "How the request's two examples fit together",
section 5).
