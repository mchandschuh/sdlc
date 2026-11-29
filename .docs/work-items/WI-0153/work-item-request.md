---
title: Describe dependencies on other repositories' work items in the agent definitions
priority: high
---

Split from WI-0142 (Allow dependsOn to name work items in other repositories with global references), whose
planner planned only the first slice and filed the rest. Depends on WI-0142 and on its slices WI-0151
(foreign dependencies resolved through the WI-0138 repository registry) and WI-0152 (`work-item next` and
dispatch block on them), whose behavior these definitions describe.

## Observed need

WI-0142 and its slices let a `dependsOn` entry in work-item/v4 name a work item in another registered
repository with a global reference in the `sdlc/reference/v1` work-item form
(`sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`). The agent definitions still assume
one repository:

- `.claude/agents/sdlc-planner.md` step 2 says to "compare the request with every other work item that is
  not complete, on the primary branch", and gives no way to declare a dependency on another repository's
  work item. Both repositories number their items `WI-####`, so a bare ID written for another
  repository's item silently names the current repository's item with that number.
- `.claude/agents/sdlc-implementer.md` (precondition) and `.claude/agents/sdlc-integrator.md` (integrate
  precondition, "complete on the primary branch") say a dependency must be complete on the primary
  branch, without saying whose.
- `.claude/agents/sdlc-steward.md` says "never prescribe dependsOn".

## Required behavior

- `sdlc-planner.md` step 2: dependencies may name work items in other registered repositories; declare
  them in the global form; never write a bare ID for another repository's item.
- `sdlc-implementer.md` and `sdlc-integrator.md` preconditions: "complete on the primary branch of its own
  repository".
- Decide whether `sdlc-steward.md` needs a change; record the decision.
- SKILL.md: any wording about both forms, identity, resolution through the registry, the
  unavailable-repository rule, and the new `next` contract that the earlier slices did not already add.
- The agent-definition tests pin the new wording where they pin the old.

## Scope limits

- Wording only: no change to the CLI, schemas, hooks, or orchestrator scripts.
- No change to how agents compare dependencies within one repository beyond naming the repository.
