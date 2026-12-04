---
title: "Steward: review every registered repository, read its sdlc usage, and record each one"
priority: medium
authoredBy: sdlc-implementer WI-0194
fromRepository: sdlc
---


## Observed need

WI-0194 ("Ensure steward can review other repositories") planned how the sdlc-steward reviews the sdlc process
and its usage in repositories other than the sdlc repository:
`.docs/work-items/WI-0194/steward-other-repositories-plan.md` on branch `WI-0194-steward-other-repositories`.
This request implements change C2 of that plan, which addresses its lacks L1, L2, L4 and L5 (plan section 1.4):

- L1: `.claude/agents/sdlc-steward.md` ("Evidence") asks for evidence "from every repository that uses sdlc" but
  names no list. The `repositories` registry of `~/.sdlc/config.json`, which `scripts/install.mjs` maintains, is
  not mentioned. The process reviews read other repositories by hand: `.docs/process-reviews/2026-11-28.md` and
  `2026-11-29.md` say the sdlc repository was "the only repository with an orchestrator event log", and
  `2026-11-30.md` names two other repositories in one free-text line.
- L2: the definition names no evidence of how a repository uses sdlc: its binding (`.sdlc/version.json` and
  `.sdlc/scripts/`), its own `.claude/sdlc-orchestrator.json`, or `STATE usage --repository <path>`, which
  reports token and duration figures per agent run for any repository.
- L4: the evidence window is one global `reviewedAt` in `~/.sdlc/steward/state.json`, but "Record" has the
  steward run `STATE steward-reviewed` only for the work items named in its prompt, of the prompt's repository.
  The completed work items of the other repositories it read stay uncovered, and their own steward runs cover
  them again.
- L5: "Record" requires no section per repository, so a process review does not show which repositories were
  read, over which window, and with what result.

## Required behavior

- `.claude/agents/sdlc-steward.md` names the repositories a review reads: the repository in the prompt and every
  entry of the `repositories` registry in `~/.sdlc/config.json` whose directory exists, one review per Git common
  directory. An entry whose directory is missing, or that is a linked worktree of a repository already listed,
  is skipped and named in the process review.
- For each repository the definition names the evidence to read, in addition to today's list: the pin
  `.sdlc/version.json` compared with the sdlc version the review runs from (or that it is the sdlc repository
  itself), the repository's own `.claude/sdlc-orchestrator.json` when it exists, and
  `STATE usage --repository <path>`.
- The process review has one section per repository read, stating the repository's directory name, its evidence
  window, the number of events read, and its issues, or that it had no events in the window.
- The review records coverage for every repository whose evidence it read, not only the prompt's: it takes each
  other repository's completed work items not yet covered from `steward.completedSinceReview` of
  `node .claude/scripts/sdlc-dispatch-preview.mjs --repository <path>` and runs
  `STATE steward-reviewed --repository <path> --work-item <ID> ...` for them. A repository without steward state
  (the classification reports `steward-baseline-missing`) gets no coverage call, and the process review says so.
- `tests/agent-definitions.test.ts` pins the new rules of the definition.

## Scope limits

- Only the steward definition and its tests. No change to `STATE` commands, the steward state files, the steward
  lock, `stewardEvery`, or when the steward is started.
- `scripts/install.mjs` and the registry format are unchanged; registering linked worktrees is WI-0257.
- No rules for the kinds of issue (human input, rework, slowdown, wasted tokens, wasted time); that is change C3
  of the plan, a separate request.
- The sdlc-stability-improver of WI-0110 is not changed.
- The steward still writes and commits nothing in another repository, and still quotes or describes nothing of a
  repository's own content.
