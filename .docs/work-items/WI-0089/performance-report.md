# WI-0089 performance report: load only the needed command modules when the sdlc CLI starts

This report verifies the WI-0089 change against the baseline medians and the command-module count that the request copies from WI-0062 (root-cause grouping G-03). Every duration is in milliseconds.

## Change measured

`main()` in src/cli/main.ts runs the command runner inside `withCommandSelection(import.meta.url, args, ...)`, an AsyncLocalStorage context exported by src/cli/command-discovery.ts. While that context is set, `discoverCommands` for main's module URL imports only `commands/<first argument>.command.*` and the files below `commands/<first argument>/`. It imports every command module when there is no first argument or it starts with `-` (root help, `--version`), when no command file matches it (an unknown command), and when no selected module declares a command whose path starts with it. Outside the context (the two-argument `discoverCommands` and direct `runDiscoveredCommands` calls of the tests) every module is imported as before. src/cli/command-runner.ts and every command module are unchanged.

## Command modules imported by one CLI start

Counted by starting the built CLI (`node bin/cli.js ...`) with `node --import <scratch>/implementer-recorder.mjs`, a `node:module` `registerHooks` load hook that logs every file URL the process loads, however it is imported, in a temporary Git repository (`<scratch>/implementer-module-count.mjs`). "Start" is a copy of the build made from the branch's start (master 88e88c5, before the change); "after" is the branch build. The request's 22 is the count at its baseline commit; the command set has grown to 24 modules since (for example `work-item dispatch` and `work-item new edit`).

```text
start	command modules (request / start / after)	all file modules loaded (start / after)
work-item validate --work-item WI-0001 --json	22 / 24 / 10	185 / 168
hook precommit testCase --json	22 / 24 / 3	185 / 125
stat --help	22 / 24 / 1	185 / 128
--version	22 / 24 / 24	185 / 185
--help	22 / 24 / 24	185 / 185
```

- After the change a `work-item validate` start imports the 10 modules of the `work-item` group, and a `hook precommit testCase` start the 3 modules of the `hook` group (`hook.command.js`, `hook/precommit.command.js`, `hook/precommit-test-case.command.js`). Both are lower than the 24 command modules under dist/cli/commands. These are the two commands the pre-commit hook runs through scripts/git_hooks.mjs.
- Root help and `--version` still import every module: their output lists the whole command set, or their first argument starts with `-`.
- The in-process `main()` path that six of the eight member files use (src/cli/main.ts with `.command.ts` modules under vitest) selects the same way: `discoverCommands` for src/cli/main.ts inside `withCommandSelection` returned 1, 10, and 3 commands for `stat`, `work-item validate`, and `hook precommit testCase`, 24 for no arguments, `--help`, and `bogus`, and 24 outside the context (`npx vite-node <scratch>/implementer-inprocess-selection.ts`).

Start time of one CLI process, median of 20 spawns each, the start and after builds interleaved in the same loop (`<scratch>/implementer-startup-timing.mjs`; bare `node -e 0` 12.2):

```text
start	start build	after	change
work-item validate --work-item WI-0001 --json	84.7	81.1	-3.6
hook precommit testCase --json	90.5	76.1	-14.4
--version	72.6	70.8	-1.8 (same 24 modules in both builds: the noise floor)
```

This is the direct effect of the change per spawned CLI process. It matches the request's evidence that the command modules are about 13 ms of a start; the rest of the start (the static import graph of main.js, yargs, and the core modules, about 35 ms in the request) is not changed by this work item.

## Measurement

- Measured tree: the context branch WI-0089-selective-command-loading at `55e5d973d4cee268cdd4d02c1ffc5b9f9476f12a` with a clean working tree, built with `yarn build` after the final source edit. src/cli/main.ts had sha256 `cba5861fe9829c274de06e48fc05809938b79a0222f0fafb5e0f7bd75c87becf`, src/cli/command-discovery.ts `3352e3f34fbbeec1be64a618be6d7d01a384a33100b749dcb8b772e23cd8b8a1`, and tests/test-case-correlation.test.ts `d7967ca492251416d55b88adcbc94e4799a3407854b3f9f3c03ba16e46a8113e`, the contents committed with this report.
- Node.js v24.21.0; vitest 2.1.9; Linux 6.18.33.2-microsoft-standard-WSL2, arm64; 18 logical CPUs. This is the machine and toolchain of the baseline, so medians are compared directly. The ratios to tests/data-path.test.ts are given as well, but they are noisy: data-path ran 51.5, 34.1, and 68.6 in the used runs against a baseline median of 31.0.
- The suite grew since the baseline commit: 605 tests per run here (604 passed, 0 failed, 1 skipped) against 421 in WI-0062.
- Runs used for the medians: 3, 4, 5 (3 runs); 5 runs in total; runs 1 and 2 were discarded because they overlapped other vitest processes.

Each run executed, from the context worktree:

```text
npm run test -- --reporter=default --reporter=json --outputFile.json=<scratch>/implementer-run-<n>/vitest.json --reporter=<scratch>/implementer-file-duration-reporter.mjs
```

where `<scratch>` is the worktree's `.claude/.scratch/WI-0089/` directory. The per-file reporter writes `setupDuration + collectDuration + result.duration` of every file in `onFinished`. A test's duration is `assertionResults[].duration` of the JSON reporter, identified by file and full name (ancestor titles and title joined by a space). Medians are over the used runs (`<scratch>/implementer-medians.mjs`).

Process checks: `ps -eo pid,ppid,args=` just before each run, about every second during it, and just after it. A `node (vitest...)` process that is not a descendant of the run's own `npm` process is another vitest run (`<scratch>/implementer-overlap.mjs`). Before each run the driver waited until no `node (vitest` process had been seen for 8 s; that wait only reduces discarded runs, the checks below decide.

```text
run	exit	wall ms	before	during (samples)	after	used	reason
1	0	33918.5	0 other	95 other (33)	0 other	discarded	overlapped other vitest processes (pids 3255112, 3256015, 3256034, 3256039, 3256064, ...)
2	0	32881.1	0 other	79 other (32)	0 other	discarded	overlapped other vitest processes (pids 3492037, 3492855, 3492873, 3492888, 3492898, ...)
3	0	22349.8	0 other	0 other (22)	0 other	used	-
4	0	21306.7	0 other	0 other (21)	0 other	used	-
5	0	22321.4	0 other	0 other (22)	0 other	used	-
```

## Member tests and files

Baseline is the median printed in the request; after is the median over runs 3 to 5 (the three values are listed). The ratio columns divide each median by the median of tests/data-path.test.ts in the same measurement (31.0 in the baseline, 51.5 after the change). All 19 member tests are present and passed in every used run, and all 8 member files passed.

```text
kind	baseline	after	change	change %	baseline/data-path	after/data-path	runs 3 / 4 / 5	file	full test name
test	6944.4	5431.1	-1513.3	-21.8%	223.83	105.55	5523.2 / 5431.1 / 5334.2	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2221.8	1529.2	-692.6	-31.2%	71.61	29.72	1712.0 / 1495.4 / 1529.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	1129.3	-1056.3	-48.3%	70.45	21.95	1129.3 / 1170.1 / 1061.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	1012.7	-933.8	-48.0%	62.74	19.68	1046.9 / 992.2 / 1012.7	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	2540.2	735.9	40.8%	58.16	49.37	2582.9 / 2355.4 / 2540.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	878.5	-839.2	-48.9%	55.37	17.07	934.1 / 878.5 / 857.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	886.9	-818.5	-48.0%	54.97	17.24	886.9 / 867.8 / 910.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1327.3	909.1	-418.2	-31.5%	42.78	17.67	909.1 / 890.5 / 915.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1099.6	592.5	-507.1	-46.1%	35.44	11.52	592.5 / 598.5 / 585.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	970.1	500.3	-469.8	-48.4%	31.27	9.72	510.0 / 500.3 / 486.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	949.2	394.6	-554.6	-58.4%	30.59	7.67	406.8 / 394.6 / 343.3	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	814.8	645.7	-169.1	-20.8%	26.26	12.55	822.1 / 637.4 / 645.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	795.4	210.2	-585.2	-73.6%	25.64	4.08	219.9 / 179.4 / 210.2	tests/test-case-correlation.test.ts	sdlc hook precommit testCase correlation accepts markers that each name one defined test case
test	790.3	762.1	-28.2	-3.6%	25.47	14.81	816.3 / 762.1 / 716.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	780.2	574.7	-205.5	-26.3%	25.15	11.17	613.5 / 533.8 / 574.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	701.0	510.0	-191.0	-27.2%	22.59	9.91	510.0 / 497.7 / 512.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	692.2	147.3	-544.9	-78.7%	22.31	2.86	149.5 / 147.3 / 125.3	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-LIMIT-BOUNDARIES caps results at --limit including boundary values
test	524.6	276.1	-248.5	-47.4%	16.91	5.37	310.9 / 276.1 / 270.7	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-WORK-ITEM-SUCCESS selects nested work-item data by exact path
test	501.9	429.1	-72.8	-14.5%	16.18	8.34	429.1 / 441.8 / 409.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TOUCHED-LINES-CHECKED still checks marker lines added to a file with legacy gaps
file	21878.3	16278.0	-5600.3	-25.6%	705.19	316.37	16956.6 / 16278.0 / 16108.5	tests/git-hooks.test.ts	-
file	20595.8	16820.1	-3775.7	-18.3%	663.85	326.90	17742.1 / 16782.8 / 16820.1	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	14613.5	-2624.2	-15.2%	555.61	284.01	16006.8 / 14437.1 / 14613.5	tests/cli.test.ts	-
file	4967.7	3839.2	-1128.5	-22.7%	160.12	74.62	4154.3 / 3799.6 / 3839.2	tests/data-command.test.ts	-
file	3849.9	4517.3	667.4	17.3%	124.09	87.79	5089.8 / 4517.3 / 4400.1	tests/test-case-correlation.test.ts	-
file	3833.5	2841.9	-991.6	-25.9%	123.56	55.23	2994.4 / 2770.1 / 2841.9	tests/hook-precommit-test-case.test.ts	-
file	3446.3	5045.1	1598.8	46.4%	111.08	98.05	5373.8 / 5045.1 / 4997.8	tests/work-item-new.test.ts	-
file	3123.6	2189.7	-933.9	-29.9%	100.68	42.56	2485.5 / 1764.8 / 2189.7	tests/work-item-list-filter.test.ts	-
```

### What these rows show, and what they do not

- **The baseline-to-after changes are not the effect of this change alone.** The baseline was measured at `b59eac93104cd4e800e94a04074a919aabd0c4d6`; many changes to the hooks, the CLI, and the tests have landed since (among them WI-0088, which stops starting Node for no-op Git hooks). Drops of 500 to 1500 ms in single members exceed the request's whole G-03 estimate for them (for example TC-TRIGGER-SCOPE fell by 1056.3 against an estimate of 168.3). The direct effect of this change is the per-start saving measured above, about 14 ms per `hook precommit testCase` start and about 4 ms per `work-item validate` start, plus, in process, the import of fewer command modules on a file's first `main()` call. No control run of the suite without the change was made, so the rows cannot be split into this change's share and the rest.
- **Member files changed since the baseline** (tests per file at the baseline / now): tests/git-hooks.test.ts 22 / 29, tests/precommit-trace-enforcement.test.ts 20 / 22, tests/cli.test.ts 110 / 95, tests/data-command.test.ts 13 / 13, tests/test-case-correlation.test.ts 16 / 19, tests/hook-precommit-test-case.test.ts 23 / 23, tests/work-item-new.test.ts 16 / 19, tests/work-item-list-filter.test.ts 15 / 20.
- **tests/test-case-correlation.test.ts** includes the three WI-0089 tests, which this change adds: their medians are 548.9 (TC-START-LOADS-OWN-GROUP, four spawned CLI processes with the module recorder), 325.2 (TC-HELP-LISTINGS-COMPLETE, 31 in-process `main()` calls, among them a root help that imports every command module), and 63.4 (TC-FAILURE-EXITS-UNCHANGED), 937.5 together. Without them the file's median would be about 3580, below its baseline of 3849.9.
- **tests/work-item-new.test.ts** has 3 more tests than at the baseline and 144 more lines (WI-0072 request priority, among others), which accounts for its higher file median; its member test fell from 949.2 to 394.6.
- **TC-TRANSITION-MISSING-MARKER** rose from 1804.3 to 2540.2. Its test body is unchanged since the baseline (the file's only change since then is the WI-0069 describe block added after it), and this change only reduces what a CLI start imports. The rise is not explained by this measurement.

## Limits

- Timings are local measurements on one machine shared with other agents; the request sets no speed-up threshold, so the medians are reported, not gated.
- The recorder adds a little overhead per process; it is used for counts, not timings.
- Only the command modules a start imports changed. The static import graph of src/cli/main.ts (yargs and the core modules), the larger part of a CLI start in the request's evidence, is unchanged; the requirements of this work item cover the command modules only.
