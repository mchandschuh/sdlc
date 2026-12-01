---
title: "PERF: INTEGRATOR: merge a train of non-conflicting work items under one master lock"
priority: urgent
authoredBy: sdlc-claude-entry WI-0262
fromRepository: sdlc
---


## Observed need

In the sdlc repository on 2026-12-01 the `integrate` queue reached 14 completed work items while one integrator merged
one item at a time. Each merge rebased the branch, ran three gates, merged and re-ran the suite on master, which
took roughly four to five minutes per item. Most queued items shared no files with each other.

## Required behavior

- A deterministic process looks at the work items in stage `integrate` and finds the ones that can be merged without
  a conflict. It uses `git merge-tree --write-tree` between each pair, and between each item and the primary branch,
  and does not rely on `ownedPaths`.
- It forms a train of those items, in dispatch priority order, takes the primary-branch lock (the integrator lock
  and the main-checkout lock it needs) and, for each item in turn:
  1. rebases the branch onto the current tip;
  2. runs the gates on the rebased tip;
  3. merges it with `--no-ff`, with the same merge-message rules as the integrator;
  4. skips the second suite run on master, because the merged tree equals the gated tree (see the request
     "PERF: INTEGRATOR: skip the second full-suite run when the merged tree equals the gated tree").
- A failure ejects that item from the train, leaves the primary branch at the last good merge, and sends the item
  back to its normal path. A rebase that stops on a conflict ejects the item as well, and the existing re-review
  rule (WI-0122) applies to it.
- The lock is released when the train ends. Items that conflict with the train, or with each other, stay in
  `integrate` for the integrator agent, which handles them as it does today.
- The train is valid only while the primary branch moves only in `.docs/work-items/<id>/` records of other work
  items (the landed-records case of WI-0128). Any other movement ends the train and starts a new one.

## Scope limits

- Do not weaken any pre-merge gate, the review requirement, or the re-review rule.
- The integrator agent keeps handling every item the train does not take.
- This request does not cover keeping branches rebased in advance (see "PERF: INTEGRATOR: keep pending integrate
  branches rebased and tested") or a background verifier of master.
