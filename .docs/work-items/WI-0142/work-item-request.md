---
title: Allow dependsOn to name work items in other repositories with global references
priority: high
---

Depends on WI-0138 (repository registry written by install.mjs; it supplies the local checkout of another repository).

## Observed need

Planning agent-harness work in ~/src/github/llm needs llm work to wait on sdlc work items (WI-0140,
WI-0141). `dependsOn` in work-item.json accepts only a bare `^[A-Z]{1,10}-[0-9]+$` identifier, resolved
under the current repository's `.docs/work-items/`. A dependency on another repository cannot be
declared; and because both repositories number items `WI-####`, a bare ID can silently resolve to the
wrong repository's item. The global reference format already exists
(`schemas/common/v1/sdlc-reference.schema.json`, `https://schemas.handschuh.dev/sdlc/reference/v1`), for
example `sdlc://repo/github.com%2Fmchandschuh%2Fsdlc/WI-0140#work-item.json%23work-item/WI-0140`, but
`resolveLocal` rejects any global reference whose repository is not the current one.

## Required behavior

- `dependsOn` entries accept either a bare work-item ID (unchanged meaning: the current repository) or a
  global work-item reference in the `sdlc/reference/v1` work-item form targeting `work-item.json` and
  `work-item/<id>`. The work-item schema references the global reference definition instead of copying
  its pattern. Other global forms (task entities, other files) are rejected.
- A global reference to the current repository resolves exactly as the bare ID does; listing both for the
  same work item is a duplicate finding.
- A global reference to another repository is resolved through the WI-0138 registry to that repository's
  local checkout, matched by the repository identifier sdlc already derives (`repositoryIdentifier`), and
  read from that repository's primary branch. An unregistered repository, a missing checkout, or a
  missing or request-only work item is an unresolved finding in `work-item validate` naming the reason.
- `work-item next` and the dispatch classification treat a cross-repository dependency as satisfied only
  when that work item is `complete` on the other repository's primary branch; any unresolved
  cross-repository dependency blocks, and is reported with the existing skipped/blocking output.
- Cycle detection follows dependencies across repositories as far as they resolve.
- SKILL.md documents the accepted forms and the resolution rule.

## Scope limits

- No change to how other reference fields resolve global references.
- No network access: only local checkouts named by the registry are read.
- No automatic start or ordering across repositories beyond `next`/dispatch blocking.
