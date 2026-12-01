# Work-item statuses

The work-item statuses of work-item/v3 were defined before the current agentic
flow. This directory reviews how the sdlc agents and the dispatch
classification use them today, recommends a new set on which orchestration is
based primarily on status plus priority (WI-0072), and compares ways of
defining statuses, including values an integrating system defines itself.

Written for WI-0081. These documents recommend; they change no schema,
command, hook, agent definition or script, and no work item's status.

| Document | Contents |
| --- | --- |
| [current-statuses.md](current-statuses.md) | Every work-item/v3 status value and the request-only state; which agents in `.claude/agents` and which dispatch stages of `.claude/scripts/sdlc-dispatch-preview.mjs` read or set each; the facts other than the status that dispatch reads; observations. |
| [recommended-statuses.md](recommended-statuses.md) | The recommended statuses with their meaning, acting agent and transitions; where each is recorded; how the next work item is chosen from status and priority; the mapping from today's values; what selects each of today's dispatch stages; what adoption would change. |
| [approaches.md](approaches.md) | Four approaches (derived stage, fixed enum, dynamic values, fixed categories with dynamic values) with pros, cons, and their fit for simpler and more complex agentic systems; the recommended approach and why. |
| [do-not-work.md](do-not-work.md) | How a work item that will not be done is marked: options for a do-not-work status that has one value whether the directory holds only `work-item-request.md` or also `work-item.json`, how `work-item list` shows it and selection passes over it, and the chosen option (written for WI-0100; `withdrawn` and `sdlc work-item withdraw`, implemented by WI-0143). |

## Summary

- Today only `planned`, `active` and `complete` take part in the flow; the
  other five values are classified `other`. `complete` means "reviewed, not
  merged" on a context branch and "merged" on the primary branch. The stage an
  item is in is derived from branches, commits, task records, review decisions,
  strategy-review rounds, orchestrator state, claims, dependencies and
  configuration.
- Recommended statuses: `requested`, `plan-review`, `plan-revision`,
  `plan-accepted`, `ready`, `in-progress`, `scope-review`, `in-review`,
  `rework`, `approved`, `needs-user`, `deferred`, `complete`, `withdrawn`. Each
  names at most one acting agent; candidates for an agent are ordered by
  effective priority (the highest priority among the candidate and the open
  items that transitively wait on it), then unblocks weight (the sum of those
  waiting items' own priorities), then unblocks count, then closeness to done,
  then, within `plan-accepted` and `approved`, which share one place, the one
  that has waited longest (oldest tip author date of the branch the integrator
  lands), then identifier. Claims, dependencies, the waiting items and, for
  those two statuses, the tip author dates remain the only other facts that
  selection needs.
- Recommended approach: fixed categories that sdlc implements (`agent`, `user`,
  `parked`, `done`, `cancelled`), with the recommended set as the default
  profile and statuses that an integrating system may define in a registry.
  First adopt the default profile as a fixed enum, then add the registry.
