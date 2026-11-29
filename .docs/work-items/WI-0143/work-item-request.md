---
title: Add sdlc work-item withdraw and a withdrawn status for work items that will not be done
priority: medium
---

Implement the option chosen in .docs/work-item-statuses/do-not-work.md (written for WI-0100, on its context
branch WI-0100-do-not-work-design until it is merged): a `withdrawn` status, stored in the request front matter
of a request-only work item and in the `status` of `work-item.json`, set by a new `sdlc work-item withdraw`
command.

## Observed need

A request filed with `sdlc work-item new` is sometimes no longer needed by the time someone gets to it. Today
there is no way to say so: `sdlc work-item list` always reports a request-only item as `written`, the request
front matter accepts only `title` and `priority`, work-item/v3 has no do-not-work status, and `sdlc work-item
next` and dispatch keep selecting the item (dispatch gives a request-only item stage `plan`).

## Required behavior

- **One value in both kinds of directory: `withdrawn`.**
  - A request-only directory stores it as an optional third front-matter key, `status: withdrawn`, whose only
    allowed value is `withdrawn`; without the key the item is `written`, as today. work-item-request/v1 and
    `parseRequestDocument` (src/core/work-item-request.ts) accept the key.
  - A directory with `work-item.json` stores `"status": "withdrawn"`, a new value of the work-item status enum
    (work-item/v3, changed in place as WI-0072 added `priority`; also work-item/v4 if WI-0085 has landed).
- **Setting it:** `sdlc work-item withdraw --work-item <ID> [--reason <text>] [--json]` makes one commit on
  master, as `work-item new edit` does (it reads master only, uses an isolated index and a compare-and-swap on
  the master tip, and rolls back the same way). The subject is `<ID>: withdraw: <title>`, and the reason becomes
  the commit body.
  - A request-only item gets `status: withdrawn` with its title, priority and body kept byte for byte. A legacy
    `# Title` request is converted to front matter: the heading's title, `priority: medium`,
    `status: withdrawn`, then the body.
  - A `planned` item whose context branch does not exist gets `status` set to `withdrawn` in `work-item.json`.
  - It refuses, changing nothing, while the planning branch `<ID>-planning` exists, for a started item
    (`active`, or its context branch exists), for `complete`, and for any other status.
  - An item that is already withdrawn succeeds with no commit and reports `changed: false`.
- **Listing:** `sdlc work-item list` shows `withdrawn` for both kinds of directory, and `--status withdrawn`
  is accepted (`WORK_ITEM_LIST_STATUSES`).
- **Not selected for work:**
  - `sdlc work-item next` passes over `withdrawn` items as it does `complete` ones.
  - `.claude/scripts/sdlc-dispatch-preview.mjs` and `sdlc work-item dispatch` give a withdrawn request stage
    `other` instead of `plan`; a withdrawn `work-item.json` already gets `other`.
  - `sdlc-planner`'s precondition excludes a withdrawn request.
  - `withdrawn` never satisfies `dependsOn`.
- `sdlc work-item new edit` keeps the `status` line byte for byte when it edits a withdrawn request, and
  `sdlc work-item summary` reads such a request.
- Document the command and the status in SKILL.md, and add do-not-work.md to the index in
  .docs/work-item-statuses/README.md.

## Scope limits

- Only `withdrawn` is added. `deferred` keeps its meaning, and the other statuses recommended in
  .docs/work-item-statuses/recommended-statuses.md (WI-0081) are not adopted.
- Abandoning a started work item, one that is `active` or has a context branch, is out of scope.
  WI-0135, "Add capability to abandon a work item" (a request without a body), may cover that. Whoever plans
  either item should check the other for overlap.
- The pre-commit hook's request check needs no change; it checks only for a title.
- No existing work item is withdrawn by this work item.
