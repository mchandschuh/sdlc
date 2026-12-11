---
title: Agents commit status transitions and dispatch selects the agent from the status
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/work-item-statuses/current-statuses.md` (WI-0081): the status says little about who acts next; the dispatch
classification derives each work item's stage from many facts besides it.
`.docs/work-item-statuses/recommended-statuses.md` recommends that the status name who acts next, gives the
transitions with the agent or command that makes each, and a selection rule: candidates by the status's acting
agent, held back only by runtime overlays, live claims and, for `ready` and `rework`, incomplete dependencies, and
ordered by priority. Its section "What adoption would change" lists what the agents and the classification would then
have to do. `approaches.md` names this, with request 0901's
schema, as step 1 of its recommendation: "dispatch by status plus priority".

## Required behavior

As "Transitions", "Choosing the next work item: status plus priority", "Every dispatch stage of today" and "What
adoption would change" of `recommended-statuses.md` describe:

- The planner, strategy reviewer, implementer, scope-request reviewer, reviewer and integrator each commit the status
  transitions the table assigns to them; the strategy-review currency rule and the integrator's `plan-integrate`
  check ignore status-only commits.
- `sdlc work-item start` requires `ready` and commits `in-progress`; `scopeRequestCheck` accepts `in-progress` and
  `rework`.
- The dispatch classification reads the status from the work item's home, selects the stage the status names, and
  keeps only the claim, overlay and dependency checks.
- An agent that needs a user decision commits `needs-user` with the status it came from; `STATE flag` remains for
  runtime conditions.

This request adds, beyond the document: the start order stays as it is on master when the work item is planned. On
2026-12-01 that is effective priority, unblocks weight, unblocks count, stage and identifier, with an `integrate`
always before a `plan-integrate` (WI-0251, complete), which differs from the shared place of `plan-accepted` and
`approved` in the document's selection rule.

## Scope limits

- No registry or categories (request 0903).
- Do not change priorities or caps.

## Depends on

Request 0901 of roadmap 2026-12-01 (the schema version and the migration).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0902, phase 09 "orchestration by status and priority".
Reviewed documents: `.docs/work-item-statuses/current-statuses.md` ("Observations"), `recommended-statuses.md`
("Principles", "Transitions", "Choosing the next work item: status plus priority", "Every dispatch stage of today",
"What adoption would change") and `approaches.md` ("Recommendation", step 1).
