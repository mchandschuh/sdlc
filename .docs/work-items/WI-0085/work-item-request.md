# Measure integrator re-review overlap from the last reviewed base

## Observed need

The re-review of WI-0049 (review task WI-0049-30000000, finding WI-0049-30000000_FIND-008) found that the
integrator measures the re-review overlap from the wrong base.

Integrator step 3 intersects `git diff --name-only <old base> <primary>` with the files the work item
changes, where `<old base>` is the base just before the current rebase. A branch can be rebased more than
once after its last accepted review. WI-0049 was accepted at base 6e94bb6, rebased onto 9dde8c6 (the
rebase stopped on a conflict in scripts/git_hooks.mjs that was resolved by hand, reflog `rebase (continue)`),
and then rebased onto 349615b with no review in between. The integrator then recorded `rereview` with
files [SKILL.md] only. Measured from the reviewed base 6e94bb6, the overlap was SKILL.md and
scripts/git_hooks.mjs, and the second file held the hand-resolved conflict. A reviewer that read only the
named files would have missed the conflict resolution.

## Request

Compute the re-review overlap from the base of the last accepted review (or last completed re-review),
not from the base just before the current rebase, and always name files whose rebase conflicts were
resolved by hand. Update .claude/agents/sdlc-integrator.md and the orchestrator state script
(.claude/scripts/sdlc-orchestrator-state.mjs) as needed, with tests.
