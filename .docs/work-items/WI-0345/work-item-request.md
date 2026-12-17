---
title: "BUG: two processes that change the same orchestrator item state can lose one of the changes"
priority: high
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
---


Roadmap item S08 of Vector's intake roadmap. Can start at once; needed by S05.

## Observed need

`updateItemState` in `.claude/scripts/sdlc-orchestrator-lib.mjs` (line 455 on `master`, 2026-12-17) reads the item's JSON, applies a change and writes the file. Nothing in the function locks, so two processes can start from the same state and the later write drops the earlier change.

The roadmap review reports a reproduction with the real function: one process adds a hold, another a handoff. Run one after the other, both changes survived in 10 of 10 trials; with a forced overlap, in 0 of 10. Script and results are in `~/src/roadmaps/vector-intake-2026-12-17/evidence/` (`race.mjs`, `race.json`). The dispatcher that wrote this draft read the function but did not run the script. The overlap was forced; how often it happens in use is unknown, and a caller may already hold another lock.

A lost hold would let agents start on a work item the user took over.

## Required behavior

- List every caller that changes item or pause state, and what already protects it.
- Reading, deciding, and writing or deleting become one protected step across processes, with a bounded wait. Both independent changes survive, or the caller gets an explicit error it can retry.
- Changes to different items do not wait for each other longer than needed. An old holder cannot release a new holder's lock.
- An interrupted write leaves valid JSON and is recovered.
- Tests place the barrier before the lock is taken, and cover both orders, deletion, contention, a killed writer and different items.

Depends on: nothing open.

## Scope limits

No new state store.
