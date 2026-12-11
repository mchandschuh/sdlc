---
title: Remove the kept re-review tip once a work item is merged
priority: low
---

## Observed need

Repository: sdlc. Work item: WI-0201 (hold integrations after an accepted re-review), reviewed at branch tip
9eac4750 of `WI-0201-hold-after-accepted-rereview`.

WI-0201 makes `STATE clear --work-item <ID> --key rereview` (.claude/scripts/sdlc-orchestrator-state.mjs)
keep the tip of the request it removes as `clearedReReview` in the item state, so that the dispatch
classification still recognizes the accepted re-review. Nothing ever removes that key except
`clear --key all`:

- the reviewer clears the request after committing the re-review (.claude/agents/sdlc-reviewer.md), which
  writes `clearedReReview`;
- after the merge, the integrator runs `STATE clear --work-item <ID> --key rereview` again
  (.claude/agents/sdlc-integrator.md, "Clean up"). With no open request it now leaves `clearedReReview`
  alone, so the item state no longer becomes empty and `updateItemState` in
  .claude/scripts/sdlc-orchestrator-lib.mjs no longer deletes `.git/sdlc-orchestrator/items/<ID>.json`.

Before WI-0201 that post-merge clear removed the state file of a re-reviewed work item. After it, every
work item that was ever re-reviewed keeps a state file after it is merged, and `STATE status` lists it among
the items, although the kept tip is read only for work items in stage `integrate` (`acceptedReReviews` in
.claude/scripts/sdlc-dispatch-preview.mjs) and a merged work item is never listed again. The event log of
2026-11-29 shows 14 work items with two or more `rereview` events, so the files accumulate quickly.

## Required behavior

- Once a work item is merged into the primary branch, its kept `clearedReReview` no longer remains in the
  item state, so the state file of a merged work item with no other recorded state is removed as before
  WI-0201.
- `STATE status` does not list a merged work item only because of a kept re-review tip.
- While the work item is not merged, the kept tip stays readable for the WI-0201 hold exactly as now.

## Scope limits

- Do not change when a re-review is required, the WI-0201 hold, or what the reviewer and integrator run,
  unless the chosen fix needs one changed command in an agent definition; state it in the plan.
- Tests use temporary repositories and their own orchestrator state, never the live state.
