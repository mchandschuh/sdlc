---
title: Record the integrator's pre-rebase base so an interrupted integration keeps its re-review
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agent-resumability.md` (WI-0116), observation O4, "An interrupted integrator can skip the re-review check":
the integrator notes the old base before rebasing and keeps it only "for the rest of the stage". If it is killed
after the rebase finished and before it recorded a re-review, the next integrator finds the primary branch already an
ancestor of the branch and goes straight on; the re-review the rebase required is skipped, and the branch can be
merged without it. Approach B of the document closes it: "the integrator records the old base in the item state
before rebasing".

Since that document, WI-0122 (complete) requires a re-review only when the rebase stopped on a conflict. The gap
remains for that case: an integrator killed after resolving a conflicted rebase and before `STATE rereview` leaves no
trace that the rebase stopped.

## Required behavior

- Before it rebases a context branch, the integrator records in the work item's orchestrator state the branch tip
  and the primary-branch commit it rebases from.
- The record also notes when the rebase stopped on a conflict, and the files whose conflicts were resolved, before
  the rebase is continued.
- A later integrator that finds such a record for the branch's current tip applies the re-review rule to it as if it
  had made the rebase itself, and the record is cleared when the re-review is recorded or the branch is merged.

## Scope limits

- Do not change when a re-review is required (WI-0122's rule) or who performs it.
- The record is runtime state; nothing is committed for it.

## Depends on

Nothing. Confirm O4 against the current integrator definition first: the document describes the code at WI-0116's
start commit `fdaf69e`.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0302, phase 03 "interruption-safe agents".
Reviewed document: `.docs/agent-resumability.md`, sections 1.6 (`integrate` row), 1.9 (O4) and 3 (approach B).
