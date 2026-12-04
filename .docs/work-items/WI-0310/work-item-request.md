---
title: "BUG: request drafts that do not parse are offered for approval, and approving one can only fail"
priority: low
authoredBy: sdlc-steward WI-0150
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository by the process review of 2026-12-01 (`.docs/process-reviews/2026-12-01.md`,
issue 1).

WI-0150 (merged at ed54ac0c, 2026-11-30T20:57:56Z) made `fromRepository` a required key of a request draft's
header: `parseRequestDraft` in `.claude/scripts/sdlc-orchestrator-lib.mjs` fails a draft without it, and no value
is substituted. Eight drafts written before that merge still wait in
`.claude/.scratch/sdlc-work-item-new/requires-approval/` of the main checkout:

- `WI-0149-steward-draft-approvals-stop-dispatch` (`high`)
- `WI-0161-steward-question-answer-routing`
- `WI-0161-steward-question-guard-rules`
- `WI-0166-steward-load-measurement-beside-gates`
- `WI-0174-implementer-dispatch-preview-overrides`
- `WI-0179-implementer-stale-dependson-schema-description`
- `WI-0237-steward-config-edit-stops-integration`
- `WI-0242-reviewer-tests-ignore-caller-sdlc-config`

`readRequestDraft`, run on each of the 22 drafts waiting on 2026-12-01 at about 18:25Z, returns
`the header has no non-empty single-line fromRepository` for these eight and parses the other fourteen.

Nothing tells the user or the dispatcher before the approval:

- `pendingRequests` in `.claude/scripts/sdlc-dispatch-preview.mjs` lists a draft that does not parse like any
  other, with the header values it could read. The classification of 2026-12-01T18:12Z listed all 20 drafts then
  waiting with `key`, `title`, `priority`, `requestedBy` and `path`, and counted them in
  `counts["requires-approval"]`. The dispatcher's report of 18:12:18Z says "20 request drafts await your approval"
  and "I'll ask about the 20 drafts next".
- `request approve <key>` of `.claude/scripts/sdlc-orchestrator-state.mjs` moves the file to `accepted/` and logs
  `request-approved` without reading it.
- The request filer then moves the draft to `failed/` with the reason, 60 seconds after its last modification, and
  files nothing. The user has answered a question, the event log says the draft was approved, and no work item
  exists.

The review of WI-0150 recorded the change as finding WI-0150-30000000_FIND-010 (waived, "reported to the
dispatcher"), and the implementation result lists it as a limitation. The dispatcher session that was told ended
on 2026-12-01 at 00:31Z; the session started at 18:00:50Z offers the eight drafts for approval. No draft has
failed this way yet: `failed/` is empty, because none of the eight has been approved.

How often: 8 of the 22 drafts waiting. The same happens to any draft an agent writes with a missing or
misspelled header key, a priority outside the five values, or a `key` that differs from the file name.

## Required behavior

- The classification says which waiting drafts do not parse: each entry of `requests` for such a draft carries
  the parser's reason, and the other entries carry none.
- The dispatcher does not ask the user to approve a draft that does not parse. It reports the draft with the
  reason and asks only whether to reject it.
- `request approve <key>` refuses a draft that does not parse: it exits with an error that names the reason,
  moves nothing and logs no `request-approved` event. `request reject` is unchanged.
- Tests cover a draft without `fromRepository`, a draft with an unknown priority, and a valid draft, for the
  classification entry and for `request approve`.

## Scope limits

- No value is substituted for a missing header key: the decision of WI-0150 stands.
- The header format, the filer, and the rule that agents never edit, move or delete a draft are unchanged.
- The eight drafts named above are not migrated by this work item. The user decides what happens to them.
- No change to `request reject`, to `rejected/`, `accepted/` or `failed/`, or to how the filer treats a draft
  that stops parsing after it was approved.
