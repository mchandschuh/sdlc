---
title: Define and implement a traceable process for amending requirements of earlier work items
priority: urgent
authoredBy: sdlc-claude-entry WI-0118
fromRepository: sdlc
---


## Observed need

In the sdlc repository, WI-0118 was flagged needs-user by its implementer (review FIND-005, high,
`.docs/work-items/WI-0118/steps/WI-0118-30000000-review.yaml`). WI-0118_REQ_001 says a successful Git hook
writes nothing, and WI-0118_REQ_002 says a blocked pre-commit prints only its findings. WI-0187, which is
complete on master, later added a pre-commit notice line ('Validating staged work items with the schemas of
the tree being committed ...') that WI-0187_REQ_003 and its tests require. The two work items' requirements
now contradict each other, and SKILL.md section 7 contradicts itself.

The user's decision: the original requirement ("success yields no output") was right when written, but there
are now cases, such as notices to agents, where output is wanted. sdlc has no process for amending an
earlier work item's requirements, or for a new work item to update them, while keeping the history.

WI-0160 hit the same gap: its requirements (WI-0160_REQ_003_AC_001, TC-IMPLEMENTER-SPLIT) conflict with
WI-0232, which landed after them, and must be amended.

WI-0214 ("Let an implementer request amendments to its own acceptance criteria and test cases") only covers
amending a work item's own criteria during its implementation. It does not cover amending another work
item's requirements, or tracing a requirement across work items.

## Required behavior

- Determine the best process for these two cases, and implement it:
  - amending the requirements of an earlier work item (complete or in progress);
  - a new work item that supersedes or updates earlier requirements.
- Keep traceability in both directions between old and new requirements, and between the earlier and the
  later work items. A reader, human or agent, must be able to see:
  - how a requirement evolved;
  - which work item changed it, and why;
  - which requirement version the code and tests follow.
- The traceability must be usable for context engineering. An agent reading a requirement must be pointed
  to its amendments and superseding requirements.
- The agents (planner, implementer, reviewer, integrator) and SKILL.md must use the process when they find
  conflicting requirements, instead of flagging needs-user with no path forward.

## Scope limits

- The process and its tooling, records and schema changes, agent-definition and SKILL.md updates, and tests.
- WI-0118 and WI-0187 are to depend on this work item. The user asked that they stay blocked until this work
  item is merged into master. Resolving WI-0118 FIND-005 and WI-0160's conflict with the new process is
  follow-up work, not part of this item.
