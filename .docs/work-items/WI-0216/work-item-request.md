---
title: "Add sdlc release check: compute the next release version and check the release gates"
priority: medium
---

## Observed need

Step 3 of the release path forward in .docs/release-methodology.md (WI-0159). sdlc is released by hand
today; nothing computes the release version, and the pre-push hook only checks one release per push.
The methodology makes the version computed, never typed, and lists release gates R1 to R4 that a
read-only command checks before any release is made.

## Required behavior

Must be complete before this work item starts: WI-0159 and WI-0215.

Add a read-only command `sdlc release check` (with `--json`) that, in the sdlc repository:

- computes the version by the release rule for the tip `T` of `master`: the baseline `B` is the highest
  annotated SemVer tag (`^\d+\.\d+\.\d+$`) reachable from `T`, ignoring lightweight tags and tags on
  commits off `master`; the completed set is every work item whose `work-item.json` is `complete` at `T`
  and not `complete` (or absent) at `B`; the impact is the highest `versionSuggestion.impact` in it
  (`major` > `minor` > `revision`; none counts as no impact); the version is `B` raised by it as the
  pre-push hook's `nextVersion` does (`major` gives `(X+1).0.0` also while `X` is 0). Without a baseline
  it refuses;
- checks gate R1 (on `master`, `HEAD` is the `master` tip, no uncommitted change), R2 (the completed set
  is non-empty and has an impact), R3 (`sdlc work-item validate` passes for every work item in the
  completed set) and R4 (no tag of that name exists, and the version is above every SemVer tag in the
  repository, reachable or not);
- prints the baseline, the version, the completed set with each impact, and each gate's outcome; exits 0
  only when every gate passes, and 1 naming the first failing gate otherwise;
- follows the command help standard (help metadata, golden help file, characterization rows) and adds a
  response schema.

Tests use temporary repositories with annotated, lightweight and off-branch tags; one reproduces the
case the methodology records (an off-`master` tag above the baseline does not collide).

## Scope limits

- Read-only: the command creates no commit or tag and changes no file, ref or index.
- No release creation, no quality-gate run (R5, R6) and no hook change; those are later steps.
- Push nothing and create no tag.
