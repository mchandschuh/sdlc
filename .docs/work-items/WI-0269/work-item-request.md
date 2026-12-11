---
title: Reconsider acceptance decisions after the repository guidelines change
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage whose decisions record the version of the guidelines they were made
under, so that a rejection can be reconsidered when the guidelines change; the design is in
`.docs/work-item-request-acceptance/` (entry document `README.md`). This request implements entry 7 of
`.docs/work-item-request-acceptance/implementation-plan.md`, as described in
`.docs/work-item-request-acceptance/stage.md`, section "Changing a decision", and
`.docs/work-item-request-acceptance/guidelines.md`, section "How you evolve them".

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. Plan it only after plan entries 1 ("Add the repository
guidelines file format and sdlc guidelines validate", draft `WI-0154-acceptance-1-guidelines-format`), 3 ("Record a
request's acceptance decision in its front matter", draft `WI-0154-acceptance-3-decision-record`) and 4 ("Add sdlc
work-item accept and sdlc work-item reject", draft `WI-0154-acceptance-4-accept-reject-commands`) are planned, and
depend on all three; their work-item identifiers are recorded in the plan.

## Required behavior

- `sdlc work-item reconsider --work-item <ID> [--reason <text>] [--json]` removes the `acceptance` mapping of a
  request in one commit on the primary branch with the subject `<ID>: request(reconsider): <title>`, so the request
  is `written` again and is checked again; the refusals, the compare-and-swap, the rollback and the agent-guard
  treatment are those of `sdlc work-item accept` and `reject`. A request without a decision reports
  `changed: false`.
- `sdlc work-item list --stale-decisions` keeps only rejected requests whose `guidelinesVersion` is lower than the
  `version` of the guidelines on the primary branch.
- Help metadata, golden help files, characterization rows and SKILL.md text.

## Scope limits

- Nothing is reconsidered automatically when the guidelines change.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
