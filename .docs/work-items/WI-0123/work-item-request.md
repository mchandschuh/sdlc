# Plan a human-questions inbox with commands to view and answer questions

## Observed need

Repository: sdlc. Sources: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`), the dispatcher
session that started at 2026-11-29T00:31:47Z, and the process reviews under `.docs/process-reviews/`.

The dispatcher asks the user through a blocking question. While a question is open, no agent completion is
processed and no agent is started. From 2026-11-29T01:07:25Z to 02:12:07Z six questions were open for 1,181 of
3,882 seconds (30 %):

| Asked | Answered | Seconds | About |
| --- | --- | --- | --- |
| 01:11:47 | 01:14:25 | 158 | WI-0051, high finding after the last review round |
| 01:14:42 | 01:16:13 | 91 | WI-0075, duplicate of WI-0071 |
| 01:38:27 | 01:41:20 | 173 | WI-0050, high finding after the last review round |
| 01:42:31 | 01:44:29 | 118 | WI-0084, strategy-review record staged but not committed |
| 01:50:40 | 01:58:56 | 496 | WI-0073, end of a hold |
| 02:06:27 | 02:08:52 | 145 | WI-0085, confirmation of the plan's approach |

Completions queued up behind them: 4 `agent-finished` events carry the time 01:41:27, 6 carry 01:59:02 and 6
carry 02:08:57. Earlier reviews counted the same stop four times (process review 2026-11-29, first review,
issue 3; second review, issue 8).

Four of the six answers named a step that no agent may carry out, so the user had to do it by hand: WI-0051
and WI-0050 ("merge as is"; both were still waiting on the user at 02:20Z), WI-0075 (close as duplicate) and
WI-0084 (commit the staged records).

The user decided on 2026-11-29T01:06:51Z, in the dispatcher session, in answer to proposal P1 of the process
review: "we should create a work item to plan (not implement) a .docs/human-questions/* feature set,
including an inbox and an sdlc command surface to view the mailbox and respond to questions. Agents might be
waiting on human answers. Each mailbox entry should mark where it came from, including
agent/round/work-item/priority". In the same message, on steward enhancement proposals: they "can later be
integrated into the mailbox -OR- straight to sdlc work item new (by repo local .sdlc/config.json
preferrably)".

## Required behavior

This work item plans the feature set; it implements none of it. Its result is a committed design document
under `.docs/` that defines:

- the layout of `.docs/human-questions/` and the content of one entry: the question, its options, where it
  came from (agent, stage, round, work item, priority, time), its state, and the answer with its time;
- the sdlc command surface to list the open questions, show one, and answer one;
- how an agent and the dispatcher put a question into the inbox without blocking, and how they learn of the
  answer;
- how dispatching treats a work item that has an open question, so that every other work item keeps moving;
- how an answer that requires an action (for example closing a work item, or merging one whose last review
  round requested changes) reaches something that is allowed to carry it out, or which of these stay with
  the user;
- whether steward proposals and enhancement ideas use the same inbox;
- the implementation work items the design proposes, in order, each small enough to plan on its own.

## Scope limits

No command, schema, hook, agent definition or orchestrator script is changed by this work item. It does not
change how questions are asked today. It does not decide the proposals P2 to P11 of the process reviews.
