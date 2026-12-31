---
title: "Move sdlc-sandbox.mjs behind sdlc commands, or record why its entry points must stay a file"
priority: medium
authoredBy: repository owner
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0412
  - WI-0346
---


## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- WI-0346 adds `.claude/scripts/sdlc-sandbox.mjs` (1100 lines on branch `WI-0346-agent-controller-isolation` on 2026-12-29).
  Its header names three entry points, `probe`, `proxy` and `upstream`, and says: "Only Node built-ins are imported, so that
  a copy of this file also runs inside a sandbox".
- WI-0346 began implementation before the command-first guidance, so it completes as planned and this work item follows it.

## Required behavior

- The sandbox code that runs on the host is package code under `src/` behind `sdlc` commands; the plan names them.
- For the part that must run inside a sandbox as a single file without the CLI, the plan either builds that file from
  package code, so that no hand-written script remains, or records it as an exception with the reason, in the list of
  allowed script files.
- No change to what a sandbox denies or to what `sandbox-check` proves.

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
