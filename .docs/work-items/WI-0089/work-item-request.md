# Load only the needed modules when the sdlc CLI starts

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-03. The grouping is documented in section "G-03" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: Every sdlc CLI start loads the whole CLI module graph, whatever command runs.

Responsible code: src/cli/main.ts statically imports the CLI dependency graph (yargs and the core modules), and src/cli/command-discovery.ts `discoverCommands` imports all 22 `*.command` modules on every start before the command is parsed. A spawned CLI process (the pre-commit hook runs `work-item validate` and `hook precommit testCase` through scripts/git_hooks.mjs `preCommit`) pays this on every hook run; an in-process test pays it on the first `main()` call in each test file, where vitest transforms each module on first import.

How the members reach it: Spawned: the pre-commit hook started by `git commit` in tests/precommit-trace-enforcement.test.ts and tests/git-hooks.test.ts. In process: the first `main()` call of tests/work-item-list-filter.test.ts, tests/data-command.test.ts, tests/test-case-correlation.test.ts, tests/work-item-new.test.ts, tests/hook-precommit-test-case.test.ts, and tests/cli.test.ts.

Evidence:

- Startup split (X-CLI-STARTUP, median of 20 spawns each): bare `node -e 0` 13.3 ms; importing dist/cli/main.js only 48.8 ms; importing main.js and all 22 command modules 62.2 ms; `node bin/cli.js --version` 67.6 ms. The static import graph of main.js is about 35 ms and the command modules about 13 ms.
- Unit cost (X-UNIT, inside a vitest worker, median of 20): `node bin/cli.js --version` 69.3 ms against 13.2 ms for bare Node, so 56.1 ms per CLI process.
- In-process experiment E2 (temporary clone, `discoverCommands` instrumented to log its duration): the first call in each test file took 119 ms (work-item-list-filter), 122 ms (data-command), 117 ms (test-case-correlation), 163 ms (work-item-new), 119 ms (hook-precommit-test-case), and 105 ms (cli); the median of all later calls is 1 to 2 ms.

Estimated attributable time: 3382.1 ms over the 19 member tests and 3998.8 ms over the 8 member files (spawned CLI processes whose own time is at least 50 ms x 56.1 ms, plus the measured first in-process discovery of the file (E2) for the test that makes the first call; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-03 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	6944.4	336.6	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2221.8	280.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	168.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	168.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	336.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	280.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1327.3	280.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1099.6	168.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	970.1	112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	949.2	163.0	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	814.8	112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	795.4	117.0	tests/test-case-correlation.test.ts	sdlc hook precommit testCase correlation accepts markers that each name one defined test case
test	790.3	112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	780.2	168.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	701.0	112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	692.2	119.0	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-LIMIT-BOUNDARIES caps results at --limit including boundary values
test	524.6	122.0	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-WORK-ITEM-SUCCESS selects nested work-item data by exact path
test	501.9	112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TOUCHED-LINES-CHECKED still checks marker lines added to a file with legacy gaps
file	21878.3	504.9	tests/git-hooks.test.ts	-
file	20595.8	2748.9	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	105.0	tests/cli.test.ts	-
file	4967.7	122.0	tests/data-command.test.ts	-
file	3849.9	117.0	tests/test-case-correlation.test.ts	-
file	3833.5	119.0	tests/hook-precommit-test-case.test.ts	-
file	3446.3	163.0	tests/work-item-new.test.ts	-
file	3123.6	119.0	tests/work-item-list-filter.test.ts	-
```

## Required behavior

Remove or reduce this root cause: every sdlc CLI start loads the whole CLI module graph, whatever command runs. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Every command, its help output, and its exit codes must stay the same; only when modules are loaded may change.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	6944.4	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2221.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1327.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1099.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	970.1	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	949.2	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	814.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	795.4	tests/test-case-correlation.test.ts	sdlc hook precommit testCase correlation accepts markers that each name one defined test case
test	790.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	780.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	701.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	692.2	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-LIMIT-BOUNDARIES caps results at --limit including boundary values
test	524.6	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-WORK-ITEM-SUCCESS selects nested work-item data by exact path
test	501.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TOUCHED-LINES-CHECKED still checks marker lines added to a file with legacy gaps
file	21878.3	tests/git-hooks.test.ts	-
file	20595.8	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	tests/cli.test.ts	-
file	4967.7	tests/data-command.test.ts	-
file	3849.9	tests/test-case-correlation.test.ts	-
file	3833.5	tests/hook-precommit-test-case.test.ts	-
file	3446.3	tests/work-item-new.test.ts	-
file	3123.6	tests/work-item-list-filter.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): scripts/git_hooks.mjs, src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `src/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0002 (implemented), ownedPaths `src/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0003 (implemented), ownedPaths `src/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0004 (implemented), ownedPaths `src/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0005 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0006 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0007 (implemented), ownedPaths `src/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0008 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0009 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0010 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0011 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0012 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0014 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0015 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0016 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0017 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0018 (implemented), ownedPaths `src/`, `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0019 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0020 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0021 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0022 (implemented), ownedPaths `scripts/`, `tests/`: scripts/git_hooks.mjs, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0023 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0025 (implemented), ownedPaths `src/cli/`, `tests/`: src/cli/command-discovery.ts, src/cli/main.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-new.test.ts
- WI-0050 (planned), ownedPaths `tests/cli.test.ts`: tests/cli.test.ts
- WI-0060 (planned), ownedPaths `tests/cli.test.ts`, `tests/hook-precommit-test-case.test.ts`, `tests/work-item-new.test.ts`: tests/cli.test.ts, tests/hook-precommit-test-case.test.ts, tests/work-item-new.test.ts
- WI-0061 (planned), ownedPaths `tests/git-hooks.test.ts`: tests/git-hooks.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
