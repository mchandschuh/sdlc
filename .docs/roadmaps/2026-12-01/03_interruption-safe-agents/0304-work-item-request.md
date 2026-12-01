---
title: Each agent logs its own outcome event before it ends
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agent-resumability.md` (WI-0116), observation O7, "A kill also loses the reports of agents that already
finished": completions the dispatcher has not processed when it is killed leave no `agent-finished` event, and their
claims turn stale with the others. Section 1.8 counts ten such runs in one session (the kill of 00:31:41Z on
2026-11-29): they had ended and are marked finished in their transcripts, but no `release` or `agent-finished` event
was logged for them. A report is not a committed record, so nothing recovers it. Approach B of the document closes it:
"each agent logs its own outcome event (`sdlc-orchestrator-state.mjs event --type agent-report`) before it ends, so a
report survives a dispatcher that never processed the completion."

## Required behavior

- Every claimable agent definition (planner, strategy reviewer, implementer, reviewer, scope-request reviewer,
  integrator, steward) ends its run by logging one outcome event through the state script, with the work item, the
  stage, the round when there is one, the agent, and a short outcome (what it committed or recorded, and where it
  stopped).
- The event is logged before the agent's final report, so it exists even when the dispatcher never processes the
  completion.
- The state script accepts this event type and records it in the event log like the other events.

## Scope limits

- Do not change how the dispatcher releases claims or logs `agent-finished`.
- The event holds a short outcome, not the full report, and no content of transcripts.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0304, phase 03 "interruption-safe agents".
Reviewed document: `.docs/agent-resumability.md`, sections 1.7, 1.8, 1.9 (O7) and 3 (approach B).
