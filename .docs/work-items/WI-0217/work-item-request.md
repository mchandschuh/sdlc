---
title: "Add sdlc release create: make the release commit and annotated tag locally after the gates pass"
priority: medium
---

## Observed need

Step 4 of the release path forward in .docs/release-methodology.md (WI-0159). After `sdlc release
check` (WI-0216) computes the release version and checks gates R1 to R4, the release itself (a release
commit and an annotated tag on `master`) is still made by hand. The methodology makes it one command run
by the operator, locally, after every gate has passed.

## Required behavior

Must be complete before this work item starts: WI-0159, WI-0215 and WI-0216.

Add `sdlc release create` (with `--json`), run by a person in the sdlc repository's checkout on `master`:

- runs the checks of `sdlc release check` (R1 to R4) and stops, changing nothing, when one fails;
- builds, with an isolated index and without moving `master`, the release commit on the tip `T`: subject
  `chore(release): release X.Y.Z`, changing only the `version` of package.json to `X.Y.Z`, its body
  listing the completed work items with their impacts;
- runs gates R5 (`yarn install --frozen-lockfile`, `yarn typecheck`, `yarn build`, `yarn test` and the
  schema gate of SKILL.md section 8) and R6 (it installs and builds outside the development checkout's
  directory, and `bin/cli.js --version` prints exactly `X.Y.Z`) in a temporary checkout of that commit
  outside the development checkout's directory, never in the operator's working tree, and removes it
  afterwards;
- only when every gate passes, moves `master` to the release commit with a compare-and-swap against `T`
  (a `master` that moved fails with nothing changed), brings a checkout of `master` in line, and creates
  the annotated tag `X.Y.Z` on the release commit with the message `Release X.Y.Z` and the same list;
- on any failure leaves `master`, the tags, the checkout and the index as they were, with one line naming
  the gate or step that failed;
- the agent guard refuses `sdlc release create` for every agent role, as it refuses creating tags and
  pushing.

SKILL.md and .docs/release-methodology.md describe the command. Tests use temporary repositories and stub
gate commands.

## Scope limits

- The command never pushes, never contacts a remote, and never moves or deletes an existing tag.
- No pre-push or installer change; those are later steps.
- Running the command on the sdlc repository itself is the operator's decision, not part of this work
  item: push nothing and create no tag in this repository.
