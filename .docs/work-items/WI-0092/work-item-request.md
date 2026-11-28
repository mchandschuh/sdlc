# Check agent-guard cases without one guard process per case

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-06. The grouping is documented in section "G-06" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: The agent-guard tests start one guard Node process per checked command, and each process resolves the repository with four git processes.

Responsible code: tests/agent-definitions.test.ts `runGuard` (and the shell-driven symlink case) runs `node .claude/hooks/sdlc-agent-guard.mjs <role>` once per (role, command) case; in .claude/hooks/sdlc-agent-guard.mjs, `repository()` runs `git rev-parse --show-toplevel`, `--git-dir`, `--git-common-dir`, and `git symbolic-ref` for each invocation.

How the members reach it: The members are the guard tests of tests/agent-definitions.test.ts.

Evidence:

- Process trace (X-TRACE) of tests/agent-definitions.test.ts: 138 guard processes with 551 git children (35 guard processes in `blocks pushing, hook bypass, stash, and tag creation for every role`).
- Unit costs (X-UNIT, X-FIXTURE): one Node start 13.2 ms; one git process 1.4 ms.

Estimated attributable time: 1784.4 ms over the 4 member tests and 2593.0 ms over the 1 member files (guard processes x 13.2 ms + their git children x 1.4 ms; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-06 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	1740.5	618.8	tests/agent-definitions.test.ts	sdlc agent guard blocks pushing, hook bypass, stash, and tag creation for every role
test	924.6	513.2	tests/agent-definitions.test.ts	sdlc agent guard lets agents rebase their own branch onto master, but never with the stash, -i, or --exec
test	729.1	288.0	tests/agent-definitions.test.ts	sdlc agent guard runs through a symlinked ~/.claude/agents directory using each definition's exact hook command
test	727.7	364.4	tests/agent-definitions.test.ts	sdlc agent guard limits the scope-request reviewer to committing its work item's task records on the context branch
file	6720.8	2593.0	tests/agent-definitions.test.ts	-
```

## Required behavior

Remove or reduce this root cause: the agent-guard tests start one guard Node process per checked command, and each process resolves the repository with four git processes. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Every (role, command) case the guard tests check today must still be checked against the guard's real decision logic, with the same expected allow or block result.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	1740.5	tests/agent-definitions.test.ts	sdlc agent guard blocks pushing, hook bypass, stash, and tag creation for every role
test	924.6	tests/agent-definitions.test.ts	sdlc agent guard lets agents rebase their own branch onto master, but never with the stash, -i, or --exec
test	729.1	tests/agent-definitions.test.ts	sdlc agent guard runs through a symlinked ~/.claude/agents directory using each definition's exact hook command
test	727.7	tests/agent-definitions.test.ts	sdlc agent guard limits the scope-request reviewer to committing its work item's task records on the context branch
file	6720.8	tests/agent-definitions.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): .claude/hooks/sdlc-agent-guard.mjs, tests/agent-definitions.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0002 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0003 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0004 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0005 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0007 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0008 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0009 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0010 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0011 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0012 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0014 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0016 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0017 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0018 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0019 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0020 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0021 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0022 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0023 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts
- WI-0025 (implemented), ownedPaths `tests/`: tests/agent-definitions.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
