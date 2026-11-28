# Read dispatch classification data with fewer git processes

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-05. The grouping is documented in section "G-05" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: Dispatch classification starts a separate synchronous git process for every lookup, and every orchestrator state command classifies the whole repository again.

Responsible code: .claude/scripts/sdlc-dispatch-preview.mjs `classifyRepository` reads every work-item record, task list, and branch history with its own `git show`, `git ls-tree`, `git log`, and `git rev-list` process through .claude/scripts/sdlc-orchestrator-lib.mjs `git` (execFileSync), and `commonDirectory` in the same library runs `git rev-parse --git-common-dir` again for every state, claim, and lock read. .claude/scripts/sdlc-orchestrator-state.mjs calls `classifyRepository` in each invocation.

How the members reach it: tests/claude-entry-dispatch.test.ts calls `classifyRepository` in process (`classify`) and runs the state script as a child process (`state`).

Evidence:

- Process trace (X-TRACE) of tests/claude-entry-dispatch.test.ts: 2688 classification git processes (1335 from in-process classification, 1353 started by 23 state-script processes, on average 59 and up to 111 per state invocation); 548 of them are `rev-parse --git-common-dir`.
- Unit costs (X-UNIT, X-FIXTURE): one git process 1.33 to 1.4 ms from a vitest worker; one Node start 13.2 ms.

Estimated attributable time: 3522.6 ms over the 7 member tests and 4066.8 ms over the 1 member files (state-script processes x 13.2 ms + classification git processes (in-process, excluding the fixture commits, and children of the state script) x 1.4 ms; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-05 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	1986.8	1106.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing
test	1404.8	512.2	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests records every requested path, then lists the item for the scope-request reviewer with those paths
test	1262.8	247.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds
test	1137.5	604.2	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user
test	810.5	403.0	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests during rework returns an approved rework item to an implementer when the task was set back to active
test	738.0	357.6	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a rebase sends a rebased, completed work item back to review until a review commit lands on the rebased tip
test	621.8	291.0	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a branch is rewritten again keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review
file	10261.2	4066.8	tests/claude-entry-dispatch.test.ts	-
```

## Required behavior

Remove or reduce this root cause: dispatch classification starts a separate synchronous git process for every lookup, and every orchestrator state command classifies the whole repository again. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Every classification, stage, and state-command result must stay the same.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	1986.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests refuses the whole request when any path fails a deterministic check, and records nothing
test	1404.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests records every requested path, then lists the item for the scope-request reviewer with those paths
test	1262.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry dispatch preview returns to review after rework, and asks the user after three review rounds
test	1137.5	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests returns an approved request to the implementer and sends a rejected one to the user
test	810.5	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry scope requests during rework returns an approved rework item to an implementer when the task was set back to active
test	738.0	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a rebase sends a rebased, completed work item back to review until a review commit lands on the rebased tip
test	621.8	tests/claude-entry-dispatch.test.ts	sdlc-claude-entry re-review after a branch is rewritten again keeps a request whose tip left the branch until it is cleared, and routes a rebased handoff to review
file	10261.2	tests/claude-entry-dispatch.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): .claude/scripts/sdlc-dispatch-preview.mjs, .claude/scripts/sdlc-orchestrator-lib.mjs, .claude/scripts/sdlc-orchestrator-state.mjs, tests/claude-entry-dispatch.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0002 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0003 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0004 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0005 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0007 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0008 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0009 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0010 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0011 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0012 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0014 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0016 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0017 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0018 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0019 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0020 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0021 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0022 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0023 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts
- WI-0025 (implemented), ownedPaths `tests/`: tests/claude-entry-dispatch.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
