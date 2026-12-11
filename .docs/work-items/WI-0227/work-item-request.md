---
title: "BUG: work-item abandon deletes the branch of a context worktree whose rebase stopped"
priority: low
---

## Observed need

Observed in the review of WI-0135 (`sdlc work-item abandon`, branch WI-0135-abandon-work-item, tip d7ddbc29),
review finding WI-0135-30000000_FIND-001.

`abandonWorkItem` in src/core/work-item-abandon.ts finds the context worktree by looking for the
`git worktree list --porcelain` entry whose `branch` line is `refs/heads/<context branch>`. A worktree whose
rebase of the context branch stopped (for example on a conflict) is listed as `detached`, so abandon does not
recognize it as the context worktree: it skips the uncommitted-changes check, commits `status: abandoned`,
deletes the context branch with `git update-ref -d`, leaves the worktree in place with its unresolved rebase,
and reports success with `worktreePath: null` and the message "no worktree had <branch> checked out".

Reproduction (reviewer scratch file .claude/.scratch/WI-0135/reviewer-rebase-edge.txt of that worktree): a
started WI-0001 whose worktree runs `git rebase master` and stops with `UU a.txt`; `abandonWorkItem` then
succeeds, `git branch --list` shows only `master`, and the worktree is still registered as `detached`. Git
itself refuses `git branch -D` for a branch that a worktree is rebasing. Nothing is lost (the worktree files
stay, and the commit and the report name the branch tip), but the report is wrong, the worktree is left behind,
and the stopped rebase can no longer finish onto its branch. Rebasing context branches is a normal step of the
workflow (SKILL.md section 7), and a bisect leaves a worktree detached the same way.

## Required behavior

- Abandon treats a worktree that is rebasing or bisecting the context branch (its `rebase-merge/head-name`,
  `rebase-apply/head-name` or `BISECT_START` names `refs/heads/<context branch>`) as the worktree that has the
  context branch checked out.
- Such a worktree is refused before any commit, with exit 1, naming the worktree and the operation in
  progress, and nothing changes, as for a context worktree with uncommitted changes.
- A test in tests/work-item-abandon.test.ts proves the refusal with a rebase stopped on a conflict.

## Scope limits

- No new option of `work-item abandon` (no force); no change to its response schema or its other refusals.
- No change to `work-item start`, the agent guard, or the orchestrator.
