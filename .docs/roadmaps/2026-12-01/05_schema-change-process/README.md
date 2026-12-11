# Phase 05: a reviewed process for schema changes

## Milestone

A work item that changes a file under `schemas/` follows a stated process, and a deterministic report shows the
records that pass only under the branch's schemas and the records on the primary branch that the branch's schemas
would reject, so the one safeguard the tree-schemas mechanism weakens is checked by a command, not only by reading.

## Purpose

`.docs/schema-change-process.md` (WI-0189) found that a work item changing a record schema could not commit its own
records (issues I1, I2 and I6, observed on WI-0109) and recommended a process with S2 as its mechanism: validate with
the schemas of the tree being committed (WI-0187 for the hook, WI-0197 for the agent gates; both complete on
2026-12-01). S2 weakens one safeguard: the hook no longer proves that a record conforms to the primary branch's
schemas, only that a tree's records and schemas agree, so a branch can loosen a schema and commit a record that
violates the old one. The document's follow-ups F3 and F4 turn that into "a reviewed diff plus a deterministic
report". This phase is those two follow-ups.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0501](0501-work-item-request.md) | Report the records a schema change accepts only under the branch's schemas, or rejects on the primary branch | medium | WI-0187, WI-0197 (complete) | |
| [0502](0502-work-item-request.md) | State the schema-change process in the planner, strategy reviewer and reviewer definitions and SKILL.md | low | 0501 | |

## Before filing

- WI-0187 and WI-0197 are complete; SKILL.md section 7 already describes the tree-schemas notice and states that no
  hook or merge-time check inspects a schema change. Request 0502 must not repeat what section 7 says.
- The request draft `WI-0242-reviewer-tests-ignore-caller-sdlc-config.md` (waiting for approval on 2026-12-01) is
  about the test suite and a caller's `SDLC_CONFIG`, not about the hook; it is not F6.

## Sources

- `.docs/schema-change-process.md`: "Issues for a work item that changes a schema", "S2", "Recommended process" and
  "Follow-up changes to adopt it" (F1 to F6).

## Not proposed

- F1 and F2: WI-0187 and WI-0197 (complete).
- F5, validating the staged blobs instead of the working-tree files: the document marks it optional.
- F6, whether the hook's CLI inherits a caller's `SDLC_CONFIG` and `SDLC_SCHEMA_VALIDATE`, or the guard refuses
  setting them on a commit: the document leaves it as a decision. It is listed among the decisions for the user in
  the overview.
