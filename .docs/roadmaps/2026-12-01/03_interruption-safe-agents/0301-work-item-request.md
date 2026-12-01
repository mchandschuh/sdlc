---
title: Keep a user's send-back of a plan until the planner's replacement commit exists
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agent-resumability.md` (WI-0116), observation O2, "An interrupted user send-back can be lost": a user
send-back sets the planning status `revise-requested`, and the planner's first step in `plan-revise` sets it to
`drafting`. If the planner is killed before its replacement commit, the classification no longer sees
`revise-requested`; with an accepted latest round that still names the planning commit, the work item goes to
`plan-integrate` with the unrevised plan. Approach B of the document closes it: "keep `revise-requested` until the
replacement commit".

## Required behavior

- A user send-back of an accepted plan keeps sending the work item to `plan-revise` until a planning commit newer
  than the send-back exists on the planning branch, whatever the planner wrote into the planning state in between.
- A planner killed after its first step and before its replacement commit leaves the work item in `plan-revise`,
  with the user's reason still in the next planner's prompt.
- Once the replacement commit exists, the work item goes to strategy review as today.

## Scope limits

- Do not change how a send-back is recorded by the user, or the strategy-review rounds and their limits.
- Do not change planning-state values that other stages read, beyond what keeping the send-back needs.

## Depends on

Nothing. Confirm O2 against the current planner definition and classification first: it describes the code at
WI-0116's start commit `fdaf69e`.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0301, phase 03 "interruption-safe agents".
Reviewed document: `.docs/agent-resumability.md`, sections 1.6 (`plan-revise` row), 1.9 (O2) and 3 (approach B).
