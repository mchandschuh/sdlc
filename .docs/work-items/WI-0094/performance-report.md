# WI-0094 performance report: the guard suite test with fewer child vitest runs

Member test: `live work-item data guard WI-0056-10000000_TC-GUARD-FAILS-SUITE fails a child vitest run for every way a
test can read the live work items` in tests/live-work-items-guard.test.ts (WI-0062 grouping G-08).

## Change

Before, the test started one child `node node_modules/vitest/vitest.mjs run ...` process per scratch test file, four
at once. Now it starts two at once: one child run holds the three files that read the live work items (awaited,
swallowed, module-load) and writes a vitest JSON report, from which each file's own outcome and output are read; the
own-fixture file keeps a child run of its own, whose exit status 0 is asserted as before.

## Child vitest process count (X-TRACE)

Counted with the WI-0062 X-TRACE method: the member test run alone
(`node node_modules/vitest/vitest.mjs run tests/live-work-items-guard.test.ts -t WI-0056-10000000_TC-GUARD-FAILS-SUITE`)
with `NODE_OPTIONS=--require <preload>`, where the preload logs every Node process's pid, parent pid, argv, and start and
end time. Child vitest processes are the logged processes whose argv runs `vitest/vitest.mjs` with `run`, other than the
outer run. The git shim of X-TRACE was not needed: no git process is counted here.

| | Count | Child wall times (ms) | Member test (ms, traced) |
| --- | --- | --- | --- |
| Before (request, WI-0062) | 4 | covering 748 of 762 | - |
| Before (unchanged test, rerun here as a calibration) | 4 | 987, 1031, 1037, 1042 | 1082.3 |
| After | 2 | 446, 464 | 492.8 |

The member test passed in both traced runs. Traced durations include the preload's overhead and are not compared with
the suite medians.

## Suite measurement

Procedure, as in WI-0062: complete `npm run test` runs, one at a time, at the WI-0094 branch commit
2ab0f10af3b75da805f0f4110aa9a2f52952d0b8 (the final test change), each with
`--reporter=default --reporter=json --outputFile.json=<run>.json` for per-test durations and a reporter that writes each
file's `setupDuration + collectDuration + result.duration`. `ps -eo pid=,ppid=,args=` was sampled just before, about
every 2 s during, and just after each run; a `node (vitest)` or `node (vitest N)` process outside the measured run's own
process tree marks the run as overlapped, and it is discarded. Before each run the loop waited until no other vitest
process was running. Machine: 18 logical CPUs, Node.js 24.21.0, vitest 2.1.9, Linux 6.18 (WSL2); shared with other
agents (load average 9.8 to 17.3 at the runs).

| Run | Exit | Tests | Process checks (before / during / after samples) | Other vitest processes seen | Used |
| --- | --- | --- | --- | --- | --- |
| 1 | 0 | 554 passed, 1 skipped | 1 / 13 / 1 | none | yes |
| 2 | 0 | 554 passed, 1 skipped | 1 / 13 / 1 | 48 distinct processes: 46 in the last sample during the run, 18 after | no: overlapped |
| 3 | 0 | 554 passed, 1 skipped | 1 / 12 / 1 | none | yes |
| 4 | 0 | 554 passed, 1 skipped | 1 / 12 / 1 | none | yes |

An earlier series of 15 attempts was discarded in full: every run exited 1, because four scratch `.test.ts` files from an
implementer experiment (copies of the member test's scratch files) had been left inside the worktree's ignored
`.claude/.scratch/` directory and the suite collected them (37 files instead of 33); the three that read the live work
items failed, as the guard requires. The member test passed in all 15 of those runs. Five of them (1, 9, 11, 12, and 15)
were also overlapped. The files were removed and the series above was started afresh.

The skipped test in every run is the existing opt-in `WI-0056-10000000_TC-SUITE-WITHOUT-LIVE-DATA`.

### Medians over the used runs 1, 3, and 4 (ms)

The baseline is WI-0062's median at b59eac93104cd4e800e94a04074a919aabd0c4d6. Because this machine was loaded
differently, the values are also given as ratios to the unchanged tests/data-path.test.ts (per-file median of
`setupDuration + collectDuration + result.duration`).

| Kind | Name | Baseline median | Runs | Median | Median / baseline |
| --- | --- | --- | --- | --- | --- |
| test (member) | WI-0056-10000000_TC-GUARD-FAILS-SUITE | 1086.5 | 754.0, 783.5, 770.3 | 770.3 | 0.71 |
| file (reference) | tests/data-path.test.ts | 31.0 | 48.2, 37.3, 45.7 | 45.7 | 1.47 |

| Member | Baseline / data-path | After / data-path | Normalized change |
| --- | --- | --- | --- |
| WI-0056-10000000_TC-GUARD-FAILS-SUITE | 1086.5 / 31.0 = 35.0 | 770.3 / 45.7 = 16.8 | 0.48 |

The member test passed in every used run. For information (not a member): the file tests/live-work-items-guard.test.ts
had a median of 1974.8 ms against WI-0062's 2189.4 ms.

## Summary

| Measure | Before | After |
| --- | --- | --- |
| Child vitest processes of the member test (X-TRACE) | 4 | 2 |
| Member median in the suite (ms) | 1086.5 | 770.3 |
| Member median as a ratio to tests/data-path.test.ts | 35.0 | 16.8 |

## Limits

- Timings are local measurements on a shared machine; the request states no speed-up threshold, so the median is
  reported, not gated.
- The working tree was not clean during the used runs: it held one uncommitted record edit, the test strategy's
  `task.status` changed from `defined` to `awaiting-review` in
  .docs/work-items/WI-0094/steps/WI-0094-10000000-test-strategy.yaml. No test reads that file (the guard refuses reads of
  the live work items), and every test and source file was as committed at 2ab0f10.
- The baseline was not re-run at b59eac93104cd4e800e94a04074a919aabd0c4d6; the before values are the request's.
