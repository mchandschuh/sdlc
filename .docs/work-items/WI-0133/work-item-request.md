---
title: "BUG: the agent guard lets an agent replace a commit that is on the primary branch"
priority: medium
---

## Observed need

Repository: sdlc, 2026-11-29 (all times UTC). Sources: the orchestrator event log, the integrator runs of
WI-0078 and WI-0083 in the dispatcher session that started at 00:31:47, and watch item W18 of the process
reviews (`.docs/process-reviews/2026-11-29.md`).

Twice an integrator replaced the merge commit it had just made on `master`, each time to correct the commit
message:

- WI-0078, 02:58:05: the merge commit bd4fc7c had a wrong trailer line. Four seconds after the merge the
  integrator replaced it with `git commit --amend` in the main checkout.
- WI-0083, 03:29:46: the merge commit e58601e had no trailer. Eight seconds after the merge the integrator
  built a commit with the same tree and parents with `git commit-tree` and moved the branch to it with
  `git update-ref refs/heads/master <new> <old>`. The commit on `master` is now dd06319.

The agent guard (`.claude/hooks/sdlc-agent-guard.mjs`) recorded no block. For the integrator it checks
`merge`, `rebase`, `cherry-pick` and `commit` on a primary branch only for the integrator lock, which both
runs held. No rule looks at `--amend`, at `commit-tree`, or at where `update-ref` moves a branch.

No harm followed: the tree did not change, and the second run compared the old value of the branch. The
primary branch is shared, though, and both forms can go wrong there:

- `sdlc work-item new` and `sdlc work-item start` commit to the primary branch at any time, without the
  integrator lock. Six such commits landed between 03:03 and 03:26. `git commit --amend` in the main checkout
  rewrites whichever commit is at the tip when it runs.
- Implementers and integrators rebase context branches onto the tip of the primary branch all the time. A
  branch rebased onto a commit that is replaced afterwards has a base that is no longer on the primary
  branch.

Two of 21 merges between 02:12 and 03:30 were replaced this way.

## Required behavior

For every sdlc agent role, the guard blocks a Git command after which a primary branch (`main` or `master`)
of the shared repository would no longer contain the commit it pointed to before:

- `git commit --amend` when the branch checked out in the command's directory is a primary branch;
- `git update-ref`, `git branch -f` and `git reset` when they move a primary branch to a commit that does
  not have the branch's current tip among its ancestors, and `git update-ref -d` and `git branch -D` of a
  primary branch.

Moving a primary branch forward stays allowed where the role may do it today: the integrator's
`git merge --no-ff` under the integrator lock. The commits the sdlc CLI makes itself (`work-item new`,
`work-item start`, including the rollback of a failed start) are not tool calls of an agent and are not
affected.

The repository is the one Git would use for the command, as in WI-0126. A repository an agent created for
itself under a scratch directory or the system temporary directory is not the shared repository and stays
writable: tests and reproductions need that.

A block names the reason and is written to the event log like every other guard block. Tests cover a blocked
amend in the main checkout by an integrator that holds the integrator lock, a blocked `update-ref` that moves
a primary branch to a commit beside its tip, an allowed merge under the lock, an allowed amend on a context
branch in its worktree, and an allowed amend in a self-made repository.

## Scope limits

The guard only. Not included: the commit trailer itself (WI-0112); the integrator's merge message, which is
the integrator definition's to state; which roles may commit on a primary branch at all; context and planning
branches, where amending a commit is part of normal work; the Git configuration writes of WI-0126; and the
heredoc false positives of WI-0102.
