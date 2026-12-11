---
title: "Add sdlc work-item proof-check: report the marked tests that pass without the work item's production change"
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-01 "Verification that cannot fail".

An agent that writes the code also writes the tests that are meant to show the code works, and nothing runs those
tests against the code as it was before the change. Evidence:

- `.claude/agents/sdlc-implementer.md` (Implement) tells the implementer to "show that the new tests fail without the
  production change, and record that proof: which tests fail, and which pass either way and why". The proof is prose
  in the implementation result. `.claude/agents/sdlc-reviewer.md` tells the reviewer to "check the recorded
  fail-without-change proof, and spot-check" it by hand. No command runs it.
- `.docs/process-reviews/2026-11-29.md`, issue "Required strategy findings: a test case that a wrong implementation
  passes": 4 of the 6 required strategy findings of that window (for example WI-0141 SR-1: a definition that keeps the
  old form beside the new one passes the case), and the same issue in a later window (8 of 11 over two windows). Each
  cost another planner run and strategy round.
- The same file, issue "Tests were deleted to make the suite pass": commit 42944f4 removed four dispatch tests instead
  of pinning their round limits, and the suite was green.
- WI-0155 (active) reports a marker that is not directly above its test; its request shows `sdlc work-item trace` exiting
  0 with 207 rows and 0 gaps for a branch whose reviewer found a required defect. It checks where a marker sits, not
  whether the test can fail.

## Required behavior

- `sdlc work-item proof-check --work-item <ID> [--json]` reads the work item's context branch and the primary branch
  and, without changing the checkout it runs in, reports for every executable test case that has a
  `testImplementations` entry in the implementation result whether the recorded test fails when the work item's
  production change is absent.
  - It builds a temporary detached worktree at the branch tip and restores to their merge-base content every path the
    branch changed that is neither a recorded test path nor under `.docs/work-items/<ID>/`.
  - It runs each recorded test by its recorded path and selector, with a time limit, and reports one of: `fails`
    (the expected result), `passes-without-change`, or `not-run` with the reason (the path or selector does not
    exist, the run timed out, the dependencies are missing).
  - It reports the test titles that the merge base has in the test files the branch changes and the tip lacks
    (`removed-tests`), and the test cases whose recorded test count at the tip is lower than at the merge base for the
    same path.
  - It removes the temporary worktree on every path out, and reports the commands it ran with their exit codes.
- The report names, for each test case, the test case reference, path, selector and result, and a summary count per
  result. `--json` has a response schema; the human output is one line per test case and a summary.
- The exit status is 0 when the report was produced, whatever it found, and 1 when it could not run (no such work item,
  no context branch, the temporary worktree could not be made). A `passes-without-change` is not an error: the
  implementer already records which tests pass either way and why, and the reviewer judges it. The report gives the
  reviewer the fact instead of leaving it to a spot check.
- The command follows the command help standard (help metadata, golden help file, characterization rows) and is listed
  in SKILL.md. The sdlc-implementer and sdlc-reviewer definitions name it as the way to produce and to check the
  fail-without-change proof.

## Scope limits

- A report only. It is not wired into a Git hook, the implementer's "implemented" transition or the integrator; that
  is the later request that wires the reliability checks after agents have used the commands across several work items
  (draft key `WI-0168-implementer-wire-reliability-checks`).
- It does not judge whether a test is meaningful, does not run mutation testing, and does not change
  `sdlc work-item trace` or WI-0155's marker-position check.
- It runs only the recorded tests of the work item, never the whole suite, and uses only local Git and the repository's
  own test runner; no network, no provider.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
