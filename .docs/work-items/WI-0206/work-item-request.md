---
title: Add the sdlc question ask, answer, resolve and withdraw commands
priority: medium
---

## Observed need

Repository: sdlc. Observed while planning WI-0200 ("Script to poll human-questions for human operator to
monitor"), whose request says: "This work item depends on the human-questions feature being complete. If this
work item additionally requires additional sdlc cli commands, we can create those work items as well and make
this work item dependent on the sdlc cli commands it requires".

The script of WI-0200 lets the user answer a question of the human-questions inbox, and its tests need
questions to answer. It needs the command that records an answer, and the one that puts a question into the
inbox. Neither exists, and no work item is filed for them:

- WI-0123 designs the inbox in `.docs/human-questions-design.md` (on branch WI-0123-human-questions-design,
  review accepted at 96192df7, not yet merged). It plans only; its non-goals forbid filing the work items it
  proposes.
- The design's "Proposed implementation work items", item 2, "Inbox write commands", is this request. It
  needs item 1 (the human-question schema and `sdlc question list` and `show`), filed as WI-0205.
- `sdlc work-item list --json` on master (de205c32) has no work item for `sdlc question ask`, `answer`,
  `resolve` or `withdraw`.

## Required behavior

Implement item 2 of `.docs/human-questions-design.md` as the design defines it:

- `sdlc question ask`, `sdlc question answer`, `sdlc question resolve` and `sdlc question withdraw`, with the
  options, the id allocation, the state transitions, the key rule, the closed list of action kinds, what each
  records in the entry, the commit subjects, the output and the response schemas (`cli-question-ask/v1`,
  `cli-question-answer/v1`, `cli-question-resolve/v1`, `cli-question-withdraw/v1`) of the design's "Commands"
  section;
- the commit path of the design's "Where the entries live": the `work-item new` commit path (isolated index,
  compare-and-swap on the primary-branch tip, retry on a moved tip, nothing changed on failure), run in the
  main checkout whatever directory the command is started from, under the orchestrator's `main-checkout`
  lock, exiting 2 with one line naming the holder when the lock is held;
- help metadata, golden help files and characterization rows for the four commands, and SKILL.md documenting
  them.

## Scope limits

- No agent guard rule (the design's item 3), no change to the dispatch classification, the dispatch watcher,
  the dispatcher or any agent definition (items 4 to 10).
- Depends on WI-0123 and WI-0205 (the design's item 1); plan it after both are planned, and follow
  the design; a deviation from it is a decision recorded in the plan.
