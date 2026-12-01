---
title: A pre-planning context step and report for the planner, checked by the strategy reviewer
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

A plan that misses the tests, open work items and dependents tied to the code it changes is found out late: by a
failing test, a scope request, a review finding or a merge conflict (`.docs/planning-context-methodology.md`,
"Purpose"; `.docs/process-reviews/2026-11-29.md`, eighth review, issue 2, plans that miss an existing test that
asserts what they change). The document describes a pre-planning step with run conditions, searches S-1 to S-6, a
report `.docs/work-items/<ID>/planning-context.md` with one decision per area of concern, and a checklist item for the
strategy reviewer. Its adoption items N-1 and N-4 put them into the definitions.

## Required behavior

As N-1 and N-4 of `.docs/planning-context-methodology.md` describe:

- **N-1.** `.claude/agents/sdlc-planner.md`, with the SKILL.md text on planning, gains the step: after scoping, the
  planner writes down the seed; it runs the step when a seed path is shared with another work item's marked test, the
  tier is `moderate` or `high`, or the request names a dependency; otherwise it states in the Decisions section which
  conditions it checked and that none held. The step runs searches S-1 to S-6 (S-6 with WI-0171's reverse map when
  it exists), writes `.docs/work-items/<ID>/planning-context.md` in the planning
  commit with the header, the searches run and one section per area of concern, and the planner fills each area's
  decision (an additional requirement, a new work item first, or neither) with its reason.
- The report names markers by test-case id and location only and never copies a marker line.
- **N-4.** The strategy reviewer's checklist gains an item: every area of concern has a decision and a reason, every
  "additional requirement" decision appears as a requirement, and every "new work item" decision appears as a
  `dependsOn` entry, a planning wait or a flag.

This request adds, beyond N-1 and N-4: search S-2 uses the command of request 0601 (N-2), and
`tests/agent-definitions.test.ts` is updated where it pins definition text.

## Scope limits

- The step only finds candidates; it does not change the seed, write requirements or declare dependencies.
- The report lives in the work item's directory, never under `steps/` or `strategy-review/`, and is committed only
  with the planning commit.
- No schema for the report (N-3 is deferred).

## Depends on

- Request 0601 of roadmap 2026-12-01 (the marker lookup command).
- WI-0154 (active on 2026-12-01), the pre-plan acceptance stage, after which the document places the step.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0602, phase 06 "planning that sees what a change affects".
Reviewed documents: `.docs/planning-context-methodology.md` ("The pre-planning step", "The report", "How
sdlc-planner consults the report", N-1, N-4); `.docs/process-reviews/2026-11-29.md` (eighth review, issue 2).
