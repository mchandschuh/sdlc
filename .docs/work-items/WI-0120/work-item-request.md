# Describe front-matter titles in the work-item summary response schema

## Observed need

Found in the WI-0072 review (round 1, finding WI-0072-30000000_FIND-002). WI-0072 lets a
work-item-request.md carry its title in YAML front matter (`title:`), and `work-item summary` now reads the
title from there. The response schema
schemas/sdlc-cli-work-item-summary/v1/sdlc-cli-work-item-summary.schema.json still describes `title` as
"the work-item.json title, or the level-one heading of work-item-request.md without the marker". WI-0072 could
not change it: the summary response schema is a forbidden write of its non-goal priority-ordering-and-output.
The WI-0072 implementation result records the same gap as a limitation.

## Required behavior

The `title` description of the work-item summary response schema names both sources a request document can
give: the `title` of its front matter, or its level-one heading without the marker. Only the description
changes; the schema's shape, `$id`, and the command's output stay the same, and schema-validate passes.
