---
title: List the hold commands among the state commands the dispatcher runs for the user
priority: low
---


## Observed need

Repository: sdlc. Observed in the round 1 review of WI-0178 ("Ability to mark work-item to prevent
dispatching"), branch WI-0178-dispatch-hold at 2cc0ba3e.

WI-0178 adds `hold --work-item <ID> [--reason <text>]` and `clear --work-item <ID> --key hold` to
`.claude/scripts/sdlc-orchestrator-state.mjs`, and makes the dispatch classification list a held work item
`blocked` ("held for manual handling"), so the dispatcher starts no agent for it. The request behind it reads:
"Sometimes I'll pick up a work item to handle it manually. We need a mechanism to inform the dispatcher".

The user usually informs the dispatcher by telling the dispatcher session. `.claude/agents/sdlc-claude-entry.md`
("Carry out the user's answer with the state script, and only with it:") lists the state commands the entry
session runs for the user: `release`, `unlock`, `clear --key needs-user`, `clear --key planning`,
`request approve` and `request reject`. It names neither `hold` nor `clear --key hold`. WI-0178 left the
agent definitions alone on purpose (its non-goal `no-agent-definition-change`), because the classification is
what the dispatcher acts on. So a user who says "I'm handling WI-#### myself" or "hand WI-#### back" depends on
the entry session finding the command in the script's usage comment, and a needs-user question the user answers
with "I'll do it by hand" has no listed command to carry it out.

## Required behavior

- The entry agent's list of state commands it runs to carry out the user's answer includes
  `hold --work-item <ID> [--reason <text>]` for a work item the user takes over by hand, and
  `clear --work-item <ID> --key hold` for a work item the user hands back.
- The entry agent reports a work item the classification lists as `held for manual handling` as held by the
  user, and does not ask the user about it in each cycle.

## Scope limits

- Only `.claude/agents/sdlc-claude-entry.md` (and its pinned tests, if any pin that list). The hold command and
  the classification of WI-0178 stay as they are.
- No new state command, schema, CLI command or hook.
