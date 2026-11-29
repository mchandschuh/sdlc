---
title: "doc: describe the installer's .gitignore step in SKILL.md"
priority: low
---

## Observed need

WI-0140 (branch WI-0140-scratch-ignore-rule, implementation commit 30d6e1ec) gives scripts/install.mjs a step that
runs on every installation: when the `.gitignore` committed at HEAD has no `.claude/.scratch/` line and the checkout
is on `main` or `master` with a clean `.gitignore`, it appends the line and commits only `.gitignore`; when the line is
present it changes nothing; otherwise it refuses without changes. The JSON report gains a `gitignore` entry
(`committed` with `commit`, `present`, or `refused` with `reason`). The installer's `--help` text describes it.

SKILL.md section 7 documents every other step of an installer run ("Every installer run also links
`~/.claude/agents`...", "...also registers the Git repository...", "...also binds the repository...", with each
report entry), but not this one. Section 4 says only that the sdlc repository commits the rule to its own
`.gitignore` and that `scripts/launch.mjs` adds it to `info/exclude`. SKILL.md was outside WI-0140's ownedPaths, and
the WI-0140 implementation result records the gap as a limitation; the WI-0140 review (WI-0140-30000000) records it
as a lesser finding.

## Required behavior

- SKILL.md section 7 describes the installer's `.gitignore` step: when it commits (the rule missing from the
  `.gitignore` committed at HEAD, `main` or `master`, `.gitignore` without uncommitted changes), that it commits only
  `.gitignore` through the repository's own hooks, that a present rule is a no-op on any branch, the refusal cases
  (another branch, detached HEAD, a branch without a commit, uncommitted `.gitignore` changes, a failed commit), and
  the `gitignore` entry of the JSON report with its three statuses.
- Section 4's description of `.claude/.scratch/` mentions that the installer commits the rule to the `.gitignore` of
  the repository it runs in.

## Scope limits

- Documentation only: SKILL.md. No change to scripts/install.mjs, scripts/launch.mjs, tests or schemas.
- Only after WI-0140 has landed on master.
