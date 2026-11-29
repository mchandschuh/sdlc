# Record complexity ratings for planning, implementation and testing in work-item.json

## Observed need

Found by the process review of 2026-11-29 in the sdlc repository, from the orchestrator event log
(`<git-common-dir>/sdlc-orchestrator/events.jsonl`) and the dispatcher sessions.

The only complexity rating a work item has is the planner's tier (`routine`, `moderate`, `high`). It is
kept in orchestrator state, `<git-common-dir>/sdlc-orchestrator/items/<ID>.json`, and is deleted when the
plan is merged (`clear --key planning`: WI-0064 at 2026-11-29T00:12:32Z, WI-0067 at 00:36:22Z, WI-0069 at
00:40:22Z). After that it survives only as a line in the event log. `work-item.json` has no field for it,
so nothing after planning can use it, and cost cannot be compared with it once a work item is complete.

The event log holds a tier for 10 work items: high for WI-0060, WI-0063, WI-0064, WI-0066, WI-0069 and
WI-0070; moderate for WI-0065 and WI-0068; routine for WI-0062 and WI-0067. One value does not describe
the work:

- WI-0062 was rated routine. Its planning took 4 planner runs and 3 strategy-review rounds (225,845
  output tokens), and its implementation one run of 48 minutes (183,699 output tokens).
- WI-0063 was rated high. Its planning used 270,857 output tokens, its implementation 58,670.
- The tier selects only the planner's model. Every strategy reviewer, implementer and reviewer run in the
  log used the same model whatever the tier.

On 2026-11-28T20:17:48Z the user stated the direction in the dispatcher session: scoping information,
along with priority, belongs in `work-item.json`, with more than one dimension, for example complexity of
planning, implementation and testing, so that models, and possibly different agent definitions, can be
chosen by it, and so that measured cost can be compared with the rating.

## Required behavior

A work-item/v3 record can carry complexity ratings: separate ratings for planning, implementation and
testing, each from a small fixed set of values. The schema validates them. They are optional, so every
existing record stays valid.

Planning writes the ratings into the `work-item.json` it commits, and the strategy review can challenge
them like any other part of the plan. The ratings stay in the record after the plan is merged and after
the work item is complete.

The ratings can be read through the existing work-item read commands, in JSON.

## Scope limits

Recording, validation and reading only. Which model or agent definition runs for a rating is not changed
here; that needs measured data first. Existing records are not rewritten. Priority is WI-0072 and is not
part of this work item. Tests use temporary repositories, never the repository's own `.docs` data.
