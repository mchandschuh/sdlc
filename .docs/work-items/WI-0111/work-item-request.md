# BUG: a started work item whose implementer stops before its first commit is never dispatched again

## Observed need

Found by the second process review of 2026-11-29 in the sdlc repository, from the dispatch classification
output at 01:26Z and the limitations recorded in the WI-0061 implementation result.

Since WI-0061 was merged (a972b58, 2026-11-29T01:06Z), `sdlc work-item start` commits `status: active` to the
primary branch and creates the context branch at that start commit. Until the implementer makes its first
commit, the work item is `active` on the primary branch and its branch has no commit beyond the primary branch.
Before WI-0061 the start commit was on the context branch, so a started work item always had a branch commit.

`classifyRepository` in `.claude/scripts/sdlc-dispatch-preview.mjs` handles that state in one place:

    if (record.status !== 'planned') {
      push({ title, stage: 'in-progress', reason: `status is ${record.status} with no branch commits` });

It does not look at the claim. `in-progress` has no entry in `ROLE_OF_STAGE`, so such an item is never in
`start`. The rule that turns an unclaimed `in-progress` item into `resume` exists only on the path for branches
that have commits.

At 01:26Z three work items were in this state, each with a live implementer claim, which is correct while the
claim is held:

    {"workItemId":"WI-0070","stage":"in-progress","reason":"status is active with no branch commits"}
    {"workItemId":"WI-0071","stage":"in-progress","reason":"status is active with no branch commits"}
    {"workItemId":"WI-0072","stage":"in-progress","reason":"status is active with no branch commits"}

No work item has been stranded yet: WI-0061 had been on master for 20 minutes. It will happen when an
implementer ends after `work-item start` and before its first commit, and its claim is released. The item then
stays `in-progress` with no agent, is never started again, and is not listed for the user either. Implementers
ended that way often on the same day: two dispatcher relaunches between 00:08Z and 00:32Z cut off 9 agent
runs, 8 of them within 84 seconds of their start (first process review of 2026-11-29, issue 2). An
implementer commits late in its run: the WI-0070 implementer made its first commit 11 minutes after its claim
(01:17Z to 01:28Z), and the implementers of WI-0065 and WI-0068, claimed at 00:44Z, had made none by 01:30Z.

## Required behavior

- A work item that is `active` on the primary branch, whose context branch exists and has no commit beyond the
  primary branch, and whose claim nobody holds, is classified `resume`, so that an implementer continues in the
  existing worktree without running `work-item start` again.
- While an agent holds its claim, such a work item stays `in-progress`.
- A work item that is `active` on the primary branch and whose context branch does not exist is reported for
  the user (`needs-user`) with a reason that names the missing branch.
- A `planned` work item is classified as today.
- The same rules hold for `sdlc work-item dispatch` when it replaces the interim script (WI-0070).

## Scope limits

The classification in `.claude/scripts/sdlc-dispatch-preview.mjs` and its tests. No change to `work-item start`,
to claims or locks, to what an implementer does in stage `resume`, or to any agent definition. Tests use
temporary repositories and temporary orchestrator state, never the live event log or the repository's own
`.docs` data.
