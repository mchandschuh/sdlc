---
title: Let the dispatcher flag the steward and the stability improver after repeated failures
priority: low
---

## Observed need

Found while reviewing WI-0110 (the sdlc-stability-improver agent, branch
WI-0110-stability-improver-agent at 144dcc1), review finding
WI-0110-30000000_FIND-003.

The orchestrator has two agents that do not work on one work item: the steward and, with WI-0110, the
stability improver. They are claimed and released under the pseudo work items `steward` and
`stability-improver`: in .claude/scripts/sdlc-orchestrator-state.mjs, only `claim` and `release` call
`workItem(options, true)`. `flag` and `clear` call `workItem(options)`, so
`flag --work-item steward` and `flag --work-item stability-improver` exit 1 with
`"steward" is not a work-item identifier`.

Rule 4 of the dispatch cycle in .claude/agents/sdlc-claude-entry.md says: "If an agent stops on a failed
precondition twice for the same work item and stage, do not start it a third time: flag the item with
`node SCRIPTS/sdlc-orchestrator-state.mjs flag --work-item <ID> ...`. It then appears as `needs-user`."
For the steward and the stability improver that command is refused. The classification
(`classifyRepository` in .claude/scripts/sdlc-dispatch-preview.mjs) starts each of them again whenever
it is due and unclaimed, and neither reads a needs-user flag. A non-item agent that fails the same way
every time (for example a stability improver that cannot record its review with `stability-reviewed`)
is therefore restarted on every dispatch cycle after its claim is released, and the user is never asked.

## Required behavior

- The dispatcher can stop a non-item agent that failed twice on the same precondition: `flag` and
  `clear` accept the pseudo work items that `claim` and `release` accept, or an equivalent deterministic
  mechanism exists.
- While such a flag is held, the classification lists no `start` entry for that agent and reports the
  stop as a question for the user (`needs-user`), as it does for a flagged work item.
- `clear --key needs-user` removes the stop, and the agent is started again when it is due.

## Scope limits

- Do not change when the steward or the stability improver is due (`stewardEvery`,
  `stabilityImproverEvery`, their coverage records).
- Do not change the dispatcher's rule 4 beyond what the new mechanism needs.
- Work items keep their current flag and clear behavior.
