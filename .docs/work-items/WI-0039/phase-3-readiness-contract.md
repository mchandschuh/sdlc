# WI-0039 Phase 3 readiness and dependency contract

## Purpose

This document defines the Phase 3 safe-start boundary. Readiness answers:

> Can this specific task or work item be processed now?

It does not mean implementation is correct, evidence is complete, a provider
behaves as expected, a release is eligible, or production is ready.

## Test strategy authority

`WI-0039-10000000` is the completed test-strategy task for this work item. Its
`result.testCases` collection is the authoritative required test matrix. Every
implementation, review, validation, and delivery task must reference the relevant
test-case identifiers from that result.

The strategy defines procedures but does not claim that any procedure executed or
passed. Later implementation and validation results provide execution evidence.

## Terminal superseded lifecycle

`superseded` is terminal for every task type that supports it.

The implementation must:

- change `x-sdlc-task-lifecycle.statuses.superseded.kind` to `terminal`;
- remove normal outgoing transitions from `superseded`;
- preserve the prior valid result;
- not require a new result solely because a task became superseded;
- treat superseded as terminal for task readiness;
- skip superseded in task next and work-item next; and
- migrate and test affected persisted records.

Superseded tasks are not resumed in Phase 3. Recovery requires a new task or work
item, consistent with terminal `complete` behavior.

## Work-item dependencies

Work-item dependencies are explicit `dependsOn` references. No dependency is
inferred from work-item IDs, task IDs, ordering, filenames, source relationships,
parentage, or prose.

A work-item dependency is satisfied only when the referenced work item has
`status: complete`. All other statuses block readiness:

```text
planned
accepted
active
blocked
implemented
implemented-unproven
deferred
```

Missing dependencies, self-dependencies, duplicate dependencies, and dependency
cycles produce stable blocking findings. Work-item dependency references are
validated independently of task parentage and task `dependsOn` data.

Historical work items without `dependsOn` remain valid and represent no explicit
work-item dependencies.

## Work-item readiness

Work-item readiness checks:

- work-item schema and declaration validity;
- unique requirement and acceptance-criterion identifiers;
- materialized required planning documents;
- materialized task records;
- valid task identifiers and explicit task dependencies;
- duplicate order keys and dependency graph findings;
- explicit work-item dependency existence, validity, and terminal completion;
- available `main` or `master` merge target;
- valid context branch declaration;
- current branch is the merge target for initial processing;
- clean worktree;
- no conflicting context branch; and
- resolvable required planning references.

The report must identify current branch, merge target, context branch, detached
HEAD, worktree state, dependency state, decision, blocking findings, and the
selected response schema. It must be read-only and deterministic.

## Task readiness

Task readiness is narrower than work-item readiness and checks whether one task can
be processed now.

It checks:

- task structural validity and lifecycle metadata;
- parent work-item readiness or active state;
- explicit task dependency existence and `task.status: complete` satisfaction;
- required inputs and upstream results;
- required policies, designs, and test strategies;
- task-owned repository-relative paths;
- current declared context branch;
- terminal status exclusion; and
- readiness/action decision.

The response uses:

```text
decision: ready | not-ready
action: start | continue | null
```

Action semantics:

- `start`: planned task that can begin processing;
- `continue`: active or other resumable non-terminal task that can continue;
- `null`: not processable, terminal, blocked, deferred, or superseded.

`processingStatus: processing_completed` does not satisfy task dependencies, and a
result with `status: passed` does not satisfy task dependencies. Task lifecycle
`status: complete` is the dependency completion fact.

## Next-command integration

`task next` must consume the WI-0038 dependency linearization and task readiness:

1. Build the explicit dependency graph.
2. Reject blocking graph findings.
3. Scan tasks in full linearized order.
4. Skip terminal `complete` and terminal `superseded` tasks.
5. Evaluate task readiness.
6. Select the first task with `decision: ready` and action `start` or `continue`.
7. Return deterministic aggregate findings when tasks are skipped.
8. Return `none-ready` when no task is processable.

`work-item next` must consume work-item readiness:

1. Enumerate work items deterministically.
2. Evaluate readiness for each non-terminal work item.
3. Select the first work item with a passing readiness decision.
4. Skip non-ready work items while retaining stable aggregate findings.
5. Return deterministic `none-ready` when no work item is processable.

Neither command mutates records, executes work, acquires leases, or proves
completion.

## Response contracts

Readiness responses use:

```text
https://schemas.handschuh.dev/sdlc/cli-work-item-readiness/v1
https://schemas.handschuh.dev/sdlc/cli-task-readiness/v1
```

Existing next responses remain in the CLI response family established by WI-0038.
All response objects require stable schema identifiers, decisions/selections,
finding codes, and deterministic ordering.

## Non-claims

Passing readiness proves only that the current local records, dependencies,
required inputs, branch/worktree context, and declared readiness policies permit
processing at the time of evaluation. It does not prove implementation
correctness, execution success, provider behavior, deployment safety, evidence
freshness, completion eligibility, or production readiness.