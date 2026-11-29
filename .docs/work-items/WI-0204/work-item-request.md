---
title: Define what the integrator does when a record lands between the landed-records listing and the merge
priority: low
---

## Observed need

Repository: sdlc. Work item: WI-0128 (Do not repeat integration gates when only another work item's record
landed on the primary branch), round 1 review of branch tip 9dbb7c6d.

WI-0128 changes the Merge subsection of stage `integrate` in `.claude/agents/sdlc-integrator.md`: before the
merge the integrator lists the commits on the primary branch that the gated tip does not contain
(`git rev-list <gated tip>..<primary>`), merges the gated tip when each of them changes only another work
item's `.docs/work-items/<other ID>/` files, names them in a `Landed records:` paragraph of the merge message,
and afterwards confirms that `git diff --name-only <gated tip> <merge commit>` lists no path other than the
paths of the commits that paragraph names.

The listing and the `git merge --no-ff <branch>` are separate agent turns, so they are seconds to a minute
apart. Request filings and start commits keep landing in that window without the integrator lock: the WI-0128
request counts 19 start commits between 01:06Z and 02:12Z on 2026-11-29, about one every three and a half
minutes. A commit that lands in the window is merged but not named in the `Landed records:` paragraph, and
the tree confirmation then lists its path. The definition says what the confirmation must find, but not what
the integrator does when it fails; the merge has already landed and a merged commit is never amended. The
implementer of WI-0128 recorded this as a limitation (WI-0128-20000000 result, third limitation), and the
review recorded it as a lesser finding (WI-0128-30000000_FIND-001), because the definition before WI-0128 had
no failure path for the tree confirmation either.

## Required behavior

- A commit that reaches the primary branch between the integrator's listing of landed records and the merge
  either cannot end up in the merge commit unnamed, or is detected right after the merge.
- When the tree confirmation of stage `integrate` finds a path that no named commit explains, the integrator
  definition says what to do: for example, when every unexplained path belongs to a commit that changes only
  another work item's records, report those commits in the report and the merge stands; otherwise clean up and
  flag the item, as for a failed test run on the primary branch.
- The proof that the merged code is the gated code stays: a code change that the gates did not cover is never
  accepted silently.

## Scope limits

- The rule of WI-0128 (which landed commits are accepted, the `Landed records:` paragraph, a new rebase and
  gate run for any other change) does not change.
- `sdlc work-item new`, `sdlc work-item start` and the orchestrator locks do not change, unless planning shows
  that a lock is the smallest way to close the window.
- A merge commit on the primary branch is never amended or replaced.
