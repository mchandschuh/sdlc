---
title: Commit the change before running the full gates, and record the gated commit
priority: high
authoredBy: google-run-dispatcher design (user request, 2026-12-31)
fromRepository: google-run-dispatcher
---


The sdlc repository has no guidelines file, so no scope clause can be named.

## Observed need

`sdlc-implementer.md` tells the implementer to run every gate "after the final edit" and then to commit. `gate-run` runs in
the worktree as it is and records no commit. So a gate result is not tied to the code that is committed, and a gate that
runs on another machine, which can only see commits, cannot be used by an implementer.

Checked on sdlc master, 2026-12-31: no sdlc Git hook runs a gate or a test. `pre-commit` validates staged work-item records and
test-case markers, and `pre-push` checks the release rules. A commit on an unfinished branch does not start a review either:
dispatch lists `review` only when the implementation tasks are `implemented`, and until then an unclaimed branch is `resume`.

## Required behavior

**Focused tests first**

- While editing, the implementer runs only the test files that concern the change, on uncommitted work. It starts the full gates
  when those pass.
- After a failed full run it fixes the cause and runs the failed test files until they pass. Only then does it run the full gates
  again.

**Commit, then gates**

- Before a full gate run the implementer commits the change on the context branch with the task's `commitSubject`. The task stays
  `active`, which already keeps the branch out of review and integration.
- After a failure it amends that commit. After a pass it records the results and amends it once more. "One commit per task" stays
  true.
- Each amend sets a new author date. Otherwise `STATE progress`, which reads author dates, could report a run without progress.

**What a result proves**

- `gate-run`, for a command that is a configured gate or adds only options to one, refuses to start while the worktree has staged or
  unstaged changes to tracked files, or untracked files that Git does not ignore. The message names the files. A linked
  `node_modules` in a temporary checkout is not a reason to refuse.
- The `gate-start` and `gate-end` events record the commit and its tree. The final amend changes the commit id, so the proof is
  that the final commit differs from the tested one only under `.docs/work-items/<ID>/`. A command checks that.

**Instructions**

- The definitions of the implementer, reviewer, integrator and rebaser state these rules, and say that an agent starts full gates
  only through `gate-run`.

## Scope limits

- The rule is the same for local and remote gates.
- No commit prefix, and no change to Git hooks. A repository's own hook that runs tests is not covered.
- No push, no `--no-verify`, no change to the guard's rules for `git push` or for amending on the primary branch.
- No change to which gates run, or to the reviewer's duty to run the suite itself.
