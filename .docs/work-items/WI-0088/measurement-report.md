# WI-0088 measurement report

This report verifies the WI-0088 fix (the installed wrappers of the 25 Git hooks whose handler does nothing no longer start the dispatcher) against the baseline medians and the process count of the WI-0062 request, with the request's measurement procedure. Every duration is in milliseconds.

## What was measured

- Tree: branch `WI-0088-noop-hook-wrappers` at `7c1d7049cb6955085f28b82aadf958fea8ef1fc6` (the start commit, whose source equals master at that time) with the WI-0088 changes uncommitted in the worktree. The measured files had these sha256 digests: scripts/install.mjs `ad48a3d8fa58086af5982ba0539d2d62260c2eba8a87a910047ec116a0143f89`, scripts/git_hooks.mjs `03ff852044007e51facd5dda00d2841568ca67ef5b3f8a5ed15482034c8cb3a4`, tests/git-hooks.test.ts `670b10733bba3e1578c8f8fdba8c11d4b02e9250023be59b81ecda0567701b29`, tests/foreign-repository-hooks.test.ts `40d2b9a7239ebee806482cb86d1be410499336ef094bb8b8b1db783f08578933`. The first three are identical in the committed implementation. After the measurement, tests/foreign-repository-hooks.test.ts gained one assertion in WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE (each no-op hook's snapshot holds exactly one managed block); no production file changed, so the suite was not measured again.
- Node.js v24.21.0; vitest 2.1.9 (node_modules/vitest/package.json); Linux 6.18.33.2-microsoft-standard-WSL2 aarch64; 18 logical CPUs. This is the same machine configuration WI-0062 recorded (WSL2, arm64, 18 CPUs, Node.js v24.21.0, vitest 2.1.9).
- The baseline is the request's: medians at `b59eac93104cd4e800e94a04074a919aabd0c4d6`. The suite has grown since then (WI-0062 measured 24 files and 421 tests; this tree has 30 files and 509 tests), and some member files gained tests (tests/git-hooks.test.ts gained the three WI-0088 tests and others; WI-0061 and WI-0069 changed member files), so per-file totals are not directly comparable and are reported, not gated.

## Suite runs

Each run executed, from the worktree, `npm run test -- --reporter=default --reporter=json --outputFile.json=<scratch>/implementer-measure-run-<n>.json --reporter=<scratch>/implementer-file-timing-reporter.mjs`, one at a time, where `<scratch>` is `.claude/.scratch/WI-0088/` of the worktree (deleted with it).

- A test's duration is the vitest JSON reporter's `assertionResults[].duration`; a test is identified by its file and full name (ancestor titles and title joined by a space).
- A file's duration is `setupDuration + collectDuration + result.duration`, written by a per-file timing reporter in `onFinished`.
- Medians are over the used runs (3, an odd count).
- Other vitest processes were detected by sampling `ps -eo pid=,ppid=,args=` just before the run, about every 2 s during it, and just after it, matching command lines against `^node \(vitest( [0-9]+)?\)$` and excluding the measured run's own process tree. The samples column counts before + during + after samples. Before each attempt the driver waited until no `node (vitest)` process was running, for at most 10 minutes (first driver) or 15 minutes (second driver); the sampling, not the wait, decides whether a run is used.
- Other agents ran their own suites on this machine during the measurement. Every run that overlapped another vitest process is excluded. Run 2 also failed, while it overlapped 299 other vitest processes: two tests outside the member files (tests/agent-definitions.test.ts and tests/claude-entry-dispatch.test.ts) exceeded their 5000 ms timeout, and tests/git-config-isolation.test.ts WI-0068-10000000_TC-HOSTILE-GUARD failed after 49.8 s because its child vitest run exited 1. That child run executes other test files, tests/foreign-repository-hooks.test.ts among them; its JSON report was in a temporary directory that no longer existed when this was examined, so which child test failed is not known. The same test passed in every other run, overlapped or not, and in both gate runs. Every other run passed all tests. The first driver stopped (exit 144, cause not determined) after run 7 with two used runs; a second driver made run 8.

### Runs

```text
run	exit	wall ms	samples	used	reason
1	0	41243.8	1+20+1	excluded	overlapped 263 other vitest processes (pids 2245892, 2246094, 2246096, 2246097, 2246107, ...)
2	1	57285.7	1+28+1	excluded	overlapped 299 other vitest processes (pids 2464858, 2465854, 2465869, 2465879, 2465890, ...); exit 1: 3 failed | 505 passed | 1 skipped (509)
3	0	30744.5	1+15+1	excluded	overlapped 45 other vitest processes (pids 3481049, 3481437, 3481442, 3481448, 3481458, ...)
4	0	27920.2	1+13+1	excluded	overlapped 85 other vitest processes (pids 3715779, 3716051, 3716054, 3716070, 3716071, ...)
5	0	20570.0	1+10+1	used	-
6	0	20222.6	1+10+1	used	-
7	0	25017.3	1+12+1	excluded	overlapped 91 other vitest processes (pids 3903640, 3903952, 3903961, 3903977, 3903984, ...)
8	0	19885.9	1+9+1	used	-
```

data-path ratio: tests/data-path.test.ts file median 44.0 ms now (runs 5,6,8: 46.1, 44.0, 42.7) against 31.0 ms in WI-0062, ratio 1.417.

Suite per used run: run 5 508 passed, 0 failed, 1 skipped, summed test time 165778.4 ms; run 6 508 passed, 0 failed, 1 skipped, summed test time 165733.6 ms; run 8 508 passed, 0 failed, 1 skipped, summed test time 159159.3 ms.

### Member tests and files

```text
kind	baseline ms	median ms	median/baseline	normalized median ms	normalized/baseline	runs ms	file	full test name
test	6944.4	7084.7	1.02	4999.2	0.72	7366.0, 7084.7, 6849.4	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2351.9	1043.3	0.44	736.2	0.31	1106.7, 1043.3, 978.4	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches blocks any staged path outside the work item's own directory, and names it
test	2221.8	1581.3	0.71	1115.8	0.50	1607.3, 1581.3, 1562.1	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	1248.1	0.57	880.7	0.40	1248.1, 1262.5, 1136.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	1030.2	0.53	726.9	0.37	970.8, 1054.4, 1030.2	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	2097.0	1.16	1479.7	0.82	2097.0, 2093.8, 2130.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	953.0	0.55	672.5	0.39	953.0, 964.6, 903.5	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	856.7	0.50	604.6	0.35	874.9, 835.2, 856.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1353.2	517.3	0.38	365.0	0.27	509.0, 523.0, 517.3	tests/git-hooks.test.ts	unified Git hook dispatcher executes every actual installed hook wrapper and forwards the wrapper boundary
test	1338.0	1300.6	0.97	917.8	0.69	1438.3, 1300.6, 1290.7	tests/git-hooks.test.ts	unified Git hook dispatcher routes supported hooks and rejects unknown hook names
test	1327.3	981.9	0.74	692.9	0.52	1042.5, 981.9, 967.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1246.2	500.6	0.40	353.3	0.28	500.6, 508.4, 472.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY commits a brand-new request-only work-item directory
test	1217.8	373.9	0.31	263.8	0.22	403.2, 373.9, 342.7	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches still keeps task-record revisions off other branches
test	1135.0	795.6	0.70	561.4	0.49	1046.2, 795.6, 648.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-VALID-MARKER-COMMIT commits a marker for a defined test case
test	1099.6	655.1	0.60	462.3	0.42	672.3, 655.1, 640.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	1069.4	517.8	0.48	365.4	0.34	506.4, 517.8, 519.2	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA checks consumer package, work-item, and tag data in pre-push
test	1049.2	417.6	0.40	294.7	0.28	432.1, 417.6, 392.0	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches allows new and revised records inside the work item's own directory
test	1008.8	506.2	0.50	357.2	0.35	489.5, 506.2, 511.6	tests/git-hooks.test.ts	unified Git hook dispatcher skips unrelated commits and validates each staged work item once
test	970.5	490.1	0.50	345.8	0.36	490.1, 506.2, 415.4	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI validates staged consumer work items with the CLI beside the dispatcher
test	970.1	560.5	0.58	395.5	0.41	564.9, 560.5, 552.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	936.8	281.4	0.30	198.6	0.21	281.4, 245.9, 344.0	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC runs pass-through hooks and a normal commit in the consumer repository
test	814.8	815.7	1.00	575.6	0.71	815.7, 855.9, 728.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	798.6	348.0	0.44	245.6	0.31	348.0, 345.0, 353.1	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT commits an edit to a request-only work item through the installed hooks and the real CLI
test	790.3	1076.0	1.36	759.3	0.96	1078.1, 1076.0, 934.1	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	739.2	273.7	0.37	193.1	0.26	275.0, 273.7, 267.4	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED keeps validating a work item that has work-item.json
test	714.5	311.6	0.44	219.9	0.31	328.3, 311.6, 298.0	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-HEADING-REJECTIONS blocks request-only commits whose request lacks a level-one heading
test	701.0	541.6	0.77	382.2	0.55	579.5, 541.6, 531.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	675.6	623.8	0.92	440.2	0.65	623.8, 662.4, 623.0	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration
test	673.5	196.6	0.29	138.8	0.21	196.6, 193.5, 212.8	tests/planning-branch-commits.test.ts	branch policy for <ID>-planning accepts the work item's planning branch as a planning context and no other work item's
test	659.3	200.5	0.30	141.5	0.21	200.5, 202.6, 193.0	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-INDEX-CLASSIFICATION classifies from the index and ignores an uncommitted work-item.json draft
test	649.5	234.9	0.36	165.8	0.26	240.8, 234.9, 225.6	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED blocks a staged deletion of work-item.json while the request remains
test	645.3	205.2	0.32	144.8	0.22	205.2, 225.0, 181.8	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-VALIDATION-SKIPPED skips validation for a request-only work item even when validation would fail
test	566.5	771.7	1.36	544.6	0.96	828.6, 670.6, 771.7	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content
test	559.5	373.5	0.67	263.5	0.47	368.1, 417.8, 373.5	tests/git-hooks.test.ts	unified Git hook dispatcher runs preserved unmanaged hook content before a valid work-item commit
test	530.5	292.0	0.55	206.1	0.39	270.4, 293.5, 292.0	tests/git-hooks.test.ts	unified Git hook dispatcher installs executable uniform wrappers idempotently and preserves existing content
test	526.7	271.0	0.51	191.2	0.36	265.0, 271.0, 278.2	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-MIXED-COMMIT validates only the qualified work item in a mixed commit
test	521.1	230.3	0.44	162.5	0.31	216.7, 239.2, 230.3	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches checks both sides of a rename
file	21878.3	16484.5	0.75	11632.2	0.53	16765.1, 16484.5, 15837.9	tests/git-hooks.test.ts	-
file	20595.8	18304.6	0.89	12916.5	0.63	18690.1, 18304.6, 17503.1	tests/precommit-trace-enforcement.test.ts	-
file	6263.9	2494.7	0.40	1760.4	0.28	2582.3, 2494.7, 2338.7	tests/planning-branch-commits.test.ts	-
file	5392.5	3700.4	0.69	2611.2	0.48	3729.7, 3631.7, 3700.4	tests/foreign-repository-hooks.test.ts	-
```

Sums over the 37 member tests: baseline 46165.4 ms, median 30559.1 ms. Missing members: none.

The "normalized" columns divide the median by the data-path ratio (1.417). The machine configuration is the same as WI-0062's, so the raw medians are the primary comparison; the ratio is reported because the grown suite puts more parallel load on every file, which tests/data-path.test.ts, unchanged since `b59eac9` (`git diff b59eac9 HEAD -- tests/data-path.test.ts` is empty), shows as a 42 % slower median.

Reading the table:

- 32 of the 37 member tests and all 4 member files have a lower raw median than their baseline; the 37 member tests sum to 30559.1 ms against 46165.4 ms.
- Five member tests are not faster in raw terms: `exercises work-item start and task-processing branch enforcement through installed hooks` (1.02), TC-TRANSITION-MISSING-MARKER (1.16), TC-DUPLICATE-MARKER-BLOCKED (1.00), TC-REQUIRED-MARKER-DELETED (1.36), and WI-0053 TC-REINSTALL-STALE-BLOCK (1.36). Their G-02 estimates in the request were small (153 to 995 ms), and the first four also have G-03 (CLI loading) shares, the first a G-01 (schema validation) share of 2295 ms; after the data-path normalization every one is below its baseline (0.72, 0.82, 0.71, 0.96, 0.96). The routing test (`routes supported hooks and rejects unknown hook names`, 0.97) still calls the dispatcher directly for every hook, as before.

## No-op hook dispatcher processes

Method, as WI-0062 X-TRACE: every test file was run alone (`node node_modules/vitest/vitest.mjs run <file>`) with `NODE_OPTIONS=--require <scratch>/implementer-trace-preload.cjs`. The preload records, for every process whose script is a `git_hooks.mjs` started with `dispatch`, its pid, parent pid, the parent's command line (read from `/proc/<ppid>/cmdline` at start), argv, and start and end times. A reporter recorded each test's start time and duration; a process belongs to the test whose window contains its start. A process was started by an installed hook wrapper when its parent is a shell running a `.git/hooks/<name>` file, and directly by the test when its parent is the vitest worker. The trace covers the dispatcher path, not other processes.

- Positive control: tests/planning-branch-commits.test.ts on the unchanged tree recorded 247 no-op hook dispatcher processes, the count WI-0062 X-TRACE recorded for that file.
- Before (WI-0062 X-TRACE at `b59eac9`): 1251 no-op hook dispatcher processes.
- Before (this trace, at the start commit `7c1d704`, unchanged installer and tests): 1376 no-op hook dispatcher processes, 1351 started by installed hook wrappers and 25 directly by `unified Git hook dispatcher routes supported hooks and rejects unknown hook names`. The count is higher than WI-0062's because the suite has grown, including tests/git-config-isolation.test.ts, whose child vitest run of tests/foreign-repository-hooks.test.ts adds 87. All 30 files passed.
- After (the WI-0088 tree): 25 no-op hook dispatcher processes, 0 started by an installed hook wrapper. All 25 were started directly by `tests/git-hooks.test.ts :: unified Git hook dispatcher routes supported hooks and rejects unknown hook names`, which calls `node scripts/git_hooks.mjs dispatch <hook>` once for every hook name (unchanged test). All 30 files passed.
- Both traces also record one `dispatch unknown-hook` call by the same routing test, which is not a hook and is not counted above.

```text
hook	before	after
reference-transaction	678	1
post-index-change	347	1
prepare-commit-msg	104	1
post-commit	104	1
commit-msg	86	1
post-checkout	19	1
19 other no-op hooks	2 each (38)	1 each (19)
no-op total	1376	25
  from installed wrappers	1351	0
  direct from a test	25	25
pre-commit	131	136
pre-push	9	10
post-merge	5	6
```

```text
file	no-op before	no-op after
tests/git-hooks.test.ts	522	25
tests/precommit-trace-enforcement.test.ts	433	0
tests/planning-branch-commits.test.ts	247	0
tests/foreign-repository-hooks.test.ts	87	0
tests/git-config-isolation.test.ts	87	0
```

The pre-commit, pre-push, and post-merge counts rise slightly after the fix because the new WI-0088 tests run those wrappers (TC-NOOP-HOOKS-NO-DISPATCH runs every wrapper and makes one commit with a recording stub in place of the dispatcher, which the trace also records).

## Limitations

- The baseline medians come from an older tree; the member files and the suite changed since, so the comparison mixes the fix with those changes. The process trace isolates the fix: the only change between the before and after traces is WI-0088.
- Suite medians depend on machine load. Runs that overlapped another vitest process were excluded, but other non-vitest load on the machine was not controlled.
- The trace records only Node processes that load the preload; a process started with an environment that drops `NODE_OPTIONS` would not be recorded. Every member file passes `process.env` through to its Git and hook processes.
- The no-op blocks start a shell builtin `read` and, only when stdin is not empty, one `cat` process; these are not traced. Their cost was measured separately on this machine (means over 200 runs: 0.32 ms for a wrapper with empty stdin, 1.63 ms with one line, 2.3 ms for 1 MiB), against 15.3 ms for one no-op dispatch (WI-0062 X-UNIT).
