---
title: "PERF: INTEGRATOR: keep pending integrate branches rebased and tested, with an sdlc-rebaser agent for conflicts"
priority: urgent
authoredBy: sdlc-claude-entry WI-0262
fromRepository: sdlc
---


## Observed need

In the sdlc repository on 2026-12-01 the integrator did the rebase, resolved conflicts, and ran the gates for each
work item while holding the single integrator slot. WI-0110, WI-0214, WI-0173 and WI-0135 each needed a conflicting
rebase, then a re-review, then another trip through the integrator. Test failures and conflicts are easier to fix
when the branch is only a few commits behind master; the longer a branch waits, the more it has to absorb, and the
more likely it fails when the integrator finally reaches it.

## Required behavior

- A deterministic background process keeps each branch in stage `integrate` rebased on the current primary branch
  and tested, in dispatch priority order. It takes a per-branch lock for each rebase, runs the gates under the
  gate-concurrency limit, and records the rebased tip and gate results. It moves a branch only when the rebase is
  clean and the gates pass.
- A clean rebase does not need a re-review (WI-0122). A rebase that stops on a conflict goes to a new `sdlc-rebaser`
  agent, whose only job is to resolve it and run the gates. After that the existing rules apply: the work item
  goes to the reviewer for a re-review, then to the integrator for the merge.
- An already rebased and tested branch lets the integrator verify and merge, rather than rebase and test, so the
  integrator slot is held for less time.
- A failing gate on a rebased branch goes back to an implementer through the existing rework path.

## Scope limits

- The `sdlc-rebaser` agent does not review, merge, or change anything beyond what the conflict resolution needs.
- Do not weaken the review or re-review requirements.
- This request does not cover the merge train, the second-suite-run skip or the background verifier of master; it
  should be designed to work with them.
