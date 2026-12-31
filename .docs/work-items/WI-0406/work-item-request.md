---
title: "Migrate the orchestrator libraries, usage, status and the dispatch watch to package code and sdlc orchestrator commands"
priority: medium
authoredBy: sdlc-implementer WI-0292
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0160
  - WI-0229
  - WI-0230
  - WI-0310
  - WI-0329
  - WI-0336
  - WI-0342
  - WI-0346
  - WI-0348
  - WI-0366
  - WI-0369
  - WI-0382
  - WI-0389
---

## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29. This request joins 2 migrations that were drafted
separately, because each alone is a small, behavior-preserving move and they change the same files. The parts below keep
their own evidence.

## Required behavior

- Everything the parts below require, in one work item.
- The work item is a migration: the commands do what the scripts do on master when the work item starts, with the same
  options, output and exit statuses. It adds, removes and changes no behavior.
- Where two parts each defer the same decision (for example whether a forwarding script remains), the plan makes it once.

## Scope limits

- The scope limits of every part below apply.

## Part 1: Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package

### Observed need

Repository sdlc, work item WI-0292 (prepare work-item drafts to replace each script). WI-0291 reviewed every script and wrote
`.docs/transition-scripts-to-sdlc-commands/` (`inventory.md`, `recommendations.md`, `README.md`). Two of its `sdlc` rows are the
read-only reports of the orchestrator, and they are the first step of its dependency order ("Sequencing" step 2, after the
libraries of step 1):

- `.claude/scripts/sdlc-run-usage.mjs` is recommended as `sdlc orchestrator usage`. It is a library with no command-line entry
  (no shebang; running it with `node` prints nothing). Its only caller is the `usage [--transcripts <dir>]` subcommand of
  `.claude/scripts/sdlc-orchestrator-state.mjs`, which imports `defaultTranscriptsDirectory`, `isDirectory`, `mainWorkingTree`,
  `planningTiers`, `runRecords` and `usageReport` from it.
- `.claude/scripts/sdlc-status.mjs` is recommended as `sdlc orchestrator agents` (the name avoids `sdlc orchestrator status`, which
  is the state script's own `status` subcommand). It shows the running agents of one repository and what waits for the user.

Both rows are `sdlc` and not `sdlc-dev` because they serve every repository the dispatcher serves. No `sdlc orchestrator` group
exists yet (`sdlc --help` has no such group): the table proposes it, and the group name is an open decision of
`README.md` (decision 1). The review also found that the CLI and the script directory depend on each other: the compiled CLI
loads `.claude/scripts/sdlc-configuration.mjs` (`src/core/configuration.ts`) and `.claude/scripts/sdlc-orchestrator-lib.mjs`
(`src/core/work-item-dispatch-agents.ts`) with `createRequire`, while `sdlc-dispatch-preview.mjs` loads `dist/` in the other
direction. The two libraries have `no change` rows (they have no command-line entry, so there is no command to propose), but
every later step needs the code they hold as package code, so the first step must provide it.

### Required behavior

Scripts and commands (the table's rows, verbatim):

- `.claude/scripts/sdlc-run-usage.mjs` becomes `sdlc orchestrator usage [--transcripts <dir>]`.
- `.claude/scripts/sdlc-status.mjs` becomes `sdlc orchestrator agents [--repository <path>] [--watch [seconds]] [--line]
  [--max-rows <n>] [--json]`.

What the commands do that the scripts do today:

- A new command group `sdlc orchestrator`, registered like the existing groups (help metadata per `CommandHelp`, a group summary,
  a golden help file under `tests/fixtures/cli-help/`, and characterization rows in a contribution file of its own under
  `tests/support/cli-command-fixtures/`), and the first two commands in it. The group name stays the table's proposal; if the
  operator picks another name before approval, only the command-name column changes.
- `usage` does what `usage [--transcripts <dir>]` does today: it builds the usage records of the agent runs the dispatcher
  started, from their Claude Code subagent transcripts, and sums them per agent, stage and work item. It is read-only and reads
  only the prompt-header lines (Repository, Work item, Stage, Round, Task), the entry timestamps, and the model and token counts of
  assistant entries, so no other transcript content reaches the output. Output, options and exit codes are unchanged.
- `agents` does what `sdlc-status.mjs` does today: one row per work item in ascending order, with the running agents from the
  claims the dispatcher writes, followed by what waits for the user, from the dispatch classification. Options `--repository`,
  `--watch [seconds]` (redraw until interrupted, default 5), `--line` (compact output for Claude Code's status line, reading the
  status-line JSON on standard input, at most `--max-rows`, default 6) and `--json` keep their behavior. It changes nothing.
- The orchestrator library (`sdlc-orchestrator-lib.mjs`: runtime-state paths, claims, locks, event log, request-draft helpers) and
  the configuration resolution (`sdlc-configuration.mjs`) become importable package code under `src/core/`, so that this and every
  later command uses them directly. Moving the code does not change behavior, and the two script files keep working for the
  scripts that still import them until their last importer has moved (the later drafts). The two are not commands and get no
  command name; the draft names them only because this one needs them first. The inverted dependency of `src/core/configuration.ts`
  and `src/core/work-item-dispatch-agents.ts` on `.claude/scripts/` is replaced by the package code in the same step, and
  `sdlc config show` stops depending on a script.
- `agents` obtains the classification from `sdlc work-item dispatch agents` code (which exists) instead of importing
  `sdlc-dispatch-preview.mjs`, which removes one importer of the adapter (the adapter's removal is a later draft).

Places that run the scripts and must run the command instead:

- `usage`: the `usage` subcommand of the state script (its import of `sdlc-run-usage.mjs`) calls the package code instead. No agent
  definition runs `STATE usage`; the user and the steward's process review run it by hand, and the open draft "STATE usage:
  report the runs of sdlc-stability-improver" extends it. This draft must not break `STATE usage` while the state script exists.
- `agents`: nothing in the repository runs `sdlc-status.mjs` (no agent definition, hook or script does). A user runs it in a second
  terminal pane or configures it as a Claude Code status-line command; that configuration is outside the repository, so the
  work item states the replacement line (`sdlc orchestrator agents --line`) in the documents it updates and does not edit
  any user settings. The legacy `.sdlc/scripts/sdlc-status.mjs` copy of `scripts/repository-entry.mjs` runs the script by file
  name from a checkout (see the entry-list item below).
- Documents that name the scripts: `SKILL.md` (section 7 lists the six entry scripts, including `sdlc-status.mjs` and
  `sdlc-run-usage.mjs`); `README.md` and `.cline/README.md` do not name them. SKILL.md gains the two commands in its command
  tables.
- Tests that run the scripts or pin them: `tests/claude-entry-dispatch.test.ts` and its support file (status and the dispatch
  proof), `tests/install-binding.test.ts` and `tests/support/installer.ts` (the six entry-script names), and
  `tests/runtime-dependencies.test.ts` (runtime dependencies of the scripts). They are re-pinned under the re-pin rules of
  `SKILL.md` section 6, and the new commands get their own test file.
- The six-name list of entry targets in `scripts/repository-entry.mjs`, `scripts/install.mjs` (`--link-source`) and
  `src/core/repository-bind.ts` names `sdlc-status.mjs` and `sdlc-run-usage.mjs`. `README.md` finding 2 notes that
  `sdlc-run-usage.mjs` is a library with no entry, so a committed copy loads it and does nothing. Those `no change` files keep
  their lists; this work item decides, and records, whether the script file stays as a thin forwarder to the command for as long as
  the legacy `--link-source` layout is supported (README open decision 4), or the file is deleted and the legacy layout's
  copies fail with a clear line. It does not shorten the lists of the `no change` files unless that decision says so.

Other drafts and work items it must follow:

- Follows: none of the drafts of WI-0292 (it is the first of the series). The later drafts follow it by title: "Add sdlc
  orchestrator watch in place of sdlc-dispatch-watch.mjs", the six state-script drafts (the first is "Add the sdlc orchestrator
  commands for configuration, gates, claims and locks in place of the state script"), "Add sdlc orchestrator file-requests in place
  of sdlc-request-filer.mjs", "Add sdlc orchestrator merge-train in place of sdlc-merge-train.mjs", "Run the agent guard as sdlc
  orchestrator guard, after measuring its cost per tool call", "Add sdlc launch in place of scripts/launch.mjs" and "Remove the
  sdlc-dispatch-preview.mjs adapter once its importers use sdlc work-item dispatch agents and package code".
- In-flight work items that touch the same files and land first or second: WI-0275 (adds a branch refresher script, a lock and a
  stage to `sdlc-status.mjs`, `launch.mjs` and the usage report) and the open drafts "sdlc-status, launch.mjs and sdlc-run-usage
  do not know the sdlc-rebaser agent and the rebase stage" and "STATE usage: report the runs of sdlc-stability-improver". The
  port carries whatever the two scripts hold when this work item starts; it is not a reason to wait for them.
- WI-0295 (the development mode of the sdlc repository) decides how the sdlc repository runs commands from its own checkout. The
  port follows its outcome for how `sdlc orchestrator ...` is found in a launch from the checkout.

### Scope limits

- Only the rows of `sdlc-run-usage.mjs` and `sdlc-status.mjs` are transitioned. No other script, no agent definition's use of
  `STATE`, no hook and no guard rule changes here, and no `sdlc-dev` CLI is created (the table has no `sdlc-dev` row).
- The new commands keep the output formats, options and exit codes of the scripts. A new JSON response gets its closed schema
  under `schemas/` as the repository's response contracts do.
- The library move is the minimum the two commands need; it does not port the rest of the orchestrator, and it adds no command
  for the libraries.
- No sdlc work item is filed, planned or started by this draft; the operator approves or rejects it.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-group-usage-agents`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### No longer true, or changed, on master

- Line 26-28: "the compiled CLI loads `.claude/scripts/sdlc-configuration.mjs` (`src/core/configuration.ts`) and
    `.claude/scripts/sdlc-orchestrator-lib.mjs` (`src/core/work-item-dispatch-agents.ts`) with `createRequire`". Master has
    more loaders: `sdlc-configuration.mjs` is loaded at `src/core/configuration.ts:73`, `src/core/model-function.ts:208`,
    `src/core/model-function-module.ts:77`, `src/core/model-selection-context.ts:157`, `src/core/model-policy.ts:117`;
    `sdlc-orchestrator-lib.mjs` is named as `LIBRARY_PATH` at `src/core/work-item-dispatch-agents.ts:42` and
    `src/core/human-question-write.ts:82`, and as a path constant at `src/core/legacy-migration.ts:16`. The draft's line 57-59
    ("The inverted dependency of `src/core/configuration.ts` and `src/core/work-item-dispatch-agents.ts` ... is replaced")
    names only two of these.
  - Line 90: "the six state-script drafts" (there are five).
  - Line 95-97: "In-flight ... WI-0275 (adds a branch refresher script ...)" and the open draft "sdlc-status, launch.mjs and
    sdlc-run-usage do not know the sdlc-rebaser agent". WI-0275 has `status: complete`; `sdlc-run-usage.mjs:21` now lists
    `'sdlc-rebaser'` and `'sdlc-stability-improver'` in `DISPATCHED_AGENTS`. `sdlc-status.mjs:21` (`WAITING_STAGES`) has no
    `rebase` entry.
  - Line 99-100: "WI-0295 ... decides how the sdlc repository runs commands from its own checkout." WI-0295 has
    `status: complete`; `scripts/launch.mjs:841`-`846` (`developmentBin`) writes an `sdlc` executable that runs the
    checkout's `bin/cli.js`.
  - Still true: no `orchestrator` group exists (`ls src/cli/commands` has no such directory or file). `sdlc-run-usage.mjs` has no
    shebang (line 1 is a comment) and its one importer is `.claude/scripts/sdlc-orchestrator-state.mjs:536`, with exactly the six names the draft lists (line 18-19).
    `sdlc-status.mjs:5` usage matches the draft's options (`--max-rows` is at line 10). No agent definition, hook or script
    runs `sdlc-status.mjs` (only the entry lists `scripts/install.mjs:580`, `scripts/repository-entry.mjs:20`,
    `src/core/repository-bind.ts:39` name it). `sdlc-status.mjs` and `sdlc-run-usage.mjs` each had 0 and 1 commits since
    2026-12-05 (the one: WI-0305, 2026-12-17).

## Part 2: Add sdlc orchestrator watch in place of sdlc-dispatch-watch.mjs

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-dispatch-watch.mjs`, destination `sdlc`, proposed command `sdlc orchestrator watch`. Its rationale: it is a
poller of the classification that wakes the dispatcher when the actionable signature changes, which is automation of the
orchestrator in any repository, and the dispatcher starts it by script path, which a command replaces.
`inventory.md` describes it: it polls the dispatch classification (default every 60 seconds, minimum 10) and prints one JSON line
whenever the actionable signature changes (the agents to start, the questions for the user, the primary-gates attention entries
and the request drafts awaiting approval), and once at start, so the session that watches it is woken only when there is
something to do. It exports `actionableSignature`. It imports `classifyRepository` from `sdlc-dispatch-preview.mjs`.

### Required behavior

Script and command: `.claude/scripts/sdlc-dispatch-watch.mjs` becomes `sdlc orchestrator watch [--repository <path>] [--interval
<seconds>]`, in the `sdlc orchestrator` group that the first draft of this series creates.

What the command does that the script does today:

- Polls the classification every `--interval` seconds (default 60, minimum 10), prints one JSON line when the actionable
  signature (the agents to start, the questions for the user, the primary-gates attention entries, the request drafts awaiting
  approval) differs from the previous one, and prints one line at start. It runs until it is stopped, so the dispatcher can hold
  it as a Monitor, and it prints nothing else.
- It takes the classification from `sdlc work-item dispatch agents` code instead of importing the preview adapter, and exports or
  tests `actionableSignature` as package code.
- It must load the code of the installation that runs it at each pass or restart, not the code it loaded at start. The open
  draft "BUG: the dispatch watch keeps classifying with the code it loaded at start, and rewrites the stored configuration against
  newer code every minute" describes the defect of the script; the command either fixes it or is written so that it cannot
  occur, and the work item says which.
- Output lines, option names and exit codes stay as the script has them, so the dispatcher's reading of them does not change.

Places that run the script and must run the command instead:

- The dispatcher definition `.claude/agents/sdlc-claude-entry.md`, start-up step 2 ("Start a Monitor on `node
  SCRIPTS/sdlc-dispatch-watch.mjs`"). The Monitor starts `sdlc orchestrator watch` in a bundle session, and in a launch from a
  checkout the equivalent that finds the checkout's CLI (the definition's `SDLC` stand-in is `node <sdlc>/bin/cli.js`).
  `tests/agent-definitions.test.ts` pins that step's text and is re-pinned.
- `scripts/launch.mjs` checks in its preflight that the script exists. That check names the command or the CLI instead.
- `SKILL.md` section 7 (the six entry scripts) and the sections that describe the dispatcher's Monitors.
- Tests: `tests/claude-entry-dispatch.test.ts` (it proves the watch's signature and polling), `tests/install-binding.test.ts` and
  `tests/support/installer.ts` (the six entry-script names).
- The six-name entry list of `scripts/repository-entry.mjs`, `scripts/install.mjs --link-source` and
  `src/core/repository-bind.ts` names `sdlc-dispatch-watch.mjs`; those files are `no change` rows. The work item decides and
  records whether the script stays as a forwarder while the legacy layout is supported (README open decision 4) or is deleted.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package"
  (the group and the library as package code). It does not need the state-script drafts: it reads the classification and the
  claims, not the state script.
- It must be followed by "Remove the sdlc-dispatch-preview.mjs adapter once its importers use sdlc work-item dispatch agents and
  package code", for which it is one of the four importers of the adapter.
- In-flight and related, not covered here: WI-0200 (a script for the human operator to poll the human-questions inbox, a new
  tool and not a transition of this one) and WI-0206 (the `sdlc question` commands). `watch` only reports the inbox as part of
  the signature, as the script does today.

### Scope limits

- Only `sdlc-dispatch-watch.mjs` is transitioned. The other Monitors (the request filer and the merge train) have their own drafts.
- The classification itself (`sdlc work-item dispatch agents`) and the actionable signature's content do not change.
- No `sdlc-dev` command, no change to the dispatcher's start-up order, and no filing or approval of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-watch`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

no other draft claims the script. Two shared points:
  - The configuration write. Watch draft line 31: "It takes the classification from `sdlc work-item dispatch agents` code
    instead of importing the preview adapter" (it does not mention the `reloadConfig` write). Adapter draft line 32-34 assigns
    that write to itself: "the work item lists every caller that relied on it (at least the dispatch watch, which runs every
    minute, and the status command) and keeps the write for each as package code". So the write for the watch is handled by
    the last draft although the watch stops importing the adapter in this one. The preview header confirms the write lives
    in the adapter (`sdlc-dispatch-preview.mjs:14`-`18`: "The command is read-only, so that write stays here").
  - `scripts/launch.mjs` preflight (line 45: "`scripts/launch.mjs` checks in its preflight that the script exists. That check
    names the command or the CLI instead."). The same loop (`scripts/launch.mjs:671`) is also claimed by the guard, adapter
    and launch drafts.

#### No longer true, or changed, on master

- Line 15-17 and 27-29 list the signature as four parts ("the agents to start, the questions for the user, the
    primary-gates attention entries and the request drafts awaiting approval"). Master has a fifth:
    `sdlc-dispatch-watch.mjs:23` `const questions = (report.questions ?? []).map((entry) => \`${entry.questionId}:${entry.state}\`);`
    (WI-0311, 2026-12-17). The draft's line 61-62 does say "`watch` only reports the inbox as part of the signature".
  - Line 60: "In-flight ... WI-0200 (a script for the human operator to poll the human-questions inbox, a new tool and not a
    transition of this one) and WI-0206". Both have `status: complete`; WI-0200 added `.claude/scripts/sdlc-questions.mjs`
    (commit `2729dcee2`, 2026-12-28), which no draft covers.
  - Still true: default 60, minimum 10 (`sdlc-dispatch-watch.mjs:35`); imports only the preview (`:10`); started by the entry
    agent (`.claude/agents/sdlc-claude-entry.md:82`); in the six-name lists (`scripts/install.mjs:581`,
    `scripts/repository-entry.mjs:21`, `src/core/repository-bind.ts:40`); launch preflight names it (`scripts/launch.mjs:671`).

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
