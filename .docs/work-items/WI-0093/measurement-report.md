# WI-0093 measurement report: the simple-git wait after silent git commands

This report verifies the fix for WI-0062 root cause G-07: simple-git waited an extra 50 ms after every git
command that wrote nothing to stdout or stderr. It covers the test cases WI-0093-10000000_TC-SILENT-GAP-TRACE
and WI-0093-10000000_TC-MEASUREMENT.

## Environment

| | WI-0062 baseline | This measurement |
| --- | --- | --- |
| Commit | b59eac93104cd4e800e94a04074a919aabd0c4d6 | WI-0093-silent-git-wait, master 31c96882badb381e7dc4643edf6f8fb56f70324b plus the change |
| Node.js | v24.21.0 | v24.21.0 |
| vitest | 2.1.9 | 2.1.9 |
| OS | Linux 6.18.33.2-microsoft-standard-WSL2, arm64 | the same |
| Logical CPUs | 18 | 18 |

The environment is the same as the baseline's. The host is shared with other agents, whose load changes
over time. tests/data-path.test.ts is unchanged since the baseline commit, but its median doubled, from
31.0 ms to 63.3 ms. For that reason every member's ratio to tests/data-path.test.ts is reported next to
the absolute medians.

The member files have changed since the baseline commit:

- tests/work-item-new.test.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, src/git/git.ts, and
  src/core/work-item-new.ts were changed by WI-0050, WI-0061, and WI-0072.
- This work item adds two tests to tests/git.test.ts.

The suite now has 557 tests. Medians are therefore compared with the baseline, not gated on it.

## Process trace (TC-SILENT-GAP-TRACE)

### Procedure

The procedure follows WI-0062 X-TRACE. Each member file was run alone from the worktree with
`node node_modules/vitest/vitest.mjs run <file>`, with two pieces of instrumentation:

- **A Node preload.** `NODE_OPTIONS=--require <scratch>/implementer-trace-preload.cjs` logs every Node
  process: pid, parent pid, argv, its start time (`performance.timeOrigin`), and its end time (at `exit`).
- **A git shim.** A bash shim named `git`, first on `PATH`, runs `/usr/bin/git "$@"` and logs every git
  process: pid, parent pid, start and end time (`$EPOCHREALTIME`), exit code, and argv.

The shim also records whether `GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS` is set. simple-git sets that variable
on every command it spawns, so the flag identifies the git commands of the Git class. The flag is
over-inclusive: a git process started by a hook of a simple-git command inherits the variable. That can only
add gaps to the count, never hide one, so a count of 0 still holds.

A gap is the time from a git process's end to the next start of any logged process. The count is the
number of gaps of 45 to 70 ms. The trace was made twice:

- **Before:** on the unchanged tree (master at 31c9688), before any edit.
- **After:** with the change and the two new tests.

All three files passed under tracing both times.

### Results

Idle gaps of 45 to 70 ms directly after a git command started by the Git class (through simple-git):

| File | Request (b59eac9) | Before (this tree) | After |
| --- | ---: | ---: | ---: |
| tests/git.test.ts | 32 (1678 ms) | 38 (2017.6 ms; 43 tests) | 0 (45 tests) |
| tests/work-item-new.test.ts | 23 (1210 ms) | 47 (2588.4 ms; 19 tests) | 0 (19 tests) |
| tests/cli-parse-failure.test.ts | 4 (217 ms) | 8 (433.1 ms; 26 tests) | 0 (26 tests) |

These are the commands that the before-gaps follow:

| File | read-tree | add | update-ref | ls-tree |
| --- | ---: | ---: | ---: | ---: |
| tests/git.test.ts | 11 | 14 | 12 | 1 (empty output) |
| tests/work-item-new.test.ts | 14 | 21 | 12 | 0 |
| tests/cli-parse-failure.test.ts | 2 | 4 | 2 | 0 |

The `add` commands are `--literal-pathspecs add`. The before counts are higher than the request's, because
the files now have more tests that commit through the Git class.

After the change, no 45 to 70 ms gap follows a git command of the Git class in any of the three files.
The gaps did not move to the edges of the window; they shrank to a few milliseconds. These are the gaps
after every simple-git `read-tree`, `add`, and `update-ref`, before and after the change:

| File | Before: median / max | After: median / max |
| --- | --- | --- |
| tests/git.test.ts | 53.0 / 54.6 ms (37 commands) | 1.8 / 2.8 ms (46 commands) |
| tests/work-item-new.test.ts | 55.0 / 60.6 ms (47 commands) | 2.0 / 3.4 ms (47 commands) |
| tests/cli-parse-failure.test.ts | 54.5 / 55.4 ms (8 commands) | 2.1 / 2.4 ms (8 commands) |

None of these gaps exceeds 20 ms after the change.

Two gaps of the 45 to 70 ms size remain, both in tests/cli-parse-failure.test.ts:

- 57.8 ms after `git -C <repository> rev-parse --absolute-git-dir`;
- 52.1 ms after `git -C <repository> status --porcelain --ignored`.

Both git processes have no simple-git marker and use `-C`. The Git class never passes `-C`, so these gaps do
not follow Git class commands. Their parent process was not in the log, so the trace does not show what ran
during the gaps. The same two gaps were present before the change (47.0 ms and 50.9 ms).
In tests/work-item-new.test.ts, one gap of that size before the change also followed a `git -C ... show`
started by the test; it did not recur after the change.

### Direct timing of one silent command

As a supporting check, `raw(['update-index', '--refresh'])` was timed 10 times on a small repository:

- plain simple-git client: median 57.7 ms;
- the same client wrapped as in src/git/git.ts: median 5.3 ms.

Both clients gave byte-identical results and errors for these commands:

- a failing `add` of a missing path;
- a failing `update-ref` to a nonexistent object;
- `rev-parse`;
- an empty `ls-tree`;
- `diff --quiet` that exits 1 with no output, which simple-git resolves.

## Suite measurement (TC-MEASUREMENT)

### Procedure

The complete `npm run test` was run three times, one at a time, from the worktree with this command:

```text
npm run test -- --reporter=default --reporter=json --outputFile.json=<run>.json --reporter=<scratch>/implementer-file-timing-reporter.mjs
```

The command environment held `WI0093_FILE_TIMING_OUT=<run>-files.json`. The two reporters provide the
durations:

- **Per test:** the vitest JSON reporter's `assertionResults[].duration`, identified by file and full name.
- **Per file:** `setupDuration + collectDuration + result.duration` from the per-file reporter.

The vitest process checks worked like this:

- **Waiting for a quiet machine.** Before each run, the driver waited until `ps -eo args=` showed no
  process matching `^node \(vitest( [0-9]+)?\)$`.
- **Sampling.** The run script sampled `ps -eo pid=,ppid=,args=` for that pattern just before the run,
  about every 2 s during it, and just after it.
- **Excluding the run's own processes.** Processes in the measured run's own tree (descendants of its npm
  process) were excluded.
- **Discarding runs.** A run with a foreign vitest process in any sample, or with a non-zero exit, was to
  be discarded.

| Run | Started (UTC) | Finished (UTC) | Wall time | ps samples | Foreign vitest processes (before / during / after) | Tests | Used |
| --- | --- | --- | ---: | ---: | --- | --- | --- |
| run-1 | 2026-11-29T04:08:59.764Z | 2026-11-29T04:09:24.765Z | 25.0 s | 14 | 0 / 0 / 0 | 556 passed, 1 skipped | yes |
| run-2 | 2026-11-29T04:09:24.809Z | 2026-11-29T04:09:50.034Z | 25.2 s | 14 | 0 / 0 / 0 | 556 passed, 1 skipped | yes |
| run-3 | 2026-11-29T04:09:50.076Z | 2026-11-29T04:10:16.228Z | 26.2 s | 15 | 0 / 0 / 0 | 556 passed, 1 skipped | yes |

No run was discarded. Each run exited 0.

### Member medians

The medians are over runs 1 to 3, in ms. The ratio is the duration divided by the median of
tests/data-path.test.ts in the same set of runs: 31.0 ms at the baseline, 63.3 ms now.

| Kind | File | Test | Baseline median | Median now (run-1, run-2, run-3) | Baseline ratio | Ratio now |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| test | tests/work-item-new.test.ts | work-item new creates a titled inline request from the master allocation while preserving the active worktree | 949.2 | 246.9 (246.9, 241.7, 285.9) | 30.6 | 3.9 |
| test | tests/cli-parse-failure.test.ts | mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token | 761.7 | 938.4 (938.4, 859.9, 963.0) | 24.6 | 14.8 |
| test | tests/git.test.ts | standalone Git library commits with the identity defined only in the global Git configuration | 501.3 | 328.0 (255.0, 407.0, 328.0) | 16.2 | 5.2 |
| file | tests/cli-parse-failure.test.ts | - | 4312.1 | 3950.0 (4008.6, 3950.0, 3816.6) | 139.0 | 62.4 |
| file | tests/work-item-new.test.ts | - | 3446.3 | 2647.9 (2606.5, 2647.9, 2805.8) | 111.1 | 41.8 |
| file | tests/git.test.ts | - | 3121.3 | 2130.6 (2109.6, 2130.6, 2152.6) | 100.6 | 33.6 |
| file | tests/data-path.test.ts (reference) | - | 31.0 | 63.3 (60.2, 80.9, 63.3) | 1.0 | 1.0 |

### Reading the results

**Five of six members are faster.** Five of the six member medians are below their baselines in absolute
time. All six are below their baselines as a ratio to tests/data-path.test.ts.

**tests/git.test.ts is faster with two more tests.** It has two more tests than at the baseline, and is
still 991 ms faster than the baseline in absolute time. Its gap sum before the change was 1678 ms at the
baseline and 2018 ms on this tree.

**One member test is slower in absolute time.** The cli-parse-failure member test,
`WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL`, has a higher absolute median than its baseline: 938.4 ms
against 761.7 ms. The evidence suggests the cause lies elsewhere:

- Its G-07 share at the baseline was 217 ms (4 waits).
- The trace above shows that no such wait remains in its file.
- Its file was changed since the baseline commit (WI-0050, WI-0061, WI-0072).
- tests/data-path.test.ts, which is unchanged, is twice as slow as at the baseline in this suite.

Relative to tests/data-path.test.ts, the test fell from 24.6 to 14.8. These measurements do not isolate the
cause of the remaining time.

## Limitations

- The measurements were made on one shared host and are local timings. They do not prove the same savings
  on another machine or Git version.
- The before trace was made on this tree rather than at the baseline commit, so its counts include tests
  added since the baseline.
- The trace instrumentation (the bash shim and the preload) adds a little time per process. Durations
  under tracing are not comparable with the suite medians.
