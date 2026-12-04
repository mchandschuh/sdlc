---
title: Check installed sdlc releases in two repositories before releases are published
priority: medium
status: withdrawn
---

## Observed need

Step 10 of the release path forward in .docs/release-methodology.md (WI-0159). The request behind WI-0159
avoids pushing releases until sdlc is minimally confirmed to work when installed into other repositories.
After steps 2 to 9 (WI-0215 to WI-0222), that confirmation needs a repeatable check on one machine with
several versions, and a recorded result.

## Required behavior

Must be complete before this work item starts: WI-0159 and WI-0222.

- A scripted installation check that a person runs on a machine with two installed releases: it binds two
  temporary repositories to the two versions, adds to one a linked worktree on a branch cut before a
  rebind, and checks in each repository and worktree that `sdlc -v`, a Git hook run, an entry script and
  the launch preflight use the bound version, and that an uninstalled pin fails with one line.
- The check runs against local clones only, changes no real repository, and removes what it created.
- .docs/release-methodology.md records the procedure and the outcome of the first run, and states that
  pushing releases may be considered once the check has passed.
- Automated tests cover the script's checks with stub versions and a temporary HOME.

## Scope limits

- The work item does not push and does not decide or automate any push; whether and when releases are
  pushed stays the operator's decision under WI-0172's push strategy.
- Create no tag in this repository.
