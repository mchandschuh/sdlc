# Prove the live work-item guard without nested vitest runs per case

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-08. The grouping is documented in section "G-08" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: One guard test starts complete child `vitest run` processes.

Responsible code: tests/live-work-items-guard.test.ts, test WI-0056-10000000_TC-GUARD-FAILS-SUITE, runs one child `node node_modules/vitest/vitest.mjs run ...` process per scratch test file (four, concurrently); each child loads vitest, the repository configuration, and the setup file before running one small file.

How the members reach it: The member is that test itself.

Evidence:

- Process trace (X-TRACE): the test started 4 child vitest processes; their wall times cover 748 ms of the 762 ms isolated run (they run concurrently).

Estimated attributable time: 748.3 ms over the 1 member tests and 0.0 ms over the 0 member files (union of the child vitest processes' wall times in the window; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-08 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	1086.5	748.3	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-GUARD-FAILS-SUITE fails a child vitest run for every way a test can read the live work items
```

## Required behavior

Remove or reduce this root cause: one guard test starts complete child `vitest run` processes. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. The test must still prove that a child vitest run fails for every way a test can read the live work items (awaited, swallowed, and module-load reads) and passes for a test that reads its own fixture.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	1086.5	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-GUARD-FAILS-SUITE fails a child vitest run for every way a test can read the live work items
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): tests/live-work-items-guard.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0002 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0003 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0004 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0005 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0007 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0008 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0009 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0010 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0011 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0012 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0014 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0016 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0017 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0018 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0019 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0020 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0021 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0022 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0023 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts
- WI-0025 (implemented), ownedPaths `tests/`: tests/live-work-items-guard.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
