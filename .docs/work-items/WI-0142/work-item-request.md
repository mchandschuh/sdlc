---
title: Allow dependsOn to name work items in other repositories with global references
priority: high
---

Depends on WI-0138 (the repository registry that install.mjs writes to ~/.sdlc/config.json and the
`sdlc --repository <name>` option): it is the only way to find another repository's local checkout.

## Planning instruction: split if too large

This request touches the work-item schema, validation, two dispatch classifiers, `work-item next`, three
response contracts, four agent definitions, and SKILL.md. If the plan exceeds the `moderate` budget
(6 requirements, 15 test cases), plan only the first slice in this work item and file every remaining
slice with `sdlc work-item new` before committing the plan. Each filed request must stand alone (its own
"Observed need", "Required behavior" and "Scope limits", citing this work item), and each slice's own
planner declares `dependsOn` between the slices. Record the split, and the reason for it, in the planning
commit's Decisions section. A suggested split, not binding:

1. Schema, validation, and the identity of a dependency (sections A and B below).
2. `work-item next` and both dispatch classifiers, with their response contracts (sections C and D).
3. Agent definitions and SKILL.md wording that is not already updated with slices 1 and 2 (section E).

Every slice that changes behavior updates SKILL.md for that behavior in the same slice.

## Observed need

Work in ~/src/github/llm, which uses the sdlc orchestrator, has to wait for sdlc work items (WI-0138,
WI-0140, WI-0141). That cannot be declared today:

- `dependsOn` in `schemas/work-item/v3/work-item.schema.json` accepts only `^[A-Z]{1,10}-[0-9]+$`, always
  meaning the current repository. WI-0085 (active) copies the same definition into
  `schemas/work-item/v4/work-item.schema.json`.
- Both repositories number their items `WI-####`, so a bare ID can never name the other repository's
  item, and a dependency written that way would silently resolve to the wrong one.
- The global reference format already exists: `schemas/common/v1/sdlc-reference.schema.json`
  (`https://schemas.handschuh.dev/sdlc/reference/v1`), work-item form
  `sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`, for example
  `sdlc://repo/github.com%2Fmchandschuh%2Fsdlc/WI-0140#work-item.json%23work-item/WI-0140`. The repository
  ID comes from `repositoryIdentifier` in `src/core/global-reference.ts`: the normalized origin URL,
  otherwise `local/<basename of the repository root>`.
- `resolveLocal` in `src/core/reference-resolution.ts` rejects every global reference whose repository
  is not the current one ("Global reference belongs to repository X, not Y").

## Where dependsOn is used today (each needs an explicit decision in the plan)

| Area | File | Current behavior | Risk with a global entry |
| --- | --- | --- | --- |
| Schema | `schemas/work-item/v3/work-item.schema.json`, v4 on the WI-0085 branch | bare-ID pattern, `uniqueItems` | rejected; `uniqueItems` compares raw strings |
| Declared entries | `src/core/work-item-dependencies.ts` `declaredDependencies` | keeps only entries matching the bare pattern, silently drops the rest | **fails open**: `work-item next` would treat an item with only global dependencies as unblocked |
| Validation | same file, `validateWorkItemDependencies` (called from `src/core/work-item-validation.ts`) | resolves each entry with `resolveReference`, requires `.docs/work-items/<id>/work-item.json`; depth-first cycle detection keyed by bare ID | skips non-matching entries (`continue`); graph nodes are bare IDs, so `WI-0140` in llm and `WI-0140` in sdlc would be the same node |
| Selection | `src/core/work-item-next.ts` `selectNextWorkItem` / `nextWorkItem` | statuses from the current repository's discovery, which reads the **working tree** | foreign statuses are not discovered at all |
| Dispatch (CLI) | `src/core/work-item-dispatch.ts` `classifyWorkItem` | reads `${WORK_ITEMS}/${dependency}/work-item.json` on the **primary branch** via git; blocks `implement` and `rework` | builds a path from the raw string: **fails closed** forever with a misleading reason |
| Dispatch (interim script) | `.claude/scripts/sdlc-dispatch-preview.mjs` (lines ~474-507) | duplicate of the CLI logic; it is what sdlc-claude-entry runs today. WI-0119 retires it | same as above; both must change unless WI-0119 lands first |
| Pre-commit hook | `scripts/git_hooks.mjs` runs `work-item validate` for every staged work item | | a commit in llm would read the sdlc checkout; on a machine without it, an unresolvable foreign dependency would block the commit |
| `work-item next` contract | `schemas/sdlc-cli-work-item-next/v2` | `blockedBy[].workItemId` has the bare pattern | a global entry cannot be reported; closed contract needs a new version or a new field |
| Dispatch contract | `schemas/sdlc-cli-work-item-dispatch/v1` | blocked item `dependsOn: string[]` (no pattern), item `workItemId` bare pattern | strings fit, but the description says "on the primary branch" |
| Validation report | `references` entries at `$.dependsOn[<i>]`, category `target`; `pending` exists and does not fail validation | | needs a category for "foreign repository not available" |
| Agents | `sdlc-planner.md` step 2 ("compare with every other work item that is not complete, on the primary branch"), `sdlc-implementer.md` precondition, `sdlc-integrator.md` integrate precondition ("complete on the primary branch"), `sdlc-steward.md` ("never prescribe dependsOn") | all assume one repository | wording must say "its own repository's primary branch"; the planner must know how to declare a foreign dependency |
| SKILL.md | command table (`work-item next`), section 5 "work item declares ... dependsOn" | single-repository wording | must document both forms and the resolution rule |
| Tests | `tests/work-item-dependencies.test.ts`, `tests/work-item-next.test.ts`, `tests/work-item-dispatch.test.ts`, `tests/claude-entry-dispatch.test.ts`, `tests/support/work-item-fixture-repository.ts`, `tests/fixtures/work-items/WI-0055/work-item.json`; `tests/live-work-items-guard.test.ts` pins the dependency test-case names (`dependencyCase(...)`) | | renamed or added cases must keep the guard consistent |

Out of scope: task-envelope `dependsOn` (`src/core/dependency-graph.ts`, `task linearize`, `task next`),
which lists task identifiers inside one work item.

## Required behavior

### A. Schema and declared entries
- A `dependsOn` entry is either a bare work-item ID (unchanged: the current repository) or a global
  reference in the `sdlc/reference/v1` work-item form whose file is `work-item.json` and whose selector is
  `work-item/<the same WI>`. The work-item schema references the global reference definition (with the
  narrower work-item-definition constraint) instead of copying its pattern. Every other global form is
  rejected at `$.dependsOn[<index>]`.
- The change is made in the latest work-item schema version on the primary branch when planning starts.
  If WI-0085's v4 has landed, that is v4; v3 records keep their current contract. Decide and record
  whether this work item depends on WI-0085.
- `declaredDependencies` and every caller stop dropping entries silently: an entry that is not a valid
  form is a finding, never "no dependency".

### B. Identity, resolution, and validation
- A dependency's identity is the pair (repository ID, work-item ID). A bare ID inside a record means the
  repository that holds that record, so a bare ID in a foreign record names that foreign repository.
  Cycle detection, duplicate detection, and self-dependency checks use this identity. A global reference
  to the current repository and the bare ID of the same item are duplicates. Percent-encoding is
  canonicalized before comparison.
- A global reference to the current repository resolves exactly as the bare ID does.
- A global reference to another repository is resolved through the WI-0138 registry: find the registered
  checkout whose `repositoryIdentifier` equals the reference's repository ID, and read
  `.docs/work-items/<WI>/work-item.json` from that repository's primary branch (`main` or `master`), not
  its working tree.
- Decide and document what validation reports for an unavailable foreign repository (not registered,
  checkout missing, primary branch unreadable) versus a foreign repository that is available but has no
  such work item or only a request. Recommended: the unavailable case uses the existing `pending`
  category, so validation and the pre-commit hook do not fail on a machine without the other checkout;
  a missing or request-only foreign item fails like a missing local one.
- Cycle detection follows foreign dependencies as far as they resolve, reads each record once, and
  reports cycle paths with repository-qualified nodes when they cross repositories.
- Decide whether `ref resolve` / `resolveReference` gains foreign-repository resolution for the
  work-item form (and so becomes the single resolver dependsOn uses) or whether dependency resolution
  gets its own function. Either way, other reference fields keep their current behavior.

### C. `work-item next`
- A foreign dependency is satisfied only when its `work-item.json` on the foreign primary branch has
  `status: complete`; an unavailable foreign repository or missing item blocks, with a reason.
- Blockers report the dependency as declared (bare ID or global reference) and its status. Because
  `sdlc-cli-work-item-next/v2` is a closed contract whose `blockedBy[].workItemId` has the bare pattern,
  add a new contract version (or an added field in a new version) and keep v2 unchanged.
- Note the existing inconsistency: `next` reads local statuses from the working tree while dispatch reads
  the primary branch. Decide whether to align local reads; foreign reads always use the primary branch.

### D. Dispatch classification
- `src/core/work-item-dispatch.ts` and `.claude/scripts/sdlc-dispatch-preview.mjs` (unless WI-0119 has
  removed it) classify an item `blocked` while any dependency, local or foreign, is not complete, with the
  declared entry in `dependsOn` and a reason naming why (incomplete, missing, unavailable repository).
  They never build a file path from an unparsed entry.
- Update the `sdlc-cli-work-item-dispatch/v1` descriptions (or version) so "complete" means "on the
  primary branch of the dependency's own repository".
- The dispatcher runs often; read each foreign repository's records with as few git processes as the
  local reads use (see WI-0091), and do not fetch.

### E. Agents and documentation
- `sdlc-planner.md` step 2: dependencies may name work items in other registered repositories; declare
  them in the global form; never write a bare ID for another repository's item.
- `sdlc-implementer.md` and `sdlc-integrator.md` preconditions: "complete on the primary branch of its own
  repository".
- SKILL.md: both forms, identity, resolution through the registry, the unavailable-repository rule, and
  the new `next` contract.

## Scope limits
- No network access and no `git fetch`: only local checkouts named by the registry are read.
- No change to task-envelope `dependsOn` or to how other reference fields resolve.
- No automatic start, ordering, or cross-repository merge coordination beyond `next`/dispatch blocking;
  `work-item start` and merges keep not enforcing dependencies.
- `repositoryIdentifier` keeps its rules; note in the plan that the `local/<basename>` fallback differs in
  linked worktrees for repositories without an origin, and that WI-0090 (active) is changing that file.
- Existing records with bare IDs keep validating unchanged.
