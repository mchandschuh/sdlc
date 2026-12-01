---
title: "PERF: INTEGRATOR: split tests and fixtures by work item to avoid rebase conflicts, and have strategy review encourage it"
priority: urgent
authoredBy: sdlc-claude-entry WI-0262
fromRepository: sdlc
---


## Observed need

In the sdlc repository on 2026-12-01 most conflicting rebases were in the same few files: `tests/agent-definitions.test.ts`,
`tests/claude-entry-dispatch.test.ts`, `tests/support/cli-command-fixture.ts`, `.claude/scripts/sdlc-dispatch-preview.mjs`
and `.claude/scripts/sdlc-orchestrator-state.mjs`. Many conflicts were two work items each appending a block at the end
of the same file. Each conflict costs a rebase, a re-review and a second trip through the integrator.

WI-0203 gives definition and guard tests one file per work item (`tests/agent-definitions/<ID>.test.ts`) and tells
planners to do so. It leaves `tests/claude-entry-dispatch.test.ts` and `tests/support/cli-command-fixture.ts` as
they are.

## Required behavior

- Tests are split by work item: each work item adds its own test file, and an existing shared test file changes
  only when the work item changes behaviour that file already pins.
- Extend the WI-0203 layout to `tests/claude-entry-dispatch.test.ts`, and replace the single shared fixture list in
  `tests/support/cli-command-fixture.ts` with a registry in which each command or work item contributes its own
  fixture file, so adding a command row no longer edits a shared file.
- The strategy reviewer gets a checklist item: a plan that adds tests to a hot shared file, when a new file would
  do, gets an advisory finding. The planner and implementer definitions and SKILL.md say the same.
- Existing tests, markers and titles stay as they are; moving them is not part of this request.

## Scope limits

- Do not change what any test asserts. Moves must keep each marker above its test and keep `work-item trace` free of gaps.
- Splitting the two large scripts is a separate matter (WI-0119 moves the dispatch classification into a CLI command).
- Build on WI-0203 rather than duplicate it; plan after it lands.
