# Do not repeat integration gates when only another work item's record landed on the primary branch

## Observed need

Repository: sdlc, 2026-11-29. Sources: the final report of the integrator run on WI-0064 that started at
01:30:49Z, the orchestrator event log, and process review 2026-11-29, second review, watch item W21.

The integrator rebased WI-0064 onto the primary branch (tip dc96603) and ran the gates. The suite needed four
runs under load before it passed. Before the merge, the primary branch moved to 2824d86, a commit that adds
only `.docs/work-items/WI-0112/work-item-request.md`. The integrator checks that the merge commit's tree
equals the gated tip, so it rebased again (b050429) and repeated the gates. By then the temporary directory
had run out of inodes and no test could run. The integrator restored the old tip and flagged the work item
for the user at 01:38:36Z. WI-0064 was merged by a later run at 01:50:33Z (723df5f).

The same happened once before without a repeated gate run: 5a9d1f8 (the WI-0100 request) landed between the
rebase and the merge of WI-0044, and the merge tree differed from the gated tip by that one file.

Two kinds of commit reach the primary branch without the integrator lock: a request filing, which takes no
lock, and, since a972b58 (2026-11-29T01:06:14Z), the start commit of a work item, which an implementer makes
under the main-checkout lock. 19 start commits landed between 01:06Z and 02:12Z.

Count: 2 landings during an integration, 1 repeated gate run, 1 flag for the user.

## Required behavior

A commit that lands on the primary branch during an integration and changes only files under
`.docs/work-items/<ID>/` of another work item (a request filing or a start commit) does not make the
integrator repeat the rebase and the gates.

Either such a commit cannot land while the integrator lock is held: it waits for a bounded time, or fails
with one line that names the holder. Or the integrator's check accepts it explicitly: the merge commit's tree
equals the gated tip's tree except for the paths of those commits, and the merge commit names them.

Any other change of the primary branch during an integration still leads to a new rebase and a full gate run.
The proof that the merged code is the gated code stays.

## Scope limits

Not part of this request: when a re-review is required, holding integrations during a re-review (WI-0086),
and the failure report of a request filing whose commit landed (WI-0103).
