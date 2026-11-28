# BUG: pre-commit work-item.json deletion remediation discards worktree edits

## Observed need

Found in the WI-0049 review (round 1, finding WI-0049-30000000_FIND-002). WI-0049 added a pre-commit block
for a staged deletion of a work-item.json (scripts/git_hooks.mjs, classifyRequestOnlyWorkItems). Its message
tells the user to run `git restore --staged --worktree -- <path>`. With `--staged`, git restores both the
index and the worktree from HEAD. In the `git rm --cached` case, which the same block covers, the file is
still in the worktree and may hold uncommitted edits; following the remediation overwrites them.

Reproduced in a temporary repository: commit `w.json` containing `{"v":1}`, edit it to `{"v":2,"edit":true}`,
run `git rm --cached w.json`, then `git restore --staged --worktree -- w.json`. The file reads `{"v":1}` and
the edit is gone.

## Required behavior

The deletion-block message suggests a remediation that undoes the staged deletion without discarding
worktree content, for example `git restore --staged -- <path>` (index only), and names the worktree restore
only for the case where the file is absent from the worktree. A hook test covers the `git rm --cached` case
with a locally edited work-item.json: following the suggested command leaves the edit in place and the
deletion unstaged.

## Scope limits

Change only the remediation text of the work-item.json deletion block and its test. Do not change which
commits are blocked.
