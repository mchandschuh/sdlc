---
title: "BUG: an accepted re-review is outdated before its work item is integrated, because the hold ends when the re-review is accepted"
priority: high
---

## Observed need

Repository: sdlc. Source: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`) of 2026-11-29,
read by the process review of that date (eleventh review). All times are UTC.

WI-0086 holds every `integrate` work item whose branch changes a file that a work item in re-review also
changes (`holdIntegrationsDuringReReview` in `.claude/scripts/sdlc-dispatch-preview.mjs`). The hold ends when
the reviewer clears the re-review request, which it does when it accepts. From then on the start order
(priority, then stage, then work-item id) decides, and it does not prefer the work item that was just
re-reviewed. Other work items that change the same files land first, and the accepted re-review is out of date
before its work item is integrated. The next integration of that work item rebases again and asks for another
re-review.

Four work items in the dispatcher session that started at 15:48:43:

| Work item | Re-review accepted | Its next integration started | Landed in between, on a file both change | Outcome |
| --- | --- | --- | --- | --- |
| WI-0148 | 18:31:29 | 18:44:00 | WI-0138 (59b01ec, 18:42; `scripts/install.mjs`, `tests/foreign-repository-hooks.test.ts`) | conflict, second `rereview` event at 18:45:16 |
| WI-0097 | 17:44:44 | 19:25:49 | WI-0147 (9df8f81, 18:15:32) and WI-0170 (6167dd3, 19:21:19), both changing `.claude/scripts/sdlc-orchestrator-lib.mjs`, `.claude/scripts/sdlc-orchestrator-state.mjs` and `tests/claude-entry-dispatch.test.ts` | 4 conflicts, second `rereview` event at 19:27:49; the second re-review ran 858 seconds and used 38,036 output tokens |
| WI-0098 | 17:59:40 | 19:28:06 | WI-0141 (7df1315, 18:47:09; `.claude/agents/sdlc-planner.md`, `.claude/agents/sdlc-strategy-reviewer.md`, `tests/agent-definitions.test.ts`) and WI-0142 (a63889d, 18:57:44; `schemas/work-item/v4/work-item.schema.json`, `tests/work-item-dependencies.test.ts`) | conflict, `rereview` event at 19:30:15 naming 5 files; the re-review ran 650 seconds and used 27,567 output tokens |
| WI-0165 | 19:20:58 (request cleared at 19:19:37) | 19:54:00 | WI-0170 (integration claimed at 19:19:48, eleven seconds after the request was cleared; merged 19:21:19; `tests/agent-definitions.test.ts`), then WI-0169 (f9653fc, `SKILL.md`), WI-0109 (3bf666b) and WI-0151 (f701e82, `SKILL.md`) | second `rereview` event at 19:54:17 (`SKILL.md`, `tests/agent-definitions.test.ts`) after a rebase without a conflict |

The same is about to happen a second time to WI-0098: its re-review was accepted at 19:41:32, WI-0151 was
integrated first (claimed 19:51:57, merged f701e82 at 19:53:06, changing `tests/work-item-dependencies.test.ts`),
and `git merge-tree --write-tree master WI-0098-complexity-ratings` at f701e82 reports a conflict in that file.

Over the whole event log 14 work items have two or more `rereview` events (WI-0044 five, WI-0050 four).

WI-0188 (planned) orders `plan-integrate` and `integrate` within one priority by the author date of the commit at
the branch tip, oldest first. A re-review commits a new review record, so the tip of a re-reviewed branch is the
newest in the queue. Under that rule a re-reviewed work item starts last within its priority. WI-0122 (accepted,
not merged) removes the re-review after a rebase without a conflict; three of the four cases above followed a
conflict and stay.

Each outdated re-review costs a reviewer run (4 to 14 minutes, 16,000 to 38,000 output tokens in the cases above)
and one more run of the one integrator, which 27 work items were waiting for at 19:49.

## Required behavior

- A work item whose re-review was accepted is integrated before any other work item whose branch changes a file
  that its branch also changes, whatever the priorities of the two. The other work items stay held, visible in
  `items` with a reason that names the work item they wait for, as during the re-review.
- The hold ends when the re-reviewed work item is merged, is sent to rework, is handed to an implementer, or is
  flagged for the user.
- A work item that is held this way, and whose own re-review was also accepted, does not hold the one it waits
  for: of two re-reviewed work items that share a file, the one whose re-review was accepted first goes first,
  and no two work items wait for each other.
- Work items whose branches share no file with a re-reviewed work item are integrated as today, and
  `plan-integrate` is never held.
- If `sdlc work-item dispatch` carries a start order when this work item is implemented, it follows the same
  rule.

## Scope limits

- Classification and start order only. Do not change when a re-review is required (WI-0122 owns that), what a
  re-review covers, or the integrator's steps. No review is skipped or shortened.
- The integrator cap stays 1 and the integrator lock is unchanged.
- Tests use temporary repositories, never the repository's own `.docs` data or its live orchestrator state.
