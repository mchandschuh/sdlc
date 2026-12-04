---
title: "STATE usage: report the runs of sdlc-stability-improver"
priority: low
authoredBy: sdlc-reviewer WI-0110
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository while reviewing WI-0110 (claude agent to track stability issues, branch
WI-0110-stability-improver-agent at fa43d10e, review round 4, lesser finding WI-0110-30000000_FIND-008).

WI-0110 adds a dispatched agent, `sdlc-stability-improver`. The dispatcher starts it like the steward:
`classifyRepository` in .claude/scripts/sdlc-dispatch-preview.mjs pushes a `start` entry with agent
`sdlc-stability-improver`, and .claude/agents/sdlc-claude-entry.md lists it in its `Agent(...)` tools.

`DISPATCHED_AGENTS` in .claude/scripts/sdlc-run-usage.mjs (master, line 19) lists the agents whose
transcripts `STATE usage` counts: planner, strategy reviewer, implementer, reviewer, scope-request reviewer,
integrator and steward. `runRecords` returns undefined for a subagent transcript whose `agentType` is not
in that list (line 128), so once WI-0110 is merged no `sdlc-stability-improver` run appears in the usage
report. WI-0110's implementation result records this as a limitation: the file was outside its ownedPaths.
No test pins `DISPATCHED_AGENTS` against the agents the dispatcher can start, so the gap went unnoticed.

This request depends on WI-0110 being merged to master, because the agent does not exist there before.

## Required behavior

- `STATE usage` reports the runs of `sdlc-stability-improver` like those of the other dispatched agents.
- A test fails when an agent that the dispatcher can start (the `Agent(...)` list of
  sdlc-claude-entry.md, or the agents of the dispatch classification) is missing from the agents the
  usage report counts, so the next dispatched agent cannot be left out the same way.

## Scope limits

- Do not change what the usage report computes for the agents it already counts.
- Do not change the stability improver, its cadence, or its guard role.
