# Limit how many test-suite runs agents execute at the same time

## Observed need

Found by the second process review of 2026-11-29 in the sdlc repository (evidence from 00:32Z to 01:07Z): the
final reports of the agents started by the dispatcher session of 00:31:47Z, the scratch files those reports
name, and the orchestrator event log.

Every implementer, reviewer and integrator runs the full suite (`yarn test`, one of the `gates` in
`.claude/sdlc-orchestrator.json`) in its own worktree whenever it reaches that step, and nothing limits how many
suites run at the same time. With the caps of that session (3 planners, 2 strategy reviewers, 4 implementers,
3 reviewers, 1 integrator) the host, which has 18 CPUs, had a one-minute load average between 27 and 55, and
tests that pass when run alone ran out of time:

| Agent run | First suite run | What followed |
| --- | --- | --- |
| WI-0050 rework, implementer, 00:36Z | 1 failed of 421: 5000 ms timeout in tests/claude-entry-dispatch.test.ts, "refuses the whole request when any path fails a deterministic check, and records nothing"; load about 34 | passed on a second full run |
| WI-0060 review round 1, 00:36Z | the same test, 5043 ms | recorded as finding FIND-002 |
| WI-0044 re-review, 00:36Z | tests/git-hooks.test.ts, 15 s limit | recorded as finding FIND-010 |
| WI-0051 integrate, 00:52Z | 2 failed of 475: tests/data-command.test.ts (WI-0045 TC-JSON-LOSSLESS) and the dispatch test above | passed on a second full run |
| WI-0064 integrate, 00:59Z | 8 failed of 472; load 46 to 55 | 4 suite runs and still no clean full run; reported as unproven |
| WI-0061 integrate, 01:04Z | 1 failed of 468: the dispatch test above | passed on a second full run |
| WI-0069 review, 01:00Z | tests/git-hooks.test.ts; load 48 | filed as WI-0104 |
| WI-0051 re-review, 00:59Z | tests/git.test.ts saw another process's temporary directory; load about 45 | filed as WI-0105 |

That is 8 of the 27 implementer, reviewer and integrate-stage runs of those 35 minutes. A ninth, the WI-0050 re-review
after the window, filed WI-0106 for tests/cli.test.ts and tests/claude-entry-dispatch.test.ts.

One agent alone, the WI-0068 implementer, ran the full suite 29 times between 00:46Z and 01:11Z to compare its
branch with its base commit (the `implementer-*-suite-*.json`, `implementer-ab-*.json` and `implementer-t1-*.json`
files under `.claude/.scratch/WI-0068/` of its worktree). 11 of those runs had failed tests.

Each false failure costs at least one more full run (32 to 49 seconds each in the WI-0068 runs of that period), which
adds to the load for every other agent. Reviewers record it as a finding, an integrator could not prove its
gates, and the failing tests are being filed one test file at a time (WI-0104, WI-0105, WI-0106) although the
cause is the same for all of them.

## Required behavior

- Agents start each gate command through one orchestrator command instead of starting it directly. That command
  lets at most a configured number of gate runs execute at the same time across all worktrees of the repository.
  A run over that number waits for its turn and then runs. A run that ends in any way, including a killed
  process, frees its turn.
- The limit is part of the orchestrator configuration and has a default. The event log records every gate run:
  the work item, the agent, the command, how long it waited, how long it ran, and its exit code.
- The command passes the gate's output and exit code through unchanged. It never retries a gate and never hides
  or reinterprets a failure.
- The implementer, reviewer and integrator definitions name this command wherever they tell the agent to run the
  gates or the full suite, and say that repeated full-suite runs made for a comparison go through it too.

## Scope limits

No change to any test, its time limit or its assertions: WI-0104, WI-0105 and WI-0106 own the test files they
name, and this request does not replace them. No change to how fast the suite runs (WI-0087 to WI-0094), to the
agent caps, or to the list of gates. No retries. It adds no Git hook and is neither the trace gate nor
merge-check. Tests use temporary repositories and temporary orchestrator state, never the live event log or the
repository's own `.docs` data.
