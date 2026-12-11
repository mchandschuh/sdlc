---
title: Let the user declare areas whose work items must be escalated to the user for approval
priority: urgent
authoredBy: sdlc-claude-entry WI-0154
fromRepository: sdlc
---


## Observed need

In the sdlc repository, while reviewing WI-0154 (the pre-plan request acceptance design, branch
WI-0154-request-acceptance-plan, commit 01427038), the user said this is a critical feature. A user needs a
way to name areas in which any change MUST be validated by the user before it proceeds. Examples:
- in sdlc, "anything that makes merging more permissive";
- in an algorithmic trading system, "anything that increases the risk to deployed capital".

Today, nothing in sdlc lets a repository owner declare such areas. No agent or gate escalates a matching
work item to the user. Agents plan, implement, review and merge on their own unless they hit a failed
precondition.

## Required behavior

- A repository owner can record, in a committed and versioned file, a list of escalation areas. Each area
  is a plain-language description, optionally with path globs or other hints.
- At these points, each matching work item is escalated to the user for approval, and does not proceed
  until the user approves:
  - request acceptance (WI-0154's design);
  - planning;
  - review;
  - before merge.
- The match and the user's decision are recorded on the work item, so the history shows who approved the
  change and why.
- The dispatcher shows an escalated item as a question for the user, and keeps dispatching other work.
- The agents (request acceptor, planner, reviewer, integrator) and SKILL.md say how to judge whether a work
  item touches an escalation area. When unsure, they escalate.

## Scope limits

- Build on WI-0154's request-acceptance design and the guidelines file its follow-ups add
  (WI-0154-acceptance-1 to -8) where they fit. The user approved those follow-ups as they are, to be
  improved after they are merged.
- Do not weaken any existing gate. Escalation only adds stops.
