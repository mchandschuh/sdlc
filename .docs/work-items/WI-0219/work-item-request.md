---
title: Install sdlc releases side by side in a version store and pin an installed release
priority: medium
---

## Observed need

Step 6 of the release path forward in .docs/release-methodology.md (WI-0159). A machine has to hold
several released sdlc versions side by side so that each repository can use the one it is bound to.
Today scripts/install.mjs binds a repository to the package.json version of the checkout it runs from,
and the entry scripts run whichever checkout `~/.claude/agents` links to, so the machine runs one
version for every repository.

## Required behavior

Must be complete before this work item starts: WI-0159, WI-0215, WI-0216, WI-0217 and WI-0218.

- install.mjs gains an option (for example `--release X.Y.Z`) that installs that release into the
  version store `~/.sdlc/versions/<X.Y.Z>/` from the local sdlc clone the installer runs from, without
  contacting a Git remote: a local clone checked out at the annotated tag `X.Y.Z`, then
  `yarn install --frozen-lockfile` and `yarn build`, then a check that `bin/cli.js --version` prints
  `X.Y.Z`. A tag that is missing, lightweight or not on `master` is refused, and so is a failed build,
  leaving no partial directory. An installed version is never changed: installing it again is a no-op.
  Any number of versions coexist.
- With that option, the binding pins `X.Y.Z`, the chosen installed release, instead of the installing
  checkout's package.json version; it commits the pin and entry scripts as WI-0169 does, on `main` or
  `master` only.
- Without the option, install.mjs behaves as today.
- The JSON report states the installed version and its directory.
- SKILL.md section 7 and .docs/release-methodology.md describe the store and the option.

Tests use a temporary HOME, temporary repositories with annotated tags, and a stub build.

## Scope limits

- The entry scripts, the hook blocks and the `sdlc` command do not change yet; resolving the bound
  version is the next step.
- No change to the sdlc repository's own binding (`self`).
- Push nothing and create no tag.
