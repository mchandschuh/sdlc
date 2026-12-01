---
title: Report whether current evidence permits marking a work item complete
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agentic-completeness-phases.md`, phase 8, and `.docs/agentic-sandboxing-phases.md`, phase 8, propose
`sdlc work-item completion-check`: completion eligibility derived from current evidence (work-item dependency
closure, terminal and eligible required tasks, closed implementation, review and validation gates, no blocking
findings, valid branch and merge state). Today the reviewer sets a work item and its tasks `complete` by editing the
records when no `high` finding remains, and nothing derives whether the evidence permits it; the command does not
exist (SKILL.md section 9).

## Required behavior

- `sdlc work-item completion-check --work-item <ID> [--json]` reads the work item's records on the branch it runs
  on and reports whether completion is eligible: every `dependsOn` entry complete; every required task in a terminal
  status its contract allows; the implementation result recorded with its verification; the latest review accepting
  with no `high` finding open; `work-item trace` without gaps; and the merge-check of request 1102 passing.
- It gives a decision with every blocking finding, exits 1 when not eligible, follows the command help standard, has
  a response schema, and is listed in SKILL.md (and removed from its section 9).

## Scope limits

- It marks nothing complete: the reviewer keeps setting statuses as today. A controlled `work-item complete` command
  and any hook that refuses an ineligible `complete` are later work items.
- No release audit: WI-0216 (planned) adds `sdlc release check`.

## Depends on

Requests 1101 and 1102 of roadmap 2026-12-01 (readiness and merge-check), whose results it includes.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1103, phase 11 "readiness, merge and completion reports".
Reviewed documents: `.docs/agentic-completeness-phases.md` (phase 8, "Evidence limitations");
`.docs/agentic-sandboxing-phases.md` (phase 8).
