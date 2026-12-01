# Phase 07: deterministic workflow commands

## Milestone

The fixed steps that agents repeat by hand are sdlc commands: running and recording the gates is one call, a stage's
context is one JSON document, landing an accepted context branch is one command, and the dispatcher is a Node process
that classifies, claims, starts and releases without a model.

## Purpose

`.docs/llm-modularization.md` (WI-0113) reviews the workflow from intake to merge and proposes components that move
work off Claude agents, for lower token use, more determinism and fewer tool calls. Its suggested order (section 5)
puts the deterministic components first, "because they need no harness integration: C10, C15, C3, then C8 and C9".
This phase is that first step, apart from C15 (see "Not proposed"). The inference components follow in phase 10.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0701](0701-work-item-request.md) | Run every gate of a work item and record the results with one command | medium | Nothing. | |
| [0702](0702-work-item-request.md) | Gather a stage's context for an agent as one JSON document | medium | Nothing. | |
| [0703](0703-work-item-request.md) | Land an accepted context branch with one command | medium | 0701; WI-0202 | |
| [0704](0704-work-item-request.md) | A deterministic dispatcher process in place of the dispatcher agent | medium | WI-0119; phase 02 | |

## Before filing

- WI-0202 (planned), "Land an accepted plan with one command instead of a multi-step integrator run", is C8 for
  planning branches; request 0703 is C8 for context branches and reuses it.
- WI-0119 (planned), "Switch sdlc-claude-entry to sdlc work-item dispatch and retire the interim script", gives the
  classification one home, which the document names as the step before C9.
- WI-0239 (planned), "Design agent metrics", against C15.
- The guard's comment that its merge rules are temporary until agents merge through a deterministic command (the
  document's P11) bears on request 0703.

## Sources

- `.docs/llm-modularization.md`: section 1 (P2, P6, P8, P10, P11), section 3, section 4 (C3, C8, C9, C10) and
  section 5.

## Not proposed

- C15, `STATE metrics`: WI-0239 (planned) designs deterministic agent metrics, which covers the counts C15 names.
  File C15 only if that design leaves them out.
- C14, a duplicate finder: `sdlc work-item list --search` exists today; a ranking call belongs with the inference
  components and is not proposed.
- Inference components (C1, C2, C4 to C7, C11 to C13): phase 10.
