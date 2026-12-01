---
title: Add sdlc guidelines show for the current and future vision and roadmap
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage and the repository guidelines it checks requests against; the design is
in `.docs/work-item-request-acceptance/` (entry document `README.md`). A repository owner, and any requester, must be
able to see the current and the planned future vision and roadmap at a glance. This request implements entry 2 of
`.docs/work-item-request-acceptance/implementation-plan.md`, as described in
`.docs/work-item-request-acceptance/guidelines.md`, sections "How you communicate them" and "How you determine the
current and the future vision and roadmap".

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. Plan it only after plan entry 1 ("Add the repository
guidelines file format and sdlc guidelines validate", draft `WI-0154-acceptance-1-guidelines-format`; its work-item
identifier is recorded in the plan) is planned, and depend on it.

## Required behavior

- `sdlc guidelines show [--future | --all | --history] [--json]` reads `.docs/repository-guidelines.md` from the
  committed tree of the primary branch, never from a working tree.
- Without an option it prints the version, the owner, `updated`, `Vision / Now`, the scope, bounds and constraints
  clauses, and `Roadmap / Now`. `--future` prints `Vision / Direction` and `Roadmap / Next`, `Later` and
  `Not planned`. `--all` prints everything. `--history` prints the change log and the commits that changed the file
  on the primary branch.
- `--json` prints a `cli-guidelines-show/v1` response; a missing or invalid file is one clear message and exit
  status 1.
- It works with `sdlc --repository <name> guidelines show`, so another repository's guidelines can be read.
- Help metadata, golden help file, characterization rows and SKILL.md text.

## Scope limits

- The file format and `guidelines validate` are entry 1; nothing about acceptance decisions is part of this work
  item.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
