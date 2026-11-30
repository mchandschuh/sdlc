---
title: "doc: describe request drafts, request approve and reject, and the request filer in SKILL.md"
priority: low
---

Requested by: sdlc-reviewer, review of WI-0232 (round 1)

## Observed need

In repository /home/michael/src/github/sdlc, work item WI-0232 (branch WI-0232-request-drafts, tip 9ead3ffe) changes how agents request new work items:

- Agents write drafts into `<main checkout>/.claude/.scratch/sdlc-work-item-new/requires-approval/`.
- The dispatcher runs `request approve <key>` or `request reject <key> --reason <text>` of the state script, on the user's answer.
- `.claude/scripts/sdlc-request-filer.mjs` files the approved drafts.
- The agent guard blocks `sdlc work-item new` for every agent.

SKILL.md is outside that work item's owned paths, and none of this is in it. Section 4 (line 624 at 9ead3ffe) still says agents keep "request drafts" in their worktree's `.claude/.scratch/<id>/` scratch directory. The agent definitions no longer say that: they now point to the main checkout's draft queue. Agents load SKILL.md as their operating guide, so it now contradicts the definitions.

## Required behavior

- SKILL.md describes:
  - the draft queue: the directories, the header (`title`, `priority`, `requestedBy`, `key`) and the three body sections;
  - `request approve` and `request reject`;
  - the request filer and its `filed`, `failed` and `waiting for lock` outcomes;
  - that the guard blocks `sdlc work-item new` for every agent.
- Section 4 no longer lists request drafts among an agent's scratch files.

## Scope limits

- Documentation only: SKILL.md.
- No change to scripts, the guard, agent definitions or the CLI.
- The code this request names exists once WI-0232 is merged into master.
