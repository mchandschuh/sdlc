---
title: Add sdlc work-item accept and sdlc work-item reject
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage in which the acceptor agent or the repository owner records whether a
request is accepted or rejected; the design is in `.docs/work-item-request-acceptance/` (entry document
`README.md`). This request implements entry 4 of `.docs/work-item-request-acceptance/implementation-plan.md`: the
`accept` and `reject` commands of `.docs/work-item-request-acceptance/stage.md`, section "The commands".

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. Plan it only after plan entries 1 ("Add the repository
guidelines file format and sdlc guidelines validate", draft `WI-0154-acceptance-1-guidelines-format`) and 3
("Record a request's acceptance decision in its front matter", draft `WI-0154-acceptance-3-decision-record`) are
planned, and depend on both; their work-item identifiers are recorded in the plan.

## Required behavior

- `sdlc work-item accept --work-item <ID> --reason <text> [--clause <id> ...] [--by <name>] [--json]` and
  `sdlc work-item reject` with the same options record the `acceptance` mapping in one commit on the primary branch
  that changes only `work-item-request.md`, with the subjects `<ID>: request(accept): <title>` and
  `<ID>: request(reject): <title>` and the reason as the commit body.
- `--clause` is checked against the guidelines on the primary branch and `guidelinesVersion` is taken from them
  (`null` without a guidelines file, when `--clause` is refused); `--by` defaults to Git `user.name`.
- Both refuse, with exit status 1 and nothing changed, a work item without a request on the primary branch, one with
  `work-item.json` there, a withdrawn request, and one whose planning branch exists. A repeated identical decision
  reports `changed: false`; replacing a decision is one commit. A legacy `# Title` request is converted as
  `work-item withdraw` converts it.
- The commit uses a compare-and-swap on the tip read and rolls back as `sdlc work-item new edit` does.
- The agent guard treats both commands as commands that change repository state.
- Help metadata, golden help files, characterization rows and SKILL.md text.

## Scope limits

- `sdlc work-item reconsider` is entry 7, and the dispatch stage and the acceptor agent are entries 5 and 6; none is
  part of this work item.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
