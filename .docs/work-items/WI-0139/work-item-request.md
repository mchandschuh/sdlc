---
title: Describe the priority order in the work-item next help text
priority: low
---

## Observed need

WI-0073 (review WI-0073-30000000, round 1, finding WI-0073-30000000_FIND-001) changed `sdlc work-item next` to
select the ready work item with the highest priority (`urgent`, `high`, `medium`, `low`, `nit`; `medium` when
none is stated), with discovery order breaking ties. It updated SKILL.md and the cli-work-item-next/v2 schema
descriptions, the texts its requirement WI-0073_REQ_004 names. The command's own help text was not among them and
was outside the work item's ownedPaths, so it still describes the old order:

- On master and on the WI-0073 branch, src/cli/commands/work-item/next.command.ts has
  `describe: 'Select the first non-complete work item whose dependsOn work items are all complete'`, shown by
  `sdlc work-item --help` and `sdlc work-item next --help`.
- On the WI-0060 branch (help-system standardization), the same command's help summary reads
  `'Select the first discovered non-complete work item whose dependsOn work items are all complete.'`.

Both texts say the first (discovered) ready work item is selected, which is wrong once WI-0073 is merged: a
later-discovered `high` work item is selected ahead of an earlier `medium` one.

## Required behavior

The help text of `sdlc work-item next` states that the command selects, among the non-complete work items whose
`dependsOn` work items are all `complete`, the one with the highest priority, discovery order breaking ties, in
the wording SKILL.md uses for the command. Change only the help text and any test that pins it; the command's
behavior and output are unchanged. Start after WI-0073 and WI-0060 are merged, so the text is written once in
the help format that is current then.
