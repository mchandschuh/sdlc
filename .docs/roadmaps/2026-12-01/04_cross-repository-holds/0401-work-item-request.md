---
title: Hold new planning and implementation of a repository until another repository's work item is complete
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/inter-repository-notifications.md` (WI-0191), fact 9: nothing holds new work for a whole repository. To stop
all new planning and implementation, for example while a critical bugfix in a library is pending, someone has to
flag every waiting item one by one or stop the dispatcher. A `dependsOn` entry holds one work item and cannot hold a
repository, and a `dependsOn` entry that names another repository's work item fails `work-item validate` while that
work item is request-only (fact 2 and the walkthrough). The document recommends a
repository-wide hold in the orchestrator state that the classification honors and the dispatch watch reports: its
follow-ups F-1 to F-3, "one work item that depends on WI-0152".

## Required behavior

As F-1 to F-3 of `.docs/inter-repository-notifications.md` describe:

- **The hold (F-1).** New state-script commands place a hold on a target, a work item of a registered repository
  (`--until-repository <registered name> --until-work-item <ID>`, with `--by` and `--reason`), release it, and list
  holds in `status`. The hold is stored under `<git-common-dir>/sdlc-orchestrator/holds/` with its target as a global
  work-item reference computed from the registered checkout as `repositoryIdentifier` computes it, logs
  `hold-placed` and `hold-released` events, and is never committed. A target that is not a registered repository is
  refused. A request-only target is accepted.
- **The classification honors holds (F-2).** While a hold's target is not `complete` on the primary branch of its
  repository, read with the foreign reading WI-0152 added, every work item that would be `plan` or `implement` is
  listed `blocked` with a reason naming the hold, its target and the target's status; request-only, missing and
  unavailable targets count as not complete. Work in flight (`plan-revise`, `strategy-review`, `plan-integrate`,
  `resume`, `rework`, `review`, `scope-request-review`, `integrate`) continues. The report gains a `holds` array
  with each hold's key, target, status read and whether it is satisfied; a satisfied hold holds nothing. No fetch.
- **The watch reports a satisfied hold (F-3).** The dispatch watch's signature includes each hold's satisfied state,
  and its line gains `holdsSatisfied`, so a line is printed when the target lands even if the `start` list is
  unchanged.

## Scope limits

- Read-only towards other repositories: nothing is written into another repository or its Git directory.
- No network access.
- WI-0178 (active on 2026-12-01) adds a hold on one work item with a state command named `hold`; the commands and
  report fields of this request must not collide with it. Use names that coexist with whatever WI-0178 merges.

## Depends on

WI-0152, "Block work-item next and dispatch on dependencies in other repositories" (complete on 2026-12-01).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0401, phase 04 "cross-repository holds".
Reviewed document: `.docs/inter-repository-notifications.md` (facts 9 and 12, "Option A", "The plan": F-1 to F-3,
and the walkthrough).
