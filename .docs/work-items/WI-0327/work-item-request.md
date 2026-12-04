---
title: "Agent guard: refuse a test-runner command that does not go through STATE gate-run, so the gate limit covers every test run"
priority: high
authoredBy: sdlc-stability-improver WI-0262
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of the work items
completed up to 2026-12-02 (WI-0262, WI-0263, WI-0265, WI-0276, WI-0239, WI-0132, WI-0203 and 12 others).
Sources: the orchestrator event log, and the transcripts of the agents the dispatcher sessions of
2026-12-01T18:00:50Z and 2026-12-01T20:00:07Z started. All times are UTC.

WI-0108 limits the gate runs that execute at once (`gateConcurrency`, 2 in force) through `STATE gate-run`.
The implementer's, reviewer's and integrator's definitions send "every run of a gate or of the full test
suite" through it. Nothing enforces that, and a run of some test files is neither a gate nor the full suite,
so agents start the test runner directly and those runs are outside the limit. WI-0108's non-goals excluded
"enforcement in the agent guard that blocks running a gate directly"; the guard
(`.claude/hooks/sdlc-agent-guard.mjs`) has no rule that names `gate-run` or a test runner.

How often. Between 2026-12-01T18:00Z and 2026-12-02T16:00Z:

| Test runs | Count |
| --- | --- |
| Full-suite runs through `STATE gate-run` (`gate-start` events, `yarn test ...`) | 267 |
| Runs of named test files through `STATE gate-run` (`gate-start` events with `vitest`) | 69 |
| Test-runner commands started directly, outside `gate-run` (Bash calls of subagents that start `yarn vitest`, `yarn -s vitest`, `npx vitest`, `node_modules/.bin/vitest` or `yarn test` without `gate-run`) | at least 64: 50 by implementers, 14 by reviewers |

The 64 is a lower bound: test runs started from a script the agent wrote (mutant runs, runs in a tree
exported with `git archive` into `.claude/.scratch/`) are not counted. 30 of the 64 were made for work items
of this review (WI-0259 5, WI-0261 4, WI-0265 4, WI-0205 3, WI-0209 3, WI-0263 3, WI-0196 2, WI-0210 2,
WI-0262 2, WI-0276 1, WI-0277 1).

What happened beside them. On 2026-12-01 between 21:20 and 22:10, nine such commands ran (reviewers of
WI-0210 and WI-0262, implementers of WI-0276, WI-0265 and WI-0263; two of them in the background, one a run
of seven test files in an exported tree), while eight agents held claims. The host has 18 CPUs.

- The dispatcher sampled the one-minute load average and the number of vitest processes: 54 and 41
  (22:20:27), 55 and 40 (22:22), 57 and 42 (22:29), 88 and 75 (22:59). It reported: "The gate-turn limit of 2
  only covers gate runs, not the agents' own test runs."
- Full-suite gate runs, by the time they began executing:

  | Period | Runs | Failed | Median duration |
  | --- | --- | --- | --- |
  | 2026-12-01 18:00 to 21:28 | 187 | 10 | 77 s |
  | 2026-12-01 21:28 to 23:25 | 11 | 11 | 1282 s |
  | 2026-12-02 14:41 to 16:00 | 66 | 5 | 75 s |

- The integration of WI-0262 held the integrator lock from 21:26:26 to 22:20:02 and did not merge: its suite
  run took 1966 s after waiting 1099 s for a turn, and failed with 263 tests, "nearly all timeouts". It merged
  on its third integrator run, on 2026-12-02 at 15:17. No work item merged between 21:26 and the host going
  offline at about 23:25.
- Short gates waited behind the slow suites: `yarn typecheck` of WI-0132 waited 1847 s, `yarn build` of
  WI-0263 1079 s and of WI-0276 1098 s.
- The dispatch classification exceeded the dispatcher's 100 to 110 second limit in 6 of 8 calls between 21:28
  and 22:45, and the dispatcher started nothing in those cycles.
- The implementer of WI-0263 raised `TEST_TIME_LIMIT_MS` of `tests/repository-guidelines.test.ts` from
  120 000 to 300 000 at 22:09:47, after a direct run of that file timed out under this load; the value is on
  master.

The overlap is shown. That the direct runs caused each failure is not shown: two full suites alone start
about 34 worker processes on this host. What is shown is that the limit the process relies on does not count
about half of the runs of named test files, and that no deterministic check holds agents to it.

Nearest existing work, none of which covers this: WI-0108 (complete; the limit itself, guard enforcement
excluded), WI-0177 (planned; signals sent to `gate-run`), WI-0228 (planned; `primary-gates` within the
limit), WI-0247 (planned; the steward's suite run), and the request draft
`WI-0166-steward-load-measurement-beside-gates` (deliberate load measurements).

## Required behavior

- For every sdlc agent role that runs tests in a worktree (implementer, reviewer, integrator), the agent guard
  refuses a Bash call that starts the repository's test runner, or a configured gate command, outside
  `STATE gate-run`. The reason it prints gives the `STATE gate-run --work-item <ID> --agent <role> --command
  "<command>"` form to use instead.
- It covers the full suite and runs of named test files alike, whatever starts the runner: `yarn`, `npx`, a
  path into `node_modules/.bin`, a `timeout` or `time` prefix, a subshell, a background call, and a run whose
  working directory is a tree under `.claude/.scratch/` or a temporary directory.
- Which commands are test-runner commands comes from the orchestrator configuration, so the rule works in a
  repository whose gates are not `yarn` and `vitest`; the configured `gates` count without being listed again.
- A command that only names a runner as text (a `grep` pattern, a heredoc body written to a file, a commit
  message) is not refused.
- A run of named test files through `STATE gate-run` keeps working as it does today. Whether such a run takes
  the same turns as a full-suite run or has a limit of its own is the plan's decision; either way the number of
  test runs executing at once across the repository's worktrees stays within a configured limit.
- The implementer's, reviewer's and integrator's definitions say, next to the `STATE gate-run` rule, that runs
  of named test files go through it too.

## Scope limits

- No change to any test, to a time limit, or to how many workers the test runner starts.
- No change to the value of `gateConcurrency` or to the agent caps: `.claude/sdlc-orchestrator.json` is the
  user's.
- A test run started from inside a script file that an agent wrote and runs is not detected by the guard; this
  work item does not require it.
- Deliberate load measurements (the request draft named above), signal handling of `gate-run` (WI-0177),
  `primary-gates` (WI-0228) and the steward's runs (WI-0247) are not part of this work item.
- The dispatcher's own commands and the roles that run no tests are not affected.
