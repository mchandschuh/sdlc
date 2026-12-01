---
title: Agents ask the user through the human-questions inbox and read the answers in their prompt
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

An agent that needs the user runs `STATE flag`, which sends its work item to `needs-user`; the flag lives in the
orchestrator state, not in a committed record, and the answer the user gives in the dispatcher's session has no record
an agent can read. `.docs/human-questions-design.md` (WI-0123) cites the eighth review of 2026-11-29, issue 8, where a
planner took a user decision from the dispatcher's session transcript. The design's proposed work item 7, "Agents ask
through the inbox and read their answers", replaces the flag with a committed question.

## Required behavior

As item 7 of `.docs/human-questions-design.md` describes:

- The planner, strategy reviewer, implementer, reviewer, scope-request reviewer and integrator definitions replace
  `STATE flag` with `sdlc question ask`: blocking (`--blocks <ID>`) when their work cannot go on without the answer,
  non-blocking only when the work is correct under either answer or the answer is for later work.
- An agent that asked a blocking question ends its run and names the question id in its report; it does not wait.
- Each definition reads the `Questions:` line of its prompt, reads each listed question with `sdlc question show`,
  applies the answer within its own definition and guard, and runs `sdlc question resolve` with what it did.
- The strategy reviewer may replace an uncommitted record of its round when an answer tells it to review the round
  again.

## Scope limits

- Do not change the dispatcher's definition (request 0201 of the same roadmap) or the classification (design item
  5).
- An agent never answers a question; only the user does.
- Removing the `STATE flag` command itself is not part of this request.

## Depends on

WI-0206 (design item 2), and design items 3 and 5, each a request draft waiting for approval on 2026-12-01
(`WI-0161-steward-question-guard-rules.md`, `WI-0161-steward-question-answer-routing.md`), or the work items filed
from them.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0202, phase 02 "questions that never stop dispatching".
Reviewed document: `.docs/human-questions-design.md` ("Why", "An agent", proposed item 7).
