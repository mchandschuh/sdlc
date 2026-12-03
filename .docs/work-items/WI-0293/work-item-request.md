---
title: "PERF: INTEGRATOR: the merge train must also land accepted plans (plan-integrate)"
priority: urgent
authoredBy: sdlc-claude-entry WI-0274
fromRepository: sdlc
---


## Observed need

Repository: sdlc, work item WI-0274 (merge train, merged as 09bbf206 on 2026-12-03). The user, who operates the
dispatcher, stated that the merge train MUST also take `plan-integrate` work items, because accepted plans are almost
always zero-conflict merges.

Evidence: `.claude/scripts/sdlc-merge-train.mjs` takes only work items in stage `integrate`. Its header lists the
`integrate` stage only, and the only mention of `plan-integrate` is a claim filter at line 513. The classification
offers a `plan-integrate` entry only when no `integrate` entry can start, so while integrates keep arriving a plan
waits. On 2026-12-03 seventeen items waited: eleven `plan-integrate` and six `integrate` (WI-0162, 0213, 0238, 0247,
0252 and 0257 among the integrates). The installer series (WI-0285, WI-0286) sat at `plan-integrate` behind
integrates that were not part of it, which stalled WI-0287 to WI-0290. A plan changes only
`.docs/work-items/<ID>/`, so it needs no rebase, no gates and no re-review.

## Required behavior

- The train takes `plan-integrate` items as well as `integrate` items, in one pass under one integrator lock.
- A plan joins the train when the stage's own preconditions hold, as the integrator definition's `plan-integrate`
  step 1 states them: an accepting strategy round for the newest planning commit, the work item still request-only on
  the primary branch, a clean planning worktree, and a planning branch that changes nothing outside
  `.docs/work-items/<ID>/`. A plan that fails a check is left for the integrator agent with its reason, and is not
  ejected.
- The plan is landed as the integrator's `plan-integrate` stage lands it: advisory overlap check, `git merge --no-ff`
  with the prescribed message (the `Overlaps:` and `Declined findings:` paragraphs when they apply, the configured
  commit trailer last), validation of the merged work item, dependents update committed on its own, cleanup of the
  planning worktree and branch, and clearing of the planning state. No gate or test-suite run is needed.
- Order: plans do not wait behind integrates. A plan lands first when it is cheaper, since a plan merge changes only
  records and does not invalidate an integrate item's gated tip (landed records, WI-0128).
- The record `merge-train.json` lists plans left, with reasons, as it lists integrates left. While the train process
  is alive, the classification gives the integrator agent only the items the train left, plans included.
- Build on the landing logic that WI-0202 (`land-plan`) adds, if it has landed, instead of a second implementation.
  Take the commit trailer from the configuration, as the integrator does.

## Scope limits

- Do not change the integrator agent's behavior for the items the train leaves.
- Do not change the classification's rule that offers `plan-integrate` only when no integration can start, except
  that the train's record may limit what the agent is offered.
- Do not add work-item filtering or an installer-only mode. The train handles every item of the repository.
- The train also honors paused stages; see the draft `WI-0274-sdlc-reviewer-merge-train-ignores-pause`, which is a
  separate request.
