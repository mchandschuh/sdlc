# Phase 08: usage statistics for the sdlc CLI

## Milestone

In a clone where the user switched them on, every run of the sdlc CLI appends one local record of the command, the
options used, the outcome and the agent and stage that ran it, without recording free-text values; and one command
reports the counts over a time window, for one repository or all registered ones.

## Purpose

`.docs/usage-statistics.md` (WI-0181) researched a configurable toggle for usage statistics, so that later decisions
in this repository can rest on which commands, options, stages and agents are used. It recommends option 1, a
`sdlc.usageStatistics` setting in each clone's local Git configuration, off unless set to `true`, with an installer
option that sets it, and gives a seven-step implementation plan. This phase proposes that plan in four work items:
steps 1 and 2, steps 3 and 4, step 5, and step 6, each with its part of step 7 (documentation).

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0801](0801-work-item-request.md) | A usage record schema and a marker for option values that may be recorded | low | WI-0239 decided | |
| [0802](0802-work-item-request.md) | Record each sdlc CLI invocation and its caller when usage statistics are switched on | low | 0801 | |
| [0803](0803-work-item-request.md) | An installer option that switches usage statistics on or off for a clone | low | 0802 | |
| [0804](0804-work-item-request.md) | Report usage statistics with sdlc usage report | low | 0802 | |

## Before filing

- WI-0239 (planned), "Design agent metrics: deterministic, multi-repository usage, cost and outcome tracking": the
  document defines the record independently of where it is kept so that WI-0239's store can import it, and leaves
  the move into that store to WI-0239's outcome.
- The request draft `WI-0181-reviewer-usage-statistics-after-wi-0239.md`, "Usage statistics: revise the WI-0181 plan
  after WI-0239 and account for every CLI caller", waits for approval on 2026-12-01. If it is approved, the revised
  plan replaces this phase's requests where they differ; file this phase only after deciding on that draft.
- The document's open questions (the steward and the dispatcher as callers, retention, the guard's `agent_type`) are
  decided in the work items, not here.

## Sources

- `.docs/usage-statistics.md`: "Summary", "The planned statistics", "Reading the statistics", "Toggle options",
  "Recommendation", "Implementation plan" and "Open questions".

## Not proposed

- Toggle options 2 to 4 as the main toggle: the document recommends option 1, with option 4 reduced to the
  `SDLC_USAGE_STATISTICS=0` off switch, which request 0802 includes.
