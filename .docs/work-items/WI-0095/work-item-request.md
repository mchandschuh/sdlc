# Make the dispatch tests independent of the live orchestrator round limits

## Observed need

`yarn test` fails on master 9c5f084 with 4 failures in `tests/claude-entry-dispatch.test.ts`:

- sdlc-claude-entry dispatch preview > returns to review after rework, and asks the user after three review rounds (expected `{ stage: 'rework', round: 3 }`, received `{ stage: 'needs-user', round: 2 }`)
- sdlc-claude-entry planning proportion > passes the recorded tier to the strategy reviewer and the revising planner (expected `plan-revise`, received `needs-user`)
- sdlc-claude-entry planning proportion > sends a plan whose current round the planner declined to plan-integrate, with the reason (expected `plan-revise`, received `needs-user`)
- sdlc-claude-entry planning proportion > tells the revising planner which round to decline

Commit d9ca8e1 ("tooling: Reduce review/strategy rounds") changed the live `.claude/sdlc-orchestrator.json` to `reviewRounds: 2` and `strategyRounds: 1` (from 3 and 3). The received values match the new limits, so the tests depend on the live repository configuration. Every work item reaching the integrate stage fails the `yarn test` gate until this is fixed.

## Required behavior

`yarn test` passes on master. The dispatch tests either pin the round limits they assert on (a fixture configuration) or derive their expectations from the configured limits, so that tuning `.claude/sdlc-orchestrator.json` does not break the suite.

## Scope limits

Change only the dispatch tests (and, if needed, how the entry script under test receives its configuration). Do not change the chosen round limits in `.claude/sdlc-orchestrator.json` or the dispatch behavior itself.
