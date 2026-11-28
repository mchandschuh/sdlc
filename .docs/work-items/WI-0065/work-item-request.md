# Add sdlc work-item trace acceptance-criterion to test matrix

## Observed need

Proving that every acceptance criterion is covered by a test case, implemented, marked in source, and
passing requires joining four commands and a grep by hand: acceptance criteria, the strategy's test cases
and coverage, the implementation result's testImplementations, and `SDLC-TEST-CASE` markers. Reviews in
this repository repeatedly performed that join manually (WI-0013, WI-0053, WI-0055), and gaps were found
late. The orphaned branch WI-0052-traceability-test-failures prototyped a trace graph
(src/core/work-item-traceability.ts) but resolved references with regex heuristics, read live .docs data
in its tests, and produced no per-test matrix.

## Required behavior

Add read-only `sdlc work-item trace --work-item <id> [--json]`: one row per acceptance criterion and test
case, showing the covering test case, its testImplementations entry (path, selector, traceMarker), whether
exactly one matching marker exists in the committed tree, and the recorded execution result. References
resolve through the existing strict definition-only resolver. The command exits 1 when any row has a gap
and prints each gap with remediation. JSON output has a response schema.

## Scope limits

Read-only. No git hook wiring, no schema changes to task or work-item records, no status transitions, no
test execution, and no detection of unmarked tests (a later work item). Tests use temporary repositories,
never the repository's own .docs/work-items data.
