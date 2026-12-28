---
title: "Recovery session 3/3: steward review of every recovery session, and [escape-hatch] drafts for root causes"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0392
  - WI-0393
---

Part 3 of 3: the steward reviews every recovery session, and each root cause becomes a tagged draft, so that few cases need one.

## Observed need

On 2026-12-23, within 18 minutes (16:06Z to 16:24Z), five work items were flagged `needs-user` for one shared cause: WI-0322, WI-0331, WI-0345, WI-0323 and WI-0271, whose flag also asks a second question about its plan. The records held `~/src/github/sdlc` as `repository.root`, which the work-item schemas refused. WI-0331's flag says the pre-commit hook "refuses every commit that stages a path of this work item". The cause lay outside every one of these work items. Commit 0320dcdfe (17:08Z), which names no work item, corrected the schemas, and four of the flags were cleared at 17:31Z, 85 minutes after the first.

The dispatcher has no answer for such a case: its definition says anything beyond its listed commands "is the user's to do". The owner asked on 2026-12-28 for an escape hatch, and for every use of it to be reviewed so that few cases need it. The evidence above is one incident. The sdlc repository has no guidelines file, so no scope clause can be named.

## Required behavior

1. An unreviewed recovery record makes the steward due at once, whatever `stewardEvery` says. The steward's prompt names the record, and a command marks it reviewed, so the steward does not stay due.
2. The session returns its root cause as draft text, or names the open work item or draft that covers it. The launcher checks that a named one exists and is open. Otherwise it writes the draft, with `[escape-hatch]` at the start of the title.
3. For each record the steward checks: was the session needed, did the owner approve it, is the cause covered, did the change stay small? It writes a missing `[escape-hatch]` draft itself. The stability improver leaves these cases to the steward.
4. Each process review reports the number of sessions, their causes, repeats of a cause, and the open `[escape-hatch]` drafts and work items. It counts drafts in both draft directories.
5. `[escape-hatch]` drafts reach the owner for approval in both filing modes. On 2026-12-28 `filing-target` for the sdlc repository printed `proposal-only` with a directory the request filer does not read, which held 82 drafts. The waiting draft `WI-0330-sdlc-stability-improver-proposal-only-drafts-unreported` reports the same gap.
6. When a cause repeats, the dispatcher's recommendation names the open item that should have fixed it.

## Scope limits

- The tag is a title prefix, like `[steward-tested]` in WI-0381. No new front-matter field.
- The owner still approves or rejects every draft.
- Two waiting drafts overlap and are to be read when planning: `WI-0322-sdlc-stability-improver-primary-tip-moved-outside-orchestrator-unverified-v2` and `entry-review-agents-standing-needs-user-items`.
