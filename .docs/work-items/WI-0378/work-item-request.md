---
title: Export recorded agent runs to Vector
priority: medium
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0376
---

## Observed need

The local journal serves daily use. For long-term history across repositories and machines the owner wants the same records in Vector, in
a dedicated module repository `vector-module-sdlc-metrics`.

## Required behavior

- An export command sends journal records as `sdlc-run-record/v1` through the module's command `vector sdlc-metrics ingest`. sdlc never
  writes to Vector's storage and knows nothing else about it.
- Optional and off by default. No other sdlc function waits for it or changes when Vector is missing, stopped or old.
- Batches stay below Vector's request limit (1 MiB by default).
- It remembers which records Vector accepted. After a lost reply, a crash or a partial batch, the next export completes the work without
  duplicates, using a stable key per record. Corrections are sent as corrections.
- Rejected records are reported with the reason and do not block the others.
- What leaves the journal is documented: no prompt text, transcript text, repository name or path; repositories by opaque id only.

## Dependency outside this repository

It needs the module's `ingest` command. The module repository does not exist yet, so this request cannot name its work item. The planner
adds that cross-repository dependency before planning, or stops and asks when it still does not exist.

## Scope limits

One direction only. Nothing is read back from Vector, and the export never starts, updates or configures it.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
