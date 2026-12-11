---
title: Dispatch ranking must not count a withdrawn work item as a waiter that raises the priority of the work items it depends on
priority: low
authoredBy: sdlc-reviewer WI-0143
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Work item: WI-0143 (`work-item withdraw` and the `withdrawn` status), re-review of tip
c34cff6e after its rebase onto master 1c4cf3bf.

In `.claude/scripts/sdlc-dispatch-preview.mjs`, `classify` records the waits of a work-item.json
(`addWaits(waits, workItemId, dependsOn...)`) before it checks the status, so a record whose status is outside
the dispatch lifecycle (`deferred`, and now `withdrawn`) still counts as a waiter in `waitingSets`
(WI-0233). A withdrawn request-only item, by contrast, adds no waits (WI-0143 returns before the wait step),
so the two kinds of withdrawn item behave differently.

Reproduced with the preview on a scratch repository (reviewer scratch
`.claude/.scratch/WI-0143/reviewer-rr-rank.sh`, output `reviewer-rr-rank-output.txt`): WI-0003 is `withdrawn`,
`urgent`, with `dependsOn: ["WI-0001"]`; WI-0001 is `planned`, `low`; WI-0002 is `planned`, `medium`. The preview
reports WI-0001 with `effectivePriority: urgent`, `priorityFrom: WI-0003` and `unblocks: [WI-0003, ...]`, and
`start` lists WI-0001 before WI-0002, although the work item that would be "unblocked" will never be done.
`work-item next` selects WI-0002, so the two disagree about which item is next. WI-0233_REQ_007_AC_006 excludes
only `complete` items from the waiting sets, and WI-0143 limited itself to selection, stage and blocking
(its implementation result records this as a finding).

## Required behavior

The waiting sets of the dispatch preview (and of any other implementation of them) count only work items that
can still be started or planned as waiters. A `withdrawn` work-item.json adds no waits, as a withdrawn
request-only item already adds none. Decide, and state in the request's plan, whether `deferred` is treated the
same way; its present behavior is not necessarily wrong, since a deferred item may be resumed.

## Scope limits

Only the wait collection and its tests, and the statements of the start order that name which work items count
(SKILL.md, the comment above `START_ORDER`). The `withdrawn` status, `work-item next`, and the stage a withdrawn
item gets do not change.
