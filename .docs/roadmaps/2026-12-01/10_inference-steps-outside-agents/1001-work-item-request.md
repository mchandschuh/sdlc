---
title: Keep sdlc's inference request bundles in the repository and scope a work item with one structured call
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), portion P3: the planner's scoping records a tier only in the orchestrator
state, and the upgrade criteria fire for most work items; in the ninth review of 2026-11-29, 13 of 20 planned work
items asked for the upgrade, and the first run that only asks for it costs 1,420 to 3,585 output tokens before the
upgraded run reads the request and the code again. The document's suggested order (section 5, step 2) starts the
inference components with "the bundle location (`.llm/requests/` (proposed)) and a first, small inference component
that is easy to judge: C2, `sdlc work-item scope`".

## Required behavior

As the document's section 2 and component C2 describe:

- sdlc keeps its request bundles in the repository, under `.llm/requests/<name>/`, and the llm harness is configured
  to find them.
- `sdlc work-item scope --work-item <ID>` applies the mechanical tier criteria in code (for example, the request names
  a schema, hook or guard path), makes one structured call (`work-item-scope`) for the rest, validates the reply
  against its output schema, and commits the result (tier with the criteria that apply, scope and non-goals, likely
  owned paths, candidate dependencies) to the planning branch.
- The planner reads the committed scope instead of scoping again, and the run that only asks for the upgrade is no
  longer needed.

This request adds, beyond C2: the command gathers its context with request 0702 of roadmap 2026-12-01, and a reply
that fails validation is fed back once, a second failure flagging the work item, as the document describes for C1.

## Scope limits

- Planning itself stays with the planner (request 1002).
- No change to the strategy review or the tiers' budgets.

## Depends on

Request 0702 of roadmap 2026-12-01 (a stage's context as one JSON document).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1001, phase 10 "inference steps outside Claude agents".
Reviewed document: `.docs/llm-modularization.md` (P3, section 2, C2, section 5).
