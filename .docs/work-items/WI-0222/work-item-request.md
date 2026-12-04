---
title: Report the running release in sdlc -v
priority: medium
status: withdrawn
---

## Observed need

Step 9 of the release path forward in .docs/release-methodology.md (WI-0159). `sdlc -v` prints the
package.json version of the checkout it runs from, read at run time (`version()` in src/cli/main.ts). It
consults no tag, so a development checkout of any commit since a release reports that release's version,
and a checkout whose dist/ was built from another commit reports its current package.json.

## Required behavior

Must be complete before this work item starts: WI-0159 and WI-0221.

- `yarn build` stamps the build in dist/: the package.json version, the commit built, whether that commit
  is the target of the annotated tag of that version, and whether the worktree had uncommitted changes.
- `sdlc -v` prints `X.Y.Z` only for a release build: a build of the commit the annotated tag `X.Y.Z`
  points at, with package.json at `X.Y.Z` and no uncommitted changes. Every other build prints
  `X.Y.Z+<build metadata>` (SemVer build metadata naming the commit, and `dirty` for uncommitted
  changes), never a bare release version. A build without a stamp is reported as such, not as a release.
- install.mjs pins only release versions: it refuses to bind to a build that is not a release.
- The comparisons of `--version` with a pin (the resolver, the installer, the launch preflight) keep
  comparing the whole output.
- Migration note in SKILL.md and .docs/release-methodology.md: a repository still bound with WI-0169's
  entry scripts follows `~/.claude/agents` to a development checkout, which no longer prints a bare
  release version, so it must be rebound to an installed release before this change is used.
- The golden help and characterization literals that show the version change with it.

## Scope limits

- No change to how releases are made or checked.
- Push nothing and create no tag; tests use temporary repositories.
