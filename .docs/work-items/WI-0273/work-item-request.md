---
title: "PERF: INTEGRATOR: verify master in a background worktree and signal when master is broken"
priority: urgent
authoredBy: sdlc-claude-entry WI-0262
fromRepository: sdlc
---


## Observed need

In the sdlc repository the integrator re-runs the full suite on master after each merge, while holding the single
integrator slot (steward process review 18, proposal P31). If that run were taken off the integrator's critical path
(see the request "PERF: INTEGRATOR: skip the second full-suite run when the merged tree equals the gated tree"),
something else must still notice a broken master quickly and stop work that would pile onto it.

Related mechanisms already exist: WI-0097 reports a failing gate on the primary branch once, WI-0144 adds
`primary-gates-admit`, and the dispatch classification holds integrations while the primary gates fail
(`holdIntegrationsWhilePrimaryFails`).

## Required behavior

- After each merge to the primary branch, a deterministic process (not an agent) cuts a fresh worktree at the new tip
  and runs the gates there, under the gate-concurrency limit. The integrator does not wait for it.
- When it fails, it records a master-broken signal in the orchestrator state. The signal names the failing gate,
  the tip and, by bisecting the merge commits since the last good tip, the first bad merge.
- While the signal is set:
  - the dispatcher starts no `integrate` stage; `plan-integrate` still proceeds, because it adds only
    `.docs/work-items/<id>/` files;
  - the rebase and integrate preconditions in the agent definitions stop an agent from rebasing or merging onto a
    broken master.
- The signal clears when the gates pass at a later tip. The failure is shown to the user as an attention entry, as
  `primary-gates-failed` is today.
- The deterministic process needs to be non-blocking and not prevent agents from continuing. It's purpose is to
  increase merge to master throughput by offloading final master merge full test suite runs.

## Scope limits

- The process files no work item and approves nothing. Turning a failure into a work item stays with the user or
  the existing request-draft path; the "master-urgent priority with automatic filing" idea is not part of this
  request.
- Build on `primary-gates` and `holdIntegrationsWhilePrimaryFails` rather than add a parallel mechanism.
- Do not change which gates run or their order.
