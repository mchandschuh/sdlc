---
title: Report whether a work item or a task can safely be started
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/agentic-completeness-phases.md`, "Readiness semantics" and phase 3, proposes two read-only questions with
stable reports: "Can this work item safely be started?" (`sdlc work-item readiness`) and "Can this specific task
safely be started now?" (`sdlc task readiness`). `.docs/agentic-sandboxing-phases.md`, phase 1, asks for worktree-aware
start and readiness reports. Today the checks are spread over `work-item validate`, the preconditions of
`work-item start`, `work-item next` and `task next`, and the agents' own preconditions; neither command exists
(SKILL.md section 9 lists both as not implemented).

## Required behavior

- `sdlc work-item readiness --work-item <ID> --json` reports, with stable finding codes, the checks of "Work-item
  readiness" that apply to today's records: a valid record with unique requirements and acceptance criteria;
  declared work-item dependencies and their statuses (other repositories through the registry, as `work-item next`
  reads them); materialized task records with valid identifiers and dependencies and no cycle; an available merge
  target and a valid context-branch declaration; and the branch and worktree state that `work-item start` requires.
  It gives a decision (ready or not) and every blocking finding.
- `sdlc task readiness --task <task-id> --json` reports the checks of "Task readiness" that apply: the parent work
  item ready or active; the task structurally valid and not complete; its dependencies complete; its required inputs
  and references resolved; the current branch the work item's context branch.
- Both are read-only, exit 1 when not ready, follow the command help standard, have response schemas, and are listed
  in SKILL.md (and removed from its section 9).

## Scope limits

- No graph or dependency digests, leases, or task-state mutation commands.
- Do not change `work-item start`, `work-item next` or `task next`; they may use the reports in a later work item.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 1101, phase 11 "readiness, merge and completion reports".
Reviewed documents: `.docs/agentic-completeness-phases.md` ("Readiness semantics", phase 3);
`.docs/agentic-sandboxing-phases.md` (phase 1).
