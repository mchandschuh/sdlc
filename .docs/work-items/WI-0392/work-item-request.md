---
title: "Recovery session 1/3: run a dedicated, confined Claude instance that can unblock a stuck work item"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0345
---

Part 1 of 3: the command that runs a recovery session, its bounds, its locks and its record. Part 2 lets the dispatcher start it; part 3 has the steward review it.

## Observed need

On 2026-12-23, within 18 minutes (16:06Z to 16:24Z), five work items were flagged `needs-user` for one shared cause: WI-0322, WI-0331, WI-0345, WI-0323 and WI-0271, whose flag also asks a second question about its plan. The records held `~/src/github/sdlc` as `repository.root`, which the work-item schemas refused. WI-0331's flag says the pre-commit hook "refuses every commit that stages a path of this work item". The cause lay outside every one of these work items. Commit 0320dcdfe (17:08Z), which names no work item, corrected the schemas, and four of the flags were cleared at 17:31Z, 85 minutes after the first.

The dispatcher has no answer for such a case: its definition says anything beyond its listed commands "is the user's to do". The owner asked on 2026-12-28 for an escape hatch, and for every use of it to be reviewed so that few cases need it. The evidence above is one incident. The sdlc repository has no guidelines file, so no scope clause can be named.

## Required behavior

**The session**

1. One command starts a separate headless `claude` process for one work item. It asks for no permission and is not limited by the rules of the normal agent roles. Its agent definition, `sdlc-recovery`, declares its model.
2. A minimal guard role stays, because the owner reserves these actions: push, tag, stash, and skipping Git hooks (`--no-verify`, `core.hooksPath`). Settings deny rules match only command prefixes and do not replace it.
3. The session removes the obstruction and hands the work item back to its normal stage. It does not accept a review, complete a work item or merge one. It may commit on the primary branch when the obstruction is there; the record lists each such commit.

**The bounds**

4. The operating system confines the whole process, file tools, hooks and child processes included. It can write only the main checkout, its Git directory, the work item's own worktrees, a private temporary directory, and the files its own Claude session needs. The launcher creates a missing worktree before the start.
5. Inside those directories these stay read-only: `.git/config`, `.git/hooks`, the orchestrator state (`sdlc-orchestrator/` and the lock directories), the request-draft queue, the Claude settings files, and the guard and recovery launcher. If one of them is the obstruction, the owner must name it in the approval for it to become writable.
6. Network access is limited to the hosts Claude Code needs for the model and sign-in, unless the configuration adds hosts. Push credentials are not readable.
7. If confinement cannot be set up, the command refuses to start. It never falls back to an unconfined run.
8. Before anything else is built, a test with the real CLI proves each denial with hooks off (file tool, shell, symlink, child process, push), and proves that sign-in refresh, the gates and commits in a linked worktree work inside.

**Locks, limits and checks**

9. One session runs per repository. Dispatching is paused for the run and earlier pauses are kept. The launcher waits for running agents to finish, up to a limit, and otherwise refuses to start.
10. The launcher holds the work item's claim and the integrator and main-checkout locks. While its process lives, none of them is stale or released, also after 15 minutes and after a dispatcher restart. All are released however the run ends.
11. A run has a configurable time limit (60 minutes by default) and a cost limit.
12. The launcher, not the session, compares refs, tags, records and the read-only paths before and after. It runs the primary gates inside the same confinement. It clears the flag only if the main checkout is clean and on the primary branch, records validate and the gates pass. A changed review decision, a `complete` status or a commit that skipped a hook goes to the owner.
13. The launcher writes a record outside the session's bounds: the owner's words, reason, commits, changed paths (agent definitions, hooks and scripts first), root cause, cost and outcome. A killed run also leaves one.

## Scope limits

- No start without the owner's approval, no general sandbox for the other agents, and no weaker rule for any existing gate or guard role.
- The bounds limit what the session writes directly. Code it changed runs outside them later, in the sdlc repository at once; the documentation says so.
- In a repository that runs an installed bundle, the session cannot change the bundle. It works around the problem and returns a draft for sdlc.

## Relation to other work

- WI-0346 (planned) builds sandboxes for agents, with a comparison of Docker and bubblewrap; the owner prefers Docker there. Use one backend, and reuse its comparison and its `sandbox-check` where they exist. The difference: WI-0346 gives an agent a disposable clone, while a recovery session must write the real checkout. This request does not wait for WI-0346.
- Claude Code's own sandbox setting covers shell commands but not its file tools or hooks, so it is not enough alone.
- When planning finds this larger than a `moderate` plan, split it, with items 4 to 8 first.
