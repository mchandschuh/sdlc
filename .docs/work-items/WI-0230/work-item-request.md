---
title: "Split: send every wrap-up to review and let the dispatcher withdraw a flagged split"
priority: medium
---

## Observed need

Found in the round 1 review of WI-0160 (findings WI-0160-30000000_FIND-003 and WI-0160-30000000_FIND-004)
in the sdlc repository, branch WI-0160-split-work-item, which adds splitting a work item (`STATE split`,
stage `split`, `STATE split-done`).

1. A wrap-up on a context branch whose work-item.json is already `complete` skips review. `split` accepts
   any work item that is `planned` or `active` on the primary branch, including one whose context branch
   already holds `status: complete` (an accepted review waiting for integration, or a branch the integrator
   handed back). After a wrap-up commit there and `split-done`, `classifyBranch` in
   .claude/scripts/sdlc-dispatch-preview.mjs returns `integrate` because the branch's work item is
   `complete`, without looking at whether the implementation changed after the last review. Reproduced in a
   temporary copy of the branch with the test fixture of tests/claude-entry-dispatch.test.ts: split WI-0007
   (complete on its branch), commit a change to its implementation record on that branch, `split-done`, and
   classify: the stage is `integrate`, with reason "work item is complete on its context branch". The
   implementer definition's `Split` section makes this path unlikely (a branch whose every requirement is
   met files nothing and flags the user), and its Lifecycle rule keeps a `complete` work item `complete`, so
   nothing sends the wrap-up to review if the implementer does remove a requirement there. WI-0160's own
   strategy invariant WI-0160-10000000_INV-001 says the split work item reaches the integrator only through
   an accepting review.
2. Withdrawing a split after its implementer flagged it needs a command the dispatcher cannot run. When no
   requirement or every requirement is met, the `split` implementer flags the work item and the split stays
   `requested` "until the user withdraws it with `STATE clear --work-item <ID> --key split`". The
   dispatcher's answer list in .claude/agents/sdlc-claude-entry.md names `clear --key needs-user` but not
   `clear --key split`; clearing only the flag sends the work item straight back to stage `split`, where the
   next implementer flags it again.

## Required behavior

- A wrap-up commit in stage `split` always earns a review before integration: either `split` refuses a work
  item whose context branch already records `complete` (with a message naming that), or the implementer's
  `split` section sets a `complete` work item back to `active` in the wrap-up commit, as an exception to its
  Lifecycle rule. Choose one and test it in a temporary repository.
- The dispatcher's answer list names `clear --work-item <ID> --key split` for a user's answer that withdraws
  a split, so a flagged split can be withdrawn without leaving the dispatcher.

## Scope limits

Only .claude/scripts/sdlc-orchestrator-state.mjs or .claude/scripts/sdlc-dispatch-preview.mjs (for the
refusal), .claude/agents/sdlc-implementer.md (for the alternative), .claude/agents/sdlc-claude-entry.md,
SKILL.md where it describes the split, and their tests. No sdlc command, schema, hook or guard change.
Depends on WI-0160 being merged.
