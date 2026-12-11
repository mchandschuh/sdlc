---
title: Run every gate of a work item and record the results with one command
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), component C10: the implementer, reviewer and integrator each run every
command `STATE gates` prints, then `sdlc work-item validate` and `sdlc hook precommit testCase`, one tool call at a
time, and copy exit codes and test counts into their records by hand. C10 proposes `sdlc work-item gates --work-item
<ID>`: run all of them and print one JSON result "ready for a `verification.tests` entry". The document puts it first
in its suggested order (section 5).

## Required behavior

- One command runs, for one work item and in the current worktree, every gate in force for the work item, in order,
  then `work-item validate` for it and the pre-commit test-case check.
- Each gate runs through `STATE gate-run`, so `gateConcurrency` and the `gate-start` and `gate-end` events apply as
  they do today.
- It prints one result: each command, its exit code, its duration, and for a test-suite gate the test counts; with
  `--json` a response schema whose entries can be copied into a `verification.tests` entry.
- It exits non-zero when any command fails, after running the rest; it never retries.
- The command follows the command help standard and is listed in SKILL.md; the implementer, reviewer and integrator
  definitions may name it as the way to run their gates.

## Scope limits

- Do not change which gates are in force or how `STATE gate-run` schedules them.
- The command records nothing into task records itself; the agent still writes its result.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0701, phase 07 "deterministic workflow commands".
Reviewed document: `.docs/llm-modularization.md` (P8, P10, P11, C10, section 5).
