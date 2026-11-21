# WI-0041 Phase 5 requirement-to-evidence traceability contract

## Purpose

This document defines the Phase 5 boundary for deterministic JSON traceability
and completeness evaluation. It consumes the lifecycle, dependency, readiness,
and receipt contracts from WI-0037 through WI-0040. It connects planning records
without claiming that implementation ran, evidence is fresh, or production is
ready.

## Commands

Provide JSON-only commands:

```bash
sdlc work-item traceability --work-item <id> --json
sdlc work-item completeness --work-item <id> --json
```

Do not add Markdown report output. Both commands are read-only and return closed
versioned CLI response objects under:

```text
schemas/sdlc-cli-work-item-traceability/v1/
schemas/sdlc-cli-work-item-completeness/v1/
```

## Explicit graph

The report evaluates declared relationships across:

```text
requirements
  -> acceptance criteria
  -> strategy requirements/invariants/objectives
  -> test cases
  -> implementation/review/validation ownership
  -> evidence and execution records
```

Nodes include requirements, acceptance criteria, strategy elements, test cases,
tasks, executions, evidence, and source test correlations. Edges must come from
supported explicit references or declared ownership fields.

Never infer edges from task order, filenames, task UID, parentage, task type,
prose, naming similarity, or LLM semantic equivalence.

## Coverage states

Reports distinguish these states:

```text
defined
owned
implemented
executed
passed
failed
blocked
waived
```

The states are observations of structured records. A missing record is not an
implicit waiver. `executed` and `passed` must not be inferred from a command
string, `processingStatus`, task lifecycle status, or result prose.

## Required findings

Use stable findings for:

```text
TRACE_REQUIREMENT_UNCOVERED
TRACE_ACCEPTANCE_CRITERION_UNCOVERED
TRACE_OBJECTIVE_UNCOVERED
TRACE_TEST_CASE_UNUSED
TRACE_TASK_ORPHAN
TRACE_TASK_OWNERSHIP_DUPLICATE
TRACE_IMPLEMENTATION_OWNER_MISSING
TRACE_VALIDATION_OWNER_MISSING
TRACE_UNRELATED_WORK_ITEM_REFERENCE
TRACE_REFERENCE_UNRESOLVED
TRACE_REFERENCE_KIND_INVALID
TRACE_TEST_MARKER_MISSING
TRACE_TEST_MARKER_NOT_FOUND
TRACE_TEST_MARKER_DUPLICATE
TRACE_TEST_MARKER_AMBIGUOUS
TRACE_TEST_SELECTOR_NOT_FOUND
TRACE_TEST_SOURCE_UNTRACKED
TRACE_TEST_SOURCE_STALE
TRACE_COVERAGE_STATUS_INCONSISTENT
```

## Test trace markers

The existing `testImplementations` object remains unchanged. For executable test
cases, agents should copy the canonical test-case identifier into `traceMarker`
and embed that exact value in the test source:

```typescript
// SDLC-TEST-CASE: WI-0041-10000000_TC-TRACE-001
it('WI-0041-10000000_TC-TRACE-001 maps requirements to tests', () => {
  // test body
});
```

The marker may be in the test name, annotation, tag, or an adjacent source
comment. It should be stable and unique unless the strategy explicitly groups
multiple cases. Traceability may locate the marker and report its source line,
but the marker identifies only the executable test implementation. It does not
establish production-function coverage.

The evaluator reports missing, not-found, duplicate, ambiguous, stale, and
untracked markers. It does not repair source or task records.

## Non-goals and evidence boundary

Phase 5 does not:

- execute tests or procedures;
- prove implementation correctness;
- close evidence freshness or verify current source/artifact digests;
- mutate task or work-item lifecycle state;
- create receipts;
- change task schema structure or add `sdlc-task-implementation/v2`;
- enforce merges or protected branches;
- derive completion or release eligibility; or
- claim provider behavior or production readiness.