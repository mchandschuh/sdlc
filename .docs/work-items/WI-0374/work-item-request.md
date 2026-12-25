---
title: Add the local run journal, its settings and the per-repository metrics switch
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0373
---

## Observed need

The updated metrics design (WI-0373) stores run records in a local journal. Nothing provides it.

## Required behavior

- An append-only journal of `sdlc-run-record/v1` records outside every repository, at the place and with the file permissions the design
  names. Records of all registered repositories can be read together.
- Several sessions and worktrees can append at once without losing, mixing or half-writing a record. A record written twice under the
  same run id counts once; the same id with other content is reported, unless it is a correction.
- An interrupted write leaves the journal readable, and the damaged part is reported.
- A per-repository setting switches recording on. The default is off, and with it off nothing is written.
- A failed or slow journal write never blocks, delays noticeably or fails an agent, a claim or a dispatch. It is reported once.
- `sdlc doctor` reports whether metrics are on and whether the journal can be written.
- Agents cannot change the journal or the switch except through sdlc's own recording code.

## Scope limits

No runs are recorded yet, no report, no database, no network.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
