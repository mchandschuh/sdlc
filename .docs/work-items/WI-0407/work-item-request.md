---
title: "Migrate the state script to sdlc orchestrator commands and remove it"
priority: medium
authoredBy: sdlc-implementer WI-0292
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0406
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

Repository: sdlc, master `41b391710`, checked 2026-12-29. This request joins 6 migrations that were drafted
separately, because each alone is a small, behavior-preserving move and they change the same files. The parts below keep
their own evidence.

## Required behavior

- Everything the parts below require, in one work item.
- The work item is a migration: the commands do what the scripts do on master when the work item starts, with the same
  options, output and exit statuses. It adds, removes and changes no behavior.
- Where two parts each defer the same decision (for example whether a forwarding script remains), the plan makes it once.

## Scope limits

- The scope limits of every part below apply.

## Part 1: Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of the state script

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-orchestrator-state.mjs`, destination `sdlc`, proposed command `sdlc orchestrator <subcommand>`, one for each
subcommand, with the names settled in the section "The state script's subcommands". The script is one file with 41 subcommands
(its `commands` object), so the transition is split by the table's groups into five drafts. This is the first: the groups
"Configuration and gates" and "Session and claims" and the "Locks" group. Every agent and the dispatcher run this script as
`STATE` (eleven of the twelve agent definitions in `.claude/agents/`, all but `sdlc-advisor.md`; the inventory's "nine of the ten" miscounts), and the agent guard's rules are keyed to
its file name, so the agent definitions and the guard change together with it.

### Required behavior

Script and commands (the table's names; each subcommand name equals the command name): from
`.claude/scripts/sdlc-orchestrator-state.mjs`, ten subcommands become

- `sdlc orchestrator config [--work-item <ID>] [--key <name>]`
- `sdlc orchestrator gates [--work-item <ID>]`
- `sdlc orchestrator gate-run --work-item <ID|steward> --agent <name> --command <command line>`
- `sdlc orchestrator status`
- `sdlc orchestrator claim --work-item <ID|steward|stability-improver> --stage <stage> --agent <name> [--round <n>]`
- `sdlc orchestrator release --work-item <ID|steward|stability-improver>`
- `sdlc orchestrator release-ended`
- `sdlc orchestrator event ...` (its options as the script has them)
- `sdlc orchestrator lock --name <integrator|main-checkout|steward> --owner <agent> [--work-item <ID>] [--target <branch>]`
- `sdlc orchestrator unlock --name <...> --owner <agent> [--work-item <ID>] [--target <branch>] [--override <reason>]`

What the commands do that the script does today: they print the effective configuration (the one the work item's claim recorded,
with `--work-item`) or one key; print the gate commands; run one gate through the shell once fewer than `gateConcurrency` runs
execute across all worktrees (waiting for a turn, passing the command's output and exit code through, 128 plus the signal number
when a signal ended it, delivering SIGINT, SIGTERM and SIGHUP to the whole command, never retrying, logging `gate-start` and
`gate-end`); print the entry session, claims, locks and per-item state; record and release claims (and release those of an ended
session); append an event; and take and release the integrator (per merge target), main-checkout and steward locks with exit
code 2 when a lock is held. All keep the options, the JSON printed and the exit codes of the script (0 done, 1 usage or state
error, 2 held by someone else, 3 refused or a gate failed). The state is written exactly as today, in the repository's Git common
directory (`sdlc-orchestrator/`) and, for the steward lock, in `<sdlc home>/steward/`; the commands use the orchestrator library as
package code that the first draft of this series provides, not a copy of it. The 31 subcommands that other drafts of this series
move stay in the script, which must keep working for them until the last one has moved.

Places that run the script and must run the command instead:

- The `STATE` definition at the top of each of the eleven agent definitions that name the script, `.claude/agents/sdlc-claude-entry.md`,
  `sdlc-planner.md`, `sdlc-implementer.md`, `sdlc-reviewer.md`, `sdlc-strategy-reviewer.md`, `sdlc-scope-request-reviewer.md`,
  `sdlc-integrator.md`, `sdlc-steward.md`, `sdlc-stability-improver.md`, `sdlc-request-acceptor.md` and `sdlc-work-item-scorer.md`, which defines `STATE` and runs `STATE config --key commitTrailer` and `STATE filing-target` (the advisor does not name the script), and every instruction in them that runs `STATE config`, `STATE gates`, `STATE gate-run`, `STATE claim`,
  `STATE release`, `STATE lock` and `STATE unlock`; the dispatcher definition runs `claim`, `release`, `release-ended` and `event`
  as `node SCRIPTS/sdlc-orchestrator-state.mjs ...`. The definition says how the command is found in both ways an agent runs: in a
  session from an installed bundle `sdlc` is on `PATH` (the launch puts `<home>/bin` first), and in a launch from a checkout the
  command is `node <sdlc>/bin/cli.js orchestrator ...`, as the dispatcher's `SDLC` stand-in does today. Where the sdlc repository's
  own development mode (WI-0295) puts an `sdlc` that runs the checkout's CLI on `PATH`, the one form `sdlc orchestrator ...` serves both.
- The agent guard `.claude/hooks/sdlc-agent-guard.mjs` recognises the script by its file name (`STATE_SCRIPT`,
  `endsWith`, `basename`), for example the request-acceptor's allowed `lock`, `unlock` and `flag` commands and the rule that blocks
  an agent writing inside the Git directory ("change orchestrator state with sdlc-orchestrator-state.mjs"). The guard must
  accept the command form for these subcommands in the same change, and both forms while both exist (the guard's own draft follows
  this one).
- Other scripts: `scripts/launch.mjs` runs the state script for `steward-baseline` and `stability-baseline` (not in this draft);
  `sdlc-merge-train.mjs` runs the state script's `gate-run` once for each gate and `validate` as steps of a landing, and it and
  `sdlc-request-filer.mjs` use the lock and state helpers of the library; both are separate drafts.
  `scripts/install.mjs` and `scripts/repository-entry.mjs` name the script in the legacy entry list; the work item decides and
  records whether the file stays as a forwarder while the legacy `--link-source` layout is supported (README open decision 4).
- `SKILL.md` (the `STATE` definition in section 6 and the commands it names in sections 3.8, 5 and 6) and `.cline/README.md`.
- Tests that spawn the script or pin its text and are re-pinned under the rules of `SKILL.md` section 6:
  `tests/orchestrator-gate-run.test.ts`, `tests/orchestrator-request-drafts.test.ts`, `tests/claude-entry-dispatch.test.ts`,
  `tests/claude-entry-dispatch/WI-0286.test.ts`, `tests/agent-definitions.test.ts`, `tests/agent-definitions/WI-0268.test.ts`,
  `WI-0284.test.ts` and `WI-0286.test.ts`, `tests/build-bundle.test.ts`, `tests/install-binding.test.ts`, and the support files
  `tests/support/claude-entry-dispatch.ts`, `configuration-layers.ts`, `installer.ts`, `legacy-migration.ts` and
  `orchestrator-merge-train.ts`. The new commands get tests of their own, and the golden help and characterization rows of the
  group.
- The bundle build copies `.claude/scripts` and rewrites the sdlc-root derivation in the agent definitions
  (`scripts/build-bundle.mjs`, a `no change` row); code that moves into the package is compiled into `dist` and needs no copy.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package"
  (the group, and the library and configuration resolution as package code).
- Followed by the other state-script drafts: "Add the sdlc orchestrator commands for per-item facts, pauses and validate in place of
  the state script", "Add the sdlc orchestrator commands for scope requests, amendment requests and merge-as-is in place of the state
  script", "Add the sdlc orchestrator primary-gates commands in place of the state script" and "Add the sdlc orchestrator commands for
  the filing target, the steward and stability improver state and request decisions in place of the state script"; then by "Add sdlc
  orchestrator file-requests in place of sdlc-request-filer.mjs", "Add sdlc orchestrator merge-train in place of
  sdlc-merge-train.mjs" and "Run the agent guard as sdlc orchestrator guard, after measuring its cost per tool call".
- In-flight work items that add or change subcommands and land first or second: WI-0202 (adds `land-plan`), WI-0275 (adds a branch
  lock and `refreshed`, and a refresher script) and open drafts (for example `gate-wait`, gate-run turn and duplicate-run changes).
  The port carries the subcommands and options the script has when this work item starts; a subcommand that lands later joins the
  group where its kind fits. WI-0220 and WI-0221 (running the bound version's agents, guard and skill) decide how an agent
  definition locates the sdlc root; this port must not duplicate that mechanism and follows whichever lands first.

### Scope limits

- Only these ten subcommands move. The other 31 are in the four sibling drafts, and the script is not deleted by this draft (or
  turned into a forwarder only for the ones that moved).
- Options, output and exit codes do not change, and no new state file or schema for the state is introduced.
- The guard's other rules, the agent definitions' non-`STATE` text and the dispatch classification do not change.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-state-core`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none of the ten is claimed elsewhere. Shared edit: the guard's name-keyed rules (line 57-61) are also to be
  changed by item-facts, requests, filing and again by the guard draft.

#### No longer true, or changed, on master

- Line 13: "The script is one file with 41 subcommands (its `commands` object)". Master: 51 keys (`.claude/scripts/sdlc-orchestrator-state.mjs:1877`-`2753`).
    Line 44-45: "The 31 subcommands that other drafts of this series move stay in the script" (today 41 others, 10 of them in
    no draft).
  - Line 16: "eleven of the twelve agent definitions in `.claude/agents/`, all but `sdlc-advisor.md`". Master has 13
    definitions; 12 name the state script (all but `sdlc-advisor.md`). `sdlc-rebaser.md` is not in the draft's list (line 49-51).
  - Line 26: "`sdlc orchestrator gate-run --work-item <ID|steward> --agent <name> --command <command line>`". Master
    `.claude/scripts/sdlc-orchestrator-state.mjs:18`: "gate-run --work-item <ID|steward> --agent <name> --command <command line> [--command <command line> ...]"
    (WI-0351), plus the record-validation rule (`.claude/scripts/sdlc-orchestrator-state.mjs:41`-`52`, WI-0352) and the failed-preparation rule (`.claude/scripts/sdlc-orchestrator-state.mjs:57`-`60`, WI-0318).
  - Line 32-33: "`lock --name <integrator|main-checkout|steward> ...`". Master `.claude/scripts/sdlc-orchestrator-state.mjs:137`-`138`: "lock --name
    <integrator|main-checkout|steward|branch> --owner <agent> [--work-item <ID>] [--target <branch>]" / "[--pid <pid>]";
    `.claude/scripts/sdlc-orchestrator-state.mjs:139` has `branch` for `unlock` too.
  - Line 88-89: "In-flight ... WI-0202 (adds `land-plan`), WI-0275 (adds a branch lock and `refreshed`, and a refresher
    script) and open drafts (for example `gate-wait` ...)". WI-0202 and WI-0275 have `status: complete`; `land-plan`
    (`.claude/scripts/sdlc-orchestrator-state.mjs:170`), `refreshed` (`.claude/scripts/sdlc-orchestrator-state.mjs:213`) and `gate-wait` (`.claude/scripts/sdlc-orchestrator-state.mjs:93`) exist and no draft claims them.
  - Line 91-92: "WI-0220 and WI-0221 ... decide how an agent definition locates the sdlc root". Both have only a
    `work-item-request.md` (no `work-item.json`) on master.
  - Still true: the guard's `STATE_SCRIPT` is at `.claude/hooks/sdlc-agent-guard.mjs:99`; the Git-directory message at `:2059`
    reads "never write inside the Git directory; change orchestrator state with sdlc-orchestrator-state.mjs".
  - `STATE` had 15 commits since 2026-12-05 (latest WI-0349, 2026-12-28).

## Part 2: Add the sdlc orchestrator commands for per-item facts, pauses and validate in place of the state script

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-orchestrator-state.mjs`, destination `sdlc`, proposed command `sdlc orchestrator <subcommand>` for each
subcommand. This is the second of five drafts that split the script's 41 subcommands by the table's groups; it takes the group
"Per-item facts" (`planning`, `overlap`, `handoff`, `flag`, `hold`, `wait-planning`, `clear`, `rereview`, `validate`) and the group
"Pauses" (`pause`, `resume`). They record, per work item, the facts the dispatch classification reads (a planning status, a flag,
a hold, a handoff, a planning wait, a re-review) and let the dispatcher pause a stage. The review also noted that the header of
`sdlc-dispatch-preview.mjs` calls the overlap check `planning-overlap`, a name the state script does not have (`README.md`
finding 5); `overlap` is the name.

### Required behavior

Script and commands (the table's names): from `.claude/scripts/sdlc-orchestrator-state.mjs`, eleven subcommands become

- `sdlc orchestrator planning --work-item <ID> --status <drafting|upgrade-requested|revise-requested|findings-declined>
  [--tier <routine|moderate|high>] [--reason <text>] [--round <n>]`
- `sdlc orchestrator overlap --work-item <ID> [--primary <branch>]`
- `sdlc orchestrator handoff --work-item <ID> --reason <text>` (the brief is read from standard input)
- `sdlc orchestrator flag --work-item <ID> --by <agent> --reason <text>`
- `sdlc orchestrator hold --work-item <ID> [--reason <text>]`
- `sdlc orchestrator wait-planning --work-item <ID> --on <ID> [--on <ID> ...] --by <agent> --reason <text>`
- `sdlc orchestrator clear --work-item <ID> --key <planning|handoff|scope|rereview|needs-user|hold|all>`
- `sdlc orchestrator rereview --work-item <ID> --tip <sha> --by <agent> --file <path> [--file <path> ...]`
- `sdlc orchestrator validate --work-item <ID>`
- `sdlc orchestrator pause --stage <stage>|all --reason <text>` and `sdlc orchestrator resume --stage <stage>|all`

What the commands do that the script does today: each records or clears one per-item fact in the repository's Git common directory
(`sdlc-orchestrator/`), atomically and with an event in the log, and prints the JSON the script prints. `planning` records the
planner's status for a work item (with the round and reason a decline needs). `overlap` reports the advisory ownedPaths overlap with
plans merged since the planning branch was cut and exits 3 when any (it uses the Git-reading check `planningOverlap` that today lives
in `sdlc-dispatch-preview.mjs`). `handoff` hands a branch to a fresh implementer with a brief read from standard input. `flag` sends
the item to `needs-user`. `hold` marks a work item the user handles by hand, so the classification lists it `blocked` and no agent is
started for it. `wait-planning` records that a request-only work item waits for the plans of other work items; a later call adds to
the recorded ones. `clear` removes one recorded fact by key. `rereview` records a rebase that stopped on a conflict and sends the item
back to review. `validate` runs `work-item validate --work-item <ID> --json` for the work item and exits with its status, against
the schemas of the repository root's own tree in the sdlc repository (through an `SDLC_CONFIG` layer with `schemaRegistryRoot`)
and the installed CLI's schemas elsewhere; it is not `sdlc work-item validate`, and the new name must keep that distinction visible in
its help. `pause` and `resume` write and remove the stage pauses in `sdlc-orchestrator/pauses.json` that the dispatch classification
honors (only the dispatcher runs them; the stage list is `pausableStages()` of the preview). Options, JSON and exit codes (0 done, 1
usage or state error, 2 held by someone else, 3 refused or overlap found) are unchanged. The Git-reading helper `planningOverlap` and
the pausable-stage list become package code in this step, so the preview adapter loses those imports (the adapter's removal is a
later draft).

Places that run the script and must run the command instead:

- Agent definitions in `.claude/agents/`: `sdlc-planner.md` (`planning`, `wait-planning`), `sdlc-integrator.md` (`overlap`, `handoff`,
  `flag`, `hold`, `clear`, `rereview`, `validate`), `sdlc-implementer.md` (`flag`, `clear`, `rereview`, `validate`, `handoff`),
  `sdlc-reviewer.md` and `sdlc-scope-request-reviewer.md` (`clear`, `validate`), `sdlc-request-acceptor.md` (`flag`),
  `sdlc-steward.md` and `sdlc-stability-improver.md` (they name the handoff), and `sdlc-claude-entry.md` (`flag`, `hold`, `pause`,
  `resume`, which the dispatcher runs as `node SCRIPTS/sdlc-orchestrator-state.mjs ...`). Each replaces `STATE <name>` with the
  command form defined by the first state-script draft.
- The agent guard `.claude/hooks/sdlc-agent-guard.mjs`: its rule that only the dispatcher runs `pause` (and `resume`) is keyed to
  the script's file name and the word after it, and the request-acceptor's allowed `flag` is too. The command forms are matched by
  the same rules in the same change, and both forms are accepted while both exist.
- `.claude/scripts/sdlc-merge-train.mjs` runs the state script's `validate` as a step of a landing (a separate draft moves that
  call), and imports `planningOverlap` from the preview.
- `SKILL.md` sections 3.8, 5 and 6 (`wait-planning`, `flag`, `clear`, `pause`, the planning and handoff text).
- Tests that spawn the script or pin its text and are re-pinned under `SKILL.md` section 6: `tests/claude-entry-dispatch.test.ts` and
  `tests/claude-entry-dispatch/WI-0286.test.ts` and their support file, `tests/agent-definitions.test.ts` and
  `tests/agent-definitions/WI-0268.test.ts`, `WI-0284.test.ts` and `WI-0286.test.ts`. The new commands get tests of their own.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of the state script" (the
  claim and lock subcommands, and the command form of `STATE` in the definitions), and through it "Add the sdlc orchestrator
  command group with usage and agents, on the orchestrator library moved into the package".
- Followed by "Add sdlc orchestrator merge-train in place of sdlc-merge-train.mjs" (it calls `validate` and `overlap`), "Run the agent
  guard as sdlc orchestrator guard, after measuring its cost per tool call" and "Remove the sdlc-dispatch-preview.mjs adapter once its
  importers use sdlc work-item dispatch agents and package code".
- In-flight: WI-0202 (`land-plan`, which joins this group or the integrator's commands by its kind), WI-0241 (planner flags and
  planning waits), WI-0258 (the state script ignores the orchestrator file until a session has been launched) and the open draft
  "Merge train: honor a pause of stage integrate (or all)" change these subcommands or their callers. The port carries whatever
  the script holds when this work item starts.

### Scope limits

- Only these eleven subcommands move; the other 30 are in the sibling drafts. The script is not deleted by this draft.
- No new fact, status value, stage or option is added, and the dispatch classification that reads the facts does not change.
- `sdlc work-item validate` is not changed or reused under a new meaning; `validate` here keeps validating one work item and its
  tasks as the script does.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-item-facts`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none of the eleven is claimed elsewhere. `planningOverlap` is moved here and only referred to by the
  merge-train draft (line 36) and the adapter draft (line 34-35).

#### No longer true, or changed, on master

- Line 13 "41 subcommands"; line 86 "the other 30 are in the sibling drafts".
  - Line 28: "`flag --work-item <ID> --by <agent> --reason <text>`". Master `.claude/scripts/sdlc-orchestrator-state.mjs:232`: "flag --work-item
    <ID|steward|stability-improver> --by <agent> --reason <text>".
  - Line 31: "`clear --work-item <ID> --key ...`". Master `.claude/scripts/sdlc-orchestrator-state.mjs:281`: "clear --work-item <ID|steward|stability-improver> --key
    <planning|handoff|scope|rereview|needs-user|hold|all>".
  - Line 34: "`pause --stage <stage>|all --reason <text>`". Master `.claude/scripts/sdlc-orchestrator-state.mjs:251`: "pause --stage <stage|all> [--reason <text>]".
  - Line 49-51: "The Git-reading helper `planningOverlap` and the pausable-stage list become package code in this step". On
    master the pausable-stage list already is package code: `sdlc-dispatch-preview.mjs:520`-`522` is `export function
    pausableStages() {` / `return [...dispatchAgents().PAUSABLE_STAGES];` (the compiled core). The adapter draft says the same
    (line 30-31: "the review limit state and the pausable stages are already the command's code"). The two drafts disagree; master agrees with the
    adapter draft.
  - Line 55-59 lists the agent definitions; `sdlc-rebaser.md` (exists on master, names the state script) is not listed.
    Which subcommands it runs: not verified.
  - Line 64-65: "`.claude/scripts/sdlc-merge-train.mjs` runs the state script's `validate`". Master: the train also runs
    `clear` and `flag` of this group (`sdlc-merge-train.mjs:674`, `:679`, `:820`, `:824`), and the uncovered
    `sdlc-branch-refresher.mjs:193` runs `handoff` by script path.
  - Line 79-81: "In-flight: WI-0202 ..., WI-0241 ..., WI-0258". Statuses on master: WI-0202 complete, WI-0241 complete,
    WI-0258 withdrawn.

## Part 3: Add the sdlc orchestrator commands for scope requests, amendment requests and merge-as-is in place of the state script

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-orchestrator-state.mjs`, destination `sdlc`, proposed command `sdlc orchestrator <subcommand>` for each
subcommand, and its section "The state script's subcommands" names the group "Scope and amendment requests": `scope-request`,
`scope-check`, `scope-resolve`, `amend-request`, `amend-resolve` and `merge-as-is`. This is the third of five drafts that split the
script's 41 subcommands. The row of `.claude/scripts/sdlc-dispatch-preview.mjs` adds that the preview's remaining Git-reading
checks `scopeRequestCheck` and `amendmentRequestCheck` back exactly these subcommands (and `planningOverlap` backs `overlap`),
so they must become package code here for the preview adapter to go (a later draft). The guard recognises `merge-as-is`, and the
agent guard's rule for it is keyed to the state script's file name.

### Required behavior

Script and commands (the table's names): from `.claude/scripts/sdlc-orchestrator-state.mjs`, six subcommands become

- `sdlc orchestrator scope-request --work-item <ID> --task <taskUid> --path <p> [--path <p> ...] --reason <text> --by <agent>
  [--primary <branch>]`
- `sdlc orchestrator scope-check --work-item <ID> [--primary <branch>]`
- `sdlc orchestrator scope-resolve --work-item <ID> --decision <approved|rejected> --by <agent> [--reason <text>]`
- `sdlc orchestrator amend-request --work-item <ID> --target <id> --text <wording> [--target <id> --text <wording> ...] --reason
  <text> [--conflicts-with <id> ...] --by <agent> [--primary <branch>]`
- `sdlc orchestrator amend-resolve --work-item <ID> --decision <approved|rejected> --by <agent> [--reason <text>]`
- `sdlc orchestrator merge-as-is --work-item <ID> --review <path> --finding <id> [--finding <id> ...] --reason <text> [--primary
  <branch>]`

What the commands do that the script does today: `scope-request` asks to add paths to the ownedPaths of an implementation or
rework task, runs the deterministic checks first (repository-relative paths, not already owned, not under a non-goal's
`forbiddenFileReads`; any failure refuses the whole request with exit 3 and records nothing; paths owned by other planned or active
work items are recorded as `overlaps`; a path under a non-goal's `forbiddenFileWrites` is recorded in `forbidden`), refuses a second
open request with exit 2, and sends the item to `scope-request-review`; `scope-check` re-runs those checks (exit 3 when any fails);
`scope-resolve` closes the request (`approved` returns the item to its implementer, stage `resume`; `rejected` needs a reason and
sends it to `needs-user`). `amend-request` and `amend-resolve` do the same for the wording of a requirement, an acceptance
criterion or a test case (each `--target` with its own `--text`, `--conflicts-with` naming requirements of other work items on the
primary branch, refused with exit 3 when a target or wording cannot be applied, exit 1 on unequal counts, exit 2 on an open request),
sending the item to `amendment-review`. `merge-as-is` records the user's decision to merge a work item whose latest review record
requests changes in the last allowed round, as `mergeAsIs` in the item state, and refuses anything else with exit 1 and records
nothing; only the dispatcher runs it. Options, JSON and exit codes (0 done, 1 usage or state error, 2 request held, 3 refused) are
unchanged. The checks `scopeRequestCheck` and `amendmentRequestCheck` become package code that the commands call, not imports of
`sdlc-dispatch-preview.mjs`.

Places that run the script and must run the command instead:

- Agent definitions in `.claude/agents/`: `sdlc-implementer.md` (`scope-request`, `amend-request`; the "Scope requests" and
  "Amendments" sections), `sdlc-planner.md`, `sdlc-integrator.md` (`amend-request`), `sdlc-scope-request-reviewer.md`
  (`scope-check`, `scope-resolve`), `sdlc-reviewer.md` (`amend-resolve`), `sdlc-claude-entry.md` and `sdlc-integrator.md` (`merge-as-is`,
  which the dispatcher carries out on the user's answer). Each replaces `STATE <name>` with the command form defined by the first
  state-script draft.
- The agent guard `.claude/hooks/sdlc-agent-guard.mjs`: `runsMergeAsIs` matches a word whose basename is the script's file name
  directly followed by `merge-as-is`, so that only the dispatcher may run it. The command form (`sdlc orchestrator merge-as-is`,
  and `node <sdlc>/bin/cli.js orchestrator merge-as-is`) must be matched by the same rule in the same change, and both forms stay
  accepted while both exist. The guard's other scope and amendment text is unaffected.
- `.claude/scripts/sdlc-merge-train.mjs` and the preview (`sdlc-dispatch-preview.mjs`) read the open requests and the `mergeAsIs`
  record when they classify; they are not callers of the subcommands and are separate drafts.
- `SKILL.md` section 6 ("Scope requests: widening ownedPaths" and "Amendment requests") and section 5, which show the `STATE
  scope-request`, `STATE amend-request` and `STATE scope-resolve` command lines.
- Tests that spawn the script or pin its text and are re-pinned under `SKILL.md` section 6: `tests/claude-entry-dispatch.test.ts`
  and `tests/claude-entry-dispatch/WI-0286.test.ts` with their support file, `tests/agent-definitions.test.ts` and
  `tests/agent-definitions/WI-0268.test.ts`, `WI-0284.test.ts` and `WI-0286.test.ts`. The new commands get tests of their own.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of the state script" (the command
  form of `STATE` in the definitions and the guard) and through it "Add the sdlc orchestrator command group with usage and agents,
  on the orchestrator library moved into the package". It does not depend on the per-item facts draft, which shares only the
  state helpers.
- Followed by "Run the agent guard as sdlc orchestrator guard, after measuring its cost per tool call" and "Remove the
  sdlc-dispatch-preview.mjs adapter once its importers use sdlc work-item dispatch agents and package code".
- In-flight work items and drafts that change these subcommands: the open
  drafts "Match glob entries of forbiddenFileWrites and forbiddenFileReads in scope-request checks" and "Dispatch: name an approved
  scope or amendment request to the implementer that continues, also while a handoff is open", and WI-0160 (merge as is with a new
  work item added). The port carries what the script holds when this work item starts.

### Scope limits

- Only these six subcommands move. The script is not deleted by this draft.
- The rules for what a scope request or an amendment may ask for, the review stages, and the `mergeAsIs` record do not change.
- The guard changes only to recognise the command form of `merge-as-is` and the commands above, not to relax or add a rule.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-requests-merge-as-is`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none of the six is claimed elsewhere.

#### No longer true, or changed, on master

- Line 14-15 "41 subcommands".
  - The option lists match master (`.claude/scripts/sdlc-orchestrator-state.mjs:287`-`288`, `298`, `300`, `304`-`305`, `325`, `329`-`330`).
  - Not in the draft: `src/core/work-item-paths-check.ts:14` (`const MATCHING_PATH = '../../.claude/scripts/sdlc-dispatch-preview.mjs';`)
    loads `scopeRequestCheck`'s matching from the adapter (comment at `:9`: "The matching of `scopeRequestCheck` (the code
    behind `STATE scope-check`), from .claude/scripts/sdlc-dispatch-preview.mjs"). The draft names no `src/core` user of it.
  - `escalate` and `escalation-decide` (`.claude/scripts/sdlc-orchestrator-state.mjs:341`, `:351`) sit next to this group in the script and are in no draft.
  - Line 78-79: "WI-0160 (merge as is with a new work item added)". WI-0160 has `status: active`.

## Part 4: Add the sdlc orchestrator primary-gates commands in place of the state script

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-orchestrator-state.mjs`, destination `sdlc`, proposed command `sdlc orchestrator <subcommand>` for each
subcommand, and its section "The state script's subcommands" names the group "Primary-branch gate records": `primary-gates`,
`primary-gates-rerun`, `primary-gates-verify`, `primary-gates-verify-run`, `primary-gates-check`, `primary-gates-admit` and
`primary-gates-show`. This is the fourth of five drafts that split the script's 41 subcommands. The table adds that
`primary-gates-verify-run` is the detached process that `primary-gates-verify` starts, an internal subcommand that a port may keep
hidden. These seven are the largest part of the script (verification of the primary branch tip in a temporary detached checkout,
the master-broken signal and its bisection, admissions), and they are used by the integrator, the implementer and the dispatcher
and read by the dispatch classification.

### Required behavior

Script and commands (the table's names): from `.claude/scripts/sdlc-orchestrator-state.mjs`, seven subcommands become

- `sdlc orchestrator primary-gates [--primary <branch>]`
- `sdlc orchestrator primary-gates-rerun [--primary <branch>]`
- `sdlc orchestrator primary-gates-show [--primary <branch>]`
- `sdlc orchestrator primary-gates-admit --work-item <ID> [--primary <branch>]`
- `sdlc orchestrator primary-gates-verify [--primary <branch>]`
- `sdlc orchestrator primary-gates-verify-run` (internal: started by `primary-gates-verify`, hidden from the group help unless the
  operator prefers it listed)
- `sdlc orchestrator primary-gates-check [--work-item <ID>] [--primary <branch>]`

What the commands do that the script does today: `primary-gates` runs every command `gates` prints, in order, on the tip of the
primary branch in a temporary detached checkout outside the main checkout, records `{ branch, commit, passed, gates, at }` (with the
end of a failing gate's output as its summary), reuses a result already recorded for the current tip, waits for one of the
`gateConcurrency` turns that `gate-run` takes, and exits 0 when every gate passed, 3 when any failed and 1 when the gates cannot be
run. `primary-gates-rerun` replaces the recorded result for the same tip. `primary-gates-show` is read-only and prints the tip, the
recorded result and whether it is current. `primary-gates-admit` records the user's decision that a work item that fixes the
failing gate may be integrated while the failing result holds every other integration, and exits 1 when no failing result is
recorded for the current tip. `primary-gates-verify` starts a detached process, not an agent, that verifies the new tip as
`primary-gates` does, returns at once with `{ branch, commit, started, pid }`, and on a failing gate sets the master-broken signal
with the first bad merge found by bisecting the merges of the branch's first-parent history. `primary-gates-check` is read-only and
exits 3 when the signal is set and the given work item is not admitted for the signal's tip. State files (`primary-gates/`,
`primary-gates-passed/`, `master-broken/`, `primary-gates-locks/`, `gate-turns/` in `sdlc-orchestrator/`), events, options, JSON and
exit codes are unchanged. The detached process of `primary-gates-verify` is started by re-running the command (the installed CLI),
not by naming a script file, so it keeps working when no script exists.

Places that run the script and must run the command instead:

- Agent definitions: `.claude/agents/sdlc-integrator.md` (`primary-gates-verify` after a merge, `primary-gates-check` before a
  rebase or merge, with the master-broken text), `.claude/agents/sdlc-implementer.md` (`primary-gates-check` before a rebase),
  and `.claude/agents/sdlc-claude-entry.md` (`primary-gates-rerun` and `primary-gates-admit` on the user's answers to a
  `primary-gates-failed` question). Each replaces `STATE <name>` (or `node SCRIPTS/sdlc-orchestrator-state.mjs <name>`) with the command
  form defined by the first state-script draft.
- `SKILL.md`, where the primary-branch gates and the master-broken signal are described.
- The dispatch classification `src/core/work-item-dispatch-agents.ts` and the orchestrator library name the subcommands in comments
  and in the reasons it prints (`primary-gates-failed` attention entries); those texts name the command form.
- Tests: `tests/support/primary-gates.ts`, `tests/agent-definitions/WI-0273.test.ts`, `tests/claude-entry-dispatch/WI-0273.test.ts`,
  `tests/orchestrator-gate-run.test.ts`, `tests/agent-definitions.test.ts` and `tests/claude-entry-dispatch.test.ts`, which spawn the
  script or pin the definitions' text and are re-pinned under the rules of `SKILL.md` section 6. The new commands get tests of
  their own.
- The agent guard has no rule keyed to these subcommands (it recognises the state script by file name for other rules); this
  draft changes no guard rule, and the guard draft follows this one.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of the state script"
  (`gates`, `gate-run`, the turn mechanism these commands share, and the command form in the definitions), and through it "Add the
  sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package".
- Followed by "Run the agent guard as sdlc orchestrator guard, after measuring its cost per tool call".
- In-flight: WI-0273 (master-broken signal) has landed and is the behavior to carry; the open drafts "gate-run: do not run a gate
  again when only work-item records changed since its passing run" and "Add STATE gate-wait: wait for the result of gate runs already
  started, without watching process names" change the gate turn mechanism that `primary-gates` shares, so they land first or
  this port carries what the script holds when the work item starts.

### Scope limits

- Only these seven subcommands move. The script is not deleted by this draft, and it keeps the other subcommands until their drafts
  have landed.
- Recording format, the bisecting rule, the signal's fields and the classification that reads them do not change.
- No new gate behavior, no change to which gates run, and no change to `gate-run` (it is in the first state-script draft).
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-primary-gates`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none.

#### No longer true, or changed, on master

- Line 15 "41 subcommands".
  - Line 72-74: "the open drafts ... \"Add STATE gate-wait: wait for the result of gate runs already started ...\" change the
    gate turn mechanism". `gate-wait` exists on master (`.claude/scripts/sdlc-orchestrator-state.mjs:93`, WI-0325) and `load-run` (`.claude/scripts/sdlc-orchestrator-state.mjs:61`) takes "its place in
    the queue of the gate turns" (`.claude/scripts/sdlc-orchestrator-state.mjs:65`-`66`); neither is in any draft.
  - The option lists match master (`.claude/scripts/sdlc-orchestrator-state.mjs:361`, `375`, `380`, `384`, `393`, `414`).

## Part 5: Add the sdlc orchestrator commands for the filing target, the steward and stability improver state and request decisions in place of the state script

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-orchestrator-state.mjs`, destination `sdlc`, proposed command `sdlc orchestrator <subcommand>` for each
subcommand. This is the last of five drafts that split the script's 41 subcommands. It takes the remaining groups of the table's
section "The state script's subcommands": `filing-target` (group "Reports", the other member `usage` is in the first draft of the
series), the group "Steward and stability improver" (`steward-baseline`, `steward-reviewed`, `stability-baseline`,
`stability-reviewed`) and the group "Request drafts" (`request approve`, `request reject`, which is one subcommand `request` of the
script with two actions). These are small commands used by the dev-only roles, the dispatcher and `scripts/launch.mjs`.

### Required behavior

Script and commands (the table's names): from `.claude/scripts/sdlc-orchestrator-state.mjs`, six subcommands become

- `sdlc orchestrator filing-target [--repository <path>]`
- `sdlc orchestrator steward-baseline`
- `sdlc orchestrator steward-reviewed --work-item <ID> [--work-item <ID> ...]`
- `sdlc orchestrator stability-baseline`
- `sdlc orchestrator stability-reviewed --covered <ID>[,<ID>...]`
- `sdlc orchestrator request approve <key>` and `sdlc orchestrator request reject <key> --reason <text>`

What the commands do that the script does today: `filing-target` prints, read-only, `{ schema, mode, sdlcSourceRepository,
draftDirectory }` (schema `sdlc-orchestrator-filing-target/v1`): mode `source` with the `requires-approval/` directory of the
request queue of the repository the user setting `sdlcSourceRepository` names, otherwise mode `proposal-only` with `<sdlc
home>/repositories/<slug>-<id8>/drafts`, and exit 1 with one line for a setting that is relative, empty, missing or outside every Git
repository, writing nothing. `steward-baseline` and `stability-baseline` record this repository's completed work items as already
reviewed or covered, only when no state exists yet (for the sdlc repository the steward baseline carries over the most recent
committed `.docs/process-reviews/state.json`), and print `created: false` and write nothing otherwise. `steward-reviewed` adds work
items to the steward state (the sdlc repository's `<sdlc home>/steward/state.json`, any other repository's
`<git-common-dir>/sdlc-orchestrator/steward.json`) and sets `reviewedAt`; `stability-reviewed` does the same for the stability
improver's coverage record; both check every identifier before writing anything. `request approve <key>` and `request reject <key>
--reason <text>` carry out the user's decision on a request draft with one rename of
`<main checkout>/.claude/.scratch/sdlc-work-item-new/requires-approval/<key>.md` to `accepted/` or `rejected/` (the reason goes to
`rejected/<key>.reason`), log a `request-approved` or `request-rejected` event, and exit 1 before anything moves for a key that is
not a plain file name, a missing draft, a draft already in the target directory or a reject without a reason. Options, JSON, exit
codes, state files and events are unchanged.

Places that run the script and must run the command instead:

- `filing-target`: every dev-only role's definition in `.claude/agents/` (`sdlc-planner.md`, `sdlc-strategy-reviewer.md`, `sdlc-implementer.md`,
  `sdlc-reviewer.md`, `sdlc-scope-request-reviewer.md`, `sdlc-integrator.md`, `sdlc-steward.md`, `sdlc-stability-improver.md`, `sdlc-work-item-scorer.md` and
  the dispatcher `sdlc-claude-entry.md`, which runs `node SCRIPTS/sdlc-orchestrator-state.mjs filing-target`), and `SKILL.md` section
  7 ("Dev-only roles and filing"). The schema `schemas/sdlc-orchestrator-filing-target/v1/` names the script in its description and
  is updated.
- `steward-reviewed` in `.claude/agents/sdlc-steward.md` and `stability-reviewed` in `.claude/agents/sdlc-stability-improver.md`.
- `steward-baseline` and `stability-baseline`: `scripts/launch.mjs` runs both when it starts a session. The change in `launch.mjs` is
  made by "Add sdlc launch in place of scripts/launch.mjs", which follows this draft; until then the script keeps them.
- `request approve` and `request reject`: the dispatcher definition `.claude/agents/sdlc-claude-entry.md` (the answer to a request
  draft awaiting approval) and `SKILL.md` section 3.8. `.claude/scripts/sdlc-request-filer.mjs` files what `request approve` moves
  and `.claude/scripts/sdlc-orchestrator-lib.mjs` documents the queue; those texts name the command form.
- The agent guard `.claude/hooks/sdlc-agent-guard.mjs`: the rule that only the dispatcher runs `request approve` and `request reject`
  is keyed to the state script's file name, the word `request` and the action word, the request-acceptor's allowed commands name
  it, and the guard's message for a write into the Git directory names it. The command forms
  (`sdlc orchestrator request approve|reject`, and `node <sdlc>/bin/cli.js orchestrator request approve|reject`) are matched by the
  same rules in the same change, and both forms stay accepted while both exist.
- Tests that spawn the script or pin its text and are re-pinned under `SKILL.md` section 6: `tests/orchestrator-request-drafts.test.ts`,
  `tests/claude-entry-dispatch.test.ts` (and `tests/claude-entry-dispatch/WI-0286.test.ts`), `tests/agent-definitions.test.ts` and
  `tests/agent-definitions/WI-0268.test.ts`, `WI-0284.test.ts` and `WI-0286.test.ts`, `tests/support/legacy-migration.ts`. The new
  commands get tests of their own.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of the state script" (the command
  form in the definitions and the guard) and through it "Add the sdlc orchestrator command group with usage and agents, on the
  orchestrator library moved into the package".
- Followed by "Add sdlc orchestrator file-requests in place of sdlc-request-filer.mjs" (the filer files what `request approve`
  moves), "Add sdlc launch in place of scripts/launch.mjs" (it runs the two baselines) and "Run the agent guard as sdlc orchestrator
  guard, after measuring its cost per tool call".
- In-flight: WI-0194 (the steward reviews other repositories, which changes the steward state it reads) and the open drafts
  "Steward: review every registered repository, read its sdlc usage, and record each one" and "Let a request draft declare dependsOn,
  and have the request filer write it into the filed request". The port carries what the script holds when this work item starts.

### Scope limits

- Only these six subcommands (seven names with the two request actions) move. After this draft and the four before it every
  subcommand is a command; the script file itself is deleted or kept as a forwarder as the first state-script draft's decision about
  the legacy `--link-source` layout says (README open decision 4).
- The queue directories, the draft header and the filer's rules (section 3.8 of `SKILL.md`) do not change. The proposal-only and
  source modes of the filing target do not change.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-filing-steward-requests`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

none. It defers the `launch.mjs` change (line 54-55: "The change in `launch.mjs` is made by \"Add sdlc launch in
  place of scripts/launch.mjs\", which follows this draft; until then the script keeps them.").

#### No longer true, or changed, on master

- Line 13 "41 subcommands"; line 83-84: "After this draft and the four before it every subcommand is a command". On master
    ten subcommands would remain.
  - Line 48-50 lists the definitions that run `filing-target` (ten names). Master: eleven files contain `filing-target`,
    including `.claude/agents/sdlc-rebaser.md`, which the draft does not list.
  - Line 77: "In-flight: WI-0194". WI-0194 has `status: complete`.
  - Still true: `scripts/launch.mjs:814` and `:819` spawn the state script for `steward-baseline` and `stability-baseline`.

## Part 6: Move the remaining state-script subcommands and the progress report into sdlc orchestrator commands, and remove the state script

### Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- The five state-script migrations before this one move 41 subcommands of `.claude/scripts/sdlc-orchestrator-state.mjs`. The
  script has 51 (the keys of `const commands`, lines 1877 to 2753).
- Ten are claimed by no migration: `load-run`, `prepare-worktree`, `gate-wait`, `release-stale-integrator-locks`, `land-plan`,
  `refreshed`, `rebase-compare`, `escalate`, `escalation-decide` and `progress`. The migrations' own lists name none of
  them.
- `progress` is the report of `.claude/scripts/sdlc-orchestrator-progress.mjs` (WI-0349, 421 lines), a module with no
  command-line entry that the state script imports (line 537). No migration covers that file.
- The first migration adds `sdlc orchestrator usage` but keeps `usage` in the state script, and no migration says who removes
  it or who removes the script.

### Required behavior

- Each of the ten subcommands is an `sdlc orchestrator` command with the options, output and exit statuses it has on master
  when this work item starts. A subcommand added to the state script after this request was written is included.
- The code of `sdlc-orchestrator-progress.mjs` is package code under `src/` behind `sdlc orchestrator progress`; the file is
  removed.
- `usage` is removed from the state script.
- After this work item no subcommand remains in the state script, and the file is removed. Every agent definition, the agent
  guard's rules, `SKILL.md`, `README.md` and every test that names the script or `STATE` uses the commands.
- Every caller by script path is changed in the same work item, or is named with the migration that changes it: on master the
  merge train and the branch refresher run state-script subcommands by path.

### Scope limits and choices for the plan

- Does not move the merge train, the request filer, the branch refresher, the guard or `scripts/launch.mjs`; each has its own
  migration later in the chain. Where one of them still calls the state script by path, the plan chooses between changing
  that call here and keeping a forwarder until that file's migration, and records which.
- The plan settles the legacy-forwarder decision that the five earlier state-script migrations each defer, once.

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
