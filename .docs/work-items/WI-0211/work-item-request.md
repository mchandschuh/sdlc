---
title: Give the hostile Git configuration guard's child runs a private temporary directory
priority: medium
---

## Observed need

Found by WI-0137 (branch WI-0137-test-concurrency-offenders, report
`.docs/work-items/WI-0137/test-concurrency-report.md`, group G4). In one of 18 full-suite runs (`yarn test`) of
commit c08ba3aa that other full-suite runs overlapped (run a1, 2026-11-29T20:28:37Z to 20:30:39Z, five other
full-suite runs, one-minute load average up to 106), this test failed after 78829 ms:

- tests/git-config-isolation.test.ts:141, `test Git configuration isolation WI-0068-10000000_TC-HOSTILE-GUARD
  passes Git-using tests in a child run under a hostile global configuration`:
  `AssertionError: JSON report written to /tmp/sdlc-git-config-isolation-TGjLP2/guard-report.json`, followed
  by `: expected 1 to be +0` at tests/git-config-isolation.test.ts:149, the child run's exit code

It passed in both full-suite runs of the same commit that no other full-suite run overlapped (17419 ms in
solo-1). WI-0115
records the same failure from an earlier review.

The guard starts a nested vitest run of five files (`GUARDED_FILES`, tests/git-config-isolation.test.ts:20:
work-item-request-text, work-item-dependencies, git, work-item-new and foreign-repository-hooks) and passes
only when every child test passes. The child report was deleted by the test's `afterAll`, so the failing
child test is not known. The guard therefore inherits every dependence of those files on running alone. One
such dependence can be read from the code: the child runs tests/git.test.ts:246 `cleans the temporary index
when isolated client setup fails`, which lists `git-index-*` entries in `os.tmpdir()`, the host's shared
temporary directory. In the same overlapping runs, that test failed in the parent suite 4 times out of 18,
with `AssertionError: expected [ 'git-index-xIciuG' ] to deeply equal []` (WI-0105). That this was the child
test that failed in run a1 is inferred, not observed. Running the child command with the suite's normal
environment beside overlapping full-suite runs (three times) did not reproduce a failure.

## Required behavior

- First establish the failing child test. Use the failure summary of WI-0115, or keep the child report under
  overlapping full-suite runs, and record it in the result.
- Give the guard's child runs a private temporary directory: set `TMPDIR` in the child environment
  (`hostileChildEnvironment`, tests/git-config-isolation.test.ts:82) to a directory inside the test's own
  `scratch` directory. Then no child test lists, or competes for, entries that other processes on the host
  create. If the established cause is a different shared resource or a time limit, remove that dependence
  instead, in the guard's child run.
- The guard keeps every assertion it has. It still fails when a child test fails because of the hostile
  global Git configuration (TC-HOSTILE-CONTROL keeps proving that). No test is skipped, removed, or retried,
  and nothing limits how many suites run at the same time.
- Show the fix by recording full-suite runs that other full-suite runs overlap, in which the guard passes.

## Scope limits

Only tests/git-config-isolation.test.ts. No change to `src/`, `scripts/`, `vitest.config.ts`, the setup
module tests/support/git-config-isolation.ts, or the guarded test files themselves. WI-0115 also changes
tests/git-config-isolation.test.ts (the failure summary), and WI-0105 changes the temporary-index test in
tests/git.test.ts.
