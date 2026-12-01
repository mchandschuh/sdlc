---
title: Review a plan's test strategy with one structured call and deterministic checks
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), portion P5: the strategy review works, and its checklist items 4
(groundedness) and 7 (identity and references) are mechanical checks that `sdlc work-item validate` partly makes
already. Component C7 proposes one structured call, `work-item-strategy-review`, for the judgment items (checklist
items 1, 2, 3, 5, 6 and 8: coverage, negative cases, proportion, determinism), with code writing and committing
`round-<n>.json`, and C7a, the mechanical items in an extended `sdlc work-item validate`.

## Required behavior

As C7 and C7a describe:

- `sdlc work-item validate` reports, as findings, the mechanical parts of checklist items 4 and 7 that it does not
  check today.
- A command reviews one planning commit: it runs those checks, makes the strategy-review call with the plan, the
  request and the trace inputs, validates the reply against an output schema, writes
  `strategy-review/round-<n>.json` naming the reviewed commit, and commits it on the planning branch.
- Rounds, their limits, the planner's decline of out-of-proportion findings and the verdicts keep their meaning.

This request adds, beyond C7 and C7a: the classification starts the command for stage `strategy-review` in place of
the strategy reviewer agent, behind a configuration switch.

## Scope limits

- Do not change the checklist's content, only who evaluates each item.
- The reviewer stays independent of the planner: a different request bundle and prompt.

## Depends on

Request 1002 of roadmap 2026-12-01 (planning by command), whose plans this reviews first.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1003, phase 10 "inference steps outside Claude agents".
Reviewed document: `.docs/llm-modularization.md` (P5, C7, C7a, section 5).
