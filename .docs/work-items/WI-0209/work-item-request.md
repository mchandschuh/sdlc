---
title: Fit the time limits of process-heavy tests that time out beside other suites
priority: medium
---

## Observed need

Found by WI-0137 (branch WI-0137-test-concurrency-offenders, report
`.docs/work-items/WI-0137/test-concurrency-report.md`, group G1). Full-suite runs (`yarn test`) of commit
c08ba3aa on 2026-11-29, each overlapped by one to six other full-suite runs on the same 18-CPU host
(one-minute load average up to 106), failed these tests on fixed time limits. Each passed in both full-suite
runs of the same commit that no other full-suite run overlapped (solo-1 and solo-3). The brackets give the
number of failing overlapping runs and the test's duration in solo-1:

- tests/claude-entry-dispatch.test.ts:302, `sdlc-claude-entry scope requests returns an approved request to the
  implementer and sends a rejected one to the user` (3 of 18 overlapping runs; 762 ms alone)
- tests/cli-parse-failure.test.ts:279, `mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates
  with the same invocations minus the invalid token` (3 of 18; 957 ms)
- tests/cli.test.ts:1214, `CLI interface validates every example from every schema-registered reference type
  dynamically` (1 of 18; 503 ms)
- tests/cli.test.ts:1482, `discovery commands validates every object in a complete work item` (14 of 18;
  1042 ms)
- tests/cli.test.ts:1511, `discovery commands validates one canonical task and reports structured reference
  metrics` (6 of 18; 977 ms)
- tests/cli.test.ts:1592 (one `it.each`, three tests), `discovery commands allows planned task lifecycle records
  with omitted results` (12 of 18; 1106 ms), `... allows active task lifecycle records with null results`
  (12 of 18; 940 ms), and `... allows blocked task lifecycle records with partial results` (10 of 18; 629 ms)
- tests/cli.test.ts:1608, `discovery commands requires complete task results for milestone lifecycle statuses`
  (2 of 18; 446 ms)
- tests/data-command.test.ts:371, `work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves
  complete selected objects in machine output` (1 of 18; 535 ms; also recorded by WI-0108)
- tests/foreign-repository-hooks.test.ts:214, `WI-0053 hooks installed into a foreign repository
  WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged
  content` (4 of 18; 605 ms)
- tests/test-case-correlation.test.ts:498, `WI-0089 selective command module loading
  WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts`
  (6 of 18; 648 ms)
- tests/work-item-new-edit.test.ts:241, `work-item new edit WI-0051-10000000_TC-PARENT-TITLE-OPTIONAL edits
  without --title while work-item new still requires it` (1 of 18; 398 ms)

Every failure was `Error: Test timed out in 5000ms.`, after 5025 to 6412 ms.

Cause: these tests run under vitest's default 5000 ms limit, because `vitest.config.ts` sets no `testTimeout`
and neither the tests nor their `describe` blocks set one. Their work is many git and node child processes, or
a whole work-item validation that copies the schema registry into a temporary directory. Other suites on the
same host share the CPU and stretch that work past 5000 ms, several times its duration when the suite runs
alone.

The same cause, in other tests, is covered elsewhere: WI-0104 (two tests in tests/git-hooks.test.ts) and
WI-0106 (tests/cli.test.ts `reports pending references in work-item validation without failing it` and
tests/claude-entry-dispatch.test.ts `refuses the whole request when any path fails a deterministic check, and
records nothing`). This request covers only the tests listed above.

## Required behavior

- Every test listed above passes while other full-suite runs execute on the same host. A test that runs out of
  time still fails visibly: no test is skipped, removed, or retried, and nothing limits how many suites run at
  the same time.
- Give each listed test, or the `describe` block that holds it, a time limit fitted to its work. Size it from
  the test's slowest duration measured in full-suite runs that other full-suite runs overlap: at least ten
  times that duration, the rule WI-0104 and WI-0106 use. Alternatively, reduce the test's work (for example
  fewer child processes, or one schema-registry copy shared by the file's tests) so that it fits its limit. No
  assertion is weakened.
- Use the approach of WI-0104 and WI-0106. The WI-0106 branch (commit aaf5c1cd) already puts every `describe`
  block of tests/cli.test.ts and tests/claude-entry-dispatch.test.ts under a 120000 ms limit. If that lands
  first, the members in those two files need only a check under overlapping runs, recorded in the result.
- Show the fix by recording full-suite runs that other full-suite runs overlap, in which no listed test fails.

## Scope limits

Only the test files named above, and `vitest.config.ts` if one suite-wide `testTimeout` is chosen instead of
per-file limits. No change to `src/`, to `scripts/`, or to the assertions of any test. No retries, no skipped
tests, and no limit on concurrent suite runs. tests/cli.test.ts and tests/claude-entry-dispatch.test.ts are
also changed by WI-0106. WI-0104 changes tests/git-hooks.test.ts, and WI-0115 changes
tests/git-config-isolation.test.ts. This request does not change those tests.
