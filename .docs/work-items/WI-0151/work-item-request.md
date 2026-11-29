---
title: Resolve dependsOn entries that name other repositories' work items through the repository registry
priority: high
---

Split from WI-0142 (Allow dependsOn to name work items in other repositories with global references), whose
planner planned only the first slice and filed the rest. Depends on WI-0138 (the repository registry that
install.mjs writes to ~/.sdlc/config.json and the `sdlc --repository <name>` option) and on WI-0142.

## Observed need

Work in ~/src/github/llm, which uses the sdlc orchestrator, has to wait for sdlc work items (WI-0138,
WI-0140, WI-0141). WI-0142 lets a `dependsOn` entry in work-item/v4 be a global reference in the
`sdlc/reference/v1` work-item form (`sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`),
gives a dependency the identity (repository ID, work-item ID), and resolves a global reference to the
current repository exactly as the bare ID. It deliberately does not read other repositories: until the
WI-0138 registry exists there is no way to find another repository's local checkout, so WI-0142 reports
every dependency on another repository's work item in `work-item validate` with the `pending` category
("foreign repository not available"), and its dependency cycle detection does not follow such entries.

So today, after WI-0142:

- a foreign dependency that names a work item that does not exist, or only a request, in the other
  repository still validates (it is `pending`, never checked);
- cycles that cross repositories are never found;
- the WI-0142 rule "a bare ID inside a record means the repository that holds that record" is only
  exercised for the current repository, because no foreign record is ever read.

`repositoryIdentifier` in `src/core/global-reference.ts` gives the repository ID: the normalized origin
URL, otherwise `local/<basename of the repository root>`. `resolveLocal` in
`src/core/reference-resolution.ts` rejects every global reference whose repository is not the current one.

## Required behavior

- A global reference to another repository is resolved through the WI-0138 registry: find the
  registered checkout whose `repositoryIdentifier` equals the reference's repository ID (percent-encoding
  canonicalized), and read `.docs/work-items/<WI>/work-item.json` from that repository's primary branch
  (`main` or `master`), not its working tree.
- An unavailable foreign repository (not registered, checkout missing, primary branch unreadable) stays
  `pending`, as WI-0142 reports it, so validation and the pre-commit hook do not fail on a machine
  without the other checkout. A foreign repository that is available but has no such work item, or only
  a request, fails like a missing local one.
- A bare ID inside a foreign record names that foreign repository. Cycle detection follows foreign
  dependencies as far as they resolve, reads each record once, and reports cycle paths with
  repository-qualified nodes when they cross repositories.
- Decide whether `ref resolve` / `resolveReference` gains foreign-repository resolution for the work-item
  form (and so becomes the single resolver dependsOn uses) or whether dependency resolution keeps its own
  function, as WI-0142 does. Either way, other reference fields keep their current behavior.
- Update SKILL.md section 5 for this behavior.

## Scope limits

- No network access and no `git fetch`: only local checkouts named by the registry are read.
- No change to `work-item next`, `work-item dispatch` or `.claude/scripts/sdlc-dispatch-preview.mjs`;
  they are a separate slice of WI-0142.
- No change to task-envelope `dependsOn` or to how other reference fields resolve.
- `repositoryIdentifier` keeps its rules; the `local/<basename>` fallback differs in linked worktrees for
  repositories without an origin.
- Records whose `dependsOn` names only the current repository keep validating unchanged.
