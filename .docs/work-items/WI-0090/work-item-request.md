# Cache repository identity lookups instead of running git on every CLI call

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-04. The grouping is documented in section "G-04" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: Every CLI reference and stat call resolves the repository root and its origin URL with new git processes, with no cache.

Responsible code: src/core/repository-root.ts `resolveRepositoryRoot` runs `git rev-parse --show-toplevel` and `git rev-parse --absolute-git-dir`, and src/core/global-reference.ts `repositoryIdentifier` runs `git config --get remote.origin.url`, on every call. Each in-process `ref validate` or `ref resolve` runs all three again for the same repository.

How the members reach it: Members call `main(['ref', ...])` or the reference and stat resolvers in process in a loop over examples or identifiers: tests/cli.test.ts (both functions), tests/live-work-items-guard.test.ts WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET (only `repositoryIdentifier`: 100 `config --get remote.origin.url` calls), and in smaller numbers tests/data-command.test.ts, tests/work-item-list-filter.test.ts, and tests/hook-precommit-test-case.test.ts.

Evidence:

- Process trace (X-TRACE): 178 of the 183 git processes of `validates every root example from every marked reference schema` are these three lookups (60 `rev-parse --show-toplevel`, 60 `rev-parse --absolute-git-dir`, 58 `config --get remote.origin.url`).
- Timed experiment E1 (temporary clone in which both functions memoise their result per path; each test run 3 times in both clones, medians): `resolves every canonical task-owned identifier prefix directly` 529 -> 391 ms, `validates every root example from every marked reference schema` 586 -> 288 ms, `validates every example from every schema-registered reference type dynamically` 629 -> 297 ms. 768 ms saved for 437 removed git processes: 1.76 ms per lookup.

Estimated attributable time: 1140.5 ms over the 5 member tests and 2164.8 ms over the 4 member files (identity lookups (the three commands, issued from the test process) in the window x 1.76 ms; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-04 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	1433.2	313.3	tests/cli.test.ts	CLI interface validates every root example from every marked reference schema
test	1083.2	313.3	tests/cli.test.ts	CLI interface validates every example from every schema-registered reference type dynamically
test	825.8	158.4	tests/cli.test.ts	CLI interface resolves every canonical task-owned identifier prefix directly
test	724.6	179.5	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	639.9	176.0	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET resolves exactly the fixture-defined schema examples and detects a removed target
file	17237.7	1629.8	tests/cli.test.ts	-
file	4967.7	272.8	tests/data-command.test.ts	-
file	3833.5	107.4	tests/hook-precommit-test-case.test.ts	-
file	3123.6	154.9	tests/work-item-list-filter.test.ts	-
```

## Required behavior

Remove or reduce this root cause: every CLI reference and stat call resolves the repository root and its origin URL with new git processes, with no cache. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Reported repository roots, git directories, and global resource identifiers must stay the same, including for a repository whose origin changes between separate CLI processes.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	1433.2	tests/cli.test.ts	CLI interface validates every root example from every marked reference schema
test	1083.2	tests/cli.test.ts	CLI interface validates every example from every schema-registered reference type dynamically
test	825.8	tests/cli.test.ts	CLI interface resolves every canonical task-owned identifier prefix directly
test	724.6	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	639.9	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET resolves exactly the fixture-defined schema examples and detects a removed target
file	17237.7	tests/cli.test.ts	-
file	4967.7	tests/data-command.test.ts	-
file	3833.5	tests/hook-precommit-test-case.test.ts	-
file	3123.6	tests/work-item-list-filter.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `src/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0002 (implemented), ownedPaths `src/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0003 (implemented), ownedPaths `src/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0004 (implemented), ownedPaths `src/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0005 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0007 (implemented), ownedPaths `src/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0008 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0009 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0010 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0011 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0012 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0014 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0016 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0017 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0018 (implemented), ownedPaths `src/`, `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0019 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0020 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0021 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0022 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0023 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0025 (implemented), ownedPaths `src/core/`, `tests/`: src/core/global-reference.ts, src/core/repository-root.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/hook-precommit-test-case.test.ts, tests/live-work-items-guard.test.ts, tests/work-item-list-filter.test.ts
- WI-0050 (planned), ownedPaths `tests/cli.test.ts`: tests/cli.test.ts
- WI-0060 (planned), ownedPaths `tests/cli.test.ts`, `tests/hook-precommit-test-case.test.ts`: tests/cli.test.ts, tests/hook-precommit-test-case.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
