---
title: A deterministic dispatcher process in place of the dispatcher agent
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/llm-modularization.md` (WI-0113), portion P2: the dispatcher definition forbids the dispatcher from deciding
anything; it claims, starts, releases, logs and asks, and copies each `start` entry's prompt verbatim. None of this
needs a model, but the entry session spends a turn on every Monitor line, completion and cron prompt over an ever
longer conversation (`.docs/process-reviews/2026-11-30.md`, watch item W67: 218.1 million cache-read input tokens in
114 minutes, 29 % of that window's). Component C9 proposes a long-lived Node process that loops on the
classification, claims with the state script, starts each agent with `claude --agent <name>` and the entry's prompt,
releases claims and logs events, with questions for the user as records the user answers with commands. The document
names the step before it: the classification needs one home, which WI-0119 provides.

## Required behavior

- A dispatcher process, started by `scripts/launch.mjs` in place of the `sdlc-claude-entry` session or as an option
  of it, runs the dispatch cycle without a model: classify, claim each `start` entry, start its agent with exactly the
  entry's prompt, release the claim and log `agent-finished` when the agent ends, and repeat on a change or a timer.
- It never decides anything the classification does not decide, keeps the caps and locks, and keeps the entry lock
  and stale-claim rules.
- Questions for the user go to the human-questions inbox (phase 02 of roadmap 2026-12-01); the process never waits
  for an answer.
- The user sees the running agents and open questions with the existing status tools.

## Scope limits

- Do not change the classification, the agents' definitions or their guard.
- The `sdlc-claude-entry` agent stays available until the process has replaced it in use; retiring it is a later
  decision.

## Depends on

- WI-0119, "Switch sdlc-claude-entry to sdlc work-item dispatch and retire the interim script" (planned on
  2026-12-01).
- Phase 02 of roadmap 2026-12-01 (questions through the inbox), at least requests 0201 and 0202.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0704, phase 07 "deterministic workflow commands".
Reviewed documents: `.docs/llm-modularization.md` (P2, C9, section 5); `.docs/process-reviews/2026-11-30.md`
(watch item W67).
