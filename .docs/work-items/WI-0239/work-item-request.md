---
title: "Design agent metrics: deterministic, multi-repository usage, cost and outcome tracking"
priority: medium
---

Observed need
We have no lasting record of what the sdlc agents cost, how long they take, or how often their runs are wasted. .claude/scripts/sdlc-run-usage.mjs (WI-0096) sums tokens per agent, stage and work item from transcripts on demand, but keeps no history, has no outcome, and covers one repository at a time. sdlc-orchestrator/events.jsonl is evidence for the steward, not a metrics source. Without history the steward cannot show that a change to an agent definition, a model choice or a cap reduced cost, time or errors, and dispatch changes such as WI-0233 and WI-0237 cannot be measured.

Output
This work item writes documentation only: the design document .docs/metrics/agent-metrics-design.md. It implements no code, schema, configuration property, command, store or installer change.

The folder .docs/metrics/ is shared: it holds this document and, later, the documentation WI-0181 writes. Name the folder and its intended layout in the document (for example a short .docs/metrics/README.md index, if the planner judges it needed, listing this document and leaving a place for WI-0181's), so WI-0181 adds to it rather than creating another location.

No work items
- This work item creates no work items and no work-item requests, at any stage: not the planner, not the implementer, not the reviewer.
- Nobody runs sdlc work-item new (or any command that creates, edits or re-prioritizes a work item) for this work item, and nobody writes under .docs/work-items/ except this work item's own records.
- The planner plans only this work item's own records (work-item.json and its test-strategy, implementation and review tasks). It must declare forbiddenFileWrites in nonGoals covering .docs/work-items/ outside this work item's directory, and every path outside .docs/metrics/ except this work item's records.
- Where the document proposes later work (phases, a report command, open questions), it writes them as prose for WI-0181 to act on, never as work-item requests or records.
- Turning the design into work items is WI-0181's job (below).

Relation to WI-0181
- WI-0181 (Research and document plan for usage statistics) covers statistics of sdlc CLI command invocations. Read its work-item-request.md and work-item.json and take them into account: the design must leave room for command-invocation records in the same store and data model, and name the WI-0181 questions it answers and the ones it leaves to WI-0181.
- This work item must NOT depend on WI-0181. Do not list WI-0181 in dependsOn. The relation runs the other way: after this work item is complete, an operator makes WI-0181 depend on it, and WI-0181 is planned again. WI-0181 then reads this document, its own request and record, writes its own documentation in .docs/metrics/, and files the work items that implement the result.

Principles the design follows
1. Deterministic wherever possible.
   - Facts are recorded by scripts (dispatcher, state script, installer), never reported by agents.
   - Run outcomes are derived from the orchestrator state transitions and Git commits that follow a run, never from an agent's judgment.
   - Records are append-only and immutable. Reports are pure functions of stored rows, the price rows and the configuration, with an explicit --as-of instead of the clock and sorted output, so the same inputs give byte-identical output.
   - Rules are thresholds in configuration that produce findings with stable IDs. A model never computes a metric.
2. No metrics data in any repository. Nothing about metrics is committed: no rows, no price table, no credentials.
3. Opt-in. A metricsEnabled switch; when off, nothing is written or checked. A failed metrics write never blocks dispatch: it is logged and retried, so each run still ends with exactly one record.
4. Multiple repositories from the start (below).

Required content of the document
1. Run identity.
   - A run ID per agent start: <WI>-<stage>-r<round>-<n>-<unix-ms>, where <WI>-<stage>-r<round>-<n> is the attempt key that groups retries and the timestamp makes every attempt unique. A restarted or cancelled run never overwrites another run's record. The document may refine the format, keeping both properties.
   - Where the ID appears: prompt header, claim, events, and every metrics row.
2. Recorded facts and data model.
   - runs: run ID, attempt key, repository ID, machine ID, work item, stage, round, agent, model, agent-definition hash, configuration hash, sdlc version, start and end times, outcome (accepted, revise, flagged, blocked, cancelled, crashed, abandoned or as refined), and the state transition it was derived from.
   - token counts per run and model (input, output, cache read, cache write), from transcripts as sdlc-run-usage.mjs reads them; tool-call counts per tool name; gate runs with duration and result; dispatch events with queue entry, start and effective priority; prices per model with an effective date.
   - room for WI-0181's command-invocation records.
   - versioned views (cost, waste, flow, capacity) that reports, the steward and future dashboards read.
3. Persistence store evaluation.
   - Compare at least PostgreSQL, SQLite, DuckDB over JSONL or Parquet, a plain JSONL log, and Prometheus, with pros and cons against these factors: concurrent writers across agents, worktrees and repositories; determinism; manageable by an LLM through a CLI or SQL with readable text output; scope across repositories and optionally machines; expected volume; setup, migrations and backup; secrets handling; dashboard data-source support.
   - Recommend one, and say what would change the recommendation. PostgreSQL is already used on this machine (the tasks CLI); weigh that.
4. Multiple repositories.
   - One store per machine shared by every repository; every row keyed by the repository ID that repositoryIdentifier gives, the identity cross-repository dependsOn uses; work-item IDs never assumed unique across repositories.
   - Repositories pinned to different sdlc versions writing to one store: additive-only migrations, writers record their version, and what a writer does when the store schema is older or newer than it expects.
   - Machine-level settings (store kind, connection, credentials) separate from the per-repository switch; compare where the switch lives (an entry in ~/.sdlc/config.json, a committed setting under .sdlc/, or both) with pros and cons, and recommend one consistent with principle 2.
   - Cross-repository blocking time, from dispatch's resolution of dependsOn entries in other repositories.
   - Reports scoped per repository or across all; which steward sees what (a consumer steward its own repository, the sdlc steward all of them), and why.
5. Installer integration (scripts/install.mjs).
   - What an install does so a repository supports metrics: machine store settings, store migrations, registering the repository, and setting its switch, with --metrics and --no-metrics or as refined.
   - Idempotent like the binding step: a metrics entry in the installer's JSON report with a status (for example unchanged, configured, disabled, refused with a reason), never failing the other installer steps, never writing credentials or metrics data into the repository.
6. Runs that end without a recorded end: compare recording them when the dispatcher clears a stale claim, an idempotent reconciliation at launch, an on-demand command, and a combination, with pros and cons; recommend one.
7. Steward access (required).
   - How the steward reads metrics: read-only queries and the report command, scoped as in item 4.
   - Rule findings it consumes, with stable IDs; requests it files cite the finding IDs and the query.
   - Example questions it must be able to answer: cost and time per accepted outcome by stage and model; wasted runs; rounds to acceptance; cost before and after an agent-definition change (grouped by definition hash, with counts, medians and p90, no inference); queue wait by effective priority.
8. Reporting: an sdlc usage report command outline (scopes, groupings, --as-of, text and JSON output with a schema), as a proposal in the document.
9. Dashboards: not part of rev 1. State how the views and the report JSON support a later dashboard, reading the store directly or the JSON, and note text dashboards through the CLI.
10. Cost and optimization levers the data enables (model per stage, agent-definition size, wasted runs, prompt caching, advisor cost against rounds saved, gate time), each tied to the metric that measures it.
11. Implementation phases and open questions, written as prose in the document for WI-0181 to turn into work items.

Scope limits
- Documentation only: outside this work item's own records, it writes only under .docs/metrics/ (the design document and, if needed, its README.md index).
- No dependsOn on WI-0181. Do not change WI-0181's records.
- No code, schemas, configuration, installer, agent-definition or command changes.
- No work items or work-item requests, created, edited or re-prioritized, by any agent working on this work item.
- Do not design budgets enforced at run time or anything that stops an agent.
