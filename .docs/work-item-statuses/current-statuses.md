# Current work-item statuses and how the agents use them

This document reviews the work-item statuses as they are on the branch
`WI-0081-work-item-statuses-review`, cut from `master` at the WI-0081 start
commit `cb645de`. It compares three sources:

- the `status` property of `schemas/work-item/v3/work-item.schema.json`;
- the agent definitions in `.claude/agents/`; and
- the dispatch classification in `.claude/scripts/sdlc-dispatch-preview.mjs`
  (`classifyRepository`, `classifyPlanning`, `classifyBranch`), with the
  orchestrator state it reads through `.claude/scripts/sdlc-orchestrator-lib.mjs`.

Two pending work items touch this area and have not reached `master`: WI-0072
adds a `priority` to the request and to work-item/v3, and WI-0070 adds an
`sdlc work-item dispatch` command to replace the preview script. On this
branch the schema has no `priority` property, and dispatch is
`sdlc-dispatch-preview.mjs`.

## Where a status is stored

- A work item with a `work-item.json` has exactly one `status`, a required
  property whose value must be one of the eight enum values below.
- A work item whose directory on the primary branch holds only
  `work-item-request.md` is request-only. It has no status value at all.
  `sdlc work-item list` reports it with the listing label `written`
  (`src/core/discovery.ts`), and the planner definition uses the same word. In
  the integrator definition it is "request-only". `written` is a label, not a
  schema value.
- One record has several copies: the primary branch, the planning branch while
  planning is open, and the context branch while implementation is open. The
  dispatch classification reads the status from the primary branch, and reads
  the context branch's copy only to test for `complete`.

At the start commit of this branch the 118 work items were 65 `complete`,
9 `active`, 8 `planned` and 36 request-only. No record uses `accepted`,
`blocked`, `implemented`, `implemented-unproven` or `deferred`.

## Each status, who reads or sets it, and the dispatch stages it reaches

"Reads" means a definition makes a decision on the value (a precondition, a
rule, a filter). "Sets" means a definition writes the value, or runs the
command that writes it. Words such as "accepted planning" or "an implemented
work item" that do not refer to the status field are not counted; they are
listed under "Observations" below.

| State | Schema description (paraphrased) | Agents that read it | Agents that set it | Dispatch stages |
| --- | --- | --- | --- | --- |
| request-only (no status; listed as `written`) | Not in the schema: the work item has no `work-item.json`. | `sdlc-planner`: its precondition is that the work item is `written` on the primary branch. `sdlc-integrator`: in stage `plan-integrate` it checks that the work item is still request-only on the primary branch. | No agent writes a status. A request-only item is created by `sdlc work-item new`, which `sdlc-steward` runs to file requests, `sdlc-reviewer` runs for worthwhile lesser findings, and `sdlc-implementer` and `sdlc-integrator` run for sdlc tool defects. The state ends when `sdlc-integrator` merges the planning branch, which adds `work-item.json`. | `classifyPlanning` chooses `plan`, `plan-revise`, `strategy-review`, `plan-integrate`, or `needs-user`. A `needsUser` flag or a stale claim turns any of these into `needs-user`. |
| `planned` | Intake is captured but the work item has not passed or has not yet received explicit acceptance after assessment. | `sdlc-implementer`: stage `implement` requires the work item to be `planned`; its lifecycle rule changes only a `planned` item to `active` in its first commit. `sdlc-scope-request-reviewer`: weighs `overlaps`, which the scope check computes from other `planned` or `active` items. | `sdlc-planner` writes the `work-item.json` that carries it; the definition does not name the value, and the records it commits carry `planned` in practice (this work item's record did). `sdlc-integrator` brings that record to the primary branch in `plan-integrate`. | On the primary branch: `scope-request-review` (or `needs-user` when the context branch is missing) while a scope request is open; otherwise, when the context branch has commits beyond the primary branch, the branch classification below; otherwise `blocked` while a `dependsOn` item is not `complete`, else `implement`. `scopeRequestCheck` accepts only `planned` or `active`. |
| `accepted` | After a finalized assessment with no open questions recommends acceptance, an authorized operator explicitly accepts the work item. | None. | None. | `other` ("status accepted is outside the dispatch lifecycle"). `scopeRequestCheck` refuses a scope request for it. |
| `active` | After acceptance when decomposition, implementation, or another authorized delivery activity is actively in progress. | `sdlc-implementer`: its first commit leaves the status alone when it is already `active`. `sdlc-scope-request-reviewer`: through the `overlaps` of `planned` or `active` items, as above. | `sdlc-implementer` runs `sdlc work-item start` under the main-checkout lock, which commits `active` to the primary branch, and sets `active` on the context branch in its first commit if the item is still `planned`. `sdlc-reviewer`, on a re-review that finds a `high` finding, sets the work item and the implementation task back to "the statuses they had before completion"; the definition does not name the value, which is `active` for the work item in this flow. | Same scope-request and branch rules as `planned`. With a context branch that has commits beyond the primary branch: `rework`, `review`, `integrate`, `in-progress`, `resume`, `needs-user`, or `blocked` (below). With no such commits: `in-progress`, whether or not an agent holds the item. |
| `blocked` | Progress cannot continue because a material blocker is recorded with an owner or next action. | None reads it. | None: `sdlc-implementer` is told "Do not use `blocked` or `deferred`", and `sdlc-reviewer` "Do not use `blocked`, which is reserved for an unforeseen blocker, or `deferred`". | `other`. The dispatch stage `blocked` is unrelated: it means a `dependsOn` item is not `complete`. |
| `implemented` | The requested implementation work is recorded as completed, while final completion or release evidence may still be pending. | None, as a work-item status. | None, as a work-item status. | `other`. The task status `implemented` of the implementation task is what selects `review`. |
| `implemented-unproven` | Implementation changes exist but required validation or evidence is incomplete. | None. | None. | `other`. |
| `complete` | The required implementation, validation, and completion evidence has passed and the work item is closed. | `sdlc-implementer`: requires every `dependsOn` item to be `complete` on the primary branch; never sets it; leaves a `complete` work item `complete` on a branch the integrator handed back. `sdlc-integrator`: stage `integrate` requires the work item and its tasks to be `complete` on the context branch and every `dependsOn` item `complete` on the primary branch. `sdlc-planner`: compares the request with every work item that is not `complete` to find dependencies and overlapping ownedPaths. `sdlc-reviewer`: on a re-review the work item is already `complete`. | `sdlc-reviewer` sets the work item, the test strategy, the implementation task and the review task to `complete` on the context branch when no `high` finding remains. The value reaches the primary branch only through the `sdlc-integrator` merge; the integrator does not edit it. | Read in two places with two meanings. On the primary branch the work item is finished: it is not classified, it is added to `completed`, which makes the non-item stage `steward` due after `stewardEvery` such items and the non-item stage `stability-improver` due after `stabilityImproverEvery` such items, it satisfies other items' `dependsOn`, and `planningOverlap` skips it. On the context branch it means "reviewed and accepted, not yet merged": `classifyBranch` chooses `review` as a re-review when files changed by both the item and the primary branch are found (a `reReview` request not yet followed by a review commit, or merges of the primary branch after the last review), else `integrate`. |
| `deferred` | An authorized decision explicitly postpones the work item. | None. | None: `sdlc-implementer` and `sdlc-reviewer` are told not to use it. | `other`. |

## Each agent definition

| Agent | Statuses it reads | Statuses it sets |
| --- | --- | --- |
| `sdlc-claude-entry` | None. It reads only dispatch stages: it starts the `start` entries and asks the user about `needs-user` items and attention entries. | None. It changes orchestrator state only (claims, `release`, `unlock`, `clear`, `flag`). |
| `sdlc-planner` | Request-only (`written`), as its precondition; `complete`, to find the items to compare with. | The `work-item.json` it writes carries `planned` in practice; the definition does not name a status value. |
| `sdlc-strategy-reviewer` | None. Its preconditions are the round and commit in its prompt. | None. It writes only its findings record. |
| `sdlc-implementer` | `planned` (stage `implement` precondition), `active` and `complete` (lifecycle rule), `complete` (`dependsOn` precondition). | `active`, through `sdlc work-item start` and in its first context-branch commit. Never `complete`; never `blocked` or `deferred`. |
| `sdlc-reviewer` | `complete`, on a re-review. | `complete` when no `high` finding remains; back to the earlier value (`active`) on a re-review with a `high` finding. Never `blocked` or `deferred`. |
| `sdlc-scope-request-reviewer` | `planned` and `active`, through the scope check's `overlaps`. | None. It changes only ownedPaths. |
| `sdlc-integrator` | Request-only (stage `plan-integrate`); `complete` on the context branch and on the primary branch for `dependsOn` (stage `integrate`). | None directly. Its merges carry `planned` (planning) and `complete` (context branch) to the primary branch. |
| `sdlc-steward` | None directly. The dispatcher starts it when enough work items are `complete` on the primary branch. | None. It never writes work-item records. |
| `sdlc-stability-improver` | None directly. The dispatcher starts it when enough work items are `complete` on the primary branch and not yet covered by its coverage record; it reads those work items' records. | None. It changes no repository: it queues each remedy as a request draft in `requires-approval/` of the sdlc repository for the user to approve, and records its coverage with the state script. |
| `sdlc-advisor` | None. | None. It is read-only. |

## Dispatch stages and how each is chosen

`classifyRepository` walks every work-item directory on the primary branch in
identifier order. For each item it computes one stage, then applies two
overlays when the item is pushed: a `needsUser` flag in the item's orchestrator
state turns any stage into `needs-user`, and so does a stale claim (a claim
written by an entry session that is gone). A work item that is `complete` on
the primary branch is never pushed.

The order of the checks, for a record on the primary branch:

1. Not valid JSON: `needs-user`.
2. `complete`: no stage (counted in `completed`).
3. Any value other than `planned` or `active`: `other`.
4. A scope request with status `requested` in the item state:
   `scope-request-review` if the context branch exists, else `needs-user`.
5. A context branch with commits beyond the primary branch: `classifyBranch`,
   which checks, in order: a `handoff` in the item state (`rework`); a review
   that requests changes after the last implementation commit (`rework`, or
   `needs-user` when the round count has reached `reviewRounds`); `complete` on
   the context branch (`review` as a re-review when shared files are found
   through a pending `reReview` request or merges of the primary branch after
   the last review, else `integrate`); every implementation and rework task `implemented` and
   not reviewed since (`review`); otherwise `in-progress`. Afterwards, `rework`
   with an incomplete `dependsOn` item becomes `blocked`, and `in-progress`
   becomes `resume` when no agent holds a claim on the item.
6. Not `planned` (that is, `active` without branch commits): `in-progress`.
7. `planned` with an incomplete `dependsOn` item: `blocked`.
8. Otherwise: `implement`.

A request-only item goes to `classifyPlanning`: an `upgrade-requested` planning
state gives `plan` on the upgrade model; no planning branch, or one without
commits, gives `plan`; a `revise-requested` planning state gives `plan-revise`,
or `needs-user` when the strategy round has reached `strategyRounds`; a
planning branch without committed planning records gives `plan`; a newest
planning commit that the latest round file does not name gives `strategy-review`,
or `needs-user` at the round limit; an `accept` verdict gives `plan-integrate`;
a `revise` verdict that the planner declined for that round gives
`plan-integrate`, and for another round `needs-user`; otherwise `plan-revise`,
or `needs-user` at the round limit.

| Stage | Agent started | Work-item status it requires | Facts other than the status it reads |
| --- | --- | --- | --- |
| `plan` | `sdlc-planner` | Request-only | Planning state (`upgrade-requested`, `upgraded`); planning branch existence and commits; committed planning records; planner model configuration. |
| `plan-revise` | `sdlc-planner` | Request-only | Planning state (`revise-requested`, `tier`); strategy-review round files and their `commit` and `verdict`; newest planning commit; `strategyRounds`; `planner.upgradeAfterFailedRounds`. |
| `strategy-review` | `sdlc-strategy-reviewer` | Request-only | Planning branch; newest planning commit; round files and the commit each names; `strategyRounds`. |
| `plan-integrate` | `sdlc-integrator` | Request-only | Latest round's verdict and commit; planning state `findings-declined` and its round. |
| `implement` | `sdlc-implementer` | `planned` | No open scope request; context branch without commits beyond the primary branch; every `dependsOn` item `complete` on the primary branch. |
| `in-progress` | none | `planned` or `active` | Context branch commits and task statuses with an agent holding a claim; or `active` with no branch commits, regardless of claims. |
| `resume` | `sdlc-implementer` | `planned` or `active` | Context branch with commits beyond the primary branch, none of the earlier branch checks applies (for example an implementation task is not yet `implemented`), and no claim on the item. |
| `review` | `sdlc-reviewer` | `planned` or `active` on the primary branch; `complete` on the context branch for a re-review | Implementation and rework task statuses; which commits touch implementation versus review records (round count, reviewed after implementation); for a re-review, the `reReview` state (tip, files) or merges of the primary branch after the last review. |
| `rework` | `sdlc-implementer` | `planned` or `active` | `handoff` state and its brief; latest review decision `changes_requested` after the last implementation commit; round count; `reviewRounds`; `dependsOn`. |
| `integrate` | `sdlc-integrator` | `planned` or `active` on the primary branch; `complete` on the context branch | No `handoff`, no unaddressed changes-requested review, no shared files (no pending `reReview` request, no merge of the primary branch after the last review that changed the item's files). |
| `needs-user` | none (the entry session asks the user) | Request-only or any value except `complete` (a `complete` item on the primary branch is never pushed) | `needsUser` flag; stale claim; invalid record; a scope request open without a context branch; round limits (`strategyRounds`, `reviewRounds`); a decline that names another round. |
| `blocked` | none | `planned` (implement path) or `planned`/`active` (rework path) | `dependsOn` and each dependency's status on the primary branch. |
| `scope-request-review` | `sdlc-scope-request-reviewer` | `planned` or `active` | Scope request in the item state; context branch existence. |
| `other` | none | `accepted`, `blocked`, `implemented`, `implemented-unproven`, `deferred` | None. |

The report also has entries that do not belong to a work item: the stage
`steward` (due when the number of work items `complete` on the primary branch
and not yet covered in `.docs/process-reviews/state.json` reaches
`stewardEvery`), the stage `stability-improver` (a `start` entry for
`sdlc-stability-improver`, due when the number of work items `complete` on the
primary branch and not yet covered in the repository's coverage record,
`<git-common-dir>/sdlc-orchestrator/stability-improver.json`, reaches
`stabilityImproverEvery`, 5 by default; never without a coverage record, which
`scripts/launch.mjs` creates with `stability-baseline`, and never while a claim on
`stability-improver` is held), and `info` attention notes (for example a missing
steward baseline). Stale locks are attention entries with stage `needs-user`.

## Facts other than the status that dispatch reads

To choose a per-item stage the classification reads:

1. Whether `work-item.json` exists on the primary branch, whether it is valid
   JSON, and whether `work-item-request.md` exists.
2. The record's `context.mergeTarget.branch` (the primary branch for the item)
   and `context.branch.name`.
3. The item's orchestrator state in the Git common directory: `needsUser`,
   `scopeRequest`, `handoff` (and its brief path), `reReview` (tip and files),
   and `planning` (`status`, `round`, `upgraded`, `tier`, `reason`).
4. Agent claims, and whether each is stale (its entry session's process is gone
   or a different entry session holds the repository).
5. The planning branch: whether it exists, whether it has commits beyond the
   primary branch, its newest commit that changed the planning records, and
   the strategy-review round files with the `commit` and `verdict` each names.
6. The context branch: whether it exists and has commits beyond the primary
   branch; its implementation and rework task statuses; its review task's
   `decision`; which of its commits touch implementation records and which
   touch review records (review round count, whether a review follows the last
   implementation); merges of the primary branch into it after the last review.
7. The context branch's own copy of `work-item.json`, for `complete` only.
8. `dependsOn` and the status of each dependency on the primary branch.
9. Configuration: `strategyRounds`, `reviewRounds`, `planner.model`,
   `planner.upgradeModel` and `planner.upgradeAfterFailedRounds`.

To build the `start` list from the stages it also reads the role caps, the
integrator lock, the waiting items of every open item (WI-0233: `dependsOn`,
a request's front-matter `dependsOn` and recorded planning wait, and the
re-review holds), which give its effective priority, unblocks weight and
unblocks count, the keys the candidates are ordered by first, `START_ORDER`
after them (closest to done first, then numeric identifier; `plan-integrate`
and `integrate` share one place, and between two of them equal in the three
keys the work item that has waited longest starts first, oldest tip author
date first, with equal dates in `START_ORDER` and then numeric identifier), the
author date of the commit at the tip of the planning branch of each
`plan-integrate` candidate and of the context branch of each `integrate`
candidate, for the steward `stewardEvery` and the steward state file, and for
the stability improver `stabilityImproverEvery`, its coverage record, and its claim.

## Other readers outside the agents

These are not agents or dispatch stages, but a change to the status set
reaches them:

- `sdlc work-item start` requires `planned`, commits `active`, and treats a
  started `active` item as a no-op.
- `sdlc work-item next` skips `complete` items and blocks on a dependency that
  is not `complete`.
- `sdlc work-item list --status` accepts the eight values and `written`.
- The pre-push hook reads transitions to `complete` to compute the release
  impact, and `work-item validate` reports `tagRequired` for a `complete`
  item validated on the merge target.
- `scopeRequestCheck` (used by `STATE scope-request` and `scope-check`)
  accepts only `planned` or `active` items, and counts overlaps only with
  `planned` or `active` items.

## Observations

- Only `planned`, `active` and `complete` take part in the flow. The other five
  values are classified `other`, and two definitions forbid two of them.
- The schema meanings predate the flow. `planned` is described as used while
  the work item "has not yet received explicit acceptance after assessment",
  but nothing in the flow ever accepts a work item; `active` is described as
  used "after acceptance".
- `complete` means two things depending on the branch it is read from:
  reviewed and waiting to merge on the context branch, and merged and closed on
  the primary branch.
- The status says little about who acts next. On the primary branch every open
  item is `planned` or `active` (or has no status), and the stage is derived
  from branches, commits, task records, review decisions, round files,
  orchestrator state, claims, dependencies and configuration.
- Names collide: the stage `blocked` (dependencies) and the status `blocked`;
  the task status `implemented` and the work-item status `implemented`;
  "accepted" planning (a strategy-review verdict) and the status `accepted`;
  the listing label `written` and the absence of a status.
- An `active` item whose context branch has no commits beyond the primary
  branch is `in-progress` whether or not an agent holds it, so an implementer
  that stops between `sdlc work-item start` and its first commit leaves the
  item in `in-progress` with nothing started for it until a stale claim or a
  flag sends it to the user.
