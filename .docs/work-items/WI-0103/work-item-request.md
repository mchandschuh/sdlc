# BUG: work-item new reports failure and deletes the request after the request commit landed

## Observed need

Found while reviewing WI-0061 (review task WI-0061-30000000, finding WI-0061-30000000_FIND-009, raised in
round 2 at branch tip 1ca3d2c and carried into the re-review of the rebased tip c9cf315). The defect predates
WI-0061.

`sdlc work-item new` commits the request with `Git.commitToBranch`, which moves `refs/heads/master` with
`update-ref` first and then, when master is checked out in the invoking checkout, runs `git add` of the request
there. If that `git add` fails (for example because another Git process holds `.git/index.lock`, which happens
when several agents share the main checkout), the request commit is already on master. `createWorkItemNew` in
src/core/work-item-new.ts catches every commitToBranch error, deletes the generated request file and its
directory, and reports `Unable to commit the WI-#### request to master: ...`.

Expected result, from reading the code (the commitToBranch catch block in src/core/work-item-new.ts and
commitToBranch in src/git/git.ts; not reproduced):

- master holds the request commit, but the command reports failure;
- the main checkout's index and working tree lack the request, so `git status` shows it as a staged deletion,
  and the next ordinary commit there would delete the request from master;
- a retry allocates the next WI number and creates a duplicate request.

WI-0061 fixed the same class of failure for `work-item start`: its commitToBranch throws
`CommittedButNotStagedError` (carrying the commit and the branch) when the ref update succeeded and only the
staging failed, and start rolls the commit back. The WI-0061 implementation result records the gap in
`work-item new` as a limitation.

## Details

Make `work-item new` handle a staging failure after the request commit reached master. Do not report failure
and remove the request while the commit stays. Either keep the committed request and report the commit, naming
the index entry to fix (`git reset -- <request path>`), or roll the commit back with a compare-and-swap and
report that nothing changed. Add a test that holds the checkout's index lock while the command runs. Depends on
WI-0061, which adds `CommittedButNotStagedError`.
