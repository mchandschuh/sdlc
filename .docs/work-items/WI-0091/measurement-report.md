# WI-0091 measurement report

This report verifies the WI-0091 change (dispatch classification and the orchestrator state commands read Git with fewer processes) against the counts and baseline medians of the WI-0062 G-05 request, with the request's procedures. Every duration is in milliseconds.

## What was measured

- Tree: branch `WI-0091-fewer-dispatch-git-processes` at `736378a4c55216680cca685a4d6a5f9bc559bd25`, a clean working tree. Its merge base with master is `51c321cbbde75234b8baf657d8adb28a12944d98`. The measured files had these sha256 digests:
  - .claude/scripts/sdlc-dispatch-preview.mjs `b74bc1750d6482b2fbb4bc155a57ac9ecbd2d0aea520abab7d887e615d4fa431`
  - .claude/scripts/sdlc-orchestrator-lib.mjs `dd5af372860164f0e90fbec5d324f754dc7d40653a2536cca4ebaccb9ed8468c`
  - .claude/scripts/sdlc-orchestrator-state.mjs `ed6ace465565bd8b055436d76b2ce965fa94ad617a129946f94404ae3ad7b460`
  - tests/claude-entry-dispatch.test.ts `d995d90b9f7feaaf5a326080de71efd72fbb9a916f4eef5213bd3113255ebb85`

  Only this report and the WI-0091 task records changed afterwards.
- Environment: Node.js v24.21.0; vitest 2.1.9 (node_modules/vitest/package.json); Linux 6.18.33.2-microsoft-standard-WSL2 aarch64; 18 logical CPUs. This is the machine configuration WI-0062 recorded. The machine was shared with other agents, whose work kept the load average between 12 and 51 during the measurement (see the run table).
- Baseline: the request's medians at `b59eac93104cd4e800e94a04074a919aabd0c4d6` and the process counts WI-0062 published for G-05.
- The test file has changed since WI-0062 measured it. WI-0062's file held 14 tests (.docs/work-items/WI-0062/test-timings.json); 13 of them are still in the file.
  - The member test `sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds` was removed from master by `42944f4` before WI-0091 was planned. It is reported as absent.
  - The test `sdlc-claude-entry planning proportion sends a decline recorded for another round to the user, and refuses one without a round or reason` was added to master after WI-0062's measurement.
  - WI-0091 added seven tests in the describe block `WI-0091 unchanged dispatch results`.

  The file therefore has 21 tests now, against 14 in WI-0062. File totals are reported, together with counts and durations for the 13 tests both files share.

## Classification git processes (X-TRACE)

Method, as in the WI-0062 report's X-TRACE experiment:

- tests/claude-entry-dispatch.test.ts was run alone, twice, in the same worktree with the same test file, the WI-0091 tests included:
  - before: with the three scripts restored from the merge base, as on master (`git restore --source=51c321c`);
  - after: with the changed scripts.
- Each run used `node node_modules/vitest/vitest.mjs run tests/claude-entry-dispatch.test.ts --testTimeout=60000`, with these additions:
  - `NODE_OPTIONS=--require <preload>`, which logs every Node process's pid, parent pid, argv and start time;
  - a `git` shim first on `PATH`, which logs every git process's pid, parent pid, arguments and start time, then `exec`s /usr/bin/git;
  - a reporter that records each test's start time and duration.
- The command-line timeout keeps tests from timing out under tracing on the loaded machine; a first probe with the default 5 s timeout timed out one member. Both traced runs passed all 21 tests (exit 0).
- A process belongs to a test when it starts within the test's window.
- A classification git process is any git process that is not one of the test's own fixture commands. The fixture commands are recognized by the `-c user.name=dispatch tests` identity that the test's `git` helper adds.
- The classification git processes are of two kinds:
  - in-process: started by the test process, or by a child `node` process that imports the preview script;
  - from state scripts: started by a `sdlc-orchestrator-state.mjs` process, which is counted as a state-script process.
- The fixture's own git processes (492 in each run) are excluded.

Raw logs and counts: `.claude/.scratch/WI-0091/implementer-trace-before/` and `implementer-trace-after/` (git.log, node.log, tests.log, counts.json) in the WI-0091 worktree, made by implementer-trace-run.sh and implementer-trace-count.mjs.

### Member tests

`WI-0062` columns are the counts WI-0062 published for G-05. The state-script columns give the count of state-script processes, then the git processes per state-script process as average/maximum.

```text
test	WI-0062 git	before git	after git	WI-0062 state processes	state processes before/after	git per state process before (avg/max)	after (avg/max)	rev-parse --git-common-dir before/after	full test name
test	734	734	77	6	6/6	111/111	10/10	117/8	sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing
test	347	347	52	2	2/2	108.5/113	10/10	65/6	sdlc-claude-entry scope requests records every requested path, then lists the item for the scope-request reviewer with those paths
test	177	absent	absent	0	-	-	-	-	sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds
test	375	375	61	6	6/6	39.8/113	4.5/10	77/9	sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user
test	269	269	54	2	2/2	50.5/96	6/10	64/8	sdlc-claude-entry scope requests during rework returns an approved rework item to an implementer when the task was set back to active
test	246	246	69	1	1/1	4/4	2/2	58/9	sdlc-claude-entry re-review after a rebase sends a rebased, completed work item back to review until a review commit lands on the rebased tip
test	189	189	52	2	2/2	4.5/5	2/2	49/8	sdlc-claude-entry re-review after a branch is rewritten again keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review
```

The before trace reproduces WI-0062's count for every member test that still exists. After the change, every one of them starts fewer classification git processes: 72 to 90 percent fewer.

### File

```text
scope	classification git	in-process	from state scripts	state processes	git per state process avg/max	rev-parse --git-common-dir
WI-0062 published (file, 14 tests then)	2688	1335	1353	23	59/111	548
before, whole file (21 tests)	4236	2137	2099	47	44.7/123	873
after, whole file (21 tests)	789	563	226	47	4.8/10	109
before, the 13 tests also in WI-0062's file (sum of test windows)	2511	1158	1353	23	-	506
after, the 13 tests also in WI-0062's file (sum of test windows)	439	300	139	23	-	58
```

- Whole file, all 21 tests: 4236 classification git processes before, 789 after (81 percent fewer).
- The 13 tests both files share: 2511 before, 439 after (83 percent fewer).
  - Before, they match WI-0062's file exactly once the absent member's 177 in-process processes are added: 2511 + 177 = 2688, 1158 + 177 = 1335, 1353 from 23 state-script processes.
  - Their `rev-parse --git-common-dir` count is 506, against 548 for WI-0062's 14 tests, which include the absent member.
- Git processes per state-script process: 44.7 on average (at most 123) before, 4.8 (at most 10) after.
- `rev-parse --git-common-dir` processes: 873 before, 109 after.
- One in-process classification of the base fixture starts 15 git processes instead of 59.

Classification git processes by command (most frequent):

- before: `rev-parse --git-common-dir` 873, `log --format=%H` 500, `rev-parse --verify` 497, `ls-tree --name-only` 461, `rev-list --count` 197, `rev-list --reverse` 178, plus one `git show` per record read;
- after: `cat-file --batch` 271, `log --format=%H` 212, `rev-parse --git-common-dir` 109, `rev-list --reverse` 108, `rev-parse --show-toplevel` 47 (one per state-script process, unchanged), `rev-list --count` 12, `log -1` 12.

A supporting check outside the suite classified the sdlc repository itself (55 work items in the report), read-only, with the master scripts and with the changed scripts, with the same explicit configuration:

- The reports were equal apart from the steward data, which both versions read from the sdlc repository itself.
- Git processes: 497 with the master scripts, 62 with the changed scripts.
- Wall time: 4336 ms and 1058 ms.
- Scripts: `.claude/.scratch/WI-0091/implementer-compare-live.mjs` and `implementer-live-count.mjs`.

## Suite runs

Each run executed this command from the worktree, one at a time:

```text
npm run test -- --reporter=default --reporter=json --outputFile.json=<scratch>/implementer-measure-run-<n>.json --reporter=<scratch>/implementer-file-timing-reporter.mjs
```

`<scratch>` is `.claude/.scratch/WI-0091/` of the worktree, which is deleted with it. A driver, `implementer-measure-loop.sh` calling `implementer-measure.mjs`, made the runs.

- A test's duration is the vitest JSON reporter's `assertionResults[].duration`. A test is identified by its file and full name (ancestor titles and title joined by a space).
- A file's duration is `setupDuration + collectDuration + result.duration`, written by a per-file timing reporter in `onFinished`.
- Medians are over the used runs (3, an odd count).
- Other vitest processes were detected by sampling `ps -eo pid=,ppid=,args=`:
  - when: just before the run, about every 2 s during it, and just after it;
  - what: command lines matching `^node \(vitest( [0-9]+)?\)$`, excluding the measured run's own process tree.

  The samples column counts the before, during and after samples together.
- Before each attempt, the driver waited until no `node (vitest)` process was running. It waited at most 15 minutes, and for 0 to 105 s.
- Other agents ran their own suites on this machine during the measurement. Every run that overlapped another vitest process is excluded.
- Runs 1 and 3 also failed, each with 11 failed tests:
  - Run 1: tests in tests/agent-definitions.test.ts, tests/cli.test.ts, tests/planning-branch-commits.test.ts, tests/git-config-isolation.test.ts and tests/git-hooks.test.ts failed. The failures were timeouts, an `ENOTEMPTY` while removing a fixture's `.git` directory, and assertion failures of child runs. No test of tests/claude-entry-dispatch.test.ts failed.
  - Run 3: temporary directories were found missing while their tests used them. The cause was not established; the observation fits something outside the run removing them. The failures were `ENOENT` on vitest's own `/tmp/<random>/ssr` cache file, `scandir` of a work-item-start fixture, and commits in hook fixtures. One of them was WI-0091's `TC-REPORT-PLANNING`, whose fixture `/tmp/sdlc-dispatch-preview-bBhe44` was gone when its `realpath` ran. The tests of the same file passed in every other run.
- Every used run passed all tests.

### Runs

```text
run	exit	wall ms	samples	used	reason	load average when the run ended (1, 5, 15 min)
1	1	71251.5	37	excluded	overlapped 347 other vitest processes (pids 2186621, 2187805, 2187809, 2187826, 2187841, ...); exit 1: 11 failed | 525 passed | 1 skipped (537)	50.82 34.21 27.44
2	0	28734.3	16	used	-	31.07 30.54 26.86
3	1	36263.5	20	excluded	overlapped 39 other vitest processes (pids 2695063, 2696203, 2696216, 2696232, 2696242, ...); exit 1: 11 failed | 525 passed | 1 skipped (537)	29.78 30.58 27.02
4	0	38233.6	21	excluded	overlapped 50 other vitest processes (pids 3102366, 3102856, 3102861, 3102871, 3102877, ...)	29.89 28.38 26.53
5	0	38909.2	21	excluded	overlapped 106 other vitest processes (pids 3261208, 3261579, 3261583, 3261586, 3261599, ...)	30.95 28.88 26.83
6	0	35531.1	19	excluded	overlapped 77 other vitest processes (pids 3584048, 3584625, 3584631, 3584638, 3584659, ...)	17.88 25.04 25.64
7	0	29062.1	16	used	-	16.21 23.77 25.19
8	0	29092.0	16	excluded	overlapped 13 other vitest processes (pids 3854930, 3855386, 3855391, 3855401, 3855404, ...)	15.77 23.14 24.95
9	0	28492.7	16	used	-	11.84 19.80 23.58
```

- Used runs 2, 7 and 9: 536 passed, 0 failed, 1 skipped (537 tests, 32 files) each.
- The load average is the one the driver logged when each attempt ended.
- Medians over the used runs (2, 7, 9).

### Machine ratio

tests/data-path.test.ts, a file WI-0091 does not change:

- file median now: 40.9 ms (runs 2, 7, 9: 39.9, 71.5, 40.9);
- WI-0062 median: 31.0 ms;
- ratio: 1.318.

The machine is the same configuration, but it was more loaded than during WI-0062. The normalized columns therefore divide each median by 1.318.

### Member tests and file

```text
kind	baseline ms	median ms	median/baseline	normalized median ms	normalized/baseline	runs ms (2, 7, 9)	file	full test name
test	1986.8	1046.6	0.53	793.9	0.40	977.9, 1046.6, 1080.5	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing
test	1404.8	607.3	0.43	460.7	0.33	554.7, 617.4, 607.3	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests records every requested path, then lists the item for the scope-request reviewer with those paths
test	1262.8	absent	-	-	-	-	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds
test	1137.5	858.0	0.75	650.9	0.57	818.1, 1009.9, 858.0	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user
test	810.5	694.5	0.86	526.8	0.65	694.5, 630.0, 697.4	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests during rework returns an approved rework item to an implementer when the task was set back to active
test	738.0	602.1	0.82	456.8	0.62	624.8, 568.8, 602.1	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a rebase sends a rebased, completed work item back to review until a review commit lands on the rebased tip
test	621.8	688.3	1.11	522.1	0.84	688.3, 713.1, 630.9	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a branch is rewritten again keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review
file	10261.2	11472.4	1.12	8702.5	0.85	11557.4, 11472.4, 11472.4	tests/claude-entry-dispatch.test.ts	-
```

In runs 7 and 9 the file durations differ only after the first decimal: 11472.4414 and 11472.3597.

The file total is not comparable with the baseline as it stands, because the file now holds the seven WI-0091 tests. In the used runs:

```text
run	file	WI-0091 tests (sum)	planning-proportion test	the 13 shared tests (sum)	file minus the WI-0091 and planning-proportion tests
2	11557.4	4272.1	685.4	6349.1	6599.8
7	11472.4	4146.2	631.8	6449.4	6694.5
9	11472.4	3865.4	691.2	6616.7	6915.8
```

- The file without the eight tests the baseline file did not hold has a median of 6694.5 ms, 0.65 of the 10261.2 ms baseline.
- Normalized by the data-path ratio, that is 5079.3 ms, 0.50 of the baseline.
- The baseline file also held the absent member (baseline median 1262.8), which this figure cannot include.

### Reading the timings

- Every member test that exists starts 72 to 90 percent fewer classification git processes.
- Normalized, five of the six existing member tests take 0.33 to 0.65 of their baseline median, and the sixth takes 0.84.
- The two tests whose largest cost was state-script processes doing a full classification fell the most: `refuses the whole request ...` with six state-script processes, and `records every requested path ...` with two.
- `keeps a request whose tip left the branch ...` starts 52 classification git processes instead of 189, but its raw median (688.3) is above its baseline (621.8). Its remaining time is mostly fixture work: 26 fixture git processes in its traced window, for building the base fixture (shared with every test of the file) and its own stash, amend, switch and commit commands. On a machine 1.318 times slower than at baseline, that fixture work is not reduced by WI-0091.
- Timings come from a shared, loaded machine and are compared by ratio. They are reported here, not gated, as the request asks.

## Raw data

Everything below is in `.claude/.scratch/WI-0091/` of the WI-0091 worktree:

- implementer-measure-run-<n>.json, .files.json, .summary.json and .output.txt;
- implementer-measure-loop.txt;
- implementer-medians.mjs and implementer-medians.txt;
- implementer-file-split.txt;
- implementer-trace-before/ and implementer-trace-after/;
- implementer-trace-table.txt.
