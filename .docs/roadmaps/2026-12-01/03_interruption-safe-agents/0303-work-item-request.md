---
title: Commit the steward's definition edits whole, so a killed steward never leaves a half-edited definition live
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agent-resumability.md` (WI-0116), observation O5, "A half-edited definition goes live": a steward killed
mid-edit leaves a partial agent definition in the sdlc checkout, and every agent that starts reads it through the
`~/.claude/agents` link. Approach B of the document closes it: "the steward edits definitions in a worktree and
commits them whole". The process reviews report a related cost: the steward's uncommitted process-review record in the
main checkout stopped the integrator three times (`.docs/process-reviews/2026-11-29.md`: two runs in the third
review, issue 9, and one in the fourteenth review, issue 5, which calls it the third occurrence).

## Required behavior

- The steward never writes a partial agent definition, guard, script or process-review record into the main
  checkout: it prepares each change outside the main checkout and brings it into the main checkout only together
  with its commit, holding the main-checkout lock for that step.
- A steward killed at any point leaves every file of the main checkout either as it was or as committed.
- The steward's definition states the rule.

## Scope limits

- Do not change what the steward may edit, or when it may edit a definition (proposal P12 of the process reviews is
  the user's).
- Do not change the other agents' definitions.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0303, phase 03 "interruption-safe agents".
Reviewed documents: `.docs/agent-resumability.md`, sections 1.6 (`steward` row), 1.9 (O5) and 3 (approach B);
`.docs/process-reviews/2026-11-29.md` (the steward's uncommitted record stopping the integrator).
