---
title: "gate-run: do not execute a command a second time while the same agent's run of it for the same work item is still waiting or running"
priority: low
authoredBy: sdlc-stability-improver WI-0267
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of WI-0157, WI-0192,
WI-0195, WI-0245 and WI-0267, all merged on 2026-12-02. Sources: the `gate-start` and `gate-end` events of the
orchestrator event log (2,066 finished gate runs from 2026-11-29T21:40Z to 2026-12-02T18:38Z), and the
transcript of the round 1 reviewer of WI-0267 (dispatcher session started 2026-12-01T20:00:07Z). All times are
UTC.

`STATE gate-run` (`.claude/scripts/sdlc-orchestrator-state.mjs`) gives every call a run id and a turn of its
own. Nothing compares a new call with the runs that are still waiting for a turn or running. An agent that no
longer knows whether its first call is alive starts the same command again, and both execute.

In the reviewed work items, WI-0267, review round 1, on 2026-12-02:

- 16:50:22: the reviewer started `yarn typecheck`, `yarn build` and `yarn test --reporter=json
  --outputFile=<worktree>/.claude/.scratch/WI-0267/reviewer-test.json` in one background call, each through
  `gate-run`, each writing to a file in its scratch directory.
- 16:50:25 and 16:50:26: it read the output files, which were empty because the first run was still waiting
  for a turn.
- 16:50:29 and 16:51:42: it started the same three commands again in the foreground.
- Result: all three gates ran twice. The two suite runs (16:51:55 to 16:53:48 and 16:52:03 to 16:54:37, 93
  seconds each) ran side by side in one worktree, wrote the same `--outputFile`, and held both of the two
  gate turns (`gateConcurrency` 2) at the same time. In those minutes a run of one named test of WI-0192 that
  takes 1.2 seconds waited 62.8 seconds (started 16:52:00) and then 147.8 seconds (started 16:53:04).

In the whole event log, six agent runs started a command while their own earlier run of the same command for
the same work item had not ended, ten second runs in all:

| When | Work item, agent | Command | State of the first run when the second started |
| --- | --- | --- | --- |
| 2026-12-01 20:57:11 | WI-0119, reviewer | `yarn typecheck` | waiting for a turn since 177 s |
| 2026-12-01 20:59:20 | WI-0119, reviewer | `yarn build` | waiting since 86 s |
| 2026-12-01 21:00:13 | WI-0178, integrator | `yarn build` | waiting since 146 s |
| 2026-12-01 21:03:03 | WI-0178, integrator | `yarn test` | running (99 s run; the second ran 79 s more) |
| 2026-12-01 21:28:00 | WI-0243, reviewer | `yarn test --reporter=json ...` | running (91 s run; the second ran 1,080 s and failed) |
| 2026-12-01 21:43:15 | WI-0239, reviewer | `yarn typecheck` | waiting since 51 s |
| 2026-12-02 16:42:23 | WI-0119, implementer | `yarn typecheck` | waiting since 158 s |
| 2026-12-02 16:50:29 | WI-0267, reviewer | `yarn typecheck` | waiting since 6 s |
| 2026-12-02 16:51:42 | WI-0267, reviewer | `yarn build` | waiting since 6 s |
| 2026-12-02 16:52:03 | WI-0267, reviewer | the suite with the JSON reporter | running since 8 s |

Three of the ten are full-suite runs. The integrator of WI-0178 held the integrator lock while its second
suite ran (to 21:07:30 instead of 21:04:41).

The data a check needs exists: every waiting or running `gate-run` has a turn file named after its process id
and run id in `<git-common-dir>/sdlc-orchestrator/gate-turns/`, and its `gate-start` event names the work
item, the agent and the command.

Checked for a duplicate: none. Nearest:

- the draft `WI-0177-sdlc-stability-improver-gate-wait-command` gives an agent a way to wait for runs it has
  started; its scope limits say "No change to `gate-run`", so a second call still executes;
- the draft `WI-0139-sdlc-stability-improver-gate-repeat-after-record-edit` reuses a run that has ended with
  exit 0 on an unchanged tree, never a run still in progress, and never for the reviewer;
- the draft `WI-0190-sdlc-stability-improver-gate-sequence-one-turn` (one turn for a sequence of gates) and
  WI-0108, WI-0177 and WI-0228 (complete) do not compare a call with the runs in progress.

## Required behavior

- A `STATE gate-run` call whose work item, agent, command and working directory equal those of a `gate-run`
  that is still waiting for a turn or running does not execute the command and takes no turn.
- Such a call waits until the earlier run has ended, prints one line that names that run (its run id and
  when it started), and exits with that run's exit code. It logs an event of its own type that names the run
  it joined, so that the event log shows the call and shows that nothing ran twice.
- A run whose `gate-run` process is gone does not count as in progress: the new call executes as it does
  today.
- A call that differs in the work item, the agent, the command or the working directory executes as it does
  today. So does a call made after the earlier run has ended: repeating a gate on purpose stays possible.
- An option forces execution beside a run in progress, for the comparisons the definitions allow.
- The reviewer, implementer and integrator definitions say, next to the `STATE gate-run` rule, that a second
  call of a command in progress joins the first run and returns its result, and the agent-definition tests
  pin the sentence.
- Tests cover: a second call while the first waits for a turn, a second call while the first runs, the exit
  code and the logged events of both, a first run whose process has died, a call that differs in one of the
  four values, and the forcing option.

## Scope limits

- No change to how turns are given, to the value of `gateConcurrency`, or to which commands are gates.
- The output of the earlier run is not copied to the joining call; it stays where the first call sent it.
- No reuse of a run that has ended; that is the draft `WI-0139-sdlc-stability-improver-gate-repeat-after-record-edit`.
- `STATE gate-wait`, the gate sequence and `primary-gates` are the requests named above, not this one.
- The time limits of an agent session's tool calls are not changed.
