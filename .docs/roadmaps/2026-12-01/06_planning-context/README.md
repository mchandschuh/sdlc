# Phase 06: planning that sees what a change affects

## Milestone

Before it writes a plan that may reach beyond its own files, the planner looks up, in one command, the tests,
test cases, work items and acceptance criteria that the change's paths are traced to; it writes a planning-context
report with a decision for every area of concern; the strategy reviewer checks those decisions; and a planner that
needs a work item that does not exist yet can queue its request and wait for it.

## Purpose

`.docs/planning-context-methodology.md` describes a pre-planning step that searches what the repository already
traces (the `SDLC-TEST-CASE` markers and the work items' `dependsOn`) for the behavior contracts, marker conflicts,
concurrent changes, prerequisites and dependents a plan may miss. Missing them is found out late, by a failing test,
a scope request, a review finding or a merge conflict; the process reviews count such cases (the eighth review of
2026-11-29, issue 2: plans that miss an existing test that asserts what the plan changes). The document's adoption
list names N-1 to N-5; this phase proposes N-2, then N-1 with N-4, then N-5.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0601](0601-work-item-request.md) | List the test-case markers in given paths with their test cases, work items, statuses and acceptance criteria | medium | Nothing. | |
| [0602](0602-work-item-request.md) | A pre-planning context step and report for the planner, checked by the strategy reviewer | medium | 0601; WI-0154 | |
| [0603](0603-work-item-request.md) | Let the planner queue a request draft for a missing prerequisite and wait on the draft | low | 0602 | |

## Before filing

- WI-0154 (active), "Add a pre-plan acceptance stage": the document says the step "would run after the pre-plan
  acceptance stage that WI-0154 (planned) designs, once that stage exists". WI-0154's eight request drafts wait for
  approval on 2026-12-01 (`WI-0154-acceptance-1-guidelines-format.md` to `-8-requesters-read-guidelines.md`).
- WI-0171 (active), "Maintain reverse dependency map": search S-6 becomes one lookup once it lands; request 0602 uses
  it when present and a full scan otherwise.
- WI-0190 (active), "Define the trace rule for changing a test that carries another work item's marker", decides the
  rule behind the `marker-conflict` areas of request 0602.
- WI-0155 (active) changes how `work-item trace` reports misplaced markers, which request 0601 reuses.

## Sources

- `.docs/planning-context-methodology.md`: "What the repository traces today" (facts 1 to 15), "The pre-planning
  step", "The report", "How sdlc-planner consults the report" and "Adoption" (N-1 to N-5).
- `.docs/process-reviews/2026-11-29.md`, eighth review, issue 2.

## Not proposed

- N-3, a schema for the report: the document defers it until the Markdown report has been used on a few work items.
