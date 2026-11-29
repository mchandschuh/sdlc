---
title: Let an implementer request amendments to its own acceptance criteria and test cases
priority: medium
---

## Observed need

Repository: sdlc. Found while planning WI-0212 ("Improve scope-request"), whose request asks to identify the
other causes of scope requests and to split work that does not fit into new work items.

A scope request (`STATE scope-request`) can only add paths to a task's ownedPaths. WI-0212 lets it add paths
under a non-goal's forbiddenFileWrites too. Several implementers were blocked by something no path can fix:
plan text that a sound change cannot satisfy. Each case went to the user as a needs-user flag:

- WI-0135 (flag of 2026-11-29T20:32:49Z, commit 145d0dc1 on WI-0135-abandon-work-item): besides the forbidden
  help fixtures, the implementer asked to "(c) reword REQ_007_AC_001 and TC-GATES to allow these WI-0060
  fixture additions", because the criterion allows existing test assertions to change only in the two pinned
  command-module lists.
- WI-0044 (flag of 2026-11-28T17:19:43Z): "TC-QUALITY-GATES is executionMode executable and minimum-required,
  but it is a gate run plus a live-record smoke run, so no honest marked test exists and the pre-commit hook
  will block 'implemented'; may it be reclassified to operational?"
- WI-0140 (scope-resolve of its request for tests/install-binding.test.ts): the reviewer noted that the file
  list of acceptance criterion REQ_004_AC_001 "predates WI-0169 landing".

The implementer definition forbids deleting, renaming or weakening a test case, and only the planner changes
work-item.json requirements, so such an item waits for the user even when the needed amendment is narrow and
plainly right.

## Required behavior

- An implementer that cannot finish because an acceptance criterion or a test case of its own work item
  states something the work cannot meet (a file list that predates a later merge, an execution mode that no
  marked test can honor, a criterion that excludes a change an approved scope request needs) can ask for that
  amendment through the orchestrator, as it asks for paths with a scope request, naming the criterion or test
  case, the wording it proposes, and why.
- An independent agent reviews the requested amendment and either applies exactly that change on the context
  branch, with the reason recorded in a commit, or sends the work item to the user with a question.
- The agent definitions and SKILL.md describe when to ask for an amendment instead of a scope request or a
  needs-user flag.

## Scope limits

- Plan it after the plan of WI-0212 reaches master; it changes the same scope-request files.
- Do not change how WI-0212 lets a scope request add paths under forbiddenFileWrites.
- An amendment never removes a requirement or acceptance criterion taken from the request, and never adds
  work the request does not ask for.
