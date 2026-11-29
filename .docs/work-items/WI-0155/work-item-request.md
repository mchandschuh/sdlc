---
title: Report trace gaps for a marker that is not directly above its test or a selector that matches no test
priority: medium
---

## Observed need

`sdlc work-item trace` (WI-0065) reports a gap when a test case lacks a testImplementations entry, a marker
in the committed tree, or a recorded execution. WI-0065's non-goals left three checks to "later work items":
that the recorded path exists, that the selector or the test title matches, and that the marker sits above
the test. The reviewer definition's trace gate requires all three, so every reviewer establishes them by hand,
and a branch can pass the command while it fails the gate.

Evidence in the sdlc repository, from the review records on master:

- WI-0051, review round 3 at 5916761 (`.docs/work-items/WI-0051/steps/WI-0051-30000000-review.yaml`):
  `work-item trace` exited 0 with 207 rows and 0 gaps. The reviewer's own join found FIND-012 (required): on
  two tests a WI-0051 marker was stacked above another work item's marker, so it was not directly above the
  test, and the title of the other work item's test carried a WI-0051 suffix. The round requested changes for
  this finding. It cost one more implementer rework and a re-review (2026-11-29, 04:59Z to 05:05Z) on a work
  item that was already past its review-round limit.
- WI-0051, round 1, FIND-006 (required): a rebase put WI-0051's marker between WI-0045's marker and the shared
  test and inserted an id into the middle of the title, so WI-0045's recorded selector selected no test. It was
  found by hand before the trace command existed. The command as built would not report it.
- WI-0088, FIND-001: the marker of TC-WRAPPER-CONTRACT sits above a test whose title does not contain the
  test-case id. `work-item trace` reported 24 rows and 0 gaps.
- The five work items merged between 2026-11-29T05:06Z and 16:36Z (WI-0051, WI-0088, WI-0073, WI-0075,
  WI-0085) each ran `work-item trace` with exit 0 on their own build. Their review records state that marker
  position and titles were checked separately ("the reviewer's join", "checked by git grep and reading the
  tests").

## Required behavior

For an executable test case with a testImplementations entry, `sdlc work-item trace` reports a gap with its
remediation, and exits 1, when in the committed tree (HEAD):

- the recorded test path does not exist;
- no test at that path has a title that the recorded selector selects;
- the title of that test does not contain the test-case id;
- the marker of the test case is not directly above that test.

What the rule for pinned lists (WI-0084) allows is not a gap. If WI-0121 has defined a rule for re-pinned
tests by then, the same holds for it.

## Scope limits

The command stays read-only: it writes no file, index entry, ref, or record, and runs no tests. No hook
wiring: that is a separate later work item after a soak period, as WI-0065 states. Changed tests without a
marker and the severity of gaps are not part of this work item. The pre-commit testCase hook is unchanged.
Tests never read the repository's live `.docs` data.
