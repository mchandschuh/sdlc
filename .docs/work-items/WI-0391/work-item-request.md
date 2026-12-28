---
title: Check the hostile Git configuration guard's time limit under overlapping suites and fit it if needed
priority: low
authoredBy: sdlc-implementer WI-0211
fromRepository: sdlc
---


The sdlc repository has no guidelines file (`sdlc guidelines show`: `.docs/repository-guidelines.md does not
exist in the committed tree of branch master`), so no scope clause applies. The request is worth a check
because a guard that times out under load fails `yarn test` for unrelated work.

## Observed need

The implementation record of WI-0242 (`.docs/work-items/WI-0242/steps/WI-0242-20000000-implementation.yaml`
on master, commit 1076be8f4, 2026-11-30) states:

> an earlier run after the final edit (.claude/.scratch/WI-0242/implementer-gate-test-final.txt) at a
> one-minute load average above 100 on 18 CPUs failed 3 tests by time limit only
> (WI-0069-10000000_TC-NON-EXECUTABLE-DELETION-ACCEPTED, WI-0091-10000000_TC-STATE-RECORDS,
> WI-0068-10000000_TC-HOSTILE-GUARD), all of which passed in this rerun and in the run before the last
> documentation edit

This request concerns only the third test, the guard in `tests/git-config-isolation.test.ts`.

What that record does not say, and what is not known:

- Which limit was hit: at 1076be8f4 the guard's child run had `--testTimeout=60000` per child test and the
  guard test itself a limit of 240000 ms. The cited output file is in the WI-0242 worktree, which no longer
  exists, so it was not read.
- Whether it still happens. The observation predates two changes that lighten the guard or the load:
  `vitest.config.ts` now allows at most two workers per run (WI-0330 and later), and commit 4933b9629
  (2026-12-16) cut the guard's child run from five whole test files to `tests/git-config-canary.test.ts` and
  `tests/git.test.ts` (its message: `20.8s -> 1.9s` for the guard test file). On master the two limits
  (60000 ms and 240000 ms) are unchanged.

No work item covers it: WI-0209 (complete) excludes `tests/git-config-isolation.test.ts` by its non-goal
`other-work-items-tests`, and WI-0211 changes only where the guard's child runs keep their temporary files. In
WI-0211's 65 runs of the earlier five-file guard under overlap (34 s to 96 s) it did not fail.

## Required behavior

- First measure the current guard on master in full-suite runs (`yarn test`) that other full-suite runs
  overlap: the duration of each test of `tests/git-config-isolation.test.ts`, and of the slowest test of the
  guard's child run, from a child report kept for the measurement. Record the runs and the load.
- If a limit (60000 ms per child test, or 240000 ms per child-run test) is less than ten times the slowest
  duration it bounds, the rule WI-0104, WI-0106 and WI-0209 use, raise it to at least ten times that duration,
  or reduce the work it bounds.
- Otherwise record the measurement and change nothing.

## Scope limits

Only `tests/git-config-isolation.test.ts`. No assertion is weakened, no test is skipped, removed or retried,
and nothing limits how many suites run at the same time. WI-0211 changes the same file and is not merged yet,
so do this after it has landed or been closed.
