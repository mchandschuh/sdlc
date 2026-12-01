# Phase 03: interruption-safe agents

## Milestone

A killed agent or dispatcher session loses no work and skips no check: a fresh agent knows that it continues an
interrupted run and finds what that run left, a user send-back survives a killed planner, an interrupted integration
keeps its re-review, a half-edited agent definition never goes live, every agent's outcome reaches the event log, and
a planned relaunch waits for running agents.

## Purpose

`.docs/agent-resumability.md` (WI-0116) studied what a kill ends and what the next agent picks up. It found the
measured loss small (9 of 637 runs, 0.6 % of output tokens) but the costly effects to be process gaps, observations
O1 to O7, and recommended, in this order (section 4): first approach E (fewer and shorter interruptions: WI-0111,
WI-0124 and WI-0099, plus a drain mode for planned relaunches); then approach B, a complete resume contract that
closes O2 to O5 and O7; and rehydrating conversations (approach C) only later, as an opt-in, after an experiment.

On 2026-12-01 WI-0111 (O1), WI-0124 (releasing an ended session's claims at launch), WI-0099 (configuration without
a relaunch) and WI-0130 (O3, an uncommitted strategy-review record) are complete. This phase proposes the rest of B
and E: one request per remaining observation, the resume contract that tells every agent it continues an interrupted
run, and the drain mode.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0301](0301-work-item-request.md) | Keep a user's send-back of a plan until the planner's replacement commit exists | medium | Nothing. | |
| [0302](0302-work-item-request.md) | Record the integrator's pre-rebase base so an interrupted integration keeps its re-review | medium | Nothing. | |
| [0303](0303-work-item-request.md) | Commit the steward's definition edits whole, so a killed steward never leaves a half-edited definition live | medium | Nothing. | |
| [0304](0304-work-item-request.md) | Each agent logs its own outcome event before it ends | medium | Nothing. | |
| [0305](0305-work-item-request.md) | Mark an interrupted run in the next agent's prompt and give every claimable agent a resume rule | medium | 0304 | |
| [0306](0306-work-item-request.md) | A drain mode for planned relaunches of the dispatcher | low | Nothing. | |

## Before filing

- The observations describe the code at WI-0116's start commit `fdaf69e`. WI-0122 (complete) changed when the
  integrator records a re-review (only after a rebase that stopped on a conflict), which bears on request 0302; WI-0232
  (complete) added request drafts, which bear on the report loss that 0304 addresses. Confirm each observation against
  the current code before filing its request.
- WI-0193 (planned), "Agent scratch file names collide between rounds of the same role", concerns scratch files that
  request 0305 tells the next agent to read.
- Proposal P12 of the process reviews (the steward cannot edit its own definition while it runs) is related to
  request 0303 but asks for a different rule.

## Sources

- `.docs/agent-resumability.md`: sections 1.6 to 1.9 (observations O1 to O7), 3 (approaches B and E) and 4
  (recommendation).

## Not proposed

- Approach C, rehydrating the interrupted conversation: the document recommends it only later, as an opt-in path for
  long runs, after an experiment in a disposable repository verifies its unverified points (section 2.5), the guard
  hook first. That experiment is the first step whenever the user wants C.
- Approach D, a digest of the interrupted transcript: the document recommends against it for now.
- O1, O3 and O6: covered by WI-0111, WI-0130 and WI-0124 (complete).
