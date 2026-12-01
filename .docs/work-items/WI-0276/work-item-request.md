---
title: "PERF: INTEGRATOR: skip the second full-suite run when the merged tree equals the gated tree"
priority: urgent
authoredBy: sdlc-claude-entry WI-0262
fromRepository: sdlc
---


## Observed need

In the sdlc repository on 2026-12-01, the integrator was the bottleneck: the `integrate` queue grew from 1 to 14
while one integrator merged one work item at a time. For each work-item merge the integrator ran the three gates
(typecheck, build, suite) on the rebased tip, merged, rebuilt the main checkout, and ran `yarn test` again on master.

The integrator reports of that day say the merge tree equalled the gated tip's tree in almost every merge, so the
second run tested the same tree as the first. The steward's process review 18
(`.docs/process-reviews/2026-12-01.md`, second section) measured the second run at 36 % of merge time over five
merges, and it passed all five times. Its proposal P31 asks for this change. WI-0128 skips the gates only when
another work item's record landed; it does not cover a merge tree identical to the gated tree.

## Required behavior

- After a merge, the integrator skips the repeat suite run on master when both hold:
  - the merge commit's tree equals the tree the gates ran on, or differs from it only in records under
    `.docs/work-items/<id>/` of other work items (the "landed records" case that WI-0128 already names);
  - the primary branch did not move in any other file since the gates ran.
- Otherwise the integrator runs the suite on master as it does today.
- The skipped run is recorded in the merge report with the reason, so a reader can see that it was skipped and why.
- The rebuild of the main checkout stays, so the next integrator starts from a current build.

## Scope limits

- Only the integrator definition, the state-script helper it calls, and their tests. Do not change which gates run
  on the rebased tip, and do not weaken any pre-merge gate.
- Do not add a background verifier or a master-broken signal; a separate request covers those.
