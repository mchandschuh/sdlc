---
title: Review a work item's code with one structured call and record the review with a command
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), portion P10: running the suite and the trace gate is already deterministic,
and what stays inference is judging the code against the requirements and non-goals. Re-reviews were costly in the
first review of 2026-11-29: 10 re-reviews used 282,263 output tokens, three quarters of what 10 first reviews used,
and rarely found anything. Components C12 (`work-item-code-review`, one structured call per round with the diff, the
requirements, the strategy and the trace report) and C13 (`sdlc work-item record-review`, which writes the review
result and the status changes and commits them) are the last step of the document's suggested order.

## Required behavior

As C12 and C13 describe:

- A review command runs the trace gate and the gates (request 0701 of roadmap 2026-12-01), makes one code-review call
  with the diff, the requirements, acceptance criteria and non-goals, the test strategy, the trace report and the gate
  results, and validates the reply (findings with priorities) against an output schema.
- `sdlc work-item record-review --work-item <ID>` writes the review result from those findings and results, sets the
  statuses `complete` when no `high` finding remains or leaves them for rework, and commits with the review task's
  subject.
- For a re-review, code first narrows the question to the hunks that both work items changed (portion P10).

This request adds, beyond C12 and C13: the classification starts the command for stage `review` in place of the
reviewer agent, behind a configuration switch.

## Scope limits

- The reviewer's independence holds: a different request from the implementation, which sees the diff and the
  records, not the implementer's reasoning.
- Do not change the review rounds, their limits, or when a re-review is required.

## Depends on

Request 0701 (gates with one command) and request 1003 (strategy review by one call) of roadmap 2026-12-01; the
document places review last, "once the earlier components have shown what a single structured call can judge
reliably".

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1004, phase 10 "inference steps outside Claude agents".
Reviewed document: `.docs/llm-modularization.md` (P10, C12, C13, section 5).
