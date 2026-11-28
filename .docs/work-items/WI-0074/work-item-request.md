# BUG: agent-tooling tests fail on master after the 80313d9 agent revamp

## Observed need

`yarn test` fails on master 80313d9 with 5 failures, all in agent-tooling tests:

- tests/agent-definitions.test.ts > wires every agent to the guard hook with a role the guard knows
  (sdlc-claude-entry.md matcher: expected 'Bash|Edit|Write', received 'Bash|Edit|Write|NotebookEdit')
- tests/agent-definitions.test.ts > requires the planner lock and limits the planner to work-item records
  (expected exit 0 after creating .git/sdlc-planner.lock, received 2)
- tests/agent-definitions.test.ts > lets the integrator edit only files with unresolved merge conflicts
  (expected 0, received 2)
- tests/claude-entry-dispatch.test.ts > reports held planner and integrator locks
  (lock shape mismatch)
- tests/claude-entry-dispatch.test.ts > signs only actionable stages, so changes elsewhere do not wake the dispatcher
  (TypeError: Cannot read properties of undefined (reading 'map'))

Commit 80313d9 ("tooling: Revamp agent definitions after Fable 5.2 review") changed
.claude/agents/*, .claude/hooks/sdlc-agent-guard.mjs, .claude/scripts/sdlc-dispatch-preview.mjs and
added the orchestrator state/lock scripts, but changed no test. The tests were last changed in 8c5ba42.
The introducing commit is inferred from history, not proven by a run of 80313d9^.
This blocks every integrator gate (yarn test must pass), e.g. WI-0042.

## Required behavior

The agent tooling and its tests agree, and `yarn test` passes on master. Decide for each failure
whether the test is stale (the new orchestrator lock mechanism, NotebookEdit matcher, dispatch preview
shape) or the tooling regressed, and fix that side.

## Scope limits

Only .claude/agents, .claude/hooks, .claude/scripts and the two test files named above. No change to
the sdlc CLI, schemas, or work-item records. The schema-validate gate failure is WI-0071, not this item.
