---
title: "BUG: request filer undo removes a foreign request commit on its read tip when work-item new fails"
priority: low
---


## Observed need

In repository /home/michael/src/github/sdlc, the strategy review of WI-0234 (round 1, record
`.docs/work-items/WI-0234/strategy-review/round-1.json` on branch WI-0234-planning, commit d8921055, finding SR-1)
found a second way that the request filer's undo can remove a commit that the filer did not make. WI-0234 does not
fix it.

In `undoFiling` of `.claude/scripts/sdlc-request-filer.mjs` (lines 154-162 at master 15a56777), when
`sdlc work-item new` failed without reporting a commit (`filing.requestCommit` is undefined) and the master tip is
not `before`, the filer treats the tip as its own when its subject matches `^WI-[0-9]{4}: request:` and its parent is
`before`. It then moves master from that tip to `before`. WI-0234 keeps this behavior: it moves master to the tip's
own parent, which is `before` here.

The check does not tell the filer's request commit apart from a request commit that another process made. One way
this happens: the user runs `sdlc work-item new` in the main checkout and ignores the main-checkout lock, while the
filer is filing. The user's commit F lands on `before`. The filer's `work-item new` then fails, because its
compare-and-swap on master fails (`src/core/work-item-new.ts`, lines 223-239). The filer's undo finds F at the tip,
with a request subject and `before` as its parent. It runs `git update-ref master before F`, so F leaves master and
stays only in the reflog. This window is as narrow as the one WI-0234 fixes, and costs the same thing: a lost commit
on the primary branch. Found by reading the code. No test covers it.

## Required behavior

- When `sdlc work-item new` reported no commit, the filer's undo moves master only when it can show that the tip is
  the commit this filing's `work-item new` made. For example, it can check that the tip adds exactly the request path
  of the work-item id this run was given, or it can learn the commit some other reliable way. When it cannot show
  this, it leaves master where it is and adds the existing `master moved to <tip> and was left there` note.
- A test lands a request commit on `before`, made by something other than the filer, while the filer's
  `work-item new` fails without committing. It checks that master keeps that commit.

## Scope limits

- Change only the undo path of `.claude/scripts/sdlc-request-filer.mjs` and its tests.
- Leave `sdlc work-item new`, the lock protocol and the other filer rules unchanged.
- WI-0234's fix of the request-commit-not-on-`before` window is a separate work item and is not repeated here.
