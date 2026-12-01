---
title: A drain mode for planned relaunches of the dispatcher
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agent-resumability.md` (WI-0116), approach E and section 4: all nine observed kills came from relaunches,
and the document proposes "a drain mode, in which the dispatcher stops starting agents and the launcher waits for
running ones before a planned relaunch". WI-0099 (complete) removed the need to relaunch for a configuration change,
which caused the relaunches observed then; relaunches for other reasons (an sdlc update, a changed dispatcher
definition, the end of a working session) still end every running agent.

## Required behavior

- The user can ask a running dispatcher session to drain: it starts no new agent, keeps recording the completions of
  the running ones, and reports how many still run.
- When no agent of the session runs any more, the session reports that it is drained, so that the user, or
  `scripts/launch.mjs` when it was asked to relaunch, can end it without cutting off an agent.
- A drain can be cancelled, after which dispatching continues as before.

## Scope limits

- Unplanned kills are out of scope (the other requests of phase 03 address them).
- Do not change claims, caps or the classification beyond holding back `start` entries while draining.

## Depends on

Nothing. Check WI-0231 (planned), "Pause and resume dispatching of a stage with a state command", first: a pause of
every stage may already give the drain's first half.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0306, phase 03 "interruption-safe agents".
Reviewed document: `.docs/agent-resumability.md`, sections 1.8, 3 (approach E) and 4.
