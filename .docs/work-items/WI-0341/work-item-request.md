---
title: Make sdlc release create work in any repository, with a receipt and safe recovery
priority: urgent
authoredBy: sdlc-claude-entry (owner's roadmap and request of 2026-12-17)
fromRepository: vector
dependsOn:
  - WI-0217
  - WI-0340
---


Roadmap item S04 of Vector's intake roadmap.

## Observed need

WI-0217 plans `sdlc release create` for the sdlc repository: it runs fixed yarn commands, checks `bin/cli.js --version` and changes only `package.json`. Other repositories cannot use that, and a program cannot tell what an interrupted release achieved.

## Required behavior

- `sdlc release create` works in every bound repository with the settings of S03. The release commit sets every configured version file, and the gates run on that exact tree.
- The branch and the annotated tag change together, against the expected old tip and an absent tag, or neither changes. Bringing a checkout in line is a separate, repeatable step.
- A receipt, stored outside the release tree, names the version, commit, tag object, previous release, completed work items, gate evidence and digests. A repeat after a lost response returns the receipt and makes no second release.
- Tests: two releases at once, a branch that moves, an existing tag, and an interruption before and after each change.
- Running the command by hand stays possible. Agents cannot run it.

Depends on: S03, WI-0217. Related: WI-0218.

## Scope limits

The command itself never pushes. Automatic release and push are S06.
