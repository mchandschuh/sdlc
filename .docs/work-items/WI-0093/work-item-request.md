# Remove the 50 ms simple-git completion wait after silent git commands

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-07. The grouping is documented in section "G-07" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: simple-git waits an extra 50 ms after every git command that writes nothing to stdout or stderr.

Responsible code: src/git/git.ts: the `Git` class runs its commands through simple-git (`simpleGit(repositoryPath)` in the constructor default and `clientFactory` for the isolated index in `commitToBranch`) with the default completion plugin. In node_modules/simple-git (dist/index.cjs, completion plugin with `onExit = 50`) a command that emitted no stdout or stderr data is followed by `await delay(50)` before its promise resolves. `commitToBranch` runs several silent commands (`read-tree`, `add`, `update-ref`, and `add` on the checked-out branch).

How the members reach it: Members call `Git.commitToBranch` directly (tests/git.test.ts) or through `work-item new` (src/core/work-item-new.ts `createWorkItemNew`; tests/work-item-new.test.ts and tests/cli-parse-failure.test.ts).

Evidence:

- Process trace (X-TRACE): idle gaps of 45 to 70 ms that directly follow a simple-git command: 32 in tests/git.test.ts (1678 ms), 23 in tests/work-item-new.test.ts (1210 ms), 4 in tests/cli-parse-failure.test.ts (217 ms). In the timeline below, every other gap between processes is 1 to 5 ms.
- Timeline of `commits with the identity defined only in the global Git configuration`: 27 git processes of 0.8 to 2.4 ms each, and 7 gaps of 52 to 54 ms after `read-tree`, `add`, and `update-ref` (367 ms of the 445 ms isolated run).

Estimated attributable time: 742.0 ms over the 3 member tests and 3105.0 ms over the 3 member files (sum of the measured 45 to 70 ms gaps after simple-git commands in the window; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-07 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	949.2	158.0	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	761.7	217.0	tests/cli-parse-failure.test.ts	mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token
test	501.3	367.0	tests/git.test.ts	standalone Git library commits with the identity defined only in the global Git configuration
file	4312.1	217.0	tests/cli-parse-failure.test.ts	-
file	3446.3	1210.0	tests/work-item-new.test.ts	-
file	3121.3	1678.0	tests/git.test.ts	-
```

## Required behavior

Remove or reduce this root cause: simple-git waits an extra 50 ms after every git command that writes nothing to stdout or stderr. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Commits made by `commitToBranch` and `work-item new` must stay identical (tree, parent, message, identity), and failures must still be reported.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	949.2	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	761.7	tests/cli-parse-failure.test.ts	mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token
test	501.3	tests/git.test.ts	standalone Git library commits with the identity defined only in the global Git configuration
file	4312.1	tests/cli-parse-failure.test.ts	-
file	3446.3	tests/work-item-new.test.ts	-
file	3121.3	tests/git.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0002 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0003 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0004 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0005 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0007 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0008 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0009 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0010 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0011 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0012 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0014 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0016 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0017 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0018 (implemented), ownedPaths `src/`, `src/core/`, `tests/`: src/core/work-item-new.ts, src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0019 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0020 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0021 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0022 (implemented), ownedPaths `tests/`: tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0023 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0025 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-new.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts, tests/work-item-new.test.ts
- WI-0050 (planned), ownedPaths `tests/cli-parse-failure.test.ts`: tests/cli-parse-failure.test.ts
- WI-0051 (planned), ownedPaths `src/core/work-item-new.ts`, `src/git/git.ts`: src/core/work-item-new.ts, src/git/git.ts
- WI-0060 (planned), ownedPaths `tests/cli-parse-failure.test.ts`, `tests/work-item-new.test.ts`: tests/cli-parse-failure.test.ts, tests/work-item-new.test.ts
- WI-0061 (planned), ownedPaths `src/git/git.ts`, `tests/cli-parse-failure.test.ts`, `tests/git.test.ts`: src/git/git.ts, tests/cli-parse-failure.test.ts, tests/git.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
