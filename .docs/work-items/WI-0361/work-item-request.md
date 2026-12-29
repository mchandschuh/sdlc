---
title: "GitHub Releases destination: publish a release's files to GitHub with the user's gh login"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0360
---

## Observed need

The owner wants a release published to GitHub with files a user can download and install. WI-0343 excludes GitHub Releases.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- Built-in destination `github-release`, usable with no settings when the release remote is on GitHub.
- Creates a draft GitHub release for the existing pushed tag, uploads the files and a `SHA256SUMS`, checks the uploaded files, and
  only then makes it public. An interrupted publication continues the draft.
- Never creates or moves a tag, and refuses when the remote tag is missing or names another commit.
- Uses the user's `gh` login. It never reads, asks for or stores a credential, and fails at once when a login prompt would appear.
- Release notes list the completed work items by default; a template or command can replace them.
- The first confirmation also states whether the repository is public or private.
- Tests use a stand-in `gh` and cover an interruption at each step, a missing login and an existing release.

## Scope limits

No other Git host. Nothing is published from a real repository by this work item.
