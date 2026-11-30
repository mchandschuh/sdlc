# Recommended work-item statuses

This document recommends a status set on which orchestration is based
primarily on the work-item status plus the priority that WI-0072 plans to add. It is a
recommendation only: nothing here is adopted by a schema, command, hook, agent
definition or script. Where a transition would need an agent to do something
its definition does not allow today, that is listed under "What adoption would
change".

[current-statuses.md](current-statuses.md) describes today's statuses and the
dispatch stages this set replaces. [approaches.md](approaches.md) discusses how
the values should be defined (a fixed enum, values the integrating system
defines, or both).

## Principles

1. **The status names who acts next.** Each status has at most one acting
   agent. The dispatcher selects an agent from the status alone, and orders
   candidates for that agent by priority.
2. **One status, one meaning.** A value means the same thing wherever it is
   read. Today `complete` means "reviewed, not merged" on a context branch and
   "merged" on the primary branch; the recommended set gives those two
   situations two values.
3. **One place to read it.** The status is read from the work item's home (see
   below), not combined from several copies.
4. **Status does not hold what Git cannot carry.** Whether an agent process is
   running (claims), stale locks, and integrity errors stay in the orchestrator
   state. They are overlays that hold an item back; they never choose an agent.
5. **Cross-item facts stay derived.** Whether a work item's dependencies are
   `complete` is read from the dependencies' own statuses each time, not copied
   into the dependent item.
6. **Prompt facts are not selectors.** The round number, the path of a findings
   record, a handoff brief, the planner tier, or the files a re-review must
   cover are given to the agent the status selected. They are recorded beside
   the status, not encoded in it.

## Where the status is recorded and read

| Phase | Home of the status |
| --- | --- |
| Request only | The request, `work-item-request.md`. Every request-only item is `requested` without a field; a request that is withdrawn needs a stored value, which is the subject of WI-0100 (for example front matter, which WI-0072 plans for `title` and `priority`). |
| Planning | `work-item.json` on the planning branch `<ID>-planning`. |
| Planned, not started | `work-item.json` on the primary branch. |
| Started | `work-item.json` on the context branch. The primary branch keeps `in-progress` from the `sdlc work-item start` commit until the merge, so `sdlc work-item list` on the primary branch shows the item as in progress. |
| Merged | `work-item.json` on the primary branch. |

Selection rule for the home: the context branch if it exists; otherwise the
planning branch if it exists; otherwise the primary branch (with
`work-item.json`), otherwise the request. Every transition that lands a branch
(`plan-accepted` to `ready`, `approved` to `complete`) is committed on that
branch by the integrator before it merges, so the merged record carries the
new value and no value is reinterpreted after the merge.

## The statuses

| Status | Meaning | Acting agent (stage today) |
| --- | --- | --- |
| `requested` | A request exists and nobody has planned it. | `sdlc-planner` (`plan`). |
| `plan-review` | The planner committed planning records that no strategy-review round has reviewed yet. | `sdlc-strategy-reviewer` (`strategy-review`). |
| `plan-revision` | Planning must be revised: a strategy-review round returned `revise`, or the user sent the plan back. | `sdlc-planner` (`plan-revise`). |
| `plan-accepted` | Planning is accepted (or its required findings were declined) and waits to be merged into the primary branch. | `sdlc-integrator` (`plan-integrate`). |
| `ready` | Planning is on the primary branch and implementation has not started. | `sdlc-implementer` (`implement`), once every `dependsOn` item is `complete`; none while one is not. |
| `in-progress` | Implementation has started on the context branch and is not finished. | `sdlc-implementer` (`resume`) when no agent holds the item; none while an implementer holds it. |
| `scope-review` | The implementer asked to widen the task's ownedPaths and stopped. | `sdlc-scope-request-reviewer` (`scope-request-review`). |
| `in-review` | The implementation is recorded as finished and waits for independent review, or for a re-review after the branch was rebased. | `sdlc-reviewer` (`review`). |
| `rework` | A review requested changes, or the integrator handed the branch back because bringing it up to date needs implementation work. | `sdlc-implementer` (`rework`), once every `dependsOn` item is `complete`; none while one is not. |
| `approved` | The review accepted the work; it waits to be gated and merged. | `sdlc-integrator` (`integrate`). |
| `needs-user` | Only the user can decide how to continue (round limit reached, scope request rejected, competing requirements, a flag raised by an agent). | None. The entry session asks the user. |
| `deferred` | The user postponed the item; it keeps its records and can return. | None. |
| `complete` | Merged into the primary branch. Terminal. Satisfies `dependsOn` and counts toward the steward. | None. |
| `withdrawn` | The user decided the item will not be done. Terminal. Does not satisfy `dependsOn`. | None. |

## Transitions

Every target in this table is a status defined above. "User" means the user
decides and the entry session (`sdlc-claude-entry`) carries the answer out with
a status command; no such command exists today.

| From | To | Who moves it | When |
| --- | --- | --- | --- |
| `requested` | `plan-review` | `sdlc-planner` | It commits the planning records on the planning branch. |
| `requested` | `deferred` | User | The request is postponed. |
| `requested` | `withdrawn` | User (the WI-0100 mechanism) | The request is no longer wanted. |
| `plan-review` | `plan-accepted` | `sdlc-strategy-reviewer` | Its findings record has verdict `accept`. |
| `plan-review` | `plan-revision` | `sdlc-strategy-reviewer` | Verdict `revise` in a round below `strategyRounds`. |
| `plan-review` | `needs-user` | `sdlc-strategy-reviewer` | Verdict `revise` in the last allowed round. |
| `plan-revision` | `plan-review` | `sdlc-planner` | It replaces the planning commit. |
| `plan-revision` | `plan-accepted` | `sdlc-planner` | It declines every required finding of the round as out of proportion; the reason is recorded for the integrator. |
| `plan-accepted` | `ready` | `sdlc-integrator` | Stage `plan-integrate`: after its checks it commits `ready` on the planning branch and merges it with `--no-ff`. |
| `plan-accepted` | `plan-revision` | User | The user sends accepted planning back (today `STATE planning --status revise-requested`). |
| `plan-accepted` | `needs-user` | `sdlc-integrator` | The planning merge conflicts (it is flagged today). |
| `ready` | `in-progress` | `sdlc work-item start`, run by `sdlc-implementer` | Stage `implement`. |
| `ready` | `deferred` | User | Postponed before it started. |
| `ready` | `withdrawn` | User | Dropped before it started. |
| `in-progress` | `in-review` | `sdlc-implementer` | Its commit sets the implementation task to `implemented`. |
| `in-progress` | `scope-review` | `sdlc-implementer` | It commits what is sound and records a scope request. |
| `in-progress` | `needs-user` | `sdlc-implementer` | It cannot finish as planned and flags the item. |
| `scope-review` | `in-progress` | `sdlc-scope-request-reviewer` | It approves, in the commit that widens ownedPaths. The implementer resumes; findings of a review the branch has not addressed are still handled as rework. |
| `scope-review` | `needs-user` | `sdlc-scope-request-reviewer` | It rejects the request. |
| `in-review` | `approved` | `sdlc-reviewer` | No `high` finding remains. |
| `in-review` | `rework` | `sdlc-reviewer` | A `high` finding in a round below `reviewRounds`. |
| `in-review` | `needs-user` | `sdlc-reviewer` | A `high` finding in the last allowed round. |
| `rework` | `in-review` | `sdlc-implementer` | Its commit leaves the implementation task `implemented` again. |
| `rework` | `scope-review` | `sdlc-implementer` | As from `in-progress`. |
| `rework` | `needs-user` | `sdlc-implementer` | As from `in-progress`. |
| `approved` | `complete` | `sdlc-integrator` | Stage `integrate`: after every gate passes it commits `complete` on the context branch and merges it with `--no-ff`. |
| `approved` | `in-review` | `sdlc-integrator` | After its rebase, files changed by both the primary branch and the item need a re-review; the files are recorded beside the status. |
| `approved` | `rework` | `sdlc-integrator` | Bringing the branch up to date needs implementation work (today's handoff); the brief is recorded beside the status. |
| `approved` | `needs-user` | `sdlc-integrator` | The requirements of this item and one already on the primary branch conflict, or resolving the rebase would change scope. |
| `needs-user` | the status it came from, `plan-revision`, `rework`, `deferred` or `withdrawn` | User | The user answers. The status it came from is recorded when it enters `needs-user`. |
| `deferred` | the status it came from | User | The user resumes the item. |
| `deferred` | `withdrawn` | User | The user drops it. |
| `complete` | (none) | | Terminal. |
| `withdrawn` | (none) | | Terminal. |

## Choosing the next work item: status plus priority

WI-0072, which is active and not yet on the primary branch, plans to give
each request a priority, `urgent`, `high`, `medium`, `low` or `nit`, in the
request's front matter, with `medium` as the default of `sdlc work-item new`,
and to have the planner copy it into an optional `priority` of
`work-item.json`. This document assumes that design. Records written before it
lands have no priority; they would be treated as `medium`, the planned default
for a request that names none.

A work item is a candidate when:

1. its status has an acting agent (the table above);
2. no overlay holds it: no `needsUser` flag for a runtime condition, no stale
   claim, and its record is readable;
3. no live claim exists on it (the agent for it is not already running); and
4. for `ready` and `rework` only, every `dependsOn` item is `complete` on the
   primary branch.

Candidates are grouped by the agent their status selects. For each agent with
free capacity under its configured cap, candidates are taken in this order:

1. effective priority, `urgent` first and `nit` last, as the dispatch start
   list does since WI-0233: the highest priority among the candidate and every
   open item that transitively waits on it (its unblocks, through `dependsOn`,
   a request's front-matter `dependsOn` or recorded planning wait, and the
   re-review holds on integrations);
2. within one effective priority, the higher unblocks weight first: the sum of
   the own priorities of its unblocks (`nit` 0, `low` 1, `medium` 2, `high` 3,
   `urgent` 4);
3. then the higher unblocks count first;
4. then the status closest to done first, as today's `START_ORDER` does:
   `plan-accepted` and `approved` sharing one place, then `in-review`,
   `plan-review` and `scope-review`, then `rework`, then `in-progress`, then
   `ready`, then `plan-revision`, then `requested`;
5. within `plan-accepted` and `approved`, and only between candidates equal in
   the four keys above, the candidate that has waited longest first, as
   `START_ORDER` does since WI-0188: the oldest author date of the commit at the
   tip of the branch the integrator lands (the planning branch for
   `plan-accepted`, the context branch for `approved`), so that neither status
   keeps the other from starting; equal dates keep `plan-accepted` before
   `approved`, then the lower work-item identifier; within any other status, the
   lower work-item identifier (numeric order).

Effective priority comes before closeness to done because priority is the
user's explicit statement of what matters, and an item that higher-priority
work waits on serves that work; the weight and count of the waiting items then
favour the item that unblocks the most. Closeness to done keeps its value as
the tie-breaker that frees worktrees and caps early. The consequence is that a
`low` item that nothing more important waits on waits as long as
higher-priority work for the same agent exists. That is intended; ageing
(raising priority with time) is not recommended until
starvation is observed. `sdlc work-item next` would use the same order for
the statuses an implementer acts on. WI-0073 owns that change to the queue.

## Mapping from today's states

| Today | Recommended | Notes |
| --- | --- | --- |
| Request-only (`written`) | `requested` | While a planning branch exists, its state maps as today's stage does: `plan-review` (stage `strategy-review`), `plan-revision` (`plan-revise`), `plan-accepted` (`plan-integrate`). |
| `planned` | `ready` | The flow already uses `planned` to mean "planning merged, not started". |
| `accepted` | `ready` | Unused. Its schema meaning, accepted and permitted to start, is what `ready` means. |
| `active` | `in-progress` | On a context branch the branch facts give the precise value: `in-review` (implementation `implemented`, not reviewed), `rework` (changes requested or handoff), `scope-review` (open scope request), `approved` (`complete` on the context branch). |
| `blocked` | `needs-user` | Its schema meaning, a material blocker with an owner or next action, is a decision for the user. Dependency waits are not a status (principle 5). |
| `implemented` | `in-review` | The implementation is recorded as finished; review is the next step. |
| `implemented-unproven` | `in-progress` | Validation or evidence is still missing, so the implementer is not finished. |
| `complete` | `complete` on the primary branch; `approved` on a context branch | Splits today's two meanings. |
| `deferred` | `deferred` | Same meaning, now with a defined way back. |

## Every dispatch stage of today

The per-item stages of `.claude/scripts/sdlc-dispatch-preview.mjs`, and what
selects each under the recommendation. The non-item stage `steward` stays a
count of `complete` items not yet covered by a process review, and the `info`
attention notes are not about a work item; neither is selected by a work
item's status.

| Stage today | Selected by | Fact other than status and priority still needed, and why |
| --- | --- | --- |
| `plan` | `requested` | None to choose the stage. Whether a planning branch already exists and whether the planner asked for the upgrade model are inputs to the planner's prompt and model, not selectors. |
| `plan-revise` | `plan-revision` | None to choose the stage. The findings record, round and tier are prompt facts. |
| `strategy-review` | `plan-review` | None to choose the stage. The planning commit under review is a prompt fact. |
| `plan-integrate` | `plan-accepted` | None to choose the stage. A declined round's reason is a prompt fact. |
| `implement` | `ready` | The status of every `dependsOn` item. It is a fact about other work items; copying it into this item would need every completion to rewrite its dependants, and the copy could go stale. |
| `in-progress` | `in-progress` with a live claim | The claim. Git cannot record whether an agent process is running; only the orchestrator state can. |
| `resume` | `in-progress` with no claim | The claim, for the same reason. This also covers an item whose implementer stopped before its first commit, which today stays `in-progress` with nothing started. |
| `review` | `in-review` | None to choose the stage. The round and, for a re-review, the shared files are prompt facts. |
| `rework` | `rework` | The status of every `dependsOn` item, as for `implement`. The findings record or handoff brief is a prompt fact. |
| `integrate` | `approved` | None to choose the stage. Whether the branch is behind the primary branch is the integrator's own check. |
| `needs-user` | `needs-user` | Runtime overlays still send an item to the user without a status change: a flag for a runtime condition, a stale claim, or a record that cannot be read. Git cannot carry a process's liveness, and an unreadable record has no status to read. |
| `blocked` | `ready` or `rework` with a `dependsOn` item not `complete` | The dependencies' statuses, as for `implement`. |
| `scope-request-review` | `scope-review` | None to choose the stage. The requested paths and reason are prompt facts. |
| `other` | `deferred` and `withdrawn` (no acting agent) | None. With a fixed enum no other value can occur; for values an integrating system defines, see approaches.md. |

## What adoption would change

If the recommendation were adopted (by a later work item, not this one):

- work-item/v3 would gain a successor schema with these values; `planned`,
  `accepted`, `active`, `blocked`, `implemented` and `implemented-unproven`
  would be removed after a migration that applies the mapping above.
- The planner would write `plan-review`; the strategy reviewer, the
  scope-request reviewer and the integrator would each commit a status change,
  which their definitions do not allow today (the strategy reviewer writes
  only its findings record, the scope-request reviewer changes only ownedPaths
  and changes no file on rejection, and the integrator changes only conflict
  resolutions).
- A strategy-review round is current today only while it names the newest
  commit that changed the planning records. Status-only commits by the
  strategy reviewer and the integrator would have to be excluded from that
  rule, and the integrator's `plan-integrate` check would run before its own
  status commit.
- `STATE flag` would remain for runtime conditions; an agent that needs a
  user decision would commit `needs-user` with the status it came from.
- `sdlc work-item start` would require `ready` and commit `in-progress`;
  `scopeRequestCheck` would accept `in-progress` and `rework` instead of
  `planned` and `active`; `sdlc work-item list --status` would list the new
  values; the pre-push release-impact check would keep reading transitions to
  `complete`.
- The dispatch classification would read the status from the item's home and
  keep only the claim, overlay and dependency checks listed above.
