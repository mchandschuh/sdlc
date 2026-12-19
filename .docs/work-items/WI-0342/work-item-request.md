---
title: Define a supported way to start, watch and stop an unattended dispatcher
priority: medium
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
dependsOn:
  - WI-0338
  - WI-0345
---


Roadmap item S05 of Vector's intake roadmap. Needed by V19 there.

## Observed need

Another program must be able to make sure that a repository is being worked on. Today a person starts the dispatcher in a terminal, and "nothing happens" can mean idle, waiting or not running.

## Required behavior

- Commands with JSON output to start, query and stop a dispatcher without a terminal, with a heartbeat and an orderly exit when idle.
- The status shows the holder, effective limits, whether request acceptance is in force, progress, and why work is blocked.
- A second start for the same repository is refused. A lost holder is replaced safely; a late renewal or release by an old holder does not affect the new one.
- A forced stop leaves no running child process.

Depends on: S01, S08. Extends WI-0331 (active) and existing lock recovery. Related: WI-0258 (planned).

## Scope limits

Unattended runs of repository code wait for S09.
