---
title: "Release sdlc itself on merge: tag, push and publish the installer to GitHub"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0358
  - WI-0361
  - WI-0364
  - WI-0343
---

## Observed need

The owner wants a merge to master to release sdlc: tag, push and publish to GitHub, with files that install it. The parts are separate
work items. This one turns them on for the sdlc repository and proves the whole path.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- sdlc's committed `.sdlc/release/` configures the package step that builds the installer files, and `github-release`.
- After work items with a version impact are merged and the primary gates pass, the release, push, package and publication follow
  with no human step. As WI-0343 defines, merges that land together may share a release, and a merge without a version impact
  makes none.
- Before publication the packaged files are installed in an empty home without a checkout, and `sdlc --version`, `sdlc install`,
  `sdlc doctor` and `sdlc launch --dry-run` pass in a fresh repository. A failure blocks the publication. The check runs once more
  on the files downloaded from GitHub, and a failure is reported.
- Published files contain no home path, user name, or name of another repository of the user.
- Changes to `.sdlc/release/**` need the owner's approval: add `.docs/repository-guidelines.md`, which does not exist yet, with that
  escalation area. The owner approves its text.
- README and release methodology describe installing, upgrading, turning automatic release off, and replacing a bad release.
- The first real publication waits for the owner's confirmation.

**Owner decisions (2026-12-28):** the GitHub repository will be public, and the license is MIT.

**Proposed by the Claude Code session, not yet decided by the owner:** set `license` in `package.json` to `MIT`, which says
`UNLICENSED` today; add a `LICENSE` file with the MIT text, whose copyright holder and year the owner names; and keep
`"private": true` in `package.json`, because nothing is published to npm.

- The configuration keeps the `post` invocation of WI-0368, which rebuilds the sdlc checkout after each release.

Related: WI-0344, WI-0368.

## Scope limits

No change to the version rule. Nothing is published outside GitHub, and nothing is deployed.
