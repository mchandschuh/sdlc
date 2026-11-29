---
title: Let a request name the work items it depends on, and plan it only after they are planned
priority: medium
---

## Observed need

A request-only work item can state a dependency only in prose. Nothing reads the prose, so dispatch starts a
planner. The planner cannot write the plan: `work-item validate` rejects a `dependsOn` entry that names a
request-only work item.

Occurrences in the sdlc repository, from `<git-common-dir>/sdlc-orchestrator/events.jsonl` and the
dispatcher's transcript:

- WI-0073 (2026-11-29; process review of that date, second review, issue 5). Its request named WI-0072, which
  was request-only. Two planner runs (13,294 and 16,797 output tokens) ended in a needs-user flag at 01:06:46Z.
- WI-0141 (2026-11-29). Its request begins "Depends on WI-0138", and WI-0138 is request-only. WI-0141 has
  priority `high` and WI-0138 `medium`, so dispatch started WI-0141's planner first (claim at 16:13:58Z). The
  planner drafted for five minutes (30,861 output tokens), met the validation refusal, and flagged needs-user
  at 16:19:08Z. The dispatcher's question about the flag stopped all dispatching from 16:19:54Z to 16:32:09Z:
  16 finished agents were recorded, and 17 new agents started, only after the answer. The user decided that
  WI-0141 stays flagged until WI-0138's planning is merged; the flag is then cleared by hand.

The process review that recorded the first occurrence set a second one as the condition for this request
(watch item W20).

## Required behavior

- A request document can declare the work items it depends on, in a form the CLI reads (for example a
  front-matter key), and `work-item new` can set the declaration.
- `work-item next` and the dispatch classification do not select a request-only work item for planning while
  a declared dependency has no `work-item.json` on the primary branch. They report it as blocked and name the
  dependency, as they report blocked work items today. When every declared dependency is planned, the request
  is planned in its normal order.
- Planning copies the declaration into `dependsOn` of `work-item.json`.
- A malformed declaration is reported like any other violation of the request document rule.

## Scope limits

`work-item validate` keeps rejecting a `dependsOn` entry that names a request-only work item. Dependencies on
work items in other repositories are WI-0142. Dependencies are never inferred from prose: only the declaration
counts. Priorities are unchanged: a dependency is selected at its own priority. Existing requests are not
migrated.
