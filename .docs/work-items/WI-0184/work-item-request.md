---
title: Reconcile the pre-push skip lines with silent successful Git hooks
priority: low
---

## Observed need

Found in the WI-0118 review, round 1 (finding WI-0118-30000000_FIND-002), on branch WI-0118-quiet-git-hooks at
7ef6549. WI-0118 makes the Git hook handlers in scripts/git_hooks.mjs silent on success, and its new
.cline/README.md sentence says: "A hook that succeeds prints nothing, and a blocked pre-commit prints only its
findings and the line saying the commit is blocked." That is not true for pre-push. On the primary branch,
prePush still exits 0 after printing one line in two cases that WI-0146 added on purpose:

- `sdlc.releasePolicy is false in the local Git configuration of this clone; the primary-branch release checks are skipped.`
- `package.json does not exist in this repository; the primary-branch release version check is skipped.`

WI-0146_REQ_001_AC_001 and WI-0146_REQ_004_AC_001 require exactly one such line, and WI-0146's marked tests pin
it. WI-0118_REQ_003_AC_001 did not allow WI-0118 to change those tests, and the WI-0118 implementation result
records this as a limitation. WI-0118 was planned before WI-0146 landed, so the two work items' demands were
never reconciled: WI-0118_REQ_001 says "A Git hook that succeeds writes nothing", while WI-0146 requires a
line on these successful pushes.

## Required behavior

Decide whether the two pre-push lines are required findings (a release check was skipped) or noise, and make
the code and the guide agree:

- If they stay, the .cline/README.md hook summary says that pre-push prints one line when it skips a release
  check, instead of saying that every successful hook prints nothing.
- If they go, prePush prints nothing on those paths, and the WI-0146 tests and the SKILL.md section 7
  pre-push bullet change with it.

## Scope limits

- Only the two successful pre-push lines and the hook output statements in .cline/README.md and SKILL.md
  section 7.
- No change to which pushes are blocked, to exit codes, or to the block messages.
- No change to pre-commit or post-merge output.
