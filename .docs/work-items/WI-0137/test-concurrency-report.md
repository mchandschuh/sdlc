# WI-0137: tests that fail when other full-suite runs overlap

This report lists the tests that fail when other full-suite runs execute on the same host at the same time and
pass when the suite runs alone. It groups them by shared cause, gives each group a solution that lets the
suite run concurrently, and names the work item that carries each solution.

- Commit tested: every run below tested `c08ba3aa3402a8a7826cc12f0a40cd07579b100d`, the WI-0137 start commit on
  master and the tip of branch WI-0137-test-concurrency-offenders when the runs were made.
- Worktree: `/home/michael/src/github/sdlc-WI-0137-test-concurrency-offenders` (dependencies installed with
  `yarn install --frozen-lockfile --offline`, then `yarn build`).
- Host: 18 CPUs, 23 GiB memory. `/tmp` is a tmpfs with 1,048,576 inodes, 3 % used before every round.
- Work-item statuses: read from master at `4a855b41250e4bd5d3353c5cbc1e7295605bcdb2`, immediately before the
  filing commits. Earlier scans at `c08ba3aa` and `a57b0578` gave the same statuses for every work item this
  report names; the only commit between `a57b0578` and `4a855b41` adds the WI-0208 request, which names no test.
- Filed on master with `sdlc work-item new`: WI-0209 (`ce8588eb`), WI-0210 (`3a53221e`) and WI-0211
  (`74f1346a`), each a commit `WI-####: request: <title>` that adds only its `work-item-request.md`.

## Method

- **Runs.** Each run is `yarn test` (`vitest run`) started from the worktree root with the JSON reporter
  (`--reporter=json --outputFile=<file>`), so each failure can be read with its first line. A wrapper script
  recorded each run's start, end and exit code. One solo run (solo-1) came first. Then five rounds started
  three or four runs of the same commit together in this worktree (a1 to a4, b1 to b3, c1 to c3, d1 to d3,
  e1 to e4). The other agents' suites on the host ran as well. Two more runs (solo-2, solo-3) were started
  only after the host had had no vitest main process for 10 seconds.
- **Counting overlapping suites.** A monitor read `/proc` every 2 seconds for the whole session and recorded
  every vitest main process on the host (process title `node (vitest)`; workers are `node (vitest N)`), with
  its working directory, its ancestors' command lines and the one-minute load average. A main process counts
  as another full-suite run when it is not the run's own main process (found through the run's `yarn` process
  among its ancestors), and is not a nested run (it has no vitest worker among its ancestors). Its command
  must also name no test file or directory to run. Those excluded are the `tests/git-config-isolation.test.ts`
  child runs and the guard-child diagnostics below. A main process whose command cannot be read counts as a
  full-suite run. Every main process from every worktree on the host counts, including other agents' suites.
  A full-suite run lasts 30 seconds or more, longer than the 2-second sampling interval, so none is missed.
- **Solo.** A run is solo when no other full-suite run overlapped any part of it. solo-1 and solo-3 are solo.
  The host was never free of vitest for a whole suite run: during solo-1 and solo-3, other agents ran
  single-file runs (listed below), which count as filtered runs, not as full-suite runs. solo-2 was
  overlapped by a full-suite run that started in the main checkout during it, so it counts as an overlapping
  run.
- **Offender.** A test is an offender when it failed in at least one overlapping run and passed in both solo
  runs of the same commit.

## Runs

| Run | Command | Commit | Start (UTC) | End (UTC) | Seconds | Other full-suite runs overlapping | Load (1 min, min to max) | Exit | Tests: total / passed / failed / skipped |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| solo-1 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-solo-1.json` | c08ba3aa | 2026-11-29T20:27:41Z | 2026-11-29T20:28:12Z | 30.9 | 0 | 2.04 to 6.08 | 0 | 769 / 768 / 0 / 1 |
| a1 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-a1.json` | c08ba3aa | 2026-11-29T20:28:37Z | 2026-11-29T20:30:39Z | 122.5 | 5 | 10.5 to 106.33 | 1 | 769 / 756 / 12 / 1 |
| a2 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-a2.json` | c08ba3aa | 2026-11-29T20:28:37Z | 2026-11-29T20:30:40Z | 123.0 | 5 | 10.5 to 106.33 | 1 | 769 / 756 / 12 / 1 |
| a3 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-a3.json` | c08ba3aa | 2026-11-29T20:28:37Z | 2026-11-29T20:30:39Z | 122.1 | 5 | 10.5 to 106.33 | 1 | 769 / 756 / 12 / 1 |
| a4 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-a4.json` | c08ba3aa | 2026-11-29T20:28:37Z | 2026-11-29T20:30:39Z | 122.1 | 5 | 10.5 to 106.33 | 1 | 769 / 758 / 10 / 1 |
| b1 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-b1.json` | c08ba3aa | 2026-11-29T20:30:46Z | 2026-11-29T20:32:56Z | 130.4 | 4 | 54.23 to 91.19 | 1 | 769 / 766 / 2 / 1 |
| b2 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-b2.json` | c08ba3aa | 2026-11-29T20:30:46Z | 2026-11-29T20:32:55Z | 129.4 | 4 | 54.23 to 91.19 | 1 | 769 / 767 / 1 / 1 |
| b3 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-b3.json` | c08ba3aa | 2026-11-29T20:30:46Z | 2026-11-29T20:32:55Z | 129.0 | 4 | 54.23 to 91.19 | 1 | 769 / 766 / 2 / 1 |
| c1 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-c1.json` | c08ba3aa | 2026-11-29T20:33:03Z | 2026-11-29T20:35:50Z | 167.5 | 5 | 46.43 to 99.65 | 1 | 769 / 757 / 11 / 1 |
| c2 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-c2.json` | c08ba3aa | 2026-11-29T20:33:03Z | 2026-11-29T20:35:51Z | 168.4 | 5 | 46.43 to 99.65 | 1 | 769 / 754 / 14 / 1 |
| c3 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-c3.json` | c08ba3aa | 2026-11-29T20:33:03Z | 2026-11-29T20:35:51Z | 168.3 | 5 | 46.43 to 99.65 | 1 | 769 / 756 / 12 / 1 |
| d1 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-d1.json` | c08ba3aa | 2026-11-29T20:35:58Z | 2026-11-29T20:37:52Z | 113.9 | 5 | 51.89 to 79.26 | 1 | 769 / 765 / 3 / 1 |
| d2 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-d2.json` | c08ba3aa | 2026-11-29T20:35:58Z | 2026-11-29T20:37:51Z | 112.9 | 5 | 51.89 to 79.26 | 1 | 769 / 766 / 2 / 1 |
| d3 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-d3.json` | c08ba3aa | 2026-11-29T20:35:58Z | 2026-11-29T20:37:49Z | 111.5 | 5 | 51.89 to 79.26 | 1 | 769 / 764 / 4 / 1 |
| e1 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-e1.json` | c08ba3aa | 2026-11-29T20:38:15Z | 2026-11-29T20:40:23Z | 128.2 | 6 | 41.4 to 102.74 | 1 | 769 / 763 / 5 / 1 |
| e2 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-e2.json` | c08ba3aa | 2026-11-29T20:38:15Z | 2026-11-29T20:40:22Z | 126.3 | 6 | 41.4 to 102.74 | 1 | 769 / 763 / 5 / 1 |
| e3 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-e3.json` | c08ba3aa | 2026-11-29T20:38:15Z | 2026-11-29T20:40:23Z | 127.6 | 6 | 41.4 to 102.74 | 1 | 769 / 763 / 5 / 1 |
| e4 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-e4.json` | c08ba3aa | 2026-11-29T20:38:15Z | 2026-11-29T20:40:22Z | 127.2 | 6 | 41.4 to 102.74 | 1 | 769 / 763 / 5 / 1 |
| solo-2 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-solo-2.json` | c08ba3aa | 2026-11-29T20:45:09Z | 2026-11-29T20:45:53Z | 43.7 | 1 | 12.39 to 23.76 | 0 | 769 / 768 / 0 / 1 |
| solo-3 | `yarn test --reporter=json --outputFile=.claude/.scratch/WI-0137/implementer-run-solo-3.json` | c08ba3aa | 2026-11-29T20:48:33Z | 2026-11-29T20:49:08Z | 34.4 | 0 | 14.26 to 23.44 | 0 | 769 / 768 / 0 / 1 |

Other full-suite runs and single-file runs seen during each run (worktree of each; several runs can share a worktree):

- solo-1: full-suite runs in none; filtered runs: sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts tests/agent-definitions.test.ts -t WI-0131`; sdlc-WI-0135-abandon-work-item: `tests/work-item-abandon.test.ts`.
- a1: full-suite runs in sdlc-WI-0135-abandon-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts -t 'scope requests'`; sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts tests/agent-definitions.test.ts`.
- a2: full-suite runs in sdlc-WI-0135-abandon-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts -t 'scope requests'`; sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts tests/agent-definitions.test.ts`.
- a3: full-suite runs in sdlc-WI-0135-abandon-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts -t 'scope requests'`; sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts tests/agent-definitions.test.ts`.
- a4: full-suite runs in sdlc-WI-0135-abandon-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts -t 'scope requests'`; sdlc-WI-0131-merge-as-is-decision: `tests/claude-entry-dispatch.test.ts tests/agent-definitions.test.ts`.
- b1: full-suite runs in sdlc-WI-0131-merge-as-is-decision, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: none.
- b2: full-suite runs in sdlc-WI-0131-merge-as-is-decision, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: none.
- b3: full-suite runs in sdlc-WI-0131-merge-as-is-decision, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0183-work-item-new-file; filtered runs: none.
- c1: full-suite runs in sdlc-WI-0131-merge-as-is-decision, sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic c (five named files).
- c2: full-suite runs in sdlc-WI-0131-merge-as-is-decision, sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic c (five named files).
- c3: full-suite runs in sdlc-WI-0131-merge-as-is-decision, sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic c (five named files).
- d1: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0136-name-agents-by-work-item: `tests/agent-definitions.test.ts tests/claude-entry-dispat`; sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic d1 (five named files); sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic d2 (five named files); sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- d2: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0136-name-agents-by-work-item: `tests/agent-definitions.test.ts tests/claude-entry-dispat`; sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic d1 (five named files); sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic d2 (five named files); sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- d3: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0136-name-agents-by-work-item: `tests/agent-definitions.test.ts tests/claude-entry-dispat`; sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic d1 (five named files); sdlc-WI-0137-test-concurrency-offenders: WI-0137 guard-child diagnostic d2 (five named files); sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- e1: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0140-scratch-ignore-rule: `.claude/.scratch/WI-0140/implementer-install-binding-check.test.ts`; sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- e2: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0140-scratch-ignore-rule: `.claude/.scratch/WI-0140/implementer-install-binding-check.test.ts`; sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- e3: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0140-scratch-ignore-rule: `.claude/.scratch/WI-0140/implementer-install-binding-check.test.ts`; sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- e4: full-suite runs in sdlc-WI-0136-name-agents-by-work-item, sdlc-WI-0137-test-concurrency-offenders (this work item's parallel runs), sdlc-WI-0140-scratch-ignore-rule, sdlc-WI-0152-foreign-dependency-blocking; filtered runs: sdlc-WI-0140-scratch-ignore-rule: `.claude/.scratch/WI-0140/implementer-install-binding-check.test.ts`; sdlc-WI-0140-scratch-ignore-rule: `tests/install-gitignore.test.ts`.
- solo-2: full-suite runs in sdlc; filtered runs: none.
- solo-3: full-suite runs in none; filtered runs: sdlc-WI-0143-withdraw-work-items: `tests/work-item-withdraw.test.ts`.

Failed tests per run, with the first line of each failure:

- solo-1: none.
- a1:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5422 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates one canonical task and reports structured reference metrics (5491 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands audits established x-sdlc metadata conventions while allowing additional fields (125 ms): `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-LsHQez/schemas'`
  - `tests/cli.test.ts` > discovery commands documents the WI-0038 CLI response schema family and Phase 2 boundaries (51 ms): `Error: ENOENT: no such file or directory, open '/tmp/sdlc-task-validation-LsHQez/schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json'`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5374 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5269 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5375 ms): `Error: Test timed out in 5000ms.`
  - `tests/foreign-repository-hooks.test.ts` > WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content (5119 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-config-isolation.test.ts` > test Git configuration isolation WI-0068-10000000_TC-HOSTILE-GUARD passes Git-using tests in a child run under a hostile global configuration (78829 ms): `AssertionError: JSON report written to /tmp/sdlc-git-config-isolation-TGjLP2/guard-report.json`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5361 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30269 ms): `Error: Test timed out in 30000ms.`
  - `tests/test-case-correlation.test.ts` > WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts (5025 ms): `Error: Test timed out in 5000ms.`
- a2:
  - `tests/cli-parse-failure.test.ts` > mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token (5313 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5328 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates one canonical task and reports structured reference metrics (5387 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands audits established x-sdlc metadata conventions while allowing additional fields (72 ms): `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-BHxitO/schemas'`
  - `tests/cli.test.ts` > discovery commands documents the WI-0038 CLI response schema family and Phase 2 boundaries (8 ms): `Error: ENOENT: no such file or directory, open '/tmp/sdlc-task-validation-BHxitO/schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json'`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5364 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (6277 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5507 ms): `Error: Test timed out in 5000ms.`
  - `tests/foreign-repository-hooks.test.ts` > WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content (5085 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5230 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30571 ms): `Error: Test timed out in 30000ms.`
  - `tests/git.test.ts` > standalone Git library cleans the temporary index when isolated client setup fails (21 ms): `AssertionError: expected [ 'git-index-xIciuG' ] to deeply equal []`
- a3:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5330 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates one canonical task and reports structured reference metrics (5407 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands audits established x-sdlc metadata conventions while allowing additional fields (147 ms): `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-8fVERJ/schemas'`
  - `tests/cli.test.ts` > discovery commands documents the WI-0038 CLI response schema family and Phase 2 boundaries (79 ms): `Error: ENOENT: no such file or directory, open '/tmp/sdlc-task-validation-8fVERJ/schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json'`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5287 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5460 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5391 ms): `Error: Test timed out in 5000ms.`
  - `tests/foreign-repository-hooks.test.ts` > WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content (5084 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5525 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30321 ms): `Error: Test timed out in 30000ms.`
  - `tests/test-case-correlation.test.ts` > WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts (5053 ms): `Error: Test timed out in 5000ms.`
  - `tests/work-item-new-edit.test.ts` > work-item new edit WI-0051-10000000_TC-PARENT-TITLE-OPTIONAL edits without --title while work-item new still requires it (5312 ms): `Error: Test timed out in 5000ms.`
- a4:
  - `tests/cli-parse-failure.test.ts` > mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token (5392 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (6412 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates one canonical task and reports structured reference metrics (5436 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5250 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5375 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5298 ms): `Error: Test timed out in 5000ms.`
  - `tests/foreign-repository-hooks.test.ts` > WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content (5037 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5502 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30339 ms): `Error: Test timed out in 30000ms.`
  - `tests/test-case-correlation.test.ts` > WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts (5070 ms): `Error: Test timed out in 5000ms.`
- b1:
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5188 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands reports pending references in work-item validation without failing it (5129 ms): `Error: Test timed out in 5000ms.`
- b2:
  - `tests/git.test.ts` > standalone Git library cleans the temporary index when isolated client setup fails (10 ms): `AssertionError: expected [ 'git-index-A9M62z' ] to deeply equal []`
- b3:
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5397 ms): `Error: Test timed out in 5000ms.`
  - `tests/git.test.ts` > standalone Git library cleans the temporary index when isolated client setup fails (23 ms): `AssertionError: expected [ 'git-index-A5iMQv' ] to deeply equal []`
- c1:
  - `tests/claude-entry-dispatch.test.ts` > sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing (5162 ms): `Error: Test timed out in 5000ms.`
  - `tests/claude-entry-dispatch.test.ts` > sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user (5172 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli-parse-failure.test.ts` > mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token (5252 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5399 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5466 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5208 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5227 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands requires complete task results for milestone lifecycle statuses (5242 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5072 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30525 ms): `Error: Test timed out in 30000ms.`
  - `tests/test-case-correlation.test.ts` > WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts (5042 ms): `Error: Test timed out in 5000ms.`
- c2:
  - `tests/claude-entry-dispatch.test.ts` > sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing (5140 ms): `Error: Test timed out in 5000ms.`
  - `tests/claude-entry-dispatch.test.ts` > sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user (5189 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > CLI interface validates every example from every schema-registered reference type dynamically (5035 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5909 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates one canonical task and reports structured reference metrics (5298 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands audits established x-sdlc metadata conventions while allowing additional fields (54 ms): `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-7xfGL8/schemas'`
  - `tests/cli.test.ts` > discovery commands documents the WI-0038 CLI response schema family and Phase 2 boundaries (1 ms): `Error: ENOENT: no such file or directory, open '/tmp/sdlc-task-validation-7xfGL8/schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json'`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5312 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5469 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5333 ms): `Error: Test timed out in 5000ms.`
  - `tests/data-command.test.ts` > work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output (5076 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5110 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30487 ms): `Error: Test timed out in 30000ms.`
  - `tests/test-case-correlation.test.ts` > WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts (5057 ms): `Error: Test timed out in 5000ms.`
- c3:
  - `tests/claude-entry-dispatch.test.ts` > sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing (5196 ms): `Error: Test timed out in 5000ms.`
  - `tests/claude-entry-dispatch.test.ts` > sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user (5202 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (6122 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands validates one canonical task and reports structured reference metrics (5398 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands audits established x-sdlc metadata conventions while allowing additional fields (75 ms): `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-L4coAg/schemas'`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5171 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5114 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5100 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands requires complete task results for milestone lifecycle statuses (5189 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5203 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30455 ms): `Error: Test timed out in 30000ms.`
  - `tests/test-case-correlation.test.ts` > WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts (5033 ms): `Error: Test timed out in 5000ms.`
- d1:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5329 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5114 ms): `Error: Test timed out in 5000ms.`
  - `tests/git.test.ts` > standalone Git library cleans the temporary index when isolated client setup fails (38 ms): `AssertionError: expected [ 'git-index-Xyia3S' ] to deeply equal []`
- d2:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5778 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5038 ms): `Error: Test timed out in 5000ms.`
- d3:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5250 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5259 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5297 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5058 ms): `Error: Test timed out in 5000ms.`
- e1:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5401 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5940 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5332 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5164 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30174 ms): `Error: Test timed out in 30000ms.`
- e2:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5350 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5263 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5259 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5144 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30215 ms): `Error: Test timed out in 30000ms.`
- e3:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5343 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5401 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5454 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows blocked task lifecycle records with partial results (5270 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5128 ms): `Error: Test timed out in 5000ms.`
- e4:
  - `tests/cli.test.ts` > discovery commands validates every object in a complete work item (5242 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows planned task lifecycle records with omitted results (5631 ms): `Error: Test timed out in 5000ms.`
  - `tests/cli.test.ts` > discovery commands allows active task lifecycle records with null results (5172 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher routes supported hooks and rejects unknown hook names (5086 ms): `Error: Test timed out in 5000ms.`
  - `tests/git-hooks.test.ts` > unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks (30257 ms): `Error: Test timed out in 30000ms.`
- solo-2: none.
- solo-3: none.

### Diagnostic runs (not full-suite runs)

The TC-HOSTILE-GUARD failure in run a1 (group G4) gave no cause, because the test deletes its child report. To
look for one, the guard's child command was run alone with its report kept: `node node_modules/vitest/vitest.mjs
run --root <worktree> --testTimeout=60000 --config vitest.config.ts --no-file-parallelism --reporter=json
--outputFile=<file>` with the five guarded files. It ran with the suite's normal environment, not the guard's
hostile HOME, beside rounds c (diagnostic c) and d (diagnostics d1 and d2). All three passed 134 of 134 tests.
During round e, a watcher copied every `guard-report.json` from `/tmp/sdlc-git-config-isolation-*` before the
test removed it. The guard passed in all four runs of that round, so no failing child report was caught.

## Tests that also fail without overlap

None. solo-1 and solo-3 passed 768 of 769 tests each. The skipped test is the same opt-in test in both, and in
every other run. Every test that failed in an overlapping run is therefore an offender.

## Offenders

21 tests failed in at least one of the 18 overlapping runs (a1 to e4 and solo-2) and passed in solo-1 and
solo-3. "Failed in" counts the overlapping runs that test failed in, out of 18. The solo durations are those
of solo-1 and solo-3.

| # | File | Full test name | Failed in | First failure line (duration) | Solo durations | Group |
| --- | --- | --- | --- | --- | --- | --- |
| O1 | tests/git-hooks.test.ts:148 | unified Git hook dispatcher routes supported hooks and rejects unknown hook names | 14 (a1-a4, c1-c3, d1-d3, e1-e4) | `Error: Test timed out in 5000ms.` (5038 to 5525 ms) | 1164, 1122 ms | G1 |
| O2 | tests/git-hooks.test.ts:403 | unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks | 10 (a1-a4, c1-c3, e1, e2, e4) | `Error: Test timed out in 30000ms.` (30174 to 30571 ms) | 5580, 6806 ms | G1 |
| O3 | tests/cli.test.ts:1972 | discovery commands reports pending references in work-item validation without failing it | 1 (b1) | `Error: Test timed out in 5000ms.` (5129 ms) | 660, 708 ms | G1 |
| O4 | tests/claude-entry-dispatch.test.ts:291 | sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing | 3 (c1-c3) | `Error: Test timed out in 5000ms.` (5140 to 5196 ms) | 903, 901 ms | G1 |
| O5 | tests/claude-entry-dispatch.test.ts:302 | sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user | 3 (c1-c3) | `Error: Test timed out in 5000ms.` (5172 to 5202 ms) | 762, 861 ms | G1 |
| O6 | tests/cli-parse-failure.test.ts:279 | mutating commands WI-0058-10000000_TC-MUTATING-POSITIVE-CONTROL mutates with the same invocations minus the invalid token | 3 (a2, a4, c1) | `Error: Test timed out in 5000ms.` (5252 to 5392 ms) | 957, 1030 ms | G1 |
| O7 | tests/cli.test.ts:1214 | CLI interface validates every example from every schema-registered reference type dynamically | 1 (c2) | `Error: Test timed out in 5000ms.` (5035 ms) | 503, 777 ms | G1 |
| O8 | tests/cli.test.ts:1482 | discovery commands validates every object in a complete work item | 14 (a1-a4, c1-c3, d1-d3, e1-e4) | `Error: Test timed out in 5000ms.` (5242 to 6412 ms) | 1042, 1023 ms | G1 |
| O9 | tests/cli.test.ts:1511 | discovery commands validates one canonical task and reports structured reference metrics | 6 (a1-a4, c2, c3) | `Error: Test timed out in 5000ms.` (5298 to 5491 ms) | 977, 592 ms | G1 |
| O10 | tests/cli.test.ts:1592 (`it.each`, first row) | discovery commands allows planned task lifecycle records with omitted results | 12 (a1-a4, c1-c3, d3, e1-e4) | `Error: Test timed out in 5000ms.` (5171 to 5940 ms) | 1106, 1288 ms | G1 |
| O11 | tests/cli.test.ts:1592 (`it.each`, second row) | discovery commands allows active task lifecycle records with null results | 12 (a1-a4, c1-c3, d3, e1-e4) | `Error: Test timed out in 5000ms.` (5114 to 6277 ms) | 940, 1340 ms | G1 |
| O12 | tests/cli.test.ts:1592 (`it.each`, third row) | discovery commands allows blocked task lifecycle records with partial results | 10 (a1-a4, b1, b3, c1-c3, e3) | `Error: Test timed out in 5000ms.` (5100 to 5507 ms) | 629, 1103 ms | G1 |
| O13 | tests/cli.test.ts:1608 | discovery commands requires complete task results for milestone lifecycle statuses | 2 (c1, c3) | `Error: Test timed out in 5000ms.` (5189, 5242 ms) | 446, 572 ms | G1 |
| O14 | tests/data-command.test.ts:371 | work-item and task data commands WI-0045-10000000_TC-JSON-LOSSLESS preserves complete selected objects in machine output | 1 (c2) | `Error: Test timed out in 5000ms.` (5076 ms) | 535, 526 ms | G1 |
| O15 | tests/foreign-repository-hooks.test.ts:214 | WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content | 4 (a1-a4) | `Error: Test timed out in 5000ms.` (5037 to 5119 ms) | 605, 646 ms | G1 |
| O16 | tests/test-case-correlation.test.ts:498 | WI-0089 selective command module loading WI-0089-10000000_TC-START-LOADS-OWN-GROUP imports only the invoked command group when the built CLI starts | 6 (a1, a3, a4, c1-c3) | `Error: Test timed out in 5000ms.` (5025 to 5070 ms) | 648, 695 ms | G1 |
| O17 | tests/work-item-new-edit.test.ts:241 | work-item new edit WI-0051-10000000_TC-PARENT-TITLE-OPTIONAL edits without --title while work-item new still requires it | 1 (a3) | `Error: Test timed out in 5000ms.` (5312 ms) | 398, 312 ms | G1 |
| O18 | tests/git.test.ts:246 | standalone Git library cleans the temporary index when isolated client setup fails | 4 (a2, b2, b3, d1) | `AssertionError: expected [ 'git-index-xIciuG' ] to deeply equal []` (10 to 38 ms; another directory name each time) | 2, 5 ms | G2 |
| O19 | tests/cli.test.ts:1524 | discovery commands audits established x-sdlc metadata conventions while allowing additional fields | 5 (a1-a3, c2, c3) | `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-LsHQez/schemas'` (54 to 147 ms) | 36, 38 ms | G3 |
| O20 | tests/cli.test.ts:1545 | discovery commands documents the WI-0038 CLI response schema family and Phase 2 boundaries | 4 (a1-a3, c2) | `Error: ENOENT: no such file or directory, open '/tmp/sdlc-task-validation-LsHQez/schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json'` (1 to 79 ms) | 17, 2 ms | G3 |
| O21 | tests/git-config-isolation.test.ts:141 | test Git configuration isolation WI-0068-10000000_TC-HOSTILE-GUARD passes Git-using tests in a child run under a hostile global configuration | 1 (a1) | `AssertionError: JSON report written to /tmp/sdlc-git-config-isolation-TGjLP2/guard-report.json`, then `: expected 1 to be +0` at line 149 (78829 ms) | 17419, 21087 ms | G4 |

## Offenders recorded by non-complete work items

These are the work items not complete at `4a855b41` whose requests name a test failing under concurrent suite
load. Each test they name is an offender above. Every one of them also failed in this report's overlapping runs.

| Work item (status) | Test it records as failing under load | Offender |
| --- | --- | --- |
| WI-0104 (active) | tests/git-hooks.test.ts `exercises work-item start and task-processing branch enforcement through installed hooks`; `routes supported hooks and rejects unknown hook names` | O2, O1 |
| WI-0105 (active) | tests/git.test.ts `cleans the temporary index when isolated client setup fails` | O18 |
| WI-0106 (active) | tests/cli.test.ts `reports pending references in work-item validation without failing it`; tests/claude-entry-dispatch.test.ts `refuses the whole request when any path fails a deterministic check, and records nothing` | O3, O4 |
| WI-0108 (active) | the WI-0104, WI-0105 and WI-0106 tests above, and tests/data-command.test.ts `WI-0045 TC-JSON-LOSSLESS` | O1 to O4, O18, O14 |
| WI-0115 (active) | tests/git-config-isolation.test.ts WI-0068-10000000_TC-HOSTILE-GUARD | O21 |

WI-0122, WI-0128, WI-0131 and WI-0144 also mention suite failures under load. They name no test, or only the
WI-0104 and WI-0106 timeouts. WI-0122 and WI-0131 mention WI-0050 FIND-012, which was fixed in complete
WI-0050. A search of the request and record of every non-complete work item at `4a855b41` for the
uncovered members (their marker ids, title fragments, `inDirectory` and `hostileChildEnvironment`) found
only WI-0108 (O14) and WI-0115 (O21). Other matches name only the files, in work items about other features.

## Groups, causes and solutions

### G1: fixed time limits that a shared CPU outruns

- **Members:** O1 to O17.
- **Cause:** each member runs under a fixed per-test time limit sized for a host with nothing else running:
  vitest's default 5000 ms, because `vitest.config.ts` sets no `testTimeout` and the member's test or
  `describe` sets none, or the explicit 30000 ms of `tests/git-hooks.test.ts:468` for O2. Its work is many
  git and node child processes, or a whole work-item validation that copies the schema registry into a
  temporary directory. In the solo runs the members took 312 to 1340 ms (O2: 5580 and 6806 ms). Other suites
  sharing the CPU stretch that work past the limit: more than 5000 ms (O2: more than 30000 ms) in the failing
  runs, at least 3.8 times the slower solo duration.
- **Responsible code:** `vitest.config.ts` (no `testTimeout`), and the member tests in tests/git-hooks.test.ts,
  tests/cli.test.ts, tests/claude-entry-dispatch.test.ts, tests/cli-parse-failure.test.ts,
  tests/data-command.test.ts, tests/foreign-repository-hooks.test.ts, tests/test-case-correlation.test.ts and
  tests/work-item-new-edit.test.ts, at the lines in the offender table.
- **Solution:** give each member, or its `describe` block, a time limit sized from its slowest duration
  measured in full-suite runs that other full-suite runs overlap: at least ten times that duration, the rule
  the WI-0104 and WI-0106 branches use. Or reduce the member's work so that it fits its limit (fewer child
  processes, one schema-registry copy per file). A test that hangs still fails visibly at its limit. No test is
  skipped, removed or retried, and nothing limits how many suites run at once.
- **Work items:** O1 and O2 are covered by **WI-0104**, and O3 and O4 by **WI-0106**. Their requests name them.
  O5 to O17 are covered by the filed **WI-0209**. The group is partly covered, so one new item covers exactly
  the members that WI-0104 and WI-0106 do not name.

### G2: assertions on the host's shared temporary directory

- **Members:** O18.
- **Cause:** the test lists `git-index-*` entries in `os.tmpdir()`, the system temporary directory that every
  process on the host shares, before and after a failing `commitToBranch` call, and expects no new entry.
  Every other `commitToBranch` call creates one there (`src/git/git.ts:241`,
  `mkdtemp(join(tmpdir(), 'git-index-'))`). Such calls come from other workers of the same suite and from other
  suites on the host, so the test sees their directories.
- **Responsible code:** `tests/git.test.ts:246` to `:255`, with `src/git/git.ts:241`.
- **Solution:** assert on the directory this call created, and only on it, for example by capturing its path
  or by giving the call a temporary directory only the test owns. The assertion still fails when the cleanup
  in `commitToBranch` is removed.
- **Work items:** covered completely by **WI-0105**, whose request names O18 and this solution. No new item.

### G3: a timed-out test leaves the working directory in a deleted fixture

- **Members:** O19, O20.
- **Cause:** `inDirectory` (`tests/cli.test.ts:63`) calls `process.chdir` into a temporary fixture repository
  and changes back only when its callback finishes. When O9 times out, vitest starts the next test while O9's
  callback still runs, so the process-wide working directory is still O9's fixture. The file's `afterEach`
  (`tests/cli.test.ts:156`) deletes that directory, and O19 and O20 resolve the repository's files against
  `process.cwd()`, a directory that no longer exists. Both failed only in runs where O9 timed out (O9 failed
  in a1 to a4, c2 and c3; O19 in a1 to a3, c2 and c3; O20 in a1 to a3 and c2), and the path in their errors
  is O9's fixture (`sdlc-task-validation-*`).
- **Responsible code:** `tests/cli.test.ts:63` (`inDirectory`), `:156` (`afterEach`), and the
  `process.cwd()` reads at `:1526`, `:1537`, `:1552` and `:1558`.
- **Solution:** resolve the repository root once from the test file's location
  (`fileURLToPath(new URL('..', import.meta.url))`) instead of `process.cwd()` in the tests that read the
  repository's files. Run the in-process CLI without `process.chdir`, or have the test's cleanup wait for its
  callback, so that a timed-out test cannot change the working directory or files of the tests after it. This
  removes the dependence even when a later timeout happens; G1 removes only the trigger.
- **Work items:** no non-complete work item names O19 or O20. Filed: **WI-0210**.

### G4: a guard that passes only if a nested run of five files passes

- **Members:** O21.
- **Cause:** TC-HOSTILE-GUARD starts a nested vitest run of the five files in `GUARDED_FILES`
  (`tests/git-config-isolation.test.ts:20`) and passes only when every child test passes, so it inherits every
  concurrency dependence of those files. The child runs in the host's shared temporary directory and on the
  shared CPU, and its files include O18's test, which asserts on that directory (G2). That this was the child
  test that failed in a1 is inferred, not observed: the child report was deleted (WI-0115 is about exactly
  that), and none of the three diagnostic child runs, nor the guard in rounds b to e, failed.
- **Responsible code:** `tests/git-config-isolation.test.ts:82` (`hostileChildEnvironment`, which passes the
  host's `TMPDIR` on to the child) and `:88` to `:117` (the child runs).
- **Solution:** first establish the failing child test, through WI-0115's failure summary or a kept child
  report under overlapping runs. Then give the child runs a private temporary directory: set `TMPDIR` in the
  child environment to a directory inside the test's own `scratch`. Then no child test lists, or competes
  for, entries that other processes create. If the established cause is a different shared resource or a
  time limit, remove that dependence in the child run instead. The guard keeps every assertion.
- **Work items:** WI-0115 names O21 but only makes its failure readable; it does not remove the dependence.
  Filed: **WI-0211**.

## Coverage

| Group | Members | Covering non-complete work items (at `4a855b41`) | Filed request-only work item |
| --- | --- | --- | --- |
| G1 | O1 to O17 | WI-0104 (O1, O2), WI-0106 (O3, O4) | WI-0209 (O5 to O17) |
| G2 | O18 | WI-0105 (O18) | none |
| G3 | O19, O20 | none | WI-0210 |
| G4 | O21 | none (WI-0115 names it, but only for diagnostics) | WI-0211 |

Every offender is covered by exactly one work item. No filed item names a member that a covering item names,
and no two filed items cover the same group.

## Findings

- **F1: WI-0106 names a class of tests, but only two tests by name.** Its required behavior covers "the tests
  in tests/cli.test.ts and tests/claude-entry-dispatch.test.ts that spawn processes or run whole CLI
  validations". Its branch (commit aaf5c1cd, under review) puts every `describe` block of both files under a
  120000 ms limit. That fix would also cover O5 and O7 to O13. This report counts a member as covered only
  when a request names it, so those members are in WI-0209. WI-0209 says that if WI-0106 lands first, those
  members need only a check under overlapping runs.
- **F2: one group, several covering work items.** The test strategy assumes one covering item per group. G1
  is covered by two existing items (WI-0104 and WI-0106) and one filed item. Each member still maps to exactly
  one work item.
- **F3: WI-0108 does not cover any offender.** It limits how many gate runs execute at once, the kind of
  solution WI-0137_REQ_002_AC_001 excludes, and its scope forbids changing any test. O14, which only WI-0108
  names, is in WI-0209.
- **F4: the cause of O21 was not observed** (see G4). WI-0211 must establish it first.
- **F5: no fully quiet window.** The solo runs had no other full-suite run, but other agents' single-file runs
  overlapped them. The overlap counts include this work item's own parallel runs as well as other agents'
  suites.
- **Limitation: load-dependent failures are probabilistic.** The 18 overlapping runs show which tests failed
  in them, not that no other test can fail under load. Members that failed once (O3, O7, O14, O17, O21) sit
  nearer their limit than the runs show. Tests that never failed here can still be close to theirs.
