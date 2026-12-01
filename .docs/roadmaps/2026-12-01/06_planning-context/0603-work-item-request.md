---
title: Let the planner queue a request draft for a missing prerequisite and wait on the draft
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/planning-context-methodology.md`, "How sdlc-planner consults the report": when an area of concern needs a work
item that does not exist yet, the planner can neither file one nor wait for one that has no id (facts 11 and 15), so
it asks the user with `flag`. The process reviews count the cost of plans that wait for unplanned work
(`.docs/process-reviews/2026-11-29.md`, twelfth review, issue 3: three requests that could not be planned yet, six
planner runs and four flags). The document's adoption item N-5: "request drafts for the repository being planned,
queued by the planner, and a planning wait that can name a draft until it is filed".

## Required behavior

- The planner may queue a request draft for a missing prerequisite in the main checkout of the repository the work
  item belongs to, in the draft queue the user approves (`.claude/.scratch/sdlc-work-item-new/requires-approval/`).
- The planner then records a planning wait that names the draft by its key instead of a work-item id, and stops.
- When the draft is filed, the wait names the filed work item from then on and is handled like any other planning
  wait; when the draft is rejected, the waiting work item goes to the user.
- The dispatch classification lists such a work item `blocked`, naming the draft.

## Scope limits

- The planner does not file the request: the user approves or rejects the draft, as for every draft.
- Do not change how drafts are approved, rejected or filed.

## Depends on

Request 0602 of roadmap 2026-12-01 (the pre-planning step whose "new work item" decision this serves).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0603, phase 06 "planning that sees what a change affects".
Reviewed documents: `.docs/planning-context-methodology.md` (facts 11 and 15, "A new work item that must be addressed
first", N-5); `.docs/process-reviews/2026-11-29.md` (twelfth review, issue 3).
