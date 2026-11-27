# Add work-item dependsOn to work-item v3

## Details

Work items cannot currently declare which other work items must be completed before they can be processed.
schemas/work-item/v3 sets additionalProperties: false and has no dependsOn property, so recording a dependency
fails validation and the pre-commit hook.

Add an optional `dependsOn: ["WI-####", ...]` array to work-item v3 (additive; existing work items stay valid
and an absent array means no dependencies). `sdlc work-item validate --work-item <id>` must report a finding
when an entry is malformed, duplicated, names the work item itself, names a work item that does not exist in
the repository, or participates in a dependency cycle reachable from the validated work item.

This mirrors the task-level `dependsOn` contract: dependencies are explicit and are never inferred from
identifiers, ordering, or prose. Computing a cross-work-item linear order (a `work-item linearize` command)
is not part of this work item.
