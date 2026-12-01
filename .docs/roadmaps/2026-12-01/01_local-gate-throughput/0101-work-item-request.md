---
title: Bound the test workers of one suite run so concurrent gate runs fit the CPUs
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/infrastructure/remote-agent-execution.md` (WI-0250), section 1.5, measured one full `yarn test` run: 52.1 s
wall time and 321 CPU-seconds, with 131 processes at most. `vitest.config.ts` sets no pool or worker limit, so vitest
uses one worker less than the CPU count, 17 workers on the measured 18-CPU machine. `gateConcurrency` 2 allows two
suite runs at once, which start up to 34 workers on 18 CPUs. Under the session's load the integrator's suite runs took
42 to 277 s against 33 to 36 s at low load, and two of its runs failed without reproducing (sections 1.2 and 1.7).
Section 3.6 (option E) names the lever: "A `maxWorkers` setting in `vitest.config.ts` or on the gate command would
keep two runs within the 18 CPUs."

## Required behavior

- One full-suite run starts at most a bounded number of test workers, derived from the machine's CPU count and the
  configured `gateConcurrency`, so that `gateConcurrency` concurrent runs together start no more workers than there
  are CPUs (at least one worker per run).
- The bound applies to every full-suite gate run the orchestrator makes: the configured gates run through
  `STATE gate-run`, `primary-gates`, and the integrator's and reviewers' suite runs.
- A person can still run `yarn test` with an explicit worker count of their own.
- The work item records one measurement of a full-suite run with the bound, beside the figures of section 1.5.

## Scope limits

- Do not change `gateConcurrency`, the caps, or any other configuration value the user sets.
- Do not change which tests run, their time limits (WI-0106, WI-0209), or the counting of suite runs (WI-0108,
  WI-0228, WI-0247).
- No remote runner and no sharding.

## Depends on

Nothing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0101, phase 01 "local gate throughput".
Reviewed document: `.docs/infrastructure/remote-agent-execution.md`, sections 1.2, 1.5, 1.7 and 3.6.
