---
title: "Model policy: typed rule evaluator and upgrade/default compatibility"
priority: medium
authoredBy: personalpt owner (via Claude Code)
fromRepository: personalpt
dependsOn:
  - WI-0332
  - WI-0333
---

## What is wanted

Evaluate the policy's rules against the context, with the upgrade and default order, and make the built-in policy reproduce today's model selection:

- the typed `when` operators (scalar equality, membership, inclusive bounds, `not`, `exists`, AND, `any`, `all`, `not`, nesting limit) and the missing-leaf semantics;
- the resolution order for an upgraded planner and for every other start;
- the built-in policy (planner and implementer `default: null`, the WI-0294 routine/routine rule giving `haiku`, `upgrade` from the legacy `planner.upgradeModel`);
- the legacy `planner.model` and `planner.upgradeModel` behaviour, with the diagnostic that names the replacement paths.

The evaluator is a pure function of the context and the policy. Dispatch does not call it yet (request E).

## Why

Keeping the evaluator and the built-in policy separate from dispatch lets the golden comparison with today's output be tested on its own.

## Design

_The design is in request A; see the reference in the dependency note above._

This request depends on request A (policy contract and resolver), `WI-0332`, and request B (stage context and counts). The shared design (policy file, `when` operators, resolution order, the function, context, decision evidence, lifecycle and compatibility) is in `.docs/work-items/WI-0332/work-item-request.md` on master, section "Design". Read it before planning; it is not repeated here. This request changes only what is listed below.

## Requirements in this request

### REQ_003 typed-rule-evaluation

Evaluate ordered first-match rules against actual typed context paths without implicit aliases. Policy-selectable leaves are score.scores.<key>.level; planning.tier; planning.complexity.{planning,implementation,testing}; planning.{requirements,testCases,acceptanceCriteria,tasks,strategyRounds}.count; planning.upgraded; role, stage, round. Score keys match ^[a-z][A-Za-z0-9]*$. A scalar means strict typed equality, nonempty scalar list means membership, min/max inclusive finite numeric ranges, leaf {not: scalar} typed inequality, {exists: boolean} presence of a non-null leaf. A when mapping is AND across entries; any/all/not are reserved logical operators over nested when mappings (maximum four logical nesting levels, root level zero). Empty when is true. Missing/null leaves fail equality, membership, range and leaf not; exists:false succeeds; logical not negates the whole nested truth value. No coercion. A default applies when no rule matches.

### REQ_006 upgrade-and-default-compatibility

Use the existing upgrade predicate (planner-requested upgrade or existing failed-round threshold). For upgraded planner, if policy upgrade is present, select it before any rule; otherwise evaluate normal rules/default. The optional function is the final authority and may override an upgrade, including with null; this is explicit and auditable. Built-in policy preserves WI-0294 routine complexity plus routine effort => haiku for applicable roles and otherwise delegates to the existing definition where dispatch formerly omitted model. Built-in upgrade uses resolved legacy planner.upgradeModel and existing default. Preserve current planner.model behavior (reported unused in draft) rather than activating it silently. Custom policies supersede legacy model keys; document migration to roles.planner.default/upgrade and emit a deprecation/conflict diagnostic without changing selected policy. Config set/get/unset remains a separate feature; register modelPolicy with existing config validation and any already-existing editing surface.

## Acceptance criteria

- **REQ_003_AC_001.** The operator matrix demonstrates strict equality, membership, inclusive min/max and combined bounds, leaf negation, exists, AND, any/all/not, empty when, and four-level nesting; numeric zero is present and counts on bounds match; missing and null leaves fail ordinary predicates and match exists:false, with logical not negating nested truth.
- **REQ_003_AC_002.** First matching rule wins, reversing two matching rules reverses the selected rule and model; no match uses default; explicit null delegates to the agent definition and remains an explained decision. Distinct score and planner complexity values select independently.
- **REQ_006_AC_001.** Golden fixtures captured from pre-change dispatch cover planner/implementer stages, routine/routine, routine/moderate, high risk with routine/routine, missing score and upgrades. Effective model, agent definition, eligibility and legacy model omission/delegation remain equivalent; additive decision metadata and text explanations are permitted. Invalid-record behavior is tested separately as intentional fail-closed correction.
- **REQ_006_AC_002.** Planner request and failed-round threshold independently trigger upgrade; present alias or null upgrade takes precedence over every rule; missing upgrade falls through to rules/default; below threshold does not trigger upgrade; implementer never uses planner upgrade. A valid function can override upgrade, and an undefined result preserves it.
- **REQ_006_AC_003.** Without a policy file, legacy planner.upgradeModel retains historical behavior and planner.model retains historical behavior; with an explicit policy, legacy model settings cannot override it and migration diagnostics/documentation identify the replacement paths. Unsupported config editing commands are not introduced.

## Test cases (proposals; the planner writes the concrete cases)

The strategy gave one case per acceptance criterion. Titles were generic; the planner must make each case concrete with its own fixture data and assertions. Inspection cases need a named checklist.

- **TC-003-001** (unit, evidence unit): The operator matrix demonstrates strict equality, membership, inclusive min/max and combined bounds, leaf negation, exists, AND, any/all/not, empty when, and four-level nesting; numeric zero is present and counts on bounds match; missing and null leaves fail ordinary predicates and match exists:false, with logical not negating nested truth. Fixtures: FIX-003.
- **TC-003-002** (unit, evidence unit): First matching rule wins, reversing two matching rules reverses the selected rule and model; no match uses default; explicit null delegates to the agent definition and remains an explained decision. Distinct score and planner complexity values select independently. Fixtures: FIX-003.
- **TC-006-001** (integration, evidence integration): Golden fixtures captured from pre-change dispatch cover planner/implementer stages, routine/routine, routine/moderate, high risk with routine/routine, missing score and upgrades. Effective model, agent definition, eligibility and legacy model omission/delegation remain equivalent; additive decision metadata and text explanations are permitted. Invalid-record behavior is tested separately as intentional fail-closed correction. Fixtures: FIX-006.
- **TC-006-002** (component, evidence component): Planner request and failed-round threshold independently trigger upgrade; present alias or null upgrade takes precedence over every rule; missing upgrade falls through to rules/default; below threshold does not trigger upgrade; implementer never uses planner upgrade. A valid function can override upgrade, and an undefined result preserves it. Fixtures: FIX-006.
- **TC-006-003** (component, evidence component): Without a policy file, legacy planner.upgradeModel retains historical behavior and planner.model retains historical behavior; with an explicit policy, legacy model settings cannot override it and migration diagnostics/documentation identify the replacement paths. Unsupported config editing commands are not introduced. Fixtures: FIX-006.

## Fixtures



Every test uses temporary repositories and sdlc homes, deterministic records and fake launch and provider boundaries. No test runs a real agent, uses provider credentials, or reads the owner's configuration.

## Out of scope

- Do not implement or claim a sandbox for arbitrary malicious extension code.
- Do not change other agent model selection or agent definition selection.
- No extends, per-item policy overrides, queue-wide analysis, cost/token budgets, or policy editing UI/commands that do not already exist.
- Do not run real agents or providers as part of testing or access owner configuration.

- Calling a function (request D) or changing dispatch output (request E).
- Making `planner.model` effective. It stays reported as unused unless a policy sets it.

## How we know it is done

- Every acceptance criterion above holds, and each listed test case has a passing test or a documented inspection.
- The gates pass: `yarn typecheck`, `yarn build`, `yarn test`, `yarn test:integration`.
- Every public schema this request adds or changes validates its fixtures.
- Any documentation of behaviour this request changes (SKILL.md, README, schemas' descriptions) is corrected in the same change.
- Golden fixtures captured from the current build (planner and implementer; routine/routine, routine/moderate, high risk with routine/routine, missing score, upgrades) match the built-in policy's decisions, except the intentional fail-closed correction for invalid records.
