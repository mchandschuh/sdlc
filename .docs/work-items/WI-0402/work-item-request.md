---
title: Test that the bound sdlc version is the one every command, hook and session runs
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---


## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C2, `version-binding` (version binding and command resolution), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

The request of WI-0244 asks that a target repository be bound to a specific sdlc version. Reading the source
at that commit (not run) shows places where another version can act: a worktree cut before the first binding
falls back to `current.json` and its hooks do nothing; `scripts/launch.mjs` of another bundle run directly does
not read the binding; and a running session keeps the state scripts of the bundle it was launched from while
`sdlc` resolves the binding on each call.

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C2 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- BND-01 the bound bundle runs although `current.json` names another.
- BND-02 subdirectory and linked worktree.
- BND-03 finding out which version runs and why.
- BND-04 a worktree cut before the first binding.
- BND-05 the bound bundle not installed.
- BND-06 a modified bundle.
- BND-07 `SDLC_BUNDLE` naming another bundle.
- BND-08 no binding, with and without `SDLC_STRICT=1`.
- BND-09 an invalid or conflicted binding file.
- BND-10 another bundle's `scripts/launch.mjs` run directly.
- BND-11 another `sdlc` earlier on `PATH`.
- BND-12 a rebind while a session runs.

Run the cases against sdlc installed in a repository other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244 and WI-0367.

Leave these to their work items and do not repeat their tests: checkout bindings, their resolution and
approval, and the line that validation adds in a branch behind the primary branch (WI-0367); that
`sdlc version` reports the pinned bundle after a clean installation (WI-0344).

## Scope limits

- The work item fixes nothing and adds no feature; findings become new work items.
- Its tests use throwaway repositories with their own `HOME` and `SDLC_HOME`. They leave the user's real
  repositories, sdlc home and Claude configuration as they are.
- The other classes of the document (installation, launch, configuration, records and hooks, several
  repositories, upgrade and recovery) are not tested here.
