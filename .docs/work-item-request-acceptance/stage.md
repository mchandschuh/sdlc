# The acceptance stage

This document defines when a request is checked, what it is checked against,
who checks it, the two outcomes, how a decision is recorded, and how the rest
of sdlc treats a decided request. The guidelines file itself is described in
[guidelines.md](guidelines.md). Back to the [entry document](README.md).

## What happens today

- `sdlc work-item new` (or the request filer, for an approved draft) commits
  `.docs/work-items/<ID>/work-item-request.md` on the primary branch. The work
  item is `written`: request only, no `work-item.json`.
- The dispatch classification gives every request-only work item the stage
  `plan` (`plan` in `src/core/work-item-dispatch.ts`, `classifyPlanning` in
  `.claude/scripts/sdlc-dispatch-preview.mjs`), unless a work item its request
  front matter declares in `dependsOn` has no `work-item.json` yet (WI-0156,
  WI-0163), in which case it is `blocked`.
- The planner turns the request into `work-item.json` and task records.
- The only way to stop a request is not to file it: the user rejects an
  agent's draft (WI-0232). Withdrawing a filed request by hand
  (`work-item withdraw`) is being added by WI-0143, which is not yet complete.
  Neither is a check against what the repository is for.

## Where the stage sits

The stage sits **after a request is filed and before it is planned**:

```text
draft --(user approves, WI-0232)--> filed request: written
written --(acceptance stage)--> accepted --> plan --> planned --> active --> complete
                             \-> rejected   (terminal; reconsider returns it to written)
written --(work-item withdraw, WI-0143)--> withdrawn   (terminal, unchanged)
```

- It runs once per request, on the request on the primary branch.
- It runs whatever the request's origin: written by the owner, by an agent of
  this repository, or by an agent of another repository. Approving a draft
  decides that the request is filed; it does not decide that it is accepted.
- It runs before any dependency wait: a request whose front-matter `dependsOn`
  is not yet satisfied is still checked, so a request outside the guidelines is
  rejected at once instead of waiting. Once accepted, the request waits for its
  dependencies before `plan`, as today.
- It never runs on a work item that has a `work-item.json`. Planning has then
  already happened, and the planned, active and complete statuses are
  unchanged by this design.

## What a request is checked against

The request is checked against the guidelines file on the primary branch,
`.docs/repository-guidelines.md` (see [guidelines.md](guidelines.md)), as
committed, never against a working tree. The parts that decide are:

| Guidelines part | What it means for a request |
| --- | --- |
| Scope clauses (`SCOPE-n`) | Kinds of work the repository takes. A request inside one is acceptable. |
| Bounds clauses (`BOUND-n`) | Kinds of work the repository does not take. A request inside one is rejected. |
| Constraints clauses (`CONSTRAINT-n`) | Conditions every change must meet. A request that cannot be done without breaking one is rejected; a request that can be done within them is acceptable, and the planner carries the constraints into the plan. |
| Roadmap, section *Not planned* (`ROADMAP-n`) | Work the owner has decided not to do. A request for it is rejected, citing that clause. |
| Roadmap, sections *Now*, *Next* and *Later* | Planned work. A request that matches an entry is acceptable and cites it. The roadmap is not a list of the only allowed work: a request in scope that matches no roadmap entry is still acceptable. |
| Vision | Context for reading the clauses. A decision never rests on the vision alone, because the vision has no clauses to cite. |

What is checked is **whether the repository should do the work**, not how well
the request is written, how large it is, or when it should be done. Size and
planning quality stay with the planner and the strategy reviewer; order stays
with priority and dependencies.

## The check

The acceptor reads the request (its title and body, and its origin
`authoredBy` and `fromRepository`) and the guidelines, and decides in this
order. The first rule that applies decides.

1. **A bound or a *Not planned* roadmap entry covers the request: rejected.**
   The decision cites that clause.
2. **The request cannot be done without breaking a constraint: rejected.** The
   decision cites the constraint.
3. **A scope clause covers the request: accepted.** The decision cites that
   clause, and the roadmap entry it matches, if any.
4. **Otherwise: undecided.** No clause covers the request, or two clauses
   contradict each other for it. The owner decides (see "Undecided requests").

A request that asks for several things is decided as a whole. When one part is
outside the guidelines and another inside, the request is rejected with a
reason that names the part outside, so that the requester can file the part
inside on its own. The acceptor never edits a request.

## Who performs the check

| Where | Who | How |
| --- | --- | --- |
| Under the sdlc orchestrator, with the stage on | The `sdlc-request-acceptor` agent, started by the dispatcher for a request in stage `accept` | It reads the request and the guidelines, applies the check, and records the decision with `sdlc work-item accept` or `sdlc work-item reject`. When the check is undecided, it records nothing and sends the work item to the owner (`needs-user`) with the question. |
| Anywhere, at any time | The owner | `sdlc work-item accept` or `sdlc work-item reject` on any request that has no `work-item.json`, also to overturn the acceptor's decision. |

The owner is the final authority. The agent decides only what the guidelines
decide; the owner decides what they leave open and can replace any decision.
Only the acceptor role and people run the two commands: the agent guard treats
them as commands that change repository state, and no other agent role may run
them.

## The two outcomes

### Accepted

- The request's front matter records the decision (see "The decision record").
- The work item goes on to planning: the dispatch classification gives it
  `plan`, or `blocked` while a work item its request declares in `dependsOn`
  has no `work-item.json`, exactly as every request is classified today.
- `sdlc work-item list` shows it as `accepted` until planning gives it a
  `work-item.json`; from then on, its status is the `status` of
  `work-item.json`, as for every planned work item. The decision stays in the
  request as the record of why the work was taken.

### Rejected

- The request's front matter records the decision, **with its reason and the
  clauses it breaks**. The reason is written for the requester: it says what is
  outside the guidelines and, where it can, what part would be inside.
- The work item is **never planned**:
  - the dispatch classification gives a rejected request the stage `other`, so
    no planner is started for it;
  - `sdlc work-item next` passes over it, as it passes over `complete`;
  - the sdlc-planner's precondition refuses a rejected request;
  - the pre-commit hook refuses a commit that adds `work-item.json` to a
    directory whose request on the primary branch, or in the index, is
    rejected, so no planning branch can land one either.
- `rejected` never satisfies a `dependsOn`. A work item that depends on a
  rejected request stays blocked, and its dispatch reason names the rejected
  request, so that its own owner can drop or change the dependency.
- `sdlc work-item list` shows it as `rejected`, and `--status rejected` lists
  every rejected request. `sdlc work-item summary` shows the decision.
- A rejection is final until someone reconsiders it (see "Changing a
  decision"). It is never deleted: the directory, the identifier and the
  request stay, so the requester can always read why.

### Undecided requests

When the check is undecided, the acceptor records nothing. It flags the work
item for the owner with one question that names the request and the clauses it
weighed (`STATE flag --work-item <ID> --by sdlc-request-acceptor --reason
"<question>"`), and the work item waits in `needs-user` until the owner
decides with `sdlc work-item accept` or `reject` and clears the flag. An
undecided request is often a sign that the guidelines have a gap: the owner may
add a clause first (see [guidelines.md](guidelines.md)) and then decide.

## The decision record

A decision is recorded in the request's front matter, in one optional mapping,
`acceptance`, of the work-item-request/v1 document rule. Nothing else in the
request changes: the title, the priority, the origin, `dependsOn`, the other
keys and the body keep their bytes.

```markdown
---
title: Add a hosted web dashboard for work items
priority: medium
authoredBy: sdlc-steward
fromRepository: other-repository
acceptance:
  decision: rejected
  reason: "A hosted dashboard is a hosted service, which BOUND-2 excludes. A
    local read-only report command would be inside SCOPE-1 and can be filed on
    its own."
  clauses:
    - BOUND-2
  guidelinesVersion: 4
  decidedBy: sdlc-request-acceptor
  decidedAt: 2026-12-01T18:00:00Z
---

The request, unchanged.
```

*(The clauses and the request above are an example.)*

| Key | Required | Value |
| --- | --- | --- |
| `decision` | yes | `accepted` or `rejected`. |
| `reason` | yes | Non-empty text: why the request is inside or outside the guidelines. |
| `clauses` | no | The clause identifiers the decision rests on, in the order given, each one present in the guidelines of `guidelinesVersion`. Absent when the owner decides a request that no clause covers. |
| `guidelinesVersion` | yes | The `version` of the guidelines on the primary branch when the decision was made, or `null` when the repository had no guidelines file. |
| `decidedBy` | yes | Who decided: `sdlc-request-acceptor`, or the owner's name. |
| `decidedAt` | yes | When, as an ISO 8601 UTC timestamp. |

A request with no `acceptance` mapping has not been checked: it is `written`,
as today. The front-matter `status: withdrawn` of WI-0143 and the `acceptance`
mapping are independent: a withdrawn request is never checked, and withdrawing
a decided request keeps its decision as history.

Why the front matter, and not a new file or `work-item.json`:

- A request-only directory holds exactly `work-item-request.md`; the pre-commit
  hook and `work-item list` rely on that. A second file would turn the request
  into a half-qualified work item.
- A `work-item.json` is the planner's output; writing one for a rejected request
  would make up planning records (the reasoning of option 5 in
  [.docs/work-item-statuses/do-not-work.md](../work-item-statuses/do-not-work.md)).
- WI-0143 stores `status: withdrawn` in the same front matter, so the request
  is the one place every pre-plan fact lives.

## The commands

All three commit to the primary branch the way `sdlc work-item new edit` does,
and the way WI-0143 designs `sdlc work-item withdraw` to: they read the request from the primary branch
only, make one commit that changes only `work-item-request.md`, use an
isolated index with a compare-and-swap on the tip they read, roll back a
commit whose staging in a primary-branch checkout fails, and report with
`--json`. Each refuses, with exit status 1, one line naming the cause and
nothing changed, a work item with no request on the primary branch, a work
item with `work-item.json` on the primary branch, a withdrawn request, and a
request whose planning branch `<ID>-planning` exists.

| Command | Does | Commit subject |
| --- | --- | --- |
| `sdlc work-item accept --work-item <ID> --reason <text> [--clause <id> ...] [--by <name>] [--json]` | Records `decision: accepted`. | `<ID>: request(accept): <title>` |
| `sdlc work-item reject --work-item <ID> --reason <text> [--clause <id> ...] [--by <name>] [--json]` | Records `decision: rejected`. | `<ID>: request(reject): <title>` |
| `sdlc work-item reconsider --work-item <ID> [--reason <text>] [--json]` | Removes the `acceptance` mapping, so the request is `written` again and is checked again. | `<ID>: request(reconsider): <title>` |

- `--clause` names a clause of the guidelines on the primary branch; an unknown
  clause is refused. `guidelinesVersion` is that file's `version`, or `null`
  when there is no file (then `--clause` is refused).
- `--by` defaults to the Git `user.name`; the acceptor agent passes
  `--by sdlc-request-acceptor`. `decidedAt` is the time of the commit.
- The reason is also the commit body, so `git log` shows every decision.
- Recording the same decision again, with the same reason and clauses, commits
  nothing and reports `changed: false`. Replacing a decision with another one
  (accept a rejected request, or reject an accepted one that is not yet
  planned) is allowed and is one commit.
- A legacy `# Title` request is converted to the front-matter format as
  WI-0143's `work-item withdraw` converts it.

## Turning the stage on and off

The stage is a setting of the orchestrator configuration (`launch.mjs`, the
sdlc file and the repository file `.claude/sdlc-orchestrator.json`):

| `acceptance` | Effect |
| --- | --- |
| `"off"` (the default) | No `accept` stage. A request with no decision goes to `plan` as today. A rejected request is still never planned, and an accepted one is planned as usual. |
| `"on"` | A request with no decision is classified `accept`. With no guidelines file, or with one that does not validate, on the primary branch, it is classified `blocked` with a reason that says so, so that no request is decided against missing guidelines. |

Turning the stage on does not reach back:

- A request whose planning branch already has planning commits is treated as
  accepted: planning has begun.
- Every other request without a decision is checked, oldest first by the
  existing dispatch order.

## How dispatch orders the stage

`accept` is one more stage of the dispatch classification, and the
`sdlc-request-acceptor` is one more role with its own cap (`caps.requestAcceptor`,
default 1). Its candidates are ordered like every other role's: effective
priority, unblocks weight, unblocks count, then work-item identifier. `accept`
comes before `plan` in the start order, so a request is decided before a
planner could be started for it. The classification of a request becomes:

| The request on the primary branch | Stage |
| --- | --- |
| `status: withdrawn` (WI-0143) | `other` |
| `acceptance.decision: rejected` | `other` |
| `acceptance.decision: accepted` | as today: `plan`, or `blocked` on front-matter `dependsOn`, or the planning stages once a planning branch exists |
| No decision, stage off | as today |
| No decision, stage on, valid guidelines | `accept` (or `needs-user` while the acceptor's question is open) |
| No decision, stage on, no valid guidelines | `blocked` (reason: the guidelines are missing or invalid) |

## Communicating a decision to the requester

- The decision is on the primary branch, in the request itself.
  `sdlc work-item summary --work-item <ID>` shows it, and a requester in
  another repository reads it with
  `sdlc --repository <name> work-item summary --work-item <ID>`.
- `sdlc work-item list` shows `accepted` and `rejected`.
- The reason cites clauses, so the requester can read the rule with
  `sdlc --repository <name> guidelines show`.
- Agents that write request drafts read the target repository's guidelines
  first and say in the draft which scope clause the request falls under, so
  that fewer requests are rejected in the first place.

Pushing a notification to the requester's repository is not part of this
design; see [.docs/inter-repository-notifications.md](../inter-repository-notifications.md).

## Changing a decision

- **The owner disagrees with a decision:** run `accept` or `reject` with a new
  reason. The new decision replaces the old one, and the commit history keeps
  both.
- **The guidelines changed:** a rejected request decided under an older
  `guidelinesVersion` may now be inside. `sdlc work-item list --status rejected
  --stale-decisions` lists rejected requests decided under a version older than
  the one on the primary branch. `sdlc work-item reconsider` returns such a
  request to `written`, so the acceptor checks it again against the new
  guidelines. Nothing is reconsidered automatically.
- **An accepted request is no longer wanted:** before planning, `reject` it;
  after planning, `withdraw` (WI-0143) or `abandon` (WI-0135) the work item,
  the commands those open work items add. A change to the guidelines never cancels work that is already planned.

## Not part of this design

- Deciding any repository's guidelines, this one's included.
- Checking work items that are already planned, active or complete.
- Changing a request's priority or dependencies as part of the decision.
- Accepting a request in the same command that files it (for example a
  `work-item new --accept` option); the owner runs `sdlc work-item accept`
  after filing.
- Checking drafts before the user approves them.
- Notifying another repository of a decision.
- Asking the owner through the human-questions inbox (WI-0123, WI-0206)
  instead of `needs-user`; when the inbox exists, the acceptor's question can
  move there without changing the stage.
