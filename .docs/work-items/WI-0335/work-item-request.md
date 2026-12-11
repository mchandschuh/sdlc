---
title: "Model policy: trusted function worker, module pinning and mediated repository read"
priority: medium
authoredBy: personalpt owner (via Claude Code)
fromRepository: personalpt
dependsOn:
  - WI-0332
  - WI-0333
---

## What is wanted

Run the optional policy function safely and deterministically, with the read capability it may use:

- resolve and pin the module (committed policies: repository-relative `.mjs` at the trusted primary commit; user policies: a user-owned `.mjs` under the sdlc home), materialise its immutable bytes for the snapshot, and reject traversal, symlink ancestors, non-regular files and unapproved roots;
- run `selectModel` in a worker with the budget from `function.timeoutMs` or `modelFunction.timeoutMs` (configuration, bounded by `modelFunction.maxTimeoutMs`), and validate its return: `undefined`, or exactly `{model, reason}`;
- every failure (invalid return, missing export, initialisation error, rejection, throw, timeout, worker failure) gives a stable error code and no start;
- `context.read(path)`: asynchronous, read-only, for UTF-8 regular Git blobs at the pinned stage commit, excluding other work items' records.

This is trusted owner-account code, not a sandbox. The worker does not isolate the filesystem or the network, and the request says so.

## Why

The function is the part of the policy that can do arbitrary analysis, so its loading, budget, failure handling and read access are specified and tested before dispatch calls it.

## Design

_The design is in request A; see the reference in the dependency note above._

This request depends on request A (policy contract and resolver), `WI-0332`, and request B (stage context), which it reads from. The shared design (policy file, `when` operators, resolution order, the function, context, decision evidence, lifecycle and compatibility) is in `.docs/work-items/WI-0332/work-item-request.md` on master, section "Design". Read it before planning; it is not repeated here. This request changes only what is listed below.

## Requirements in this request

### REQ_007 trusted-extension

Support one optional top-level trusted ESM function for both roles; module is a repository-root-relative .mjs path pinned to the trusted primary commit for team policies, or explicitly user-owned .mjs under sdlc home for user policies (repository modules still pinned to trusted primary). Reject traversal, symlink ancestors, nonregular files and unauthorized roots. Materialize immutable module bytes for the selected policy snapshot. V1 requires self-contained module source (no repository-relative/third-party imports or dynamic imports by contract; Node built-ins permitted subject to purity); document that this is trusted owner-account code, not a sandbox, and that workers do not enforce filesystem/network isolation. Require pure, deterministic behavior using supplied inputs and mediated reads; no external I/O, writes, clock, randomness or spawned background work. No promise to prevent intentional violations by trusted code.

### REQ_008 function-execution

Invoke the exported selectModel-style function once per applicable candidate start entry during a dispatch classification, after declarative selection. Accept synchronous or Promise-returning function; await its result within a worker lifetime budget. Pass a read-only/deep-frozen data context and declarative decision {model,source,rule,reason}; the read capability is established inside the worker or via an explicit request protocol, not structured-cloned as a function. Return undefined to keep the decision or exactly {model,reason} (alias/null, nonempty trimmed public-safe reason up to 512 characters without control characters). Invalid returns, missing exports, initialization errors, rejection, throw, timeout and worker failure yield needs-user with stable error code and no start/fallback. Timeout defaults to 2000ms, configurable via timeoutMs integer 1..10000 inclusive. Budget includes worker startup, module initialization, function execution and pending mediated reads; terminate worker and clean resources on success or failure.

### REQ_009 mediated-repository-read

Offer context.read(path) as an asynchronous read-only capability returning Promise<string|undefined> for repository-relative UTF-8 regular Git blobs at the pinned stage commit. Missing path returns undefined; absolute paths, parent traversal, symlinks or symlink ancestors, directories, submodules, invalid UTF-8/binary files and paths outside the repo are rejected. Resolve through immutable Git tree/blob access rather than checkout or shell interpolation. Other work-item records outside the current item are excluded from the capability; ordinary repository source files remain available. No external source is read by the host through this capability. Include reads in the extension time budget; do not log contents.

## Acceptance criteria

- **REQ_007_AC_001.** The selected function module is resolved and snapshotted from the trusted primary commit or explicitly configured sdlc-home location as allowed by policy ownership; work-item ref variants, traversal, symlink ancestry, absolute unapproved module locations and committed references to user-owned modules are rejected or ignored according to provenance rules.
- **REQ_007_AC_002.** Documentation identifies executable policies as trusted code, explains self-contained module and purity constraints, and expressly states that arbitrary writes/network access are not prevented by workers. The supported test harness uses pure fixture modules and never relies on a worker for security isolation.
- **REQ_008_AC_001.** A synchronous or asynchronous valid function can preserve (undefined) or replace the declarative decision with any supported alias or null and a valid reason; it receives immutable context and decision. The function is invoked exactly once per candidate within one classification and not again when launching that classified entry.
- **REQ_008_AC_002.** Invalid alias, missing/blank/oversized/control-character reason, extra or missing return properties, null instead of object, wrong return types, missing export, import/initialization failure, throw, rejected promise and worker exit produce needs-user, an actionable stable error code and zero launches, without silent fallback.
- **REQ_008_AC_003.** Default 2000ms and configurable integer timeout range are enforced across startup, top-level module initialization, invocation and pending reads. A hanging module or function, unresolved Promise or blocked mediated read is terminated; worker and temporary resources are cleaned; unrelated candidates can still complete. Invalid timeout settings fail policy validation.
- **REQ_009_AC_001.** A valid relative text blob resolves at the pinned stage ref, not from the mutable working tree or another branch; missing file returns undefined; source files and current-item records can be read. A branch tip advance after classification starts does not alter reads.
- **REQ_009_AC_002.** Absolute paths, traversal, symlink/ancestor, directory, submodule, binary/invalid UTF-8, other-item record and outside-repository paths are rejected, including platform-specific path separators/drive/UNC forms and NUL. Git arguments are not shell-interpolated. No outside content is returned.

## Test cases (proposals; the planner writes the concrete cases)

The strategy gave one case per acceptance criterion. Titles were generic; the planner must make each case concrete with its own fixture data and assertions. Inspection cases need a named checklist.

- **TC-007-001** (integration, evidence integration): The selected function module is resolved and snapshotted from the trusted primary commit or explicitly configured sdlc-home location as allowed by policy ownership; work-item ref variants, traversal, symlink ancestry, absolute unapproved module locations and committed references to user-owned modules are rejected or ignored according to provenance rules. Fixtures: FIX-007.
- **TC-007-002** (inspection, evidence inspection): Documentation identifies executable policies as trusted code, explains self-contained module and purity constraints, and expressly states that arbitrary writes/network access are not prevented by workers. The supported test harness uses pure fixture modules and never relies on a worker for security isolation. Fixtures: FIX-007.
- **TC-008-001** (integration, evidence integration): A synchronous or asynchronous valid function can preserve (undefined) or replace the declarative decision with any supported alias or null and a valid reason; it receives immutable context and decision. The function is invoked exactly once per candidate within one classification and not again when launching that classified entry. Fixtures: FIX-008.
- **TC-008-002** (component, evidence component): Invalid alias, missing/blank/oversized/control-character reason, extra or missing return properties, null instead of object, wrong return types, missing export, import/initialization failure, throw, rejected promise and worker exit produce needs-user, an actionable stable error code and zero launches, without silent fallback. Fixtures: FIX-008.
- **TC-008-003** (integration, evidence integration): Default 2000ms and configurable integer timeout range are enforced across startup, top-level module initialization, invocation and pending reads. A hanging module or function, unresolved Promise or blocked mediated read is terminated; worker and temporary resources are cleaned; unrelated candidates can still complete. Invalid timeout settings fail policy validation. Fixtures: FIX-008.
- **TC-009-001** (integration, evidence integration): A valid relative text blob resolves at the pinned stage ref, not from the mutable working tree or another branch; missing file returns undefined; source files and current-item records can be read. A branch tip advance after classification starts does not alter reads. Fixtures: FIX-009.
- **TC-009-002** (integration, evidence integration): Absolute paths, traversal, symlink/ancestor, directory, submodule, binary/invalid UTF-8, other-item record and outside-repository paths are rejected, including platform-specific path separators/drive/UNC forms and NUL. Git arguments are not shell-interpolated. No outside content is returned. Fixtures: FIX-009.

## Fixtures



Every test uses temporary repositories and sdlc homes, deterministic records and fake launch and provider boundaries. No test runs a real agent, uses provider credentials, or reads the owner's configuration.

## Out of scope

- Do not implement or claim a sandbox for arbitrary malicious extension code.
- Do not change other agent model selection or agent definition selection.
- No extends, per-item policy overrides, queue-wide analysis, cost/token budgets, or policy editing UI/commands that do not already exist.
- Do not run real agents or providers as part of testing or access owner configuration.

- Calling the function from dispatch (request E), or deciding what the function should return.
- A sandbox for malicious code. The documentation must not claim one.
- Repository-relative or third-party imports inside the module.

## How we know it is done

- Every acceptance criterion above holds, and each listed test case has a passing test or a documented inspection.
- The gates pass: `yarn typecheck`, `yarn build`, `yarn test`, `yarn test:integration`.
- Every public schema this request adds or changes validates its fixtures.
- Any documentation of behaviour this request changes (SKILL.md, README, schemas' descriptions) is corrected in the same change.
- No test or fixture leaves a worker running, writes outside its temporary directories, or reaches the network; the timeout case terminates the worker.
