---
title: Keep an agent's deliberate load measurements from running beside other work items' gate runs
priority: medium
authoredBy: sdlc-steward WI-0166
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the process review of 2026-11-30, second
review (`.docs/process-reviews/2026-11-30.md`, issue 2). All times are UTC on 2026-11-30.

WI-0108 limits the gate runs that execute at once (`gateConcurrency`, 2), and the implementer's and the
reviewer's definitions send "every run of a gate or of the full test suite" through `STATE gate-run`. A
measurement under load is neither, so it runs outside the limit.

WI-0106's acceptance criteria (WI-0106_REQ_001_AC_001, WI-0106_REQ_002_AC_001) ask for at least eight runs of
each of two test files "made while the host's one-minute load average is at least 40". Its implementer
(rework round 2) and its reviewer (review round 2) therefore ran
`.claude/.scratch/WI-0106/implementer-measure.mjs` and a reviewer's copy of it, which run one test file in
concurrent looping workers until enough runs have ended above that load. The script says it is adapted from
WI-0104's. Five batches ran, two measurements side by side in each, with 16 to 26 workers together:

| Batch | By | Time | One-minute load average sampled |
| --- | --- | --- | --- |
| A | implementer | 18:52:47 to 19:08:01 | 5.39 to 103.04 |
| B | implementer | 19:08:35 to 19:21:20 | 25.90 to 152.19 |
| C | implementer | 19:25:25 to 19:31:16 | 8.49 to 136.74 |
| D | reviewer | 19:52:47 to 20:04:34 | 6.11 to 53.13 |
| E | reviewer | 20:04:39 to 20:11:16 | 23.67 to 426.71 |

The host has 18 CPUs. The lowest sample of batches A, C and D is the load when the batch started: 5 to 9,
while the dispatcher's other agents were running.

The event log has 74 finished full-suite gate runs (`yarn test`, with or without a reporter or a preceding
build) between 18:43:15 and 20:36:46:

| Full-suite gate runs | Runs | Failed | Median duration | Shortest |
| --- | --- | --- | --- | --- |
| At least half of the run inside a batch | 27 | 6 | 105 s | 62 s |
| The others | 47 | 6 | 53 s | 35 s |

The six failed runs inside a batch: the integration of WI-0166 twice (ended 19:06:46 and 19:11:42; it held the
integrator lock from 19:02:03 to 19:21:50, and its integrator reported 5-second timeouts in files the branch
does not change), the review of WI-0102 (19:11:54), the integration of WI-0237, an `urgent` work item
(19:30:26; its integrator reported 8 of 9 failures as timeouts and missing temporary directories under load),
the implementer of WI-0173 (19:31:06) and the implementer of WI-0242 (20:08:26). The overlap is shown; that
the batches caused each failure is not. The fifteenth process review's own suite run (19:03:23, 203 seconds, 1
failure, load average 80) was inside batch A.

At 19:13:20 the user asked for a request about running agents elsewhere because "this machine is hitting
resource issues, such as the yarn test load limit" (filed as WI-0250), and at 19:39:06 told the dispatcher to
"cut dispatch caps by half".

It will recur: WI-0209 (planned) asks for recorded full-suite runs "that other full-suite runs overlap", and
every rework round and re-review of such a work item repeats its measurement. WI-0137 made 18 overlapped
full-suite runs on 2026-11-29 (load average up to 106, by WI-0209's request).

No request or work-item.json asks for this (searched for `load average`, `under load` and `gate-run`; nearest:
WI-0108, the limit itself; WI-0228, `primary-gates` within the limit; WI-0247, the steward's suite run).

## Required behavior

- An agent that loads the host on purpose (test processes it starts side by side, or test runs it starts so
  that they overlap) does so through the orchestrator state script, as it runs gates through `STATE gate-run`.
- Such a measurement starts only when no gate run of another work item is executing, and no gate run of
  another work item starts while it runs; the gate runs wait as they wait for a turn today.
- The event log records its start and end with the work item and the agent, so that a failed or slow gate run
  can be compared with it.
- The implementer's and the reviewer's definitions say so, next to the `STATE gate-run` rule, and
  `tests/agent-definitions.test.ts` pins it.

## Scope limits

- No limit on how many test processes one measurement starts, and no change to vitest's own concurrency.
- The rule for ordinary gate runs and `gateConcurrency` stay as they are.
- The records and criteria of WI-0104, WI-0106 and WI-0209 are not changed by this work item.
- How a measurement is given its exclusive time (an option of `gate-run`, a second command, a lock) is the
  plan's decision.
