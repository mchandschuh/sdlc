---
title: Pause and resume dispatching of a stage with a state command
priority: medium
---

## Observed need

Repository: sdlc. Observed in the dispatcher session that started at 2026-11-29T15:48:43Z (event log
`.git/sdlc-orchestrator/events.jsonl`, `entry-started`, pid 958932), and recorded in the process reviews of
2026-11-29 (first review, issue 7, watch item W14; fourteenth review).

The user can pause dispatching only by telling the dispatcher, and the dispatcher can keep the instruction
only in its conversation:

- 2026-11-29T21:02:11Z: the user wrote "stop dispatching planning on new work items." The dispatcher answered
  that it would start no `plan` entry, and that "This rule lives only in my session. If I restart or my
  context is compacted, it relies on the summary carrying it over. To make it durable, set the `planner` cap
  to 0 in `.claude/sdlc-orchestrator.json` and relaunch, but that also stops plan revisions, since they use
  the same cap." The context of that session had already been compacted twice (17:26:37Z and 19:14:05Z).
- From then on the classification kept offering what the user had paused: at 21:37Z
  `sdlc-dispatch-preview.mjs` listed five `plan` entries in `start` (WI-0214 to WI-0218) with 14 work items
  in stage `plan`, and the dispatcher had to leave them out by hand in every cycle. No planner was started
  between 21:02:49Z and 21:37Z, so the instruction held, on the dispatcher's memory alone.
- 2026-11-28T20:18:36Z: the user told the dispatcher to stop dispatching. That instruction was held in the
  conversation for 3 hours 46 minutes, until the session ended.

Two instructions in two days, none lost so far. Nothing in the orchestrator state records either, so a
relaunch, a compaction that drops the sentence, or a second dispatcher session resumes the paused stage
without the user knowing.

Existing work items do not cover it:

- WI-0178 keeps one work item out of dispatch; here the user paused a stage, whatever work items are in it.
- WI-0099 applies configuration changes without a relaunch. A cap of 0 is not a pause of a stage: `plan` and
  `plan-revise` share the planner cap, so it would also stop the revisions the user wanted to continue, and
  the configuration file is the user's, not a place for the dispatcher to write.
- WI-0161 is about `needs-user` items holding the dispatcher, not about the user holding a stage.

## Required behavior

- An orchestrator state command records a pause for one stage of the dispatch classification, or for all
  stages, with an optional reason, and another removes it (for example `STATE pause --stage plan --reason
  <text>` and `STATE resume --stage plan`; the plan chooses the names). An unknown stage is refused.
- The pause is kept in the repository's orchestrator state under `<git-common-dir>/sdlc-orchestrator/`, so it
  outlasts the dispatcher session, a relaunch and context compaction, and it applies to that repository only.
  Setting and removing it are logged as events.
- While a stage is paused, the dispatch classification lists no `start` entry for it. The work items stay
  classified in that stage and are counted there, and the classification output names each pause with its
  reason and time, so the dispatcher, `sdlc-status` and the dispatch watcher can show it.
- A pause changes nothing else: agents that are running continue, and every other stage is dispatched as
  before (a paused `plan` does not hold `plan-revise`, `strategy-review` or `plan-integrate`).
- The dispatcher definition tells the dispatcher to run these commands when the user asks to pause or resume
  dispatching, and to report the pauses in force in its cycle summary, instead of remembering the instruction.

## Scope limits

- No change to caps or to `.claude/sdlc-orchestrator.json`, and no way for an agent other than the
  dispatcher, acting on the user's instruction, to set or remove a pause.
- No hold on a single work item (WI-0178), and no stopping of agents that are already running.
- The interim classifier `.claude/scripts/sdlc-dispatch-preview.mjs` and `sdlc work-item dispatch` must agree,
  where both exist when this is implemented.
- Tests use temporary repositories and state directories, never the live orchestrator state or event log.
