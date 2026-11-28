# Hold integrations that would outdate a re-review in progress

## Observed need

Found by the process review of 2026-11-28 in the orchestrator event log of the sdlc repository
(`<git-common-dir>/sdlc-orchestrator/events.jsonl`).

The dispatch classification (.claude/scripts/sdlc-dispatch-preview.mjs, `classifyRepository`) starts
stage `integrate` for the next completed work item whenever the integrator slot is free. It does not look
at work items that are waiting for, or are in, a re-review. So while the reviewer re-reviews one rebased
branch, the integrator lands another work item that changes the same files, and the re-review in progress
is out of date before it is committed. The integrator then rebases the first branch again and asks for
another re-review.

WI-0044 went through this four times in 35 minutes and was still not merged:

| Rebase and `rereview` event | Re-review accepted | Landed on master between the two | Shared file |
| --- | --- | --- | --- |
| 19:42:27Z, tip 4500bed | 19:48:05Z | WI-0045, merge 349615b, 19:44:19Z | tests/command-discovery.test.ts |
| 19:49:19Z, tip 885e37a | 20:03:33Z | WI-0046, merge b6f1650, 19:50:56Z | SKILL.md |
| 20:03:59Z, tip d9f15cf | 20:12:01Z | WI-0049, merge 85664b1, 20:08:01Z | SKILL.md |
| 20:16:44Z, tip 5d6400b | pending | | |

WI-0049 needed two re-reviews for the same reason (19:45:35Z and 19:58:11Z; WI-0046 landed between them).
In total the log has 9 `rereview` events for 5 work items between 19:11Z and 20:17Z, and 4 of the 7
accepted re-reviews were out of date when they were committed, because the classification had started
another landing after the rebase. Each one costs a reviewer run of 4 to 9 minutes and an integrator run.
Work items that document a command in SKILL.md all share that file, so a work item can be passed again
and again while it waits for its re-review.

## Required behavior

While a work item is waiting for a re-review or is being re-reviewed (its item state holds an open
re-review request, or its stage is `review` with a re-review), the classification does not list stage
`integrate` for another work item whose branch changes a file that the waiting work item's branch also
changes (`git diff --name-only <primary>...<branch>` of each). The held work item stays visible in `items`
with a reason that names the work item it waits for. It is listed again when the waiting work item is
merged, is sent to rework, or is flagged for the user.

Work items whose branches share no file with a waiting work item are integrated as today. When two
completed work items share files and neither has been rebased yet, the existing order decides which one
goes first.

The same rule applies to `sdlc work-item dispatch` if that command replaces the interim script
(WI-0070).

## Scope limits

Classification order only. Do not change when a re-review is required, what a re-review covers, or the
integrator's steps; no review is skipped or shortened. The integrator cap stays 1 and the integrator lock
is unchanged. Do not hold `plan-integrate`: planning branches change only their own work-item directory.
Tests use temporary repositories, never the repository's own `.docs` data or its live orchestrator state.
