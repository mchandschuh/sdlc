---
title: "Release configuration commands: init, show, validate, add, remove and move for .sdlc/release/"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0357
  - WI-0340
---

## Observed need

The stages are configured in files under `.sdlc/release/`. The usual setup should take one command, and a user should be able to see
what will run and why. WI-0340 puts its `release` settings in `.sdlc/config.json`, which would leave release configuration in two
places.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- `sdlc release init` writes a small `release.json` for the repository, asks only what it cannot determine, and never replaces an
  existing file. `--yes` accepts the suggestions.
- `sdlc release config show` prints the combined configuration with the layer and file of each value; `validate` checks it.
- `add`, `remove` and `move` change one invocation by stage, step, phase and `id`. They keep the order and the rest of the file,
  refuse an invalid result, and make no commit.
- The `release` settings of WI-0340 move from `.sdlc/config.json` to `.sdlc/release/`. The old place is still read; the same
  setting in both places is an error that names both. One command moves them.
- Every command has `--json` output with a schema and follows the command help standard.

## Scope limits

No central configuration source, and no command that commits.
