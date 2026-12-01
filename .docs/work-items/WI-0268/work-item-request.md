---
title: Add the sdlc-request-acceptor agent
priority: medium
authoredBy: sdlc-implementer WI-0154
fromRepository: sdlc
---


## Observed need

WI-0154 designed a pre-plan acceptance stage in which an agent checks each request against the repository guidelines
under the orchestrator; the design is in `.docs/work-item-request-acceptance/` (entry document `README.md`). This
request implements entry 6 of `.docs/work-item-request-acceptance/implementation-plan.md`: the performer and the
check of `.docs/work-item-request-acceptance/stage.md`, sections "The check", "Who performs the check" and
"Undecided requests".

The documentation reaches master when WI-0154 merges; until then it is on branch `WI-0154-request-acceptance-plan`.
Do not plan this work item before WI-0154 is complete. Plan it only after plan entries 2 ("Add sdlc guidelines show
for the current and future vision and roadmap", draft `WI-0154-acceptance-2-guidelines-show`), 4 ("Add sdlc
work-item accept and sdlc work-item reject", draft `WI-0154-acceptance-4-accept-reject-commands`) and 5 ("Add the
accept dispatch stage and the acceptance setting", draft `WI-0154-acceptance-5-dispatch-accept-stage`) are planned,
and depend on all three; their work-item identifiers are recorded in the plan.

## Required behavior

- `.claude/agents/sdlc-request-acceptor.md`: for one request in stage `accept`, it reads the request with
  `sdlc work-item summary` and the guidelines with `sdlc guidelines show --all --json`, applies the check of
  `stage.md` in its order (bound or Not planned: rejected; a broken constraint: rejected; a scope clause: accepted;
  otherwise undecided), and records the decision with `sdlc work-item accept` or `reject --by sdlc-request-acceptor`
  while holding the main-checkout lock. When undecided it records nothing and flags the work item with one question
  for the owner.
- A `request-acceptor` role in the agent guard that may run only those two commands, the lock and the flag, and
  changes no file.
- The dispatcher definition starts the agent for stage `accept`, with the cap `caps.requestAcceptor` (default 1).
- SKILL.md and the installer's agent list name the agent.

## Scope limits

- The commands, the stage and the guidelines reader are entries 2, 4 and 5; reconsidering decisions is entry 7.
- Keep this work item's output to a medium size: at most 6 requirements and 15 test cases, in one area (see "What
  medium size means here" in `.docs/work-item-request-acceptance/implementation-plan.md`). If it cannot be kept
  medium, create additional work items to avoid a large work item.
