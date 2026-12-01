---
title: Report the records a schema change accepts only under the branch's schemas, or rejects on the primary branch
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/schema-change-process.md` (WI-0189), solution S2: the pre-commit hook and the agent gates validate a branch's
records with the schemas of the tree being committed (WI-0187 and WI-0197, complete on 2026-12-01). The safeguard it
weakens: the hook no longer proves that a record conforms to the primary branch's schemas, so a branch can loosen a
schema and commit a record that violates the old one in the same commit, and only review catches it. Issue I5: after
a tightening merges, records on the primary branch that the new schema rejects are refused the next time their work
item is committed. The document's follow-up F3 asks for a compatibility check, "CLI first", as "a report, not a
refusal".

## Required behavior

As F3 of `.docs/schema-change-process.md` describes:

- A read-only CLI command, for a branch that changes files under `schemas/`:
  - validates the branch's work-item and task records against both the branch's schemas and the primary branch's
    schemas, and lists the records that pass only under the branch's (the loosening case); and
  - validates every work-item and task record on the primary branch against the branch's schemas, and lists those
    they reject (the tightening case).
- It is a report, not a refusal.

This request adds, beyond F3:

- The command reads committed trees, changes nothing, and exits 0 whatever it finds, with a JSON report that names
  each record, the schema it was checked against, and the findings.
- On a branch that changes no schema it reports that there is nothing to compare.
- The command follows the command help standard (help metadata, golden help file, characterization rows) and is
  listed in SKILL.md.

## Scope limits

- A report only: it refuses nothing, and it is not wired into a hook or gate. Following the repository's rollout
  practice, a gate or hook that uses it is a later work item.
- Do not change how the hook or the gates validate.

## Depends on

WI-0187 and WI-0197 (complete on 2026-12-01).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0501, phase 05 "a reviewed process for schema changes".
Reviewed document: `.docs/schema-change-process.md` (I4, I5, S2, "Recommended process" step 5, F3).
