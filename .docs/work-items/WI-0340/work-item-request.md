---
title: Make sdlc release check work in any repository, with release settings and a first baseline
priority: urgent
authoredBy: sdlc-claude-entry (owner's roadmap and request of 2026-12-17)
fromRepository: vector
dependsOn:
  - WI-0216
  - WI-0338
---


Roadmap item S03 of Vector's intake roadmap. Together with S04 it replaces the draft `vector-release-any-repository`, which was never queued.

## Observed need

The owner wants releases, including the tag, to be a feature of sdlc, with the version computed from `versionSuggestion`. WI-0216 plans `sdlc release check` for the sdlc repository only: it names `master` and refuses without a baseline tag. Vector's four module repositories use `main` and npm, have no tag, and keep their version in several files.

## Required behavior

- `sdlc release check` works in every bound repository on its primary branch (S01). The version rule of WI-0216 does not change.
- Release settings in the committed `.sdlc/config.json`: the release gates (by default the repository's `gates`), an optional check of the installed result, and the JSON files and properties that hold the version. The check fails when they disagree.
- A repository can name a command that checks the content of the release for the computed version. sdlc does not interpret the content.
- A first baseline is created once, by an explicit, recorded operation: for an empty repository, and for an existing one at the version and content it really has. Without it the check refuses. No earlier tag is invented or moved.
- The release decision is a pure function over committed state. The check writes nothing.
- Tests: an empty repository, an existing one, a missing baseline and a broken chain of releases; one on `main` with npm and two version files; and one shaped like sdlc.

Depends on: S01, WI-0216. If WI-0216 is not implemented yet, the planner says whether changing its plan first is less work. The roadmap also names Vector's D01; only the content command connects them, so it does not block this item.

## Scope limits

No commit, tag or push (S04, S06).
