# Phase 04: cross-repository holds

## Milestone

A repository can stop starting new planning and implementation until a work item of another repository on the same
machine is complete, and resumes by itself within one watch interval of that work item's merge, without anyone
checking the other repository.

## Purpose

`.docs/inter-repository-notifications.md` (WI-0191) compares ways for a repository to learn that a work item in
another repository changed status, and recommends option A: dispatchers read other repositories' work-item records
on an interval through the `repositories` registry, together with a repository-wide hold. Its walkthrough is a
critical bugfix in a library (`lib`) that an application (`app`) must wait for. The reader exists for validation
(WI-0151) and, since WI-0152, for `work-item next` and dispatch, both complete on 2026-12-01. What the document's
plan still needs is the hold: F-1 to F-3, "one work item that depends on WI-0152", and F-4 and F-5, "a second one
that depends on the first". This phase is those two work items.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0401](0401-work-item-request.md) | Hold new planning and implementation of a repository until another repository's work item is complete | medium | WI-0152 (complete) | |
| [0402](0402-work-item-request.md) | The dispatcher places and releases repository-wide holds, and SKILL.md describes them | medium | 0401 | |

## Before filing

- WI-0178 (active), "Ability to mark work-item to prevent dispatching", adds a hold on one work item, with a state
  command that the 2026-11-30 process review calls `hold` (proposal P28). F-1 of the document names its own command
  `hold` too. The names must be reconciled with whatever WI-0178 merges; request 0401 says so.
- WI-0231 (planned), "Pause and resume dispatching of a stage with a state command", and WI-0254 (written), about the
  hold commands the dispatcher runs, touch the same part of the classification.
- WI-0185 (active) and WI-0186 (planned) fix the foreign reader in linked-worktree hooks and in partial clones; they are
  not prerequisites of the hold, but they affect the same reader.

## Sources

- `.docs/inter-repository-notifications.md`: "What the tooling does today" (facts 7 to 12), "Option A",
  "Recommendation", "The plan" (F-1 to F-5) and "Walkthrough: waiting for a critical bugfix".

## Not proposed

- Options B (the dependency repository pushes a wake-up) and C (watching the other repository's refs): the document
  keeps them for later, only if a delay of one watch interval ever proves too slow.
- Fetching from remotes: the document and WI-0151 and WI-0152 exclude network access.
