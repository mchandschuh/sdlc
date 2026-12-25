---
title: Reconcile agent runs that have no recorded end
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0375
---

## Observed need

Crashed or killed runs have no end record. If they are missing from the metrics, an agent definition that fails more often looks better
than it is.

## Required behavior

- Implement recommendation D of the metrics design: one idempotent reconciliation, run when a stale claim is cleared and at every launch,
  and available as `sdlc usage reconcile`.
- A started run whose claim is gone or stale gets an end with the outcome and time that the remaining evidence supports, and a mark that
  reconciliation closed it.
- A transcript of an agent run without a start record gets one, marked as taken from the transcript.
- A run that already ended is never rewritten, and a run that is still going is never closed. Running it twice changes nothing.
- Two reconciliations at once produce one result.
- A failure is reported and never blocks a launch or a dispatch.

## Scope limits

Nothing stops, restarts or judges a run.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
