# Phase 10: inference steps outside Claude agents

## Milestone

Scoping, planning, strategy review and code review are each a deterministic sdlc command that gathers the context,
makes one structured inference call through the llm harness, validates the reply and writes and commits the
records; only implementation, conflict resolution and the steward's judgment remain multi-turn Claude agents.

## Purpose

`.docs/llm-modularization.md` (WI-0113) found planning plus strategy review to cost more output tokens than
implementation for every work item that reached implementation (P4), much of the planner's output to be mechanical,
and re-reviews to cost three quarters of first reviews while rarely finding anything (P10). It proposes that sdlc
code gather the context, make one structured call through the harness in `~/src/github/llm` (request bundles under a
proposed `.llm/requests/`, `completeRequest`, an `outputSchema`), and write the records. Its suggested order (section
5) after the deterministic components of phase 07: the bundle location and a first small inference component (C2);
then C1 with C4 to C6 replacing the planner, and C7 replacing the strategy reviewer; last C12 and C13 for review.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [1001](1001-work-item-request.md) | Keep sdlc's inference request bundles in the repository and scope a work item with one structured call | low | Phase 07 (0702) | |
| [1002](1002-work-item-request.md) | Plan a written request with sdlc work-item plan instead of the planner agent | low | 1001 | |
| [1003](1003-work-item-request.md) | Review a plan's test strategy with one structured call and deterministic checks | low | 1002 | |
| [1004](1004-work-item-request.md) | Review a work item's code with one structured call and record the review with a command | low | 0701, 1003 | |

## Before filing

- WI-0154 (active) designs a pre-plan acceptance stage, and its request drafts (waiting for approval on 2026-12-01)
  add an acceptor agent and repository guidelines; requests 1001 and 1002 change the planning that follows that
  stage.
- WI-0098 (complete) records complexity ratings in `work-item.json`, which request 1001 produces.
- The harness lives outside this repository. Check its interface (`llm req`, `completeRequest`, request directories,
  providers) again before filing: the document describes it as read on WI-0113's branch.

## Sources

- `.docs/llm-modularization.md`: sections 1 (P3, P4, P5, P10), 2, 3, 4 (C1, C2, C4 to C7, C12, C13) and 5.

## Not proposed

- C11, the scope-request review as one call: the document offers it as an alternative first component to C2; it
  can follow request 1001 the same way.
- C14's ranking call and C16 (the implementer stays a Claude agent).
- Running the implementer on a cheaper model for documentation-only work items: the document mentions it as a
  possibility, not a component.
