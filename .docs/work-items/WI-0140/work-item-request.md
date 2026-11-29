---
title: install.mjs commits the .claude/.scratch/ ignore rule to the target repository
priority: medium
---

## Observed need

Installing sdlc into another repository (~/src/github/llm) with `node <sdlc>/scripts/install.mjs --hooks`
leaves that repository's `.gitignore` without a `.claude/.scratch/` rule. Agents keep scratch files under
`.claude/.scratch/<ID>/` in every worktree. Only `scripts/launch.mjs` covers it, by appending the rule to
the shared `info/exclude`, which is local to one clone and invisible to other clones and tools. The sdlc
repository itself commits the rule to its own `.gitignore`; consumer repositories should get the same.

## Required behavior

- When install.mjs runs inside a Git repository whose committed `.gitignore` has no `.claude/.scratch/`
  rule, it adds the rule (creating `.gitignore` if it does not exist) and commits only `.gitignore` to
  that repository's primary branch (`main` or `master`).
- When the rule is already present, nothing is written or committed, so reruns are idempotent.
- The JSON report states which happened: added and committed (with the commit), already present, or
  refused (with the reason).
- It refuses, changing nothing, when the checkout is not on the primary branch or `.gitignore` has
  uncommitted changes. Other uncommitted or untracked files are never staged or changed.
- Running install.mjs in the sdlc repository is a no-op for this step, because the rule is present.

## Scope limits

- launch.mjs keeps adding the rule to `info/exclude` as it does now.
- No other `.gitignore` entries are added; no push.
