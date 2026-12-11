# Phase 09: orchestration by status and priority

## Milestone

A work item's status names who acts next, each value means one thing wherever it is read, and the dispatcher selects
the agent from the status and orders candidates by priority, keeping only claims, runtime overlays and dependencies as
other facts; and an integrating system can define its own statuses within fixed categories that sdlc implements.

## Purpose

`.docs/work-item-statuses/` (WI-0081) reviewed the work-item statuses. `current-statuses.md` found that only
`planned`, `active` and `complete` take part in the flow, that the other five values of work-item/v3 are classified
`other`, that `complete` means "reviewed, not merged" on a context branch and "merged" on the primary branch, and that
the stage is derived from branches, commits, task records, review decisions, round files, orchestrator state, claims,
dependencies and configuration. `recommended-statuses.md` recommends fourteen statuses, each naming at most one acting
agent, with their transitions, the mapping from today's values and the selection rule. `approaches.md` recommends
approach D (fixed categories with statuses an integrating system may define), introduced in two steps: first the
recommended set as a fixed enum, then the category layer and the registry. `do-not-work.md` (WI-0100) designs the
`withdrawn` value, which WI-0143 implements. This phase proposes the two steps, the first split into the schema and
migration and the dispatch change.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0901](0901-work-item-request.md) | A work-item schema version with the recommended status set, and the migration of existing records | low | WI-0143 | |
| [0902](0902-work-item-request.md) | Agents commit status transitions and dispatch selects the agent from the status | low | 0901 | |
| [0903](0903-work-item-request.md) | Status categories and a status registry for integrating systems | nit | 0902 | |

## Before filing

- WI-0143 (active), "Add sdlc work-item withdraw and a withdrawn status for work items that will not be done", adds
  `withdrawn`; WI-0135 (active) adds abandoning a started work item. Both change the status vocabulary first.
- The selection rule of `recommended-statuses.md` already reflects WI-0233 (effective priority, unblocks weight and
  count) and WI-0188 (waiting time between the two integrator stages), both complete; WI-0251 (complete) now starts an
  `integrate` before a `plan-integrate`, which request 0902 must keep.
- These requests change every agent definition, the classification, the hooks' status checks and every record. They
  are proposed late for that reason; decide them only after phases 02 and 07 have changed the dispatcher.

## Sources

- `.docs/work-item-statuses/README.md`, `.docs/work-item-statuses/current-statuses.md`,
  `.docs/work-item-statuses/recommended-statuses.md` and `.docs/work-item-statuses/approaches.md` (recommendation).
- `.docs/work-item-statuses/do-not-work.md` ("Chosen option", "Follow-up"): the `withdrawn` status, requested as
  WI-0143.

## Not proposed

- `withdrawn` alone: WI-0143.
- Ageing of priorities: `recommended-statuses.md` does not recommend it until starvation is observed.
