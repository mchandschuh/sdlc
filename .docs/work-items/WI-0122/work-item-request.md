# Re-review a rebased work item only when the rebase stopped on a conflict

## Observed need

Repository: sdlc. Sources: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`), the reviewer
runs of the dispatcher session that started at 2026-11-29T00:31:47Z, and the process reviews of 2026-11-29.

Today the integrator sends an accepted work item back to the reviewer whenever its rebase onto the primary
branch meets a file that both the primary branch and the work item changed, also when the rebase is clean.
The event log holds 23 `rereview` events since 2026-11-28T17:05Z. Seven fall between 2026-11-29T01:07:25Z and
02:12:07Z:

| Time | Work item | Shared files | Rebase |
| --- | --- | --- | --- |
| 01:09:16 | WI-0050 | SKILL.md, tests/command-discovery.test.ts | by the implementer after a handoff |
| 01:10:19 | WI-0064 | SKILL.md | clean |
| 01:10:56 | WI-0069 | SKILL.md | clean |
| 01:19:43 | WI-0064 | SKILL.md | clean |
| 01:22:06 | WI-0050 | SKILL.md, tests/cli-parse-failure.test.ts | conflict in SKILL.md, resolved |
| 01:28:36 | WI-0050 | .claude/agents/sdlc-implementer.md | clean |
| 01:52:45 | WI-0065 | SKILL.md, tests/agent-definitions.test.ts, tests/command-discovery.test.ts | conflicts, resolved |

Nine re-review runs ended in that time. They used 260,688 output tokens and 71 minutes of reviewer time. Seven
accepted the branch unchanged. Two ended with a high finding, and neither finding came from the rebase:
WI-0051 FIND-009 is in code that predates the rebase, and WI-0050 FIND-012 is the time limit of the work
item's own test under load. WI-0064 was accepted three times after clean rebases, each time overtaken by
another landing in SKILL.md, and was merged at 01:50:33, 48 minutes after its first re-review started. The
earlier reviews of 2026-11-29 counted 13 finished re-reviews with one defect, in a shared pinned-list test.

The user decided on 2026-11-29T01:06:51Z, in the dispatcher session, in answer to proposal P5 of the process
review: "yes, if the rebase is clean no/op and tests still pass, we can proceed w/ merge confidently".

## Required behavior

When the integrator's rebase of an accepted work item onto the primary branch finishes without stopping on a
conflict, and every gate passes on the rebased tip, the work item is merged without a re-review. This holds
also when the primary branch changed files that the work item changes; the merge commit names those files.

A rebase that stopped on a conflict still requires a re-review of the rebased branch, however the conflict
was resolved, as today.

The rule reads the same wherever it is written or computed: the integrator definition, the sdlc guide
(SKILL.md, section 7), the orchestrator state script and the dispatch classification, and the tests that pin
them.

## Scope limits

The review before the first integration, the gates, the round limits and the handoff to an implementer do
not change. A branch that received new commits from an implementer after its accepted review is still
reviewed again. This request narrows the independent review only as far as the user's decision quoted above.
WI-0086 (holding integrations that would outdate a re-review in progress) and WI-0084 (shared pinned-list
tests) are separate work items on the same ground.
