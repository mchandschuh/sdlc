---
title: "BUG: the agent guard blocks git reset <path> on the primary branch as a replacement of its tip"
priority: low
---


## Observed need

Repository: sdlc, work item WI-0133 (branch WI-0133-primary-commit-replacement-guard, commit 6fc76927), review round 1.

WI-0133 adds a rule to `.claude/hooks/sdlc-agent-guard.mjs` (`checkPrimaryReplacement`, `branchMove`, `keepsTip`) that blocks, for every role, a `git reset` that would move a checked-out primary branch of the shared repository to a commit that does not contain its tip. A single operand that the guard cannot resolve to a commit counts as such a target. So `git reset README.md` (unstage one file, with no `--`) in the main checkout on master is blocked with the reason "a commit on master is never amended or replaced, and master is never deleted: ... amend, reset or update-ref only your own branch". Git itself reads that operand as a pathspec when it is not a revision and leaves HEAD where it is.

Evidence: the reviewer's probe, `.claude/.scratch/WI-0133/reviewer-probe-output.txt` and `reviewer-probe-output-master.txt` in the WI-0133 worktree: master's guard allows `git reset README.md` for the integrator in the main checkout, and the branch's guard blocks it. `git reset -- README.md` stays allowed. The implementer recorded the behavior as a limitation in WI-0133-20000000 (result.limitations). WI-0133_REQ_002 says an unresolvable target counts as not containing the tip, so the behavior meets that work item's plan; the cost is a misleading block for an agent that only unstages a path in the main checkout (for example the integrator during a conflicted merge), which then needs another turn.

## Required behavior

- A `git reset` with one operand, no `--`, and a checked-out primary branch of the shared repository is not blocked by the primary-branch replacement rule when that operand does not resolve to a commit but names an existing path in the call's working tree, as Git would read it.
- An operand that resolves to neither a commit nor an existing path, a word with a shell expansion, and a word the command splitter cut short (ending in `@` or `^`) stay blocked, as WI-0133 decided.
- Alternatively, if the reviewer of this request prefers the guard to stay fail-closed, the block reason for a `git reset` names `git reset -- <path>` as the way to unstage a path.

## Scope limits

The guard's primary-branch replacement rule and its tests only. Not the other forms of WI-0133 (`commit --amend`, `update-ref`, `branch -f`, `branch -D`), not the repository resolution of WI-0126 (unresolvable `cd` and `-C` values), and not the command splitter (WI-0102, WI-0196, WI-0198).
