# BUG: a failed staging step leaves the request edit commit on the primary branch

## Observed need

Repository: sdlc. Source: the review record of WI-0051 at commit 99a89a1 on branch
`WI-0051-work-item-new-edit` (`.docs/work-items/WI-0051/steps/WI-0051-30000000-review.yaml`), finding
WI-0051-30000000_FIND-009, priority high, status open, found in the second re-review of round 2. One
occurrence, reproduced by the reviewer (its evidence EVID-010).

`Git.commitToBranch` in `src/git/git.ts` moves `refs/heads/master` with `update-ref` and only then stages the
request in the checkout of master. When that staging fails, for example because another Git process holds
`.git/index.lock`, which happens when agents share the main checkout, `editWorkItemRequest` in
`src/core/work-item-new-edit.ts` treats it like a failure before the commit: it restores the old request file
and exits 1 with a fragment of Git's lock message that names neither the lock nor the commit. The edit commit
stays on master. The working tree and the index hold the old request, so `git status` shows a staged
reversion: the next ordinary commit in that checkout reverts the edit, and a retry makes a second edit
commit. No WI-0051 test covers a failure after the ref update.

The code is on the WI-0051 branch only. WI-0051 used its last review round with this finding open. The user
decided on 2026-11-29T01:14:25Z, in the dispatcher session: "Merge as is, create a new sdlc work-item to track
FIND-009 independently." At 02:20Z WI-0051 was not merged yet.

## Required behavior

When the commit of a request edit fails after the primary branch has moved to the edit commit, the command
moves the primary branch back to the parent with a compare-and-swap, restores the request file and the index
entry, and reports one line that says the edit was not committed and names the cause, for example the index
lock. `CommittedButNotStagedError`, which WI-0061 added on master, identifies the case.

When the compare-and-swap fails because the primary branch moved again, the command restores nothing over
the checkout and reports one line that names the edit commit and the command that repairs the checkout.

A marked test holds `.git/index.lock` on a master checkout and asserts the exit code, the single stderr line,
an unchanged master commit, and an unchanged working tree, index and `git status --porcelain`. It fails on
the code of 99a89a1.

## Scope limits

Only the request edit that WI-0051 adds; the work applies once WI-0051 is on the primary branch. The same
flaw when a request is first filed is WI-0103. No change to `Git.commitToBranch` for other callers beyond
what the fix needs.
