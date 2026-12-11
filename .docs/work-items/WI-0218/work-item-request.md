---
title: Check each pushed release in pre-push by the release version rule
priority: medium
---

## Observed need

Step 5 of the release path forward in .docs/release-methodology.md (WI-0159). Releases are created
locally and pushed later by hand, so several releases can be pushed at once. The primary-branch pre-push
check in scripts/git_hooks.mjs computes one release per push range: its baseline is the highest annotated
SemVer tag reachable from the base of the pushed range, and it raises that by the highest impact of every
work item the range completes. Pushing two local releases at once therefore fails although each was made
by the release rule. The post-merge reminder still describes the manual release steps.

## Required behavior

Must be complete before this work item starts: WI-0159, WI-0172 (which changes the same `prePush`
function) and WI-0217.

- On `main` or `master`, unless `sdlc.releasePolicy` is `false`, pre-push checks every SemVer tag the
  push creates by the release rule from its own previous release: it is annotated, it points at a commit
  on the pushed primary branch whose package.json version equals the tag name, and that version is the
  highest annotated SemVer tag reachable from the commit's parent raised by the highest
  `versionSuggestion.impact` of the work items completed between them. A tag that fails is refused with
  one line naming it and the version the rule gives.
- A push of the primary branch whose range completes work items must still end at a release, as today:
  the pushed tip carries the annotated tag of a release that is part of the push or already on the
  remote.
- The refusals that exist today stay: SemVer tags from other branches, deleting a SemVer tag, moving a
  pushed release tag, and the WI-0172 release-remote rule.
- The post-merge reminder names `sdlc release check` and `sdlc release create` instead of the manual
  steps.
- SKILL.md section 7 and .docs/release-methodology.md describe the changed check.

Coordinate with WI-0184, which concerns the pre-push skip lines.

## Scope limits

- The hook never writes package.json and never creates, moves or deletes a tag or ref.
- No change to pre-commit, to non-primary branches, or to `sdlc.releasePolicy`.
- Push nothing and create no tag; tests use temporary repositories and a local bare remote.
