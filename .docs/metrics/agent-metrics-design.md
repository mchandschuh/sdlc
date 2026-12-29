# Agent metrics: a deterministic, multi-repository design

## Purpose

The sdlc agents have no lasting record of what they cost, how long they take, or how their runs end.
`.claude/scripts/sdlc-run-usage.mjs` sums tokens per agent, stage and work item from Claude Code
transcripts when it is asked, and keeps no history. The orchestrator event log,
`sdlc-orchestrator/events.jsonl`, is evidence for the steward and not a metrics source. Without history
the steward cannot show that a change to an agent definition, a model choice or a cap reduced cost, time
or errors, and a change to dispatch cannot be measured.

This document designs lasting records of agent runs. sdlc appends them to a journal of files on the
machine, outside every repository, that every repository on the machine shares, and computes its reports
from that journal. An optional export sends the same records to Vector, which keeps the long-term history.
sdlc works completely without Vector and without a network. Each record names the agent definition that
ran and the scores of the work item. One published JSON Schema, `sdlc-run-record/v1`, is the contract.

**This document is a design.** Apart from the schema `sdlc-run-record/v1` and its synthetic examples,
nothing under "Proposed" exists: no run is recorded, and no journal, switch, installer option, command,
view, export or agent change has been made. Statements under "Today" describe the source on the WI-0373
context branch.

## How to read this document

- **Today** marks a statement about the sdlc tooling as it is on the context branch. It names the source
  file, and a function or a section where that helps. Section "The tooling today" lists these facts as
  T-1 to T-20, and the rest of the document cites them by that number.
- **Proposed** marks every record, file, script change, option, command and rule that this design
  introduces. None of it is implemented. A proposed element that needs a change to an existing script,
  agent definition or schema says so, so that the size of the later work is visible.
- Every identifier, digest, price, time and figure in an example is synthetic. No real price, hash, run
  ID or secret appears in this document. The counts in section "What the transcripts hold" are counts of
  transcripts and of their entries, and are the only measured figures about runs.
- A statement about Vector names the repository and file it comes from, `vector` or
  `vector-module-sdlc-metrics`, or says that it comes from a work-item request.
- One statement comes from WI-0239's request and not from any source read here: PostgreSQL is already in
  use on the machine, by a tasks CLI. This repository holds no tasks CLI, so nothing here describes it
  beyond that statement.

## The folder .docs/metrics/ and its layout

`.docs/metrics/` is the folder for metrics documentation. It is shared by this design and by WI-0181's later
documentation of the statistics of sdlc CLI invocations (section "Relation to WI-0181"), so that such
documentation adds to it and does not create another location.

```text
.docs/metrics/
  agent-metrics-design.md     this document: the journal, the run record, run identity, outcomes,
                              repositories, export, reports, steward access and phases
  <WI-0181 documentation>     added later in this folder: what is recorded for each command
                              invocation, how that is read and switched on, and its plan
```

- The folder has no index file yet. Later work may add a `README.md` that lists both documents when it
  adds its own; this design does not write one.
- Each document is one topic, in a file named in lower-case words joined by hyphens.
- Metrics documentation never holds data: no rows, no price values, no real identifiers or credentials.
- The schema of the run record is not in this folder: it is
  `schemas/sdlc-run-record/v1/sdlc-run-record.schema.json`, beside the other published schemas.
- Today `.docs/usage-statistics.md` exists outside this folder (T-16). This design neither edits nor moves
  it.

## Relation to WI-0181

WI-0181 is "Research and document plan for usage statistics". Its request asks for statistics of sdlc CLI
command invocations: the command, its parameters, enough to count how often it is used, and the stage and
agent that ran it; how those statistics are read; and a comparison of options for a configurable toggle in
this repository and in others, with a recommendation and a plan.

**Today** (T-16), WI-0181 is `complete` on the primary branch and its document
`.docs/usage-statistics.md` records a plan: a per-invocation JSON record appended to
`sdlc-usage/commands.jsonl` in the repository's Git common directory, a clone-local Git setting
`sdlc.usageStatistics` as the toggle, and a read command `sdlc usage report`.

This design no longer leaves its implementation to WI-0181: the work items of section "Implementation
phases" build it. It does not depend on WI-0181, and changes neither its records nor its document.

### WI-0181 questions this design answers, and those it leaves

The questions are the ones in WI-0181's request (`work-item-request.md`) and its acceptance criteria
`WI-0181_REQ_001_AC_001`, `WI-0181_REQ_002_AC_001` and `WI-0181_REQ_003_AC_001`, plus the open questions
of its document. "Left" means left to WI-0181, and, since it is complete, to the work that follows its
plan.

| Question | Source in WI-0181 | Placed here | What this design says, or leaves |
| --- | --- | --- | --- |
| Where are invocation records kept, and how do they sit beside other metrics? | request, "write the document"; `REQ_001_AC_001` ("what is recorded"); document, "Where the records are kept" | Answered | Beside the run journal, under the same metrics directory, as a record kind with a schema of its own that carries the repository ID, the machine ID and, when it happened during an agent run, the run ID (section "Room for command-invocation records"). |
| Which stage and agent ran a command? ("ideally by what stage/agent") | request, "ideally by what stage/agent"; `REQ_001_AC_001` | Answered in part | The claim carries the run ID (section "Run identity"), so an invocation attributed to a claim carries that run ID, and stage, agent, round, model and work item are then joins on the run records, never copied. How the CLI finds the claim, and the caller kinds for hooks, the state script and people, are left. |
| What exactly is recorded for each invocation: command, parameters, counting fields? | request; `REQ_001_AC_001` | Left | Only the shared keys are fixed here. The record's fields, the rule for which option values may be recorded, and what is never recorded are left. |
| How are the statistics read? | request; `REQ_001_AC_001` ("how the recorded statistics are read") | Answered in part | There is one report command, `sdlc usage report`, for all metrics (section "Reporting"), with the invocation statistics as a reserved view named `commands`. Its groupings are left. |
| Which toggle options, per repository, in this repository and in others, and which is recommended? | request; `REQ_002_AC_001` | Answered for agent metrics, left for invocations | Section "Machine settings and the per-repository switch" compares where the switch lives and recommends a machine-level entry keyed by repository ID. Whether invocation recording shares that switch or keeps WI-0181's clone-local Git setting is left (section "Open questions"). |
| What is the plan to implement the toggle and the statistics? | request; `REQ_002_AC_001` ("the plan to implement it") | Left | This document gives phases for agent metrics only. No work item for recording invocations is named by this design. |
| Retention of the records. | document, open question "Retention" | Left | Run records are kept without a retention rule in version 1 (section "Expected volume"). Invocation records are far more numerous than runs, so their retention is for the work that records them. |
| Should the steward and the dispatcher set a caller marker? | document, open question "The steward and the dispatcher" | Left | The steward is a run in this design and has a run ID; the dispatcher is not. Marker mechanics are left. |
| Should the guard cross-check the claim rule with `agent_type`? | document, open question "The guard's `agent_type`" | Left | This design does not use the guard as a source of any fact. |
| Do the invocation records move into the store, and does the machine-level setting offer a default? | document, open question "WI-0239" | Answered | They can sit beside the journal with the shared keys, and an import of `commands.jsonl` keyed by repository ID and the line's `id` is possible. A machine-wide default switch is not recommended (section "Machine settings and the per-repository switch"). |
| Which paths WI-0181 may change, and which gates it passes. | `REQ_003_AC_001` | Not a question for this design | It binds WI-0181's own run. |

## Principles

The design follows four principles. Each states what the rest of the (proposed) design must satisfy.

### 1. Deterministic wherever possible

- **Facts are recorded by scripts, never reported by agents.** The writers are sdlc's own code: the
  commands the dispatcher runs (`claim`, `release`, `release-ended`), the launch and the reconciliation.
  The dispatcher session is itself an agent (T-3), so its report of an outcome is not a source. The free
  text it logs with `event --type agent-finished --detail` is never read. What it relays to a script, such
  as a run ID, is compared by the script, which logs a mismatch and goes ahead (section "Run identity").
- **Run outcomes are derived, never judged.** An outcome comes from the orchestrator state transitions and
  the Git commits that follow a run (for example the verdict a strategy reviewer committed, the decision of
  the review record committed last, the merge commit an integrator made, a needs-user flag). The rules are
  a table (section "Outcomes"). No agent's opinion of its own run is read.
- **Records are append-only and immutable.** A record is appended once and never updated or deleted. A fact
  that is learned later is a new record (a run's end is a separate record from its start). Corrections are
  new records with a higher revision that the reader resolves.
- **Reports are pure functions.** A report is a function of the journal's records, the price rows and the
  configuration, with an explicit `--as-of` instead of the clock and a total order on its output, so the
  same inputs give byte-identical output. The clock, the machine and the locale are never inputs
  (section "Reporting").
- **Rules are thresholds in configuration that produce findings with stable IDs.** A rule compares a view's
  figure with a number from configuration and yields a finding with an ID that does not change between
  reports. A model never computes a metric; the steward reads the figures and the findings.

### 2. No metrics data in any repository

Nothing about metrics is committed in any repository: no records, no price table, no credentials, and no
switch. The journal, the settings, the price rows, the export's state and the per-repository switch live on
the machine, outside every repository (section "The run journal"). Nothing of the proposed design writes a
metrics file inside a repository. The thresholds of the rules have defaults that ship as part of the sdlc
code and may be overridden in the same machine settings file, so no repository file holds any of them
either. The schema and its synthetic examples are not data.

### 3. Opt-in, and a write never blocks dispatch

- The proposed `metricsEnabled` switch decides everything. It is off by default. When it is off, nothing is
  written and nothing is checked: no hashing, no transcript read, no journal file. The only thing done is
  to read the one machine settings file (or find it missing, which means off).
- A failed metrics write never blocks, delays beyond a short bound, or fails a dispatcher command. It is
  logged as an event and retried by reconciliation, so each run still ends with exactly one record of its
  end (sections "Failed writes and exactly one record" and "Runs that end without a recorded end").

### 4. Multiple repositories from the start

One journal per machine is shared by every repository on it. Every record is keyed by the repository ID,
work-item IDs are never assumed to be unique across repositories, and repositories that run different sdlc
versions may write to the same journal (section "Multiple repositories").

### What this design never does

It designs no budget enforced at run time and nothing that stops an agent. The metrics, views, findings and
levers only report. No rule gates dispatch, caps a run, ends an agent, or refuses a claim, whether because of
a cost, a time, an outcome, an identifier or any other figure. Nothing in the design makes `claim` or any
other dispatcher command refuse an entry or exit non-zero: a run ID that does not match is logged and the
claim goes ahead (section "Run identity"). A finding is read by the steward, who files a request for the
user to approve, as today. Nothing in the design stores prompt or transcript text.

## The tooling today

These are the facts about the tooling as it is on the context branch. They are the only statements in this
document that describe the present, together with those of section "What the transcripts hold".

- **T-1. Run usage from transcripts.** `.claude/scripts/sdlc-run-usage.mjs` reads the Claude Code subagent
  transcripts `<transcripts>/<session>/subagents/agent-<id>.jsonl` whose `agent-<id>.meta.json` names an
  agent type in `DISPATCHED_AGENTS`: the work-item scorer, planner, strategy reviewer, implementer,
  reviewer, scope-request reviewer, request acceptor, integrator, rebaser, steward and stability improver.
  It matches the name exactly, so an agent with a launch suffix (T-17) is not read. From a transcript it
  reads the header lines `Repository`, `Work item`, `Stage`, `Round` and `Task` of the first user entry,
  the time stamps, and per assistant message (counted once per `message.id`) the model and the four counts
  `input_tokens`, `output_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens`, leaving
  out messages of the model `<synthetic>`. A run record holds one `model` and `finished`
  (`meta.finished === true`). It reads no `tool_use` block, is read-only and keeps no history.
  `defaultTranscriptsDirectory` places the transcripts under `~/.claude/projects/<main working tree path
  with every non-alphanumeric character replaced by "-">`.
- **T-2. The prompt header.** `buildPrompt` in `src/core/work-item-dispatch-agents.ts` builds each prompt in
  the classification: `Repository:`, `Primary branch:`, `Work item:`, `Stage:`, then `Round:` only when the
  item has a round, and further lines for some stages. The steward's and the stability improver's prompts
  have `Repository:`, `Primary branch:`, `Stage:` and `Completed since the last review:`, and no `Work
  item:` line. The prompt is built before the claim exists.
- **T-3. The dispatch cycle.** `.claude/agents/sdlc-claude-entry.md` (model `sonnet`) is an agent
  definition. For each `start` entry of the classification it runs `sdlc-orchestrator-state.mjs claim
  --work-item <ID> --stage <stage> --agent <agent> [--round <n>]`, starts the agent through the Agent tool
  with the entry's `prompt` exactly and, only when the entry has one, its `model`, and when the agent
  finishes it runs `release --work-item <ID>` and `event --type agent-finished ... --detail "<one-line
  outcome>"`. A refused claim (exit 2) skips the entry. At the start of a session it runs `release-ended`.
- **T-4. Claims.** `claim` (`sdlc-orchestrator-state.mjs`) writes `sdlc-orchestrator/claims/<ID>.json`
  with `workItemId`, `stage`, `agent`, `round` when given, `entryPid`, `at` and the configuration in force.
  It refuses with exit 2 when the work item already has a claim or its branch lock is held, and logs a
  `claim` event without the configuration. `--round` must be an integer of at least 1. The steward and the
  stability improver are claimed under the names `steward` and `stability-improver`. `release` removes the
  claim and logs a `release` event with `workItemId`, `agent` and `stage`, and no round. `release-ended`
  removes the claims of a session that has ended and logs one `release-ended` event for each
  (`workItemId`, `stage`, `agent`, `endedSession`).
- **T-5. The event log.** `logEvent` (`sdlc-orchestrator-lib.mjs`) appends `{ at, ...event }` as a JSON
  line to `sdlc-orchestrator/events.jsonl` and ignores every error. `gate-run` logs `gate-start` and
  `gate-end` events with a `runId` (a random UUID), `workItemId`, `agent` and `command`, and at the end
  `waitMs`, `runMs` and `exitCode`; it has no identity of the agent run.
- **T-6. Runtime state location.** Runtime state lives in the repository's Git common directory under
  `sdlc-orchestrator/` (claims, items, events, primary-gates, gate-turns, and for a consumer repository
  `steward.json`), never in a working tree (header of `sdlc-orchestrator-lib.mjs`).
- **T-7. The classification.** `classifyRepository` (`src/core/work-item-dispatch-agents.ts`;
  `sdlc-dispatch-preview.mjs` is its adapter) reads committed Git objects and the orchestrator state and
  returns `start` entries with `workItemId`, `stage`, `agent`, `round` and `model` when there is one,
  `capacity`, `prompt` and ranking fields (`priority`, `effectivePriority`, `unblocks` and related). These
  are computed for each classification and stored nowhere. Its stages are those of `START_ORDER` (from
  `plan-integrate` to `score`, among them `rebase` and `accept`), plus `steward` and `stability-improver`.
  A blocked item names a cause per foreign dependency (`incomplete`, `missing`, `repository unavailable`,
  `invalid`), read from the primary branch of the checkout the registry names; nothing is fetched.
- **T-8. The watch.** `.claude/scripts/sdlc-dispatch-watch.mjs` runs the classification on an interval
  (60 seconds by default, never below 10).
- **T-9. State that outcomes could be read from.** Strategy review rounds
  (`strategy-review/round-<n>.json` on the planning branch, with a `verdict` of `accept` or `revise`); the
  review record committed last on a context branch, with a `decision` such as `changes_requested`; the
  status of implementation tasks; the score record `work-item-score.json` that the scorer commits on the
  planning branch; the acceptance that the request acceptor records with `sdlc work-item accept` or
  `reject`; the rebase that the rebaser makes on a context branch; and, in the orchestrator's item state,
  `planning`, `needsUser` (set by `flag` and by the rejection of a scope, amendment or escalation
  request), `scopeRequest`, `amendment`, `handoff`, `reReview` and open escalations. `steward-reviewed`
  and `stability-reviewed` log events of those names.
- **T-10. The installer.** A default run of `scripts/install.mjs` builds and installs a bundle of `HEAD`,
  installs the shim, registers the repository in `~/.sdlc/registry.json`, installs the Git hooks and adds
  `.claude/.scratch/` to the repository's `info/exclude`; it commits nothing without `--bind`.
  `--link-source` is the rollback that links `~/.claude/agents` to the checkout instead. It prints a JSON
  report with the schema `sdlc-install-report/v1`, and an unknown option changes nothing and fails.
- **T-11. Closed configuration.** One function resolves the configuration from six layers: the shipped
  `config/defaults.json`, `<sdlc home>/config.json`, the per-user repository file
  `<sdlc home>/repositories/<slug>-<id8>/config.json`, the committed `.sdlc/config.json` (team policy keys
  only), the directory `SDLC_CONFIG` names, and the options of `launch.mjs` (schema `sdlc-config/v2`,
  SKILL.md section 7). The schema is closed: an unknown key in any layer makes `launch.mjs` exit 1.
- **T-12. Two repository identities.** The registry and the binding use an opaque ID of 32 lowercase
  hexadecimal characters (`src/core/repository-identity.ts`): the `repositoryId` of the committed
  `.sdlc/binding.json` on the primary branch, otherwise the first 32 characters of the SHA-256 of the
  normalized origin URL, otherwise of the path of the repository's root. `repositoryIdentifier`
  (`src/core/global-reference.ts`, with a copy in the classification) is the older identity, the normalized
  origin URL or `local/<directory name>`, and is still what a cross-repository `dependsOn` entry names.
- **T-13. The registry.** `~/.sdlc/registry.json` (schema `sdlc-registry/v1`) maps each opaque repository
  ID to the roots of its checkouts.
- **T-14. The steward.** `.claude/agents/sdlc-steward.md` takes one lock across every repository
  (`<sdlc home>/steward/sdlc-steward.lock/`), reads the event log of each repository of the registry,
  edits agent definitions only in the sdlc source repository named by `sdlcSourceRepository` (without one
  it only drafts proposals), and keeps the state of the sdlc repository in `<sdlc home>/steward/state.json`
  and of a consumer in `steward.json` in its Git common directory.
- **T-15. Versions and bundles.** `package.json` has `version` 0.20.0, which does not change with every
  merge. A bundle has an ID `<version>-<12 hexadecimal characters>` computed from its content, and a
  repository can be bound to one.
- **T-16. WI-0181 and its document.** WI-0181 is `complete`, and `.docs/usage-statistics.md` records its
  plan (section "Relation to WI-0181").
- **T-17. The definitions a session loads.** A launch of a bundle makes Claude Code read the definitions of
  `<sdlc home>/<bundle id>/.claude/agents` (`scripts/launch.mjs`). The bundle build
  (`scripts/build-bundle.mjs`) takes the bytes committed at `HEAD`, replaces the `{{SDLC_HOME}}`
  placeholder and the derivation of the sdlc root in them, and lists in `bundle.json` the `sha256` of the
  committed bytes and the `installedSha256` of the shipped ones. A launch from a source checkout reads
  the checkout's definitions through `~/.claude/agents`, or, for the sdlc repository when that is not a
  link, through copies whose names carry the suffix `-dev-<8 hexadecimal characters>`. There is no
  per-repository override of a definition yet.
- **T-18. No metrics code exists.** The CLI has no `usage` command (`src/cli/commands/` holds none); the
  reader of run usage is `sdlc-orchestrator-state.mjs usage`. No script reads a `metricsEnabled` setting,
  writes a run record, or records the digest of the definition a run used.
- **T-19. The agent guard.** `.claude/hooks/sdlc-agent-guard.mjs` is the PreToolUse hook that each agent
  definition names. Its header calls it "a best-effort backstop, not a sandbox": shell redirection,
  indirect writes and scripts are not fully analysed.
- **T-20. The follow-up work items.** On the primary branch WI-0369 (load per-repository definition
  overrides) is `planned`, and WI-0370 (show and record the definitions in force) and WI-0374 to WI-0380
  are requests that have no work-item record yet.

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
(principle 4), a run is identified by the pair repository ID and run ID.

### Who creates it, and where it appears

The run ID has to reach the prompt, the claim, the events and the records. T-2 and T-3 constrain how: the
prompt is built in the classification before any claim, and the dispatcher session that relays it is an
agent. **Proposed**, in this order:

1. **The classification mints the ID.** For each `start` entry, `buildPrompt`'s caller computes `<n>` as one
   more than the last attempt number recorded for `<subject>-<stage>-r<round>`, and `<unix-ms>` from the
   clock at classification. The entry gets the fields `runId` and `attemptKey`, and the prompt gets a header
   line `Run: <run ID>` after `Stage:` and `Round:`. Since the dispatcher passes the prompt exactly, the ID is
   in the transcript's first user entry, where `sdlc-run-usage.mjs` reads header lines (T-1).
2. **`claim` compares the relayed ID and never refuses.** When metrics are on and the start entry carries a
   run ID, `claim` gets `--run-id <id>` and compares it with its own arguments. Nothing in this comparison
   changes the exit status, writes less than `claim` writes today, or stops the agent from starting.
   - **A match is used.** The ID matches the grammar, its subject, stage and round equal `--work-item`,
     `--stage` and `--round`, and `<n>` is the next attempt number. The claim records the relayed ID as the
     run's ID.
   - **A mismatch is logged and the claim goes ahead.** `claim` logs a `metrics-run-id-mismatch` event that
     names the relayed ID and the reason, records its own run ID built from its arguments (`<n>` as the next
     attempt number, `<unix-ms>` from its clock), and puts the relayed ID in the start record as
     `promptRunId`, so that reconciliation finds the start record of a transcript whose `Run` header is that
     ID and does not add a second one.
   - **Any other problem also goes ahead.** An unreadable or unwritable counter file, or any other error in
     the comparison, lets the claim go ahead with no run ID recorded and logs a `metrics-claim-unchecked`
     event. A missing run ID is a gap in the metrics, never a reason to stop dispatch; reconciliation records
     a start record from the transcript's `Run` header when there is one.
   - **It exists only when metrics are on.** With metrics off the classification mints no ID, the dispatcher
     passes no `--run-id`, and `claim` behaves as it does today (T-4).
   - **No metrics code refuses a claim.** The refusals of T-4 stay the only ones.
   The attempt counter is a small file per subject, `sdlc-orchestrator/attempts/<subject>.json`, written
   only by `claim` with the existing atomic write, so claims for different work items never contend.
3. **The claim holds the ID.** `claims/<ID>.json` gets `runId`, `promptRunId` (when it differs),
   `attemptKey` and the facts of the start record. `release` reads the ID from the claim, so it needs no relayed value.
4. **The events carry it.** The `claim`, `release` and `release-ended` events get `runId` (and `release` the
   round it lacks today), and `gate-start` and `gate-end` get the run ID of the claim of their work item
   when one exists, under the name `agentRunId`, because they already have a `runId` of their own (T-5).
5. **Every record carries it.** Every run record has `runId`.

**What this cannot see.** If the dispatcher session never calls `claim`, no start record is written, because
a script never ran. Reconciliation also looks for transcripts whose `Run` header has no start record, and
records them with `source` `transcript`, so the loss is bounded to a run whose transcript is also absent.

## Recorded facts and data model

All of this is **proposed**, except the schema itself.

### The contract: sdlc-run-record/v1

The JSON Schema `sdlc-run-record/v1` is in `schemas/sdlc-run-record/v1/sdlc-run-record.schema.json`, with
the `$id` `https://schemas.handschuh.dev/sdlc/run-record/v1`. sdlc owns it. It is **the only contract
between the journal, the reports and any export**: the journal holds records of it, the reports read
records of it, and the export sends records of it unchanged. It holds synthetic examples, and synthetic
records that validate are under `tests/fixtures/sdlc-run-record/`.

A record is one JSON object. It is closed: a member the schema does not name is rejected, at the root and in
every object, and every string and every name used as a key has a constrained form, so that prompt text,
transcript text and absolute paths cannot be stored in it. Times are integer milliseconds since the Unix
epoch, UTC.

There are three forms of a record:

- the **start record** (`kind` `started`), written when a run is claimed;
- the **finished record** (`kind` `finished`, `revision` 1), written when it ends, complete in itself: it
  repeats every fact of the start that a report needs;
- a **correction** (`kind` `finished`, `revision` 2 or higher, with `correction`), a complete record of the
  same run that replaces the records of lower revisions.

A start record and a finished record of one run are two records and not two versions of one.

| Member | In | Value |
| --- | --- | --- |
| `schema` | all | the `$id` above |
| `kind` | all | `started`, `finished` |
| `repositoryId` | all | 32 lowercase hexadecimal characters (section "The work item and its scores") |
| `machineId` | all | a random UUID of the machine that recorded the run; never a host or user name |
| `runId` | all | the run ID |
| `promptRunId` | optional | the ID the prompt carried, only when it differs from `runId` |
| `attempt` | all | the attempt number `<n>`, at least 1 |
| `agent` | all | the plain name of one of the eleven dispatched agents, without a launch suffix: `sdlc-work-item-scorer`, `sdlc-planner`, `sdlc-strategy-reviewer`, `sdlc-implementer`, `sdlc-reviewer`, `sdlc-scope-request-reviewer`, `sdlc-request-acceptor`, `sdlc-integrator`, `sdlc-rebaser`, `sdlc-steward`, `sdlc-stability-improver` |
| `stage` | all | `plan-integrate`, `integrate`, `rebase`, `review`, `strategy-review`, `scope-request-review`, `amendment-review`, `rework`, `resume`, `implement`, `plan-revise`, `accept`, `plan`, `score`, `steward`, `stability-improver` |
| `round` | all | the round, `0` when the stage has none |
| `startedAt`, `recordedAt` | all | when the run started, and when this record was written |
| `source` | all | `claim`, or `transcript` for a record taken from a transcript alone |
| `writerVersion` | all | the sdlc version of the code that wrote the record |
| `sdlcVersion`, `sdlcCommit` | all | the version and commit the run was claimed with, or `unknown` |
| `configHash` | all | the SHA-256 of the canonical JSON (keys sorted) of the configuration the claim pinned (T-4), or `unknown` |
| `requestedModel` | all | the `model` of the start entry, otherwise of the definition, or `unknown` |
| `definition` | all | `unknown`, or `digest`, `baseDigest`, `source` (`stock`, `override`, `draft`) and `bytes` |
| `bundle` | all | a bundle ID, `none` (a launch from a source checkout) or `unknown` |
| `experiment` | optional | `experimentId` and `variant`, both or neither |
| `workItem` | all | `none` for a run without a work item, or its `id` and `scores`: `complexity`, `risk` and `levelOfEffort`, each `routine`, `moderate` or `high`, or `unscored` |
| `stateAtStart` | start | `unknown`, or `workItemStatus` (`planned`, `accepted`, `active`, `blocked`, `implemented`, `implemented-unproven`, `complete`, `deferred`, `withdrawn`, `abandoned`, `none` or `unknown`) and `primaryCommit`, `planningCommit`, `contextCommit` (each a commit, `none` or `unknown`) |
| `revision` | finished, correction | `1` for the finished record, at least `2` for a correction |
| `correction` | correction | `reason`: `transcript-grew`, `evidence-found` or `recording-defect` |
| `endedAt` | finished, correction | when the run ended |
| `lastActivityAt` | finished, correction | the last time stamp of the transcript, or `unknown` |
| `transcript` | finished, correction | `normal-end`, `api-error`, `no-normal-end` or `missing` |
| `outcome` | finished, correction | `accepted`, `revise`, `advanced`, `flagged`, `blocked`, `cancelled`, `crashed`, `abandoned` |
| `transition` | finished, correction | `none`, or `kind` with a `commit` (`strategy-round`, `review-record`, `acceptance-decision`, `score-record`, `planning-commits`, `implementation-commits`, `rebased-branch`, `merge-commit`, `work-item-status`), or `kind` with a time `at` (`scope-decision`, `amendment-decision`, `flag`, `steward-reviewed`, `stability-reviewed`) |
| `closedBy` | finished, correction | `release`, `release-ended` or `reconciliation` |
| `tokens` | finished, correction | `unknown`, or per model name `turns`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` |
| `toolCalls` | finished, correction | `unknown`, or the number of calls per tool name |

`unknown` differs from zero: `tokens` of `{}` or counts of `0` say that nothing was used; `unknown` says
that it was not determined. A record that leaves a required member out is rejected.

Synthetic examples of the three forms (each is also a fixture):

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/run-record/v1",
  "kind": "started",
  "repositoryId": "0123456789abcdef0123456789abcdef",
  "machineId": "00000000-0000-4000-8000-000000000001",
  "runId": "WI-0000-implement-r0-1-1700000000000",
  "attempt": 1,
  "agent": "sdlc-implementer",
  "stage": "implement",
  "round": 0,
  "startedAt": 1700000000000,
  "recordedAt": 1700000000100,
  "source": "claim",
  "writerVersion": "0.0.0",
  "sdlcVersion": "0.0.0",
  "sdlcCommit": "5555555555555555555555555555555555555555",
  "configHash": "4444444444444444444444444444444444444444444444444444444444444444",
  "requestedModel": "example-model",
  "definition": {
    "digest": "1111111111111111111111111111111111111111111111111111111111111111",
    "baseDigest": "1111111111111111111111111111111111111111111111111111111111111111",
    "source": "stock",
    "bytes": 1000
  },
  "bundle": "0.0.0-000000000000",
  "workItem": {
    "id": "WI-0000",
    "scores": {
      "complexity": "moderate",
      "risk": "routine",
      "levelOfEffort": "high"
    }
  },
  "stateAtStart": {
    "workItemStatus": "active",
    "primaryCommit": "5555555555555555555555555555555555555555",
    "planningCommit": "none",
    "contextCommit": "5555555555555555555555555555555555555555"
  }
}
```

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/run-record/v1",
  "kind": "finished",
  "repositoryId": "0123456789abcdef0123456789abcdef",
  "machineId": "00000000-0000-4000-8000-000000000001",
  "runId": "WI-0000-implement-r0-1-1700000000000",
  "attempt": 1,
  "agent": "sdlc-implementer",
  "stage": "implement",
  "round": 0,
  "startedAt": 1700000000000,
  "recordedAt": 1700000060100,
  "source": "claim",
  "writerVersion": "0.0.0",
  "sdlcVersion": "0.0.0",
  "sdlcCommit": "5555555555555555555555555555555555555555",
  "configHash": "4444444444444444444444444444444444444444444444444444444444444444",
  "requestedModel": "example-model",
  "definition": {
    "digest": "1111111111111111111111111111111111111111111111111111111111111111",
    "baseDigest": "1111111111111111111111111111111111111111111111111111111111111111",
    "source": "stock",
    "bytes": 1000
  },
  "bundle": "0.0.0-000000000000",
  "workItem": {
    "id": "WI-0000",
    "scores": {
      "complexity": "moderate",
      "risk": "routine",
      "levelOfEffort": "high"
    }
  },
  "revision": 1,
  "endedAt": 1700000060000,
  "lastActivityAt": 1700000059000,
  "transcript": "normal-end",
  "outcome": "advanced",
  "transition": {
    "kind": "implementation-commits",
    "commit": "5555555555555555555555555555555555555555"
  },
  "closedBy": "release",
  "tokens": {
    "example-model": {
      "turns": 12,
      "inputTokens": 100,
      "outputTokens": 200,
      "cacheReadTokens": 300,
      "cacheWriteTokens": 400
    },
    "example-advisor-model": {
      "turns": 1,
      "inputTokens": 10,
      "outputTokens": 20,
      "cacheReadTokens": 0,
      "cacheWriteTokens": 0
    }
  },
  "toolCalls": {
    "Bash": 7,
    "advisor": 1
  }
}
```

A correction of that record repeats every member, with `revision`, `recordedAt`, the corrected values and
the reason:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/run-record/v1",
  "kind": "finished",
  "repositoryId": "0123456789abcdef0123456789abcdef",
  "machineId": "00000000-0000-4000-8000-000000000001",
  "runId": "WI-0000-implement-r0-1-1700000000000",
  "attempt": 1,
  "agent": "sdlc-implementer",
  "stage": "implement",
  "round": 0,
  "startedAt": 1700000000000,
  "recordedAt": 1700000061100,
  "source": "claim",
  "writerVersion": "0.0.0",
  "sdlcVersion": "0.0.0",
  "sdlcCommit": "5555555555555555555555555555555555555555",
  "configHash": "4444444444444444444444444444444444444444444444444444444444444444",
  "requestedModel": "example-model",
  "definition": {
    "digest": "1111111111111111111111111111111111111111111111111111111111111111",
    "baseDigest": "1111111111111111111111111111111111111111111111111111111111111111",
    "source": "stock",
    "bytes": 1000
  },
  "bundle": "0.0.0-000000000000",
  "workItem": {
    "id": "WI-0000",
    "scores": {
      "complexity": "moderate",
      "risk": "routine",
      "levelOfEffort": "high"
    }
  },
  "revision": 2,
  "endedAt": 1700000060000,
  "lastActivityAt": 1700000059000,
  "transcript": "normal-end",
  "outcome": "advanced",
  "transition": {
    "kind": "implementation-commits",
    "commit": "5555555555555555555555555555555555555555"
  },
  "closedBy": "release",
  "tokens": {
    "example-model": {
      "turns": 13,
      "inputTokens": 110,
      "outputTokens": 220,
      "cacheReadTokens": 330,
      "cacheWriteTokens": 440
    },
    "example-advisor-model": {
      "turns": 1,
      "inputTokens": 10,
      "outputTokens": 20,
      "cacheReadTokens": 0,
      "cacheWriteTokens": 0
    }
  },
  "toolCalls": {
    "Bash": 7,
    "advisor": 1
  },
  "correction": {
    "reason": "transcript-grew"
  }
}
```

### Identity, duplicates and corrections

- The members that **identify** a record are `repositoryId`, `runId`, `attempt`, `kind` and `revision` (a
  start record has no revision).
- **The same record twice counts once.** Two records with the same identity and the same content are one.
  `recordedAt` takes no part in this comparison; of copies that differ only in it, the earliest one counts
  for `--as-of`.
- **The same identity with other content is reported** as a conflict. The one recorded earliest counts
  (ties are broken by the byte order of the canonical JSON), so the result does not depend on the order in
  which files are read.
- **The highest revision counts.** For the end of a run, the finished record and its corrections are
  grouped by `repositoryId`, `runId` and `attempt`, and the one with the highest `revision` is the run's
  end.
- **No record is ever rewritten**, removed or edited.

### Versions

A record names its schema version in `schema`, and the schema rejects a record that names another version or
none. A published version does not change: a change of the contract, including a new agent, stage, outcome
or reason in a closed list, is a new version with a new `$id`. One journal can hold records of several
versions, because repositories run different sdlc versions (section "Multiple repositories"). A reader
reports and counts the records of a version it does not know, instead of dropping them.

### The definition that ran

A record names what the session really loaded, not what a file of an sdlc checkout holds when the run is
recorded.

- **`digest`** is the SHA-256 of the bytes of the definition's source text, and `bytes` is their number:
  - `stock`: the bytes of `.claude/agents/<agent>.md` as committed, before any replacement. For a bundle
    this is the `sha256` that `bundle.json` lists for the file, not `installedSha256` (T-17), so one text
    has one digest on every machine and in every bundle that holds it. For a launch from a source checkout
    it is the SHA-256 of the file the session loaded, and for a suffixed development copy that of the file
    the copy was made from, not of the rewritten copy.
  - `override`: the committed bytes of `.sdlc/agent-overrides/<agent>.md` of the primary branch, before the
    placeholder that WI-0369 proposes is resolved.
  - `draft`: the committed bytes of `.sdlc/agent-override-drafts/<agent>/<variant>.md` (WI-0380's request).
- **`baseDigest`** is the digest of the stock definition the text was made from: for `stock` it is the
  definition's own digest; for `override` and `draft` it is the digest the file records (WI-0369's request
  says that an override records it). WI-0369 plans no override digest for a stock definition; the record
  writes the base digest in both members then.
- **Where the values come from.** WI-0370's request has the event log record, at session start, every
  agent's digest, base digest and source. The claim takes the entry of its agent for its session from
  there, or from the same resolver of WI-0369 that launched the session. Until that can tell it, and for a
  session that sdlc did not launch, `definition` is `unknown`. Nothing in this design reads a
  `~/.claude/agents` link to find a definition.
- **`bundle`** is the ID of the bundle the session ran from, `none` for a launch from a source checkout,
  and `unknown` when it was not determined.
- **`experiment`** is set only for a run of an experiment of WI-0380, with its identifier and variant.

### The work item and its scores

- **`repositoryId`** is the identity that sdlc's registry uses (T-12, T-13): an opaque 32-character ID. It
  is no longer the normalized origin URL, so a record holds neither a repository's name nor its URL.
- **`workItem.id`** is the work-item ID; it is not unique across repositories. A run without a work item,
  as of the steward, says `none`.
- **`workItem.scores`** are `complexity`, `risk` and `levelOfEffort` of
  `.docs/work-items/<ID>/work-item-score.json`. They are read **when a record is written** (the start record
  at the claim, the finished record at the end), **from a commit**: the tip of the primary branch when it
  holds the file, otherwise the tip of the planning branch. A working tree is never read.
- A work item counts as **unscored** when neither commit holds a score record that validates against
  `work-item-score/v1`: then `scores` is `unscored`, and never a part of the three. The start record of a
  `score` run is normally `unscored` and its finished record scored.
- Figures can be split by each of the three scores, and unscored work items are a group of their own,
  never mixed into a level.

### Outcomes

The request of WI-0239 names the outcomes accepted, revise, flagged, blocked, cancelled, crashed and
abandoned, or a refinement. The refinement adds `advanced`, for a run whose job is to produce something
that a later run judges, so that "accepted" keeps its meaning of a verdict. The outcome is a function of
two things that scripts can read: the run's stage and the state transitions and commits between the claim
(`stateAtStart`) and the end, together with how the transcript ends.

| Outcome | Meaning | Derived from |
| --- | --- | --- |
| `accepted` | A judging run's verdict was to go on. | `strategy-review`: a `round-<n>.json` committed with `verdict` `accept`. `review`: the review record committed last has a decision other than `changes_requested`. `scope-request-review` and `amendment-review`: the request was resolved `approved`. `accept`: the request's acceptance was recorded as accepted. |
| `revise` | A judging run's verdict was to send the work back, or to turn it down. | `strategy-review`: `verdict` `revise`. `review`: decision `changes_requested`. Scope and amendment review: `rejected`. `accept`: the request was rejected. |
| `advanced` | A producing run left the committed state its stage exists to leave. | `score`: the score record committed on the planning branch after the claim. `plan`, `plan-revise`: commits on the planning branch after the claim. `implement`, `rework`, `resume`: commits on the context branch after the claim, and the implementation tasks `implemented`. `rebase`: the context branch rebased onto the tip of the primary branch. `plan-integrate`, `integrate`: a merge commit on the primary branch after the claim. `steward`, `stability-improver`: the `steward-reviewed` or `stability-reviewed` event after the claim. |
| `flagged` | The work item was flagged for the user during the run. | The `needsUser` record in the item state has a time after the claim (T-9), or the run opened an escalation. |
| `blocked` | The run stopped on a precondition without changing anything. | No transition of any row above, no flag, and a transcript that ends normally. |
| `cancelled` | The run did not end on its own account. | The claim was closed by `release-ended` (the dispatcher session ended, T-4) and no transition of the rows above was found. |
| `crashed` | The run shows no normal end. | No transition, and the transcript is `api-error`, `no-normal-end` or `missing`. |
| `abandoned` | The work item left the lifecycle during the run. | `work-item.json` on the primary branch has status `abandoned` or `withdrawn` at the end and did not at the claim. |

The precedence is `abandoned`, then the verdict of a judging stage (`accepted` or `revise`, so a rejected
scope request is `revise` although it also flags the work item), then `flagged`, then `advanced`, then
`cancelled`, `crashed` and `blocked`. A transition that was found always wins over `cancelled` and
`crashed`, because the work is on record. `transition` names what decided the outcome. The success outcome
of a stage, used by reports as "an accepted outcome", is `accepted` for judging stages (`strategy-review`,
`review`, `scope-request-review`, `amendment-review`, `accept`) and `advanced` for the others.

**How a transcript ends** (section "What the transcripts hold"):

- `api-error`: the last assistant entry is marked `isApiErrorMessage`.
- `normal-end`: otherwise, the transcript holds a `tool_use` block named `SubagentHandback`, or its last
  assistant entry has `stop_reason` `end_turn` and ends in a text block.
- `no-normal-end`: otherwise.
- `missing`: no transcript was found.

`meta.finished` is not used: it is true for runs that ended on an API error.

### Tokens and tool calls

- **Tokens per model.** For each assistant message, counted once per `message.id` and leaving out
  `<synthetic>`, the four counts of `message.usage` (`input_tokens`, `output_tokens`,
  `cache_read_input_tokens`, `cache_creation_input_tokens`) go to `message.model`; then each entry of
  `message.usage.iterations` of type `advisor_message` adds its own four counts to **its own** model. The
  top-level counts do not contain them. `turns` of a model is the number of those messages or iterations.
  `cacheWriteTokens` is the one total of cache writes; the record keeps four kinds, as before.
- **Tool calls.** The `tool_use` and `server_tool_use` blocks of the assistant entries, each block ID once,
  counted by name. The advisor is a `server_tool_use` named `advisor`. A name that does not have the form
  the schema allows is counted under `other`.
- **Unknown.** Without a readable transcript, `tokens` and `toolCalls` are `unknown`.
- **A transcript that grew.** The transcript may still be written when the claim is released (not checked,
  see "What the transcripts hold"). A later reconciliation that counts more writes a correction with the
  reason `transcript-grew`.

### What a run record does not hold

Gate runs (command, wait, duration and result) and dispatch events (when a work item was queued, held,
blocked or unblocked, with its effective priority, the role's caps and the blocking repository) are **not
part of the run record**. They would be later records with a schema of their own. The data for gate runs
exists in the event log (T-5); the classification computes the dispatch values and stores none (T-7). Their
design is kept short here:

- A gate-run record would name the repository, the gate run's UUID, the agent run's ID, the command, the
  wait, the duration and the exit status.
- A dispatch-event record would name the repository, work item, stage, round, the kind (`queued`,
  `started`, `held`, `blocked`, `unblocked`), the time it was seen and, where a commit causes the state, the
  commit's time; priority and effective priority; and for a blocked item the blocking repository's ID and
  cause. Its natural key makes a repeated classification add nothing.

Without them, the columns they would fill are absent (section "Views").

### Prices

Prices are data, not code, and never in a repository. **Proposed:** an append-only file
`<sdlc home>/metrics/prices.jsonl`, one row per change: the model, `effectiveFrom`, the price of each of the
four token kinds as an integer number of micro-units of one currency per million tokens, the currency,
the `source` of the price (where it was taken from), `recordedAt` and a `revision`. No price value appears
in this document.

A run's cost is the sum over its models of tokens times the price whose `effectiveFrom` is the latest not
after `startedAt`, at the highest revision, computed in integer arithmetic with one fixed rounding rule
(round half up, once per run and model). A run with a model that has no price row, or with `unknown`
tokens, has an **unknown** cost, not zero, and a finding says so.

### Room for command-invocation records

WI-0181's invocation records have room in the same store and data model, without a change to the run
records. The store is `<sdlc home>/metrics/`: they would be append-only records in files of their own there,
laid out by repository ID and month like the run journal, with a schema of their own that names its version
and follows the same identity rules. They are not lines of the run journal, so that the run record schema
stays the only contract of the run journal. The data model is shared: they carry `repositoryId`, `machineId`
and, when the CLI ran during an agent run, `runId`, so stage, agent, round, model and work item are found by
a join on the run records and are never copied. A unique ID of their own (WI-0181's `id`) makes an import of
existing lines idempotent. The report command reserves the view name `commands`.

### Views

A view is named with its version (`cost_v1`) and is never changed in an incompatible way: a new version is
a new view and the old one stays until nothing reads it; adding a column is compatible. Each view's rows are
totally ordered. The views are computed in sdlc's code from the journal.

| View | One row per | Columns (proposed) |
| --- | --- | --- |
| `runs_v1` | run | the members of the start and finished records; `durationMs` (`endedAt` minus `startedAt`, or `asOf` minus `startedAt` for an open run); `open`. A run with a start record and no finished record is open. |
| `outcomes_v1` | group of runs | the number of runs of each outcome, the successes, and the number open, closed by reconciliation, unscored and incomplete (unknown tokens, tool calls or definition). |
| `cost_v1` | run and model | the run's keys, `model`, the four token counts, `costMicro` (or unknown), `durationMs`, `outcome`, `success`, definition digest, base digest, source, bundle, variant, the three scores and `configHash`. |
| `waste_v1` | run | the run's cost and duration, `wasteClass` and `wasteReason`. The classes are `failed` (outcome `blocked`, `crashed` or `cancelled`), `abandoned`, `retried` (a run that has a later attempt with the same attempt-key prefix) and `none`. A run that earned a `revise` verdict is not waste: it is counted in the rounds of the flow view. |
| `flow_v1` | work item and stage | `runMs`, `roundsToAccept` (the judging runs of the stage up to and including the first `accepted`), `firstStartedAt`, `completedAt` where known. **Needs dispatch events:** `queueWaitMs`, `blockedMs`, `blockedForeignMs`. |
| `capacity_v1` | repository, role and hour | `runningMax`, `starts`, for whole UTC hours. **Needs dispatch events and the caps in force:** `held`, `queueMax`, `caps`, `urgentCaps` (a record holds only the hash of the configuration). |
| `gates_v1` | gate run | `command`, `waitMs`, `runMs`, `exitCode`, the keys of the run. **Needs gate-run records**: the run records alone fill none of it. |

### Expected volume

The sizing is derived from facts of the repository and of this machine, as an estimate, not a measurement of
records. The repository holds 395 work-item directories on the context branch, and the transcript check
found 4,386 transcripts of dispatched sdlc agents on this machine, of all repositories. A run writes two
records, and now and then a correction, of one to a few kilobytes each, so the history so far would be on
the order of ten thousand records and tens of megabytes, growing by thousands of runs per month at the
current pace. Invocation records would be far more numerous, and their sizing is for the work that records
them.

### How each fact is written

| Fact | Writer | Exists today? |
| --- | --- | --- |
| Start record | `claim` | No. `claim` writes the claim file and a `claim` event (T-4). |
| Finished record | `release`, `release-ended`, reconciliation | No. Usage is only computed on demand (T-1). |
| Correction | reconciliation | No. |
| Price rows | the operator | No. |
| Settings and switch | the operator, or the installer options of "Installer integration" | No. |
| Gate runs, dispatch events | later work | Partly: the gate events exist (T-5). |

## What the transcripts hold

Three assumptions of WI-0239's design about transcripts were checked against real transcripts for this
work item, with a script that reads member names, entry and block types, tool and model names and counts,
and no text. **What was read:** 4,386 subagent transcripts of this machine whose agent type is an sdlc
agent, with or without a launch suffix: implementer 763, integrator 861, planner 994, rebaser 14, request
acceptor 2, reviewer 802, scope-request reviewer 83, stability improver 41, steward 37, strategy reviewer
648, work-item scorer 141. 460 carry a `-dev-` suffix. 9 lines could not be parsed. The counts include runs
that were going on while they were read, and are of the transcripts Claude Code had written by then; how
another version of Claude Code writes them was not checked.

| Assumption | What was checked | What was found | What follows |
| --- | --- | --- | --- |
| `meta.finished` separates a normal end from a crash. | `meta.json` of each transcript, whether it calls `SubagentHandback`, and its last assistant entry. | It does not. `finished` is `true` or absent. Of 4,282 with `true`, 69 end on an API error entry (model `<synthetic>`, marked `isApiErrorMessage`); 4,192 call `SubagentHandback`; 21 do neither, 10 of them ending with `end_turn` and 11 with a tool call. Of the 104 without it, 3 had called `SubagentHandback`. No transcript that called it ends on an API error. | The end is read from the transcript's entries, as "How a transcript ends" says, and `meta.finished` is not used. |
| Assistant entries hold `tool_use` blocks with a tool name. | The block types and names of every assistant entry, and how often each block ID occurs. | 144,466 `tool_use` and 4,566 `server_tool_use` blocks, the latter all named `advisor`; each block ID occurs in exactly one entry. | Tool calls are the `tool_use` and `server_tool_use` blocks, one per ID. Results (`advisor_tool_result`) are not calls. |
| Tokens per model can be taken from `message.model` and `message.usage`. | The models named in `message.model` and in `usage.iterations`, the four counts across the entries of one message, and how the top level relates to the iterations, on 125,837 messages. | A transcript has one model in `message.model` (2 had none). 1,788 transcripts name a model only in `usage.iterations`: the advisor's. The entries of one message have the same four counts. In 122,373 messages with iterations and no advisor, the top level equals their sum. In 3,341 messages with an `advisor_message` iteration, the top level equals the other iterations and leaves the advisor's out (its cache counts were zero). 402 transcripts call the advisor and have no `advisor_message`: almost all of them hold failed calls (a `too_many_requests` error in 383); 2 hold a result without usage, and 17 no result. | The agent's model gets the top-level counts once per message, and each `advisor_message` iteration adds its counts to its own model. Advisor tokens are measured where the transcript records them; a call without an iteration adds none. |

Not checked: whether a transcript is complete at the moment its claim is released. The design does not
assume it: it corrects a record when the transcript grew.

## The run journal

This section is **proposed**. The journal is the store: it is the only thing reports read besides the price
rows and the settings.

### Place and permissions

- The journal is `<sdlc home>/metrics/journal/<repositoryId>/<YYYY-MM>.jsonl`, where `<sdlc home>` is
  `SDLC_HOME` when it is set and not empty, otherwise `~/.sdlc` (T-11), and `<YYYY-MM>` is the UTC month of
  `recordedAt`. It is outside every repository and every worktree, so a removed worktree or clone loses no
  record.
- Directories have mode `0700` and files `0600`: only the machine user can read them.
- One line is one record, as compact JSON. Nothing else is written into these files.
- Records of all registered repositories are read together by reading every directory under `journal/`;
  one repository is its directory.

### Appending from several sessions and worktrees

A writer builds the whole line in memory and appends it with a single `write` on a file opened with
`O_APPEND` (created with mode `0600` when missing): a newline, the record and a newline. Every writer
appends to the end of the file at the time of its write, so several sessions and worktrees need no lock to
append. That one such write of a few kilobytes is not interleaved with another on a local Linux file system
is an assumption that the work on the journal must prove with concurrent processes; POSIX does not promise
it for regular files. A network file system is not supported.

### A record that was only partly written

A write that is interrupted or returns short leaves a part of a line. The next record begins with a newline,
so it is not swallowed by that part. A reader splits on newlines and ignores empty lines. A line that is not
valid JSON, or does not validate against the schema of the version it names, is **reported** with its file
and line number and counted, and is not used; a last line without its newline is reported as incomplete (it
may be in the middle of being written). A record of an unknown schema version is reported and counted
(section "Versions"). The journal stays readable in every case, and nothing is repaired in place.

### The switch

Recording is per repository and **off by default**. It is on only when the machine settings file says
`metricsEnabled` for the repository's ID (section "Machine settings and the per-repository switch").
`sdlc doctor` reports whether metrics are on for the repository and whether the journal can be written.

### What protects it

A guard rule keeps agents from writing under `<sdlc home>/metrics/`; records are written only by sdlc's own
recording code. Like every guard rule it is a best-effort backstop (T-19): the agents run with the user's
rights.

### Reports

Every report is computed from the journal alone: no report reads Vector, a database, a transcript or the
event log, or takes a fact about a run from Git. Its only other inputs are the price rows and the settings,
which hold nothing about a run. Transcripts, Git and the event log are read for such facts only when a record
is written.

## Export to Vector

This section is **proposed**. Vector is to keep the long-term history across repositories and machines (from
this work item's request).

- **Optional and off by default.** It runs only when the settings file switches the export on and only as its
  own command, which WI-0378 names. No other sdlc command calls it.
- **What it sends.** The finished records and corrections of the journal, **unchanged**, in the form of the
  contract, through the module's command `vector sdlc-metrics ingest` (from WI-0378's request). Start records
  stay on the machine. sdlc never writes Vector's storage and knows nothing else about it.
- **What leaves the journal:** of each sent record every member of the schema: the opaque repository ID, the
  random machine ID, the run ID (which contains the work-item ID), the work-item ID and its scores, agent,
  stage, round, times, outcome, transition commit or time, tokens per model, tool names and counts,
  model names, definition digests and source, bundle ID, sdlc version and commit, configuration hash, and
  experiment and variant. Tool names include the names of MCP servers, and experiment and variant names are
  chosen by a user; both have constrained forms. No prompt text, transcript text, repository name, URL or
  path leaves, because no record holds one.
- **Nothing waits for Vector or a network.** No sdlc function behaves differently when Vector is missing,
  stopped or old; only the export command fails, and says so.
- **Nothing is read back.** No record, report or figure is read from Vector. sdlc reads only the reply to a
  batch it sent, which says what was stored.
- **Repeating is safe.** It remembers in `<sdlc home>/metrics/export/` which records Vector accepted, keyed
  by the identity of "Identity, duplicates and corrections", sends batches below 1 MiB (the request body
  limit in `vector`, `docs/development-vector-http.md`), sends corrections as corrections and reports
  rejected records with their reason without blocking the others (from WI-0378's request).

The record types, the storage and the `ingest` command are the module's (`vector-module-sdlc-metrics`,
WI-0002 and WI-0003), and are not designed here.

## Persistence store evaluation

### The candidates and the factors

Seven candidates are compared: PostgreSQL, SQLite, DuckDB over JSONL or Parquet, a plain JSONL log,
Prometheus, the local run journal and Vector. The factors are the eight of WI-0239's request, used in each
assessment:

1. concurrent writers across agents, worktrees and repositories;
2. determinism;
3. manageable by an LLM through a CLI or SQL with readable text output;
4. scope across repositories and optionally machines;
5. expected volume;
6. setup, migrations and backup;
7. secrets handling;
8. dashboard data-source support.

This evaluation is part of the proposal. The writers are short-lived script processes (a `claim`, a
`release`), run for every agent in every repository on the machine. The role caps of the shipped defaults
(`config/defaults.json`) add up to ten agents in one repository before the urgent caps, and a user's
configuration can raise them. The volume is small (section "Expected volume").

### PostgreSQL

- **Concurrent writers.** Pro: many processes insert at once, with row-level concurrency and transactions.
  Con: each short-lived script must open a connection, so a bound on the connection time is needed.
- **Determinism.** Pro: with explicit `ORDER BY`, the `C` collation and integer arithmetic, a query is a
  pure function of the rows. Con: nothing enforces that.
- **Manageable by an LLM.** Pro: SQL through `psql` with readable text output. Con: needs a server and
  credentials that an agent should not hold.
- **Scope across repositories and machines.** Pro: one server serves every repository and, when reachable,
  every machine. Con: a second machine needs the server to be reachable.
- **Expected volume.** Pro: far inside its range. Con: none at this size.
- **Setup, migrations and backup.** Pro: according to WI-0239's request a server already runs on this
  machine; `pg_dump` applies. Con: a database, roles, migrations and a driver dependency the sdlc package
  does not have today, and a spool for when the server is down.
- **Secrets handling.** Pro: roles, a read-only role. Con: a credential exists at all.
- **Dashboard data-source support.** Pro: the strongest. Con: none.

### SQLite

- **Concurrent writers.** Pro: write-ahead logging and a busy timeout queue short writes; no server. Con:
  one writer at a time, and unreliable locks over network file systems.
- **Determinism.** Pro: deterministic with explicit ordering and integers. Con: no percentile function.
- **Manageable by an LLM.** Pro: the `sqlite3` shell prints readable text. Con: needs the shell or a
  driver; no role restricts a reader.
- **Scope across repositories and machines.** Pro: one file per machine. Con: no second machine without
  copying.
- **Expected volume.** Pro: millions of rows are fine. Con: none at this size.
- **Setup, migrations and backup.** Pro: no service, a file. Con: schema migrations of a file that several
  sdlc versions share, and a built-in Node module or a dependency.
- **Secrets handling.** Pro: no credentials. Con: the file's mode is the only protection.
- **Dashboard data-source support.** Pro: community plugins. Con: weaker than PostgreSQL.

### DuckDB over JSONL or Parquet

- **Concurrent writers.** Pro: writers append to separate files. Con: DuckDB's own file admits one writing
  process, and many small files need compaction.
- **Determinism.** Pro: exact quantiles with explicit ordering. Con: parallel aggregation reorders results
  without an `ORDER BY`.
- **Manageable by an LLM.** Pro: the `duckdb` CLI reads JSONL with SQL. Con: another tool to install.
- **Scope across repositories and machines.** Pro: files under one directory are one query. Con: no
  transaction across files.
- **Expected volume.** Pro: built for large scans. Con: no advantage at this size.
- **Setup, migrations and backup.** Pro: no server; backup is a copy. Con: a native binary or package.
- **Secrets handling.** Pro: no credentials. Con: file permissions only.
- **Dashboard data-source support.** Pro: some tools read Parquet. Con: thinner than PostgreSQL.

### A plain JSONL log

- **Concurrent writers.** Pro: one append of one line per record, as `events.jsonl` does today (T-5). Con:
  nothing but the file system keeps two appends apart, and `events.jsonl` ignores write errors. (WI-0239's
  design said that a line shorter than the pipe buffer is appended atomically; that limit is a promise for
  pipes and FIFOs, not for regular files.)
- **Determinism.** Pro: the simplest immutable record. Con: parsing, ordering and de-duplicating are code in
  every reader.
- **Manageable by an LLM.** Pro: `grep` and `jq`. Con: no query language for joins and percentiles.
- **Scope across repositories and machines.** Pro: one file per machine is easy. Con: the existing log is
  per repository.
- **Expected volume.** Pro: fine to a few hundred thousand lines. Con: every report rereads the file.
- **Setup, migrations and backup.** Pro: nothing to set up. Con: schema evolution is only convention.
- **Secrets handling.** Pro: no credentials. Con: file permissions only.
- **Dashboard data-source support.** Pro: a converter can serve one. Con: none directly.

### Prometheus

- **Concurrent writers.** Con: it pulls from endpoints that stay up; short-lived scripts would need a push
  gateway. Pro: many targets are handled well.
- **Determinism.** Con: a query depends on scrape and evaluation times. Pro: stored samples are not edited.
- **Manageable by an LLM.** Con: series and labels do not fit per-run facts. Pro: good for rates.
- **Scope across repositories and machines.** Pro: labels per repository and machine. Con: run and
  work-item IDs are high-cardinality labels.
- **Expected volume.** Con: per-run labels are the wrong use. Pro: built for many samples.
- **Setup, migrations and backup.** Con: a server and retention. Pro: no migrations.
- **Secrets handling.** Pro: none on a trusted network. Con: authentication is an operator concern.
- **Dashboard data-source support.** Pro: the best for time series. Con: rate questions only.

### The local run journal

A plain JSONL log with a published closed schema, one file per repository and month, and a reader in sdlc.

- **Concurrent writers.** Pro: one appending write per record and no lock or server. Con: relies on the
  local file system keeping appends apart, which must be tested.
- **Determinism.** Pro: immutable records, identity and conflict rules of the contract, and one reader in
  sdlc that orders totally. Con: that reader is code to test.
- **Manageable by an LLM.** Pro: the report command prints text and JSON, and the files are readable with
  `grep` and `jq`. Con: no ad-hoc query language; a new question is a new view or grouping.
- **Scope across repositories and machines.** Pro: one directory per machine holds every repository. Con:
  one machine only.
- **Expected volume.** Pro: tens of megabytes are read quickly. Con: every report reads all files of its
  scope.
- **Setup, migrations and backup.** Pro: nothing to install, no migration (a new schema version lives beside
  the old records), backup is a file copy. Con: none at this size.
- **Secrets handling.** Pro: no credentials. Con: file permissions only.
- **Dashboard data-source support.** Pro: the report's JSON. Con: none directly.

### Vector

Vector is a Node.js command-line application that keeps versioned records with relationships in PostgreSQL,
and is a CLI and library, not a web service (`vector`, `.docs/summary.md`). A permanent local instance runs
PostgreSQL and the Vector server with Docker Compose (`vector`, `docs/local-instance.md`).

- **Concurrent writers.** Pro: a database behind one server (`vector`, `docs/local-instance.md`). Con
  (inference): as sdlc's store it would add to every run a call to a server that may be down.
- **Determinism.** Pro: records have immutable versions (`vector`, `.docs/summary.md`), and the module's
  report is planned to give the same output for the same data (from `vector-module-sdlc-metrics` WI-0004).
  Con (inference): a report there depends on what was exported.
- **Manageable by an LLM.** Pro: a CLI built for coding agents with JSON output (`vector`,
  `.docs/summary.md`), and queries by payload field and time with totals (`vector` WI-0037, merged). Con: the
  module has no record type yet (`vector-module-sdlc-metrics`, `README.md`).
- **Scope across repositories and machines.** Pro: one instance holds every repository, and is where
  history across machines can be gathered (from WI-0378's request). Con: the local instance publishes its
  ports on the local machine only (`vector`, `docs/local-instance.md`).
- **Expected volume.** Pro: PostgreSQL underneath (`vector`, `.docs/summary.md`); the volume is small. Con: a request body is bounded to
  1 MiB by default, so exports are batched (`vector`, `docs/development-vector-http.md`).
- **Setup, migrations and backup.** Pro: the instance, its migrations, `backup` and `rollback` are Vector's
  own (`vector`, `docs/local-instance.md`), not sdlc's. Con: an operator must run and upgrade it, and install
  the module (from `vector-module-sdlc-metrics` WI-0005).
- **Secrets handling.** Pro: sdlc holds no credential. Con: the control endpoint has no authentication
  (`vector`, `docs/local-instance.md`).
- **Dashboard data-source support.** Con: none found in the files read; a dashboard would read reports or
  its database, which this design does not do.

### Side by side

`++` is a clear strength, `+` an acceptable fit, `-` a weakness, and `--` a mismatch for this use.

| Factor | PostgreSQL | SQLite | DuckDB over files | JSONL log | Prometheus | Local journal | Vector |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Concurrent writers | ++ | + | + | + | -- | + | + |
| Determinism | + | + | + | + | -- | ++ | + |
| Manageable by an LLM | ++ | + | + | - | - | + | ++ |
| Scope across repositories and machines | ++ | + | + | + | + | + | ++ |
| Expected volume | ++ | ++ | ++ | + | - | + | + |
| Setup, migrations, backup | - | ++ | + | + | - | ++ | - |
| Secrets handling | - | ++ | ++ | ++ | + | ++ | + |
| Dashboard data source | ++ | - | - | -- | ++ | - | - |

The marks of PostgreSQL for setup and secrets are lower than in WI-0239's design, because this evaluation
counts what a separate database of sdlc's own needs: a server it depends on, roles, a credential,
migrations and a spool.

### Recommendation

**Recommended: the local run journal as sdlc's store, with Vector as the optional long-term history.**

- sdlc works completely without a server and without a network: recording and reporting need only files.
  That is what the owner asks for in this work item's request.
- The volume is small enough to read for every report, and a published closed schema gives the stable
  contract that a database view would have given.
- History across repositories and machines, the reason for a server, is wanted in Vector (from WI-0378's
  request), which has its own PostgreSQL (`vector`, `.docs/summary.md`). **A separate PostgreSQL database is therefore no longer
  recommended:** it would be a second long-term store beside Vector, and would need a driver, a database,
  roles, a credential, migrations and a spool to serve a single machine. The PostgreSQL that WI-0239's
  request reports does not change that.
- No part of this design needs a database server, a database credential, a store migration or a database
  role. Whoever switches the export on runs a Vector instance, and its database is Vector's concern.

**What would change the recommendation:**

- If reports over the journal become too slow, **SQLite** built from the journal as a cache is the next
  step, without changing the contract.
- If the journal had to be written over a network file system, the appends would need another mechanism,
  such as one file per record.
- If live history of several machines were needed without Vector, a shared server such as **PostgreSQL**
  would have to be designed.

## Multiple repositories

Everything in this section is **proposed**; the present facts it uses are T-7 and T-10 to T-14.

### One journal, keyed by repository ID

- **One journal per machine.** Every repository on the machine writes below the same
  `<sdlc home>/metrics/journal/`, in its own directory.
- **The key is the repository ID**, the opaque ID of the registry (T-12, T-13), in every record.
- **Work-item IDs are never assumed unique across repositories.** Two repositories can both have a work item
  with the same ID. Every join, view and report that uses a work-item ID or a run ID also uses the
  repository ID.
- **Where the ID is weak.** A repository without a binding and without an origin gets the hash of its path,
  so a moved directory gets a new ID. A repository that is bound keeps the `repositoryId` of its binding.
  Two clones of one repository on one machine have the same ID and are treated as one repository.

### Mixed sdlc versions

Repositories on one machine can run different bundles and checkouts (T-15, T-17), and all of them write to
one journal.

- There is no store schema and nothing to migrate: each record names its own schema version, and a writer
  writes the newest version it knows, whatever versions the journal already holds.
- A reader reads the versions it knows and reports and counts the others, so an older reader never drops
  newer records silently.
- Every record names its `writerVersion`.
- Views are versioned and additive: a new column may be added, and nothing is renamed or removed within a
  version.

### Machine settings and the per-repository switch

The settings are one file on the machine, `<sdlc home>/metrics/config.json`, with mode `0600`. It holds the
per-repository switch, the switch of the export and the thresholds of the rules. It holds no credential.

```json
{
  "schema": "https://schemas.example.invalid/metrics-config/v1",
  "repositories": {
    "0123456789abcdef0123456789abcdef": { "metricsEnabled": true }
  },
  "export": { "enabled": false }
}
```

(Synthetic; the real schema identifier would be assigned when the file is specified.) The machine ID is not a
setting: the first recording creates a random UUID once in `<sdlc home>/metrics/machine-id`.

**Where the switch lives.**

| Location | Pros | Cons |
| --- | --- | --- |
| A. A property in `<sdlc home>/config.json` | A layer that exists. Nothing committed. | One file for every repository and every bundle on the machine, and the schema is closed (T-11): a bundle that does not know the key fails to launch for every repository. |
| B. A committed setting under `.sdlc/` | Visible and reviewed, shared by every clone. | Commits a setting about metrics, against principle 2. One contributor's choice applies to everyone. The committed file holds team policy keys only, and the schema is closed (T-11). |
| C. Both A and B | A person could override a committed default. | Needs a precedence rule, and keeps every problem of B. |
| D. A clone-local Git setting (WI-0181's recommendation for invocation records, T-16) | Nothing committed, no schema change, per clone. | One Git process per read; per clone and not per repository ID, so two clones can disagree; a report cannot list which repositories are on. |
| E. **The `repositories` map of the metrics settings file** (recommended) | Nothing committed. Keyed by repository ID. Not a layer of the sdlc configuration, so no bundle can fail on it (T-11). One file read. It lists in one place which repositories write. | A new machine file that every writer reads. Per machine, so a second machine is switched on separately. |
| F. A key in the per-user repository file (T-11) | It exists, is per repository, is never committed, and `sdlc config show` would show it. | The schema is closed: an older bundle that the repository is bound to fails to launch on the unknown key. The list of repositories that are on is spread over files. |

**Recommendation: E.** It keeps principle 2, cannot make any bundle fail, and works the same in the sdlc
repository and in every other repository.

There is no machine-wide "all repositories on" switch: a repository writes only when its own entry says so,
so that a temporary repository (which tests create) never writes by accident. This answers WI-0181's open
question on whether a default should be offered.

**Disabling.** `metricsEnabled: false`, no entry, or no file all mean off. A file that cannot be read or is
not valid means off, and is reported. Turning it off keeps the records already written.

### Cross-repository blocking time

Dispatch resolves `dependsOn` entries on other repositories' work items from the checkouts in the registry
and reports a cause per entry (T-7). The blocking time of a work item on another repository needs dispatch
events, which are a later record (section "What a run record does not hold"), so `flow_v1` cannot show it
from run records. That record must name the other repository by its opaque ID, although the entry in
`dependsOn` names it by the older identity (T-12); both can be computed from the same checkout. A
repository that is not registered or has no checkout is `repository unavailable`, from which no time can be
derived, and nothing is fetched.

### Scoping reports, and which steward sees what

- **Scopes.** A report covers one repository (the default: the one the command runs in, or the one
  `--repository <name>` selects) or, explicitly, every repository in the journal (`--all-repositories`).
- **The consumer steward sees its own repository.** The steward of a consumer repository reads metrics of
  that repository's ID. It files nothing about other repositories and commits nothing in the consumer
  repository.
- **The sdlc steward sees all of them.** The steward of the sdlc repository may read every repository's
  metrics, because a change to a shared definition, default or script has to be judged across all of them.
  It already reads the event log of every registered repository (T-14).
- **Why the line is drawn there.** A consumer repository's figures should not flow into another repository's
  reports and requests, and a consumer's steward has no authority over shared tooling.
- **How it is enforced, and the limit of that.** The command takes the scope from the repository it runs in
  and accepts `--all-repositories` only in the sdlc repository (`isSdlcRepository` in
  `sdlc-orchestrator-lib.mjs`). This is a convention, not a security boundary: the agents run with the
  user's rights and can read the journal files.

## Installer integration

**Proposed.** `scripts/install.mjs` gets a step with two options, `--metrics` and `--no-metrics`, and a
`metrics` entry in its JSON report. Its failures are reported and never fail the other steps, and it writes
no file inside a repository. The repository is already registered by every install (T-10).

- `--metrics` creates the settings file with mode `0600` when it is missing and sets
  `repositories[<repository ID>].metricsEnabled` to `true`, in one atomic write, keeping every other entry.
  A file that exists and is not valid is left alone and the step is `refused`.
- `--no-metrics` sets it to `false` and keeps every record. Without either option the step changes nothing
  and reports the current state. Both together are an argument error before anything changes.
- The report entry is `{ "status": ..., "enabled": ... }` with the status `unchanged`, `configured`,
  `disabled` or `refused` (with a one-line `reason`). A second run with the same option is `unchanged`.
- There is no database, credential or migration to set up: the journal's directories are created by the
  first write.
- Agents do not run it with these options: a guard rule would block that, as a best-effort backstop (T-19).

None of the five work items of the phases asks for this step (section "Implementation phases"); until one
does, the operator writes the settings file.

## Failed writes and exactly one record

**Proposed.** Principle 3 requires that a failed write never block dispatch and that each run still end with
exactly one record of its end. There is no spool: the retry is reconciliation, which builds a missing record
from what is still there.

1. A write is one local append. It is bounded: when it cannot be made, the command goes on and logs one
   `metrics-write-failed` event (run ID, kind and error code, never the record) for that run and kind.
2. Reading the transcript for usage is bounded in time; a read that does not finish in the bound records
   `tokens` and `toolCalls` as `unknown`, which a later correction fills.
3. A failed write never changes the exit status of `claim`, `release` or a launch, and never changes a
   transition.
4. Reconciliation finds the run again from its start record, from the `claim` and `release` events, which
   carry the run ID, or from the transcript's `Run` header, and writes the missing record.
5. Records are never written twice with different content on purpose, and the identity rules make a repeated
   write count once.

A run is lost only when its write fails and its start record, its events and its transcript are all gone
before a reconciliation runs.

## Runs that end without a recorded end

This section is **proposed**. A run has no finished record when its claim is never released through the
normal path or the write failed: the dispatcher session ends (`release-ended` removes the claim, T-4), the
machine stops, or the Git common directory is removed.

### Approaches

| Approach | Pros | Cons |
| --- | --- | --- |
| A. Record the end when the dispatcher clears a stale claim (`release-ended`, and the `release` the user's answer runs for a stale claim) | The evidence is freshest: claim, transcript and Git state are there. No new process. | Covers only claims released through these commands, not a failed write or a claim removed by hand. |
| B. An idempotent reconciliation at launch | Covers what A does not. Safe to repeat. | Runs only at launch. Evidence may be older. Adds work to launch. |
| C. An on-demand command (`sdlc usage reconcile`) | Can run at any time, for one repository or all. Easy to test. | Depends on someone running it; until then runs show as open. |
| D. A combination of A and B, with C as the same function exposed | Fresh evidence where possible, a safety net for the rest, one idempotent function. | The most places to wire. |

### Recommendation: D

Record at the clearing of a stale claim, run the same reconciliation at every launch, and expose it as
`sdlc usage reconcile`. Its rules, all deterministic:

- One reconciliation runs per repository at a time, under a lock that the clearing path also takes, and
  checks for an existing finished record inside it, so two at once produce one result.
- A started run whose claim is gone or stale gets a finished record with `closedBy` `release-ended` or
  `reconciliation`. Its `endedAt` is the last time stamp of the transcript, or `startedAt` without one, so
  that the record does not depend on when reconciliation ran; its outcome is the outcome table applied to the
  evidence that remains.
- A transcript whose `Run` header matches no start record's `runId` or `promptRunId` gets a start record with
  `source` `transcript`, and then a finished record the same way. What the claim alone knew is `unknown`. A
  transcript without a `Run` header, such as one from before metrics were on, is not recorded.
- A run whose claim is held by a running session is not closed, and a run that has a finished record is
  never rewritten: a correction is added only when a transcript grew, a missing fact was found or a record
  was wrong. Running it twice changes nothing.
- A failure is reported and never blocks a launch or a dispatch.
- A run still open at report time is shown as open, with its age computed from `--as-of`, and the finding
  `MET-OPEN-001` names those older than a threshold. Nothing stops it.

## Steward access

This section is **proposed**: no steward reads any metric today (T-14).

### How the steward reads

- **Read-only, through the report command.** The steward reads with `sdlc usage report` (section
  "Reporting"); there are no database queries. Its Bash may also read the journal files, which hold no
  secret, but the report is what it cites.
- **Scoped** as in "Scoping reports, and which steward sees what".
- **The steward's own run is a run.** The steward and the stability improver are recorded like any other
  agent, so their cost is visible to the process review.

### Rule findings it consumes

A rule is a threshold in configuration; a finding is a rule applied to a view, with a stable ID.

- **ID format.** `<rule ID>/<repository ID>/<scope>`, for example
  `MET-WASTE-001/0123456789abcdef0123456789abcdef/implement` (synthetic). The ID has no date, window or
  figure in it, so a condition that persists keeps its ID across reports.
- **Proposed rules**, with the view and the threshold each reads:

| Rule ID | Condition | View |
| --- | --- | --- |
| `MET-WASTE-001` | The share of a stage's cost in runs with a waste class other than `none` is above a threshold, over at least a minimum count of runs. | `waste_v1` |
| `MET-ROUNDS-001` | The median of `roundsToAccept` for a stage is above a threshold. | `flow_v1` |
| `MET-COST-001` | Between two definition digests of one agent, each with at least a minimum number of runs, the median cost per success rose by more than a threshold. | `cost_v1` |
| `MET-WAIT-001` | The p90 of `queueWaitMs` for an effective priority is above a threshold. Needs dispatch events. | `flow_v1` |
| `MET-BLOCK-001` | The p90 of `blockedForeignMs` for a repository pair is above a threshold. Needs dispatch events. | `flow_v1` |
| `MET-GATE-001` | The p90 of `runMs` or `waitMs` of a gate command is above a threshold. Needs gate-run records. | `gates_v1` |
| `MET-OPEN-001` | A run has been open for longer than a threshold at `--as-of`. | `runs_v1` |
| `MET-GAP-001` | Runs have unknown tokens or no price (unknown cost). | `cost_v1` |

- **Where the thresholds live.** Defaults ship in the sdlc code, and overrides are in a `rules` section of
  the metrics settings file, keyed by repository ID. Neither is in a repository file, which keeps principle 2
  and avoids the closed configuration (T-11).
- **A finding is a report, not a gate.**
- **Requests cite the finding and the report.** A request that the steward files names the finding ID and the
  exact report command line that reproduces it, including `--as-of`.

### The example questions

Each question is answered by a stated report command and view; the sample options are illustrative.

1. **Cost and time per accepted outcome, by stage and model.**
   `sdlc usage report --view cost --by stage --by model --since <t> --until <u> --as-of <a>`: the number of
   runs, the number of successes, the total cost and time, and the cost and time per success (integer
   division, rounded half up). A group with no success shows no figure.
2. **Wasted runs.** `sdlc usage report --view waste --by stage --by waste-class`: runs, cost and time, and
   their share of the stage's total.
3. **Rounds to acceptance.** `sdlc usage report --view flow --by stage`: work items, and the median, p90 and
   maximum of `roundsToAccept`.
4. **Cost before and after a change of an agent definition.**
   `sdlc usage report --view cost --by agent --by definition-digest`: each row is one digest with its counts
   of runs and successes and the median and p90 of cost per run, listed in order of each digest's first start
   time. **No inference:** the report shows counts, medians and p90 side by side and states no significance,
   trend or cause; a small count is shown as it is.
5. **Queue wait by effective priority.** `sdlc usage report --view flow --by effective-priority`: the count
   and the median and p90 of `queueWaitMs`. The run records cannot answer it: until dispatch events are
   recorded the report says that the column is not available.

## Reporting

**Proposed.** `sdlc usage report` reads the journal and prints a report. It is an outline: the exact option
set, help text, schema and golden files belong to WI-0377.

```text
sdlc usage report --view runs|outcomes|cost|waste|flow|capacity|gates|findings|commands
                  [--by <grouping> ...] [--since <time>] [--until <time>] [--as-of <time>]
                  [--all-repositories] [--repository-id <id>] [--json]
```

- **Scopes.** One repository (the default; `sdlc --repository <name>`, which exists today, selects another
  registered one) or `--all-repositories` (sdlc repository only, see "Scoping reports, and which steward sees
  what"). `--repository-id` filters by ID.
- **Views.** `--view` names a view of section "Views" (the newest version the command knows, or `cost_v1`),
  `findings` (the rules above), and the reserved `commands`.
- **Groupings.** `--by` is repeatable and takes `stage`, `model`, `agent`, `work-item`, `repository`,
  `outcome`, `waste-class`, `definition-digest`, `base-digest`, `source`, `bundle`, `experiment`, `variant`,
  `complexity`, `risk`, `level-of-effort`, `config-hash`, `sdlc-version`, and, where dispatch events exist,
  `effective-priority` and `role`. Unscored is its own group under the three scores.
- **The window and `--as-of`.** `--since` and `--until` select runs by their start time. `--as-of` bounds the
  recorded time: only records and price rows with `recordedAt` not after it count, so a late record cannot
  change a report that named an earlier `--as-of`, and a rerun is byte-identical. When it is not given it is
  the greatest `recordedAt` in scope, a function of the records and not of the clock, and the report prints
  it. It is also the time against which an open run's duration is computed. Prices are chosen by the run's
  start time, not by `--as-of`.
- **Determinism rules.** Rows are ordered totally by the grouping keys in the `C` collation; all arithmetic
  is on integers with half-up rounding at one stated place; medians and p90 use nearest-rank on the sorted
  values, never interpolation; there is no generated-at time, machine name or locale-dependent formatting.
- **What is never dropped.** Open runs, runs closed by reconciliation, unscored runs and incomplete runs
  (unknown tokens, tool calls or definition) are counted and shown, and so are the lines and records the
  reader reported (partly written, invalid, conflicting or of an unknown version).
- **Text output.** Fixed-width columns, no colour, a header line that names the view, the scope, the window and
  `--as-of`, and a footer with the counts of the input.
- **JSON output.** `--json` prints one document with a schema, for example
  `https://schemas.handschuh.dev/sdlc/cli-usage-report/v1`, whose outline is:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/cli-usage-report/v1",
  "view": "cost_v1",
  "scope": { "repositories": ["0123456789abcdef0123456789abcdef"] },
  "window": { "since": 1700000000000, "until": 1700500000000, "asOf": 1700600000000 },
  "inputs": { "records": 0, "reportedLines": 0, "unknownVersions": 0, "maxRecordedAt": 1700000000000 },
  "groups": [ { "key": { "stage": "review", "model": "example-model" }, "values": { "runs": 0, "successes": 0, "costMicro": 0 } } ],
  "findings": [ { "id": "MET-WASTE-001/0123456789abcdef0123456789abcdef/implement", "value": 0, "threshold": 0 } ]
}
```

(Synthetic values.) The schema is a persisted JSON Schema like the other `cli-*` response schemas, and the
command has help metadata, a golden help file and characterization rows as every command does.

## Dashboards

Dashboards are **not part of revision 1**, and none exists. The proposed design supports a later dashboard
without a change to the records:

- **From the journal.** The records have a published, versioned schema, so a tool can read the files under
  `<sdlc home>/metrics/journal/` directly, with the identity rules of the contract.
- **From the report JSON.** `sdlc usage report --json` is a stable, schema-checked document whose figures
  are the views'.
- **Text dashboards through the CLI.** A terminal view is `sdlc usage report` run in a refresh loop (for
  example `watch`).

## Cost and optimization levers

Each lever is tied to the proposed metric that measures it. The metrics report; they change no model,
definition or cap, and nothing stops an agent.

| Lever | Metric that measures it | Where |
| --- | --- | --- |
| Model per stage | Cost and time per success by stage and model, next to `roundsToAccept`, so that a cheaper model that causes more rounds is not mistaken for a saving. | `cost_v1`, `flow_v1`; question 1 |
| Agent-definition size | The definition's `bytes` against the tokens of its runs, and cost per run by definition digest, with counts, medians and p90. | `cost_v1`; question 4 |
| Wasted runs | Cost and time of runs of waste class `failed`, `abandoned` or `retried`, as a share of the stage's total. | `waste_v1`; `MET-WASTE-001` |
| Prompt caching | The cache-read share, `cacheRead / (input + cacheRead + cacheWrite)`, per stage and agent, and the cost of the same tokens with no cache reads. | `cost_v1` |
| Advisor cost against rounds saved | The tool calls named `advisor` per run and the tokens of the advisor's model, against `roundsToAccept` and the `revise` rate of runs grouped by the number of advisor calls, with counts. Descriptive only: the report claims no cause. | `runs_v1`, `cost_v1`, `flow_v1` |
| Gate time | `runMs` and `waitMs` per gate command (p50 and p90) and gate runs per agent run, which also informs `gateConcurrency`. Needs gate-run records. | `gates_v1`; `MET-GATE-001` |

## Changes since WI-0239

Run identity, outcomes, prices, views and determinism stay as WI-0239 designed them unless a point of this
work item's request changes them. The causes are the points of its "Required behavior": **Storage**,
**Contract**, **Definition**, **Work item**, **Transcripts** (check real transcripts) and **Phases** (the
phases are rewritten to match the follow-up work items).

| Topic | Change | Cause |
| --- | --- | --- |
| Run identity | The repository of a run ID is the opaque repository ID instead of the normalized origin URL. | Work item |
| Run identity | The run ID, its grammar, attempt key and the claim's comparison are unchanged. The ID is carried by run records (`runId`, `promptRunId`, `attempt`) instead of database rows; the attempt key is the first four parts of the run ID and is no member of a record. | Contract |
| Outcomes | The derivations of the stages `score`, `accept` and `rebase` are added, and `revise` covers a request that was turned down; a rejected or opened escalation flags a run. A finished record needs an outcome for every run. | Contract |
| Outcomes | A normal end is read from the transcript's entries (`SubagentHandback` or a final `end_turn` text), an API error is a failed end, and `finished` is not used, so `blocked` and `crashed` are told apart by it; the record says how the transcript ends. Reconciliation applies the same table instead of defaulting to `crashed`. | Transcripts |
| Outcomes | An outcome and its transition are members of one finished record, and a later correction replaces it, instead of one immutable end row per run. | Contract |
| Outcomes | The record names what decided the outcome by `transition` alone, without WI-0239's separate `outcome_source`, and a transition refers to a commit or a time, no longer to a round file. | Contract |
| Outcomes | Reconciliation takes `endedAt` from the transcript or the start, never from its clock, so that two reconciliations write the same record. | Storage |
| Determinism | Reconciliation runs under a lock per repository that the clearing path also takes, so that two at once produce one result. | Phases (WI-0376) |
| Determinism | The writers of run records are `claim`, `release`, `release-ended`, the launch and the reconciliation; `gate-run`, the classification and the installer write none. | Contract |
| Prices | Prices are rows of an append-only file on the machine instead of a database table loaded by a command, and each row names its source. | Storage (the source: Phases, WI-0377) |
| Prices | A run with unknown tokens, like a run with a model without a price, has an unknown cost and not zero. | Contract |
| Views | The views are computed by sdlc from the journal instead of being database views. | Storage |
| Views | `outcomes_v1` is added for the outcome view of the report, and `runs_v1` can be selected as a report view. | Phases (WI-0377) |
| Views | Views carry the definition digest, base digest, source, bundle, experiment and variant instead of `definition_hash`, and `definition-hash` is replaced by these groupings. | Definition |
| Views | Views can be split by `complexity`, `risk` and `levelOfEffort`, with unscored runs as their own group. | Work item |
| Views | Advisor tokens are counted to the advisor's model, so `cost_v1` can have several models per run, and the advisor's `server_tool_use` blocks count as tool calls. | Transcripts |
| Views | Column names are those of the record (camel case). The columns of `flow_v1`, `capacity_v1` and `gates_v1` that need dispatch events or gate runs can be filled only once those records exist, because the run record does not hold them, and `--since` and `--until` select runs only. | Contract |
| Determinism | A report is a function of the journal's records, the price rows and the configuration instead of database rows, and its JSON and footer count the records and reported lines it read instead of database rows and a store schema version. | Storage |
| Determinism | The IDs of findings and the scope of a report name a repository by its opaque ID. | Work item |
| Determinism | `--as-of` bounds the `recordedAt` of records and price rows; copies of one record count once with the earliest `recordedAt`, conflicting records resolve by a stated rule, and the highest revision counts. | Contract |
| Determinism | The reader reports and counts lines it cannot use (partly written, invalid, of an unknown version) instead of relying on a database. | Storage (versions: Contract) |

**Views that the run records alone cannot fill:** `gates_v1` (entirely), the columns `queueWaitMs`,
`blockedMs` and `blockedForeignMs` of `flow_v1`, and `held`, `queueMax`, `caps` and `urgentCaps` of
`capacity_v1`; also the reserved `commands` view, and therefore `MET-WAIT-001`, `MET-BLOCK-001` and
`MET-GATE-001` and example question 5.

## Implementation phases

One phase for each of the follow-up work items, in the order of their dependencies. Each leaves the system
working with metrics off.

1. **WI-0374: the local run journal, its settings and the per-repository switch** (after WI-0373). The
   journal of "The run journal": its place and permissions, the single-write appends proven with concurrent
   processes, the reader with the identity, duplicate, conflict and correction rules, the report of damaged
   lines, the metrics settings file and the switch (off by default, nothing written when off), a failed or
   slow write that never blocks and is reported once, the `sdlc doctor` report, and the guard rule that
   keeps agents from changing the journal and the switch other than through sdlc's recording code. No run is
   recorded, and there is no report, database or network.
2. **WI-0375: record every agent run** (after WI-0374 and WI-0370). The run ID of "Run identity" (the
   classification, the `Run` header, `claim --run-id`, the attempt counter, the events), the start record at
   the claim, which reconciliation and the count of open runs rely on, and one finished record when the run
   ends: agent, stage, round, attempt, times, the outcome of the table, tokens per model and tool calls as
   "Tokens and tool calls" says, the work item and its scores, and the definition's digest, base digest,
   source and variant. Every value comes from code; a value that cannot be determined is `unknown`. Every
   dispatched agent is covered, also the scorer, steward and stability improver. With metrics off nothing
   changes in dispatch, and a recording failure changes no transition. Gate runs, dispatch waits and command
   invocations are not recorded.
3. **WI-0376: reconcile runs without a recorded end** (after WI-0375). Recommendation D of "Runs that end
   without a recorded end": at the clearing of a stale claim, at every launch and as `sdlc usage reconcile`;
   the end and the mark of reconciliation, start records taken from transcripts, never rewriting an ended run
   or closing a running one, the same result when run twice or twice at once, and a failure that blocks
   nothing.
4. **WI-0377: `sdlc usage report`** (after WI-0376). The run, outcome and cost views of "Views" from the
   journal, by repository, work item, stage, agent, model, definition and time range; text and versioned
   JSON with counts, median and p90; `--as-of`; the price rows with start date and source; unknown cost
   instead of zero; open, reconciled, unscored and incomplete runs counted and shown; the current repository
   by default and several only when asked; the steward's definition says that it may run it for its
   repository. No dashboard, database or Vector.
5. **WI-0378: export to Vector** (after WI-0376, and after WI-0003 of `vector-module-sdlc-metrics`). "Export
   to Vector": through `vector sdlc-metrics ingest`, off by default, batches below 1 MiB, the memory of what
   was accepted, a stable key, corrections as corrections, rejected records reported, and the statement of
   what leaves the journal.

**Other proposed work, covered by none of the five:**

| Work | Work item |
| --- | --- |
| Loading per-repository definition overrides; recording the definitions in force at session start (both needed by phase 2) | WI-0369, WI-0370 |
| Comparing agent definitions by work-item complexity | WI-0379 |
| Experiments with override drafts (the `experiment` of a record) | WI-0380 |
| The record types, `ingest`, long-term report and installation of the Vector module | `vector-module-sdlc-metrics` WI-0002 to WI-0005 |
| The installer options of "Installer integration" | none |
| Gate-run and dispatch-event records, and the views, columns and rules that need them | none |
| The rule findings and their thresholds | none |
| Recording command invocations and the `commands` view | none (WI-0181 planned it and is complete) |
| Dashboards and retention of records | none |

## Open questions

1. **Where the ID is minted.** The classification becomes time-dependent for the `start` entries and writes
   an attempt counter, so that the prompt carries the ID exactly as given. The alternative, that the claim
   mints it, breaks "the prompt exactly as given". Whichever is chosen, the claim never refuses.
2. **Completeness of a transcript at release** was not checked. Corrections cover it; how often they are
   needed is unknown.
3. **Definitions that change during a session.** For a launch from a source checkout, whether Claude Code
   rereads an edited definition during a session was not checked. The design records the definition of the
   session start.
4. **Atomic appends** on the local file system must be proven by the work on the journal; without it, one
   file per record is the alternative.
5. **The switch for invocation records.** Do they share `metricsEnabled`, get an entry of their own, or keep
   WI-0181's clone-local Git setting?
6. **One report command.** WI-0181's plan also names `sdlc usage report`; the work that records invocations
   has to merge the two outlines.
7. **Retention.** None in version 1 for run records.
8. **`--all-repositories` without an sdlc source repository.** `isSdlcRepository` is true only when
   `sdlcSourceRepository` is set, so a user without it cannot ask for every repository. Whether a person may
   do so from any repository is for WI-0377 to settle.
9. **Thresholds.** Is a per-repository threshold committed in a repository ever wanted? It would commit a
   metrics setting and need a configuration key.
10. **A repository that moves.** Without binding and origin its ID follows its path, and its history splits.
11. **Prompt-header growth.** A `Run:` line adds a line to every prompt, which the transcript reader and the
    agent definitions that parse their prompt must accept.
