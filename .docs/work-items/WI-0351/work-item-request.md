---
title: "gate-run: hold one turn for a sequence of gates, and give a waiting integrator the next free turn"
priority: medium
authoredBy: sdlc-stability-improver WI-0190
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (~/src/github/sdlc) by the stability review of WI-0127, WI-0134,
WI-0139, WI-0164 and WI-0190, all merged on 2026-12-02. Sources: the `gate-start` and `gate-end` events of the
orchestrator event log, and the transcripts of the agents the dispatcher session of 2026-12-01T20:00:07Z
started. All times are UTC.

`STATE gate-run` takes one turn for one command (`takeGateTurn` in
`.claude/scripts/sdlc-orchestrator-state.mjs`), and turns are served in ticket order, `gateConcurrency` (2 in
force) at a time. The implementer, reviewer and integrator definitions tell the agent to run every configured
gate (`yarn typecheck`, `yarn build`, `yarn test`) "in order, each through" its own `gate-run` call. Two things
follow:

- A `yarn typecheck` or `yarn build` that runs for 2 seconds waits for a turn like a full-suite run of 60 to
  100 seconds does.
- An agent that has finished one gate gives its turn back and joins the end of the queue for its next gate, so
  one pass over the three gates can wait three times.

How often. Between 2026-12-01T18:00Z and 2026-12-02T16:30Z, leaving out one run that waited across the night
while the host was offline:

| Gate runs | Count | Waited for a turn | Ran |
| --- | --- | --- | --- |
| `yarn typecheck` and `yarn build` | 443 | 23,611 s (123 waits over 10 s, 90 of 30 s or more) | 1,522 s |
| Full suite (`yarn test ...`) | 294 | 23,558 s | (not comparable: includes the offline period) |
| Gate runs that began within 5 s of the end of the same agent's previous gate run for the same work item | 443 | 18,649 s (70 waits over 10 s) | |
| Gate runs of `sdlc-integrator`, made while it holds the integrator lock | 192 | 3,717 s (37 waits over 10 s) | 8,176 s |

In the five reviewed work items (2026-12-02, except where a date is given):

- WI-0190 re-review: `yarn typecheck` waited 63.6 s (ran 3.1 s), then `yarn build` waited 85.3 s (ran 2.1 s),
  then the suite waited 2.5 s. The Bash call that ran the three gates outlived its time limit and was moved to
  the background at 16:20:34; the reviewer then made three calls to find a way to wait (a `sleep 200` that the
  tool refused, a Monitor tool it does not have, an until-loop).
- WI-0164 implementer: `yarn typecheck` waited 77.0 s (ran 1.6 s); a run of one test file waited 27.1 s (ran
  1.3 s). The call that ran the three gates was moved to the background at 16:04:38.
- WI-0139 implementer: `yarn typecheck` 64.8 s, then the suite 15.8 s. WI-0139 reviewer: `yarn typecheck`
  59.1 s. WI-0164 reviewer: `yarn typecheck` 31.1 s.
- The integrator, holding the integrator lock of `master`: WI-0190 55.3 s (first run) and 17.8 s (second run),
  WI-0164 53.9 s, WI-0127 51.5 s, WI-0134 41.2 s. No other work item can be integrated during these waits.
- WI-0190 review on 2026-12-01: `STATE validate` run through `gate-run` waited 36.8 s (ran 1.6 s).

Nearest existing work, none of which covers this: WI-0108 (complete; the limit), WI-0177 (active; signals),
WI-0228 (active; `primary-gates` within the limit), WI-0247 (planned; the steward's suite run), WI-0274
(active; the merge train, which runs the gates itself under the limit), and the request drafts
`WI-0262-sdlc-stability-improver-test-runs-outside-gate-run` (test runs that bypass `gate-run`; it leaves the
turn rules open) and `WI-0166-steward-load-measurement-beside-gates`.

## Required behavior

- `STATE gate-run` accepts a sequence of commands in one invocation (for example a repeated `--command`, or an
  option that runs every command `STATE gates --work-item <ID>` prints) and holds one turn from the first
  command to the last. It runs them in order, stops at the first command that fails, and exits with that
  command's status; after a sequence that passes it exits 0. Each command's output is passed through as today.
- The event log keeps one `gate-start` and one `gate-end` per command, with its own `runMs` and exit code, so
  the wait and the run time of every command stay measurable; the wait is recorded on the first command of the
  sequence.
- An invocation with one `--command` behaves as it does today.
- A waiting `gate-run` whose `--work-item` is the work item named by the owner record of a held integrator lock
  takes the next free turn before waiting runs of other work items. It never interrupts a running command, and
  no more than `gateConcurrency` commands execute at once.
- The implementer, reviewer and integrator definitions name the sequence form where they say to run every
  gate in order, and the agent-definition tests pin it.

## Scope limits

- No change to the value of `gateConcurrency`, to the agent caps or to which commands are gates:
  `.claude/sdlc-orchestrator.json` is the user's.
- No command is exempted from the limit: a short gate still counts as one of the commands executing at once.
- Test runs that do not go through `gate-run`, signal handling, `primary-gates` and the steward's runs are the
  requests named above, not this one.
- The Bash tool's time limit for a call is not changed by this work item.
- The merge train (WI-0274) is not changed; if it takes turns through `gate-run`, the integrator rule applies to
  it as to the integrator agent.
