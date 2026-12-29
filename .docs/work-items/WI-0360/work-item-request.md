---
title: "Publish stage: send a release's packages to several destinations with separate receipts"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0359
---

## Observed need

One release may have to go to several places, such as GitHub, a package registry and a bucket. One failing destination must not
hide or repeat the others.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- `publish` lists named destinations, each with its settings, the packages it takes and its own hooks. Hooks of the stage apply
  to all of them.
- A destination uses a built-in action or the user's own commands for its steps check, upload and verify.
- Built in here: `local-directory`, and custom commands.
- Every destination gets the exact files of the package stage, checked against their hashes first.
- Each has its own receipt and state. One failing neither undoes nor stops the others, and a retry covers only what is missing.
- A version that is already published with the same content counts as done; with other content it is refused.
- Before the first publication of a repository to a destination, sdlc names the destination and the files and asks the user to
  confirm once, through the question inbox.
- `sdlc release status` shows each release with its packages and destinations.
- Tests cover two destinations with one failing, an interruption during an upload, and a repeat.

## Scope limits

No GitHub, registry, container or cloud destination. Each is a later work item or a custom command.
