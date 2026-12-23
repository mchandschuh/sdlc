---
title: "gate-run: do not make a record validation wait for a gate turn behind full-suite runs"
priority: high
authoredBy: sdlc-stability-improver WI-0198
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (~/src/github/sdlc) by the stability review of WI-0174, WI-0176,
WI-0177, WI-0198 and WI-0228, all merged on 2026-12-02. Sources: the `gate-start` and `gate-end` events of the
orchestrator event log and the agent definitions on `master`. All times are UTC.

`STATE gate-run` gives every command one of `gateConcurrency` turns (2 in force), in ticket order. The limit
exists for the load of full-suite runs, which take 75 to 115 seconds and many processes. Agents also send
record validations through `gate-run`: `STATE validate --work-item <ID>`, `sdlc work-item validate`,
`sdlc task validate` and `sdlc work-item trace`. Each is one process that reads records for 2 to 4 seconds, and
it waits in the same queue as the suites.

The reviewer's definition asks for it: "Every command that `STATE gates --work-item <ID>` prints ... passes
when you run it through `STATE gate-run`, and so does `STATE validate --work-item <ID>`"
(`.claude/agents/sdlc-reviewer.md`, the review checks). Implementers follow the same habit after they record
their result.

How often, from 2026-12-01T18:00Z to 2026-12-02T17:30Z, leaving out the runs that waited while the host was
offline:

| Commands run through `gate-run` | Runs | Waited for a turn | Ran | Waits of 10 s or more | Waits of 60 s or more |
| --- | --- | --- | --- | --- | --- |
| Record validations (the four commands above) | 56 (47 by reviewers, 9 by implementers) | 2,435 s | 176 s | 29 | 13 |
| The schema gate (`schema-validate` over `schemas/`) | 20 | 868 s | 81 s | 12 | 6 |

In the five reviewed work items, on 2026-12-02:

| Work item, agent | Command | Waited | Ran |
| --- | --- | --- | --- |
| WI-0198, reviewer (re-review after the rebase) | `sdlc work-item validate` | 216.9 s (16:39:14 to 16:42:51) | 1.9 s |
| WI-0228, reviewer | `STATE validate` | 114.1 s | 1.7 s |
| WI-0228, implementer | `STATE validate` | 69.2 s | 1.8 s |
| WI-0174, reviewer (re-review after the rebase) | `sdlc work-item validate` | 66.9 s | 4.4 s |
| WI-0174, reviewer (re-review after the rebase) | the schema gate | 13.4 s | 5.4 s |

The two re-reviews are the step an integration waits for: the merge of WI-0198 and of WI-0174 could not be
started before their re-review was recorded.

Checked for a duplicate: none. Nearest: the draft `WI-0190-sdlc-stability-improver-gate-sequence-one-turn`
(one turn for a sequence of gates; its scope limits keep every command inside the limit, and a validation run
after the records are written is a call of its own), the draft
`WI-0139-sdlc-stability-improver-gate-repeat-after-record-edit` (no second run of a gate when only records
changed), the draft `WI-0262-sdlc-stability-improver-test-runs-outside-gate-run` (test runners must go through
`gate-run`), and WI-0108 (complete; the limit).

## Required behavior

- A record validation run through `STATE gate-run` starts at once: it takes no turn and does not count toward
  `gateConcurrency`. Record validations are `STATE validate`, `sdlc work-item validate`, `sdlc task validate`
  and `sdlc work-item trace`, however the sdlc CLI is started. The plan decides how `gate-run` knows one (a
  fixed recognition of these commands, or an option that names the run as a validation) and whether the schema
  gate is included.
- Whatever the plan chooses, a command that `STATE gates --work-item <ID>` prints, and a command that starts a
  test runner, always takes a turn: no option and no wording of the command lets a suite run pass the limit.
- The run is still logged with `gate-start` and `gate-end`, its exit code and its run time; the event shows
  that it took no turn.
- The output and the exit code are passed through unchanged, as today.
- The reviewer, implementer and integrator definitions keep their validation steps; where they name
  `gate-run` for a validation, the text agrees with the new behavior, and the agent-definition tests pin it.
- Tests cover: a validation that starts while every turn is taken, a configured gate and a test-runner command
  that still wait, and the logged events.

## Scope limits

- No change to the value of `gateConcurrency`, to the gates in `.claude/sdlc-orchestrator.json`, or to the
  order in which turns are given.
- `yarn typecheck` and `yarn build` keep their turns; their waits are the subject of the gate-sequence draft
  named above.
- No validation step is removed from any agent, and the reviewer's own full-suite run stays its duty.
- `primary-gates` is not changed.
