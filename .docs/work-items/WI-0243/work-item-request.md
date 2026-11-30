---
title: Let agents propose edits to request-only work items through the approval queue
priority: medium
---


## Observed need

This came up in repository /home/michael/src/github/sdlc, on work item WI-0159, in rework round 2
(worktree /home/michael/src/github/sdlc-WI-0159-release-tagging-strategy).

WI-0159 filed nine request-only work items (WI-0215 to WI-0223) as its deliverable. The round 1 review
(.docs/work-items/WI-0159/steps/WI-0159-30000000-review.yaml, finding WI-0159-30000000_FIND-001) found
contradictions with the methodology in two of them, WI-0216 and WI-0222. It prescribed correcting them
with `sdlc work-item new edit --work-item <id> --request <file>`, one `request(edit)` commit each on master.

The agent guard (.claude/hooks/sdlc-agent-guard.mjs) refuses that command to every role:

- `sdlcAction` returns `work-item new` for any call whose word after `work-item` is `new`, so it also
  matches `work-item new edit`;
- `checkBash` then refuses with "no agent files work-item requests: write the request as a draft ...".

The draft queue (`.claude/.scratch/sdlc-work-item-new/requires-approval/`, WI-0232) only files new work
items, so an agent has no approved way to change an existing request. The implementer had to flag the work
item for the user (`STATE flag`, 2026-11-30) and leave corrected request bodies in its scratch directory for
the user to apply by hand.

Two roles therefore disagree. The reviewer prescribes a fix that no implementer can carry out, and every
work item whose deliverable is a set of filed requests stops at needs-user when one request needs
correcting.

## Required behavior

- An agent can propose an edit to a request-only work item, through the same approve/reject queue that
  new requests use. The draft names the target work item and gives the new title, the new body, or both,
  as `work-item new edit` takes them.
- Once the user approves, the request filer applies the edit with `sdlc work-item new edit`, under the
  same lock and rules it uses to file new requests.
- Before a draft is approved, the filer refuses it with a clear reason if its target is not request-only
  on master: there is no request, the work item has a `work-item.json`, or it has a planning branch.
- The agent guard keeps refusing `work-item new` and `work-item new edit` to every agent role.
- SKILL.md and the implementer and reviewer definitions describe the edit draft. Reviewers then prescribe
  an edit draft, not a direct `new edit`, when a filed request must change.

## Scope limits

- Requests of work items that are already qualified are out of scope; the planner owns `request.text`.
- Nothing is filed or edited without the user's approval.
- Push nothing and create no tag.
