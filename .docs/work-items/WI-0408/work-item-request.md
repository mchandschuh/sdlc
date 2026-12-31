---
title: "Migrate the request filer, the merge train and the branch refresher to sdlc orchestrator commands"
priority: medium
authoredBy: sdlc-implementer WI-0292
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0407
  - WI-0160
  - WI-0230
  - WI-0240
  - WI-0271
  - WI-0310
  - WI-0316
  - WI-0329
  - WI-0336
  - WI-0342
  - WI-0346
  - WI-0348
  - WI-0372
  - WI-0382
  - WI-0389
---

## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29. This request joins 3 migrations that were drafted
separately, because each alone is a small, behavior-preserving move and they change the same files. The parts below keep
their own evidence.

## Required behavior

- Everything the parts below require, in one work item.
- The work item is a migration: the commands do what the scripts do on master when the work item starts, with the same
  options, output and exit statuses. It adds, removes and changes no behavior.
- Where two parts each defer the same decision (for example whether a forwarding script remains), the plan makes it once.

## Scope limits

- The scope limits of every part below apply.

## Part 1: Add sdlc orchestrator file-requests in place of sdlc-request-filer.mjs

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-request-filer.mjs`, destination `sdlc`, proposed command `sdlc orchestrator file-requests`. Its rationale: it
is the only process that commits approved work-item requests and already runs `work-item new` through the CLI, which is work-item
management in any repository, and the dispatcher runs it as a Monitor by script path. `inventory.md` describes it: it watches only
`accepted/` of `<main checkout>/.claude/.scratch/sdlc-work-item-new/`, moves a draft whose header does not parse to `failed/` with its
reason, files each valid draft by running `cli.js work-item new` in the main checkout (the draft's title, priority, `requestedBy` as
`--authored-by`, `fromRepository` and its body), replaces the request commit on master by one with the same tree and parent whose
message adds the line `Request-Draft: <key>` and the configured trailer, deletes the draft, undoes a failed filing, holds the
main-checkout lock as `sdlc-request-filer` during a pass, and prints one outcome line per draft (`filed <key> as <WI> at <sha>`,
`failed <key>: <reason>`, `waiting for lock`). It exports `filingPass`.

### Required behavior

Script and command: `.claude/scripts/sdlc-request-filer.mjs` becomes `sdlc orchestrator file-requests [--repository <path>]
[--interval <seconds>] [--once]`.

What the command does that the script does today: everything above, with the same filing rules of `SKILL.md` section 3.8: it
files only while neither the integrator lock nor the main-checkout lock is held, needs the main checkout on `master` with no change
to a tracked file, never files a draft that is not in `accepted/`, prints a line only when it differs from the previous pass when it
runs as a monitor, and with `--once` runs one pass (the form the tests use). The lock owner name `sdlc-request-filer`, which the
dispatch classification reads (`REQUEST_FILER` in `src/core/work-item-dispatch-agents.ts`), the `Request-Draft: <key>` line, the
trailer and the outcome lines are unchanged. It calls the work-item intake as package code (the `work-item new` implementation)
instead of spawning `cli.js`, or spawns the installed CLI; the work item says which, and the filing, the `git commit-tree` and
`git update-ref` rewrite, and the undo of a failed filing keep their current behavior. It uses the draft queue and lock helpers as
package code that the first draft of this series provides.

Places that run the script and must run the command instead:

- The dispatcher definition `.claude/agents/sdlc-claude-entry.md`, start-up step 3 ("Start a second Monitor on `node
  SCRIPTS/sdlc-request-filer.mjs`"), in the form that works in a bundle session (`sdlc orchestrator file-requests`) and in a launch
  from a checkout (`node <sdlc>/bin/cli.js orchestrator file-requests`). `tests/agent-definitions.test.ts` pins that text.
- `.claude/agents/sdlc-integrator.md`, which names the filer where it lists the processes that change the primary branch, and the
  agent guard `.claude/hooks/sdlc-agent-guard.mjs`, whose comments and rule for writing drafts name the script (every role may write
  a new draft into `requires-approval/`; the file name of the filer is not matched by a rule of its own, which the work item
  confirms before it edits the guard).
- `.claude/scripts/sdlc-orchestrator-lib.mjs` and `.claude/scripts/sdlc-orchestrator-state.mjs` (the `request` subcommand) document
  that the filer files what `request approve` moves; those texts name the command.
- `SKILL.md` section 3.8 ("Request drafts and the request filer") and section 5, where the filer's invocation is given as `node
  <sdlc>/.claude/scripts/sdlc-request-filer.mjs`.
- Tests: `tests/orchestrator-request-drafts.test.ts` (it runs the filer with `--once` against temporary repositories),
  `tests/agent-definitions.test.ts` and `tests/claude-entry-dispatch.test.ts`, re-pinned under `SKILL.md` section 6; the new command
  gets tests of its own.
- The script is not in the six-name entry list of `scripts/repository-entry.mjs`, so no legacy copy runs it, and the file can be
  deleted when the Monitor and the documents use the command.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package" (the
  group and the library as package code) and "Add the sdlc orchestrator commands for configuration, gates, claims and locks in place
  of the state script" (the lock helpers and the command form in the definitions), and should follow "Add the sdlc orchestrator
  commands for the filing target, the steward and stability improver state and request decisions in place of the state script"
  (`request approve` moves the drafts it files).
- Followed by "Run the agent guard as sdlc orchestrator guard, after measuring its cost per tool call".
- In-flight: WI-0235 (adds `--message-line` to `work-item new` so that the filer files in one commit and drops its
  `git commit-tree` rewrite) changes this script and lands first or second: the port carries the filer as it is when this work item
  starts, and does not re-add the rewrite if WI-0235 has removed it. The open drafts about the filer (drafts that declare
  `dependsOn`, unparsable drafts offered for approval, four-digit identifiers, an uncommitted edit of the orchestrator
  configuration file) are carried the same way.

### Scope limits

- Only the request filer is transitioned. The merge train and the dispatch watch, the other two Monitors, have their own drafts.
- The queue directories, the draft header, the decision commands and the guard's rules about drafts do not change.
- The command files requests; it adds no filing option and changes nothing about who may approve a draft.
- No `sdlc-dev` command and no filing, approval or planning of any work item by this draft.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-file-requests`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none.

#### No longer true, or changed, on master

- Line 17-19: "replaces the request commit on master by one with the same tree and parent whose message adds the line
    `Request-Draft: <key>` and the configured trailer". Master `sdlc-request-filer.mjs:25`-`29`: "--message-line
    'Request-Draft: <key>' [--message-line <trailer>] --json` runs in the main checkout (WI-0150 ...; WI-0235: the message
    lines). Its one request commit is the filing commit ... Nothing rewrites it". The rewrite remains only for edit drafts
    (`:48`-`51`: "`work-item new edit` takes no `--message-line`, so an edit's commit C is replaced on master ... (`git
    commit-tree`, then `git update-ref` ...)").
  - Line 64: "In-flight: WI-0235 ... changes this script and lands first or second". WI-0235 has `status: complete`; it is the
    last commit to the file (2026-12-04).
  - Line 14-15: "it watches only `accepted/`". Master `:3` says the same, but `:41`-`45` adds: "At the start of every pass ...
    each edit draft of requires-approval/ whose target work item is not request-only on master ... is moved to failed/". The
    draft does not mention edit drafts (`work-item new edit`, `:46`-`47`).
  - Still true: options (`:7`), owner `sdlc-request-filer` (`:16`), outcome lines (`:56`), started by the entry agent
    (`.claude/agents/sdlc-claude-entry.md:85`), not in the six-name lists. The filer imports only
    `sdlc-orchestrator-lib.mjs` (`:69`-`72`) and names no state-script path in code.

## Part 2: Add sdlc orchestrator merge-train in place of sdlc-merge-train.mjs

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-merge-train.mjs`, destination `sdlc`, proposed command `sdlc orchestrator merge-train`. Its rationale: it lands
accepted plans and merges `integrate` work items under the integrator lock, which is work-item management in any repository, run as a
Monitor by the dispatcher, and it already calls the CLI for `work-item validate` and `update-dependents`. `inventory.md` describes it:
in a pass it classifies the repository, picks the candidates whose integrator preconditions hold and that no agent claims, ranks them,
keeps those that `git merge-tree --write-tree` shows merge cleanly with the primary tip and with each other, takes the integrator lock as
`sdlc-merge-train`, merges plans first (without gates), then rebases, gates and merges each work item, ejecting one whose rebase, gates
or merge fail, and records its state in `merge-train.json` in the Git common directory. It runs the state script's `gate-run` (once for each configured gate) and `validate`, and the
CLI's `work-item validate`, `work-item update-dependents` and `hook precommit testCase`, as steps of a landing, imports the lock and state helpers of
`sdlc-orchestrator-lib.mjs` and the classification of `sdlc-dispatch-preview.mjs` (`classifyRepository`,
`integrationPreconditionProblems`, `planningOverlap`, `rankIntegrationCandidates`), prints one outcome line per pass (`merged <ID> at
<commit>` and the others its header lists) and exports `trainPass`.

### Required behavior

Script and command: `.claude/scripts/sdlc-merge-train.mjs` becomes `sdlc orchestrator merge-train [--repository <path>] [--interval
<seconds>] [--once]`.

What the command does that the script does today: the pass above with the rules of `SKILL.md` section 5 ("The merge train"): it
lands every plan it takes (`plan-integrate`, with no gate or test-suite run) before it rebases or gates any `integrate` item; it leaves
a plan that fails a check (never ejects it); it ejects an `integrate` item whose rebase, gates or merge fail, which stays `integrate`;
it honors the integrator lock (owner `sdlc-merge-train`, which the dispatch classification reads and reports stale only when the
train's process is gone, `merge-train.json` in the Git common directory) and every merge is `git merge --no-ff`. `--once` runs one
pass, as the tests use it. The commit trailer, the merge-commit messages, the outcome lines, the record `merge-train.json`, and the
exit codes are unchanged. It calls the classification and the ranking and precondition helpers as package code (the code of `sdlc
work-item dispatch agents`, and `planningOverlap` from the per-item-facts draft) instead of importing the preview adapter; it runs
the equivalents of `gate-run`, `validate`, `work-item validate`, `work-item update-dependents` and `hook precommit testCase` as
package code or by the installed CLI (`orchestrator gate-run` and `orchestrator validate` once those drafts have landed), so that it
names no script path.

Places that run the script and must run the command instead:

- The dispatcher definition `.claude/agents/sdlc-claude-entry.md`, start-up step 4 ("Start a third Monitor on `node
  SCRIPTS/sdlc-merge-train.mjs`"), in the form that works in a bundle session (`sdlc orchestrator merge-train`) and in a launch from a
  checkout (`node <sdlc>/bin/cli.js orchestrator merge-train`). The text that tells the dispatcher what the train does and how to
  report an ejection is kept.
- `.claude/agents/sdlc-integrator.md`, which names `sdlc-merge-train.mjs` in the list of processes that change the primary branch and
  in the holder it reports when the integrator lock is held by the train.
- `src/core/work-item-dispatch-agents.ts` (comments and the reasons it prints that name the script for the train's record and lock)
  and `.claude/scripts/sdlc-dispatch-preview.mjs` and `.claude/scripts/sdlc-orchestrator-lib.mjs`, which mention the script.
- `SKILL.md` section 5 and the integrator text of section 6 that describe the train.
- Tests: `tests/orchestrator-merge-train.test.ts`, `tests/orchestrator-merge-train/WI-0293.test.ts`,
  `tests/support/orchestrator-merge-train.ts` and `tests/agent-definitions/WI-0293.test.ts`, which spawn the script against temporary
  repositories or pin the definitions' text, re-pinned under `SKILL.md` section 6. The new command gets tests of its own, with the
  same temporary-repository fixtures.
- The script is not in the six-name entry list of `scripts/repository-entry.mjs`, so no legacy copy runs it, and the file can be
  deleted when the Monitor and the documents use the command.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package",
  "Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of the state script" (the lock helpers,
  `gate-run` turns) and "Add the sdlc orchestrator commands for per-item facts, pauses and validate in place of the state script"
  (`validate`, `overlap` and the pause stages).
- Followed by "Remove the sdlc-dispatch-preview.mjs adapter once its importers use sdlc work-item dispatch agents and package code"
  (the train is one of the adapter's importers).
- In-flight, changing this script and landing first or second: WI-0275 (a branch refresher that keeps integrate branches rebased and
  tested, so the train's rebase and gates become reuse of a recorded refresh), WI-0202 (landing an accepted plan with one command),
  and the open drafts "Merge train: honor a pause of stage integrate (or all)" and the two drafts about merge-train gate failure
  evidence. The port carries the script as it is when this work item starts.

### Scope limits

- Only the merge train is transitioned. The integrator's own stages in `.claude/agents/sdlc-integrator.md` do not change, and the
  train's selection, ranking and ejection rules do not change.
- No new merge rule, gate or option; the integrator lock and the `merge-train.json` record keep their format.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-merge-train`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none.

#### No longer true, or changed, on master

- The option list lacks an option of master: `sdlc-merge-train.mjs:7`-`8`: "[--repository <path>] [--interval <seconds>]
    [--once]" / "[--clear-state-every-n-minutes <n>]", with the records of WI-0296 (`:77`-`92`) that the draft does not
    mention (`mergeTrainEjection`, `mergeTrainConflict`).
  - Line 18-19: "It runs the state script's `gate-run` ... and `validate`". Master also runs `clear` and `flag`
    (`sdlc-merge-train.mjs:674`, `:679`, `:820`, `:824`), by script path (`:119`; `:218`-`219`: `async function
    stateCommand(name, args, options) {` / `const result = await run(process.execPath, [STATE_SCRIPT, ...args], options);`).
  - Line 67-68: "In-flight ...: WI-0275 ..., WI-0202". Both have `status: complete`. The refresher it mentions is now a
    separate, uncovered script that the entry agent starts (`.claude/agents/sdlc-claude-entry.md:100`).
  - Still true: imports at `:101`-`105` match the draft's list (lib helpers; `classifyRepository`,
    `integrationPreconditionProblems`, `planningOverlap`, `rankIntegrationCandidates` from the preview). Started by the entry
    agent (`sdlc-claude-entry.md:91`).

## Part 3: Add sdlc orchestrator refresh-branches in place of sdlc-branch-refresher.mjs

### Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- `.claude/scripts/sdlc-branch-refresher.mjs` (WI-0275, 376 lines) "Keeps the branches of the work items in stage `integrate`
  rebased on the primary branch and tested". The dispatcher starts it as a Monitor by script path
  (`.claude/agents/sdlc-claude-entry.md`: "Start a fourth Monitor on `node SCRIPTS/sdlc-branch-refresher.mjs`").
- It is in no inventory of `.docs/transition-scripts-to-sdlc-commands/` and in no migration. The commit that added it is dated 2026-12-02, and
  the inventory's commit 2026-12-03.
- It runs in every repository the dispatcher serves, so by the rule of WI-0291 it belongs in the `sdlc` CLI.
- It imports the dispatch preview adapter (line 56), which a later migration removes and which names only four importers.

### Required behavior

- `sdlc orchestrator refresh-branches [--repository <path>] [--interval <seconds>] [--once]` does what the script does on
  master when this work item starts, with the same options, output lines and exit statuses. The plan may choose another
  command name and records it.
- Its code is package code under `src/`. It calls the classification and the orchestrator commands as package code, not by
  script path and not through the preview adapter.
- The script file is removed. The entry agent definition, the guard's rules, `SKILL.md`, the launch preflight and the tests
  that name the script name the command.

### Scope limits and choices for the plan

- No change to which branches are refreshed, in what order, or how a conflict is handed to the rebaser.

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
