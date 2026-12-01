---
title: A work-item schema version with the recommended status set, and the migration of existing records
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/work-item-statuses/current-statuses.md` (WI-0081): only `planned`, `active` and `complete` take part in the
flow; `accepted`, `blocked`, `implemented`, `implemented-unproven` and `deferred` are classified `other`; `complete`
means "reviewed, not merged" on a context branch and "merged" on the primary branch; and names collide (the stage
`blocked` and the status `blocked`, the task status `implemented` and the work-item status `implemented`).
`.docs/work-item-statuses/recommended-statuses.md` recommends fourteen statuses (`requested`, `plan-review`,
`plan-revision`, `plan-accepted`, `ready`, `in-progress`, `scope-review`, `in-review`, `rework`, `approved`,
`needs-user`, `deferred`, `complete`, `withdrawn`), where each status is stored, and a mapping from today's values.
`.docs/work-item-statuses/approaches.md` recommends adopting that set first as a fixed enum: "a successor to
work-item/v3 with these values, the migration of existing records by the mapping in recommended-statuses.md".

## Required behavior

- A new work-item schema version whose `status` enum is the recommended set, with the meanings of
  `recommended-statuses.md`; the earlier versions stay valid under their own contracts.
- A migration that rewrites existing records by the mapping of `recommended-statuses.md` ("Mapping from today's
  states"), including the split of `complete` into `approved` on a context branch and `complete` on the primary
  branch, reported and reviewed like the other `ref migrate-*` commands.
- The readers named in "Other readers outside the agents" accept the new values: `work-item start`, `work-item next`,
  `work-item list --status`, the pre-push release-impact check, and `scopeRequestCheck`.
- The request side keeps `requested` as the absence of a stored status, and `withdrawn` as WI-0143 stores it.

## Scope limits

- No change to who sets which status, or to how dispatch selects a stage: request 0902.
- No registry or categories: request 0903.

## Depends on

WI-0143, "Add sdlc work-item withdraw and a withdrawn status for work items that will not be done" (active on
2026-12-01).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0901, phase 09 "orchestration by status and priority".
Reviewed documents: `.docs/work-item-statuses/current-statuses.md` ("Observations", "Other readers outside the
agents"), `recommended-statuses.md` ("The statuses", "Where the status is recorded and read", "Mapping from today's
states", "What adoption would change") and `approaches.md` ("Recommendation", step 1).
