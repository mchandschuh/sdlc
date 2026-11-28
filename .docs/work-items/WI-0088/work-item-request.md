# Stop starting Node for Git hook events that have no handler

## Observed need

Found by WI-0062 (review of `npm run test` performance), root-cause grouping G-02. The grouping is documented in section "G-02" under "Root-cause groupings" of .docs/work-items/WI-0062/test-performance-report.md, with its evidence, member list, and estimates; the per-run timings are in .docs/work-items/WI-0062/test-timings.json (both on branch WI-0062-test-suite-performance-review until it is merged into master). The labels X-TRACE, X-UNIT, X-FIXTURE, X-CLI-STARTUP, and E1 to E3 below name the diagnostic experiments described in the report's "Diagnostic experiments" section. The suite was measured at master commit b59eac93104cd4e800e94a04074a919aabd0c4d6 with Node.js 24.21.0 and vitest 2.1.9 on 18 logical CPUs; the medians below are over three runs with no other vitest process running.

Root cause: Every Git hook event in a repository with the sdlc hooks installed starts a Node process, including the 25 hooks whose handler does nothing.

Responsible code: scripts/install.mjs: `installHooks` writes, through `managedBlock`, a wrapper for every name in `ALL_GIT_HOOKS` (scripts/git_hooks.mjs, 28 names) that always runs `node scripts/git_hooks.mjs dispatch <hook>`. In scripts/git_hooks.mjs, 25 handlers return 0 without doing anything (for example `referenceTransaction`, `postIndexChange`, `prepareCommitMsg`, `commitMsg`, `postCommit`, `postCheckout`); only `preCommit`, `prePush`, and `postMerge` do work. Besides pre-commit, a `git commit` in a hooked repository fires reference-transaction, post-index-change, prepare-commit-msg, commit-msg, and post-commit.

How the members reach it: Members install the hooks with `scripts/install.mjs --hooks` into temporary repositories and then commit, switch, or update refs there (tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts, tests/foreign-repository-hooks.test.ts).

Evidence:

- Process trace (X-TRACE): 1378 dispatcher processes in the suite, 1251 of them for hooks with an empty handler (reference-transaction 626, post-index-change 309, prepare-commit-msg 92, post-commit 92, commit-msg 73, post-checkout 21, 19 other hooks 2 each); median wall time 13 ms each; none of them started a child process.
- Unit cost (X-UNIT, inside a vitest worker, median of 30): one no-op dispatch (`node scripts/git_hooks.mjs dispatch reference-transaction prepared`) 15.3 ms.
- Timed experiment E3 (temporary clone, scripts/install.mjs changed so that the managed block of the 25 no-op hooks is `:` instead of the node call; each file run 3 times in both clones; sums of per-test medians over the tests that passed in both): tests/planning-branch-commits.test.ts 4486 -> 901 ms (6 tests), tests/git-hooks.test.ts 18194 -> 9156 ms (21 tests), tests/precommit-trace-enforcement.test.ts 15393 -> 10016 ms (20 tests), tests/foreign-repository-hooks.test.ts 2110 -> 1062 ms (6 tests). Three wrapper-content tests failed in the experiment clone because they assert the uniform wrapper (see the filed request).

Estimated attributable time: 17380.8 ms over the 37 member tests and 19140.3 ms over the 4 member files (no-op dispatcher processes in the window x 15.3 ms; estimates from isolated runs, the suite medians also include parallel load).

Members (kind, baseline median ms, estimate for G-02 in ms, file, full test name). A test or file is a member when this cause accounts for at least 100 ms of it, or is its largest identified cause:

```text
test	6944.4	994.5	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2351.9	1346.4	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches blocks any staged path outside the work item's own directory, and names it
test	2221.8	765.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	612.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	1040.4	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	198.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	765.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	856.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1353.2	535.5	tests/git-hooks.test.ts	unified Git hook dispatcher executes every actual installed hook wrapper and forwards the wrapper boundary
test	1338.0	382.5	tests/git-hooks.test.ts	unified Git hook dispatcher routes supported hooks and rejects unknown hook names
test	1327.3	321.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1246.2	734.4	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY commits a brand-new request-only work-item directory
test	1217.8	856.8	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches still keeps task-record revisions off other branches
test	1135.0	153.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-VALID-MARKER-COMMIT commits a marker for a defined test case
test	1099.6	459.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	1069.4	336.6	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA checks consumer package, work-item, and tag data in pre-push
test	1049.2	459.0	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches allows new and revised records inside the work item's own directory
test	1008.8	474.3	tests/git-hooks.test.ts	unified Git hook dispatcher skips unrelated commits and validates each staged work item once
test	970.5	321.3	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI validates staged consumer work items with the CLI beside the dispatcher
test	970.1	428.4	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	936.8	168.3	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC runs pass-through hooks and a normal commit in the consumer repository
test	814.8	183.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	798.6	443.7	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT commits an edit to a request-only work item through the installed hooks and the real CLI
test	790.3	198.9	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	739.2	474.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED keeps validating a work item that has work-item.json
test	714.5	397.8	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-HEADING-REJECTIONS blocks request-only commits whose request lacks a level-one heading
test	701.0	183.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	675.6	153.0	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration
test	673.5	474.3	tests/planning-branch-commits.test.ts	branch policy for <ID>-planning accepts the work item's planning branch as a planning context and no other work item's
test	659.3	459.0	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-INDEX-CLASSIFICATION classifies from the index and ignores an uncommitted work-item.json draft
test	649.5	474.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED blocks a staged deletion of work-item.json while the request remains
test	645.3	443.7	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-VALIDATION-SKIPPED skips validation for a request-only work item even when validation would fail
test	566.5	153.0	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content
test	559.5	306.0	tests/git-hooks.test.ts	unified Git hook dispatcher runs preserved unmanaged hook content before a valid work-item commit
test	530.5	153.0	tests/git-hooks.test.ts	unified Git hook dispatcher installs executable uniform wrappers idempotently and preserves existing content
test	526.7	336.6	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-MIXED-COMMIT validates only the qualified work item in a mixed commit
test	521.1	336.6	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches checks both sides of a rename
file	21878.3	8307.9	tests/git-hooks.test.ts	-
file	20595.8	5722.2	tests/precommit-trace-enforcement.test.ts	-
file	6263.9	3779.1	tests/planning-branch-commits.test.ts	-
file	5392.5	1331.1	tests/foreign-repository-hooks.test.ts	-
```

## Required behavior

Remove or reduce this root cause: every Git hook event in a repository with the sdlc hooks installed starts a Node process, including the 25 hooks whose handler does nothing. Keep every member test's assertions and coverage: no member test may be deleted, skipped, or weakened, and each must still make every assertion it makes today. Three existing tests assert that every hook gets the same wrapper that calls the dispatcher: tests/git-hooks.test.ts "unified Git hook dispatcher installs executable uniform wrappers idempotently and preserves existing content", and tests/foreign-repository-hooks.test.ts "WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-WRAPPER-PATH references the dispatcher beside the running installer in every hook" and "WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration". They failed in the WI-0062 experiment that replaced the no-op wrappers by `:`. A fix must keep what they protect (idempotent installation, preserved unmanaged hook content, the dispatcher path beside the installer, identical wrappers across invocation forms); if the wrapper contract itself changes, change these tests only as far as the new contract requires and record that as a decision of the work item. Hooks that do work today (pre-commit, pre-push, post-merge) must keep running their handlers.

Baseline medians in ms at b59eac93104cd4e800e94a04074a919aabd0c4d6 (kind, median, file, full test name):

```text
test	6944.4	tests/git-hooks.test.ts	unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through installed hooks
test	2351.9	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches blocks any staged path outside the work item's own directory, and names it
test	2221.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-COMPLETE allows complete transitions and leaves non-enforcing changes unchecked
test	2185.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRIGGER-SCOPE runs the check only when a task record or marker line is staged
test	1946.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded
test	1804.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-TRANSITION-MISSING-MARKER blocks every enforcing transition with a missing required marker
test	1717.7	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-NON-SDLC-CONSUMER never blocks repositories without test-strategy tasks
test	1705.4	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-HISTORICAL-GAPS allows unrelated commits in a repository with historical gaps
test	1353.2	tests/git-hooks.test.ts	unified Git hook dispatcher executes every actual installed hook wrapper and forwards the wrapper boundary
test	1338.0	tests/git-hooks.test.ts	unified Git hook dispatcher routes supported hooks and rejects unknown hook names
test	1327.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-BOUNDARY reports the same line outside a fence and in source files
test	1246.2	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-NEW-REQUEST-ONLY-DIRECTORY commits a brand-new request-only work-item directory
test	1217.8	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches still keeps task-record revisions off other branches
test	1135.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-VALID-MARKER-COMMIT commits a marker for a defined test case
test	1099.6	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-MARKDOWN-FENCE-EXEMPT ignores marker-shaped lines inside Markdown fences
test	1069.4	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PREPUSH-DATA checks consumer package, work-item, and tag data in pre-push
test	1049.2	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches allows new and revised records inside the work item's own directory
test	1008.8	tests/git-hooks.test.ts	unified Git hook dispatcher skips unrelated commits and validates each staged work item once
test	970.5	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-PRECOMMIT-CLI validates staged consumer work items with the CLI beside the dispatcher
test	970.1	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-LINKED-WORKTREE checks commits made in a linked worktree
test	936.8	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-FOREIGN-WRAPPER-EXEC runs pass-through hooks and a normal commit in the consumer repository
test	814.8	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-DUPLICATE-MARKER-BLOCKED blocks a second marker for one test case
test	798.6	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-REAL-CLI-REQUEST-EDIT commits an edit to a request-only work item through the installed hooks and the real CLI
test	790.3	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-REQUIRED-MARKER-DELETED blocks deleting a required marker unless its definition goes too
test	739.2	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-QUALIFIED-STILL-VALIDATED keeps validating a work item that has work-item.json
test	714.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-HEADING-REJECTIONS blocks request-only commits whose request lacks a level-one heading
test	701.0	tests/precommit-trace-enforcement.test.ts	WI-0059 pre-commit test-case trace enforcement WI-0059-10000000_TC-INDEX-NOT-WORKTREE evaluates completeness on the index, not the working tree
test	675.6	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-CWD-CONFIG-INDEPENDENCE writes identical wrappers across invocation forms and configuration
test	673.5	tests/planning-branch-commits.test.ts	branch policy for <ID>-planning accepts the work item's planning branch as a planning context and no other work item's
test	659.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-INDEX-CLASSIFICATION classifies from the index and ignores an uncommitted work-item.json draft
test	649.5	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-WORK-ITEM-JSON-DELETION-BLOCKED blocks a staged deletion of work-item.json while the request remains
test	645.3	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-VALIDATION-SKIPPED skips validation for a request-only work item even when validation would fail
test	566.5	tests/foreign-repository-hooks.test.ts	WI-0053 hooks installed into a foreign repository WI-0053-10000000_TC-REINSTALL-STALE-BLOCK replaces a stale cwd-derived block idempotently and keeps unmanaged content
test	559.5	tests/git-hooks.test.ts	unified Git hook dispatcher runs preserved unmanaged hook content before a valid work-item commit
test	530.5	tests/git-hooks.test.ts	unified Git hook dispatcher installs executable uniform wrappers idempotently and preserves existing content
test	526.7	tests/git-hooks.test.ts	pre-commit request-only work items WI-0049-10000000_TC-MIXED-COMMIT validates only the qualified work item in a mixed commit
test	521.1	tests/planning-branch-commits.test.ts	commits on <ID>-planning branches checks both sides of a rename
file	21878.3	tests/git-hooks.test.ts	-
file	20595.8	tests/precommit-trace-enforcement.test.ts	-
file	6263.9	tests/planning-branch-commits.test.ts	-
file	5392.5	tests/foreign-repository-hooks.test.ts	-
```

Verify the fix against these baseline medians. Measurement procedure, as in WI-0062: run the complete `npm run test` at least three times, one at a time, with no other vitest process running on the machine (check `ps -eo args=` for `node (vitest)` processes before, during, and after each run, and discard overlapped runs), with the vitest JSON reporter for per-test durations and a reporter that records each file's `setupDuration + collectDuration + result.duration` for per-file durations. Take the median per test and per file over the used runs and report it beside the baseline for every member, together with the count that the evidence above names for this cause before and after the fix. Timings from another machine are compared by their ratio to an unchanged file such as tests/data-path.test.ts, not by absolute value.

## Scope limits

Files in scope (every member test file, the responsible file, and the helper files named above): scripts/git_hooks.mjs, scripts/install.mjs, tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts.

Other work items that were non-complete on master when this request was filed and whose task ownedPaths include one of these files (a directory ownedPath includes every file below it; coordinate with them and do not edit their records):

- WI-0001 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0002 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0003 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0004 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0005 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0006 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0007 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0008 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0009 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0010 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0011 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0012 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0014 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0015 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0016 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0017 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0018 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0019 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0020 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0021 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0022 (implemented), ownedPaths `scripts/`, `tests/`: scripts/git_hooks.mjs, scripts/install.mjs, tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0023 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0025 (implemented), ownedPaths `tests/`: tests/foreign-repository-hooks.test.ts, tests/git-hooks.test.ts, tests/planning-branch-commits.test.ts, tests/precommit-trace-enforcement.test.ts
- WI-0061 (planned), ownedPaths `tests/git-hooks.test.ts`: tests/git-hooks.test.ts

Fix only this root cause. Do not change unrelated behavior, do not remove or weaken tests, do not edit dependencies under node_modules, and do not address the other WI-0062 groupings here; each has its own work item.
