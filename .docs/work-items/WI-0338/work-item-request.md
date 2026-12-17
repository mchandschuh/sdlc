---
title: Resolve the primary branch in one place, with a primaryBranch setting
priority: urgent
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
---


Roadmap item S01 of Vector's intake roadmap. Needed by the release items S03, S04 and S06.

## Observed need

Parts of sdlc choose the primary branch differently. Read on `master` on 2026-12-17: `src/core/work-item-new.ts` has `const TARGET_BRANCH = 'master'`, and `src/core/work-item-dispatch.ts` uses `master` when it exists and otherwise `main`. The configuration schema has no setting for it. Vector's four module repositories and langgraph-exec use `main`.

## Required behavior

- One resolver, used by bind, installer, configuration, hooks, request creation and its rollback, dispatch, integration, the release commands and diagnostics.
- An optional repository setting `primaryBranch`; custom names are allowed. Because the setting is read from the primary branch itself, the first choice comes from an explicit argument, then the registered branch, then the only existing conventional branch. If both `main` and `master` exist and nothing decides, a write asks for a choice.
- Repositories without the setting behave as today.
- Validate the name, pin the resolved commit for each operation, and refuse a write when setting, registration and repository disagree, changing no ref. The message says how to repair it. An environment variable cannot redirect a write.
- `repository info --json` shows the branch, why it was chosen, and its tip.
- Ship readers that accept the new setting before any repository commits it.
- One test matrix over all command paths: master only, main only, both, a custom name, a renamed branch, a detached checkout and linked worktrees.

Depends on: nothing open. Builds on WI-0262 and WI-0283 (complete).

## Scope limits

No automatic change of a repository's branch.
