---
title: Compare agent definitions by work-item complexity
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0377
---

## Observed need

To judge whether a changed agent definition is better, its runs must be compared with those of the other definition on similar work. A
definition that got only easy work items would otherwise look better.

## Required behavior

- A comparison on top of `sdlc usage report`, from the same data and code: two or more definitions of one agent, named by digest or
  variant.
- For each, split by the work item's `complexity` and by model: number of runs and work items, tokens, cost, duration, rounds until
  acceptance, share of `revise` results, flags to the user, and failed or crashed runs. `risk` and `levelOfEffort` can be used instead of
  or with `complexity`.
- Counts, median and p90 are always shown. Below a minimum count the result is "not established".
- The output states a difference, never a cause, and names what differed besides the definition, such as the bundle or the model.
- Unscored work items are a separate group and are never mixed in. When scoring is off, the output says what that prevents.
- Downstream effects count: rework in a later stage is attributed to the definition whose work was sent back, where the records show it.
- Text and versioned `--json` output, deterministic as the report is.

## Scope limits

No recommendation, no change to a definition, no experiment.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
