---
title: Reserve urgent-only dispatch capacity per role (urgent caps)
priority: urgent
---

Observed need
Dispatch fills every role up to its cap (.claude/sdlc-orchestrator.json: implementer 4, planner 10, reviewer 10, strategyReviewer 10, scopeRequestReviewer 1, integrator 1). When the caps are full of long-running medium or low priority work, a new urgent work item cannot start any stage until one of those finishes. WI-0233 makes urgent work, and everything that blocks it, start first among the candidates, but ordering only helps once a slot is free. Several long-running medium implementations can still hold an urgent item back for hours.

Goal
Keep spare capacity that only urgent work can use, so an urgent item is planned and dispatched as soon as it arrives and then follows WI-0233's ordering through the rest of the cycle.

Depends on
WI-0233. Related, not dependencies: WI-0149 (per-repository orchestrator configuration) should carry urgentCaps wherever it carries caps; WI-0231 (pause a stage) pauses urgent and non-urgent starts alike unless it says otherwise; WI-0099 (configuration without relaunch) applies to urgentCaps as to caps. The planner records WI-0233 in dependsOn.

Definition of urgent
- "Urgent" below means the dispatcher's classification, not a record field: a candidate is urgent when the effectivePriority the dispatch classification computes for it (WI-0233) is urgent.
- That covers an item whose own priority is urgent and every item an urgent item waits on, directly or transitively, through any waiting source WI-0233 counts: work-item.json dependsOn, request front-matter dependsOn, recorded wait-planning, and re-review holds.
- The reserve check reads effectivePriority from the same classification run that builds the start list. It never reads the priority of work-item.json or work-item-request.md on its own, and it does not recompute urgency separately.
- An item whose own priority is urgent but whose classification is not a start candidate (blocked, needs-user, claimed) uses no capacity; the items blocking it are the ones that inherit urgent and may use the reserve.

Required behavior
1. Urgent caps.
   - Add a configuration key urgentCaps to .claude/sdlc-orchestrator.json, one integer per role: planner, strategyReviewer, implementer, reviewer, scopeRequestReviewer. Each is the number of agents of that role reserved for urgent work, on top of caps.
   - Default 3 for each of those roles, in DEFAULT_CONFIG.
   - integrator has no urgent cap: caps.integrator stays exactly 1. A urgentCaps.integrator key, an unknown role key, or a value that is not an integer of at least 0 fails config validation, like the existing caps checks.
   - Missing urgentCaps or a missing role in it means the default.
2. Start rule, per role, with running = the role's claims of every priority:
   - A non-urgent candidate starts only while running < caps[role].
   - An urgent candidate starts while running < caps[role] + urgentCaps[role].
   - So urgent work uses the regular cap first. An urgent item enters the urgent reserve only when the regular cap is already full. Dispatching urgent work within the regular cap does not touch the reserve.
3. Replenishment.
   - No claim is labelled regular or reserve; the rule counts running agents only. When any running agent of a role finishes, the count drops and the reserve is free again before any regular slot is.
   - While running >= caps[role], no non-urgent candidate of that role starts, even when it is first in a list that has no urgent candidates. Non-urgent work drains until running is below caps[role] again.
   - Example: implementer caps 4, urgentCaps 3. Four medium implementations run. An urgent item starts as the 5th. When one medium finishes (running 4), no medium starts; a second urgent item may still start. Only when running falls to 3 does the next medium start.
4. Order. The start list keeps WI-0233's order. A non-urgent candidate skipped by rule 2 does not stop later urgent candidates of the same role from being considered, and an urgent candidate never waits behind a skipped non-urgent one.
5. Integrator. The single integrator slot is unchanged; urgent integrations are ordered first by WI-0233. The integrator lock still applies.
6. Reporting.
   - The dispatch classification reports urgentCaps next to caps.
   - Every start entry states which capacity it uses: regular (running before it was below caps[role]) or reserve.
   - The classification reports, per role, running, caps, urgentCaps and the urgent candidates held because both were full; the planner chooses where (counts is a stage-to-count map today).
   - sdlc-status.mjs and the sdlc-claude-entry report line show reserve use per role, for example implementer 5/4+3.
   - Update the sdlc-claude-entry definition: start list already applies caps, urgent caps, claims and locks.
7. Tests:
   - default urgentCaps is 3 per non-integrator role; a configured value overrides it; 0 disables the reserve for that role;
   - config validation rejects urgentCaps.integrator, an unknown role, a negative or non-integer value;
   - an urgent candidate starts within the regular cap without entering the reserve (start entry says regular);
   - with the regular cap full, an urgent candidate starts in the reserve, up to caps + urgentCaps, and no further;
   - with the regular cap full, a non-urgent candidate does not start, including when there are no urgent candidates;
   - an item whose own priority is low or medium but which an urgent item waits on uses the reserve, for each waiting source: work-item.json dependsOn, request front-matter dependsOn, wait-planning, re-review hold, and through several levels;
   - a non-urgent item that no urgent item waits on does not use the reserve, even when an urgent item exists elsewhere;
   - once the urgent waiter completes or no longer waits on it, the item loses urgent and the reserve check treats it as non-urgent;
   - the start entry reports the effectivePriority and priorityFrom that qualified it for the reserve;
   - the replenishment example in rule 3, step by step;
   - the integrator never exceeds 1, whatever the urgent candidates;
   - claims and locks still apply; no record is modified.

Scope limits
- Do not change the ordering keys of WI-0233, the integrator invariant, claims, locks, re-review hold rules, or merge procedures.
- gateConcurrency is unchanged: an urgent agent in a reserve slot may still wait for a gate run behind non-urgent ones. Prioritizing gate runs is a separate request if wanted.
- Do not preempt, stop or pause running agents to free capacity.
- Do not change the steward entry or its place.
- Do not add per-priority caps beyond urgent (high, medium and the rest share the regular cap).
- Do not change the values in this repository's .claude/sdlc-orchestrator.json beyond what config validation requires; the defaults supply urgentCaps.
