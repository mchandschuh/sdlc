---
title: Test upgrade, rebind, removal and recovery of an installed repository
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---


## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C7, `upgrade-and-recovery` (upgrade, rebind, removal and recovery), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

A set-up repository changes version, moves, is unbound or breaks over time. Reading the source at that commit
(not run), a clone that was never registered does not protect its bundle from pruning. The queued draft
`WI-0004-implementer-missing-registered-root` reports that a moved checkout stays in the registry with no
command to remove it.

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C7 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- UPG-01 doctor, skill, launch and configuration after an upgrade.
- UPG-02 work items in progress in linked worktrees during an upgrade.
- UPG-03 an upgrade while a session runs.
- UPG-04 a teammate pulls an upgrade whose bundle is not installed.
- UPG-05 `sdlc unbind`.
- UPG-06 `sdlc uninstall` with an unregistered clone.
- UPG-07 `sdlc bundle prune` with an unregistered clone.
- UPG-08 an interrupted install and a damaged bundle.
- UPG-09 a moved or deleted repository directory.
- UPG-10 upgrading a repository in the legacy layout.
- UPG-11 a rollback after records were written by the newer version.
- UPG-12 each reachable README.md recovery message and its fix.

Run the cases against sdlc installed in a repository other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244 and WI-0367.

Leave these to their work items and do not repeat their tests: upgrade and rollback of a repository, including
the refused downgrade (WI-0344); `sdlc install` with its version choice (WI-0354); rebinding from or to a
checkout (WI-0367). One-command upgrade is the subject of WI-0386.

## Scope limits

- The work item fixes nothing and adds no feature; findings become new work items.
- Its tests use throwaway repositories with their own `HOME` and `SDLC_HOME`. `sdlc uninstall`, `bundle prune`
  and `migrate` are never run against the user's real sdlc home.
- The other classes of the document (installation, version binding, launch, configuration, records and hooks,
  several repositories) are not tested here.
