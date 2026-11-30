---
title: Research and document options for running sdlc agents and their gates remotely to relieve the local machine
priority: high
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) during the dispatcher session of
2026-11-30. All agents, their worktrees and every gate (`yarn typecheck`, `yarn build`, `yarn test`) run on
one local WSL2 machine: 18 CPUs, 23 GB of memory.

- Claude Code allows 20 concurrent subagents per session. The dispatcher filled all 20 for most of the
  session, with up to 5 start entries waiting for a free slot.
- Load average reached 80 (19:03 UTC) and stayed between 38 and 60. Memory use was 14 GB of 23 GB with
  8 GB available.
- `gateConcurrency` is 2, but the steward's suite run is not counted (request
  WI-0233-steward-gate-run-without-work-item), and STATE primary-gates is not counted either (WI-0228).
  WI-0166's integration gate failed one test at 19:06 while it overlapped another full-suite run. It passed
  when rerun at a lower load.
- Load-related test timeouts already produced WI-0104 (complete) and WI-0106 (active).
- The integrator is single-slot. A slow, loaded gate run holds it for long: WI-0166 held it for more than an
  hour while 14 work items and 16 plans waited to merge.

The user wants the options for running agent execution, test execution or both remotely researched and
documented. The options should stay cheap and keep throughput high. The user decides what to do after
reading the documentation.

## Required behavior

This work item produces documentation only. It delivers a design document in the repository, for example
`.docs/infrastructure/remote-agent-execution.md`, that:

- Measures the local baseline from data the repository already has. That means the orchestrator event log
  (`gate-start`/`gate-end` durations, agent-finished events) and the run-usage tooling, plus the CPU and
  memory cost of one full `yarn test` run and of one agent session. It states which resource limits
  throughput today: CPU, memory, the subagent cap, the integrator slot, or model rate limits. Each claim
  cites its evidence.
- Researches and compares at least these options against one set of criteria:
  - only the gate runs (typecheck, build, test) move to a remote runner, and agents stay local;
  - whole agents run remotely, for example Claude Code remote or cloud agents, or agents in containers on
    a cloud VM;
  - a single larger cloud VM or dev box that runs the whole dispatcher session;
  - CI-hosted runners, for example GitHub Actions, for gates or for whole work items;
  - staying local with tuning: lower caps, `gateConcurrency`, test sharding, and memory limits per agent.
- Uses these criteria: cost per completed work item and per month at today's throughput; throughput and
  latency; setup and maintenance effort; how each option keeps the sdlc invariants (one integrator, the
  main-checkout lock, the guard, worktree isolation, no push without the user's approval, credentials kept
  off agents); how it fits the orchestrator's claims, locks and dispatch preview; and failure modes.
- Ends with a summary of the options and their trade-offs. It may state a preferred option with a rough
  cost estimate, as input to the user's decision.
- The implementer's final report, and the review's, remind the user to review the options in the document
  and decide which option, if any, to pursue. They name the document's path.

## Scope limits

- Documentation only: no code, configuration, infrastructure, account or credential changes. No cloud
  resources are created and no paid service is used.
- No further work items and no request drafts are created at any stage, by any agent working on this item.
  Follow-up work is described in prose only; the user decides on it after reviewing the options.
- No push and no tag.
- Pricing comes from public price pages. The document cites each one with the date it was read.
- Does not replace WI-0106, WI-0228 or the steward gate-run request; it may reference them.
