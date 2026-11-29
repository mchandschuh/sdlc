---
title: Rerun the primary-branch gates on an unchanged tip when the user asks
priority: medium
---

## Observed need

Found in the round 1 review of WI-0097 (finding WI-0097-30000000_FIND-001), which adds
`sdlc-orchestrator-state.mjs primary-gates` and holds every `integrate` work item while the result recorded
for the current primary tip is a failure.

A recorded result is reused until the primary tip changes, as WI-0097_REQ_002 requires. A failing result
therefore holds every integration until a new commit reaches the primary branch, and nothing but deleting
`<git-common-dir>/sdlc-orchestrator/primary-gates/<branch>.json` by hand runs the gates again on the same tip:

- A false failure is likely. The WI-0097 implementation record (WI-0097-20000000, EXEC-005 and its
  limitations) shows `primary-gates` with the real gate list exiting 3 in four of five runs under the
  normal orchestrator load (load average 39 to 63), each time because `yarn test` hit 5000 ms timeouts in
  existing tests, the timeouts WI-0104 and WI-0106 describe. Such a record holds every integration although
  the primary branch is sound.
- A work item whose branch fixes the failing gate is itself at stage `integrate`, so it is held too, and
  cannot land the commit that would release the hold.
- The dispatcher carries out the user's answers "with the state script, and only with it"
  (.claude/agents/sdlc-claude-entry.md), and the state script has no command that re-runs the gates for the
  same tip or withdraws the recorded result, so the user's answer to the `primary-gates-failed` question
  cannot be carried out through it.

## Required behavior

The user can have the gates run again on an unchanged primary tip, replacing the recorded result, through
the orchestrator state script, so a false failure can be cleared and the dispatcher can carry out that
answer. The rerun records its result exactly as `primary-gates` does today.

Decide in planning whether a work item that fixes the failing gate may be integrated while the hold
applies, and if so on what evidence; the hold must still never authorize merging a work item whose own
gates fail.

## Scope limits

The reuse rule of WI-0097 stays the default. No Git hook runs the command. Tests use temporary
repositories, never the repository's own `.docs` data or its live orchestrator state.
