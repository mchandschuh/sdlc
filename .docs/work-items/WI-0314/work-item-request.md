---
title: "Steward: identify human input, rework, slowdown, wasted tokens and wasted time in every repository it reviews"
priority: medium
authoredBy: sdlc-implementer WI-0194
fromRepository: sdlc
---


## Observed need

WI-0194 ("Ensure steward can review other repositories") planned how the sdlc-steward reviews the sdlc process
and its usage in repositories other than the sdlc repository:
`.docs/work-items/WI-0194/steward-other-repositories-plan.md` on branch `WI-0194-steward-other-repositories`.
This request implements change C3 of that plan, which addresses its lack L3 (plan section 1.4) and section 2.

The request of WI-0194 asks the steward to identify "things that require human input, rework, slowdown, wasted
tokens, wasted time" in other repositories, "just like it should be already doing in the sdlc repository".
`.claude/agents/sdlc-steward.md` ("Evidence") does not ask for this as rules:

- Human input: it lists needs-user flags among the events and "user corrections" in transcripts, but asks for no
  count and no classification.
- Rework: it asks to count "upgrade requests, strategy and review rounds per work item", but not to group rework
  by cause or to count handoffs and re-reviews.
- Slowdown: it counts stale claims and locks, but never asks to measure time spent or waited.
- Wasted tokens: neither tokens nor `STATE usage` are mentioned.
- Wasted time: it asks for repeated blocks and retries, but not for the time they cost.

## Required behavior

- `.claude/agents/sdlc-steward.md` names the five kinds of issue and, for each, the evidence and how to identify
  it, in every repository the review reads, the sdlc repository included (plan section 2):
  - human input: `flag`, `clear`, `merge-as-is` and rejected `scope-resolve` events, approved or rejected request
    drafts from that repository, and user corrections; each needs-user occurrence is classified as needing a
    person's decision or caused by the process;
  - rework: rounds beyond the first, `planning` events with `revise-requested` or `upgrade-requested`,
    `handoff`, `rereview` and `scope-request` events, grouped by the cause of their required findings;
  - slowdown: `gate-end` wait and run times, `lock-refused` events, claim-to-release times per stage,
    `release-ended` stale claims, and run durations from `STATE usage --repository`, compared across stages and
    repositories;
  - wasted tokens: the tokens of `STATE usage --repository` runs whose work was not kept (a round that requested
    changes, a flagged, restarted or stale run), summed per stage, agent and model;
  - wasted time: runs that ended without progress and repeated `guard-block` events for one rule, with their
    durations.
- The definition states how a finding becomes a change in the sdlc repository (plan section 2, R1 to R4):
  classified as today; an sdlc defect or missing capability seen in any repository becomes one request draft
  whose `fromRepository` names where it was seen, and one draft names every repository where the same issue was
  seen; a repository's own convention in a consumer (for example its gates or caps) is a proposal to the user in
  the process review.
- The process review reports each kind for each repository read, with counts, and says when a figure was joined
  by hand because no lasting run outcome exists (WI-0239).
- `tests/agent-definitions.test.ts` pins the new rules of the definition.

## Scope limits

- Only the steward definition and its tests. No new command, event type, store or metric; lasting run outcomes
  and costs are designed by WI-0239.
- Which repositories are read, their per-repository sections and their coverage are change C2 of the plan
  (request `WI-0194-implementer-steward-repositories-evidence`); this request builds on it and does not change
  them.
- The sdlc-stability-improver of WI-0110 and its cadence are not changed or depended on; this request changes
  only what the steward looks for.
- The steward still writes and commits nothing in another repository, and still quotes or describes nothing of a
  repository's own content.
