---
title: Record every agent run in the metrics journal
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0374
  - WI-0370
---

## Observed need

The journal (WI-0374) needs one trustworthy record per agent run, tied to the definition the agent used (WI-0370).

## Required behavior

- Each agent run the dispatcher starts gets one run id, as the design describes, and one record when it ends.
- The record holds the agent, stage, round and attempt, start and end, the outcome from the design's table, tokens per model including
  cache tokens, tool-call counts, the work item and its scores, and the definition's digest, base digest, source and variant.
- Values come from code: the classification, claims, Git records and the transcript. No agent reports its own numbers.
- A value that cannot be determined is recorded as unknown, never as zero or a guess.
- Runs of every dispatched agent are covered, also the scorer, steward and stability improver.
- With metrics off nothing changes in dispatch, and with metrics on a recording failure does not change a transition.

## Scope limits

Gate runs, dispatch waits and command invocations are not recorded here. Runs without a recorded end are
handled by a separate reconciliation work item.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
