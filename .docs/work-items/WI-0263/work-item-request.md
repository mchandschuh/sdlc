---
title: Add the repository guidelines file format and sdlc guidelines validate
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage that checks every filed request against guidelines the repository
owner records in `.docs/repository-guidelines.md`: vision, scope, bounds, constraints and roadmap. The design is in
`.docs/work-item-request-acceptance/` (entry document `README.md`). This request implements entry 1 of
`.docs/work-item-request-acceptance/implementation-plan.md`; the file format is defined in
`.docs/work-item-request-acceptance/guidelines.md`, sections "Where they are recorded" and "The form of the file",
with a template in `.docs/work-item-request-acceptance/guidelines-template.md`.

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. No earlier plan entry needs to be planned first.

## Required behavior

- The format of `.docs/repository-guidelines.md` as `guidelines.md` defines it: front matter `version` (positive
  integer), `updated` (`YYYY-MM-DD`) and `owner`, and no other key; the sections `## Vision` (with `### Now` and
  `### Direction`), `## Scope`, `## Bounds`, `## Constraints`, `## Roadmap` (with `### Now`, `### Next`, `### Later`
  and `### Not planned`) and `## Change log`, all present and in this order; clauses `SCOPE-n`, `BOUND-n`,
  `CONSTRAINT-n` and `ROADMAP-n`, each in its own section, unique across the file.
- A JSON Schema for the front matter, and a parser in `src/core/` that returns the clauses by kind and the roadmap by
  section.
- A new command `sdlc guidelines validate [--file <path>] [--json]` that validates the file in the committed tree of
  the primary branch, or the given file, and exits 1 with findings when it does not validate; help metadata, golden
  help file and characterization rows as every command needs.
- The pre-commit hook refuses a staged `.docs/repository-guidelines.md` that does not validate.
- SKILL.md documents the file format and the command.

## Scope limits

- `sdlc guidelines show` is entry 2, and the acceptance decision, its commands and the dispatch stage are entries 3
  to 7: none of them is part of this work item.
- Write no repository's guidelines, this one's included; the owner writes them.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
