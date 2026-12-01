---
title: Gather a stage's context for an agent as one JSON document
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), component C3: every agent orients itself with many Read, Grep and Glob
calls: the request, the records, the files the request names, the most recently completed work item of the same kind,
and the other open work items' ownedPaths and status. The document's evidence is that planning plus strategy review
used more output tokens than implementation for every work item that reached implementation in the first review of
2026-11-29 (section 1, P4). C3 proposes `sdlc work-item context --work-item <ID> --stage <stage>`, deterministic,
gathering what a stage needs "as one JSON document"; P8 has the implementer receive "its context in one pack".

## Required behavior

- A read-only command takes a work item and a dispatch stage and prints one JSON document with what that stage
  needs: the request; `work-item.json` and the task records; the contents or a listing of the files the request and
  the records name; the most recently completed work item of the same type, as a pattern to follow; and the other
  open work items with their status and ownedPaths.
- What is included for each stage is defined in one place and documented.
- It reads committed objects of the branch the stage works on, so the result is the same in every worktree.
- The output has a response schema; the command follows the command help standard and is listed in SKILL.md.

## Scope limits

- Read-only. No inference call; nothing is summarized by a model.
- Do not change the agent definitions in this work item, beyond naming the command where a definition lists what to
  read first.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0702, phase 07 "deterministic workflow commands".
Reviewed document: `.docs/llm-modularization.md` (P4, P8, C3, section 5).
