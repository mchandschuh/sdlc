# Add a shared task dependency-satisfaction rule from lifecycle metadata

## Observed need

`sdlc task next` treats a task dependency as satisfied only when the depended-on task is `complete`
(src/core/dependency-graph.ts hard-codes the comparison). The process now commits a test strategy at
`defined` and keeps it there through implementation, because implementation may add test cases; the
strategy reaches `complete` only after every test case is traced. With the hard-coded rule the
implementation task can never be selected (observed on WI-0045: `task next` kept selecting the `defined`
strategy). The orphaned branch WI-0052-traceability-test-failures prototyped a fix (`startable` metadata,
commits cec1114 and d1b42a8) without dedicated tests and with the rule duplicated in two places.

## Required behavior

Add a lifecycle policy loader and one pure function in src/core/task-lifecycle.ts that decides whether a
dependency task's lifecycle status satisfies a dependent task, given the task schemas'
`x-sdlc-task-lifecycle` metadata. The default result is unchanged: only `complete` satisfies. Cover it
with unit tests that use fixture schemas and temporary directories.

## Scope limits

No schema edits, no change to `task next`, `task linearize`, or any CLI output, no readiness command, and
no hook changes. Later work items declare satisfying statuses in schemas and switch `task next` to this
function.
