---
title: Land an accepted context branch with one command
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), portion P11: apart from conflict resolution, every step of an integration is
fixed (the integrator lock, the rebase, the re-review check, the gates, the `--no-ff` merge, the rebuild of the main
checkout, the suite on the primary branch, the cleanup), and the guard's comment says its merge rules are temporary
until agents merge through a deterministic command. Component C8 proposes `sdlc work-item merge --work-item <ID>
[--planning]`, in which "a conflict hands off or flags". WI-0202 (planned) covers the planning branch.

## Required behavior

- One command lands an accepted work item's context branch, doing what the integrator definition does today for
  stage `integrate`: take and release the integrator lock, rebase the branch onto the primary branch in its
  worktree, apply the re-review rule, run every gate (through request 0701's command, or `STATE gate-run`), merge
  with `git merge --no-ff` in the main checkout, rebuild where the repository needs it, run the gates on the primary
  branch, and clean up the worktree and branch.
- A rebase that stops on a conflict is aborted and reported, so that the integrator or an implementer resolves it as
  today; a re-review that is due is recorded and nothing is merged; a failed gate is reported and nothing is merged.
- It shares its landing steps with WI-0202's command for planning branches.
- The command follows the command help standard and is listed in SKILL.md; the integrator definition uses it for
  stage `integrate`.

## Scope limits

- Conflict resolution stays with an agent; the command never resolves a conflict.
- Do not change the merge rules (no fast-forward, the re-review rule, the gates in force).

## Depends on

- Request 0701 of roadmap 2026-12-01 (running the gates with one command).
- WI-0202, "Land an accepted plan with one command instead of a multi-step integrator run" (planned on 2026-12-01).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0703, phase 07 "deterministic workflow commands".
Reviewed document: `.docs/llm-modularization.md` (P6, P11, C8, section 5).
