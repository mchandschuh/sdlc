---
title: Add sdlc update, and let sdlc install use release archives
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0361
  - WI-0364
  - WI-0354
---

## Observed need

WI-0354 installs a version by building it from Git. Once releases carry a verified archive, installing should use it. A machine also
has no command that brings its sdlc up to date.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- For a release tag, `sdlc install` uses the archive of the GitHub release first, verified against its published hash. A release
  without an archive, and `--latest`, are built from the commit as before. A wrong hash is refused, with no fallback to a build.
- `sdlc update` installs the newest release for the machine; `--check` only reports it. Bound repositories keep their version
  until someone runs `sdlc install <version>` there.
- Automatic updating is off by default and is a setting of the machine. It never changes a bound repository.
- Hooks before and after an update come from the settings of the machine, never from the downloaded release.
- A failed update leaves the previous version in use, and the previous version can be selected again.
- Tests use a local server and cover offline use, a wrong hash, an interruption, and a repository bound to an older version.

## Scope limits

No push of updates to other machines.
