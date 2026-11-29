---
title: Add the human-question schema and the sdlc question list and show commands
priority: medium
---

## Observed need

Repository: sdlc. Observed while planning WI-0200 ("Script to poll human-questions for human operator to
monitor"), whose request says: "This work item depends on the human-questions feature being complete. If this
work item additionally requires additional sdlc cli commands, we can create those work items as well and make
this work item dependent on the sdlc cli commands it requires".

The script of WI-0200 shows the open questions of the human-questions inbox in priority order and lets the
user answer them. It needs a command that lists the open questions and one that shows one question. Neither
exists, and no work item is filed for them:

- WI-0123 designs the inbox in `.docs/human-questions-design.md` (on branch WI-0123-human-questions-design,
  review accepted at 96192df7, not yet merged). It plans only; its non-goals forbid filing the work items it
  proposes.
- The design's "Proposed implementation work items", item 1, "Human-question schema and read commands", is
  this request. It needs no other proposed item first.
- `sdlc work-item list --json` on master (de205c32) has no work item for the inbox schema or for
  `sdlc question list` or `show`. WI-0173 (planned) is the design's item 4, the dispatch classification.

## Required behavior

Implement item 1 of `.docs/human-questions-design.md` as the design defines it:

- the schema `https://schemas.handschuh.dev/sdlc/human-question/v1`
  (`schemas/human-question/v1/human-question.schema.json`) for one entry `.docs/human-questions/HQ-####.json`,
  with the fields, the `origin`, `answer`, `resolution` and `withdrawal` objects and the states of the
  design's "The inbox" section;
- a reader that loads every `.docs/human-questions/HQ-*.json` from the primary branch's committed tree, never
  from a working tree, so it reads the same inbox from the main checkout and from every linked worktree, and
  validates each entry;
- `sdlc question list [--state open|answered|resolved|withdrawn|all] [--work-item <ID>] [--json]` and
  `sdlc question show --question <HQ-####> [--json]`, with the order, the human output, the exit statuses and
  the response schemas `cli-question-list/v1` and `cli-question-show/v1` of the design's "Commands" section;
- help metadata, golden help files and characterization rows for both commands, and SKILL.md documenting the
  inbox and the two commands.

## Scope limits

- Read-only: no command that writes an entry (`ask`, `answer`, `resolve`, `withdraw` are the design's item 2,
  filed separately), no agent guard rule, no change to the dispatch classification, the dispatcher or any
  agent definition.
- Depends on WI-0123: plan it after the design document is on master, and follow the design; a deviation from
  it is a decision recorded in the plan.
