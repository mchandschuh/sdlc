# Validate schemas without one schema-validate process per document

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-01. The grouping is documented in section "G-01" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: Schema validation starts one external `schema-validate` Node process per validated document.

Responsible code: src/core/work-item-validation.ts: `validateDocument` (and `validateAgainstSchema`, which calls it) runs `execFile(validatorExecutable(), [--root, --schema, --document])` for every document: the work-item record and each task envelope and payload during `work-item validate`, and every single value checked by `validateAgainstSchema`. Nothing is batched or kept in process. The validator is resolved by `validatorExecutable` (on this machine `/home/michael/.local/bin/schema-validate`).

How the members reach it: In process, through `validateWorkItem` (work-item and task validation) or `validateAgainstSchema` (report schema checks): tests/cli.test.ts, tests/data-command.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-request-text.test.ts, tests/work-item-list-filter.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/hook-precommit-test-case.test.ts, tests/test-case-correlation.test.ts, and tests/precommit-trace-enforcement.test.ts (whose stub CLI passes `work-item validate`; its validator processes come from `validateAgainstSchema` checks of hook reports). Through a spawned CLI: in tests/git-hooks.test.ts the pre-commit hook runs the real `work-item validate`, which starts the validator (all 27 validator processes of that file).

Evidence:

- Process trace (X-TRACE): 177 `schema-validate` processes in the whole suite; median wall time 81.0 ms per process. 150 were started directly by the test process and 27 by a spawned CLI.
- Unit cost (X-UNIT, from inside a vitest worker, median of 20): one `schema-validate` run on a small document 85.0 ms, against 13.2 ms for a bare `node -e 0`.

Estimated attributable time: 12495.0 ms over the 24 member tests and 14790.0 ms over the 10 member files (schema-validate processes in the window x 85.0 ms; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-01 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	6944.4	2295.0	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	1890.1	1105.0	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output
test	1840.1	1020.0	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL validates fixture strategies identically against the baseline and changed schema
test	1554.5	680.0	tests/cli.test.ts	discovery commands validates every object in a complete work item
test	1252.1	595.0	tests/cli.test.ts	discovery commands allows planned task lifecycle records with omitted results
test	1238.3	850.0	tests/cli.test.ts	discovery commands reports pending references in work-item validation without failing it
test	1227.0	595.0	tests/cli.test.ts	discovery commands allows blocked task lifecycle records with partial results
test	1151.0	595.0	tests/cli.test.ts	discovery commands allows active task lifecycle records with null results
test	1124.4	340.0	tests/work-item-dependencies.test.ts	work-item dependsOn validation validates the dependency fixture baseline without findings
test	1098.2	340.0	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-HEADING-REQUEST-TEXT validates request text that begins with Markdown headings
test	812.0	425.0	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-SCHEMA-REJECTIONS rejects malformed dependsOn declarations at the dependsOn location
test	805.4	510.0	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	794.0	425.0	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-JSON-CONTRACT keeps filtered JSON output conformant with cli-work-item-list/v1
test	789.9	255.0	tests/cli.test.ts	discovery commands validates one canonical task and reports structured reference metrics
test	784.5	510.0	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	780.2	255.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	724.6	255.0	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	664.8	255.0	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED keeps reporting references in task records, including a task path equal to request text
test	658.2	255.0	tests/hook-precommit-test-case.test.ts	sdlc hook precommit testCase emits reports that conform to the closed response schema, sorted deterministically
test	631.4	85.0	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-EXAMPLES-VALIDATE validates every example against the subschema that declares it
test	573.3	255.0	tests/cli.test.ts	discovery commands preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses
test	554.9	85.0	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED detects malformed examples at the inline and $defs test-case sites
test	549.0	255.0	tests/cli.test.ts	discovery commands requires complete task results for milestone lifecycle statuses
test	502.2	255.0	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-REQUEST-FILE-IGNORED ignores work-item-request.md content during validation
file	21878.3	2295.0	tests/git-hooks.test.ts	-
file	20595.8	255.0	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	4590.0	tests/cli.test.ts	-
file	5501.7	2380.0	tests/work-item-dependencies.test.ts	-
file	4967.7	1190.0	tests/data-command.test.ts	-
file	4734.9	1955.0	tests/work-item-request-text.test.ts	-
file	3849.9	170.0	tests/test-case-correlation.test.ts	-
file	3833.5	255.0	tests/hook-precommit-test-case.test.ts	-
file	3722.9	1275.0	tests/test-strategy-schema-guidance.test.ts	-
file	3123.6	425.0	tests/work-item-list-filter.test.ts	-
```

## Required behavior

Remove or reduce this root cause: schema validation starts one external `schema-validate` Node process per validated document. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Validation findings, their text, and the validation reports must not change; only how the validator is run may change.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	6944.4	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	1890.1	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output
test	1840.1	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL validates fixture strategies identically against the baseline and changed schema
test	1554.5	tests/cli.test.ts	discovery commands validates every object in a complete work item
test	1252.1	tests/cli.test.ts	discovery commands allows planned task lifecycle records with omitted results
test	1238.3	tests/cli.test.ts	discovery commands reports pending references in work-item validation without failing it
test	1227.0	tests/cli.test.ts	discovery commands allows blocked task lifecycle records with partial results
test	1151.0	tests/cli.test.ts	discovery commands allows active task lifecycle records with null results
test	1124.4	tests/work-item-dependencies.test.ts	work-item dependsOn validation validates the dependency fixture baseline without findings
test	1098.2	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-HEADING-REQUEST-TEXT validates request text that begins with Markdown headings
test	812.0	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-SCHEMA-REJECTIONS rejects malformed dependsOn declarations at the dependsOn location
test	805.4	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	794.0	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-JSON-CONTRACT keeps filtered JSON output conformant with cli-work-item-list/v1
test	789.9	tests/cli.test.ts	discovery commands validates one canonical task and reports structured reference metrics
test	784.5	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	780.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	724.6	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	664.8	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED keeps reporting references in task records, including a task path equal to request text
test	658.2	tests/hook-precommit-test-case.test.ts	sdlc hook precommit testCase emits reports that conform to the closed response schema, sorted deterministically
test	631.4	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-EXAMPLES-VALIDATE validates every example against the subschema that declares it
test	573.3	tests/cli.test.ts	discovery commands preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses
test	554.9	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED detects malformed examples at the inline and $defs test-case sites
test	549.0	tests/cli.test.ts	discovery commands requires complete task results for milestone lifecycle statuses
test	502.2	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-REQUEST-FILE-IGNORED ignores work-item-request.md content during validation
file	21878.3	tests/git-hooks.test.ts	-
file	20595.8	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	tests/cli.test.ts	-
file	5501.7	tests/work-item-dependencies.test.ts	-
file	4967.7	tests/data-command.test.ts	-
file	4734.9	tests/work-item-request-text.test.ts	-
file	3849.9	tests/test-case-correlation.test.ts	-
file	3833.5	tests/hook-precommit-test-case.test.ts	-
file	3722.9	tests/test-strategy-schema-guidance.test.ts	-
file	3123.6	tests/work-item-list-filter.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0002 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0003 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0004 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0005 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0007 (implemented), ownedPaths `src/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0008 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0009 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0010 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0011 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0012 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0014 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0016 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0017 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0018 (implemented), ownedPaths `src/`, `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0019 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0020 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0021 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0022 (implemented), ownedPaths `tests/`: tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0023 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0025 (implemented), ownedPaths `src/core/`, `tests/`: src/core/work-item-validation.ts, tests/cli.test.ts, tests/data-command.test.ts, tests/git-hooks.test.ts, tests/hook-precommit-test-case.test.ts, tests/precommit-trace-enforcement.test.ts, tests/test-case-correlation.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-list-filter.test.ts, tests/work-item-request-text.test.ts
- WI-0050 (planned), ownedPaths `tests/cli.test.ts`: tests/cli.test.ts
- WI-0060 (planned), ownedPaths `tests/cli.test.ts`, `tests/hook-precommit-test-case.test.ts`: tests/cli.test.ts, tests/hook-precommit-test-case.test.ts
- WI-0061 (planned), ownedPaths `tests/git-hooks.test.ts`: tests/git-hooks.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
