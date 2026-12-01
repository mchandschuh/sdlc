# Roadmap 2026-12-01: overview

Written by WI-0182 from a review of every document under `.docs/` outside `.docs/work-items/` (and, as the guide
requires, outside `.docs/roadmaps/`). It is a proposal for manual review: nothing in it is filed. How roadmaps are
structured, and how a decision to implement a phase or the whole roadmap is carried out, is in
[the roadmaps guide](../README.md).

## Summary

The reviewed documents are research and design notes written for earlier work items, and the steward's process
reviews. They share one direction for sdlc:

- **Deterministic code decides and checks; agents judge.** Fixed steps become commands, gates and reports
  (`llm-modularization.md`, `agentic-completeness-phases.md`, `schema-change-process.md`), and the remaining
  inference runs as few, structured calls.
- **The user is asked, never waited on.** Questions are records with executors, and no question stops dispatching
  (`human-questions-design.md`; proposal P1 of the process reviews).
- **Work survives interruptions.** A killed agent or session loses no work and skips no check
  (`agent-resumability.md`).
- **The status says who acts next**, and priority orders the work (`work-item-statuses/`).
- **Repositories coordinate on one machine**, through the registry and local reads, without pushing or fetching
  (`inter-repository-notifications.md`).
- **The machine is used well and measured** (`infrastructure/remote-agent-execution.md`, `usage-statistics.md`).

The roadmap turns the follow-ups these documents name, and that no filed work item or waiting request draft covers
yet, into eleven phases of 37 requests. Phases are ordered by what each builds on and by how soon it relieves the
process: the cheap throughput fix first, then the largest recurring stall (questions), then reliability, and the
large redesigns (status-based dispatch, inference outside agents) late.

## Phases

| Phase | Milestone | Request files (title, priority) | Decision |
| --- | --- | --- | --- |
| [01 local-gate-throughput](01_local-gate-throughput/README.md) | Concurrent suite runs fit the CPUs (with the waiting draft on the subagent limit, option E's free levers are in place). | [0101](01_local-gate-throughput/0101-work-item-request.md) Bound the test workers of one suite run so concurrent gate runs fit the CPUs (medium) | |
| [02 non-blocking-questions](02_non-blocking-questions/README.md) | No question holds the dispatcher; every answer has an executor. | [0201](02_non-blocking-questions/0201-work-item-request.md) The dispatcher asks the user through the human-questions inbox instead of AskUserQuestion (high); [0202](02_non-blocking-questions/0202-work-item-request.md) Agents ask the user through the human-questions inbox and read the answers in their prompt (medium); [0203](02_non-blocking-questions/0203-work-item-request.md) Close a work item on the user's answer through a close stage of the integrator (medium); [0204](02_non-blocking-questions/0204-work-item-request.md) Carry out a "merge as is" answer from the human-questions inbox (medium); [0205](02_non-blocking-questions/0205-work-item-request.md) Steward proposals and enhancement ideas as non-blocking questions in the inbox (low) | |
| [03 interruption-safe-agents](03_interruption-safe-agents/README.md) | A killed agent or session loses no work and skips no check; planned relaunches drain first. | [0301](03_interruption-safe-agents/0301-work-item-request.md) Keep a user's send-back of a plan until the planner's replacement commit exists (medium); [0302](03_interruption-safe-agents/0302-work-item-request.md) Record the integrator's pre-rebase base so an interrupted integration keeps its re-review (medium); [0303](03_interruption-safe-agents/0303-work-item-request.md) Commit the steward's definition edits whole, so a killed steward never leaves a half-edited definition live (medium); [0304](03_interruption-safe-agents/0304-work-item-request.md) Each agent logs its own outcome event before it ends (medium); [0305](03_interruption-safe-agents/0305-work-item-request.md) Mark an interrupted run in the next agent's prompt and give every claimable agent a resume rule (medium); [0306](03_interruption-safe-agents/0306-work-item-request.md) A drain mode for planned relaunches of the dispatcher (low) | |
| [04 cross-repository-holds](04_cross-repository-holds/README.md) | A repository holds new work until another repository's work item is complete, and resumes by itself. | [0401](04_cross-repository-holds/0401-work-item-request.md) Hold new planning and implementation of a repository until another repository's work item is complete (medium); [0402](04_cross-repository-holds/0402-work-item-request.md) The dispatcher places and releases repository-wide holds, and SKILL.md describes them (medium) | |
| [05 schema-change-process](05_schema-change-process/README.md) | Schema changes follow a stated process, with a report of the records the change affects. | [0501](05_schema-change-process/0501-work-item-request.md) Report the records a schema change accepts only under the branch's schemas, or rejects on the primary branch (medium); [0502](05_schema-change-process/0502-work-item-request.md) State the schema-change process in the planner, strategy reviewer and reviewer definitions and SKILL.md (low) | |
| [06 planning-context](06_planning-context/README.md) | The planner sees the tests, work items and dependents its change affects before it plans, and can wait for a missing prerequisite. | [0601](06_planning-context/0601-work-item-request.md) List the test-case markers in given paths with their test cases, work items, statuses and acceptance criteria (medium); [0602](06_planning-context/0602-work-item-request.md) A pre-planning context step and report for the planner, checked by the strategy reviewer (medium); [0603](06_planning-context/0603-work-item-request.md) Let the planner queue a request draft for a missing prerequisite and wait on the draft (low) | |
| [07 deterministic-workflow-commands](07_deterministic-workflow-commands/README.md) | Gates, context, landing and dispatching are commands and a process, not agent steps. | [0701](07_deterministic-workflow-commands/0701-work-item-request.md) Run every gate of a work item and record the results with one command (medium); [0702](07_deterministic-workflow-commands/0702-work-item-request.md) Gather a stage's context for an agent as one JSON document (medium); [0703](07_deterministic-workflow-commands/0703-work-item-request.md) Land an accepted context branch with one command (medium); [0704](07_deterministic-workflow-commands/0704-work-item-request.md) A deterministic dispatcher process in place of the dispatcher agent (medium) | |
| [08 usage-statistics](08_usage-statistics/README.md) | CLI usage is recorded locally when switched on, and reported. | [0801](08_usage-statistics/0801-work-item-request.md) A usage record schema and a marker for option values that may be recorded (low); [0802](08_usage-statistics/0802-work-item-request.md) Record each sdlc CLI invocation and its caller when usage statistics are switched on (low); [0803](08_usage-statistics/0803-work-item-request.md) An installer option that switches usage statistics on or off for a clone (low); [0804](08_usage-statistics/0804-work-item-request.md) Report usage statistics with sdlc usage report (low) | |
| [09 status-based-orchestration](09_status-based-orchestration/README.md) | The status names who acts next, dispatch selects by status and priority, and integrating systems can define statuses. | [0901](09_status-based-orchestration/0901-work-item-request.md) A work-item schema version with the recommended status set, and the migration of existing records (low); [0902](09_status-based-orchestration/0902-work-item-request.md) Agents commit status transitions and dispatch selects the agent from the status (low); [0903](09_status-based-orchestration/0903-work-item-request.md) Status categories and a status registry for integrating systems (nit) | |
| [10 inference-steps-outside-agents](10_inference-steps-outside-agents/README.md) | Scoping, planning, strategy review and code review are commands with one structured inference call each. | [1001](10_inference-steps-outside-agents/1001-work-item-request.md) Keep sdlc's inference request bundles in the repository and scope a work item with one structured call (low); [1002](10_inference-steps-outside-agents/1002-work-item-request.md) Plan a written request with sdlc work-item plan instead of the planner agent (low); [1003](10_inference-steps-outside-agents/1003-work-item-request.md) Review a plan's test strategy with one structured call and deterministic checks (low); [1004](10_inference-steps-outside-agents/1004-work-item-request.md) Review a work item's code with one structured call and record the review with a command (low) | |
| [11 completion-and-merge-gates](11_completion-and-merge-gates/README.md) | Readiness, merge-check and completion-check exist as read-only reports. | [1101](11_completion-and-merge-gates/1101-work-item-request.md) Report whether a work item or a task can safely be started (low); [1102](11_completion-and-merge-gates/1102-work-item-request.md) Add sdlc work-item merge-check, a read-only report on whether a context branch may be merged (medium); [1103](11_completion-and-merge-gates/1103-work-item-request.md) Report whether current evidence permits marking a work item complete (low) | |

Dependencies between phases: phase 07's dispatcher process (0704) needs phase 02; phase 10 needs phase 07 (0701,
0702); phase 11's completion check (1103) needs its own 1101 and 1102. Every other phase can be decided on its own,
although phase 09's README advises deciding it only after phases 02 and 07 have changed the dispatcher. Each phase
README names the existing work items it needs first. The "Decision" column stays empty until the user decides (see
the guide).

## Reviewed documents

Every document under `.docs/` outside `.docs/work-items/` and `.docs/roadmaps/` on the WI-0182 branch after its
rebase onto master `aab13104`, 20 files:

| Document | What it is | Phases that draw on it |
| --- | --- | --- |
| `.docs/agent-resumability.md` | Research for WI-0116: what a kill ends, observations O1 to O7, approaches A to E; recommends E, then B, then C as an opt-in later. | 03 |
| `.docs/agentic-completeness-phases.md` | Process design: eight phases toward deterministic, auditable completion, each with a recommended work item. | 11 |
| `.docs/agentic-sandboxing-phases.md` | Process design: eight phases of guardrails for task state, Git, worktrees and merges, each with a recommended work item. | 11 |
| `.docs/commit-trailer-approaches.md` | Evaluation for WI-0112 of ten ways to force a commit trailer, scored for removal and implementation; implements none and proposes no work item. | None: the document proposes no work item, and choosing an approach is the user's decision (see "Decisions for the user"). |
| `.docs/human-questions-design.md` | Design for WI-0123: a committed human-questions inbox and the `sdlc question` commands, in ten proposed work items. | 02 |
| `.docs/infrastructure/remote-agent-execution.md` | Research for WI-0250: measured local throughput, and options A to E for running gates or agents elsewhere; prefers E, then A, as input to the user's decision. | 01, 02 |
| `.docs/inter-repository-notifications.md` | Research for WI-0191: how a repository learns of another repository's work item; recommends option A with a repository-wide hold, follow-ups F-1 to F-5. | 04 |
| `.docs/llm-modularization.md` | Design note for WI-0113: the workflow portions P1 to P13 and components C1 to C16 that move work off Claude agents, with a suggested order. | 07, 10, 11 |
| `.docs/planning-context-methodology.md` | Research: a pre-planning step that traverses markers and dependencies, its report, and adoption items N-1 to N-5. | 06 |
| `.docs/process-reviews/2026-11-28.md` | The steward's first process review: issues, watch items, deferred edits and proposals P1 to P4. | 02 |
| `.docs/process-reviews/2026-11-29.md` | Fourteen process reviews of one day: issues with counts, agent edits, requests filed, watch items and proposals up to P25. | 02, 03, 06, 11 |
| `.docs/process-reviews/2026-11-30.md` | Two process reviews: issues, request drafts written, watch items and proposals up to P29. | 02, 07 |
| `.docs/process-reviews/2026-12-01.md` | The seventeenth review: eight waiting drafts that cannot be filed, the start list beyond the subagent limit (P30, drafted), questions that still stop dispatching. | 01, 02 |
| `.docs/schema-change-process.md` | Research for WI-0189: issues I1 to I6 of schema-changing work items, solutions S1 to S4, a recommended process and follow-ups F1 to F6. | 05, 11 |
| `.docs/usage-statistics.md` | Research and plan for WI-0181: a per-clone toggle, the usage record, a report command and a seven-step plan. | 08 |
| `.docs/work-item-statuses/README.md` | Index and summary of the WI-0081 status review. | 09 |
| `.docs/work-item-statuses/approaches.md` | Four ways to define statuses; recommends fixed categories with registry-defined statuses, in two steps. | 09 |
| `.docs/work-item-statuses/current-statuses.md` | How the agents and the dispatch classification use today's statuses, with observations. | 09 |
| `.docs/work-item-statuses/do-not-work.md` | Design for WI-0100: a `withdrawn` status and `sdlc work-item withdraw`, requested as WI-0143. | 09 |
| `.docs/work-item-statuses/recommended-statuses.md` | Fourteen recommended statuses, transitions, selection by status and priority, and the mapping from today's values. | 09 |

The documents describe the code at the commits they were written on. Many work items they call planned are complete
on 2026-12-01; the phase READMEs give each status as of this date, separately from what the document says.

## Existing work items the roadmap builds on

Statuses as `sdlc work-item list` reported them on 2026-12-01. "Prerequisite" means a request of the roadmap needs
it first; "covers" means it covers part of a document's plan, so the roadmap does not propose that part again.

| Work item | Status | Relation |
| --- | --- | --- |
| WI-0119 Switch sdlc-claude-entry to sdlc work-item dispatch | planned | Prerequisite of 0704 |
| WI-0131 Carry out the user's decision to merge past the review-round limit | complete | Prerequisite of 0204 |
| WI-0135 Add capability to abandon a work item | active | Prerequisite of 0203 |
| WI-0143 Add sdlc work-item withdraw and a withdrawn status | active | Prerequisite of 0203 and 0901 |
| WI-0152 Block work-item next and dispatch on dependencies in other repositories | complete | Prerequisite of 0401 |
| WI-0154 Add a pre-plan acceptance stage | active | Prerequisite of 0602 |
| WI-0168 Prepare reliability guardrail work items | planned | May cover parts of phase 11 |
| WI-0171 Maintain reverse dependency map | active | Used by 0602 when present |
| WI-0173 Ensure dispatch understands human inbox blockers | active | Covers human-questions design item 4 |
| WI-0178 Ability to mark work-item to prevent dispatching | active | Command names to reconcile with 0401 |
| WI-0187, WI-0197 Validate with the tree's schemas (hook, gates) | complete | Cover schema-change follow-ups F1 and F2; prerequisites of 0501 |
| WI-0202 Land an accepted plan with one command | planned | Covers C8 for planning branches; prerequisite of 0703 |
| WI-0205 Human-question schema and read commands | planned | Covers design item 1 |
| WI-0206 sdlc question ask, answer, resolve and withdraw | written | Covers design item 2; prerequisite of 0201, 0202, 0205 |
| WI-0231 Pause and resume dispatching of a stage | planned | Check against 0306 and 0401 |
| WI-0239 Design agent metrics | planned | Covers C15; phase 08 waits for its outcome |

Request drafts waiting for approval on 2026-12-01 that a phase builds on: `WI-0161-steward-question-guard-rules.md`
and `WI-0161-steward-question-answer-routing.md` (human-questions design items 3 and 5; phase 02),
`WI-0250-steward-start-list-exceeds-subagent-limit.md` (the subagent limit; phase 01),
`WI-0181-reviewer-usage-statistics-after-wi-0239.md` (phase 08), `WI-0154-acceptance-1` to `-8` (phases 06 and 10),
`WI-0149-steward-draft-approvals-stop-dispatch.md` and `WI-0166-steward-load-measurement-beside-gates.md` (related to
phases 02 and 01, not duplicated). `.docs/process-reviews/2026-12-01.md` (state item 1) reports that eight waiting
drafts cannot be filed as they are, because they lack the `fromRepository` header line; the two drafts for design
items 3 and 5, WI-0149's and WI-0166's are among them.

## Decisions for the user

The reviewed documents leave these to the user. The roadmap decides none of them.

- **The commit trailer** (`commit-trailer-approaches.md`): whether to force a trailer, and with which approaches. The
  document scores ten approaches and proposes no work item.
- **Running gates or agents elsewhere** (`infrastructure/remote-agent-execution.md`): options A (gates on a remote
  runner), B, C and D. Phase 01 takes only a free lever of option E.
- **Caller `SDLC_CONFIG` on commits** (`schema-change-process.md`, F6): whether the hook's CLI inherits it, or the
  guard refuses setting it on a commit.
- **Rehydrating interrupted conversations** (`agent-resumability.md`, approach C): only after an experiment verifies
  its unverified points.
- **The open proposals of the process reviews** (`process-reviews/2026-12-01.md` and `2026-11-30.md`, "Proposals
  that need the user's approval"), P30 on the caps against the subagent limit included. WI-0123's design is the
  user's decision on P1, and phase 02 carries out its remaining items; the other proposals stay with the user.
- **Where the steward looks for the roadmap and vision** (`process-reviews/2026-11-29.md`, the user's answer to P7
  and proposal P12): this directory now holds a roadmap; whether the steward reads it, and whether it files requests
  from it or only proposes them, is still to be said. WI-0154's request drafts propose `sdlc guidelines show` for the
  current and future vision and roadmap.
- **Usage statistics, open questions** (`usage-statistics.md`): the steward and the dispatcher as callers, and
  retention.

## How to use this roadmap

Read the phase READMEs, decide per phase (or for the whole roadmap), and follow "Deciding and implementing" in
[the roadmaps guide](../README.md). Record each decision in the "Decision" column of the phase table, and each filed
work item in the "Filed as" column of its phase README, as the guide describes.
