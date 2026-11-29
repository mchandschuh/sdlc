# Report a failing gate on the primary branch once, before every work item hits it

## Observed need

Found by the process reviews of 2026-11-28 and 2026-11-29 in the sdlc repository, from the orchestrator
event log (`<git-common-dir>/sdlc-orchestrator/events.jsonl`).

Three times in two days a configured gate failed on the primary branch itself. Each time every agent
found the failure on its own by running the gates in its worktree, and each work item stopped separately:

1. 80313d9 (2026-11-28T17:19Z) reached master with 5 failing tests. Every implementer's and integrator's
   gate failed until 6e94bb6 (WI-0074); two needs-user flags cite it.
2. The `schema-validate` gate failed on master and in every worktree until d1e8f40 removed it from the
   gate list. 8 of the 13 needs-user flags of 2026-11-28 name it (among them WI-0046, WI-0049, WI-0051 and WI-0061),
   which made it the largest cause of questions to the user that day.
3. d9ca8e1 (2026-11-29T00:08:24Z) changed the round limits in `.claude/sdlc-orchestrator.json`, and 4
   tests in tests/claude-entry-dispatch.test.ts failed on master until 42944f4 (00:25:39Z). In those 17
   minutes the same failure had three different outcomes:
   - WI-0063: the integrator ran the gates, ran them again on master to show the failure was not the
     work item's, flagged the item needs-user (00:17:36Z) and filed WI-0095.
   - WI-0050: the re-review recorded the failure as high finding FIND-008 and decided
     `changes_requested` (667753f), while its report says "The WI-0050 implementation has no defect".
     That used review round 1 of 2, and at 00:35:55Z an implementer was started for rework round 2 with
     nothing to change.
   - WI-0063 and WI-0044 were accepted in review (00:14:57Z, 00:18:42Z) because their branches were cut
     before d9ca8e1, so the reviewers never saw the failure the integrator then hit.
   The dispatcher's question about WI-0063 was open from 00:19:02Z to 00:31:33Z. No agent completion was
   processed in that time, and the session was then restarted with 11 claims left behind.

Nothing records whether the primary branch passes its gates, so an agent cannot tell a failure it caused
from one it inherited without repeating the run on the primary branch.

## Required behavior

A command runs the configured gates on the tip of the primary branch, in a clean checkout of that commit,
and records the result for that commit: each gate, pass or fail, and the failing tests or output summary.
A result is reused until the primary tip changes.

While the recorded result for the current primary tip is a failure, the dispatch classification reports
it once, as one `attention` entry for the user that names the commit and the failing gate, and does not
list stage `integrate`. Held work items stay visible in `items` with that reason. They are listed again
when the primary tip passes.

A read-only form of the command prints the recorded result, so an implementer, reviewer or integrator
whose gate fails can compare its failures with the primary branch's and report an inherited failure as
such, not as a finding against the work item.

The same rule applies to `sdlc work-item dispatch` if that command replaces the interim script (WI-0070).

## Scope limits

A command and the classification only: no Git hook runs it (a hook is a later request, after the command
has soaked). It never fixes, reverts or skips anything, and it never authorizes merging a work item whose
gates fail. The gate list stays the one in the configuration. The gates do not run in the main checkout's
working tree. Agent definitions are not changed by this work item. Tests use temporary repositories, never
the repository's own `.docs` data or its live orchestrator state.
