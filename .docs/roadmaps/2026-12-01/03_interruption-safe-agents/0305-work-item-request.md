---
title: Mark an interrupted run in the next agent's prompt and give every claimable agent a resume rule
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agent-resumability.md` (WI-0116), section 1.5: the agent started after a stale claim is released gets the
same prompt a first dispatch in that state gets, with no marker that a run was interrupted. Section 1.6: of the
definitions, only the implementer's Resume section and the scope-request reviewer's approval check tell the next
agent what to do with an earlier instance's uncommitted files, staged files, a rebase or merge in progress, or
scratch files. Approach B of the document, its recommended second step, gives every claimable definition what the
implementer's Resume section has, records the interruption, and has agents write a short progress note.

## Required behavior

As approach B of `.docs/agent-resumability.md` describes:

- Releasing a stale claim records `interrupted: {agent, stage, at}` in the work item's orchestrator state, and the
  dispatch classification adds an `Interrupted:` line to the prompt of the next agent started for the work item.
- Every claimable definition (planner, strategy reviewer, reviewer, integrator, steward, and the implementer's Rework
  section) gains what the implementer's Resume section has: inspect `git status`, staged files, a rebase or merge in
  progress, scratch files from an earlier instance of the same role, and side effects already made (a start commit,
  filed requests, item-state keys).
- Agents write a short progress note, `<role>-progress.md` in their scratch directory, at each milestone.
- `tests/agent-definitions.test.ts` is updated where it pins definition text.

This request adds, beyond approach B:

- The `interrupted` record is cleared once the next agent has been started.
- The rule also names the outcome event of request 0304 and request drafts already written, and says never to repeat
  a side effect without checking whether it already happened (the document proposes that rule for resumed
  conversations, P-R5 in section 2.4).

## Scope limits

- Do not resume conversations or read transcripts (approaches C and D of the document).
- Do not change the stages the classification chooses.

## Depends on

Request 0304 of roadmap 2026-12-01 (each agent logs its own outcome event).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0305, phase 03 "interruption-safe agents".
Reviewed document: `.docs/agent-resumability.md`, sections 1.5, 1.6, 3 (approach B) and 4.
