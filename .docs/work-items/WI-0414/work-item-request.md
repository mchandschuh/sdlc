---
title: "Move sdlc-unattended-dispatcher.mjs into package code behind sdlc dispatcher start"
priority: medium
authoredBy: repository owner
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0413
  - WI-0342
---


## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- WI-0342 plans `.claude/scripts/sdlc-unattended-dispatcher.mjs` as "The program that `sdlc dispatcher start` starts (new,
  .claude/scripts/sdlc-unattended-dispatcher.mjs)".
- WI-0342 was planned before the command-first guidance, so it completes as planned and this work item follows it.

## Required behavior

- The dispatcher program is package code under `src/`, started by `sdlc dispatcher start` without a script file; the
  script file is removed.
- No change to the dispatch cycle, the heartbeat, the idle exit or the stop.

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
