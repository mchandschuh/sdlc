---
title: "Add STATE gate-wait: wait for the result of gate runs already started, without watching process names"
priority: medium
authoredBy: sdlc-stability-improver WI-0177
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of WI-0174, WI-0176,
WI-0177, WI-0198 and WI-0228, all merged on 2026-12-02. Sources: the `gate-start` and `gate-end` events of the
orchestrator event log, and the transcripts of the agents that the dispatcher sessions of 2026-12-01T18:00:50Z
and 2026-12-01T20:00:07Z started for these five work items. All times are UTC.

An agent runs its gates with `STATE gate-run`, which waits for a turn and then runs the command. The call often
lasts longer than a tool call may stay in the foreground: the agent's session moves a Bash call to the
background after 180 seconds (after 120 seconds when the agent gave no time limit), whatever time limit up to
600 seconds the agent asked for. The agent then has no command that tells it when its gate run has ended. Its
session refuses a plain `sleep`, and the sdlc agents do not have the Monitor tool the refusal recommends. So
each agent invents a loop, and several loops wait on the wrong condition.

Counts for the five work items (55 agent runs, 2026-11-29 to 2026-12-02):

| What | Count |
| --- | --- |
| Bash calls that ran `gate-run`, or a wait for it, and were moved to the background | 17, in 13 agent runs |
| of those, calls that had asked for a 600 second limit and were moved after 180 seconds | 10 |
| `Monitor` calls made to wait, refused because the tool is not available | 3 |
| `sleep <n>; <read the log>` calls made to wait, refused by the Bash tool | 4 |
| Integrator runs whose wait loop outlasted the gate by more than two minutes | 3 of 8 |

The three integrator runs, each holding the integrator lock of `master` on 2026-12-02:

| Integrator | Its `yarn test` gate ended | Its next step | Lost | The loop waited for |
| --- | --- | --- | --- | --- |
| WI-0177, first run | 16:38:48 | 16:41:34 | 166 s | no process matching `vitest\|yarn test` on the machine: the test runs of other work items matched |
| WI-0177, second run | 16:48:03 | 16:50:26 | 143 s | no process matching `gate-run --work-item WI-0177`: the loop's own command line matched |
| WI-0198, second run | 17:08:19 | 17:11:23 | 184 s | no process matching `vitest\|jest\|node --test`: the test runs of other work items matched |

Each of these loops ended only because the session moved it to the background after 180 seconds as well. In
total the integrator lock of `master` was held for 493 seconds with nothing running, while seven integrations
waited for it (the dispatcher's report of 16:43:54).

The first of the three also cost a whole integration attempt. The gates of WI-0177 had passed at 16:38:48. At
16:40:17, while the integrator was still in its loop, a steward edit left a modified tracked file in the main
checkout. The integrator read its result at 16:41:34, found the checkout modified at 16:41:43, restored the old
tip and released the lock. The attempt of 16:35:02 to 16:42:05 was repeated from 16:43:52 to 16:51:07, with
the rebase and all three gates run again.

The loops that worked read the agent's own log file for a line the test runner prints at its end (the
integrators of WI-0228 and WI-0176). That depends on the gate's output format and does not see a run that died.

The data a correct wait needs is already recorded: `gate-run` logs `gate-start` with a run id when it is
called and `gate-end` with the same run id, the wait, the run time and the exit code when the command ends, and
it keeps a turn file named after its process id and run id while it waits or runs.

Checked for a duplicate: none. Nearest: the draft `WI-0190-sdlc-stability-improver-gate-sequence-one-turn`
(one turn for a sequence of gates; it shortens the wait and leaves the tool's time limit as it is), WI-0177
(complete; signals to a gate run), WI-0228 (complete; `primary-gates` within the limit), WI-0247 (planned; the
steward's suite run), and the draft `WI-0262-sdlc-stability-improver-test-runs-outside-gate-run`.

## Required behavior

- A new command of the orchestrator state script, `STATE gate-wait --work-item <ID> --agent <agent>`, waits
  until no gate run that this agent started for this work item is still waiting for a turn or running, then
  prints one entry for each of the agent's runs that ended since it started waiting (and the latest ended run
  when none was in progress): the command, the exit code, the wait and the run time. It exits 0.
- It decides from the orchestrator's own records (the gate events and the turn files), never from process
  names or from the output of the gate.
- It returns within a bounded time that is shorter than the time a tool call may stay in the foreground (an
  option sets it; the plan chooses the default): when a run is still in progress then, it prints each such run
  with its state (`waiting` or `running`) and exits with a status of its own, so the agent calls it again.
- A run whose `gate-run` process is gone without a `gate-end` event is reported as ended without a result, and
  does not make the command wait.
- It is read-only: it takes no turn, changes no state and logs no gate event.
- The implementer, reviewer and integrator definitions name `STATE gate-wait` as the way to wait for a gate
  run whose call was moved to the background, and the agent-definition tests pin it.
- Tests cover: no run in progress, a run that ends while the command waits, the bounded return with a run still
  in progress, a run of another agent or work item (ignored), and a run whose process died.

## Scope limits

- No change to `gate-run`, to how turns are given, to `gateConcurrency`, or to which commands are gates.
- The time limits of an agent session's tool calls and the tools an agent has are not changed.
- No change to the integrator's preconditions or to the steward's edits; the modified main checkout named above
  is the subject of proposal P33 in `.docs/process-reviews/2026-12-02.md` and of the draft
  `WI-0237-steward-config-edit-stops-integration`.
- `primary-gates` and the gate sequence of the draft named above are not part of this work item.
