---
title: List the test-case markers in given paths with their test cases, work items, statuses and acceptance criteria
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/planning-context-methodology.md`, fact 7: no command goes from code to work items. `work-item trace` goes
from a work item to its markers, and `ref resolve` from a test-case id to its definition, but no command lists the
markers in a given file, or the work items whose markers a test file holds. The document's search S-2 (tests to
markers to test cases to work items) can be done today only with `git grep`, `ref resolve` and `work-item trace` per
work item, reading the rows of a trace that often exits 1 for older work items. Its adoption item N-2 asks for "a
read-only command that, for a list of paths, lists the markers in them with their test cases, strategy tasks, work
items, statuses and acceptance criteria (S-2 in one call), reusing `scanMarkers` and the trace join of
`buildWorkItemTrace`".

## Required behavior

- A read-only CLI command takes one or more repository-relative paths and reads the committed tree of the primary
  branch (or a given commit).
- For every marker in those paths it prints the test-case id and `path:line`, the strategy task and work item derived
  from the id, the work item's status, and from the test case's definition its title, `procedure.executionMode`,
  `requirementLevel` and whether it is in `minimumRequiredTestCaseRefs`, and the acceptance criteria the trace join
  connects to it.
- It lists the tests in those paths that carry no marker (search S-3), as far as the marker rules allow it to find
  them.
- A test-case id that names no defined test case is reported as a finding, not a failure of the whole command.
- Human and `--json` output; the command follows the command help standard and is listed in SKILL.md.

## Scope limits

- Read-only; no record is written.
- Do not change the marker rules, `work-item trace` or the pre-commit trace check.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0601, phase 06 "planning that sees what a change affects".
Reviewed document: `.docs/planning-context-methodology.md` (facts 1 to 8, searches S-2 and S-3, N-2).
