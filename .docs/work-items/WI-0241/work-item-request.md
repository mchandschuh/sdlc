---
title: "Dispatcher: a planner that records a planning wait has not stopped on a failed precondition"
priority: low
---


## Observed need

Found while reviewing WI-0233 in repository /home/michael/src/github/sdlc (branch
WI-0233-dispatch-effective-priority at dbbd5179), review finding WI-0233-30000000_FIND-001.

WI-0233 lets a planner wait for unplanned dependencies instead of flagging the user: step 2 of
.claude/agents/sdlc-planner.md has it run `STATE wait-planning --work-item <ID> --on <ID> ...`, "report it,
and stop", and says "A later run may record a new wait when its analysis finds further unplanned
dependencies". The classification holds the item `blocked` and returns it to `plan` once the plans land,
"with no user action" (WI-0233 request item 2).

Rule 4 of the dispatch cycle in .claude/agents/sdlc-claude-entry.md says: "If an agent stops on a failed
precondition twice for the same work item and stage, do not start it a third time: flag the item". The rule
already says that an integrator waiting for the main-checkout lock "has not stopped on a failed
precondition", but it says nothing about a planner that recorded a planning wait. A planner that waits,
is started again once the plans land, and records a second wait (allowed by the planner definition) has
stopped twice for the same work item and stage `plan`. A dispatcher that reads each wait as a failed
precondition flags the item for the user, which is the manual flag WI-0233 set out to remove.

## Required behavior

- Rule 4 of the dispatch cycle in .claude/agents/sdlc-claude-entry.md states that a planner that reports a
  recorded planning wait (`wait-planning`) has not stopped on a failed precondition: the dispatcher does
  not count it, and the classification offers the item again once the plans it waits for land.
- A test in tests/agent-definitions.test.ts pins that sentence next to the existing integrator exception.

## Scope limits

- Only the dispatcher definition and its test; no change to the planner definition, the classification or
  the state script.
- The rule for every other failed precondition stays as it is.
