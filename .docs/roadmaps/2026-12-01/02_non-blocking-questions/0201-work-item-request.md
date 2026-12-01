---
title: The dispatcher asks the user through the human-questions inbox instead of AskUserQuestion
priority: high
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

The dispatcher (`sdlc-claude-entry`) asks the user with `AskUserQuestion`, which blocks its session: while a question
is open, no agent completion is processed and no agent is started. The process reviews count it in almost every
window as proposal P1: `.docs/process-reviews/2026-11-28.md` issue 5 (three stalls, the longest 30 minutes); the
ninth and tenth reviews of 2026-11-29 (47 % and 46 % of their windows); `.docs/process-reviews/2026-11-30.md`, 60
minutes behind three questions, and 58 % of the window in its second review.
`.docs/human-questions-design.md` (WI-0123) designs a committed inbox that removes the cause, and its proposed work
item 6, "The dispatcher asks through the inbox", is the step that takes `AskUserQuestion` away from the dispatcher.

## Required behavior

As item 6 of `.docs/human-questions-design.md` describes:

- `.claude/agents/sdlc-claude-entry.md` loses `AskUserQuestion` from its tools and its "Ask the user" section.
- For each entry of the classification's `ask` list, the dispatcher runs `sdlc question ask` with the values given
  (optionally with a recommendation after one advisor consultation) and goes on with its cycle.
- It carries out each entry of the `carryOut` list with the state-script command named there and resolves the
  question; it withdraws each question of the `withdraw` list.
- Every cycle report lists the open questions, one line each (id, priority, work item, title), with the command that
  answers one.
- When the user writes an answer in the dispatcher's session instead, the dispatcher records exactly those words
  with `sdlc question answer --via dispatcher`; it never answers on its own judgment.
- While questions are open, the dispatcher keeps recording completions and starting every `start` entry.

## Scope limits

- Do not change the classification's rules (design item 5) or the inbox commands (design item 2).
- Do not change how agents other than the dispatcher ask (request 0202 of the same roadmap).
- The dispatcher carries out only the actions the design assigns to it.

## Depends on

- WI-0206 (inbox write commands, design item 2).
- Design item 3 (guard rules for the inbox commands) and design item 5 (answer routing and the `ask`, `carryOut` and
  `withdraw` lists), each a request draft waiting for approval on 2026-12-01 (`WI-0161-steward-question-guard-rules.md`
  and `WI-0161-steward-question-answer-routing.md`), or the work items filed from them.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0201, phase 02 "questions that never stop dispatching".
Reviewed documents: `.docs/human-questions-design.md` ("The dispatcher", "Dispatching", proposed item 6);
`.docs/process-reviews/2026-11-28.md`, `2026-11-29.md` and `2026-11-30.md` (P1).
