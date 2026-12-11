---
title: Record a request's acceptance decision in its front matter
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage whose outcome, accepted or rejected, is recorded in the request; the
design is in `.docs/work-item-request-acceptance/` (entry document `README.md`). This request implements entry 3 of
`.docs/work-item-request-acceptance/implementation-plan.md`: the decision record defined in
`.docs/work-item-request-acceptance/stage.md`, section "The decision record", and how listing, selection and
dependencies treat it (sections "Accepted" and "Rejected").

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. It builds on WI-0143 (the front-matter `status` key and
`withdrawn`), which changes the same functions: plan it only after WI-0143 is complete, and depend on it. No other
plan entry needs to be planned first.

## Required behavior

- An optional front-matter mapping `acceptance` with `decision` (`accepted` or `rejected`), `reason`, optional
  `clauses`, `guidelinesVersion` (integer or null), `decidedBy` and `decidedAt`, in the work-item-request/v1 schema,
  in `parseRequestDocument`, and in the copy of the request rule in `.claude/scripts/sdlc-dispatch-preview.mjs`. A
  request without it stays `written`.
- `sdlc work-item list` shows `accepted` and `rejected` for a request-only work item and accepts both in `--status`;
  `sdlc work-item summary` shows the decision; `sdlc work-item new edit` keeps the mapping byte for byte.
- `sdlc work-item next` passes over a rejected request, and a rejected request never satisfies `dependsOn`, in
  `work-item next` and in both dispatch classifiers, whose blocking reason names the rejected request.

## Scope limits

- Recording a decision (`accept`, `reject`) is entry 4, and the `accept` dispatch stage is entry 5; neither is part
  of this work item.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
