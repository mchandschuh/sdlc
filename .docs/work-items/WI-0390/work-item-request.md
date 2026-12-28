---
title: Design feature branches as merge targets, with a single integrator per merge-target branch
priority: medium
authoredBy: sdlc-implementer WI-0207
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository while carrying out WI-0207 (steward proposals P19 to P23 of the process review of 2026-11-29). Sources: proposals P22 and P23 of `.docs/process-reviews/2026-11-29.md` (eleventh review) and the user's answers, recorded in the request of WI-0207:

> P22: I'd rather individual work items merge into master, one-at-a-time, we can look into feature branches soon to further reduce integrator demands, but it requires a dispatcher update and some work item work as well

> P23: no action, I like having the planners run full steam so we know what work we're doing. For future consideration, we can review planned work items and group them into feature branches coupled w/ integrator dispatcher changes to ensure a single integrator per merge target branch. This should greatly improve throughput.

Proposal P22 observed four open work items that each repair one shell form in the agent guard's command splitter (WI-0102, WI-0196, WI-0198, WI-0199) and conflict with each other; proposal P23 observed that requests arrive faster than work items are completed (15 against 5 in the window, 21 plans waiting for four implementers and 27 accepted work items waiting for the one integrator). Those figures are of 2026-11-29; WI-0102, WI-0196, WI-0198 and WI-0199 have since been completed. The user kept both as they were and asked for feature branches to be looked into: today work items land on `master` one at a time, through the merge train (`.claude/scripts/sdlc-merge-train.mjs`, WI-0274 and WI-0293, both complete) or, for what the train leaves, the integrator agent, and `mergeTarget.branch` must be exactly `main` or `master` (`src/core/branch-validation.ts`, `PRIMARY_BRANCH`), so planned work items cannot be grouped.

Duplicate check, run before this draft: `sdlc work-item list --json` (272 work items), the titles of every work item that is not complete or withdrawn, every `work-item-request.md` and `work-item.json` for "feature branch", the request drafts of `requires-approval/`, `accepted/` and `rejected/`, and the process reviews of 2026-11-30 and 2026-12-01. No request or work item asks for grouping planned work items into feature branches. Partial overlap, to be built on and not repeated: WI-0262 (complete as checked on 2026-12-28, requested by the user) starts one integrator per `mergeTarget.branch` with its own integrator lock; its planner's draft `WI-0262-planner-integrator-merge-checkout-per-target` asks that the integrator land into a checkout of the merge target, and states that widening the merge targets `work-item validate` accepts "belongs to the feature-branch work", which is this request.

## Required behavior

Plan, do not implement, feature branches. The result is a design document, committed under `.docs/` (as WI-0123 did for the human-questions inbox), and the implementation work items it proposes, in the order they should land. The design covers:

- Grouping: how planned work items are reviewed and grouped into a feature branch that is their merge target, who decides the grouping, how a work item's `mergeTarget.branch` and `context.branch` relate to the feature branch, how the feature branch is created, kept current with `master`, and finally landed on `master` (the landing is `git merge --no-ff`, as every landing is today), and what happens to a work item that is moved out of a group.
- The dispatcher and integrator changes that keep a single integrator per merge-target branch: how dispatch classifies items per merge target, how WI-0262's per-target integrator count and locks apply to a feature branch, which checkout an integrator merges in (see WI-0262's planner draft), and how the landing of a feature branch on `master` is serialized with the one-at-a-time landings of individual work items.
- The merge train and the branch refresher (`.claude/scripts/sdlc-branch-refresher.mjs`): how each treats a work item whose merge target is a feature branch, which locks and checkout it uses, and who lands the feature branch itself on `master`.
- The work-item changes this needs: the `mergeTarget.branch` rule in `src/core/branch-validation.ts` and the schemas that restrict it, `work-item start`, `work-item validate`, the hooks and the agent guard where they assume `main` or `master`, the release and tag rules (a feature branch never carries a release tag), and the planning branches and merge messages.
- The implementation work items the design proposes, in order, each with the paths it owns, its dependencies (including WI-0262) and its priority, and the evidence tiers that can prove it.

## Scope limits

- Design only: no command, schema, hook, agent definition or orchestrator script or configuration is changed by this work item.
- Individual work items keep merging into master one at a time, through the merge train or the integrator, until the implementation work items this design proposes have landed. The design may not change that sooner.
- The planner caps stay as they are (P23: no action); the design may not propose changing them.
- WI-0262 keeps the per-merge-target integrator count and locks, and its planner's draft keeps the integrator's checkout; this work item builds on them and does not redo them. The four work items on the guard's command splitter (WI-0102, WI-0196, WI-0198, WI-0199) are complete and are not part of it.
- No push, no tag, no remote or provider change.
