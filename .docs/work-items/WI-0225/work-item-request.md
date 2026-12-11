---
title: Say in the work-item list help and response schemas that a withdrawn request is withdrawn
priority: low
---

## Observed need

WI-0143 (review task WI-0143-30000000, round 1, finding WI-0143-30000000_FIND-002) adds the `withdrawn`
status: a request-only work item whose front matter has `status: withdrawn` is listed by `sdlc work-item list`
with status `withdrawn`, not `written`. Three descriptions outside WI-0143's owned paths still say that every
request-only entry is `written`:

- the description of `sdlc work-item list` in src/cli/commands/work-item/list.command.ts and its golden help
  file tests/fixtures/cli-help/work-item-list.txt: "a request-only entry has the status written";
- the `status` property description of schemas/sdlc-cli-work-item-list/v1/sdlc-cli-work-item-list.schema.json:
  "The work-item lifecycle status, or written for a request-only intake entry.";
- the same `status` description in the work-item next response schema (schemas/sdlc-cli-work-item-next/,
  the version `work-item next` emits).

The behavior is right (WI-0143-10000000_TC-LIST-WITHDRAWN); only the wording is stale.

## Required behavior

- The `work-item list` help says that a request-only entry has the status `written`, or `withdrawn` when its
  front matter has `status: withdrawn`; the golden help file and characterization literals follow.
- The `status` descriptions of the list response schema and of the current next response schema say the same.
  Only `description` text changes; no schema keyword, enum, or required property changes.

## Scope limits

- No change to the list, next, or withdraw behavior, their options, or their JSON output.
- No new schema version: description text only, changed in place.
- Depends on WI-0143 being merged.
