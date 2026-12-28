---
title: Test launching and running the orchestrator from an installed repository
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---


## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C3, `launch` (launching and running the orchestrator), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

The request of WI-0244 asks that the launcher, run from the target repository, launches everything properly.
The launcher is not copied into the repository; `sdlc launch` runs the one of the bound bundle. Reading the
source at that commit (not run): with no gate configured the launch prints no warning, so every gate run
passes, and the preflight's fix lines name `<bundle>/scripts/install.mjs`, which builds from a Git checkout
that a bundle directory is not.

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C3 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- LCH-01 dry run and launch of a set-up repository.
- LCH-02 untrusted bundle and `--trust`.
- LCH-03 a repository agent that shadows a bundle agent.
- LCH-04 wrong branch, detached `HEAD`, linked worktree.
- LCH-05 no gate configured.
- LCH-06 gates that do not fit the package manager.
- LCH-07 worktree preparation set.
- LCH-08 worktree preparation empty in a repository with dependencies.
- LCH-09 a repository that is not a Node.js project.
- LCH-10 one request from planning to integration.
- LCH-11 a failing or uncheckable primary branch.
- LCH-12 every printed preflight fix, followed literally.
- LCH-13 the guard refuses a forbidden agent action.
- LCH-14 a second launch while a session runs.
- LCH-15 scoring without an sdlc source checkout.

Run the cases against sdlc installed in a repository other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244, WI-0338 and WI-0367.

Leave these to their work items and do not repeat their tests: the primary branch in dispatch, merge train and
guard (WI-0338); what the state script reads before the first launch (WI-0389); shell writes into the sdlc
home and agent overrides (WI-0372); per-repository agent overrides (WI-0369); the unattended dispatcher
(WI-0342); launching a repository bound to a checkout (WI-0367).

## Scope limits

- The work item fixes nothing and adds no feature; findings become new work items.
- Its tests use throwaway repositories. A case that needs a real Claude Code session says which of the user's
  Claude files it reads or writes (`--trust` writes an entry into `~/.claude.json`), and leaves the user's real
  repositories and sdlc configuration as they are.
- Nothing is pushed, tagged or published to a real remote.
- The other classes of the document (installation, version binding, configuration, records and hooks, several
  repositories, upgrade and recovery) are not tested here.
