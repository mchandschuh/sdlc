---
title: Test the per-repository orchestrator configuration of an installed repository
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---


## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C4, `configuration` (per-repository orchestrator configuration), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

The request of WI-0244 asks for a dedicated `sdlc-orchestrator.json` with repository-specific counts, caps and
settings. At that commit `.claude/sdlc-orchestrator.json` is no longer read; the committed file is
`.sdlc/config.json`, which refuses caps, concurrency, models and the commit trailer, so those cannot be shared
with a team; no command writes a configuration; and gates of the home file apply silently to a repository
that commits none. The queued drafts `sdlc-claude-entry-committed-config-accepts-every-key` and
`genadv-session-gates-checked-at-commit-not-inherited-from-home` concern the same points and were not filed
when read on 2026-12-28.

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C4 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- CFG-01 committed gates are shown and are the gates a session runs.
- CFG-02 creating a first configuration from the help and README.md.
- CFG-03 a machine-scope key in the committed file.
- CFG-04 counts and caps of one repository shared with a team.
- CFG-05 gates inherited from the home file.
- CFG-06 a leftover `.claude/sdlc-orchestrator.json`.
- CFG-07 invalid JSON, unknown key and wrong value in each layer.
- CFG-08 an uncommitted edit or an edit on another branch.
- CFG-09 a valid and an invalid change while a session runs.
- CFG-10 finding the per-user file of a repository.
- CFG-11 a renamed checkout directory with a per-user file.
- CFG-12 `SDLC_CONFIG` naming a missing directory.
- CFG-13 different per-user caps for two repositories.

Run the cases against sdlc installed in a repository other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244, WI-0338 and WI-0389.

Leave these to their work items and do not repeat their tests: the `primaryBranch` key (WI-0338); the
`release` settings (WI-0340); what the state script reads before the first launch (WI-0389); how a model
policy is used (WI-0336).

## Scope limits

- The work item fixes nothing, adds no configuration key and changes no setting of the user; findings become
  new work items.
- Its tests use throwaway repositories with their own `HOME` and `SDLC_HOME`.
- The other classes of the document (installation, version binding, launch, records and hooks, several
  repositories, upgrade and recovery) are not tested here.
