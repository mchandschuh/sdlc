---
title: "Model policy: stage context and canonical planning counts"
priority: medium
authoredBy: personalpt owner (via Claude Code)
fromRepository: personalpt
dependsOn:
  - WI-0332
---

## What is wanted

Build the versioned stage context `model-selection-context/v1` from pinned, authoritative records, and compute the canonical counts the policy rules can select on:

- the context fields (role, stage, round, work item metadata and request, the validated score record or null, the planning object or null, branch names, pinned source and policy commits, the non-secret configuration projection);
- requirement, acceptance-criteria, test-case, task, strategy-round and declined-round counts, each with its source path, schema version and commit;
- the rule that a missing or unfinished record gives `null`, never `0`.

The context is built and tested here; no rule is evaluated and dispatch output does not change.

## Why

The rules of request C and the explanation of request E need these values, derived one way and pinned to a commit.

## Design

_The design is in request A; see the reference in the dependency note above._

This request depends on request A (policy contract and resolver), `WI-0332`. The shared design (policy file, `when` operators, resolution order, the function, context, decision evidence, lifecycle and compatibility) is in `.docs/work-items/WI-0332/work-item-request.md` on master, section "Design". Read it before planning; it is not repeated here. This request changes only what is listed below.

## Requirements in this request

### REQ_004 stage-context

Build a versioned model-selection-context/v1 from pinned authoritative SDLC records, not mutable working-tree state. Provide role, stage (plan, plan-revise, implement, rework, resume), nonnegative round, workItem metadata and request, full validated score record or null, planning object or null, primaryBranch/planningBranch and pinned source and trusted-policy commit identities, selected nonsecret configuration projection (model aliases and upgrade settings), and the mediated read capability. Score retains scoredBy, scoredAt and scores.<key>.{level,rationale}; planning retains tier, complexity, counts and source identifiers, strategyRounds.count/declinedRounds, upgraded. Each role/stage reads the planning ref for planner starts and the primary ref for implementer starts, including merged planning records. Missing stage fields are null (dynamic absent score keys resolve as missing); missing records are not inferred as routine. Validate records using their registered schema versions; distinguish absent from malformed/ambiguous.

### REQ_005 canonical-counts

Calculate requirements.count from work-item.json requirements.items, acceptanceCriteria.count from the sum of each requirement acceptanceCriteria array length, testCases.count from the authoritative selected test-strategy result.testCases (including required and recommended cases), and tasks.count from canonical task envelopes for this item. Resolve the current authoritative strategy through existing task routing/lifecycle at the pinned ref; do not count superseded or historical strategies again. Count strategy rounds and declined round IDs from authoritative orchestration round records; use the existing planner tier/upgrade determination. Validate unique IDs and record source path(s), schema version and commit for each count. A missing authoritative record or not-yet-defined strategy yields null, not zero; a valid empty collection yields zero only where schema permits it. Do not add duplicate count fields to work-item records.

## Acceptance criteria

- **REQ_004_AC_001.** For plan and plan-revise, score/work-item/planning artifacts are taken from the pinned planning commit; for implement, rework and resume, from the pinned primary commit. Conflicting files on other refs or in the worktree cannot change the context; refs and commits reported identify the actual source.
- **REQ_004_AC_002.** The context retains full validated score metadata and custom keys separately from planner complexity. Absent records or optional leaves are null/missing, not routine or zero; schema-invalid, malformed or ambiguous authoritative records produce a stable stage diagnostic and no start. A legitimate zero count and false upgrade state remain present.
- **REQ_004_AC_003.** The function-visible context has the declared version, work-item metadata/request, score and planning metadata, stage identity and only the documented nonsecret resolved configuration projection. No credentials, arbitrary configuration or mutable host handles are supplied.
- **REQ_005_AC_001.** Requirements and acceptance-criteria counts equal array length and the sum of nested criteria respectively, including unequal criteria per requirement. Duplicate IDs or malformed arrays are invalid rather than counted; source paths, schema and commit identify the canonical work-item record.
- **REQ_005_AC_002.** Test-case count uses all entries in the selected authoritative strategy result (required plus recommended) and excludes superseded strategies; an absent or unfinished strategy yields null; an ambiguous selection or invalid result fails the stage rather than choosing arbitrarily. A small-plan rule with routine planning, at most 3 requirements and 8 tests selects haiku at the boundary and not with 4 requirements or 9 tests.
- **REQ_005_AC_003.** Task count, tier, round count, declined round IDs and upgraded state come from the canonical task and orchestration records, without counting unrelated items or duplicate/historical records. Missing optional metrics are null and unavailable upgrade evidence cannot be treated as a successful upgrade trigger.

## Test cases (proposals; the planner writes the concrete cases)

The strategy gave one case per acceptance criterion. Titles were generic; the planner must make each case concrete with its own fixture data and assertions. Inspection cases need a named checklist.

- **TC-004-001** (integration, evidence integration): For plan and plan-revise, score/work-item/planning artifacts are taken from the pinned planning commit; for implement, rework and resume, from the pinned primary commit. Conflicting files on other refs or in the worktree cannot change the context; refs and commits reported identify the actual source. Fixtures: FIX-004.
- **TC-004-002** (component, evidence component): The context retains full validated score metadata and custom keys separately from planner complexity. Absent records or optional leaves are null/missing, not routine or zero; schema-invalid, malformed or ambiguous authoritative records produce a stable stage diagnostic and no start. A legitimate zero count and false upgrade state remain present. Fixtures: FIX-004.
- **TC-004-003** (unit, evidence unit): The function-visible context has the declared version, work-item metadata/request, score and planning metadata, stage identity and only the documented nonsecret resolved configuration projection. No credentials, arbitrary configuration or mutable host handles are supplied. Fixtures: FIX-004.
- **TC-005-001** (unit, evidence unit): Requirements and acceptance-criteria counts equal array length and the sum of nested criteria respectively, including unequal criteria per requirement. Duplicate IDs or malformed arrays are invalid rather than counted; source paths, schema and commit identify the canonical work-item record. Fixtures: FIX-005.
- **TC-005-002** (component, evidence component): Test-case count uses all entries in the selected authoritative strategy result (required plus recommended) and excludes superseded strategies; an absent or unfinished strategy yields null; an ambiguous selection or invalid result fails the stage rather than choosing arbitrarily. A small-plan rule with routine planning, at most 3 requirements and 8 tests selects haiku at the boundary and not with 4 requirements or 9 tests. Fixtures: FIX-005.
- **TC-005-003** (integration, evidence integration): Task count, tier, round count, declined round IDs and upgraded state come from the canonical task and orchestration records, without counting unrelated items or duplicate/historical records. Missing optional metrics are null and unavailable upgrade evidence cannot be treated as a successful upgrade trigger. Fixtures: FIX-005.

## Fixtures



Every test uses temporary repositories and sdlc homes, deterministic records and fake launch and provider boundaries. No test runs a real agent, uses provider credentials, or reads the owner's configuration.

## Out of scope

- Do not implement or claim a sandbox for arbitrary malicious extension code.
- Do not change other agent model selection or agent definition selection.
- No extends, per-item policy overrides, queue-wide analysis, cost/token budgets, or policy editing UI/commands that do not already exist.
- Do not run real agents or providers as part of testing or access owner configuration.

- Evaluating `when` rules and the upgrade predicate (request C).
- Running a function or reading repository files through `context.read` (request D).
- Changing `dispatch agents` output (request E).

## How we know it is done

- Every acceptance criterion above holds, and each listed test case has a passing test or a documented inspection.
- The gates pass: `yarn typecheck`, `yarn build`, `yarn test`, `yarn test:integration`.
- Every public schema this request adds or changes validates its fixtures.
- Any documentation of behaviour this request changes (SKILL.md, README, schemas' descriptions) is corrected in the same change.
- Each count in the context has a source path, schema version and commit in the output of the test fixtures.
