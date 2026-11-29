---
title: "BUG: pre-push refuses consumer repositories with lightweight tags or no package.json"
priority: urgent
---

## Observed need

Found while installing sdlc into ~/src/github/llm (`node <sdlc>/scripts/install.mjs --hooks`) and running
the installed hooks. `prePush` in `scripts/git_hooks.mjs` fails consumer repositories in two ways, both
reproduced with `node <sdlc>/scripts/git_hooks.mjs dispatch pre-push origin <url>` and a ref-update line
on stdin:

1. **Lightweight tags give a 0.0.0 baseline.** `highestAnnotatedSemverTag` keeps only tags whose
   `git cat-file -t` is `tag`. llm's release tags (0.3.0, 0.3.1, 0.4.0) are lightweight, so the baseline
   is `0.0.0`. In a clone of llm with one completed work item whose `versionSuggestion.impact` is
   `minor`, pushing master fails: "Primary release version mismatch: completed work items require
   0.1.0, but package.json contains 0.3.1." llm's pushes pass today only because its existing records
   are work-item/v2 without `versionSuggestion`; the first v3 item the agents complete will block every
   push from master.
2. **No package.json crashes the hook.** `prePush` reads `package.json` before its early return, so in
   any repository without one (any non-Node consumer), every push from main/master ends in an uncaught
   `ENOENT` stack trace (`git_hooks.mjs:214`) and the push is refused.

## Required behavior

- A repository without `package.json` is never refused because of the missing file; decide and
  document what the version check means there (skipped, with one line saying so, is the minimum).
- A repository whose semver tags are lightweight, or that has no semver tag at all, does not get a
  0.0.0 baseline that contradicts its `package.json`. Decide between: accepting lightweight tags as
  the baseline, using the `package.json` version at the pushed range's base as the baseline when no
  annotated tag exists, or refusing with one actionable line that names the lightweight tags and how to
  make them annotated. A refusal must never be a stack trace.
- The hook never rewrites versions or tags (unchanged).
- Decide whether a consumer repository can opt out of the sdlc release policy (for example, a
  repository with its own versioning process); if so, document where that setting lives.
- Tests cover a repository without `package.json`, one with only lightweight tags, and one with no
  tags, on the primary branch.

## Scope limits

- Non-primary branches keep their current behavior.
- No change to how completed work items or their impact are detected.
