---
title: "Make `yarn test` stable under load: the install suites' 10 s hook timeouts fail gates, ejections and master checks"
priority: high
authoredBy: sdlc-claude-entry WI-0298
fromRepository: sdlc
---


## Observed need

In the sdlc repository, `yarn test` fails on "Hook timed out in 10000ms" whenever several agents run gates at the same time (host load average 20 to 80 on 18 CPUs). The failing files are always from `tests/install/` (WI-0287-bind, WI-0287-commands, WI-0287, WI-0288, WI-0290, WI-0290-acceptance); the other 1,500+ tests pass. Each file passes alone (5 to 13 tests, minutes of wall time).

Cost seen on 2026-12-04, in this dispatcher session:
- The merge train ejected WI-0268 and WI-0298 on `yarn test` and the regular integrator had to redo them (about 1 hour each).
- Master's post-merge gates failed twice (9487e4cb, dade406e), each held every integration until the user answered a question and the gates were rerun.
- Reviewers and integrators of WI-0268, WI-0275, WI-0291, WI-0296, WI-0269 and WI-0298 each ran the suite two or three times (gate-run turns waited tens of minutes) and wrote "load-induced" waivers instead of a clean pass. WI-0268 merged on a split run of 40 files, not one full run.
- WI-0296's implementer needed three full runs.

Evidence on the cause:
- Every install file already sets an explicit `beforeAll` timeout (120 s to 300 s), yet the failure message says 10000 ms. The default `hookTimeout` of vitest is 10 s. A hook without an explicit timeout is therefore the one failing; `afterAll(cleanupWorlds)` (`tests/support/installer.ts`, a recursive chmod and `rm` of a whole world) has none and is the first suspect. Not confirmed: the first task below is to find which hook.
- `vitest.config.ts` sets no `hookTimeout`, `testTimeout`, `pool` or `maxWorkers`, so each `yarn test` starts one worker per CPU (18) while `gateConcurrency` (config/defaults.json, 2) lets two such runs overlap per repository, and other worktrees' runs add to that.
- Related drafts: `WI-0262-sdlc-stability-improver-test-runs-outside-gate-run` (runs outside the gate-run turns add load). This request is about the timeouts themselves.

## Required behavior

Options, for the user to choose from. The work item implements the chosen ones; the recommendation is A plus B, with C if a full run under load still fails.

- **A. Give every hook an explicit, generous timeout.** Set `hookTimeout` (and `testTimeout` if needed) in `vitest.config.ts` to 120 s, and give `afterAll(cleanupWorlds)` and any other hook of `tests/install/` and `tests/support/installer.ts` an explicit timeout. Cheapest; removes the observed failure; does not reduce load.
- **B. Cap the test workers.** Set `poolOptions.forks.maxForks` or `maxWorkers` in `vitest.config.ts` (the integrator's rerun with `maxForks=4` passed 881 tests where the 18-worker run failed 228). Reduces timeouts from every cause; makes one run slower on an idle host.
- **C. Make the world setup cheaper.** `createWorld`, `createCheckout` and `cleanupWorlds` build and remove a full bundle tree per file. Share one built bundle across the files of `tests/install/` (a vitest `globalSetup`), and replace the recursive chmod-and-rm with a single `rm` where the tree is writable. Largest effect and largest change; touches tests only.
- **D. Run the install suites in their own gate step.** Keep them out of the parallel run (a separate vitest project with one worker), so the other 1,500 tests never wait on them. Needs a gate list change (`STATE gates` and the integrator/reviewer definitions), so it is a larger process change.
- **E. Lower `gateConcurrency` to 1** in `config/defaults.json`. One gate run at a time per repository; slower throughput, no test change. A stop-gap, not a fix.
- **F. Retry only the failed files once** in gate handling (the integrator's manual split run, automated). Hides real flakes; not recommended.

Acceptance, for whichever options are chosen: `yarn test` passes in one run with two other `yarn test` runs going at the same time on the same host, five times in a row; no test is skipped or weakened; every changed test keeps its `SDLC-TEST-CASE` marker and title.

## Scope limits

- Tests, `tests/support/`, `vitest.config.ts` and (only if option E or D is chosen) `config/defaults.json` and the gate list. No change to CLI behavior, schemas, hooks or agent behavior unless option D is chosen.
- No test is deleted, skipped, or has its assertions loosened to pass.
- Does not change the merge train, the integrator's retry rules, or the primary-gates hold.
