---
title: "Model policy: dispatch integration, modelDecision evidence and policy snapshot lifecycle"
priority: medium
authoredBy: personalpt owner (via Claude Code)
fromRepository: personalpt
dependsOn:
  - WI-0334
  - WI-0335
---

## What is wanted

Connect the policy to dispatch and make every decision traceable:

- the single bounded model-selection interface used by `sdlc work-item dispatch agents`, which resolves and compiles the policy and module into one immutable snapshot per classification;
- the `modelDecision` record (schema, model, source, rule, reason, allowlisted inputs, provenance) for every eligible planner or implementer start, including `model: null`, in `--json` and in the text output;
- the lifecycle: a valid change applies to the next classification; an invalid selected policy keeps the last valid snapshot with a `config-invalid` attention entry; no fall-through to a lower layer; cold-start blocks planner and implementer starts only;
- the updates to the public schemas, the configuration key registry, the documentation (SKILL.md's model rule and the score schema's statement that custom keys change no model) and fixtures.

Other agent roles, provider calls, unrelated orchestration and agent definitions do not change. Records that WI-0294 and related requirements depend on are identified by inspection, and a link is recorded only where there is an actual conflict.

## Why

This is where the policy starts to decide launches, so the decision, its evidence and its lifecycle must be complete and tested together.

## Design

_The design is in request A; see the reference in the dependency note above._

This request depends on request C (evaluator and compatibility) and request D (function worker and read capability). The shared design (policy file, `when` operators, resolution order, the function, context, decision evidence, lifecycle and compatibility) is in `.docs/work-items/WI-0332/work-item-request.md` on master, section "Design". Read it before planning; it is not repeated here. This request changes only what is listed below.

## Requirements in this request

### REQ_010 decision-evidence

Emit modelDecision for every planner/implementer candidate start that is eligible to launch, including model:null delegation, in updated dispatch agents --json and concise text. Record schema/version, model, source (upgrade/rule/function/default), rule or null, public reason, safe inputs and provenance (policy source, policy digest, module digest or null, context digest, source and policy commit identities); when overridden retain declarative decision. Track rule predicates actually evaluated and function reads of allowlisted scalar leaves, including missing observations as null; never persist request text, score rationales, file contents, raw configuration, secrets, or unfiltered exceptions in inputs. Function reasons are contractually public-safe; validate length/control characters and document that arbitrary trusted text cannot be guaranteed secret-free. Report sanitized failure diagnostics separately for blocked starts. Define canonical serialization for digests and stable ordering; context digest covers canonical data context, with pinned source commit identifying possible reads.

### REQ_011 policy-lifecycle

Resolve and compile policy and module as an atomic immutable snapshot per dispatch classification. A valid change applies to the next classification, including running sessions, never retroactively to classified entries already launched; a launch consumes the decision from its classification and does not re-evaluate. If an explicit or conventional selected policy becomes invalid, retain the last valid snapshot for that repository/session, including original module bytes and resolved policy-affecting settings, raise config-invalid attention with diagnostics, and do not silently fall through to a lower-precedence policy. On cold startup with no last valid snapshot, block affected planner/implementer starts; unrelated roles remain unchanged. Unsetting an explicit policy setting or deleting a conventional policy with no explicit setting resolves the next applicable layer/built-in; deleting a still-explicitly-configured file is invalid. Runtime function errors are not configuration reload fallback. Concurrent classifications use coherent independent pinned snapshots.

### REQ_012 integration-and-delivery

Integrate the resolver, compiler, context builder, evaluator, worker executor and recorder behind a bounded model-selection interface used by dispatch, without changing other agent roles, provider calls, unrelated orchestration or agent definitions. Update public schemas, config-policy key registry, documentation and fixtures. Identify exact existing WI-0294 and related config requirements by repository inspection and record canonical amends/supersedes links only for actual conflicts before implementation acceptance; do not invent references. Tests run entirely with temporary repos and sdlc homes, deterministic records and fake launch/provider boundaries.

## Acceptance criteria

- **REQ_010_AC_001.** JSON dispatch schema validates decisions for rule, upgrade, default, function override and null delegation; each includes provenance, source, selected rule or null, reason and safe inputs; overridden decisions retain the original declarative decision; text shows source and rule without changing launch semantics.
- **REQ_010_AC_002.** Inputs contain exactly allowlisted scalar paths actually observed by evaluated predicates and function reads, including missing as null; short-circuited or unevaluated rules are not included. Request, rationale, file content, full configuration and raw error sentinels are absent from automatic outputs; function reason constraints and public-text responsibility are documented.
- **REQ_010_AC_003.** With identical pinned context, policy/module bytes, resolved settings and pure extension, ten repeated evaluations yield identical decisions and canonical digests; changed policy/module/context changes its corresponding digest. Volatile timing and diagnostics outside the decision are not required to be byte-identical.
- **REQ_011_AC_001.** Valid edit, unsetting a configured path, or deleting a conventional policy with no explicit setting changes the next classification to the newly selected policy/layer; already launched entries retain their prior decision. An edit between classification and launch does not mutate that classified entry or invoke its function again.
- **REQ_011_AC_002.** Malformed reload or unauthorized/missing explicitly configured module/file raises config-invalid and retains last valid snapshot with original bytes/settings; cold invalid startup blocks affected starts with no lower-layer fallback. A corrected policy clears attention on next classification; a runtime function failure yields needs-user, not last-valid fallback.
- **REQ_011_AC_003.** Concurrent classifications using different commits and policies never combine policy bytes, module bytes, context values or launch decisions across snapshots; policy and data commit identities remain correct.
- **REQ_012_AC_001.** Planner and implementer dispatch paths use the shared model-selection boundary across all five stages; other roles retain their previous effective model and launch behavior and have no function invocation or new policy requirement.
- **REQ_012_AC_002.** The complete schema tree and new policy/dispatch examples pass repository schema validation; the feature documentation covers path authority, grammar, context, migration, trusted extension limitations, timeout, decisions and reload behavior. Planning checks prior authoritative WI-0294/config requirements and records exact amendment links for any conflicts before implementation acceptance.
- **REQ_012_AC_003.** The automated suite uses isolated temporary repo and sdlc-home directories, mocked launch/provider boundaries, no live agents or real home configuration; all required strategy cases pass in the repository test runner and fixtures are cleaned on success/failure.

## Test cases (proposals; the planner writes the concrete cases)

The strategy gave one case per acceptance criterion. Titles were generic; the planner must make each case concrete with its own fixture data and assertions. Inspection cases need a named checklist.

- **TC-010-001** (component, evidence component): JSON dispatch schema validates decisions for rule, upgrade, default, function override and null delegation; each includes provenance, source, selected rule or null, reason and safe inputs; overridden decisions retain the original declarative decision; text shows source and rule without changing launch semantics. Fixtures: FIX-010.
- **TC-010-002** (component, evidence component): Inputs contain exactly allowlisted scalar paths actually observed by evaluated predicates and function reads, including missing as null; short-circuited or unevaluated rules are not included. Request, rationale, file content, full configuration and raw error sentinels are absent from automatic outputs; function reason constraints and public-text responsibility are documented. Fixtures: FIX-010.
- **TC-010-003** (unit, evidence unit): With identical pinned context, policy/module bytes, resolved settings and pure extension, ten repeated evaluations yield identical decisions and canonical digests; changed policy/module/context changes its corresponding digest. Volatile timing and diagnostics outside the decision are not required to be byte-identical. Fixtures: FIX-010.
- **TC-011-001** (integration, evidence integration): Valid edit, unsetting a configured path, or deleting a conventional policy with no explicit setting changes the next classification to the newly selected policy/layer; already launched entries retain their prior decision. An edit between classification and launch does not mutate that classified entry or invoke its function again. Fixtures: FIX-011.
- **TC-011-002** (integration, evidence integration): Malformed reload or unauthorized/missing explicitly configured module/file raises config-invalid and retains last valid snapshot with original bytes/settings; cold invalid startup blocks affected starts with no lower-layer fallback. A corrected policy clears attention on next classification; a runtime function failure yields needs-user, not last-valid fallback. Fixtures: FIX-011.
- **TC-011-003** (integration, evidence integration): Concurrent classifications using different commits and policies never combine policy bytes, module bytes, context values or launch decisions across snapshots; policy and data commit identities remain correct. Fixtures: FIX-011.
- **TC-012-001** (integration, evidence integration): Planner and implementer dispatch paths use the shared model-selection boundary across all five stages; other roles retain their previous effective model and launch behavior and have no function invocation or new policy requirement. Fixtures: FIX-012.
- **TC-012-002** (inspection, evidence inspection): The complete schema tree and new policy/dispatch examples pass repository schema validation; the feature documentation covers path authority, grammar, context, migration, trusted extension limitations, timeout, decisions and reload behavior. Planning checks prior authoritative WI-0294/config requirements and records exact amendment links for any conflicts before implementation acceptance. Fixtures: FIX-012.
- **TC-012-003** (integration, evidence integration): The automated suite uses isolated temporary repo and sdlc-home directories, mocked launch/provider boundaries, no live agents or real home configuration; all required strategy cases pass in the repository test runner and fixtures are cleaned on success/failure. Fixtures: FIX-012.

## Fixtures



Every test uses temporary repositories and sdlc homes, deterministic records and fake launch and provider boundaries. No test runs a real agent, uses provider credentials, or reads the owner's configuration.

## Out of scope

- Do not implement or claim a sandbox for arbitrary malicious extension code.
- Do not change other agent model selection or agent definition selection.
- No extends, per-item policy overrides, queue-wide analysis, cost/token budgets, or policy editing UI/commands that do not already exist.
- Do not run real agents or providers as part of testing or access owner configuration.

- Keying the reviewer, strategy reviewer, scope-request reviewer, integrator, scorer or any other role.
- Cost or token budgets, per-item policy overrides, queue-wide analysis, and the `sdlc config set` command.
- Any real agent or provider run in tests.

## How we know it is done

- Every acceptance criterion above holds, and each listed test case has a passing test or a documented inspection.
- The gates pass: `yarn typecheck`, `yarn build`, `yarn test`, `yarn test:integration`.
- Every public schema this request adds or changes validates its fixtures.
- Any documentation of behaviour this request changes (SKILL.md, README, schemas' descriptions) is corrected in the same change.
- Dispatch output for the golden fixture set is unchanged in effective model, agent definition, eligibility and delegation, and the `modelDecision` records validate against their schema.
