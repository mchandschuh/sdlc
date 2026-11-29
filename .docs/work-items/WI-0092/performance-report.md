# WI-0092 performance report: agent-guard cases without one guard process per case

This report verifies the WI-0092 change against the baseline medians and the guard-process and git counts that the request copies from WI-0062 (root-cause grouping G-06). Every duration is in milliseconds.

## Change measured

`runGuard` in tests/agent-definitions.test.ts decides each (role, hook input) case with the `decide` function that .claude/hooks/sdlc-agent-guard.mjs exports, in the test process: status 2 when `decide` returns a reason and 0 when it returns undefined, the statuses the guard's command-line entry exits with. The hook input is handed over as the guard parses it from its JSON stdin (`JSON.parse(JSON.stringify(input))`), and no `--agent` is passed, as before. Before the change `runGuard` started `node .claude/hooks/sdlc-agent-guard.mjs <role>` once per case. The guard is unchanged. The tests of the guard's command-line contract still start it as a process: `runs through a symlinked ~/.claude/agents directory using each definition's exact hook command` (each definition's hook command through `sh -c`), `applies role rules only to the declaring agent, and universal rules to every agent` (`--agent`), and the malformed-input check of `rejects an unknown role and malformed hook input`.

## Measurement

- Measured tree: the context branch WI-0092-in-process-guard-checks at `530cf7203d6dba7448be42412f60ad441467cc42` (master at the time, which includes the WI-0092 start commit) plus the uncommitted WI-0092 changes, built with `yarn build`. The measured tests/agent-definitions.test.ts had sha256 `4d95e60571769e5de6e1b478875a433c761ede8951b2038e0f931fbc92c33862`, the content committed with this report; .claude/hooks/sdlc-agent-guard.mjs had sha256 `4588ab3ece5670c55da91b3152df0e64223a740614005cc2099de9301b7bf030`, unchanged from master. The other differences were WI-0092 task records.
- Node.js v24.21.0; vitest 2.1.9; Linux 6.18.33.2-microsoft-standard-WSL2, aarch64; 18 logical CPUs. This is the machine and toolchain of the baseline, so medians are compared directly. Machine load differed (other agents ran their suites between the runs), so ratios to tests/data-path.test.ts are given as well.
- The suite grew since the baseline commit: 530 tests per run here (529 passed, 0 failed, 1 skipped) against 421 in WI-0062. tests/agent-definitions.test.ts has 28 tests (12 in its guard block) against 16 (11) at the baseline.
- Runs used for the medians: 4, 5, 6 (3 runs); 6 runs in total; runs 1 to 3 were discarded because they overlapped other vitest processes.

Each run executed, from the context worktree:

```text
npm run test -- --reporter=default --reporter=json --outputFile.json=<scratch>/implementer-run-<n>/vitest.json --reporter=<scratch>/implementer-file-duration-reporter.mjs
```

where `<scratch>` is the worktree's `.claude/.scratch/WI-0092/` directory. The per-file reporter writes `setupDuration + collectDuration + result.duration` of every file in `onFinished`. A test's duration is `assertionResults[].duration` of the JSON reporter, identified by file and full name (ancestor titles and title joined by a space). Medians are over the used runs.

Process checks: `ps -eo pid,ppid,args=` just before each run, about every second during it, and just after it. A process whose command line matches `^node \(vitest( [0-9]+)?\)$` and that is not a descendant of the run's own `npm` process is another vitest run. Before each run the driver waited until no `node (vitest` process had been seen for 15 s (at most 30 minutes); that wait only reduces discarded runs, the checks below decide.

```text
run	exit	wall ms	before	during (samples)	after	used	reason
1	1	60031.0	1 other	338 other (57)	58 other	discarded	overlapped other vitest processes (pids 711670, 711841, 711845, 711846, 711857, ...); 3 non-member tests timed out or failed under that load
2	0	27408.4	0 other	36 other (27)	19 other	discarded	overlapped other vitest processes (pids 1903067, 1904396, 1904417, 1904436, 1904448, ...)
3	0	31731.2	38 other	60 other (31)	0 other	discarded	overlapped other vitest processes (pids 1977532, 1977603, 1977610, 1977617, 1996869, ...); started after the driver's 30-minute wait ran out
4	0	26392.3	0 other	0 other (26)	0 other	used	-
5	0	26468.4	0 other	0 other (26)	0 other	used	-
6	0	27516.4	0 other	0 other (27)	0 other	used	-
```

## Member tests and file

Baseline is the median printed in the request; after is the median over runs 4 to 6 (the three values are listed). The ratio columns divide each median by the median of tests/data-path.test.ts in the same measurement (31.0 in the baseline, 33.9 after the change). All four member tests are present and passed in every used run.

```text
kind	baseline	after	change	change %	baseline/data-path	after/data-path	runs 4 / 5 / 6	file	full test name
test	1740.5	121.0	-1619.5	-93.0%	56.10	3.57	119.3 / 121.0 / 132.8	tests/agent-definitions.test.ts	sdlc agent guard blocks pushing, hook bypass, stash, and tag creation for every role
test	924.6	157.1	-767.5	-83.0%	29.80	4.63	174.7 / 157.1 / 151.2	tests/agent-definitions.test.ts	sdlc agent guard lets agents rebase their own branch onto master, but never with the stash, -i, or --exec
test	729.1	745.8	16.7	2.3%	23.50	21.98	745.8 / 759.0 / 622.8	tests/agent-definitions.test.ts	sdlc agent guard runs through a symlinked ~/.claude/agents directory using each definition's exact hook command
test	727.7	204.6	-523.1	-71.9%	23.46	6.03	234.9 / 204.6 / 201.7	tests/agent-definitions.test.ts	sdlc agent guard limits the scope-request reviewer to committing its work item's task records on the context branch
file	6720.8	3846.9	-2873.9	-42.8%	216.63	113.39	3846.9 / 3493.4 / 3940.0	tests/agent-definitions.test.ts	-
```

- The symlinked hook-command member did not get faster, as expected: it exists to run each definition's exact hook command as a process, and still starts its 18 guard processes through `sh -c`. Its ratio to tests/data-path.test.ts moved from 23.50 to 21.98.
- The file's median fell by 42.8 % although it has 12 more tests than at the baseline, among them the 30-case scratch-directory guard test (see the counts below).

## Guard-process and git counts

Counted with the WI-0062 X-TRACE method, rebuilt in the worktree's `.claude/.scratch/WI-0092/` directory: tests/agent-definitions.test.ts was run alone (`node node_modules/vitest/vitest.mjs run tests/agent-definitions.test.ts`) with `NODE_OPTIONS=--require <scratch>/implementer-trace-preload.cjs`, which logs every Node process's pid, parent pid, argv, parent command line, and start and end time when it exits, and with a `git` shim first on `PATH` that logs every git process the same way before it runs `/usr/bin/git`. A reporter recorded each test's window (start time and duration). A guard process is a Node process whose script (`argv[1]`) is named `sdlc-agent-guard.mjs`, however it was started; the trace sees the guards that the symlinked hook-command test starts through `sh -c`, because the shell passes `NODE_OPTIONS` on. A guard's git children are the git processes whose parent is that guard. The guard's repository lookups made in the test process are the git processes whose parent is the vitest worker and whose arguments are those of the guard's `repository()` (`rev-parse --show-toplevel`, `rev-parse --git-dir`, `rev-parse --git-common-dir`, `symbolic-ref --quiet --short HEAD`) or the integrator's conflict lookup (`diff --name-only --diff-filter=U`).

Each member was also run alone with `-t <its name>`, so that the whole run is the member's count. These per-member counts are exact. In the whole-file runs, processes are attributed to a test by the window in which they start; the window attribution of git processes moved by a few processes between identical runs (for example 24 and 32 in-process lookups for the rebase member) while the file totals did not, so the per-member git counts below come from the runs alone.

Before the fix the request gives the counts of the baseline commit `b59eac93104cd4e800e94a04074a919aabd0c4d6`. "Start" is the same trace on this branch's start, master `530cf7203d6dba7448be42412f60ad441467cc42`, with the master version of tests/agent-definitions.test.ts; "after" is the changed file.

```text
scope	guard processes (request / start / after)	git children of guards (request / start / after)	guard lookups in the test process (after)	all git processes (start / after)
tests/agent-definitions.test.ts	138 / 168 / 25	551 / 284 / 0	284	368 / 368
blocks pushing, hook bypass, stash, and tag creation for every role	35 / 35 / 0	112 / 0 / 0	0	6 / 6
lets agents rebase their own branch onto master, but never with the stash, -i, or --exec	27 / 27 / 0	112 / 32 / 0	32	39 / 39
runs through a symlinked ~/.claude/agents directory using each definition's exact hook command	18 / 18 / 18	36 / 0 / 0	0	6 / 6
limits the scope-request reviewer to committing its work item's task records on the context branch	17 / 17 / 0	100 / 44 / 0	44	51 / 51
```

(The request's per-member git numbers are the "git" counts of the G-06 member table in .docs/work-items/WI-0062/test-performance-report.md.)

- The three converted members start no guard process. The symlinked hook-command member still starts 18, two per agent definition (9 definitions: one blocked `git push` and one allowed `git status` each), all through `sh -c` with each definition's exact hook command.
- The file starts 25 guard processes after the fix: the 18 of the symlinked hook-command test, the 6 of the `--agent` test, and the malformed-input check. All 25 are the command-line tests; none comes from `runGuard`.
- Why the start counts differ from the request's: the file has grown since the baseline commit. `lets every worktree agent write its own work item's scratch directory and nothing next to it` (commit 9d7eb9c, after the baseline) checks 30 cases through `runGuard`, so 138 + 30 = 168 guard processes at the start. And since commit 135c759 (after the request's measurement) the guard logs a block only for real hook input, which has `session_id` or `hook_event_name`; test input has neither, so on master a case blocked by a universal rule (push, `--no-verify`, stash, tag, rebase options) already starts no git process. That is why the first member's 112 git children were already 0 at the start, and the file's 551 were 284.
- The git processes that remain come from the guard's repository lookups, which `decide` still makes for the cases whose rule needs the repository; they now run in the test process (284 in the file, the same number as the 284 git children of guards at the start). The fixture repositories account for the rest (6 git processes per fixture, 1 more per extra worktree). The request sets no threshold for them, and the guard is out of scope.

## Limits

- Timings are local measurements on one machine shared with other agents; the request sets no speed-up threshold, so the medians are reported, not gated.
- The trace adds a little overhead per process; it is used for counts, not timings.
- The cases decided in the test process prove the guard's decision function, not its command-line entry; the entry (argument parsing, JSON parsing, exit status) is covered by the three tests that still start the guard as a process.
