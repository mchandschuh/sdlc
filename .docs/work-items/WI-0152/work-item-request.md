---
title: Block work-item next and dispatch on dependencies in other repositories
priority: high
---

Split from WI-0142 (Allow dependsOn to name work items in other repositories with global references), whose
planner planned only the first slice and filed the rest. Depends on WI-0142, and on WI-0151 (the WI-0142
slice that resolves foreign dependsOn entries through the WI-0138 repository registry), for reading
another repository's records.

## Observed need

WI-0142 lets a `dependsOn` entry in work-item/v4 be a global reference in the `sdlc/reference/v1`
work-item form (`sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`), with the identity
(repository ID, work-item ID). The selection and dispatch commands do not handle that yet:

- `work-item next` (`src/core/work-item-next.ts`): after WI-0142 it evaluates an entry that names the
  current repository, bare or global, by that work item's status, but it cannot evaluate a dependency on
  another repository's work item. It does not select such an item and reports it in `findings`, which
  makes the command exit 1. The closed `sdlc-cli-work-item-next/v2` contract cannot report the
  dependency as a blocker: `blockedBy[].workItemId` has the bare pattern `^[A-Z]{1,10}-[0-9]+$`.
- `next` reads local statuses from the working tree, while dispatch reads the primary branch.
- `classifyWorkItem` in `src/core/work-item-dispatch.ts` reads `${WORK_ITEMS}/${dependency}/work-item.json`
  on the primary branch via git for every raw `dependsOn` string, and blocks `implement` and `rework`.
  For a global entry it builds a path from the unparsed string, so the item is blocked forever with a
  misleading reason, even when the entry names a complete work item of the current repository.
- `.claude/scripts/sdlc-dispatch-preview.mjs` (about lines 474-507) duplicates that logic; it is what
  sdlc-claude-entry runs today. WI-0119 retires it.
- `sdlc-cli-work-item-dispatch/v1` describes a blocked item's `dependsOn: string[]` and says "complete"
  means "on the primary branch".

## Required behavior

### `work-item next`
- A foreign dependency is satisfied only when its `work-item.json` on the foreign primary branch has
  `status: complete`; an unavailable foreign repository or a missing item blocks, with a reason.
- Blockers report the dependency as declared (bare ID or global reference) and its status. Add a new
  contract version (or an added field in a new version) and keep `sdlc-cli-work-item-next/v2` unchanged.
  The WI-0142 interim finding for a foreign dependency is replaced by the blocker.
- Decide whether to align local reads with dispatch (primary branch instead of working tree); foreign
  reads always use the primary branch.

### Dispatch classification
- `src/core/work-item-dispatch.ts` and `.claude/scripts/sdlc-dispatch-preview.mjs` (unless WI-0119 has
  removed it) classify an item `blocked` while any dependency, local or foreign, is not complete, with the
  declared entry in `dependsOn` and a reason naming why (incomplete, missing, unavailable repository).
  They never build a file path from an unparsed entry; a global reference to the current repository is
  read as the bare ID.
- Update the `sdlc-cli-work-item-dispatch/v1` descriptions (or version) so "complete" means "on the
  primary branch of the dependency's own repository".
- The dispatcher runs often; read each foreign repository's records with as few git processes as the
  local reads use (see WI-0091), and do not fetch.
- Update the SKILL.md command table (`work-item next`) and section 5 for this behavior, including the new
  `next` contract.

## Scope limits

- No network access and no `git fetch`: only local checkouts named by the WI-0138 registry are read.
- No change to `work-item validate` or to dependency resolution in validation (WI-0142 and WI-0151).
- No automatic start, ordering, or cross-repository merge coordination beyond `next`/dispatch blocking;
  `work-item start` and merges keep not enforcing dependencies.
- No change to task-envelope `dependsOn` (`src/core/dependency-graph.ts`, `task linearize`, `task next`).
- Items whose `dependsOn` has only bare IDs keep their current selection and classification.
