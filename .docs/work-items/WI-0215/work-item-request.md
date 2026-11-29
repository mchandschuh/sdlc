---
title: Make the sdlc build installable from any directory
priority: medium
---

## Observed need

Step 2 of the release path forward in .docs/release-methodology.md (WI-0159). A release of sdlc must
install and build in a directory other than the development checkout: release gate R6 builds the release
commit in a temporary checkout, and the version store installs each release into
`~/.sdlc/versions/<X.Y.Z>/`. Today package.json declares `"nodejs-common": "file:../nodejs-common"`
(added by WI-0060, used only by src/core/configuration.ts for `ConfigError` and `resolveConfigJson`),
so `yarn install`
works only in a checkout that has a `nodejs-common` checkout beside it.

## Required behavior

Must be complete before this work item starts: WI-0159.

- A checkout of sdlc in any directory, with no `nodejs-common` beside it, runs
  `yarn install --frozen-lockfile` and `yarn build`, and its `bin/cli.js --version` works.
- package.json and yarn.lock declare no `file:` or other path-relative dependency. Replace the
  `nodejs-common` dependency, for example by moving the code sdlc uses into this repository or by
  depending on a published or Git-addressed version; the work item chooses and records why.
- The configuration behavior src/core/configuration.ts has today does not change: the same files are
  read, the same values are accepted and refused, with the same messages.
- A test proves the build in a temporary directory without a sibling `nodejs-common`, without network
  access (for example with the dependency resolved from this repository).

## Scope limits

- No release command, tag, version change, installer change or hook change; those are later steps.
- Push nothing and create no tag.
