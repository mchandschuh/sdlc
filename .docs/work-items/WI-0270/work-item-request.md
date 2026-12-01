---
title: Have requesters read the repository guidelines before writing a request
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage that rejects requests outside a repository's guidelines; the design is
in `.docs/work-item-request-acceptance/` (entry document `README.md`). Fewer requests are rejected when requesters
read the guidelines before they write. This request implements entry 8 of
`.docs/work-item-request-acceptance/implementation-plan.md`, as described in
`.docs/work-item-request-acceptance/guidelines.md`, section "How you communicate them", and
`.docs/work-item-request-acceptance/stage.md`, section "Communicating a decision to the requester".

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. Plan it only after plan entry 2 ("Add sdlc guidelines show for
the current and future vision and roadmap", draft `WI-0154-acceptance-2-guidelines-show`; its work-item identifier
is recorded in the plan) is planned, and depend on it.

## Required behavior

- The request-draft instructions of every sdlc agent definition that writes drafts, and SKILL.md section 3.1, tell
  the requester to read the target repository's guidelines with `sdlc --repository <name> guidelines show` first,
  and to name in the request the scope clause it falls under, or to say that none does and why it should still be
  accepted.
- When the target repository has no guidelines file, the request says so.

## Scope limits

- Only the instructions change: no command, schema, hook or guard rule.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
