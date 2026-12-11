---
title: Add the accept dispatch stage and the acceptance setting
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage between filing a request and planning it; the design is in
`.docs/work-item-request-acceptance/` (entry document `README.md`). Today the dispatch classification gives every
request-only work item the stage `plan`. This request implements entry 5 of
`.docs/work-item-request-acceptance/implementation-plan.md`, as described in
`.docs/work-item-request-acceptance/stage.md`, sections "Turning the stage on and off", "How dispatch orders the
stage" and "Rejected".

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. Plan it only after plan entry 3 ("Record a request's
acceptance decision in its front matter", draft `WI-0154-acceptance-3-decision-record`; its work-item identifier is
recorded in the plan) is planned, and depend on it.

## Required behavior

- The orchestrator configuration key `acceptance`, `"off"` by default or `"on"`, accepted in both configuration
  files and shown by `launch.mjs --print-config`.
- The stage `accept` in `src/core/work-item-dispatch.ts` and `.claude/scripts/sdlc-dispatch-preview.mjs`, classified
  as the table in `stage.md` says: a rejected request is `other`; an accepted one is classified as today; one without
  a decision is `accept` when the setting is on and valid guidelines are on the primary branch, `blocked` with a
  reason when they are missing or invalid, and as today when the setting is off; a planning branch with planning
  commits counts as accepted. `accept` comes before `plan` in the start order.
- The sdlc-planner precondition refuses a rejected request and, with the setting on, a request without a decision.
- The pre-commit hook refuses a commit that adds `work-item.json` to a work item whose request is rejected.
- SKILL.md documents the stage and the setting.

## Scope limits

- Starting an agent for `accept` is entry 6; recording decisions is entry 4. Neither is part of this work item.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
