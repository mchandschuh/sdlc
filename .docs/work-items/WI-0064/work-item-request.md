# Make work-item next honor work-item dependsOn

## Observed need

WI-0055 added work-item `dependsOn` and validates it, but `sdlc work-item next` still selects the first
non-complete work item without consulting it (SKILL.md states dependencies are not consulted for
ordering). WI-0050 declares `dependsOn: ["WI-0045"]`, yet nothing in the CLI stops it from being selected
before WI-0045 is complete; agents currently order work items by hand.

## Required behavior

`sdlc work-item next` skips a work item while any work item in its `dependsOn` is not `complete`, using
the existing traversal in src/core/work-item-dependencies.ts, and reports which dependency blocked each
skipped item. Request-only (`written`) items and items without `dependsOn` behave as today.

## Scope limits

No readiness report, no branch, worktree, or merge-target checks, no change to `work-item start`, and no
task-level dependency changes. If the response shape changes, version the cli-work-item-next schema.
