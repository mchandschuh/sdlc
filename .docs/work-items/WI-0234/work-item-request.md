---
title: "BUG: request filer undo can move master back past a commit it did not make"
priority: low
---

Requested by: sdlc-reviewer, review of WI-0232 (round 1)

## Observed need

In repository /home/michael/src/github/sdlc, work item WI-0232 (branch WI-0232-request-drafts, tip 9ead3ffe) adds `.claude/scripts/sdlc-request-filer.mjs`. In `fileDraft`, the filer reads the master tip as `before`, runs `sdlc work-item new`, and then throws `the request commit <C> is not on <before>` when C's parent is not `before`. `undoFiling` then sees the master tip equal to C, treats it as its own, and runs `git update-ref refs/heads/master <before> <C>`. When a commit X reached master between the filer's `rev-parse` and `work-item new` (C's parent is X), that update-ref drops X from master as well as C. X stays in the reflog only.

Every sdlc agent that commits to master respects the main-checkout lock the filer holds while filing (the integrator, `work-item start`, the steward), so only the user or a process that ignores the lock can land X in that window. The window is short. The cost is a lost commit on the primary branch. Found by reading the code (lines 199-200 and 150-175 of the script at 9ead3ffe). No test covers this path.

## Required behavior

- When the request commit `sdlc work-item new` made is not a child of `before`, a failed filing removes only that request commit from master. It moves master back to the commit's own parent with a compare-and-swap, or it accepts the newer parent instead of failing.
- The filer never moves master back past a commit that it did not create.
- A test injects a commit on master between the filer's read of the tip and `work-item new`, and checks that master keeps that commit.

## Scope limits

- Change only the undo path of `.claude/scripts/sdlc-request-filer.mjs` and its tests.
- Leave the other filer rules, the lock protocol, and `sdlc work-item new` unchanged.
- The code this request names exists once WI-0232 is merged into master.
