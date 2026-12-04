---
title: "Integrator: merge without a re-review when a conflicted rebase left the accepted change identical, hunk by hunk"
priority: high
authoredBy: sdlc-stability-improver WI-0266
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of WI-0119, WI-0145,
WI-0260, WI-0264 and WI-0266, all merged on 2026-12-02. Sources: the `rereview`, `claim`, `agent-finished`
and gate events of the orchestrator event log, the commits named below, and the transcripts of the integrator
and reviewer runs that the dispatcher session of 2026-12-01T20:00:07Z started. All times are UTC.

Since WI-0122 a rebase that stopped on a conflict requires a re-review "however the conflict was resolved"
(SKILL.md section 7; WI-0122_REQ_003; step 3 of the Gate in `.claude/agents/sdlc-integrator.md`). Many of these
conflicts are positional: two work items add text at the same place (a test block at the end of a shared test
file, a section behind the same SKILL.md section), and the resolution keeps both additions. After such a
resolution the rebased branch makes exactly the change the reviewer accepted. Nothing checks that, so the
whole change is reviewed and gated again, and the integration starts over.

Both integrator-recorded re-reviews of the five reviewed work items were of this kind:

| | WI-0266 | WI-0145 |
| --- | --- | --- |
| Accepted tip, rebased tip | 585a381d, c4a2129b | 0cd7078e, 6d57dcc0 |
| Conflict | `SKILL.md`: WI-0264, merged four minutes earlier, added paragraphs at the end of section 3.6; WI-0266 adds section 3.7 directly behind it | `tests/agent-definitions.test.ts` and `tests/claude-entry-dispatch.test.ts`: both sides added a `describe` block at the end of the file |
| Change of the accepted branch against its base, and of the rebased branch against its base | identical: 19 files, 26 hunks | identical: 9 files, 15 hunks |
| First integrator run: gates passed, re-review recorded | 17:30:17, 17:30:21 | 17:34:12, 17:34:18 |
| Re-review | 17:30:38 to 17:36:47, accepted; typecheck, build and the suite run again on the same tip (173 s waiting for turns, 102 s running) | 17:34:32 to 17:38:27, accepted; the three gates run again on the same tip (103 s running) |
| Second integrator run | 17:37:18 to 17:41:46: rebase, the three gates again (113 s waiting, 99 s running), merge 5e4ffbed at 17:41:28 | 17:41:48 to 17:46:12: rebase, the three gates again (102 s waiting, 101 s running), merge 8ba15da0 at 17:45:57 |
| Merge delayed by | about 11 minutes | about 11 minutes |

"Identical" is the result of this comparison: `git diff -U0 <old base> <accepted tip>` and
`git diff -U0 <new base> <rebased tip>`, with the `index` lines dropped and the line numbers of the hunk
headers ignored, are the same text: the same files, the same hunks in the same order, the same removed and
added lines. A resolution that dropped, changed or split a line of either side would show as a difference.

Cost for the two work items: two reviewer runs and two integrator runs that changed no outcome, four more
full-suite runs (about 390 s of suite time while `gateConcurrency` is 2), and about nine minutes of the
integrator slot of `master` for the two second runs, at a time when the process review of 2026-12-02 counts 16
work items in stage `integrate`.

How often. From 2026-11-30T21:55Z (WI-0122 merged) to 2026-12-02T18:00Z integrators recorded a re-review for
26 rebased tips. For 25 the accepted tip can be taken from the reviewer's result before the record. The same
comparison finds the change identical for 11 of the 25: WI-0144, WI-0173, WI-0178, WI-0262, WI-0133, WI-0134,
WI-0190, WI-0266, WI-0145, WI-0186 and WI-0245. Ten of these re-reviews have finished; every one accepted the
branch and sent no work back (the re-review of WI-0245 was running when this was written). The other 14 show
a difference and would keep their re-review.

What remains to come: 23 planned or active work items own `tests/agent-definitions.test.ts` in their
implementation task, 14 own `tests/claude-entry-dispatch.test.ts`, and 23 own `SKILL.md`. Their plans were made
before WI-0203 and WI-0277 gave each work item its own test file, and `SKILL.md` has no such split.

This narrows the independent review, as WI-0122 did on the user's decision of 2026-11-29 ("if the rebase is
clean no/op and tests still pass, we can proceed w/ merge confidently"). Approving this draft is the same kind
of decision: it treats a conflicted rebase that provably left the change as it was like a clean one.

Checked for a duplicate: none. Nearest: WI-0122 (complete; re-review only after a conflict), WI-0203 and
WI-0277 (complete; a test file per work item, for plans made after them), WI-0274 (active; merge train of
non-conflicting work items), WI-0275 (active; keeps `integrate` branches rebased and sends a conflict to an
`sdlc-rebaser`, with "the review and re-review requirements must not be weakened", WI-0275_REQ_007), WI-0086
and WI-0201 (complete; holds while a re-review is in progress), and the draft
`WI-0261-sdlc-stability-improver-group-help-golden-conflicts` (one group help file).

## Required behavior

- A read-only command (the plan decides whether of the sdlc CLI or of the orchestrator state script) compares
  the change of an accepted branch with the change of the same branch after a rebase: given the old base, the
  accepted tip and the rebased tip, it reports `identical` when the two changes are the same files with the
  same hunks, in the same order, with the same removed and added lines, compared without context lines and
  without line numbers, over every file of the change. Otherwise it names each file that differs. It exits 0
  for `identical` and 1 otherwise, writes nothing, and the agent guard treats it as read-only.
- The integrator runs it after a rebase that stopped on a conflict and has finished. When it reports
  `identical`, the integrator records no re-review: it goes on to the gates and, when every gate passes on the
  rebased tip, merges in the same run, as after a rebase without a conflict.
- The merge commit of such a merge names every file whose conflict was resolved, the accepted tip and the
  rebased tip, and says that the comparison found the change identical, beside the `Shared files:` paragraph.
- When the command reports a difference, or cannot run, the rule of today applies unchanged: `STATE rereview`,
  no merge, a re-review of the rebased branch.
- The rule reads the same wherever it is written: SKILL.md section 7, the integrator's Gate, the reviewer's
  statement of why a re-review happens, and the usage text of `STATE rereview`. The requirement that changes
  WI-0122_REQ_003 declares it in `amends`.
- Tests cover: two additions at the same place resolved by keeping both (`identical`), a resolution that drops
  a line of the primary branch, one that changes a line of the branch, one that splits the branch's addition
  around the other side's lines, a file added to or missing from the rebased change, and a rebase without a
  conflict.

## Scope limits

- The comparison judges text only. It gives what a rebase without a conflict gives, where Git placed the same
  hunks itself, and no more: two work items that make competing demands on one file without changing the same
  lines are found by the gates or not at all, as after every clean rebase since WI-0122.
- No change to the review before the first integration, to the gates, to the round limits, or to the handoff
  to an implementer. A branch that received implementer commits after its accepted review is reviewed again,
  as today, also when a handoff led to them.
- No change to how a conflict is resolved, or to who resolves it. If an `sdlc-rebaser` (WI-0275) resolves the
  conflict, the same comparison decides about the re-review of its result.
- No change to the holds of WI-0086 and WI-0201, to the merge train (WI-0274), or to the landed-records rule of
  WI-0128 and WI-0276.
- The gates are not reduced: every gate still runs on the rebased tip before the merge.
