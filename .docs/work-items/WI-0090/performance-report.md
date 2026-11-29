# WI-0090 performance report: cached repository identity lookups

This report verifies the WI-0090 change (src/core/repository-root.ts and src/core/global-reference.ts keep the repository root, Git directory, and origin they looked up for the life of the process) against the baseline medians of the request, with the request's measurement procedure (as in WI-0062).

## Environment

- Measured: the WI-0090 context branch at the commit named per run below, a clean working tree, after the final source edit.
- Node.js v24.21.0, vitest 2.1.9, Linux 6.18.33.2-microsoft-standard-WSL2 linux arm64, 18 logical CPUs: the same machine and versions as the baseline (WI-0062, master b59eac93104cd4e800e94a04074a919aabd0c4d6). Absolute medians are therefore compared with the baseline; the ratios to tests/data-path.test.ts are given as well, because the machine was shared with other agents' work.
- Baseline tests/data-path.test.ts median: 31.0 ms; after the change: 74.6 ms.

## Procedure

Each attempt ran the complete `npm run test -- --reporter=default --reporter=json --outputFile.json=<run>/vitest.json --reporter=<file-duration reporter>` alone, started only after no `node (vitest` process had been seen on the machine for 5 s. `ps -eo pid,ppid,args=` was recorded before the run, once per second during it, and after it. A `node (vitest` process that was not a descendant of the run's own npm process (by parent pid) counts as foreign; an attempt with any foreign vitest process before, during, or after it, or with a non-zero exit, is discarded. Per-test durations come from the vitest JSON reporter; per-file durations are `setupDuration + collectDuration + result.duration` of each file, recorded by a reporter. Medians are taken over the used runs only.

Attempts (foreign `node (vitest` process counts; "snapshots" is the number of `ps` samples during the run):

| attempt | exit | snapshots | foreign before | foreign during | foreign after | outcome |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | 58 | 0 | 352 | 58 | discarded: exit 1; 352 foreign vitest processes during; 58 foreign vitest processes after |
| 2 | 0 | 28 | 0 | 36 | 0 | discarded: 36 foreign vitest processes during |
| 3 | 0 | 26 | 0 | 21 | 18 | discarded: 21 foreign vitest processes during; 18 foreign vitest processes after |
| 4 | 0 | 26 | 0 | 0 | 0 | used |
| 5 | 0 | 33 | 0 | 116 | 20 | discarded: 116 foreign vitest processes during; 20 foreign vitest processes after |
| 6 | 1 | 74 | 0 | 393 | 97 | discarded: exit 1; 393 foreign vitest processes during; 97 foreign vitest processes after |
| 7 | 1 | 28 | 0 | 18 | 0 | discarded: exit 1; 18 foreign vitest processes during |
| 8 | 0 | 30 | 0 | 36 | 18 | discarded: 36 foreign vitest processes during; 18 foreign vitest processes after |
| 9 | 0 | 31 | 0 | 51 | 56 | discarded: 51 foreign vitest processes during; 56 foreign vitest processes after |
| 10 | 1 | 39 | 0 | 141 | 18 | discarded: exit 1; 141 foreign vitest processes during; 18 foreign vitest processes after |
| 11 | 0 | 38 | 0 | 240 | 56 | discarded: 240 foreign vitest processes during; 56 foreign vitest processes after |
| 12 | 1 | 56 | 0 | 304 | 60 | discarded: exit 1; 304 foreign vitest processes during; 60 foreign vitest processes after |
| 13 | 0 | 37 | 0 | 117 | 40 | discarded: 117 foreign vitest processes during; 40 foreign vitest processes after |
| 14 | 0 | 27 | 0 | 0 | 0 | used |
| 15 | 0 | 36 | 0 | 144 | 38 | discarded: 144 foreign vitest processes during; 38 foreign vitest processes after |
| 16 | 0 | 32 | 0 | 96 | 38 | discarded: 96 foreign vitest processes during; 38 foreign vitest processes after |
| 17 | 0 | 31 | 0 | 64 | 18 | discarded: 64 foreign vitest processes during; 18 foreign vitest processes after |
| 18 | 0 | 25 | 0 | 18 | 18 | discarded: 18 foreign vitest processes during; 18 foreign vitest processes after |
| 19 | 1 | 27 | 0 | 145 | 0 | discarded: exit 1; 145 foreign vitest processes during |
| 20 | 0 | 25 | 0 | 0 | 0 | used |

Used runs: 4, 14, 20.

- run 4: 523 passed, 0 failed, 1 skipped of 524, exit 0, commit bb789abb8180d98f8123bfcecd3bc546248bb596
- run 14: 523 passed, 0 failed, 1 skipped of 524, exit 0, commit bb789abb8180d98f8123bfcecd3bc546248bb596
- run 20: 523 passed, 0 failed, 1 skipped of 524, exit 0, commit bb789abb8180d98f8123bfcecd3bc546248bb596

## Members

Median of the used runs beside the request's baseline median (ms). The ratio columns divide by the tests/data-path.test.ts median of the same measurement.

| kind | member | baseline | used runs | after | change | baseline / data-path | after / data-path |
| --- | --- | --- | --- | --- | --- | --- | --- |
| test | tests/cli.test.ts: CLI interface validates every root example from every marked reference schema | 1433.2 | 443.8 / 862.6 / 501.6 | 501.6 | -931.6 (-65.0%) | 46.20 | 6.73 |
| test | tests/cli.test.ts: CLI interface validates every example from every schema-registered reference type dynamically | 1083.2 | 607.2 / 474.3 / 790.4 | 607.2 | -476.0 (-43.9%) | 34.91 | 8.14 |
| test | tests/cli.test.ts: CLI interface resolves every canonical task-owned identifier prefix directly | 825.8 | 272.0 / 608.8 / 428.2 | 428.2 | -397.6 (-48.2%) | 26.62 | 5.74 |
| test | tests/cli.test.ts: discovery commands exercises every marked reference schema example through complete work-item validation | 724.6 | 508.3 / 476.7 / 500.2 | 500.2 | -224.4 (-31.0%) | 23.36 | 6.71 |
| test | tests/live-work-items-guard.test.ts: live work-item data guard WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET resolves exactly the fixture-defined schema examples and detects a removed target | 639.9 | 391.8 / 328.1 / 343.9 | 343.9 | -296.0 (-46.3%) | 20.63 | 4.61 |
| file | tests/cli.test.ts | 17237.7 | 17355.5 / 19277.6 / 17734.0 | 17734.0 | +496.3 (2.9%) | 555.61 | 237.85 |
| file | tests/data-command.test.ts | 4967.7 | 5145.2 / 5378.8 / 4755.4 | 5145.2 | +177.5 (3.6%) | 160.12 | 69.01 |
| file | tests/hook-precommit-test-case.test.ts | 3833.5 | 3842.4 / 4286.0 / 3578.2 | 3842.4 | +8.9 (0.2%) | 123.56 | 51.53 |
| file | tests/work-item-list-filter.test.ts | 3123.6 | 2428.1 / 2146.8 / 2016.8 | 2146.8 | -976.8 (-31.3%) | 100.68 | 28.79 |

Reading: all five member tests are faster than their baselines in absolute time, by 31 to 65 %. The machine was not idle during the used runs, although no other vitest process ran: tests/data-path.test.ts, which this change does not touch, took 74.6 ms against 31.0 ms in the baseline. Measured against that file, every member test and every member file is lower than in the baseline. In absolute time, tests/cli.test.ts (+2.9 %, and it now holds the five WI-0090 tests, 838.7 ms), tests/data-command.test.ts (+3.6 %), and tests/hook-precommit-test-case.test.ts (+0.2 %) are about level with their baselines, and tests/work-item-list-filter.test.ts is 31 % lower. The suite has also grown since the baseline commit, so the file rows include tests the baseline did not have.

The five WI-0090 tests are part of tests/cli.test.ts, so that file's row includes them (sum of their medians: 838.7 ms; they start git, a control lookup, and two separate CLI processes themselves):

| WI-0090 test | used runs | median |
| --- | --- | --- |
| WI-0090-10000000_TC-REF-FEWER-LOOKUPS runs three ref calls in one repository with fewer than nine identity-lookup git processes | 64.9 / 73.9 / 70.9 | 70.9 |
| WI-0090-10000000_TC-STAT-FEWER-LOOKUPS runs three stat calls in one repository with fewer than six identity-lookup git processes | 58.2 / 75.9 / 74.2 | 74.2 |
| WI-0090-10000000_TC-IDENTITY-PER-REPOSITORY reports each repository's own root, Git directory, and global resource identifier in one process | 172.6 / 212.2 / 183.5 | 183.5 |
| WI-0090-10000000_TC-ORIGIN-CHANGE-SEPARATE-PROCESSES follows an origin change between separate CLI processes | 440.9 / 514.5 / 438.5 | 440.9 |
| WI-0090-10000000_TC-OUTSIDE-REPOSITORY still fails outside a Git repository after a repository was resolved in the same process | 69.1 / 79.0 / 66.3 | 69.1 |

Every member test and every WI-0090 test passed in every used run.

## Identity lookups (X-TRACE)

Counted with the WI-0062 X-TRACE method for git processes: tests/cli.test.ts was run alone (`node node_modules/vitest/vitest.mjs run tests/cli.test.ts`) with a `git` shim first on PATH that logs every git process's pid, parent pid, start time, and argv, and a reporter that records each test's start time and duration. A git process belongs to the test whose window it starts in. The Node-process preload of X-TRACE was not rebuilt: the count concerns git processes only, which the shim sees whichever process starts them.

| | `rev-parse --show-toplevel` | `rev-parse --absolute-git-dir` | `config --get remote.origin.url` | identity lookups | all git processes in the window |
| --- | --- | --- | --- | --- | --- |
| request (b59eac9) | 60 | 60 | 58 | 178 | 183 |
| before, this branch's base (caf79ff) | 61 | 62 | 60 | 183 | 188 |
| after the change | 1 | 1 | 1 | 3 | 7 |

Test: `CLI interface validates every root example from every marked reference schema`. Before the change it started 183 identity lookups (61 `rev-parse --show-toplevel`, 62 `rev-parse --absolute-git-dir`, 60 `config --get remote.origin.url`); after it, 3 (1 `rev-parse --show-toplevel`, 1 `rev-parse --absolute-git-dir`, 1 `config --get remote.origin.url`): one lookup of each kind for the fixture repository, then none. The count before is higher than the request's 178 because it was taken on the current base, not at b59eac9, and window assignment by start time can include a lookup that a neighbouring test started at the boundary; both counts are far above the count after.

## Limitations

- Medians depend on machine load; the request gives no speed-up threshold, so a member median that is not lower than its baseline is reported, not failed.
- Within one process, an origin changed after it was first read is not seen, and a directory resolved before a nested `git init` below its repository keeps the outer repository; a new process sees both.
