---
title: "BUG: a strategy-review record left uncommitted by a blocked run stops the next reviewer"
priority: medium
---

## Observed need

Repository: sdlc. Sources: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`), the dispatcher
session that started at 2026-11-29T00:31:47Z with its subagent transcripts, and the process reviews of
2026-11-29 (third review, issue 11; fourth review, issue 3). All times are UTC on 2026-11-29.

A strategy reviewer writes `.docs/work-items/<ID>/strategy-review/round-<n>.json`, stages it and commits it.
When the commit is blocked for a reason outside the review, the file stays in the planning worktree, staged
and not committed. `.claude/agents/sdlc-strategy-reviewer.md` then stops the next reviewer of that round,
because one of its preconditions is that the file "does not exist yet". The classification keeps listing the
strategy review as ready to start, since no committed record exists, and a person has to step in.

Three strategy reviews ended with an uncommitted record:

| Work item | Commit blocked by | Next run | User step |
| --- | --- | --- | --- |
| WI-0084 | `/tmp` had no inodes left (about 01:37 to 01:41) | stopped on the precondition | asked 01:42:31; the user committed the record by hand at 01:44:29 |
| WI-0080 | the same | replaced the file and committed | none |
| WI-0089 | the origin URL of the shared repository was unset (02:17 to 02:36) | 02:37:22 to 02:38:01, stopped: "precondition failed (1st): round-1.json already staged from the blocked run" | asked 02:38:08, answered 02:42:16; asked again 02:51:23; the review was still held at 03:13 |

The same state was handled in two different ways (WI-0084 and WI-0089 stopped, WI-0080 went on), and it cost
three questions to the user and one work item held for more than 35 minutes.

The reviewer whose commit is blocked cannot clear the state either. The WI-0089 reviewer tried to unstage its
record and move it to its scratch directory; the agent guard blocked the command at 02:33:56 ("the strategy
reviewer changes nothing except committing its findings record in the planning worktree").

Round reviews do not have the problem: the review records of WI-0082 and WI-0070 were left staged at 02:34 and
02:35, and the next reviewers wrote and committed their own records.

## Required behavior

- A strategy-review round counts as done only when its record is committed on the planning branch.
- A `round-<n>.json` that exists in the planning worktree without being committed does not stop a strategy
  reviewer. The reviewer does its own review, replaces the file with its own record, and commits it. It does
  not use the uncommitted file as its record or as evidence.
- A strategy reviewer stops for an existing record only when a committed record of that round exists.
- A strategy reviewer whose commit is blocked says in its report that the record is in the worktree and not
  committed, and why.
- The user is not asked about an uncommitted strategy-review record.

## Scope limits

- The strategy reviewer's definition and the test of the agent definitions. If a check in the dispatch
  classification or in the orchestrator state script can carry the rule instead of the definition text, the
  planner may choose it.
- No change to what the agent guard allows a strategy reviewer to do.
- No change to round reviews, to the format of the findings record, or to how a blocked commit is reported by
  other agents.
- Not the causes of the blocked commits: WI-0080 and WI-0117 (temporary directories) and WI-0126 (the shared
  repository's Git configuration) cover those.
- Tests use temporary repositories, never the repository's own `.docs` data.
