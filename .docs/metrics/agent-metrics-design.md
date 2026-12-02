# Agent metrics: a deterministic, multi-repository design

## Purpose

The sdlc agents have no lasting record of what they cost, how long they take, or how their runs end.
`.claude/scripts/sdlc-run-usage.mjs` sums tokens per agent, stage and work item from Claude Code
transcripts when it is asked, and keeps no history. The orchestrator event log,
`sdlc-orchestrator/events.jsonl`, is evidence for the steward and not a metrics source. Without history
the steward cannot show that a change to an agent definition, a model choice or a cap reduced cost, time
or errors, and a change to dispatch cannot be measured.

This document designs lasting records of agent runs, in one store per machine that every repository on it
shares. It follows four principles (section "Principles"), recommends a persistence store, and describes
what an installer step, a report command and the steward would do with the records.

**This document is a design.** Everything under "Proposed" does not exist: no metrics are recorded, and no
store, switch, schema, installer option, command, view or agent change has been made. Statements under
"Today" describe the source on the WI-0239 context branch, and each names its file.

## How to read this document

- **Today** marks a statement about the sdlc tooling as it is on the context branch. It names the source
  file, and a function or a section where that helps. Section "The tooling today" lists these facts as
  T-1 to T-19, and the rest of the document cites them by that number.
- **Proposed** marks every record, table, script change, option, command and rule that this design
  introduces. None of it is implemented. A proposed element that needs a change to an existing script,
  agent definition or schema says so, so that the size of the later work is visible.
- Every identifier, hash, price, connection setting and timestamp in an example is synthetic. No real
  price, hash, run ID or secret appears in this document, because nothing about metrics is committed
  (principle 2), and that applies to this document too.
- Two statements come from the request and not from the repository. One is that PostgreSQL is already in
  use on the machine, by the tasks CLI; the repository holds no tasks CLI, so nothing here describes it
  beyond that statement. The other is that WI-0181 will be planned again, depending on this work item, after
  this work item is complete.

## The folder .docs/metrics/ and its layout

`.docs/metrics/` is the folder for metrics documentation. It is shared by this design and by the
documentation that WI-0181 (usage statistics for sdlc CLI invocations) writes when it is planned again
(section "Relation to WI-0181"), so that WI-0181 adds to it and does not create another location.

```text
.docs/metrics/
  agent-metrics-design.md     this document: the design of the store, run identity, data model,
                              repositories, installer step, reports and steward access
  <WI-0181 documentation>     added later by WI-0181 in this folder: what it records for each command
                              invocation, how that is read and switched on, and its own plan
```

- The folder has no index file yet. WI-0181 may add a `README.md` that lists both documents when it adds
  its own; this design does not write one.
- Each document is one topic, in a file named in lower-case words joined by hyphens.
- Metrics documentation never holds data: no rows, no price values, no real identifiers or credentials.
- Today `.docs/usage-statistics.md` exists outside this folder (T-16). Moving or replacing it is a decision
  for WI-0181; this design neither edits nor moves it.

## Relation to WI-0181

WI-0181 is "Research and document plan for usage statistics". Its request asks for statistics of sdlc CLI
command invocations: the command, its parameters, enough to count how often it is used, and the stage and
agent that ran it; how those statistics are read; and a comparison of options for a configurable toggle in
this repository and in others, with a recommendation and a plan.

**Today** (T-16), WI-0181 is `complete` on the primary branch and its document
`.docs/usage-statistics.md` records a plan: a per-invocation JSON record appended to
`sdlc-usage/commands.jsonl` in the repository's Git common directory, a clone-local Git setting
`sdlc.usageStatistics` as the toggle, and a read command `sdlc usage report`. That document names WI-0239
and asks that, once this design is complete, someone decides whether its records move into this store and
whether the machine-level settings should offer a default for all repositories.

This work item does not depend on WI-0181, and does not change its records or its document. The request
expects the opposite direction: after this work item completes, an operator makes WI-0181 depend on it, and
WI-0181 is planned again. WI-0181 then reads this document, its own request and record, and writes its
documentation in this folder.

### WI-0181 questions this design answers, and those it leaves

The questions are the ones in WI-0181's request (`work-item-request.md`) and its acceptance criteria
`WI-0181_REQ_001_AC_001`, `WI-0181_REQ_002_AC_001` and `WI-0181_REQ_003_AC_001`, plus the open questions
of its document.

| Question | Source in WI-0181 | Placed here | What this design says, or leaves |
| --- | --- | --- | --- |
| Where are invocation records kept, and how do they sit beside other metrics? | request, "write the document"; `REQ_001_AC_001` ("what is recorded"); document, "Where the records are kept" | Answered | They go in the same store and data model: a reserved table `command_invocations`, keyed like every row by repository ID and machine ID, with a nullable `run_id` that links an invocation to the agent run it happened in (section "Room for command-invocation records"). Importing the existing `commands.jsonl` lines, keyed by repository ID and their `id`, is possible without changing the record. |
| Which stage and agent ran a command? ("ideally by what stage/agent") | request, "ideally by what stage/agent"; `REQ_001_AC_001` | Answered in part | The claim carries the run ID (section "Run identity"), so an invocation attributed to a claim carries that run ID, and stage, agent, round, model and work item are then joins on `runs`, never copied. How the CLI finds the claim, and the caller kinds for hooks, the state script and people, are left to WI-0181 (its document has a proposal). |
| What exactly is recorded for each invocation: command, parameters, counting fields? | request; `REQ_001_AC_001` | Left | Only the shared keys and the table slot are fixed here. The record's fields, the rule for which option values may be recorded, and what is never recorded stay WI-0181's. |
| How are the statistics read? | request; `REQ_001_AC_001` ("how the recorded statistics are read") | Answered in part | There is one report command, `sdlc usage report`, for all metrics (section "Reporting"), with the invocation statistics as a reserved view named `commands`. Its groupings (by command, option, exit code, caller) are left to WI-0181. The report outline there and WI-0181's outline share the same command name and must be merged by WI-0181 (open question 6). |
| Which toggle options, per repository, in this repository and in others, and which is recommended? | request; `REQ_002_AC_001` | Answered for agent metrics, left for invocations | Section "Machine settings and the per-repository switch" compares where the switch lives and recommends a machine-level entry keyed by repository ID. Whether invocation recording shares that switch or keeps WI-0181's clone-local Git setting is left to WI-0181 (open question 5). |
| What is the plan to implement the toggle and the statistics? | request; `REQ_002_AC_001` ("the plan to implement it") | Left | This document gives phases for agent metrics (section "Implementation phases"). WI-0181 merges them with its own into one plan and turns the result into work items. |
| Retention of the records. | document, open question "Retention" | Answered for agent metrics, left for invocations | Agent-run rows are kept without a retention rule in revision 1 (section "Expected volume" gives the sizing). Invocation records are far more numerous than runs, so their retention is WI-0181's. |
| Should the steward and the dispatcher set a caller marker? | document, open question "The steward and the dispatcher" | Left | Both are runs in this design (the steward has a run ID; the dispatcher does not), so they can be attributed through the run ID. Marker mechanics stay with WI-0181. |
| Should the guard cross-check the claim rule with `agent_type`? | document, open question "The guard's `agent_type`" | Left | This design does not use the guard as a source of any fact. |
| Do the invocation records move into the store, and does the machine-level setting offer a default? | document, open question "WI-0239" | Answered | Yes, they can move into the store: the table slot, the shared keys and an import keyed by `id` are specified here. A machine-wide default switch is not recommended (section "Machine settings and the per-repository switch"). |
| Which paths WI-0181 may change, and which gates it passes. | `REQ_003_AC_001` | Not a question for this design | It binds WI-0181's own run; this design only names the folder it writes in. |

## Principles

The design follows four principles. Each states what the rest of the (proposed) design must satisfy.

### 1. Deterministic wherever possible

- **Facts are recorded by scripts, never reported by agents.** The writers are the dispatcher's scripts:
  `sdlc-orchestrator-state.mjs` (the commands the dispatcher runs: `claim`, `release`, `release-ended` and
  `event`, and `gate-run`, which the agents run), the dispatch classification, `scripts/launch.mjs`, and the installer. The dispatcher session
  is itself an agent (T-3), so its report of an outcome is not a source. The free text it logs with
  `event --type agent-finished --detail` is never read as an outcome. What it relays to a script, such as a
  run ID, is compared by the script, which logs a mismatch and goes ahead (section "Run identity").
- **Run outcomes are derived, never judged.** An outcome comes from the orchestrator state transitions and
  the Git commits that follow a run (for example the verdict a strategy reviewer committed, the decision of
  the review record committed last, the merge commit an integrator made, a needs-user flag). The rules are
  a table (section "Outcomes"). No agent's opinion of its own run is read.
- **Records are append-only and immutable.** A row is inserted once and never updated or deleted. A fact
  that is learned later is a new row (for example a run's end is a separate row from its start). Corrections
  are new rows with a higher revision that the views resolve.
- **Reports are pure functions.** A report is a function of the stored rows, the price rows and the
  configuration, with an explicit `--as-of` instead of the clock and a total order on its output, so the
  same inputs give byte-identical output. The clock, the machine and the locale are never inputs
  (section "Reporting").
- **Rules are thresholds in configuration that produce findings with stable IDs.** A rule compares a view's
  figure with a number from configuration and yields a finding with an ID that does not change between
  reports. A model never computes a metric; the steward reads the figures and the findings.

### 2. No metrics data in any repository

Nothing about metrics is committed in any repository: no rows, no price table, no credentials, and no
switch. The store, its settings, the price rows, the retry spool and the per-repository switch live on the
machine, outside every repository (section "Machine settings and the per-repository switch"). The
installer's metrics step commits nothing and writes no file inside a repository (section "Installer
integration"). The thresholds of the rules have defaults that ship as part of the sdlc code and may be
overridden in the same machine settings file (section "Rule findings it consumes"), so no repository file
holds any of them either.

### 3. Opt-in, and a write never blocks dispatch

- The proposed `metricsEnabled` switch decides everything. When it is off, nothing is written and nothing
  is checked: no store connection, no schema check, no hashing, no transcript read, no spool file. The only
  thing done is to read the one machine settings file (or find it missing, which means off).
- A failed metrics write never blocks, delays beyond a short bound, or fails a dispatcher command. It is
  logged as an event and retried, so each run still ends with exactly one record (sections "Delivery,
  retry and exactly one record" and "Runs that end without a recorded end").

### 4. Multiple repositories from the start

One store per machine is shared by every repository on it. Every row is keyed by the repository ID, work-item
IDs are never assumed to be unique across repositories, and repositories pinned to different sdlc versions
may write to the same store (section "Multiple repositories").

### What this design never does

It designs no budget enforced at run time and nothing that stops an agent. The metrics, views, findings and
levers only report. No rule gates dispatch, caps a run, ends an agent, or refuses a claim, whether because of
a cost, a time, an outcome, an identifier or any other figure. Nothing in the design makes `claim` or any
other dispatcher command refuse an entry or exit non-zero: a run ID that does not match is logged and the
claim goes ahead (section "Run identity"). A finding is read by the steward, who files a request for the
user to approve, as today.

## The tooling today

These are the facts about the tooling as it is on the context branch. They are the only statements in this
document that describe the present.

- **T-1. Run records from transcripts.** `.claude/scripts/sdlc-run-usage.mjs` (WI-0096) reads the Claude Code
  subagent transcripts `<transcripts>/<session>/subagents/agent-<id>.jsonl` whose
  `agent-<id>.meta.json` names an agent type in `DISPATCHED_AGENTS`: the planner, strategy reviewer,
  implementer, reviewer, scope-request reviewer, integrator and steward. The stability improver is not in
  that list. From a transcript it reads only the leading header lines `Repository`, `Work item`, `Stage`,
  `Round` and `Task` of the first user entry, each entry's timestamp, and per assistant message (counted
  once per `message.id`) the model and the four counts `input_tokens`, `output_tokens`,
  `cache_creation_input_tokens` and `cache_read_input_tokens`. A run record holds work item, task, stage,
  round, agent, one `model` (the first model seen), start and end (the first and last timestamp),
  `durationMs`, `finished` (`meta.finished === true`), `turns` and the tokens. `usageReport` sums them per
  agent, stage and work item, with the tier of the work item's last `planning` event. It is read-only and
  keeps no history. It reads no `tool_use` block. `defaultTranscriptsDirectory` places the transcripts
  under `~/.claude/projects/<main working tree path with every non-alphanumeric character replaced by "-">`.
- **T-2. The prompt header.** `buildPrompt` in `.claude/scripts/sdlc-dispatch-preview.mjs` builds each
  prompt in the classification: `Repository:`, `Primary branch:`, `Work item:`, `Stage:`, then `Round:`
  only when the item has a round, and further lines for some stages. The steward's and the stability
  improver's prompts have `Repository:`, `Primary branch:`, `Stage:` and `Completed since the last
  review:`, and no `Work item:` line. The prompt is built before the claim exists.
- **T-3. The dispatch cycle.** `.claude/agents/sdlc-claude-entry.md` (model `sonnet`) is an agent
  definition. For each `start` entry of the classification it runs `sdlc-orchestrator-state.mjs claim
  --work-item <ID> --stage <stage> --agent <agent> [--round <n>]`, starts the agent through the Agent tool
  with the entry's `prompt` exactly and, only when the entry has one, its `model`, and when the agent
  finishes it runs `release --work-item <ID>` and `event --type agent-finished --work-item <ID> --agent
  <agent> --detail "<one-line outcome>"`. If a claim is refused (exit 2) it skips the entry. At the start of
  a session it runs `release-ended`.
- **T-4. Claims.** `claim` (`sdlc-orchestrator-state.mjs`) writes `sdlc-orchestrator/claims/<ID>.json`
  with `workItemId`, `stage`, `agent`, `round` when given, `entryPid`, `at` and the configuration in
  force, refuses a second claim for the same work item with exit 2, and logs a `claim` event without the
  configuration. `--round` must be an integer of at least 1. The steward and the stability improver are
  claimed under the names `steward` and `stability-improver` (`PSEUDO_WORK_ITEMS`). `release` removes the
  claim and logs a `release` event with `workItemId`, `agent` and `stage`, and no round. `release-ended`
  removes the claims of a session that has ended (`isStale` in `sdlc-orchestrator-lib.mjs`) and logs one
  `release-ended` event for each (`workItemId`, `stage`, `agent`, `endedSession`).
- **T-5. The event log.** `logEvent` (`sdlc-orchestrator-lib.mjs`) appends `{ at, ...event }` as a JSON line to
  `sdlc-orchestrator/events.jsonl`, swallows every error, and never retries. `gate-run` logs `gate-start`
  and `gate-end` events with a `runId` (a random UUID), `workItemId`, `agent`, `command`, and for the end
  `waitMs`, `runMs` and `exitCode`; it has no claim or run identity of the agent run.
- **T-6. Runtime state location.** Runtime state lives in the repository's Git common directory under
  `sdlc-orchestrator/` (claims, items, events, primary-gates, gate-turns, and for a consumer
  repository `steward.json`), never in a working tree (header of `sdlc-orchestrator-lib.mjs`).
- **T-7. The classification.** `classifyRepository` reads committed Git objects and the orchestrator state,
  and returns `start` entries with `workItemId`, `stage`, `agent`, `round` when there is one, `model` when
  there is one, `capacity` (`regular` or `reserve`), `prompt`, and the fields `priority`,
  `effectivePriority`, `priorityFrom`, `unblocks`, `unblocksCount` and `unblocksWeight`. Those values are
  computed for each classification and never written into a record. A `blocked` item lists the blocking
  `dependsOn` entries as declared and a reason that names the cause of each foreign entry: `incomplete`,
  `missing`, `repository unavailable` or `invalid`. A dependency on another repository's work item is
  read from the primary branch of the checkout the `repositories` registry names (`foreignCauses`), with
  local Git commands; nothing is fetched. The integrator stages also use the author date of the branch tip
  as a waiting time (`tipAuthorTime`). The stages are the `ACTIONABLE_STAGES` and `START_ORDER` lists:
  `plan`, `plan-revise`, `strategy-review`, `plan-integrate`, `implement`, `rework`, `resume`, `review`,
  `scope-request-review`, `amendment-review`, `integrate`, `steward` and `stability-improver`.
- **T-8. The watch.** `.claude/scripts/sdlc-dispatch-watch.mjs` runs the classification on an interval
  (60 seconds by default, never below 10) and prints a line when what the dispatcher acts on changes.
- **T-9. State that outcomes could be read from.** The classification reads the strategy review round files
  `strategy-review/round-<n>.json` committed on the planning branch, with a `verdict` (`accept` or
  `revise`); the review record committed last on a context branch, whose
  `task.result.decision` it normalizes (`changes_requested` sends the work item to `rework`); implementation
  tasks whose status is `implemented`; and, from the orchestrator state, the `planning`, `needsUser`,
  `scopeRequest`, `amendment`, `handoff` and `reReview` records (`classifyBranch`, `classifyPlanning`,
  `reviewState` in `sdlc-dispatch-preview.mjs`). `scope-resolve` and `amend-resolve` log a decision of
  `approved` or `rejected`.
- **T-10. The installer.** `scripts/install.mjs` runs these steps in order: `installConfig` (the
  `repositories` entry, `basename(root)` to `root`, in `~/.sdlc/config.json`), hooks (only with `--hooks`),
  the skill link (only with `--skill`), `installAgents`, `installBinding` and `installGitignore`, and then
  prints one JSON report with the keys `repositoryRoot`, `config`, `hooks`, `skill`, `agents`, `binding` and
  `gitignore`. `installConfig` throws on an unreadable or malformed file, which fails the whole run before
  the later steps. `installBinding` and `installGitignore` are each wrapped so that an exception becomes
  `{ status: 'refused', reason }` and the other steps still run; the exit status stays 0. The binding commits
  `.sdlc/version.json` and six entry scripts on `main` or `master` only. Options are parsed before anything
  changes, and an unknown option fails with nothing changed (`parseArguments`).
- **T-11. Closed configuration.** The sdlc CLI configuration is closed: `assertConfig`
  (`src/core/configuration.ts`) accepts only `schema`, `repositoryRoot`, `schemaRegistryRoot` and
  `repositories` in `~/.sdlc/config.json` (and the other two layers), and throws `Unsupported sdlc config
  property` for any other; `schemas/sdlc-config/v1/sdlc-config.schema.json` has `additionalProperties:
  false`. The orchestrator configuration is closed the same way: `validateConfig`
  (`sdlc-orchestrator-lib.mjs`) rejects any key that is not in `DEFAULT_CONFIG`. Its layers are the sdlc
  file, the target repository's committed `.claude/sdlc-orchestrator.json`, and `launch.mjs` options.
- **T-12. Repository ID.** `repositoryIdentifier` (`src/core/global-reference.ts`; the classification has
  the same rule) is the normalized `remote.origin.url` (scheme, `git@`, a trailing `.git` and slashes
  removed), otherwise `local/<basename of the root>`.
- **T-13. The registry.** The installer's `repositories` entry is keyed by the directory name, so two
  repositories with the same directory name share one entry and the last one installed wins
  (`installConfig` overwrites the entry of the same name; SKILL.md section 7 says the same).
- **T-14. The steward.** `.claude/agents/sdlc-steward.md` takes one lock, `steward`, that is held across
  every repository (`lockDirectory` in `sdlc-orchestrator-lib.mjs`), reads the event log of "every
  repository that uses sdlc", improves the agent definitions in the sdlc repository, files requests only
  for the sdlc repository, and commits nothing in a consumer repository. The steward state of the sdlc
  repository is `~/.sdlc/steward/state.json`; a consumer's is `steward.json` in its Git common directory
  (`stewardStateFile`). Its tools are `Read, Grep, Glob, Bash, Edit, Write` under a guard hook.
- **T-15. Versions.** `package.json` has `version` 1.0.0, and SKILL.md section 7 says the pin
  `.sdlc/version.json` binds a repository to a `package.json` version that does not change with every merge.
  The entry scripts of a bound repository run only when the pin, the checkout's `package.json` version and
  `bin/cli.js --version` are the same, so on one machine a bound repository runs the sdlc checkout that
  `~/.claude/agents` links into, at that version.
- **T-16. WI-0181 and its document.** WI-0181 is `complete`, and `.docs/usage-statistics.md` records its
  plan (section "Relation to WI-0181").
- **T-17. Live agent definitions.** The agent definitions are read through the symlink
  `~/.claude/agents` to `<sdlc>/.claude/agents/`, so every repository uses the definitions of that
  checkout, and the steward edits them in place when no agent of that type runs (`sdlc-steward.md`,
  `installAgents` in `install.mjs`).
- **T-18. No metrics code exists.** The CLI has no `usage` command (`src/cli/commands/` holds none); the
  only reader of run usage is `sdlc-orchestrator-state.mjs usage`. No script reads a `metricsEnabled`
  setting, writes a store, or computes a hash of an agent definition.
- **T-19. The agent guard.** `.claude/hooks/sdlc-agent-guard.mjs` is the PreToolUse hook that each agent
  definition names. Its header calls it "a best-effort backstop, not a sandbox": shell redirection,
  indirect writes and scripts that call Git are not analysed. Among the rules that hold for every agent,
  `checkSharedConfig` blocks a command that writes the shared repository's Git configuration.

## Run identity

### The run ID

**Proposed.** Every agent start gets a run ID:

```text
<subject>-<stage>-r<round>-<n>-<unix-ms>
```

- `<subject>` is the work item ID, or the stage name for the two runs that have no work item (`steward`
  and `stability-improver`, T-4).
- `<stage>` is the dispatch stage (T-7).
- `<round>` is the round, or `0` when the stage has none. Rounds start at 1 (T-4), so `0` is unambiguous.
- `<n>` is the attempt number, starting at 1.
- `<unix-ms>` is the time in milliseconds since the epoch, 13 digits.

Examples (synthetic, and `WI-0000` is a made-up work-item ID): `WI-0000-review-r2-1-1700000000000` and
`steward-steward-r0-1-1700000100000`.

The first four parts are the **attempt key**, `<subject>-<stage>-r<round>-<n>`. Two properties hold, and a
refinement of the format must keep both:

1. **The attempt key groups retries.** A restarted or cancelled run starts a new attempt number for the same
   `<subject>-<stage>-r<round>`, so every attempt of the same piece of work shares that prefix and differs in
   `<n>`. Views group attempts by the prefix.
2. **Every attempt's ID is unique.** The timestamp makes every attempt distinct even if a counter were ever
   lost, so a restarted or cancelled run never overwrites another run's record.

The run ID is unique within one repository. Because work-item IDs are not unique across repositories
(principle 4), a run is identified in the store by the pair repository ID and run ID.

### Who creates it, and where it appears

The run ID has to reach the prompt, the claim, the events and the rows. T-2 and T-3 constrain how: the
prompt is built in the classification before any claim, and the dispatcher session that relays it is an
agent. **Proposed**, in this order:

1. **The classification mints the ID.** For each `start` entry, `buildPrompt`'s caller computes `<n>` as one
   more than the last attempt number recorded for `<subject>-<stage>-r<round>`, and `<unix-ms>` from the
   clock at classification. The entry gets the fields `runId` and `attemptKey`, and the prompt gets a header
   line `Run: <run ID>` after `Stage:` and `Round:`. Since the dispatcher passes the prompt exactly, the ID is
   in the transcript's first user entry, where `sdlc-run-usage.mjs` reads header lines. A `Run` header would
   be read with a shape check like the others (T-1).
2. **`claim` compares the relayed ID and never refuses.** When metrics are on and the start entry carries a
   run ID, `claim` gets `--run-id <id>` and compares it with its own arguments. Nothing in this comparison
   changes the exit status, writes less than `claim` writes today, or stops the agent from starting.
   - **A match is used.** The ID matches the grammar, its subject, stage and round equal `--work-item`,
     `--stage` and `--round`, and `<n>` is the next attempt number. The claim records the relayed ID as the
     run's ID.
   - **A mismatch is logged and the claim goes ahead.** The ID does not match the grammar, its subject,
     stage or round differ from the claim's arguments, or `<n>` is not the next attempt number, which is what
     a stale or duplicated `start` entry looks like. `claim` logs a `metrics-run-id-mismatch` event that names
     the relayed ID and the reason, and continues exactly as it does without metrics. It records its own run
     ID, built from its arguments: `<subject>`, `<stage>` and `<round>` from the claim, `<n>` as the next
     attempt number and `<unix-ms>` from its clock. The run therefore still has exactly one start row, and
     the relayed ID is kept in the start row as `prompt_run_id` so that the reconciliation pass (section
     "Runs that end without a recorded end") finds the start row of a transcript whose `Run` header is that
     ID and does not add a second one.
   - **Any other problem also goes ahead.** An unreadable or unwritable counter file, or any other error in
     the comparison, lets the claim go ahead with no run ID recorded and logs a `metrics-claim-unchecked`
     event. A missing run ID is a gap in the metrics, never a reason to stop dispatch; the reconciliation pass
     records a start row from the transcript's `Run` header when there is one.
   - **It exists only when metrics are on.** With metrics off the classification mints no ID, the dispatcher
     passes no `--run-id`, and `claim` behaves as it does today (T-4).
   - **No metrics code refuses a claim.** A claim is refused today only when something already holds the work
     item (T-4), and that is the only refusal. The comparison is a record of what happened, not a rule about
     identity, cost, time, outcome or quality.
   The attempt counter is a small file per subject, `sdlc-orchestrator/attempts/<subject>.json`, written
   only by `claim` with the existing atomic write (`writeJsonFile`), so claims for different work items never
   contend. A claim is already exclusive per work item (T-4).
3. **The claim holds the ID.** `claims/<ID>.json` gets `runId`, `promptRunId` (when it differs), `attemptKey`
   and the hashes of section "Recorded facts". `release` and every script that looks up the claim read the ID from the claim, so
   they need no relayed value.
4. **The events carry it.** The `claim`, `release` and `release-ended` events get `runId` (and `release` the
   round it lacks today), and `gate-start` and `gate-end` get the `runId` of the claim of their work item
   when one exists, under the name `agentRunId`, because they already have a `runId` of their own (the
   UUID of the gate run, T-5).
5. **Every row carries it.** Every metrics row of a run has `run_id`; rows that are not about a run
   (installer registrations, prices) have none.

**What this cannot see.** If the dispatcher session never calls `claim`, nothing is recorded for that agent
start, because a script never ran. The reconciliation pass (section "Runs that end without a recorded
end") also looks for transcripts whose `Run` header has no start row, and records them with
`source = 'transcript'`, so the loss is bounded to a run whose transcript is also absent.

## Recorded facts and data model

All of this is **proposed**. Column names are in `snake_case`; times are integer Unix milliseconds in UTC;
money is an integer number of micro-units of one currency per million tokens (no floating point anywhere
in the stored rows or in the arithmetic of a report); every table has `repository_id`, `machine_id`,
`recorded_at` (the writer's clock when the row was inserted, used only for `--as-of`) and `writer_version`
(section "Mixed sdlc versions"). Nothing in a row is free text from an agent.

### Identity tables

- `repositories(repository_id, name, registered_at)` records a repository that an install registered.
  `repository_id` is what `repositoryIdentifier` gives (T-12), `name` is the directory name for readability.
  No path and no host name is stored.
- `machines(machine_id, registered_at)`. `machine_id` is a random UUID that the installer creates once, in
  the machine settings file. It is never a host name or user name.

### runs

A run has two rows, so that every row can be immutable.

- `run_starts`, written by `claim`: `run_id`, `prompt_run_id` (the ID the prompt carried when it differs from
  `run_id`, otherwise null), `attempt_key`, `subject`, `work_item_id` (null for the two work-item-less runs), `stage`, `round`, `attempt`, `agent`, `model_requested` (the entry's `model` when it
  had one, otherwise the `model` of the agent definition's front matter), `definition_hash`,
  `definition_bytes`, `config_hash`, `sdlc_version`, `sdlc_commit`, `started_at`, `stage_start_state` (the
  facts of the outcome table that the stage reads, as they were at the claim), `source` (`claim` or
  `transcript`).
  - `definition_hash` is the SHA-256 of the bytes of `<sdlc checkout>/.claude/agents/<agent>.md`, which is
    what the symlink gives every repository (T-17). It is taken at claim time, which is the definition the
    run starts with.
  - `config_hash` is the SHA-256 of the canonical JSON (keys sorted) of the configuration the claim pins
    (T-4), so a change of a cap, model, round limit or gate list is visible as a new hash.
  - `sdlc_version` is the `package.json` version, and `sdlc_commit` the commit of the sdlc checkout whose
    script ran. The version alone is too coarse: it stays the same across merges (T-15).
- `run_ends`, written once per run by `release`, `release-ended` or reconciliation: `run_id`, `ended_at`
  (the script's clock at release), `last_activity_at` (the last transcript timestamp, when one is found),
  `transcript_found`, `transcript_finished` (the `finished` flag T-1 reads), `outcome`, `outcome_source`
  (which table row below it was derived from), `transition_kind`, `transition_ref` (a commit ID, a round
  file or an event time), `closed_by` (`release`, `release-ended`, `reconciliation`).
  A uniqueness rule on (`repository_id`, `run_id`) makes the insert idempotent and gives a run at most one
  end.
- The view `runs_v1` joins them; a run with no end row has outcome `open`, and that is a view value, not a
  stored one.

### Outcomes

The request names the outcomes accepted, revise, flagged, blocked, cancelled, crashed and abandoned, or a
refinement. The refinement here adds `advanced`, for a run whose job is to produce something that a later run
judges, so that "accepted" keeps its meaning of a verdict. The outcome is a function of two things that
scripts can read: the run's stage and the state transitions and commits between the claim and the end.

| Outcome | Meaning | Derived from |
| --- | --- | --- |
| `accepted` | A judging run's verdict was to go on. | `strategy-review`: a `round-<n>.json` committed with `verdict` `accept`. `review`: the review record committed last has a decision other than `changes_requested`. `scope-request-review` and `amendment-review`: `scope-resolve` or `amend-resolve` logged `approved`. |
| `revise` | A judging run's verdict was to send the work back. | `strategy-review`: `verdict` `revise`. `review`: decision `changes_requested`. Scope and amendment review: `rejected`. |
| `advanced` | A producing run left the committed state its stage exists to leave. | `plan`, `plan-revise`: commits on the planning branch after the claim. `implement`, `rework`, `resume`: commits on the context branch after the claim, and the implementation tasks `implemented`. `plan-integrate`, `integrate`: a merge commit on the primary branch after the claim. `steward`, `stability-improver`: the `steward-reviewed` or `stability-reviewed` event after the claim. |
| `flagged` | The work item was flagged for the user during the run. | The `needsUser` record in the item state has a time after the claim. It is set by `flag`, and also by the rejection of a scope or amendment request (`scope-resolve`, `amend-resolve`). |
| `blocked` | The run stopped on a precondition without changing anything. | No transition of any row above, no flag, and a transcript whose `finished` is true. |
| `cancelled` | The run did not end on its own account. | The claim was closed by `release-ended` (the dispatcher session ended, T-4) and no transition of the rows above was found. |
| `crashed` | The run's transcript shows no normal end. | No transition, and the transcript's `finished` is not true, or there is no transcript. |
| `abandoned` | The work item left the lifecycle during the run. | `work-item.json` on the primary branch has status `abandoned` or `withdrawn` at the end and did not at the claim. |

The precedence is `abandoned`, then the verdict of a judging stage (`accepted` or `revise`, so a rejected
scope request is `revise` although it also flags the work item), then `flagged`, then `advanced`, then
`cancelled`, `crashed` and `blocked`. A transition that was found always wins over `cancelled` and
`crashed`, because the work is on record. Each outcome row records which kind of transition
decided it. The success outcome of a stage, used by reports as "an accepted outcome", is `accepted` for
judging stages and `advanced` for producing stages.

Whether `finished` separates a normal end from a crash is an assumption that the work of phase 3 must check
against real transcripts (open question 3). The table is the proposal until then.

### Usage, tools and gates

- `run_usage(run_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, turns,
  revision)`: one row per run and model. The four counts are the four that `sdlc-run-usage.mjs` reads
  (`input_tokens` as uncached input, `cache_read_input_tokens`, `cache_creation_input_tokens`,
  `output_tokens`), counted once per `message.id` (T-1). Today a run record keeps only the first model,
  so splitting by `message.model` is new work. The rows are written by the script that records the end,
  which finds the transcript by the `Run` header. A transcript may still be written when the claim is
  released, so a later pass writes a row with a higher `revision` for the same run and model when the
  counts have grown; the views read the highest revision.
- `run_tool_calls(run_id, tool_name, calls)`: the count of `tool_use` blocks per tool name in the run's
  assistant entries. `sdlc-run-usage.mjs` reads no `tool_use` block today (T-1), so this is new, and the
  shape of the block in the transcript has to be confirmed by the work of phase 3 (open question 3). The
  name `advisor` is counted like any other tool name.
- `gate_runs(gate_run_id, run_id, work_item_id, agent, command, started_at, wait_ms, run_ms, exit_code)`:
  from the data that `gate-run` already logs as `gate-start` and `gate-end` (T-5). `gate_run_id` is the
  UUID it creates. `run_id` is the run ID of the claim of the work item when there is one (the proposed
  `agentRunId`). `gate-run` writes the row itself when the gate ends.

### Dispatch events

`dispatch_events(event_id, work_item_id, stage, round, kind, at, caused_at, priority, effective_priority,
unblocks_count, unblocks_weight, capacity, blocking, cause, blocking_repository_id)`.

- `kind` is `queued` (the item became a start candidate), `started` (a run was claimed), `blocked` and
  `unblocked`, and `held` (an urgent item that the role's caps did not let start, from `capacity.held`, T-7).
- `priority`, `effective_priority`, `unblocks_count`, `unblocks_weight` and `capacity` are the values the
  classification computed for the start entry (T-7). They are computed for each classification and never
  stored today, so storing them is new work.
- `blocking`, `cause` and `blocking_repository_id` are the blocking `dependsOn` entry as declared, its cause
  (`incomplete`, `missing`, `repository unavailable`, `invalid`, T-7) and, for an entry in another
  repository, that repository's ID, which the classification already computes.
- **When a queue entry is recorded.** Two timestamps exist and both are kept. `at` is the first time the
  recording saw the state; the classification runs every cycle and on the watch interval (T-8), so `at` is
  accurate to that interval. `caused_at` is, where a commit causes the state, the commit time of that
  commit (the request commit, the planning commit, the last implementation commit, the review commit, the
  commit that completes the last blocker), read from Git, which does not depend on how often anyone looked.
  Reports use `caused_at` when it is present and `at` otherwise, and say which.
- **Who writes it.** The `claim` command writes `started` and the priority fields itself, from a
  classification it runs in-process, so no value is relayed by the dispatcher session. `queued`, `blocked`,
  `unblocked` and `held` are recorded by the classification when metrics are on, as a diff against the
  last recorded state kept in `sdlc-orchestrator/` (outside the store), so a repeated classification writes
  nothing new. Each row's natural key is its repository, work item, stage, round, kind and cause, so a
  replay is idempotent.
- **Cross-repository blocking time.** A work item blocked on a work item of another repository (T-7) gets a
  `blocked` row with the foreign repository's ID, and an `unblocked` row when the classification no longer
  lists the entry. The blocking time is `unblocked` minus `blocked`, preferably from `caused_at`: the commit
  time of the foreign work item's completion on its primary branch, read through the registry the same local
  way the classification reads it. While the cause is `repository unavailable` the time cannot be computed
  and the view says so (`unresolved`) instead of guessing, because nothing is fetched (T-7).

### Prices

`model_prices(model, effective_from, input_micro, output_micro, cache_read_micro, cache_write_micro,
currency, revision)`: the micro-units of one currency per million tokens of each kind, effective from the
given time, one row per change. Nothing is committed: the rows are loaded into the store by an operator
command from a file outside every repository, and no price table is part of any repository or of this
document. A run's cost is the sum over its models of tokens times the price whose `effective_from` is the
latest not after `started_at`, computed in integer arithmetic with one fixed rounding rule (round half up,
once per run and model). A run whose model has no price row has a null cost, and a finding says so.

### Room for command-invocation records

WI-0181's invocation records fit the same store and data model without changing any table above.

- **Reserved table.** `command_invocations(invocation_id, run_id, at, ...)` is reserved. It carries the same
  `repository_id`, `machine_id`, `recorded_at` and `writer_version` as every table, `invocation_id` is the
  record's own unique ID (WI-0181's `id`), so an import of existing lines is idempotent, and `run_id` is the
  nullable link to the agent run during which the CLI ran. The columns beyond these are WI-0181's.
- **Attribution by join.** Stage, agent, round, model and work item are never copied into an invocation: they
  are the columns of `runs_v1`, found through `run_id`. An invocation that no claim covers (a person at a
  terminal, a hook outside a claim) has a null `run_id`.
- **Reserved view and name.** The report command reserves the view name `commands` (section "Reporting").
  The version of the view and of the record are WI-0181's.

### Versioned views

Reports, the steward and any later dashboard read views and never the base tables. A view is named with its
version (`cost_v1`) and is never changed in an incompatible way: a new version is a new view and the old one
stays until nothing reads it. Adding a column to a view is compatible. Each view's rows are totally ordered.

| View | One row per | Columns (proposed) |
| --- | --- | --- |
| `runs_v1` | run | the keys of `run_starts`; `ended_at`, `outcome`, `transition_kind`, `closed_by`; `duration_ms` (`ended_at` minus `started_at`, or `as_of` minus `started_at` for an open run); `open`. |
| `cost_v1` | run and model | `run_id`, `repository_id`, `work_item_id`, `stage`, `round`, `agent`, `model`, the four token counts, `cost_micro` (null without a price), `duration_ms`, `outcome`, `success` (the stage's success outcome), `definition_hash`, `config_hash`. |
| `waste_v1` | run | `run_id`, the cost and duration of the run, `waste_class` and `waste_reason`. The classes are `failed` (outcome `blocked`, `crashed` or `cancelled`), `abandoned`, `retried` (a run that has a later attempt with the same attempt-key prefix, so its work was done again) and `none`. A run that earned a `revise` verdict is not waste: it is counted in the rounds of the flow view. |
| `flow_v1` | work item and stage | `queue_wait_ms` (from `queued` to `started`, by effective priority), `blocked_ms` and `blocked_foreign_ms` (from the dispatch events), `run_ms`, `rounds_to_accept` (the number of judging runs of the stage up to and including the first `accepted`), `first_started_at`, `completed_at` where known. |
| `capacity_v1` | repository, role and hour | `running_max`, `starts`, `held` (urgent items held), `queue_max`, `caps` and `urgent_caps` in force (from the configuration the claims pinned), for hour buckets that are whole UTC hours. |
| `gates_v1` | gate run | `command`, `wait_ms`, `run_ms`, `exit_code`, the keys of the run. |

### Expected volume

The sizing is derived from the repository's own facts, as an estimate, not a measurement. The repository
holds 277 work-item directories on the context branch. The configured limits (`reviewRounds` 4 and
`strategyRounds` 2 in `.claude/sdlc-orchestrator.json`, and one planning run, one strategy review, one
implementation, one review and an integration or two per work item) put a work item at roughly 5 to 15 agent
runs, so the history so far is at most about 1,400 to 4,200 runs (the 277 directories include work items that
are request-only or not yet run). A run writes two run rows, one to three usage rows,
perhaps ten to twenty tool-call rows, zero to a few gate rows and a handful of dispatch rows: some 20 to 35
rows. The store would hold on the order of 30,000 to 150,000 rows for the history so far, a few megabytes,
growing by thousands of rows per week at the current pace. Invocation records (WI-0181) would be far more
numerous, and their sizing is WI-0181's; the store choice must leave room for that.

### How each fact is written

| Fact | Writer | Exists today? |
| --- | --- | --- |
| `run_starts` | `claim` | No. `claim` writes the claim file and a `claim` event (T-4). |
| `run_ends`, `run_usage`, `run_tool_calls` | `release`, `release-ended`, reconciliation | No. Usage is only computed on demand (T-1). |
| `gate_runs` | `gate-run` | Partly: the events exist (T-5), the rows and the run link do not. |
| `dispatch_events` | `claim`, the classification | No; the values are computed and not stored (T-7). |
| `model_prices` | an operator command | No. |
| `repositories`, `machines` | the installer | No (T-10 registers the repository in a different file). |

## Persistence store evaluation

### The candidates and the factors

Five candidates are compared: PostgreSQL, SQLite, DuckDB over JSONL or Parquet, a plain JSONL log, and
Prometheus. The factors are the request's eight, used as the headings in each assessment:

1. concurrent writers across agents, worktrees and repositories;
2. determinism;
3. manageable by an LLM through a CLI or SQL with readable text output;
4. scope across repositories and optionally machines;
5. expected volume;
6. setup, migrations and backup;
7. secrets handling;
8. dashboard data-source support.

This evaluation is part of the proposal. The writers would be short-lived script processes (a `claim`, a
`release`, a `gate-run`) run on behalf of every agent that is running, in every repository on the machine.
The caps in `.claude/sdlc-orchestrator.json` allow 36 agents at once in one repository (10 planners, 10
strategy reviewers, 4 implementers, 10 reviewers, 1 scope-request reviewer and 1 integrator), before the
urgent caps add more. The volume is small (section "Expected volume").

### PostgreSQL

- **Concurrent writers.** Pro: many processes insert at once without coordination, with row-level
  concurrency and transactions. Con: each short-lived script must open a connection, so a bound on the
  connection time is needed so that a down server cannot stall a command.
- **Determinism.** Pro: with explicit `ORDER BY`, the `C` collation, integer and `numeric` arithmetic and
  `percentile_disc`, a query is a pure function of the rows. Con: nothing enforces that, so the views must
  be written that way and tested (nothing may call `now()`).
- **Manageable by an LLM.** Pro: SQL through `psql`, with fixed-width text output, is the form an LLM handles
  best, and a read-only role limited to the views bounds what it can do. Con: needs a server and credentials
  that an agent should not hold, so the CLI, not the agent's shell, opens the connection.
- **Scope across repositories and machines.** Pro: one server serves every repository and, when reachable,
  every machine, with `machine_id` telling them apart. Con: a second machine needs the server to be
  reachable, which is an operator decision.
- **Expected volume.** Pro: tens of thousands to millions of rows are far inside its range, including
  WI-0181's invocation records. Con: none at this size.
- **Setup, migrations and backup.** Pro: a server is already running on this machine (the tasks CLI, per the
  request), so a database and a role are all that is needed; `pg_dump` and ordinary backups apply; additive
  migrations are plain DDL under an advisory lock. Con: a server dependency and a driver in the sdlc
  package (the repository has none today); the sdlc scripts must work when the server is down (spool).
- **Secrets handling.** Pro: roles and a separate read-only role; the secret can stay in the standard
  password file or an environment variable, never in a repository. Con: a secret exists at all, and an
  agent with the user's rights could read it (a guard rule can only block the obvious reads, T-19).
- **Dashboard data-source support.** Pro: the strongest: Grafana and nearly every BI tool read it directly,
  and views are a stable contract. Con: none.

### SQLite

- **Concurrent writers.** Pro: write-ahead logging allows many readers and one writer, and a busy timeout
  queues short writes; no server. Con: one writer at a time, and write locks over a network file system
  are unreliable, so it cannot be shared by machines.
- **Determinism.** Pro: queries are deterministic with explicit ordering and integers. Con: no percentile
  function, so median and p90 are computed in the report code, which is also deterministic but is code to
  maintain.
- **Manageable by an LLM.** Pro: the `sqlite3` shell prints readable text, and the SQL is the same kind.
  Con: needs the shell installed, or a driver; the file offers no role to restrict a reader to the views.
- **Scope across repositories and machines.** Pro: one file per machine serves every repository on it.
  Con: it does not reach a second machine without copying or a second system.
- **Expected volume.** Pro: millions of rows are fine on one machine. Con: none at this size.
- **Setup, migrations and backup.** Pro: no service; a file under the home directory; backup is a file copy
  made with the backup command; additive migrations are plain DDL. Con: the package requires Node 22
  (`engines`), which has a built-in SQLite module whose stability has to be checked before relying on it,
  otherwise a dependency is needed; two sdlc versions with different SQLite builds share one file.
- **Secrets handling.** Pro: no credentials at all; protection is the file's mode. Con: anyone who can read
  the file reads all of it, and there is no read-only role.
- **Dashboard data-source support.** Pro: usable through community data-source plugins and exports. Con:
  weaker than PostgreSQL; a dashboard would read the report JSON or a copy of the file.

### DuckDB over JSONL or Parquet

- **Concurrent writers.** Pro: writers append to separate files (one JSONL or Parquet file per writer and
  period), so they never contend, and DuckDB reads them all as one table. Con: DuckDB's own database file
  admits one writing process, so it is used only to read; and many small files need compaction.
- **Determinism.** Pro: SQL with explicit ordering is deterministic, and it has an exact `quantile_disc`.
  Con: parallel aggregation can reorder results without an `ORDER BY`, so each view must order totally; file
  listing order must not matter.
- **Manageable by an LLM.** Pro: the `duckdb` CLI prints readable tables and reads JSONL with SQL; the raw
  files are greppable. Con: another tool to install.
- **Scope across repositories and machines.** Pro: files of every repository under one directory are one
  query, and a shared file system or object store could hold several machines' files. Con: no registry of
  who wrote what beyond the files; no transaction across files.
- **Expected volume.** Pro: built for scans of large volumes, and Parquet is compact. Con: at this size it
  has no advantage over a database.
- **Setup, migrations and backup.** Pro: no server; backup is copying files. Con: schema change is a
  convention across files, with no enforcement; a native binary or package is needed to read.
- **Secrets handling.** Pro: no credentials. Con: file permissions are the only protection.
- **Dashboard data-source support.** Pro: some tools read Parquet or DuckDB directly. Con: support is
  thinner than for PostgreSQL, and a dashboard typically goes through a converted copy or the report JSON.

### A plain JSONL log

- **Concurrent writers.** Pro: one append of one line is atomic on a local file system when the line is
  shorter than the pipe buffer, and `events.jsonl` already works this way (T-5). Con: the guarantee is
  weaker for longer lines and not available over a network file system.
- **Determinism.** Pro: an append-only text log is the simplest immutable record. Con: reading it is code in
  every reader: parsing, ordering, de-duplicating, aggregating; a partial last line must be tolerated.
- **Manageable by an LLM.** Pro: `grep` and `jq` need nothing installed on most machines. Con: no query
  language for joins and percentiles, so an LLM writes `jq` programs for each question, which is the
  opposite of a stable view contract.
- **Scope across repositories and machines.** Pro: one file per machine is easy. Con: the existing log is
  per repository, in the Git common directory, so a cross-repository answer reads every file.
- **Expected volume.** Pro: fine to a few hundred thousand lines. Con: every report rereads the file; no
  index.
- **Setup, migrations and backup.** Pro: nothing to set up, back up by copying. Con: schema evolution is only
  convention, and there is no store version to check.
- **Secrets handling.** Pro: no credentials. Con: file permissions only.
- **Dashboard data-source support.** Con: none directly; a dashboard needs a converter. Pro: the report JSON
  could serve one.

### Prometheus

- **Concurrent writers.** Con: Prometheus pulls from endpoints that stay up, and short-lived scripts would
  need a push gateway, which is meant for service-level batch jobs, not for per-run facts. Pro: many
  scrapers and targets are handled well.
- **Determinism.** Pro: samples are not edited once stored. Con: a query depends on scrape times, staleness and evaluation time, so a result cannot be
  a pure function of stored rows with an explicit as-of, and counters cannot carry one row per run.
- **Manageable by an LLM.** Con: PromQL output is readable but the model of series and labels does not fit
  per-run facts, and a high-cardinality label such as a run ID is discouraged. Pro: good for rates.
- **Scope across repositories and machines.** Pro: a label per repository and machine is natural, and it
  federates across machines. Con: the work-item ID and run ID that every cross-repository question needs
  are per-run labels, which it handles badly.
- **Expected volume.** Con: per-run labels at this volume are the wrong use; aggregated counters would be
  fine. Pro: it is built for large numbers of samples.
- **Setup, migrations and backup.** Con: a server to run and a retention to set, and no migrations because
  the data has no schema, so the exact history cannot be reconstructed. Pro: no migrations.
- **Secrets handling.** Pro: scrape endpoints need no secret on a trusted network. Con: authentication is
  an operator concern.
- **Dashboard data-source support.** Pro: the best for time-series dashboards. Con: it answers rate questions,
  not "cost per accepted outcome of the last 40 reviews".

### Side by side

`++` is a clear strength, `+` an acceptable fit, `-` a weakness, and `--` a mismatch for this use.

| Factor | PostgreSQL | SQLite | DuckDB over files | JSONL log | Prometheus |
| --- | --- | --- | --- | --- | --- |
| Concurrent writers | ++ | + | + | + | -- |
| Determinism | + | + | + | + | -- |
| Manageable by an LLM | ++ | + | + | - | - |
| Scope across repositories and machines | ++ | + | + | + | + |
| Expected volume | ++ | ++ | ++ | + | - |
| Setup, migrations, backup | + | ++ | + | + | - |
| Secrets handling | + | ++ | ++ | ++ | + |
| Dashboard data source | ++ | - | - | -- | ++ |

### Recommendation

**Recommended: PostgreSQL**, in its own database (not the tasks CLI's), with a writer role that can only
insert into the tables, an owner role for migrations, and a reader role that can only select from the
versioned views.

- **The existing PostgreSQL decides it.** The request states that PostgreSQL is already used on this
  machine by the tasks CLI. Its setup cost, the usual objection to a server, is already paid: no new
  service, an existing backup habit, and an LLM-friendly SQL interface. A separate database keeps the
  tasks CLI's schema, migrations and backups apart from this one, and the design reads nothing of that CLI.
- **It fits the factors that matter most here.** Concurrent writers across many worktrees and repositories
  need no coordination, a read-only role bounds what the steward can reach, a second machine can write to
  the same store, and a dashboard needs nothing more than a data source.
- **The costs are handled, not ignored.** A server can be down or slow, so every write goes through a local
  spool and a bounded connection time (section "Delivery, retry and exactly one record"); the sdlc scripts
  never fail because of it (principle 3). The server and the credentials are outside every repository
  (principle 2). A PostgreSQL driver becomes a dependency of the sdlc package; that is a cost of the later
  work, noted in the open questions.

**What would change the recommendation:**

- If the machine's PostgreSQL goes away, or the operator does not want a server involved in a development
  tool, **SQLite** is the next choice: one file, no credentials, and the same SQL views; the table design
  here would carry over, and only the percentile computation and the missing reader role differ.
- If the volume becomes mainly invocation records with scans over very large ranges, or the history is to
  be shared as files, **DuckDB over Parquet** becomes attractive for the analytic reads, still with the
  rows written once.
- If only a live view of rates is wanted and per-run history is not, **Prometheus** would suit, but it cannot
  meet the determinism principle or the questions the steward must answer, so it would be an addition for
  dashboards and not the store.
- If no database and no new dependency are acceptable at all, **a JSONL log** is the fallback, with the
  cost that every reader implements the joins.

## Multiple repositories

Everything in this section is **proposed**; the only present facts it uses are T-7 and T-10 to T-13.

### One store, keyed by repository ID

- **One store per machine.** Every repository on the machine writes to the same store. The settings that
  say which store live in one machine file (section "Machine settings and the per-repository switch").
- **The key is the repository ID.** Every row has `repository_id`, the value `repositoryIdentifier` gives (T-12): the
  normalized origin URL, or `local/<directory name>` when there is no origin. That is the identity that
  cross-repository `dependsOn` already uses (T-7), so a blocking row can name the other repository by the
  same ID.
- **Work-item IDs are never assumed unique across repositories.** Two repositories can both have a work item with the same ID.
  Every key that contains a work-item ID or a run ID also contains `repository_id`, and every join, view and
  report groups by it. The run ID is unique within a repository only (section "Run identity").
- **Where the ID is weak.** A repository without an origin gets `local/<directory name>`, so two such
  repositories with the same directory name collide, and the registry has the same limit (T-13). The
  installer's metrics step refuses to enable metrics for such a repository whose ID is already registered
  with a different registered root, and says so (section "Installer integration"). Two clones of one
  repository on one machine have the same ID and are treated as one repository; `machine_id` separates
  machines.

### Mixed sdlc versions

Repositories on one machine run the one checkout `~/.claude/agents` links into, but other machines, a
rebinding or several checkouts of sdlc (its own worktrees, for example) can write to the same store at
different versions (T-15).

- **Additive-only migrations.** A schema change adds tables, adds nullable (or defaulted) columns, or adds a
  new view version. It never drops, renames, retypes or tightens anything that exists, and never edits a row.
- **Writers record their version.** Every row has `writer_version`, the sdlc version and the metrics schema
  version the writer was built for, as in `0.0.0+schema1` (synthetic). The `repositories` registry row also
  records the schema version at registration.
- **The store knows its schema version.** A one-row table `metrics_schema(version, applied_at)` is
  advanced by migrations only, and a migration runs under an advisory lock and is idempotent, so two
  installers cannot collide.
- **An older writer on a newer store** inserts the columns it knows; new columns are nullable or defaulted,
  so the insert is valid. Its rows say which version wrote them, and a view that needs a newer column treats
  null as unknown.
- **A newer writer on an older store** does not migrate the store: only the installer and the explicit
  migrate command do, never a dispatcher command in the middle of a run. It writes the rows to the spool
  and logs one `metrics-store-older` event, and the rows are inserted, complete and unchanged, once the store
  is migrated (additivity makes the replay valid).
- **An unreadable version** (the version row missing or from a schema the writer cannot parse) is treated
  as "do not write": spool, log, retry.

### Machine settings and the per-repository switch

The machine-level settings are the store kind, the connection and the credentials. They are not a property
of any repository, so they live outside every repository, in a file that only the machine owner can read.
The per-repository switch, `metricsEnabled`, is separate from them and says whether one repository writes.

**Proposed location of the settings.** One file on the machine, `~/.sdlc/metrics/config.json`, with mode `0600`:

```json
{
  "schema": "https://schemas.example.invalid/metrics-config/v1",
  "machineId": "00000000-0000-4000-8000-000000000000",
  "store": {
    "kind": "postgresql",
    "host": "localhost", "port": 5432, "database": "example_metrics", "user": "example_writer",
    "passwordFrom": { "environment": "EXAMPLE_METRICS_PASSWORD" }
  },
  "repositories": {
    "github.com/example/repository": { "metricsEnabled": true }
  }
}
```

(Synthetic; the real schema identifier would be assigned when the file is specified.) The file never holds a
password: `passwordFrom` names where the secret is read at connection time (an environment variable, or the
standard PostgreSQL password file). A spool directory, `~/.sdlc/metrics/spool/`, sits beside it.

**Where the switch lives.** The request names three places: an entry in `~/.sdlc/config.json`, a committed
setting under `.sdlc/`, or both. Two more are worth comparing because the source offers them.

| Location | Pros | Cons |
| --- | --- | --- |
| A. A property in `~/.sdlc/config.json` | One file with the registry the installer already maintains (T-10). Nothing committed. Read with no Git process. | The CLI configuration is closed (T-11): a new property needs a schema and `assertConfig` change, and while it is in the file a CLI without that change fails most commands, for every repository on the machine. The registry key is the directory name, so same-named repositories share one entry (T-13). |
| B. A committed setting under `.sdlc/` | Visible and reviewed, shared by every clone. Sits beside the version pin. | Commits a setting about metrics, against principle 2. One contributor's choice applies to every clone and contributor. It changes only by a commit on the primary branch, and a branch cut earlier sees the old value. The binding commits only on `main` or `master` and refuses elsewhere (T-10), and the sdlc repository has no `.sdlc/` directory. The CLI reads no configuration from the target repository (T-11). |
| C. Both A and B | A person could override a committed default locally. | Needs a precedence rule for two places that disagree, and keeps every problem of B. |
| D. A clone-local Git setting (WI-0181's recommendation for invocation records, T-16) | Nothing committed, no schema change, per clone, the agent guard blocks agents' commands that write the shared Git configuration (T-19). | One Git process per read; invisible to a report that lists which repositories are on; per clone and not per repository ID, so two clones of one repository can disagree; a switch in `.git/config` and the store settings in another file are two places to read. |
| E. **The `repositories` map of the machine metrics file above** (recommended) | Nothing committed (principle 2). Keyed by repository ID, not by directory name, so same-named repositories do not collide (T-12, T-13). Not read by the CLI configuration, so it needs no change to the closed schema and no older CLI can fail on it (T-11). Read with one file read and no Git process once the ID is known. It lists, in one place, which repositories write, beside the store they write to. The installer sets it in the same atomic update that registers the repository. | A new machine file, which every writer script must read. It is per machine, so a second machine is enabled by its own install. The repository ID needs one Git process the first time (the claim then keeps it for the run). |

**Recommendation: E.** It is the only place that keeps principle 2, avoids the closed-schema failure that
WI-0181's own document found for option A, and works the same in the sdlc repository and in every other
repository. A switch in the sdlc repository's committed configuration is not used, because a committed
orchestrator setting is closed as well (T-11) and committed.

There is no machine-wide "all repositories on" switch in revision 1: a repository writes only when its own
entry says so, so that a temporary repository (which tests create) never writes by accident. This answers
WI-0181's open question on whether a default should be offered.

**Disabling.** `metricsEnabled: false`, or no entry, or no machine file, or no `repositories` entry for the
repository's ID, all mean off. Turning it off keeps the rows already written.

### Cross-repository blocking time

Dispatch resolves `dependsOn` entries on other repositories' work items from the checkouts in the registry,
and reports the cause per entry (T-7). The blocked and unblocked rows of "Dispatch events" carry the foreign
repository's ID, so `flow_v1.blocked_foreign_ms` is the time a work item waited on another repository, and a
report can group it by that repository. The limits are the ones dispatch has: a repository that is not
registered or has no checkout is `repository unavailable`, which no timing can be derived from, and nothing is
fetched.

### Scoping reports, and which steward sees what

- **Scopes.** A report covers one repository (the default, the one the command is run in or the one that
  `--repository <name>` selects, which exists today) or every repository in the store
  (`--all-repositories`). A repository filter is by repository ID.
- **The consumer steward sees its own repository.** The steward of a consumer repository (T-14) reads
  metrics scoped to that repository's ID. It files nothing about other repositories and commits nothing in
  the consumer repository.
- **The sdlc steward sees all of them.** The steward that runs for the sdlc repository (T-14) can read every
  repository's metrics, because it is the one that changes the agent definitions, the configuration
  defaults and the scripts that all repositories share, and a change to a shared definition has to be judged
  across all of them. It already reads the event log of every repository (T-14).
- **Why the line is drawn there.** A consumer repository's figures (its work-item IDs, costs and outcomes)
  should not flow into another repository's reports and requests, and the steward of a consumer
  repository has no authority over shared tooling.
- **How it is enforced, and the limit of that.** The report command takes the scope from the repository it
  runs in and accepts `--all-repositories` only when it runs in the sdlc repository (the same test as
  `isSdlcRepository` in `sdlc-orchestrator-lib.mjs`). This is a convention enforced by the command and by
  the agent guard (a best-effort backstop, T-19), not a security boundary: the agents run with the user's rights. The reader database role
  limits what can be read to the views, not to a repository.

## Installer integration

**Proposed.** `scripts/install.mjs` gets a metrics step with two options, `--metrics` and `--no-metrics`, or a
refinement, and a `metrics` entry in its JSON report. It is modelled on `installBinding` and
`installGitignore` (T-10), and not on `installConfig`: its failures are reported and never fail the other
steps. Unlike the binding and gitignore steps, it commits nothing and writes no file inside the repository.

### What an install does

With `--metrics`, in this order, stopping at the first refusal:

1. **Machine store settings.** If `~/.sdlc/metrics/config.json` does not exist, create it (mode `0600`) with
   a new random `machineId` and the store settings given by further options or by the environment
   (store kind, host, port, database, the user, and the name of the environment variable or password file
   that holds the secret). The installer never reads, prints or writes the secret itself. If the file
   exists and parses, keep every property and entry and change only what this step owns. If it exists and
   is not a JSON object or does not match, the step is `refused` and the file is left alone.
2. **Store migrations.** Connect with a bounded time and apply the additive migrations up to the version this
   installer carries, under the advisory lock. A store whose schema is already newer is not touched: the
   step reports it and goes on, because an older installer can write to a newer store. A store that cannot
   be reached is `refused` with the reason, and nothing else of this step is done.
3. **Register the repository.** Insert the `repositories` row (repository ID, directory name) idempotently.
   A repository whose ID is `local/<name>` and is already registered with a different root is refused
   (section "Multiple repositories").
4. **Set the switch.** Set `repositories[<repository ID>].metricsEnabled` to `true` in the machine file, in
   the same atomic write (write a temporary file in the same directory and rename, as `installConfig`
   does when it updates an existing file).

With `--no-metrics` the step sets `metricsEnabled` to `false` for the repository and does nothing else: the
store, the registered row and every row already written stay. Without either option, the step changes
nothing and only reports the repository's current state.

`--metrics` together with `--no-metrics` is an argument error, reported by `parseArguments` before anything
changes, like an unknown option (T-10). A new `--help` paragraph says that metrics are off by default and
that nothing about them is written into the repository.

### The JSON report entry

The report gets a `metrics` key, after `gitignore`, in the shape `{ status, ... }`:

| `status` | When | Other fields |
| --- | --- | --- |
| `unchanged` | The switch, the registration and the schema already match what the options ask for; or neither option was given. | `enabled` (the current switch), `schemaVersion` when the store was reached. |
| `configured` | `--metrics` changed something: the settings file, the migrations, the registration or the switch. | `enabled: true`, `settingsCreated`, `migratedFrom` and `migratedTo` (null when no migration ran), `registered`. |
| `disabled` | `--no-metrics` set the switch off, or it was already off after the option. | `enabled: false`. |
| `refused` | The step could not do what was asked. | `reason`, one line: the settings file is not valid or not an object, the store is unreachable, the store schema cannot be read, the repository ID is already registered with a different root, or any exception, as the binding step does. |

### Idempotence and isolation

- A second run with the same options gives `unchanged`: the settings file is rewritten only when an entry
  changes, as `installConfig` does for an existing registry file (T-10), and the migrations and the registration are
  idempotent.
- Every failure is caught and becomes `refused`; the other steps still run and the exit status stays 0.
  Only an argument error ends the run, before anything changes.
- **Never into the repository.** The step writes only under `~/.sdlc/metrics/` and into the store. It writes no
  credential and no row into the repository, makes no commit, and does not touch `.gitignore`, `.sdlc/` or
  the binding.
- **Agents do not run it.** A guard rule would block agents from running `install.mjs` with `--metrics` or
  `--no-metrics`, so an agent cannot switch metrics on or off for itself, as WI-0181's document proposes for
  its own option. Like every guard rule it is a best-effort backstop (T-19).
- **The installer's own checkout.** In the sdlc repository the binding is `self` (T-10); the metrics step
  runs there like anywhere else.

## Delivery, retry and exactly one record

**Proposed.** Principle 3 requires that a failed write never block dispatch and that each run still end
with exactly one record. `logEvent` swallows errors and does not retry (T-5), so this is a new mechanism.

1. **Spool first.** A script that writes a row first writes the row, as one file named from its natural key
   (`<repository ID encoded>/<table>/<key>.json`), into `~/.sdlc/metrics/spool/`, with the atomic temporary
   file and rename that `writeJsonFile` uses.
2. **Then try the store**, once, within a short bound (a connect and statement timeout of a few seconds,
   configurable). On success, remove the spool file. On failure, leave it and append a
   `metrics-write-failed` event (with the table and key, never the row) to `events.jsonl`.
3. **Inserts are idempotent.** Every insert is "insert if the natural key is absent", so a retry, a replay
   after a crash between the insert and the removal of the spool file, or a second writer cannot make a
   second row. For `run_ends` that makes exactly one end row per run.
4. **Retry** happens on the next write of any script, at every launch (reconciliation) and on the explicit
   command. Rows replay in the order of their file names, so the result does not depend on when they run.
5. **When metrics are off**, none of this exists: no spool file, no connection (principle 3).
6. **Timing.** The bound keeps `claim` and `release` from waiting on a slow server, so the dispatcher's
   delay is the bound at worst.

The spool is outside every repository (principle 2). The residual risks are the home directory being lost
before a replay, and a spool file that is never replayed because no script runs again; the second is
covered by the launch pass and the on-demand command.

## Runs that end without a recorded end

This section is **proposed**. A run has no recorded end when its claim is never released through the normal path or its end write never
reached the store: the dispatcher session ends (T-4 handles the claim with `release-ended`, which records
nothing about the run), the machine stops, the home directory's spool is not replayed, or the Git common
directory is removed.

### Approaches

| Approach | Pros | Cons |
| --- | --- | --- |
| A. Record the end when the dispatcher clears a stale claim (`release-ended`, and the `release` the user's answer runs for a stale claim) | The evidence is freshest here: the claim, the transcript and the Git state are all still there. It is where a claim dies today (T-4), so there is no new process. It needs no schedule. | It covers only claims that are released through these commands. A run whose claim was released normally but whose end write failed is not covered, and neither is a claim file deleted by hand or a repository whose Git common directory is gone. |
| B. An idempotent reconciliation at launch (`scripts/launch.mjs` compares claims, the spool, transcripts and the store, and inserts what is missing) | Covers everything A does not: failed writes, hand-removed claims, transcripts with no start row. It is safe to repeat. | It runs only at launch, so a session that runs for days does not reconcile until the next launch. Evidence may be older at that point (the Git state moved on), so some outcomes can only be `crashed` or `cancelled` with `closed_by = 'reconciliation'`. It adds work to launch. |
| C. An on-demand command (`sdlc usage reconcile`) | The operator or the steward can run it at any time, for one repository or all. It is easy to test. | Depends on someone running it; until then a report shows `open` runs, and the reports of two days differ for the same data. |
| D. A combination of A and B, with C as the same function exposed | Records the end with fresh evidence where it can (A), has a safety net for everything else (B), and the operator can run the same pass at any time (C). One function, called from three places, and idempotent. | The most places to wire, and the three paths must give the same row for the same inputs, which a test has to prove. |

### Recommendation: D

Record at the clearing of a stale claim, run the same idempotent reconciliation at every launch, and expose
that function as `sdlc usage reconcile`. The rules for the reconciliation, all deterministic:

- A claim that exists and is stale (T-4, `isStale`) gets an end row with `closed_by` `release-ended` or
  `reconciliation`, `ended_at` the script's clock, and the outcome from the table above using the evidence
  that remains.
- A `run_starts` row (in the store or in the spool) with no `run_ends` row, whose claim no longer exists, gets
  an end row at the last transcript timestamp, or at the start time when there is none, with `crashed` or the
  transition's outcome.
- A transcript whose `Run` header matches neither the `run_id` nor the `prompt_run_id` of any `run_starts` row
  gets a start row with `source = 'transcript'`.
- Nothing is rewritten: a run that already has an end row is left as it is, so running it twice changes
  nothing.
- A run still `open` at report time is shown as `open`, with its age computed from `--as-of`, and the finding
  `MET-OPEN-001` names the ones older than a threshold. Nothing stops it.

## Steward access

This section is **proposed**: no steward reads any metric today (T-14).

### How the steward reads

- **Read-only.** The steward reads through `sdlc usage report` (section "Reporting") and through read-only
  queries: `sdlc usage query` runs a single `SELECT` against the versioned views with the reader role,
  prints a fixed-width table, and refuses anything else. The CLI opens the connection; the steward's Bash is
  never given the credentials (a guard rule would block reads of `~/.sdlc/metrics/`, a best-effort backstop
  (T-19)).
- **Scoped as in section "Scoping reports, and which steward sees what".** A consumer steward's report and
  query are limited to its repository's ID, and only the sdlc steward may ask for every repository.
- **The steward's own run is a run.** The steward and the stability improver are recorded like any other
  agent (the reader of T-1 lists the steward but not the stability improver, which the proposed reader must
  add), so their cost is visible to the process review.

### Rule findings it consumes

A rule is a threshold in configuration; a finding is a rule applied to a view, with a stable ID.

- **ID format.** `<rule ID>/<repository ID>/<scope>`, for example `MET-WASTE-001/github.com/example/repository/implement`
  (synthetic). The ID has no date, window or figure in it, so a condition that persists keeps its ID across
  reports, and a request can cite it.
- **Proposed rules**, with the view and the threshold each reads:

| Rule ID | Condition | View |
| --- | --- | --- |
| `MET-WASTE-001` | The share of a stage's cost in runs with a waste class other than `none` is above a threshold, over runs at least a minimum count. | `waste_v1` |
| `MET-ROUNDS-001` | The median of `rounds_to_accept` for a stage is above a threshold. | `flow_v1` |
| `MET-COST-001` | Between two `definition_hash` values of one agent, each with at least a minimum number of runs, the median cost per success rose by more than a threshold. | `cost_v1` |
| `MET-WAIT-001` | The p90 of `queue_wait_ms` for an effective priority is above a threshold. | `flow_v1` |
| `MET-BLOCK-001` | The p90 of `blocked_foreign_ms` for a repository pair is above a threshold. | `flow_v1` |
| `MET-GATE-001` | The p90 of `run_ms` or `wait_ms` of a gate command is above a threshold. | `gates_v1` |
| `MET-OPEN-001` | A run has been `open` for longer than a threshold at `--as-of`. | `runs_v1` |
| `MET-GAP-001` | Runs have no usage rows or no price (null cost). | `cost_v1` |

- **Where the thresholds live.** In configuration (principle 1), in two layers: defaults that ship in the
  sdlc code, and overrides in a `rules` section of the machine settings file, keyed by repository ID like the
  switch. Neither is in a repository file, which keeps principle 2 and avoids the closed orchestrator
  configuration (T-11), whose `validateConfig` would reject a new key in every repository until each sdlc
  version knew it. A change of a default is a change of sdlc code, reviewed like any other.
- **A finding is a report, not a gate.** Nothing refuses a claim or stops a run because of a finding.
- **Requests cite the finding and the query.** A request that the steward files for the sdlc repository
  (T-14) names the finding ID, and the exact command line that reproduces it, including `--as-of`, so the
  planner and the reviewer can run it and get the same bytes.

### The example questions

Each question is answered by a stated report command and view. The commands are the proposal of section
"Reporting"; the sample options are illustrative.

1. **Cost and time per accepted outcome, by stage and model.**
   `sdlc usage report --view cost --by stage --by model --since <t> --until <u> --as-of <a>`. The rows hold
   the number of runs, the number whose outcome is the stage's success outcome, the total cost and time,
   and the cost and time per success (integer division of totals by the count, rounded half up). A group with
   no success shows no figure rather than a division by zero.
2. **Wasted runs.** `sdlc usage report --view waste --by stage --by waste-class`. The rows hold the number
   of runs, their cost and time, and their share of the stage's total; `MET-WASTE-001` is this view over a
   threshold.
3. **Rounds to acceptance.** `sdlc usage report --view flow --by stage`. The rows hold the number of work
   items, and the median, p90 and maximum of `rounds_to_accept`.
4. **Cost before and after a change of an agent definition.**
   `sdlc usage report --view cost --by agent --by definition-hash`. Each row is one definition hash with its
   counts of runs and successes and the median and p90 of cost per run, listed in order of each hash's
   first start time. **No inference:** the report shows counts, medians and p90 for each hash side by side,
   and states no significance, trend or cause; two hashes with few runs are shown with their counts so
   that a small count is visible. The steward reads the difference, with the caution the counts require.
5. **Queue wait by effective priority.** `sdlc usage report --view flow --by effective-priority`. The rows
   hold the count and the median and p90 of `queue_wait_ms`, using `caused_at` where present (section "Dispatch
   events").

## Reporting

**Proposed.** One new CLI command family, `sdlc usage report`, reads the views and prints a report. It is an
outline: the exact option set, help text, schema and golden files belong to the later work. The name is the one
that WI-0181's document also proposes (section "Relation to WI-0181"), so there is a single command with
several views.

```text
sdlc usage report --view cost|waste|flow|capacity|gates|findings|commands
                  [--by <grouping> ...] [--since <time>] [--until <time>] [--as-of <time>]
                  [--all-repositories] [--repository-id <id>] [--json]
```

- **Scopes.** One repository (the default; `sdlc --repository <name>`, which exists today, selects another
  registered one) or `--all-repositories` (sdlc repository only, see "Scoping reports"). `--repository-id`
  filters inside the store by repository ID.
- **Views.** `--view` names one of the versioned views of section "Versioned views" (the version defaults
  to the newest the command knows and can be given as `cost_v1`), `findings` (the rules above), and the
  reserved `commands` for WI-0181.
- **Groupings.** `--by` is repeatable and takes `stage`, `model`, `agent`, `definition-hash`, `config-hash`,
  `work-item`, `repository`, `outcome`, `waste-class`, `effective-priority`, `role` and `sdlc-version`.
  The set a view supports is part of its definition.
- **The window and `--as-of`.** `--since` and `--until` select rows by the time of the fact (the start time of
  a run, the `queued` time of a dispatch event). `--as-of` is a recorded-time bound: only rows with
  `recorded_at` not after it count, so a late retried write cannot change a report that named an earlier
  `--as-of`, and a rerun with the same `--as-of` is byte-identical. When it is not given, it defaults to
  the greatest `recorded_at` among the rows in scope, which is a function of the rows and not of the clock;
  the report prints the value it used. It is also the time against which an open run's duration is
  computed. Prices are chosen by the run's start time, not by `--as-of`.
- **Determinism rules.** Every report orders its rows totally by the grouping keys in a fixed order with the
  `C` collation; all arithmetic is on integers (micro-units, milliseconds, counts) with half-up rounding at
  one stated place; medians and p90 use nearest-rank on the sorted values, never interpolation; there is no
  generated-at time, no machine name and no locale-dependent formatting in the output.
- **Text output.** Fixed-width columns, no colour, a header line that names the view, the scope, the window
  and `--as-of`, and a footer with the row count of the input.
- **JSON output.** `--json` prints one document with a schema, for example
  `https://schemas.handschuh.dev/sdlc/cli-usage-report/v1`, whose outline is:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/cli-usage-report/v1",
  "view": "cost_v1",
  "scope": { "repositories": ["github.com/example/repository"] },
  "window": { "since": 1700000000000, "until": 1700500000000, "asOf": 1700600000000 },
  "inputs": { "metricsSchemaVersion": 1, "rows": 0, "maxRecordedAt": 1700000000000 },
  "groups": [ { "key": { "stage": "review", "model": "example-model" }, "values": { "runs": 0, "successes": 0, "costMicro": 0 } } ],
  "findings": [ { "id": "MET-WASTE-001/github.com/example/repository/implement", "value": 0, "threshold": 0 } ]
}
```

(Synthetic values.) The schema is a persisted JSON Schema like the other `cli-*` response schemas, and the
command has help metadata, a golden help file and characterization rows as every command does.

## Dashboards

Dashboards are **not part of revision 1**, and none exists. The proposed design supports a later dashboard in two ways, and neither
needs a change to the records:

- **Directly from the store.** A dashboard tool with a PostgreSQL data source reads the versioned views with
  the read-only role. Because the views are versioned and never changed incompatibly, a panel keeps
  working across sdlc upgrades, and the same figures that a report prints are on the screen.
- **From the report JSON.** `sdlc usage report --json` is a stable, schema-checked document, so a
  dashboard or a script that cannot reach the store can read that. Its figures are the figures of the views
  by construction.
- **Text dashboards through the CLI.** A terminal view is `sdlc usage report` run in a refresh loop
  (for example `watch`), with the fixed-width output; nothing else is needed.

## Cost and optimization levers

Each lever is tied to the proposed metric that measures it. The metrics report; they do not change a model, a
definition or a cap by themselves, and nothing stops an agent.

| Lever | Metric that measures it | Where |
| --- | --- | --- |
| Model per stage | Cost per success and time per success, by stage and model, next to `rounds_to_accept`, so that a cheaper model that causes more revision rounds is not mistaken for a saving. | `cost_v1`, `flow_v1`; example question 1 |
| Agent-definition size | `definition_bytes` against the tokens of a run's first turns (input plus cache-write), and cost per run by `definition_hash`, with counts, medians and p90 side by side. | `runs_v1`, `cost_v1`; example question 4 |
| Wasted runs | Cost and time of runs with waste class `failed`, `abandoned` or `retried`, as a share of the stage's total. | `waste_v1`; `MET-WASTE-001` |
| Prompt caching | The cache-read share, `cache_read / (input + cache_read + cache_write)`, per stage and agent, and the cost of the same tokens at the same prices with no cache reads (integer arithmetic), to show what caching saves. | `cost_v1` |
| Advisor cost against rounds saved | The count of `advisor` tool calls per run (`run_tool_calls`) and the advisor's tokens where a transcript records them (open question 4), against `rounds_to_accept` and the `revise` rate for runs grouped by the number of advisor calls (none, one or two, more), with counts. It is descriptive: the groups differ in other ways, and the report claims no cause. | `run_tool_calls`, `cost_v1`, `flow_v1` |
| Gate time | `run_ms` and `wait_ms` of each gate command (p50 and p90), the share of a run's duration spent in gates, and the number of gate runs per run, which also informs `gateConcurrency`. | `gates_v1`; `MET-GATE-001` |

## Implementation phases

The phases are an order of work for WI-0181 to turn into work items. They are prose: none is a request or a
record, and none has an ID. Each phase leaves the system working with metrics off.

1. **Foundation: the store and the machine settings.** Choose and confirm the store (this document
   recommends PostgreSQL), write the machine settings schema and the migration mechanism with the
   `metrics_schema` row and the advisory lock, the base tables and `runs_v1`, the spool and the idempotent
   insert, and the `metricsEnabled` read. Nothing records a run yet. This phase also settles the driver
   dependency.
2. **The installer step.** Add `--metrics` and `--no-metrics`, the `metrics` report entry, the guard rule that
   blocks agents from running them, and tests in temporary repositories with a fake store.
3. **Run identity and run records.** Mint the run ID in the classification, add the `Run` header and the
   `--run-id` comparison in `claim` (which logs a mismatch and never refuses), the attempt counter, the claim
   fields and the event fields; write `run_starts` and `run_ends`; read the usage per model and the tool-call counts from transcripts
   (extending `sdlc-run-usage.mjs`, and adding the stability improver to its agent list); implement the
   outcome table and the clearing path of `release-ended`. The dispatcher definition changes to pass
   `--run-id`.
4. **Reconciliation.** The idempotent pass at launch, the on-demand command, and the transcript-only start
   rows. Verify the assumptions in open question 3 against real transcripts here.
5. **Gate runs and dispatch events.** Write `gate_runs` from `gate-run`; record the dispatch events and the
   Git-derived `caused_at`; the cross-repository blocking rows.
6. **Prices, views and the report command.** The price loading command, the versioned views, `sdlc usage
   report` with its help, schema and golden files, and the determinism tests (same rows, same bytes).
7. **Findings and steward access.** The rule configuration, the findings view, `sdlc usage query`, the
   steward's definition and guard changes, and the reader role.
8. **Command-invocation records.** WI-0181's records in the reserved table, its switch decision and its
   report view.
9. **Later, not revision 1.** Dashboards, retention rules and a second machine writing to the store.

## Open questions

These are for WI-0181 and the later work to settle.

1. **The driver.** PostgreSQL needs a driver in the sdlc package, which has none today. Is a dependency
   acceptable, or should the first revision write through the `psql` command? The second avoids a dependency
   and makes every insert a process start.
2. **Where the ID is minted.** The classification becomes time-dependent for the `start` entries, and it
   writes an attempt counter, so that the prompt carries the ID exactly as given. The alternative is that the
   claim mints the ID and the dispatcher definition passes it into the prompt, which breaks "the prompt exactly
   as given". A middle way is to carry only the attempt key in the prompt and add the timestamp at the claim.
   Whichever is chosen, the claim never refuses: it records its own ID when the relayed one does not match.
3. **What the transcripts hold.** This design assumes that `meta.finished` separates a normal end from a
   crash, that assistant entries hold `tool_use` blocks with a tool name, and that a transcript is complete
   when the claim is released. None of these is read by any script today (T-1). They must be checked
   against real transcripts before the outcome table and the usage rows are fixed. The design avoids
   reading transcripts at design time (the work item reads no transcript).
4. **The advisor.** Whether a transcript records the advisor's tokens separately from the agent's own is
   unknown to this design. Without it, advisor cost is measured only by the call count.
5. **The switch for invocation records.** Does WI-0181's invocation recording share `metricsEnabled`, have
   its own entry under the same repository key, or keep its clone-local Git setting?
6. **One report command.** Merge the outline of this document with WI-0181's (`--by command`, `--all-repositories`,
   `--since`, `--until` are common), and choose between one command with views and two commands.
7. **Retention.** None in revision 1 for run rows. Invocation records need a rule.
8. **The thresholds.** The design puts the defaults in the sdlc code and the overrides in the machine
   settings. Is a per-repository override committed in the repository's orchestrator configuration ever
   wanted, which would need that configuration to accept a new key and would commit a metrics setting?
9. **Secrets.** The credential names its source (an environment variable or the PostgreSQL password file).
   How far the guard should go in blocking reads of `~/.sdlc/metrics/` is open, since a guard is a
   best-effort backstop.
10. **A repository without an origin.** `local/<directory name>` can collide. Should the installer
    refuse such a repository when its ID is registered with a different root (as proposed), or assign a
    random repository ID kept in the machine file?
11. **Multiple machines.** The design allows a second machine to write to the same store, with `machine_id`.
    Whether the store is reachable from another machine, and who owns it, is an operator decision.
12. **Prompt-header growth.** A `Run:` line adds a line to every prompt and a shape to the transcript
    reader's header parser. This is small, but the prompt format is read by `sdlc-run-usage.mjs` and by every
    agent definition that parses its prompt, so those must be checked.
