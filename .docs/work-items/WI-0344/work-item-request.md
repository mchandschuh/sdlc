---
title: Prove each adopted sdlc bundle from a clean installation, including upgrade and rollback
priority: medium
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
dependsOn:
  - WI-0338
  - WI-0340
  - WI-0341
---


Roadmap item S07 of Vector's intake roadmap. Needed by V17 there for the parts it uses.

## Observed need

Features that pass in the sdlc checkout must also work from an installed bundle in another repository.

## Required behavior

- A repeatable check that installs a bundle in an empty home without a development checkout, binds a fresh repository, runs the command contracts and gates, upgrades the binding and rolls it back.
- First the parts for human-operated releases: S01, S03 and S04. Later parts as they are adopted.
- Keep a short record per adopted bundle: versions, commands, results, and instructions another person can follow.
- Compare gate time and resource use with paired runs on the same machine. Keep full test coverage; a longer timeout is not a speed-up.

First read WI-0244 (planned: tests in installed repositories). If it covers this, add only what is missing there. Related: WI-0313, WI-0318, WI-0319 and WI-0325 (active), WI-0317, WI-0327 and WI-0329 (planned). Do not repeat the finished work of WI-0278 to WI-0290 and WI-0330, or revive WI-0220 to WI-0223 (withdrawn).

## Scope limits

No new installer features.
