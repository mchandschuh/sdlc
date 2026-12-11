---
title: State the schema-change process in the planner, strategy reviewer and reviewer definitions and SKILL.md
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/schema-change-process.md` (WI-0189) recommends a process for a work item that changes a file under
`schemas/`: planning names every schema file changed and whether the change loosens, tightens or adds a version, with
a test case per changed schema rule; a tightening, or a change that needs new validator code, is split (records or
code first, schema second); the schema change and its tests are committed before any record that depends on them;
the reviewer reviews the schema diff and checks the tree-schemas notice and the compatibility report; and branches cut
before the merge are rebased before they rely on the new schema. Its follow-up F4 asks that the planner, strategy
reviewer and reviewer definitions, and SKILL.md section 7, state these steps.

## Required behavior

- The planner definition: for a work item that changes a file under `schemas/`, the scope names each schema file and
  the kind of change, the strategy has a test case per changed schema rule in that schema's own test file, and a
  tightening or a change needing new validator code is split as the document's S1 describes.
- The strategy reviewer definition checks those points.
- The reviewer definition: review the schema diff as part of the change, and read the compatibility report of
  request 0501 for records that pass only because of the branch's schema.
- SKILL.md section 7 states the process once, without repeating what it already says about the tree-schemas notice.
- `tests/agent-definitions.test.ts` is updated where it pins definition text.

## Scope limits

- Definitions and SKILL.md only; no change to the hook, the gates or the schemas.
- No agent uses `--no-verify`, a redirected hooks path or `SDLC_CONFIG` to get a record past the hook; the
  definitions say so where they describe the process.

## Depends on

Request 0501 of roadmap 2026-12-01 (the compatibility report), which the reviewer step names.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0502, phase 05 "a reviewed process for schema changes".
Reviewed document: `.docs/schema-change-process.md` ("S1", "Recommended process", F4).
