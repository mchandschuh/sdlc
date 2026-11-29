# WI-0087 performance report: schema validation without one process per document

This report verifies the WI-0087 change against the baseline medians and the `schema-validate` process count that the request copies from WI-0062 (root-cause grouping G-01). Every duration is in milliseconds.

## Change measured

`validateDocument` in src/core/work-item-validation.ts validates each document in the calling process with the schema-validate package that the selected validator executable belongs to, and starts a `schema-validate` process only when that is not possible (see the implementation result of WI-0087-20000000). Before the change every validated document started one process.

## Measurement

- Measured tree: the context branch WI-0087-fewer-validator-processes at its start commit `9c686ce07f198b070322f7268c712bf1e2def102` plus the uncommitted WI-0087 changes, built with `yarn build`. The measured src/core/work-item-validation.ts had sha256 `bb47cab056cb5820323587720e63a010a67198030e57af50efeb1644a3de6d15` and tests/work-item-request-text.test.ts had sha256 `ace53d6db2c7611bf8c6f3b3b094fbdc8f59681a0bb7b567796f2d7c78609a19`, the content committed with this report; the other differences from the start commit were WI-0087 task records.
- Node.js v24.21.0; vitest 2.1.9; Linux 6.18.33.2-microsoft-standard-WSL2, aarch64; 18 logical CPUs. This is the machine and toolchain of the baseline, so medians are compared directly; ratios to tests/data-path.test.ts are given as well because machine load differs between the two measurements.
- The suite grew since the baseline commit: 498 tests per run here (496 passed, 1 failed, 1 skipped) against 421 in WI-0062.
- Runs used for the medians: 1, 2, 3 (3 runs); 3 runs in total; no run was discarded.

Each run executed, from the context worktree:

```text
npm run test -- --reporter=default --reporter=json --outputFile.json=<scratch>/implementer-run-<n>/vitest.json --reporter=<scratch>/implementer-file-duration-reporter.mjs
```

where `<scratch>` is the worktree's `.claude/.scratch/WI-0087/` directory. The per-file reporter writes `setupDuration + collectDuration + result.duration` of every file in `onFinished`. A test's duration is `assertionResults[].duration` of the JSON reporter, identified by file and full name (ancestor titles and title joined by a space). Medians are over the used runs.

Process checks: `ps -eo pid,ppid,args=` just before each run, about every second during it, and just after it. A `node (vitest ...)` process that is not a descendant of the run's own `npm` process is another vitest run.

```text
run	exit	wall ms	summed test ms	before	during (samples)	after	used	reason
1	1	24336.1	148107.0	0 other	0 other (24)	0 other	used	-
2	1	24421.5	146411.8	0 other	0 other (24)	0 other	used	-
3	1	23307.7	144383.1	0 other	0 other (23)	0 other	used	-
```

Exit code 1 in every run comes from one test that is not a member and does not reach the changed code: tests/cli.test.ts "CLI interface discovers repository information from nested files and directories" asserts that the checkout's `remote.origin.url` is set, and this repository's configuration has `remote.origin.fetch` but no `remote.origin.url` at measurement time (`git config --get remote.origin.url` exits 1). It fails the same way when run alone.

## Member tests and files

Baseline is the median printed in the request; after is the median over runs 1 to 3. The ratio columns divide each median by the median of tests/data-path.test.ts in the same measurement (31.0 in the baseline, 41.5 after the change). Every one of the 24 member tests is present and passed in all three used runs.

```text
kind	baseline	after	change	change %	baseline/data-path	after/data-path	file	full test name
test	6944.4	4796.4	-2148.0	-30.9%	223.83	115.66	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	1890.1	576.0	-1314.1	-69.5%	60.92	13.89	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output
test	1840.1	569.7	-1270.4	-69.0%	59.31	13.74	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL validates fixture strategies identically against the baseline and changed schema
test	1554.5	950.5	-604.0	-38.9%	50.11	22.92	tests/cli.test.ts	discovery commands validates every object in a complete work item
test	1252.1	777.2	-474.9	-37.9%	40.36	18.74	tests/cli.test.ts	discovery commands allows planned task lifecycle records with omitted results
test	1238.3	489.6	-748.7	-60.5%	39.91	11.81	tests/cli.test.ts	discovery commands reports pending references in work-item validation without failing it
test	1227.0	653.2	-573.8	-46.8%	39.55	15.75	tests/cli.test.ts	discovery commands allows blocked task lifecycle records with partial results
test	1151.0	681.8	-469.2	-40.8%	37.10	16.44	tests/cli.test.ts	discovery commands allows active task lifecycle records with null results
test	1124.4	307.2	-817.2	-72.7%	36.24	7.41	tests/work-item-dependencies.test.ts	work-item dependsOn validation validates the dependency fixture baseline without findings
test	1098.2	955.4	-142.8	-13.0%	35.40	23.04	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-HEADING-REQUEST-TEXT validates request text that begins with Markdown headings
test	812.0	260.1	-551.9	-68.0%	26.17	6.27	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-SCHEMA-REJECTIONS rejects malformed dependsOn declarations at the dependsOn location
test	805.4	250.6	-554.8	-68.9%	25.96	6.04	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	794.0	431.4	-362.6	-45.7%	25.59	10.40	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-JSON-CONTRACT keeps filtered JSON output conformant with cli-work-item-list/v1
test	789.9	501.2	-288.7	-36.5%	25.46	12.09	tests/cli.test.ts	discovery commands validates one canonical task and reports structured reference metrics
test	784.5	550.3	-234.2	-29.8%	25.29	13.27	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	780.2	627.8	-152.4	-19.5%	25.15	15.14	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	724.6	545.5	-179.1	-24.7%	23.36	13.15	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	664.8	360.3	-304.5	-45.8%	21.43	8.69	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED keeps reporting references in task records, including a task path equal to request text
test	658.2	431.0	-227.2	-34.5%	21.22	10.39	tests/hook-precommit-test-case.test.ts	sdlc hook precommit testCase emits reports that conform to the closed response schema, sorted deterministically
test	631.4	658.4	27.0	4.3%	20.35	15.88	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-EXAMPLES-VALIDATE validates every example against the subschema that declares it
test	573.3	349.3	-224.0	-39.1%	18.48	8.42	tests/cli.test.ts	discovery commands preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses
test	554.9	564.2	9.3	1.7%	17.89	13.61	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED detects malformed examples at the inline and $defs test-case sites
test	549.0	316.6	-232.4	-42.3%	17.70	7.64	tests/cli.test.ts	discovery commands requires complete task results for milestone lifecycle statuses
test	502.2	163.6	-338.6	-67.4%	16.19	3.95	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-REQUEST-FILE-IGNORED ignores work-item-request.md content during validation
file	21878.3	19831.9	-2046.4	-9.4%	705.19	478.23	tests/git-hooks.test.ts	-
file	20595.8	23177.3	2581.5	12.5%	663.85	558.90	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	13273.2	-3964.5	-23.0%	555.61	320.07	tests/cli.test.ts	-
file	5501.7	2392.6	-3109.1	-56.5%	177.33	57.70	tests/work-item-dependencies.test.ts	-
file	4967.7	3837.5	-1130.2	-22.8%	160.12	92.54	tests/data-command.test.ts	-
file	4734.9	5274.4	539.5	11.4%	152.62	127.19	tests/work-item-request-text.test.ts	-
file	3849.9	2952.8	-897.1	-23.3%	124.09	71.20	tests/test-case-correlation.test.ts	-
file	3833.5	3336.2	-497.3	-13.0%	123.56	80.45	tests/hook-precommit-test-case.test.ts	-
file	3722.9	2510.0	-1212.9	-32.6%	120.00	60.53	tests/test-strategy-schema-guidance.test.ts	-
file	3123.6	1929.4	-1194.2	-38.2%	100.68	46.53	tests/work-item-list-filter.test.ts	-
```

Notes on the rows that did not get faster:

- tests/precommit-trace-enforcement.test.ts (file): G-01 accounted for an estimated 255 of its 20595.8 ms; the rest belongs to other WI-0062 groupings (hook dispatcher and Git processes), and the suite ran 77 more tests in parallel than at the baseline. Its ratio to tests/data-path.test.ts fell from 663.85 to 558.90.
- tests/work-item-request-text.test.ts (file): it now holds the five WI-0087 tests, which start the `schema-validate` CLI 10 times themselves as controls and oracles and build two more temporary Git repositories. Its ratio to tests/data-path.test.ts fell from 152.62 to 127.19.
- WI-0046-10000000_TC-EXAMPLES-VALIDATE and WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED (tests/test-strategy-schema-guidance.test.ts): the request estimated 85 ms of G-01 for each (one process); both still start the CLI directly through the file's own helper, which this work item does not change. Their ratios fell from 20.35 to 15.88 and from 17.89 to 13.61.

## schema-validate process count

Counted with the WI-0062 X-TRACE method: every test file was run alone (`node node_modules/vitest/vitest.mjs run <file>`) with `NODE_OPTIONS=--require <scratch>/implementer-trace-preload.cjs`, which logs every Node process's pid, parent pid, argv, and start and end time when it exits; a `schema-validate` process is a Node process whose script (`argv[1]`) is named `schema-validate*`. 28 of the 29 files passed under tracing; tests/cli.test.ts failed only the repository-origin test described above.

- Before the fix: 177 (from the request: 150 started directly by the test process and 27 by a spawned CLI).
- After the fix: 36, none of them started by the code under test (validateWorkItem, validateAgainstSchema, or a spawned sdlc CLI, including the 27 of tests/git-hooks.test.ts). Median wall time 69 ms per process.
- How "not started by the code under test" was established: the code under test writes every document it validates to a temporary directory named `sdlc-work-item-validation-*` (validateWorkItem) or `sdlc-schema-document-*` (validateAgainstSchema). None of the 36 traced processes has a `--document` in such a directory: 27 validate documents in `sdlc-validator-oracle-*` (written by the WI-0087 tests' helper), 6 in `sdlc-work-item-dependencies-*`, and 3 in tests/test-strategy-schema-guidance.test.ts's own example directories.

The processes that remain are started by tests themselves:

```text
count	file run alone	started by
10	tests/work-item-request-text.test.ts	the WI-0087 tests' controls and CLI oracles (2 controls, 8 oracle runs)
3	tests/work-item-dependencies.test.ts	the file's own direct spawn of the CLI (unchanged)
3	tests/test-strategy-schema-guidance.test.ts	the file's own direct spawns of the CLI (unchanged)
20	tests/git-config-isolation.test.ts	child vitest runs of WI-0068's guard test: its guard run repeats tests/work-item-request-text.test.ts (10) and tests/work-item-dependencies.test.ts (3); its control run repeats tests/work-item-request-text.test.ts under a hostile Git configuration, where the 7 starts of the three WI-0087 tests that need no Git repository still run
```

tests/git-config-isolation.test.ts was added after the baseline commit (WI-0068), so the baseline count has no row for it. Without the new WI-0087 tests the count after the fix would be 9 (the two files' own direct spawns, three of them repeated by the guard run).

## Limits

- Timings are local measurements on one machine with one load pattern; the request sets no speed-up threshold, so the medians are reported, not gated.
- The count and timings are for the schema-validate installation on this machine (a linked package whose executable is its own bin script). Where the selected executable is not that package's bin script (a wrapper or a stub named by SDLC_SCHEMA_VALIDATE), the code starts one process per document as before.
