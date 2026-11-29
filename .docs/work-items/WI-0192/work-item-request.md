---
title: Assert the checkout's request in the request-edit moved-master test
priority: low
---

## Observed need

Repository: sdlc. Source: the round-1 review of WI-0125 (`.docs/work-items/WI-0125/steps/WI-0125-30000000-review.yaml`,
finding WI-0125-30000000_FIND-001), on branch `WI-0125-edit-staging-rollback` at e46a5f2.

When `sdlc work-item new edit` on a master checkout commits the edit but staging it fails, and master moves past
the edit commit before the rollback, `rollBackEdit` in `src/core/work-item-new-edit.ts` must leave the checkout's
request alone: it writes no pre-edit bytes to the request file and does not set the index entry to the pre-edit
commit (WI-0125_REQ_002_AC_002). The code does this today, and WI-0125 proved it by inspection only.

No test fails if that branch regresses. The reviewer mutated a copy of the tree so that the failed
compare-and-swap branch calls `restore()` and `stageAt(repositoryRoot, parent, requestPath)` before building its
error. All 27 tests of `tests/work-item-new-edit.test.ts` passed, including
WI-0051-10000000_TC-STAGING-FAILURE-MASTER-MOVED (evidence: `.claude/.scratch/WI-0125/reviewer-mutation-restore-on-cas-failure.txt`
in that worktree). That test asserts the exit code, the single line, master at the later commit, and the line's
content, but not the request file's bytes, `git ls-files -s`, or `git status --porcelain` after the run. The
index half of the mutation is masked anyway, because the held `.git/index.lock` makes any `git reset` fail; the
file half is not detected at all. A regression would put the pre-edit request in the working tree while master
holds the edit, which is the staged-reversion hazard WI-0125 was filed for.

## Required behavior

A test of the moved-master case asserts, after the run, that the request file in the master checkout holds the
edited bytes (the bytes of the edit commit), and that the index entry of the request is not the pre-edit blob.
The test fails when the failed compare-and-swap branch restores the pre-edit request.

The natural place is WI-0051-10000000_TC-STAGING-FAILURE-MASTER-MOVED, which carries WI-0051's marker; how a work
item records a change to a test that carries another work item's marker is the open question of WI-0190. A new
test with its own marker and test case is the alternative.

## Scope limits

Tests only: no change to `src/core/work-item-new-edit.ts` or `src/git/git.ts` unless the new assertion shows a
defect. No change to the request-filing path of `work-item new` (WI-0103).
