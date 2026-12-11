---
title: "Model policy: contract and resolver (modelPolicy file, layers, precedence, configuration keys)"
priority: medium
authoredBy: personalpt owner (via Claude Code)
fromRepository: personalpt
---

## What is wanted

Add the policy contract and its resolver for planner and implementer model selection:

- the Markdown front-matter policy file, its schema `https://schemas.handschuh.dev/sdlc/model-policy/v1` and its semantic validation with the existing YAML parser;
- the layers and precedence that select exactly one complete policy (committed explicit setting, committed conventional `.sdlc/model-policy.md`, per-user repository setting, user setting, built-in);
- the path rules for policy files and the trust rule for a policy's module (the module is not loaded here; request D loads it);
- the configuration keys `modelPolicy`, `modelFunction.timeoutMs` (default 2000) and `modelFunction.maxTimeoutMs` (default 10000), defaults in `config/defaults.json` and validation through the existing configuration validation.

Nothing in dispatch changes in this request. The resolver returns a validated policy or a refusal.

## Why

Every later request reads the policy this one resolves and validates. Fixing the contract and the precedence first keeps the others from each deciding them.

## Design

### Current facts (from the repository and the bundle, as read in earlier research)

- `planner.model` is read only to compare with `upgradeModel`; a plain planner start carries no model, so `sonnet` from the definition runs. The stronger model's artefacts agree: `planner.model` is reported as unused and must not be activated silently.
- The score record (`work-item-score/v1`) has `complexity`, `risk`, `levelOfEffort` (levels `routine|moderate|high`, each with a rationale) and custom keys matching `^[a-z][A-Za-z0-9]*$`. Its schema text says custom keys change no model; this request changes that text, and SKILL.md with it.
- `work-item.json` has `complexity.{planning,implementation,testing}` (planner ratings). These are distinct from the score's `complexity`; the context keeps the two apart.
- Planner size tiers (SKILL.md): `routine` at most 3 requirements and 8 test cases; `moderate` at most 6 and 15.
- Planner stages read the planning branch; implementer stages (`implement`, `rework`, `resume`) read the primary branch.
- The `yaml` package is already a dependency, so front matter uses the existing parser.

### Proposal

### 4.1 Policy file

Markdown with YAML front matter. The schema is `https://schemas.handschuh.dev/sdlc/model-policy/v1`. The body is free text and is not read.

    ---
    schema: https://schemas.handschuh.dev/sdlc/model-policy/v1
    roles:
      planner:
        default: null              # alias or null; null = no model on the start entry
        upgrade: opus             # alias or null; planner only; used when an upgrade applies
        rules:                    # ordered; first match wins; may be empty
          - name: routine-by-score
            when:
              score.scores.complexity.level: routine
              score.scores.levelOfEffort.level: routine
            model: haiku
          - name: risky-area
            when:
              score.scores.risk.level: high
            model: opus
      implementer:
        default: null
        rules:
          - name: routine-by-score
            when:
              score.scores.complexity.level: routine
              score.scores.levelOfEffort.level: routine
            model: haiku
    function:                     # optional, top-level
      module: .sdlc/model-policy.mjs
      export: selectModel
      timeoutMs: 5000             # optional; when absent the configured modelFunction.timeoutMs applies
    ---

Rules: `name` unique within a role, `model` an alias or `null`, `when` required (an empty `when` is true). A file must give both roles. Unknown keys, duplicate YAML keys, YAML tags or aliases, and malformed types are refused.

### 4.2 `when`

- Typed leaves: `score.scores.<key>.level`, `planning.tier`, `planning.complexity.{planning,implementation,testing}`, `planning.{requirements,testCases,acceptanceCriteria,tasks,strategyRounds}.count`, `planning.upgraded`, `role`, `stage`, `round`.
- A scalar is strict typed equality; a non-empty list is membership; `{min, max}` are inclusive finite numeric bounds; `{not: scalar}` is typed inequality; `{exists: true|false}` tests a non-null leaf.
- Entries in one `when` are ANDed. `any`, `all` and `not` are reserved over nested `when` blocks, to four levels of nesting.
- Missing or null leaves fail equality, membership, bounds and `not`. `exists: false` holds.

### 4.3 Resolution, per candidate start entry

1. For an upgraded planner (the existing predicate: planner-requested upgrade, or the failed-round threshold), a present `upgrade` (alias or null) is chosen before any rule. A missing `upgrade` falls through to rules.
2. Otherwise the first rule whose `when` holds gives the model.
3. Otherwise `default`.
4. If a `function` is declared, it runs once for the entry, after steps 1 to 3, and receives the declarative decision. `undefined` keeps it; `{model, reason}` replaces it. It may override an upgrade, including with `null`.

### 4.4 The function

- Export `selectModel(context, decision)`; sync or async. `context` is deep-frozen; `decision` is `{model, source, rule, reason}`.
- Return `undefined`, or exactly `{model, reason}` with `model` an alias or `null`, and `reason` a non-empty trimmed string up to 512 characters with no control characters.
- `context.read(path)` is asynchronous and read-only. It returns `Promise<string|undefined>` for a repository-relative UTF-8 regular Git blob at the pinned stage commit. Absolute paths, parent traversal, symlinks, directories, submodules, binary files and paths outside the repository are rejected. Other work items' records are excluded.
- The function runs in a worker with a budget. The budget is `function.timeoutMs` when the policy sets it, otherwise `modelFunction.timeoutMs` from configuration (default 2000). Either value must be an integer from 1 to `modelFunction.maxTimeoutMs` (default 10000); otherwise the policy or configuration is refused at load time. Reads count against the budget. No timeout value is written in code.
- The module is pure by contract: no external I/O, writes, clock, randomness or background work. Workers do not enforce filesystem or network isolation, and the request must say so plainly: this is trusted code running in the owner's account, not a sandbox.
- Self-contained ESM. Only Node built-ins may be imported, and only as the purity rule allows.

### 4.5 Context (`model-selection-context/v1`)

Role, stage, round (non-negative), work-item metadata and request, the full validated score record or null, the planning object or null, the primary and planning branch names, the pinned source and trusted-policy commits, the non-secret configuration projection (aliases and upgrade settings), and `read`. Missing stage data is `null`; a dynamic score key that is absent resolves as missing.

Counts and provenance (from the stronger model's counting rules): each count carries its source path, schema version and commit; duplicate IDs or malformed arrays are invalid, not counted; a missing or not-yet-defined record is `null`.

### 4.6 Decision evidence

Each eligible candidate start, including `model: null` delegation, gets a `modelDecision` in `sdlc work-item dispatch agents --json` and a concise text line:

    "modelDecision": {
      "schema": "model-decision/v1",
      "model": "haiku" | null,
      "source": "upgrade" | "rule" | "default" | "function",
      "rule": "routine-by-score" | null,
      "reason": "...",
      "inputs": { "score.scores.complexity.level": "routine", ... },
      "provenance": { "policySource": "...", "policyDigest": "...", "moduleDigest": "..." | null, "contextDigest": "...", "sourceCommit": "...", "policyCommit": "..." }
    }

`inputs` holds only allowlisted scalar leaves that were evaluated or read, with `null` for missing observations. Request text, score rationales, file contents, raw configuration and unfiltered exception text are never recorded. A function's reason is public-safe by contract, and the request says that arbitrary trusted text cannot be guaranteed secret-free.

### 4.7 Lifecycle

- Policy and module are resolved and compiled into one immutable snapshot per dispatch classification. A launch consumes its classification's decision and does not re-evaluate.
- A valid change applies to the next classification, including in running sessions; it never changes entries already launched.
- If the selected policy becomes invalid, the last valid snapshot stays in force for that repository and session, and a `config-invalid` attention entry carries the diagnostics. There is no silent fall-through to a lower layer.
- With no valid snapshot at cold start, planner and implementer starts are blocked; other roles are unaffected.

### 4.8 Compatibility

- With no policy file, the built-in policy applies: planner and implementer `default: null`, the WI-0294 rule for `routine` complexity and `routine` levelOfEffort giving `haiku`, and `upgrade` from `planner.upgradeModel`. Golden outputs from the current build must match in effective model, agent definition, eligibility and delegation. Additive metadata and text explanations are allowed.
- Legacy `planner.model` and `planner.upgradeModel` keep their historical behaviour without a policy file. With an explicit policy, the legacy model keys cannot override it, and a diagnostic names the replacement path (`roles.planner.default`, `roles.planner.upgrade`).
- Invalid-record behaviour changes on purpose (fail closed). It is a tested correction, not compatibility.

This is the first request; the other four depend on it.

## Requirements in this request

### REQ_001 policy-authority

Provide versioned repository-configurable model selection for planner and implementer starts through Markdown YAML front matter at modelPolicy. Resolve a complete policy, never merge rules or roles. A committed explicit setting wins, then a committed conventional .sdlc/model-policy.md, then per-user repository setting, then user setting, then the built-in policy. Resolve committed paths relative to the repository root at the trusted primary commit; user paths may be repository-relative or absolute under explicit user control. No per-item override.

### REQ_002 policy-contract

Define and publish https://schemas.handschuh.dev/sdlc/model-policy/v1 JSON Schema plus semantic validation using the existing YAML front-matter parser. The document has schema URI, roles.planner and roles.implementer; each role requires default (alias or null) and ordered rules (possibly empty); planner alone permits optional upgrade (alias or null). Each rule requires unique name, when and model (alias or null). An optional top-level function has module, export and optional timeoutMs. Model aliases are sonnet, opus, haiku, fable. Reject duplicate YAML keys, unsupported tags/aliases, unknown properties and malformed types. Document the contract and register schemas in the existing validation tooling.

## Acceptance criteria

- **REQ_001_AC_001.** With no explicit setting or committed conventional policy, the built-in policy is selected; with each supported layer populated separately, that layer is selected; when all layers are populated, committed explicit > committed conventional > per-user repository > user > built-in determines the sole complete policy.
- **REQ_001_AC_002.** A selected file replaces the entire built-in policy, requires both roles, and ignores Markdown body content. extends, per-work-item modelPolicy overrides, and attempts by user layers to override an applicable committed policy do not alter the team decision; unsupported keys are rejected, not silently merged.
- **REQ_001_AC_003.** Committed policy paths are relative regular tracked files; user paths may also be absolute regular files. Reject parent traversal segments, directory paths, symlinks including ancestor components, and path escapes. The resolver never reads policy code from an untrusted planning or work-item ref.
- **REQ_002_AC_001.** Valid front matter including null defaults/models, empty rules, planner upgrade and top-level function parses and validates against the registered schema; missing roles or defaults, invalid alias, duplicate rule name within a role, role-level function, implementer upgrade, unknown key, missing schema URI, duplicate YAML key, unsupported tags/aliases and malformed YAML are rejected with file and offending key/rule when applicable.
- **REQ_002_AC_002.** Unknown context paths, nonconforming custom score keys, unsupported operators, mixed or empty equality lists, incompatible operand types, nonfinite or reversed range bounds, empty any/all arrays and nesting deeper than four logical levels fail at load time with the rule name and path/operator. Valid custom score level paths are accepted even if currently absent.
- **REQ_002_AC_003.** The published schema, policy examples, score schema documentation and dispatch schema agree with the runtime: custom score levels and planning metrics can affect selection; risk-first examples cannot accidentally select the cheaper routine rule before high risk.

## Test cases (proposals; the planner writes the concrete cases)

The strategy gave one case per acceptance criterion. Titles were generic; the planner must make each case concrete with its own fixture data and assertions. Inspection cases need a named checklist.

- **TC-001-001** (component, evidence component): With no explicit setting or committed conventional policy, the built-in policy is selected; with each supported layer populated separately, that layer is selected; when all layers are populated, committed explicit > committed conventional > per-user repository > user > built-in determines the sole complete policy. Fixtures: FIX-001.
- **TC-001-002** (component, evidence component): A selected file replaces the entire built-in policy, requires both roles, and ignores Markdown body content. extends, per-work-item modelPolicy overrides, and attempts by user layers to override an applicable committed policy do not alter the team decision; unsupported keys are rejected, not silently merged. Fixtures: FIX-001.
- **TC-001-003** (integration, evidence integration): Committed policy paths are relative regular tracked files; user paths may also be absolute regular files. Reject parent traversal segments, directory paths, symlinks including ancestor components, and path escapes. The resolver never reads policy code from an untrusted planning or work-item ref. Fixtures: FIX-001.
- **TC-002-001** (component, evidence component): Valid front matter including null defaults/models, empty rules, planner upgrade and top-level function parses and validates against the registered schema; missing roles or defaults, invalid alias, duplicate rule name within a role, role-level function, implementer upgrade, unknown key, missing schema URI, duplicate YAML key, unsupported tags/aliases and malformed YAML are rejected with file and offending key/rule when applicable. Fixtures: FIX-002.
- **TC-002-002** (unit, evidence unit): Unknown context paths, nonconforming custom score keys, unsupported operators, mixed or empty equality lists, incompatible operand types, nonfinite or reversed range bounds, empty any/all arrays and nesting deeper than four logical levels fail at load time with the rule name and path/operator. Valid custom score level paths are accepted even if currently absent. Fixtures: FIX-002.
- **TC-002-003** (inspection, evidence inspection): The published schema, policy examples, score schema documentation and dispatch schema agree with the runtime: custom score levels and planning metrics can affect selection; risk-first examples cannot accidentally select the cheaper routine rule before high risk. Fixtures: FIX-002.

## Fixtures



Every test uses temporary repositories and sdlc homes, deterministic records and fake launch and provider boundaries. No test runs a real agent, uses provider credentials, or reads the owner's configuration.

## Out of scope

- Do not implement or claim a sandbox for arbitrary malicious extension code.
- Do not change other agent model selection or agent definition selection.
- No extends, per-item policy overrides, queue-wide analysis, cost/token budgets, or policy editing UI/commands that do not already exist.
- Do not run real agents or providers as part of testing or access owner configuration.

- Evaluating rules, building the context, running a function, and any change to dispatch output (requests B to E).
- Adding the `modelPolicy` key to the committed team file of any repository. Registering the key is in scope; setting it anywhere is not.
- The `sdlc config set`, `get` and `unset` commands, which are a separate feature.

## How we know it is done

- Every acceptance criterion above holds, and each listed test case has a passing test or a documented inspection.
- The gates pass: `yarn typecheck`, `yarn build`, `yarn test`, `yarn test:integration`.
- Every public schema this request adds or changes validates its fixtures.
- Any documentation of behaviour this request changes (SKILL.md, README, schemas' descriptions) is corrected in the same change.
- The resolver's output for each layer combination is checked by the test cases listed above, and the schema for `model-policy/v1` is published and validates its fixtures.
