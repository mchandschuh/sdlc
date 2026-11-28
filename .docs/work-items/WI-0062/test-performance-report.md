# WI-0062 test suite performance report

This report reviews the performance of the complete `npm run test` suite. It lists the slow tests and slow test files against fixed thresholds, groups them by shared root cause with evidence, and links each grouping to the work item filed to fix it. WI-0062 changes no test or source file. The condensed measurement data is in `test-timings.json` next to this report; every duration below is in milliseconds.

## Measurement

- Measured commit: `b59eac93104cd4e800e94a04074a919aabd0c4d6` (the merge base of the context branch with master; the context worktree differed from it only under `.docs/work-items/WI-0062/` at the start of every run).
- Node.js: v24.21.0
- vitest: 2.1.9 (read from node_modules/vitest/package.json in the context worktree at measurement time; yarn.lock at the measured commit resolves `vitest@^2.1.8` to 2.1.9)
- Operating system: Linux 6.18.33.2-microsoft-standard-WSL2 linux arm64
- Logical CPUs: 18
- Runs used for the medians: 4, 6, 9 (3 runs); 9 runs in total.
- Median whole-suite wall time: 22355.0 ms
- Median summed test time: 127378.5 ms (the sum of every test's duration within a run; tests in different files run in parallel)
- Test counts per run: 420 passed, 0 failed, 1 skipped (the same in every run).

Each run executed, from the context worktree:

```text
npm run test -- --reporter=default --reporter=json --outputFile.json=/tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/wi-0062-run-<n>.json --reporter=/tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/file-timing-reporter.mjs
```

with `WI0062_FILE_TIMING_OUT` naming the per-file timing output. The reports were written outside the repository, in the session scratch directory below the system temporary directory; test-timings.json records their absolute paths and sha256 digests per run.

How durations are measured:

- A test's duration is `assertionResults[].duration` from the vitest JSON reporter. Tests are identified by repository-relative file path and full name (ancestor titles and title joined by a space); identities are unique in every run.
- A file's duration is `setupDuration + collectDuration + result.duration` from a per-file timing reporter (a vitest reporter module kept in the temporary directory that writes these runner fields in `onFinished`). This covers setup, module import and collection, the tests, and the suite hooks. The JSON reporter's file `endTime - startTime` is not used, because vitest 2.1.9 derives it from the tests alone.
- Medians are over the used runs; for an even count, the mean of the two middle values. The skipped test is recorded with its status and never classified as slow.
- Other vitest processes were detected by sampling `ps -eo pid=,ppid=,args=` just before, about every 2 s during, and just after each run, matching command lines against `^node \(vitest( [0-9]+)?\)$` and excluding the measured run's own process tree (all its descendants), the sampler, and its ancestors.

## Excluded runs

Other agents ran their own test suites on this machine during the measurement. Every run that overlapped another vitest process is excluded and contributes to no median. No run failed and every run reported the same 421 test identities.

```text
run	exit	wall ms	used	reason
1	0	27301.1	excluded	overlapped 50 other vitest processes (pids 969342, 969418, 969419, 969421, 969427, ...)
2	0	32808.5	excluded	overlapped 172 other vitest processes (pids 1073056, 1073546, 1073550, 1073557, 1073565, ...)
3	0	29115.1	excluded	overlapped 43 other vitest processes (pids 1637330, 1637807, 1637818, 1637824, 1637826, ...)
4	0	22355.0	used	-
5	0	22960.1	excluded	overlapped 20 other vitest processes (pids 1790844, 1791009, 1791018, 1791025, 1791032, ...)
6	0	22358.1	used	-
7	0	30072.8	excluded	overlapped 75 other vitest processes (pids 1844954, 1845430, 1845437, 1845445, 1845452, ...)
8	0	28286.5	excluded	overlapped 41 other vitest processes (pids 1989757, 1990335, 1990341, 1990343, 1990366, ...)
9	0	21903.2	used	-
```

## Slow tests

A test is slow when its median is at least 500 ms. 83 of 420 passed tests are slow. Sorted by median, descending. The slowest test below the threshold is `tests/hook-precommit-test-case.test.ts` "sdlc hook precommit testCase lists the hook commands in root, hook, and hook precommit help" at 499.1 ms; no median equals the threshold exactly.

```text
median ms	file	full test name
6944.4	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
2351.9	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches blocks any staged path outside the work item's own directory, and names it
2221.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
2185.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
1986.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing
1946.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
1890.1	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output
1840.1	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL validates fixture strategies identically against the baseline and changed schema
1804.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
1740.5	tests/agent-definitions.test.ts	sdlc agent guard blocks pushing, hook bypass, stash, and tag creation for every role
1717.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
1705.4	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
1554.5	tests/cli.test.ts	discovery commands validates every object in a complete work item
1433.2	tests/cli.test.ts	CLI interface validates every root example from every marked reference schema
1404.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests records every requested path, then lists the item for the scope-request reviewer with those paths
1353.2	tests/git-hooks.test.ts	unified Git hook dispatcher executes every actual installed hook wrapper and forwards the wrapper boundary
1338.0	tests/git-hooks.test.ts	unified Git hook dispatcher routes supported hooks and rejects unknown hook names
1327.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
1262.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds
1252.1	tests/cli.test.ts	discovery commands allows planned task lifecycle records with omitted results
1246.2	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY commits a brand-new request-only work-item directory
1238.3	tests/cli.test.ts	discovery commands reports pending references in work-item validation without failing it
1227.0	tests/cli.test.ts	discovery commands allows blocked task lifecycle records with partial results
1217.8	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches still keeps task-record revisions off other branches
1151.0	tests/cli.test.ts	discovery commands allows active task lifecycle records with null results
1137.5	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user
1135.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-VALID-MARKER-COMMIT commits a marker for a defined test case
1124.4	tests/work-item-dependencies.test.ts	work-item dependsOn validation validates the dependency fixture baseline without findings
1099.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
1098.2	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-HEADING-REQUEST-TEXT validates request text that begins with Markdown headings
1086.5	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-GUARD-FAILS-SUITE fails a child vitest run for every way a test can read the live work items
1083.2	tests/cli.test.ts	CLI interface validates every example from every schema-registered reference type dynamically
1069.4	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA checks consumer package, work-item, and tag data in pre-push
1049.2	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches allows new and revised records inside the work item's own directory
1008.8	tests/git-hooks.test.ts	unified Git hook dispatcher skips unrelated commits and validates each staged work item once
970.5	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI validates staged consumer work items with the CLI beside the dispatcher
970.1	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
949.2	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
936.8	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC runs pass-through hooks and a normal commit in the consumer repository
924.6	tests/agent-definitions.test.ts	sdlc agent guard lets agents rebase their own branch onto master, but never with the stash, -i, or --exec
825.8	tests/cli.test.ts	CLI interface resolves every canonical task-owned identifier prefix directly
814.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
812.0	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-SCHEMA-REJECTIONS rejects malformed dependsOn declarations at the dependsOn location
810.5	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests during rework returns an approved rework item to an implementer when the task was set back to active
805.4	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
798.6	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT commits an edit to a request-only work item through the installed hooks and the real CLI
795.4	tests/test-case-correlation.test.ts	sdlc hook precommit testCase correlation accepts markers that each name one defined test case
794.0	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-JSON-CONTRACT keeps filtered JSON output conformant with cli-work-item-list/v1
790.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
789.9	tests/cli.test.ts	discovery commands validates one canonical task and reports structured reference metrics
784.5	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
780.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
761.7	tests/cli-parse-failure.test.ts	mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token
739.2	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED keeps validating a work item that has work-item.json
738.0	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a rebase sends a rebased, completed work item back to review until a review commit lands on the rebased tip
729.1	tests/agent-definitions.test.ts	sdlc agent guard runs through a symlinked ~/.claude/agents directory using each definition's exact hook command
727.7	tests/agent-definitions.test.ts	sdlc agent guard limits the scope-request reviewer to committing its work item's task records on the context branch
724.6	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
714.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-HEADING-REJECTIONS blocks request-only commits whose request lacks a level-one heading
701.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
692.2	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-LIMIT-BOUNDARIES caps results at --limit including boundary values
675.6	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration
673.5	tests/planning-branch-commits.test.ts	branch policy for <ID>-planning accepts the work item's planning branch as a planning context and no other work item's
664.8	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED keeps reporting references in task records, including a task path equal to request text
659.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-INDEX-CLASSIFICATION classifies from the index and ignores an uncommitted work-item.json draft
658.2	tests/hook-precommit-test-case.test.ts	sdlc hook precommit testCase emits reports that conform to the closed response schema, sorted deterministically
649.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED blocks a staged deletion of work-item.json while the request remains
645.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-VALIDATION-SKIPPED skips validation for a request-only work item even when validation would fail
639.9	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET resolves exactly the fixture-defined schema examples and detects a removed target
631.4	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-EXAMPLES-VALIDATE validates every example against the subschema that declares it
621.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a branch is rewritten again keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review
573.3	tests/cli.test.ts	discovery commands preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses
566.5	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content
559.5	tests/git-hooks.test.ts	unified Git hook dispatcher runs preserved unmanaged hook content before a valid work-item commit
554.9	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED detects malformed examples at the inline and $defs test-case sites
549.0	tests/cli.test.ts	discovery commands requires complete task results for milestone lifecycle statuses
530.5	tests/git-hooks.test.ts	unified Git hook dispatcher installs executable uniform wrappers idempotently and preserves existing content
526.7	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-MIXED-COMMIT validates only the qualified work item in a mixed commit
524.6	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-WORK-ITEM-SUCCESS selects nested work-item data by exact path
521.1	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches checks both sides of a rename
502.2	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-REQUEST-FILE-IGNORED ignores work-item-request.md content during validation
501.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TOUCHED-LINES-CHECKED still checks marker lines added to a file with legacy gaps
501.3	tests/git.test.ts	standalone Git library commits with the identity defined only in the global Git configuration
```

## Slow test files

A test file is slow when its median file duration is at least 3000 ms. 17 of 24 files are slow. Sorted by median, descending. The slowest file below the threshold is `tests/live-work-items-guard.test.ts` at 2189.4 ms; no median equals the threshold exactly.

```text
median ms	file
21878.3	tests/git-hooks.test.ts
20595.8	tests/precommit-trace-enforcement.test.ts
17237.7	tests/cli.test.ts
10261.2	tests/claude-entry-dispatch.test.ts
6720.8	tests/agent-definitions.test.ts
6263.9	tests/planning-branch-commits.test.ts
5501.7	tests/work-item-dependencies.test.ts
5392.5	tests/foreign-repository-hooks.test.ts
4967.7	tests/data-command.test.ts
4734.9	tests/work-item-request-text.test.ts
4312.1	tests/cli-parse-failure.test.ts
3849.9	tests/test-case-correlation.test.ts
3833.5	tests/hook-precommit-test-case.test.ts
3722.9	tests/test-strategy-schema-guidance.test.ts
3446.3	tests/work-item-new.test.ts
3123.6	tests/work-item-list-filter.test.ts
3121.3	tests/git.test.ts
```

## Diagnostic experiments

All experiments ran outside the repository: in clones made with `git clone --shared` of the repository at the measured commit into the temporary directory (node_modules linked, `yarn build` run in the clone), or in the temporary directory itself. The context worktree was never edited. Load averages are given where the machine was shared with other agents.

- **X-TRACE, process trace.** Every test file was run alone in the clone (`node node_modules/vitest/vitest.mjs run <file>`), with `NODE_OPTIONS=--require <tmp>/trace-preload.cjs`, which logs every Node process's pid, parent pid, argv, and start and end time, and with a `git` shim first on `PATH` that logs every git process the same way. A reporter recorded each test's start time and duration. A process belongs to a test when it starts within the test's window. All 24 files passed under tracing. The trace adds a little overhead per process, so isolated durations under tracing are not comparable with the suite medians.
- **X-UNIT, unit costs inside a vitest worker** (a temporary test file in the clone; medians; load average about 1.5): one git process 1.4 ms (100 runs); bare `node -e 0` 13.2 ms (30); one no-op hook dispatch 15.3 ms (30); `node bin/cli.js --version` 69.3 ms (20); one `schema-validate` run on a small document 85.0 ms (20); first in-process `main(['--version'])` 170 ms, second 3 ms.
- **X-FIXTURE** (same method, after loading the CLI in the worker; load average 0.3): one git process 1.33 ms (median of 100); one fixture repository of six git processes (init, three config, add, commit) 10.7 ms (median of 20).
- **X-CLI-STARTUP** (spawned from a plain Node process, medians of 20; load average 3.3): bare Node 13.3 ms; `import(dist/cli/main.js)` 48.8 ms; main.js plus all 22 command modules 62.2 ms; `bin/cli.js --version` 67.6 ms.
- **E1, memoised repository identity** (clone with `resolveRepositoryRoot` and `repositoryIdentifier` cached per path; three tests of tests/cli.test.ts selected with `-t`, 3 runs per clone; load average 0.35): see G-04.
- **E2, instrumented command discovery** (clone in which `discoverCommands` appends its duration to a log; seven files run alone): see G-03.
- **E3, no Node for no-op hooks** (clone in which scripts/install.mjs writes `:` instead of the node call for the 25 no-op hooks; four hook test files, 3 runs per clone; load average 1.0 at the start and 6.0 at the end): see G-02.
- Supporting CPU profiles (`--cpu-prof` on the fork worker) of single tests showed the worker idle while waiting for child processes and module transforms, with little CPU time in the test code itself.

## Root-cause groupings

Each slow test and slow file is assigned to groupings by an estimate per root cause, computed from the X-TRACE counts in its window (a test's run, or the whole file run for a file) and the measured unit costs. **Membership rule:** a test or file is a member of every grouping whose estimate for it is at least 100 ms; when no estimate reaches 100 ms, it is a member of the grouping with the largest estimate. A member of several groupings lists its share for each. Estimates come from isolated runs, so they are usually below the suite medians, which also include contention between the 18 parallel workers; the part of a median not covered by any share is not attributed to a single cause.

### G-01: Schema validation starts one external `schema-validate` Node process per validated document.

- **Root cause:** Schema validation starts one external `schema-validate` Node process per validated document.
- **Responsible code:** src/core/work-item-validation.ts: `validateDocument` (and `validateAgainstSchema`, which calls it) runs `execFile(validatorExecutable(), [--root, --schema, --document])` for every document: the work-item record and each task envelope and payload during `work-item validate`, and every single value checked by `validateAgainstSchema`. Nothing is batched or kept in process. The validator is resolved by `validatorExecutable` (on this machine `/home/michael/.local/bin/schema-validate`).
- **How the members reach it:** In process, through `validateWorkItem` (work-item and task validation) or `validateAgainstSchema` (report schema checks): tests/cli.test.ts, tests/data-command.test.ts, tests/work-item-dependencies.test.ts, tests/work-item-request-text.test.ts, tests/work-item-list-filter.test.ts, tests/test-strategy-schema-guidance.test.ts, tests/hook-precommit-test-case.test.ts, tests/test-case-correlation.test.ts, and tests/precommit-trace-enforcement.test.ts (whose stub CLI passes `work-item validate`; its validator processes come from `validateAgainstSchema` checks of hook reports). Through a spawned CLI: in tests/git-hooks.test.ts the pre-commit hook runs the real `work-item validate`, which starts the validator (all 27 validator processes of that file).
- **Evidence:**
  - Process trace (X-TRACE): 177 `schema-validate` processes in the whole suite; median wall time 81.0 ms per process. 150 were started directly by the test process and 27 by a spawned CLI.
  - Unit cost (X-UNIT, from inside a vitest worker, median of 20): one `schema-validate` run on a small document 85.0 ms, against 13.2 ms for a bare `node -e 0`.
- **Estimated attributable time:** 12495.0 ms over its 24 member tests and 14790.0 ms over its 10 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: schema-validate processes in the window x 85.0 ms, per member, summed.
- **Filed work item:** WI-0087 (creating commit `ac151c71dc8bfee59047ac8a021cf6ca4a75f055`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	6944.4	2295.0	27 schema-validate	G-02 994.5, G-03 336.6	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	1890.1	1105.0	13 schema-validate	-	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output
test	1840.1	1020.0	12 schema-validate	-	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-FIXTURE-STRATEGIES-IDENTICAL validates fixture strategies identically against the baseline and changed schema
test	1554.5	680.0	8 schema-validate	-	tests/cli.test.ts	discovery commands validates every object in a complete work item
test	1252.1	595.0	7 schema-validate	-	tests/cli.test.ts	discovery commands allows planned task lifecycle records with omitted results
test	1238.3	850.0	10 schema-validate	-	tests/cli.test.ts	discovery commands reports pending references in work-item validation without failing it
test	1227.0	595.0	7 schema-validate	-	tests/cli.test.ts	discovery commands allows blocked task lifecycle records with partial results
test	1151.0	595.0	7 schema-validate	-	tests/cli.test.ts	discovery commands allows active task lifecycle records with null results
test	1124.4	340.0	4 schema-validate	-	tests/work-item-dependencies.test.ts	work-item dependsOn validation validates the dependency fixture baseline without findings
test	1098.2	340.0	4 schema-validate	-	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-HEADING-REQUEST-TEXT validates request text that begins with Markdown headings
test	812.0	425.0	5 schema-validate	-	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-SCHEMA-REJECTIONS rejects malformed dependsOn declarations at the dependsOn location
test	805.4	510.0	6 schema-validate	-	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	794.0	425.0	5 schema-validate	-	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-JSON-CONTRACT keeps filtered JSON output conformant with cli-work-item-list/v1
test	789.9	255.0	3 schema-validate	-	tests/cli.test.ts	discovery commands validates one canonical task and reports structured reference metrics
test	784.5	510.0	6 schema-validate	-	tests/work-item-dependencies.test.ts	work-item dependsOn validation WI-0055-10000000_TC-OUTPUT-SCHEMA keeps validation reports conformant with sdlc-work-item-validation/v2
test	780.2	255.0	3 schema-validate	G-03 168.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	724.6	255.0	3 schema-validate	G-04 179.5	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	664.8	255.0	3 schema-validate	-	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-TASK-FIELDS-UNCHANGED keeps reporting references in task records, including a task path equal to request text
test	658.2	255.0	3 schema-validate	-	tests/hook-precommit-test-case.test.ts	sdlc hook precommit testCase emits reports that conform to the closed response schema, sorted deterministically
test	631.4	85.0	1 schema-validate	-	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-EXAMPLES-VALIDATE validates every example against the subschema that declares it
test	573.3	255.0	3 schema-validate	-	tests/cli.test.ts	discovery commands preserves independent processing, lifecycle, outcome, review, validation, and work-item statuses
test	554.9	85.0	1 schema-validate	-	tests/test-strategy-schema-guidance.test.ts	WI-0046 test-strategy v1 positive and negative guidance WI-0046-10000000_TC-MALFORMED-EXAMPLE-DETECTED detects malformed examples at the inline and $defs test-case sites
test	549.0	255.0	3 schema-validate	-	tests/cli.test.ts	discovery commands requires complete task results for milestone lifecycle statuses
test	502.2	255.0	3 schema-validate	-	tests/work-item-request-text.test.ts	work-item validation skips reference discovery in request text WI-0057-10000000_TC-REQUEST-FILE-IGNORED ignores work-item-request.md content during validation
file	21878.3	2295.0	27 schema-validate	G-02 8307.9, G-03 504.9	tests/git-hooks.test.ts	-
file	20595.8	255.0	3 schema-validate	G-02 5722.2, G-03 2748.9	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	4590.0	54 schema-validate	G-03 105.0, G-04 1629.8	tests/cli.test.ts	-
file	5501.7	2380.0	28 schema-validate	-	tests/work-item-dependencies.test.ts	-
file	4967.7	1190.0	14 schema-validate	G-03 122.0, G-04 272.8	tests/data-command.test.ts	-
file	4734.9	1955.0	23 schema-validate	-	tests/work-item-request-text.test.ts	-
file	3849.9	170.0	2 schema-validate	G-03 117.0	tests/test-case-correlation.test.ts	-
file	3833.5	255.0	3 schema-validate	G-03 119.0, G-04 107.4	tests/hook-precommit-test-case.test.ts	-
file	3722.9	1275.0	15 schema-validate	-	tests/test-strategy-schema-guidance.test.ts	-
file	3123.6	425.0	5 schema-validate	G-03 119.0, G-04 154.9	tests/work-item-list-filter.test.ts	-
```

### G-02: Every Git hook event in a repository with the sdlc hooks installed starts a Node process, including the 25 hooks whose handler does nothing.

- **Root cause:** Every Git hook event in a repository with the sdlc hooks installed starts a Node process, including the 25 hooks whose handler does nothing.
- **Responsible code:** scripts/install.mjs: `installHooks` writes, through `managedBlock`, a wrapper for every name in `ALL_GIT_HOOKS` (scripts/git_hooks.mjs, 28 names) that always runs `node scripts/git_hooks.mjs dispatch <hook>`. In scripts/git_hooks.mjs, 25 handlers return 0 without doing anything (for example `referenceTransaction`, `postIndexChange`, `prepareCommitMsg`, `commitMsg`, `postCommit`, `postCheckout`); only `preCommit`, `prePush`, and `postMerge` do work. Besides pre-commit, a `git commit` in a hooked repository fires reference-transaction, post-index-change, prepare-commit-msg, commit-msg, and post-commit.
- **How the members reach it:** Members install the hooks with `scripts/install.mjs --hooks` into temporary repositories and then commit, switch, or update refs there (tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts, tests/foreign-repository-hooks.test.ts).
- **Evidence:**
  - Process trace (X-TRACE): 1378 dispatcher processes in the suite, 1251 of them for hooks with an empty handler (reference-transaction 626, post-index-change 309, prepare-commit-msg 92, post-commit 92, commit-msg 73, post-checkout 21, 19 other hooks 2 each); median wall time 13 ms each; none of them started a child process.
  - Unit cost (X-UNIT, inside a vitest worker, median of 30): one no-op dispatch (`node scripts/git_hooks.mjs dispatch reference-transaction prepared`) 15.3 ms.
  - Timed experiment E3 (temporary clone, scripts/install.mjs changed so that the managed block of the 25 no-op hooks is `:` instead of the node call; each file run 3 times in both clones; sums of per-test medians over the tests that passed in both): tests/planning-branch-commits.test.ts 4486 -> 901 ms (6 tests), tests/git-hooks.test.ts 18194 -> 9156 ms (21 tests), tests/precommit-trace-enforcement.test.ts 15393 -> 10016 ms (20 tests), tests/foreign-repository-hooks.test.ts 2110 -> 1062 ms (6 tests). Three wrapper-content tests failed in the experiment clone because they assert the uniform wrapper (see the filed request).
- **Estimated attributable time:** 17380.8 ms over its 37 member tests and 19140.3 ms over its 4 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: no-op dispatcher processes in the window x 15.3 ms, per member, summed.
- **Filed work item:** WI-0088 (creating commit `a48f9c729c30344b261408737067b5be24b868cb`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	6944.4	994.5	65 no-op hook processes	G-01 2295.0, G-03 336.6	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2351.9	1346.4	88 no-op hook processes	-	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches blocks any staged path outside the work item's own directory, and names it
test	2221.8	765.0	50 no-op hook processes	G-03 280.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	612.0	40 no-op hook processes	G-03 168.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	1040.4	68 no-op hook processes	G-03 168.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	198.9	13 no-op hook processes	G-03 336.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	765.0	50 no-op hook processes	G-03 280.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	856.8	56 no-op hook processes	G-03 112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1353.2	535.5	35 no-op hook processes	-	tests/git-hooks.test.ts	unified Git hook dispatcher executes every actual installed hook wrapper and forwards the wrapper boundary
test	1338.0	382.5	25 no-op hook processes	-	tests/git-hooks.test.ts	unified Git hook dispatcher routes supported hooks and rejects unknown hook names
test	1327.3	321.3	21 no-op hook processes	G-03 280.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1246.2	734.4	48 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY commits a brand-new request-only work-item directory
test	1217.8	856.8	56 no-op hook processes	-	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches still keeps task-record revisions off other branches
test	1135.0	153.0	10 no-op hook processes	-	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-VALID-MARKER-COMMIT commits a marker for a defined test case
test	1099.6	459.0	30 no-op hook processes	G-03 168.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	1069.4	336.6	22 no-op hook processes	-	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA checks consumer package, work-item, and tag data in pre-push
test	1049.2	459.0	30 no-op hook processes	-	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches allows new and revised records inside the work item's own directory
test	1008.8	474.3	31 no-op hook processes	-	tests/git-hooks.test.ts	unified Git hook dispatcher skips unrelated commits and validates each staged work item once
test	970.5	321.3	21 no-op hook processes	-	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI validates staged consumer work items with the CLI beside the dispatcher
test	970.1	428.4	28 no-op hook processes	G-03 112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	936.8	168.3	11 no-op hook processes	-	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC runs pass-through hooks and a normal commit in the consumer repository
test	814.8	183.6	12 no-op hook processes	G-03 112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	798.6	443.7	29 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT commits an edit to a request-only work item through the installed hooks and the real CLI
test	790.3	198.9	13 no-op hook processes	G-03 112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	739.2	474.3	31 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED keeps validating a work item that has work-item.json
test	714.5	397.8	26 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-HEADING-REJECTIONS blocks request-only commits whose request lacks a level-one heading
test	701.0	183.6	12 no-op hook processes	G-03 112.2	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	675.6	153.0	10 no-op hook processes	-	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration
test	673.5	474.3	31 no-op hook processes	-	tests/planning-branch-commits.test.ts	branch policy for <ID>-planning accepts the work item's planning branch as a planning context and no other work item's
test	659.3	459.0	30 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-INDEX-CLASSIFICATION classifies from the index and ignores an uncommitted work-item.json draft
test	649.5	474.3	31 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED blocks a staged deletion of work-item.json while the request remains
test	645.3	443.7	29 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-VALIDATION-SKIPPED skips validation for a request-only work item even when validation would fail
test	566.5	153.0	10 no-op hook processes	-	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content
test	559.5	306.0	20 no-op hook processes	-	tests/git-hooks.test.ts	unified Git hook dispatcher runs preserved unmanaged hook content before a valid work-item commit
test	530.5	153.0	10 no-op hook processes	-	tests/git-hooks.test.ts	unified Git hook dispatcher installs executable uniform wrappers idempotently and preserves existing content
test	526.7	336.6	22 no-op hook processes	-	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-MIXED-COMMIT validates only the qualified work item in a mixed commit
test	521.1	336.6	22 no-op hook processes	-	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches checks both sides of a rename
file	21878.3	8307.9	543 no-op hook processes	G-01 2295.0, G-03 504.9	tests/git-hooks.test.ts	-
file	20595.8	5722.2	374 no-op hook processes	G-01 255.0, G-03 2748.9	tests/precommit-trace-enforcement.test.ts	-
file	6263.9	3779.1	247 no-op hook processes	-	tests/planning-branch-commits.test.ts	-
file	5392.5	1331.1	87 no-op hook processes	-	tests/foreign-repository-hooks.test.ts	-
```

### G-03: Every sdlc CLI start loads the whole CLI module graph, whatever command runs.

- **Root cause:** Every sdlc CLI start loads the whole CLI module graph, whatever command runs.
- **Responsible code:** src/cli/main.ts statically imports the CLI dependency graph (yargs and the core modules), and src/cli/command-discovery.ts `discoverCommands` imports all 22 `*.command` modules on every start before the command is parsed. A spawned CLI process (the pre-commit hook runs `work-item validate` and `hook precommit testCase` through scripts/git_hooks.mjs `preCommit`) pays this on every hook run; an in-process test pays it on the first `main()` call in each test file, where vitest transforms each module on first import.
- **How the members reach it:** Spawned: the pre-commit hook started by `git commit` in tests/precommit-trace-enforcement.test.ts and tests/git-hooks.test.ts. In process: the first `main()` call of tests/work-item-list-filter.test.ts, tests/data-command.test.ts, tests/test-case-correlation.test.ts, tests/work-item-new.test.ts, tests/hook-precommit-test-case.test.ts, and tests/cli.test.ts.
- **Evidence:**
  - Startup split (X-CLI-STARTUP, median of 20 spawns each): bare `node -e 0` 13.3 ms; importing dist/cli/main.js only 48.8 ms; importing main.js and all 22 command modules 62.2 ms; `node bin/cli.js --version` 67.6 ms. The static import graph of main.js is about 35 ms and the command modules about 13 ms.
  - Unit cost (X-UNIT, inside a vitest worker, median of 20): `node bin/cli.js --version` 69.3 ms against 13.2 ms for bare Node, so 56.1 ms per CLI process.
  - In-process experiment E2 (temporary clone, `discoverCommands` instrumented to log its duration): the first call in each test file took 119 ms (work-item-list-filter), 122 ms (data-command), 117 ms (test-case-correlation), 163 ms (work-item-new), 119 ms (hook-precommit-test-case), and 105 ms (cli); the median of all later calls is 1 to 2 ms.
- **Estimated attributable time:** 3382.1 ms over its 19 member tests and 3998.8 ms over its 8 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: spawned CLI processes whose own time is at least 50 ms x 56.1 ms, plus the measured first in-process discovery of the file (E2) for the test that makes the first call, per member, summed.
- **Filed work item:** WI-0089 (creating commit `e84a8fe4fe7fdcc39f89305fbe949ebc01a36617`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	6944.4	336.6	6 CLI processes	G-01 2295.0, G-02 994.5	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2221.8	280.5	5 CLI processes	G-02 765.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	168.3	3 CLI processes	G-02 612.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	168.3	3 CLI processes	G-02 1040.4	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	336.6	6 CLI processes	G-02 198.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	280.5	5 CLI processes	G-02 765.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	112.2	2 CLI processes	G-02 856.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1327.3	280.5	5 CLI processes	G-02 321.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1099.6	168.3	3 CLI processes	G-02 459.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	970.1	112.2	2 CLI processes	G-02 428.4	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	949.2	163.0	0 CLI processes, first discovery 163 ms	G-07 158.0	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	814.8	112.2	2 CLI processes	G-02 183.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	795.4	117.0	0 CLI processes, first discovery 117 ms	-	tests/test-case-correlation.test.ts	sdlc hook precommit testCase correlation accepts markers that each name one defined test case
test	790.3	112.2	2 CLI processes	G-02 198.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	780.2	168.3	3 CLI processes	G-01 255.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-RESPONSE-SCHEMA-V3 emits reports that conform to the closed v3 schema
test	701.0	112.2	2 CLI processes	G-02 183.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	692.2	119.0	0 CLI processes, first discovery 119 ms	-	tests/work-item-list-filter.test.ts	work-item list filtering, sorting, and limiting WI-0042-10000000_TC-LIMIT-BOUNDARIES caps results at --limit including boundary values
test	524.6	122.0	0 CLI processes, first discovery 122 ms	-	tests/data-command.test.ts	work-item and task data commands WI-0045-10000000_TC-WORK-ITEM-SUCCESS selects nested work-item data by exact path
test	501.9	112.2	2 CLI processes	-	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TOUCHED-LINES-CHECKED still checks marker lines added to a file with legacy gaps
file	21878.3	504.9	9 CLI processes	G-01 2295.0, G-02 8307.9	tests/git-hooks.test.ts	-
file	20595.8	2748.9	49 CLI processes	G-01 255.0, G-02 5722.2	tests/precommit-trace-enforcement.test.ts	-
file	17237.7	105.0	0 CLI processes, first discovery 105 ms	G-01 4590.0, G-04 1629.8	tests/cli.test.ts	-
file	4967.7	122.0	0 CLI processes, first discovery 122 ms	G-01 1190.0, G-04 272.8	tests/data-command.test.ts	-
file	3849.9	117.0	0 CLI processes, first discovery 117 ms	G-01 170.0	tests/test-case-correlation.test.ts	-
file	3833.5	119.0	0 CLI processes, first discovery 119 ms	G-01 255.0, G-04 107.4	tests/hook-precommit-test-case.test.ts	-
file	3446.3	163.0	0 CLI processes, first discovery 163 ms	G-07 1210.0	tests/work-item-new.test.ts	-
file	3123.6	119.0	0 CLI processes, first discovery 119 ms	G-01 425.0, G-04 154.9	tests/work-item-list-filter.test.ts	-
```

### G-04: Every CLI reference and stat call resolves the repository root and its origin URL with new git processes, with no cache.

- **Root cause:** Every CLI reference and stat call resolves the repository root and its origin URL with new git processes, with no cache.
- **Responsible code:** src/core/repository-root.ts `resolveRepositoryRoot` runs `git rev-parse --show-toplevel` and `git rev-parse --absolute-git-dir`, and src/core/global-reference.ts `repositoryIdentifier` runs `git config --get remote.origin.url`, on every call. Each in-process `ref validate` or `ref resolve` runs all three again for the same repository.
- **How the members reach it:** Members call `main(['ref', ...])` or the reference and stat resolvers in process in a loop over examples or identifiers: tests/cli.test.ts (both functions), tests/live-work-items-guard.test.ts WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET (only `repositoryIdentifier`: 100 `config --get remote.origin.url` calls), and in smaller numbers tests/data-command.test.ts, tests/work-item-list-filter.test.ts, and tests/hook-precommit-test-case.test.ts.
- **Evidence:**
  - Process trace (X-TRACE): 178 of the 183 git processes of `validates every root example from every marked reference schema` are these three lookups (60 `rev-parse --show-toplevel`, 60 `rev-parse --absolute-git-dir`, 58 `config --get remote.origin.url`).
  - Timed experiment E1 (temporary clone in which both functions memoise their result per path; each test run 3 times in both clones, medians): `resolves every canonical task-owned identifier prefix directly` 529 -> 391 ms, `validates every root example from every marked reference schema` 586 -> 288 ms, `validates every example from every schema-registered reference type dynamically` 629 -> 297 ms. 768 ms saved for 437 removed git processes: 1.76 ms per lookup.
- **Estimated attributable time:** 1140.5 ms over its 5 member tests and 2164.8 ms over its 4 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: identity lookups (the three commands, issued from the test process) in the window x 1.76 ms, per member, summed.
- **Filed work item:** WI-0090 (creating commit `9e72997a52ae0fd07c0789bf238cd147a609839d`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	1433.2	313.3	178 identity lookups	-	tests/cli.test.ts	CLI interface validates every root example from every marked reference schema
test	1083.2	313.3	178 identity lookups	-	tests/cli.test.ts	CLI interface validates every example from every schema-registered reference type dynamically
test	825.8	158.4	90 identity lookups	-	tests/cli.test.ts	CLI interface resolves every canonical task-owned identifier prefix directly
test	724.6	179.5	102 identity lookups	G-01 255.0	tests/cli.test.ts	discovery commands exercises every marked reference schema example through complete work-item validation
test	639.9	176.0	100 identity lookups	-	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-SCHEMA-EXAMPLE-SET resolves exactly the fixture-defined schema examples and detects a removed target
file	17237.7	1629.8	926 identity lookups	G-01 4590.0, G-03 105.0	tests/cli.test.ts	-
file	4967.7	272.8	155 identity lookups	G-01 1190.0, G-03 122.0	tests/data-command.test.ts	-
file	3833.5	107.4	61 identity lookups	G-01 255.0, G-03 119.0	tests/hook-precommit-test-case.test.ts	-
file	3123.6	154.9	88 identity lookups	G-01 425.0, G-03 119.0	tests/work-item-list-filter.test.ts	-
```

### G-05: Dispatch classification starts a separate synchronous git process for every lookup, and every orchestrator state command classifies the whole repository again.

- **Root cause:** Dispatch classification starts a separate synchronous git process for every lookup, and every orchestrator state command classifies the whole repository again.
- **Responsible code:** .claude/scripts/sdlc-dispatch-preview.mjs `classifyRepository` reads every work-item record, task list, and branch history with its own `git show`, `git ls-tree`, `git log`, and `git rev-list` process through .claude/scripts/sdlc-orchestrator-lib.mjs `git` (execFileSync), and `commonDirectory` in the same library runs `git rev-parse --git-common-dir` again for every state, claim, and lock read. .claude/scripts/sdlc-orchestrator-state.mjs calls `classifyRepository` in each invocation.
- **How the members reach it:** tests/claude-entry-dispatch.test.ts calls `classifyRepository` in process (`classify`) and runs the state script as a child process (`state`).
- **Evidence:**
  - Process trace (X-TRACE) of tests/claude-entry-dispatch.test.ts: 2688 classification git processes (1335 from in-process classification, 1353 started by 23 state-script processes, on average 59 and up to 111 per state invocation); 548 of them are `rev-parse --git-common-dir`.
  - Unit costs (X-UNIT, X-FIXTURE): one git process 1.33 to 1.4 ms from a vitest worker; one Node start 13.2 ms.
- **Estimated attributable time:** 3522.6 ms over its 7 member tests and 4066.8 ms over its 1 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: state-script processes x 13.2 ms + classification git processes (in-process, excluding the fixture commits, and children of the state script) x 1.4 ms, per member, summed.
- **Filed work item:** WI-0091 (creating commit `004fed9ac1c7b1728aa0abe295a58ec11495ff62`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	1986.8	1106.8	6 state processes, 734 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing
test	1404.8	512.2	2 state processes, 347 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests records every requested path, then lists the item for the scope-request reviewer with those paths
test	1262.8	247.8	0 state processes, 177 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds
test	1137.5	604.2	6 state processes, 375 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user
test	810.5	403.0	2 state processes, 269 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests during rework returns an approved rework item to an implementer when the task was set back to active
test	738.0	357.6	1 state processes, 246 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a rebase sends a rebased, completed work item back to review until a review commit lands on the rebased tip
test	621.8	291.0	2 state processes, 189 git	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a branch is rewritten again keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review
file	10261.2	4066.8	23 state processes, 2688 git	-	tests/claude-entry-dispatch.test.ts	-
```

### G-06: The agent-guard tests start one guard Node process per checked command, and each process resolves the repository with four git processes.

- **Root cause:** The agent-guard tests start one guard Node process per checked command, and each process resolves the repository with four git processes.
- **Responsible code:** tests/agent-definitions.test.ts `runGuard` (and the shell-driven symlink case) runs `node .claude/hooks/sdlc-agent-guard.mjs <role>` once per (role, command) case; in .claude/hooks/sdlc-agent-guard.mjs, `repository()` runs `git rev-parse --show-toplevel`, `--git-dir`, `--git-common-dir`, and `git symbolic-ref` for each invocation.
- **How the members reach it:** The members are the guard tests of tests/agent-definitions.test.ts.
- **Evidence:**
  - Process trace (X-TRACE) of tests/agent-definitions.test.ts: 138 guard processes with 551 git children (35 guard processes in `blocks pushing, hook bypass, stash, and tag creation for every role`).
  - Unit costs (X-UNIT, X-FIXTURE): one Node start 13.2 ms; one git process 1.4 ms.
- **Estimated attributable time:** 1784.4 ms over its 4 member tests and 2593.0 ms over its 1 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: guard processes x 13.2 ms + their git children x 1.4 ms, per member, summed.
- **Filed work item:** WI-0092 (creating commit `4ddb65528498242000e4576096acbaa987899a72`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	1740.5	618.8	35 guard processes, 112 git	-	tests/agent-definitions.test.ts	sdlc agent guard blocks pushing, hook bypass, stash, and tag creation for every role
test	924.6	513.2	27 guard processes, 112 git	-	tests/agent-definitions.test.ts	sdlc agent guard lets agents rebase their own branch onto master, but never with the stash, -i, or --exec
test	729.1	288.0	18 guard processes, 36 git	-	tests/agent-definitions.test.ts	sdlc agent guard runs through a symlinked ~/.claude/agents directory using each definition's exact hook command
test	727.7	364.4	17 guard processes, 100 git	-	tests/agent-definitions.test.ts	sdlc agent guard limits the scope-request reviewer to committing its work item's task records on the context branch
file	6720.8	2593.0	138 guard processes, 551 git	-	tests/agent-definitions.test.ts	-
```

### G-07: simple-git waits an extra 50 ms after every git command that writes nothing to stdout or stderr.

- **Root cause:** simple-git waits an extra 50 ms after every git command that writes nothing to stdout or stderr.
- **Responsible code:** src/git/git.ts: the `Git` class runs its commands through simple-git (`simpleGit(repositoryPath)` in the constructor default and `clientFactory` for the isolated index in `commitToBranch`) with the default completion plugin. In node_modules/simple-git (dist/index.cjs, completion plugin with `onExit = 50`) a command that emitted no stdout or stderr data is followed by `await delay(50)` before its promise resolves. `commitToBranch` runs several silent commands (`read-tree`, `add`, `update-ref`, and `add` on the checked-out branch).
- **How the members reach it:** Members call `Git.commitToBranch` directly (tests/git.test.ts) or through `work-item new` (src/core/work-item-new.ts `createWorkItemNew`; tests/work-item-new.test.ts and tests/cli-parse-failure.test.ts).
- **Evidence:**
  - Process trace (X-TRACE): idle gaps of 45 to 70 ms that directly follow a simple-git command: 32 in tests/git.test.ts (1678 ms), 23 in tests/work-item-new.test.ts (1210 ms), 4 in tests/cli-parse-failure.test.ts (217 ms). In the timeline below, every other gap between processes is 1 to 5 ms.
  - Timeline of `commits with the identity defined only in the global Git configuration`: 27 git processes of 0.8 to 2.4 ms each, and 7 gaps of 52 to 54 ms after `read-tree`, `add`, and `update-ref` (367 ms of the 445 ms isolated run).
- **Estimated attributable time:** 742.0 ms over its 3 member tests and 3105.0 ms over its 3 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: sum of the measured 45 to 70 ms gaps after simple-git commands in the window, per member, summed.
- **Filed work item:** WI-0093 (creating commit `f59f50a6a1019f6d263f4900c17dfa72966a971b`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	949.2	158.0	3 waits	G-03 163.0	tests/work-item-new.test.ts	work-item new creates a titled inline request from the master allocation while preserving the active worktree
test	761.7	217.0	4 waits	-	tests/cli-parse-failure.test.ts	mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token
test	501.3	367.0	7 waits	-	tests/git.test.ts	standalone Git library commits with the identity defined only in the global Git configuration
file	4312.1	217.0	4 waits	-	tests/cli-parse-failure.test.ts	-
file	3446.3	1210.0	23 waits	G-03 163.0	tests/work-item-new.test.ts	-
file	3121.3	1678.0	32 waits	-	tests/git.test.ts	-
```

### G-08: One guard test starts complete child `vitest run` processes.

- **Root cause:** One guard test starts complete child `vitest run` processes.
- **Responsible code:** tests/live-work-items-guard.test.ts, test WI-0056-10000000_TC-GUARD-FAILS-SUITE, runs one child `node node_modules/vitest/vitest.mjs run ...` process per scratch test file (four, concurrently); each child loads vitest, the repository configuration, and the setup file before running one small file.
- **How the members reach it:** The member is that test itself.
- **Evidence:**
  - Process trace (X-TRACE): the test started 4 child vitest processes; their wall times cover 748 ms of the 762 ms isolated run (they run concurrently).
- **Estimated attributable time:** 748.3 ms over its 1 member tests and 0.0 ms over its 0 member files (a file's estimate covers all of its tests, slow or not, so the two sums overlap). Derivation: union of the child vitest processes' wall times in the window, per member, summed.
- **Filed work item:** WI-0094 (creating commit `bc45227f8290b709abe3ae6ad8d67ceecb851fa6`)

Members (kind, median ms, estimate for this grouping in ms, counts in the window, shares in other groupings, file, full test name):

```text
test	1086.5	748.3	748 ms nested vitest	-	tests/live-work-items-guard.test.ts	live work-item data guard WI-0056-10000000_TC-GUARD-FAILS-SUITE fails a child vitest run for every way a test can read the live work items
```

No two groupings state the same root cause: G-01 is the schema validator process, G-02 the hook wrapper processes, G-03 the CLI module graph, G-04 the identity git lookups of the CLI, G-05 the git lookups of the dispatch classification scripts, G-06 the per-case guard processes, G-07 the simple-git completion delay, and G-08 the nested vitest runs. G-01 and G-03 can occur in the same test, for example when the pre-commit hook starts the CLI, which then starts the validator; the shares count each process once, under the cause that names it.

## Filed work items

```text
grouping	work item	creating commit	title
G-01	WI-0087	ac151c71dc8bfee59047ac8a021cf6ca4a75f055	Validate schemas without one schema-validate process per document
G-02	WI-0088	a48f9c729c30344b261408737067b5be24b868cb	Stop starting Node for Git hook events that have no handler
G-03	WI-0089	e84a8fe4fe7fdcc39f89305fbe949ebc01a36617	Load only the needed modules when the sdlc CLI starts
G-04	WI-0090	9e72997a52ae0fd07c0789bf238cd147a609839d	Cache repository identity lookups instead of running git on every CLI call
G-05	WI-0091	004fed9ac1c7b1728aa0abe295a58ec11495ff62	Read dispatch classification data with fewer git processes
G-06	WI-0092	4ddb65528498242000e4576096acbaa987899a72	Check agent-guard cases without one guard process per case
G-07	WI-0093	f59f50a6a1019f6d263f4900c17dfa72966a971b	Remove the 50 ms simple-git completion wait after silent git commands
G-08	WI-0094	bc45227f8290b709abe3ae6ad8d67ceecb851fa6	Prove the live work-item guard without nested vitest runs per case
```

No grouping was covered by an existing non-complete work item (see the Filing record), so each grouping got its own request.

## Filing record

- Main-checkout lock held from before the pre-filing tip until after the post-filing tip (`STATE lock --name main-checkout --owner sdlc-implementer --work-item WI-0062`).
- Master tip immediately before the first filing: `564652ae49c97b083614d8ebcd3cd4b6f3c83f59`
- Master tip immediately after the last filing: `bc45227f8290b709abe3ae6ad8d67ceecb851fa6`
- Pre-filing list: `cd /home/michael/src/github/sdlc && node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item list --json`, run in the main checkout on master at the pre-filing tip. Highest identifier: WI-0086. Identifier and status of every entry:

```text
WI-0001	implemented
WI-0002	implemented
WI-0003	implemented
WI-0004	implemented
WI-0005	implemented
WI-0006	implemented
WI-0007	implemented
WI-0008	implemented
WI-0009	implemented
WI-0010	implemented
WI-0011	implemented
WI-0012	implemented
WI-0013	complete
WI-0014	implemented
WI-0015	implemented
WI-0016	implemented
WI-0017	implemented
WI-0018	implemented
WI-0019	implemented
WI-0020	implemented
WI-0021	implemented
WI-0022	implemented
WI-0023	implemented
WI-0024	complete
WI-0025	implemented
WI-0026	complete
WI-0027	complete
WI-0028	complete
WI-0029	complete
WI-0030	complete
WI-0031	complete
WI-0032	complete
WI-0033	complete
WI-0034	complete
WI-0035	complete
WI-0036	complete
WI-0037	complete
WI-0038	complete
WI-0039	complete
WI-0040	complete
WI-0041	complete
WI-0042	complete
WI-0043	complete
WI-0044	planned
WI-0045	complete
WI-0046	complete
WI-0047	complete
WI-0048	complete
WI-0049	complete
WI-0050	planned
WI-0051	planned
WI-0052	complete
WI-0053	complete
WI-0054	complete
WI-0055	complete
WI-0056	complete
WI-0057	complete
WI-0058	complete
WI-0059	complete
WI-0060	planned
WI-0061	planned
WI-0062	planned
WI-0063	planned
WI-0064	written
WI-0065	written
WI-0066	written
WI-0067	written
WI-0068	written
WI-0069	written
WI-0070	written
WI-0071	written
WI-0072	written
WI-0073	written
WI-0074	complete
WI-0075	written
WI-0076	written
WI-0077	written
WI-0078	written
WI-0079	written
WI-0080	written
WI-0081	written
WI-0082	written
WI-0083	written
WI-0084	written
WI-0085	written
WI-0086	written
```

Coverage check: the request of every non-complete item at the pre-filing tip (`git show <pre-filing tip>:.docs/work-items/<id>/work-item-request.md`; WI-0001 to WI-0025 have no request file, so the request text in their work-item.json was searched instead) was searched for the responsible files and functions of every grouping (schema-validate, validateDocument, git_hooks, install.mjs, ALL_GIT_HOOKS, discoverCommands, command-discovery, repository-root, repositoryIdentifier, global-reference, classifyRepository, dispatch-preview, orchestrator-lib, sdlc-agent-guard, simple-git, commitToBranch, live-work-items-guard) and for slow, performance, faster, speed, and spawn. Every hit was read in full, and so were the requests of WI-0060 and WI-0080:

- WI-0068 (matched the test fixtures' git invocations (spawn)): Does not cover any grouping: it isolates test Git processes from the user's global and system configuration (machine dependence), not their number or cost.
- WI-0070 (matched .claude/scripts/sdlc-dispatch-preview.mjs): Does not cover G-05: it moves the dispatch classification into `sdlc work-item dispatch` with the same behavior and says nothing about the number of git processes per lookup.
- WI-0071 (matched schema-validate): Does not cover G-01: it fixes the schema-validate repository gate failing on the schemas directory, not the per-document validator process in `validateDocument`.
- WI-0075 (matched schema-validate): Does not cover G-01: it makes the schemas directory pass schema-validate, not how validation runs the validator.
- WI-0022 (matched git_hooks (request text in work-item.json: ./scripts/install_sdlc_validate_git_hooks.mjs)): Does not cover G-02: the implemented item added the pre-commit validation hook; its request does not address hook processes started for events without a handler.
- WI-0079 (matched scripts/git_hooks.mjs): Does not cover G-02: it changes the remediation text of the work-item.json deletion block, not which hooks start a Node process.
- WI-0080 (matched tests/git-hooks.test.ts temporary repositories): Does not cover G-02: it removes temporary repositories left by the hook tests, not the time the hooks take.
- WI-0084 (matched tests/command-discovery.test.ts): Does not cover G-03: it resolves trace-marker conflicts on the pinned command-list test, not CLI startup loading.
- WI-0086 (matched classifyRepository): Does not cover G-05: it changes which work items the classification holds back from integration, not how many git processes it starts.
- WI-0060 (matched CLI help system (by reading)): Does not cover G-03: it moves the help system to nodejs-common and forbids other behavior changes; it does not address module loading at startup.

Filings, in order:

```text
grouping	work item	creating commit	command	overlaps	checks
G-01	WI-0087	ac151c71dc8bfee59047ac8a021cf6ca4a75f055	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Validate schemas without one schema-validate process per document" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-01.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at 564652ae49c97b083614d8ebcd3cd4b6f3c83f59	subject, name-status, body, and parent verified
G-02	WI-0088	a48f9c729c30344b261408737067b5be24b868cb	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Stop starting Node for Git hook events that have no handler" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-02.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at ac151c71dc8bfee59047ac8a021cf6ca4a75f055	subject, name-status, body, and parent verified
G-03	WI-0089	e84a8fe4fe7fdcc39f89305fbe949ebc01a36617	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Load only the needed modules when the sdlc CLI starts" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-03.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at a48f9c729c30344b261408737067b5be24b868cb	subject, name-status, body, and parent verified
G-04	WI-0090	9e72997a52ae0fd07c0789bf238cd147a609839d	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Cache repository identity lookups instead of running git on every CLI call" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-04.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at e84a8fe4fe7fdcc39f89305fbe949ebc01a36617	subject, name-status, body, and parent verified
G-05	WI-0091	004fed9ac1c7b1728aa0abe295a58ec11495ff62	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Read dispatch classification data with fewer git processes" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-05.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at 9e72997a52ae0fd07c0789bf238cd147a609839d	subject, name-status, body, and parent verified
G-06	WI-0092	4ddb65528498242000e4576096acbaa987899a72	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Check agent-guard cases without one guard process per case" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-06.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at 004fed9ac1c7b1728aa0abe295a58ec11495ff62	subject, name-status, body, and parent verified
G-07	WI-0093	f59f50a6a1019f6d263f4900c17dfa72966a971b	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Remove the 50 ms simple-git completion wait after silent git commands" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-07.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at 4ddb65528498242000e4576096acbaa987899a72	subject, name-status, body, and parent verified
G-08	WI-0094	bc45227f8290b709abe3ae6ad8d67ceecb851fa6	node /home/michael/src/github/sdlc-WI-0062-test-suite-performance-review/bin/cli.js work-item new --title "Prove the live work-item guard without nested vitest runs per case" --request /tmp/claude-1000/-home-michael-src-github-sdlc/9b0af92b-a6d8-4b9d-a394-e1cb73ab2a79/scratchpad/wi-0062/requests-final/G-08.md --repository-root /home/michael/src/github/sdlc --json	ownedPaths overlaps computed at f59f50a6a1019f6d263f4900c17dfa72966a971b	subject, name-status, body, and parent verified
```

`git log --format='%H %s' --name-status 564652ae49c97b083614d8ebcd3cd4b6f3c83f59..bc45227f8290b709abe3ae6ad8d67ceecb851fa6`:

```text
bc45227f8290b709abe3ae6ad8d67ceecb851fa6 WI-0094: request: Prove the live work-item guard without nested vitest runs per case

A	.docs/work-items/WI-0094/work-item-request.md
f59f50a6a1019f6d263f4900c17dfa72966a971b WI-0093: request: Remove the 50 ms simple-git completion wait after silent git commands

A	.docs/work-items/WI-0093/work-item-request.md
4ddb65528498242000e4576096acbaa987899a72 WI-0092: request: Check agent-guard cases without one guard process per case

A	.docs/work-items/WI-0092/work-item-request.md
004fed9ac1c7b1728aa0abe295a58ec11495ff62 WI-0091: request: Read dispatch classification data with fewer git processes

A	.docs/work-items/WI-0091/work-item-request.md
9e72997a52ae0fd07c0789bf238cd147a609839d WI-0090: request: Cache repository identity lookups instead of running git on every CLI call

A	.docs/work-items/WI-0090/work-item-request.md
e84a8fe4fe7fdcc39f89305fbe949ebc01a36617 WI-0089: request: Load only the needed modules when the sdlc CLI starts

A	.docs/work-items/WI-0089/work-item-request.md
a48f9c729c30344b261408737067b5be24b868cb WI-0088: request: Stop starting Node for Git hook events that have no handler

A	.docs/work-items/WI-0088/work-item-request.md
ac151c71dc8bfee59047ac8a021cf6ca4a75f055 WI-0087: request: Validate schemas without one schema-validate process per document

A	.docs/work-items/WI-0087/work-item-request.md
```

Every commit in the range is one of the WI-0062 filings above; no other actor committed to master during the filing.


## Limitations

- All timings come from one machine (WSL2 on arm64 with 18 logical CPUs) and do not establish performance on other machines or in CI. Other agents used the machine throughout; runs that overlapped another vitest process are excluded, but other load (git, builds) is visible only in the recorded load averages.
- A process that starts and ends between two samples of the process table is not seen by the overlap check.
- The groupings estimate time from isolated, traced runs and measured unit costs; they do not prove that a fix removes that time from the suite medians. The filed work items verify their own fixes against the baseline medians.
- Several slow files are only partly explained by the groupings: tests/cli-parse-failure.test.ts, tests/test-case-correlation.test.ts, and tests/hook-precommit-test-case.test.ts (under 15%). Their remaining time is spread over many short git processes (341, 477, and 387 per file at about 1.3 ms each in isolation: fixture repositories and index reads by the code under test) and over contention with the parallel workers; no single further root cause accounts for it.
- The retained run reports, timing files, measurement log, and diagnostic data live in the session scratch directory below the system temporary directory, which a reboot or cleanup can remove. test-timings.json keeps their digests and every per-run value.
