---
title: Order dispatch by inherited priority and priority-weighted unblocking, and let planners wait for unplanned dependencies
priority: urgent
---

Observed need
In repository /home/michael/src/github/sdlc on 2026-11-30, 31 work items were blocked:
- 16 were held by the re-reviews of WI-0101 and WI-0114, because landing them would outdate those re-reviews.
- 11 more depended (dependsOn) on items in that held group: WI-0099, WI-0110, WI-0121, WI-0126, WI-0128 and WI-0156.
- So 27 of the 31 waited on two review starts. The WI-0118 and WI-0150 reworks accounted for 3 of the other 4.

The start order in .claude/scripts/sdlc-dispatch-preview.mjs (WI-0188) is the item's own priority, then stage, then work-item ID, with the two integrator stages ordered by time waited. That causes four problems:
- Priority isn't inherited. An item blocking urgent or high work is ranked by its own lower priority.
- Ties go by ID. When a role's cap binds (implementer cap 4 with 28 implement and 5 rework items), an item that unblocks high-priority work can start after one that unblocks nothing, purely because of its ID.
- The integrator ignores priority. Its single slot serves integrate and plan-integrate in waited-longest order, so an urgent merge waits behind lower-priority planning merges. In this session, 18 planning merges ran one at a time.
- Waiting on an unplanned dependency means a manual flag. WI-0161, WI-0200 and WI-0206 each spent a planner run only to stop and be flagged for the user, because a dependsOn naming a request-only item fails work-item validate. Their planners identified the missing plans (WI-0206 needs WI-0205's; WI-0200 needs WI-0205's and WI-0206's), but the only way to record that was a needs-user flag, cleared by hand.

Required behavior
1. The planner owns dependsOn.
   - sdlc-planner is responsible for the accuracy and completeness of dependsOn in work-item.json. It analyses the request, the design documents it cites, and the open work items for every work item this one needs, and records each one.
   - Request front matter (WI-0072) may carry an optional dependsOn list as a hint from the requester. sdlc work-item new --request validates that every listed ID exists. The planner treats the list as input to confirm, extend or correct, not as authoritative.
   - The strategy reviewer checks dependsOn as part of its review.
   - Update sdlc-planner.md and sdlc-strategy-reviewer.md accordingly.
2. The planner can wait for unplanned dependencies.
   - When the planner finds dependencies that are still request-only (not planned on the primary branch), it does not flag the item for the user and commits nothing. It records the wait with a new state-script command: wait-planning --work-item <ID> --on <IDs> --by sdlc-planner --reason <text>.
   - The classification shows such an item as blocked, with reason waits for planning of <IDs>. Once every listed item's plan is on the primary branch, it returns the item to plan with no user action, and the planner runs again from current master.
   - The planner may record a new wait on a later run if its analysis finds further unplanned dependencies.
   - A request-only item whose front-matter dependsOn names a request-only item is classified the same way before any planner runs.
   - Update the planner definition to use wait-planning instead of flag for this case. flag stays for questions only the user can answer.
3. Waiting set. For every open work item X, compute unblocks: the sorted list of distinct open items that transitively wait on X.
   - Direct waiters: items naming X in work-item.json dependsOn, in request front-matter dependsOn while request-only, or in a recorded wait-planning; and items held for X's re-review (holdIntegrationsDuringReReview and holdIntegrationsAfterAcceptedReReview).
   - Transitive: the items waiting on those, recursively.
   - Count each item once, ignore complete items, and guard against cycles.
4. Effective priority. effectivePriority(X) is the highest priority among X and every item in unblocks(X): urgent > high > medium > low > nit, with medium when none is stated. For example, WI-0300 (low) blocks WI-0301 (medium), which blocks WI-0302 (urgent): both WI-0300 and WI-0301 are dispatched as urgent. It is used only for ordering and is never written into any record.
5. Priority-weighted unblocking.
   - unblocksWeight(X) is the sum, over every item in unblocks(X), of that item's own priority weight: nit = 0, low = 1, medium = 2, high = 3, urgent = 4, with an unstated priority counting as medium.
   - It uses each waiting item's own priority, not its effective priority, so priorities are not counted twice along a chain.
   - For example, X unblocks one urgent item (weight 4) and Y unblocks three low items (weight 3): X ranks first.
6. Start order for every role:
   - effectivePriority;
   - then unblocksWeight, higher first;
   - then unblocksCount, higher first, so an item that unblocks only nit work still ranks above one that unblocks nothing;
   - then the existing stage order;
   - then work-item ID.
7. Integrator order. For integrate and plan-integrate, the same four keys apply before the waited-longest rule. That rule only breaks ties after them. Update the WI-0188 comment to match.
8. Reporting.
   - Every start and items entry carries priority (the item's own), effectivePriority, priorityFrom (the waiting item that set the effective priority, absent if it is the item's own), unblocks, unblocksCount and unblocksWeight.
   - counts adds a breakdown of startable and blocked items by effective priority.
   - The dispatcher definition shows that breakdown in its report line.
9. Tests:
   - inheritance through one level and through several levels (the WI-0300/0301/0302 example);
   - the highest priority wins among several waiters;
   - the weights: one urgent outranks three low; nit waiters add 0 weight but count; an unstated priority counts as medium;
   - every waiting source counts, for unblocks, weight and inheritance: re-review holds, request-level dependsOn and recorded waits;
   - complete items are ignored, cycles terminate, and a shared item is not double-counted;
   - an urgent integrate starts before an older low plan-integrate;
   - waiting for planning:
     - wait-planning makes an item blocked, and it returns to plan once its dependencies' plans land;
     - a recorded wait can be extended by a later planner run;
     - a request-level dependsOn naming a request-only item is blocked before any planner runs;
   - work-item new --request rejects unknown dependsOn IDs;
   - the planner and strategy-reviewer definitions name their dependsOn duties;
   - no record is modified by ordering;
   - caps and claims still apply.

Scope limits
- Do not change caps or add slot reservations, claims, locks, re-review hold rules, or merge procedures.
- Do not write effectivePriority or weights into any record.
- Do not migrate existing requests. The front-matter dependsOn is optional, and items without it behave as today.
- Do not add critical-path ranking, starvation aging, or model choice by priority. Those are separate requests if wanted.
- The steward entry keeps its current place.
- After this lands, the WI-0200 and WI-0206 needs-user flags can be replaced by wait-planning records. That is an operator step, not part of this work item.
